import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../core/task-store.mjs';
import { applyEdit, editTask, getDraft, review } from '../core/edit.mjs';
import { findExactWordMatches } from '../core/transcript.mjs';
import { detailOf, textExport } from '../core/web.mjs';
import { recordEdit, restore, undoState } from '../core/history.mjs';
import { selectedInterval, excise, letters, manuscriptLines, lineSpans, mapOutput, mapSource } from '../public/anchors.mjs';

const words = ['大家', '好', '大家', '好', '小', '猫', 'AI', '知识', '诅咒', '嗯'].map((text,i) => ({
  text, id: 'w' + i, beginMs: 500 + i * 300 + (i >= 5 ? 1000 : 0),
  endMs: 750 + i * 300 + (i >= 5 ? 1000 : 0), punctuation: [1,3,8,9].includes(i) ? '。' : '',
}));
const tr = { words, sentences: [{ id:'s', text:'大家好。大家好。小猫AI知识诅咒。嗯。', wordIds: words.map(w => w.id),
  beginMs: words[0].beginMs, endMs: words.at(-1).endMs }], durationMs: 4600 };
const id = 'task_original';
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jack-lite-edit-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const store = new TaskStore(dir);
  const original = store.saveTask({ id, name:'测试', media:{durationMs:5000},
    transcript:tr, transcriptRevision:{corrections:[]}, pauseSplitSettings:{enabled:true, thresholdMs:600},
    subtitleSettings:{maxChars:10, hideStandaloneFillers:true}, exports:[], updatedAtMs:1 });
  return { store, original };
}
const plan = {
  corrections:[{ wordId:'w5',text:'狗' }],
  blocks:[{ id:'intro',text:'大家好',occurrence:1 },{ id:'pet',text:'小狗AI知识诅咒' }],
  subtitles:{ blocks:[{ blockId:'pet',lines:['小狗','AI','知识诅咒'] }] },
};

test('one validated edit writes exactly one copy and preserves all bytes of the input', t => {
  const { store,original } = setup(t);
  const bytes = readFileSync(store.taskPath(id));
  const check = applyEdit(store,id,plan,true);
  assert.equal(check.dryRun,true);
  assert.equal(store.listTasks().length,1);
  const result = applyEdit(store,id,{...plan,expectedUpdatedAtMs:original.updatedAtMs});
  assert.notEqual(result.taskId,id);
  assert.equal(store.listTasks().length,2);
  assert.deepEqual(readFileSync(store.taskPath(id)),bytes);
  assert.deepEqual(result.cues.map(c=>c.text),['大家好','小','狗','AI','知识诅咒']);
  const updated = applyEdit(store,result.taskId,{target:'current', expectedUpdatedAtMs:result.taskUpdatedAtMs,
    corrections:[{ wordId:'w5',text:'熊' }] });
  assert.equal(updated.cues[2].text,'熊');
  assert.equal(store.listTasks().length,2);
  assert.throws(()=>applyEdit(store,result.taskId,{ ...plan,target:'current',expectedUpdatedAtMs:result.taskUpdatedAtMs }), {code:'TASK_CONFLICT'});
});

test('invalid edits cannot leave ghost copies, spoof times or silently corrupt text', t => {
  const { store, original } = setup(t);
  for (const bad of [
    {corrections:[{wordId:'missing',text:'字'}]}, {corrections:[{wordId:'w1',text:'换成另外一段话'}]},
    {corrections:[{wordId:'w1',text:'好',punctuation:'了'}]},
    {blocks:[{fromWordId:'w0',toWordId:'w1',text:'猫'}]}, {blocks:[{text:'大家好',occurrence:3}]},
    {blocks:[{text:'大家好',id:'a'},{text:'小猫',id:'a'}]}, {blocks:[{text:'大'}]},
    {blocks:[{text:'大家好',subtitleCues:[{text:'猫'}]}]},
    {...plan,subtitles:{blocks:[{blockId:'intro',lines:['大家猫']}] }},
    {...plan,subtitles:{blocks:[{blockId:'intro',lines:['大','家好']}] }},
    {...plan,subtitles:{blocks:[{blockId:'intro',lines:[]}] }},
    {...plan,subtitles:{blocks:[{blockId:'typo',lines:['大家好']}] }},
    {...plan,target:'current'}, {...plan,expectedUpdatedAtMs:0},
  ]) assert.throws(()=>applyEdit(store,id,bad));
  assert.equal(store.listTasks().length,1);
  assert.deepEqual(store.getTask(id),original);
});

