import { stylePreview, captionGeometry } from './caption-style.mjs';
import { mapOutput, mapSource } from './anchors.mjs';
import { $, time, toast, clock } from './ui.mjs';
import { createAudioPreview, formatDb } from './audio-preview.mjs';

export function createPlayer(onPosition) {
  const box = $('floatingPlayer'), video = $('videoPlayer'), seek = $('seek');
  let detail, mode = 'source', index = 0, stopMs = null, raf, finished = false;
  let segments = [], total = 0, follow = true, resume = false, proxy = false, pending = null;
  let frame = 33, taskKey = '';
  const shown = () => !box.classList.contains('hidden');
  const inCut = () => mode === 'cut' && segments.length > 0;
  const length = () => inCut() ? total : detail?.task.media.durationMs || 0;
  const now = () => pending ?? video.currentTime * 1000;
  const cutPosition = () => {
    if (finished) return length();
    if (!inCut()) return now();
    const seg = segments[index];
    return Math.max(seg.outputStartMs, Math.min(seg.outputEndMs, seg.outputStartMs + now() - seg.sourceStartMs));
  };

  function draw(force = false) {
    if (!detail || !shown()) return;
    const pos = Math.round(cutPosition()), ms = Math.round(now());
    const seg = inCut() ? segments[index] : null;
    const cues = inCut() ? detail.subtitles : detail.sourceSubtitles || [];
    const cue = cues.find(c => pos >= c.startMs && pos < c.endMs);
    const overlay = $('subtitleOverlay');
    const text = cue && detail.task.subtitleSettings.enabled !== false ? cue.text : '';
    if (overlay.textContent !== text) overlay.textContent = text;
    overlay.classList.toggle('hidden', !text);
    seek.value = String(pos);
    seek.style.setProperty('--filled', (pos / Math.max(1, length()) * 100) + '%');
    $('timeReadout').textContent = `${time(pos)} / ${time(length())}`;
    $('fpOrigin').textContent = seg
      ? `成片 ${index + 1}/${segments.length} · 原片 ${clock(ms)}`
      : `原片 ${clock(ms)}${stopMs !== null ? ' · 选区试听' : ''}`;
    onPosition({ ms, pos, blockId: seg?.sourceBlockId, cue, follow: force || follow, force });
  }

  function syncControls() {
    if (!detail) return;
    audio.setSource(!inCut());
    for (const b of $('playModeSwitch').querySelectorAll('button')) {
      b.classList.toggle('active', b.dataset.mode === mode);
      b.disabled = b.dataset.mode === 'cut' && !segments.length;
    }
    seek.max = String(length());
    const ticks = inCut() ? segments.map(s => s.outputStartMs)
      : (detail.effectiveTranscript?.sentences || []).map(s => s.beginMs);
    $('tickMarks').innerHTML = ticks.slice(1, 600).map(t => `<i style="left:${100*t/length()}%"></i>`).join('');
    stylePreview($('subtitleOverlay'), detail.task.subtitleSettings.style);
    draw();
  }

  function position(ms) {
    pending = Math.max(0, Math.min(ms, detail.task.media.durationMs - 1));
    if (video.readyState >= 1) {
      video.currentTime = pending / 1000;
      pending = null;
    }
  }

  const wide = matchMedia('(min-width: 1180px)');
  let docked = localStorage.getItem('preview-mode') !== 'float';
  function layout() {
    const dock = wide.matches && docked && !box.classList.contains('expanded');
    box.classList.toggle('docked', dock);
    document.body.classList.toggle('reviewing', dock && shown());
    $('dock').textContent = dock ? '浮窗' : '停靠';
    $('dock').hidden = !wide.matches || box.classList.contains('expanded');
    $('btnTogglePlayer').setAttribute('aria-pressed', shown());
    fit();
  }
  function describeAudioEffects(s) {
    const parts = [];
    if (s.audioEnhance === 'standard') parts.push('标准降噪');
    else if (s.audioEnhance === 'deep') parts.push('深度降噪');
    if (s.audioLoudness === 'lufs14') parts.push('-14 LUFS');
    else if (s.audioLoudness === 'lufs12') parts.push('-12 LUFS');
    if (Math.abs(s.audioGainDb) >= 0.05) parts.push(formatDb(s.audioGainDb));
    if (s.tuned) parts.push(s.tuned+' 段已调');
    if (s.replaceAudioPath) parts.push('替换原声');
    if (s.bgmPath) parts.push(`配乐 ${s.bgmVolumeDb}dB`);
    return parts;
  }

  function renderAudioUi(info) {
    const fxBtn = $('audioFx');
    const popBtn = $('btnPopoverAudioFx');
    const statusEl = $('audioPreviewStatus');
    const parts = describeAudioEffects(info.settings);
    const summary = parts.join(' · ');

    const raw = !info.hasEffect;
    const original = info.sourceMode || !info.enabled;
    const loading = ['loading', 'idle'].includes(info.voiceStatus);
    const failed = info.voiceStatus === 'error';
    const playingFx = !raw && !original && !loading && !failed;
    const button = raw ? '原声' : info.sourceMode ? '播原片' : original ? '原声对比'
      : failed ? '回退原声' : loading ? '处理中…' : '效果';
    const action = raw ? '试听原声' : info.sourceMode ? '听剪辑稿' : original ? '听效果'
      : failed ? '重试试听' : loading ? '处理中…' : '对比原声';
    const text = raw ? '保留原声。全稿设置只影响本任务，手动保存后才用于新任务。'
      : original ? '当前在听原声，导出仍使用已保存的声音设置。'
      : failed ? info.voiceError + '，试听暂用原声。'
      : loading ? '正在本机生成成片音轨，完成后即可试听。'
      : '试听和导出共用成片音轨。' + (info.settings.audioEnhance === 'deep' && !info.usedDeepFilter ? '本机使用加强降噪。' : '');
    fxBtn.textContent = button;
    fxBtn.title = raw ? '打开全稿声音' : action+' · '+summary;
    popBtn.textContent = action;
    popBtn.disabled = raw || (!original && loading && !failed);
    for (const btn of [fxBtn,popBtn]) {
      btn.setAttribute('aria-pressed',String(playingFx));
      btn.dataset.loading = +(!raw && !original && loading);
    }
    statusEl.textContent = text;
  }

  const audio = createAudioPreview({
    video,
    getCutPositionMs: cutPosition,
    onStateChange: renderAudioUi,
  });

  $('mute').onclick = () => {
    const nextMuted = audio.setMuted(!audio.isMuted());
    $('mute').textContent = nextMuted ? '开声' : '静音';
  };
  function toggleAudioFx() {
    const info = audio.getState();
    if (!info.hasEffect) {
      $('btnAudioPopover')?.click();
      return toast('当前是原声，可在音频面板调音量、降噪或配乐并实时试听。');
    }
    if (info.sourceMode) {
      const loc = mapSource(segments, now(), null, index);
      audio.setEnabled(true);
      return cut(loc?.outputMs ?? 0, true);
    }
    if (info.voiceStatus === 'error' && info.enabled) return audio.warmup();
    const next = audio.setEnabled(!info.enabled);
    toast(next ? '已切换到成片音轨' : '仅试听原声，导出设置不变', 1800);
  }
  $('audioFx').onclick = $('btnPopoverAudioFx').onclick = toggleAudioFx;
  $('dock').onclick = () => {
    docked = !docked;
    localStorage.setItem('preview-mode', docked ? 'dock' : 'float');
    layout();
    draw(true);
  };
  wide.addEventListener('change', layout);

  function show(open = true) {
    box.classList.toggle('hidden', !open);
    $('btnTogglePlayer').classList.toggle('active', open);
    audio.setActive(open);
    if (!open) {
      playRequest++; video.pause();
      box.classList.remove('expanded');
      $('expand').textContent = '放大';
      layout();
      return;
    }
    layout();
    draw();
  }

  let playRequest = 0;
  async function play() {
    if (video.error) return;
    const token=++playRequest;
    await audio.onPlay();
    if (token!==playRequest || !shown()) return;
    video.play().catch(e => {
      if (e.name !== 'AbortError' && !video.error) toast('请点播放继续试听。');
    });
  }

  function jump(value, autoplay = false, force = true) {
    if (!detail) return;
    finished = false;
    stopMs = null;
    const ms = Math.min(length(), Math.max(0, value));
    if (inCut()) {
      const loc = mapOutput(segments, ms);
      index = loc.index;
      position(loc.sourceMs);
    } else position(ms);
    if (autoplay) play();
    else { playRequest++; audio.onSeek(); }
    draw(force);
  }

  function source(ms, end = null, autoplay = true) {
    if (!detail) return;
    if (!autoplay) { playRequest++; video.pause(); }
    mode = 'source';
    audio.setSource(true);
    show(); syncControls(); jump(ms, autoplay);
    stopMs = end;
    draw(true);
  }

  function cut(ms, autoplay = false) {
    if (!segments.length) return toast('还没有匹配的片段。');
    mode = 'cut';
    show(); syncControls(); jump(ms, autoplay);
  }

  function word(w, id, autoplay = false, tail = false) {
    const ms = tail ? w.endMs - 1 : w.beginMs;
    const target = mapSource(segments, ms, id);
    if (target) cut(target.outputMs, autoplay);
    else toast('这个位置没有对应的成片片段。');
  }

  function audition(start, end) {
    cut(start, true);
    stopMs = end;
  }

  function toggle() {
    if (!detail) return;
    show();
    if (!video.paused) return video.pause();
    if (finished || cutPosition() >= length() - 1) jump(0);
    play();
  }

  function advance() {
    if (index + 1 < segments.length) {
      const next = segments[++index];
      position(next.sourceStartMs);
      audio.onSeek();
      if (video.paused) play();
    } else {
      video.pause();
      finished = true;
      position(Math.max(segments[index].sourceStartMs, segments[index].sourceEndMs - 1));
    }
    draw();
  }

  function tick() {
    if (!detail || video.paused || video.seeking || pending !== null) return;
    audio.tick();
    if (stopMs !== null && cutPosition() >= stopMs - 4) {
      video.pause(); jump(stopMs - 1, false, false);
    } else if (inCut() && now() >= segments[index].sourceEndMs - 4) advance();
    draw();
  }

  function loop() {
    tick();
    if (!video.paused) raf = requestAnimationFrame(loop);
  }

  video.addEventListener('play', () => {
    $('btnPlayToggle').textContent = '暂停';
    audio.onPlay();
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(loop);
  });
  video.addEventListener('pause', () => {
    $('btnPlayToggle').textContent = '播放';
    audio.onPause();
    cancelAnimationFrame(raf); draw();
  });
  video.addEventListener('ended', () => {
    if (inCut() && !finished && (stopMs == null || segments[index].outputEndMs < stopMs)) advance();
    else { audio.onPause(); finished = true; draw(); }
  });
  video.addEventListener('timeupdate', tick);
  video.addEventListener('seeked', () => { audio.onSeek(); draw(); });
  video.addEventListener('loadedmetadata', () => {
    if (pending !== null) position(pending);
    video.playbackRate = parseFloat($('speed').value);
    audio.onRateChange();
    audio.onSeek();
    fit(); draw();
  });
  video.addEventListener('error', async () => {
    if (!taskKey || !video.getAttribute('src')) return;
    if (proxy) return toast('无法播放，请检查源视频。');
    const key = taskKey;
    const cursor = now();
    proxy = true;
    $('fpOrigin').textContent = '正在生成兼容预览…';
    toast('浏览器无法解码原片，正在本机生成兼容预览。', 6000);
    try {
      const url = `/api/tasks/${key}/proxy`;
      const response = await fetch(url, { method: 'HEAD' });
      if (!response.ok) throw new Error('预览生成失败，请检查源视频。');
      if (key !== taskKey) return;
      pending ??= cursor;
      video.src = url;
      toast('兼容预览已就绪，导出仍使用原片。');
    } catch (err) { if (taskKey === key) toast(err.message); }
  });

  function setDetail(next) {
    const id = next?.task.id;
    const changed = taskKey !== id;
    const last = segments[index];
    const oldMode = inCut(), initialCut = !detail?.task.cutDraft && !!next?.task.cutDraft;
    const previous = now();
    if (changed) {
      playRequest++; video.pause();
      stopMs = null; index = 0; finished = false; pending = null; proxy = false;
    }
    taskKey = id; detail = next; segments = next?.plan?.segments || [];
    total = next?.plan?.summary.outputDurationMs || 0;
    if (!next) {
      audio.setTask(null);
      show(false); video.removeAttribute('src'); video.load(); return;
    }

    frame = 1000 / next.task.media.fps;
    if (changed) {
      mode = segments.length ? 'cut' : 'source';
      video.src = `/api/tasks/${id}/media`;
      position(inCut() ? segments[0].sourceStartMs : 0);
    } else if (initialCut && segments.length && !shown()) {
      mode = 'cut'; index = 0; finished = false;
      position(segments[0].sourceStartMs);
    } else if (oldMode) {
      const loc = mapSource(segments, previous, last?.sourceBlockId, index);
      if (loc) index = loc.index;
      else {
        video.pause(); finished = false;
        index = Math.max(0, segments.findIndex(s => s.sourceBlockId === last?.sourceBlockId));
        if (segments.length) position(segments[index].sourceStartMs);
        else mode = 'source';
      }
    }
    audio.setTask(next.task, segments);
    syncControls();
  }

  $('btnPlayToggle').onclick = toggle;
  $('btnTogglePlayer').onclick = () => show(!shown());
  $('btnClosePlayer').onclick = () => show(false);
  $('stage').onclick = toggle;
  $('speed').onchange = e => {
    video.playbackRate = parseFloat(e.target.value);
    audio.onRateChange();
  };
  $('follow').onclick = () => {
    follow = !follow;
    $('follow').setAttribute('aria-pressed', follow);
    draw();
  };
  $('playModeSwitch').onclick = e => {
    const value = e.target.dataset.mode;
    if (!value || mode === value) return;
    const ms = now();
    mode = value;
    if (inCut()) {
      const match = mapSource(segments, ms, null, index);
      jump(match?.outputMs ?? 0);
      if (!match) toast('这句话不在剪辑稿内，已定位到成片开头。');
    } else jump(ms);
    syncControls();
  };
  seek.onpointerdown = () => { resume = !video.paused; video.pause(); };
  seek.oninput = () => jump(+seek.value);
  const restore = () => { if (resume) play(); resume = false; };
  seek.onchange = restore;
  window.addEventListener('pointerup', restore);
  seek.onpointercancel = restore;
  function boundary(direction) {
    const value = cutPosition();
    const times = inCut() ? segments.map(s => s.outputStartMs) : (detail.effectiveTranscript?.sentences || []).map(s => s.beginMs);
    jump(direction < 0 ? times.findLast(t => t < value - 120) ?? 0 : times.find(t => t > value + 5) ?? length());
  }
  $('prevCut').onclick = () => boundary(-1);
  $('nextCut').onclick = () => boundary(1);

  function fit() {
    if (!shown()) return;
    const r = box.getBoundingClientRect();
    if (box.style.left && !box.classList.contains('docked') && !box.classList.contains('expanded')) {
      box.style.left = Math.max(4, Math.min(innerWidth - r.width - 4, r.left)) + 'px';
      box.style.top = Math.max(4, Math.min(innerHeight - r.height - 4, r.top)) + 'px';
    }
    const stage = $('stage'), w = stage.clientWidth, h = stage.clientHeight;
    const ratio = (video.videoWidth / video.videoHeight) || 1;
    const width = Math.min(w, h * ratio), height = width / ratio;
    const overlay = $('subtitleOverlay');
    overlay.style.maxWidth = width * .94 + 'px';
    const nativeWidth = detail?.task.media.width || video.videoWidth || width;
    const nativeHeight = detail?.task.media.height || video.videoHeight || height;
    const { fontSize, margin } = captionGeometry(nativeWidth, nativeHeight);
    const scale = height / nativeHeight || 0;
    overlay.style.fontSize = Math.max(10, fontSize * scale) + 'px';
    overlay.style.bottom = (h - height) / 2 + margin * scale + 'px';
  }
  for (const handle of [$('fpDragHandle'), $('fpResize')]) {
    handle.onpointerdown = e => {
      if (box.classList.contains('docked') || box.classList.contains('expanded')) return;
      if (e.target.closest('button') && handle.id !== 'fpResize') return;
      const start = box.getBoundingClientRect(), x = e.clientX, y = e.clientY;
      handle.setPointerCapture(e.pointerId);
      handle.onpointermove = p => {
        if (handle.id === 'fpResize') {
          box.style.width = Math.max(320, start.width + p.clientX - x) + 'px';
        } else {
          box.style.left = (start.left + p.clientX - x) + 'px';
          box.style.top = (start.top + p.clientY - y) + 'px';
        }
        fit();
      };
      handle.onlostpointercapture = () => { handle.onpointermove = null; };
    };
  }
  $('expand').onclick = () => {
    const expanded = box.classList.toggle('expanded');
    $('expand').textContent = expanded ? '缩小' : '放大';
    layout();
  };
  window.addEventListener('resize', fit);
  new ResizeObserver(fit).observe($('stage'));
  return {
    setDetail, show, shown, cut, word, source, toggle, draw, boundary, audition,
    setLiveAudio: patch => audio.setLiveParams(patch),
    enableAudioFx: () => { if (!audio.isEnabled()) audio.setEnabled(true); },
    warmupAudio: () => audio.warmup(),
    pause: () => { playRequest++; video.pause(); },
    step: frames => { video.pause(); jump(cutPosition() + frame * frames); },
    shift: ms => jump(cutPosition() + ms),
  };
}
