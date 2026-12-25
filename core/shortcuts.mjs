import { getEffectiveTranscript } from './transcript.mjs';
import { reviewPoints } from '../public/review.mjs';

// Sentence positions resolve to existing word IDs on a version-checked transcript.
// Pair [a,b] includes both endpoints. A number keeps exactly one sentence.
export function expandKeep(original, data) {
  if (data.keep === undefined) return data;
  if (!Number.isSafeInteger(data.expectedUpdatedAtMs)) throw new Error('按句序选择需要本次读取的 expectedUpdatedAtMs。');
  if (data.fullText !== undefined || data.blocks !== undefined || !Array.isArray(data.keep) || !data.keep.length)
    throw new Error('keep 请用非空数组，不能和 blocks 或 fullText 混用。');
  const tr = getEffectiveTranscript(original);
  if (!tr) throw new Error('请先完成口播转文字。');
  const seen = new Set();
  const previous = original.cutDraft?.blocks || [];
  const oldIds = new Set(previous.map(b=>b.id));
  const byRange = new Map();
  for (const b of previous) {
    const r=b.matchedRange;
    if (r) byRange.set(JSON.stringify([r.fromWordId,r.toWordId]),b.id);
  }
  const blocks = data.keep.map((item,i) => {
    const pair = Array.isArray(item) ? item : [item,item];
    const [a,b] = pair;
    if (pair.length !== 2 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) ||
        a < 1 || b<a || b>tr.sentences.length) throw new Error('第 '+(i+1)+' 段的句序范围无效，编号从 1 开始。');
    for (let n=a;n<=b;n++) {
      if (seen.has(n)) throw new Error('第 '+n+' 句重复选用。需要有意重复请用 blocks。');
      seen.add(n);
    }
    const fromWordId = tr.sentences[a-1].wordIds?.[0];
    const toWordId = tr.sentences[b-1].wordIds?.at(-1);
    if (!fromWordId || !toWordId) throw new Error('这段没有有效字词。');
    const same = byRange.get(JSON.stringify([fromWordId,toWordId]));
    const id = 'take_'+(i+1);
    return {id:same ?? (oldIds.has(id) ? undefined : id),fromWordId,toWordId};
  });
  return { ...data, blocks };
}

export function outline(task,from=1,limit=200,agentTargetLufs) {
  const tr = getEffectiveTranscript(task);
  if (!tr) throw new Error('请先完成口播转文字。');
  if (![from,limit].every(n=>Number.isSafeInteger(n)&&n>=1)) throw new Error('起点和条数须为正整数。');
  const start=from-1, rows=tr.sentences.slice(start,start+limit);
  return {taskId:task.id,taskUpdatedAtMs:task.updatedAtMs,sourceMs:task.media.durationMs,
    transcriptRange:tr.sourceRange,clips:tr.clips,
    subtitleMaxChars:task.subtitleSettings.maxChars,hasCutDraft:Boolean(task.cutDraft?.blocks?.length),
    totalSentences:tr.sentences.length,hasMore:start+rows.length<tr.sentences.length,agentTargetLufs,
    columns:'句序 | 原片起止毫秒 | 校正后原话',
    lines:rows.map((s,i)=>(i+from)+' | '+s.beginMs+'-'+s.endMs+' | '+s.text)};
}

export function brief(draft) {
  const points=reviewPoints(draft.segments || [],draft.subtitles);
  return {taskId:draft.taskId,taskName:draft.taskName,taskUpdatedAtMs:draft.taskUpdatedAtMs,
    transcriptRange:draft.transcriptRange,
    audioSettings:draft.audioSettings,blockAudio:draft.blocks.filter(b=>b.audio).map(b=>({id:b.id,settings:b.audio})),
    hasCutDraft:draft.hasCutDraft,summary:draft.summary,subtitleCount:draft.subtitles.length,
    reviewCount:points.length,review:points.slice(0,30),unmatched:draft.blocks.filter(b=>!b.matchedRange).map(b=>b.id),
    reading:draft.blocks.map(b=>b.text).join('')};
}
