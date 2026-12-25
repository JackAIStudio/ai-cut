import {renderAsrPreference,showAsrSettings} from './asr-settings.mjs';
import { closeVoicePanel } from './voice-panel.mjs';
import { createExports } from './exports.mjs';
import { $, all, visible, api, base, blocks, buttons, html, state, task, textValue, time, toast, copy, version, askConfirm, askPrompt, anyDialogOpen } from './ui.mjs';
import { createPlayer } from './player.mjs';
import { bindPaper, indexWords, renderPaper, renderTranscript, track, wireSearch } from './reading.mjs';
import { editor } from './editor.mjs';
import { controls, renderSettings } from './controls.mjs';

const player = createPlayer(track);
const exportsUI = createExports({flush, pause:player.pause, save});
const area = $('fullTextArea');
const edit = editor({ save, flush, player, render });
const searches = ['Left','Right','Sub'].map(wireSearch);
let queue = Promise.resolve(), saveTimer, pendingRead = 0, listGeneration = 0, switching = false;
let composing = false, reloadTimer;
const changed = () => state.dirty || state.busy || switching || state.conflict;
window.addEventListener('unhandledrejection', e => {
  toast(e.reason?.message || '操作未完成，请重试。', 5000);
});
window.addEventListener('beforeunload', e => {
  if (state.dirty || state.busy) { e.preventDefault(); e.returnValue = ''; }
});

function notice(message, label, action) {
  $('resultText').textContent = message;
  $('openResult').textContent = label;
  $('openResult').onclick = () => { visible('resultBanner', false); action(); };
  visible('resultBanner', true);
}
$('hideResult').onclick = () => visible('resultBanner', false);

function conflict(message) {
  state.conflict = true;
  visible('conflict', true);
  $('conflictMessage').textContent = message;
  $('btnExport').disabled = true;
}
$('rescue').onclick = () => copy(area.value);
$('refresh').onclick = async () => {
  if (state.dirty && !(await askConfirm({
    title: '重新读取最新版本',
    message: '重新读取会丢弃当前尚未保存的文本改动。若尚未备份，可先点横幅上的「复制本地全文」。确定继续吗？',
    confirmText: '丢弃并重新读取',
    danger: true,
  }))) return;
  select(task()?.id, true);
};

function enqueue(action) {
  const id = task()?.id;
  state.busy++;
  const operation = queue.then(async () => {
    if (!id || id !== task()?.id) throw new Error('已切换任务，请重新操作。');
    if (state.conflict) throw new Error('请先处理版本冲突。');
    try { return await action(); }
    catch (err) {
      if (err.code === 'TASK_CONFLICT') conflict(err.message);
      throw err;
    }
  }).finally(() => { state.busy--; });
  queue = operation.catch(() => {});
  return operation;
}
async function writeDraft() {
  clearTimeout(saveTimer);
  if (!state.dirty) return;
  if (composing) throw new Error('请先完成当前输入。');
  const fullText = area.value;
  try {
    const next = await api(base() + '/cut-draft', 'POST', { fullText, allowPartial: true, ...version() });
    state.detail = next;
    if (area.value === fullText) state.dirty = false;
    render();
  } catch (err) {
    $('manuscriptStatus').textContent = '未保存 · ' + err.message;
    $('manuscriptStatus').className = 'status-err';
    throw err;
  }
}
function flush() {
  return task() ? enqueue(writeDraft) : Promise.resolve();
}
function save(route, data = {}) {
  return enqueue(async () => {
    await writeDraft();
    const detail = await api(base() + '/' + route, route === 'settings' ? 'PATCH' : 'POST', { ...data, ...version() });
    if (state.dirty && route !== 'settings') {
      conflict('保存期间全文又有修改。请先复制输入，再读取新版本。');
      return;
    }
    state.detail = detail;
    if (route !== 'settings' && area.value !== textValue()) area.value = textValue();
    render();
  });
}
function schedule() {
  state.dirty = true;
  clearTimeout(saveTimer);
  $('paperMirror').replaceChildren();
  $('manuscriptStatus').textContent = '正在匹配逐字稿…';
  $('manuscriptStatus').className = 'muted';
  if (!composing && !state.conflict) saveTimer = setTimeout(flush, 220);
}
area.oncompositionstart = () => { composing = true; clearTimeout(saveTimer); };
area.oncompositionend = () => { composing = false; schedule(); };
area.oninput = schedule;
area.onblur = () => { if (state.dirty && !state.conflict && !composing) flush(); };
bindPaper(player, flush, save);

