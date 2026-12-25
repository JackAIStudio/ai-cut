import { blockVoice } from './audio.mjs';
import { letters, wordStream, manuscriptLines } from '../public/anchors.mjs';
import { renderWords } from './transcript.mjs';

const indexes = new WeakMap();

export function findExactWordMatches(transcript, text) {
  const needle = letters(text);
  if (!transcript?.words?.length || !needle) return [];
  if (!indexes.has(transcript)) indexes.set(transcript, wordStream(transcript.words));
  const { joined, positions } = indexes.get(transcript);
  const matches = [];
  for (let i = joined.indexOf(needle); i !== -1; i = joined.indexOf(needle, i + 1)) {
    const end = i + needle.length;
    const fromWordIndex = positions[i], toWordIndex = positions[end - 1];
    // A substring of a multi-character ASR token is not an independently cuttable sound.
    if (positions[i - 1] === fromWordIndex || positions[end] === toWordIndex) continue;
    const a = transcript.words[fromWordIndex], b = transcript.words[toWordIndex];
    matches.push({
      fromWordId: a.id, toWordId: b.id, fromWordIndex, toWordIndex,
      beginMs: a.beginMs, endMs: b.endMs,
      matchedText: renderWords(transcript.words.slice(fromWordIndex, toWordIndex + 1)),
    });
  }
  return matches;
}

export function fromManuscript(value, previous = []) {
  const queues = new Map();
  for (const block of previous) {
    const key = letters(block.text);
    if (!queues.has(key)) queues.set(key, []);
    queues.get(key).push(block);
  }
  // For unchanged lines retain the chosen take (including repeated uses), captions and pause policy.
  const rows = manuscriptLines(value).map(({ text }) => {
    const old = queues.get(letters(text))?.shift();
    return old ? { id: old.id, text } : { text };
  });
  // Inserting line breaks in a tuned paragraph keeps its voice on both sides.
  const used = new Set(rows.map(r => r.id));
  for (const b of previous) {
    if (!b.audio || used.has(b.id)) continue;
    const original = letters(b.text);
    for (let i = 0; i < rows.length; i++) {
      let joined = '';
      for (let j = i; j < rows.length && !rows[j].id && !rows[j].audio; j++) {
        joined += letters(rows[j].text);
        if (!original.startsWith(joined)) break;
        if (joined !== original) continue;
        rows[i].id = b.id;
        for (let k = i; k <= j; k++) rows[k].audio = b.audio;
        break;
      }
      if (rows[i].id === b.id) break;
    }
  }
  return rows;
}

export function resolveCutBlocks(transcript, rawBlocks, previous = []) {
  if (!transcript?.words?.length) throw new Error('请先完成口播转文字。');
  if (!Array.isArray(rawBlocks)) throw new Error('请提供剪辑稿片段。');
  const pos = new Map(transcript.words.map((w, i) => [w.id, i]));
  const old = new Map(previous.map(b => [b.id, b]));
  const ids = new Set();
  for (const b of rawBlocks) {
    if (!b || typeof b !== 'object') throw new Error('每一段需要提供原话或一对字词编号。');
    if (b.id === undefined) continue;
    if (typeof b.id !== 'string' || !/^[\w.-]{1,128}$/.test(b.id) || ids.has(b.id)) {
      throw new Error('片段编号无效或重复，请检查剪辑稿。');
    }
    ids.add(b.id);
  }
  const errors = [];
  let serial = 0;
  const blocks = rawBlocks.map((item, index) => {
    let id = item.id;
    if (!id) {
      do { id = 'blk_' + String(++serial).padStart(3, '0'); } while (ids.has(id) || old.has(id));
      ids.add(id);
    }
    const prior = old.get(item.id);
    const text = String(item.text ?? '').trim();
    const explicit = item.fromWordId !== undefined || item.toWordId !== undefined;
    const retained = !explicit && item.occurrence === undefined && prior?.matchedRange &&
      letters(prior.text) === letters(text) ? prior.matchedRange : null;
    const range = retained || (explicit ? item : null);
    const pauseSplitPolicy = (item.pauseSplitPolicy ?? prior?.pauseSplitPolicy) === 'preserve' ? 'preserve' : 'inherit';
    const block = { id, text, pauseSplitPolicy, matchedRange: null };
    const audio = item.audio === undefined ? prior?.audio : blockVoice(item.audio);
    if (audio) block.audio = { ...audio };
    let chosen, matches;
    if (range) {
      const a = pos.get(range.fromWordId), b = pos.get(range.toWordId);
      if (a === undefined || b === undefined || a > b) throw new Error(`第 ${index + 1} 段的字词范围无效。`);
      const words = transcript.words.slice(a, b + 1);
      const matchedText = renderWords(words);
      if (text && letters(text) !== letters(matchedText)) throw new Error(`第 ${index + 1} 段的文字与指定原话不一致。`);
      chosen = { fromWordId: words[0].id, toWordId: words.at(-1).id,
        beginMs: words[0].beginMs, endMs: words.at(-1).endMs, matchedText };
      matches = findExactWordMatches(transcript, matchedText);
    } else {
      matches = findExactWordMatches(transcript, text);
      if (item.occurrence !== undefined && (!Number.isInteger(item.occurrence) || item.occurrence < 1 || item.occurrence > matches.length)) {
        throw new Error(`第 ${index + 1} 段没有第 ${item.occurrence} 遍。`);
      }
      chosen = matches[(item.occurrence ?? matches.length) - 1];
    }
    if (!chosen) {
      errors.push(`第 ${index + 1} 段无法完整匹配原话「${text.slice(0, 32)}」`);
      return block;
    }
    const sameRange = r => r && r.fromWordId === chosen.fromWordId && r.toWordId === chosen.toWordId;
    const pick = matches.findIndex(sameRange);
    const { fromWordId, toWordId, beginMs, endMs, matchedText } = chosen;
    block.text = matchedText;
    block.matchedRange = { fromWordId, toWordId, beginMs, endMs, matchedText,
      occurrenceCount: pick < 0 ? 1 : matches.length, selectedOccurrence: pick < 0 ? 1 : pick + 1 };
    // Custom subtitles come only from the validated subtitle endpoint, never from pasted text.
    if (sameRange(prior?.matchedRange) && prior.subtitleCues) block.subtitleCues = prior.subtitleCues;
    return block;
  });
  return { allMatched: !errors.length && blocks.length > 0, blocks, errors };
}
