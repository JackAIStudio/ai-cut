// Both the editor and the matcher use UTF-16 offsets, as do textarea selectionStart and Range.
export function letters(text) {
  return (String(text ?? '').match(/[\p{L}\p{N}]/gu) || []).map(c => c.toLowerCase()).join('');
}

export function wordStream(words) {
  let joined = '';
  const positions = [];
  for (const [index, word] of words.entries()) {
    const token = letters(word.text);
    joined += token;
    for (let i = 0; i < token.length; i++) positions.push(index);
  }
  return { joined, positions };
}

export function manuscriptLines(value) {
  const lines = [];
  for (const m of value.matchAll(/[^\n]+/g)) {
    if (m[0].trim()) lines.push({ text: m[0], offset: m.index });
  }
  return lines;
}

// Trailing punctuation belongs to the preceding word. Leading punctuation belongs to the first.
export function lineSpans(line, words) {
  const { joined, positions } = wordStream(words);
  if (!joined || joined !== letters(line.text)) return [];
  const spans = [];
  let cursor = 0;
  for (const m of line.text.matchAll(/[\p{L}\p{N}]/gu)) {
    const index = positions[cursor];
    if (spans.at(-1)?.word !== words[index]) {
      const start = line.offset + (spans.length ? m.index : 0);
      if (spans.length) spans.at(-1).end = start;
      spans.push({ start, end: line.offset + line.text.length, word: words[index] });
    }
    cursor += m[0].toLowerCase().length;
  }
  return spans;
}

export function segmentAt(segments, ms) {
  // Half-open intervals, with the last frame addressable at exactly the total duration.
  let left = 0, right = segments.length;
  while (left < right) {
    const mid = (left + right) >> 1;
    if (segments[mid].outputEndMs <= ms) left = mid + 1;
    else right = mid;
  }
  return Math.min(left, segments.length - 1);
}

export function mapSource(segments, ms, blockId, preferredIndex = -1) {
  const contains = s => s && (!blockId || s.sourceBlockId === blockId)
    && ms >= s.sourceStartMs && ms < s.sourceEndMs;
  const index = contains(segments[preferredIndex]) ? preferredIndex : segments.findIndex(contains);
  if (index === -1) return null;
  const seg = segments[index];
  return { index, outputMs: seg.outputStartMs + ms - seg.sourceStartMs };
}

export function mapOutput(segments, ms) {
  const index = segmentAt(segments, ms);
  if (index < 0) return null;
  const seg = segments[index];
  const rel = Math.min(seg.durationMs - 1, Math.max(0, ms - seg.outputStartMs));
  return { index, sourceMs: seg.sourceStartMs + rel };
}

export function displayCharWidth(text) {
  let width = 0;
  for (const ch of String(text || '')) {
    width += /\s/.test(ch) ? 0.3 : /[\u0000-\u00ff]/.test(ch) ? 0.55 : 1;
  }
  return Math.round(width * 100) / 100;
}
// Turn an editor selection into exact source intervals. Do not use a new text
// search for the fragments left after a cut: the same words can occur elsewhere.
export function selectedInterval(spans, start, end) {
  if (start >= end) return null;
  const a = spans.find(s => s.end > start && s.start < end);
  const b = spans.findLast(s => s.end > start && s.start < end);
  return a && b ? { a, b } : null;
}

export function excise(blocks, interval, words) {
  if (!interval) throw new Error('请先划选剪辑稿中的原话。');
  const { a, b } = interval;
  const left = blocks.findIndex(item => item.id === a.blockId);
  const right = blocks.findIndex(item => item.id === b.blockId);
  if (left < 0 || right < left || blocks.slice(left,right+1).some(item => !item.matchedRange)) {
    throw new Error('选区包含未匹配的文字，请先匹配原话。');
  }
  const index = new Map(words.map((w,i) => [w.id,i]));
  const next = [];
  const append = (block, start, end, keepId) => {
    if (end < start) return;
    next.push({ ...(keepId && {id:block.id}), ...(block.audio && { audio: block.audio }), pauseSplitPolicy:block.pauseSplitPolicy,
      fromWordId:words[start].id, toWordId:words[end].id });
  };
  for (const [i, block] of blocks.entries()) {
    const r = block.matchedRange;
    if (i < left || i > right) {
      if (!r) next.push({id:block.id,text:block.text,pauseSplitPolicy:block.pauseSplitPolicy});
      else append(block,index.get(r.fromWordId),index.get(r.toWordId),true);
      continue;
    }
    if (i === left) append(block,index.get(r.fromWordId),index.get(a.word.id)-1,false);
    if (i === right) append(block,index.get(b.word.id)+1,index.get(r.toWordId),false);
  }
  return next;
}
