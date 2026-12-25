import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureDir } from './config.mjs';
import { runFfmpeg } from './render.mjs';

const execFileAsync = promisify(execFile);

export const AUDIO_ENHANCE_MODES = {
  off: { label: '关闭降噪（保留原声质感）', short: '原声' },
  standard: { label: '标准降噪（推荐，消除底噪与轻风声）', short: '标准降噪' },
  deep: { label: '深度隔离（探测 DeepFilterNet3，无则加强降噪）', short: '深度降噪' },
};

export const AUDIO_LOUDNESS_MODES = {
  off: { label: '关闭（保持原片响度）', short: '' },
  lufs14: { label: '通用口播（-14 LUFS，推荐）', short: '-14 LUFS', targetI: -14 },
  lufs12: { label: '饱满响亮（-12 LUFS，更突出）', short: '-12 LUFS', targetI: -12 },
};

export const AUDIO_GAIN_MIN = -12;
export const AUDIO_GAIN_MAX = 18;

let deepFilterCached = null;

export function hasDeepFilterCli({ refresh = false } = {}) {
  if (!refresh && deepFilterCached !== null) return deepFilterCached;
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which', ['deepFilter'], { stdio: 'pipe' });
    deepFilterCached = true;
  } catch {
    deepFilterCached = false;
  }
  return deepFilterCached;
}

// Missing fields always mean original audio. Never infer loudness from denoise.
export function resolveAudioSettings(expSettings = {}) {
  const audioEnhance = expSettings.audioEnhance ?? 'off';
  if (typeof audioEnhance !== 'string' || !Object.hasOwn(AUDIO_ENHANCE_MODES, audioEnhance)) {
    throw new Error('无效的人声降噪选项。');
  }

  const audioLoudness = expSettings.audioLoudness === '' ? 'off' : expSettings.audioLoudness ?? 'off';
  if (typeof audioLoudness !== 'string' || !Object.hasOwn(AUDIO_LOUDNESS_MODES, audioLoudness)) {
    throw new Error('无效的响度标准选项。');
  }

  const rawGain = expSettings.audioGainDb;
  if (rawGain != null && !['string', 'number'].includes(typeof rawGain)) throw new Error('音量数值无效。');
  const audioGainDb = rawGain === undefined || rawGain === null || rawGain === '' ? 0 : Number(rawGain);
  if (!Number.isFinite(audioGainDb) || audioGainDb < AUDIO_GAIN_MIN || audioGainDb > AUDIO_GAIN_MAX) {
    throw new Error(`整体音量增益需在 ${AUDIO_GAIN_MIN} 至 +${AUDIO_GAIN_MAX} dB 之间。`);
  }

  return {
    audioEnhance,
    audioLoudness,
    audioGainDb: Math.round(audioGainDb * 10) / 10,
  };
}

// Absent block fields inherit independently. Local dB is relative to the whole cut.
export function blockVoice(value, previous = {}) {
  if (value === null) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('片段声音设置无效。');
  const result = { ...previous };
  for (const [key, v] of Object.entries(value)) {
    if (!['audioEnhance','audioLoudness','audioGainDb'].includes(key)) throw new Error('不支持的片段声音选项。');
    if (v === null) delete result[key];
    else {
      if (key === 'audioGainDb' && typeof v !== 'number') throw new Error('音量数值无效。');
      const normalized = resolveAudioSettings({ [key]: v })[key];
      if (key === 'audioGainDb' && normalized === 0) delete result[key];
      else result[key] = normalized;
    }
  }
  return Object.keys(result).length ? result : undefined;
}

