/**
 * trade-markers.ts —— 交易明细打开 K 线时的「实际买入点(B)/卖出点(S)」标记（纯函数，可离线验收）
 *
 * 2026-12-07：从交易明细点开个股 K 线，除战法线外还要在真实买卖日 K 线上标出 B/S。
 * 本模块只做「日期 → K线索引」匹配与边界处理，不碰 React / SVG / DOM。
 *
 * 【2026-12-28】跨市场误匹配修复：旧实现把 fullCode 剥掉 sh/sz/bj 前缀后只按 6 位 code 匹配，
 * 导致上证指数 sh000001 撞上平安银行 sz000001（同为 000001），把平安银行买卖点画到指数 K 线并
 * 拉坏纵轴。现改为记录侧 toFullCode(r.code) 归一化后与传入 fullCode 严格比对（含交易所前缀），
 * 纯 6 位调用也按 toFullCode 归一化，绝不跨市场匹配。
 */

import { toFullCode } from './full-code';

/** 归一化到带交易所前缀的 fullCode；非法返回 null */
function normalizeFullCode(code: string | null | undefined): string | null {
  if (typeof code !== 'string') return null;
  const c = code.trim().toLowerCase();
  if (/^(sh|sz|bj)\d{6}$/.test(c)) return c;
  if (/^\d{6}$/.test(c)) return toFullCode(c);
  return null;
}

export interface TradeMarkerInput {
  buyDate?: string | null;
  buyPrice?: number | null;
  sellDate?: string | null;
  sellPrice?: number | null;
  /** 盘中监控触发的买入时刻 HH:mm（日K兜底为空） */
  buyTime?: string | null;
  /** 盘中监控触发的卖出时刻 HH:mm（日K兜底为空） */
  sellTime?: string | null;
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

/**
 * 日期归一化 → 'YYYY-MM-DD'（2026-12-07 实盘 Bug 修复）。
 *
 * 根因：`/api/minute` 返回的 date 是腾讯原始格式 **'20261207'（8位纯数字，无横杠）**，
 * 而 TradeRecord.buyDate/sellDate 是 '2026-12-07'。旧 sameDate 用 slice(0,10)，
 * '20261207'.slice(0,10)==='20261207' 与 '2026-12-07' 永不相等 → 分时 B/S 全部失效。
 *
 * 支持格式：'2026-12-07' / '20261207' / '2026-12-07 15:00:00' / '2026-12-07T15:00:00'
 *          / '20261207150000' / '2026/12/07'；无法解析返回原字符串（保守，不擅自截断）。
 */
export function normalizeDateKey(value: string | null | undefined): string {
  if (!value) return '';
  const s = String(value).trim();
  // 优先匹配带分隔符的日期（含带时分秒/T 的形式）：YYYY-MM-DD 或 YYYY/MM/DD
  const sep = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/);
  if (sep) return `${sep[1]}-${sep[2].padStart(2, '0')}-${sep[3].padStart(2, '0')}`;
  // 纯数字：YYYYMMDD（8位）或 YYYYMMDDHHmmss（14位）
  const digits = s.match(/^(\d{4})(\d{2})(\d{2})(?:\d{6})?$/);
  if (digits) return `${digits[1]}-${digits[2]}-${digits[3]}`;
  return s; // 无法识别：原样返回，不误判
}

/** 日期匹配口径：两边都归一化到 YYYY-MM-DD 后比较 */
function sameDate(a: string, b: string): boolean {
  const na = normalizeDateKey(a);
  const nb = normalizeDateKey(b);
  return na.length > 0 && na === nb;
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
  /** 精确时刻 HH:mm（盘中监控触发写入） */
  time: string;
  tooltip: string;
}

/**
 * 时刻归一化 → 'HH:mm'。支持 "09:45" / "09:45:00" / "T09:45:00" / "2026-12-07 09:45:00" / "0945"。
 * 无法识别返回 ''（日K兜底记录没有时间 → 分时图不画）。
 */
export function normalizeTimeKey(value: string | null | undefined): string {
  if (!value) return '';
  const s = String(value).trim();
  // 日期时间串：取日期后面的 HH:mm
  const dt = s.match(/(?:[T ])(\d{1,2}):(\d{2})(?::\d{2})?/);
  if (dt) return `${dt[1].padStart(2, '0')}:${dt[2]}`;
  // T09:45:00 / 09:45 / 09:45:00
  const bare = s.replace(/^[Tt]/, '').match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (bare) return `${bare[1].padStart(2, '0')}:${bare[2]}`;
  // 0945（4位纯数字）
  const digits = s.match(/^(\d{2})(\d{2})$/);
  if (digits) return `${digits[1]}:${digits[2]}`;
  return '';
}

