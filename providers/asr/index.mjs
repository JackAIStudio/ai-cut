import { selection } from './preferences.mjs';
import { LocalCommandAsrProvider } from './local-command.mjs';

import { createDoubaoProvider } from './doubao.mjs';

export function createAsrRegistry(dataDir) {
  const local = new LocalCommandAsrProvider(dataDir);
  const doubao = createDoubaoProvider(dataDir);
  return {
    get defaultProviderId() {
      return selection(dataDir);
    },
    get(providerId = selection(dataDir)) {
      if (providerId === doubao.id) return doubao;
      if (providerId !== local.id && providerId !== 'local-command')
        throw new Error('仅支持 local 或 doubao。');
      return local;
    },
    async listStatus() {
      return {
        defaultProviderId: selection(dataDir),
        providers: [
          { id: local.id, label: local.label, mode: 'local', ...(await local.preflight()) },
          { id: doubao.id, label: doubao.label, mode: doubao.mode, ...(await doubao.preflight()) },
        ],
      };
    },
  };
}
