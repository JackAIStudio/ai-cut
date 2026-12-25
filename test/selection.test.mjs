import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TaskStore } from '../core/task-store.mjs';
import { getDraft, applyEdit } from '../core/edit.mjs';
import { outline, brief } from '../core/shortcuts.mjs';
import { checkMachine } from '../core/check.mjs';
import { execFileSync } from 'node:child_process';
import { getFfmpegBin } from '../core/config.mjs';
import { exportTaskToMp4 } from '../core/exporter.mjs';
import { reviewPoints } from '../public/review.mjs';
function setup(t) {
  const dir=fs.mkdtempSync(path.join(tmpdir(),'Lite 选段-'));
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}));
  const store=new TaskStore(dir);
  const file=path.join(dir,'source.mp4');
  execFileSync(getFfmpegBin(),['-v','error','-f','lavfi','-i','color=size=160x240:rate=25:duration=6',
    '-f','lavfi','-i','anullsrc=sample_rate=16000:channel_layout=mono','-t','6','-c:v','libx264','-c:a','aac',file]);
  const words=Array.from({length:11},(_,i)=>({id:'w'+i,index:i,text:'词'+(i+1),beginMs:i*500,endMs:i*500+400,sentenceId:'s'+i}));
  const sentences=words.map(w=>({id:w.sentenceId,wordIds:[w.id],text:w.text,beginMs:w.beginMs,endMs:w.endMs}));
  const saved=store.saveTranscript(store.importMedia(file),{providerId:'local',transcript:{durationMs:6000,words,sentences}});
  const task=store.getTask(saved.id);
  return {store,task,input:{expectedUpdatedAtMs:task.updatedAtMs,keep:[[3,5],[8,11]],compact:true}};
}
test('paginated outline and compact selection preserve the user source',t=>{
  const {store,task,input}=setup(t);
  assert.equal(outline(task,9,1).lines[0].split(' | ')[2],'词9');
  assert.equal(outline(task,9,1).hasMore,true);
  assert.equal(outline(task,10,2).hasMore,false);
  assert.equal(applyEdit(store,task.id,input,true).dryRun,true);
  assert.equal(store.listTasks().length,1);
  const cut=applyEdit(store,task.id,input);
  assert.notEqual(cut.taskId,task.id);
  assert.match(cut.reading,/词3.*词5.*词8.*词11/);
  assert.doesNotMatch(cut.reading,/词6|词7/);
  assert.deepEqual(store.getTask(task.id),task);
  assert.deepEqual(brief(getDraft(store.getTask(cut.taskId))).reading,cut.reading);
  assert.equal(store.listTasks().length,2);
});
test('compact selection rejects stale, ambiguous, overlapping and malformed inputs before any writes',t=>{
  const {store,task,input}=setup(t);
  for(const entry of [{expectedUpdatedAtMs:0},{expectedUpdatedAtMs:undefined},{blocks:[]},{fullText:'x'},
      ...[[],[0],['1'],[[2,1]],[[1,5],4],[7,7],[12],[[3,4,5]],[null],[1.5]].map(keep=>({keep}))]){
    assert.throws(()=>applyEdit(store,task.id,{...input,...entry}));
  }
  assert.equal(store.listTasks().length,1);
  assert.deepEqual(store.getTask(task.id),task);
});
test('review marks short readings, deliberate reordering, duplicate footage and short subtitles',()=>{
  const seg=(a,b)=>({fromWordId:'s'+a,toWordId:'e'+a,text:'字',durationMs:450,sourceStartMs:a,outputStartMs:b});
  const flags=reviewPoints([seg(2000,0),seg(200,450),seg(2000,900)],[{startMs:900,endMs:1200,text:'字'}]);
  for (const type of ['短剪点','字幕较短','调整语序','重复用段']) assert.ok(flags.some(f=>f.type===type));
});
test('a cleanup denial does not turn a verified export into a failure or mask an earlier error',async t=>{
  const {store,task,input}=setup(t);
  const copy=store.getTask(applyEdit(store,task.id,{...input,keep:[11]}).taskId);
  const rm=fs.rmSync;
  fs.rmSync=function(f,o) {
    if(path.dirname(f)===store.exportsDir && path.basename(f).startsWith('.render-'))
      throw Object.assign(new Error('test cleanup denied'),{code:'EPERM'});
    return rm(f,o);
  };
  try {
    const out=await exportTaskToMp4({task:copy,exportsDir:store.exportsDir});
    assert.ok(out.ok && out.audioCodec && fs.existsSync(out.outputVideoPath) && fs.existsSync(out.outputSrtPath));
    assert.match(out.notes.at(-1),/清理失败.*EPERM/);
    await assert.rejects(exportTaskToMp4({task:copy,exportsDir:store.exportsDir,onProgress(){throw new Error('render stopped');}}),/render stopped/);
  } finally {fs.rmSync=rm;}
});

test('preflight checks tools and subtitles without running user commands or importing a task',async t=>{
  const old=process.env.JACKAICUT_LOCAL_ASR_CMD;
  t.after(()=>{if(old==null) delete process.env.JACKAICUT_LOCAL_ASR_CMD; else process.env.JACKAICUT_LOCAL_ASR_CMD=old;});
  process.env.JACKAICUT_LOCAL_ASR_CMD='never-invoke-this {audio} {out}';
  const r=await checkMachine();
  assert.equal(r.ok,true,r.message);
  assert.ok(r.steps.includes('中文字幕层和 SRT'));
  assert.ok(r.notes.some(s=>s.includes('自定义')));
  process.env.JACKAICUT_LOCAL_ASR_CMD='missing-arguments';
  assert.equal((await checkMachine()).ok,false);
});