function progress(job) {
  visible('progressBanner', job?.type === 'transcribe');
  if (job?.type === 'transcribe') $('progressText').textContent = job.detail;
  if (state.detail) state.detail.activeJob = job;
  exportsUI.sync(job);
  $('btnTranscribe').disabled = !task()?.media.hasAudio || !!job;
}
function stats() {
  const items = blocks(), count = items.length, missed = items.filter(b => !b.matchedRange).length;
  const multi = items.filter(b => b.matchedRange?.occurrenceCount > 1).length;
  const summary = state.detail?.plan?.summary;
  const status = $('manuscriptStatus');
  if (!state.dirty) {
    status.className = missed ? 'status-warn' : count ? 'status-usable' : 'muted';
    status.textContent = !count ? '每个非空行是一段，粘贴后自动匹配保存' :
      [`${count - missed} 段可生成`, multi && `${multi} 段多处匹配`, missed && `${missed} 段未匹配 · 点击查看`].filter(Boolean).join(' · ');
    status.onclick = missed ? () => { $('cardFilter').value = 'unmatched'; state.manuscript = false; render(); } : null;
  }
  $('cutFooterSummary').textContent = !task() ? '尚未选择素材' : missed ? `${missed} 段待匹配`
    : count ? `${count} 段 · 成片 ${time(summary.outputDurationMs)}` : '完整原片 · ' + time(task().media.durationMs);
  $('cutFooterDetail').textContent = missed ? '匹配或删除后可导出' :
    count ? `${summary.outputSegmentCount} 个片段 · ${state.detail.subtitles.length} 条字幕` : '未选段时保留完整画面';
  $('pauseSummary').textContent = count
    ? `共 ${Math.max(0,summary.outputSegmentCount - summary.blockCount)} 处长停顿 · ${(summary.removedPauseDurationMs / 1000).toFixed(2)} 秒，切点会留少量余音。`
    : '仅调整剪辑稿片段内的停顿。';
}

function render() {
  const t = task(), d = state.detail, tr = d?.effectiveTranscript;
  $('activeTaskHeader').innerHTML = t ? `<span class="task-header-title" title="${html(t.name)}">${html(t.name)}</span>
    <span class="task-header-meta">${t.media.width}×${t.media.height} · 原片 ${time(t.media.durationMs)}</span>` : '未选择任务';
  for (const id of ['btnCopyPrompt','btnTogglePlayer','inputMaxChars','btnToggleFillers','btnAudioPopover','btnPausePopover','btnVisualPopover','chkBurnSub']) $(id).disabled = !t;
  for (const id of ['btnText','btnImportAllSentences','btnToggleManuscriptMode','loadText']) $(id).disabled = !tr;
  $('btnReview').disabled = !tr;
  $('btnClearCut').disabled = $('btnCardClearCut').disabled = !blocks().length;
  $('undo').disabled = !d?.canUndo;
  $('redo').disabled = !d?.canRedo;
  area.disabled = !tr || switching;
  area.placeholder = tr ? '在这里粘贴剪辑稿，每行一段。点文字定位画面，拖选和输入可直接修改。' : '有逐字稿后，即可在这里按文字剪辑。';
  $('btnTranscribe').textContent = tr ? '重新识别' : state.status?.asr?.defaultProviderId === 'doubao' ? '豆包转文字' : '口播转文字';
  buttons('viewSwitch', state.view, 'view');
  buttons('rightModeSwitch', state.mode);
  $('paneCutMode').classList.toggle('active', state.mode === 'cut');
  $('paneSubMode').classList.toggle('active', state.mode === 'subtitles');
  visible('manuscriptWrap', state.manuscript);
  visible('cutCardsWrap', !state.manuscript);
  $('revisionHeaderTitle').textContent = state.manuscript ? '全文文本' : '剪辑稿片段';
  $('revisionHeaderTip').title = state.manuscript
    ? '每行一段，适合整篇粘贴外部稿件或连续文字编辑；改完自动匹配时间轴'
    : '单击卡片任意字精准跳播，双击单字校正错别字，拖选文字可直接剪掉口误；按住卡片顶栏可拖拽排序';
  $('btnToggleManuscriptMode').textContent = state.manuscript ? '片段视图' : '全文编辑';
  $('btnToggleManuscriptMode').title = state.manuscript
    ? '切回剪辑稿片段卡片视图（默认，支持逐词点播与拖拽排序）'
    : '切到纯文本模式（适合整篇粘贴外部稿件）';
  indexWords(); renderTranscript(); edit.cards(); edit.captions();
  if (!state.dirty) renderPaper();
  stats(); progress(d?.activeJob); player.setDetail(d);
  if (t) renderSettings(); else closeVoicePanel();
  searches.forEach(fn => fn());
  const item = state.tasks.find(item => item.id === t?.id);
  if (item && t.updatedAtMs >= item.updatedAtMs) {
    Object.assign(item, { updatedAtMs: t.updatedAtMs, name: t.name, cutBlockCount: blocks().length });
  }
  sidebar();
}

