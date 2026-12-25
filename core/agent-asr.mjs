import {effectiveSettings} from '../providers/asr/preferences.mjs';
import fs from 'node:fs';
import { getEffectiveTranscript, renderWords } from './transcript.mjs';
import { letters } from '../public/anchors.mjs';

// CLI, MCP and the web prompt use the same defaults, even on a fresh install.
export const agentAsrPolicy = Object.freeze({ defaultProviderId: 'local', onDevice: true, optionalProviderId:'doubao', requiresUploadConsent:true, fullRequiredAboveMs: 600_000 });

export function currentPolicy(registry) {
  return registry?.defaultProviderId === 'doubao'
    ? {...agentAsrPolicy, defaultProviderId:'doubao', optionalProviderId:'local', onDevice:false, requiresUploadConsent:false, savedUploadConsent:true}
    : agentAsrPolicy;
}

function sourceRange({ startMs, endMs }, durationMs) {
  if (startMs === undefined && endMs === undefined) return;
  if (![startMs, endMs, durationMs].every(Number.isSafeInteger) ||
      startMs < 0 || endMs <= startMs || endMs > durationMs) {
    throw new Error('请同时指定原片起止毫秒，须为整数，且 0 ≤ startMs < endMs ≤ ' + durationMs + '。');
  }
  return { startMs, endMs };
}

function checkCoverage(tr, range) {
  const span = tr.sourceRange;
  if (span && range && (range.startMs < span.startMs || range.endMs > span.endMs)) {
    throw new Error('当前副本只有局部逐字稿，超出范围请回到原任务指定所需片段。');
  }
}

// Preserve the original sentence numbers and word IDs even in a filtered view.
export function readTranscript(task, options = {}) {
  const { view = 'corrected', fromSentence = 1, limit = 200, includeWords, query } = options;
  const tr = getEffectiveTranscript(task, view);
  if (!tr) throw new Error('该任务还没有逐字稿。请按所需范围执行转写。');
  const range = sourceRange(options, task.media.durationMs);
  checkCoverage(tr, range);
  if (![fromSentence, limit].every(n => Number.isSafeInteger(n) && n >= 1)) throw new Error('起点和条数须为正整数。');
  const needle = letters(query);
  if (query !== undefined && (typeof query !== 'string' || !needle)) throw new Error('请指定要查找的原话。');
  const byId = range || includeWords ? new Map(tr.words.map(w => [w.id, w])) : null;
  const start = fromSentence - 1;
  const rows = [];
  let matched = 0;
  for (const [i, s] of tr.sentences.entries()) {
    if (range && (s.endMs <= range.startMs || s.beginMs >= range.endMs)) continue;
    const words = range && s.wordIds.map(id => byId.get(id)).filter(w =>
      w && w.endMs > range.startMs && w.beginMs < range.endMs);
    if (range && !words.length) continue;
    const text = range ? renderWords(words) : s.text;
    if (needle && !letters(text).includes(needle)) continue;
    if (++matched <= start || rows.length === limit) continue;
    rows.push({ sentenceNumber: i + 1, id: s.id, text,
      beginMs: range ? words[0].beginMs : s.beginMs, endMs: range ? words.at(-1).endMs : s.endMs,
      ...(includeWords ? { words: words ?? s.wordIds.map(id => byId.get(id)).filter(Boolean) } : {}) });
  }
  return {
    taskId: task.id, taskName: task.name, taskUpdatedAtMs: task.updatedAtMs,
    transcriptView: view, transcriptRange: tr.sourceRange, range, orientation: task.media.orientation,
    width: task.media.width, height: task.media.height,
    subtitleMaxChars: task.subtitleSettings?.maxChars || task.media.defaultMaxChars || 16,
    totalSentences: tr.sentences.length, matchedSentences: matched, hasMore: start + rows.length < matched,
    sentences: rows,
  };
}

// The provider cache stays clip-relative. Apply the source offset once, on a new object.
function atSourceTimes(tr, range, durationMs) {
  const shift = ms => Math.min(range.endMs, range.startMs + ms);
  const words = tr.words.map(w => ({ ...w, beginMs: shift(w.beginMs), endMs: shift(w.endMs) }));
  if (words.some(w => !(w.endMs > w.beginMs))) throw new Error('片段的字词时间无效，请检查识别结果。');
  const sentences = tr.sentences.map(s => ({ ...s, beginMs: shift(s.beginMs), endMs: shift(s.endMs) }));
  if (words.length && !sentences.length) {
    sentences.push({ id: 's_0001', beginMs: words[0].beginMs, endMs: words.at(-1).endMs,
      text: renderWords(words), wordIds: words.map(w => w.id) });
  }
  return { ...tr, words, sentences, durationMs, sourceRange: range };
}

