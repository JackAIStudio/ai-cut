import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { TaskStore } from '../core/task-store.mjs';
import { getFfmpegBin } from '../core/config.mjs';
import { getDraft } from '../core/edit.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = (...args) => execFileSync(getFfmpegBin(), ['-v', 'error', '-nostdin', ...args], { stdio: 'pipe' });
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Lite 合剪-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const store = new TaskStore(dir);
  const env = {
    ...process.env,
    JACKAICUT_LITE_DATA_DIR: dir,
  };
  const cli = (...args) =>
    JSON.parse(execFileSync(process.execPath, ['cli.mjs', ...args], { env, cwd: root, stdio: 'pipe' }));
  function mcp(name, args) {
    const req = JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } });
    const { result } = JSON.parse(
      execFileSync(process.execPath, ['mcp-server.mjs'], { cwd: root, env, input: req + '\n' })
    );
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  function clip(filename, color, hz, size = '180x320', fps = 30) {
    const out = path.join(dir, filename + '.mp4');
    run(
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${size}:r=${fps}:d=2`,
      ...(hz ? ['-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=2`, '-c:a', 'aac'] : []),
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      out
    );
    return out;
  }
  function ready(file, text) {
    const original = store.importMedia(file);
    const w = { id: 'w1', index: 0, text, sentenceId: 's1', beginMs: 100, endMs: 1700 };
    const s = { id: 's1', text, wordIds: ['w1'], beginMs: w.beginMs, endMs: w.endMs };
    store.saveTranscript(original, {
      providerId: 'local',
      transcript: { durationMs: 2000, words: [w], sentences: [s] },
    });
    return store.getTask(original.id);
  }
  return { dir, store, cli, mcp, clip, ready };
}