export function patchVoice(task, { audioSettings, blockAudio, resetAudio } = {}) {
  if (resetAudio === true) {
    Object.assign(task.exportSettings ??= {}, resolveAudioSettings(), { bgmPath: '', replaceAudioPath: '', bgmVolumeDb: -18 });
    for (const b of task.cutDraft?.blocks || []) delete b.audio;
    return;
  }
  if (audioSettings !== undefined) {
    if (!audioSettings || typeof audioSettings !== 'object' || Array.isArray(audioSettings)
      || Object.keys(audioSettings).some(k => !['audioEnhance','audioLoudness','audioGainDb'].includes(k)))
      throw new Error('全稿人声设置无效。');
    Object.assign(task.exportSettings ??= {}, resolveAudioSettings({ ...task.exportSettings, ...audioSettings }));
  }
  if (blockAudio !== undefined) {
    if (!Array.isArray(blockAudio) || !blockAudio.length) throw new Error('请指定需要调声的片段。');
    const blocks = new Map((task.cutDraft?.blocks || []).map(b => [b.id, b]));
    for (const patch of blockAudio) {
      const b = blocks.get(patch?.id);
      if (!b?.matchedRange) throw new Error('调声片段不存在、重复或未匹配。');
      const audio = blockVoice(patch.settings, b.audio);
      if (audio) b.audio = audio;
      else delete b.audio;
      blocks.delete(b.id);
    }
  }
}

/**
 * Build the FFmpeg voice filter chain shared by both final export and real-time audio preview.
 * Order: optional denoise + voice EQ -> optional loudness normalization -> optional manual gain + true-peak limiter.
 */
export function buildVoiceFilterChain({
  audioEnhance = 'off',
  audioLoudness = 'off',
  audioGainDb = 0,
  hasDeepRan = false,
} = {}) {
  const filters = [];

  if (audioEnhance !== 'off') {
    if (hasDeepRan) {
      filters.push(
        'highpass=f=75',
        'equalizer=f=240:t=q:w=1.2:g=-1.8',
        'equalizer=f=3200:t=q:w=1.4:g=1.8',
      );
    } else {
      const nr = audioEnhance === 'deep' ? 16 : 11;
      filters.push(
        'highpass=f=85',
        `afftdn=nr=${nr}:nf=-36:tn=1`,
        'equalizer=f=240:t=q:w=1.2:g=-2.2',
        'equalizer=f=3200:t=q:w=1.4:g=2.0',
      );
    }
  }

  if (audioLoudness === 'lufs14') {
    filters.push(
      'acompressor=threshold=-20dB:ratio=2.3:attack=10:release=120:makeup=1.5',
      'loudnorm=I=-14:TP=-1.0:LRA=9',
    );
  } else if (audioLoudness === 'lufs12') {
    filters.push(
      'acompressor=threshold=-18dB:ratio=2.6:attack=10:release=110:makeup=2.2',
      'loudnorm=I=-12:TP=-1.0:LRA=8',
    );
  }

  const gain = Number(audioGainDb) || 0;
  if (Math.abs(gain) >= 0.05) {
    filters.push(
      `volume=${gain.toFixed(1)}dB`,
      'alimiter=limit=0.95:attack=5:release=50:level=false:latency=1',
    );
  }

  return filters.join(',');
}

/**
 * Run optional DeepFilterNet3 CLI on an audio/video file, returning the isolated WAV path or null.
 */
export async function runDeepFilterIfAvailable({
  inputPath,
  workDir,
  signal,
  onProgress,
} = {}) {
  if (!hasDeepFilterCli()) return { deepFilteredWav: null, usedDeepFilter: false };
  onProgress?.({ stage: 'denoise', percent: 43, detail: '正在使用 DeepFilterNet3 执行神经网络人声隔离…' });
  const rawWav = path.join(workDir, 'voice_48k.wav');
  const dfOutDir = ensureDir(path.join(workDir, 'df_out'));
  await runFfmpeg(
    [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ar',
      '48000',
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      rawWav,
    ],
    { cwd: workDir, signal },
  );
  await execFileAsync('deepFilter', [rawWav, '-o', dfOutDir], { cwd: workDir, timeout: 600000, signal });
  const generated = fs.readdirSync(dfOutDir).find(n => /^voice_48k(?:_.*)?\.wav$/i.test(n));
  const candidate = path.join(dfOutDir, generated || path.basename(rawWav));
  if (fs.existsSync(candidate)) {
    return { deepFilteredWav: candidate, usedDeepFilter: true };
  }
  return { deepFilteredWav: null, usedDeepFilter: false };
}
