import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { getFfmpegBin, getFfprobeBin } from '../core/config.mjs';
import { TaskStore } from '../core/task-store.mjs';
import { applyEdit, review } from '../core/edit.mjs';
import { exportTaskToMp4 } from '../core/exporter.mjs';
import { inspectVoice, leveling, renderVoiceTrack, voiceGroups } from '../core/voice-track.mjs';
import { patchVoice, resolveAudioSettings } from '../core/audio.mjs';
import { taskVoice } from '../public/audio-preview.mjs';
import { excise } from '../public/anchors.mjs';

const ff = (...args) => execFileSync(getFfmpegBin(), ['-nostdin', '-v', 'error', '-y', ...args]);
const audioPackets = file =>
  execFileSync(
    getFfprobeBin(),
    [
      '-v',
      'error',
      '-select_streams',
      'a:0',
      '-show_packets',
      '-show_entries',
      'packet=data_hash',
      '-show_data_hash',
      'sha256',
      '-of',
      'csv=p=0',
      file,
    ],
    { encoding: 'utf8' },
  ).match(/SHA256:\w+/g);
function lufs(file, start, len) {
  const { stderr } = spawnSync(
    getFfmpegBin(),
    [
      '-nostdin',
      '-hide_banner',
      '-i',
      file,
      '-vn',
      '-af',
      `atrim=start=${start}:duration=${len},asetpts=N/SR/TB,loudnorm=print_format=json`,
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8' },
  );
  return Number(/"input_i"\s*:\s*"([^"]+)"/.exec(stderr)[1]);
}
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'AI Cut 段落声音 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }));
  const store = new TaskStore(dir),
    file = join(dir, 'levels.mp4');
  ff(
    '-f',
    'lavfi',
    '-i',
    'color=size=192x160:rate=25:duration=7.2',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=360:sample_rate=48000:duration=7.2',
    '-af',
    "volume=-10dB:enable='between(t,2.4,4.79)'",
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    file,
  );
  const words = ['开头', '轻声', '结尾'].map((text, i) => ({
    id: 'w' + i,
    beginMs: i * 2400 + 45,
    endMs: (i + 1) * 2400 - 75,
    text,
  }));
  const task = store.saveTranscript(store.importMedia(file), {
    providerId: 'test',
    transcript: {
      words,
      sentences: words.map(w => ({ ...w, wordIds: [w.id] })),
      durationMs: 7200,
    },
  });
  return { store, task, file };
}
const keep = (store, task, data = {}) =>
  store.getTask(
    applyEdit(store, task.id, {
      expectedUpdatedAtMs: task.updatedAtMs,
      keep: [1, 2, 3],
      ...data,
    }).taskId,
  );
