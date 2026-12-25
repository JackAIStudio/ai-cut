import { $, api, dialog, html, state, task, toast } from './ui.mjs';

export function renderAsrPreference() {
  const cloud = state.status?.asr?.providers.find((p) => p.id === 'doubao');
  const daily = state.status?.asr?.defaultProviderId === 'doubao';
  $('asrMethod').textContent = daily ? '豆包识别' : '本机识别';
  $('asrSettings').title = daily ? '查看豆包用量和默认识别设置' : '选择默认识别方式';
  $('asrOptions').textContent = daily && cloud?.configured ? '额度与设置' : '转写设置';
  if (!task()?.transcript) $('btnTranscribe').textContent = daily ? '豆包转文字' : '口播转文字';
}

export async function showAsrSettings() {
  state.status = await api('/api/status');
  renderAsrPreference();
  const { providers, defaultProviderId } = state.status.asr;
  const cloud = providers.find((p) => p.id === 'doubao');
  const daily = defaultProviderId === 'doubao';
  const local = providers.find((p) => p.id === 'local')?.configured;
  const description = daily
    ? '你主动交给工作台转写或剪辑的素材，缺稿时会自动把所需音频暂存到你的私有桶，并按火山引擎账号计费。导入文件不会自动上传。'
    : '默认在本机转写。只在你单独选择豆包或授权设为默认后，才上传所需音频并使用火山引擎额度。';
  const setup = cloud?.configured
    ? ''
    : cloud?.bucketReady
      ? '请让智能体恢复原有火山引擎登录，专用桶仍然保留。'
      : '要使用豆包，请让智能体帮你配置豆包录音文件识别和个人私有桶。';
  const body = dialog(
    '转写设置',
    `
    <div class="asr-block">
      <strong>默认使用${daily ? '豆包录音文件识别 2.0' : '本机识别'}</strong>
      <p class="muted">${html(description)}</p>
      ${setup ? '<p class="muted">' + html(setup) + '</p>' : ''}
      ${!local ? '<p class="muted">未安装本机模型。需要本机识别时，请让智能体在工作台运行 npm run setup。</p>' : ''}
      ${cloud?.hasSession ? `<section class="asr-quota"><strong>豆包时长与余额</strong><p class="muted" id="asrUsage" role="status">正在核对个人项目…</p><div class="asr-links"><button class="link-btn" id="refreshQuota">刷新</button><a class="link-btn" href="https://console.volcengine.com/finance/fund/recharge" rel="noopener noreferrer" target="_blank">前往火山引擎充值 ↗</a></div></section>` : ''}
      <div class="asr-actions">
      ${
        daily
          ? '<button id="asrOnceLocal" class="btn-outline-sm">仅本次用本机</button><button class="btn-outline-sm" id="asrChange">取消默认上传</button>'
          : cloud?.configured
            ? '<button class="btn-export-primary" id="asrChange">允许按量计费并默认使用豆包</button>'
            : ''
      }
      </div>
    </div>`
  );
  const line = $('asrUsage'),
    refresh = $('refreshQuota'),
    change = $('asrChange');
  if (refresh) {
    refresh.onclick = async () => {
      refresh.disabled = true;
      try {
        const result = await api('/api/doubao/quota', 'POST', {});
        line.textContent = result.message;
      } catch (err) {
        line.textContent = err.message;
      } finally {
        refresh.disabled = false;
      }
    };
    refresh.onclick();
  }
  const once = $('asrOnceLocal');
  if (once) {
    const current = task();
    once.disabled = !(local && current?.media?.hasAudio && !$('btnTranscribe').disabled);
    if (once.disabled) once.title = '先选择包含音轨的任务并确认本机模型可用';
    once.onclick = () => {
      if (current?.id !== task()?.id || $('btnTranscribe').disabled) return;
      $('dialog').close();
      $('btnTranscribe').dispatchEvent(new CustomEvent('choose-local'));
    };
  }
  if (change)
    change.onclick = async () => {
      change.disabled = true;
      try {
        await api('/api/doubao/default', 'POST', {
          providerId: daily ? 'local' : 'doubao',
          allowUpload: !daily,
        });
        state.status = await api('/api/status');
        renderAsrPreference();
        if (body.querySelector('#asrChange') === change) $('dialog').close();
        toast(daily ? '默认已改为本机。登录和专用桶保留。' : '已记住豆包偏好。可在转写设置中取消。');
      } catch (err) {
        toast(err.message, 6500);
      } finally {
        change.disabled = false;
      }
    };
}
