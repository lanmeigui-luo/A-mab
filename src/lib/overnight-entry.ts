/**
 * overnight-entry.ts —— 隔夜持股法尾盘 14:55 扫描 / 14:57 复核兑现（纯函数层）
 *
 * 背景（2026-11-30 退化事故）：
 *   后端 winrateSnapshot.mjs 早已实现 14:55 扫描 / 14:57 分钟线复核：成功写 entryPriceHint、
 *   失败写 unfilled。但前端 useIntradayMonitor 用 entryStyle !== 'daily_only' 与
 *   entryTargetDate === today 把隔夜记录双重排除，evaluateIntradayEntry 也对 daily_only 直接 skip，
 *   14:50 闸门还会提前打 unfilled —— 盘中反馈全丢，只能等晚上日K兜底，UI 还写「仅日K结算」。
 *
 * 本模块把「后端 14:57 复核价兑现 + 分钟线兜底 + 区间判定」下沉为纯函数，
 * 供盘中监控（useIntradayMonitor）与离线验收共用。
 * 零副作用：不读 localStorage / 不调 API / 不碰 React。
 */

import type { WinRateRecord, EntryTimeWindow, WinRateSnapshotStrategy, WinRateSnapshotHit } from '../domain/winrate';
import type { MinuteBar } from './winrate-minute';
import type { Quote } from '../domain/types';
import { parseHHMM } from './tradingTime';

/**
 * 【2026-11-30 隔夜时序修复】从隔夜战法的快照条目中筛出「14:57 复核确认成交」的候选（纯函数）。
 *
 * 只有同时满足：未标 unfilled、且 entryPriceHint 是有效正数（>0）的命中，才是后端复核确认买入的票。
 * 复核失败（unfilled）或老快照无 hint 的命中一律排除，避免盘中误落库未成交候选。
 * 供 useIntradayRecorder 在 14:55~15:00 盘中窗口即时落库，使 evaluateOvernightEntry 能兑现 hint。
 */
export function selectOvernightConfirmedHits(
  strategy: WinRateSnapshotStrategy | null | undefined,
): WinRateSnapshotHit[] {
  if (!strategy || !Array.isArray(strategy.hits) || strategy.hits.length === 0) return [];
  return strategy.hits.filter(
    (h) =>
      h.unfilled !== true &&
      h.entryPriceHint != null &&
      Number.isFinite(h.entryPriceHint) &&
      h.entryPriceHint > 0,
  );
}

/** 隔夜复核窗口默认起始（后端 14:55 扫描 / 14:57 复核） */
export const OVERNIGHT_RECHECK_START_MINS = 14 * 60 + 55;
/** 监控处理截止（收盘 15:00）：轮询 60s，窗口放宽到收盘也不会错过 14:57 */
export const OVERNIGHT_RECHECK_END_MINS = 15 * 60;
/** 最终判定起点：14:57 之前价格不在区间只 skip，绝不提前判死盘中回落 */
export const OVERNIGHT_FINAL_MINS = 14 * 60 + 57;

/** 时间串（bar.date / 'HH:MM'）或 Date → 当日分钟数；无法解析返回 -1 */
export function toMinutesOfDay(at: string | Date): number {
  if (typeof at !== 'string') return at.getHours() * 60 + at.getMinutes();
  const full = at.match(/(?:[T ])(\d{2}):(\d{2})/);
  if (full) return parseInt(full[1], 10) * 60 + parseInt(full[2], 10);
  const hm = at.match(/^(\d{1,2}):(\d{2})/);
  if (hm) return parseInt(hm[1], 10) * 60 + parseInt(hm[2], 10);
  return -1;
}

/**
 * 是否隔夜窗口记录（尾盘扫描复核型）。
 * 精确判据优先用 entryTimeWindow.mode === 'overnight_recheck'；
 * 老记录缺该字段时按 strategyId 兜底（event 同样是 daily_only 但未接入，不得纳入）。
 */
export function isOvernightWindowRecord(
  r: Pick<WinRateRecord, 'entryTimeWindow' | 'entryStyle' | 'strategyId'> | null | undefined,
): boolean {
  if (!r) return false;
  if (r.entryTimeWindow?.mode === 'overnight_recheck') return true;
  return r.entryStyle === 'daily_only' && r.strategyId === 'overnight-hold';
}

