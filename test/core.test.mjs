import test from 'node:test';
import assert from 'node:assert/strict';
import {
  anchorSubtitleLinesToBlock,
  applyTranscriptRevision,
  buildOutputSubtitles,
  buildTimelinePlan,
  generateSrt,
  resolveCutBlocks,
} from '../core/transcript.mjs';
import { generateAss } from '../core/exporter.mjs';

const sampleTranscript = {
  id: 'tr_test',
  providerId: 'local',
  durationMs: 9000,
  language: 'zh-CN',
  sentences: [
    {
      id: 's1',
      beginMs: 100,
      endMs: 2600,
      text: '大家好，嗯，我是主播。',
      wordIds: ['w1', 'w2', 'w3', 'w4', 'w5'],
    },
    {
      id: 's2',
      beginMs: 4200,
      endMs: 6500,
      text: '大家好，我是主持人。',
      wordIds: ['w6', 'w7', 'w8', 'w9'],
    },
    {
      id: 's3',
      beginMs: 6600,
      endMs: 8500,
      text: '今天不用达芬奇也能出片。',
      wordIds: ['w10', 'w11', 'w12', 'w13', 'w14', 'w15'],
    },
  ],
  words: [
    { id: 'w1', index: 0, text: '大家', punctuation: '', beginMs: 100, endMs: 450, sentenceId: 's1' },
    { id: 'w2', index: 1, text: '好', punctuation: '，', beginMs: 450, endMs: 700, sentenceId: 's1' },
    { id: 'w3', index: 2, text: '嗯', punctuation: '，', beginMs: 800, endMs: 1100, sentenceId: 's1' },
    { id: 'w4', index: 3, text: '我是', punctuation: '', beginMs: 1900, endMs: 2200, sentenceId: 's1' },
    { id: 'w5', index: 4, text: '主播', punctuation: '。', beginMs: 2200, endMs: 2600, sentenceId: 's1' },
    { id: 'w6', index: 5, text: '大家', punctuation: '', beginMs: 4200, endMs: 4550, sentenceId: 's2' },
    { id: 'w7', index: 6, text: '好', punctuation: '，', beginMs: 4550, endMs: 4800, sentenceId: 's2' },
    { id: 'w8', index: 7, text: '我是', punctuation: '', beginMs: 5600, endMs: 5900, sentenceId: 's2' },
    { id: 'w9', index: 8, text: '主持人', punctuation: '。', beginMs: 5900, endMs: 6500, sentenceId: 's2' },
    { id: 'w10', index: 9, text: '今天', punctuation: '', beginMs: 6600, endMs: 6900, sentenceId: 's3' },
    { id: 'w11', index: 10, text: '不用', punctuation: '', beginMs: 6900, endMs: 7200, sentenceId: 's3' },
    { id: 'w12', index: 11, text: '达芬奇', punctuation: '', beginMs: 7200, endMs: 7600, sentenceId: 's3' },
    { id: 'w13', index: 12, text: '也能', punctuation: '', beginMs: 7600, endMs: 7900, sentenceId: 's3' },
    { id: 'w14', index: 13, text: '出', punctuation: '', beginMs: 7900, endMs: 8150, sentenceId: 's3' },
    { id: 'w15', index: 14, text: '片', punctuation: '。', beginMs: 8150, endMs: 8500, sentenceId: 's3' },
  ],
};

test('applyTranscriptRevision preserves word IDs & supports hiding filler', () => {
  const revised = applyTranscriptRevision(sampleTranscript, {
    corrections: [
      { wordId: 'w3', text: '' },
      { wordId: 'w12', text: 'DaVinci' },
    ],
  });
  assert.equal(revised.words.length, sampleTranscript.words.length);
  assert.equal(revised.words[2].text, '');
  assert.equal(revised.words[2].beginMs, 800);
  assert.equal(revised.words[11].text, 'DaVinci');
  assert.equal(revised.sentences[2].text, '今天不用DaVinci也能出片。');
});

test('resolveCutBlocks defaults to last take when repeated, supports pause splitting & subtitle mapping', () => {
  const resolved = resolveCutBlocks(sampleTranscript, [
    { text: '大家好' },
    { text: '我是主持人今天不用达芬奇也能出片' },
  ]);
  assert.equal(resolved.allMatched, true);
  assert.equal(resolved.blocks[0].matchedRange.occurrenceCount, 2);
  assert.equal(resolved.blocks[0].matchedRange.selectedOccurrence, 2);
  assert.equal(resolved.blocks[0].matchedRange.fromWordId, 'w6');

  // Test pause splitting (> 600ms between w7 and w8 in single block)
  const resolvedWithPause = resolveCutBlocks(sampleTranscript, [{ text: '大家好，我是主持人。' }]);
  const plan = buildTimelinePlan(sampleTranscript, resolvedWithPause.blocks, { enabled: true, thresholdMs: 600 });
  assert.equal(plan.segments.length, 2);
  assert.equal(plan.summary.removedPauseDurationMs, 800);

  const cues = buildOutputSubtitles(plan, 10);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, '大家好');
  assert.equal(cues[1].text, '我是主持人');
  assert.ok(cues[1].startMs >= cues[0].endMs);

  const srt = generateSrt(cues);
  assert.match(srt, /00:00:00,/);
  const ass = generateAss(cues, { width: 1080, height: 1920, style: 'soft_pill' });
  assert.match(ass, /PlayResX: 1080/);
  assert.match(ass, /PlayResY: 1920/);
  assert.match(ass, /我是主持人/);
});

test('anchorSubtitleLinesToBlock maps plain text lines onto exact word IDs', () => {
  const resolved = resolveCutBlocks(sampleTranscript, [{ text: '今天不用达芬奇也能出片' }]);
  const cues = anchorSubtitleLinesToBlock(sampleTranscript, resolved.blocks[0], ['今天不用达芬奇', '也能出片']);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].fromWordId, 'w10');
  assert.equal(cues[0].toWordId, 'w12');
  assert.equal(cues[1].fromWordId, 'w13');
  assert.equal(cues[1].toWordId, 'w15');
});
