import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureDir, getFfmpegBin } from './config.mjs';

/**
 * Extract video frames at exact millisecond timestamps so multimodal AI Agents
 * can visually inspect on-screen names, expressions, or products without DaVinci Resolve.
 */
export function extractVideoFrames({ mediaPath, timestampsMs, outDir, maxWidth = 960 }) {
  if (!fs.existsSync(mediaPath)) throw new Error(`未找到媒体文件：${mediaPath}`);
  ensureDir(outDir);
  const results = [];

  for (let i = 0; i < timestampsMs.length; i++) {
    const ms = Math.max(0, Math.round(Number(timestampsMs[i]) || 0));
    const sec = (ms / 1000).toFixed(3);
    const outFile = path.join(outDir, `frame_${String(i + 1).padStart(2, '0')}_${ms}ms.jpg`);
    execFileSync(
      getFfmpegBin(),
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-y',
        '-ss',
        sec,
        '-i',
        mediaPath,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${maxWidth},iw)':-2`,
        '-q:v',
        '3',
        outFile,
      ],
      { stdio: 'pipe', timeout: 30000 },
    );
    results.push({ atMs: ms, path: outFile });
  }

  return results;
}
