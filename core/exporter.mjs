import { captionStyles } from '../public/caption-style.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runFfmpeg, renderSegmentBatch } from './render.mjs';
import { needsAudioMix, renderVoiceTrack } from './voice-track.mjs';
import { effective } from './edit.mjs';
import {
  AUDIO_ENHANCE_MODES,
  AUDIO_LOUDNESS_MODES,
  AUDIO_GAIN_MIN,
  AUDIO_GAIN_MAX,
} from './audio.mjs';
export { AUDIO_ENHANCE_MODES, AUDIO_LOUDNESS_MODES, AUDIO_GAIN_MIN, AUDIO_GAIN_MAX };
import { execFileSync } from 'node:child_process';
import { getFfprobeBin } from './config.mjs';
import { prepareCaptions } from './captions.mjs';
export { generateAss } from './captions.mjs';
import {
  buildOutputSubtitles,
  buildTimelinePlan,
} from './transcript.mjs';

export const COLOR_PRESETS = {
  none: { label: '原片色彩', filter: '' },
  clean_bright: {
    label: '清透提亮（推荐口播）',
    filter: "curves=m='0/0 0.25/0.29 0.55/0.60 0.85/0.88 1/1',eq=contrast=1.04:saturation=1.06:gamma=1.03",
  },
  warm_natural: {
    label: '自然暖肤（去惨白）',
    filter: 'colorbalance=rs=0.025:gs=0.008:bs=-0.025:rm=0.02:bm=-0.02,eq=contrast=1.03:brightness=0.02:saturation=1.05',
  },
  vivid_product: {
    label: '实体通透（产品实拍）',
    filter: 'eq=contrast=1.07:brightness=0.015:saturation=1.12,unsharp=5:5:0.45:3:3:0.0',
  },
};

export const SUBTITLE_STYLES = Object.fromEntries(
  Object.entries(captionStyles).map(([id, { label }]) => [id, { label }]),
);

function resolveOutputDimensions(media, resolution) {
  let width = media.width || 1920;
  let height = media.height || 1080;
  if (resolution === '1080p') {
    const longEdge = Math.max(width, height);
    if (longEdge > 1920) {
      const scale = 1920 / longEdge;
      width = Math.round((width * scale) / 2) * 2;
      height = Math.round((height * scale) / 2) * 2;
    }
  }
  width = Math.max(2, Math.round(width / 2) * 2);
  height = Math.max(2, Math.round(height / 2) * 2);
  return { width, height };
}

/**
 * End-to-end deterministic export without DaVinci Resolve:
 * cut video and render the shared audio mix, then grade, subtitle and mux.
 */
