import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { getFfmpegBin, getFfprobeBin } from './config.mjs';
import { prepareCaptions } from './captions.mjs';
import { createAsrRegistry } from '../providers/asr/index.mjs';

// No imports, no workbench state, no speech or example videos. Render a temporary subtitle layer.
export async function checkMachine(providerId = 'local') {
  const result = { ok: false, node: process.version, platform: process.platform, steps: [], notes: [] };
  const run = (bin, args) =>
    execFileSync(bin, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 15000,
      stdio: 'pipe',
    });
  let workDir,
    step = 'Node.js';
  try {
    if (Number(process.versions.node.split('.')[0]) < 20) throw new Error('请使用 Node.js 20 或更新版本。');
    for (const [label, bin] of [
      ['FFmpeg', getFfmpegBin()],
      ['FFprobe', getFfprobeBin()],
    ]) {
      step = label;
      result.steps.push(label + ' · ' + run(bin, ['-version']).split(/\r?\n/)[0].slice(0, 65));
    }
    step = 'H.264 和 AAC 编码器';
    const encoders = run(getFfmpegBin(), ['-hide_banner', '-encoders']);
    for (const name of ['libx264', 'aac'])
      if (!encoders.split(/\r?\n/).some((line) => line.trim().split(/\s+/)[1] === name))
        throw new Error('FFmpeg 缺少 ' + name + '。');
    result.steps.push(step);
    step = '中文字幕';
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'AI Cut 自检-'));
    const { pngSubConcat, assFileName } = await prepareCaptions({
      workDir,
      cues: [{ startMs: 0, endMs: 500, text: '字幕' }],
      plan: { summary: { outputDurationMs: 500 } },
      width: 640,
      height: 360,
      subSettings: {},
      burnSubtitles: true,
      subtitleStyle: 'clean_outline',
      notes: result.notes,
      onProgress: () => {},
    });
    if (
      !fs.existsSync(path.join(workDir, pngSubConcat || assFileName)) ||
      !fs.readFileSync(path.join(workDir, 'result.srt'), 'utf8').includes('字幕')
    )
      throw new Error('字幕层或 SRT 不完整。');
    result.steps.push('中文字幕层和 SRT');
    step = '语音工具';
    if (providerId === 'doubao') {
      const status = await createAsrRegistry(workDir).get('doubao').preflight();
      if (!status.installed) throw new Error('请运行 npm run setup:doubao。');
      result.steps.push('火山 CLI、存储工具与临时链接程序');
      result.ok = true;
      result.message = '豆包工具安装检查通过。登录、存储及语音服务状态需要单独验证。';
      return result;
    }
    step = '本机语音识别';
    const local = createAsrRegistry(workDir).get();
    const status = await local.preflight({ verify: true });
    if (!status.configured) throw new Error(status.message);
    result.steps.push(status.custom ? '自定义本机命令格式' : '本机语音模型校验与加载');
    if (status.custom) result.notes.push(status.message);
    result.ok = true;
    result.message = '环境自检通过。请用自己的口播视频开始剪辑。';
  } catch (err) {
    result.message = step + '未通过。' + err.message.slice(0, 500);
  } finally {
    if (workDir)
      try {
        fs.rmSync(workDir, { recursive: true, force: true });
      } catch {
        result.notes.push('临时字幕目录保留在 ' + workDir);
      }
  }
  return result;
}
