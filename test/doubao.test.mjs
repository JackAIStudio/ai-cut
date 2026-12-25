import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getFfmpegBin } from '../core/config.mjs';
import { TaskStore } from '../core/task-store.mjs';
import { createDoubaoProvider } from '../providers/asr/doubao.mjs';
import { transcribeSource } from '../core/agent-asr.mjs';
import { startSmartCut } from '../core/smart-cut.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'AI Cut 语音-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mediaPath = path.join(dir, 'private-source.mp4');
  execFileSync(getFfmpegBin(), [
    '-nostdin',
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=blue:s=180x320:d=2',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=16000:cl=mono',
    '-t',
    '2',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    mediaPath,
  ]);
  const store = new TaskStore(dir);
  const bucket = 'lite-asr-' + '1'.repeat(20);
  const key = 'test-not-real-secret';
  let data;
  const activity = [],
    queries = [],
    submits = [];
  const settings = { deny: 403 };
  const volc = {
    current: () => ({ bucket }),
    async voiceKey() {
      activity.push('auth');
      return key;
    },
    async verify() {
      activity.push('verify');
    },
    async put(c, k, file) {
      activity.push('put');
      data = fs.readFileSync(file);
      assert.equal(data.toString('ascii', 0, 4), 'RIFF');
      assert.notEqual(file, mediaPath);
    },
    async sign(c, k) {
      return (
        'https://' +
        c.bucket +
        '.tos-cn-beijing.volces.com/' +
        k +
        '?X-Tos-SignedHeaders=host&X-Tos-Signature=sample'
      );
    },
    async remove(c, k) {
      activity.push('delete');
      if (settings.failDelete) throw new Error('no permission');
    },
  };
  const res = (code, obj) =>
    new Response(JSON.stringify(obj || {}), { headers: { 'X-Api-Status-Code': code } });
  const request = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (opts.method === 'GET') {
      assert.equal(opts.headers.Range, 'bytes=0-31');
      return url.includes('?')
        ? new Response(data.subarray(0, 32), { status: 206 })
        : new Response('', { status: settings.deny });
    }
    assert.equal(opts.headers['X-Api-Key'], key);
    assert.equal(opts.headers['X-Api-Resource-Id'], 'volc.seedasr.auc');
    assert.ok(url.startsWith('https://openspeech.bytedance.com/api/v3/auc/bigmodel/'));
    const id = opts.headers['X-Api-Request-Id'];
    if (url.endsWith('/submit')) {
      const payload = JSON.parse(opts.body);
      assert.equal(payload.request.enable_ddc, false);
      assert.equal(payload.request.show_utterances, true);
      assert.ok(!opts.body.includes('private-source'));
      assert.ok(payload.audio.url.includes('Signature=sample'));
      submits.push(id);
      if (settings.drop) throw new Error(key);
      return res('20000000');
    }
    queries.push(id);
    if (settings.wait) {
      settings.wait = false;
      return res('20000002');
    }
    if (settings.reject) return res('45000001');
    if (settings.incomplete) return res('20000000', { result: { utterances: [{ text: '缺词' }] } });
    return res('20000000', {
      result: {
        utterances: [
          {
            text: '早上好。',
            start_time: 100,
            end_time: 650,
            words: [
              { text: '早上', start_time: 100, end_time: 360 },
              { text: '好', start_time: 360, end_time: 650 },
            ],
          },
        ],
      },
    });
  };
  const provider = createDoubaoProvider(dir, { volc, request, pause: async () => {} });
  const registry = {
    get: (name) => {
      assert.equal(name, 'doubao');
      return provider;
    },
  };
  const options = { mediaPath, full: true, providerId: 'doubao', allowUpload: true };
  const read = (patch = {}) => transcribeSource(store, registry, { ...options, ...patch });
  return { dir, store, mediaPath, read, settings, activity, queries, submits, registry, provider, options };
}

