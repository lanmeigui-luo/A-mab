/**
 * source-health.mjs —— 数据源健康状态机（纯函数，可离线验收）
 *
 * 2026-12-02 阶段3：为 TDX / 腾讯 等数据源维护 HEALTHY / DOWN / HALF_OPEN 三态：
 *  - 降级：连续 FAIL_THRESHOLD(3) 次超时/报错 → DOWN，切备源；
 *  - 探活：DOWN 后每 PROBE_INTERVAL_MS(2分钟) 发轻量探活（单只票报价/五档）；
 *  - 恢复：探活成功 → HALF_OPEN（半开），下一请求周期尝试主源接管；
 *    半开期间再失败 → 退回 DOWN 并延长下次探活；连续 HALF_OPEN_OK_TO_HEALTHY(2) 次成功 → HEALTHY。
 *
 * 设计原则：
 *  1. 纯函数、不可变：每个方法接收 state 返回新 state，便于离线验收与并发安全。
 *  2. 时间显式注入（nowMs），不读系统时钟，单测可控。
 *  3. 状态机只管"源级"健康；"票级"的切源价偏离由 checkPriceDeviation 处理。
 */

export const SOURCE_STATE = Object.freeze({
  HEALTHY: 'HEALTHY',
  DOWN: 'DOWN',
  HALF_OPEN: 'HALF_OPEN',
});

/** 连续失败几次降级 */
export const FAIL_THRESHOLD = 3;
/** DOWN 后探活间隔（毫秒）：2 分钟 */
export const PROBE_INTERVAL_MS = 2 * 60 * 1000;
/** 半开状态下连续成功几次恢复 HEALTHY */
export const HALF_OPEN_OK_TO_HEALTHY = 2;

/** 创建初始健康状态 */
export function createHealthState() {
  return {
    state: SOURCE_STATE.HEALTHY,
    consecutiveFailures: 0,
    consecutiveSuccesses: 0,
    lastFailureAt: null,
    lastProbeAt: null,
    lastSuccessAt: null,
    lastError: null,
    /** 本次从 DOWN 切回时记录的"旧源最后价"，用于 15% 平滑校验 */
    lastKnownPrice: null,
  };
}

/**
 * 记录一次失败。连续失败达阈值 → DOWN。
 * @returns {Object} 新 state（含字段 justDowngraded 供 UI 提示）
 */
export function recordFailure(s, nowMs = Date.now(), err = null) {
  const fails = s.consecutiveFailures + 1;
  const down = fails >= FAIL_THRESHOLD;
  return {
    ...s,
    state: down ? SOURCE_STATE.DOWN : s.state,
    consecutiveFailures: fails,
    consecutiveSuccesses: 0,
    lastFailureAt: nowMs,
    // 降级时刻作为探活基准：降级后等满 2 分钟才首次探活（不是立刻探）。
    lastProbeAt: down && s.state !== SOURCE_STATE.DOWN ? nowMs : s.lastProbeAt,
    lastError: err != null ? String(err).slice(0, 200) : s.lastError,
    justDowngraded: down && s.state !== SOURCE_STATE.DOWN,
  };
}

/**
 * 记录一次业务请求成功：
 *  - HEALTHY：保持；
 *  - HALF_OPEN：连续成功达标 → HEALTHY（字段 justRecovered=true）；
 *  - DOWN：业务请求本不应打到 DOWN 源（除非强制），成功后按半开处理。
 */
export function recordSuccess(s, nowMs = Date.now()) {
  const succ = s.consecutiveSuccesses + 1;
  let next = SOURCE_STATE.HEALTHY;
  if (s.state === SOURCE_STATE.HALF_OPEN && succ < HALF_OPEN_OK_TO_HEALTHY) next = SOURCE_STATE.HALF_OPEN;
  return {
    ...s,
    state: next,
    consecutiveSuccesses: succ,
    consecutiveFailures: 0,
    lastSuccessAt: nowMs,
    lastError: null,
    justRecovered: s.state === SOURCE_STATE.HALF_OPEN && next === SOURCE_STATE.HEALTHY,
  };
}

