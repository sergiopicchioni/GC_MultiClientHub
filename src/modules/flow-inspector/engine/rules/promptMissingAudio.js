export const promptMissingAudioRule = {
  id: 'PROMPT_NO_AUDIO_OR_TTS',
  category: 'GOVERNANCE',
  defaultSeverity: 'WARNING',
  evaluate({ promptsById = {}, rootFlow }) {
    const findings = [];

    for (const prompt of Object.values(promptsById)) {
      if (!prompt || !prompt.id) continue;
      const resources = Array.isArray(prompt.resources) ? prompt.resources : [];
      if (resources.length === 0) {
        findings.push({
          ruleId: 'PROMPT_NO_AUDIO_OR_TTS',
          category: 'GOVERNANCE',
          severity: 'WARNING',
          title: `User Prompt senza risorse audio/TTS (${prompt.name || prompt.id})`,
          description: `Il prompt "${prompt.name || prompt.id}" non ha alcuna risorsa linguistica configurata: in chiamata riprodurrà silenzio.`,
          remediation: 'Caricare il file audio (.wav) o impostare una stringa TTS nella lingua del flusso.',
          location: {
            flowId: rootFlow.meta.id,
            flowName: rootFlow.meta.name,
            containerName: 'User Prompts',
            nodeId: `USERPROMPT:${prompt.id}`,
            trackingId: null
          }
        });
        continue;
      }

      const emptyLangs = resources.filter((r) => {
        const hasAudio = Boolean(r.mediaUri) && (r.uploadStatus === undefined || r.uploadStatus === 'transcoded');
        const hasTts = Boolean(r.ttsString && String(r.ttsString).trim());
        return !hasAudio && !hasTts;
      });

      if (emptyLangs.length > 0 && emptyLangs.length === resources.length) {
        findings.push({
          ruleId: 'PROMPT_NO_AUDIO_OR_TTS',
          category: 'GOVERNANCE',
          severity: 'WARNING',
          title: `User Prompt muto (${prompt.name || prompt.id})`,
          description: `Nessuna lingua del prompt "${prompt.name || prompt.id}" contiene audio caricato né TTS configurato.`,
          remediation: 'Aggiungere un file audio o testo TTS per evitare silenzi verso il chiamante.',
          location: {
            flowId: rootFlow.meta.id,
            flowName: rootFlow.meta.name,
            containerName: 'User Prompts',
            nodeId: `USERPROMPT:${prompt.id}`,
            trackingId: null
          }
        });
      }
    }

    return findings;
  }
};
