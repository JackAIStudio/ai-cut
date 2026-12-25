import { $, all, api, blocks, html, state, task, toast, visible } from './ui.mjs';
import { formatDb, taskVoice } from './audio-preview.mjs';

const fields = [
  ['selectAudioLoudness', 'audioLoudness'],
  ['selectAudioEnhance', 'audioEnhance'],
];
const controls = ['audioEnhance', 'audioLoudness', 'audioGainDb'];
const names = { off: '关', standard: '标准', deep: '深度', lufs14: '−14 LUFS', lufs12: '−12 LUFS' };
let scope, owner;
const localBlock = () => scope && blocks().find(b => b.id === scope);
const optionsOf = a => Object.fromEntries(controls.map(k => [k, a[k]]));

function describe(a, local = false) {
  const effects = [];
  if (a.audioEnhance && a.audioEnhance !== 'off') effects.push(a.audioEnhance === 'deep' ? '深度降噪' : '降噪');
  else if (local && a.audioEnhance === 'off') effects.push('降噪关');
  if (a.audioLoudness && a.audioLoudness !== 'off') effects.push(names[a.audioLoudness]);
  else if (local && a.audioLoudness === 'off') effects.push('拉齐关');
  if (a.audioGainDb) effects.push(formatDb(a.audioGainDb));
  return effects;
}

export function voiceButton(block, i) {
  const a = block.audio;
  const changes = a ? describe(a, true) : [];
  const label = '第 ' + (i + 1) + ' 段声音';
  const text = changes.length > 1 ? '已微调' : changes[0] || '';
  return `<button type="button" class="icon-chip voice-button ${a ? 'active' : ''}" data-act="voice"
    aria-controls="popoverAudio" aria-pressed="false" aria-label="${label}"
    title="${label} · ${html(changes.join(' · ') || '跟随全稿')}">
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
      <path d="M2 6v4M5 3v10M8 1.5v13M11 4v8M14 6v4"/>
    </svg>${html(text)}</button>`;
}

function highlight() {
  for (const el of all('#cutList .cut-block')) {
    const selected = scope === el.dataset.id;
    el.classList.toggle('voice-selected', selected);
    el.querySelector('.voice-button')?.setAttribute('aria-pressed', String(selected));
  }
}
export function closeVoicePanel() {
  if (!owner) return;
  scope = owner = null;
  highlight();
  visible('popoverAudio', false);
}
function gainLabel(value) {
  $('audioGainLabel').textContent = formatDb(value);
  $('rangeAudioGain').setAttribute('aria-valuetext', formatDb(value));
  for (const b of all('#audioGainPresets button')) b.classList.toggle('active', Number(b.dataset.gain) === value);
}

export function renderVoicePanel() {
  const t = task();
  if (!t) return closeVoicePanel();
  const a = taskVoice(t);
  if (owner && (owner !== t.id || (scope && (!localBlock()?.matchedRange || a.replaceAudioPath))))
    closeVoicePanel();
  const b = localBlock(),
    local = Boolean(b),
    v = local ? b.audio || {} : a;
  const extras = [a.bgmPath ? '已配乐' : '', a.replaceAudioPath ? '已替换配音' : ''].filter(Boolean);
  const base = describe(a);
  if (a.tuned) base.push(a.tuned + ' 段已调');
  const label = a.tuned
    ? a.tuned + ' 段已调'
    : a.replaceAudioPath
      ? '替声'
      : base.join(' ').replace(' LUFS', '') || (a.bgmPath ? '配乐' : '原声');
  $('lblAudioMode').textContent = label;
  $('btnAudioPopover').title = [...base, ...extras].join(' · ') || '保留原声';
  $('audioScope').textContent = local
    ? '仅第 ' + (blocks().indexOf(b) + 1) + ' 段'
    : a.replaceAudioPath
      ? '替换配音'
      : '全稿声音';
  $('audioScopeState').textContent = local
    ? b.audio
      ? '已微调'
      : '跟随全稿'
    : a.tuned
      ? a.tuned + ' 段已调'
      : a.hasEffect
        ? '已调整'
        : '原声';
  $('audioExcerpt').textContent = b?.text || '';
  $('audioGainName').textContent = local ? '本段微调' : '全稿音量';
  $('audioExtraState').textContent = extras.join(' · ');
  for (const id of ['audioBack', 'audioExcerpt', 'audioLocalActions']) visible(id, local);
  visible('audioGlobalActions', !local);
  for (const [id, key] of fields) {
    const select = $(id);
    if (select.options[0]?.value === 'inherit') select.remove(0);
    if (local) select.add(new Option('跟随全稿 · ' + names[a[key]], 'inherit'), 0);
    select.value = v[key] ?? 'inherit';
  }
  $('rangeAudioGain').value = v.audioGainDb || 0;
  gainLabel(v.audioGainDb || 0);
  const defaults = state.detail.audioDefaults;
  const same = defaults && controls.every(k => defaults[k] === a[k]);
  $('audioInherit').disabled = !b?.audio;
  $('saveVoiceDefault').textContent = same ? '✓ 已设为我的默认' : defaults ? '更新我的默认' : '设为我的默认';
  $('saveVoiceDefault').disabled = Boolean(same || (!defaults && !describe(a).length));
  $('saveVoiceDefault').title = '以后手动或由智能体导入的素材都会沿用全稿音量、响度和降噪。不保存单段调整、配乐和配音。';
  visible('clearVoiceDefault', !!defaults);
  $('resetAudio').title = '清除本任务的全稿、逐段声音设置和配乐配音。可撤销，不改个人默认。';
  $('resetAudio').disabled = !a.hasEffect && !describe(a).length && !blocks().some(b => b.audio);
  const hint = local
    ? '只调本段，微调值会叠加到全稿音量（' + formatDb(a.audioGainDb) + '）上。'
    : a.replaceAudioPath
      ? '按整条替换配音处理。清除配音后恢复原片的分段微调。'
      : blocks().length
        ? '开启后按剪辑稿逐段拉齐，保留单段设置。'
        : '开启后按整条原片拉齐响度。';
  const fallback =
    (v.audioEnhance ?? a.audioEnhance) === 'deep' && state.status?.presets?.deepFilterAvailable === false;
  $('voiceHint').textContent = hint + '录音里的环境声也会随音量变化。' + (fallback ? ' 本机将使用加强降噪。' : '');
  highlight();
}

