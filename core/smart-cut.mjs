import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { APP_NAME, DEFAULT_PORT, ensureDir } from './config.mjs';
import {effectiveSettings} from '../providers/asr/preferences.mjs';
import { agentAsrPolicy, transcribeSource } from './agent-asr.mjs';
import { getEffectiveTranscript } from './transcript.mjs';
import { renderSegmentBatch } from './render.mjs';
import { outline, brief } from './shortcuts.mjs';
import { inspectVoice } from './voice-track.mjs';
import { editTask, getDraft } from './edit.mjs';
import { checkOutputDir, outputDirOf } from './export-files.mjs';
import { ExportJobs } from './export-jobs.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

function checkSource(media) {
  const stat = fs.statSync(media.path, { throwIfNoEntry: false });
  if (
    !stat?.isFile() ||
    stat.size !== media.sizeBytes ||
    (media.mtimeMs !== undefined && stat.mtimeMs !== media.mtimeMs)
  ) {
    throw new Error('导入后素材已移动或发生变化，请重新指定文件：' + media.fileName);
  }
  if (!media.hasVideo || !media.width || !media.height || !media.durationMs || !media.hasAudio)
    throw new Error('智能剪辑需要有画面和音轨的口播视频：' + media.fileName);
}

// Match the specific recording, never a recent task or a similarly named file.
// Do not implicitly pick a user's edited copy when a file is dragged again.
function originalFor(store, entries, media) {
  const matches = (e) => {
    if (e.mediaPath === media.path) return true;
    if (e.mediaName.normalize() !== media.fileName.normalize()) return false;
    try {
      return fs.realpathSync.native(e.mediaPath) === fs.realpathSync.native(media.path);
    } catch {
      return false;
    }
  };
  const candidates = entries
    .filter((e) => !e.copiedFromTaskId && !e.transcriptRange && matches(e))
    .map((e) => store.getTask(e.id))
    .filter(
      (t) =>
        t.media.sizeBytes === media.sizeBytes &&
        (t.media.mtimeMs === undefined ? media.mtimeMs <= t.createdAtMs : media.mtimeMs === t.media.mtimeMs)
    );
  const ready = candidates.filter((t) => t.transcript);
  if (ready.length > 1) throw new Error('同一文件有多份原稿，请指定任务 ID：' + ready.map((t) => t.id).join('、'));
  return ready[0] ?? (candidates.length === 1 ? candidates[0] : undefined);
}

// Keep each recording's own ASR cache and move its anchors into the joined timeline once.
function combinedTranscript(tasks) {
  const words = [],
    sentences = [],
    clips = [];
  let cursor = 0;
  for (const [i, task] of tasks.entries()) {
    const tr = getEffectiveTranscript(task);
    const startMs = cursor,
      endMs = cursor + task.media.durationMs;
    const prefix = 'c' + (i + 1) + '_';
    const at = (ms) => Math.min(endMs, startMs + ms);
    clips.push({
      number: i + 1,
      taskId: task.id,
      fileName: task.media.fileName,
      startMs,
      endMs,
      firstSentence: sentences.length + 1,
      lastSentence: sentences.length + tr.sentences.length,
    });
    for (const w of tr.words) {
      if (!(w.beginMs >= 0 && at(w.endMs) > at(w.beginMs))) throw new Error('请检查第 ' + (i + 1) + ' 段的字词时间。');
      words.push({
        ...w,
        id: prefix + w.id,
        sentenceId: prefix + w.sentenceId,
        clipIndex: i,
        index: words.length,
        beginMs: at(w.beginMs),
        endMs: at(w.endMs),
      });
    }
    for (const s of tr.sentences)
      sentences.push({
        ...s,
        id: prefix + s.id,
        wordIds: s.wordIds.map((id) => prefix + id),
        beginMs: at(s.beginMs),
        endMs: at(s.endMs),
      });
    cursor = endMs;
  }
  return {
    id: 'tr_' + randomUUID(),
    providerId: 'joined',
    createdAt: new Date().toISOString(),
    language: tasks[0].transcript.language,
    words,
    sentences,
    clips,
    durationMs: cursor,
  };
}

