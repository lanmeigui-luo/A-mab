/**
 * trade-markers.ts —— 交易明细打开 K 线时的「实际买入点(B)/卖出点(S)」标记（纯函数，可离线验收）
 *
 * 2026-12-07：从交易明细点开个股 K 线，除战法线外还要在真实买卖日 K 线上标出 B/S。
 * 本模块只做「日期 → K线索引」匹配与边界处理，不碰 React / SVG / DOM。
 */

export interface TradeMarkerInput {
  buyDate?: string | null;
  buyPrice?: number | null;
  sellDate?: string | null;
  sellPrice?: number | null;
}

/** 传参链上的买卖点数据（App/StockDetail/KlineChart 共用同一形状） */
export type TradeMarkers = TradeMarkerInput;

export interface MatchedTradeMarker {
  kind: 'buy' | 'sell';
  /** K 线数组中的索引（用于 x 坐标） */
  index: number;
  date: string;
  price: number;
}

/** 日期匹配口径：K线 date 支持 'YYYY-MM-DD' 或带时间前缀，按前10位比较 */
function sameDate(a: string, b: string): boolean {
  return a.slice(0, 10) === b.slice(0, 10);
}

/**
 * 把买入/卖出日期匹配到 K 线索引（纯函数）。
 *  - buyDate/buyPrice 缺一不可；sellDate/sellPrice 缺一不可；
 *  - 日期在 K 线里找不到（停牌/数据缺失）→ 跳过该标记，不报错；
 *  - 只有买入没有卖出（持仓中）→ 只返回 buy；
 *  - 买卖同一根 K（异常数据）→ 两个都保留，由渲染层分别画在 K 线下方/上方。
 */
export function matchTradeMarkers(
  rows: readonly { date: string }[],
  trade: TradeMarkerInput | null | undefined,
): MatchedTradeMarker[] {
  if (!trade || !Array.isArray(rows)) return [];
  const out: MatchedTradeMarker[] = [];
  if (trade.buyDate && trade.buyPrice != null && Number.isFinite(trade.buyPrice) && trade.buyPrice > 0) {
    const idx = rows.findIndex((r) => sameDate(r.date, trade.buyDate!));
    if (idx >= 0) out.push({ kind: 'buy', index: idx, date: trade.buyDate!, price: trade.buyPrice });
  }
  if (trade.sellDate && trade.sellPrice != null && Number.isFinite(trade.sellPrice) && trade.sellPrice > 0) {
    const idx = rows.findIndex((r) => sameDate(r.date, trade.sellDate!));
    if (idx >= 0) out.push({ kind: 'sell', index: idx, date: trade.sellDate!, price: trade.sellPrice });
  }
  return out;
}

/** tooltip 文案（日期 + 价格），与渲染层共用 */
export function tradeMarkerTooltip(m: MatchedTradeMarker): string {
  return `${m.kind === 'buy' ? '买入' : '卖出'} ${m.date} · ¥${m.price.toFixed(2)}`;
}
