import fs from 'node:fs';
import path from 'node:path';
import { renderWords } from '../../core/transcript.mjs';
import { modelDir, modelName, verifyModel } from './model.mjs';

// extractAsrWav supplies only single-channel little-endian PCM16 at 16 kHz.
// Read bounded windows so a long recording doesn't need to fit in memory.
const rate = 16000;
function pcmStart(fd) {
  const header = Buffer.alloc(8);
  let offset = 12;
  while (fs.readSync(fd, header, 0, 8, offset) === 8) {
    if (header.toString('ascii', 0, 4) === 'data') return offset + 8;
    const size = header.readUInt32LE(4);
    offset += 8 + size + (size % 2);
  }
  throw new Error('未找到本机音频数据。');
}

// End near a quiet point after 18 seconds. Never overlap or skip samples.
export function splitAt(samples) {
  if (samples.length <= 28 * rate) return samples.length;
  let best = Infinity,
    at = 24 * rate;
  for (let start = 18 * rate; start < 26 * rate; start += 320) {
    let power = 0;
    for (let i = start; i < start + 1920; i++) power += samples[i] * samples[i];
    if (power <= best) {
      best = power;
      at = start + 960;
    }
  }
  return at;
}

function* windows(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const start = pcmStart(fd);
    const length = (fs.fstatSync(fd).size - start) / 2;
    const buf = Buffer.alloc(29 * rate * 2);
    for (let pos = 0; pos < length; ) {
      const bytes = Math.min(buf.length, (length - pos) * 2);
      if (fs.readSync(fd, buf, 0, bytes, start + 2 * pos) !== bytes) throw new Error('本机音频读取不完整。');
      const samples = Float32Array.from(
        new Int16Array(buf.buffer, buf.byteOffset, bytes / 2),
        (x) => x / 32768
      );
      const count = splitAt(samples);
      yield { samples: samples.subarray(0, count), offset: Math.round(pos / 16) };
      pos += count;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Paraformer reports token onsets. Use the following onset for continuous speech,
// but don't attach a long silence between takes to the preceding word.
export function timedWords(result, offset, end) {
  const words = [];
  const { tokens, timestamps } = result;
  if (!tokens || tokens.length !== timestamps?.length) throw new Error('本机识别未返回对应的字词时间戳。');
  let joinNext = false;
  for (let i = 0; i < tokens.length; i++) {
    const text = tokens[i].replace(/@@$/, '').trim();
    const at = offset + Math.round(timestamps[i] * 1000);
    if (!Number.isFinite(at) || at < offset || at >= end || at < (words.at(-1)?.beginMs ?? offset))
      throw new Error('本机识别返回的字词时间超出片段。');
    if (!text || /^<.*>$/.test(text)) continue;
    const previous = words.at(-1);
    if (previous && (joinNext || previous.beginMs === at)) {
      previous.text += text;
      previous.last = at;
    } else {
      words.push({ text, beginMs: at, last: at });
    }
    joinNext = tokens[i].endsWith('@@');
  }
  const output = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const next = words[i + 1]?.beginMs ?? end;
    const endMs = Math.min(next, word.last + (/^[a-z]{3,}$/i.test(word.text) ? 550 : 340));
    // The bilingual vocabulary emits spoken initials separately (A I, G P T).
    const prev = output.at(-1);
    if (
      /^[a-z]$/i.test(word.text) &&
      /^[a-zA-Z]$|^[A-Z]{2,5}$/.test(prev?.text ?? '') &&
      word.beginMs - prev.last < 350
    ) {
      prev.text = (prev.text + word.text).toUpperCase();
      prev.last = word.last;
      prev.endMs = endMs;
    } else output.push({ ...word, endMs });
  }
  return output;
}

export function groupWords(tokens) {
  const words = [],
    sentences = [];
  let line = [];
  function finish() {
    if (!line.length) return;
    const id = 's_' + (sentences.length + 1);
    for (const w of line) w.sentenceId = id;
    sentences.push({
      id,
      wordIds: line.map((w) => w.id),
      text: renderWords(line),
      beginMs: line[0].beginMs,
      endMs: line.at(-1).endMs,
    });
    line = [];
  }
  for (const [i, token] of tokens.entries()) {
    const prev = tokens[i - 1];
    if (
      prev &&
      (token.beginMs - prev.last >= 500 ||
        (token.beginMs - line[0].beginMs > 4500 && token.beginMs - prev.last >= 300) ||
        token.beginMs - line[0].beginMs >= 8000)
    )
      finish();
    const { text, beginMs, endMs } = token;
    const w = { id: 'w_' + (i + 1), text, beginMs, endMs };
    words.push(w);
    line.push(w);
  }
  finish();
  return { model: modelName, language: 'zh-CN', words, sentences };
}

export async function loadRecognizer() {
  await verifyModel();
  const { default: sherpa } = await import('sherpa-onnx-node');
  return new sherpa.OfflineRecognizer({
    featConfig: { sampleRate: rate, featureDim: 80 },
    modelConfig: {
      paraformer: { model: path.join(modelDir, 'model.int8.onnx') },
      tokens: path.join(modelDir, 'tokens.txt'),
      numThreads: 3,
      debug: 0,
      provider: 'cpu',
    },
  });
}

export function recognize(recognizer, file) {
  const tokens = [];
  for (const { samples, offset } of windows(file)) {
    if (samples.length < rate / 10 || !samples.some((v) => Math.abs(v) > 0.0003)) continue;
    const stream = recognizer.createStream();
    stream.acceptWaveform({ sampleRate: rate, samples });
    recognizer.decode(stream);
    tokens.push(
      ...timedWords(recognizer.getResult(stream), offset, offset + Math.round(samples.length / 16))
    );
  }
  if (!tokens.length) throw new Error('这段素材没有识别到口播，请检查音轨和所选范围。');
  return groupWords(tokens);
}
