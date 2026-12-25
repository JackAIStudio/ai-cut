import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { TaskStore } from '../core/task-store.mjs';
import { getFfmpegBin, getFfprobeBin } from '../core/config.mjs';
import { exportTaskToMp4 } from '../core/exporter.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'Lite 验证 '));
  t.after(() => rmSync(dir,{recursive:true,force:true,maxRetries:4,retryDelay:150}));
  const env = { ...process.env, JACKAICUT_LITE_DATA_DIR:dir };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath,['cli.mjs',...args],{env,cwd:root,encoding:'utf8',stdio:'pipe'}));
  return { dir, env, cli, store:new TaskStore(dir) };
}
const run = (...args) => execFileSync(getFfmpegBin(),['-nostdin','-v','error','-y',...args],{ stdio:'pipe', timeout:60000 });
const tone = (file,sec=0.5) => run('-f','lavfi','-i','sine=frequency=360:sample_rate=48000','-t',String(sec),file);
function setup(t) {
  const f = fixture(t);
  const file = join(f.dir,'手机 竖屏.mp4');
  run('-f','lavfi','-i','testsrc2=s=360x640:rate=30:duration=4',
    '-f','lavfi','-i','sine=frequency=550:sample_rate=48000:duration=4','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',file);
  const local = join(f.dir,'识别 示例.mjs');
  const doc = { words:['知识','诅咒','你好','世界','你好','世界'].map((text,i) => ({
    id:'w'+i,text,punctuation:i%2?'。':'',beginMs:200+i*550,endMs:600+i*550,
  })) };
  writeFileSync(local, `import fs from 'node:fs'; if(!fs.existsSync(process.argv[2])) process.exit(1);
    fs.writeFileSync(process.argv[3], JSON.stringify(${JSON.stringify(doc)}))`);
  f.env.JACKAICUT_LOCAL_ASR_CMD = JSON.stringify([process.execPath,local,'{audio}','{out}']);
  const id = f.cli('import',file).task.id;
  const transcribed = f.cli('transcribe',id,'--provider','local');
  assert.equal(transcribed.providerId,'local');
  return {...f,id,file};
}

function mcpClient(env) {
  return (method, params) => {
    const req = JSON.stringify({jsonrpc:'2.0',id:1,method,params});
    return JSON.parse(execFileSync(process.execPath,['mcp-server.mjs'],{env,cwd:root,input:req+'\n',encoding:'utf8'})).result;
  };
}

test('stdio tool discovery and atomic validation use the same CLI data, including repeated takes', t=>{
  const { env,cli,id,store } = setup(t);
  const invoke = mcpClient(env);
  const tools = invoke('tools/list').tools;
  for (const name of ['get_draft','validate_edit','apply_edit','export_video','list_exports','get_export_status',
    'cancel_export','set_export_directory']) assert.ok(tools.find(tool=>tool.name===name));
  assert.equal(tools.find(t => t.name === 'export_video').inputSchema.properties.wait.default, true);
  const current = cli('draft',id);
  const args = {taskId:id,expectedUpdatedAtMs:current.taskUpdatedAtMs,blocks:[{id:'hook',text:'你好世界',occurrence:1}],
    subtitles:{blocks:[{blockId:'hook',lines:['你好','世界']}]}};
  const call = name=>JSON.parse(invoke('tools/call',{name,arguments:args}).content[0].text);
  assert.equal(call('validate_edit').subtitleCount,2);
  assert.equal(store.listTasks().length,1);
  const result=call('apply_edit');
  assert.equal(store.listTasks().length,2);
  assert.equal(cli('draft',result.taskId).blocks[0].matchedRange.fromWordId,'w2');
  assert.equal(cli('draft',id).hasCutDraft,false);
});

