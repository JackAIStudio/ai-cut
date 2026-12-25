import { $, all, state, task, blocks, transcript, html, scrollToHit, toast, time, clock, askConfirm } from './ui.mjs';
import { manuscriptLines, lineSpans, letters, selectedInterval, mapSource, excise } from './anchors.mjs';

const area = $('fullTextArea'), mirror = $('paperMirror');
const syncScroll = () => { mirror.scrollTop = area.scrollTop; mirror.scrollLeft = area.scrollLeft; };
area.addEventListener('scroll', syncScroll);
function fitMirror() {
  if (!area.clientWidth) return;
  const css = getComputedStyle(area);
  mirror.style.width = (area.clientWidth + parseFloat(css.borderLeftWidth) + parseFloat(css.borderRightWidth)) + 'px';
  syncScroll();
}
new ResizeObserver(fitMirror).observe(area);

let spans = [], paperNodes = new Map(), chips = new Map(), lastNodes = [];
let wordIndex, used, lines;
export function indexWords() {
  const words = state.detail?.effectiveTranscript?.words || [];
  wordIndex = new Map(words.map((w, i) => [w.id, i]));
  used = new Set();
  for (const { matchedRange: r } of blocks()) {
    if (!r) continue;
    for (let j = wordIndex.get(r.fromWordId); j <= wordIndex.get(r.toWordId); j++) used.add(words[j].id);
  }
}

export function renderPaper() {
  const value = area.value;
  spans = []; paperNodes.clear();
  lines = manuscriptLines(value);
  const words = state.detail?.effectiveTranscript?.words || [];
  const parts = [];
  let cursor = 0;
  for (const [i, line] of lines.entries()) {
    const b = blocks()[i], r = b?.matchedRange;
    parts.push(html(value.slice(cursor, line.offset)));
    cursor = line.offset + line.text.length;
    const slice = r ? words.slice(wordIndex.get(r.fromWordId), wordIndex.get(r.toWordId) + 1) : [];
    const ranges = lineSpans(line, slice);
    if (!ranges.length) {
      parts.push(`<span class="miss">${html(line.text)}</span>`);
      continue;
    }
    for (const range of ranges) {
      spans.push({ ...range, blockId: b.id });
      parts.push(`<span data-span="${spans.length - 1}">${html(value.slice(range.start, range.end))}</span>`);
    }
  }
  mirror.innerHTML = parts.join('') + html(value.slice(cursor)) + '\u200b';
  for (const node of all('[data-span]', mirror)) {
    const span = spans[Number(node.dataset.span)];
    span.node = node;
    paperNodes.set(span.blockId + ':' + span.word.id, node);
  }
  fitMirror();
}

