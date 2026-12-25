import path from 'node:path';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { review, effective, sourceBlock } from './edit.mjs';
import { ensureDir } from './config.mjs';
import { runFfmpeg } from './render.mjs';
import { generateSrt, displayCharWidth } from './transcript.mjs';

export function detailOf(task, activeJob) {
  const result = { task, activeJob: activeJob || null, plan: null, subtitles: [], effectiveTranscript: null };
  if (!task.transcript?.words?.length) return result;
  const tr = effective(task);
  const { plan, subtitles } = review(task);
  const withWidth = c => ({ ...c, width: displayCharWidth(c.text) });
  return {
    ...result, effectiveTranscript: tr, subtitles: subtitles.map(withWidth),
    defaultSubtitles: review(task, { defaults: true }).subtitles.map(withWidth),
    editingSubtitles: review(task, { includeHidden: true }).subtitles,
    sourceSubtitles: review(task, { source: true }).subtitles,
    sourceEditing: review(task, { source: true, includeHidden: true }).subtitles,
    sourceBlock: sourceBlock(tr),
    plan: { summary: plan.summary, segments: plan.segments.map(({ words, customSubtitleCues, ...rest }) => rest) },
  };
}

export function textExport(task, kind, view) {
  const tr = view === 'raw' ? task.transcript : effective(task);
  const { plan, subtitles } = review(task);
  const sentences = tr.sentences.filter(s => s.text.trim());
  const blocks = task.cutDraft?.blocks || [];
  switch (kind) {
    case 'sentences.txt': return sentences.map(s => s.text).join('\n');
    case 'sentences.srt': return generateSrt(sentences.map(s => ({ ...s, startMs: s.beginMs })));
    case 'draft.txt': return task.cutDraft?.manuscript ?? blocks.map(b => b.text).join('\n');
    case 'source.srt': return generateSrt(review(task, { source: true }).subtitles);
    case 'subtitles.txt': return subtitles.map(c => c.text).join('\n');
    case 'subtitles.srt': return generateSrt(subtitles);
    case 'timeline.json': return JSON.stringify({
      version: 1, taskId: task.id, name: task.name, updatedAtMs: task.updatedAtMs,
      source: task.media.fileName, summary: plan.summary,
      segments: plan.segments.map(({ words, customSubtitleCues, ...s }) => s), subtitles,
    }, null, 2);
    default: throw new Error('未知的导出类型。');
  }
}

const running = new Map();
// Proxies are optional and local. Cache by media identity so copies share the same preview.
export async function previewProxy(store, task) {
  const file = task.media.path;
  const stat = fs.statSync(file);
  const key = createHash('sha256').update(JSON.stringify([file, stat.size, stat.mtimeMs])).digest('hex');
  const dir = ensureDir(path.join(store.cacheDir, 'preview'));
  const dest = path.join(dir, key + '.mp4');
  if (fs.existsSync(dest)) return dest;
  if (!running.has(key)) {
    const tmp = path.join(dir, randomUUID() + '.mp4');
    const job = runFfmpeg([
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-i', file, '-map', '0:v:0', '-map', '0:a:0?',
      '-vf', 'scale=960:960:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-g', '15', '-c:a', 'aac', '-ar', '48000', '-movflags', '+faststart', tmp,
    ]).then(() => fs.renameSync(tmp, dest)).finally(() => {
      running.delete(key);
      fs.rmSync(tmp, { force: true });
    });
    running.set(key, job);
  }
  await running.get(key);
  return dest;
}
