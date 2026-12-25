import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { extractAsrWav } from './extract.mjs';
import { atomicWriteJson, readJsonSafe } from '../../core/config.mjs';
import { installed, fileHash, modelName } from './model.mjs';

const run = promisify(execFile);
const worker = fileURLToPath(new URL('./run-local.mjs', import.meta.url));
const setupHint = '本机识别尚未就绪。请在 AI Cut 目录运行 npm run setup。';

function command(template) {
  if (!template) return [process.execPath, worker, '{audio}', '{out}'];
  const parts = template.startsWith('[')
    ? JSON.parse(template)
    : (template.match(/"[^"]*"|'[^']*'|[^\s]+/g) || []).map((s) => s.replace(/^(['"])(.*)\1$/, '$2'));
  if (
    !Array.isArray(parts) ||
    parts.some((s) => typeof s !== 'string') ||
    !parts[0] ||
    !['{audio}', '{out}'].every((key) => parts.slice(1).some((s) => s.includes(key)))
  )
    throw new Error('JACKAICUT_LOCAL_ASR_CMD 需包含本机程序、{audio} 和 {out}。');
  return parts;
}

export class LocalCommandAsrProvider {
  constructor(dataDir) {
    this.id = 'local';
    this.template = (process.env.JACKAICUT_LOCAL_ASR_CMD || '').trim();
    this.label = this.template ? '自定义本机转写' : '本机转写 · Paraformer';
    this.cache = path.join(dataDir, 'cache', 'local-asr');
  }

  async preflight({ verify = false } = {}) {
    const custom = Boolean(this.template);
    try {
      command(this.template);
      if (!custom) {
        if (!installed()) throw new Error(setupHint);
        if (verify) await run(process.execPath, [worker, '--check'], { windowsHide: true, timeout: 60000 });
      }
      return {
        providerId: this.id,
        configured: true,
        custom,
        message: custom ? '已检查自定义命令格式，需用自己的素材验证识别。' : this.label,
      };
    } catch (error) {
      return {
        providerId: this.id,
        configured: false,
        custom,
        message: error.stderr?.trim().slice(0, 250) || error.message,
      };
    }
  }

  async transcribe({
    mediaPath,
    sourceLabel = '本机识别',
    range,
    force = false,
    cacheOnly = false,
    onProgress = () => {},
  }) {
    onProgress({ stage: 'extracting', detail: '正在本机提取音频…' });
    const prepared = extractAsrWav(mediaPath, range);
    const outJson = path.join(path.dirname(prepared.wavPath), 'transcript.json');
    try {
      // Content + selected backend. A cached segment is always relative to the supplied WAV.
      const digest = createHash('sha256')
        .update(JSON.stringify(['v1', this.template || modelName, await fileHash(prepared.wavPath)]))
        .digest('hex');
      const file = path.join(this.cache, digest + '.json');
      const hit = !force && readJsonSafe(file);
      if (hit?.durationMs === prepared.durationMs && hit.words?.length && hit.sentences?.length) {
        onProgress({ stage: 'cached', detail: '已复用本机识别缓存。' });
        return { transcript: { ...hit, sourceLabel }, providerId: this.id, cached: true };
      }
      if (cacheOnly) throw new Error('没有可复用的逐字稿或本机缓存，未运行识别。');
      const status = await this.preflight();
      if (!status.configured) throw new Error(status.message);
      onProgress({ stage: 'transcribing', detail: '正在使用' + this.label + '…' });
      const [bin, ...args] = command(this.template);
      const expanded = args.map((part) =>
        part.replace(/\{audio\}|\{out\}/g, (k) => (k === '{audio}' ? prepared.wavPath : outJson))
      );
      try {
        await run(bin, expanded, { windowsHide: true, timeout: Math.max(1800000, prepared.durationMs * 3) });
      } catch (err) {
        const info = err.killed
          ? '进程超时'
          : err.stderr?.trim().slice(-500) || err.code || err.signal || '进程异常退出';
        throw new Error('本机转写失败。' + info);
      }

      if (!fs.existsSync(outJson)) {
        throw new Error('本地 ASR 命令执行完成但未生成输出 JSON 文件。');
      }
      const parsed = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      if (!Array.isArray(parsed.words) || !parsed.words.length) {
        throw new Error('本地 ASR 输出缺少有效的 words 字词级时间戳数组。');
      }

      const words = parsed.words.map((w, idx) => ({
        id: String(w.id || `w_${String(idx + 1).padStart(5, '0')}`),
        index: idx,
        text: String(w.text ?? ''),
        punctuation: String(w.punctuation ?? ''),
        beginMs: Math.max(0, Math.round(Number(w.beginMs ?? 0))),
        endMs: Math.min(prepared.durationMs, Math.round(Number(w.endMs))),
        sentenceId: String(w.sentenceId || 's_0001'),
      }));

      const ids = new Set();
      for (const [i, w] of words.entries()) {
        if (
          !w.text.trim() ||
          ids.has(w.id) ||
          !Number.isFinite(w.endMs) ||
          !Number.isFinite(w.beginMs) ||
          w.endMs <= w.beginMs ||
          w.beginMs < (words[i - 1]?.beginMs ?? 0) ||
          w.beginMs >= prepared.durationMs ||
          parsed.words[i].beginMs == null ||
          parsed.words[i].endMs == null
        ) {
          throw new Error(`第 ${i + 1} 个字词编号重复或时间无效。`);
        }
        ids.add(w.id);
      }
      const sentences =
        Array.isArray(parsed.sentences) && parsed.sentences.length
          ? parsed.sentences
          : [
              {
                id: 's_0001',
                beginMs: words[0].beginMs,
                endMs: words[words.length - 1].endMs,
                text: words.map((w) => `${w.text}${w.punctuation}`).join(''),
                wordIds: words.map((w) => w.id),
              },
            ];

      const sentenceOrder = sentences.flatMap((s) => s.wordIds || []);
      if (sentenceOrder.length !== words.length || words.some((w, i) => w.id !== sentenceOrder[i])) {
        throw new Error('分句需要按原顺序引用全部字词编号。');
      }

      const transcript = {
        id: `tr_${randomUUID().slice(0, 8)}`,
        providerId: this.id,
        model: parsed.model || 'local-custom',
        sourceLabel,
        durationMs: prepared.durationMs,
        language: parsed.language || 'zh-CN',
        createdAt: new Date().toISOString(),
        sentences,
        words,
      };
      // Cache writes are optional; a storage problem must not discard the transcript.
      try {
        atomicWriteJson(file, { ...transcript, sourceLabel: undefined }, 0o600);
      } catch {
        onProgress({ stage: 'cache', detail: '本机缓存写入失败，本次识别结果仍可用。' });
      }
      return { transcript, cached: false, providerId: this.id };
    } finally {
      prepared.cleanup();
    }
  }
}
