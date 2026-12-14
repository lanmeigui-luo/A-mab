/**
 * visible-columns.ts —— 交易明细表「全空列自动隐藏」判定（纯函数，零依赖，可离线验收）
 *
 * 2026-12-14：当前筛选结果中某一列全部为空（— / null），自动隐藏该列，减少视觉噪音。
 * 本模块只做判定，不碰 React / DOM / @/ 别名（duck typing），保证可进 tsconfig.test.json 编译图。
 *
 * 规则：
 * - 判定范围是「过滤后、分页前」的完整记录集（调用方传 rows）；只要有一行有值就显示；
 * - 强制显示：日期 / 战法 / 股票 / 执行规则 / 状态（行身份核心标识）；
 * - 可隐藏：信号日 / 买入价 / 卖出价 / 触发价 / 持有天数 / 收益率 / 卖出原因 / 异常标注 / 标记；
 * - 持仓派生值（_sortReturnPct / _sortHoldDays）参与收益率与持有天数的非空判定——
 *   否则持仓层显示浮盈、底层 returnPct 为 null 会被误判成空列；
 * - 空集：所有可隐藏列一律隐藏（表格已显示「当前筛选无明细」，列无意义）。
 */

/** 可配置显示的列键（强制显示列不在其中） */
export type HideableColumn =
  | 'signalDate'
  | 'buyPrice'
  | 'sellPrice'
  | 'triggerPrice'
  | 'holdDays'
  | 'returnPct'
  | 'sellReason'
  | 'anomalies'
  | 'tags';

/** 完整列可见性映射（含强制列，便于渲染层统一查表） */
export type ColumnVisibility = Record<
  'date' | 'strategyName' | 'stockCode' | 'signalDate' | 'buyPrice' | 'sellPrice' |
  'triggerPrice' | 'holdDays' | 'returnPct' | 'sellReason' | 'ruleNote' | 'status' |
  'anomalies' | 'tags',
  boolean
>;

/** 判定行的最小结构（duck typing，与 TradeSortRow 兼容，不 import domain 避免 tsconfig.test.json 拉入整个库） */
export interface ColumnRow {
  date: string;
  code: string;
  target1?: number | null;
  target2?: number | null;
  stop?: number | null;
  trade: {
    status: string;
    buyDate?: string | null;
    sellReason?: string | null;
    buyPrice?: number | null;
    sellPrice?: number | null;
    holdDays?: number | null;
    returnPct?: number | null;
    anomalies?: readonly string[] | null;
    intradayEntryResolved?: string | null;
    monitorBought?: boolean;
    monitorClosed?: boolean;
    entrySource?: string | null;
    excludedFromStats?: boolean;
    ruleVersion?: string | null;
  };
  _sortReturnPct?: number | null;
  _sortHoldDays?: number | null;
}

const finite = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v);
/** 价格有效性：必须正数（与展示层 buyPrice>0 / floatingReturnPct 口径一致） */
const positive = (v: unknown): v is number => finite(v) && (v as number) > 0;

/** 信号/判定日：与展示层 signalDate 同口径（invalid→invalidDate??date，closed→buyDate，其余 date） */
function hasSignalDate(r: ColumnRow): boolean {
  if (r.trade.status === 'invalid') return true; // 回退 r.date，恒非空
  if (r.trade.status === 'closed') return !!r.trade.buyDate; // 无买入日 → 展示 '—'
  return true; // 已记录/持仓中 → r.date，恒非空
}

/** 触发阈值价（与 tradeTriggerPrice 同口径） */
function rowTriggerPrice(r: ColumnRow): number | null {
  const reason = r.trade.sellReason;
  if (reason === 'target1' || reason === 'target1_gap' || reason === 'tplus1_target1') return r.target1 ?? null;
  if (reason === 'target2' || reason === 'target2_gap' || reason === 'tplus1_target2') return r.target2 ?? null;
  if (reason === 'stop_loss' || reason === 'stop_gap' || reason === 'tplus1_stop_loss') return r.stop ?? null;
  return null;
}

/** 盘中「未成交（待复核）」软标记（与 shouldShowIntradayUnfilled 同口径） */
function hasUnfilledSoftMark(t: ColumnRow['trade']): boolean {
  if (t.status === 'closed') return false;
  if (positive(t.buyPrice)) return false;
  return t.intradayEntryResolved === 'unfilled';
}

/** 「标记」列 9 种 chip 是否有任一命中（与渲染层条件一一对应） */
function hasAnyTag(r: ColumnRow): boolean {
  const t = r.trade;
  const anom = t.anomalies ?? [];
  return t.monitorBought === true ||
    t.monitorClosed === true ||
    hasUnfilledSoftMark(t) ||
    t.entrySource === 'daily_k' ||
    t.excludedFromStats === true ||
    anom.includes('t_plus_1_violation') ||
    anom.includes('missing_plan_anomaly') ||
    t.sellReason === 'ambiguous_intraday' ||
    t.ruleVersion === 'v1-legacy';
}

/**
 * 依据当前筛选后的完整记录集，返回各列是否显示。
 * 强制列恒 true；可隐藏列只要有一行有值即 true；空集 → 可隐藏列全部 false。
 */
export function getVisibleColumns(records: readonly ColumnRow[] | null | undefined): ColumnVisibility {
  const rows = Array.isArray(records) ? records : [];
  const any = (pred: (r: ColumnRow) => boolean): boolean => rows.some(pred);
  return {
    // 强制显示（行身份核心标识）
    date: true,
    strategyName: true,
    stockCode: true,
    ruleNote: true,
    status: true,
    // 可隐藏列
    signalDate: rows.length > 0 && any(hasSignalDate),
    buyPrice: any((r) => positive(r.trade.buyPrice)),
    sellPrice: any((r) => positive(r.trade.sellPrice)),
    triggerPrice: any((r) => positive(rowTriggerPrice(r))),
    // 持有天数与收益率：0 和负数是有效数据（当天买入 0 天、浮亏负数），只排除 null/非有限数
    holdDays: any((r) => finite(r._sortHoldDays) || finite(r.trade.holdDays)),
    returnPct: any((r) => finite(r._sortReturnPct) || finite(r.trade.returnPct)),
    sellReason: any((r) => r.trade.status !== 'empty' &&
      !(r.trade.anomalies ?? []).includes('snapshot_missing') && !!r.trade.sellReason),
    anomalies: any((r) => (r.trade.anomalies ?? []).length > 0),
    tags: any(hasAnyTag),
  };
}

/** 供验收/调试：可隐藏列键清单（顺序与渲染一致） */
export const HIDEABLE_COLUMNS: readonly HideableColumn[] = [
  'signalDate', 'buyPrice', 'sellPrice', 'triggerPrice', 'holdDays',
  'returnPct', 'sellReason', 'anomalies', 'tags',
];
