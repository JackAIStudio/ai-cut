import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteJson, ensureDir, readJsonSafe } from './config.mjs';
import { review } from './edit.mjs';
import { cutAudioFilter, runFfmpeg } from './render.mjs';
import {
  AUDIO_LOUDNESS_MODES,
  blockVoice,
  buildVoiceFilterChain,
  hasDeepFilterCli,
  resolveAudioSettings,
  runDeepFilterIfAvailable,
} from './audio.mjs';

const digest = obj => createHash('sha256').update(JSON.stringify(obj)).digest('hex');
const identity = file => {
  if (!file) return null;
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error('找不到音频素材，请检查原片、配音或背景音乐。');
  return [file, stat.size, stat.mtimeMs];
};
const opts = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
const running = new Map();
const batchSize = 12;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export function needsAudioMix(task, settings = task.exportSettings || {}) {
  const a = resolveAudioSettings(settings);
  return Boolean(
    settings.replaceAudioPath ||
      settings.bgmPath ||
      (task.media.hasAudio &&
        (a.audioEnhance !== 'off' ||
          a.audioLoudness !== 'off' ||
          a.audioGainDb ||
          task.cutDraft?.blocks?.some(b => b.audio && b.matchedRange))),
  );
}

// A caption line and a removed pause are not separate voice performances.
export function voiceGroups(task, plan, settings = task.exportSettings || {}) {
  const global = resolveAudioSettings(settings);
  const durationMs = plan?.summary.outputDurationMs ?? task.media.durationMs;
  const segment = { sourceStartMs: 0, durationMs };
  const replacement = Boolean(settings.replaceAudioPath);
  const segments = replacement || !plan ? [segment] : plan.segments;
  const edit =
    segments.length > 1 ||
    segments[0]?.sourceStartMs > 0 ||
    (!replacement && durationMs !== task.media.durationMs);
  const blocks = new Map((task.cutDraft?.blocks || []).map(b => [b.id, b]));
  const result = [];
  for (const s of segments) {
    const id = s.sourceBlockId || 'full_source';
    if (result.at(-1)?.id !== id) {
      const b = blocks.get(id);
      const local = b?.audio && !replacement ? blockVoice(b.audio) : null;
      result.push({
        id,
        ranges: [],
        durationMs: 0,
        edit,
        ...global,
        ...local,
        audioGainDb: Math.round(10 * (global.audioGainDb + (local?.audioGainDb || 0))) / 10,
      });
    }
    const g = result.at(-1);
    g.ranges.push([s.sourceStartMs, s.durationMs]);
    g.durationMs += s.durationMs;
  }
  return result;
}

function concatList(work, name, files) {
  // Only generated relative names are written to the local concat manifest.
  fs.writeFileSync(path.join(work, name), files.map(f => 'file ' + f).join('\n') + '\n');
  return ['-f', 'concat', '-safe', '1', '-i', name];
}

// Bound the number of open file descriptors even if one long paragraph has many cuts.
async function extractInputs(file, g, work, signal) {
  const parts = [];
  const stereo = g.edit ? 'aformat=channel_layouts=stereo' : 'pan=stereo|FL<FL+FC|FR<FR+FC';
  for (let i = 0; i < g.ranges.length; i += batchSize) {
    const inputs = [],
      chains = [],
      refs = [];
    g.ranges.slice(i, i + batchSize).forEach(([start, len], j) => {
      inputs.push('-ss', String(start / 1000), '-t', String(len / 1000 + 0.15), '-vn', '-i', file);
      chains.push(`[${j}:a:0]${cutAudioFilter(len, g.edit)},${stereo}[a${j}]`);
      refs.push('[a' + j + ']');
    });
    const graph = chains.join(';') + ';' + refs.join('') + 'concat=n=' + refs.length + ':v=0:a=1';
    if (g.ranges.length <= batchSize) return { inputs, graph };
    const filename = 'piece' + i + '.flac';
    await runFfmpeg(
      [...opts, ...inputs, '-filter_complex', graph + '[out]', '-map', '[out]', '-c:a', 'flac', filename],
      { cwd: work, signal },
    );
    parts.push(filename);
  }
  return { inputs: concatList(work, 'pieces.txt', parts), graph: '[0:a:0]anull' };
}

