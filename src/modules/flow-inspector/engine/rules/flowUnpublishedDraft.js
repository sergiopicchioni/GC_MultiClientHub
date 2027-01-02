import { hasUnpublishedChanges, parseCommitVersionNumber } from '../../services/flowRepository.js';

export const flowUnpublishedDraftRule = {
  id: 'FLOW_DRAFT_OR_LOCKED',
  category: 'GOVERNANCE',
  defaultSeverity: 'WARNING',
  evaluate({ analyzedFlows }) {
    const findings = [];

    for (const { flow, flowMeta } of analyzedFlows) {
      const meta = flowMeta || flow.meta;
      const isNeverPublished = !meta.publishedVersion;
      const isLocked = Boolean(meta.lockedUser || meta.lockedBy || flow.meta.isLocked);
      const lockedBy = meta.lockedUser?.name || meta.lockedUser?.id || meta.lockedBy || flow.meta.lockedBy || 'utente sconosciuto';
      const draftAhead = flowMeta ? hasUnpublishedChanges(flowMeta) : false;

      if (isNeverPublished) {
        findings.push({
          ruleId: 'FLOW_DRAFT_OR_LOCKED',
          category: 'GOVERNANCE',
          severity: 'WARNING',
          title: 'Flusso mai pubblicato',
          description: `"${flow.meta.name}" non possiede alcuna versione pubblicata (publishedVersion assente).`,
          remediation: 'Completare la validazione e pubblicare il flusso prima di associarlo a un Call Route / DNIS di produzione.',
          location: {
            flowId: flow.meta.id,
            flowName: flow.meta.name,
            containerName: 'Stato Pubblicazione',
            nodeId: null,
            trackingId: null
          }
        });
      } else if (draftAhead) {
        const pubVer = meta.publishedVersion?.commitVersion || '?';
        const chkVer = meta.checkedInVersion?.commitVersion || '?';
        const pubNum = parseCommitVersionNumber(pubVer);
        const chkNum = parseCommitVersionNumber(chkVer);
        const verSummary = Number.isFinite(pubNum) && Number.isFinite(chkNum)
          ? `pubblicata v${pubNum}, bozza checked-in v${chkNum}`
          : `pubblicata v${pubVer}, bozza checked-in v${chkVer}`;
        findings.push({
          ruleId: 'FLOW_DRAFT_OR_LOCKED',
          category: 'GOVERNANCE',
          severity: 'WARNING',
          title: 'Esiste una bozza salvata non ancora pubblicata',
          description: `Su "${flow.meta.name}" sono presenti modifiche non pubblicate (${verSummary}).`,
          remediation: 'Verificare con l\'autore se la bozza è pronta per il rilascio o se va scartata/mantenuta separata.',
          location: {
            flowId: flow.meta.id,
            flowName: flow.meta.name,
            containerName: 'Stato Pubblicazione',
            nodeId: null,
            trackingId: null
          }
        });
      }

      if (isLocked) {
        findings.push({
          ruleId: 'FLOW_DRAFT_OR_LOCKED',
          category: 'GOVERNANCE',
          severity: 'INFO',
          title: 'Flusso attualmente bloccato in modifica (Checked-Out)',
          description: `"${flow.meta.name}" risulta bloccato (locked) da ${lockedBy}. Eventuali modifiche locali non checked-in non sono visibili via API.`,
          remediation: 'Chiedere all\'utente di effettuare Check-In o Publish prima della promozione ambientale.',
          location: {
            flowId: flow.meta.id,
            flowName: flow.meta.name,
            containerName: 'Lock Architect',
            nodeId: null,
            trackingId: null
          }
        });
      }
    }

    return findings;
  }
};