async function withWeb(env, taskId, test) {
  const server = spawn(process.execPath,['server.mjs','--port','0','--no-open'],{env,cwd:root,stdio:'pipe'});
  try {
    const address=await new Promise((resolve,reject)=>{
      server.once('exit',()=>reject(new Error('服务启动失败')));
      server.stdout.on('data',data=>{const match=String(data).match(/http:\/\/127\.0\.0\.1:\d+/);if(match) resolve(match[0]);});
    });
    const url=address+'/api/tasks/'+taskId;
    const post=(route,data,method='POST')=>fetch(url+route,{method,body:JSON.stringify(data),headers:{'Content-Type':'application/json'}});
    const get=async route=>(await fetch(url+route)).json();
    await test({url, post, get, address});
  } finally {
    if (server.exitCode === null) { server.kill(); await once(server,'exit'); }
  }
}

test('one-off and saved export directories, history, old files, download and version checks across clients', {timeout:30000}, async t=>{
  const {env, cli, id, store, dir, file}=setup(t);
  const invoke=mcpClient(env);
  const call=(name,args={})=>JSON.parse(invoke('tools/call',{name,arguments:{taskId:id,...args}}).content[0].text);
  const dest=realpathSync(mkdtempSync(join(dir,'自选 目录 & ')));
  const onceDir=realpathSync(mkdtempSync(join(dir,'仅这次 ')));
  const before=store.getTask(id);
  const original={outputVideoPath:join(store.exportsDir,'之前.mp4'),exportedAtMs:10};
  writeFileSync(original.outputVideoPath,readFileSync(file));
  store.recordExport(before,original);
  assert.equal(call('get_export_status').status,'idle');
  const settings=call('set_export_directory',{outputDir:dest,expectedUpdatedAtMs:before.updatedAtMs});
  assert.equal(settings.outputDir,dest);
  assert.equal(call('set_export_directory',{outputDir:'',expectedUpdatedAtMs:before.updatedAtMs}).code,'TASK_CONFLICT');
  assert.equal(cli('export-dir',id).outputDir,dest);
  const copy=cli('duplicate',id);
  assert.equal(cli('export-dir',copy.taskId).outputDir,dest);
  await withWeb(env,id,async ({url,post,get,address})=>{
    assert.equal((await get('')).outputDir,dest);
    for (const bad of ['relative',file,join(dir,'未连接'),true,'']) {
      assert.equal((await post('/export',{outputDir:bad})).status,400);
    }
    assert.equal((await post('/settings',{exportSettings:{ outputDir:file }},'PATCH')).status,400);
    assert.equal((await post('/export',{expectedUpdatedAtMs:before.updatedAtMs})).status,409);
    assert.equal((await fetch(url+'/exports/legacy-0/video.mp4')).status,200);
    assert.equal((await fetch(url+'/exports/missing/video.mp4')).ok,false);
    assert.equal((await fetch(address+'/api/reveal',{method:'POST',body:JSON.stringify({path:file})})).ok,false);
    const one=call('export_video',{outputDir:onceDir,wait:false,burnSubtitles:false});
    assert.equal(one.accepted,true);
    let state;
    do { await delay(60); state=await get('/export-status?jobId='+one.jobId); } while(state.status==='running');
    assert.equal(state.status,'succeeded',state.error);
    assert.equal(state.percent,100);
    assert.equal(dirname(state.result.outputVideoPath),onceDir);
    assert.equal(dirname(state.result.outputSrtPath),onceDir);
    assert.equal(state.result.burnedSubtitles,false);
    assert.equal(cli('export-status',id,'--job',one.jobId).result.jobId,one.jobId);
    const video=await fetch(url+'/exports/'+one.jobId+'/video.mp4',{headers:{Range:'bytes=0-15'}});
    assert.equal(video.status,206);
    assert.deepEqual(Buffer.from(await video.arrayBuffer()),readFileSync(state.result.outputVideoPath).subarray(0,16));
    assert.match(await (await fetch(url+'/exports/'+one.jobId+'/subtitles.srt')).text(),/知识诅咒/);
    const two=cli('export',id,'--no-subtitles','--expected',String(settings.taskUpdatedAtMs));
    assert.equal(dirname(two.outputVideoPath),dest);
    assert.equal(call('get_export_status',{jobId:one.jobId}).status,'succeeded');
    assert.equal(call('get_export_status',{taskId:copy.taskId,jobId:one.jobId}).error.includes('jobId'),true);
    rmSync(state.result.outputSrtPath);
    const history=call('list_exports');
    assert.deepEqual(history.exports.map(r=>r.exportId),[two.jobId,one.jobId,'legacy-0']);
    assert.equal(history.exports[1].srtAvailable,false);
    assert.equal(history.exports[1].videoAvailable,true);
    assert.deepEqual(await get('/exports'),history);
    assert.deepEqual(cli('list-exports',id),history);
    assert.equal((await get('')).task.updatedAtMs,settings.taskUpdatedAtMs);
    assert.equal(cli('export-dir',id,'--reset','--expected',String(settings.taskUpdatedAtMs)).outputDir,store.exportsDir);
    assert.equal((await get('')).task.exports.length,3);
    assert.equal(readdirSync(dest).length,2);
  });
});

