import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson, ensureDir, readJsonSafe } from './config.mjs';
import { checkOutputDir, exportHistory, outputDirOf } from './export-files.mjs';

const running = job => job?.status === 'running' || job?.status === 'cancelling';
const checkJobId = id => {
  if (typeof id !== 'string' || !/^export_[a-f0-9-]{36}$/.test(id)) throw new Error('请提供有效的导出 jobId。');
};

// CLI and MCP use flat options. The web API already sends these two settings groups.
export function agentExportOptions(args) {
  const defined = obj => Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));
  const { outputDir, expectedUpdatedAtMs, wait, audioEnhance, audioLoudness, audioGainDb,
    colorPreset, bgmPath, bgmVolumeDb, replaceAudioPath, resolution, subtitleStyle, burnSubtitles, maxChars } = args;
  return { outputDir, expectedUpdatedAtMs, wait,
    exportSettings: defined({ audioEnhance, audioLoudness, audioGainDb, colorPreset, bgmPath, bgmVolumeDb, replaceAudioPath, resolution }),
    subtitleSettings: defined({ style: subtitleStyle, enabled: burnSubtitles, maxChars }) };
}

// Keep one current job per task, independent of editable versions. Only its worker
// writes progress. Readers can restart or disconnect without owning the render.
export class ExportJobs {
  constructor(store) {
    this.store = store;
    this.dir = ensureDir(path.join(store.dataDir, 'export-jobs'));
    this.archive = ensureDir(path.join(this.dir, 'archive'));
  }

  file(taskId) {
    return path.join(this.dir, path.basename(this.store.taskPath(taskId)));
  }

  cancelFile(jobId) {
    checkJobId(jobId);
    return path.join(this.dir, jobId + '.cancel');
  }

  read(taskId, jobId) {
    let job = readJsonSafe(this.file(taskId));
    if (jobId !== undefined) {
      checkJobId(jobId);
      if (job?.jobId !== jobId) job = readJsonSafe(path.join(this.archive, jobId + '.json'));
      if (!job || job.taskId !== taskId) throw new Error('该任务没有这次导出，请核对 jobId。');
    }
    if (!running(job)) return job;
    try {
      process.kill(job.pid, 0);
    } catch (err) {
      if (err.code === 'ESRCH') {
        // The worker may have completed between our file read and the process check.
        const latest = readJsonSafe(this.file(taskId));
        if (latest?.jobId !== job.jobId) return this.read(taskId, jobId);
        if (!running(latest)) return latest;
        const task = readJsonSafe(this.store.taskPath(taskId));
        const result = task?.exports?.find(r => r.jobId === job.jobId);
        if (result) return { ...job, status: 'succeeded', stage: 'done', percent: 100, result,
          finishedAtMs: result.exportedAtMs, detail: '导出完成' };
        const error = '导出进程已中断，请重新导出。';
        return { ...job, status: 'failed', error, detail: error, finishedAtMs: fs.statSync(this.file(taskId)).mtimeMs };
      }
    }
    if (fs.existsSync(this.cancelFile(job.jobId))) return { ...job, status: 'cancelling', detail: '正在停止导出…' };
    return job;
  }

  active(taskId) {
    const job = this.read(taskId);
    if (!running(job)) return null;
    const { pid, ...info } = job;
    return info;
  }

  // Web clients also see jobs submitted by a separate CLI or MCP process.
  // Periodic reconciliation covers dropped watch events and a worker exiting unexpectedly.
  watch(notify) {
    const seen = new Map(), busy = new Set();
    const update = (file, initial = false) => {
      if (!/^[a-zA-Z0-9_-]+\.json$/.test(file)) return;
      const id = file.slice(0, -5);
      const job = this.read(id);
      if (!job) return;
      if (running(job)) busy.add(file);
      else busy.delete(file);
      const key = [job.jobId, job.status, job.stage, job.percent].join(':');
      if (seen.get(id) === key) return;
      seen.set(id, key);
      if (!initial) notify(job);
    };
    const scan = initial => {
      if (!fs.existsSync(this.dir)) return;
      for (const file of fs.readdirSync(this.dir)) update(file, initial);
    };
    scan(true);
    let watching = true;
    try {
      fs.watch(this.dir, (_, file) => file ? update(file) : scan(false)).on('error', () => { watching = false; });
    } catch { watching = false; }
    let tick = 0;
    setInterval(() => {
      if (!watching || ++tick % 20 === 0) scan(false);
      else for (const file of busy) update(file);
    }, 1000).unref();
  }

  activeJobs() {
    const active = {};
    for (const file of fs.readdirSync(this.dir)) {
      if (!/^[a-zA-Z0-9_-]+\.json$/.test(file)) continue;
      const job = this.active(file.slice(0, -5));
      if (job) active[job.taskId] = job;
    }
    return active;
  }

