import { $, visible, state, task, blocks, html, time, api, base, version, toast, dialog, copy, anyDialogOpen } from './ui.mjs';
import { captionStyles } from './caption-style.mjs';

const fileName = path => path.split(/[\\/]/).pop();
const sourceName = source => ({ cli:'CLI', mcp:'MCP', web:'网页' })[source];
const dateLabel = ms => new Date(ms).toLocaleString('zh-CN', {
  month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', second:'2-digit', hour12:false,
});

function entry(record, primary) {
  const url = base() + '/exports/' + encodeURIComponent(record.exportId || record.jobId);
  const video = url + '/video.mp4';
  const dir = record.outputDir || record.outputVideoPath.slice(0, -fileName(record.outputVideoPath).length);
  const source = sourceName(record.source);
  const style = captionStyles[record.subtitleStyle]?.label;
  const captions = record.subtitleCount
    ? [record.subtitleCount + ' 条字幕', style || (record.burnedSubtitles === false ? '独立 SRT' : '')].filter(Boolean).join(' · ')
    : '无字幕';
  const notes = (record.notes || []).filter(note => /回退|自动切换|失败/.test(note));
  return `<section class="export-file ${primary ? 'latest' : ''}">
    <div class="export-meta">${dateLabel(record.exportedAtMs)} · ${captions}${source ? ' · ' + source : ''}</div>
    <div class="export-facts">${time(record.durationMs)} <span>${record.width} × ${record.height}</span> ${(record.sizeBytes / 1048576).toFixed(1)} MB</div>
    <div class="export-path" title="${html(record.outputVideoPath)}">${html(dir)}
      <button class="link-btn" data-copy="${html(record.outputVideoPath)}">复制路径</button></div>
    ${notes.length ? `<div class="export-warning">${html(notes.join(' · '))}</div>` : ''}
    <div class="export-links">
      ${record.videoAvailable === false ? '<span class="export-warning">成片已移动或磁盘未连接</span>' : `
        <a href="${video}" target="_blank" rel="noopener" class="watch-file">播放成片</a>
        <button data-reveal="${url}/reveal">打开文件夹</button>
        <a download="${html(fileName(record.outputVideoPath))}" href="${video}" aria-label="下载 MP4">MP4 ↓</a>`}
      ${!record.outputSrtPath ? '' : record.srtAvailable === false ? '<span class="export-warning">SRT 不可用</span>'
        : `<a download="${html(fileName(record.outputSrtPath))}" href="${url}/subtitles.srt" aria-label="下载 SRT">SRT ↓</a>`}
    </div>
  </section>`;
}