test('manual editing keeps chosen take, pause and edited subtitle boundaries on unchanged lines', t => {
  const {store} = setup(t);
  const data = structuredClone(plan);
  data.blocks[1].pauseSplitPolicy='preserve';
  const result = applyEdit(store,id,data);
  const text = '  小狗 ai 知识诅咒！\n\n大家好\n未出现\n大家好';
  const { task,match } = editTask(store,result.taskId,{ fullText:text, allowPartial:true,target:'current' },{manual:true});
  assert.equal(match.allMatched,false);
  const [a,b,c,d] = task.cutDraft.blocks;
  assert.equal(a.id,'pet'); assert.equal(a.subtitleCues.length,3);
  assert.equal(a.pauseSplitPolicy,'preserve');
  assert.equal(b.matchedRange.selectedOccurrence,1);
  assert.equal(c.matchedRange,null); assert.equal(d.matchedRange.selectedOccurrence,2);
  assert.equal(detailOf(task).plan.segments.length,3);
  assert.equal(textExport(task,'draft.txt'),text);
});

test('full original includes leading and trailing silence, independent of edited captions', t => {
  const {store,original} = setup(t);
  assert.equal(getDraft(original).summary.outputDurationMs,5000);
  const result = applyEdit(store,id,{subtitles:{blocks:[{blockId:'full_source',lines:['大家好','大家好','小猫','AI知识诅咒','嗯']}]}});
  const task = store.getTask(result.taskId);
  assert.equal(result.cues[0].startMs,500);
  assert.equal(result.cues.length,4);
  assert.equal(review(task,{includeHidden:true}).subtitles.at(-1).text,'嗯');
  assert.match(textExport(task,'source.srt'),/00:00:00,500/);
  assert.equal(detailOf(task).editingSubtitles.length,5);
});

test('output ↔ source round trip across deleted pauses, repeated and reordered audio', t => {
  const {store} = setup(t);
  const result = applyEdit(store,id,{blocks:[{text:'小猫'},{text:'大家好'},{text:'小猫'}]});
  const {segments,summary} = getDraft(store.getTask(result.taskId));
  assert.equal(segments.length,5);
  for (let ms=0;ms<summary.outputDurationMs;ms++) {
    const {index,sourceMs} = mapOutput(segments,ms);
    assert.equal(mapSource(segments,sourceMs,segments[index].sourceBlockId,index).outputMs,ms);
  }
  assert.equal(mapSource(segments,2300),null);
  assert.equal(mapOutput(segments,segments[1].outputStartMs).index,1);
  assert.equal(mapOutput(segments,summary.outputDurationMs).index,4);
  assert.equal(mapOutput([],500),null);
});

test('text offsets handle CRLF, blank lines, punctuation, case, and supplementary Unicode', () => {
  const value = '\r\n  大家，好！\n \nＡ I，𠀀';
  const rows = manuscriptLines(value);
  assert.equal(rows.length,2);
  const spans = lineSpans(rows[0],words.slice(0,2));
  assert.deepEqual(spans.map(s=>value.slice(s.start,s.end)),['  大家，','好！']);
  assert.equal(lineSpans(rows[1],[{text:'Ａi'},{text:'𠀀'}])[1].start,value.indexOf('𠀀'));
  assert.equal(findExactWordMatches({words:[{...words[0],text:'𠀀'},words[1]]},'𠀀好')[0].toWordId,'w1');
  assert.equal(letters('A.I. 2'),'ai2');
});

