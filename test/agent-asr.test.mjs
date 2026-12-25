import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { TaskStore } from '../core/task-store.mjs';
import { getFfmpegBin } from '../core/config.mjs';
import { transcribeSource } from '../core/agent-asr.mjs';
import { getDraft, applyEdit } from '../core/edit.mjs';
import { exportTaskToMp4 } from '../core/exporter.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const words = ['开头','口误','结尾'].map((text,i) => ({
  id: 'w'+i, text, beginMs: [50,510,1000][i], endMs: [350,900,1750][i], sentenceId: i < 2 ? 'a' : 'b',
}));
const sentences = [
  {id:'a', wordIds:['w0','w1'], beginMs:50, endMs:900, text:'开头口误'},
  {id:'b', wordIds:['w2'], beginMs:1000, endMs:1750, text:'结尾'},
];

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'Lite 区间-'));
  const store = new TaskStore(dir);
  const command=path.join(dir,'local.mjs');
  const log=path.join(dir,'events');
  fs.writeFileSync(command,`import fs from 'node:fs';
    const [input,out,log]=process.argv.slice(2);
    fs.appendFileSync(log,'run\\n');
    fs.copyFileSync(input,log+'.wav');
    fs.writeFileSync(out,JSON.stringify(${JSON.stringify({words,sentences})}));`);
  const env = { ...process.env, JACKAICUT_LITE_DATA_DIR:dir,
    JACKAICUT_LOCAL_ASR_CMD:JSON.stringify([process.execPath,command,'{audio}','{out}',log]) };
  const countCalls=()=>fs.existsSync(log)?fs.readFileSync(log,'utf8').trim().split('\n').length:0;
  t.after(() => fs.rmSync(dir,{recursive:true,force:true,maxRetries:4}));
  const cli = async (...args) => JSON.parse((await promisify(execFile)(process.execPath,['cli.mjs',...args],
    {env,cwd:root,timeout:15000})).stdout);
  const mcp = (name,args={}) => {
    const input = JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})+'\n';
    const result = JSON.parse(execFileSync(process.execPath,['mcp-server.mjs'],{env,cwd:root,input,encoding:'utf8'})).result;
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const video = () => {
    const file = path.join(dir,'video.mp4');
    execFileSync(getFfmpegBin(),['-v','error','-f','lavfi','-i','testsrc2=s=160x240:rate=25:d=6',
      '-f','lavfi','-i','sine=frequency=500:duration=6','-c:v','libx264','-c:a','aac',file]);
    return store.importMedia(file);
  };
  return {store,dir,cli,mcp,video,countCalls,log};
}

// A real seekable 2-hour WAV, sparsely allocated. Mark both edges of two identical windows.
function longRecording(file) {
  const dataSize = 7200 * 32000;
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(dataSize+36,4); header.write('WAVEfmt ',8);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(1,22);
  header.writeUInt32LE(16000,24); header.writeUInt32LE(32000,28);
  header.writeUInt16LE(2,32); header.writeUInt16LE(16,34); header.write('data',36); header.writeUInt32LE(dataSize,40);
  const fd = fs.openSync(file,'w');
  try {
    fs.writeSync(fd,header); fs.ftruncateSync(fd,44+dataSize);
    for (const sec of [2530,5400]) {
      fs.writeSync(fd,Buffer.from([9,9,1,2]),0,4,44 + sec * 32000 - 2);
      fs.writeSync(fd,Buffer.from([3,4,9,9]),0,4,44 + (sec + 30) * 32000 - 2);
    }
  } finally { fs.closeSync(fd); }
}

test('2 h recording: process only 30 s locally, run once, rebase the same cached audio at either offset', async t => {
  const {dir,cli,mcp,store,countCalls,log} = await fixture(t);
  const file = path.join(dir,'两小时.wav');
  longRecording(file);
  assert.deepEqual(await cli('asr-policy'),{defaultProviderId:'local',onDevice:true,optionalProviderId:'doubao',requiresUploadConsent:true,fullRequiredAboveMs:600000});
  assert.equal(mcp('get_asr_policy').onDevice,true);
  assert.equal((await cli('list')).agentAsr.onDevice,true);
  assert.equal(countCalls(),0);
  const result = await cli('transcribe','--media',file,'--start-ms','2530000','--end-ms','2560000','--with-words');
  assert.equal(result.sourceDurationMs,7200000);
  assert.equal(result.cached,false);
  assert.equal(result.providerId,'local');
  assert.equal(result.sentences[0].words[0].beginMs,2530050);
  assert.equal(result.sentences[1].endMs,2531750);
  assert.equal(result.readOnly,true);
  assert.equal(countCalls(),1);
  const wav=fs.readFileSync(log+'.wav');
  const clip = wav.subarray(wav.indexOf('data')+8);
  assert.equal(clip.length,30*32000);
  assert.deepEqual([...clip.subarray(0,2),...clip.subarray(-2)], [1,2,3,4]);
  const count = countCalls();
  const repeat = mcp('transcribe_task',{mediaPath:file,startMs:2530000,endMs:2560000});
  assert.equal(repeat.cached,true);
  const later = mcp('transcribe_task',{mediaPath:file,startMs:5400000,endMs:5430000,includeWords:true});
  assert.equal(later.sentences[0].words[0].beginMs,5400050);
  assert.equal(countCalls(),count);
  assert.equal(store.listTasks().length,0);
});

