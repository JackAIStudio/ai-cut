import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

// A missing external drive must not silently redirect an export or recreate its mount point.
export function checkOutputDir(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) {
    throw new Error('请填写本机导出文件夹的绝对路径。');
  }
  try {
    const dir = fs.realpathSync.native(value);
    if (!fs.statSync(dir).isDirectory()) throw new Error();
    fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
    return dir;
  } catch {
    throw new Error('导出目录不存在或不可写，请检查文件夹、磁盘连接和写入权限。');
  }
}

export function outputDirOf(store, task) {
  return task.exportSettings?.outputDir || store.exportsDir;
}

export function savedOutputDir(outputDir, expectedUpdatedAtMs) {
  if (!Number.isSafeInteger(expectedUpdatedAtMs)) throw new Error('修改任务导出目录请提供当前版本时间戳。');
  return outputDir === '' ? '' : checkOutputDir(outputDir);
}

export function setExportDirectory(store, taskId, { outputDir, expectedUpdatedAtMs }) {
  const task = store.getTask(taskId);
  store.checkVersion(task, expectedUpdatedAtMs);
  const dir = savedOutputDir(outputDir, expectedUpdatedAtMs);
  if ((task.exportSettings?.outputDir || '') !== dir) {
    task.exportSettings = { ...task.exportSettings, outputDir: dir };
    store.saveTask(task, task.updatedAtMs);
  }
  return { taskId, taskUpdatedAtMs: task.updatedAtMs, outputDir: outputDirOf(store, task), defaultOutputDir: store.exportsDir };
}

let choosing = false;
export async function pickOutputDir(signal) {
  if (choosing) throw new Error('已有文件夹选择窗口，请先完成选择。');
  choosing = true;
  try {
    // Only run fixed native dialogs. No path supplied by the browser is evaluated as code.
    const options = { timeout: 180000, windowsHide: true, encoding: 'utf8', signal };
    if (process.platform === 'darwin') {
      const script = `try
        activate
        return POSIX path of (choose folder with prompt "选择 MP4 和配套字幕的导出目录")
      on error number -128
        return ""
      end try`;
      return (await run('/usr/bin/osascript', ['-e', script], options)).stdout.trimEnd();
    }
    if (process.platform === 'win32') {
      const script = `Add-Type -AssemblyName System.Windows.Forms
        [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
        $dialog.Description = '选择 MP4 和配套字幕的导出目录'
        try {
          if ($dialog.ShowDialog() -eq 'OK') { [Console]::Write($dialog.SelectedPath) }
        } finally { $dialog.Dispose() }`;
      const args = ['-NoProfile', '-STA', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
      return (await run('powershell.exe', args, options)).stdout.trim();
    }
    throw new Error();
  } catch {
    throw new Error('无法打开系统文件夹选择器，请直接粘贴本机目录路径。');
  } finally {
    choosing = false;
  }
}

function available(file, extension) {
  if (!file || !path.isAbsolute(file) || path.extname(file).toLowerCase() !== extension) return false;
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

// Old histories are append-only and predate job IDs. Keep them usable without rewriting tasks.
const recordId = (record, index) => record.jobId || 'legacy-' + index;

export function exportHistory(task) {
  return (task.exports || []).map((record, index) => ({
    ...record, exportId: recordId(record, index),
    videoAvailable: available(record.outputVideoPath, '.mp4'),
    srtAvailable: available(record.outputSrtPath, '.srt'),
  }));
}

export function exportFile(task, id, kind) {
  const record = task.exports?.find((item, index) => recordId(item, index) === id);
  if (!record) throw new Error('未找到这条导出记录。');
  const file = kind === 'srt' ? record.outputSrtPath : record.outputVideoPath;
  if (!available(file, kind === 'srt' ? '.srt' : '.mp4')) throw new Error('文件已移动或磁盘未连接。');
  return file;
}
