import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../core/task-store.mjs';
import { getFfmpegBin } from '../core/config.mjs';
import { exportTaskToMp4 } from '../core/exporter.mjs';
import { buildVoiceFilterChain, resolveAudioSettings } from '../core/audio.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const run = (...args) => execFileSync(getFfmpegBin(), ['-nostdin', '-v', 'error', '-y', ...args], { stdio: 'pipe', timeout: 60000 });

function measureMeanDb(mediaPath) {
  const proc = spawnSync(
    getFfmpegBin(),
    ['-nostdin', '-hide_banner', '-i', mediaPath, '-af', 'volumedetect', '-f', 'null', '-'],
    { encoding: 'utf8', timeout: 30000, windowsHide: true },
  );
  const out = `${proc.stdout || ''}\n${proc.stderr || ''}`;
  const m = out.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/);
  assert.ok(m, 'volumedetect should report mean_volume: ' + out.slice(-300));
  return Number(m[1]);
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'Lite 音频 '));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 }));
  const env = { ...process.env, JACKAICUT_LITE_DATA_DIR: dir };
  const file = join(dir, 'quiet-voice.mp4');
  // Quiet -26 dBFS sine wave so gain boost and loudness lift are clearly measurable
  run(
    '-f', 'lavfi', '-i', 'testsrc2=s=240x320:rate=25:duration=2.5',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2.5',
    '-af', 'volume=-24dB',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
    file,
  );
  const bgm = join(dir, 'bgm.wav');
  run('-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=1.5', '-af', 'volume=-12dB', bgm);
  return { dir, env, file, bgm, store: new TaskStore(dir) };
}

test('voice settings are independent even when an old task has no loudness field', () => {
  assert.deepEqual(resolveAudioSettings({}), { audioEnhance: 'off', audioLoudness: 'off', audioGainDb: 0 });
  // Only an explicit loudness request may change dynamics.
  assert.deepEqual(resolveAudioSettings({ audioEnhance: 'standard' }), {
    audioEnhance: 'standard', audioLoudness: 'off', audioGainDb: 0,
  });
  // Explicit decoupling works in every combination
  assert.deepEqual(resolveAudioSettings({ audioEnhance: 'standard', audioLoudness: 'off', audioGainDb: 0 }), {
    audioEnhance: 'standard', audioLoudness: 'off', audioGainDb: 0,
  });
  assert.deepEqual(resolveAudioSettings({ audioEnhance: 'off', audioLoudness: 'lufs12', audioGainDb: 6 }), {
    audioEnhance: 'off', audioLoudness: 'lufs12', audioGainDb: 6,
  });
  assert.throws(() => resolveAudioSettings({ audioGainDb: 24 }));
  assert.throws(() => resolveAudioSettings({ audioGainDb: -15 }));
  assert.throws(() => resolveAudioSettings({ audioLoudness: 'invalid' }));

  const gainOnly = buildVoiceFilterChain({ audioEnhance: 'off', audioLoudness: 'off', audioGainDb: 6 });
  assert.match(gainOnly, /volume=6\.0dB/);
  assert.match(gainOnly, /alimiter=.*level=false/);
  assert.doesNotMatch(gainOnly, /afftdn|loudnorm/);

  const loudOnly = buildVoiceFilterChain({ audioEnhance: 'off', audioLoudness: 'lufs14', audioGainDb: 0 });
  assert.match(loudOnly, /loudnorm=I=-14/);
  assert.doesNotMatch(loudOnly, /afftdn/);

  const denoiseOnly = buildVoiceFilterChain({ audioEnhance: 'standard', audioLoudness: 'off', audioGainDb: 0 });
  assert.match(denoiseOnly, /afftdn=nr=11/);
  assert.doesNotMatch(denoiseOnly, /loudnorm/);
});