async function joinRecordings(store, tasks, onProgress) {
  const sources = tasks.map((t) => t.media);
  const transcript = combinedTranscript(tasks);
  const dir = ensureDir(path.join(store.dataDir, 'uploads'));
  const key = createHash('sha256')
    .update(JSON.stringify(tasks.map((t) => [t.id, t.updatedAtMs])))
    .digest('hex');
  let file = path.join(dir, 'joined-' + key + '.mp4');
  if (fs.existsSync(file)) {
    const existing = originalFor(store, store.listTasks(), store.probeMedia(file));
    if (existing?.transcript?.clips) return existing;
    // A removed task or externally replaced intermediate cannot be paired with old anchors.
    file = path.join(dir, 'joined-' + randomUUID() + '.mp4');
  }
  const temp = path.join(dir, '.' + randomUUID() + '.mp4');
  const targetFps = Math.min(60, Math.max(24, Math.round(sources[0].fps || 30)));
  const segments = transcript.clips.map((c) => ({
    sourceStartMs: 0,
    durationMs: c.endMs - c.startMs,
    outputStartMs: c.startMs,
    outputEndMs: c.endMs,
  }));
  try {
    onProgress?.({ detail: '在本机合并 ' + tasks.length + ' 段原片，保留独立字词时间…' });
    await renderSegmentBatch({ sources, segments, hasAudio: true, targetFps, outFile: temp, workDir: dir });
    const joined = store.probeMedia(temp);
    if (!joined.hasAudio || !joined.hasVideo || Math.abs(joined.durationMs - transcript.durationMs) > 100)
      throw new Error('合片音画或时长校验未通过。');
    for (const t of tasks) {
      checkSource(t.media);
      store.checkVersion(store.getTask(t.id), t.updatedAtMs);
    }
    if (!fs.existsSync(file)) fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
  const task = store.importMedia(file, tasks[0].name + ' 等 ' + tasks.length + ' 段');
  return store.saveTranscript(task, { providerId: 'joined', transcript });
}

export async function startSmartCut(store, registry, input, onProgress) {
  const { mediaPaths, taskId, full, offline, providerId:requestedProvider, allowUpload:requestedConsent, ...unknown } = input;
  const {providerId, allowUpload}=effectiveSettings(registry,{providerId:requestedProvider,allowUpload:requestedConsent,offline});
  const paths = mediaPaths ?? [];
  if (
    Object.keys(unknown).length ||
    !Array.isArray(paths) ||
    paths.some((p) => typeof p !== 'string' || !p.trim()) ||
    (taskId !== undefined && (typeof taskId !== 'string' || !taskId.trim())) ||
    [full, offline,allowUpload].some((b) => b !== undefined && typeof b !== 'boolean') ||
    [paths.length, taskId].filter(Boolean).length !== 1
  )
    throw new Error('请只指定一组口播视频或一个任务 ID。局部要求请用 transcript 或 transcribe。');
  if (!['local','doubao'].includes(providerId) || (allowUpload && (providerId!=='doubao'||offline)))
    throw new Error('云端识别需单独选择 doubao，不能与只读缓存同时授权上传。');
  const files = paths.map((p) => fs.realpathSync.native(p));
  if (new Set(files).size !== files.length) throw new Error('重复传入同一视频，请核对附件。');
  let items;
  if (taskId) {
    const task = store.getTask(taskId);
    items = [{ task, media: task.media }];
  } else {
    // Preflight every file before importing any of them.
    const entries = store.listTasks();
    items = files.map((file) => {
      const media = store.probeMedia(file);
      return { media, task: originalFor(store, entries, media) };
    });
  }
  for (const item of items) {
    checkSource(item.media);
    if (item.task?.transcript?.sourceRange) throw new Error('这是局部稿，请回到原任务或按局部范围剪辑。');
    if (items.length > 1 && item.task?.cutDraft?.blocks?.length)
      throw new Error('其中一份已有手选稿，请先明确使用原片还是剪辑稿：' + item.task.id);
  }
  const pendingMs = items.reduce((n, i) => n + (i.task?.transcript ? 0 : i.media.durationMs), 0);
  if (pendingMs && providerId==='doubao' && !offline && allowUpload!==true)
    throw new Error('豆包将临时上传所选音频并消耗额度。获得本次授权后再传 --allow-upload。');
  if (!full && !offline && pendingMs > agentAsrPolicy.fullRequiredAboveMs)
    throw Object.assign(new Error('超过 10 分钟，仅在明确需要整批首剪时使用 --full。'), { code: 'ASR_SCOPE_REQUIRED' });
  const tasks = [],
    recognition = [];
  let pendingTaskId;
  try {
    for (const [index, item] of items.entries()) {
      checkSource(item.media);
      const source = item.task ?? store.importMedia(item.media.path);
      pendingTaskId = source.id;
      store.checkVersion(store.getTask(source.id), source.updatedAtMs);
      const r = await transcribeSource(
        store,
        registry,
        { taskId: source.id, full: full || offline, cacheOnly: offline, providerId, allowUpload:requestedConsent },
        (p) => onProgress?.({ ...p, detail: '[' + (index + 1) + '/' + items.length + '] ' + p.detail })
      );
      recognition.push({ taskId: r.taskId, cached: r.cached, providerId: r.providerId, ...(r.cleanupWarning ? {cleanupWarning:r.cleanupWarning}:{}) });
      const task = store.getTask(r.taskId);
      store.checkVersion(task, r.taskUpdatedAtMs);
      checkSource(task.media);
      if (!task.transcript.sentences?.length) throw new Error('未得到有效口播句子，请检查原片和逐字稿。');
      tasks.push(task);
      pendingTaskId = undefined;
    }
    const task = tasks.length === 1 ? tasks[0] : await joinRecordings(store, tasks, onProgress);
    pendingTaskId = task.id;
    const target = store.agentTargetLufs(task);
    const audio = target === undefined ? undefined : await inspectVoice(store, task);
    return {
      ok: true,
      ...outline(task, 1, 200, target),
      taskName: task.name,
      recognition,
      audio,
    };
  } catch (e) {
    if (recognition.length) e.recognition = recognition;
    if (pendingTaskId) e.taskId = pendingTaskId;
    throw e;
  }
}

async function reviewLink(store, taskId) {
  const url = 'http://127.0.0.1:' + DEFAULT_PORT;
  const info = await fetch(url + '/api/info', { redirect: 'error', signal: AbortSignal.timeout(1000) })
    .then((r) => r.json())
    .catch(() => null);
  if (info?.app === APP_NAME && info.projectRoot === root && info.dataDir === store.dataDir)
    return url + '/?task=' + encodeURIComponent(taskId);
}

// Editorial decisions come from the host agent. Revalidate against the exact revision,
// save a single copy and wait for the existing export worker and file verification.
export async function finishSmartCut(store, id, edit, outputDir, source = 'cli', onProgress) {
  if (
    !Number.isSafeInteger(edit?.expectedUpdatedAtMs) ||
    (edit.target && edit.target !== 'copy') ||
    ![edit.keep, edit.blocks, edit.fullText].some((v) => v !== undefined)
  )
    throw new Error('智能成片需要本次版本和明确选段，只能另存副本。');
  const original = store.getTask(id);
  if (original.transcript?.sourceRange) throw new Error('局部稿请用常规编辑流程。');
  checkSource(original.media);
  const dir = checkOutputDir(outputDir === undefined ? outputDirOf(store, original) : outputDir);
  const { task, appliedCount } = editTask(store, id, { ...edit, target: 'copy' }, { dryRun: true });
  const draft = getDraft(task);
  if (!draft.hasCutDraft || !draft.subtitles.length || !draft.segments.length || !task.media.hasAudio)
    throw new Error('未得到可用的剪辑稿、字幕或音轨。');
  task.subtitleSettings.enabled = true;
  store.saveCopy(original, task, edit.copyName || original.name + ' · 智能剪辑');
  try {
    const jobs = new ExportJobs(store);
    const result = await jobs.run(
      task.id,
      { expectedUpdatedAtMs: task.updatedAtMs, outputDir: dir, wait: true },
      source,
      onProgress
    );
    const record = jobs.list(task.id).exports.find((r) => r.jobId === result.jobId);
    if (
      !record?.videoAvailable ||
      !record.srtAvailable ||
      !result.audioCodec ||
      !result.burnedSubtitles ||
      result.status !== 'succeeded' ||
      result.subtitleCount !== draft.subtitles.length
    )
      throw Object.assign(new Error('成片或字幕核验异常，请查本次导出记录，不要重复提交。'), { jobId: result.jobId });
    return {
      ok: true,
      sourceTaskId: id,
      appliedCount,
      ...brief(getDraft(task)),
      result,
      reviewUrl: await reviewLink(store, task.id),
    };
  } catch (e) {
    e.taskId = task.id;
    e.message = '副本已保存（' + task.id + '），请用该 ID 查询进度或继续导出。' + e.message;
    throw e;
  }
}
