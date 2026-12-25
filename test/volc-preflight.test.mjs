import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { preview } from '../scripts/volc-preflight.mjs';

test('preview uses a disposable profile, no user credentials and no non-preview TOS requests', () => {
  const calls = [];
  const result = preview((command, args, options) => {
    calls.push({ command, args, options });
    if (args.length === 1) return '0.0.0';
    if (args.includes('config')) return '{"success":true}';
    return '{"success":true,"data":{"dry_run":true}}';
  });
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.planned.length, 12);
  assert.equal(calls.length, 15);
  const dir = calls[0].options.cwd;
  assert.equal(fs.existsSync(dir), false);
  for (const { args, options } of calls) {
    assert.equal(options.env.HOME, dir);
    assert.equal(options.env.USERPROFILE, dir);
    assert.ok(!Object.keys(options.env).some((k) => /CREDENTIAL|TOKEN|TOS_|^VOLC/.test(k)));
    if (args.length === 1) {
      assert.ok(['version', '--version'].includes(args[0]));
      continue;
    }
    assert.equal(path.dirname(args[args.indexOf('--config-path') + 1]), dir);
    assert.equal(path.dirname(args[args.indexOf('--credentials-path') + 1]), dir);
    assert.match(args[args.indexOf('--profile') + 1], /^lite-dry-[a-f0-9]{10}$/);
    if (args.includes('config')) {
      assert.deepEqual(args.slice(-4), ['config', 'set', 'auth_mode', 'unified']);
      continue;
    }
    assert.ok(args.includes('--dry-run'));
    assert.equal(args[args.indexOf('--auth-mode') + 1], 'unified');
    for (const a of args.filter((k) => k.startsWith('tos://')))
      assert.match(a, /^tos:\/\/lite-dry-[a-f0-9]{10}(\/asr\/check\.bin)?$/);
  }
});

test('stop on missing dry-run proof, remove scratch files and reject live flags', () => {
  let count = 0,
    dir;
  assert.throws(
    () =>
      preview((command, args, options) => {
        dir = options.cwd;
        count++;
        return '{"success":true,"data":{}}';
      }),
    /未返回明确的预演标记/
  );
  assert.equal(count, 4);
  assert.equal(fs.existsSync(dir), false);
  const run = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../scripts/volc-preflight.mjs', import.meta.url)), '--live'],
    { encoding: 'utf8' }
  );
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /只做预演/);
});
