// Deliberately return only the relevant usage and payment status, never account IDs or raw billing records.
export function summarizePacks(result, resource) {
  const packs = result?.Packs;
  if (!Array.isArray(packs)) return { state: 'unknown' };
  const complete = Number(result.TotalCount) === packs.length;
  const active = packs.filter(
    (p) =>
      p.ResourceID === resource &&
      p.State === 'active' &&
      p.PackType === 'prepaid' &&
      p.Harvest?.CropType === 'audio_duration'
  );
  const trial = active.filter((p) => /^Free_API_Package_/i.test(p.Code || ''));
  const totals = (entries) => {
    if (!complete || !entries.length) return null;
    let total = 0,
      used = 0,
      remaining = 0;
    for (const entry of entries) {
      const h = entry.Harvest;
      if (![h.PurchasedAmount, h.CurrentUsage].every((v) => Number.isFinite(v) && v >= 0)) return null;
      const unit = { 小时: 3600, 分钟: 60, 秒: 1 }[h.Unit];
      if (!Number.isFinite(unit)) return null;
      total += unit * h.PurchasedAmount;
      used += unit * h.CurrentUsage;
      remaining += unit * Math.max(0, h.PurchasedAmount - h.CurrentUsage);
    }
    return {
      totalSeconds: Math.round(total),
      usedSeconds: Math.round(used),
      remainingSeconds: Math.round(remaining),
    };
  };
  return { state: complete ? 'ok' : 'partial', trial: totals(trial), all: totals(active) };
}
export function balanceStatus(result) {
  if (result?.AvailableBalance == null || !String(result.AvailableBalance).trim()) return 'unknown';
  const available = Number(result.AvailableBalance);
  if (!Number.isFinite(available)) return 'unknown';
  // AvailableBalance already accounts for outstanding charges. Do not deduct them twice.
  if (available > 0) return 'positive';
  return Number(result.ArrearsBalance) > 0 ? 'arrears' : 'nonpositive';
}
export function describeQuota({ packs, balance, active, pendingBill }) {
  const info = [];
  if (active === false) info.push('录音文件识别 2.0 尚未启用，请核对项目与服务状态。');
  if (packs?.trial) {
    const t = packs.trial;
    info.push(
      '免费包 ' +
        Number((t.totalSeconds / 3600).toFixed(2)) +
        ' 小时，' +
        (t.remainingSeconds > 0 ? '剩余约 ' + Math.ceil(t.remainingSeconds / 60) + ' 分钟。' : '已用完。')
    );
  } else info.push(packs?.state === 'ok' ? '当前项目未查到可核实的免费时长包。' : '暂时无法核实免费时长。');
  const paid = (packs?.all?.remainingSeconds || 0) - (packs?.trial?.remainingSeconds || 0);
  if (paid > 0) info.push('其他时长包剩余约 ' + Math.ceil(paid / 60) + ' 分钟。');
  if (balance === 'arrears') info.push('账号存在欠费，请在火山引擎费用中心核对并充值。');
  else if (balance === 'positive') info.push('账号有可用余额。');
  else if (balance === 'nonpositive') info.push('可用余额不足，请核对资源包及费用中心。');
  else info.push('暂时无法核实账号余额，请在费用中心查看。');
  if (balance === 'positive' && pendingBill) info.push('另有未结金额，账单与余额可能有同步延迟。');
  if (active !== false && !packs?.all?.remainingSeconds) info.push('后付费服务可能按量扣款，存储费用另计。');
  return info.join('');
}
