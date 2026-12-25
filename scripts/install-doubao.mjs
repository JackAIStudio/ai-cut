// Install only the cloud toolchain. Do not run a login, create resources or fetch ASR model weights.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { binary } from '../providers/asr/volc.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const dest = path.dirname(binary('ve'));
const target = {
  'darwin-arm64': 'aarch64-apple-darwin',
  'darwin-x64': 'x86_64-apple-darwin',
  'win32-x64': 'x86_64-pc-windows-msvc',
  'linux-x64': 'x86_64-unknown-linux-gnu.2.17',
  'linux-arm64': 'aarch64-unknown-linux-gnu',
}[process.platform + '-' + process.arch];
const run = (file, args, opts = {}) =>
  execFileSync(file, args, { cwd: root, stdio: 'inherit', windowsHide: true, ...opts });
function setup() {
  if (!target) throw new Error('当前系统暂无匹配的官方存储工具，请使用本机识别。');
  fs.mkdirSync(dest, { recursive: true });
  const stage = fs.mkdtempSync(path.join(dest, '.setup-'));
  const buildDir = path.join(root, 'tools', 'tos-link');
  try {
    const bridge = path.join(stage, path.basename(binary('lite-tos-link')));
    try {
      run('go', ['build', '-mod=readonly', '-trimpath', '-ldflags=-s -w', '-o', bridge, '.'], {
        cwd: buildDir,
        env: { ...process.env, CGO_ENABLED: '0', GOWORK: 'off' },
      });
    } catch {
      throw new Error('请安装 Go 1.22 或以上版本并确认可下载官方 SDK 依赖，然后重试。');
    }
    if (!fs.existsSync(binary('ve')) || !fs.existsSync(binary('ve-tos-cli'))) {
      if (!process.env.npm_execpath) throw new Error('请通过 npm run setup:doubao 安装。');
      const pkg = path.join(stage, 'tools');
      fs.mkdirSync(pkg);
      fs.writeFileSync(path.join(pkg, 'package.json'), '{"private":true}');
      const env = { ...process.env, VOLCENGINE_CLI_SKIP_SKILLS: '1', VOLCENGINE_CLI_INSTALL_PROXY_CLIS: '0' };
      for (const k of [
        'VOLCENGINE_CLI_DOWNLOAD_BASE_URL',
        'VE_STORAGE_UNI_CLI_REPO_URL',
        'VE_STORAGE_UNI_CLI_VERSION',
      ])
        delete env[k];
      run(
        process.execPath,
        [
          process.env.npm_execpath,
          'install',
          '--prefix',
          pkg,
          '--no-audit',
          '--no-fund',
          '--registry=https://registry.npmjs.org',
          '--save-exact',
          '@volcengine/cli@2.0.9',
          've-tos-cli@1.0.4',
        ],
        { env, cwd: pkg }
      );
      const paths = {
        ve: ['@volcengine', 'cli', 'bin'],
        've-tos-cli': ['ve-tos-cli', 'vendor', target, 'bin'],
      };
      for (const [name, parts] of Object.entries(paths)) {
        if (fs.existsSync(binary(name))) continue;
        const source = path.join(pkg, 'node_modules', ...parts, path.basename(binary(name)));
        fs.copyFileSync(source, binary(name), fs.constants.COPYFILE_EXCL);
        fs.chmodSync(binary(name), 0o755);
      }
    }
    fs.renameSync(bridge, binary('lite-tos-link'));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 3 });
  }
  run(process.execPath, ['scripts/volc-preflight.mjs']);
}
try {
  setup();
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