export function bindPaper(player, flush, save) {
  function selection() {
    if (state.dirty || area.selectionStart === area.selectionEnd || !state.manuscript) return null;
    const range = selectedInterval(spans, area.selectionStart, area.selectionEnd);
    if (!range || blocks().some(b => !b.matchedRange)) return null;
    const segments = state.detail.plan.segments;
    const from = mapSource(segments, range.a.word.beginMs, range.a.blockId);
    const to = mapSource(segments, range.b.word.endMs - 1, range.b.blockId);
    if (from && to) return { start: from.outputMs, end: to.outputMs + 1, range };
    return null;
  }
  function showSelection() {
    const current = selection();
    $('cutSelection').classList.toggle('hidden', !current || document.activeElement !== area);
    if (current) $('cutSelectionInfo').textContent =
      '按整词选中 ' + ((current.end - current.start) / 1000).toFixed(2) + ' 秒';
  }
  area.addEventListener('select', showSelection);
  area.addEventListener('keyup', showSelection);
  area.addEventListener('click', showSelection);
  area.addEventListener('input', () => $('cutSelection').classList.add('hidden'));
  area.addEventListener('blur', () => $('cutSelection').classList.add('hidden'));
  $('cutSelection').onmousedown = e => e.preventDefault();
  $('playPhrase').onclick = () => {
    const chosen = selection();
    if (chosen) player.audition(chosen.start, chosen.end);
  };
  $('removePhrase').onclick = async () => {
    const chosen = selection();
    if (!chosen || state.busy) return;
    const currentId = task()?.id;
    const selStart = area.selectionStart, selEnd = area.selectionEnd;
    const next = excise(blocks(), chosen.range, state.detail.effectiveTranscript.words);
    if (!next.length) {
      const ok = await askConfirm({
        title: '清空全部剪辑片段',
        message: '当前选区覆盖了整篇剪辑稿，剪掉后将清空剪辑稿并回到完整原片状态（可撤销），确定吗？',
        confirmText: '确定剪掉',
        danger: true,
      });
      if (!ok) {
        area.focus();
        area.setSelectionRange(selStart, selEnd);
        showSelection();
        return;
      }
    }
    if (state.busy || task()?.id !== currentId) return;
    player.pause();
    await save('cut-draft',{blocks:next});
    $('cutSelection').classList.add('hidden');
    if (next.length) player.cut(Math.max(0, chosen.start - 500));
    toast('已剪掉选区，受影响的片段已重新断行。可撤销。');
  };
  // A textarea caret lands on either side of a glyph. Its mirror disambiguates
  // the right half of a character without moving the caret or stealing selection.
  area.addEventListener('click', async e => {
    if (area.selectionStart !== area.selectionEnd || e.detail > 1 || e.shiftKey || !area.value) return;
    const offset = area.selectionStart, value = area.value;
    if (state.dirty || state.busy) await flush();
    if (area.value !== value || area.selectionStart !== offset) return;
    const nearby = spans.filter(s => s.start <= offset && s.end >= offset);
    const exact = nearby.find(s => [...s.node.getClientRects()].some(rect =>
      e.clientX >= rect.left && e.clientX < rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom));
    if (!exact && !nearby.some(s => [...s.node.getClientRects()].some(rect =>
        Math.abs(e.clientY - (rect.top + rect.bottom) / 2) <= parseFloat(getComputedStyle(area).lineHeight) / 2
        && e.clientX >= rect.left - 6 && e.clientX <= rect.right + 6))) {
      if (!nearby.length && lines.some(l => l.offset <= offset && offset <= l.offset + l.text.length)) {
        toast('这段还没匹配原话，请在片段列表中点「去匹配」。');
      }
      return;
    }
    const hit = exact || nearby.find(s => s.start === offset) || nearby.at(-1);
    if (hit) player.word(hit.word, hit.blockId, false, e.altKey);
  });

  // Peek without disturbing the audition, its playhead or an active selection.
  const peek = document.createElement('div');
  peek.id = 'peek'; peek.hidden = true;
  peek.innerHTML = '<video muted playsinline preload="metadata"></video><span></span>';
  document.body.append(peek);
  const thumb = peek.firstChild;
  let peekTimer, at;
  const hide = () => { clearTimeout(peekTimer); peek.hidden = true; };
  const body = $('transcriptBody');
  body.addEventListener('pointermove', e => {
    const i = e.target.dataset.word;
    if (!e.altKey || e.buttons || i === undefined || !window.getSelection().isCollapsed) return hide();
    const word = transcript()?.words[i];
    const src = $('videoPlayer').currentSrc;
    if (!src || !word) return hide();
    clearTimeout(peekTimer);
    peekTimer = setTimeout(() => {
      if (!e.target.isConnected) return;
      at = word.beginMs / 1000;
      if (thumb.src !== src) thumb.src = src;
      if (thumb.readyState) thumb.currentTime = at;
      peek.lastChild.textContent = clock(word.beginMs) + ' – ' + clock(word.endMs);
      peek.style.left = Math.max(4,Math.min(innerWidth - 190, e.clientX - 92)) + 'px';
      peek.style.top = (e.clientY > 211 ? e.clientY - 204 : e.clientY + 20) + 'px';
      peek.hidden = false;
    }, 95);
  });
  thumb.onloadedmetadata = () => { thumb.currentTime = at; };
  thumb.onerror = hide;
  for (const event of ['pointerleave','pointerdown','scroll']) body.addEventListener(event, hide);
  window.addEventListener('keyup', e => { if (!e.altKey) hide(); });
  window.addEventListener('blur', hide);
}

export function renderTranscript() {
  const tr = transcript();
  const body = $('transcriptBody');
  chips.clear();
  if (!tr) {
    $('transcriptFooterMeta').textContent = '';
    body.innerHTML = task() ? '<div class="empty-state">点击「口播转文字」生成逐字稿。<br/>也可以直接预览素材、添加配乐和导出。</div>'
      : '<div class="empty-state">从左侧新建剪辑任务，或将视频拖到这里</div>';
    return;
  }
  const corrected = new Set(task().transcriptRevision.corrections.map(c => c.wordId));
  const span = tr.sourceRange;
  const scope = span ? `局部 ${clock(span.startMs)}–${clock(span.endMs)} · 区间外保留 · ` : '';
  $('transcriptFooterMeta').textContent = scope + `${tr.sentences.length} 句 · 已选 ${used.size}/${tr.words.length} 词`;
  body.innerHTML = tr.sentences.map((s, i) => {
    let last = '';
    const words = s.wordIds.map(wid => {
      const j = wordIndex.get(wid), w = tr.words[j];
      if (!w) return '';
      const className = ['word-chip', used.has(wid) && 'selected-in-cut',
        corrected.has(wid) && 'corrected', !w.text && 'hidden-word'].filter(Boolean).join(' ');
      const label = w.text ? w.text + (w.punctuation || '') : '∅';
      const space = /[a-zA-Z0-9]$/.test(last) && /^[a-zA-Z0-9]/.test(label) ? ' ' : '';
      last = label;
      return `${space}<span class="${className}" data-word="${j}" title="${clock(w.beginMs)} – ${clock(w.endMs)}">${html(label)}</span>`;
    }).join('');
    return `<div class="sentence-row">
      <button class="sentence-time" data-start="${s.beginMs}" title="播放原片">${time(s.beginMs)}</button>
      <div class="sentence-words">${words}</div>
      <button class="sentence-add-btn" data-add="${i}" title="使用这句话">+</button>
    </div>`;
  }).join('');
  for (const el of all('.word-chip', body)) chips.set(tr.words[+el.dataset.word].id, el);
}

