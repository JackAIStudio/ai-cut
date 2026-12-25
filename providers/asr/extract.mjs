import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getFfmpegBin, getFfprobeBin } from '../../core/config.mjs';

export function extractAsrWav(inputMediaPath, range) {
  if (!inputMediaPath || !fs.existsSync(inputMediaPath)) {
    throw new Error(`未找到媒体文件：${inputMediaPath}`);
  }
  if (range && (!Number.isSafeInteger(range.startMs) || !Number.isSafeInteger(range.endMs) ||
      range.startMs < 0 || range.endMs <= range.startMs)) throw new Error('无效的识别时间范围。');
  const lengthMs = range && range.endMs - range.startMs;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jackaicut-lite-asr-'));
  const wavPath = path.join(tmpDir, 'audio_16k.wav');
  try {
    execFileSync(
      getFfmpegBin(),
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        ...(range ? ['-ss', String(range.startMs / 1000)] : []),
        '-i',
        inputMediaPath,
        // Preserve the media timeline across missing and overlapping audio packets.
        // Decoding straight to PCM would accumulate each gap as subtitle drift.
        ...(range ? ['-t', String(lengthMs / 1000)] : []),
        '-af',
        'aresample=16000:async=1:first_pts=0:min_hard_comp=0.015' +
          (range ? ',atrim=end_sample=' + lengthMs * 16 : ''),
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        wavPath,
      ],
      { stdio: 'pipe', timeout: 300000 },
    );
    const probeRaw = execFileSync(
      getFfprobeBin(),
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', wavPath],
      { encoding: 'utf8', timeout: 15000 },
    );
    const probe = JSON.parse(probeRaw);
    const durationMs = Math.ceil(Number(probe.format?.duration || 0) * 1000 - 1e-6);
    if (range && durationMs > lengthMs) throw new Error('提取的音频超出指定片段，已取消识别。');
    if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 14400000) {
      throw new Error('音频时长异常或超过 4 小时上限');
    }
    return {
      wavPath,
      durationMs,
      cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
    };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw new Error(`音频预处理失败（请确认媒体包含音轨且已安装 ffmpeg/ffprobe）：${err.message}`);
  }
}