test('web, MCP and CLI see the same progress, only cancel the requested job and preserve prior exports', {timeout:40000},async t=>{
  const {env,cli,id,store,dir}=setup(t);
  const invoke=mcpClient(env);
  const dest=realpathSync(mkdtempSync(join(dir,'取消导出 ')));
  const blocks=Array.from({length:120},()=>({text:'知识诅咒'}));
  const { taskId, taskUpdatedAtMs }=cli('edit',id,'--json',JSON.stringify({blocks}));
  const call=(name,args={})=>JSON.parse(invoke('tools/call',{name,arguments:{taskId,...args}}).content[0].text);
  const initial=store.getTask(taskId);
  store.recordExport(initial,{outputVideoPath:join(dest,'旧成片.mp4'),exportedAtMs:100});
  writeFileSync(join(dest,'旧成片.mp4'),'keep');
  const one=cli('export',taskId,'--async','--output-dir',dest,'--no-subtitles');
  await withWeb(env,taskId,async ({url,post,get,address})=>{
    try {
      assert.equal((await get('')).activeJob.jobId,one.jobId);
      const info=await (await fetch(address+'/api/info')).json();
      assert.equal(info.activeJobs[taskId].source,'cli');
      assert.equal((await post('/export',{})).status,409);
      assert.equal((await post('/cancel-export',{})).status,400);
      assert.equal(call('export_video',{wait:false}).jobId,one.jobId);
      const progress=call('get_export_status');
      assert.equal(progress.status,'running');
      assert.ok(progress.percent>=0 && progress.percent<100);
      const response=await post('/cancel-export',{jobId:one.jobId});
      assert.equal((await response.json()).status,'cancelled');
      assert.equal(cli('export-status',taskId).status,'cancelled');
      assert.equal((await get('')).lastExportError.cancelled,true);
      assert.deepEqual(readdirSync(dest),['旧成片.mp4']);
      const sse=await fetch(address+'/api/events');
      const reader=sse.body.getReader();
      try {
        const two=call('export_video',{wait:false,burnSubtitles:false,outputDir:dest});
        assert.notEqual(two.jobId,one.jobId);
        let events='';
        while(!events.includes(two.jobId)) {
          const part=await reader.read();
          assert.equal(part.done,false);
          events+=Buffer.from(part.value).toString();
        }
        assert.match(events,/event: job_progress/);
        assert.equal((await (await post('/cancel-export',{jobId:one.jobId})).json()).status,'cancelled');
        assert.equal((await get('/export-status')).jobId,two.jobId);
        assert.equal((await get('')).activeJob.source,'mcp');
        assert.equal(cli('cancel-export',taskId,'--job',two.jobId).status,'cancelled');
        while(!events.includes('event: job_error')) events+=Buffer.from((await reader.read()).value).toString();
        assert.match(events,/"cancelled":true/);
      } finally { await reader.cancel(); }
      const three=await (await post('/export',{expectedUpdatedAtMs:taskUpdatedAtMs,outputDir:dest})).json();
      assert.equal(three.source,'web');
      assert.equal(cli('export-status',taskId,'--job',three.jobId).status,'running');
      const saved=await (await post('/settings',{expectedUpdatedAtMs:taskUpdatedAtMs,name:'导出时仍能编辑'},'PATCH')).json();
      assert.equal(saved.activeJob.sourceUpdatedAtMs,taskUpdatedAtMs);
      assert.equal((await fetch(url,{method:'DELETE'})).ok,false);
      assert.equal(call('cancel_export',{jobId:three.jobId}).status,'cancelled');
      assert.equal(call('get_export_status',{jobId:one.jobId}).status,'cancelled');
      assert.equal(call('list_exports').exportCount,1);
      assert.equal(store.getTask(taskId).name,'导出时仍能编辑');
      assert.deepEqual(readdirSync(dest),['旧成片.mp4']);
      assert.equal(readFileSync(join(dest,'旧成片.mp4'),'utf8'),'keep');
    } finally {
      const current=await get('/export-status');
      if (current.status==='running') await post('/cancel-export',{jobId:current.jobId});
    }
  });
});