const mix = (store, task) => renderVoiceTrack({ task, plan: review(task).plan, cacheDir: store.cacheDir });
test('personal voice preferences are explicit, local to new imports and independent of copies', t => {
  const { store, task, file } = setup(t);
  const pref = { audioEnhance: 'standard', audioLoudness: 'off', audioGainDb: 2 };
  store.setAudioDefaults({ ...pref, bgmPath: file, replaceAudioPath: file, blockAudio: [{}] });
  const reopened = new TaskStore(store.dataDir);
  assert.deepEqual(reopened.audioDefaults(), pref);
  const next = reopened.importMedia(file);
  assert.deepEqual(resolveAudioSettings(next.exportSettings), pref);
  assert.equal(next.exportSettings.bgmPath + next.exportSettings.replaceAudioPath, '');
  assert.deepEqual(resolveAudioSettings(store.duplicateTask(task.id).exportSettings), resolveAudioSettings());
  assert.equal(store.setAudioDefaults(null), null);
  assert.deepEqual(resolveAudioSettings(reopened.importMedia(file).exportSettings), resolveAudioSettings());
  assert.deepEqual(resolveAudioSettings(store.getTask(next.id).exportSettings), pref);
  assert.equal(
    taskVoice({ media: { hasAudio: true }, exportSettings: { audioEnhance: 'deep' } }).audioLoudness,
    'off',
  );
});
test('tuning follows text through splits, moves, corrections, repeated takes, and tentative edits', t => {
  const { store, task } = setup(t);
  const tuned = { audioGainDb: 3, audioEnhance: 'off' };
  const a = keep(store, task, {
    keep: [[1, 3]],
    audioSettings: { audioEnhance: 'standard' },
    blockAudio: [{ id: 'take_1', settings: tuned }],
  });
  const b = applyEdit(store, a.id, { fullText: '开头\n轻声结尾' });
  assert.deepEqual(
    b.blocks.map(x => x.audio),
    [tuned, tuned],
  );
  const parts = excise(
    a.cutDraft.blocks,
    {
      a: { blockId: 'take_1', word: task.transcript.words[1] },
      b: { blockId: 'take_1', word: task.transcript.words[1] },
    },
    task.transcript.words,
  );
  assert.deepEqual(
    parts.map(p => p.audio),
    [tuned, tuned],
  );
  const edits = [{ id: 'take_1', settings: { audioGainDb: 0, audioEnhance: null, audioLoudness: 'lufs12' } }];
  const check = applyEdit(store, b.taskId, { blockAudio: edits }, true);
  assert.deepEqual(check.blocks[0].audio, { audioLoudness: 'lufs12' });
  assert.deepEqual(store.getTask(b.taskId).cutDraft.blocks[0].audio, tuned);
  const dup = applyEdit(store, b.taskId, { blocks: [{ text: '开头' }, { id: 'take_1', text: '开头' }] });
  assert.ok(!dup.blocks[0].audio);
  assert.deepEqual(dup.blocks[1].audio, tuned);
  const d = applyEdit(store, dup.taskId, { corrections: [{ wordId: 'w0', text: '开场' }] });
  assert.deepEqual(d.blocks[1].audio, tuned);
  const t1 = keep(store, task, { blockAudio: [{ id: 'take_2', settings: tuned }] });
  const t2 = keep(store, t1, { keep: [2, 1, 3] });
  assert.deepEqual(t2.cutDraft.blocks[0].audio, tuned);
  assert.ok(!t2.cutDraft.blocks[1].audio);
  for (const bad of [{ audioGainDb: 30 }, { audioEnhance: 'lufs12' }, { bgmPath: 'anything' }, false]) {
    assert.throws(() => applyEdit(store, b.taskId, { blockAudio: [{ id: 'take_1', settings: bad }] }));
  }
  assert.throws(() => applyEdit(store, b.taskId, { blockAudio: [{ id: 'other', settings: null }] }));
});
test('pause cuts stay inside their parent voice group and short phrases use nearby levels', () => {
  const task = {
    media: { durationMs: 7500 },
    exportSettings: { audioLoudness: 'lufs14', audioGainDb: 1 },
    cutDraft: {
      blocks: [
        { id: 'a', audio: { audioGainDb: 2 } },
        { id: 'b', audio: { audioEnhance: 'standard' } },
      ],
    },
  };
  const plan = {
    summary: { outputDurationMs: 2800 },
    segments: [
      { sourceBlockId: 'a', sourceStartMs: 500, durationMs: 1000 },
      { sourceBlockId: 'a', sourceStartMs: 2500, durationMs: 1500 },
      { sourceBlockId: 'b', sourceStartMs: 4500, durationMs: 300 },
    ],
  };
  const groups = voiceGroups(task, plan);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].durationMs, 2500);
  assert.equal(groups[0].audioGainDb, 3);
  assert.equal(groups[1].audioEnhance, 'standard');
  Object.assign(groups[0], { lufs: -19, peak: -4 });
  Object.assign(groups[1], { lufs: -70, peak: -15 });
  assert.deepEqual(leveling(groups, 1), { db: 5 });
  groups[1].peak = -80;
  assert.deepEqual(leveling(groups, 1), { db: 0 });
  const dub = voiceGroups(task, plan, { ...task.exportSettings, replaceAudioPath: 'one.wav' });
  assert.equal(dub.length, 1);
  assert.equal(dub[0].audioGainDb, 1);
  assert.deepEqual(dub[0].ranges, [[0, 2800]]);
});
test('real per-paragraph leveling, independent trim, cache invalidation and exact preview audio in MP4', async t => {
  const { store, task } = setup(t);
  const out = keep(store, task, { audioSettings: { audioLoudness: 'lufs14' } });
  const before = readFileSync(store.taskPath(out.id));
  const report = await inspectVoice(store, out);
  assert.ok(report.blocks[1].flags.includes('偏轻'));
  assert.deepEqual(readFileSync(store.taskPath(out.id)), before);
  const a = await mix(store, out);
  const levels = [0, 2.4, 4.8].map(s => lufs(a.path, s, 2.4));
  assert.ok(
    levels.every(x => Math.abs(x + 14) < 0.65),
    String(levels),
  );
  assert.equal((await mix(store, out)).cached, true);
  patchVoice(out, { blockAudio: [{ id: 'take_2', settings: { audioGainDb: -4 } }] });
  const b = await mix(store, out);
  assert.notEqual(a.key, b.key);
  assert.ok(Math.abs(lufs(b.path, 2.4, 2.4) + 18) < 0.7);
  assert.ok(Math.abs(lufs(b.path, 0, 2.4) - levels[0]) < 0.25);
  patchVoice(out, { blockAudio: [{ id: 'take_2', settings: { audioGainDb: 0, audioLoudness: 'off' } }] });
  const c = await mix(store, out);
  assert.ok(lufs(c.path, 2.4, 2.4) < -27);
  const rendered = await exportTaskToMp4({
    task: out,
    cacheDir: store.cacheDir,
    exportsDir: store.exportsDir,
    overrides: { subtitleSettings: { enabled: false } },
  });
  const preview = audioPackets(c.path);
  assert.ok(preview.length > 300);
  assert.deepEqual(audioPackets(rendered.outputVideoPath), preview);
  patchVoice(out, { resetAudio: true });
  assert.equal(taskVoice(out).hasEffect, false);
  assert.ok(!out.cutDraft.blocks[1].audio);
});

