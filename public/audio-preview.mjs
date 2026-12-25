export function resolveAudioUi(exp = {}) {
  const audioEnhance = ['off', 'standard', 'deep'].includes(exp.audioEnhance) ? exp.audioEnhance : 'off';
  const audioLoudness = ['off', 'lufs14', 'lufs12'].includes(exp.audioLoudness) ? exp.audioLoudness : 'off';
  const rawGain = Number(exp.audioGainDb);
  const audioGainDb = Number.isFinite(rawGain) ? Math.max(-12, Math.min(18, Math.round(rawGain * 10) / 10)) : 0;
  const rawBgm = Number(exp.bgmVolumeDb);
  const bgmVolumeDb = Number.isFinite(rawBgm) ? Math.max(-60, Math.min(0, rawBgm)) : -18;
  const bgmPath = String(exp.bgmPath || '').trim();
  const replaceAudioPath = String(exp.replaceAudioPath || '').trim();
  const hasEffect =
    audioEnhance !== 'off' ||
    audioLoudness !== 'off' ||
    Math.abs(audioGainDb) >= 0.05 ||
    Boolean(bgmPath) ||
    Boolean(replaceAudioPath);
  return { audioEnhance, audioLoudness, audioGainDb, bgmPath, bgmVolumeDb, replaceAudioPath, hasEffect };
}

export function formatDb(db) {
  const n = Math.round((Number(db) || 0) * 10) / 10;
  if (Math.abs(n) < 0.05) return '0 dB';
  const text = Number.isInteger(n) ? String(n) : n.toFixed(1);
  return (n > 0 ? '+' : '') + text + ' dB';
}

export function taskVoice(task) {
  const voice = resolveAudioUi(task?.exportSettings);
  const count = task?.cutDraft?.blocks?.filter(b => b.matchedRange && b.audio).length || 0;
  const tuned = voice.replaceAudioPath ? 0 : count;
  const hasEffect = Boolean(
    voice.replaceAudioPath || voice.bgmPath || (task?.media.hasAudio && (voice.hasEffect || tuned)),
  );
  return { ...voice, tuned, hasEffect };
}

