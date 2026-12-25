import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson, ensureDir } from '../../core/config.mjs';
import { extractAsrWav } from './extract.mjs';
import { fileHash } from './model.mjs';
import { createVolc, RESOURCE, verifyLink } from './volc.mjs';
import { normalizeVolcSeedAsrResult } from './doubao-normalize.mjs';

const SPEECH = 'https://openspeech.bytedance.com/api/v3/auc/bigmodel/';
const rejectUpload =
  '豆包会将所选音频暂存到你的私有桶并消耗识别额度。确认本次范围和费用后使用 --provider doubao --allow-upload。';
const cleanWarning = '未确认临时音频已删除，请恢复同一存储授权并重试清理。';
const requestIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
class SpeechError extends Error {
  constructor(message, terminal = false) {
    super(message);
    this.terminal = terminal;
  }
}
async function speech(request, apiKey, id, url) {
  const submit = !!url;
  const body = submit
    ? {
        user: { uid: 'jackaicut-lite' },
        audio: { url, format: 'wav', rate: 16000, bits: 16, channel: 1 },
        request: {
          model_name: 'bigmodel',
          enable_itn: true,
          enable_punc: true,
          enable_ddc: false,
          show_utterances: true,
        },
      }
    : {};
  let r;
  try {
    r = await request(SPEECH + (submit ? 'submit' : 'query'), {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': apiKey,
        'X-Api-Resource-Id': RESOURCE,
        'X-Api-Request-Id': id,
        ...(submit ? { 'X-Api-Sequence': '-1' } : {}),
      },
      signal: AbortSignal.timeout(60000),
      body: JSON.stringify(body),
    });
  } catch {
    throw new SpeechError('豆包请求结果未知，已记住原任务。使用相同素材续查，勿重新提交。');
  }
  const code = r.headers.get('X-Api-Status-Code') || '';
  if (r.ok && code === '20000000' && !submit) {
    try {
      return await r.json();
    } catch {
      throw new SpeechError('语音响应无法解析，稍后续查原任务。');
    }
  }
  await r.body?.cancel().catch(() => {});
  if (r.ok && code === '20000000' && submit) return true;
  if (!submit && r.ok && ['20000001', '20000002'].includes(code)) return null;
  const badge = /^\d{5,12}$/.test(code) ? code : 'HTTP ' + r.status;
  const terminal =
    (submit && r.status >= 400 && r.status < 500 && ![408, 409, 429].includes(r.status)) ||
    (r.ok && /^4\d{7}$/.test(code));
  throw new SpeechError(
    '豆包' +
      (submit ? '提交' : '查询') +
      '未通过（' +
      badge +
      '）。' +
      (terminal
        ? '请在「额度与设置」或 node scripts/doubao.mjs quota 核对服务和余额，再检查音轨与权限。'
        : '已保留原任务编号，稍后续查，不要重复提交。'),
    terminal
  );
}

async function validateDownload(request, link, file) {
  const plain = new URL(link);
  plain.search = '';
  try {
    const check = async (url) =>
      request(url, {
        method: 'GET',
        headers: { Range: 'bytes=0-31' },
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      });
    const denied = await check(plain.href);
    await denied.body?.cancel().catch(() => {});
    if (![401, 403, 404].includes(denied.status)) throw new Error();
    const valid = await check(link);
    if (![200, 206].includes(valid.status)) {
      await valid.body?.cancel().catch(() => {});
      throw new Error();
    }
    const expected = Buffer.alloc(32);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, expected, 0, 32, 0);
    } finally {
      fs.closeSync(fd);
    }
    const reader = valid.body.getReader();
    let actual = Buffer.alloc(0);
    try {
      while (actual.length < 32) {
        const { value, done } = await reader.read();
        if (done) break;
        actual = Buffer.concat([actual, Buffer.from(value.subarray(0, 32 - actual.length))]);
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (!actual.equals(expected)) throw new Error();
  } catch {
    throw new Error('私有存储或临时链接读回未通过，未向豆包提交。');
  }
}

function validateTranscript(body, durationMs, secret) {
  let doc;
  try {
    doc = normalizeVolcSeedAsrResult(body, '', durationMs);
    if (
      doc.words.some(
        (w, i) =>
          !Number.isSafeInteger(w.beginMs) ||
          !Number.isSafeInteger(w.endMs) ||
          w.beginMs < 0 ||
          w.endMs <= w.beginMs ||
          w.beginMs >= durationMs ||
          w.endMs > durationMs + 1000 ||
          w.beginMs < (doc.words[i - 1]?.beginMs || 0)
      )
    )
      throw new Error();
    const serialized = JSON.stringify(doc);
    if (serialized.includes(secret) || /X-Tos-(?:Signature|Credential|Security-Token)=/i.test(serialized))
      throw new Error();
    doc.model = RESOURCE;
    doc.durationMs = durationMs;
  } catch {
    throw new SpeechError('豆包返回的逐字时间不完整或无效，已保留原任务。');
  }
  return doc;
}

