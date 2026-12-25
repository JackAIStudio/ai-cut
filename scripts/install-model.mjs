// Explicit setup only. No model download on opening a project, status, check or transcription.
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { getLocalAsrCommand } from '../core/config.mjs';
import { fileHash, files, modelDir, modelName, verifyModel } from '../providers/asr/model.mjs';

const revision = 'def027084691107096b5ebba69785756d63de6c5';
const hf = 'https://huggingface.co/csukuangfj/' + modelName + '/resolve/' + revision;
const upstream =
  'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' + modelName + '.tar.bz2';
function download(url, output) {
  execFileSync(
    process.platform === 'win32' ? 'curl.exe' : 'curl',
    [
      '-q',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '-fLsS',
      '--connect-timeout',
      '15',
      '--max-time',
      '900',
      '--speed-time',
      '45',
      '--speed-limit',
      '1024',
      '--output',
      output,
      url,
    ],
    { stdio: 'inherit', windowsHide: true }
  );
}

async function install() {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === '--from' && args[1]))
    throw new Error('用法：node scripts/install-model.mjs [--from 本机模型目录]');
  if (!args.length && getLocalAsrCommand()) {
    console.log('使用已配置的本机识别命令，跳过默认模型下载。');
    return;
  }
  try {
    await verifyModel();
    console.log('本机语音模型校验通过。');
    return;
  } catch {
    /* Install missing files without overwriting a working model. */
  }
  fs.mkdirSync(path.dirname(modelDir), { recursive: true });
  const temp = fs.mkdtempSync(path.join(path.dirname(modelDir), '.asr-'));
  try {
    if (args.length) {
      for (const f of files) fs.copyFileSync(path.join(args[1], f.name), path.join(temp, f.name));
    } else {
      console.log('下载本机中文识别模型（约 243 MB），完成后识别无需联网。');
      try {
        for (const f of files) download(hf + '/' + f.name, path.join(temp, f.name));
        await verifyModel(temp);
      } catch {
        console.log('首个来源未成功，改用 sherpa-onnx 官方发布包。');
        const archive = path.join(temp, 'model.tar.bz2');
        download(upstream, archive);
        if ((await fileHash(archive)) !== '9c49fd9c6fb63de8e18c1054cf3d100f804741b7e608e187923cd8ff09fa9f03')
          throw new Error('模型压缩包校验失败，已停止。');
        execFileSync(
          'tar',
          ['-xjf', 'model.tar.bz2', '--strip-components=1', ...files.map((f) => modelName + '/' + f.name)],
          { cwd: temp, windowsHide: true }
        );
      }
    }
    await verifyModel(temp);
    fs.mkdirSync(modelDir, { recursive: true });
    for (const f of files) fs.renameSync(path.join(temp, f.name), path.join(modelDir, f.name));
    console.log('已安装并校验本机识别模型。');
  } finally {
    fs.rmSync(temp, { force: true, recursive: true });
  }
}
install().catch((err) => {
  console.error('模型安装失败。' + err.message);
  process.exitCode = 1;
});
