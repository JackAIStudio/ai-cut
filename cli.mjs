#!/usr/bin/env node
import fs from 'node:fs';
import { inspectVoice } from './core/voice-track.mjs';
import { outline, brief } from './core/shortcuts.mjs';
import { startSmartCut, finishSmartCut } from './core/smart-cut.mjs';
import { checkMachine } from './core/check.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { APP_NAME, APP_VERSION, getDataDir } from './core/config.mjs';
import { currentPolicy, readTranscript, transcribeSource } from './core/agent-asr.mjs';
import { TaskStore } from './core/task-store.mjs';
import { getEffectiveTranscript, resolveCutBlocks } from './core/transcript.mjs';
import { getDraft, applyEdit } from './core/edit.mjs';
import { fromManuscript } from './core/matcher.mjs';
import { agentExportOptions, ExportJobs } from './core/export-jobs.mjs';
import { setExportDirectory } from './core/export-files.mjs';
import { extractVideoFrames } from './core/frames.mjs';
import { createAsrRegistry } from './providers/asr/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = getDataDir(__dirname);
const store = new TaskStore(DATA_DIR);
const asr = createAsrRegistry(DATA_DIR);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      if (['transcribe','smart-start','smart-finish'].includes(positional[0]) && Object.hasOwn(flags, key))
        throw new Error('重复的转写参数 --' + key);
      if ((positional[0]==='smart-start' && ['full','offline'].includes(key)) || (['transcribe','smart-start'].includes(positional[0]) && ['allow-upload','offline'].includes(key))) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i += 1;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function readJsonArg(flags) {
  if (flags.file) return JSON.parse(fs.readFileSync(flags.file === '-' ? 0 : path.resolve(flags.file), 'utf8').replace(/^\uFEFF/, ''));
  if (flags.json) return JSON.parse(flags.json);
  throw new Error('请通过 --file <json路径> 或 --json <JSON字符串> 提供参数。');
}

