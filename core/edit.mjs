import { patchVoice, resolveAudioSettings } from './audio.mjs';
import {
  anchorSubtitleLinesToBlock, buildTimelinePlan, buildOutputSubtitles, displayCharWidth,
  getEffectiveTranscript, resolveCutBlocks, renderWords,
} from './transcript.mjs';
import { fromManuscript } from './matcher.mjs';
import { expandKeep, brief } from './shortcuts.mjs';
import { letters } from '../public/anchors.mjs';

export function effective(task) {
  const tr = getEffectiveTranscript(task);
  if (!tr?.words?.length) throw new Error('请先完成口播转文字。');
  return { ...tr, durationMs: task.media.durationMs || tr.durationMs, sourceSubtitleCues: task.sourceSubtitleCues };
}

export function sourceBlock(tr) {
  return {
    id: 'full_source', text: renderWords(tr.words), subtitleCues: tr.sourceSubtitleCues,
    matchedRange: { fromWordId: tr.words[0].id, toWordId: tr.words.at(-1).id },
  };
}

export function review(task, { source = false, defaults = false, includeHidden = false } = {}) {
  const tr = effective(task);
  const blocks = source ? [] : task.cutDraft?.blocks || [];
  const plan = buildTimelinePlan(tr, blocks, task.pauseSplitSettings);
  if (defaults) for (const seg of plan.segments) delete seg.customSubtitleCues;
  const subtitles = buildOutputSubtitles(plan, task.subtitleSettings.maxChars,
    !includeHidden && task.subtitleSettings.hideStandaloneFillers !== false);
  return { plan, subtitles };
}

export function getDraft(task) {
  const blocks = task.cutDraft?.blocks || [];
  const { plan, subtitles } = task.transcript ? review(task) : { subtitles: [] };
  return {
    taskId: task.id, taskName: task.name, taskUpdatedAtMs: task.updatedAtMs,
    transcriptRange: task.transcript?.sourceRange,
    orientation: task.media.orientation, width: task.media.width, height: task.media.height,
    subtitleMaxChars: task.subtitleSettings.maxChars, pauseSplitSettings: task.pauseSplitSettings,
    hasCutDraft: blocks.length > 0, blocks, audioSettings: resolveAudioSettings(task.exportSettings), summary: plan?.summary || null,
    segments: plan?.segments.map(({ words, customSubtitleCues, ...seg }) => seg) || [],
    sourceCustom: !!task.sourceSubtitleCues?.length, subtitles,
  };
}

function checkCorrection(raw, text, punctuation) {
  if (typeof text !== 'string' || typeof punctuation !== 'string' ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text + punctuation)) throw new Error('改字不能包含换行或控制字符。');
  if (punctuation.length > 16 || /[^\p{P}\p{Zs}~～]/u.test(punctuation)) throw new Error('标点栏只能填写标点。');
  if (text === raw || !text.trim()) return;
  const han = s => (s.match(/\p{Script=Han}/gu) || []).length;
  if (!raw.trim() || han(text) > Math.max(4, han(raw) + 3, [...raw].length)
    || [...text].length > Math.min(512, Math.max(32, [...raw].length * 2 + 4))
    || /[，。！？；!?;]/.test(text) || text.split(/\s+/).length > Math.max(3, raw.split(/\s+/).length)) {
    throw new Error('请只校正当前字词，不能把整句放进一个字的时间里。');
  }
}

function correct(task, corrections) {
  if (!Array.isArray(corrections) || !corrections.length) throw new Error('请提供要校正的字词。');
  const raw = new Map(task.transcript.words.map(w => [w.id, w]));
  const patches = new Map(task.transcriptRevision.corrections.map(c => [c.wordId, c]));
  const seen = new Set();
  const applied = corrections.map(({ wordId, text, punctuation, reason }) => {
    const word = raw.get(wordId);
    if (!word || seen.has(wordId)) throw new Error(`字词编号不存在或重复：${wordId}`);
    seen.add(wordId);
    const from = patches.get(wordId)?.text ?? word.text;
    const punct = punctuation ?? (text === '' ? '' : word.punctuation || '');
    checkCorrection(word.text, text, punct);
    if (word.text === text && (word.punctuation || '') === punct) patches.delete(wordId);
    else patches.set(wordId, { wordId, text, punctuation: punct, reason });
    return { wordId, from, to: text };
  });
  task.transcriptRevision = { corrections: [...patches.values()], updatedAtMs: Date.now() };
  const tr = effective(task);
  const pos = new Map(tr.words.map((w, i) => [w.id, i]));
  const spanText = r => renderWords(tr.words.slice(pos.get(r.fromWordId), pos.get(r.toWordId) + 1));
  const blocks = task.cutDraft?.blocks;
  for (const b of [...(blocks || []), sourceBlock(tr)]) {
    for (const c of b.subtitleCues || []) c.text = spanText(c);
  }
  if (blocks?.length) {
    const inputs = blocks.map(b => b.matchedRange
      ? { id: b.id, fromWordId: b.matchedRange.fromWordId, toWordId: b.matchedRange.toWordId }
      : { id: b.id, text: b.text });
    task.cutDraft = { blocks: resolveCutBlocks(tr, inputs, blocks).blocks, updatedAtMs: Date.now() };
  }
  return applied;
}

