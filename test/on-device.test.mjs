import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupWords, splitAt, timedWords } from '../providers/asr/paraformer.mjs';
import { createAsrRegistry } from '../providers/asr/index.mjs';
import { buildOutputSubtitles } from '../core/transcript.mjs';

test('local token onsets split retakes without swallowing the pause or changing timebase', () => {
  const words = timedWords(
    { tokens: ['新', 'a', 'i', '新', '模', '型'], timestamps: [0.04, 0.21, 0.38, 1.42, 1.56, 1.7] },
    24000,
    25800
  );
  const doc = groupWords(words);
  assert.deepEqual(
    doc.sentences.map((s) => s.text),
    ['新AI', '新模型']
  );
  assert.equal(doc.words[0].beginMs, 24040);
  assert.equal(doc.words[1].beginMs, 24210);
  assert.ok(doc.words[1].endMs < 25000);
  assert.equal(doc.sentences[1].beginMs, 25420);
  assert.equal(doc.sentences[1].endMs, 25800);
  assert.deepEqual(
    doc.sentences.flatMap((s) => s.wordIds),
    doc.words.map((w) => w.id)
  );
});

test('subwords and coincident onsets do not create zero-length words', () => {
  const words = timedWords(
    { tokens: ['hello', 'wor@@', 'ld', '你', '好'], timestamps: [0, 0.4, 0.5, 0.8, 0.8] },
    0,
    1020
  );
  assert.deepEqual(
    words.map((w) => w.text),
    ['hello', 'world', '你好']
  );
  assert.ok(words.every((w) => w.endMs > w.beginMs));
  assert.throws(() => timedWords({ tokens: ['字'], timestamps: [] }, 0, 1000), /时间戳/);
  assert.throws(() => timedWords({ tokens: ['字'], timestamps: [1.5] }, 0, 1000), /超出片段/);
});

test('long input splits close to silence, while short input stays in one window', () => {
  const rate = 16000,
    pcm = new Float32Array(rate * 29).fill(0.2);
  pcm.fill(0, rate * 21, rate * 21 + 3200);
  assert.equal(splitAt(pcm.subarray(0, rate * 8)), rate * 8);
  const point = splitAt(pcm);
  assert.ok(point > rate * 21 && point < rate * 21 + 3200);
});

test('local and optional Doubao are registered and unknown providers fail before transcription', async () => {
  const registry = createAsrRegistry('.');
  assert.equal(registry.get().id, 'local');
  assert.throws(() => registry.get('other'), /仅支持 local 或 doubao/);
  assert.deepEqual(
    (await registry.listStatus()).providers.map((p) => p.mode),
    ['local','doubao']
  );
});

test('a degree adverb stays with the following adjective in a character-level transcript', () => {
  for (const [a, b] of [
    ['这台电脑开机怎么这么快', '我还没来得及看清楚'],
    ['这个房间看起来非常大', '我们进去逛一圈看看'],
  ]) {
    const words = [...(a + b)].map((text, i) => ({
      id: 'w' + i,
      text,
      beginMs: i * 160,
      endMs: i * 160 + 160,
    }));
    const plan = {
      segments: [{ id: 't', sourceStartMs: 0, outputStartMs: 0, durationMs: words.length * 160, words }],
    };
    assert.deepEqual(
      buildOutputSubtitles(plan, 16).map((c) => c.text),
      [a, b]
    );
  }
});

test('portable checkout in the skills directory installs twice without rewriting files', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { default: fs } = await import('node:fs');
  const { default: path } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const temp = fs.mkdtempSync(path.join(tmpdir(), 'AI Cut 便携安装-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'ai-cut');
  const files = ['SKILL.md', 'references/doubao-asr.md', 'scripts/install-skill.mjs', 'cli.mjs'];
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(new URL('../' + file, import.meta.url), path.join(root, file));
  }
  const run = () => execFileSync(process.execPath, [path.join(root, 'scripts/install-skill.mjs'), '--dir', temp], { stdio: 'pipe' });
  run();
  run();
  for (const file of files) {
    assert.deepEqual(fs.readFileSync(path.join(root, file)), fs.readFileSync(new URL('../' + file, import.meta.url)));
  }
  assert.deepEqual(fs.readdirSync(root).sort(), ['SKILL.md', 'cli.mjs', 'references', 'scripts']);
  fs.unlinkSync(path.join(root, 'references/doubao-asr.md'));
  assert.throws(run, /doubao-asr/);
});

