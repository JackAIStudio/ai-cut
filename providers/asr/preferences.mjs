import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson, ensureDir, readJsonSafe } from '../../core/config.mjs';

// An upload preference is local to one workspace, one cloud identity and one private bucket.
// No account identifier, login secret or key belongs in the settings shown to the client.
export const configHome = (dataDir) => path.resolve(dataDir, 'private', 'doubao');
const settingsFile = (home) => path.join(home, 'preference.json');
export function selection(dataDir) {
  const home = configHome(dataDir);
  const pref = readJsonSafe(settingsFile(home)),
    workspace = readJsonSafe(path.join(home, 'workspace.json'));
  if (
    pref?.providerId === 'doubao' &&
    pref.authorized === true &&
    workspace?.created === true &&
    /^lite-asr-[0-9a-f]{20}$/.test(workspace.bucket) &&
    pref.bucket === workspace.bucket &&
    /^[0-9a-f]{64}$/.test(pref.principal) &&
    pref.principal === workspace.principal
  )
    return 'doubao';
  return 'local';
}
export function recordConsent(dataDir, workspace) {
  if (
    !workspace?.created ||
    !/^lite-asr-[0-9a-f]{20}$/.test(workspace.bucket) ||
    !/^[0-9a-f]{64}$/.test(workspace.principal)
  )
    throw new Error('请先完成火山身份与私有桶核对。');
  const home = ensureDir(configHome(dataDir), 0o700);
  atomicWriteJson(
    settingsFile(home),
    {
      providerId: 'doubao',
      authorized: true,
      grantedAt: new Date().toISOString(),
      principal: workspace.principal,
      bucket: workspace.bucket,
    },
    0o600
  );
}
export function useLocal(dataDir) {
  const file = settingsFile(configHome(dataDir));
  fs.rmSync(file, { force: true });
}
export function effectiveSettings(registry, { providerId, allowUpload, cacheOnly, offline }) {
  const selected = registry?.defaultProviderId === 'doubao';
  const provider =
    providerId === undefined ? (selected && allowUpload !== false ? 'doubao' : 'local') : providerId;
  const consent =
    allowUpload === undefined ? selected && provider === 'doubao' && !offline && !cacheOnly : allowUpload;
  return { providerId: provider, allowUpload: consent };
}
