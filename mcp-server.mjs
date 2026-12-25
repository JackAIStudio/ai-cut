#!/usr/bin/env node
/**
 * MCP (Model Context Protocol) stdio JSON-RPC 2.0 Server
 * for AI Cut. Works with Antigravity, ChatGPT / Codex, Claude Code, Cursor.
 */
import path from 'node:path';
import { inspectVoice } from './core/voice-track.mjs';
import { outline, brief } from './core/shortcuts.mjs';
import { startSmartCut, finishSmartCut } from './core/smart-cut.mjs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { APP_NAME, APP_VERSION, getDataDir } from './core/config.mjs';
import { currentPolicy, readTranscript, transcribeSource } from './core/agent-asr.mjs';
import { TaskStore } from './core/task-store.mjs';
import { getEffectiveTranscript, resolveCutBlocks } from './core/transcript.mjs';
import { getDraft, applyEdit } from './core/edit.mjs';
import { agentExportOptions, ExportJobs } from './core/export-jobs.mjs';
import { setExportDirectory } from './core/export-files.mjs';
import { extractVideoFrames } from './core/frames.mjs';
import {createVolc} from './providers/asr/volc.mjs';
import { createAsrRegistry } from './providers/asr/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = getDataDir(__dirname);
const store = new TaskStore(DATA_DIR);
const jobs = new ExportJobs(store);
const asr = createAsrRegistry(DATA_DIR);