test('skill installs and refreshes in place without silently replacing another root', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { default: fs } = await import('node:fs');
  const { default: path } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const { fileURLToPath } = await import('node:url');
  const temp = fs.mkdtempSync(path.join(tmpdir(), 'AI Cut 安装-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const install = (...extra) =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../scripts/install-skill.mjs', import.meta.url)), '--dir', temp, ...extra],
      { stdio: 'pipe' }
    );
  const skillDir = path.join(temp, 'ai-cut');
  const file = path.join(skillDir, 'SKILL.md');
  install();
  const original = fs.readFileSync(file, 'utf8');
  install();
  assert.deepEqual(fs.readdirSync(skillDir).sort(), ['SKILL.md', 'references']);
  fs.writeFileSync(file, original + '\nlocal changes\n');
  install();
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  const backup = fs.readdirSync(skillDir).find((s) => s.endsWith('.bak'));
  assert.match(fs.readFileSync(path.join(skillDir, backup), 'utf8'), /local changes/);
  const guide = path.join(skillDir, 'references', 'doubao-asr.md');
  const expected = fs.readFileSync(new URL('../references/doubao-asr.md', import.meta.url), 'utf8');
  assert.equal(fs.readFileSync(guide, 'utf8'), expected);
  fs.unlinkSync(guide);
  install();
  assert.equal(fs.readFileSync(guide, 'utf8'), expected);
  fs.writeFileSync(guide, 'edited locally');
  const other = original.replace(/工作台根目录为.*?。/, '工作台根目录为另一个目录。');
  fs.writeFileSync(file, other);
  assert.throws(() => install(), /绑定其他目录/);
  assert.equal(fs.readFileSync(file, 'utf8'), other);
  assert.equal(fs.readFileSync(guide, 'utf8'), 'edited locally');
  install('--update');
  assert.equal(fs.readFileSync(guide, 'utf8'), expected);
  const guideBackup = fs.readdirSync(path.dirname(guide)).find((f) => f.endsWith('.bak'));
  assert.equal(fs.readFileSync(path.join(path.dirname(guide), guideBackup), 'utf8'), 'edited locally');
  assert.equal(fs.readFileSync(file, 'utf8'), original);
});

test('existing local settings keep working until the user provides new overrides', async t => {
  const { getDataDir, getLocalAsrCommand } = await import('../core/config.mjs');
  const { resolve } = await import('node:path');
  const keys = ['AI_CUT_DATA_DIR', 'AI_CUT_LOCAL_ASR_CMD', 'JACKAICUT_LITE_DATA_DIR', 'JACKAICUT_LOCAL_ASR_CMD'];
  const original = keys.map(k => process.env[k]);
  t.after(() => keys.forEach((k, i) => {
    if (original[i] === undefined) delete process.env[k];
    else process.env[k] = original[i];
  }));
  for (const k of keys) delete process.env[k];
  assert.equal(getDataDir(resolve('project')), resolve('project', 'data'));
  assert.equal(getLocalAsrCommand(), '');
  process.env.JACKAICUT_LITE_DATA_DIR = 'existing';
  process.env.JACKAICUT_LOCAL_ASR_CMD = 'existing {audio} {out}';
  assert.equal(getDataDir('project'), resolve('existing'));
  assert.equal(getLocalAsrCommand(), 'existing {audio} {out}');
  process.env.AI_CUT_DATA_DIR = 'new';
  process.env.AI_CUT_LOCAL_ASR_CMD = ' new {audio} {out} ';
  assert.equal(getDataDir('project'), resolve('new'));
  assert.equal(getLocalAsrCommand(), 'new {audio} {out}');
});
