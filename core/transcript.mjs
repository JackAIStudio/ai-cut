import { letters as normalizeQuery, wordStream, displayCharWidth } from '../public/anchors.mjs';
export { displayCharWidth };
export { resolveCutBlocks, findExactWordMatches } from './matcher.mjs';

export const DEFAULT_PAUSE_SPLIT = {
  enabled: false,
  thresholdMs: 600,
};

const STANDALONE_FILLERS = new Set(['嗯', '呃', '额', '啊', '诶', '哎', 'um', 'uh', 'er', 'ah']);

export function normalizePauseSplitSettings(input) {
  const thresholdMs = Number(input?.thresholdMs);
  return {
    enabled: typeof input?.enabled === 'boolean' ? input.enabled : DEFAULT_PAUSE_SPLIT.enabled,
    thresholdMs: Number.isFinite(thresholdMs)
      ? Math.max(100, Math.min(5000, Math.round(thresholdMs / 50) * 50))
      : DEFAULT_PAUSE_SPLIT.thresholdMs,
  };
}

/**
 * Render a word array into human-readable text with proper CJK / Latin spacing.
 */
export function renderWords(words) {
  if (!words || !words.length) return '';
  let out = '';
  let prevTail = '';
  for (const word of words) {
    const text = word.text ?? '';
    const punct = word.punctuation ?? '';
    const piece = `${text}${punct}`;
    if (!piece) continue;
    if (out.length > 0 && prevTail.length > 0) {
      const prevAscii = prevTail.charCodeAt(prevTail.length - 1) < 128;
      const currAscii = piece.charCodeAt(0) < 128;
      if (
        prevAscii &&
        currAscii &&
        /[A-Za-z0-9.,!?;:)\]"']$/.test(prevTail) &&
        /^[A-Za-z0-9]/.test(piece)
      ) {
        out += ' ';
      }
    }
    out += piece;
    prevTail = piece;
  }
  return out;
}

/**
 * Apply sparse word-level corrections on top of raw transcript without changing
 * word IDs or timestamps (preserving all word anchors).
 */
export function applyTranscriptRevision(rawTranscript, revision) {
  if (!rawTranscript) return null;
  const corrections = revision?.corrections || [];
  if (!corrections.length) return rawTranscript;

  const byId = new Map();
  for (const c of corrections) {
    if (c && typeof c.wordId === 'string') {
      byId.set(c.wordId, c);
    }
  }
  if (!byId.size) return rawTranscript;

  const words = rawTranscript.words.map((w) => {
    const patch = byId.get(w.id);
    if (!patch) return w;
    return {
      ...w,
      text: typeof patch.text === 'string' ? patch.text : w.text,
      punctuation:
        patch.punctuation !== undefined
          ? String(patch.punctuation)
          : patch.text === ''
            ? ''
            : w.punctuation,
    };
  });

  const wordsById = new Map(words.map((w) => [w.id, w]));
  const sentences = rawTranscript.sentences.map((s) => {
    const sWords = s.wordIds.map((id) => wordsById.get(id)).filter(Boolean);
    const hasChanged = s.wordIds.some((id) => byId.has(id));
    if (!hasChanged) return s;
    return {
      ...s,
      text: renderWords(sWords),
    };
  });

  return {
    ...rawTranscript,
    words,
    sentences,
  };
}

/**
 * Get active transcript according to view ("corrected" | "raw").
 */
export function getEffectiveTranscript(task, view = undefined) {
  if (!task?.transcript) return null;
  const activeView = view || 'corrected';
  if (activeView === 'raw') return task.transcript;
  return applyTranscriptRevision(task.transcript, task.transcriptRevision);
}

/**
 * Expand matched cut blocks into final timeline segments with pause splitting
 * and compute mapped output timeline timestamps (outputStartMs / outputEndMs).
 */