const rangeFields = {
  startMs: { type: 'integer', minimum: 0, description: '原片起点毫秒，与 endMs 成对传入。' },
  endMs: { type: 'integer', minimum: 1, description: '原片终点毫秒，不含终点。' },
  includeWords: { type: 'boolean', default: false },
};
const speechOptions = {
  providerId:{type:'string',enum:['local','doubao'],description:'省略时使用工作台已保存的默认方式。明确要求本机或不上传时传 local。'},
  allowUpload:{type:'boolean',description:'省略时尊重工作台已保存的授权。true 需有本次上传音频和计费授权，false 禁止上传。'}
};
const TOOLS = [
  {
    name: 'get_asr_policy', description: '读取当前默认转写方式、保存的上传授权和按范围转写规则。',
    inputSchema: { type: 'object', properties: {} },
  },
  {name:'get_doubao_quota',description:'按要求检查个人豆包语音时长包和账户可用状态，不显示密钥、账号、具体金额，不充值。',inputSchema:{type:'object',properties:{},additionalProperties:false}},
  {
    name: 'get_status',
    description: '获取 AI Cut 服务状态、本机识别配置与最近任务列表',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_tasks',
    description: '列出全部本地剪辑任务元数据（不读取逐字稿正文）',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'import_media',
    description: '导入本机视频文件创建新剪辑任务（零拷贝）',
    inputSchema: {
      type: 'object',
      properties: {
        mediaPath: { type: 'string', description: '本地视频文件绝对路径' },
        name: { type: 'string', description: '可选任务名' },
      },
      required: ['mediaPath'],
    },
  },
  {
    name: 'transcribe_task',
    description: '优先复用已有稿。缺稿按工作台偏好转写。局部任务传原片起止毫秒，只识别该段。超过 10 分钟的整条识别需 full。',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        taskId: { type: 'string', description: '任务 ID，与 mediaPath 二选一。' },
        mediaPath: { type: 'string', description: '独立录音或视频的绝对路径，直接读文件不建任务。需起止时间或 full。' },
        ...rangeFields,
        ...speechOptions,
        cacheOnly: { type:'boolean',description:'仅已有稿或缓存，不进行新识别或网络请求。' },
        full: { type: 'boolean', description: '仅用于明确需要整条的任务，不能和时间范围混用。' },
        saveRangeCopy: { type: 'boolean', description: '缺稿的视频任务需要按字编辑时才另存局部副本，保留范围外原片。' },
        force: { type: 'boolean', description: '明确要求重新识别时才跳过缓存。' },
      },
    },
  },
  {
    name: 'get_transcript',
    description: '只读已有稿，支持按原片时间或关键词筛选，不发起识别。句序仍为原稿序号，仅对目标句传 includeWords 取字词编号。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' }, ...rangeFields, query: { type: 'string' },
        fromSentence: { type: 'integer', default: 1 },
        limit: { type: 'integer', default: 200 },
        view: { type: 'string', enum: ['corrected', 'raw'] },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'get_draft',
    description: '读取任务当前的剪辑稿（包含用户已手动选好的片段）、停顿设置与成片字幕预览',
    inputSchema: {
      type: 'object',
      properties: { taskId: { type: 'string' } },
      required: ['taskId'],
    },
  },
  {
    name: 'duplicate_task',
    description: '显式复制一个任务为新副本，保留原任务不动',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        name: { type: 'string', description: '可选的新副本名称' },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'get_frames',
    description: '按毫秒时间戳抽取视频画面 JPG 帧，供 AI 查看屏幕上文字、表情或产品细节',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        atMs: { type: 'array', items: { type: 'number' } },
      },
      required: ['taskId', 'atMs'],
    },
  },
  {
    name: 'save_transcript_corrections',
    description: '按 wordId 校正错别字或将孤立思考语气词收空（text 传空串）。默认新建副本写回。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        target: { type: 'string', enum: ['copy', 'current'], default: 'copy' },
        copyName: { type: 'string' },
        expectedUpdatedAtMs: { type: 'number' },
        corrections: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              wordId: { type: 'string' },
              text: { type: 'string' },
              punctuation: { type: 'string' },
              reason: { type: 'string' },
            },
            required: ['wordId', 'text'],
          },
        },
      },
      required: ['taskId', 'corrections'],
    },
  },
  {
    name: 'validate_cut_draft',
    description: '校验剪辑稿片段是否 100% 精确匹配当前逐字稿真实字词边界',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        blocks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', description: '已有片段请保留 id 以继承人工选择' },
              text: { type: 'string' },
              fromWordId: { type: 'string' },
              toWordId: { type: 'string' },
              occurrence: { type: 'integer' },
              pauseSplitPolicy: { type: 'string', enum: ['inherit', 'preserve'] },
            },
          },
        },
      },
      required: ['taskId', 'blocks'],
    },
  },
  {
    name: 'save_cut_draft',
    description: '校验并保存剪辑稿（删重录/口误/重排顺序），浏览器工作台自动刷新并可无缝连播审片。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        target: { type: 'string', enum: ['copy', 'current'], default: 'copy' },
        copyName: { type: 'string' },
        expectedUpdatedAtMs: { type: 'number' },
        blocks: { type: 'array', items: { type: 'object' } },
      },
      required: ['taskId', 'blocks'],
    },
  },
  {
    name: 'save_cut_subtitles',
    description: '按片段自定义字幕断行（纯文本行数组，自动锚定字词时间戳）或修改单行字数上限。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        target: { type: 'string', enum: ['copy', 'current'], default: 'copy' },
        copyName: { type: 'string' },
        expectedUpdatedAtMs: { type: 'number' },
        maxChars: { type: 'integer' },
        blocks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              blockId: { type: 'string', description: '剪辑片段 id 或原片 full_source' },
              reset: { type: 'boolean' },
              lines: { type: 'array', items: { type: 'string' } },
            },
            required: ['blockId'],
          },
        },
      },
      required: ['taskId'],
    },
  },
  {
    name: 'export_video',
    description: '导出 MP4，有字幕时附带 SRT。长视频建议传 wait=false，使用返回的 jobId 查询。默认等待并返回成片信息。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string' },
        expectedUpdatedAtMs: { type: 'number' },
        outputDir: { type: 'string', description: '仅本次使用的已有本机文件夹绝对路径。省略时沿用任务目录。' },
        wait: { type: 'boolean', default: true },
        maxChars: { type: 'integer', minimum: 6, maximum: 26 },
        bgmVolumeDb: { type: 'number' },
        audioEnhance: { type: 'string', enum: ['off', 'standard', 'deep'], description: '人声降噪（默认 off 关闭）' },
        audioLoudness: { type: 'string', enum: ['off', 'lufs14', 'lufs12'], description: '自动拉齐响度，处理原录音及其中的环境声。未配置时关闭，片段单独设置优先。' },
        audioGainDb: { type: 'number', minimum: -12, maximum: 18, description: '整体音量增减分贝（-12 至 +18 dB）' },
        colorPreset: { type: 'string', enum: ['none', 'clean_bright', 'warm_natural', 'vivid_product'] },
        subtitleStyle: { type: 'string', enum: ['clean_outline', 'soft_pill', 'dark_ink'] },
        burnSubtitles: { type: 'boolean' },
        bgmPath: { type: 'string' },
        replaceAudioPath: { type: 'string' },
        resolution: { type: 'string', enum: ['source', '1080p'] },
      },
      required: ['taskId'],
    },
  },
];