/**
 * 分时图买卖标记（同花顺式精确打点）。
 *
 * 规则（2026-12-08 用户最终拍板）：
 * - 分时图日期 == buyDate 且记录有 buyTime → 在该时刻 X 轴 + 成交价 Y 轴画 B；
 * - 分时图日期 == sellDate 且记录有 sellTime → 画 S；
 * - 无 buyTime/sellTime（日K兜底结算）→ 什么都不画（绝不造假、不画水平虚线）；
 * - 历史老记录没有时间字段 → 分时图不画，但日K图仍按日期画（matchTradeMarkers）。
 *
 * intradayDate 来自 MinuteResponse.date（腾讯 8 位格式，normalizeDateKey 已统一）。
 */
export function matchIntradayTradeMarkers(
  intradayDate: string | null | undefined,
  trade: TradeMarkerInput | null | undefined,
): IntradayTradeMarker[] {
  if (!intradayDate || !trade) return [];
  const out: IntradayTradeMarker[] = [];
  const add = (kind: 'buy' | 'sell', date: string | null | undefined, price: number | null | undefined, rawTime: string | null | undefined) => {
    if (!date || sameDate(date, intradayDate) === false) return;
    if (price == null || !Number.isFinite(price) || price <= 0) return;
    // 【硬门槛】没有精确时刻一律不画：日K兜底产生的记录分时图保持干净
    const time = normalizeTimeKey(rawTime);
    if (!time) return;
    out.push({
      kind, date, price, time,
      tooltip: `${kind === 'buy' ? '买入' : '卖出'} ${date} ${time} · ¥${price.toFixed(2)}`,
    });
  };
  add('buy', trade.buyDate, trade.buyPrice, trade.buyTime);
  add('sell', trade.sellDate, trade.sellPrice, trade.sellTime);
  return out;
}

/**
 * 全局匹配：按股票代码在全量交易记录里找【最近一次】有实际买卖的记录，生成标记。
 * 用于 StockDetail 打开任意个股 K 线时自动带标记——不依赖外部传参、翻页不丢。
 *
 * - fullCode 形如 'sh600120' / 'sz000001' / 'bj920000'，也兼容纯 6 位 code；
 * - 只认有 buyPrice>0 的记录（占位/未买入不画）；
 * - 「最近一次」用确定性排序键：优先【已平仓完整交易】(有 sellDate)，同级按【记录日 date】取最新；
 *   2026-12-08 Bug：旧实现按 sellDate??buyDate??date + `>=` 排序，多条记录并列时会让后遍历的
 *   覆盖前面的，挑到错误记录（截图「买入 12-08 ¥8.99」=卖出价串到买入文案）。改为严格 `>` 比较 +
 *   完整交易优先，保证同一批数据任何遍历顺序结果一致（确定性）。
 * - 找不到返回 null（调用方不画标记）。
 *
 * 纯函数、零依赖、无 @/ 别名，可进 tsconfig.test.json。
 */
export interface MarkersRecordLike {
  code: string;
  date: string;
  trade: {
    buyDate?: string | null;
    buyPrice?: number | null;
    sellDate?: string | null;
    sellPrice?: number | null;
    buyTime?: string | null;
    sellTime?: string | null;
  };
}

export function findLatestTradeMarkers(
  records: readonly MarkersRecordLike[] | null | undefined,
  fullCode: string | null | undefined,
): TradeMarkers | null {
  if (!Array.isArray(records) || !fullCode) return null;
  // 【2026-12-28】严格按含交易所前缀的 fullCode 匹配，不剥前缀跨市场比对
  const target = normalizeFullCode(fullCode);
  if (!target) return null;
  let latest: MarkersRecordLike | null = null;
  let bestRank = -1;
  for (const r of records) {
    if (!r || normalizeFullCode(r.code) !== target) continue;
    if (r.trade?.buyPrice == null || !Number.isFinite(r.trade.buyPrice) || r.trade.buyPrice <= 0) continue;
    // 排序键：完整交易(sellDate+sellPrice均有) > 未平仓；同级按记录日 date 取最新。
    const complete = r.trade.sellDate != null && r.trade.sellPrice != null && Number.isFinite(r.trade.sellPrice) && (r.trade.sellPrice ?? 0) > 0
      ? 1 : 0;
    const day = normalizeDateKey(r.date);
    if (!day) continue;
    // 字典序日期可直接比较（YYYY-MM-DD）；把 complete 提到高位、日期作为低位。
    const rank = complete * 1_000_000 + Number(day.replace(/-/g, ''));
    // 【严格 >】并列时保留先遍历到的记录 → 结果确定性，不再被后到的错误记录覆盖。
    if (rank > bestRank) {
      bestRank = rank;
      latest = r;
    }
  }
  if (!latest) return null;
  return {
    buyDate: latest.trade.buyDate,
    buyPrice: latest.trade.buyPrice,
    sellDate: latest.trade.sellDate,
    sellPrice: latest.trade.sellPrice,
    buyTime: latest.trade.buyTime,
    sellTime: latest.trade.sellTime,
  };
}