test('new tasks default to pause-split off and original audio; gain boost and loudness lift export measurably', async (t) => {
  const { file, store } = fixture(t);
  const task = store.importMedia(file, '默认原声验证');
  assert.equal(task.pauseSplitSettings.enabled, false);
  assert.equal(task.exportSettings.audioEnhance, 'off');
  assert.equal(task.exportSettings.audioLoudness, 'off');
  assert.equal(task.exportSettings.audioGainDb, 0);

  const baselineDb = measureMeanDb(file);

  // Default export preserves original audio untouched
  const rawRes = await exportTaskToMp4({ task, exportsDir: store.exportsDir });
  assert.equal(rawRes.originalAudioCopied, true);

  // Pure +8 dB gain boost without denoise or loudness normalization
  const boosted = await exportTaskToMp4({
    task,
    exportsDir: store.exportsDir,
    overrides: { exportSettings: { audioEnhance: 'off', audioLoudness: 'off', audioGainDb: 8 } },
  });
  assert.equal(boosted.originalAudioCopied, false);
  assert.ok(boosted.notes.some(n => n.includes('+8 dB')));
  const boostedDb = measureMeanDb(boosted.outputVideoPath);
  assert.ok(boostedDb - baselineDb > 6.5, `expected +8 dB lift, got ${boostedDb - baselineDb} dB`);

  // Pure -12 LUFS loudness normalization without denoise
  const loud = await exportTaskToMp4({
    task,
    exportsDir: store.exportsDir,
    overrides: { exportSettings: { audioEnhance: 'off', audioLoudness: 'lufs12', audioGainDb: 0 } },
  });
  assert.equal(loud.originalAudioCopied, false);
  assert.ok(loud.notes.some(n => n.includes('-12 LUFS')));
  const loudDb = measureMeanDb(loud.outputVideoPath);
  assert.ok(loudDb - baselineDb > 8, `expected loudness lift, got ${loudDb - baselineDb} dB`);
});

test('audio-preview caching, Range requests, settings validation, and task-scoped audio-asset streaming', async (t) => {
  const { env, file, bgm, store } = fixture(t);
  const task = store.importMedia(file, '实时音频试听验证');

  const srv = spawn(process.execPath, ['server.mjs', '--port', '0', '--no-open'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => srv.kill('SIGTERM'));

  const baseUrl = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error('server startup timeout: ' + out)), 10000);
    srv.stdout.on('data', chunk => {
      out += chunk.toString('utf8');
      const m = out.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (m) { clearTimeout(timer); resolve(m[0]); }
    });
    srv.stderr.on('data', chunk => { out += chunk.toString('utf8'); });
    srv.once('exit', code => { clearTimeout(timer); reject(new Error('server exited ' + code + ': ' + out)); });
  });

  const status = await fetch(`${baseUrl}/api/status`).then(r => r.json());
  assert.ok(status.presets.audioLoudness.lufs14);
  assert.equal(status.presets.audioGainRange.max, 18);

  // Reject out-of-range gain
  const badPatch = await fetch(`${baseUrl}/api/tasks/${task.id}/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedUpdatedAtMs: task.updatedAtMs, exportSettings: { audioGainDb: 30 } }),
  });
  assert.equal(badPatch.status, 400);

  // Save decoupled audio + bgm
  const saved = await fetch(`${baseUrl}/api/tasks/${task.id}/settings`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      expectedUpdatedAtMs: task.updatedAtMs,
      exportSettings: { audioEnhance: 'standard', audioLoudness: 'off', audioGainDb: 6, bgmPath: bgm, bgmVolumeDb: -20 },
    }),
  }).then(r => r.json());
  assert.equal(saved.task.exportSettings.audioEnhance, 'standard');
  assert.equal(saved.task.exportSettings.audioLoudness, 'off');
  assert.equal(saved.task.exportSettings.audioGainDb, 6);

  // First HEAD generates processed M4A preview track
  const previewUrl = `${baseUrl}/api/tasks/${task.id}/audio-preview?enhance=standard&loudness=off`;
  const head1 = await fetch(previewUrl, { method: 'HEAD' });
  assert.equal(head1.status, 200);
  assert.equal(head1.headers.get('content-type'), 'audio/mp4');
  assert.ok(Number(head1.headers.get('content-length')) > 1000);

  // Second request hits cache + supports HTTP Range 206
  const rangeRes = await fetch(previewUrl, { headers: { Range: 'bytes=0-255' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('x-audio-cached'), '1');
  const buf = await rangeRes.arrayBuffer();
  assert.equal(buf.byteLength, 256);

  // Task-scoped BGM asset streaming works; unconfigured replace returns 404
  const bgmRes = await fetch(`${baseUrl}/api/tasks/${task.id}/audio-asset?kind=bgm`);
  assert.equal(bgmRes.status, 200);
  assert.equal(bgmRes.headers.get('content-type'), 'audio/wav');
  assert.ok((await bgmRes.arrayBuffer()).byteLength > 1000);

  const missingReplace = await fetch(`${baseUrl}/api/tasks/${task.id}/audio-asset?kind=replace`);
  assert.equal(missingReplace.status, 404);
});