function sidebar() {
  const filter = $('taskFilter').value.trim().toLowerCase();
  const items = state.tasks.filter(t => (t.name + ' ' + t.id).toLowerCase().includes(filter));
  $('taskCount').textContent = String(items.length);
  $('taskList').innerHTML = items.map(t => {
    const desc = t.cutBlockCount ? t.cutBlockCount + ' 段' : t.hasTranscript ? t.sentenceCount + ' 句' : '待转文字';
    return `<div class="task-item ${task()?.id === t.id ? 'active' : ''}" data-id="${html(t.id)}">
      <div class="task-item-top"><span class="task-name" title="${html(t.name)}">${html(t.name)}</span><span class="muted">${time(t.durationMs)}</span></div>
      <div class="task-meta">${({portrait:'竖屏',landscape:'横屏',square:'方屏'})[t.orientation] || '视频'} · ${desc}${t.copiedFromTaskId ? ' · 副本' : ''}</div>
      <div class="task-actions-row">
        <button class="mini-link" data-do="copy">复制 ID</button><button class="mini-link" data-do="dup">建副本</button>
        <button class="mini-link" data-do="rename">改名</button><button class="mini-link danger" data-do="del">删除</button>
      </div></div>`;
  }).join('') || '<div class="empty-state">暂无任务</div>';
}
$('taskFilter').oninput = sidebar;
async function select(id, reload = false) {
  const seq = ++pendingRead;
  switching = true; area.disabled = true;
  try {
    if (!reload) await flush();
    const next = id ? await api(base(id)) : null;
    if (seq !== pendingRead) return;
    edit.reset(); clearTimeout(saveTimer);
    state.detail = next;
    state.dirty = state.conflict = false;
    visible('conflict', false); visible('resultBanner', false);
    state.view = 'corrected'; state.mode = 'cut';
    $('subtitleView').value = 'cut';
    for (const el of all('.find-bar')) el.querySelector('button:last-child').click();
    area.value = textValue();
    switching = false;
    render();
    for (const el of [area, $('transcriptBody'), $('cutCardsWrap'), $('subtitleList')]) el.scrollTop = 0;
    history.replaceState(null, '', id ? '?task=' + encodeURIComponent(id) : location.pathname);
    if (innerWidth < 1100) document.body.classList.add('no-sidebar');
  } finally {
    if (seq === pendingRead) { switching = false; area.disabled = !state.detail?.effectiveTranscript; }
  }
}
async function loadTasks(initial = false, force = false) {
  const seq = ++listGeneration;
  const data = await api('/api/tasks');
  if (seq !== listGeneration) return;
  const before = new Set(state.tasks.map(t => t.id));
  state.tasks = data.tasks; sidebar();
  const id = task()?.id;
  if (initial) {
    const urlId = new URLSearchParams(location.search).get('task');
    if (urlId && !state.tasks.some(t=>t.id===urlId)) {
      await select(undefined);
      notice('这个链接对应的任务不在当前工作台。请确认工作台位置，或从左栏选择任务。', '显示任务栏', () => document.body.classList.remove('no-sidebar'));
      return;
    }
    return select(urlId || state.tasks[0]?.id);
  }
  const item = state.tasks.find(t => t.id === id);
  const added = state.tasks.find(t => !before.has(t.id) && t.copiedFromTaskId === id);
  if (added) notice(`新副本「${added.name}」已保存`, '打开副本', () => select(added.id));
  if (changed()) return;
  if (!item) return id ? select(undefined) : undefined;
  const rev = task().updatedAtMs;
  if (force || rev !== item.updatedAtMs || item.exportCount !== task().exports.length) {
    const next = await api(base(id));
    if (changed() || id !== task()?.id || task().updatedAtMs !== rev || seq !== listGeneration) return;
    if (rev !== next.task.updatedAtMs && (edit.hasPick() || anyDialogOpen() || document.querySelector('.modal:not(.hidden)'))) {
      conflict('任务已在其他窗口更新，请先重新读取。'); return;
    }
    state.detail = next;
    if (area.value !== textValue()) area.value = textValue();
    render();
  }
}
$('taskList').onclick = async e => {
  const id = e.target.closest('.task-item')?.dataset.id;
  if (!id) return;
  const op = e.target.dataset.do;
  if (!op) return id !== task()?.id && select(id);
  if (op === 'copy') return copy(id);
  await flush();
  const t = state.tasks.find(t => t.id === id), expectedUpdatedAtMs = t.updatedAtMs;
  if (op === 'dup') {
    const d = await api(base(id) + '/duplicate', 'POST', { expectedUpdatedAtMs });
    await select(d.task.id);
  } else if (op === 'del') {
    if (!(await askConfirm({
      title: '删除剪辑任务',
      message: `确定删除「${t.name}」吗？任务记录将从列表移除，本机原片视频和已导出的成片文件都会保留。`,
      confirmText: '删除任务',
      danger: true,
    }))) return;
    const fresh = state.tasks.find(item => item.id === id);
    if (!fresh) return;
    await api(base(id), 'DELETE', { expectedUpdatedAtMs: fresh.updatedAtMs });
    if (id === task()?.id) await select(state.tasks.find(item => item.id !== id)?.id, true);
  } else if (op === 'rename') {
    const name = await askPrompt({
      title: '重命名任务',
      message: '修改工作台显示的任务名称，不会重命名本机原视频文件。',
      value: t.name,
      placeholder: '请输入任务名称',
      confirmText: '保存名称',
    });
    if (!name || name === t.name) return;
    const fresh = state.tasks.find(item => item.id === id);
    if (!fresh) return;
    await api(base(id) + '/settings', 'PATCH', { name, expectedUpdatedAtMs: fresh.updatedAtMs });
  }
  await loadTasks();
};

