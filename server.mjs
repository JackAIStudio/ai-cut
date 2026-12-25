#!/usr/bin/env node
import { recordEdit, restore, undoState } from './core/history.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_PORT,
  getFfmpegBin, getFfprobeBin,
  ensureDir,
  getDataDir,
} from './core/config.mjs';
import { TaskStore } from './core/task-store.mjs';
import {createVolc} from './providers/asr/volc.mjs';
import { currentPolicy, agentAsrPolicy } from './core/agent-asr.mjs';
import { ExportJobs } from './core/export-jobs.mjs';
import { savedOutputDir, exportFile, exportHistory, outputDirOf, pickOutputDir } from './core/export-files.mjs';
import { findExactWordMatches, getEffectiveTranscript, normalizePauseSplitSettings } from './core/transcript.mjs';
import { renderVoiceTrack } from './core/voice-track.mjs';
import { editTask, review, checkMaxChars } from './core/edit.mjs';
import { detailOf, previewProxy, textExport } from './core/web.mjs';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import {
  AUDIO_ENHANCE_MODES,
  AUDIO_LOUDNESS_MODES,
  AUDIO_GAIN_MIN,
  AUDIO_GAIN_MAX,
  COLOR_PRESETS,
  SUBTITLE_STYLES,
} from './core/exporter.mjs';
import {
  hasDeepFilterCli,
  patchVoice,
  resolveAudioSettings,
} from './core/audio.mjs';
import { createAsrRegistry } from './providers/asr/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = getDataDir(__dirname);
const UPLOADS_DIR = ensureDir(path.join(DATA_DIR, 'uploads'));

const store = new TaskStore(DATA_DIR);
const asrRegistry = createAsrRegistry(DATA_DIR);

const sseClients = new Set();
const jobs = new ExportJobs(store);
const activeJobs = new Map(); // taskId -> { type, stage, detail, startedAtMs }
const activeJob = id => activeJobs.get(id) || jobs.active(id);
const allJobs = () => ({ ...Object.fromEntries(activeJobs), ...jobs.activeJobs() });

function broadcast(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

jobs.watch(job => {
  const { pid, ...event } = job;
  if (event.status === 'running' || event.status === 'cancelling') broadcast('job_progress', event);
  else if (event.result) {
    broadcast('job_done', event);
    broadcast('tasks_changed', { taskId: job.taskId, reason: 'exported' });
  } else broadcast('job_error', event);
});

// Watch tasks directory so external CLI / MCP edits immediately refresh the open browser UI
try {
  let watchTimer = null;
  fs.watch(store.tasksDir, () => {
    clearTimeout(watchTimer);
    watchTimer = setTimeout(() => {
      broadcast('tasks_changed', { atMs: Date.now() });
    }, 120);
  });
} catch {
  // fallback to API-driven broadcasts if fs.watch unavailable
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('请求体超出大小限制');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function mimeForExt(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const map = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
    '.aac': 'audio/aac',
    '.flac': 'audio/flac',
    '.ogg': 'audio/ogg',
    '.srt': 'text/plain; charset=utf-8',
  };
  return map[ext] || 'application/octet-stream';
}

function streamMediaFile(req, res, filePath) {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end('File not found');
    return;
  }
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const contentType = mimeForExt(filePath);
  const range = req.headers.range;
  const isHead = req.method === 'HEAD';

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, total - Number(match?.[2] || 0));
    const end = match?.[1] && match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
    if (!match || start >= total || start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    if (isHead) res.end();
    else pipeline(fs.createReadStream(filePath, { start, end }), res).catch(() => res.destroy());
  } else {
    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    });
    if (isHead) res.end();
    else pipeline(fs.createReadStream(filePath), res).catch(() => res.destroy());
  }
}

function buildTaskDetailPayload(task) {
  const latest = jobs.read(task.id);
  const lastExportError = ['cancelled', 'failed'].includes(latest?.status)
    ? { jobId: latest.jobId, error: latest.error, cancelled: latest.cancelled, outputDir: latest.outputDir } : null;
  return { ...detailOf({ ...task, exports: exportHistory(task) }, activeJob(task.id)), ...undoState(task),
    audioDefaults: store.audioDefaults(), outputDir: outputDirOf(store, task), defaultOutputDir: store.exportsDir, lastExportError };
}