export function createExports({ flush, pause, save }) {
  const panel = $('exportPanel'), button = $('btnExport'), records = $('exportRecords');
  const track = panel.querySelector('[role=progressbar]');
  let id, job, started, outcome, timer, submitting = false, stopping = false, historyKey = '';
  const open = () => !panel.classList.contains('hidden');
  function position() {
    if (!open()) return;
    const bounds = $('exportGroup').getBoundingClientRect();
    const top = document.querySelector('.revision-footer').getBoundingClientRect().top;
    const bottom = top > 100 && top < innerHeight ? innerHeight - top + 8 : 12;
    panel.style.bottom = bottom + 'px';
    panel.style.maxHeight = Math.max(80,innerHeight - bottom - 12) + 'px';
    panel.style.right = Math.max(10,innerWidth - bounds.right) + 'px';
  }
  function show(value) {
    visible('exportPanel',value);
    records.setAttribute('aria-expanded',String(value));
    if (value) {
      document.querySelectorAll('.popover').forEach(el => el.classList.add('hidden'));
      position();
    }
  }
  function updateElapsed() {
    $('exportElapsed').textContent = `已用 ${time(Date.now() - started)} · 可继续编辑`;
  }
  function drawHistory(list) {
    const key = [id, job ? 'busy' : outcome?.error || '', list.length, list[0]?.outputVideoPath,
      ...list.map(r => String(r.videoAvailable) + r.srtAvailable)].join('|');
    if (key === historyKey) return;
    historyKey = key;
    const primary = !job && !outcome?.error && list.length;
    const rest = primary ? list.slice(1) : list;
    $('latestExport').innerHTML = primary ? entry(list[0],true) : '';
    visible('olderExports',!!rest.length);
    $('historyTitle').textContent = `历史成片（${rest.length}）`;
    $('exportHistory').innerHTML = rest.map(r => entry(r,false)).join('');
    $('olderExports').open = false;
    visible('noExports',!list.length && !job && !outcome?.error);
  }
  function paint() {
    const t = task();
    const list = [...(t?.exports || [])].reverse();
    const result = outcome?.result;
    if (result && !list.some(r => r.outputVideoPath === result.outputVideoPath)) list.unshift(result);
    const missed = blocks().some(b => !b.matchedRange);
    const disabled = !t || !!state.detail?.activeJob || missed || state.conflict || submitting;
    button.disabled = !job && disabled;
    records.disabled = !t;
    const dir = state.detail?.outputDir || '';
    $('btnExportDir').disabled = !t || state.conflict || submitting;
    $('btnExportDir').title = '更改导出目录 · ' + dir;
    $('exportDirName').textContent = t?.exportSettings?.outputDir ? fileName(dir) || dir : '默认目录';
    const percent = Math.round(job?.percent || 0);
    const phase = job ? 'working' : outcome?.cancelled ? 'cancelled' : outcome?.error ? 'error'
      : result ? 'done' : 'history';
    panel.dataset.phase = phase;
    $('exportGroup').dataset.phase = phase;
    $('exportCount').textContent = list.length ? `记录 ${list.length}` : '记录';
    button.textContent = job ? stopping ? '正在停止…' : `导出中 ${percent}%` : '一键导出 MP4';
    button.title = job ? '查看导出进度' : missed ? '请先处理未匹配的段落' : '导出到 ' + dir;
    $('exportTitle').textContent = ({ working:'正在导出 MP4', done:'导出完成', history:'导出记录',
      error:'导出失败', cancelled:'已停止导出' })[phase];
    $('exportIcon').textContent = ({ working:'',done:'✓',history:'↓',error:'!',cancelled:'–' })[phase];
    $('exportName').textContent = job?.taskName || t?.name || '';
    visible('exportRunning',!!job);
    visible('exportFailure',!!outcome?.error);
    $('exportError').textContent = outcome?.cancelled ? '已停止本次导出，之前的成片仍可使用。' : outcome?.error || '';
    $('retryDir').textContent = '按当前设置导出到 ' + dir;
    $('retryExport').disabled = disabled;
    if (job) {
      $('runningDir').textContent = (sourceName(job.source) || '网页') + ' · ' + (job.outputDir || dir);
      $('exportPhase').textContent = stopping ? '正在停止并清理临时文件…' : job.detail;
      $('exportFill').style.width = percent + '%';
      track.setAttribute('aria-valuenow',String(percent));
      $('exportPercent').textContent = percent + '%';
      $('cancelExport').disabled = !job.jobId || stopping || submitting || job.stage === 'checking';
      updateElapsed();
      timer ??= setInterval(updateElapsed,1000);
    } else {
      clearInterval(timer); timer = null;
    }
    drawHistory(list);
    position();
  }

  // SSE reports render state. Loading a task (including on refresh) restores the same job.
  function sync(active) {
    const nextId = task()?.id;
    if (nextId !== id) {
      id = nextId; job = null; outcome = state.detail?.lastExportError; submitting = false; stopping = false;
      show(false);
    }
    if (active?.type === 'export') {
      const fresh = !job || (job.startedAtMs !== active.startedAtMs && !submitting);
      started = active.startedAtMs;
      job = active; outcome = null;
      if (fresh) { stopping = false; show(true); }
      if (active.status === 'cancelling') stopping = true;
    } else if (job && !submitting) {
      const latest = task()?.exports.at(-1);
      if (latest?.jobId === job.jobId) outcome = { result:latest };
      else outcome = state.detail?.lastExportError;
      job = null;
    }
    paint();
  }

  function finish(event) {
    if (event.taskId !== id) return;
    job = null; submitting = false; stopping = false;
    outcome = event;
    paint(); show(true);
  }
  async function launch(outputDir) {
    if (job) { show(!open()); return; }
    if (button.disabled || submitting) return;
    const requested = id;
    await flush();
    if (id !== requested || button.disabled || job || submitting) return;
    submitting = true; stopping = false; outcome = null; started = Date.now();
    job = { detail:'准备素材…', percent:0, startedAtMs:started, outputDir };
    paint(); show(true);
    try {
      const accepted = await api(base(requested) + '/export','POST',{ ...version(), outputDir });
      if (id === requested && job && !job.jobId) job = accepted;
    } catch (err) {
      if (id === requested && !state.detail?.activeJob) finish({ taskId:id, outputDir, error:err.message });
    } finally {
      if (id === requested) { submitting = false; paint(); }
    }
  }
  async function editDirectory() {
    const requested = id;
    await flush();
    if (!id || id !== requested) return;
    show(false);
    const { defaultOutputDir, outputDir } = state.detail;
    const body = dialog('导出目录', `
      <label class="pop-field" for="editExportDir">MP4 和配套 SRT 保存到</label>
      <div class="dir-picker">
        <input type="text" id="editExportDir" class="pop-input" spellcheck="false" placeholder="粘贴已有文件夹的绝对路径" />
        <button class="btn-outline-sm" id="pickExportDir">选择文件夹…</button>
      </div>
      <p class="muted">保存后，这个任务和之后创建的副本会使用该目录。已有成片和正在进行的导出不受影响。</p>
      <div role="alert" id="dirError"></div>
      <div class="modal-actions dir-actions">
        <button class="link-btn" id="resetExportDir">恢复默认</button>
        <button class="btn-outline-sm" id="exportOnce">仅本次导出</button>
        <button class="btn-export-primary" id="saveExportDir">保存目录</button>
      </div>`);
    const input = $('editExportDir'), error = $('dirError'), pick = $('pickExportDir');
    const once = $('exportOnce'), persist = $('saveExportDir'), reset = $('resetExportDir');
    const ready = () => $('dialog').open && body.contains(input) && requested === id;
    const set = path => { input.value = path; input.scrollLeft = input.scrollWidth; error.textContent = ''; };
    const busy = value => {
      pick.disabled = persist.disabled = input.disabled = reset.disabled = value;
      once.disabled = value || !!job || button.disabled;
    };
    set(outputDir); busy(false);
    reset.onclick = () => set(defaultOutputDir);
    pick.onclick = async () => {
      busy(true);
      const controller = new AbortController();
      const abort = () => controller.abort();
      $('dialog').addEventListener('close', abort, { once:true });
      try {
        const choice = await api('/api/pick-export-dir','POST',{},controller.signal);
        if (choice.outputDir && ready()) set(choice.outputDir);
      } catch (err) { error.textContent = err.message; }
      finally {
        $('dialog').removeEventListener('close', abort);
        busy(false);
      }
    };
    async function submit(remember) {
      if (!ready()) return;
      if (!input.value.trim()) { error.textContent = '请选择文件夹，或点「恢复默认」。'; return; }
      const dir = input.value.trim();
      if (!remember) {
        if (job || button.disabled) { error.textContent = '当前无法启动导出，请先检查任务。'; return; }
        $('dialog').close();
        return launch(dir);
      }
      busy(true);
      try {
        if (dir !== outputDir) await save('settings', { exportSettings: { outputDir: dir === defaultOutputDir ? '' : dir } });
        if (ready()) { $('dialog').close(); toast('已保存本任务的导出目录'); }
      } catch (err) { error.textContent = err.message; }
      finally { busy(false); }
    }
    once.onclick = () => submit(false);
    persist.onclick = () => submit(true);
    input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) persist.click(); };
  }
  $('btnExportDir').onclick = $('fixExportDir').onclick = editDirectory;
  button.onclick = () => launch();
  $('retryExport').onclick = () => launch();
  records.onclick = async () => {
    show(!open());
    if (!open()) return;
    const requested = id;
    const data = await api(base(requested) + '/exports');
    if (id === requested && data.exportCount >= task().exports.length) {
      task().exports = data.exports.reverse();
      paint();
    }
  };
  $('collapseExport').onclick = () => show(false);
  $('cancelExport').onclick = async () => {
    if (!job?.jobId || stopping) return;
    const requested = id, jobId = job.jobId;
    stopping = true; paint();
    try {
      const response = await api(base(requested) + '/cancel-export','POST',{ jobId });
      if (id !== requested || job?.jobId !== jobId || response.status === 'cancelling') return;
      if (response.status === 'running') { stopping = false; paint(); return; }
      state.detail.activeJob = null;
      finish(response);
    } catch (error) { if (id === requested && job?.jobId === jobId) { stopping = false; paint(); toast(error.message); } }
  };
  panel.addEventListener('click',e => {
    if (e.target.dataset.reveal) api(e.target.dataset.reveal,'POST',{}).catch(err => toast(err.message));
    if (e.target.dataset.copy) copy(e.target.dataset.copy);
    if (e.target.closest('.watch-file')) pause();
  });
  document.addEventListener('pointerdown',e => {
    if (open() && !e.target.closest('#exportGroup,#exportPanel')) show(false);
  });
  window.addEventListener('keydown',e => {
    if (open() && e.key === 'Escape' && !anyDialogOpen() && !e.target?.closest?.('dialog')) { show(false); e.stopImmediatePropagation(); }
  },true);
  window.addEventListener('resize',position);
  new ResizeObserver(position).observe(document.querySelector('.revision-footer'));
  return { sync, finish };
}
