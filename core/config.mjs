import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const APP_NAME = 'AI Cut';
export const APP_VERSION = '0.8.0';
export const DEFAULT_PORT = Number(process.env.AI_CUT_PORT || process.env.JACKAICUT_LITE_PORT || 4173);

export function getLocalAsrCommand() {
  return (process.env.AI_CUT_LOCAL_ASR_CMD ?? process.env.JACKAICUT_LOCAL_ASR_CMD ?? '').trim();
}

/**
 * Resolve persistent data directory (cross-platform: macOS / Windows / Linux).
 * Defaults to ./data inside the portable folder so users can copy the whole
 * folder to a new computer and keep everything working.
 */
export function getDataDir(projectRoot) {
  const dir = process.env.AI_CUT_DATA_DIR || process.env.JACKAICUT_LITE_DATA_DIR;
  if (dir) return path.resolve(dir);
  return path.join(projectRoot, 'data');
}

export function ensureDir(dirPath, mode = 0o755) {
  fs.mkdirSync(dirPath, { recursive: true, mode });
  return dirPath;
}

export function atomicWriteJson(filePath, data, mode = 0o644) {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function bundled(name) {
  const file = fileURLToPath(new URL('../bin/' + name + (process.platform === 'win32' ? '.exe' : ''), import.meta.url));
  return fs.existsSync(file) ? file : name;
}

export function getFfmpegBin() {
  return process.env.FFMPEG || bundled('ffmpeg');
}

export function getFfprobeBin() {
  return process.env.FFPROBE || bundled('ffprobe');
}

export function detectOrientation(width, height) {
  if (!width || !height) return { orientation: 'unknown', defaultMaxChars: 16 };
  const ratio = width / height;
  if (ratio < 0.85) return { orientation: 'portrait', defaultMaxChars: 10 };
  if (ratio > 1.15) return { orientation: 'landscape', defaultMaxChars: 16 };
  return { orientation: 'square', defaultMaxChars: 16 };
}
