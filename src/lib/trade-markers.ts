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

export interface IntradayTradeMarker {
  kind: 'buy' | 'sell';
  date: string;
  price: number;
  tooltip: string;
}

/**
 * 分时图买卖标记：按【分时图日期】与记录的 buyDate/sellDate 匹配。
 *
 * 2026-12-07 评估：TradeRecord 只有 buyDate/sellDate（YYYY-MM-DD），没有精确到分钟的
 * buyTime/sellTime；MinuteRow.time 只有 HHMM 且分时数据只拉当天。因此无法把成交点
 * 对齐到某一分钟，改为「贯穿全天的价格水平虚线 + 右侧 B/S 标签」（用户授权方案）。
 *
 * - intradayDate 来自 MinuteResponse.date（分时接口自带日期字段）；
 * - 只有日期匹配的一侧才画；都不匹配返回空数组；
 * - 价格非法/缺失跳过，不报错。
 */
export function matchIntradayTradeMarkers(
  intradayDate: string | null | undefined,
  trade: TradeMarkerInput | null | undefined,
): IntradayTradeMarker[] {
  if (!intradayDate || !trade) return [];
  const out: IntradayTradeMarker[] = [];
  const add = (kind: 'buy' | 'sell', date: string | null | undefined, price: number | null | undefined) => {
    if (!date || sameDate(date, intradayDate) === false) return;
    if (price == null || !Number.isFinite(price) || price <= 0) return;
    out.push({
      kind, date, price,
      tooltip: `${kind === 'buy' ? '买入' : '卖出'} ${date} · ¥${price.toFixed(2)}（当日成交价，无分钟时点）`,
    });
  };
  add('buy', trade.buyDate, trade.buyPrice);
  add('sell', trade.sellDate, trade.sellPrice);
  return out;
}