export async function exportTaskToMp4({
  task,
  exportsDir,
  cacheDir,
  overrides = {},
  onProgress = () => {},
  signal,
}) {
  if (!task?.media?.path || !fs.existsSync(task.media.path)) {
    throw new Error('源视频文件不存在，请确认素材路径未移动。');
  }

  signal?.throwIfAborted();
  if (task.cutDraft?.blocks?.some(b => !b.matchedRange)) {
    throw new Error('剪辑稿还有未匹配的段落，请先匹配或删除这些段落。');
  }
  const effectiveTranscript = task.transcript ? effective(task) : null;
  const subSettings = {
    ...(task.subtitleSettings || {}),
    ...(overrides.subtitleSettings || {}),
  };
  const expSettings = {
    ...(task.exportSettings || {}),
    ...(overrides.exportSettings || {}),
  };

  const pauseSettings = overrides.pauseSplitSettings || task.pauseSplitSettings;
  const maxChars = Number(subSettings.maxChars) || task.media.defaultMaxChars || 16;
  const burnSubtitles = subSettings.enabled !== false;
  const subtitleStyle = subSettings.style || 'clean_outline';
  const hideFillers = subSettings.hideStandaloneFillers !== false;

  const processAudio = needsAudioMix(task, expSettings);
  const colorPreset = expSettings.colorPreset || 'none';
  const bgmPath = expSettings.bgmPath ? path.resolve(expSettings.bgmPath) : '';
  const replaceAudioPath = expSettings.replaceAudioPath ? path.resolve(expSettings.replaceAudioPath) : '';
  const resolution = expSettings.resolution || 'source';

  if (!Object.hasOwn(COLOR_PRESETS, colorPreset)
    || !Object.hasOwn(SUBTITLE_STYLES, subtitleStyle) || !['source', '1080p'].includes(resolution)
    || !Number.isInteger(maxChars) || maxChars < 6 || maxChars > 26) throw new Error('无效的导出选项。');
  if (bgmPath && !fs.existsSync(bgmPath)) throw new Error('未找到背景音乐，请检查路径。');
  if (replaceAudioPath && !fs.existsSync(replaceAudioPath)) throw new Error('未找到替换配音文件。');
  const { width, height } = resolveOutputDimensions(task.media, resolution);
  const targetFps = Math.min(60, Math.max(24, Math.round(task.media.fps || 30)));

  // Determine segments & output subtitles
  let plan = null;
  let cues = [];
  if (effectiveTranscript?.words?.length) {
    plan = buildTimelinePlan(effectiveTranscript, task.cutDraft?.blocks || [], pauseSettings);
    if (!plan.segments.length) {
      throw new Error('当前剪辑稿没有可导出的有效片段。');
    }
    cues = buildOutputSubtitles(plan, maxChars, hideFillers);
  } else {
    // Support pure product B-roll / voiceover replacement without ASR transcript
    plan = {
      segments: [
        {
          id: 'full_video',
          sourceStartMs: 0,
          sourceEndMs: task.media.durationMs,
          outputStartMs: 0,
          outputEndMs: task.media.durationMs,
          durationMs: task.media.durationMs,
        },
      ],
      summary: {
        outputSegmentCount: 1,
        sourceDurationMs: task.media.durationMs,
        outputDurationMs: task.media.durationMs,
        removedPauseDurationMs: 0,
      },
    };
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + randomUUID().slice(0, 8);
  const safeBase = (task.name || 'video').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48);
  const outMp4 = path.join(exportsDir, `${safeBase}_${timestamp}.mp4`);
  const outSrt = path.join(exportsDir, `${safeBase}_${timestamp}.srt`);

  const workDir = fs.mkdtempSync(path.join(exportsDir, '.render-'));
  const staged = path.join(workDir, 'result.mp4');
  const notes = [];
  let committed = false;

  try {
    // Step 1: Assemble cut segments into clean intermediate video
    let assembledVideo = task.media.path;
    const assembledHasAudio = Boolean(task.media.hasAudio && !processAudio);

    const needsCut =
      plan.segments.length > 1 ||
      plan.segments[0].sourceStartMs > 0 ||
      Math.abs(plan.segments[0].sourceEndMs - task.media.durationMs) > 0;

    if (needsCut) {
      const BATCH_SIZE = task.media.width * task.media.height > 2500000 ? 3 : 6;
      const batchFiles = [];
      const totalBatches = Math.ceil(plan.segments.length / BATCH_SIZE);

      for (let b = 0; b < totalBatches; b++) {
        const slice = plan.segments.slice(b * BATCH_SIZE, (b + 1) * BATCH_SIZE);
        const begin = slice[0].outputStartMs;
        const duration = slice.at(-1).outputEndMs - begin;
        let lastPercent = -1;
        const progress = ms => {
          const absolute = begin + Math.min(duration, Math.max(0, ms));
          const percent = Math.floor(absolute / plan.summary.outputDurationMs * 42);
          if (percent === lastPercent) return;
          lastPercent = percent;
          onProgress({ stage: 'cutting', percent, detail: `正在拼接片段 · 第 ${b+1}/${totalBatches} 批` });
        };
        progress(0);
        const batchOut = path.join(workDir, `batch_${b}.mkv`);
        await renderSegmentBatch({
          sourceMediaPath: task.media.path,
          segments: slice,
          hasAudio: assembledHasAudio,
          targetFps,
          outFile: batchOut,
          progress,
          workDir,
          signal,
        });
        batchFiles.push(batchOut);
      }

      if (batchFiles.length === 1) {
        assembledVideo = batchFiles[0];
      } else {
        onProgress({ stage: 'concatenating', percent: 42, detail: '正在合并分段视频…' });
        const concatList = path.join(workDir, 'concat_list.txt');
        fs.writeFileSync(
          concatList,
          batchFiles.map((f, i) => {
            const duration = plan.segments.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE).reduce((n, s) => n + s.durationMs, 0);
            return `file '${path.basename(f)}'\nduration ${duration / 1000}`;
          }).join('\n') + '\n',
          'utf8',
        );
        assembledVideo = path.join(workDir, 'assembled.mkv');
        await runFfmpeg(
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-y',
            '-f',
            'concat',
            '-safe',
            '0',
            '-i',
            'concat_list.txt',
            '-c',
            'copy',
            assembledVideo,
          ],
          { cwd: workDir, signal },
        );
      }
    }

    // Reuse the preview AAC packets. The mixed track follows output time, including repeats.
    const mix = processAudio ? await renderVoiceTrack({
      task, plan, settings: expSettings, cacheDir: cacheDir || workDir, signal, onProgress,
    }) : null;
    if (mix) notes.push(...mix.notes);

    // Write SRT + Subtitle burn-in track (prefer native rounded PNG overlay when libass absent or soft_pill selected)
    const { pngSubConcat, assFileName } = await prepareCaptions({
      workDir, cues, plan, width, height, subSettings, burnSubtitles, subtitleStyle, signal, onProgress, notes,
    });

    // Grade the video, add captions and mux the prepared audio.
    onProgress({ stage: 'rendering', percent: 48, detail: '正在合成音画' });

    const finalInputs = ['-i', assembledVideo];
    let nextInputIdx = 1;

    let pngSubInputIdx = null;
    if (pngSubConcat) {
      finalInputs.push('-f', 'concat', '-safe', '0', '-i', pngSubConcat);
      pngSubInputIdx = nextInputIdx;
      nextInputIdx += 1;
    }

    if (mix) finalInputs.push('-i', mix.path);

    // Build video filter chain
    const vChain = [];
    if (width !== task.media.width || height !== task.media.height) {
      vChain.push(`scale=${width}:${height}:flags=lanczos`);
    }
    const colorSpec = COLOR_PRESETS[colorPreset];
    if (colorSpec?.filter) {
      vChain.push(colorSpec.filter);
      notes.push(`已套用画面预设：${colorSpec.label}`);
    }
    if (assFileName) {
      vChain.push(`ass=${assFileName}`);
    }

    const filterLines = [];
    if (pngSubInputIdx !== null) {
      const baseChain = vChain.length ? `[0:v]${vChain.join(',')}[vbase]` : '[0:v]null[vbase]';
      filterLines.push(baseChain);
      filterLines.push(`[vbase][${pngSubInputIdx}:v]overlay=0:0:shortest=0:eof_action=pass,format=yuv420p[vfinal]`);
    } else {
      vChain.push('format=yuv420p');
      filterLines.push(`[0:v]${vChain.join(',')}[vfinal]`);
    }
    const outSec = plan.summary.outputDurationMs / 1000;
    const copyAudio = !needsCut && assembledHasAudio && task.media.audioCodec === 'aac';
    const audioMap = mix ? nextInputIdx + ':a:0' : assembledHasAudio ? '0:a:0' : null;
    if (copyAudio) notes.push('已保留原片 AAC 音轨');

    const finalFilterGraph = filterLines.join(';\n');

    const finalArgs = [
      '-nostdin',
      '-hide_banner',
      '-loglevel',
      'error',
      '-y',
      ...finalInputs,
      '-filter_complex',
      finalFilterGraph,
      '-map',
      '[vfinal]',
    ];

    // Phone recordings can drift slightly from nominal 30/60 fps. Preserve each
    // input presentation timestamp for uncut footage, including after overlays.
    if (!needsCut) finalArgs.push('-fps_mode:v', 'passthrough', '-enc_time_base:v', '1:90000');
    if (copyAudio || mix) {
      finalArgs.push('-map', audioMap, '-c:a', 'copy');
    } else if (audioMap) {
      finalArgs.push('-map', audioMap, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2');
    } else {
      finalArgs.push('-an');
    }

    finalArgs.push(
      '-c:v',
      'libx264',
      '-preset',
      'fast',
      '-crf',
      '19',
      '-pix_fmt',
      'yuv420p',
      '-color_primaries',
      'bt709',
      '-color_trc',
      'bt709',
      '-colorspace',
      'bt709',
      '-movflags',
      '+faststart',
      '-t', String(outSec),
      staged,
    );

    await runFfmpeg(finalArgs, { cwd: workDir, signal, progress: ms => {
      const percent = Math.min(98, Math.max(48, Math.round(48 + 50 * ms / plan.summary.outputDurationMs)));
      onProgress({ stage: 'rendering', percent, detail: '正在合成音画' });
    } });
    signal?.throwIfAborted();

    onProgress({ stage: 'checking', percent: 99, detail: '正在核对成片时长和音视频轨道' });
    signal?.throwIfAborted();
    // Probe final exported MP4 for verified metrics
    const probeRaw = execFileSync(
      getFfprobeBin(),
      ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', staged],
      { encoding: 'utf8', timeout: 15000 },
    );
    const probed = JSON.parse(probeRaw);
    const vStream = (probed.streams || []).find((s) => s.codec_type === 'video');
    const aStream = probed.streams.find(s => s.codec_type === 'audio');
    const finalDurationMs = Math.round(Number(probed.format?.duration || 0) * 1000);

    if (!vStream || (audioMap && !aStream) ||
        !finalDurationMs || Math.abs(finalDurationMs - plan.summary.outputDurationMs) > Math.max(100, 2000 / targetFps)) {
      throw new Error(`成片校验未通过，预期 ${plan.summary.outputDurationMs} 毫秒，实际 ${finalDurationMs} 毫秒。`);
    }
    if (cues.length) fs.renameSync(path.join(workDir, 'result.srt'), outSrt);
    try { fs.renameSync(staged, outMp4); }
    catch (err) {
      if (cues.length) {
        try { fs.rmSync(outSrt, { force:true }); }
        catch { console.warn('请检查导出未完成的字幕文件',outSrt); }
      }
      throw err;
    }
    committed = true;
    return {
      ok: true,
      taskId: task.id, sourceUpdatedAtMs: task.updatedAtMs,
      subtitleStyle: (assFileName || pngSubConcat) ? subtitleStyle : null,
      plannedDurationMs: plan.summary.outputDurationMs, burnedSubtitles: !!(assFileName || pngSubConcat),
      outputVideoPath: outMp4,
      outputSrtPath: cues.length > 0 ? outSrt : null,
      sizeBytes: fs.statSync(outMp4).size,
      durationMs: finalDurationMs,
      width: vStream?.width || width,
      height: vStream?.height || height,
      videoCodec: vStream.codec_name,
      audioCodec: aStream?.codec_name || null,
      originalAudioCopied: copyAudio,
      audioChannels: aStream?.channels || 0,
      sampleRate: Number(aStream?.sample_rate || 0),
      segmentCount: plan.segments.length,
      subtitleCount: cues.length,
      removedPauseDurationMs: plan.summary.removedPauseDurationMs,
      notes,
      exportedAtMs: Date.now(),
    };
  } finally {
    // A client can deny cleanup after verification and atomic placement. Keep
    // the actual render result (or original error) and respect the deletion policy.
    try { fs.rmSync(workDir, { recursive:true, force:true }); }
    catch (err) {
      const note = '临时目录清理失败（' + (err.code || '受限') + '），请按需手动检查 ' + workDir;
      notes.push(note);
      if (!committed) console.warn(note);
    }
  }
}