test('a replacement is continuous, suspends block trims and keeps looped music in the shared audio', async t => {
  const { store, task } = setup(t);
  const original = keep(store, task, { blockAudio: [{ id: 'take_2', settings: { audioGainDb: 6 } }] });
  const replace = join(store.dataDir, '配音.wav'),
    bgm = join(store.dataDir, '配乐.wav');
  for (const [path, hz, len] of [
    [replace, 710, 4],
    [bgm, 220, 1],
  ]) {
    ff('-f', 'lavfi', '-i', 'sine=frequency=' + hz + ':sample_rate=48000:duration=' + len, path);
  }
  const a = await mix(store, original);
  Object.assign(original.exportSettings, { replaceAudioPath: replace, bgmPath: bgm, bgmVolumeDb: -20 });
  const b = await mix(store, original);
  assert.notEqual(a.key, b.key);
  assert.equal(taskVoice(original).tuned, 0);
  const changed = structuredClone(original);
  patchVoice(changed, { blockAudio: [{ id: 'take_2', settings: { audioGainDb: -9 } }] });
  assert.equal((await mix(store, changed)).key, b.key);
  const rendered = await exportTaskToMp4({
    task: original,
    exportsDir: store.exportsDir,
    cacheDir: store.cacheDir,
    overrides: { subtitleSettings: { enabled: false } },
  });
  assert.deepEqual(audioPackets(rendered.outputVideoPath), audioPackets(b.path));
  assert.ok(lufs(b.path, 4.9, 1.2) > -60);
  Object.assign(original.exportSettings, { replaceAudioPath: '', bgmPath: '' });
  assert.equal((await mix(store, original)).key, a.key);
  assert.equal(taskVoice(original).tuned, 1);
});

test('adjusting a full recording does not require transcription or create a cut draft',t=>{
  const {store,file}=setup(t);
  const original=store.importMedia(file);
  const next=applyEdit(store,original.id,{audioSettings:{audioGainDb:3},compact:true,expectedUpdatedAtMs:original.updatedAtMs});
  assert.equal(next.audioSettings.audioGainDb,3);
  assert.equal(store.getTask(next.taskId).cutDraft,null);
  assert.equal(store.getTask(original.id).exportSettings.audioGainDb,0);
});