const schema = name => TOOLS.find(t => t.name === name).inputSchema.properties;
schema('save_cut_draft').blocks = schema('validate_cut_draft').blocks;
const { taskId, corrections, expectedUpdatedAtMs, target, copyName } = schema('save_transcript_corrections');
const { maxChars, blocks: captionBlocks } = schema('save_cut_subtitles');
const voiceProperties = Object.fromEntries(['audioEnhance','audioLoudness','audioGainDb'].map(k=>[k,schema('export_video')[k]]));
const voiceSchema = { type:'object', additionalProperties:false, properties:voiceProperties };
schema('save_cut_draft').blocks.items.properties.audio = { ...voiceSchema, description:'该段独立设置。未指定项跟随全稿，音量是相对微调。' };
const editFields = { taskId, expectedUpdatedAtMs, corrections,
  audioSettings: { ...voiceSchema, description:'按用户要求或已设的助手响度参考调整口播。保留手调，降噪须明确要求。' },
  blockAudio: { type:'array', description:'按已有片段 id 微调。只传修改项，settings 为 null 恢复全稿。',items:{
    type:'object', required:['id','settings'],properties:{id:{type:'string'},settings:{anyOf:[
      {type:'null'}, { ...voiceSchema, properties:Object.fromEntries(Object.entries(voiceProperties).map(([k,v])=>
        [k,{anyOf:[v,{type:'null'}]}])) },
    ]}},
  }},
  compact: { type:'boolean', description:'只返回连读、简要统计和试听点。' },
  keep: {type:'array',minItems:1,description:'按句序保留。须同时传 expectedUpdatedAtMs，不能与 blocks 混用。',
    items:{anyOf:[{type:'integer',minimum:1},{type:'array',minItems:2,maxItems:2,items:{type:'integer',minimum:1}}]}},
   blocks: schema('save_cut_draft').blocks,
  subtitles: { type: 'object', properties: { maxChars, blocks: captionBlocks } } };