  status(taskId, jobId) {
    const task = this.store.getTask(taskId);
    const job = this.read(taskId, jobId);
    if (!job) return { taskId, status: 'idle', outputDir: outputDirOf(this.store, task) };
    const { pid, ...info } = job;
    return { ...info, elapsedMs: (job.finishedAtMs || Date.now()) - job.startedAtMs };
  }

  list(taskId) {
    const task = this.store.getTask(taskId);
    const exports = exportHistory(task).reverse();
    return { taskId, taskUpdatedAtMs: task.updatedAtMs, outputDir: outputDirOf(this.store, task),
      defaultOutputDir: this.store.exportsDir, exportCount: exports.length, exports };
  }

  start(taskId, options, source) {
    const { store } = this;
    return store.locked(taskId, () => {
      const task = store.getTask(taskId);
      store.checkVersion(task, options.expectedUpdatedAtMs);
      if (task.cutDraft?.blocks.some(b => !b.matchedRange)) throw new Error('请先处理未匹配的片段。');
      const previous = this.read(taskId);
      if (running(previous)) {
        throw Object.assign(new Error('该任务正在导出，请先查询进度。'), { code: 'EXPORT_BUSY', jobId: previous.jobId });
      }
      const override = options.outputDir === undefined ? options.exportSettings?.outputDir : options.outputDir;
      const outputDir = checkOutputDir(override === undefined ? outputDirOf(store, task) : override);
      if (previous) {
        atomicWriteJson(path.join(this.archive, previous.jobId + '.json'), previous);
        fs.rmSync(this.cancelFile(previous.jobId), { force: true });
      }
      const job = {
        type: 'export', taskId, jobId: 'export_' + randomUUID(), source, outputDir,
        taskName: task.name, sourceUpdatedAtMs: task.updatedAtMs, startedAtMs: Date.now(),
        status: 'running', stage: 'starting', detail: '正在准备导出…', percent: 0,
      };
      const worker = fork(new URL('./export-worker.mjs', import.meta.url), [], {
        detached: true, windowsHide: true, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      worker.once('error', () => { if (worker.connected) worker.disconnect(); });
      try {
        if (!worker.pid) throw new Error('无法启动导出进程。');
        atomicWriteJson(this.file(taskId), { ...job, pid: worker.pid });
        // Transfer the exact snapshot through IPC, never store another copy of the transcript.
        const { exportSettings, subtitleSettings, pauseSplitSettings } = options;
        // On Windows the send callback can run before the child has loaded
        // its ES modules. Wait for its listener and let the receiver close IPC.
        // Do not report acceptance before this job is in the worker, even
        // for web and async calls which may close immediately after acceptance.
        const delivered = new Promise((resolve, reject) => {
          let sent = false, settled = false;
          const fail = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (worker.connected) worker.kill();
            reject(Object.assign(new Error('导出进程未收到任务，请检查 Node.js 和工作目录。'), {jobId:job.jobId}));
          };
          const timer = setTimeout(fail, 15000);
          worker.once('exit', fail);
          worker.once('error', fail);
          worker.once('disconnect', fail);
          worker.on('message', message => {
            if (settled) return;
            if (message?.received === job.jobId) {
              settled = true;
              clearTimeout(timer);
              return resolve({ ...job, accepted:true });
            }
            if (sent || !message?.ready || !worker.connected) return;
            sent = true;
            try {
              worker.send({ dataDir: store.dataDir, task: { ...task, exports: [] }, job,
                overrides: { exportSettings, subtitleSettings, pauseSplitSettings } }, err => {
                if (err) fail();
              });
            } catch { fail(); }
          });
        });
        worker.unref();
        return delivered;
      } catch (err) {
        worker.kill();
        throw err;
      }
    });
  }

  async cancel(taskId, jobId) {
    checkJobId(jobId);
    const job = this.read(taskId, jobId);
    if (job.status === 'running' && job.stage !== 'checking') {
      fs.writeFileSync(this.cancelFile(jobId), '');
    }
    // A cancellation request is not completion. Wait briefly for cleanup, otherwise report pending.
    for (let attempt = 0; attempt < 30 && this.read(taskId, jobId).status === 'cancelling'; attempt++) {
      await delay(50);
    }
    return this.status(taskId, jobId);
  }

  async run(taskId, options, source, onProgress) {
    const first = await this.start(taskId, options, source);
    if (options.wait === false) return first;
    let job = first, last;
    while (running(job)) {
      if (last !== job.percent) onProgress?.(job);
      last = job.percent;
      await delay(200);
      job = this.read(taskId, first.jobId);
    }
    if (job.result) return job.result;
    throw Object.assign(new Error(job.error), { code: job.status === 'cancelled' ? 'EXPORT_CANCELLED' : 'EXPORT_FAILED', jobId: job.jobId });
  }
}