// The server renders one complete mix in output time. Never run a second compressor,
// a second music player or another gain pass on the exported sound.
export function createAudioPreview({ video, getCutPositionMs, onStateChange }) {
  const mix = new Audio();
  mix.preload = 'auto';
  mix.playsInline = true;
  let task,
    key,
    settings = taskVoice(null),
    status = 'idle',
    error = '',
    deep = false;
  let enabled = true,
    muted = false,
    active = false,
    sourceMode = false,
    pending,
    request;
  let context, original, processed, master, trim;
  let lastCheck = 0;
  const wanted = () => settings.hasEffect && enabled && !sourceMode;
  const ready = () => wanted() && status === 'ready';
  const getState = () => ({
    enabled,
    muted,
    hasEffect: settings.hasEffect,
    settings,
    sourceMode,
    voiceStatus: status,
    voiceError: error,
    usedDeepFilter: deep,
  });
  const emit = () => onStateChange(getState());
  function connect() {
    if (!context) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) return;
      context = new AudioCtx();
      original = context.createGain();
      processed = context.createGain();
      master = context.createGain();
      context.createMediaElementSource(video).connect(original).connect(master);
      context.createMediaElementSource(mix).connect(processed).connect(master);
      master.connect(context.destination);
      video.muted = mix.muted = false;
      route(true);
    }
    if (context.state === 'suspended') context.resume().catch(() => {});
  }
  function route(immediate = false) {
    if (!context) {
      video.muted = muted || ready();
      mix.muted = muted || !ready();
      return;
    }
    const set = (node, value) => {
      const t = context.currentTime;
      node.gain.cancelScheduledValues(t);
      if (immediate) node.gain.setValueAtTime(value, t);
      else node.gain.setTargetAtTime(value, t, 0.008);
    };
    const live =
      trim &&
      !sourceMode &&
      enabled &&
      (!trim.interval || (getCutPositionMs() >= trim.interval[0] && getCutPositionMs() < trim.interval[1]));
    set(original, ready() ? 0 : 1);
    set(processed, ready() ? 1 : 0);
    set(master, muted ? 0 : live ? Math.pow(10, trim.delta / 20) : 1);
  }
  function fail(reason) {
    status = 'error';
    error = reason?.message || '试听生成失败';
    mix.pause();
    route();
    emit();
  }
  function align(force = false) {
    if (!ready()) {
      mix.pause();
      return;
    }
    const target = Math.max(0, getCutPositionMs() / 1000);
    if (target >= mix.duration) {
      mix.pause();
      return;
    }
    mix.playbackRate = video.playbackRate;
    if (Math.abs(mix.currentTime - target) > (force ? 0.018 : 0.06)) mix.currentTime = target;
    if (video.paused || video.seeking || video.readyState < 2) mix.pause();
    else if (mix.paused)
      mix.play().catch(err => {
        if (err.name !== 'AbortError' && ready()) fail(err);
      });
    lastCheck = performance.now();
  }
  function clear() {
    request?.abort();
    pending = request = undefined;
    status = 'idle';
    error = '';
    deep = false;
    mix.pause();
    if (mix.hasAttribute('src')) {
      mix.removeAttribute('src');
      mix.load();
    }
  }
  function load(controller, url) {
    return new Promise((resolve, reject) => {
      const done = err => {
        controller.signal.removeEventListener('abort', abort);
        mix.removeEventListener('canplay', loaded);
        mix.removeEventListener('error', failed);
        err ? reject(err) : resolve();
      };
      const abort = () => done(new DOMException('Aborted', 'AbortError'));
      const loaded = () => done();
      const failed = () => done(new Error('无法解码成片音轨'));
      controller.signal.addEventListener('abort', abort, { once: true });
      mix.addEventListener('canplay', loaded, { once: true });
      mix.addEventListener('error', failed, { once: true });
      mix.src = url;
      mix.load();
    });
  }
  function warmup() {
    if (!wanted() || status === 'ready') return Promise.resolve();
    if (pending) return pending;
    const controller = new AbortController();
    request = controller;
    status = 'loading';
    error = '';
    route();
    emit();
    const endpoint = '/api/tasks/' + encodeURIComponent(task.id) + '/audio-preview';
    const revision = task.updatedAtMs;
    pending = (async () => {
      try {
        const res = await fetch(endpoint + '?revision=' + revision, { method: 'HEAD', signal: controller.signal });
        if (request !== controller) return;
        if (res.status === 409 && revision !== task.updatedAtMs) {
          pending = undefined;
          return warmup();
        }
        if (!res.ok)
          throw new Error(res.status === 409 ? '稿件已有改动，请刷新' : '生成失败，请检查素材和配乐路径');
        deep = res.headers.get('X-Audio-DeepFilter') === '1';
        await load(controller, endpoint + '?track=' + encodeURIComponent(res.headers.get('X-Audio-Key')));
        if (request !== controller) return;
        status = 'ready';
        align(true);
        route();
        emit();
      } catch (err) {
        if (request === controller && err.name !== 'AbortError') fail(err);
      } finally {
        if (request === controller) pending = undefined;
      }
    })();
    return pending;
  }
  function setTask(next, segments = []) {
    const voice = taskVoice(next);
    const nextKey =
      next &&
      JSON.stringify([
        next.id,
        voice,
        next.cutDraft?.blocks?.map(b => [b.id, b.audio]),
        segments.map(s => [s.sourceBlockId, s.sourceStartMs, s.durationMs]),
      ]);
    if (next?.id !== task?.id) {
      enabled = true;
      sourceMode = false;
    }
    if (key !== nextKey) clear();
    key = nextKey;
    task = next;
    settings = voice;
    trim = undefined;
    if (active && wanted()) warmup();
    route();
    emit();
  }
  function setSource(raw) {
    const next = Boolean(raw && task?.transcript?.words?.length);
    if (sourceMode === next) return;
    sourceMode = next;
    if (active && wanted()) warmup();
    align(true);
    route();
    emit();
  }
  function setEnabled(value) {
    enabled = Boolean(value);
    if (wanted()) {
      connect();
      warmup();
    }
    align(true);
    route();
    emit();
    return enabled;
  }
  function setLiveParams(patch) {
    if (patch.audioGainDb == null) return;
    connect();
    trim = { delta: patch.audioGainDb - (patch.previousDb ?? settings.audioGainDb), interval: patch.interval };
    route();
  }
  function onPlay() {
    if (wanted() || context) connect();
    const wait = warmup();
    align(true);
    route();
    return wait;
  }
  video.addEventListener('seeking', () => mix.pause());
  video.addEventListener('waiting', () => mix.pause());
  video.addEventListener('playing', () => align(true));
  mix.addEventListener('error', () => {
    if (ready()) fail(new Error('成片音轨读取失败'));
  });
  return {
    setTask,
    setSource,
    setLiveParams,
    setEnabled,
    warmup,
    getState,
    onPlay,
    onPause: () => mix.pause(),
    onSeek: () => align(true),
    onRateChange: () => align(true),
    setActive(value) {
      active = value;
      if (active) warmup();
      else mix.pause();
    },
    tick() {
      if (trim) route();
      if (ready() && performance.now() - lastCheck > 220) align();
    },
    isEnabled: () => enabled,
    isMuted: () => muted,
    setMuted(value) {
      muted = Boolean(value);
      route(true);
      emit();
      return muted;
    },
  };
}