const jobId = { type: 'string', description: '本次导出编号，由 export_video 或 get_export_status 返回。' };
TOOLS.push(
  { name:'start_smart_cut',description:'开始智能剪辑、开始自动剪辑、智能成片。指定一组本机口播文件或一个任务 ID，缺稿按工作台偏好转写。先据返回句序语义选段，再用 validate_edit。局部查改请用 get_transcript。',
    inputSchema:{type:'object',additionalProperties:false,properties:{
      mediaPaths:{type:'array',items:{type:'string'},minItems:1}, taskId,...speechOptions,
      offline:{type:'boolean',description:'只用已有整稿或本机缓存，不重新识别。'},
      full:{type:'boolean',description:'明确需要整批首剪，超过 10 分钟时必传。'},
    }} },
  { name:'finish_smart_cut',description:'智能成片。用已核对的选段和源版本建一个副本，同步导出并核实带字幕 MP4、SRT。先看、只剪或不导出时用 apply_edit。',
    inputSchema:{type:'object',additionalProperties:false,properties:{...editFields,copyName,outputDir:{type:'string'}},
      required:['taskId','expectedUpdatedAtMs']} },
  {name:'get_outline',description:'按句序读取原话和时间。受托剪口播时，若有 agentTargetLufs，先用 inspect_audio 检查原声。',inputSchema:{type:'object',properties:{taskId,from:{type:'integer',minimum:1},limit:{type:'integer',minimum:1}},required:['taskId']}},
  {name:'inspect_audio',description:'只读测量原片各段录音的响度、峰值和低音量区间。agentTargetLufs 是成片响度参考，不能当作增益。疑似底噪仅提示复听。',inputSchema:{type:'object',properties:{taskId},required:['taskId']}},
  {name:'review_cut',description:'成片连读、时长、短剪点和字幕检查。',inputSchema:{type:'object',properties:{taskId},required:['taskId']}},
  { name: 'get_export_status', description: '查询指定导出的进度、目录和结果，未传 jobId 时查询本任务最近一次导出。没有新版本导出时用 list_exports 查历史。',
    inputSchema: { type: 'object', properties: { taskId, jobId }, required: ['taskId'] } },
  { name: 'cancel_export', description: '仅停止匹配任务和 jobId 的那一次导出，确认状态为 cancelled 后才算停止。保留既有成片。',
    inputSchema: { type: 'object', properties: { taskId, jobId }, required: ['taskId','jobId'] } },
  { name: 'list_exports', description: '读取任务导出目录、版本和历史成片，按时间倒序返回 MP4、SRT 路径和文件可用性。',
    inputSchema: { type: 'object', properties: { taskId }, required: ['taskId'] } },
  { name: 'set_export_directory', description: '仅在用户要求记住目录时修改当前任务的导出位置。传空串恢复默认目录。用 list_exports 获取版本。',
    inputSchema: { type: 'object', properties: { taskId, expectedUpdatedAtMs, outputDir: { type: 'string', description: '已有本机文件夹的绝对路径，空串恢复默认。' } }, required: ['taskId','outputDir','expectedUpdatedAtMs'] } },
  { name: 'validate_edit', description: '预检校正、剪辑和字幕组合，返回结果，不写入。',
    inputSchema: { type: 'object', properties: editFields, required: ['taskId'] } },
  { name: 'apply_edit', description: '一次应用已经校验的组合改动，默认生成一个新副本。继续写入须提供最新版本时间。',
    inputSchema: { type: 'object', properties: { ...editFields, target, copyName }, required: ['taskId'] } },
);

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'start_smart_cut': return startSmartCut(store,asr,args);
    case 'finish_smart_cut': {
      const {taskId,outputDir,...edit} = args;
      return finishSmartCut(store,taskId,edit,outputDir,'mcp');
    }
    case 'get_outline': {
      const task = store.getTask(args.taskId);
      return outline(task,args.from,args.limit,store.agentTargetLufs(task));
    }
    case 'inspect_audio': return inspectVoice(store,store.getTask(args.taskId));
    case 'review_cut': return brief(getDraft(store.getTask(args.taskId)));
    case 'get_status': {
      return { app: APP_NAME, version: APP_VERSION, dataDir: DATA_DIR, asr: await asr.listStatus(), recentTasks: store.listTasks().slice(0, 10) };
    }
    case 'list_tasks':
      return { agentAsr: currentPolicy(asr), tasks: store.listTasks() };
    case 'import_media': {
      const task = store.importMedia(args.mediaPath, args.name);
      return { ok: true, agentAsr: currentPolicy(asr), task: store.toMeta(task) };
    }
    case 'get_doubao_quota': return createVolc(DATA_DIR).quota();
    case 'get_asr_policy': return currentPolicy(asr);
    case 'transcribe_task': return transcribeSource(store, asr, args);
    case 'get_transcript': return readTranscript(store.getTask(args.taskId), args);
    case 'get_draft':
      return getDraft(store.getTask(args.taskId));
    case 'duplicate_task': {
      const copy = store.duplicateTask(args.taskId, args.name);
      return {
        ok: true,
        sourceTaskId: args.taskId,
        taskId: copy.id,
        taskName: copy.name,
        taskUpdatedAtMs: copy.updatedAtMs,
      };
    }
    case 'get_frames': {
      const task = store.getTask(args.taskId);
      const outDir = path.join(store.cacheDir, 'frames', task.id);
      const frames = extractVideoFrames({ mediaPath: task.media.path, timestampsMs: args.atMs || [], outDir });
      return { ok: true, taskId: task.id, frames };
    }
    case 'validate_cut_draft': {
      const task = store.getTask(args.taskId);
      return resolveCutBlocks(getEffectiveTranscript(task), args.blocks, task.cutDraft?.blocks);
    }
    case 'save_transcript_corrections':
    case 'save_cut_draft':
    case 'save_cut_subtitles':
    case 'validate_edit':
    case 'apply_edit': {
      const fields = name === 'save_transcript_corrections' ? { corrections: args.corrections }
        : name === 'save_cut_draft' ? { blocks: args.blocks }
        : name === 'save_cut_subtitles' ? { subtitles: args } : args;
      return applyEdit(store, args.taskId, {
        ...fields, target: args.target, copyName: args.copyName, expectedUpdatedAtMs: args.expectedUpdatedAtMs,
      }, name === 'validate_edit');
    }
    case 'export_video': return jobs.run(args.taskId, agentExportOptions(args), 'mcp');
    case 'get_export_status': return jobs.status(args.taskId, args.jobId);
    case 'cancel_export': return jobs.cancel(args.taskId, args.jobId);
    case 'list_exports': return jobs.list(args.taskId);
    case 'set_export_directory': return setExportDirectory(store, args.taskId, args);
    default:
      throw new Error(`未知工具：${name}`);
  }
}

process.stdout.on('error', (err) => {
  if (err.code === 'EPIPE') process.exit(0);
});

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const { id, method, params } = req;

  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'ai-cut', version: APP_VERSION },
        },
      });
      return;
    }
    if (method === 'notifications/initialized') return;
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const result = await handleToolCall(params?.name, params?.arguments || {});
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] },
      });
      return;
    }
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: err.message, code: err.code,
          taskId:err.taskId, jobId:err.jobId, recognition:err.recognition }) }] },
      });
    }
  }
});
