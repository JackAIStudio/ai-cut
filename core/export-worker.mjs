import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { atomicWriteJson } from './config.mjs';
import { ExportJobs } from './export-jobs.mjs';
import { exportTaskToMp4 } from './exporter.mjs';
import { TaskStore } from './task-store.mjs';

process.once('message', async ({ dataDir, task, job, overrides }) => {
  if (process.connected) process.send({received:job.jobId}, () => {
    if (process.connected) process.disconnect();
  });
  const store = new TaskStore(dataDir);
  const jobs = new ExportJobs(store);
  const file = jobs.file(task.id);
  const cancel = jobs.cancelFile(job.jobId);
  const controller = new AbortController();
  const checkCancel = () => {
    if (fs.existsSync(cancel)) controller.abort();
  };
  const save = changes => {
    Object.assign(job, changes);
    atomicWriteJson(file, { ...job, pid: process.pid });
  };
  const timer = setInterval(checkCancel, 100);
  try {
    checkCancel();
    const rendered = await exportTaskToMp4({
      task, overrides, exportsDir: job.outputDir, cacheDir: store.cacheDir, signal: controller.signal,
      onProgress(progress) {
        if (job.stage === progress.stage && job.percent === progress.percent) return;
        save(progress);
        // Checking is the final cancellation boundary before publishing files.
        checkCancel();
      },
    });
    clearInterval(timer);
    const result = { ...rendered, jobId: job.jobId, outputDir: job.outputDir,
      source: job.source, startedAtMs: job.startedAtMs, status: 'succeeded' };
    // A simultaneous manual save holds the task lock only briefly.
    for (let i = 0; ; i++) {
      try { store.recordExport(task, result); break; }
      catch (err) {
        if (err.code !== 'TASK_CONFLICT' || i >= 20) throw err;
        await delay(50);
      }
    }
    save({ status: 'succeeded', stage: 'done', detail: '导出完成', percent: 100, result, finishedAtMs: Date.now() });
  } catch (err) {
    const cancelled = controller.signal.aborted;
    const error = cancelled ? '已取消导出' : err.message;
    save({ status: cancelled ? 'cancelled' : 'failed', error, cancelled, detail: error, finishedAtMs: Date.now() });
  } finally {
    clearInterval(timer);
    if (fs.existsSync(cancel)) fs.rmSync(cancel, { force: true });
  }
});

// Register the handler before asking the parent for a potentially large task.
process.send?.({ready:true});
