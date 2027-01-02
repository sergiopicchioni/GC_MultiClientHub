# Genesys Cloud Multi-Client Hub

Applicazione web multi-cliente e multi-tool per operare su più org Genesys Cloud partendo da un unico login interno (OAuth 2.0 PKCE) e da una Architect Data Table centralizzata.

## Architettura

1. **Org Interna (OAuth 2.0 PKCE via `./shared/gc-auth.js`):** l'operatore si autentica con il proprio account Genesys Cloud interno.
2. **Architect Data Table:** contiene l'elenco dei clienti (`key`, `clientName`, `env`, `region`, `clientId`, `clientSecretEnc`, `active`) con il `clientSecret` cifrato lato client in **AES-256-GCM + PBKDF2**.
3. **Org Cliente (`client_credentials`):** selezionato il cliente, l'app decifra il secret in memoria tramite la Master Passphrase e ottiene il token sull'org del cliente, esponendo `window.MultiClientApp.clientApiFetch()` a tutti i tab/tool.

> **Nota CORS:** il login PKCE sull'org interna funziona nativamente nel browser. Per le chiamate `client_credentials` verso `login.<region>/oauth/token` e `api.<region>/api/...` dell'org cliente puoi configurare il micro-proxy Cloudflare incluso in `./cloudflare-worker/worker.js` (via `?proxyUrl=https://...workers.dev` o dalle Impostazioni), oppure utilizzare l'estensione **CORS Unblock** nel browser.

## Parametri Querystring

L'app legge i parametri di configurazione direttamente dalla querystring (e li persiste per il redirect OAuth):

```text
https://sergiopicchioni.github.io/GC_MultiClientHub/?clientId=<PKCE_CLIENT_ID>&region=mypurecloud.ie&datatableId=<DT_UUID>
```

- `clientId` (o `client_id`): OAuth Client ID PKCE dell'org interna
- `region` (o `environment` / `env` / `pcEnvironment`): dominio region org interna (default `mypurecloud.ie`)
- `datatableId` (o `dtId`): UUID della Architect Data Table contenente i clienti
- `scope` *(opzionale)*: scope OAuth

## Tool inclusi

- **Analisi Interazione** (`./tools/participant-data.js`): ricerca conversazioni automatica (`Real-time -> Sync 30gg -> Job storico`), testata completa con metadati interazione / disconnect reason / wrap-up, filtro live, vista per partecipante / tabella unica, export JSON e link diretto a Genesys Cloud.
- **Audit Explorer** (`./tools/audit-explorer.js`): ricerca guidata per nome oggetto (19 tipi + GUID diretto), risoluzione GUID & creazione, service mapping dinamico, estrazione audit storico (finestre fino a 365 gg) + real-time (14 gg), diff `oldValue -> newValue`, dettaglio modale ed export CSV/JSON.
- **Operational Console** (`./tools/ops-console.js`): consultazione eventi/errori operativi (`/api/v2/usage/events/query` + `/definitions`), scan multi-cliente 24h, export CSV/JSON e cross-link diretto verso Analisi Interazione e Audit Explorer.
- **Sanity Check Flow** (`./src/modules/flow-inspector/` + `./tools/flow-inspector-host.js`): analisi statica preventiva in sola lettura (`GET`) degli Inbound Call Flow (`latestconfiguration` o versione pubblicata), albero ricorsivo dipendenze (`dependencytracking` + `queueFlow` + fallback degradato su `403`), Quality Gate, grafo dipendenze SVG, ispettore struttura logica ed export Markdown/CSV/Mermaid/JSON.
- **Admin Data Table**: setup one-step della Data Table (`POST /api/v2/flows/datatables`), CRUD completo dei clienti con cifratura automatica del secret e rotazione Master Passphrase.

## Permessi richiesti

### Org Interna (OAuth PKCE)
- `architect:datatable:view` (obbligatorio per leggere la lista clienti)
- `architect:datatable:add` / `architect:datatable:edit` (opzionali, per la sezione **Admin Data Table**)

### Org Cliente (Ruolo custom per OAuth `client_credentials`)

- **Analytics**
  - `analytics:conversationDetail:view`
  - `analytics:rateLimitAggregate:view`
  - `analytics:userDetail:view`
- **Architect**
  - `architect:datatable:view`
  - `architect:dependencyTracking:view`
  - `architect:flow:view`
  - `architect:flowExecution:view`
  - `architect:flowInstance:view`
  - `architect:systemPrompt:view`
  - `architect:userPrompt:view`
- **Audits**
  - `audits:audit:view`
- **Authorization**
  - `authorization:division:view`
  - `authorization:license:view`
  - `authorization:role:view`
- **Billing**
  - `billing:subscription:view`
- **Conversation**
  - `conversation:communication:view`
  - `conversation:message:view` *(necessario per visualizzare le trascrizioni Messaging/WhatsApp)*
- **Directory**
  - `directory:group:view`
  - `directory:user:view`
- **Integrations**
  - `integrations:action:view`
  - `integrations:integration:view`
- **OAuth**
  - `oauth:client:view`
- **Outbound**
  - `outbound:campaign:view`
  - `outbound:contactList:view`
- **Process Automation**
  - `processautomation:trigger:view`
- **Routing**
  - `routing:callRoute:view` *(opzionale, per mappare i DNIS sugli Inbound Call Flow)*
  - `routing:queue:view`
  - `routing:schedule:view`
  - `routing:skill:view`
  - `routing:wrapupCode:view`
- **Telephony**
  - `telephony:sites:view`
- **Usage**
  - `usage:events:view`
  - `usage:organization:view`