function interval(id) {
  const selected = state.detail.plan?.segments.filter(s => s.sourceBlockId === id);
  if (!selected?.length) throw new Error('片段已变化，请重新选择。');
  return [selected[0].outputStartMs, selected.at(-1).outputEndMs];
}

export function bindVoicePanel({ patch, player, flush, closePop }) {
  const panel = $('popoverAudio');
  function position() {
    if (!owner) return;
    const rect = $('btnAudioPopover').getBoundingClientRect();
    const card = $('cutList').querySelector('.voice-selected')?.getBoundingClientRect();
    // Open alongside the text where there is room. Keep the selected card visible.
    const beside = card && card.left > panel.offsetWidth + 20;
    const right = beside ? innerWidth - card.left + 10 : scope ? 18 : innerWidth - rect.right;
    const bottom = beside
      ? Math.max(innerHeight - rect.top + 8, innerHeight - card.top - panel.offsetHeight)
      : innerHeight - rect.top + 8;
    panel.style.bottom = Math.max(8, Math.min(innerHeight - panel.offsetHeight - 8, bottom)) + 'px';
    panel.style.right = Math.max(8, Math.min(innerWidth - panel.offsetWidth - 8, right)) + 'px';
  }
  function open(id) {
    const same = owner && scope === id;
    closePop();
    if (same || !task()) return;
    if (id && task().exportSettings.replaceAudioPath)
      return toast('当前已替换整条配音。清除替换配音后可调整原片各段声音。');
    if (id && !task().media.hasAudio) return toast('原片没有人声轨。');
    owner = task().id;
    scope = id;
    $('audioExtras').open = Boolean(task().exportSettings.bgmPath || task().exportSettings.replaceAudioPath);
    renderVoicePanel();
    visible('popoverAudio', true);
    position();
    panel.scrollTop = 0;
    player.warmupAudio();
  }
  $('btnAudioPopover').onclick = () => open(null);
  $('audioBack').onclick = () => open(null);
  $('cutList').addEventListener('click', e => {
    const button = e.target.closest('[data-act=voice]');
    if (button) open(button.closest('.cut-block').dataset.id);
  });
  window.addEventListener('resize', position);
  new ResizeObserver(position).observe(panel);

  async function change(settings) {
    const id = scope;
    player.enableAudioFx();
    try {
      await patch(id ? { blockAudio: [{ id, settings }] } : { exportSettings: settings });
      player.warmupAudio();
    } catch (err) {
      renderVoicePanel();
      player.setDetail(state.detail);
      throw err;
    }
  }
  for (const [id, key] of fields)
    $(id).onchange = e => {
      change({ [key]: e.target.value === 'inherit' ? null : e.target.value });
    };
  $('rangeAudioGain').oninput = e => {
    const value = e.target.valueAsNumber;
    gainLabel(value);
    player.enableAudioFx();
    const local = localBlock();
    player.setLiveAudio({
      audioGainDb: value,
      ...(local && { previousDb: local.audio?.audioGainDb || 0, interval: interval(scope) }),
    });
  };
  $('rangeAudioGain').onchange = e => change({ audioGainDb: e.target.valueAsNumber });
  $('audioGainPresets').onclick = e => {
    const btn = e.target.closest('[data-gain]');
    if (btn) change({ audioGainDb: Number(btn.dataset.gain) });
  };
  $('audioInherit').onclick = () => {
    if (scope) change(null);
  };
  $('resetAudio').onclick = async () => {
    await patch({ resetAudio: true });
    $('audioExtras').open = false;
    toast('已恢复本稿原声，单段设置、配乐和替换配音已清除。可撤销。');
  };
  async function defaults(clear) {
    const id = task().id;
    await flush();
    if (id !== task()?.id) return;
    const settings = clear ? null : optionsOf(taskVoice(task()));
    const data = await api('/api/audio-defaults', 'PUT', { settings });
    if (state.detail) {
      state.detail.audioDefaults = data.audioDefaults;
      renderVoicePanel();
    }
    toast(clear ? '已取消个人默认，新任务将保留原声。' : '已保存全稿人声偏好，仅用于新任务。');
  }
  $('saveVoiceDefault').onclick = () => defaults(false);
  $('clearVoiceDefault').onclick = () => defaults(true);
  async function listen(margin) {
    const id = scope,
      t = owner;
    await flush();
    if (!id || task()?.id !== t || id !== scope) return;
    const [start, end] = interval(id);
    player.audition(
      Math.max(0, start - margin),
      Math.min(state.detail.plan.summary.outputDurationMs, end + margin),
    );
    position();
  }
  $('audioListenBlock').onclick = () => listen(0);
  $('audioListenEdges').onclick = () => listen(1000);
}