export async function transcribeSource(store, registry, input, onProgress) {
  const { taskId, mediaPath, providerId:requestedProvider, full, force, saveRangeCopy, includeWords, cacheOnly, allowUpload:requestedConsent, ...times } = input;
  const {providerId, allowUpload} = effectiveSettings(registry,{providerId:requestedProvider,allowUpload:requestedConsent,cacheOnly});
  if (Object.keys(times).some(k => !['startMs','endMs'].includes(k)) ||
      [full, force, saveRangeCopy, includeWords, cacheOnly, allowUpload].some(v => v !== undefined && typeof v !== 'boolean')) {
    throw new Error('识别参数无效，请检查时间范围和选项。');
  }
  if ((taskId !== undefined && (typeof taskId !== 'string' || !taskId.trim())) ||
      (mediaPath !== undefined && (typeof mediaPath !== 'string' || !mediaPath.trim())) ||
      Boolean(taskId) === Boolean(mediaPath)) throw new Error('请指定一个任务 ID 或一个媒体文件。');
  if (!['local','local-command','doubao'].includes(providerId)) throw new Error('仅支持 local 或 doubao。');
  if (allowUpload && (providerId!=='doubao'||cacheOnly)) throw new Error('上传授权只能用于豆包，在仅用缓存时不可用。');
  const original = taskId ? store.getTask(taskId) : null;
  const media = original?.media ?? store.probeMedia(mediaPath);
  const range = sourceRange(times, media.durationMs);
  if (range && full) throw new Error('片段和全片识别不能同时指定。');
  if (saveRangeCopy && (!range || !original || original.transcript)) {
    throw new Error('局部副本仅用于缺稿的视频任务。已有稿直接按时间读取，编辑时用原任务生成副本。');
  }
  const existing = original?.transcript;
  const report = (task, result) => ({
    ok: true, taskId: task.id, taskUpdatedAtMs: task.updatedAtMs, providerId: result.providerId,
    cached: result.cached, ...(result.cleanupWarning ? {cleanupWarning:result.cleanupWarning}:{}),
    transcriptRange: task.transcript?.sourceRange, sourceDurationMs: media.durationMs,
    sentenceCount: task.transcript.sentences.length, wordCount: task.transcript.words.length,
  });
  if (existing && !force && (range || !existing.sourceRange)) {
    const result = report(original, { providerId: original.providerId, cached: true });
    return { ...result, reusedTranscript: true,
      ...(range ? readTranscript(original, { ...range, includeWords, limit: Number.MAX_SAFE_INTEGER }) : {}) };
  }
  if (providerId==='doubao' && !cacheOnly && allowUpload!==true) throw new Error('尚未授权音频上传和可能的费用。');
  if (!media.hasAudio || !media.durationMs) throw new Error('素材没有有效音轨。');
  const implicitFull = !range || (range.startMs === 0 && range.endMs === media.durationMs);
  const needsScope = !range && (!original || existing?.sourceRange);
  if (!full && (needsScope || (implicitFull && media.durationMs > agentAsrPolicy.fullRequiredAboveMs))) {
    throw Object.assign(new Error('请指定原片起止毫秒 startMs、endMs。只有明确需要整条时才传 --full（MCP full:true）。'),
      { code: 'ASR_SCOPE_REQUIRED' });
  }
  if (cacheOnly && force) throw new Error('只读缓存时不能强制识别。');
  const provider = registry.get(providerId);
  if (original && media.sizeBytes !== undefined && fs.statSync(media.path).size !== media.sizeBytes) {
    throw new Error('导入后源文件发生变化，请重新确认素材和时间范围。');
  }
  const result = await provider.transcribe({ mediaPath: media.path, sourceLabel: original?.name || media.fileName,
    range, force, cacheOnly, allowUpload, onProgress });
  if (range) result.transcript = atSourceTimes(result.transcript, range, media.durationMs);
  if (original && (!range || saveRangeCopy)) {
    const saved = store.saveTranscript(original, result);
    return { ...report(saved, result), ...(range ? { range, sourceTaskId: original.id } : {}) };
  }
  // A read-only lookup must never attach a partial transcript to the source task.
  const preview = { media, transcript: result.transcript };
  const page = readTranscript(preview, { ...range, includeWords, limit: Number.MAX_SAFE_INTEGER });
  return { ...report(preview, result), ...page, taskId: original?.id, taskUpdatedAtMs: original?.updatedAtMs,
    readOnly: true, wordIdsEditable: false };
}
