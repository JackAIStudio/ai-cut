import { reviewPoints } from './review.mjs';
import { clock } from './ui.mjs';
import { captionStyles } from './caption-style.mjs';
import { $, all, visible, html, toast, time, task, base, api, state, version, transcript, blocks, textValue, editable, copy, dialog, askConfirm, anyDialogOpen } from './ui.mjs';
import { taskVoice } from './audio-preview.mjs';
import { bindVoicePanel, renderVoicePanel, closeVoicePanel } from './voice-panel.mjs';

const popovers = ['Audio','Pause','Visual'];
const promptTypes = {
  '剪辑 + 排字幕': '挑出精华，去掉口误重录，排顺成片，校正入选的明显错字并整理成片字幕断行。',
  '先比较重录': '只列有重说或改口的几处，给出每遍原话、原片时间、建议和理由。等我选，先不写入、不导出。',
  '智能剪辑': '挑出精华，删掉口误与重录，重排成连贯口播，顺手修正入选内容的明确错字。',
  '校正错别字': '只校正逐字稿中确定的错字和专名，保留声音、现有选段及断行。',
  '校正并排原片字幕': '校正原片逐字稿并按气口整理原片字幕断行，保持完整画面和已有剪辑稿。',
  '照口播稿剪': '按下面提供的口播稿顺序匹配原话并排好字幕，列出没有录到的部分。',
  '优化口播声音': '检查原声，在副本上按需平衡响度，保留说话的轻重。发现底噪先标出位置，只有明确要求时才降噪。保留剪辑、字幕和手动微调。',
  '优化成片字幕': '保留剪辑稿选段和遍次，只优化成片断行，避免拆开专名、数字和单位。',
};
function aiDialog() {
  const t = task();
  const root = state.status?.projectRoot || '';
  if (!root) return toast('正在读取工作台目录，请稍后重试。');
  const body = dialog('让 AI 帮我剪辑', `
    <p class="muted">把下面的要求发给装有 ai-cut 的本机 AI 助手。助手会读取本机逐字稿，剪辑保留原任务。</p>
    <div class="prompt-grid">${Object.keys(promptTypes).map(k => `<button class="btn-outline-sm">${k}</button>`).join('')}</div>
    <label class="clip-goal" id="clipGoal">成片长度 <select id="goalSeconds"><option value="">按内容决定</option><option value="30">约 30 秒</option><option value="60">约 1 分钟</option><option value="120-180">2 到 3 分钟</option></select></label>
    <textarea class="pop-input" id="extraPrompt" rows="4" placeholder="可补充目标时长、专名，或粘贴口播稿"></textarea>
    <label><input type="checkbox" id="includeExport" /> 完成后直接导出 MP4</label>
    <div class="muted hidden" id="aiExportDir">导出到 ${html(state.detail.outputDir)}</div>
    <p class="muted hidden" id="voiceSummary"></p>
    <details id="promptDetails" open><summary class="link-btn hidden" id="showCommand">查看完整提示词</summary>
      <p class="muted" id="command"></p>
    </details>
    <button class="btn-export-primary" id="copyCommand">复制提示词</button>`);
  let action = blocks().length ? '优化成片字幕' : '剪辑 + 排字幕';
  function update() {
    for (const btn of all('.prompt-grid button', body)) btn.classList.toggle('active', btn.textContent === action);
    const previewOnly = action === '先比较重录';
    const voiceOnly = action === '优化口播声音';
    $('voiceSummary').textContent = promptTypes[action];
    visible('voiceSummary',voiceOnly);
    visible('showCommand',voiceOnly);
    $('promptDetails').open = !voiceOnly;
    $('extraPrompt').placeholder = voiceOnly ? '可补充要求，例如「第 2 段轻声说话，保留原来的语气」' : '可指定范围，如「只改 02:15–02:30 的口误」，或补充专名、粘贴口播稿';
    const editing = ['剪辑 + 排字幕','智能剪辑','照口播稿剪'].includes(action);
    visible('clipGoal',editing);
    $('includeExport').disabled = previewOnly;
    if (previewOnly) $('includeExport').checked = false;
    const exporting = $('includeExport').checked;
    visible('aiExportDir', exporting);
    const delivery = exporting ? '确认剪辑稿已匹配后直接导出副本 MP4 和 SRT，核对文件和音轨，给我路径。'
      : '只给副本审片链接（本机地址 ' + location.origin + '），我看过再导出。';
    const goal = editing && $('goalSeconds').value ? '期望时长' + $('goalSeconds').selectedOptions[0].text + '，不要重复或编造原话来凑时长。' : '';
    const scope = '有指定时间或局部要求时，仅查和处理相应片段，范围不清先定位。';
    const mode = t.transcript?.sourceRange ? '当前只有局部稿，保留区间外原片，不自动重转。'
      : t.transcript ? '已有逐字稿，不要重转。'
      : !t.media.hasAudio ? '素材无声，不要转写。'
      : '缺稿时先读取工作台的转写偏好，有已保存的豆包授权则沿用。明确不上传时仅在本机识别。';
    const edit = previewOnly ? '' : (blocks().length ? '保留手选段，在新副本上继续。' : '整片首剪才通读并检查收尾后的补录。只建一个新副本。');
    if (voiceOnly) {
      $('command').textContent = '请用 ai-cut，工作台目录 ' + root + '，只处理任务 ' + t.id + '。' +
        promptTypes[action] + '不用转写、不上传、不发布，不改个人默认。先在本机运行 node cli.mjs audio-check ' + t.id +
        '。对照原声，疑似底噪仅供参考。已有替换配音时先说明，不调整被替换的原片。' +
        '如有 agentTargetLufs，按成片听感参考它。音量稳定时优先微调全稿音量。个别段落用 blockAudio 数组，如 [{"id":"片段ID","settings":{"audioGainDb":2}}]。' +
        '不要改动人工指定的选项。没有选段时只调全稿，保留完整原片。用本次 expectedUpdatedAtMs 和 validate-edit 预检，edit 一次保存。' + delivery;
      return;
    }
    const keepVoice = previewOnly ? '' : editing
      ? '如有助手专用响度参考，按需匹配口播响度，保留人工设置，不自动降噪。'
      : '未特别要求调声时，保留原有音频设置和单段微调。';
    const compact = t.transcript && !blocks().length && editing ? '完整句优先按句序选段。' : '';
    $('command').textContent = '请用 ai-cut，工作台目录 ' + root + '，只处理任务 ' + t.id + '。按工作台 SKILL.md 操作。' + scope + mode +
      compact + edit + promptTypes[action] + goal + keepVoice + (previewOnly ? '' : delivery) + '视频留在本机，不发布。';
  }
  for (const el of all('.prompt-grid button', body)) el.onclick = () => { action = el.textContent; update(); };
  $('includeExport').onchange = update;
  $('goalSeconds').onchange = update;
  $('copyCommand').onclick = () => {
    const cmd = $('command').textContent + '\n' + $('extraPrompt').value.trim();
    $('dialog').close(); copy(cmd);
  };
  update();
}
function textDialog() {
  const types = {
    'sentences.txt': '逐字稿 TXT', 'sentences.srt': '整句 SRT', 'source.srt': '原片字幕 SRT',
    'draft.txt': '剪辑稿 TXT', 'subtitles.txt': '成片字幕 TXT', 'subtitles.srt': '成片字幕 SRT', 'timeline.json': '剪辑时间表 JSON',
  };
  dialog('导出文字和字幕', `<div class="prompt-grid">
    <button class="btn-outline-sm" id="copyLeft">复制逐字稿</button><button class="btn-outline-sm" id="copyRight">复制剪辑稿</button>
    ${Object.entries(types).map(([key,label]) => `<a class="btn-outline-sm" download href="${base()}/download/${key}?view=${state.view}">${label}</a>`).join('')}</div>
    <p class="muted">逐字稿和整句字幕跟随左侧原文或校正后视图。成片字幕按实际剪辑顺序计时，只含已匹配的片段。</p>`);
  $('copyLeft').onclick = () => { $('dialog').close(); copy(transcript().sentences.map(s => s.text).join('\n')); };
  $('copyRight').onclick = () => { $('dialog').close(); copy(textValue()); };
  $('copyRight').disabled = !blocks().length;
}
export function renderSettings() {
  const t = task(), s = t.subtitleSettings, x = t.exportSettings, p = t.pauseSplitSettings;
  const a = taskVoice(t);
  const values = {
    inputMaxChars: s.maxChars, selectSubStyle: s.style,
    inputBgmPath: a.bgmPath, bgmLevel: a.bgmVolumeDb, inputReplaceAudio: a.replaceAudioPath,
    rangePauseMs: p.thresholdMs, selectResolution: x.resolution, selectColorPreset: x.colorPreset,
  };
  for (const [id, value] of Object.entries(values)) if (document.activeElement !== $(id)) $(id).value = value;
  renderVoicePanel();
  visible('btnClearBgm', Boolean(a.bgmPath));
  visible('btnClearReplaceAudio', Boolean(a.replaceAudioPath));
  $('chkPauseSplit').checked = p.enabled;
  $('chkBurnSub').checked = s.enabled;
  $('fillerStateLabel').textContent = s.hideStandaloneFillers ? '隐藏' : '保留';
  $('lblPauseMode').textContent = p.enabled ? p.thresholdMs / 1000 + 's' : '关闭';
  $('pauseMsLabel').textContent = p.thresholdMs / 1000 + ' 秒';
  $('lblVisualMode').textContent = !s.enabled ? '无字幕' : captionStyles[s.style].label;
}
function help() {
  dialog('快捷键与鼠标操作', `<dl>
    <dt>单击原文 / 双击</dt><dd>试听 / 校正字词</dd>
    <dt>单击 / 双击剪辑稿片段字词</dt><dd>精准跳播到该字 / 双击校正错别字，拖选可剪掉口误</dd>
    <dt>片段上的声音图标</dt><dd>微调本段或带前后各一秒试听。全稿音量与本段微调相加。</dd>
    <dt>Alt / ⌥ + 悬停或单击</dt><dd>预览原片画面或定位词尾</dd>
    <dt>Shift + 两次单击</dt><dd>跨段选择起点、终点</dd>
    <dt>空格</dt><dd>播放或暂停</dd>
    <dt>← / →</dt><dd>逐帧，Shift 同按跳 5 秒</dd>
    <dt>[ / ]</dt><dd>上一个 / 下一个剪点</dd>
    <dt>⌘ / Ctrl + F</dt><dd>搜索当前栏，回车切换结果</dd>
    <dt>⌘ / Ctrl + B</dt><dd>收起或展开任务栏</dd>
    <dt>⌘ / Ctrl + Z</dt><dd>撤销，Shift 同按重做</dd>
    <dt>Esc / ?</dt><dd>取消选择或关闭窗口 / 快捷键</dd>
    </dl><p class="muted">输入框中保留正常打字、选词和撤销操作。拖动预览标题可移位，右下角可改变大小。</p>`);
}
export function controls({ render, player, edit, flush, save, select, loadTasks }) {
  let audioTarget, activeSide = 'Left', font = 0;
  const patch = data => save('settings', data);
  $('sidebarToggle').onclick = () => {
    if (document.body.classList.contains('reviewing')) {
      player.show(false); document.body.classList.remove('no-sidebar');
    } else document.body.classList.toggle('no-sidebar');
  };
  $('help').onclick = help;
  $('btnText').onclick = async () => { await flush(); textDialog(); };
  $('btnCopyPrompt').onclick = async () => { await flush(); aiDialog(); };
  $('undo').onclick = () => { edit.cancel(); return save('undo'); };
  $('redo').onclick = () => { edit.cancel(); return save('redo'); };
  $('btnToggleManuscriptMode').onclick = async () => {
    edit.cancel();
    await flush();
    state.manuscript = !state.manuscript;
    localStorage.setItem('cut-view-mode', state.manuscript ? 'manuscript' : 'cards');
    render();
  };
  $('viewSwitch').onclick = e => {
    if (e.target.dataset.view) { state.view = e.target.dataset.view; render(); }
  };
  $('rightModeSwitch').onclick = async e => {
    if (!e.target.dataset.mode) return;
    edit.cancel();
    await flush(); state.mode = e.target.dataset.mode; render();
  };
  $('chkMarkUsed').onchange = e => document.body.classList.toggle('mark-used-on', e.target.checked);
  $('btnFontScale').onclick = () => {
    font = (font + 1) % 3;
    document.body.classList.toggle('font-large', font === 1);
    document.body.classList.toggle('font-compact', font === 2);
  };
  $('btnToggleFillers').onclick = () => patch({ subtitleSettings: { hideStandaloneFillers: !task().subtitleSettings.hideStandaloneFillers } });
  for (const [id, key, field] of [
    ['chkPauseSplit','pauseSplitSettings','enabled'], ['rangePauseMs','pauseSplitSettings','thresholdMs'],
    ['inputMaxChars','subtitleSettings','maxChars'], ['selectSubStyle','subtitleSettings','style'],
    ['chkBurnSub','subtitleSettings','enabled'],
    ['inputBgmPath','exportSettings','bgmPath'], ['inputReplaceAudio','exportSettings','replaceAudioPath'],
    ['selectResolution','exportSettings','resolution'], ['selectColorPreset','exportSettings','colorPreset'],
    ['bgmLevel','exportSettings','bgmVolumeDb'],
  ]) {
    $(id).onchange = ({target: el}) => {
      if (!el.checkValidity() || (el.type === 'number' && !el.value)) {
        el.value = task()[key][field]; return toast(`请输入 ${el.min} 至 ${el.max} 之间的数字`);
      }
      const value = el.type === 'checkbox' ? el.checked : ['number','range'].includes(el.type) ? +el.value : el.value.trim();
      if (['inputBgmPath', 'inputReplaceAudio', 'bgmLevel'].includes(id) && value) player.enableAudioFx();
      return patch({ [key]: { [field]: value } });
    };
  }
  $('btnClearBgm').onclick = () => {
    $('inputBgmPath').value = '';
    return patch({ exportSettings: { bgmPath: '' } });
  };
  $('btnClearReplaceAudio').onclick = () => {
    $('inputReplaceAudio').value = '';
    return patch({ exportSettings: { replaceAudioPath: '' } });
  };
  $('rangePauseMs').oninput = e => { $('pauseMsLabel').textContent = +e.target.value / 1000 + ' 秒'; };
  const closePop = () => { closeVoicePanel(); popovers.forEach(p => visible('popover' + p, false)); };
  bindVoicePanel({ patch, player, flush, closePop });
  for (const name of popovers) {
    if (name === 'Audio') continue;
    const el = $('popover' + name);
    $('btn' + name + 'Popover').onclick = e => {
      const closed = el.classList.contains('hidden');
      closePop(); if (!closed) return;
      visible(el.id, true);
      const r = e.currentTarget.getBoundingClientRect();
      el.style.bottom = innerHeight - r.top + 8 + 'px';
      el.style.right = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, innerWidth - r.right)) + 'px';
    };
  }
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('.popover,.footer-pill-btn,[data-act=voice],#audioFx')) closePop();
    if (e.target.closest('.col-transcript')) activeSide = 'Left';
    if (e.target.closest('.col-revision')) activeSide = 'Right';
  });
  for (const btn of all('[data-audio]')) btn.onclick = () => { audioTarget = btn.dataset.audio; $('audioFile').click(); };
  $('audioFile').onchange = async e => {
    const file = e.target.files[0], id = task().id;
    if (!file) return;
    e.target.value = '';
    const data = await api('/api/tasks/upload?audio=1', 'POST', file);
    if (task()?.id !== id) return;
    $(audioTarget).value = data.path;
    $(audioTarget).dispatchEvent(new Event('change'));
  };
  $('btnTranscribe').addEventListener('choose-local',async()=>{
    const current=task();
    await flush();
    if(!current||task()?.id!==current.id)return;
    if (task().transcript && !await askConfirm({title:'在本机重新识别？',message:'原稿会保留，本次识别结果另存副本。',confirmText:'在本机重转'})) return;
    if (task()?.id!==current.id) return;
    await api(base()+'/transcribe','POST',{providerId:'local',allowUpload:false,full:true,...version()});
  });
  $('btnTranscribe').onclick = async () => {
    await flush();
    const current = task();
    const revision = version();
    const info = await api('/api/status');
    if (task()?.id !== current.id) return;
    const local = info.asr.providers.find(p => p.mode === 'local');
    const cloud=info.asr.providers.find(p=>p.id==='doubao');
    if(info.asr.defaultProviderId==='doubao' && cloud?.configured && !current.transcript &&
       state.status?.asr?.defaultProviderId==='doubao'){
      return api(base()+'/transcribe','POST',{providerId:'doubao',full:true,...revision});
    }
    const note=current.transcript?'重转会新建副本，保留原稿和已有选段。':'';
    const localButton=local?.configured?'<button class="btn-outline-sm" id="localAsr">本机识别</button>':'';
    const cloudButton=cloud?.configured?'<button class="btn-export-primary" id="cloudAsr">同意上传音频并用豆包识别</button>':'';
    dialog('口播转文字', `<p>原片时长 ${time(current.media.durationMs)}。${note}</p>
      <p class="muted">${localButton?'本机识别在这台电脑上完成。':'本机模型尚未配置。'}</p>
      <p class="muted">${cloudButton?'豆包录音文件识别 2.0 会把这条视频的音频暂存到你的私有桶，完成后尝试删除。识别及存储按你的火山引擎账号计费。':'需要豆包识别时，请让助手帮你配置火山引擎账号。'}</p>
      <div class="modal-actions">${localButton}${cloudButton}</div>`);
    const run = async (providerId) => {
      $('dialog').close();
      if(task()?.id!==current.id)return;
      await api(base()+'/transcribe','POST',{providerId,full:true,allowUpload:providerId==='doubao',...revision});
    };
    if(localButton)$('localAsr').onclick=()=>run('local');
    if(cloudButton)$('cloudAsr').onclick=()=>run('doubao');
  };
  async function imported(d) {
    visible('importModal', false);
    $('importPathInput').value = $('importNameInput').value = '';
    $('taskFilter').value = '';
    await select(d.task.id); await loadTasks();
    toast('导入完成，可预览画面或开始口播转文字。');
  }
  async function upload(file) {
    if (!file) return;
    toast('正在导入 ' + file.name);
    await imported(await api('/api/tasks/upload?name=' + encodeURIComponent($('importNameInput').value), 'POST', file));
  }
  $('btnReview').onclick = async () => {
    await flush(); player.pause();
    const d = state.detail, id = task().id, revision = task().updatedAtMs;
    const points = reviewPoints(d.plan.segments,d.subtitles);
    const missing = blocks().filter(b => !b.matchedRange).length;
    const length = d.plan.summary.outputDurationMs;
    const lines = points.map((p,i) =>
      '<button data-check="' + i + '"><strong>▶ ' + clock(p.atMs) + '</strong><span>' +
      html(p.type) + '</span><small>' + html(p.text.slice(0,32)) + '</small></button>').join('');
    const body = dialog('检查剪点', '<p>原片 ' + time(d.task.media.durationMs) + '　→　' +
      (blocks().length ? '成片 ' : '未选段，保留原片 ') + time(length) + '　·　' + d.subtitles.length + ' 条字幕</p>' +
      (missing ? '<p>有 ' + missing + ' 段尚未匹配，先处理这些段落。</p>' : '') +
      '<p class="muted">标记短剪点、短字幕、重复用段和调序。点击试听前后各约两秒，提示只供复核。</p>' +
      '<div class="review-items">' + (lines || '<p>没有发现上述情况。请再听开头、收尾并核实专名和数字。</p>') + '</div>' +
      '<div class="modal-actions"><button id="checkFirst" class="btn-outline-sm">听开头</button>' +
      '<button id="checkLast" class="btn-outline-sm">听结尾</button></div>');
    function listen(a,b) {
      $('dialog').close();
      if (task()?.id!==id || task()?.updatedAtMs!==revision) return toast('任务有变化，请重新检查。');
      player.audition(Math.max(0,a),Math.min(length,b));
    }
    for (const btn of all('[data-check]',body)) btn.onclick = () => {
      const p=points[Number(btn.dataset.check)];
      listen(p.atMs-2000,p.atMs+Math.min(p.durationMs,1800)+2000);
    };
    $('checkFirst').onclick=()=>listen(0,5500);
    $('checkLast').onclick=()=>listen(length-5500,length);
  };
  $('btnImport').onclick = () => visible('importModal', true);
  $('btnCloseImport').onclick = () => visible('importModal', false);
  $('btnPickUpload').onclick = $('dropzone').onclick = () => $('fileInput').click();
  $('fileInput').onchange = e => { const f = e.target.files[0]; e.target.value = ''; return upload(f); };
  $('btnConfirmImportPath').onclick = async () => imported(await api('/api/tasks/import-path','POST',{
    mediaPath: $('importPathInput').value.trim(), name: $('importNameInput').value.trim(),
  }));
  window.addEventListener('dragover', e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); });
  window.addEventListener('drop', e => {
    if (!e.dataTransfer.files.length) return;
    e.preventDefault(); upload(e.dataTransfer.files[0]);
  });
  $('loadText').onclick = () => $('pickText').click();
  $('pickText').onchange = async e => {
    const f = e.target.files[0], id = task()?.id;
    if (!f) return;
    e.target.value = '';
    let t = await f.text();
    if (/\.srt$/i.test(f.name)) t = t.replace(/\r/g, '').split(/\n\s*\n/).map(group =>
      group.split('\n').slice(group.includes('-->') ? group.split('\n').findIndex(s => s.includes('-->')) + 1 : 0).join(' ')).join('\n');
    if (!t.trim() || id !== task()?.id) return;
    if (blocks().length && !(await askConfirm({
      title: '导入稿件替换当前剪辑稿',
      message: `将用「${f.name}」中的文字替换当前已选的 ${blocks().length} 段剪辑稿，并自动匹配时间轴。此操作可撤销。`,
      confirmText: '导入并替换',
    }))) return;
    if (id !== task()?.id) return;
    await save('cut-draft', { fullText: t.replace(/\r\n?/g, '\n'), allowPartial: true });
  };
  const divider = $('divider'), bench = $('workbench');
  divider.onpointerdown = e => {
    divider.setPointerCapture(e.pointerId);
    divider.onpointermove = p => {
      const r = bench.getBoundingClientRect();
      bench.style.setProperty('--split', Math.min(65, Math.max(35, (p.clientX - r.left) / r.width * 100)) + '%');
    };
    divider.onlostpointercapture = () => { divider.onpointermove = null; };
  };
  divider.ondblclick = () => bench.style.removeProperty('--split');
  window.addEventListener('keydown', e => {
    if (e.isComposing || anyDialogOpen() || e.target?.closest?.('dialog')) return;
    const modal = document.querySelector('.modal:not(.hidden)');
    if (e.key === 'Escape') {
      if (modal) { modal.classList.add('hidden'); player.pause(); }
      else if (document.querySelector('.popover:not(.hidden)')) closePop();
      else if (edit.hasPick()) edit.cancel();
      else if (player.shown()) player.show(false);
      return;
    }
    if (modal) return;
    const key = e.key.toLowerCase();
    if (e.metaKey || e.ctrlKey) {
      if (key === 'f') {
        e.preventDefault(); $('find' + (activeSide === 'Right' && state.mode === 'subtitles' ? 'Sub' : activeSide)).click();
      } else if (key === 'b') { e.preventDefault(); $('sidebarToggle').click(); }
      else if (key === 'z' && !editable(e.target)) { e.preventDefault(); $(e.shiftKey ? 'redo' : 'undo').click(); }
      return;
    }
    if (editable(e.target) || e.altKey) return;
    if (key === '?' || key === '？') return help();
    if (!task()) return;
    if (key === ' ') { e.preventDefault(); player.toggle(); }
    if (!player.shown()) return;
    if (key === '[' || key === ']') player.boundary(key === '[' ? -1 : 1);
    if (key === 'arrowleft' || key === 'arrowright') {
      e.preventDefault();
      const dir = key === 'arrowleft' ? -1 : 1;
      if (e.shiftKey) player.shift(dir * 5000); else player.step(dir);
    }
  });
}