/** 当前是否处于隔夜监控处理窗口（14:55 ~ 15:00，含端点） */
export function isWithinOvernightMonitorWindow(
  at: string | Date,
  window?: EntryTimeWindow | null,
): boolean {
  const mins = toMinutesOfDay(at);
  if (mins < 0) return false;
  const start =
    window?.mode === 'overnight_recheck' ? parseHHMM(window.start) : OVERNIGHT_RECHECK_START_MINS;
  return mins >= start && mins <= OVERNIGHT_RECHECK_END_MINS;
}

/** 是否已到最终复核时刻（14:57 ~ 15:00）；未到时不允许把「不在区间」判未成交 */
export function isOvernightFinalMoment(at: string | Date): boolean {
  const mins = toMinutesOfDay(at);
  return mins >= OVERNIGHT_FINAL_MINS && mins <= OVERNIGHT_RECHECK_END_MINS;
}

/** 取 14:57 分钟 bar（14:57/14:58 任一，没有则退最后一根），作为 hint 缺失时的买入价兜底 */
export function pickOvernightBar(bars: MinuteBar[]): MinuteBar | null {
  if (!bars.length) return null;
  const atFinal = bars.find((b) => {
    const mins = toMinutesOfDay(b.date);
    return mins >= OVERNIGHT_FINAL_MINS && mins <= OVERNIGHT_FINAL_MINS + 1;
  });
  return atFinal ?? bars[bars.length - 1];
}

export type OvernightPriceSource = 'hint' | 'minute_bar' | 'quote';

/** 隔夜买入价来源（优先级：后端 14:57 复核价 > 14:57 分钟 bar > 现价 quote） */
export interface OvernightBuyPrice {
  price: number;
  source: OvernightPriceSource;
  at: string;
}

export function resolveOvernightBuyPrice(
  record: Pick<WinRateRecord, 'entryPriceHint'>,
  bars: MinuteBar[],
  quote: Quote | null | undefined,
): OvernightBuyPrice | null {
  const hint = record.entryPriceHint;
  if (hint != null && Number.isFinite(hint) && hint > 0) {
    return { price: hint, source: 'hint', at: '14:57' };
  }
  const bar = pickOvernightBar(bars);
  if (bar && Number.isFinite(bar.close) && bar.close > 0) {
    return { price: bar.close, source: 'minute_bar', at: bar.date };
  }
  const qp = quote?.price;
  if (qp != null && Number.isFinite(qp) && qp > 0) {
    return { price: qp, source: 'quote', at: 'quote' };
  }
  return null;
}

export type OvernightEntryDecision =
  | { kind: 'bought'; buyPrice: number; source: OvernightPriceSource; at: string }
  | { kind: 'unfilled'; reason: 'price_out_of_range'; at: string }
  | { kind: 'skip' };

/**
 * 隔夜持股法尾盘买入判定（纯函数）。
 *  - 必须在监控窗口（14:55~15:00）内调用；窗口外 skip（交日K兜底）。
 *  - 有后端 14:57 复核价（entryPriceHint）→ 直接判区间：立刻成交或未成交。
 *  - 无 hint → 用 14:57 分钟 bar / quote 兜底；未到 14:57 且价格不在区间 → skip（不提前判死）。
 *  - 价格落入 [buyLow, buyHigh] → bought；否则 unfilled（立即判，不等晚上日K兜底）。
 *  - 买入区间缺失 → skip，交日K兜底（零误买）。
 */
export function evaluateOvernightEntry(
  record: WinRateRecord,
  bars: MinuteBar[],
  quote: Quote | null | undefined,
  now: string | Date,
): OvernightEntryDecision {
  if (!isWithinOvernightMonitorWindow(now, record.entryTimeWindow)) return { kind: 'skip' };
  if (record.buyLow == null && record.buyHigh == null) return { kind: 'skip' };
  const p = resolveOvernightBuyPrice(record, bars, quote);
  if (!p) return { kind: 'skip' };
  const inRange =
    (record.buyLow == null || p.price >= record.buyLow) &&
    (record.buyHigh == null || p.price <= record.buyHigh);
  if (inRange) {
    return { kind: 'bought', buyPrice: p.price, source: p.source, at: p.at };
  }
  // 后端 14:57 已明确复核失败（hint 存在但落在区间外）→ 立即判未成交；
  // 无 hint 且尚未到 14:57 → 只 skip，等下一轮（14:57 可能回落进区间）。
  if (p.source === 'hint') return { kind: 'unfilled', reason: 'price_out_of_range', at: p.at };
  if (!isOvernightFinalMoment(now)) return { kind: 'skip' };
  return { kind: 'unfilled', reason: 'price_out_of_range', at: p.at };
}
