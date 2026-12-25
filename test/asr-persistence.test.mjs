import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { currentPolicy } from '../core/agent-asr.mjs';
import { createAsrRegistry } from '../providers/asr/index.mjs';
import {
  recordConsent,
  selection,
  configHome,
  useLocal,
  effectiveSettings,
} from '../providers/asr/preferences.mjs';
import { balanceStatus, describeQuota, summarizePacks } from '../providers/asr/quota.mjs';
import { RESOURCE } from '../providers/asr/volc.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '语音设置 '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const home = configHome(dir),
    ws = path.join(home, 'workspace.json');
  fs.mkdirSync(home, { recursive: true });
  const cfg = { created: true, bucket: 'lite-asr-' + 'a'.repeat(20), principal: 'a'.repeat(64) };
  fs.writeFileSync(ws, JSON.stringify(cfg));
  const registry = createAsrRegistry(dir);
  const env = { ...process.env, JACKAICUT_LITE_DATA_DIR: dir };
  const exec = (args, input) =>
    JSON.parse(
      execFileSync(process.execPath, args, { cwd: root, env, stdio: 'pipe', input, encoding: 'utf8' })
    );
  return { dir, ws, home, cfg, registry, exec };
}
test('consent survives process restart, applies to CLI and MCP and stays scoped to this identity and bucket', (t) => {
  const { dir, ws, home, cfg, registry, exec } = fixture(t);
  const view = () => currentPolicy(registry);
  assert.equal(view().onDevice, true);
  recordConsent(dir, cfg);
  assert.equal(view().defaultProviderId, 'doubao');
  assert.equal(exec(['cli.mjs', 'asr-policy']).savedUploadConsent, true);
  const ask =
    JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: { name: 'get_asr_policy', arguments: {} },
    }) + '\n';
  assert.equal(JSON.parse(exec(['mcp-server.mjs'], ask).result.content[0].text).defaultProviderId, 'doubao');
  assert.equal(createAsrRegistry(dir).get().id, 'doubao');
  if (process.platform !== 'win32')
    assert.equal(fs.statSync(path.join(home, 'preference.json')).mode & 0o077, 0);
  for (const patch of [
    { created: false },
    { bucket: 'lite-asr-' + 'c'.repeat(20) },
    { principal: 'b'.repeat(64) },
  ]) {
    fs.writeFileSync(ws, JSON.stringify({ ...cfg, ...patch }));
    assert.equal(selection(dir), 'local');
  }
  fs.writeFileSync(ws, JSON.stringify(cfg));
  assert.equal(view().savedUploadConsent, true);
  const reply = exec(['scripts/doubao.mjs', 'use-local']);
  assert.equal(reply.automaticUploads, false);
  assert.equal(view().onDevice, true);
  assert.ok(fs.existsSync(ws));
  assert.equal(fs.existsSync(path.join(home, 'preference.json')), false);
});
test('local, offline and explicit refusals override saved automatic upload permission', (t) => {
  const { dir, cfg, registry } = fixture(t);
  assert.equal(effectiveSettings(registry, {}).allowUpload, false);
  recordConsent(dir, cfg);
  assert.deepEqual(effectiveSettings(registry, {}), { providerId: 'doubao', allowUpload: true });
  for (const request of [
    { offline: true },
    { cacheOnly: true },
    { allowUpload: false },
    { providerId: 'local' },
    { providerId: 'local-command' },
  ])
    assert.equal(effectiveSettings(registry, request).allowUpload, false);
  assert.equal(effectiveSettings(registry, { allowUpload: false }).providerId, 'local');
  useLocal(dir);
  assert.equal(effectiveSettings(registry, { providerId: 'doubao' }).allowUpload, false);
  assert.equal(effectiveSettings(registry, { providerId: 'doubao', allowUpload: true }).allowUpload, true);
  assert.throws(() => recordConsent(dir, {}), /核对/);
});
test('prepaid usage is distinct from funds, partial or unsupported quantities never become zero', () => {
  const item = (trial, unit, n, used) => ({
    ResourceID: RESOURCE,
    State: 'active',
    PackType: 'prepaid',
    Code: trial ? 'Free_API_Package_audio' : 'paid',
    Harvest: { Unit: unit, PurchasedAmount: n, CurrentUsage: used, CropType: 'audio_duration' },
  });
  const a = item(true, '小时', 20, 20);
  const b = item(false, '分钟', 90, 30);
  const packs = summarizePacks({ TotalCount: 2, Packs: [a, b] }, RESOURCE);
  assert.equal(packs.trial.remainingSeconds, 0);
  assert.equal(packs.all.remainingSeconds, 3600);
  const message = describeQuota({ packs, active: true, balance: 'positive' });
  assert.match(message, /免费包 20 小时，已用完/);
  assert.match(message, /60 分钟/);
  assert.doesNotMatch(message, /余额不足/);
  assert.equal(summarizePacks({ TotalCount: 2, Packs: [a] }, RESOURCE).trial, null);
  assert.equal(summarizePacks({ TotalCount: 1, Packs: [item(true, '字数', 20, 1)] }, RESOURCE).trial, null);
  assert.equal(summarizePacks(null, RESOURCE).state, 'unknown');
  assert.equal(balanceStatus(null), 'unknown');
  assert.equal(balanceStatus({ AvailableBalance: '0', ArrearsBalance: '0.01' }), 'arrears');
  assert.equal(balanceStatus({ AvailableBalance: '1.50' }), 'positive');
  assert.equal(balanceStatus({ AvailableBalance: '0' }), 'nonpositive');
});

test('positive available balance with a pending bill does not trigger an unnecessary top-up', () => {
  const balance = balanceStatus({ AvailableBalance: '5.00', ArrearsBalance: '0.20' });
  assert.equal(balance, 'positive');
  const message = describeQuota({ balance, active: true, pendingBill: true });
  assert.match(message, /有可用余额.*未结金额/);
  assert.doesNotMatch(message, /余额不足|充值|暂停|欠费/);
});

test('transient session and ACL errors retry, access denials and writes never replay', async () => {
  const { readWithRetry } = await import('../providers/asr/volc.mjs');
  for (const [tool, args, attempts] of [
    ['lite-tos-link', [], 3],
    ['ve-tos-cli', ['acl', 'get'], 3],
    ['ve', ['sts', 'GetCallerIdentity'], 3],
    ['ve-tos-cli', ['object', 'upload'], 1],
    ['ve-tos-cli', ['mb'], 1],
    ['ve-tos-cli', ['rb'], 1],
    ['ve', ['speechsaasprod', 'ActivateService'], 1],
  ]) {
    let calls = 0;
    const fault = async () => {
      calls++;
      throw Object.assign(new Error('simulate interruption'), { code: 'TEMPORARY' });
    };
    await assert.rejects(
      readWithRetry(tool, args, fault, async () => {}),
      /interruption/
    );
    assert.equal(calls, attempts);
  }
  let count = 0;
  const res = await readWithRetry(
    've-tos-cli',
    ['acl', 'get'],
    async () => {
      if (++count === 1) throw Object.assign(new Error('network'), { code: 'TEMPORARY' });
      return true;
    },
    async () => {}
  );
  assert.equal(res, true);
  assert.equal(count, 2);
  let logins = 0;
  await assert.rejects(
    readWithRetry(
      'lite-tos-link',
      [],
      async () => {
        logins++;
        throw Object.assign(new Error('expired'), { code: 'LOGIN_REQUIRED' });
      },
      async () => {}
    ),
    /expired/
  );
  assert.equal(logins, 1);
});