test('export survives a web restart, reports failure and does not redirect a missing output directory', {timeout:30000},async t=>{
  const {env,cli,id,dir,store}=setup(t);
  const dest=realpathSync(mkdtempSync(join(dir,'外接盘 ')));
  const { taskUpdatedAtMs }=cli('export-dir',id,'--output-dir',dest,'--expected',String(store.getTask(id).updatedAtMs));
  let first;
  await withWeb(env,id,async ({post})=>{
    first=await (await post('/export',{expectedUpdatedAtMs:taskUpdatedAtMs,subtitleSettings:{enabled:false}})).json();
    assert.ok(first.accepted);
  });
  await withWeb(env,id,async ({get,post})=>{
    let state;
    do { await delay(50); state=await get('/export-status?jobId='+first.jobId); } while (state.status==='running');
    assert.equal(state.status,'succeeded',state.error);
    assert.equal((await get('/exports')).exports[0].jobId,first.jobId);
    const bad=cli('export',id,'--async','--bgm',join(dir,'没有这首歌.wav'));
    do { await delay(50); state=await get('/export-status?jobId='+bad.jobId); } while (state.status==='running');
    assert.equal(state.status,'failed');
    assert.match(state.error,/背景音乐/);
    assert.equal((await get('')).lastExportError.jobId,bad.jobId);
    assert.equal(readdirSync(dest).length,2);
    rmSync(dest,{recursive:true});
    assert.equal((await post('/export',{})).status,400);
    assert.deepEqual(readdirSync(store.exportsDir),[]);
    assert.equal((await get('/exports')).exports[0].videoAvailable,false);
    const response=await post('/settings',{expectedUpdatedAtMs:taskUpdatedAtMs,exportSettings:{outputDir:''}},'PATCH');
    assert.equal((await response.json()).outputDir,store.exportsDir);
    const result=JSON.parse(mcpClient(env)('tools/call',{name:'export_video',arguments:{taskId:id,burnSubtitles:false}}).content[0].text);
    assert.equal(result.status,'succeeded');
    assert.equal(result.source,'mcp');
    assert.equal(dirname(result.outputVideoPath),realpathSync(store.exportsDir));
    assert.equal((await get('/exports')).exportCount,2);
    assert.equal(cli('export-status',id,'--job',bad.jobId).status,'failed');
  });
});