function printJson(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || 'help';

  if (cmd === 'help' || flags.help) {
    console.log(`${APP_NAME} v${APP_VERSION} CLI (本机剪辑 · macOS / Windows)

常用命令：
  node cli.mjs smart-start <视频1> [视频2 ...] [--full] [--offline]   整条口播首剪，复用已有稿，按设置转写，--offline 只用已有稿和缓存
  smart-start / transcribe 默认沿用工作台选择。--provider local 仅本机。--provider doubao --allow-upload 仅用于已授权本次上传与费用
  node cli.mjs smart-start --task <taskId>                   指定已有任务
  node cli.mjs smart-finish <taskId> --file edit.json [--output-dir 绝对路径]  按核对后的选段建副本并同步交付带字幕 MP4 和 SRT
  node cli.mjs check [--provider local|doubao]             检查转写工具、视频编码和中文字幕，无需素材或登录
  node cli.mjs outline <taskId> [--from 1] [--limit 200]   按句序精简列出原话和时间
  node cli.mjs audio-check <taskId>                       本机测量各段原声，读取助手响度参考，不改任务
  node cli.mjs review <taskId>                             连读、时长、短剪点及字幕检查
  组合剪辑可用 keep 选择句序，如 [3,[5,8],4]，需 expectedUpdatedAtMs。validate-edit 和 edit 支持 --compact。
  node cli.mjs status                                      查看转写配置与最近任务
  node cli.mjs list                                        列出全部本地剪辑任务
  node cli.mjs import <videoPath> [--name 名称]             导入本地视频（零拷贝）
  node cli.mjs asr-policy                                 查看助手的默认识别方式和长素材范围规则，不联网
  node cli.mjs transcribe <taskId> [--full] [--offline] [--provider local|doubao] 沿用工作台方式，长素材整条识别需 --full
  node cli.mjs transcribe <taskId> --start-ms 12000 --end-ms 24000 [--with-words] [--save-range-copy]
                                                           先复用已有稿，缺稿仅识别该段。默认不改任务，可另存局部剪辑副本
  node cli.mjs transcribe --media <录音路径> --start-ms 12000 --end-ms 24000   只读文件，不建任务
  node cli.mjs transcript <taskId> [--with-words] [--from 1] [--limit 200]
                                                           只读已有稿，支持 --find 关键词 或 --start-ms 毫秒 --end-ms 毫秒
  node cli.mjs draft <taskId>                              读取当前剪辑稿、片段范围与成片字幕预览
  node cli.mjs duplicate <taskId> [--name 副本名]           显式创建任务副本（保留原任务不动）
  node cli.mjs frames <taskId> --at 1000,5000              按毫秒抽帧供多模态 AI 核对画面
  node cli.mjs correct <taskId> --file fixes.json [--target copy|current]
                                                           写入逐字稿纠错（默认新建副本）
  node cli.mjs validate-cut <taskId> --file cut.json       校验剪辑稿是否 100% 精确锚定原字
  node cli.mjs cut <taskId> --file cut.json [--target copy|current]
                                                           写入剪辑稿（默认新建副本）
  node cli.mjs subtitles <taskId> --file subs.json [--target copy|current]
                                                           写入自定义字幕断行或调整每行字数
  node cli.mjs validate-edit <taskId> --file edit.json     预检校正、剪辑、断行组合，不写入
  node cli.mjs edit <taskId> --file edit.json              全部通过后一次写入一个新副本
  node cli.mjs export <taskId> [--output-dir 绝对路径] [--async] [--audio off|standard|deep] [--loudness off|lufs14|lufs12] [--gain -12..18] [--color none|clean_bright|warm_natural|vivid_product] [--style clean_outline|soft_pill|dark_ink] [--bgm path] [--bgm-db -20] [--replace-audio path] [--no-subtitles] [--max-chars 字数] [--resolution source|1080p] [--expected 版本时间戳]
                                                           导出 MP4 + SRT，可仅本次指定目录。--async 立即返回 jobId
  node cli.mjs export-dir <taskId> [--output-dir 绝对路径 | --reset] [--expected 版本时间戳]
                                                           查询、保存或恢复该任务的导出目录，修改时须提供版本
  node cli.mjs export-status <taskId> [--job jobId]         查询指定导出或最近一次进度和结果
  node cli.mjs cancel-export <taskId> --job jobId           停止指定导出
  node cli.mjs list-exports <taskId>                        查询历史成片、文件可用性和当前目录
  首次修改默认写入一个新副本。继续写入同一版时加 --target current --expected 最近返回的taskUpdatedAtMs
  参数文件支持 --file - 从标准输入读取 JSON。
`);
    return;
  }

  if (cmd === 'smart-start') {
    if (Object.keys(flags).some(k=>!['task','offline','full','provider','allow-upload'].includes(k)))
      throw new Error('智能首剪仅支持整条口播，局部需求请用 transcript 或 transcribe。');
    return printJson(await startSmartCut(store,asr,{mediaPaths:positional.slice(1),taskId:flags.task,
      providerId:flags.provider,allowUpload:flags['allow-upload'],offline:flags.offline,full:flags.full},p=>console.error(p.detail)));
  }
  if (cmd === 'smart-finish') {
    if (positional.length!==2 || Object.keys(flags).some(k=>!['file','json','output-dir'].includes(k)) ||
        !!flags.file===!!flags.json || flags.file===true) throw new Error('请提供任务 ID 和一份选段 JSON。');
    return printJson(await finishSmartCut(store,positional[1],readJsonArg(flags),flags['output-dir'],'cli',
      p=>console.error(`[export] ${p.taskId} ${p.jobId} ${p.percent}% ${p.detail}`)));
  }
  if (cmd === 'check') {
    if(positional.length!==1||Object.keys(flags).some(k=>k!=='provider')||!['local','doubao'].includes(flags.provider??'local')) throw new Error('用法：check [--provider local|doubao]');
    const result = await checkMachine(flags.provider ?? asr.defaultProviderId);
    if (!result.ok) process.exitCode = 1;
    return printJson(result);
  }
  if (cmd === 'audio-check') return printJson(await inspectVoice(store,store.getTask(positional[1])));
  if (cmd === 'outline' || cmd === 'review') {
    if (!positional[1]) throw new Error('请提供任务 ID。');
    const task = store.getTask(positional[1]);
    return printJson(cmd === 'outline'
      ? outline(task,Number(flags.from ?? 1),Number(flags.limit ?? 200),store.agentTargetLufs(task))
      : brief(getDraft(task)));
  }

  if (cmd === 'asr-policy') return printJson(currentPolicy(asr));
  if (cmd === 'status') {
    const asrStatus = await asr.listStatus();
    const tasks = store.listTasks().slice(0, 10);
    printJson({ app: APP_NAME, version: APP_VERSION, dataDir: DATA_DIR, asr: asrStatus, recentTasks: tasks });
    return;
  }

  if (cmd === 'list') {
    printJson({ agentAsr: currentPolicy(asr), tasks: store.listTasks() });
    return;
  }

  if (cmd === 'import') {
    if (positional.length>2) throw new Error('import 一次导入一个视频。多段口播合剪请用 smart-start，按工作台方式转写。');
    const mediaPath = positional[1];
    if (!mediaPath) throw new Error('用法：node cli.mjs import <videoPath> [--name 名称]');
    const task = store.importMedia(mediaPath, flags.name);
    printJson({ ok: true, agentAsr: currentPolicy(asr), task: store.toMeta(task) });
    return;
  }

  if (cmd === 'transcribe' || cmd === 'transcript') {
    const ms = key => {
      const value = flags[key];
      if (value === undefined) return;
      if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new Error('--' + key + ' 请填整数毫秒。');
      return Number(value);
    };
    const startMs = ms('start-ms'), endMs = ms('end-ms');
    const common = ['start-ms','end-ms','with-words'];
    const allowed = common.concat(cmd === 'transcribe' ? ['provider','force','media','save-range-copy','full','allow-upload','offline']
      : ['from','limit','view','find']);
    if (positional.length > 2 || Object.keys(flags).some(k => !allowed.includes(k))) {
      throw new Error('未知的转写或读稿参数，请核对 help 中的命令。');
    }
    const taskId = positional[1], includeWords = flags['with-words'];
    if (cmd === 'transcript') {
      return printJson(readTranscript(store.getTask(taskId), {
        view: flags.view === 'raw' ? 'raw' : 'corrected', query: flags.find,
        fromSentence: Number(flags.from ?? 1), limit: Number(flags.limit ?? 200), includeWords, startMs, endMs,
      }));
    }
    return printJson(await transcribeSource(store, asr, {
      taskId, mediaPath: flags.media, providerId: flags.provider, cacheOnly:flags.offline, allowUpload:flags['allow-upload'], full: flags.full, force: flags.force,
      startMs, endMs, includeWords, saveRangeCopy: flags['save-range-copy'],
    }, p => console.error('[transcribe] ' + p.detail)));
  }

  if (cmd === 'draft') {
    const taskId = positional[1];
    if (!taskId) throw new Error('用法：node cli.mjs draft <taskId>');
    const task = store.getTask(taskId);
    printJson(getDraft(task));
    return;
  }

  if (cmd === 'duplicate') {
    const taskId = positional[1];
    if (!taskId) throw new Error('用法：node cli.mjs duplicate <taskId> [--name 副本名]');
    const copy = store.duplicateTask(taskId, flags.name);
    printJson({
      ok: true,
      sourceTaskId: taskId,
      taskId: copy.id,
      taskName: copy.name,
      taskUpdatedAtMs: copy.updatedAtMs,
    });
    return;
  }

  if (cmd === 'frames') {
    const taskId = positional[1];
    if (!taskId || !flags.at) throw new Error('用法：node cli.mjs frames <taskId> --at 1000,5000');
    const task = store.getTask(taskId);
    const timestamps = String(flags.at)
      .split(',')
      .map((s) => Number(s.trim()))
      .filter((n) => Number.isFinite(n));
    const outDir = path.join(store.cacheDir, 'frames', task.id);
    const frames = extractVideoFrames({ mediaPath: task.media.path, timestampsMs: timestamps, outDir });
    printJson({ ok: true, taskId: task.id, frames });
    return;
  }

  if (['correct', 'validate-cut', 'cut', 'subtitles', 'validate-edit', 'edit'].includes(cmd)) {
    const taskId = positional[1];
    const data = readJsonArg(flags);
    const blocks = Array.isArray(data) ? data : data.blocks;
    if (cmd === 'validate-cut') {
      const task = store.getTask(taskId);
      const prev = task.cutDraft?.blocks || [];
      const match = resolveCutBlocks(getEffectiveTranscript(task), blocks ?? fromManuscript(data.fullText || '', prev), prev);
      printJson({ ...match, blockCount: match.blocks.length, taskUpdatedAtMs: task.updatedAtMs });
      if (!match.allMatched) process.exitCode = 1;
      return;
    }
    const edit = cmd === 'correct' ? { corrections: Array.isArray(data) ? data : data.corrections }
      : cmd === 'cut' ? { blocks, fullText: data.fullText }
      : cmd === 'subtitles' ? { subtitles: data } : data;
    printJson(applyEdit(store, taskId, {
      ...edit, compact: Boolean(flags.compact || data.compact),
      target: flags.target || data.target || 'copy',
      copyName: flags['copy-name'] || data.copyName,
      expectedUpdatedAtMs: flags.expected ? Number(flags.expected) : data.expectedUpdatedAtMs,
    }, cmd === 'validate-edit'));
    return;
  }

  if (['export','export-dir','export-status','cancel-export','list-exports'].includes(cmd)) {
    const taskId = positional[1];
    if (!taskId) throw new Error('请提供任务 ID。');
    const jobs = new ExportJobs(store);
    if (cmd === 'export-status') return printJson(jobs.status(taskId, flags.job));
    if (cmd === 'cancel-export') return printJson(await jobs.cancel(taskId, flags.job));
    if (cmd === 'list-exports') return printJson(jobs.list(taskId));
    const expectedUpdatedAtMs = flags.expected === undefined ? undefined : Number(flags.expected);
    if (cmd === 'export-dir') {
      if (flags.reset && flags['output-dir'] !== undefined) throw new Error('请选择设置目录或恢复默认。');
      if (!flags.reset && flags['output-dir'] === undefined) {
        const { outputDir, defaultOutputDir, taskUpdatedAtMs } = jobs.list(taskId);
        return printJson({ taskId, outputDir, defaultOutputDir, taskUpdatedAtMs });
      }
      return printJson(setExportDirectory(store, taskId, { expectedUpdatedAtMs, outputDir: flags.reset ? '' : flags['output-dir'] }));
    }
    const options = agentExportOptions({
      expectedUpdatedAtMs, outputDir: flags['output-dir'], wait: !flags.async,
      bgmVolumeDb: flags['bgm-db'] !== undefined ? Number(flags['bgm-db']) : undefined,
      audioEnhance: flags.audio, audioLoudness: flags.loudness,
      audioGainDb: flags.gain !== undefined ? Number(flags.gain) : undefined,
      colorPreset: flags.color, bgmPath: flags.bgm,
      replaceAudioPath: flags['replace-audio'], resolution: flags.resolution, subtitleStyle: flags.style,
      burnSubtitles: flags['no-subtitles'] ? false : undefined,
      maxChars: flags['max-chars'] ? Number(flags['max-chars']) : undefined,
    });
    return printJson(await jobs.run(taskId, options, 'cli', p => console.error(`[export] ${p.jobId} ${p.percent}% ${p.detail}`)));
  }

  throw new Error(`未知子命令：${cmd}（运行 node cli.mjs help 查看帮助）`);
}

main().catch((err) => {
  console.error(JSON.stringify({ ok: false, code: err.code, taskId:err.taskId, jobId: err.jobId,
    recognition:err.recognition, error: err.message }, null, 2));
  process.exitCode = 1;
});
