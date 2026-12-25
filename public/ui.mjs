export const $ = id => document.getElementById(id);
export const all = (selector, root = document) => [...root.querySelectorAll(selector)];
export const visible = (id, value) => $(id).classList.toggle('hidden', !value);
export const html = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export const pad = n => String(n).padStart(2, '0');
export function time(ms) {
  const s = Math.floor(Math.max(ms || 0, 0) / 1000);
  return `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}
export const clock = ms => time(ms) + '.' + String(Math.floor(ms || 0) % 1000).padStart(3, '0');
export const state = {
  detail: null, tasks: [], mode: 'cut',
  manuscript: localStorage.getItem('cut-view-mode') === 'manuscript',
  view: 'corrected',
  dirty: false, conflict: false, busy: 0, status: null,
};
export const task = () => state.detail?.task;
export const blocks = () => task()?.cutDraft?.blocks || [];
export const transcript = () => state.view === 'raw' ? task()?.transcript : state.detail?.effectiveTranscript;
export const textValue = () => task()?.cutDraft?.manuscript ?? blocks().map(b => b.text).join('\n');
export const base = (id = task()?.id) => '/api/tasks/' + encodeURIComponent(id);
export const editable = el => el?.matches('textarea,input,select,[contenteditable=true]');
export const buttons = (id, active, key = 'mode') => {
  for (const b of all('#' + id + ' button')) b.classList.toggle('active', b.dataset[key] === active);
};

let messageTimer;
export function toast(message, duration = 3400) {
  $('toast').textContent = message;
  visible('toast', true);
  clearTimeout(messageTimer);
  messageTimer = setTimeout(() => visible('toast', false), duration);
}

export async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('已复制到剪贴板'); }
  catch { dialog('选择并复制内容', `<textarea class="pop-input" rows="10" readonly>${html(text)}</textarea>`); }
}

export async function api(url, method = 'GET', data, signal) {
  const file = data instanceof File;
  const response = await fetch(url, { method, signal, headers: file
    ? { 'X-File-Name': encodeURIComponent(data.name) }
    : data ? { 'Content-Type': 'application/json' } : {},
    body: file ? data : JSON.stringify(data) });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || '操作失败'), { code: result.code });
  return result;
}

export function dialog(title, body) {
  $('dialogTitle').textContent = title;
  $('dialogBody').innerHTML = body;
  $('dialog').showModal();
  return $('dialogBody');
}

export const anyDialogOpen = () => Boolean(document.querySelector('dialog[open]'));

let settleActionDialog = null;

export function closeActionDialog(result = null) {
  const dlg = $('actionDialog');
  const finish = settleActionDialog;
  settleActionDialog = null;
  if (dlg?.open) dlg.close();
  if (finish) finish(result);
}

function openActionDialog({
  title,
  message = '',
  mode = 'confirm',
  value = '',
  placeholder = '',
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
}) {
  if (settleActionDialog) closeActionDialog(mode === 'prompt' ? null : false);
  const dlg = $('actionDialog');
  const titleEl = $('actionDialogTitle');
  const descEl = $('actionDialogDesc');
  const inputEl = $('actionDialogInput');
  const cancelBtn = $('actionDialogCancel');
  const confirmBtn = $('actionDialogConfirm');
  const closeBtn = $('actionDialogClose');

  titleEl.textContent = title || '请确认';
  descEl.textContent = message;
  visible('actionDialogDesc', Boolean(message));

  const isPrompt = mode === 'prompt';
  visible('actionDialogInput', isPrompt);
  if (isPrompt) {
    inputEl.value = value ?? '';
    inputEl.placeholder = placeholder;
  } else {
    inputEl.value = '';
  }

  cancelBtn.textContent = cancelText;
  confirmBtn.textContent = confirmText;
  confirmBtn.className = danger ? 'btn-danger-solid' : 'btn-export-primary';
  const syncValid = () => {
    confirmBtn.disabled = isPrompt && !inputEl.value.trim();
  };
  syncValid();

  return new Promise(resolve => {
    let settled = false;
    const done = val => {
      if (settled) return;
      settled = true;
      settleActionDialog = null;
      inputEl.oninput = null;
      inputEl.onkeydown = null;
      if (dlg.open) dlg.close();
      resolve(val);
    };
    settleActionDialog = val => done(val ?? (isPrompt ? null : false));

    const cancel = () => done(isPrompt ? null : false);
    const submit = () => {
      if (isPrompt) {
        const trimmed = inputEl.value.trim();
        if (!trimmed) return;
        done(trimmed);
      } else {
        done(true);
      }
    };

    cancelBtn.onclick = cancel;
    closeBtn.onclick = cancel;
    confirmBtn.onclick = submit;
    dlg.onclick = e => { if (e.target === dlg) cancel(); };
    dlg.onclose = () => done(isPrompt ? null : false);

    if (isPrompt) {
      inputEl.oninput = syncValid;
      inputEl.onkeydown = e => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          submit();
        }
      };
    }

    dlg.showModal();
    if (isPrompt) {
      inputEl.focus();
      inputEl.select();
    } else {
      confirmBtn.focus();
    }
  });
}

export function askConfirm(options) {
  const cfg = typeof options === 'string' ? { title: '请确认', message: options } : options;
  return openActionDialog({ ...cfg, mode: 'confirm' });
}

export function askPrompt(options) {
  const cfg = typeof options === 'string' ? { title: options } : options;
  return openActionDialog({ confirmText: '保存', ...cfg, mode: 'prompt' });
}

export function scrollToHit(el, parent, force = false) {
  if (!el || !parent?.offsetHeight) return;
  const rect = el.getBoundingClientRect(), box = parent.getBoundingClientRect();
  if (force || rect.top < box.top + 12 || rect.bottom > box.bottom - 12) {
    parent.scrollTop += rect.top - box.top - box.height * .36;
  }
}

export const version = () => ({ expectedUpdatedAtMs: task().updatedAtMs });
export const serialize = b => b.matchedRange ? {
  id: b.id, fromWordId: b.matchedRange.fromWordId, toWordId: b.matchedRange.toWordId,
  pauseSplitPolicy: b.pauseSplitPolicy,
} : { id: b.id, text: b.text, pauseSplitPolicy: b.pauseSplitPolicy };
