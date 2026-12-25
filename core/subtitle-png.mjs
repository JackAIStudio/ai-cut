import { captionStyles, captionGeometry } from '../public/caption-style.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);

/**
 * Cross-platform high-aesthetic transparent PNG subtitle renderer.
 * Zero npm dependencies; works even when local FFmpeg is built without libass/drawtext:
 *  - macOS: native Swift (AppKit + CoreGraphics, crisp PingFang SC + true rounded pill)
 *  - Windows: built-in PowerShell .NET System.Drawing (crisp Microsoft YaHei + rounded pill)
 */

const SWIFT_RENDERER = `
import Foundation
import AppKit
import CoreGraphics

struct CueSpec: Decodable {
  let index: Int
  let text: String
  let file: String
}

struct JobSpec: Decodable {
  let width: Int
  let height: Int
  let ink: [Int]
  let plate: [Int]?
  let edge: [Int]?
  let fontSize, margin, padX, padY, radius: CGFloat
  let fontName: String
  let blankFile: String
  let cues: [CueSpec]
}

let args = CommandLine.arguments
guard args.count >= 2 else { exit(1) }
let data = try Data(contentsOf: URL(fileURLWithPath: args[1]))
let job = try JSONDecoder().decode(JobSpec.self, from: data)

let W = job.width
let H = job.height
let fontSize = job.fontSize
let marginH = round(CGFloat(W) * 0.065)
func color(_ rgba: [Int]) -> NSColor {
  let c = rgba.map { CGFloat($0) / 255.0 }
  return NSColor(srgbRed: c[0], green: c[1], blue: c[2], alpha: c[3])
}

let font = NSFont(name: job.fontName.isEmpty ? "PingFangSC-Semibold" : job.fontName, size: fontSize)
  ?? NSFont(name: "PingFang SC", size: fontSize)
  ?? NSFont.boldSystemFont(ofSize: fontSize)

func saveBitmap(_ width: Int, _ height: Int, to filePath: String, draw: (CGContext) -> Void) throws {
  let rep = NSBitmapImageRep(
    bitmapDataPlanes: nil,
    pixelsWide: width,
    pixelsHigh: height,
    bitsPerSample: 8,
    samplesPerPixel: 4,
    hasAlpha: true,
    isPlanar: false,
    colorSpaceName: .deviceRGB,
    bytesPerRow: 0,
    bitsPerPixel: 0
  )!
  rep.size = NSSize(width: width, height: height)
  NSGraphicsContext.saveGraphicsState()
  let nsCtx = NSGraphicsContext(bitmapImageRep: rep)!
  NSGraphicsContext.current = nsCtx
  let cg = nsCtx.cgContext
  cg.setAllowsAntialiasing(true)
  cg.setShouldAntialias(true)
  cg.setAllowsFontSmoothing(true)
  cg.setShouldSmoothFonts(true)
  cg.clear(CGRect(x: 0, y: 0, width: width, height: height))
  draw(cg)
  NSGraphicsContext.restoreGraphicsState()
  guard let png = rep.representation(using: .png, properties: [:]) else {
    throw NSError(domain: "subtitle", code: 2)
  }
  try png.write(to: URL(fileURLWithPath: filePath))
}

// 1. Blank fully transparent frame
try saveBitmap(W, H, to: job.blankFile) { _ in }

let para = NSMutableParagraphStyle()
para.alignment = .center
para.lineBreakMode = .byWordWrapping

// 2. Render each cue
for cue in job.cues {
  try saveBitmap(W, H, to: cue.file) { cg in
    let maxTextW = CGFloat(W) - marginH * 2
    // No stroke on boxed text. Stroking a CJK glyph path can trace its
    // interior contours at the junctions, producing visible white seams.
    let attrs: [NSAttributedString.Key: Any] = [
      .font: font, .paragraphStyle: para, .foregroundColor: color(job.ink),
    ]
    let attrStr = NSAttributedString(string: cue.text, attributes: attrs)
    let measured = attrStr.boundingRect(
      with: NSSize(width: maxTextW, height: CGFloat(H) * 0.4),
      options: [.usesLineFragmentOrigin, .usesFontLeading]
    )
    let textW = ceil(measured.width) + 2
    let textH = ceil(measured.height)
    let rect = CGRect(x: round((CGFloat(W) - textW) / 2.0),
                      y: job.margin + (job.plate == nil ? 0 : job.padY),
                      width: textW, height: textH)
    let opts: NSString.DrawingOptions = [.usesLineFragmentOrigin, .usesFontLeading]
    if let plate = job.plate {
      let background = rect.insetBy(dx: -job.padX, dy: -job.padY)
      color(plate).setFill()
      NSBezierPath(roundedRect: background, xRadius: job.radius, yRadius: job.radius).fill()
    } else if let edge = job.edge {
      var outline = attrs
      outline[.strokeColor] = color(edge)
      outline[.strokeWidth] = -9.5
      let shadow = NSShadow()
      shadow.shadowBlurRadius = fontSize * 0.14
      shadow.shadowOffset = NSSize(width: 0, height: -2)
      shadow.shadowColor = NSColor(calibratedWhite: 0, alpha: 0.7)
      outline[.shadow] = shadow
      NSAttributedString(string: cue.text, attributes: outline).draw(with: rect, options: opts)
    }
    attrStr.draw(with: rect, options: opts)
  }
}
`;

