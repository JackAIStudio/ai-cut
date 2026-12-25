import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { atomicWriteJson, readJsonSafe, ensureDir } from '../../core/config.mjs';

import { configHome, recordConsent, selection, useLocal } from './preferences.mjs';
import { summarizePacks, balanceStatus, describeQuota } from './quota.mjs';

export const RESOURCE = 'volc.seedasr.auc';
const PROFILE = 'jackaicut-lite',
  REGION = 'cn-beijing',
  HOST = 'tos-cn-beijing.volces.com';
const STORE = /^lite-asr-[0-9a-f]{20}$/;
const OBJECT = /^asr\/[0-9a-f]{32}\.wav$/;
const binDir = fileURLToPath(new URL('../../bin/volc/', import.meta.url));
export const binary = (name) => path.join(binDir, name + (process.platform === 'win32' ? '.exe' : ''));
const tools = ['ve', 've-tos-cli', 'lite-tos-link'];
const fail = (msg) => {
  throw new Error(msg);
};
function safeBin(name) {
  const f = binary(name);
  if (!fs.statSync(f, { throwIfNoEntry: false })?.isFile())
    fail('缺少 ' + name + '，请运行 npm run setup:doubao。');
  return f;
}

// CLI state is specific to this workbench. Do not inherit unrelated profiles, keys, or debug flags.
function envFor(home) {
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    NO_COLOR: '1',
  };
  for (const k of [
    'PATH',
    'LANG',
    'LC_ALL',
    'SystemRoot',
    'WINDIR',
    'PATHEXT',
    'TMPDIR',
    'TEMP',
    'TMP',
    'USER',
    'LOGNAME',
    'SHELL',
  ])
    if (process.env[k]) env[k] = process.env[k];
  return env;
}
// Only credentials and read-only operations can be retried here, never a billable submit or a store write.
export async function readWithRetry(tool, args, invoke, wait = pause) {
  const safe =
    tool === 'lite-tos-link' ||
    (tool === 've' &&
      [
        'sts/GetCallerIdentity',
        'speechsaasprod/ServiceStatus',
        'speechsaasprod/ListAPIKeys',
        'billing/QueryBalanceAcct',
        'speechsaasprod/ResourcePacksStatus',
      ].includes(args.slice(0, 2).join('/'))) ||
    (tool === 've-tos-cli' &&
      ['acl/get', 'policy/get', 'lifecycle/get', 'bucket/head', 'object/list'].includes(
        args.slice(0, 2).join('/')
      ));
  const delays = [800, 2400];
  for (let attempt = 0; ; attempt++) {
    try {
      return await invoke();
    } catch (err) {
      if (!safe || err.code !== 'TEMPORARY' || attempt >= delays.length) throw err;
      await wait(delays[attempt]);
    }
  }
}