test('real multi-batch rendering with external short voice, music, portable hard subtitles and SRT', { timeout:120000 },async t=>{
  const {dir,cli,id,store} = setup(t);
  const toneFile=join(dir,'音乐 样本.wav'); tone(toneFile);
  const blocks=Array.from({length:8},(_,i)=>({text:i%2?'知识诅咒':'你好世界'}));
  const copy=cli('edit',id,'--json',JSON.stringify({blocks}));
  const task=store.getTask(copy.taskId);
  const changes=[];
  const exp=await exportTaskToMp4({task,exportsDir:store.exportsDir,
    onProgress:p=>changes.push(p),overrides:{
    exportSettings:{bgmPath:toneFile,bgmVolumeDb:-24,replaceAudioPath:toneFile,colorPreset:'clean_bright'},
    subtitleSettings:{style:'soft_pill',enabled:['darwin','win32'].includes(process.platform)},
  }});
  const percents=changes.map(p=>p.percent);
  assert.ok(percents.every(p=>p>=0 && p<100));
  assert.deepEqual(percents,[...percents].sort((a,b)=>a-b));
  assert.equal(changes.at(-1).stage,'checking');
  assert.ok(changes.some(p=>p.stage==='cutting' && p.percent>0));
  assert.equal(exp.audioCodec,'aac');
  assert.equal(exp.audioChannels,2);
  if (process.platform === 'win32') assert.match(exp.notes.join(' '),/windows-gdi/);
  assert.equal(exp.segmentCount,8);
  assert.equal(exp.subtitleCount,8);
  assert.ok(Math.abs(exp.durationMs-copy.summary.outputDurationMs)<60);
  assert.match(readFileSync(exp.outputSrtPath,'utf8'),/你好世界/);
  const info=JSON.parse(execFileSync(getFfprobeBin(),['-v','error','-show_streams','-of','json',exp.outputVideoPath]));
  assert.equal(info.streams.find(s=>s.codec_type==='video').codec_name,'h264');
  assert.equal(info.streams.find(s=>s.codec_type==='audio').codec_name,'aac');
  assert.equal(exp.burnedSubtitles,['darwin','win32'].includes(process.platform));
  assert.equal(readdirSync(store.exportsDir).length,2);
  const controller=new AbortController();
  await assert.rejects(exportTaskToMp4({task,exportsDir:store.exportsDir,signal:controller.signal,
    onProgress:()=>controller.abort()}));
  assert.equal(readdirSync(store.exportsDir).length,2);
});

test('HTTP range, hot edits, version checks, no partial export, undo and subtitle downloads', { timeout:40000 },async t=>{
  const {env,id,file} = setup(t);
  const server = spawn(process.execPath,['server.mjs','--port','0','--no-open'],{env,cwd:root,stdio:'pipe'});
  try {
    const address=await new Promise((resolve,reject)=>{
      server.once('exit',()=>reject(new Error('服务启动失败')));
      server.stdout.on('data',data=>{const match=String(data).match(/http:\/\/127\.0\.0\.1:\d+/);if(match) resolve(match[0]);});
    });
    const url=address+'/api/tasks/'+id;
    const post=(route,data)=>fetch(url+route,{method:'POST',body:JSON.stringify(data),headers:{'Content-Type':'application/json'}});
    const response=await fetch(url+'/media',{headers:{Range:'bytes=-128'}});
    assert.equal(response.status,206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),readFileSync(file).subarray(-128));
    assert.equal((await fetch(url+'/media',{headers:{Range:'bytes=8-1'}})).status,416);
    const before=await (await fetch(url)).json();
    assert.equal(before.plan.summary.outputDurationMs,4000);
    const edit={fullText:'你好世界\n未匹配',allowPartial:true,expectedUpdatedAtMs:before.task.updatedAtMs};
    const partial=await (await post('/cut-draft',edit)).json();
    assert.equal(partial.unmatchedCount,1);
    assert.equal((await post('/cut-draft',edit)).status,409);
    assert.equal((await post('/export',{})).status,400);
    const back=await (await post('/undo',{expectedUpdatedAtMs:partial.task.updatedAtMs})).json();
    assert.equal(back.task.cutDraft,null);
    assert.match(await (await fetch(url+'/download/source.srt')).text(),/知识诅咒/);
    const safe=await fetch(url,{method:'DELETE',headers:{Origin:'https://example.org'}});
    assert.equal(safe.status,403);
  } finally {server.kill();await once(server,'exit');}
});


