#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDataDir } from '../core/config.mjs';
import { createVolc } from '../providers/asr/volc.mjs';
const cloud = createVolc(getDataDir(fileURLToPath(new URL('../', import.meta.url))));
const [cmd, flag, ...rest] = process.argv.slice(2);
async function main() {
  if (cmd === 'setup' && flag === '--confirm-storage' && rest.length === 1 && rest[0] === '--allow-upload') {
    const { reused } = await cloud.ensureLogin();
    const bucketReady = cloud.status().bucketReady;
    await cloud.prepare();
    await cloud.setDefault(true);
    return {
      defaultProviderId: 'doubao',
      automaticUploads: true,
      loginReused: reused,
      bucketReused: bucketReady,
    };
  }
  if (rest.length) throw new Error('不要在命令中输入密钥或额外参数。');
  if (cmd === 'login' && !flag) {
    return { authenticated: true, ...(await cloud.ensureLogin()) };
  }
  if (cmd === 'logout' && !flag) {
    cloud.login(true);
    return { loggedOut: true };
  }
  if (cmd === 'status' && !flag) return cloud.status();
  if (cmd === 'session' && !flag) return cloud.refresh();
  if (cmd === 'quota' && !flag) return cloud.quota();
  if (cmd === 'use-doubao' && flag === '--allow-upload') {
    await cloud.setDefault(true);
    return { defaultProviderId: 'doubao', automaticUploads: true };
  }
  if (cmd === 'use-local' && !flag) {
    await cloud.setDefault(false);
    return { defaultProviderId: 'local', automaticUploads: false };
  }
  if (cmd === 'verify' && !flag) {
    const { auth, bucketChecked } = await cloud.verifyAccount();
    return { authenticated: true, serviceActive: true, voiceKeyAvailable: true, bucketChecked, auth };
  }
  if (cmd === 'init' && flag === '--confirm-storage') {
    await cloud.prepare();
    return { region: 'cn-beijing', bucket: cloud.current().bucket, access: 'private', expiryDays: 1 };
  }
  if (cmd === 'remove-empty' && flag === '--confirm-cleanup') {
    await cloud.cleanup();
    return { removed: true };
  }
  throw new Error(
    '用法：node scripts/doubao.mjs status | setup --confirm-storage --allow-upload | login | session | verify | quota | init --confirm-storage | use-doubao --allow-upload | use-local | remove-empty --confirm-cleanup | logout。仅在授权后初始化专用私有桶，存储可能收费。'
  );
}
main()
  .then((data) => console.log(JSON.stringify({ ok: true, ...data }, null, 2)))
  .catch((e) => {
    console.error(JSON.stringify({ ok: false, error: e.message }));
    process.exitCode = 1;
  });