// Lock only a single audio digest. Persist the request ID before sending the non-idempotent POST.
async function withLock(file, fn) {
  const lock = file + '.lock';
  try {
    fs.writeFileSync(lock, String(process.pid), { mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const pid = Number(fs.readFileSync(lock, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (e.code === 'ESRCH') {
          const renamed = lock + '.stale-' + randomUUID();
          fs.renameSync(lock, renamed);
          fs.rmSync(renamed, { force: true });
          return withLock(file, fn);
        }
      }
    }
    throw new Error('这段音频已有识别任务在运行，请勿重复提交。');
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

export function createDoubaoProvider(
  dataDir,
  { volc = createVolc(dataDir), request = fetch, pause = delay } = {}
) {
  const id = 'doubao',
    label = '豆包录音文件识别 2.0';
  return {
    id,
    label,
    mode: 'doubao',
    async preflight() {
      const s = volc.status();
      return {
        ...s,
        configured: s.installed && s.bucketReady && s.hasSession,
        requiresConsent: s.defaultProviderId!=='doubao',
        message: '使用个人火山引擎账号。服务就绪情况以实际调用为准。',
      };
    },
    async transcribe({
      mediaPath,
      sourceLabel = '',
      range,
      force = false,
      cacheOnly = false,
      allowUpload = false,
      onProgress = () => {},
    }) {
      if (!cacheOnly && allowUpload !== true) throw new Error(rejectUpload);
      const audio = extractAsrWav(mediaPath, range);
      try {
        if (fs.statSync(audio.wavPath).size >= 512000000)
          throw new Error('音频超过豆包标准版文件上限，请缩小范围。');
        const digest = await fileHash(audio.wavPath);
        const dir = ensureDir(path.join(dataDir, 'cache', 'doubao'), 0o700);
        const file = path.join(dir, digest + '.json');
        return await withLock(file, async () => {
          const save = (s) => atomicWriteJson(file, s, 0o600);
          let state;
          if (fs.existsSync(file)) {
            try {
              state = JSON.parse(fs.readFileSync(file, 'utf8'));
            } catch {
              throw new Error('语音任务记录不完整，未发起新提交。');
            }
            if (!state || !['put', 'pending', 'done', 'failed'].includes(state.phase))
              throw new Error('请检查原语音任务，未发起新提交。');
          }
          const result = (cached, warning) => ({
            providerId: id,
            transcript: { ...state.doc, sourceLabel },
            cached,
            ...(warning ? { cleanupWarning: warning } : {}),
          });
          const cleanup = async () => {
            if (!state?.object) return;
            try {
              await volc.remove({ bucket: state.bucket }, state.object);
              delete state.object;
              save(state);
            } catch {
              return cleanWarning;
            }
          };
          if (state?.phase === 'done' && !force) {
            const warning = cacheOnly ? (state.object ? cleanWarning : undefined) : await cleanup();
            return result(true, warning);
          }
          if (cacheOnly) throw new Error('没有可复用的豆包逐字稿，未联网。');
          if (state?.phase !== 'pending' && state?.object && (await cleanup())) throw new Error(cleanWarning);
          if (state?.phase === 'failed' && !force)
            throw new Error('上一次云端识别已失败，请检查后明确要求重转再加 --force。');
          if (state?.phase !== 'pending') volc.current();
          await volc.beforeTransfer?.();
          const apiKey = await volc.voiceKey();
          if (state?.phase === 'pending') {
            if (!requestIdPattern.test(state.id)) throw new Error('请求编号无效，请核对原任务。');
            onProgress({ stage: 'resuming', detail: '继续查询已提交的豆包任务，不重复上传。' });
          } else {
            const cfg = volc.current();
            await volc.verify(cfg);
            const object = 'asr/' + randomBytes(16).toString('hex') + '.wav';
            state = { phase: 'put', object, bucket: cfg.bucket, id: randomUUID() };
            save(state);
            let link;
            try {
              onProgress({ stage: 'uploading', detail: '临时上传选定范围的音频到个人私有桶。' });
              await volc.put(cfg, object, audio.wavPath);
              link = verifyLink(await volc.sign(cfg, object), cfg.bucket, object);
              await validateDownload(request, link, audio.wavPath);
            } catch (err) {
              const warning = await cleanup();
              throw new Error((warning || '') + '上传或临时读取检查失败，没有提交识别。请核对登录与私有桶。');
            }
            state.phase = 'pending';
            save(state);
            try {
              onProgress({ stage: 'submitting', detail: '向豆包提交录音文件识别 2.0。' });
              await speech(request, apiKey, state.id, link);
            } catch (e) {
              if (e.terminal) {
                state.phase = 'failed';
                save(state);
                const warning = await cleanup();
                if (warning) e.message += warning;
              }
              throw e;
            }
          }
          const end = Date.now() + 30 * 60 * 1000;
          try {
            while (Date.now() < end) {
              onProgress({ stage: 'transcribing', detail: '等待豆包返回字词时间。' });
              const body = await speech(request, apiKey, state.id);
              if (!body) {
                await pause(1800);
                continue;
              }
              let doc;
              try {
                doc = validateTranscript(body, audio.durationMs, apiKey);
              } catch (err) {
                // The remote job finished. Retain its ID to query the same result without retaining the object.
                const warning = await cleanup();
                if (warning) err.message += warning;
                throw err;
              }
              state = { ...state, phase: 'done', doc };
              save(state);
              const warning = await cleanup();
              return result(false, warning);
            }
            throw new SpeechError('本轮等待结束，使用相同素材续查，不会重复提交。');
          } catch (e) {
            if (e.terminal) {
              state.phase = 'failed';
              save(state);
              const warning = await cleanup();
              if (warning) e.message += warning;
            }
            throw e;
          }
        });
      } finally {
        audio.cleanup();
      }
    },
  };
}
