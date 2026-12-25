import { spawn } from 'node:child_process';
import { getFfmpegBin } from './config.mjs';

export function runFfmpeg(args, { cwd, timeoutMs = 1800000, signal, progress } = {}) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const proc = spawn(getFfmpegBin(), ['-progress', 'pipe:1', '-nostats', ...args], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let reason = '', tail = '', partial = '';
    const stop = message => { reason = message; proc.kill('SIGKILL'); };
    const abort = () => stop('已取消导出');
    const timeout = setTimeout(() => stop('渲染超时，请检查素材与可用空间。'), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    proc.stderr.on('data', chunk => { tail = (tail + chunk).slice(-1200); });
    proc.stdout.on('data', chunk => {
      const lines = (partial + chunk).split('\n');
      partial = lines.pop();
      for (const line of lines) {
        const m = line.match(/^out_time_us=(\d+)/);
        if (m) progress?.(Number(m[1]) / 1000);
      }
    });
    proc.once('error', err => { reason = err.message; });
    proc.once('close', code => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (reason || code !== 0) reject(new Error(reason || `视频处理失败：${tail || code}`));
      else resolve(tail);
    });
  });
}

// Audio edits use the same sample boundaries and fades whether remuxed or processed.
export function cutAudioFilter(durationMs, fadeEdges = true) {
  const sec = durationMs / 1000;
  const fade = Math.min(0.015, sec * 0.2);
  const trim = 'aresample=48000:first_pts=0,apad,atrim=end_sample=' + durationMs * 48 + ',asetpts=N/SR/TB';
  return fadeEdges ? trim + ',afade=t=in:d=' + fade + ',afade=t=out:st=' + (sec-fade) + ':d=' + fade : trim;
}

// Round cumulative boundaries, not individual durations. Keep audio sample-accurate and
// concatenate separately so neither stream gets padded at every cut by the other.
export async function renderSegmentBatch({
  sourceMediaPath, segments, hasAudio, targetFps, outFile, workDir, signal, progress, sources,
}) {
  const inputs = [], lines = [], video = [], audio = [];
  const frame = ms => Math.round(ms * targetFps / 1000);
  // A multi-file source uses the first recording's canvas, including phone rotation.
  // Never crop or stretch subsequent clips. Normal timeline batches keep their native size.
  let fit = '';
  if (sources) {
    const width = 2 * Math.ceil(sources[0].width / 2);
    const height = 2 * Math.ceil(sources[0].height / 2);
    fit = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2,` +
      `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,`;
  }
  segments.forEach((seg, i) => {
    const sec = seg.durationMs / 1000;
    const count = frame(seg.outputEndMs) - frame(seg.outputStartMs);
    if (count < 1) throw new Error('片段不足一帧，请扩大选区。');
    inputs.push('-ss', String(seg.sourceStartMs / 1000), '-threads', '2',
      '-t', String(sec + 0.15), '-i', sources ? sources[i].path : sourceMediaPath);
    lines.push(`[${i}:v:0]setpts=PTS-STARTPTS,fps=${targetFps},${fit}tpad=stop_mode=clone:stop_duration=${sources ? sec : 0.2},trim=end_frame=${count},setpts=N/(${targetFps}*TB)[v${i}]`);
    video.push(`[v${i}]`);
    if (hasAudio) {
      lines.push(`[${i}:a:0]${cutAudioFilter(seg.durationMs, !sources)}${sources ? ',aformat=channel_layouts=stereo' : ''}[a${i}]`);
      audio.push(`[a${i}]`);
    }
  });
  lines.push(`${video.join('')}concat=n=${video.length}:v=1:a=0[vout]`);
  if (hasAudio) lines.push(`${audio.join('')}concat=n=${audio.length}:v=0:a=1[aout]`);
  const args = ['-nostdin','-hide_banner','-loglevel','error','-y', ...inputs,
    '-filter_complex', lines.join(';\n'), '-map', '[vout]'];
  if (hasAudio) args.push('-map', '[aout]', '-c:a', sources ? 'aac' : 'pcm_s16le', '-ar', '48000', '-ac', '2');
  else args.push('-an');
  if (sources) args.push('-b:a','256k','-movflags','+faststart','-map_metadata','-1');
  args.push('-c:v','libx264','-preset',sources ? 'veryfast' : 'ultrafast','-crf','15','-pix_fmt','yuv420p',outFile);
  await runFfmpeg(args, { cwd: workDir, signal, progress });
}
