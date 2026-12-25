#!/usr/bin/env node
// Optional capability check. Always use a new local profile and dry-run all TOS operations.
// There is intentionally no login, credentials readout, media input or live mode here.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export function preview(run = execFileSync) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lite-cli-'));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      USERPROFILE: dir,
      XDG_CONFIG_HOME: dir,
      XDG_CACHE_HOME: dir,
      APPDATA: dir,
      LOCALAPPDATA: dir,
      TMPDIR: dir,
      TEMP: dir,
      TMP: dir,
      NO_COLOR: '1',
    };
    for (const k of ['SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL'])
      if (process.env[k]) env[k] = process.env[k];
    const invoke = (bin, args) => {
      try {
        const name = bin + (process.platform === 'win32' ? '.exe' : '');
        const local = fileURLToPath(new URL('../bin/volc/' + name, import.meta.url));
        return run(fs.existsSync(local) ? local : name, args, {
          env,
          cwd: dir,
          timeout: 15000,
          windowsHide: true,
          encoding: 'utf8',
          stdio: 'pipe',
        }).trim();
      } catch (err) {
        if (err.code === 'ENOENT')
          throw new Error('未找到 ' + bin + '，请检查官方可执行程序是否在 PATH 中。');
        throw new Error(bin + ' 命令预演失败，请检查安装版本与当前系统支持。');
      }
    };
    const versions = { ve: invoke('ve', ['version']), tos: invoke('ve-tos-cli', ['--version']) };
    const profile = 'lite-dry-' + randomBytes(5).toString('hex');
    const bucket = 'tos://' + profile;
    const file = bucket + '/asr/check.bin';
    const opts = [
      '--profile',
      profile,
      '--config-path',
      path.join(dir, 'config.toml'),
      '--credentials-path',
      path.join(dir, 'credentials.toml'),
      '--output',
      'json',
    ];
    const local = JSON.parse(invoke('ve-tos-cli', [...opts, 'config', 'set', 'auth_mode', 'unified']));
    if (!local.success) throw new Error('临时统一凭证配置不可用。');
    const flags = [
      ...opts,
      '--region',
      'cn-beijing',
      '--endpoint',
      'https://tos-cn-beijing.volces.com',
      '--auth-mode',
      'unified',
      '--dry-run',
    ];
    const rules = {
      Rules: [{ ID: 'expire-asr', Prefix: 'asr/', Status: 'Enabled', Expiration: { Days: 1 } }],
    };
    fs.writeFileSync(path.join(dir, 'check.bin'), randomBytes(32), { mode: 0o600 });
    const steps = [
      ['新建私有桶', 'mb', bucket, '--acl', 'private', '--storage-class', 'STANDARD'],
      ['读取桶权限', 'acl', 'get', bucket],
      ['设置私有权限', 'acl', 'set', bucket, '--acl', 'private'],
      ['检查桶策略', 'policy', 'get', bucket],
      ['设置过期规则', 'lifecycle', 'set', bucket, '--config', JSON.stringify(rules)],
      ['读取过期规则', 'lifecycle', 'get', bucket],
      [
        '上传随机数据',
        'object',
        'upload',
        file,
        '--body',
        'check.bin',
        '--content-type',
        'application/octet-stream',
      ],
      ['检查临时链接命令', 'presign', file, '--expires', '300', '--method', 'GET'],
      ['下载', 'object', 'download', file, '--body', 'read.bin'],
      ['删除测试对象', 'object', 'delete', file, '--force', '--confirm', file],
      ['检查空桶', 'object', 'list', bucket, '--max-keys', '5'],
      ['删除测试桶', 'rb', bucket, '--force', '--confirm', bucket],
    ];
    const planned = [];
    for (const [name, ...args] of steps) {
      const result = JSON.parse(invoke('ve-tos-cli', [...flags, ...args]));
      if (!result.success || result.data?.dry_run !== true)
        throw new Error(name + '未返回明确的预演标记，已停止。');
      planned.push(name);
    }
    return {
      ok: true,
      mode: 'dry-run',
      versions,
      planned,
      message: '仅验证命令兼容性，未登录、未创建云资源。实际权限、无凭证下载和豆包转写仍需单独验证。',
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 2) throw new Error('本命令只做预演，不接受账号、素材或执行参数。');
    console.log(JSON.stringify(preview(), null, 2));
  } catch (err) {
    console.error(err instanceof SyntaxError ? '工具未返回预期 JSON，已停止。' : err.message);
    process.exitCode = 1;
  }
}
