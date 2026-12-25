// Playback hints are advisory. No change to edit decisions, audio or subtitle timings.
export function reviewPoints(segments, cues) {
  const points = [];
  const seen = new Map();
  const add = (type, atMs, text, durationMs) => points.push({type,atMs,text,durationMs});
  for (const [i, seg] of segments.entries()) {
    const key = JSON.stringify([seg.fromWordId,seg.toWordId]);
    if (seg.fromWordId && seg.toWordId && seen.has(key)) {
      add('重复用段',seg.outputStartMs,seg.text,seg.durationMs);
    }
    seen.set(key,i);
    if (seg.durationMs < 600) add('短剪点',seg.outputStartMs,seg.text,seg.durationMs);
    if (i && seg.sourceStartMs < segments[i-1].sourceStartMs)
      add('调整语序',seg.outputStartMs,seg.text,seg.durationMs);
  }
  for (const c of cues) {
    const d = c.endMs-c.startMs;
    if (d<650) add('字幕较短',c.startMs,c.text,d);
    else if (/^(因为|所以|但是|然后|还有一点是|就是说|其实|如果)$/.test(c.text.trim()))
      add('连接词单独成行',c.startMs,c.text,d);
  }
  return points.sort((a,b) => a.atMs-b.atMs);
}
