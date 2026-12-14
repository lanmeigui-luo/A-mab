/**
 * trade-table-sort.ts —— 交易明细表格全表头排序（纯函数，零依赖，可离线验收）
 *
 * 2026-12-14：交易明细表支持点击所有表头排序。本模块只做「取值 + 三态 + 排序」，
 * 不碰 React / DOM / @/ 别名（duck typing），保证可进 tsconfig.test.json 编译图。
 *
 * 规则（用户拍板）：
 * - 三态：降序 → 升序 → 默认（日期降序），循环切换；
 * - 空值（null / undefined / 非有限数 / 空串）恒沉底，升降序都不把「—」排最前；
 * - 排序作用于过滤后、分页切片前的完整 rows（调用方保证，纯函数不切片）；
 * - 文本列按原始枚举/字段字典序（与展示标签一一对应，稳定可测）；
 * - 确定性：键值相等时用 id 兜底，任意遍历顺序结果一致；
 * - 不修改原数组。
 */

export type TradeSortKey =
  | 'date'
  | 'strategyName'
  | 'stockCode'
  | 'buyPrice'
  | 'sellPrice'
  | 'triggerPrice'
  | 'holdDays'
  | 'returnPct'
  | 'sellReason'
  | 'status';

/** 三态：降序 / 升序 / 默认（日期降序） */
export type TradeSortOrder = 'desc' | 'asc' | 'default';

export interface TradeSortState {
  key: TradeSortKey;
  order: TradeSortOrder;
}

export const DEFAULT_TRADE_SORT: TradeSortState = { key: 'date', order: 'default' };

/** 排序行的最小结构（duck typing，不 import WinRateRecord，避免 tsconfig.test.json 拉入整个 domain） */
export interface TradeSortRow {
  id: string;
  date: string;
  strategyName?: string | null;
  code: string;
  target1?: number | null;
  target2?: number | null;
  stop?: number | null;
  trade: {
    status: string;
    buyDate?: string | null;
    sellDate?: string | null;
    buyPrice?: number | null;
    sellPrice?: number | null;
    holdDays?: number | null;
    returnPct?: number | null;
    sellReason?: string | null;
  };
  /**
   * 【2026-12-14 修复】展示层派生值：持仓中(open)的收益率是前端用实时现价算的浮盈、
   * 持有天数是「今天 - buyDate」，底层 trade.returnPct / trade.holdDays 均为 null。
   * 组件在排序前把它们算好写入这两个字段，展示与排序共用同一份值，杜绝「显示浮盈、排序读 null」漂移。
   * 仅当为有限数时优先采用；否则回退底层字段（老数据/非持仓零回归）。
   */
  _sortReturnPct?: number | null;
  _sortHoldDays?: number | null;
}

/** 第一列「日期」的实际动作发生日（与展示层 actionDate 同口径，避免排序与显示漂移） */
export function tradeActionDate(r: TradeSortRow): string {
  if (r.trade.status === 'closed') return r.trade.sellDate ?? r.date;
  if (r.trade.status === 'open' && r.trade.buyDate) return r.trade.buyDate;
  return r.date;
}

/** 第四列状态的展示层分类口径（与 tradeViewCategory 同口径：open 且无买入价 → 待买入） */
function viewCategoryText(r: TradeSortRow): string {
  if (r.trade.status === 'open' && r.trade.buyPrice == null) return 'recorded';
  return r.trade.status;
}

/** 触发阈值价（与 tradeTriggerPrice 同口径：目标→target1/2，止损→stop，其余 null） */
function triggerPrice(r: TradeSortRow): number | null {
  const reason = r.trade.sellReason;
  if (reason === 'target1' || reason === 'target1_gap' || reason === 'tplus1_target1') return r.target1 ?? null;
  if (reason === 'target2' || reason === 'target2_gap' || reason === 'tplus1_target2') return r.target2 ?? null;
  if (reason === 'stop_loss' || reason === 'stop_gap' || reason === 'tplus1_stop_loss') return r.stop ?? null;
  return null;
}

type SortValue = number | string | null;

/** 取排序值；空值统一返回 null（沉底）。数字列非有限数视为空，文本列空串视为空。 */
export function tradeSortValue(r: TradeSortRow, key: TradeSortKey): SortValue {
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  const text = (v: unknown): string | null =>
    typeof v === 'string' && v.trim() !== '' ? v : null;
  switch (key) {
    case 'date': return text(tradeActionDate(r));
    case 'strategyName': return text(r.strategyName);
    case 'stockCode': return text(r.code);
    case 'buyPrice': return num(r.trade.buyPrice);
    case 'sellPrice': return num(r.trade.sellPrice);
    case 'triggerPrice': return num(triggerPrice(r));
    // 优先用展示层派生值（持仓浮盈 / 动态持有天数），无有效派生值时回退底层字段
    case 'holdDays': return num(r._sortHoldDays) ?? num(r.trade.holdDays);
    case 'returnPct': return num(r._sortReturnPct) ?? num(r.trade.returnPct);
    case 'sellReason': return text(r.trade.sellReason);
    case 'status': return text(viewCategoryText(r));
    default: return null;
  }
}

/**
 * 表头点击三态：非当前列 → desc；该列 desc → asc；该列 asc → 默认(date/default)。
 */
export function nextTradeSort(current: TradeSortState, clicked: TradeSortKey): TradeSortState {
  if (current.key !== clicked) return { key: clicked, order: 'desc' };
  if (current.order === 'desc') return { key: clicked, order: 'asc' };
  return { ...DEFAULT_TRADE_SORT };
}

/**
 * 按状态排序（不改原数组）。default 态等价于 date/desc。
 * 空值恒沉底：升降序都把 null 放末尾；非空之间按 order 比较（日期/文本用字典序，数字用数值序）。
 * 键值相等时用 id 字典序兜底（确定性）。
 */
export function sortTradeRecords<T extends TradeSortRow>(
  records: readonly T[],
  sortKey: TradeSortKey,
  order: TradeSortOrder,
): T[] {
  const arr = Array.isArray(records) ? [...records] : [];
  const key = order === 'default' ? 'date' : sortKey;
  const desc = order !== 'asc'; // default 与 desc 都是降序
  return arr.sort((a, b) => {
    const va = tradeSortValue(a, key);
    const vb = tradeSortValue(b, key);
    if (va == null && vb == null) return tieBreak(a, b);
    if (va == null) return 1;  // 空值恒沉底，不随升降序翻转
    if (vb == null) return -1;
    if (va === vb) return tieBreak(a, b);
    const cmp = va < vb ? -1 : va > vb ? 1 : 0;
    return desc ? -cmp : cmp;
  });
}

function tieBreak(a: TradeSortRow, b: TradeSortRow): number {
  const sa = String(a.id ?? '');
  const sb = String(b.id ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** 表头箭头：当前列 desc→'↓'、asc→'↑'、default 态默认列→'↓'，其它列无箭头 */
export function tradeSortArrow(state: TradeSortState, col: TradeSortKey): '↑' | '↓' | '' {
  if (state.key !== col) return '';
  if (state.order === 'default') return '↓';
  return state.order === 'desc' ? '↓' : '↑';
}