// Decode picture and tone from the actual deliverable, independent of the saved edit list.
function checkMedia(file, second, channel, hz) {
  const rgb = run(
    '-ss',
    String(second),
    '-i',
    file,
    '-vf',
    'crop=24:24:(iw-24)/2:(ih-24)/2,scale=1:1',
    '-frames:v',
    '1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    'pipe:1'
  );
  assert.ok(rgb[channel] > 90 && rgb[channel] === Math.max(...rgb), 'RGB ' + [...rgb]);
  const data = run('-ss', String(second), '-i', file, '-t', '0.3', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1');
  let count = 0;
  for (let i = 2; i < data.length; i += 2) if (data.readInt16LE(i - 2) < 0 && data.readInt16LE(i) >= 0) count++;
  assert.ok(Math.abs(count / 0.3 - hz) < 10, 'frequency ' + count / 0.3);
}

test('three phone clips share one editable timeline, keeping distinct IDs, reordered audio, pictures and subtitles', (t) => {
  const { dir, store, cli, mcp, clip, ready } = setup(t);
  const red = clip('先录结尾', 'red', 440, '320x180', 25);
  const rotated = path.join(dir, '旋转 90.mov');
  try {
    run('-display_rotation:v:0', '90', '-i', red, '-c', 'copy', rotated);
  } catch {
    run('-y', '-i', red, '-c', 'copy', '-metadata:s:v:0', 'rotate=90', rotated);
  }
  assert.equal(store.probeMedia(rotated).orientation, 'portrait');
  const green = clip('补录开头', 'green', 660, '360x200', 24),
    blue = clip('正文', 'blue', 880);
  const files = [rotated, green, blue];
  const raw = [ready(rotated, '谢谢大家'), ready(green, '今天见面'), ready(blue, '讲个故事')];
  fs.writeFileSync(path.join(dir, 'agent-voice.json'), '{"targetLufs":-12}');
  const start = cli('smart-start', '--offline', ...files);
  assert.ok(start.recognition.every(r=>r.cached));
  assert.equal(start.audio.agentTargetLufs, -12);
  assert.deepEqual(
    start.clips.map((c) => c.startMs),
    [0, 2000, 4000]
  );
  assert.deepEqual(
    start.clips.map((c) => c.firstSentence),
    [1, 2, 3]
  );
  assert.equal(start.lines[2], '3 | 4100-5700 | 讲个故事');
  const source = store.getTask(start.taskId);
  assert.equal(new Set(source.transcript.words.map((w) => w.id)).size, 3);
  assert.equal(source.media.orientation, 'portrait');
  assert.equal(mcp('start_smart_cut', { mediaPaths: files, offline: true }).taskId, source.id);
  const edit = { expectedUpdatedAtMs: start.taskUpdatedAtMs, keep: [[2, 3], 1], copyName: '合剪' };
  const preview = cli('validate-edit', start.taskId, '--json', JSON.stringify(edit), '--compact');
  assert.equal(preview.summary.outputSegmentCount, 3);
  assert.equal(preview.reading, '今天见面讲个故事谢谢大家');
  assert.equal(store.listTasks().length, 4);
  const cut = cli('smart-finish', start.taskId, '--json', JSON.stringify(edit), '--output-dir', dir);
  assert.equal(store.listTasks().length, 5);
  assert.equal(cut.sourceTaskId, start.taskId);
  assert.ok(cut.result.burnedSubtitles && cut.result.audioCodec && cut.result.subtitleCount === 3);
  assert.equal(cut.result.status, 'succeeded');
  const subs = fs.readFileSync(cut.result.outputSrtPath, 'utf8');
  assert.match(subs, /今天见面[\s\S]+讲个故事[\s\S]+谢谢大家/);
  checkMedia(cut.result.outputVideoPath, 0.6, 1, 660);
  checkMedia(cut.result.outputVideoPath, 2.3, 2, 880);
  checkMedia(cut.result.outputVideoPath, 4.1, 0, 440);
  const draft = getDraft(store.getTask(cut.taskId));
  assert.deepEqual(
    draft.segments.map((s) => s.sourceStartMs),
    [2055, 4055, 55]
  );
  assert.deepEqual(store.getTask(source.id), source);
  for (const task of raw) assert.deepEqual(store.getTask(task.id), task);
});

test('smart cut rejects ambiguous files, silent input, unknown scopes, stale edits and an unavailable output folder', (t) => {
  const { dir, store, cli, clip, ready } = setup(t);
  const a = clip('一', 'red', 440),
    b = clip('无声', 'black');
  assert.throws(() => cli('smart-start', a, a), /重复传入/);
  assert.throws(() => cli('smart-start', a, b), /音轨/);
  assert.throws(() => cli('smart-start', a, '--start-ms', '0'), /仅支持整条/);
  assert.throws(() => cli('import', a, b), /smart-start/);
  assert.equal(store.listTasks().length, 0);
  const task = ready(a, '这句话');
  const finish = (changes, ...flags) =>
    cli(
      'smart-finish',
      task.id,
      '--json',
      JSON.stringify({
        expectedUpdatedAtMs: task.updatedAtMs,
        keep: [1],
        ...changes,
      }),
      ...flags
    );
  assert.throws(() => finish({ target: 'current' }), /副本/);
  assert.throws(() => finish({ expectedUpdatedAtMs: 0 }), /新改动/);
  assert.throws(() => finish({ keep: [2] }), /句序范围/);
  assert.throws(() => finish({}, '--output-dir', path.join(dir, 'absent')), /导出目录/);
  assert.equal(store.listTasks().length, 1);
  fs.utimesSync(a, new Date(), new Date(Date.now() + 5000));
  assert.throws(() => finish({}), /发生变化/);
  assert.deepEqual(store.getTask(task.id), task);
});

test('CLI and MCP export a fresh user clip, with no built-in source', (t) => {
  const { cli, mcp, store, clip, ready } = setup(t);
  assert.throws(()=>cli('smart-start'),/只指定/);
  const source=ready(clip('我的口播','blue',380),'今天开始');
  const start=cli('smart-start', source.media.path, '--full');
  assert.equal(start.totalSentences,1);
  assert.equal(cli('smart-start','--task',start.taskId,'--offline').taskId,start.taskId);
  const out = mcp('finish_smart_cut',{taskId:start.taskId, expectedUpdatedAtMs:start.taskUpdatedAtMs,keep:[1]});
  assert.ok(out.result.burnedSubtitles && out.result.audioCodec);
  assert.equal(out.reading,'今天开始');
  assert.equal(store.listTasks().length,2);
  assert.equal(store.getTask(start.taskId).cutDraft,null);
});

test('an explicit one-take block keeps pauses across recordings and trimmed handles never cross a file boundary', (t) => {
  const { clip, ready, store, cli } = setup(t);
  const a = ready(clip('片尾', 'red', 440), '谢谢');
  const b = ready(clip('片头', 'green', 660), '你好');
  for (const task of [a, b]) {
    const tr = task.transcript;
    for (const item of [tr.words[0], tr.sentences[0]]) {
      if (task === a) item.endMs = 1999;
      if (task === b) item.beginMs = 1;
    }
    store.saveTask(task);
  }
  const start = cli('smart-start', a.media.path, b.media.path, '--offline');
  const original = store.getTask(start.taskId);
  const make = (blocks) => getDraft({ ...original, cutDraft: { blocks } }).segments;
  const [one, two] = original.transcript.words;
  const segment = (from, to, pauseSplitPolicy) => ({
    id: 'pair',
    matchedRange: { fromWordId: from.id, toWordId: to.id },
    pauseSplitPolicy,
  });
  const trimmed = make([segment(one, two)]);
  assert.equal(trimmed.length, 2);
  assert.ok(trimmed[0].sourceEndMs <= 2000 && trimmed[1].sourceStartMs >= 2000);
  const intact = make([segment(one, two, 'preserve')]);
  assert.equal(intact.length, 1);
  assert.ok(intact[0].sourceEndMs > 3600 && intact[0].sourceStartMs < 200);
});