async function status() {
  const local = await api('/api/info');
  state.status = local;
  state.status = await api('/api/status');
  renderAsrPreference();
}
function connect() {
  const es = new EventSource('/api/events');
  es.addEventListener('audio_defaults', e => {
    if (!task()) return;
    state.detail.audioDefaults = JSON.parse(e.data).audioDefaults;
    renderSettings();
  });
  es.addEventListener('tasks_changed', () => {
    clearTimeout(reloadTimer); reloadTimer = setTimeout(() => loadTasks(), 160);
  });
  es.addEventListener('connected', () => {
    document.querySelector('.status-dot').classList.remove('offline');
    loadTasks(false, true);
  });
  es.onerror = () => document.querySelector('.status-dot').classList.add('offline');
  es.addEventListener('job_progress', e => {
    const job = JSON.parse(e.data);
    if (task()?.id === job.taskId) progress(job);
  });
  for (const type of ['job_done','job_error']) es.addEventListener(type, async e => {
    const job = JSON.parse(e.data);
    if (job.taskId === task()?.id) {
      progress(null);
      if (job.type === 'export') exportsUI.finish(job);
      else if (job.error) toast(job.error, 6000);
      else {
        if (job.savedTaskId !== job.taskId) await select(job.savedTaskId);
        toast(job.cleanupWarning || (job.cached ? '已从本机缓存读取' : '识别完成'),job.cleanupWarning?9000:3400);
        status();
      }
    }
    await loadTasks(false, true);
  });
}

controls({ render, player, edit, flush, save, select, loadTasks });
$('asrSettings').onclick = showAsrSettings;
document.body.classList.add('mark-used-on');
status().catch(() => toast('未能读取本机识别状态，请刷新页面。'));
await loadTasks(true);
connect();