export function buildTimelinePlan(transcript, blocks, pauseSplitInput, paddingMs = { head: 45, tail: 75 }) {
  const settings = normalizePauseSplitSettings(pauseSplitInput);
  if (!transcript?.words?.length) {
    return {
      segments: [],
      summary: {
        ...settings,
        blockCount: 0,
        outputSegmentCount: 0,
        removedPauseDurationMs: 0,
        sourceDurationMs: 0,
        outputDurationMs: 0,
      },
    };
  }

  const wordPositions = new Map(transcript.words.map((w, i) => [w.id, i]));
  const totalMediaMs = Number(transcript.durationMs) || transcript.words[transcript.words.length - 1].endMs;

  // If no explicit cut draft blocks yet, treat full transcript as 1 continuous block
  const fullSource = !blocks?.length;
  const scope = transcript.sourceRange;
  const effectiveBlocks =
    Array.isArray(blocks) && blocks.length > 0
      ? blocks.filter((b) => b.matchedRange)
      : [
          {
            id: 'full_source',
            subtitleCues: transcript.sourceSubtitleCues,
            text: transcript.sentences.map((s) => s.text).join(''),
            pauseSplitPolicy: 'preserve',
            matchedRange: {
              fromWordId: transcript.words[0].id,
              toWordId: transcript.words[transcript.words.length - 1].id,
              beginMs: transcript.words[0].beginMs,
              endMs: transcript.words[transcript.words.length - 1].endMs,
            },
          },
        ];

  const rawSegments = [];
  let removedPauseDurationMs = 0;

  for (const block of effectiveBlocks) {
    const range = block.matchedRange;
    const fromPos = wordPositions.get(range.fromWordId);
    const toPos = wordPositions.get(range.toWordId);
    if (fromPos === undefined || toPos === undefined || fromPos > toPos) continue;

    const words = transcript.words.slice(fromPos, toPos + 1);
    const preserve = block.pauseSplitPolicy === 'preserve';
    const groups = [];
    let current = [];

    for (const w of words) {
      const prev = current[current.length - 1];
      const gap = prev ? Math.max(0, w.beginMs - prev.endMs) : 0;
      // A continuous sentence selection can span separate phone recordings.
      // Trim each take at its own edge so handles never bring back the neighbouring video.
      const boundary = !fullSource && !preserve && prev && prev.clipIndex !== w.clipIndex;
      if (boundary || (prev && settings.enabled && !preserve && gap > settings.thresholdMs)) {
        groups.push(current);
        current = [];
        removedPauseDurationMs += gap;
      }
      current.push(w);
    }
    if (current.length) groups.push(current);

    groups.forEach((group, gIdx) => {
      const first = group[0];
      const last = group[group.length - 1];
      const prevGlobal = wordPositions.get(first.id) > 0 ? transcript.words[wordPositions.get(first.id) - 1] : null;
      const nextGlobal =
        wordPositions.get(last.id) < transcript.words.length - 1
          ? transcript.words[wordPositions.get(last.id) + 1]
          : null;

      // Keep gentle head/tail breathing room without bleeding into neighbor words
      const maxHeadRoom = prevGlobal ? Math.max(0, Math.floor((first.beginMs - prevGlobal.endMs) * 0.45)) : paddingMs.head;
      const maxTailRoom = nextGlobal ? Math.max(0, Math.floor((nextGlobal.beginMs - last.endMs) * 0.45)) : paddingMs.tail;
      const actualHead = Math.min(paddingMs.head, maxHeadRoom);
      const actualTail = Math.min(paddingMs.tail, maxTailRoom);

      const head = transcript.clips?.[first.clipIndex], tail = transcript.clips?.[last.clipIndex];
      const sourceStartMs = fullSource ? 0 : Math.max(scope?.startMs ?? 0, head?.startMs ?? 0, first.beginMs - actualHead);
      const sourceEndMs = fullSource ? totalMediaMs : Math.min(totalMediaMs, scope?.endMs ?? totalMediaMs,
        tail?.endMs ?? totalMediaMs, last.endMs + actualTail);

      if (sourceEndMs <= sourceStartMs) throw new Error('存在超出原片的字词时间，请核对素材。');
      const startIndex = wordPositions.get(first.id);
      const endIndex = wordPositions.get(last.id);
      const customSubtitleCues = block.subtitleCues?.flatMap(c => {
        const a = Math.max(startIndex, wordPositions.get(c.fromWordId));
        const b = Math.min(endIndex, wordPositions.get(c.toWordId));
        if (!(a <= b)) return [];
        return [{ fromWordId: transcript.words[a].id, toWordId: transcript.words[b].id }];
      });
      rawSegments.push({
        id: groups.length === 1 ? block.id : `${block.id}__p${String(gIdx + 1).padStart(2, '0')}`,
        sourceBlockId: block.id,
        fromWordId: first.id,
        toWordId: last.id,
        wordBeginMs: first.beginMs,
        wordEndMs: last.endMs,
        sourceStartMs,
        sourceEndMs,
        durationMs: sourceEndMs - sourceStartMs,
        text: renderWords(group),
        words: group,
        customSubtitleCues,
      });
    });
  }

  // Only the transcribed window is editable. Keep the untranscribed footage on
  // both sides, without inventing anchors or adding text to the subtitle track.
  if (scope && !fullSource && rawSegments.length) {
    const untouched = (id, a, b) => ({ id, sourceBlockId: id, sourceStartMs: a, sourceEndMs: b,
      durationMs: b - a, words: [], text: '', outsideTranscript: true });
    const first = rawSegments[0], last = rawSegments.at(-1);
    // Do not cut or fade audio at an artificial boundary if the adjacent take
    // stays in place. Isolate any per-block audio adjustments from the outside.
    if (first.fromWordId === transcript.words[0].id) {
      const start = effectiveBlocks[0].audio ? scope.startMs : 0;
      first.durationMs += first.sourceStartMs - start;
      first.sourceStartMs = start;
    }
    if (last.toWordId === transcript.words.at(-1).id) {
      const end = effectiveBlocks.at(-1).audio ? scope.endMs : totalMediaMs;
      last.durationMs += end - last.sourceEndMs;
      last.sourceEndMs = end;
    }
    if (first.sourceStartMs && scope.startMs > 0) rawSegments.unshift(untouched('@before', 0, scope.startMs));
    if (last.sourceEndMs < totalMediaMs && scope.endMs < totalMediaMs) rawSegments.push(untouched('@after', scope.endMs, totalMediaMs));
  }

  let cursorMs = 0;
  const segments = rawSegments.map((seg) => {
    const outputStartMs = cursorMs;
    const outputEndMs = cursorMs + seg.durationMs;
    cursorMs = outputEndMs;
    return {
      ...seg,
      outputStartMs,
      outputEndMs,
    };
  });

  return {
    segments,
    transcriptRange: scope,
    summary: {
      ...settings,
      blockCount: effectiveBlocks.length,
      outputSegmentCount: segments.length,
      removedPauseDurationMs,
      sourceDurationMs: totalMediaMs,
      outputDurationMs: cursorMs,
    },
  };
}