async function prepareGroup(file, group, work, target, deep, signal) {
  let { inputs, graph } = await extractInputs(file, group, work, signal);
  const hasDeepRan = group.audioEnhance === 'deep' && deep;
  if (hasDeepRan) {
    const inputPath = path.join(work, 'deep-input.wav');
    await runFfmpeg([...opts, ...inputs, '-filter_complex', graph + '[out]', '-map', '[out]', inputPath], {
      cwd: work,
      signal,
    });
    const result = await runDeepFilterIfAvailable({ inputPath, workDir: work, signal });
    if (!result.deepFilteredWav) throw new Error('深度降噪未生成音轨，请改用标准降噪。');
    inputs = ['-i', result.deepFilteredWav];
    graph = '[0:a:0]' + cutAudioFilter(group.durationMs, false) + ',pan=stereo|FL<FL+FC|FR<FR+FC';
  }
  const denoise = buildVoiceFilterChain({ audioEnhance: group.audioEnhance, hasDeepRan });
  if (denoise) graph += ',' + denoise;
  // Quiet 40 ms windows are a hint for human review, never an automatic edit.
  if (group.audioEnhance === 'off') {
    graph +=
      ',asetnsamples=n=1920:p=0,astats=measure_perchannel=none:measure_overall=RMS_level:metadata=1:reset=1' +
      ',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file=levels.txt';
  }
  // Meter post-denoise audio before manual trim. Keep a reusable, lossless intermediate.
  const log = await runFfmpeg(
    [
      ...opts,
      '-loglevel',
      'info',
      ...inputs,
      '-filter_complex',
      graph + ',ebur128=peak=true:framelog=verbose,asetnsamples=n=4096:p=0[out]',
      '-map',
      '[out]',
      '-ar',
      '48000',
      '-c:a',
      'flac',
      target,
    ],
    { cwd: work, signal },
  );
  const value = /\bI:\s*(-?[\d.]+) LUFS/.exec(log);
  const peak = /Peak:\s*(-?[\d.]+) dBFS/.exec(log);
  if (!value) throw new Error('无法测量录音响度。请检查 FFmpeg 的 ebur128 支持。');
  let floor = null;
  if (group.audioEnhance === 'off') {
    const raw = fs.readFileSync(path.join(work, 'levels.txt'), 'utf8');
    const db = [...raw.matchAll(/RMS_level=(-inf|-?[\d.]+)/g)].map(row =>
      row[1] === '-inf' ? -100 : Number(row[1]),
    );
    db.sort((a, b) => a - b);
    if (db.length >= 25) floor = Math.round(db[Math.floor(db.length * 0.05)] * 10) / 10;
  }
  return { lufs: Number(value[1]), peak: peak ? Number(peak[1]) : -100, floor };
}

function publish(tmp, file) {
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    if (!fs.existsSync(file)) throw error;
  }
}

