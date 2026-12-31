# Genesys Cloud Multi-Client Hub

Applicazione web multi-cliente e multi-tool per operare su più org Genesys Cloud partendo da un unico login interno (OAuth 2.0 PKCE) e da una Architect Data Table centralizzata.

## Architettura

1. **Org Interna (OAuth 2.0 PKCE via `./shared/gc-auth.js`):** l'operatore si autentica con il proprio account Genesys Cloud interno.
2. **Architect Data Table:** contiene l'elenco dei clienti (`key`, `clientName`, `env`, `region`, `clientId`, `clientSecretEnc`, `active`) con il `clientSecret` cifrato lato client in **AES-256-GCM + PBKDF2**.
3. **Org Cliente (`client_credentials`):** selezionato il cliente, l'app decifra il secret in memoria tramite la Master Passphrase e ottiene il token sull'org del cliente, esponendo `window.MultiClientApp.clientApiFetch()` a tutti i tab/tool.

> **Nota CORS:** il login PKCE sull'org interna funziona nativamente nel browser. La chiamata `client_credentials` verso `login.<region>/oauth/token` dell'org cliente richiede l'estensione **CORS Unblock** attiva nel browser.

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

- **Participant Data** (`./tools/participant-data.js`): ricerca conversazioni automatica (`Real-time -> Sync 30gg -> Job storico`), filtro live, vista per partecipante / tabella unica, export JSON e link diretto a Genesys Cloud.
- **Audit Explorer** (`./tools/audit-explorer.js`): ricerca guidata per nome oggetto (19 tipi + GUID diretto), risoluzione GUID & creazione, service mapping dinamico, estrazione audit storico (finestre fino a 365 gg) + real-time (14 gg), diff `oldValue -> newValue`, dettaglio modale ed export CSV/JSON.
- **Operational Console** (`./tools/ops-console.js`): consultazione eventi/errori operativi (`/api/v2/usage/events/query` + `/definitions`), scan multi-cliente 24h, export CSV/JSON e cross-link diretto verso Participant Data e Audit Explorer.
- **Admin Data Table**: setup one-step della Data Table (`POST /api/v2/flows/datatables`), CRUD completo dei clienti con cifratura automatica del secret e rotazione Master Passphrase.

- **License & Access Analyzer** (`./tools/license-analyzer.js` + `./tools/license-analyzer.worker.js`): analisi storica presenze e interazioni tramite Analytics Async Jobs (chunking ≤ 31 gg, compattazione in streaming, Web Worker con Sweep-Line `O(E log E)` e regola picco billable ≥ 30 min non contigui), raggruppamenti per Tier CX1–CX4 / Division / Ruolo (N:M non stackato), Load Duration Curve, Heatmap 7×24, simulatore economico a 5 scenari (Pure Named, Pure Concurrent, Pure Hourly, Hybrid Named+Hourly, Hybrid Concurrent+Hourly con ottimizzatore soglia) ed export CSV/JSON.
  - **Permessi OAuth Client:** `analytics:userDetail:view`, `directory:user:view`, `authorization:division:view`, `authorization:role:view` (più `license:readonly` se si usano scope ristretti; opzionale `billing:subscription:read`).
  - **Note metodologiche:** Divisioni, Ruoli e Licenze riflettono lo stato *as-is* attuale; i dati Async Job dipendono dalla `dataAvailabilityDate` del data lake notturno; per Hourly Interacting vengono conteggiati gli stati `INTERACTING` e `COMMUNICATING` con esclusione automatica di supervisori/admin non interacting negli scenari ibridi.
