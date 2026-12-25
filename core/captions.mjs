import { captionStyles, captionGeometry } from '../public/caption-style.mjs';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { generateSrt, formatAssTime } from './transcript.mjs';
import { getFfmpegBin } from './config.mjs';
import { renderSubtitlePngTrack } from './subtitle-png.mjs';

function defaultSubtitleFont() {
  if (process.platform === 'darwin') return 'PingFang SC';
  if (process.platform === 'win32') return 'Microsoft YaHei';
  return 'Noto Sans CJK SC';
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}')
    .replace(/\r?\n/g, '\\N');
}

/**
 * Generate an ASS subtitle file tailored to target resolution and orientation.
 */
export function generateAss(cues, { width, height, style = 'clean_outline', fontName = '' }) {
  const resX = Math.max(320, Math.round(width || 1920));
  const resY = Math.max(320, Math.round(height || 1080));
  const { ink, plate } = captionStyles[style];
  const font = String(fontName || defaultSubtitleFont()).replace(/[,\r\n]/g, '');

  const { fontSize, margin, padY } = captionGeometry(resX, resY);
  const marginH = Math.round(resX * .065);
  const marginV = margin + (plate ? padY : 0);
  const ass = ([r,g,b,a]) => '&H' + [255 - a, b, g, r].map(n => n.toString(16).padStart(2,'0')).join('').toUpperCase();
  const outline = plate ? Math.max(2, padY) : Math.max(1, Math.round(fontSize * .048));
  const border = plate ? ass(plate) : ass(captionStyles[style].edge);
  const shadow = plate ? 0 : Math.max(1, Math.round(fontSize * .04));
  const styleLine = `Style: Default,${font},${fontSize},${ass(ink)},&H0000FFFF,${border},${plate ? border : '&H80000000'},-1,0,0,0,100,100,0,0,${plate ? 3 : 1},${outline},${shadow},2,${marginH},${marginH},${marginV},1`;

  const header = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${resX}`,
    `PlayResY: ${resY}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 2',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    styleLine,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ].join('\n');

  const events = cues
    .map(
      (cue) =>
        `Dialogue: 0,${formatAssTime(cue.startMs)},${formatAssTime(cue.endMs)},Default,,0,0,0,,${escapeAssText(cue.text)}`,
    )
    .join('\n');

  return `${header}\n${events}\n`;
}

let cachedHasLibass = null;
function hasFfmpegAssFilter() {
  if (cachedHasLibass !== null) return cachedHasLibass;
  try {
    const out = execFileSync(getFfmpegBin(), ['-hide_banner', '-filters'], {
      encoding: 'utf8',
      timeout: 10000,
    });
    cachedHasLibass = /\s+ass\s+V->V/m.test(out);
  } catch {
    cachedHasLibass = false;
  }
  return cachedHasLibass;
}

export async function prepareCaptions({
  workDir, cues, plan, width, height, subSettings, burnSubtitles, subtitleStyle, signal, onProgress, notes,
}) {
  let assFileName = '';
  let pngSubConcat = '';
  if (cues.length > 0) {
    fs.writeFileSync(path.join(workDir, 'result.srt'), generateSrt(cues), 'utf8');
    if (burnSubtitles) {
      const usePngOverlay = !hasFfmpegAssFilter() || !!captionStyles[subtitleStyle].plate;
      if (usePngOverlay) {
        onProgress({ stage: 'subtitles', percent: 46, detail: `正在绘制字幕（${cues.length} 条）…` });
        try {
          const rendered = await renderSubtitlePngTrack({
            signal,
            cues,
            totalDurationMs: plan.summary.outputDurationMs,
            width,
            height,
            style: subtitleStyle,
            fontName: subSettings.fontName || '',
            workDir,
          });
          pngSubConcat = rendered.concatFileName;
          notes.push(`已生成硬字幕层（${cues.length} 条 · ${rendered.renderer}）`);
        } catch (pngErr) {
          signal?.throwIfAborted();
          if (hasFfmpegAssFilter()) {
            assFileName = 'subtitles.ass';
            fs.writeFileSync(
              path.join(workDir, assFileName),
              generateAss(cues, { width, height, style: subtitleStyle, fontName: subSettings.fontName || '' }),
              'utf8',
            );
            notes.push(`PNG 字幕渲染回退为 ASS 硬字幕（${cues.length} 条）`);
          } else {
            throw new Error(`无法烧录字幕，请检查本机字幕渲染工具或关闭硬字幕后导出 MP4 和 SRT。${pngErr.message.slice(-300)}`);
          }
        }
      } else {
        assFileName = 'subtitles.ass';
        const assContent = generateAss(cues, {
          width,
          height,
          style: subtitleStyle,
          fontName: subSettings.fontName || '',
        });
        fs.writeFileSync(path.join(workDir, assFileName), assContent, 'utf8');
        notes.push(`已烧录 ASS 硬字幕（${cues.length} 条）`);
      }
    }
  }

  return { pngSubConcat, assFileName };
}
