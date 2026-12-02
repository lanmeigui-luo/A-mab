/**
 * watch-added-price.ts —— 自选股「加入基准价」补全与涨幅计算（纯函数，可离线验收）
 *
 * 2026-12-02：历史自选股没存 addedPrice，需按 addedAt 从日K回填。
 * 本模块只做计算，不碰 localStorage / 不调 API / 不碰 React。
 */

import type { KlineRow } from '../domain/types';

/** 毫秒时间戳 → 本地日期 YYYY-MM-DD（与项目其它 localDate 口径一致） */
export function addedAtToDate(addedAt: number): string | null {
  if (!Number.isFinite(addedAt) || addedAt <= 0) return null;
  const d = new Date(addedAt);
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** "之后最近交易日"的最大容忍天数：超过则视为加入日早于K线窗口，不猜价 */
export const MAX_NEXT_TRADING_DAY_GAP = 7;

export interface AddedPriceResult {
  /** 补全的基准价；无法补全为 null */
  price: number | null;
  /** 匹配到的 K 线日期（审计用） */
  matchedDate: string | null;
  /** 匹配口径：exact=精确日期 / next=之后最近交易日 / none=未找到 */
  basis: 'exact' | 'next' | 'none';
}

/**
 * 从日K中按加入日期找基准价（纯函数）。
 * 口径（用户拍板）：
 *  1. 精确匹配 addedAt 日期 → 该日 close；
 *  2. 找不到（如周末/节假日加入）→ 取该日期之后最近一个交易日 close；
 *  3. 都没有（加入日早于K线窗口 / K线为空）→ null（显示「—」，不猜价）。
 * K线按日期升序；price 必须为正数才可用。
 */
export function resolveAddedPrice(rows: KlineRow[], addedAt: number): AddedPriceResult {
  const target = addedAtToDate(addedAt);
  if (!target || !Array.isArray(rows) || rows.length === 0) {
    return { price: null, matchedDate: null, basis: 'none' };
  }
  const sorted = [...rows].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const exact = sorted.find((r) => r.date === target && Number.isFinite(r.close) && r.close > 0);
  if (exact) return { price: exact.close, matchedDate: exact.date, basis: 'exact' };
  // 之后最近一个交易日（仅容忍短窗口，如周末/节假日加入；加入日远早于K线窗口则不猜价）
  const next = sorted.find((r) => r.date > target && Number.isFinite(r.close) && r.close > 0);
  if (next) {
    const gapDays = Math.round((new Date(next.date + 'T00:00:00').getTime() -
      new Date(target + 'T00:00:00').getTime()) / 86400000);
    if (gapDays <= MAX_NEXT_TRADING_DAY_GAP) {
      return { price: next.close, matchedDate: next.date, basis: 'next' };
    }
  }
  return { price: null, matchedDate: null, basis: 'none' };
}

/**
 * 加入后涨跌幅（%），保留两位小数；无法计算返回 null。
 * 正=涨（红），负=跌（绿），颜色由调用方按 market-colors 口径渲染。
 */
export function addedReturnPct(latestPrice: number | null | undefined, addedPrice: number | null | undefined): number | null {
  if (latestPrice == null || addedPrice == null) return null;
  if (!(Number.isFinite(latestPrice) && latestPrice > 0)) return null;
  if (!(Number.isFinite(addedPrice) && addedPrice > 0)) return null;
  return Math.round(((latestPrice - addedPrice) / addedPrice * 100) * 100) / 100;
}

/** 带符号的百分比文案（两位小数）；null → null（调用方显示「—」） */
export function formatAddedReturn(pct: number | null): string | null {
  if (pct == null) return null;
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(2)}%`;
}