async function prepareAll({ groups, file, source, deep, work, cache, signal, progress }) {
  let cursor = 0,
    count = 0;
  const memo = new Map();
  async function prepare(g) {
    const key = digest(['voice-3', source, g.ranges, g.edit, g.audioEnhance, deep && g.audioEnhance === 'deep']);
    if (memo.has(key)) return memo.get(key);
    const job = (async () => {
      const base = path.join(cache, key);
      const target = base + '.flac';
      const old = readJsonSafe(base + '.json');
      if (old && fs.existsSync(target)) return { ...old, file: target };
      const dir = fs.mkdtempSync(path.join(work, 'part-'));
      try {
        const tmp = path.join(dir, 'voice.flac');
        const metrics = await prepareGroup(file, g, dir, tmp, deep, signal);
        publish(tmp, target);
        atomicWriteJson(base + '.json', metrics);
        return { ...metrics, file: target };
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    })();
    memo.set(key, job);
    return job;
  }
  let failure;
  async function worker() {
    while (!failure && cursor < groups.length) {
      const g = groups[cursor++];
      try {
        signal?.throwIfAborted();
        Object.assign(g, await prepare(g));
        progress?.(++count, groups.length);
      } catch (err) {
        failure ??= err;
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (failure) throw failure;
}

// Very short speech borrows gain from nearby reliable readings. Never normalize silence.
export function leveling(groups, i) {
  const g = groups[i],
    target = AUDIO_LOUDNESS_MODES[g.audioLoudness].targetI;
  if (!target || g.peak < -55 || (g.durationMs >= 1000 && g.lufs < -55)) return { db: 0 };
  if (g.durationMs >= 1000) return { mode: g.audioLoudness, db: 0 };
  const refs = [];
  for (const step of [-1, 1]) {
    for (let j = i + step; groups[j]; j += step) {
      const r = groups[j];
      if (r.durationMs < 1000 || r.lufs < -55 || r.audioLoudness === 'off') continue;
      refs.push(target - r.lufs);
      break;
    }
  }
  const db = refs.length ? clamp(refs.reduce((a, b) => a + b, 0) / refs.length, -8, 8) : 0;
  return { db: Math.min(db, -1 - g.peak) };
}

async function joinVoice(groups, work, signal) {
  const files = [];
  for (let offset = 0; offset < groups.length; offset += batchSize) {
    const inputs = [],
      chains = [],
      refs = [];
    groups.slice(offset, offset + batchSize).forEach((g, j) => {
      inputs.push('-i', g.file);
      const { mode = 'off', db } = leveling(groups, offset + j);
      const fx = buildVoiceFilterChain({ audioLoudness: mode, audioGainDb: g.audioGainDb + db });
      const chain = [
        fx,
        cutAudioFilter(g.durationMs, false),
        'aformat=sample_fmts=s32:channel_layouts=stereo,asetnsamples=n=4096:p=0',
      ]
        .filter(Boolean)
        .join(',');
      chains.push('[' + j + ':a:0]' + chain + '[v' + j + ']');
      refs.push('[v' + j + ']');
    });
    const filename = 'voice' + offset + '.flac';
    const graph = chains.join(';') + ';' + refs.join('') + 'concat=n=' + refs.length + ':v=0:a=1[out]';
    await runFfmpeg([...opts, ...inputs, '-filter_complex', graph, '-map', '[out]', '-c:a', 'flac', filename], {
      cwd: work,
      signal,
    });
    files.push(filename);
  }
  return concatList(work, 'voice.txt', files);
}

async function encodeMix(groups, music, volume, ms, work, output, signal) {
  const inputs = [],
    graph = [];
  const duration = ms / 1000;
  if (groups.length) {
    inputs.push(...(await joinVoice(groups, work, signal)));
    graph.push('[0:a:0]' + cutAudioFilter(ms, false) + '[voice]');
  }
  let stream = '[voice]';
  if (music) {
    inputs.push('-stream_loop', '-1', '-i', music);
    const fade = Math.min(3, duration * 0.25);
    graph.push(
      `[${groups.length ? 1 : 0}:a:0]${cutAudioFilter(ms, false)},aformat=channel_layouts=stereo,volume=${volume}dB,afade=t=in:d=${Math.min(0.6, fade)},afade=t=out:st=${duration - fade}:d=${fade}[music]`,
    );
    stream = '[music]';
    if (groups.length) {
      graph.push(
        '[voice]asplit=2[v][side]',
        '[music][side]sidechaincompress=threshold=0.03:ratio=4:attack=25:release=320[duck]',
        '[v][duck]amix=inputs=2:duration=first:normalize=0,alimiter=limit=0.89:level=false:latency=1[out]',
      );
      stream = '[out]';
    }
  }
  await runFfmpeg(
    [
      ...opts,
      ...inputs,
      '-filter_complex',
      graph.join(';'),
      '-map',
      stream,
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ar',
      '48000',
      '-ac',
      '2',
      '-movflags',
      '+faststart',
      '-t',
      String(duration),
      output,
    ],
    { cwd: work, signal },
  );
}

// Resolve the exact same mix for preview and export. No generated paths come from the client.
export async function renderVoiceTrack({
  task,
  plan,
  settings = task.exportSettings || {},
  cacheDir,
  signal,
  onProgress,
}) {
  const a = resolveAudioSettings(settings);
  const duration = plan?.summary.outputDurationMs ?? task.media.durationMs;
  if (!duration) throw new Error('还没有可试听的片段。');
  const replacement = settings.replaceAudioPath ? path.resolve(settings.replaceAudioPath) : '';
  const music = settings.bgmPath ? path.resolve(settings.bgmPath) : '';
  const volume = Number(settings.bgmVolumeDb ?? -18);
  if (!Number.isFinite(volume) || volume < -60 || volume > 0) throw new Error('配乐音量需在 -60 至 0 dB 之间。');
  const file = replacement || (task.media.hasAudio ? task.media.path : '');
  if (!file && !music) throw new Error('当前素材没有音轨。');
  const source = identity(file);
  const groups = file ? voiceGroups(task, plan, settings) : [];
  const wantsDeep = groups.some(g => g.audioEnhance === 'deep');
  const deep = wantsDeep && hasDeepFilterCli();
  const cache = ensureDir(path.join(cacheDir, 'voice-mix'));
  const key = digest(['mix-3', source, groups, duration, identity(music), music ? volume : 0, deep]);
  const dest = path.join(cache, key + '.m4a');
  const notes = [];
  if (replacement) notes.push('已使用外部配音轨：' + path.basename(replacement) + '，原片分段微调暂停生效');
  if (music) notes.push('已混入背景音乐（' + volume + ' dB）：' + path.basename(music));
  if (groups.length) {
    const tuned = replacement ? 0 : (task.cutDraft?.blocks || []).filter(b => b.audio).length;
    const summary = [
      groups.some(g => g.audioEnhance === 'standard') && '标准降噪',
      wantsDeep && (deep ? 'DeepFilterNet3 降噪' : '加强降噪'),
      ...[...new Set(groups.map(g => AUDIO_LOUDNESS_MODES[g.audioLoudness].short))],
      a.audioGainDb && (a.audioGainDb > 0 ? '+' : '') + a.audioGainDb + ' dB 音量',
      tuned && tuned + ' 段单独调整',
    ].filter(Boolean);
    if (summary.length) notes.push('已处理 ' + groups.length + ' 段人声：' + summary.join(' · '));
    if (wantsDeep && !deep) notes.push('本机未安装 deepFilter，已改用加强版 FFmpeg 降噪');
  }
  const result = { path: dest, usedDeepFilter: deep, notes, key };
  signal?.throwIfAborted();
  if (fs.existsSync(dest)) return { ...result, cached: true };
  if (!running.has(dest)) {
    const job = (async () => {
      const work = fs.mkdtempSync(path.join(cache, '.work-'));
      try {
        await prepareAll({
          groups,
          file,
          source,
          deep,
          work,
          cache,
          signal,
          progress: (n, count) => {
            onProgress?.({
              stage: 'denoise',
              percent: 42 + Math.floor((4 * n) / count),
              detail: '正在处理人声 · ' + n + '/' + count + ' 段',
            });
          },
        });
        const tmp = path.join(work, 'output.m4a');
        await encodeMix(groups, music, volume, duration, work, tmp, signal);
        signal?.throwIfAborted();
        publish(tmp, dest);
      } finally {
        fs.rmSync(work, { recursive: true, force: true });
      }
    })().finally(() => running.delete(dest));
    running.set(dest, job);
  }
  await running.get(dest);
  return { ...result, cached: false };
}

// Read only. Report source levels and conservative listening suggestions to both CLI and MCP.
export async function inspectVoice(store, task) {
  if (!task.media.hasAudio) throw new Error('原片没有音轨。');
  if (task.cutDraft?.blocks?.some(b => !b.matchedRange)) throw new Error('请先匹配剪辑稿中的所有片段。');
  const plan = task.transcript?.words?.length ? review(task).plan : null;
  const groups = voiceGroups(task, plan, {});
  const file = task.media.path,
    cache = ensureDir(path.join(store.cacheDir, 'voice-mix'));
  const work = fs.mkdtempSync(path.join(cache, '.inspect-'));
  try {
    for (const g of groups) g.audioEnhance = 'off';
    await prepareAll({ groups, file, source: identity(file), deep: false, work, cache });
    const levels = groups
      .filter(g => g.durationMs >= 1000 && g.lufs > -55)
      .map(g => g.lufs)
      .sort((a, b) => a - b);
    const median = levels.length
      ? (levels[Math.floor((levels.length - 1) / 2)] + levels[Math.floor(levels.length / 2)]) / 2
      : null;
    const rows = groups.map(({ id, durationMs, lufs, peak, floor }, i) => {
      const flags = [];
      if (durationMs < 1000) flags.push('短句');
      else if (lufs <= -55) flags.push('接近静音');
      else {
        if (median !== null && Math.abs(lufs - median) >= 5) flags.push(lufs < median ? '偏轻' : '偏响');
        if (floor !== null && floor >= -42 && lufs - floor > 6 && lufs - floor <= 23) flags.push('疑似底噪');
      }
      if (peak >= -0.2) flags.push('峰值偏高');
      return {
        id,
        number: i + 1,
        durationMs,
        lufs: durationMs >= 400 ? lufs : null,
        peakDb: peak,
        quietDb: floor,
        flags,
        audio: task.cutDraft?.blocks?.[i]?.audio || {},
      };
    });
    return {
      taskId: task.id,
      taskUpdatedAtMs: task.updatedAtMs,
      source: '原片录音（处理前，含环境声）',
      agentTargetLufs: store.agentTargetLufs(task),
      audioSettings: resolveAudioSettings(task.exportSettings),
      hasReplacement: Boolean(task.exportSettings?.replaceAudioPath),
      blocks: rows,
    };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
