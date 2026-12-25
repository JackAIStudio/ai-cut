const PROVIDER_ID = 'doubao';
function normalizeVolcSeedAsrResult(raw, sourceLabel, expectedDurationMs) {
  const root = object(raw);
  const resultValue = root.result;
  const result = Array.isArray(resultValue) ? object(resultValue[0]) : object(resultValue);
  const utterances = array(result.utterances);
  const sentences = [];
  const words = [];
  let language = 'zh';
  for (const [utteranceIndex, value] of utterances.entries()) {
    const utterance = object(value);
    const sentenceId = `s_${String(utteranceIndex).padStart(6, '0')}`;
    const sentenceText = text(utterance.text);
    const sentenceWords = [];
    for (const rawWord of array(utterance.words)) {
      const word = object(rawWord);
      const beginMs = integer(word.start_time, 0);
      const endMs = integer(word.end_time, beginMs);
      const wordText = text(word.text);
      if (!wordText || endMs < beginMs) continue;
      const safeEndMs = endMs === beginMs ? beginMs + 1 : endMs;
      sentenceWords.push({
        id: '',
        index: -1,
        text: wordText,
        punctuation: '',
        beginMs,
        endMs: safeEndMs,
        sentenceId,
      });
    }
    if (sentenceText && !sentenceWords.length) throw new Error('句子缺少字词时间。');
    const reconciled = reconcileSentenceWords(sentenceText, sentenceWords);
    const wordIds = [];
    for (const word of reconciled) {
      const id = `w_${String(words.length).padStart(8, '0')}`;
      wordIds.push(id);
      words.push({ ...word, id, index: words.length, sentenceId });
    }
    if (!wordIds.length && !sentenceText) continue;
    if (!wordIds.length) {
      continue;
    }
    sentences.push({
      id: sentenceId,
      beginMs: integer(
        utterance.start_time,
        reconciled[0]?.beginMs ?? words[words.length - wordIds.length]?.beginMs ?? 0
      ),
      endMs: integer(
        utterance.end_time,
        reconciled[reconciled.length - 1]?.endMs ?? words[words.length - 1]?.endMs ?? 0
      ),
      text: sentenceText,
      wordIds,
    });
  }
  if (!words.length) {
    throw new Error(
      '\u8BC6\u522B\u5B8C\u6210\uFF0C\u4F46\u6CA1\u6709\u8FD4\u56DE\u5B57\u8BCD\u65F6\u95F4\u6233\u3002'
    );
  }
  const audioInfo = object(root.audio_info);
  const durationFromProvider = integer(audioInfo.duration, 0);
  const nowMs = Date.now();
  return {
    id: `volc_${nowMs}`,
    providerId: PROVIDER_ID,
    sourceLabel,
    durationMs: Math.max(expectedDurationMs, durationFromProvider, words[words.length - 1].endMs),
    language,
    createdAt: new Date(nowMs).toISOString(),
    sentences,
    words,
  };
}
function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
function array(value) {
  return Array.isArray(value) ? value : [];
}
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}
function integer(value, fallback) {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : fallback;
}
function reconcileSentenceWords(sentenceText, sentenceWords) {
  const chars = [...sentenceText];
  if (!chars.length || !sentenceWords.length) return sentenceWords;
  const ranges = [];
  let cursor = 0;
  for (const word of sentenceWords) {
    const token = word.text;
    if (!token) continue;
    const start = indexOfToken(chars, [...token], cursor);
    if (start < 0) continue;
    const end = start + [...token].length;
    ranges.push({ word, start, end });
    cursor = end;
  }
  const restored = [];
  let position = 0;
  let punctuationTarget = null;
  const takePunctuation = (from, to) => {
    if (!punctuationTarget) return;
    for (let spot = from; spot < to; spot += 1) {
      const character = chars[spot];
      if (isPunctuationCharacter(character)) {
        punctuationTarget.punctuation = `${punctuationTarget.punctuation}${character}`;
      }
    }
  };
  for (const range of ranges) {
    takePunctuation(position, range.start);
    while (position < range.start) {
      if (isTextCharacter(chars[position])) {
        restored.push(missingCharWord(chars[position], restored[restored.length - 1] ?? null, range.word));
      }
      position += 1;
    }
    restored.push(range.word);
    punctuationTarget = range.word;
    position = range.end;
  }
  takePunctuation(position, chars.length);
  while (position < chars.length) {
    if (isTextCharacter(chars[position])) {
      restored.push(missingCharWord(chars[position], restored[restored.length - 1] ?? null, null));
    }
    position += 1;
  }
  return restored;
}
function isPunctuationCharacter(character) {
  return /[\p{P}\p{S}]/u.test(character);
}
function indexOfToken(chars, token, from) {
  for (let start = from; start <= chars.length - token.length; start += 1) {
    let ok = true;
    for (let i = 0; i < token.length; i += 1) {
      if (chars[start + i] !== token[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return start;
  }
  return -1;
}
function isTextCharacter(character) {
  return /[\p{L}\p{N}]/u.test(character);
}
function missingCharWord(character, previousWord, nextWord) {
  let beginMs;
  let endMs;
  if (previousWord) {
    beginMs = previousWord.endMs;
    endMs = previousWord.endMs + 1;
  } else if (nextWord) {
    beginMs = Math.max(0, nextWord.beginMs - 1);
    endMs = nextWord.beginMs;
  } else {
    beginMs = 0;
    endMs = 1;
  }
  return {
    id: '',
    index: -1,
    text: character,
    punctuation: '',
    beginMs,
    endMs,
    sentenceId: '',
  };
}
export { normalizeVolcSeedAsrResult };