/** DOWN 且距上次探活 ≥2 分钟 → 该探活了 */
export function shouldProbe(s, nowMs = Date.now()) {
  if (s.state !== SOURCE_STATE.DOWN) return false;
  if (s.lastProbeAt == null) return true;
  return nowMs - s.lastProbeAt >= PROBE_INTERVAL_MS;
}

/**
 * 探活结果：
 *  - 成功 → HALF_OPEN（下一请求周期尝试接管），清失败计数；
 *  - 失败 → 保持 DOWN，刷新 lastProbeAt（推迟下次探活 2 分钟）。
 */
export function onProbeResult(s, ok, nowMs = Date.now(), err = null) {
  if (ok) {
    return {
      ...s,
      state: SOURCE_STATE.HALF_OPEN,
      consecutiveFailures: 0,
      consecutiveSuccesses: 0,
      lastProbeAt: nowMs,
      lastSuccessAt: nowMs,
      lastError: null,
      justHalfOpen: s.state !== SOURCE_STATE.HALF_OPEN,
    };
  }
  return {
    ...s,
    state: SOURCE_STATE.DOWN,
    consecutiveFailures: FAIL_THRESHOLD, // 保持 DOWN 不因探活失败清零
    lastProbeAt: nowMs,
    lastError: err != null ? String(err).slice(0, 200) : s.lastError,
    justDowngraded: false,
  };
}

/**
 * 源是否可用于业务请求：
 *  - HEALTHY / HALF_OPEN → 可用；
 *  - DOWN → 不可用（只能探活，不能扛业务）。
 */
export function isSourceUsable(s) {
  return s.state === SOURCE_STATE.HEALTHY || s.state === SOURCE_STATE.HALF_OPEN;
}

/**
 * 【15% 平滑校验】切回主源第一周期，对比新旧价偏离。
 *  - 偏离 > threshold（默认 15%）→ 返回 {safe:false, reason}，调用方对该票熔断本周期买卖判定；
 *  - 否则 safe:true，并用新价更新 lastKnownPrice（反推修正基准）。
 * 纯函数，oldPrice/newPrice 显式传入。
 *
 * 注意：价格必须为正数；任一缺失/非正 → safe:false（保守，不臆断）。
 */
export function checkPriceDeviation(newPrice, oldPrice, threshold = 0.15) {
  if (!(newPrice > 0) || !(oldPrice > 0)) {
    return { safe: false, deviation: null, reason: '新旧价任一缺失/非正，无法平滑校验' };
  }
  const deviation = Math.abs(newPrice - oldPrice) / oldPrice;
  if (deviation > threshold) {
    return {
      safe: false,
      deviation,
      reason: `切源价偏离 ${(deviation * 100).toFixed(1)}% > ${(threshold * 100).toFixed(0)}%，本周期熔断该票买卖判定`,
    };
  }
  return { safe: true, deviation, reason: null };
}

/**
 * 【2026-12-13 C12】熔断时基准价是否刷新（纯函数，可离线验收）。
 * 返回 true 才允许用新价更新 lastPriceBySource。规则：
 *  - 无可比基准（prev=null / 同源）→ true（首次记录或同源连续价，正常刷新）；
 *  - 有 verdict 且 safe=false（偏离>15% 或价格非法）→ false（熔断：保留旧基准，
 *    下一周期继续以原基准对比，避免错价持续时下一周期偏离自动消失、熔断永久失效）；
 *  - verdict.safe=true → true。
 */
export function shouldUpdatePriceBaseline(prev, verdict) {
  if (!prev) return true;
  if (verdict && verdict.safe === false) return false;
  return true;
}

/** 状态文案（UI 展示） */
export function statusLabel(id, s) {
  if (s.state === SOURCE_STATE.DOWN) return `${id}已降级（备源接管）`;
  if (s.state === SOURCE_STATE.HALF_OPEN) return `${id}探活成功，尝试恢复`;
  if (s.justRecovered) return `${id}已恢复`;
  return `${id}正常`;
}