/**
 * Format subtitle text cleanly for screen display (strip trailing comma/period).
 */
export function cleanSubtitleDisplayText(text) {
  return String(text || '')
    .trim()
    .replace(/[，。、；：！？,.;:]+$/u, '')
    .trim();
}

/**
 * Automatically wrap a segment's words into balanced subtitle cues respecting
 * punctuation, natural pauses (>= 220ms), and maxChars budget.
 */
const tokenizer = new Intl.Segmenter('zh', { granularity: 'word' });

function autoSplitWordsToCues(words, maxChars = 16, hideStandaloneFillers = true) {
  const visibleWords = words.filter((w) => {
    const t = String(w.text || '').trim();
    if (!t) return false;
    return true;
  });
  if (!visibleWords.length) return [];

  // Optimize all line endings together. Splitting at the limit greedily leaves
  // orphans and can cut a name or number even when a better break was available.
  const tokens = visibleWords.map(w => w.text);
  const breaks = new Set();
  const body = tokens.join('');
  for (const token of tokenizer.segment(body)) breaks.add(token.index);
  const end = [];
  let length = 0;
  for (const t of tokens) end.push(length += t.length);
  const n = tokens.length;
  const best = Array(n + 1).fill(Infinity), next = [];
  best[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let text = '';
    for (let j = i; j < n; j++) {
      const w = visibleWords[j];
      text = renderWords(visibleWords.slice(i, j + 1));
      const width = displayCharWidth(cleanSubtitleDisplayText(text));
      if (width > maxChars && j > i) break;
      const punct = w.punctuation || '';
      const strong = /[。！？!?;；]/.test(punct);
      const pause = (visibleWords[j + 1]?.beginMs || 0) - w.endMs;
      const soft = /[，,、：:]/.test(punct);
      const boundary = strong || j === n - 1 || pause >= 400;
      let penalty = 7 + 8 * (1 - width / maxChars) ** 2;
      if (width < 3 && !(boundary && i === 0)) penalty += 9;
      if (!boundary) {
        if (soft || pause >= 200) penalty -= 6;
        else {
          if (!breaks.has(end[j])) penalty += 15;
          if (/[的和跟把在给但而不没很就一这那第]$/.test(w.text)) penalty += 6;
          // A character-level model can split degree adverbs from what they modify.
          if (/(?:这么|那么|多么|非常|十分|格外|更加|特别|比较)$/.test(text)) penalty += 6;
          if (/^[的了着过吗呢啊吧]/.test(tokens[j + 1])) penalty += 6;
          if (/\d$/.test(w.text) && /^[年月日天次元个万亿秒分时岁度%％]/.test(tokens[j + 1])) penalty += 14;
        }
      }
      const score = best[j + 1] + penalty;
      if (score < best[i]) { best[i] = score; next[i] = j + 1; }
      if (boundary) break;
    }
  }
  const groups = [];
  for (let i = 0; i < n; i = next[i]) groups.push(visibleWords.slice(i, next[i]));

  return groups
    .map((g) => {
      const text = cleanSubtitleDisplayText(renderWords(g));
      return {
        fromWordId: g[0].id,
        toWordId: g[g.length - 1].id,
        beginMs: g[0].beginMs,
        endMs: g[g.length - 1].endMs,
        text,
      };
    })
    .filter((cue) => {
      if (!cue.text) return false;
      if (hideStandaloneFillers && STANDALONE_FILLERS.has(cue.text.toLowerCase())) return false;
      return true;
    });
}

