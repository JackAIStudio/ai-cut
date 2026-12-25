import { voiceButton } from './voice-panel.mjs';
import { $, all, state, task, blocks, transcript, html, visible, time, clock, toast, copy, api, base, serialize, askConfirm, closeActionDialog } from './ui.mjs';
import { excise, mapSource, letters, wordStream, manuscriptLines } from './anchors.mjs';
import { currentCues } from './reading.mjs';

export function editor({ save, flush, player, render }) {
  const selected = new Set();
  let pending, first, range, drag, editWord, captionId, occ, timer;
  let cardFirst = null, cardPick = null, suppressCardClick = false, editingCard = null;
  const mark = () => {
    for (const chip of all('.word-chip')) {
      const j = +chip.dataset.word;
      chip.classList.toggle('picked', !!range && j >= range.a && j <= range.b);
    }
  };
  function clearCardSelection() {
    cardFirst = null;
    cardPick = null;
    visible('cardSelectionBar', false);
    for (const el of all('.cut-word.picked')) el.classList.remove('picked');
  }
  function closeCardEdit(rerender = false) {
    if (!editingCard) return;
    editingCard = null;
    if (rerender) cards();
  }
  function clear() {
    first = null; range = null; visible('selectionBar', false); mark();
  }
  function cancel() {
    const wasEditing = Boolean(editingCard);
    editingCard = null;
    clear(); clearCardSelection(); pending = null; visible('insertBar', false);
    if (wasEditing) cards();
  }
  function reset() {
    editingCard = null;
    closeActionDialog();
    cancel(); selected.clear(); $('cardFilter').value = 'all';
    for (const el of all('.modal')) el.classList.add('hidden');
    clearTimeout(timer);
  }
  function pick(start, end) {
    const a = Math.min(start, end), b = Math.max(start, end);
    const words = transcript().words.slice(a, b + 1);
    range = { a, b, text: words.map(w => w.text + (w.punctuation || '')).join(''),
      begin: words[0].beginMs, end: words.at(-1).endMs };
    $('selectionPreview').textContent = `${time(range.begin)}–${time(range.end)} · ${range.text}`;
    $('btnAddSelectedRange').textContent = pending ? pending.replace ? '替换此段' : '插入此处' : '+ 加入剪辑稿';
    visible('selectionBar', true); mark();
  }
  function updateSelection() {
    $('removeSelected').disabled = $('clearSelected').disabled = !selected.size;
    $('removeSelected').textContent = selected.size ? `删除所选 (${selected.size})` : '删除所选';
    for (const card of all('.cut-block')) card.querySelector('input').checked = selected.has(card.dataset.id);
  }
  async function commit(next, message) {
    await save('cut-draft', { blocks: next, allowPartial: true });
    cancel(); selected.clear(); updateSelection();
    if (message) toast(message);
  }
  async function add(a, b) {
    const t = transcript();
    if (!t?.words[a] || !t.words[b]) return;
    const pair = { fromWordId: t.words[a].id, toWordId: t.words[b].id };
    await flush();
    const list = blocks().map(serialize);
    let idx = pending ? list.findIndex(item => item.id === pending.id) : list.length;
    if (idx < 0) return cancel();
    if (pending?.replace) {
      list[idx] = { ...pair, id: list[idx].id, pauseSplitPolicy: list[idx].pauseSplitPolicy };
    } else list.splice(idx + (pending?.after ? 1 : 0), 0, pair);
    await commit(list, '已更新剪辑稿');
  }
  $('cancelInsert').onclick = cancel;
  $('btnClearSelection').onclick = clear;
  $('btnPlaySelectedRange').onclick = () => range && player.source(range.begin, range.end);
  $('copyRange').onclick = () => range && copy(range.text);
  $('btnAddSelectedRange').onclick = () => range && add(range.a, range.b);
  const body = $('transcriptBody');
  body.onmousedown = e => {
    clearTimeout(timer);
    if (e.shiftKey && e.target.closest('.word-chip')) e.preventDefault();
  };
  body.onmouseup = e => {
    const selection = window.getSelection();
    if (e.shiftKey || e.detail > 1 || selection.isCollapsed || !body.contains(selection.anchorNode)
      || !body.contains(selection.focusNode)) return;
    const picked = all('.word-chip', body).filter(c => selection.containsNode(c, true));
    if (picked.length) {
      first = +picked[0].dataset.word;
      pick(first, +picked.at(-1).dataset.word);
    }
  };
  body.onclick = e => {
    const btn = e.target.closest('[data-add]');
    if (btn) {
      const tr = transcript(), ids = tr.sentences[+btn.dataset.add].wordIds;
      return add(tr.words.findIndex(w => w.id === ids[0]), tr.words.findIndex(w => w.id === ids.at(-1)));
    }
    if (e.target.dataset.start) return player.source(+e.target.dataset.start);
    const j = Number(e.target.dataset.word);
    if (!Number.isInteger(j)) return;
    if (e.shiftKey) {
      window.getSelection().removeAllRanges();
      first ??= j; pick(first, j);
      return;
    }
    if (!window.getSelection().isCollapsed || e.detail > 1) return;
    clear();
    const w = transcript().words[j];
    timer = setTimeout(() => player.source(e.altKey ? w.endMs - 1 : w.beginMs, null, !e.altKey), 175);
  };
  function openWordModal(j) {
    if (!Number.isInteger(j)) return;
    const effWord = state.detail?.effectiveTranscript?.words?.[j];
    const raw = task()?.transcript?.words?.[j];
    if (!effWord || !raw) return;
    clearTimeout(timer); clear(); clearCardSelection(); player.pause();
    editWord = effWord;
    $('wordModalMeta').textContent = `原文「${raw.text}」 · ${clock(raw.beginMs)} – ${clock(raw.endMs)}`;
    $('wordEditInput').value = editWord.text;
    visible('wordModal', true);
    $('wordEditInput').focus();
    $('wordEditInput').select();
  }
  body.ondblclick = e => {
    const j = Number(e.target.dataset.word);
    if (Number.isInteger(j)) openWordModal(j);
  };
  async function correct(text) {
    state.view = 'corrected';
    await save('corrections', { corrections: [{ wordId: editWord.id, text }] });
    visible('wordModal', false); toast('已更新逐字稿和对应字幕');
  }
  $('btnSaveWord').onclick = () => correct($('wordEditInput').value.trim());
  $('btnHideWord').onclick = () => correct('');
  $('btnCloseWord').onclick = () => visible('wordModal', false);
  $('wordEditInput').onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) $('btnSaveWord').click(); };

  function renderCardWords(b, effWords, effIndex) {
    const r = b.matchedRange;
    if (!r || !effWords?.length) return html(b.text);
    const startIdx = effIndex.get(r.fromWordId);
    const endIdx = effIndex.get(r.toWordId);
    if (startIdx === undefined || endIdx === undefined || endIdx < startIdx) return html(b.text);
    let last = '';
    const pieces = [];
    for (let j = startIdx; j <= endIdx; j++) {
      const w = effWords[j];
      const label = w.text ? w.text + (w.punctuation || '') : '∅';
      const space = /[a-zA-Z0-9]$/.test(last) && /^[a-zA-Z0-9]/.test(label) ? ' ' : '';
      last = label;
      const cls = ['cut-word', !w.text && 'hidden-word'].filter(Boolean).join(' ');
      pieces.push(`${space}<span class="${cls}" data-block-id="${html(b.id)}" data-word-id="${html(w.id)}" data-widx="${j}" title="单击跳播 · 双击改字 · ${clock(w.beginMs)} – ${clock(w.endMs)}">${html(label)}</span>`);
    }
    return pieces.join('');
  }

  function canMatchLine(stream, text) {
    const needle = letters(text);
    if (!stream.joined || !needle) return false;
    const { joined, positions } = stream;
    for (let idx = joined.indexOf(needle); idx !== -1; idx = joined.indexOf(needle, idx + 1)) {
      const end = idx + needle.length;
      if (positions[idx - 1] === positions[idx] || positions[end] === positions[end - 1]) continue;
      return true;
    }
    return false;
  }

  function inspectCardDraft(rawText) {
    const rows = manuscriptLines(rawText);
    if (!rows.length) {
      return {
        empty: true,
        allMatched: false,
        hint: '请输入片段原话（如需移除此段请点右上角 ×）',
        tone: 'muted',
      };
    }
    const effWords = state.detail?.effectiveTranscript?.words || [];
    const stream = wordStream(effWords);
    let matchedCount = 0;
    for (const row of rows) {
      if (canMatchLine(stream, row.text)) matchedCount++;
    }
    if (matchedCount === rows.length) {
      return {
        empty: false,
        allMatched: true,
        hint: rows.length > 1
          ? `将拆分为 ${rows.length} 段并自动匹配时间轴 · Enter 保存`
          : '已匹配原片时间轴 · Enter 保存 / Shift+Enter 换行拆段',
        tone: 'ok',
      };
    }
    const missed = rows.length - matchedCount;
    return {
      empty: false,
      allMatched: false,
      hint: rows.length > 1
        ? `有 ${missed}/${rows.length} 段与逐字稿原话不一致（改识别错字请双击词）`
        : '与逐字稿原话不一致（删中间词请按 Shift+Enter 拆段；改识别错字请双击词）',
      tone: 'warn',
    };
  }

  function fitCardInput(el) {
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.max(66, Math.min(320, el.scrollHeight + 2)) + 'px';
  }

  function openCardEdit(b) {
    clearCardSelection();
    pending = null;
    visible('insertBar', false);
    editingCard = { id: b.id, draft: b.text || '', autoFocus: true };
    cards();
  }

  async function saveCardText(i) {
    const b = blocks()[i];
    if (!b || !editingCard || editingCard.id !== b.id || state.busy) return;
    const rows = manuscriptLines(editingCard.draft);
    if (!rows.length) return;
    if (rows.length === 1 && rows[0].text.trim() === (b.text || '').trim()) {
      closeCardEdit(true);
      return;
    }
    const replacements = rows.map((row, idx) => ({
      ...(idx === 0 ? { id: b.id } : {}),
      text: row.text.trim(),
      ...(b.audio && { audio: b.audio }),
      pauseSplitPolicy: b.pauseSplitPolicy,
    }));
    const next = blocks().map(serialize);
    next.splice(i, 1, ...replacements);
    editingCard = null;
    await commit(next, replacements.length > 1 ? `已拆分为 ${replacements.length} 段` : '已更新片段文字');
  }

  function cards() {
    clearCardSelection();
    const items = blocks();
    if (editingCard && !items.some(b => b.id === editingCard.id)) editingCard = null;
    visible('cardTools', items.length > 0);
    if ($('cardFilter').value === 'unmatched' && items.every(b => b.matchedRange)) $('cardFilter').value = 'all';
    const filter = $('cardFilter').value;
    const list = $('cutList');
    for (const id of selected) if (!items.some(b => b.id === id)) selected.delete(id);
    if (!items.length) {
      const hasTr = Boolean(transcript()?.words?.length);
      list.innerHTML = hasTr
        ? `<div class="empty-state cards-empty">
            <div class="cards-empty-title">还没有加入剪辑片段</div>
            <p class="muted">在左侧逐字稿点击句末 <strong>＋</strong> 或拖选任意文字即可加入这里；<br/>不选段直接导出会保留完整原片。</p>
            <div class="cards-empty-actions">
              <button type="button" class="btn-outline-sm" data-empty-act="all">全句导入</button>
              <button type="button" class="btn-outline-sm" data-empty-act="manuscript">切到全文粘贴</button>
              <button type="button" class="btn-outline-sm" data-empty-act="ai">让 AI 帮我剪辑</button>
            </div>
          </div>`
        : '<div class="empty-state">完成口播转文字后，可从左侧选句加入片段；也可以直接预览画面、调音量和导出。</div>';
      updateSelection(); mark();
      return;
    }
    const effWords = state.detail?.effectiveTranscript?.words || [];
    const effIndex = new Map(effWords.map((w, i) => [w.id, i]));
    list.innerHTML = items.map((b, i) => {
      const r = b.matchedRange, multi = r?.occurrenceCount > 1, preserve = b.pauseSplitPolicy === 'preserve';
      const isEditing = editingCard?.id === b.id;
      if (!isEditing && (filter === 'ok' && !r || filter === 'unmatched' && r || filter === 'multi' && !multi)) return '';
      const action = (key, label, extra = '') => `<button type="button" class="icon-chip ${extra}" data-act="${key}">${label}</button>`;
      if (isEditing) {
        const check = inspectCardDraft(editingCard.draft);
        return `<article class="cut-block editing ${r ? '' : 'unmatched'}" data-id="${html(b.id)}" data-i="${i}">
          <div class="cut-block-head">
            <div class="cut-block-head-left">
              <input type="checkbox" aria-label="选择第 ${i+1} 段" />
              <span class="drag-handle" aria-hidden="true">⋮⋮</span><strong>第 ${i+1} 段</strong>
              <span>${r ? time(r.beginMs) + '–' + time(r.endMs) : '未匹配'}</span>
            </div>
            <div class="cut-block-tools">
              <span class="editing-badge">编辑片段文字</span>
              ${action('del', '×', 'danger')}
            </div>
          </div>
          <div class="card-edit-wrap">
            <textarea class="card-edit-input" rows="2" spellcheck="false" aria-label="修改第 ${i+1} 段文字">${html(editingCard.draft)}</textarea>
            <div class="card-edit-bar">
              <span class="card-edit-hint tone-${check.tone}">${html(check.hint)}</span>
              <div class="card-edit-actions">
                <button type="button" class="btn-outline-sm" data-act="cancel-text">取消</button>
                <button type="button" class="btn-primary-xs" data-act="save-text" ${check.empty ? 'disabled' : ''}>保存</button>
              </div>
            </div>
          </div>
        </article>`;
      }
      return `<article class="cut-block ${r ? '' : 'unmatched'}" data-id="${html(b.id)}" data-i="${i}">
        <div class="cut-block-head" title="按住顶栏拖拽可调整片段顺序，单击空白处从段首播放">
          <div class="cut-block-head-left">
            <input type="checkbox" aria-label="选择第 ${i+1} 段" />
            <span class="drag-handle" aria-hidden="true">⋮⋮</span><strong>第 ${i+1} 段</strong>
            <span>${r ? time(r.beginMs) + '–' + time(r.endMs) : '未匹配'}</span>
          </div>
          <div class="cut-block-tools">
            ${multi ? action('take', `第 ${r.selectedOccurrence}/${r.occurrenceCount} 遍 ▾`, 'warn') : ''}
            ${!r ? action('text', '修改文字') : ''}
            ${action('replace', r ? '改选' : '去匹配', r ? '' : 'warn')}
            ${r ? action('pause', preserve ? '已保留停顿' : '保留停顿', preserve ? 'active' : '') + action('caption', '断行') : ''}
            ${r ? voiceButton(b, i) : ''}
            ${action('more', '•••')}${action('del', '×','danger')}
          </div>
        </div>
        <div class="cut-block-text">${renderCardWords(b, effWords, effIndex)}</div>
        <div class="extra hidden">${action('text','修改文字')}${action('before','上方插入')}${action('after','下方插入')}
          ${i ? action('up','上移') : ''}${i+1 < items.length ? action('down','下移') : ''}</div>
      </article>`;
    }).join('') || '<div class="empty-state">没有符合条件的片段</div>';
    const activeInput = list.querySelector('.card-edit-input');
    if (activeInput) {
      fitCardInput(activeInput);
      if (editingCard?.autoFocus) {
        editingCard.autoFocus = false;
        activeInput.focus();
        activeInput.setSelectionRange(activeInput.value.length, activeInput.value.length);
        activeInput.closest('.cut-block')?.scrollIntoView({ block: 'nearest' });
      }
    }
    updateSelection(); mark();
  }
  $('cardFilter').onchange = render;
  $('selectVisible').onclick = () => { for (const el of all('.cut-block')) selected.add(el.dataset.id); updateSelection(); };
  $('clearSelected').onclick = () => { selected.clear(); updateSelection(); };
  $('removeSelected').onclick = () => commit(blocks().filter(b => !selected.has(b.id)).map(serialize), '已删除所选片段，可撤销');
  function move(i, j) {
    const list = blocks().map(serialize);
    list.splice(j, 0, list.splice(i, 1)[0]);
    return commit(list);
  }
  const list = $('cutList');
  function selectCardRange(elA, elB) {
    const allWords = all('.cut-word', list);
    const idxA = allWords.indexOf(elA), idxB = allWords.indexOf(elB);
    if (idxA < 0 || idxB < 0) return clearCardSelection();
    const lo = Math.min(idxA, idxB), hi = Math.max(idxA, idxB);
    const pickedEls = allWords.slice(lo, hi + 1);
    const firstEl = pickedEls[0], lastEl = pickedEls.at(-1);
    const effWords = state.detail?.effectiveTranscript?.words || [];
    const wordA = effWords[+firstEl.dataset.widx], wordB = effWords[+lastEl.dataset.widx];
    const blockIdA = firstEl.dataset.blockId, blockIdB = lastEl.dataset.blockId;
    if (!wordA || !wordB) return clearCardSelection();
    const segments = state.detail?.plan?.segments || [];
    const from = mapSource(segments, wordA.beginMs, blockIdA);
    const to = mapSource(segments, wordB.endMs - 1, blockIdB);
    if (!from || !to) return clearCardSelection();
    clearCardSelection();
    cardFirst = firstEl;
    for (const el of pickedEls) el.classList.add('picked');
    const previewText = pickedEls.map(el => el.textContent).join('').slice(0, 22);
    cardPick = {
      start: from.outputMs,
      end: to.outputMs + 1,
      interval: { a: { blockId: blockIdA, word: wordA }, b: { blockId: blockIdB, word: wordB } },
    };
    $('cardSelectionInfo').textContent = `已选 ${((cardPick.end - cardPick.start) / 1000).toFixed(2)} 秒 · ${previewText}${pickedEls.length > 12 ? '…' : ''}`;
    visible('cardSelectionBar', true);
  }
  const resetDraggable = () => { for (const el of all('.cut-block[draggable="true"]', list)) el.draggable = false; };
  list.onpointerdown = e => {
    resetDraggable();
    const card = e.target.closest('.cut-block');
    if (!card || card.classList.contains('editing') || e.target.closest('.card-edit-wrap')) return;
    if (e.shiftKey && e.target.closest('.cut-word')) e.preventDefault();
    if (e.target.closest('.cut-block-head') && !e.target.closest('button,input')) {
      card.draggable = true;
    }
  };
  list.onpointerup = resetDraggable;
  list.ondragstart = e => {
    const el = e.target.closest('.cut-block');
    if (!el?.draggable) { e.preventDefault(); return; }
    drag = +el.dataset.i; el.classList.add('dragging'); e.dataTransfer.setData('text/plain', el.dataset.id);
  };
  list.ondragover = e => {
    if (drag == null) return;
    e.preventDefault(); all('.drag-over').forEach(el => el.classList.remove('drag-over'));
    e.target.closest('.cut-block')?.classList.add('drag-over');
  };
  list.ondragend = () => { drag = null; resetDraggable(); all('.cut-block').forEach(el => el.classList.remove('dragging','drag-over')); };
  list.ondrop = e => {
    if (drag == null) return;
    e.preventDefault();
    const el = e.target.closest('.cut-block');
    if (el && +el.dataset.i !== drag) move(drag, +el.dataset.i);
    resetDraggable();
  };
  list.onmouseup = e => {
    if (e.target.closest('.card-edit-wrap')) return;
    const selection = window.getSelection();
    if (e.shiftKey || e.detail > 1 || selection.isCollapsed || !list.contains(selection.anchorNode)
      || !list.contains(selection.focusNode)) return;
    const picked = all('.cut-word', list).filter(c => selection.containsNode(c, true));
    if (picked.length) {
      suppressCardClick = true;
      setTimeout(() => { suppressCardClick = false; }, 0);
      selectCardRange(picked[0], picked.at(-1));
      selection.removeAllRanges();
    }
  };
  list.addEventListener('input', e => {
    if (!e.target.matches('.card-edit-input') || !editingCard) return;
    editingCard.draft = e.target.value;
    fitCardInput(e.target);
    const wrap = e.target.closest('.card-edit-wrap');
    if (!wrap) return;
    const check = inspectCardDraft(editingCard.draft);
    const hintEl = wrap.querySelector('.card-edit-hint');
    if (hintEl) {
      hintEl.textContent = check.hint;
      hintEl.className = `card-edit-hint tone-${check.tone}`;
    }
    const saveBtn = wrap.querySelector('[data-act="save-text"]');
    if (saveBtn) saveBtn.disabled = check.empty;
  });
  list.addEventListener('keydown', e => {
    if (!e.target.matches('.card-edit-input')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeCardEdit(true);
      return;
    }
    if (e.key === 'Enter' && !e.isComposing && (!e.shiftKey || e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      const card = e.target.closest('.cut-block');
      if (card) saveCardText(+card.dataset.i);
    }
  });
  list.ondblclick = e => {
    if (e.target.closest('.card-edit-wrap,button,input')) return;
    const wordEl = e.target.closest('.cut-word');
    if (wordEl) openWordModal(Number(wordEl.dataset.widx));
  };
  $('btnCardPlayPhrase').onclick = () => cardPick && player.audition(cardPick.start, cardPick.end);
  $('btnCardClearSelection').onclick = clearCardSelection;
  $('btnCardRemovePhrase').onclick = async () => {
    if (!cardPick || state.busy) return;
    const { start, interval } = cardPick;
    const currentId = task()?.id;
    const next = excise(blocks(), interval, state.detail.effectiveTranscript.words);
    if (!next.length && !(await askConfirm({
      title: '清空全部剪辑片段',
      message: '当前选区覆盖了整篇剪辑稿，剪掉后将清空片段并回到完整原片状态（可撤销），确定吗？',
      confirmText: '确定剪掉',
      danger: true,
    }))) return;
    if (state.busy || task()?.id !== currentId) return;
    player.pause();
    await save('cut-draft', { blocks: next });
    clearCardSelection();
    if (next.length) player.cut(Math.max(0, start - 500));
    toast('已剪掉选区，受影响的片段已重新断行。可撤销。');
  };
  list.onclick = async e => {
    if (suppressCardClick) { suppressCardClick = false; return; }
    const emptyAct = e.target.closest('[data-empty-act]')?.dataset.emptyAct;
    if (emptyAct === 'all') return $('btnImportAllSentences').click();
    if (emptyAct === 'manuscript') return $('btnToggleManuscriptMode').click();
    if (emptyAct === 'ai') return $('btnCopyPrompt').click();

    const card = e.target.closest('.cut-block');
    if (!card) return;
    const i = +card.dataset.i, b = blocks()[i], act = e.target.closest('[data-act]')?.dataset.act;
    if (!b) return;
    if (e.target.matches('input[type="checkbox"]')) {
      if (e.target.checked) selected.add(b.id); else selected.delete(b.id);
      updateSelection(); return;
    }
    if (act === 'voice') return;
    if (act === 'cancel-text') { closeCardEdit(true); return; }
    if (act === 'save-text') { await saveCardText(i); return; }
    if (e.target.closest('.card-edit-wrap') || card.classList.contains('editing') && !act) return;
    const next = blocks().map(serialize);
    if (act === 'more') return card.querySelector('.extra')?.classList.toggle('hidden');
    if (act === 'up' || act === 'down') return move(i, i + (act === 'up' ? -1 : 1));
    if (act === 'del') {
      if (editingCard?.id === b.id) editingCard = null;
      next.splice(i, 1);
      return commit(next, '已删除，可撤销');
    }
    if (act === 'text') return openCardEdit(b);
    if (act === 'pause') {
      next[i].pauseSplitPolicy = b.pauseSplitPolicy === 'preserve' ? 'inherit' : 'preserve';
      return commit(next);
    }
    if (act === 'take') return takes(b);
    if (act === 'caption') return caption(b.id);
    if (['before','after','replace'].includes(act) || !b.matchedRange) {
      clear();
      pending = { id: b.id, replace: act !== 'before' && act !== 'after', after: act === 'after' };
      $('insertHint').textContent = `在左侧选词或点 +，${pending.replace ? '替换' : '插入为'}第 ${i + (pending.after ? 2 : 1)} 段`;
      visible('insertBar', true);
      body.scrollIntoView({ block: 'nearest' });
      return;
    }
    const wordEl = e.target.closest('.cut-word');
    if (wordEl) {
      if (e.shiftKey) {
        window.getSelection().removeAllRanges();
        cardFirst ??= wordEl;
        selectCardRange(cardFirst, wordEl);
        return;
      }
      if (!window.getSelection().isCollapsed) return;
      clearCardSelection();
      const w = state.detail?.effectiveTranscript?.words[+wordEl.dataset.widx];
      if (w) return player.word(w, b.id, !e.altKey, e.altKey);
    }
    clearCardSelection();
    const firstSeg = state.detail.plan.segments.find(s => s.sourceBlockId === b.id);
    if (firstSeg) player.cut(firstSeg.outputStartMs + b.matchedRange.beginMs - firstSeg.sourceStartMs, true);
  };

  async function takes(b) {
    const { matches } = await api(base() + '/match-candidates', 'POST', { text: b.text });
    occ = { id: b.id, matches };
    $('occList').innerHTML = matches.map((m, i) => `<div class="occ-item ${m.fromWordId === b.matchedRange.fromWordId ? 'current' : ''}">
      <span>第 ${i + 1} 遍 · ${clock(m.beginMs)} – ${clock(m.endMs)}</span>
      <button class="link-btn" data-play="${i}">试听</button>
      <button class="btn-outline-sm" data-pick="${i}">选用</button></div>`).join('');
    visible('occModal', true);
  }
  $('btnCloseOcc').onclick = () => { player.pause(); visible('occModal', false); };
  $('occList').onclick = async e => {
    const { play, pick } = e.target.dataset;
    const m = occ.matches[play ?? pick];
    if (!m) return;
    if (play !== undefined) return player.source(m.beginMs, m.endMs);
    const next = blocks().map(serialize), b = next.find(item => item.id === occ.id);
    b.fromWordId = m.fromWordId; b.toWordId = m.toWordId;
    player.pause(); await commit(next, '已切换重录遍次'); visible('occModal', false);
    player.word({ beginMs: m.beginMs }, b.id);
  };

  function captions() {
    const cues = currentCues(), isSource = $('subtitleView').value === 'source' || !blocks().length;
    $('subCountTag').textContent = cues.length + ' 条';
    const source = state.detail?.sourceBlock;
    const group = isSource ? source ? [source] : [] : blocks();
    const defaults = $('subtitleView').value === 'defaults';
    $('subtitleList').innerHTML = (defaults ? '<p class="muted">仅供对照。导出和预览使用已保存的断行。</p>' : '') +
      (group.map((b, idx) => {
        const rows = cues.filter(c => c.sourceBlockId === b.id);
        return `<div class="sub-group-head"><span>${isSource ? '原片' : '第 ' + (idx+1) + ' 段'} · ${!b.matchedRange ? '未匹配' : b.subtitleCues && !defaults ? '自定义断行' : '自动断行'}</span>
        ${b.matchedRange && !defaults ? `<button class="mini-link" data-edit="${html(b.id)}">编辑分段</button>` : ''}</div>` +
          rows.map(c => `<div class="sub-row" data-cue="${c.index}">
            <span class="sub-time">${clock(c.startMs)} → ${clock(c.endMs)}</span>
            <span class="sub-text">${html(c.text)}</span>
            <span class="sub-chars ${c.width > task().subtitleSettings.maxChars ? 'over' : ''}">${Math.ceil(c.width)} 字</span></div>`).join('');
      }).join('') || '<div class="empty-state">还没有可预览的字幕。</div>');
  }
  function caption(id) {
    const d = state.detail;
    captionId = id;
    const cues = id === 'full_source' ? d.sourceEditing : d.editingSubtitles;
    $('subEditArea').value = cues.filter(c => c.sourceBlockId === id).map(c => c.text).join('\n');
    $('subEditMeta').textContent = `每行最多 ${task().subtitleSettings.maxChars} 字，按回车断行。包括已隐藏的单行语气词，只调整断行。`;
    visible('subEditModal', true); $('subEditArea').focus();
  }
  $('subtitleView').onchange = render;
  $('subtitleList').onclick = e => {
    if (e.target.dataset.edit) return caption(e.target.dataset.edit);
    const row = e.target.closest('[data-cue]');
    if (!row) return;
    const cue = currentCues()[+row.dataset.cue - 1];
    if ($('subtitleView').value === 'source') player.source(cue.startMs);
    else player.cut(cue.startMs, true);
  };
  const saveCaption = async data => {
    await save('subtitles', { blocks: [{ blockId: captionId, ...data }] });
    visible('subEditModal', false); toast('已更新字幕断行');
  };
  $('btnSaveSubEdit').onclick = () => saveCaption({ lines: $('subEditArea').value.split('\n').map(l => l.trim()).filter(Boolean) });
  $('btnResetSubBlock').onclick = () => saveCaption({ reset: true });
  $('btnCloseSubEdit').onclick = () => visible('subEditModal', false);
  const clearAllCut = async () => {
    if (!blocks().length) return;
    const currentId = task()?.id;
    if (!(await askConfirm({
      title: '清空当前剪辑稿',
      message: '清空后将移除右侧所有片段并回到完整原片状态。此操作可随时撤销（⌘/Ctrl+Z）。',
      confirmText: '清空剪辑稿',
      danger: true,
    }))) return;
    if (task()?.id !== currentId) return;
    await commit([], '已清空剪辑稿');
  };
  $('btnClearCut').onclick = clearAllCut;
  $('btnCardClearCut').onclick = clearAllCut;
  $('btnImportAllSentences').onclick = async () => {
    const currentId = task()?.id;
    if (blocks().length && !(await askConfirm({
      title: '用全部句子替换剪辑稿',
      message: `将用左侧逐字稿的全部句子替换当前已选的 ${blocks().length} 段剪辑稿。此操作可撤销。`,
      confirmText: '确认替换',
    }))) return;
    if (task()?.id !== currentId || !transcript()?.sentences) return;
    await commit(transcript().sentences.filter(s => s.wordIds.length).map(s =>
      ({ fromWordId: s.wordIds[0], toWordId: s.wordIds.at(-1) })), '已导入全部句子');
  };
  return { cards, captions, reset, cancel, hasPick: () => !!(pending || range || cardPick || editingCard) };
}