export function checkMaxChars(n) {
  if (!Number.isInteger(n) || n < 6 || n > 26) throw new Error('字幕上限请填 6 到 26 之间的整数。');
  return n;
}

function segment(task, payload) {
  const tr = effective(task);
  const blocks = new Map(task.cutDraft?.blocks.map(b => [b.id, b]));
  if (payload.maxChars !== undefined) task.subtitleSettings.maxChars = checkMaxChars(payload.maxChars);
  if (!payload.blocks?.length && !payload.maxChars) throw new Error('请提供字幕断行或字数上限。');
  const seen = new Set();
  for (const item of payload.blocks || []) {
    const source = item.blockId === 'full_source';
    const b = source ? sourceBlock(tr) : blocks.get(item.blockId);
    if (!b || seen.has(b.id)) throw new Error(`片段编号不存在或重复：${item.blockId}`);
    seen.add(b.id);
    if (item.reset === true) delete b.subtitleCues;
    else {
      const cues = anchorSubtitleLinesToBlock(tr, b, item.lines);
      for (const [i, cue] of cues.entries()) {
        if (displayCharWidth(cue.text) > task.subtitleSettings.maxChars && cue.fromWordId !== cue.toWordId) {
          throw new Error(`第 ${i + 1} 行「${cue.text}」超过 ${task.subtitleSettings.maxChars} 字，请再断开。`);
        }
      }
      b.subtitleCues = cues;
    }
    if (source) task.sourceSubtitleCues = b.subtitleCues;
  }
}

// Work on a detached task. Nothing is persisted until all stages, including captions, validate.
export function editTask(store, id, payload, { dryRun = false, manual = false } = {}) {
  const original = store.getTask(id);
  store.checkVersion(original, payload.expectedUpdatedAtMs);
  payload = expandKeep(original,payload);
  const task = structuredClone(original);
  if (!manual && payload.target === 'current' && !Number.isSafeInteger(payload.expectedUpdatedAtMs)) {
    throw new Error('继续写入需要传入刚读取的 expectedUpdatedAtMs。');
  }
  if (payload.target && !['copy', 'current'].includes(payload.target)) throw new Error('无效的写入目标。');
  const { corrections, blocks, fullText, subtitles } = payload;
  // Users can adjust an untranscribed recording without uploading it for ASR.
  const voiceOnly = payload.audioSettings !== undefined && payload.blockAudio === undefined &&
    [corrections, blocks, fullText, subtitles].every(value => value === undefined);
  if (!voiceOnly) effective(task);
  if (corrections === undefined && blocks === undefined && fullText === undefined && subtitles === undefined
      && payload.audioSettings === undefined && payload.blockAudio === undefined) {
    throw new Error('没有要保存的改动。');
  }
  const applied = corrections === undefined ? [] : correct(task, corrections);
  let match = null;
  if (blocks !== undefined || fullText !== undefined) {
    const previous = task.cutDraft?.blocks || [];
    const inputs = typeof fullText === 'string' ? fromManuscript(fullText, previous) : blocks;
    if (!Array.isArray(inputs) || (!manual && !inputs.length)) throw new Error('请提供有效的剪辑稿。');
    for (const b of inputs) {
      if (b.subtitleCues && !previous.find(p => p.id === b.id)?.subtitleCues) {
        throw new Error('请通过字幕分段提交断行。');
      }
      if (b.id === 'full_source') throw new Error('full_source 保留给原片字幕。');
    }
    match = resolveCutBlocks(effective(task), inputs, previous);
    if (inputs.length && !match.allMatched && !(manual && payload.allowPartial === true)) {
      throw new Error(match.errors.join('；'));
    }
    task.cutDraft = inputs.length ? { blocks: match.blocks, updatedAtMs: Date.now(),
      ...(typeof fullText === 'string' && { manuscript: fullText }) } : null;
  }
  patchVoice(task, { audioSettings: payload.audioSettings, blockAudio: payload.blockAudio });
  if (subtitles !== undefined) segment(task, subtitles);
  if (task.transcript) review(task);
  if (!dryRun) {
    if (payload.target === 'current') store.saveTask(task, original.updatedAtMs);
    else store.saveCopy(original, task, payload.copyName);
  }
  return { task, applied, appliedCount: applied.length, match };
}

export function applyEdit(store, id, payload, dryRun = false) {
  const { task, applied } = editTask(store, id, payload, { dryRun });
  const draft = getDraft(task);
  if (payload.compact) return {ok:true,dryRun,sourceTaskId:id,appliedCount:applied.length,...brief(draft)};
  return {
    ok: true, dryRun, taskId: task.id, taskName: task.name, taskUpdatedAtMs: task.updatedAtMs,
    sourceTaskId: id, applied, appliedCount: applied.length, blockCount: draft.blocks.length,
    audioSettings: draft.audioSettings, blocks: draft.blocks, subtitleCount: draft.subtitles.length, cues: draft.subtitles, summary: draft.summary,
  };
}
