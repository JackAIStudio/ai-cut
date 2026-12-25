import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  atomicWriteJson,
  detectOrientation,
  ensureDir,
  getFfprobeBin,
  readJsonSafe,
} from './config.mjs';
import {
  DEFAULT_PAUSE_SPLIT,
  getEffectiveTranscript,
  normalizePauseSplitSettings,
} from './transcript.mjs';

import { resolveAudioSettings } from './audio.mjs';
import { editTask } from './edit.mjs';

export class TaskStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.tasksDir = path.join(dataDir, 'tasks');
    this.exportsDir = path.join(dataDir, 'exports');
    this.cacheDir = path.join(dataDir, 'cache');
    ensureDir(this.tasksDir);
    ensureDir(this.exportsDir);
    ensureDir(this.cacheDir);
  }

  // A reference for agent reports only. Never apply it to imports or saved audio settings.
  agentTargetLufs(task) {
    if (!task.media.hasAudio || task.exportSettings?.replaceAudioPath) return;
    const target = readJsonSafe(path.join(this.dataDir, 'agent-voice.json'))?.targetLufs;
    if (Number.isFinite(target) && target > -70 && target < 0) return target;
  }

  audioDefaults() {
    const saved = readJsonSafe(path.join(this.dataDir, 'voice-defaults.json'));
    if (!saved) return null;
    try { return resolveAudioSettings(saved); }
    catch { return null; }
  }

  setAudioDefaults(settings) {
    const file = path.join(this.dataDir, 'voice-defaults.json');
    if (settings === null) fs.rmSync(file, { force: true });
    else {
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('默认声音设置无效。');
      atomicWriteJson(file, resolveAudioSettings(settings));
    }
    return this.audioDefaults();
  }

  taskPath(taskId) {
    const safeId = String(taskId || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) throw new Error('无效的任务 ID');
    return path.join(this.tasksDir, `${safeId}.json`);
  }

  listTasks() {
    ensureDir(this.tasksDir);
    const files = fs.readdirSync(this.tasksDir).filter((f) => f.endsWith('.json'));
    const metas = [];
    for (const file of files) {
      const task = readJsonSafe(path.join(this.tasksDir, file));
      if (!task?.id) continue;
      metas.push(this.toMeta(task));
    }
    return metas.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  }

  toMeta(task) {
    const effective = getEffectiveTranscript(task);
    const blocks = task.cutDraft?.blocks || [];
    const exportsList = task.exports || [];
    return {
      id: task.id,
      name: task.name,
      status: task.status,
      mediaPath: task.media?.path || '',
      mediaName: task.media?.fileName || '',
      durationMs: task.media?.durationMs || task.transcript?.durationMs || 0,
      width: task.media?.width || 0,
      height: task.media?.height || 0,
      fps: task.media?.fps || 30,
      orientation: task.media?.orientation || 'unknown',
      hasAudio: task.media?.hasAudio ?? true,
      hasTranscript: Boolean(task.transcript?.words?.length),
      transcriptRange: task.transcript?.sourceRange,
      sentenceCount: effective?.sentences?.length || 0,
      wordCount: effective?.words?.length || 0,
      correctionCount: task.transcriptRevision?.corrections?.length || 0,
      hasCutDraft: blocks.length > 0,
      cutBlockCount: blocks.length,
      exportCount: exportsList.length,
      latestExport: exportsList[exportsList.length - 1] || null,
      providerId: task.providerId || '',
      copiedFromTaskId: task.copiedFromTaskId || null,
      createdAtMs: task.createdAtMs,
      updatedAtMs: task.updatedAtMs,
    };
  }

  getTask(taskId) {
    const task = readJsonSafe(this.taskPath(taskId));
    if (!task) throw new Error(`未找到任务：${taskId}`);
    return task;
  }


  checkVersion(task, expected) {
    if (!task || (expected !== undefined && task.updatedAtMs !== expected)) {
      throw Object.assign(new Error('任务已有新改动，请重新读取。当前输入已保留。'), { code: 'TASK_CONFLICT' });
    }
  }

  locked(id, write) {
    const lock = this.taskPath(id) + '.lock';
    let descriptor;
    try {
      descriptor = fs.openSync(lock, 'wx');
      fs.writeFileSync(descriptor, String(process.pid));
      return write();
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      throw Object.assign(new Error('另一窗口正在保存，请重新读取后再试。'), { code: 'TASK_CONFLICT' });
    } finally {
      if (descriptor !== undefined) {
        fs.closeSync(descriptor);
        fs.unlinkSync(lock);
      }
    }
  }

  saveTask(task, expectedUpdatedAtMs) {
    return this.locked(task.id, () => {
      const file = this.taskPath(task.id);
      const existing = readJsonSafe(file);
      if (expectedUpdatedAtMs !== undefined || fs.existsSync(file)) {
        this.checkVersion(existing, expectedUpdatedAtMs ?? task.updatedAtMs);
      }
      if (existing) task.exports = existing.exports || [];
      task.updatedAtMs = Math.max(Date.now(), (existing?.updatedAtMs || 0) + 1);
      atomicWriteJson(file, task);
      return task;
    });
  }

  deleteTask(taskId, expected) {
    return this.locked(taskId, () => {
      this.checkVersion(this.getTask(taskId), expected);
      fs.unlinkSync(this.taskPath(taskId));
      return { deleted: true, taskId };
    });
  }

  duplicateTask(taskId, customName, expected) {
    const original = this.getTask(taskId);
    this.checkVersion(original, expected);
    return this.saveCopy(original, structuredClone(original), customName);
  }

  saveCopy(original, copy, customName) {
    return this.locked(original.id, () => {
      this.checkVersion(this.getTask(original.id), original.updatedAtMs);
      do { copy.id = `task_${randomUUID().slice(0, 8)}`; } while (fs.existsSync(this.taskPath(copy.id)));
      copy.name = customName?.trim() || `${original.name}（副本）`;
      copy.copiedFromTaskId = original.id;
      copy.copiedFromTaskUpdatedAtMs = original.updatedAtMs;
      copy.createdAtMs = Date.now();
      copy.exports = [];
      return this.saveTask(copy);
    });
  }

  recordExport(snapshot, result) {
    // Export history is independent of the editable revision. A background render
    // must not invalidate an in-flight manual edit or erase the undo stack.
    return this.locked(snapshot.id, () => {
      const latest = this.getTask(snapshot.id);
      latest.exports = [...(latest.exports || []), result];
      atomicWriteJson(this.taskPath(snapshot.id), latest);
      return result;
    });
  }

  saveTranscript(task, result) {
    if (!result.transcript?.words?.length) throw new Error('未识别到有时间的口播内容。');
    const next = { ...task, transcript: result.transcript, providerId: result.providerId,
      status: 'transcribed', cutDraft: null, sourceSubtitleCues: undefined,
      transcriptRevision: { corrections: [], updatedAtMs: Date.now() }, transcriptView: 'corrected' };
    const range = result.transcript.sourceRange;
    if (range) {
      if (task.transcript) throw new Error('已有稿请直接按时间读取。');
      return this.saveCopy(task, next, task.name + '（局部 ' + range.startMs / 1000 + '–' + range.endMs / 1000 + ' 秒）');
    }
    return task.transcript ? this.saveCopy(task, next, task.name + '（重新识别）')
      : this.saveTask(next, task.updatedAtMs);
  }

  probeMedia(mediaPath) {
    const absPath = path.resolve(mediaPath);
    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      throw new Error(`未找到媒体文件：${absPath}`);
    }
    const raw = execFileSync(
      getFfprobeBin(),
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', absPath],
      { encoding: 'utf8', timeout: 20000 },
    );
    const info = JSON.parse(raw);
    const streams = info.streams || [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    const audioStream = streams.find((s) => s.codec_type === 'audio');

    let width = Number(videoStream?.width || 0);
    let height = Number(videoStream?.height || 0);
    // Respect vertical rotation metadata (iPhone/Android videos!)
    const sideRotation =
      videoStream?.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation ??
      Number(videoStream?.tags?.rotate || 0);
    if (Math.abs(Number(sideRotation)) % 180 === 90 && width && height) {
      [width, height] = [height, width];
    }

    let fps = 30;
    const rate = videoStream?.avg_frame_rate || videoStream?.r_frame_rate;
    if (rate && rate.includes('/')) {
      const [num, den] = rate.split('/').map(Number);
      if (num > 0 && den > 0) fps = Math.round((num / den) * 100) / 100;
    }

    const durationSec = Number(info.format?.duration || videoStream?.duration || audioStream?.duration || 0);
    const durationMs = Math.max(0, Math.round(durationSec * 1000));
    const { orientation, defaultMaxChars } = detectOrientation(width, height);

    const stat = fs.statSync(absPath);
    return {
      path: absPath,
      fileName: path.basename(absPath),
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
      durationMs,
      width,
      height,
      fps,
      hasVideo: Boolean(videoStream),
      hasAudio: Boolean(audioStream),
      videoCodec: videoStream?.codec_name || null,
      audioCodec: audioStream?.codec_name || null,
      orientation,
      defaultMaxChars,
    };
  }

  importMedia(mediaPath, customName = undefined) {
    const media = this.probeMedia(mediaPath);
    if (!media.hasVideo || media.durationMs <= 0) throw new Error('请导入包含画面和有效时长的视频文件。');
    const now = Date.now();
    const id = `task_${randomUUID().slice(0, 8)}`;
    const baseName = path.basename(media.fileName, path.extname(media.fileName));
    const task = {
      id,
      name: customName?.trim() || baseName,
      status: 'imported',
      media,
      providerId: '',
      transcript: null,
      transcriptRevision: { corrections: [], updatedAtMs: now },
      transcriptView: 'corrected',
      cutDraft: null,
      pauseSplitSettings: normalizePauseSplitSettings(DEFAULT_PAUSE_SPLIT),
      subtitleSettings: {
        maxChars: media.defaultMaxChars || 16,
        style: 'clean_outline', // clean_outline | soft_pill | dark_ink
        hideStandaloneFillers: true,
        enabled: true,
      },
      exportSettings: {
        ...(this.audioDefaults() || resolveAudioSettings()),
        colorPreset: 'none', // none | clean_bright | warm_natural | vivid_product
        bgmPath: '',
        bgmVolumeDb: -18,
        replaceAudioPath: '',
        resolution: 'source', // source | 1080p
      },
      exports: [],
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.saveTask(task);
    return task;
  }

  applyCorrections(taskId, corrections, options = {}) {
    return editTask(this, taskId, { ...options, corrections });
  }
}
