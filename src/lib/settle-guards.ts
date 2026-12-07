/**
 * settle-guards.ts —— 日K兜底结算的时间守卫（纯函数，可离线验收）
 *
 * 2026-12-03 实盘事故：盘中（如 10:00）打开应用触发 runDailyCycle → settleOpenRecords，
 * 用「当日未定稿日K」（close=盘中实时价、high/low 只到当前时刻）当成收盘价结算，
 * 提前触发隔夜清仓(overnight_exit)、量价背离(volume_price_divergence)等动态离场规则。
 * 实盘证据：时空科技12-02买入12-03被提前隔夜清仓；华友钴业盘中实时价33.28被判量价背离离场。
 *
 * 本模块只做判定，不碰 React / localStorage / API。
 */

/** 收盘分钟数（15:00）—— 与 tradingTime.MARKET_CLOSE_MINS 同值，内联避免扩大编译图 */
export const SETTLE_CLOSE_MINS = 15 * 60;

/** Date → YYYY-MM-DD（本地日期，与项目口径一致） */
export function dateToStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 字符串日期 → 本地 Date（YYYY-MM-DD → 当日 00:00） */
function parseDate(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return Number.isNaN(d.getTime()) ? null : d;
}

function isWeekdayStr(s: string): boolean {
  const d = parseDate(s);
  if (!d) return false;
  const w = d.getDay();
  return w >= 1 && w <= 5;
}

/** +N 自然日的 YYYY-MM-DD */
function addDays(s: string, n: number): string {
  const d = parseDate(s);
  if (!d) return s;
  d.setDate(d.getDate() + n);
  return dateToStr(d);
}

/**
 * 求 buyDate 之后的第一个交易日（T+1 可卖日）。
 * 有 refDates（交易日历）→ 严格按日历取 buyDate 之后第一个日历内日期；
 * 无日历 → 按工作日近似（跳过周六周日，不含法定节假日——此时宁可保守跳过）。
 */
export function nextTradingDayAfter(buyDate: string, refDates?: readonly string[] | null): string | null {
  if (!parseDate(buyDate)) return null;
  if (refDates && refDates.length > 0) {
    const later = [...refDates].filter((d) => d > buyDate).sort();
    return later[0] ?? null;
  }
  let cursor = buyDate;
  for (let i = 0; i < 10; i++) {
    cursor = addDays(cursor, 1);
    if (isWeekdayStr(cursor)) return cursor;
  }
  return null;
}

export interface SettleGuardVerdict {
  /** 是否应跳过日K兜底结算（交给盘中监控 / 等收盘） */
  defer: boolean;
  /** 计算出的 T+1 卖出日（null=无法计算，如 buyDate 缺失/非法） */
  sellDate: string | null;
  reason: string;
}

/**
 * 【2026-12-03 核心守卫】卖出日（T+1）== 今天 且 当前时间 < 15:00 → 跳过日K兜底结算。
 * 理由：当日日K尚未定稿（close=盘中实时价、high/low 只到当前时刻），用它结算会提前触发
 * 动态离场规则（隔夜清仓 / 破均线 / 量价背离），且价格是脏数据。
 * 15:00 后 nowMins>=900 → defer=false，完整日K兜底照常运行（覆盖"用户没开页面"场景）。
 */
export function shouldDeferSettleUntilClose(params: {
  buyDate: string | null | undefined;
  todayStr: string;
  nowMins: number;
  isTodayWeekday: boolean;
  refDates?: readonly string[] | null;
}): SettleGuardVerdict {
  const { buyDate, todayStr, nowMins, isTodayWeekday, refDates } = params;
  if (!isTodayWeekday || nowMins >= SETTLE_CLOSE_MINS) {
    return { defer: false, sellDate: null, reason: '非交易日或已收盘，日K兜底照常' };
  }
  if (!buyDate) return { defer: false, sellDate: null, reason: '买入日缺失，无 T+1 卖出日可判' };
  const sellDate = nextTradingDayAfter(buyDate, refDates);
  if (!sellDate) return { defer: false, sellDate: null, reason: '无法计算下一交易日，不误拦截' };
  if (sellDate === todayStr) {
    return { defer: true, sellDate, reason: 'T+1 卖出日为今天且未收盘，跳过日K兜底交盘中监控' };
  }
  return { defer: false, sellDate, reason: '卖出日非今天，日K兜底照常' };
}

/**
 * 【2026-12-07 买入侧守卫】待买入记录（status=open 且 buyPrice==null）在收盘前
 * 禁止日K兜底重算买入——与卖出侧 shouldDeferSettleUntilClose 形成对称守卫。
 *
 * 实盘事故：待买入记录在盘中（<15:00）被日K兜底用未定稿日K（close=盘中实时价、
 * high/low 只到当前）算买入，早盘窗口判定用残缺数据；若盘中监控此时又按真实分钟价
 * 买入（18.02），日K重算会把这笔票盖成"触发超时未买入"+残留 unfilled 软标记，
 * 造成"已买入却标未成交"的缝合怪。
 *
 * 已买入（buyPrice != null）记录返回 false → 正常走卖出侧守卫与后续结算。
 * 15:00 后（beforeClose=false）返回 false → 用完整日K补算买入（覆盖用户没开页面场景）。
 */
export function shouldDeferBuySettleBeforeClose(params: {
  status: string;
  buyPrice: number | null | undefined;
  beforeClose: boolean;
}): boolean {
  const { status, buyPrice, beforeClose } = params;
  if (!beforeClose || status !== 'open') return false;
  return buyPrice == null || buyPrice <= 0;
}