export function wordAt(ms) {
  const words = transcript()?.words || [];
  let a = 0, b = words.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if (words[mid].beginMs <= ms + 0.5) a = mid + 1;
    else b = mid;
  }
  const w = words[a - 1];
  return w && w.endMs + 100 > ms ? w : null;
}

export function track({ ms, pos, blockId, follow, force }) {
  const w = wordAt(ms);
  const left = chips.get(w?.id);
  const paper = state.dirty ? null : paperNodes.get(blockId + ':' + w?.id);
  const card = blockId ? $('cutList').querySelector(`[data-id="${CSS.escape(blockId)}"]`) : null;
  const cardWord = card && w ? card.querySelector(`.cut-word[data-word-id="${CSS.escape(w.id)}"]`) : null;
  const source = $('subtitleView').value === 'source';
  let sub;
  if (state.mode === 'subtitles') {
    const current = source ? ms : blockId ? pos : -1;
    const cue = currentCues().find(c => current >= c.startMs && current < c.endMs);
    if (cue) sub = $('subtitleList').querySelector(`[data-cue="${cue.index}"]`);
  }
  const next = [left, paper, card, cardWord, sub];
  if (!force && next.every((node, i) => node === lastNodes[i])) return;
  lastNodes.forEach(node => node?.classList.remove('reading'));
  next.forEach(node => node?.classList.add('reading'));
  if (follow) {
    if (force || lastNodes[0] !== left) scrollToHit(left, $('transcriptBody'), force);
    if (force || lastNodes[3] !== cardWord || lastNodes[2] !== card) scrollToHit(cardWord || card, $('cutCardsWrap'), force);
    if (force || lastNodes[4] !== sub) scrollToHit(sub, $('subtitleList'), force);
    if (paper && (force || lastNodes[1] !== paper)) {
      const r = paper.getBoundingClientRect(), box = area.getBoundingClientRect();
      if (r.top < box.top + 8 || r.bottom > box.bottom - 8) {
        area.scrollTop += r.top - box.top - box.height * .4;
        syncScroll();
      }
    }
  }
  lastNodes = next;
}

export function currentCues() {
  const d = state.detail;
  return ($('subtitleView').value === 'source' ? d?.sourceSubtitles
    : $('subtitleView').value === 'defaults' ? d?.defaultSubtitles : d?.subtitles) || [];
}

export function wireSearch(side) {
  const panel = $('findBar' + side);
  panel.innerHTML = `<input type="search" placeholder="搜索${({ Left: '逐字稿', Right: '剪辑稿', Sub: '字幕' })[side]}" />
    <span></span><button title="上一处">↑</button><button title="下一处">↓</button><button title="关闭">×</button>`;
  const field = panel.querySelector('input'), label = panel.querySelector('span');
  const [prev, next, close] = all('button', panel);
  let hits = [], index = 0;
  function go(dir = 0) {
    if (hits.length) {
      hits[index].forEach(n => n.classList.remove('current-hit'));
      index = (index + dir + hits.length) % hits.length;
      hits[index].forEach(n => n.classList.add('current-hit'));
      const first = hits[index][0];
      if (mirror.contains(first)) {
        scrollToHit(first, mirror, true); area.scrollTop = mirror.scrollTop;
      } else scrollToHit(first, first.closest('.col-body,.cut-cards-wrap'), true);
    }
    label.textContent = field.value ? `${hits.length ? index + 1 : 0}/${hits.length}` : '';
  }
  function find() {
    hits.flat().forEach(n => n.classList.remove('search-hit','current-hit'));
    hits = []; index = 0;
    const q = letters(field.value);
    if (!q || panel.classList.contains('hidden')) return go();
    const groups = side === 'Left' ? [[...chips.values()]] : side === 'Sub'
      ? all('.sub-text').map(el => [el]) : state.manuscript ? [all('span', mirror)]
      : all('.cut-block-text').map(el => {
          const ws = all('.cut-word', el);
          return ws.length ? ws : [el];
        });
    for (const group of groups) {
      const refs = [];
      const text = group.map(el => {
        const part = letters(el.textContent);
        for (let j = 0; j < part.length; j++) refs.push(el);
        return part;
      }).join('');
      for (let i = text.indexOf(q); i !== -1; i = text.indexOf(q, i + q.length)) {
        const hit = [...new Set(refs.slice(i, i + q.length))];
        hit.forEach(n => n.classList.add('search-hit'));
        hits.push(hit);
      }
    }
    go();
  }
  $('find' + side).onclick = () => { panel.classList.remove('hidden'); field.focus(); field.select(); };
  close.onclick = () => { panel.classList.add('hidden'); field.value = ''; find(); };
  field.oninput = find;
  field.onkeydown = e => {
    if (e.key === 'Escape') { e.stopPropagation(); close.click(); }
    if (e.key === 'Enter' && !e.isComposing) go(e.shiftKey ? -1 : 1);
  };
  prev.onclick = () => go(-1);
  next.onclick = () => go(1);
  return find;
}