test('untranscribed silent product footage keeps the full frame count and supports music only',async t=>{
  const {dir,store} = fixture(t);
  const file=join(dir,'静音方屏.mp4'),music=join(dir,'配乐.wav');
  run('-f','lavfi','-i','color=blue:s=360x360:d=2:r=25','-c:v','libx264',file);
  tone(music);
  const task=store.importMedia(file);
  assert.equal(task.media.hasAudio,false);
  assert.equal(task.subtitleSettings.maxChars,16);
  const settings={task,exportsDir:store.exportsDir,overrides:{exportSettings:{bgmPath:music}}};
  const video=await exportTaskToMp4(settings);
  assert.equal(video.outputSrtPath,null);
  assert.equal(video.audioChannels,2);
  assert.ok(Math.abs(video.durationMs-2000)<50);
  await assert.rejects(exportTaskToMp4({...settings,overrides:{exportSettings:{bgmPath:music+'.missing'}}}),/背景音乐/);
});

test('old transcripts remain editable and missing providers cannot start a job',async t=>{
  const {env,id,store,cli}=setup(t);
  const old=store.saveTask({...store.getTask(id),providerId:'legacy'});
  const before=readFileSync(store.taskPath(id));
  const reused=cli('smart-start','--task',id,'--full');
  assert.equal(reused.recognition[0].cached,true);
  assert.equal(reused.taskId,id);
  assert.equal(cli('transcript',id).sentences.length,1);
  assert.throws(()=>cli('transcribe',id,'--provider','remote','--force'),/仅支持 local 或 doubao/);
  assert.deepEqual(readFileSync(store.taskPath(id)),before);
  await withWeb(env,id,async ({address,post})=>{
    const status=await fetch(address+'/api/status').then(r=>r.json());
    assert.equal(status.asr.defaultProviderId,'local');
    assert.deepEqual(status.asr.providers.map(p=>p.id),['local','doubao']);
    assert.equal((await post('/transcribe',{providerId:'doubao',full:true,expectedUpdatedAtMs:old.updatedAtMs})).status,400);
    const denied=await fetch(address+'/api/tasks/'+id+'/transcribe',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({providerId:'doubao',full:true,allowUpload:true,expectedUpdatedAtMs:old.updatedAtMs})});
    assert.equal(denied.status,403);
    assert.equal((await post('/transcribe',{providerId:'remote',full:true,expectedUpdatedAtMs:old.updatedAtMs})).status,400);
    assert.deepEqual(readFileSync(store.taskPath(id)),before);
  });
});

test('full source retains variable frame timing and original AAC packets with audio processing off', async t=>{
  const {dir,store}=fixture(t);
  const file=join(dir,'phone-vfr.mp4');
  run('-f','lavfi','-i','testsrc2=s=240x360:rate=30:duration=3',
    '-itsoffset','0.050','-f','lavfi','-i','sine=frequency=512:sample_rate=48000:duration=2.9',
    '-vf','select=not(eq(mod(n\\,11)\\,5))','-fps_mode:v','passthrough',
    '-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',file);
  const task=store.importMedia(file);
  task.transcript={durationMs:task.media.durationMs,
    words:[{id:'a',text:'试拍',beginMs:320,endMs:1580}],
    sentences:[{id:'s',text:'试拍',wordIds:['a'],beginMs:320,endMs:1580}]};
  task.exportSettings.audioEnhance='off';
  task.subtitleSettings.enabled=['darwin','win32'].includes(process.platform);
  const result=await exportTaskToMp4({task,exportsDir:store.exportsDir});
  const packets=(input,stream)=>JSON.parse(execFileSync(getFfprobeBin(),[
    '-v','error','-select_streams',stream,'-show_packets','-show_entries','packet=pts_time,data_hash',
    '-show_data_hash','sha256','-of','json',input,
  ])).packets;
  const stamps=p=>packets(p,'v:0').map(x=>x.pts_time).sort();
  const samples=p=>packets(p,'a:0').map(x=>[x.pts_time,x.data_hash]);
  assert.equal(result.originalAudioCopied,true);
  assert.equal(result.subtitleCount,1);
  assert.deepEqual(stamps(result.outputVideoPath),stamps(file));
  assert.deepEqual(samples(result.outputVideoPath),samples(file));
  task.exportSettings.audioEnhance='standard';
  task.subtitleSettings.enabled=false;
  const enhanced=await exportTaskToMp4({task,exportsDir:store.exportsDir});
  assert.equal(enhanced.originalAudioCopied,false);
  assert.notDeepEqual(samples(enhanced.outputVideoPath),samples(file));
});