function revealInFileManager(targetPath) {
  const abs = path.resolve(targetPath);
  if (!fs.lstatSync(abs, { throwIfNoEntry: false })?.isFile()) throw new Error('文件已移动或磁盘未连接。');
  if (process.platform === 'darwin') {
    spawn('open', ['-R', abs], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'win32') {
    spawn('explorer.exe', ['/select,', abs], { detached: true, stdio: 'ignore' }).unref();
  } else {
    spawn('xdg-open', [path.dirname(abs)], { detached: true, stdio: 'ignore' }).unref();
  }
}

function openBrowser(url) {
  if ((process.env.AI_CUT_NO_OPEN ?? process.env.JACKAICUT_LITE_NO_OPEN) === '1') return;
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    // ignore
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host;
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(host) ||
        (req.headers.origin && req.headers.origin !== `http://${host}`) ||
        (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate')) {
      return sendJson(res, 403, { error: '仅接受本地工作台的请求。' });
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    const url = new URL(req.url || '/', `http://${host}`);
    const pathname = decodeURIComponent(url.pathname);
    const method = req.method || 'GET';
    // 1. SSE real-time stream
    if (method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: connected\ndata: ${JSON.stringify({ app: APP_NAME, version: APP_VERSION })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (method === 'GET' && pathname === '/api/info') {
      return sendJson(res, 200, { app: APP_NAME, version: APP_VERSION, projectRoot: __dirname,
        dataDir: DATA_DIR, activeJobs: allJobs(), agentAsr: currentPolicy(asrRegistry) });
    }

    // 2. Status & presets
    if (method === 'POST' && ['/api/doubao/quota','/api/doubao/default'].includes(pathname)) {
      if (req.headers.origin !== 'http://' + host || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || ''))
        return sendJson(res,403,{error:'请从本机工作台操作。'});
      const c=createVolc(DATA_DIR);
      if(pathname.endsWith('/quota'))return sendJson(res,200,await c.quota());
      const {providerId,allowUpload}=await readJsonBody(req,1024);
      if (providerId==='doubao' && allowUpload===true)await c.setDefault(true);
      else if(providerId==='local' && allowUpload===false)await c.setDefault(false);
      else return sendJson(res,400,{error:'需明确选择转写方式和是否允许音频上传。'});
      return sendJson(res,200,currentPolicy(asrRegistry));
    }
    if (method === 'GET' && pathname === '/api/status') {
      const asr = await asrRegistry.listStatus();
      sendJson(res, 200, {
        app: APP_NAME,
        version: APP_VERSION,
        platform: process.platform,
        projectRoot: __dirname,
        dataDir: DATA_DIR,
        agentAsr: currentPolicy(asrRegistry),
        asr,
        presets: {
          color: COLOR_PRESETS,
          subtitleStyles: SUBTITLE_STYLES,
          audioEnhance: AUDIO_ENHANCE_MODES,
          audioLoudness: AUDIO_LOUDNESS_MODES,
          audioGainRange: { min: AUDIO_GAIN_MIN, max: AUDIO_GAIN_MAX },
          deepFilterAvailable: hasDeepFilterCli(),
        },
        activeJobs: allJobs(),
      });
      return;
    }

    if (pathname === '/api/audio-defaults' && method === 'PUT') {
      const { settings } = await readJsonBody(req);
      const audioDefaults = store.setAudioDefaults(settings);
      broadcast('audio_defaults', { audioDefaults });
      return sendJson(res, 200, { audioDefaults });
    }

    // 3. List tasks
    if (method === 'GET' && pathname === '/api/tasks') {
      sendJson(res, 200, { tasks: store.listTasks() });
      return;
    }

    // 4. Import local file by path
    if (method === 'POST' && pathname === '/api/tasks/import-path') {
      const body = await readJsonBody(req);
      const task = store.importMedia(body.mediaPath, body.name);
      broadcast('tasks_changed', { taskId: task.id, reason: 'imported' });
      sendJson(res, 200, buildTaskDetailPayload(task));
      return;
    }

    // 5. Upload local file from browser (raw binary body + X-File-Name header)
    if (method === 'POST' && pathname === '/api/tasks/upload') {
      const rawName = decodeURIComponent(req.headers['x-file-name'] || 'upload.mp4');
      const safeName = path.basename(rawName).replace(/[\\/:*?"<>|]/g, '_');
      const destPath = path.join(UPLOADS_DIR, randomUUID() + '_' + safeName);
      let task;
      try {
        await pipeline(req, fs.createWriteStream(destPath, { flags: 'wx' }));
        const base = path.basename(safeName, path.extname(safeName));
        if (url.searchParams.get('audio') === '1') {
          if (!store.probeMedia(destPath).hasAudio) throw new Error('所选文件没有音轨。');
          return sendJson(res, 200, { path: destPath });
        }
        task = store.importMedia(destPath, url.searchParams.get('name') || base);
      } catch (err) {
        fs.rmSync(destPath, { force: true });
        throw err;
      }
      broadcast('tasks_changed', { taskId: task.id, reason: 'uploaded' });
      sendJson(res, 200, buildTaskDetailPayload(task));
      return;
    }

    if (method === 'POST' && pathname === '/api/pick-export-dir') {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      return sendJson(res, 200, { outputDir: await pickOutputDir(controller.signal) });
    }

    // Legacy clients can only access the original built-in export directory.
    if (method === 'POST' && pathname === '/api/reveal') {
      const body = await readJsonBody(req);
      if (path.dirname(path.resolve(body.path)) !== store.exportsDir || !/\.(mp4|srt)$/i.test(body.path)) {
        throw new Error('仅支持打开本工作台的导出文件。');
      }
      revealInFileManager(body.path);
      sendJson(res, 200, { ok: true });
      return;
    }

    // 7. Stream exported files
    const exportFileMatch = /^\/api\/exports\/([^/]+)$/.exec(pathname);
    if ((method === 'GET' || method === 'HEAD') && exportFileMatch) {
      const fileName = path.basename(exportFileMatch[1]);
      if (!/\.(mp4|srt)$/i.test(fileName)) throw new Error('未知导出文件。');
      const file = path.join(store.exportsDir, fileName);
      if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return sendJson(res, 404, { error: '未找到成片。' });
      streamMediaFile(req, res, file);
      return;
    }

    // 8. Task-specific routes
    const taskMatch = /^\/api\/tasks\/([^/]+)(?:\/(.+))?$/.exec(pathname);
    if (taskMatch) {
      const taskId = taskMatch[1];
      const sub = taskMatch[2] || '';
      if ((method === 'GET' || method === 'HEAD') && sub === 'proxy') {
        streamMediaFile(req, res, await previewProxy(store, store.getTask(taskId)));
        return;
      }
      if (method === 'GET' && sub.startsWith('download/')) {
        const task = store.getTask(taskId);
        const kind = sub.slice('download/'.length);
        const content = textExport(task, kind, url.searchParams.get('view'));
        const name = encodeURIComponent(task.name + '-' + kind);
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${name}` });
        return res.end(content);
      }
      if (method === 'GET' && sub === 'exports') return sendJson(res, 200, jobs.list(taskId));
      if (method === 'GET' && sub === 'export-status') {
        return sendJson(res, 200, jobs.status(taskId, url.searchParams.get('jobId') ?? undefined));
      }
      if (method === 'POST' && sub === 'cancel-export') {
        const { jobId } = await readJsonBody(req);
        return sendJson(res, 200, await jobs.cancel(taskId, jobId));
      }
      const artifact = /^exports\/([^/]+)\/(video\.mp4|subtitles\.srt|reveal)$/.exec(sub);
      if (artifact && artifact[2] === 'reveal' && method === 'POST') {
        revealInFileManager(exportFile(store.getTask(taskId), artifact[1], 'mp4'));
        return sendJson(res, 200, { ok: true });
      }
      if (artifact && artifact[2] !== 'reveal' && (method === 'GET' || method === 'HEAD')) {
        const file = exportFile(store.getTask(taskId), artifact[1], artifact[2].endsWith('.srt') ? 'srt' : 'mp4');
        return streamMediaFile(req, res, file);
      }

      if (method === 'GET' && sub === '') {
        const task = store.getTask(taskId);
        sendJson(res, 200, buildTaskDetailPayload(task));
        return;
      }

      if (method === 'DELETE' && sub === '') {
        if (activeJob(taskId)) throw new Error('处理中，请稍后再删除任务。');
        const result = store.deleteTask(taskId, (await readJsonBody(req)).expectedUpdatedAtMs);
        broadcast('tasks_changed', { taskId, reason: 'deleted' });
        sendJson(res, 200, result);
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && sub === 'media') {
        const task = store.getTask(taskId);
        streamMediaFile(req, res, task.media?.path);
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && sub === 'audio-preview') {
        const task = store.getTask(taskId);
        const version = url.searchParams.get('revision');
        if (version != null) store.checkVersion(task, Number(version));
        const settings = { ...task.exportSettings };
        if (url.searchParams.has('enhance')) settings.audioEnhance = url.searchParams.get('enhance');
        if (url.searchParams.has('loudness')) settings.audioLoudness = url.searchParams.get('loudness');
        const plan = task.transcript?.words?.length ? review(task).plan : null;
        const preview = await renderVoiceTrack({ task, plan, settings, cacheDir: store.cacheDir });
        if (url.searchParams.has('track') && url.searchParams.get('track') !== preview.key) {
          return sendJson(res, 409, { error: '剪辑稿声音已有更新，请重新试听。' });
        }
        res.setHeader('X-Audio-Key', preview.key);
        res.setHeader('X-Audio-DeepFilter', preview.usedDeepFilter ? '1' : '0');
        res.setHeader('X-Audio-Cached', preview.cached ? '1' : '0');
        streamMediaFile(req, res, preview.path);
        return;
      }

      if ((method === 'GET' || method === 'HEAD') && sub === 'audio-asset') {
        const task = store.getTask(taskId);
        const kind = url.searchParams.get('kind');
        const rawPath = kind === 'bgm' ? task.exportSettings?.bgmPath
          : kind === 'replace' ? task.exportSettings?.replaceAudioPath : '';
        if (!rawPath) return sendJson(res, 404, { error: '尚未配置对应音频文件。' });
        const assetPath = path.resolve(rawPath);
        if (!fs.existsSync(assetPath) || !fs.statSync(assetPath).isFile()) {
          return sendJson(res, 404, { error: '音频文件不存在，请检查路径。' });
        }
        streamMediaFile(req, res, assetPath);
        return;
      }

      if (method === 'POST' && sub === 'duplicate') {
        const body = await readJsonBody(req);
        const copy = store.duplicateTask(taskId, body.name, body.expectedUpdatedAtMs);
        broadcast('tasks_changed', { taskId: copy.id, reason: 'duplicated' });
        sendJson(res, 200, buildTaskDetailPayload(copy));
        return;
      }

      if (method === 'POST' && sub === 'transcribe') {
        const body = await readJsonBody(req);
        if (Object.keys(body).some(k => !['providerId','force','expectedUpdatedAtMs','full','allowUpload'].includes(k))) {
          throw new Error('网页手动识别仅处理整条，指定时间段请用智能体或命令行。');
        }
        if (activeJob(taskId)) {
          sendJson(res, 409, { error: '该任务正在执行处理中，请稍候。' });
          return;
        }
        const task = store.getTask(taskId);
        store.checkVersion(task, body.expectedUpdatedAtMs);
        if ((task.transcript?.sourceRange || task.media.durationMs > agentAsrPolicy.fullRequiredAboveMs)
            && body.full !== true) throw new Error('请明确选择整条识别，或通过智能体仅处理需要的区间。');
        if (!task.media.hasAudio) throw new Error('这条素材没有音轨。');
        const provider = asrRegistry.get(body.providerId);
        const allowed = body.allowUpload===true ||
          (body.allowUpload===undefined && asrRegistry.defaultProviderId==='doubao' && provider.id==='doubao');

        if (provider.id === 'doubao') {
          if (!allowed) throw new Error('尚未授权上传音频与云端识别。');
          if (req.headers.origin !== 'http://' + host || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
            return sendJson(res, 403, { error: '请在本机工作台确认本次云端转写，或使用 AI Cut 命令行。' });
          }
        }
        const jobState = {
          type: 'transcribe',
          stage: 'starting',
          detail: '准备开始语音识别…',
          startedAtMs: Date.now(),
        };
        activeJobs.set(taskId, jobState);
        broadcast('job_progress', { taskId, ...jobState });

        // Run asynchronously so UI gets smooth SSE progress
        (async () => {
          try {
            const result = await provider.transcribe({
              mediaPath: task.media.path,
              sourceLabel: task.name,
              force: Boolean(body.force || task.transcript),allowUpload:allowed,
              onProgress: (p) => {
                const next = { ...jobState, ...p };
                activeJobs.set(taskId, next);
                broadcast('job_progress', { taskId, ...next });
              },
            });
            const saved = store.saveTranscript(task, result);
            activeJobs.delete(taskId);
            broadcast('job_done', {
              taskId,
              type: 'transcribe',
              savedTaskId: saved.id,
              cached: result.cached,cleanupWarning:result.cleanupWarning,
            });
            broadcast('tasks_changed', { taskId, reason: 'transcribed' });
          } catch (err) {
            activeJobs.delete(taskId);
            broadcast('job_error', { taskId, type: 'transcribe', error: err.message });
          }
        })();

        sendJson(res, 202, { accepted: true, taskId });
        return;
      }

      if (method === 'POST' && ['undo', 'redo'].includes(sub)) {
        const task = restore(store, taskId, sub, (await readJsonBody(req)).expectedUpdatedAtMs);
        broadcast('tasks_changed', { taskId, reason: sub });
        return sendJson(res, 200, buildTaskDetailPayload(task));
      }
      if (method === 'POST' && ['corrections', 'cut-draft', 'subtitles'].includes(sub)) {
        const body = await readJsonBody(req);
        const before = store.getTask(taskId);
        const changes = sub === 'corrections' ? { corrections: body.corrections }
          : sub === 'subtitles' ? { subtitles: body }
          : { blocks: body.blocks, fullText: body.fullText, allowPartial: body.allowPartial };
        const { task, match, appliedCount } = editTask(store, taskId, {
          ...changes, target: body.target || 'current', copyName: body.copyName,
          expectedUpdatedAtMs: body.expectedUpdatedAtMs,
        }, { manual: true });
        recordEdit(before, task);
        broadcast('tasks_changed', { taskId: task.id, reason: sub });
        const count = match?.blocks.filter(b => b.matchedRange).length || 0;
        sendJson(res, 200, { ...buildTaskDetailPayload(task), appliedCount,
          allMatched: match?.allMatched ?? true, errors: match?.errors || [],
          matchedCount: count, unmatchedCount: (match?.blocks.length || 0) - count });
        return;
      }

      if (method === 'POST' && sub === 'match-candidates') {
        const body = await readJsonBody(req);
        const task = store.getTask(taskId);
        const effective = getEffectiveTranscript(task);
        if (!effective?.words?.length) throw new Error('当前任务还没有逐字稿。');
        const matches = findExactWordMatches(effective, body.text || '');
        sendJson(res, 200, { matches });
        return;
      }

      if (method === 'PATCH' && sub === 'settings') {
        const body = await readJsonBody(req);
        const task = store.getTask(taskId);
        store.checkVersion(task, body.expectedUpdatedAtMs);
        const before = structuredClone(task);
        if (body.subtitleSettings?.maxChars !== undefined) checkMaxChars(body.subtitleSettings.maxChars);
        if (body.name && typeof body.name === 'string') task.name = body.name.trim() || task.name;
        if (body.transcriptView === 'raw' || body.transcriptView === 'corrected') {
          task.transcriptView = body.transcriptView;
        }
        if (body.pauseSplitSettings) {
          task.pauseSplitSettings = normalizePauseSplitSettings({
            ...(task.pauseSplitSettings || {}),
            ...body.pauseSplitSettings,
          });
        }
        if (body.subtitleSettings) {
          task.subtitleSettings = { ...(task.subtitleSettings || {}), ...body.subtitleSettings };
        }
        if (body.exportSettings) {
          if (body.exportSettings.outputDir !== undefined) {
            body.exportSettings.outputDir = savedOutputDir(body.exportSettings.outputDir, body.expectedUpdatedAtMs);
          }
          const merged = { ...(task.exportSettings || {}), ...body.exportSettings };
          const resolvedAudio = resolveAudioSettings(merged);
          if (merged.bgmVolumeDb !== undefined && merged.bgmVolumeDb !== '') {
            const bgmDb = Number(merged.bgmVolumeDb);
            if (!Number.isFinite(bgmDb) || bgmDb > 0 || bgmDb < -60) {
              throw new Error('配乐音量需在 -60 至 0 dB 之间。');
            }
            merged.bgmVolumeDb = bgmDb;
          }
          merged.audioEnhance = resolvedAudio.audioEnhance;
          merged.audioGainDb = resolvedAudio.audioGainDb;
          merged.audioLoudness = resolvedAudio.audioLoudness;
          task.exportSettings = merged;
        }
        patchVoice(task, { blockAudio:body.blockAudio, resetAudio:body.resetAudio });
        store.saveTask(task, task.updatedAtMs);
        recordEdit(before, task);
        broadcast('tasks_changed', { taskId: task.id, reason: 'settings_updated' });
        sendJson(res, 200, buildTaskDetailPayload(task));
        return;
      }

      if (method === 'POST' && sub === 'export') {
        const body = await readJsonBody(req);
        if (activeJobs.has(taskId)) {
          sendJson(res, 409, { error: '该任务正在执行处理中，请稍候。' });
          return;
        }
        return sendJson(res, 202, await jobs.start(taskId, body, 'web'));
      }
    }

    // 9. Serve static frontend assets
    if (method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const full = path.resolve(PUBLIC_DIR, rel);
      if (full.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(full) && fs.statSync(full).isFile()) {
        res.writeHead(200, { 'Content-Type': mimeForExt(full), 'Cache-Control': 'no-store' });
        fs.createReadStream(full).pipe(res);
        return;
      }
    }

    sendJson(res, 404, { error: '未找到接口或页面' });
  } catch (err) {
    sendJson(res, ['TASK_CONFLICT', 'EXPORT_BUSY'].includes(err.code) ? 409 : 400, {
      error: err.message || '请求处理失败',
      code: err.code || 'bad_request', jobId: err.jobId,
    });
  }
});

let port = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : DEFAULT_PORT);
if (Number(process.versions.node.split('.')[0]) < 20) {
  console.error('请安装 Node.js 20 或更高版本。'); process.exit(1);
}
for (const bin of [getFfmpegBin(), getFfprobeBin()]) {
  if (spawnSync(bin, ['-version'], { windowsHide: true, timeout: 10000 }).status !== 0) {
    console.error(`无法运行 ${bin}。请安装 FFmpeg 和 FFprobe，或将两个程序放到工作台的 bin 文件夹。`);
    process.exit(1);
  }
}
server.on('error', async err => {
  const url = `http://127.0.0.1:${port}`;
  if (err.code === 'EADDRINUSE') {
    const info = await fetch(url + '/api/info',{signal:AbortSignal.timeout(1800),redirect:'error'})
      .then(res => res.json()).catch(() => null);
    if (info?.app === APP_NAME && info.dataDir === DATA_DIR && info.projectRoot === __dirname) {
      console.log('本工作台已启动', url);
      if (!process.argv.includes('--no-open')) openBrowser(url);
      process.exit(0);
    }
    console.error(`本机 ${port} 端口已被其他进程占用。请关闭旧工作台或运行 node server.mjs --port ${port+1}。`);
  } else console.error(err.message);
  process.exit(1);
});
server.listen(port, '127.0.0.1', () => {
  port = server.address().port;
  const url = `http://127.0.0.1:${port}`;
  console.log(`\n✨ ${APP_NAME} v${APP_VERSION} 已启动`);
  console.log(`   工作台地址：${url}`);
  console.log(`   本地数据目录：${DATA_DIR}`);
  console.log(`   支持系统：macOS / Windows（本机或豆包转写，本机导出）\n`);
  if (!process.argv.includes('--no-open')) {
    openBrowser(url);
  }
});