test('range copy: reuse preview, preserve original and outside footage, keep timed captions through a real edit and render', async t => {
  const {store,cli,mcp,video,countCalls} = await fixture(t);
  const task = video(), id = task.id;
  const args = ['transcribe',id,'--start-ms','2000','--end-ms','4000'];
  const preview = await cli(...args);
  assert.equal(preview.cached,false);
  assert.equal(preview.wordIdsEditable,false);
  assert.equal(store.listTasks().length,1);
  const count = countCalls();
  const saved = await cli(...args,'--save-range-copy');
  assert.equal(saved.cached,true);
  assert.equal(saved.sourceTaskId,id);
  assert.notEqual(saved.taskId,id);
  const copy = store.getTask(saved.taskId);
  assert.deepEqual(copy.transcript.sourceRange,{startMs:2000,endMs:4000});
  assert.equal(getDraft(copy).summary.outputDurationMs,6000);
  const hit = await cli('transcript',copy.id,'--find','结尾','--with-words');
  assert.equal(hit.sentences[0].sentenceNumber,2);
  assert.equal(hit.sentences[0].words[0].id,'w2');
  const selected = mcp('get_transcript',{taskId:copy.id,startMs:2500,endMs:3000,includeWords:true});
  assert.equal(selected.sentences[0].text,'口误');
  assert.equal(selected.sentences[0].words[0].beginMs,2510);
  await assert.rejects(cli('transcribe',copy.id,'--start-ms','0','--end-ms','5000'),/局部逐字稿/);
  await assert.rejects(cli('transcribe',copy.id),/ASR_SCOPE_REQUIRED/);
  const edit = { target:'current', expectedUpdatedAtMs:copy.updatedAtMs, blocks:[
    {fromWordId:'w0',toWordId:'w0'}, {fromWordId:'w2',toWordId:'w2'},
  ]};
  const checked = applyEdit(store,copy.id,edit,true);
  // End at 2350 + 45% of the 160 ms gap, resume at 3000 - 45 ms.
  assert.equal(checked.summary.outputDurationMs,5467);
  applyEdit(store,copy.id,edit);
  const cut = store.getTask(copy.id);
  const draft = getDraft(cut);
  assert.equal(draft.segments[0].sourceStartMs,0);
  assert.equal(draft.segments.at(-1).sourceEndMs,6000);
  assert.equal(draft.subtitles[0].startMs,2050);
  assert.equal(draft.subtitles[1].startMs,2467);
  assert.deepEqual(draft.subtitles.map(c => c.text),['开头','结尾']);
  const out = await exportTaskToMp4({task:cut,exportsDir:store.exportsDir});
  assert.ok(Math.abs(store.probeMedia(out.outputVideoPath).durationMs-5467)<50);
  assert.deepEqual(store.getTask(id),task);
  assert.equal(countCalls(),count);
  assert.equal(countCalls(),1);
});

test('missing, reversed, out-of-bounds and misspelled scopes stop before local inference. A deliberate full request works', async t => {
  const {store,dir,cli,video,countCalls} = await fixture(t);
  const file = path.join(dir,'两小时.wav');
  longRecording(file);
  const task = video();
  const long = store.saveTask({...task,media:{...task.media,durationMs:7200000}});
  for (const args of [
    [long.id], ['--media',file], [long.id,'--start-ms','0','--end-ms','7200000'],
    [long.id,'--start-ms','1000'], [long.id,'--end-ms','3000'], [long.id,'--start-ms','--end-ms','3000'],
    [long.id,'--start-ms','3000','--end-ms','3000'],[long.id,'--start-ms','3000','--end-ms','2000'],
    [long.id,'--start-ms','-1','--end-ms','3000'],[long.id,'--start-ms','0','--end-ms','7200001'],
    [long.id,'--start-ms','1000','--end-ms','2000','--full'],[long.id,'--full','false'],
    [long.id,'--full','--start','1000','--end','3000'], [long.id,'--full','--media',file],
    [long.id,'--full','--save-range-copy'],[long.id,'--full','--full'],
  ]) await assert.rejects(cli('transcribe',...args));
  assert.equal(countCalls(),0);
  let sent;
  const stub = { get:provider => ({ transcribe:async args => {
    sent = {provider,range:args.range};
    return {transcript:{words,sentences},providerId:'local',cached:false};
  }}) };
  await assert.rejects(transcribeSource(store,stub,{taskId:long.id,fromMs:0,toMs:1000}),/参数无效/);
  assert.equal(sent,undefined);
  await transcribeSource(store,stub,{taskId:long.id,full:true});
  assert.deepEqual(sent,{provider:'local',range:undefined});
  assert.equal(store.getTask(long.id).transcript.words.length,3);
});