const POWERSHELL_RENDERER = `
param([string]$SpecPath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$job = Get-Content -Raw -Encoding UTF8 $SpecPath | ConvertFrom-Json
$W = [int]$job.width
$H = [int]$job.height
function Get-CaptionColor($rgba) {
  return [System.Drawing.Color]::FromArgb([int]$rgba[3], [int]$rgba[0], [int]$rgba[1], [int]$rgba[2])
}
$fontSize = [float]$job.fontSize
$marginH = [Math]::Round($W * 0.065)
$marginV = [float]$job.margin
$fontName = if ($job.fontName) { $job.fontName } else { "Microsoft YaHei" }

function New-RoundedRectPath([float]$x, [float]$y, [float]$w, [float]$h, [float]$r) {
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($x, $y, $d, $d, 180, 90)
  $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
  $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
  $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return $p
}

$blank = New-Object System.Drawing.Bitmap($W, $H, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$blank.Save($job.blankFile, [System.Drawing.Imaging.ImageFormat]::Png)
$blank.Dispose()

$font = New-Object System.Drawing.Font($fontName, [float]$fontSize, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$fmt = New-Object System.Drawing.StringFormat
$fmt.Alignment = [System.Drawing.StringAlignment]::Center

foreach ($cue in $job.cues) {
  $bmp = New-Object System.Drawing.Bitmap($W, $H, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)

  $maxW = [float]($W - $marginH * 2)
  $size = $g.MeasureString($cue.text, $font, [int]$maxW, $fmt)
  $tw = [Math]::Ceiling($size.Width) + 12
  $th = [Math]::Ceiling($size.Height) + 6
  $tx = [float][Math]::Round(($W - $tw) / 2.0)
  $ty = [float]($H - $marginV - $th)

  if ($null -ne $job.plate) {
    $px = [float]$job.padX
    $py = [float]$job.padY
    $ty -= $py
    $path = New-RoundedRectPath ($tx - $px) ($ty - $py) ($tw + $px * 2) ($th + $py * 2) ([float]$job.radius)
    $bgBrush = [System.Drawing.SolidBrush]::new((Get-CaptionColor $job.plate))
    $g.FillPath($bgBrush, $path)
    $bgBrush.Dispose()
    $path.Dispose()
    $textBrush = [System.Drawing.SolidBrush]::new((Get-CaptionColor $job.ink))
    $g.DrawString($cue.text, $font, $textBrush, (New-Object System.Drawing.RectangleF($tx, $ty, $tw, $th)), $fmt)
    $textBrush.Dispose()
  } else {
    $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
    $gp.AddString($cue.text, $font.FontFamily, [int][System.Drawing.FontStyle]::Bold, [float]$fontSize, (New-Object System.Drawing.RectangleF($tx, $ty, $tw, $th)), $fmt)
    $strokeCol = Get-CaptionColor $job.edge
    $fillCol = Get-CaptionColor $job.ink
    $pen = New-Object System.Drawing.Pen($strokeCol, [float][Math]::Max(4, $fontSize * 0.14))
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $brush = New-Object System.Drawing.SolidBrush($fillCol)
    $g.DrawPath($pen, $gp)
    $g.FillPath($brush, $gp)
    $pen.Dispose()
    $brush.Dispose()
    $gp.Dispose()
  }

  $bmp.Save($cue.file, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $bmp.Dispose()
}
$font.Dispose()
`;

