/**
 * backfill-timing.ts —— 收盘快照 backfill 的触发时机判定（纯函数，零依赖，可离线验收）
 *
 * 2026-12-19：修复「15:05 快照落盘后页面开着，backfill 不再跑」的时机竞态。
 * runDailyCycle 只在 mount 跑一次；本模块提供判定：
 * - 工作日且已过 15:05、页面可见 → 允许轻量 backfill（定时 + visibilitychange 共用）；
 * - 15:05 前 / 非工作日 / 页面隐藏 → 不触发，避免无谓请求。
 *
 * 只做判定，不碰 React / DOM，保证可进 tsconfig.test.json 编译图。
 */

/** 15:05（后端收盘快照落盘时刻）—— 早于此时快照不存在，backfill 无意义 */
export const BACKFILL_AFTER_MINUTES = 15 * 60 + 5;
/** 定时重跑间隔：90 秒（用户要求 1-2 分钟） */
export const BACKFILL_INTERVAL_MS = 90_000;
/** 轻量 backfill 只拉最近 1 天快照（避免每次全量扫尾部 5 天） */
export const LIGHT_BACKFILL_DAYS = 1;

/** 工作日判定（0=周日、6=周六 → false） */
export function isBackfillWeekday(now: Date): boolean {
  const d = now.getDay();
  return d >= 1 && d <= 5;
}

/** 是否已过 15:05（本地时间） */
export function isAfterSnapshotTime(now: Date): boolean {
  return now.getHours() * 60 + now.getMinutes() >= BACKFILL_AFTER_MINUTES;
}

/**
 * 是否应触发轻量 backfill：工作日 + 已过 15:05 + 页面可见。
 * visible 参数由调用方从 document.visibilityState 传入（纯函数不碰 DOM）。
 */
export function shouldAutoBackfill(now: Date, visible: boolean): boolean {
  return visible && isBackfillWeekday(now) && isAfterSnapshotTime(now);
}

/**
 * 首次定时器的延迟：若已过 15:05 立即（0ms）；否则等到当天 15:05；周末等到下周一 15:05。
 * 用于避免 15:05 前空转定时器，也避免周末白跑。
 */
export function msUntilSnapshotWindow(now: Date): number {
  const target = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 15, 5, 0, 0);
  if (isBackfillWeekday(now) && now.getTime() < target.getTime()) {
    return target.getTime() - now.getTime();
  }
  // 已过 15:05 → 立即；周末 → 给一个常规间隔，届时重新判定（仍是周末则继续等）
  if (!isBackfillWeekday(now)) return BACKFILL_INTERVAL_MS;
  return 0;
}