function call(home, tool, args, reason, opts) {
  return readWithRetry(tool, args, () => callOnce(home, tool, args, reason, opts));
}
function callOnce(home, tool, args, reason, { input = '', missing = false, timeout = 45000 } = {}) {
  const exe = safeBin(tool);
  return new Promise((resolve, reject) => {
    const child = execFile(
      exe,
      args,
      {
        cwd: home,
        env: envFor(home),
        encoding: 'utf8',
        timeout,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, out, err) => {
        // Never forward CLI output, stderr, request bodies, signed URLs or credentials to callers.
        let json;
        try {
          json = JSON.parse(out.trim() || err.trim());
        } catch {}
        if (missing && json?.status_code === 404) return resolve(null);
        if (error || json === undefined || json?.success === false || json?.ResponseMetadata?.Error) {
          const status = json?.status_code;
          if (tool === 'lite-tos-link' && error?.code === 77)
            return reject(
              Object.assign(new Error('火山登录授权已失效，请重新授权，原专用桶可保留。'), {
                code: 'LOGIN_REQUIRED',
              })
            );
          const category = [
            json?.ec,
            json?.error?.category,
            json?.error?.kind,
            json?.ResponseMetadata?.Error?.Code,
          ]
            .filter((v) => typeof v === 'string')
            .join(' ');
          if (
            error?.killed ||
            (tool === 'lite-tos-link' && error?.code === 75) ||
            [408, 429, 500, 502, 503, 504].includes(status) ||
            /timeout|network|connection|throttl|dns|timedout/i.test(category)
          )
            return reject(
              Object.assign(new Error('火山服务暂时不可达。请检查网络后用原任务再试，登录和专用桶已保留。'), {
                code: 'TEMPORARY',
              })
            );
          const badge = Number.isInteger(status) ? ' HTTP ' + status : '';
          return reject(new Error(reason + badge + '。请核对登录状态、项目和权限。'));
        }
        resolve(json);
      }
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
export const verifyLink = (raw, bucket, key) => {
  if (!STORE.test(bucket) || !OBJECT.test(key)) fail('对象路径不匹配。');
  let u;
  try {
    u = new URL(raw);
  } catch {
    fail('临时链接格式错误。');
  }
  if (
    u.origin !== 'https://' + bucket + '.' + HOST ||
    u.pathname !== '/' + key ||
    u.username ||
    u.password ||
    u.hash ||
    u.searchParams.get('X-Tos-SignedHeaders') !== 'host' ||
    !u.searchParams.has('X-Tos-Signature')
  )
    fail('临时链接校验失败。');
  return raw;
};

export function createVolc(dataDir) {
  const home = configHome(dataDir);
  const file = path.join(home, 'workspace.json');
  const session = path.join(home, 'login-ok');
  const env = envFor(home);
  const prefs = () => readJsonSafe(file);
  function current() {
    const cfg = prefs();
    if (!cfg || !STORE.test(cfg.bucket) || cfg.created !== true)
      fail('还没有专用私有桶，请先按豆包配置指引初始化。');
    return cfg;
  }
  const veArgs = ['--profile', PROFILE, '--region', REGION];
  const tosArgs = [...veArgs, '--auth-mode', 'unified', '--endpoint', 'https://' + HOST, '--output', 'json'];
  async function tos(args, reason, opts) {
    const r = await readWithRetry('ve-tos-cli', args, () =>
      callOnce(home, 've-tos-cli', [...tosArgs, ...args], reason, opts)
    );
    if (r === null) return null;
    if (!r?.success || r?.data?.dry_run) fail(reason + '。未确认已执行。');
    return r.data;
  }
  function checkTools() {
    for (const tool of tools) safeBin(tool);
  }
  function login(logout = false) {
    ensureDir(home, 0o700);
    if (!logout) fs.rmSync(session, { force: true });
    const r = spawnSync(
      safeBin('ve'),
      logout ? ['logout', '--profile', PROFILE] : ['login', ...veArgs, '--lang', 'ZH'],
      { env, cwd: home, stdio: 'inherit', windowsHide: true }
    );
    if (r.status !== 0) fail(logout ? '本机退出失败。' : '需要本人完成火山引擎授权。');
    if (logout) {
      useLocal(dataDir);
      fs.rmSync(session, { force: true });
    }
  }
  async function refresh() {
    if (!fs.existsSync(path.join(home, '.volcengine', 'config.json')))
      fail('尚未登录豆包工作台，请运行 node scripts/doubao.mjs login。');
    const result = await call(
      home,
      'lite-tos-link',
      [],
      '无法静默续期，请检查网络和官方授权；仅授权失效后才需要重新登录',
      { input: JSON.stringify({ Action: 'session' }) }
    );
    if (result?.ready !== true) fail('无法验证本机登录状态，请检查官方授权。');
    return { ready: true, renewed: result.renewed === true, saved: result.saved === true };
  }
  async function identity() {
    ensureDir(home, 0o700);
    const r = await call(
      home,
      've',
      ['sts', 'GetCallerIdentity', ...veArgs, '--output', 'json'],
      '请先运行 node scripts/doubao.mjs login'
    );
    const id = r?.Result?.AccountId ?? r?.AccountId;
    if (!id) fail('未能验证登录状态。');
    const principal = createHash('sha256')
      .update(JSON.stringify(['default', String(id), String(r.Result?.IdentityId ?? '')]))
      .digest('hex');
    const cfg = prefs();
    if (cfg?.principal && cfg.principal !== principal)
      fail('登录身份与该工作台原来绑定的账号不一致，未自动上传，也没有更换存储配置。');
    atomicWriteJson(session, { checkedAt: Date.now() }, 0o600);
    return principal;
  }
  async function service() {
    const r = await call(
      home,
      've',
      [
        'speechsaasprod',
        'ServiceStatus',
        '--ProjectName',
        'default',
        '--ResourceID',
        RESOURCE,
        ...veArgs,
        '--output',
        'json',
      ],
      '无法核实默认项目的豆包语音服务状态'
    );
    return { active: r?.Result?.Status === 'active' };
  }
  async function voiceKey() {
    // Keep the selected API key in this process only. No raw CLI output goes to the agent.
    const result = await call(
      home,
      've',
      [
        'speechsaasprod',
        'ListAPIKeys',
        '--ProjectName',
        'default',
        '--OnlyAvailable',
        'true',
        ...veArgs,
        '--output',
        'json',
        '--query',
        'Result.APIKeys[0].APIKey',
      ],
      '无法使用默认项目的语音密钥'
    );
    if (typeof result !== 'string' || !/^[!-~]{8,512}$/.test(result) || result.includes('***'))
      fail('默认项目没有可用的豆包语音 API Key。请本人在官方控制台核对。');
    return result;
  }
  async function verify(cfg) {
    const uri = 'tos://' + cfg.bucket;
    const acl = (await tos(['acl', 'get', uri], '无法核对存储权限')).body;
    if (
      !acl?.owner?.id ||
      !acl.grants?.length ||
      !acl.grants.every((g) => g.grantee?.id === acl.owner.id && g.grantee?.type === 'CanonicalUser')
    )
      fail('存储桶需要仅桶主可访问，已停止。');
    const policy = await tos(['policy', 'get', uri], '无法核对桶策略', { missing: true });
    if (policy !== null) fail('该桶有额外策略，未使用。');
    const rule = (await tos(['lifecycle', 'get', uri], '无法读取过期规则')).body;
    if (!rule?.rules?.some((v) => v.prefix === 'asr/' && v.expiration?.days === 1 && v.status === 'Enabled'))
      fail('未确认临时对象过期清理规则。');
  }
  async function quota() {
    await refresh();
    await identity();
    const [usage, bill, enabled] = await Promise.all([
      call(
        home,
        've',
        [
          'speechsaasprod',
          'ResourcePacksStatus',
          '--body',
          JSON.stringify({
            ProjectName: 'default',
            ResourceIDs: [RESOURCE],
            Types: ['prepaid'],
            PageNumber: 1,
            PageSize: 50,
          }),
          ...veArgs,
          '--output',
          'json',
        ],
        '无法查询资源包'
      ).catch(() => null),
      call(home, 've', ['billing', 'QueryBalanceAcct', ...veArgs, '--output', 'json'], '无法查询余额').catch(
        () => null
      ),
      service().catch(() => null),
    ]);
    const summary = {
      packs: summarizePacks(usage?.Result, RESOURCE),
      balance: balanceStatus(bill?.Result),
      pendingBill: bill?.Result?.ArrearsBalance == null ? null : Number(bill.Result.ArrearsBalance) > 0,
      active: enabled?.active ?? null,
    };
    return { ...summary, message: describeQuota(summary) };
  }
  async function verifyAccount() {
    const auth = await refresh();
    const principal = await identity();
    if (!(await service()).active) fail('默认项目的录音文件识别 2.0 不可用，请核对开通和费用状态。');
    await voiceKey();
    const cfg = prefs();
    if (cfg) await verify(current());
    return { auth, principal, bucketChecked: !!cfg };
  }
  async function setDefault(enabled) {
    if (!enabled) {
      useLocal(dataDir);
      return;
    }
    const { principal } = await verifyAccount();
    const cfg = current();
    if (!cfg.principal) atomicWriteJson(file, { ...cfg, principal }, 0o600);
    if (selection(dataDir) !== 'doubao') recordConsent(dataDir, current());
  }
  async function beforeTransfer() {
    await refresh();
    await identity();
  }
  async function ensureLogin() {
    if (fs.existsSync(session) && fs.existsSync(path.join(home, '.volcengine', 'config.json'))) {
      let valid = false;
      try {
        await refresh();
        valid = true;
      } catch (err) {
        if (err.code !== 'LOGIN_REQUIRED') throw err;
      }
      if (valid) {
        await identity();
        return { reused: true };
      }
    }
    login();
    await identity();
    return { reused: false };
  }
  async function prepare() {
    checkTools();
    await refresh();
    const principal = await identity();
    if (!(await service()).active)
      fail('默认项目的豆包录音文件识别 2.0 尚未显示已启用，请核对试用与服务状态。');
    await voiceKey();
    if (fs.existsSync(file)) {
      await verify(current());
      return;
    }
    const opt = { cwd: home, env, stdio: 'ignore', timeout: 20000, windowsHide: true };
    for (const [k, v] of [
      ['auth_mode', 'unified'],
      ['region', REGION],
      ['endpoint', 'https://' + HOST],
    ]) {
      if (spawnSync(safeBin('ve-tos-cli'), ['--profile', PROFILE, 'config', 'set', k, v], opt).status !== 0)
        fail('初始化 TOS 专用配置失败。');
    }
    const cfg = { bucket: 'lite-asr-' + randomBytes(10).toString('hex'), created: true, principal };
    const uri = 'tos://' + cfg.bucket;
    if ((await tos(['bucket', 'head', uri], '无法核实新桶名称', { missing: true })) !== null)
      fail('生成的名称已存在，不会复用。');
    await tos(['mb', uri, '--acl', 'private', '--storage-class', 'STANDARD'], '建桶失败');
    atomicWriteJson(file, cfg, 0o600);
    const rules = {
      Rules: [{ ID: 'lite-expire', Prefix: 'asr/', Status: 'Enabled', Expiration: { Days: 1 } }],
    };
    await tos(
      ['lifecycle', 'set', uri, '--config', JSON.stringify(rules)],
      '设置过期规则失败，请清理此次新桶'
    );
    await verify(cfg);
  }
  async function cleanup() {
    await beforeTransfer();
    const cfg = current(),
      uri = 'tos://' + cfg.bucket;
    const list = await tos(['object', 'list', uri, '--max-keys', '1'], '清理前无法检查桶是否为空');
    if (
      list?.is_truncated !== false ||
      list.key_count !== 0 ||
      list.contents?.length ||
      list.common_prefixes?.length
    )
      fail('无法确认专用桶为空，已停止。');
    await tos(['rb', uri, '--force', '--confirm', uri], '删除空桶失败');
    let confirmations = 0;
    for (const ms of [800, 1500, 2500, 4000, 5000, 5000, 8000]) {
      await pause(ms);
      const exists = await tos(['bucket', 'head', uri], '清理复核失败', { missing: true });
      if (
        !exists &&
        (await tos(['object', 'list', uri, '--max-keys', '1'], '空桶复核失败', { missing: true })) === null
      )
        confirmations++;
      else confirmations = 0;
      if (confirmations >= 2) {
        useLocal(dataDir);
        fs.unlinkSync(file);
        return;
      }
    }
    fail('需要在 TOS 复核空桶删除结果。');
  }
  function uri(cfg, key) {
    if (!OBJECT.test(key) || cfg.bucket !== current().bucket) fail('仅允许操作工作台自己的临时音频。');
    return 'tos://' + cfg.bucket + '/' + key;
  }
  return {
    login,
    identity,
    refresh,
    ensureLogin,
    verifyAccount,
    beforeTransfer,
    quota,
    setDefault,
    voiceKey,
    service,
    prepare,
    cleanup,
    verify,
    current,
    status() {
      const cfg = prefs();
      return {
        defaultProviderId: selection(dataDir),
        installed: tools.every((k) => fs.existsSync(binary(k))),
        bucketReady: !!(STORE.test(cfg?.bucket) && cfg.created),
        hasSession: fs.existsSync(session) && fs.existsSync(path.join(home, '.volcengine', 'config.json')),
      };
    },
    async put(cfg, key, file) {
      await tos(
        [
          'object',
          'upload',
          uri(cfg, key),
          '--body',
          path.resolve(file),
          '--content-type',
          'audio/wav',
          '--acl',
          'private',
        ],
        '音频上传失败',
        { timeout: 1800000 }
      );
    },
    async remove(cfg, key) {
      await tos(
        ['object', 'delete', uri(cfg, key), '--force', '--confirm', uri(cfg, key)],
        '清理临时音频失败'
      );
    },
    async sign(cfg, key) {
      uri(cfg, key);
      const url = await call(home, 'lite-tos-link', [], '生成临时链接失败', {
        input: JSON.stringify({ key, bucket: cfg.bucket }),
      });
      return verifyLink(url, cfg.bucket, key);
    },
  };
}