/**
 * Render transparent PNG subtitle frames + FFmpeg concat timeline file inside workDir.
 * Returns { concatFileName: 'subs_png.txt', renderer: 'swift' | 'powershell' }.
 */
export async function renderSubtitlePngTrack({
  signal,
  cues,
  totalDurationMs,
  width,
  height,
  style = 'clean_outline',
  fontName = '',
  workDir,
}) {
  const pngDir = path.join(workDir, 'sub_pngs');
  fs.mkdirSync(pngDir, { recursive: true });
  const blankFile = path.join(pngDir, 'blank.png');

  const cueSpecs = cues.map((c, idx) => ({
    index: idx + 1,
    text: c.text,
    file: path.join(pngDir, `cue_${String(idx + 1).padStart(4, '0')}.png`),
  }));

  const specPath = path.join(workDir, 'sub_png_spec.json');
  fs.writeFileSync(
    specPath,
    JSON.stringify({
      width, height, fontName, blankFile, cues: cueSpecs,
      ...captionStyles[style], ...captionGeometry(width,height),
    }, null, 2),
    'utf8',
  );

  let renderer = '';
  if (process.platform === 'darwin') {
    const swiftFile = path.join(workDir, 'render_subs.swift');
    fs.writeFileSync(swiftFile, SWIFT_RENDERER, 'utf8');
    // Some swift-driver builds trap at startup with a custom non-ASCII TMPDIR.
    // Use the OS default only for compiler scratch files. Keep all output paths intact.
    const env = { ...process.env };
    if (/[^\x00-\x7f]/.test(env.TMPDIR || '')) delete env.TMPDIR;
    await run('swift', [swiftFile, specPath], { cwd: workDir, env, signal, timeout: 300000, windowsHide: true });
    renderer = 'macos-coregraphics';
  } else if (process.platform === 'win32') {
    const psFile = path.join(workDir, 'render_subs.ps1');
    fs.writeFileSync(psFile, '\uFEFF' + POWERSHELL_RENDERER, 'utf8');
    await run(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psFile, specPath],
      { cwd: workDir, signal, timeout: 300000, windowsHide: true },
    );
    renderer = 'windows-gdi+';
  } else {
    throw new Error('当前平台缺少 libass，且暂未配置 PNG 字幕渲染器。');
  }

  // Build FFmpeg concat demuxer timeline referencing relative paths inside workDir
  const timeline = [];
  let cursorMs = 0;
  const pushSpan = (relPath, durationMs) => {
    const durSec = Math.max(0.001, durationMs / 1000);
    timeline.push(`file '${relPath}'`);
    timeline.push(`duration ${durSec.toFixed(4)}`);
  };

  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i];
    const start = Math.max(cursorMs, Math.round(cue.startMs));
    const end = Math.max(start + 1, Math.round(cue.endMs));
    if (start > cursorMs) {
      pushSpan('sub_pngs/blank.png', start - cursorMs);
    }
    pushSpan(`sub_pngs/cue_${String(i + 1).padStart(4, '0')}.png`, end - start);
    cursorMs = end;
  }
  const endTail = Math.max(50, Math.round(totalDurationMs) - cursorMs);
  pushSpan('sub_pngs/blank.png', endTail);
  // FFmpeg concat demuxer requires repeating the final image without duration
  timeline.push(`file 'sub_pngs/blank.png'`);

  const concatFileName = 'subs_png.txt';
  fs.writeFileSync(path.join(workDir, concatFileName), timeline.join('\n') + '\n', 'utf8');
  return { concatFileName, renderer };
}