/**
 * Build output-timeline-mapped subtitle cues for all planned segments.
 */
export function buildOutputSubtitles(plan, maxChars = 16, hideStandaloneFillers = true) {
  const cues = [];

  for (const seg of plan.segments) {
    const segWordsById = new Map(seg.words.map((w, idx) => [w.id, { word: w, idx }]));
    let segCues = null;

    // Prefer custom word-ID anchored cues if valid within this segment
    if (Array.isArray(seg.customSubtitleCues) && seg.customSubtitleCues.length > 0) {
      const mapped = [];
      for (const custom of seg.customSubtitleCues) {
        const a = segWordsById.get(custom.fromWordId);
        const b = segWordsById.get(custom.toWordId);
        if (!a || !b || a.idx > b.idx) continue;
        const slice = seg.words.slice(a.idx, b.idx + 1).filter((w) => String(w.text || '').trim() !== '');
        if (!slice.length) continue;
        const text = cleanSubtitleDisplayText(renderWords(slice));
        if (!text) continue;
        mapped.push({
          fromWordId: slice[0].id,
          toWordId: slice[slice.length - 1].id,
          beginMs: slice[0].beginMs,
          endMs: slice[slice.length - 1].endMs,
          text,
        });
      }
      if (mapped.length > 0) segCues = mapped;
    }

    if (segCues && hideStandaloneFillers) {
      segCues = segCues.filter(c => !STANDALONE_FILLERS.has(c.text.toLowerCase()));
    }
    if (!segCues) {
      segCues = autoSplitWordsToCues(seg.words, maxChars, hideStandaloneFillers);
    }

    // Map source timestamps -> continuous output timeline timestamps
    const cueDuration = plan.transcriptRange
      ? Math.min(seg.durationMs, plan.transcriptRange.endMs - seg.sourceStartMs) : seg.durationMs;
    const captionEnd = seg.outputStartMs + cueDuration;
    for (let i = 0; i < segCues.length; i++) {
      const cue = segCues[i];
      const relStart = Math.max(0, cue.beginMs - seg.sourceStartMs);
      const relEnd = Math.min(cueDuration, Math.max(relStart + 120, cue.endMs - seg.sourceStartMs));
      const outStartMs = Math.round(seg.outputStartMs + relStart);
      let outEndMs = Math.round(seg.outputStartMs + relEnd);

      // Gentle readability tail extension (up to 180ms without overlapping next cue or segment end)
      const nextLimit =
        i + 1 < segCues.length
          ? Math.round(seg.outputStartMs + Math.max(0, segCues[i + 1].beginMs - seg.sourceStartMs) - 20)
          : Math.round(captionEnd);
      outEndMs = Math.min(nextLimit, Math.max(outEndMs, Math.min(outEndMs + 160, nextLimit)));
      if (outEndMs <= outStartMs) {
        outEndMs = Math.min(captionEnd, nextLimit + 20, outStartMs + 100);
        if (outEndMs <= outStartMs) continue;
      }

      cues.push({
        index: cues.length + 1,
        segmentId: seg.id,
        sourceBlockId: seg.sourceBlockId,
        fromWordId: cue.fromWordId,
        toWordId: cue.toWordId,
        sourceBeginMs: cue.beginMs,
        sourceEndMs: cue.endMs,
        startMs: outStartMs,
        endMs: outEndMs,
        text: cue.text,
      });
    }
  }

  return cues;
}