test('undo and redo respect version checks and never undo an external edit', t => {
  const {store,original} = setup(t);
  const {task} = editTask(store,id,{...plan, target:'current'}, {manual:true});
  recordEdit(original,task);
  assert.equal(undoState(task).canUndo,true);
  const before = restore(store,id,'undo',task.updatedAtMs);
  assert.equal(before.cutDraft,undefined);
  const after = restore(store,id,'redo',before.updatedAtMs);
  assert.equal(after.cutDraft.blocks.length,2);
  store.saveTask({...after, name:'外部修改'},after.updatedAtMs);
  assert.throws(()=>restore(store,id,'undo',after.updatedAtMs));
  assert.equal(undoState(store.getTask(id)).canUndo,false);
});

test('a stale render only appends history, a re-transcription never replaces existing edits', t => {
  const {store,original} = setup(t);
  const {task} = editTask(store,id,{...plan,target:'current'},{manual:true});
  store.recordExport(original,{sourceUpdatedAtMs:original.updatedAtMs});
  const latest=store.getTask(id);
  assert.deepEqual(latest.cutDraft,task.cutDraft);
  assert.equal(latest.exports.length,1);
  const fresh=store.saveTranscript(latest,{providerId:'local',transcript:tr});
  assert.notEqual(fresh.id,id); assert.equal(fresh.cutDraft,null);
  assert.equal(store.getTask(id).cutDraft.blocks.length,2);
});

test('ripple delete inside a repeated sentence keeps the first take on both sides',t=>{
  const { store } = setup(t);
  const {task} = editTask(store,id,{blocks:[{id:'a',text:'大家好大家好'}]});
  const spans=lineSpans({offset:0,text:'大家好大家好'},words.slice(0,4)).map(s=>({...s,blockId:'a'}));
  const range=selectedInterval(spans,2,5);
  const next=excise(task.cutDraft.blocks,range,words);
  assert.deepEqual(next.map(b=>[b.fromWordId,b.toWordId]),[['w0','w0'],['w3','w3']]);
  const updated=applyEdit(store,task.id,{blocks:next});
  assert.equal(updated.blocks.length,2);
  assert.equal(updated.blocks[0].matchedRange.selectedOccurrence,1);
  assert.equal(updated.blocks[1].matchedRange.selectedOccurrence,2);
});

test('inline card text editing supports trimming and multi-line splitting without native browser dialogs', t => {
  const publicDir = fileURLToPath(new URL('../public', import.meta.url));
  for (const name of readdirSync(publicDir)) {
    if (!/\.(m?js|html)$/.test(name)) continue;
    const src = readFileSync(join(publicDir, name), 'utf8');
    assert.doesNotMatch(
      src,
      /(?:^|[^\w.$])(?:window\.)?(?:prompt|confirm|alert)\s*\(/m,
      `unexpected native browser dialog in public/${name}`,
    );
  }

  const { store } = setup(t);
  const initial = applyEdit(store, id, {
    blocks: [{ id: 'card1', text: '大家好小猫AI知识诅咒', pauseSplitPolicy: 'preserve' }],
  });
  const rows = manuscriptLines('大家好\n知识诅咒');
  const replacements = rows.map((row, idx) => ({
    ...(idx === 0 ? { id: 'card1' } : {}),
    text: row.text.trim(),
    pauseSplitPolicy: 'preserve',
  }));
  const split = editTask(store, initial.taskId, {
    blocks: replacements,
    allowPartial: true,
    target: 'current',
    expectedUpdatedAtMs: initial.taskUpdatedAtMs,
  }, { manual: true });
  assert.equal(split.match.allMatched, true);
  assert.equal(split.task.cutDraft.blocks.length, 2);
  assert.equal(split.task.cutDraft.blocks[0].id, 'card1');
  assert.equal(split.task.cutDraft.blocks[0].pauseSplitPolicy, 'preserve');
  assert.equal(split.task.cutDraft.blocks[0].text, '大家好。');
  assert.equal(split.task.cutDraft.blocks[1].text, '知识诅咒。');
  assert.equal(split.task.cutDraft.blocks[1].pauseSplitPolicy, 'preserve');
});