test('agent loudness reference informs CLI and MCP without changing imports, tasks or defaults', async t => {
  const {dir,env,cli,id,store,file}=setup(t);
  const invoke=mcpClient(env);
  const call=name=>JSON.parse(invoke('tools/call',{name,arguments:{taskId:id}}).content[0].text);
  const pref=join(dir,'agent-voice.json');
  const before=readFileSync(store.taskPath(id));
  assert.equal(cli('outline',id).agentTargetLufs,undefined);
  writeFileSync(pref,JSON.stringify({targetLufs:-13.5,audioGainDb:9,audioEnhance:'deep'}));
  for (const report of [cli('outline',id),cli('audio-check',id),call('get_outline'),call('inspect_audio')]) {
    assert.equal(report.agentTargetLufs,-13.5);
    assert.ok(!JSON.stringify(report).includes('deep'));
  }
  assert.deepEqual(readFileSync(store.taskPath(id)),before);
  assert.equal(store.audioDefaults(),null);
  await withWeb(env,id,async ({address})=>{
    const res=await fetch(address+'/api/tasks/import-path',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({mediaPath:file})});
    assert.ok(res.ok);
    const imported=await res.json();
    assert.equal(imported.audioDefaults,null);
    const settings=imported.task.exportSettings;
    assert.equal(settings.audioEnhance,'off');
    assert.equal(settings.audioLoudness,'off');
    assert.equal(settings.audioGainDb,0);
  });
  const task=store.getTask(id);
  assert.equal(store.agentTargetLufs({...task,media:{hasAudio:false}}),undefined);
  assert.equal(store.agentTargetLufs({...task,exportSettings:{replaceAudioPath:file}}),undefined);
  for (const invalid of ['{','{"targetLufs":"-14"}','{"targetLufs":16}','{"targetLufs":-90}']) {
    writeFileSync(pref,invalid);
    assert.equal(store.agentTargetLufs(task),undefined);
  }
});

test('voice settings cross the web, CLI and MCP without mixing user defaults with task edits',async t=>{
  const {env,cli,id,store,file}=setup(t);
  const invoke=mcpClient(env);
  const call=(name,args)=>JSON.parse(invoke('tools/call',{name,arguments:args}).content[0].text);
  const tools=invoke('tools/list').tools;
  assert.ok(tools.some(tool=>tool.name==='inspect_audio'));
  const fields=tools.find(tool=>tool.name==='apply_edit').inputSchema.properties;
  assert.ok(fields.audioSettings.properties.audioLoudness && fields.blockAudio.items.properties.settings);
  const first=cli('edit',id,'--json',JSON.stringify({blocks:[{id:'a',text:'你好世界'},{id:'b',text:'知识诅咒'}]}));
  await withWeb(env,first.taskId,async({address,get,post})=>{
    const prefs={audioEnhance:'off',audioLoudness:'lufs14',audioGainDb:0};
    const set=settings=>fetch(address+'/api/audio-defaults',{method:'PUT',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({settings})}).then(res=>res.json());
    assert.deepEqual((await set({...prefs,bgmPath:'omit',replaceAudioPath:'omit'})).audioDefaults,prefs);
    const next=cli('import',file).task;
    assert.equal(store.getTask(next.id).exportSettings.audioLoudness,'lufs14');
    assert.equal(store.getTask(next.id).exportSettings.bgmPath,'');
    const before=await get('');
    assert.equal(before.task.exportSettings.audioLoudness,'off');
    assert.deepEqual(before.audioDefaults,prefs);
    const web={expectedUpdatedAtMs:first.taskUpdatedAtMs,blockAudio:[{id:'b',settings:{audioGainDb:3}}]};
    const saved=await (await post('/settings',web,'PATCH')).json();
    assert.equal(saved.task.cutDraft.blocks[1].audio.audioGainDb,3);
    assert.equal((await post('/settings',web,'PATCH')).status,409);
    const scan=call('inspect_audio',{taskId:first.taskId});
    assert.equal(scan.blocks.length,2);
    const args={taskId:first.taskId,expectedUpdatedAtMs:scan.taskUpdatedAtMs,audioSettings:{audioLoudness:'lufs14'},
      blockAudio:[{id:'a',settings:{audioEnhance:'standard'}}]};
    const preview=call('validate_edit',args);
    assert.equal(preview.blocks[0].audio.audioEnhance,'standard');
    const copy=call('apply_edit',args);
    const draft=cli('draft',copy.taskId);
    assert.equal(draft.blocks[1].audio.audioGainDb,3);
    assert.equal(draft.audioSettings.audioLoudness,'lufs14');
    assert.ok(!store.getTask(first.taskId).cutDraft.blocks[0].audio);
    const reset=await (await post('/settings',{expectedUpdatedAtMs:scan.taskUpdatedAtMs,resetAudio:true},'PATCH')).json();
    assert.ok(!reset.task.cutDraft.blocks[1].audio);
    const undo=await (await post('/undo',{expectedUpdatedAtMs:reset.task.updatedAtMs})).json();
    assert.equal(undo.task.cutDraft.blocks[1].audio.audioGainDb,3);
    await set(null);
    assert.equal(store.audioDefaults(),null);
    assert.equal(store.getTask(next.id).exportSettings.audioLoudness,'lufs14');
  });
});