test('no cloud activity without consent, no accidental offline upload or task creation', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.read({ allowUpload: false }), /授权|确认/);
  await assert.rejects(f.read({ cacheOnly: true }), /缓存/);
  await assert.rejects(
    startSmartCut(f.store, f.registry, { providerId: 'doubao', mediaPaths: [f.mediaPath], full: true }),
    /授权/
  );
  await assert.rejects(f.read({ allowUpload: undefined, cacheOnly: true }), /未联网/);
  assert.deepEqual(f.activity, []);
  assert.equal(f.store.listTasks().length, 0);
});
test('cloud smart-start creates editable word anchors and reuses cache without new requests', async (t) => {
  const f = fixture(t);
  f.settings.wait = true;
  const start = await startSmartCut(f.store, f.registry, {
    mediaPaths: [f.mediaPath],
    providerId: 'doubao',
    full: true,
    allowUpload: true,
  });
  assert.equal(start.recognition[0].providerId, 'doubao');
  assert.equal(start.lines[0], '1 | 100-650 | 早上好。');
  assert.equal(f.submits.length, 1);
  assert.deepEqual(f.queries, [f.submits[0], f.submits[0]]);
  assert.deepEqual(f.activity, ['auth', 'verify', 'put', 'delete']);
  const read = await f.read({ cacheOnly: true, allowUpload: false, includeWords: true });
  assert.equal(read.cached, true);
  assert.equal(read.sentences[0].words[1].beginMs, 360);
  assert.equal(f.activity.length, 4);
  const folder = path.join(f.dir, 'cache', 'doubao');
  for (const name of fs.readdirSync(folder)) {
    const text = fs.readFileSync(path.join(folder, name), 'utf8');
    assert.doesNotMatch(text, /test-not-real-secret|Tos-Signature|private-source/);
  }
});
test('lost submit response resumes the original job, even when forced', async (t) => {
  const f = fixture(t);
  f.settings.drop = true;
  await assert.rejects(f.read(), /记住原任务/);
  assert.ok(!f.activity.includes('delete'));
  const r = await f.read({ force: true });
  assert.equal(r.wordCount, 2);
  assert.equal(f.submits.length, 1);
  assert.deepEqual(f.queries, f.submits);
  assert.equal(f.activity.filter((a) => a === 'delete').length, 1);
});
test('invalid anonymous access cleans up before a submit', async (t) => {
  const f = fixture(t);
  f.settings.deny = 200;
  await assert.rejects(f.read(), /没有提交/);
  assert.equal(f.submits.length, 0);
  assert.equal(f.activity.at(-1), 'delete');
});
test('terminal errors clean up, unknown or incomplete replies do not cause automatic resubmission', async (t) => {
  const f = fixture(t);
  f.settings.reject = true;
  await assert.rejects(f.read(), /45000001/);
  assert.equal(f.activity.at(-1), 'delete');
  await assert.rejects(f.read(), /上一次/);
  assert.equal(f.submits.length, 1);
  f.settings.reject = false;
  f.settings.incomplete = true;
  await assert.rejects(f.read({ force: true }), /时间不完整/);
  f.settings.incomplete = false;
  const r = await f.read();
  assert.equal(r.wordCount, 2);
  assert.equal(f.submits.length, 2);
});
test('range results rebase once and cleanup failures stay visible without duplicate charging', async (t) => {
  const f = fixture(t);
  f.settings.failDelete = true;
  const opts = { full: false, startMs: 900, endMs: 1800, includeWords: true };
  const a = await f.read(opts);
  assert.equal(a.sentences[0].words[0].beginMs, 1000);
  assert.match(a.cleanupWarning, /删除/);
  f.settings.failDelete = false;
  const b = await f.read(opts);
  assert.equal(b.cleanupWarning, undefined);
  assert.equal(f.submits.length, 1);
  assert.equal(b.sentences[0].words[0].beginMs, 1000);
});

test('remembered Doubao handles fresh media without per-call upload flags, then reuses the task', async (t) => {
  const f = fixture(t);
  f.registry.defaultProviderId = 'doubao';
  const input = { mediaPaths: [f.mediaPath], full: true };
  const a = await startSmartCut(f.store, f.registry, input);
  const b = await startSmartCut(f.store, f.registry, input);
  assert.equal(a.recognition[0].providerId, 'doubao');
  assert.equal(a.recognition[0].cached, false);
  assert.equal(b.recognition[0].cached, true);
  assert.equal(f.submits.length, 1);
});
test('offline and explicitly local work never invoke a cloud provider on an opted-in workspace', async (t) => {
  const f = fixture(t);
  f.registry.defaultProviderId = 'doubao';
  await assert.rejects(
    startSmartCut(f.store, f.registry, { mediaPaths: [f.mediaPath], full: true, offline: true }),
    /未联网/
  );
  assert.equal(f.activity.length, 0);
  const local = {
    ...f.registry,
    get(id) {
      assert.equal(id, 'local');
      return {
        transcribe() {
          throw new Error('local selected');
        },
      };
    },
  };
  await assert.rejects(
    startSmartCut(f.store, local, { mediaPaths: [f.mediaPath], full: true, providerId: 'local' }),
    /local selected/
  );
  assert.deepEqual(f.activity, []);
});