/**
 * Format milliseconds as SRT timestamp: HH:MM:SS,mmm
 */
export function formatSrtTime(ms) {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3600000);
  const mins = Math.floor((safe % 3600000) / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
}

/**
 * Format milliseconds as ASS timestamp: H:MM:SS.cc
 */
export function formatAssTime(ms) {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3600000);
  const mins = Math.floor((safe % 3600000) / 60000);
  const secs = Math.floor((safe % 60000) / 1000);
  const cs = Math.floor((safe % 1000) / 10);
  return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

export function generateSrt(cues) {
  return (
    cues
      .map((cue, idx) => `${idx + 1}\n${formatSrtTime(cue.startMs)} --> ${formatSrtTime(cue.endMs)}\n${cue.text}\n`)
      .join('\n') + '\n'
  );
}

/**
 * Map a plain list of subtitle lines inside one block onto word-ID boundaries
 * so AI agents can submit clean text lines without counting word indices manually.
 */
export function anchorSubtitleLinesToBlock(transcript, block, lines) {
  if (!block?.matchedRange) throw new Error(`片段 ${block?.id || ''} 尚未匹配逐字稿`);
  const wordPos = new Map(transcript.words.map((w, i) => [w.id, i]));
  const fromIdx = wordPos.get(block.matchedRange.fromWordId);
  const toIdx = wordPos.get(block.matchedRange.toWordId);
  if (fromIdx === undefined || toIdx === undefined) throw new Error('片段字词范围无效');

  const blockWords = transcript.words.slice(fromIdx, toIdx + 1).filter((w) => String(w.text || '').trim() !== '');
  const { positions, joined } = wordStream(blockWords);

  if (!Array.isArray(lines) || !lines.length || lines.some(l => typeof l !== 'string' || !normalizeQuery(l))) {
    throw new Error('字幕每一行都要包含原话。');
  }
  const normalizedLines = lines.map(l => ({ raw: l.trim(), norm: normalizeQuery(l) }));
  const combinedNorm = normalizedLines.map((l) => l.norm).join('');
  if (combinedNorm !== joined) {
    throw new Error(
      `断行文字与片段原字不一致。\n原字：${joined}\n提交：${combinedNorm}`,
    );
  }

  const cues = [];
  let cursor = 0;
  for (const line of normalizedLines) {
    const end = cursor + line.norm.length;
    if (positions[end] === positions[end - 1]) throw new Error('不能在同一个识别词中间断行。');
    const slice = blockWords.slice(positions[cursor], positions[end - 1] + 1);
    cues.push({
      fromWordId: slice[0].id,
      toWordId: slice.at(-1).id,
      text: cleanSubtitleDisplayText(renderWords(slice)),
    });
    cursor += line.norm.length;
  }
  return cues;
}