test('web reports the local default and rejects ambiguous whole-file requests', async t => {
  const {env,id,store} = setup(t);
  const task = store.getTask(id);
  store.saveTask({...task,media:{...task.media,durationMs:7200000}});
  await withWeb(env,id,async ({address,post})=>{
    const info = () => fetch(address+'/api/info').then(r=>r.json());
    assert.equal((await info()).agentAsr.onDevice,true);
    assert.equal((await fetch(address+'/api/status').then(r=>r.json())).agentAsr.onDevice,true);
    const before = readFileSync(store.taskPath(id));
    for (const input of [{providerId:'local'},{providerId:'local',full:true,startMs:1000,endMs:2000}]) {
      assert.equal((await post('/transcribe',input)).status,400);
    }
    assert.deepEqual((await info()).activeJobs,{});
    assert.deepEqual(readFileSync(store.taskPath(id)),before);
  });
});

test('the browser shows saved consent and changing it requires an explicit same-origin action',async t=>{
  const {env,id,dir,cli}=setup(t);
  const {configHome,recordConsent}=await import('../providers/asr/preferences.mjs');
  const {mkdirSync}=await import('node:fs');
  const home=configHome(dir);
  mkdirSync(home,{recursive:true});
  const cfg={created:true,principal:'d'.repeat(64),bucket:'lite-asr-'+'b'.repeat(20)};
  writeFileSync(join(home,'workspace.json'),JSON.stringify(cfg));
  recordConsent(dir,cfg);
  await withWeb(env,id,async ({address})=>{
    const policy=async()=> (await (await fetch(address+'/api/info')).json()).agentAsr;
    const send=(origin,payload)=>fetch(address+'/api/doubao/default',{method:'POST',
      headers:{'Content-Type':'application/json',Origin:origin},body:JSON.stringify(payload)});
    const local={providerId:'local',allowUpload:false};
    assert.equal((await policy()).defaultProviderId,'doubao');
    assert.equal((await send('https://example.org',local)).status,403);
    assert.equal((await send(address,{providerId:'doubao'})).status,400);
    assert.equal((await policy()).defaultProviderId,'doubao');
    assert.equal((await send(address,local)).status,200);
    assert.equal((await policy()).defaultProviderId,'local');
    assert.equal(cli('asr-policy').onDevice,true);
    assert.equal(JSON.parse(readFileSync(join(home,'workspace.json'),'utf8')).created,true);
  });
});