test('automatic local transcription on a fresh short task, reuse manual corrections without creating copies', async t => {
  const {store,video,cli,mcp,countCalls} = await fixture(t);
  const task = video();
  const res = await cli('transcribe',task.id);
  assert.equal(res.providerId,'local');
  assert.equal(countCalls(),1);
  const count = countCalls();
  const edited = applyEdit(store,task.id,{expectedUpdatedAtMs:res.taskUpdatedAtMs,corrections:[{wordId:'w1',text:'测试'}]});
  const current = mcp('transcribe_task',{taskId:edited.taskId});
  assert.equal(current.taskId,edited.taskId);
  assert.equal(current.reusedTranscript,true);
  const part = await cli('transcribe',edited.taskId,'--start-ms','500','--end-ms','1000','--with-words');
  assert.equal(part.sentences[0].text,'测试');
  assert.equal(part.sentences[0].words[0].id,'w1');
  assert.equal((await cli('transcript',edited.taskId,'--view','raw','--find','口误')).matchedSentences,1);
  assert.equal((await cli('transcript',edited.taskId,'--find','口误')).matchedSentences,0);
  assert.equal(store.listTasks().length,2);
  assert.equal(countCalls(),count);
});

test('a failed local engine never switches providers. Partial audio and caption edits stay in the window', async t => {
  const {store,video} = await fixture(t);
  const original = video();
  const providers = [];
  const registry = { get: provider => {
    providers.push(provider);
    return {transcribe:async () => { throw new Error('本机模型不可用'); }};
  }};
  await assert.rejects(transcribeSource(store,registry,{taskId:original.id,startMs:2000,endMs:4000}),/本机模型不可用/);
  assert.deepEqual(providers,['local']);
  assert.deepEqual(store.getTask(original.id),original);
  const saved = await transcribeSource(store, {get:()=>({transcribe:async()=>({
    transcript:{words,sentences},providerId:'local',cached:true,
  })})}, {taskId:original.id,startMs:2000,endMs:3780,saveRangeCopy:true});
  const copy = store.getTask(saved.taskId);
  const draft = getDraft(copy);
  assert.equal(draft.subtitles.at(-1).endMs,3780);
  const row = {id:'span',fromWordId:'w0',toWordId:'w2',audio:{audioGainDb:1}};
  const result = applyEdit(store,copy.id,{blocks:[row],expectedUpdatedAtMs:copy.updatedAtMs});
  const edited = getDraft(store.getTask(result.taskId));
  assert.deepEqual(edited.segments.map(s=>[s.sourceStartMs,s.sourceEndMs]),[[0,2000],[2000,3780],[3780,6000]]);
  assert.equal(edited.segments[1].sourceBlockId,'span');
  assert.ok(edited.segments[0].outsideTranscript && edited.segments[2].outsideTranscript);
});

test('smart-start: cache-only mode never starts inference, normal mode runs once and another file reuses the local cache',async t=>{
  const {cli,dir,store,countCalls,video}=await fixture(t);
  const input=video();
  await assert.rejects(cli('smart-start','--task',input.id,'--offline'),/没有可复用/);
  await assert.rejects(cli('smart-start',input.media.path,'--start-ms','500'),/局部需求/);
  await assert.rejects(cli('smart-start','--task',input.id,'--full','--full'),/重复/);
  assert.equal(countCalls(),0);
  const first=await cli('smart-start',input.media.path,'--full');
  assert.equal(first.taskId,input.id);
  assert.equal(first.recognition[0].cached,false);
  assert.deepEqual(first.lines,['1 | 50-900 | 开头口误','2 | 1000-1750 | 结尾']);
  assert.equal(countCalls(),1);
  const hits=countCalls();
  const copy=path.join(dir,'同一条音频 2.mp4');
  fs.copyFileSync(input.media.path,copy);
  const again=await cli('smart-start',copy,'--offline');
  assert.notEqual(again.taskId,first.taskId);
  assert.equal(again.recognition[0].cached,true);
  assert.equal(countCalls(),hits);
  assert.equal(store.listTasks().length,2);
});

test('full transcription follows the original audio clock across packet gaps', async t => {
  const { extractAsrWav } = await import('../providers/asr/extract.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asr clock-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const file = path.join(dir, 'gap.mka');
  // 32 packets of 100 ms, with 40 ms of missing audio after every packet.
  execFileSync(getFfmpegBin(), ['-nostdin','-v','error','-f','lavfi',
    '-i','sine=frequency=500:sample_rate=16000:duration=3.2',
    '-af','asetnsamples=n=1600,asetpts=PTS+floor(N/1600)*640','-c:a','pcm_s16le',file]);
  const wav = extractAsrWav(file);
  t.after(wav.cleanup);
  assert.ok(Math.abs(wav.durationMs - 4440) <= 5, 'audio must retain its 31 gaps: ' + wav.durationMs);
  const pcm = fs.readFileSync(wav.wavPath);
  const at = pcm.indexOf('data') + 8;
  const window = (ms, n) => pcm.subarray(at + ms * 32, at + (ms + n) * 32);
  assert.ok(window(4308,24).every(v => v === 0), 'missing silence before last packet');
  assert.ok(window(4370,40).some(v => v !== 0), 'missing last packet');
});
