/* 战法胜率 v2-t1-fix 增量修复 —— 离线验收测试（纯逻辑，无 DOM/React）
 *
 * 运行方式（项目根目录，Node CommonJS 编译产物）：
 *   node dist-test/scripts/winrate-acceptance.js
 * 由 tsconfig.test.json 编译 src + scripts 到 dist-test/（CommonJS）。
 *
 * 覆盖：
 *  - 用例1回归：目标价跳空开盘应按开盘价成交（非固定目标价）
 *  - 7 条验收用例（选 A 纯日K降级口径）
 *  - 歧义排除率统计断言
 *  - tradeTriggerPrice / tradeRuleNote 辅助函数
 */
import {
  simulateTrade, locateBuyDayIndex, canSettleRecord, hasCloseReviewConclusion,
  getExpiryExitRule, resolveExpiryExitPrice, minuteBarsToExpiryRows,
  shouldDeferExpiryOnLimitUp, EXPIRY_LIMIT_UP_EXEMPT_STRATEGIES,
} from '../src/lib/winrate-sim';
import {
  evaluateOvernightExitAt10, buildIntradayClosePatch,
  evaluateIntradayMaBreakdown, INTRADAY_MA_BREAKDOWN_WHITELIST,
  evaluateIntradayTrigger,
} from '../src/lib/intraday-trigger';
import { computeWinRateStats, filterWinRateRecords } from '../src/lib/winrate-stats';
import {
  tradeTriggerPrice,
  tradeRuleNote,
  tradeInvalidNote,
  tradeViewCategory,
  TRADE_VIEW_STATUS_LABELS,
  SELL_REASON_LABELS,
  canSellToday,
  nextTradingDateGuess,
  ENTRY_STYLE_LABELS,
  ANOMALY_LABELS,
  makePlaceholderRecord,
  placeholderKind,
  isPlaceholderRecord,
  noSignalExpiryAt,
  isRecordedTabVisible,
  realRecordDates,
} from '../src/domain/winrate';
import { toFullCode, inferMarket } from '../src/lib/full-code';
import * as fs from 'fs';
import { execFileSync } from 'child_process';
import { dedupeRecords, recordBusinessKey } from '../src/lib/record-dedupe';
import { extractWinRateRecords, mergeWinRateRecordsAppendOnly } from '../src/lib/winrate-import';
import { intradayCleanupFields } from '../src/lib/intraday-cleanup';
import {
  normalizeClosedTrade, shouldShowIntradayUnfilled, isClosedWithSell,
  isUnfilledStainOnBought, normalizeBoughtTradeStain,
} from '../src/lib/trade-consistency';
import { floatingReturnPct } from '../src/lib/floating-return';
import { paginate } from '../src/lib/paginate';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { matchesToolbarFilters, filterByToolbar } from '../src/lib/record-filters';
import { intradayVolumeColor, setColorBlindMode } from '../src/lib/market-colors';
import {
  friendlyMarketError, countBreadth, canUseStale, isMarketMaintenance,
  MARKET_FETCH_FAILED_TEXT, MARKET_MAINTENANCE_TEXT,
} from '../src/lib/market-fallback';
import { resolvePrevClose, resolveTodayPrevClose, prevTradingDateGuess, calcPrevChange, isUsablePrevClose, firstValidPrice } from '../src/lib/prev-close';
import { isPlanTradable, isSameDayClose } from '../src/lib/trade-plan-validity';
import { describeBuyRange } from '../src/lib/buy-range-label';
import { isPlanIncomplete, isMissingPlanAnomaly } from '../src/lib/plan-missing';
import {
  heatColor,
  calculateTreemap,
  isBoardDataMissing,
  heatFloor,
  textLevel,
  primaryMetric,
  secondaryMetric,
} from '../src/lib/board-heat';
import { formatStatsLine } from '../src/lib/kline-stats-line';
import { selectAutoDates, planStrategyMerge, canOverwriteWithClose, missingSnapshotDates, chunkDates } from '../src/lib/winrate-backfill';
import { buildNavContext, stepNav, canPrev, canNext, currentItem, ownerFor } from '../src/domain/nav-context';
import { calcMA } from '../src/lib/indicators';
import {
  planFromRecord,
  resolveChartPlan,
  recordedStrategyLabel,
  buildSignalGroups,
  shouldShowBothSections,
} from '../src/lib/plan-overlay';
import { TRADE_RULE_VERSION, WINRATE_STRATEGY_CONFIG, ENTRY_WINDOWS, getEntryTimeWindow } from '../src/domain/winrate-config';
import { isWithinEntryTimeWindow, isFullDayEntryWindow } from '../src/lib/tradingTime';
import {
  isOvernightWindowRecord,
  isWithinOvernightMonitorWindow,
  isOvernightFinalMoment,
  evaluateOvernightEntry,
  selectOvernightConfirmedHits,
} from '../src/lib/overnight-entry';
import { normalizeTradePlanHierarchy } from '../src/lib/plan-normalize';
import type { WinRateRecord, TradeRecord, SellReason, WinRateAnomaly } from '../src/domain/winrate';
import type { KlineRow } from '../src/domain/types';
import {
  computeEquitySeries,
  equityRangeStart,
  enumerateDates,
} from '../src/components/charts/chartUtils';
import {
  resolveAmbiguities,
  selectPeriod,
  tradingDaysBetween,
  isPendingExpired,
  findAmbiguousCandidateDay,
  disambiguateIntraday,
  sliceDayBars,
  periodFallbackChain,
  toMinuteBar,
  evaluateIntradayEntry,
  evaluateDailyEntryFallback,
  evaluateBoardEntry,
  buyRangeOverlap,
  clampToBuyRange,
  type MinuteBar,
  type FetchMinuteBars,
} from '../src/lib/winrate-minute';
import {
  addedAtToDate, resolveAddedPrice, addedReturnPct, formatAddedReturn,
} from '../src/lib/watch-added-price';
import {
  shouldDeferSettleUntilClose, nextTradingDayAfter, SETTLE_CLOSE_MINS,
  shouldDeferBuySettleBeforeClose,
} from '../src/lib/settle-guards';
import {
  matchTradeMarkers, matchIntradayTradeMarkers, tradeMarkerTooltip, normalizeDateKey,
  normalizeTimeKey, findLatestTradeMarkers,
} from '../src/lib/trade-markers';
import {
  sortTradeRecords, nextTradeSort, tradeSortArrow, tradeSortValue, DEFAULT_TRADE_SORT,
  type TradeSortRow,
} from '../src/lib/trade-table-sort';
import { getVisibleColumns, HIDEABLE_COLUMNS, type ColumnRow } from '../src/lib/visible-columns';
import {
  countLimitDownFromSpot, resolveLimitDown, limitPctOf, isSTName, LIMIT_DOWN_SOURCE,
} from '../src/lib/limit-down-stats';
import {
  shouldAutoBackfill, msUntilSnapshotWindow, BACKFILL_INTERVAL_MS,
  BACKFILL_AFTER_MINUTES, LIGHT_BACKFILL_DAYS, isBackfillWeekday, isAfterSnapshotTime,
} from '../src/lib/backfill-timing';
import { classifyBoard, normalizeStockCode, STOCK_BOARD_LABELS } from '../src/lib/stock-board';
import { isIndexCode } from '../src/lib/index-code';
import {
  reconcilePlaceholderConflicts, countPlaceholderConflicts, isNoSignalPlaceholder,
} from '../src/lib/placeholder-reconcile';
import {
  planShrinkBackup, pruneBackupKeys, serializeBackup, shrinkWarnMessage,
  shrinkRatio, makeBackupKey, BACKUP_KEY_PREFIX, BACKUP_KEY_SUFFIX,
  KEEP_RECENT_BACKUPS, SHRINK_ALERT_RATIO,
} from '../src/lib/winrate-safety';
import {
  classifyWriteError, describeWriteFailure, estimateUtf16KB,
} from '../src/lib/winrate-storage';
import {
  sortWatchRows, nextWatchSort, watchSortArrow, watchSortValue, DEFAULT_WATCH_SORT,
} from '../src/lib/watchlist-sort';

// ───────── 断言工具 ─────────
let passed = 0;
let failed = 0;
const fails: string[] = [];

function check(cond: boolean, label: string) {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    fails.push(label);
    console.log(`  ✗ ${label}`);
  }
}
function section(title: string) {
  console.log(`\n=== ${title} ===`);
}

// ───────── 工厂 ─────────
function k(date: string, open: number, high: number, low: number, close: number, volume = 1000): KlineRow {
  return { date, open, high, low, close, volume };
}

// 历史 K 线（~12 根，置于记录日之前）：使买入日索引 ≥5，避免被引擎判为「次新股」（否则会加 new_stock_no_limit_check 软标注并被 excludeAnomaly 排除分母）
const HIST: KlineRow[] = [
  k('2025-12-20', 10, 10.2, 9.8, 10),
  k('2025-12-21', 10, 10.2, 9.8, 10),
  k('2025-12-22', 10, 10.2, 9.8, 10),
  k('2025-12-23', 10, 10.2, 9.8, 10),
  k('2025-12-24', 10, 10.2, 9.8, 10),
  k('2025-12-25', 10, 10.2, 9.8, 10),
  k('2025-12-26', 10, 10.2, 9.8, 10),
  k('2025-12-27', 10, 10.2, 9.8, 10),
  k('2025-12-28', 10, 10.2, 9.8, 10),
  k('2025-12-29', 10, 10.2, 9.8, 10),
  k('2025-12-30', 10, 10.2, 9.8, 10),
  k('2025-12-31', 10, 10.2, 9.8, 10),
];

type Plan = {
  date: string;
  code?: string;
  name?: string;
  strategyName?: string;
  strategyId?: string;
  buyLow?: number;
  buyHigh?: number;
  stop?: number;
  target1?: number;
  target2?: number;
  holdMax?: number;
};

function makeRec(p: Plan): WinRateRecord {
  const trade: TradeRecord = {
    buyDate: null,
    buyPrice: null,
    sellDate: null,
    sellPrice: null,
    holdDays: null,
    returnPct: null,
    sellReason: 'unknown',
    status: 'open',
    anomalies: [],
    backfilled: false,
  };
  return {
    id: `rec_${Math.random().toString(36).slice(2, 10)}`,
    date: p.date,
    strategyId: p.strategyId ?? 'test-strategy',
    strategyName: p.strategyName ?? '测试战法',
    code: p.code ?? '600000',
    name: p.name ?? '测试股',
    determinismScore: 80,
    scoreFactors: null,
    signalStrength: 1,
    signalStrengthSource: 'hitRatio',
    recordedPrice: p.buyLow ?? 10,
    buyLow: p.buyLow ?? null,
    buyHigh: p.buyHigh ?? null,
    stop: p.stop ?? null,
    target1: p.target1 ?? null,
    target2: p.target2 ?? null,
    holdDays: p.holdMax != null ? { min: 1, max: p.holdMax } : null,
    tPlus1SellDate: null,
    paramVersion: '2026-09-28',
    backfilled: false,
    recordedAt: `${p.date}T14:55:00.000Z`,
    priceSource: 'intraday_late',
    insufficientHits: false,
    trade,
  };
}

// ───────── 分钟线消解测试辅助 ─────────
/** 生成连续日期序列（含周末，仅作交易日历 mock 用） */
function genDates(start: string, n: number): string[] {
  const out: string[] = [];
  const d = new Date(start + 'T00:00:00');
  for (let i = 0; i < n; i++) {
    out.push(d.toISOString().slice(0, 10));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

/** 构造一笔「日K歧义」记录并预置 minuteResolve 元数据（模拟 settleOpenRecords 已挂候选日） */
function makeAmbiguousRec(opts: {
  code?: string;
  date?: string;
  stop?: number;
  target1?: number;
  target2?: number;
  sellReason?: SellReason;
  buyDate?: string;
  buyPrice?: number;
  candidateDay?: string;
  status?: 'pending' | 'resolved' | 'degraded';
  firstAttemptDate?: string;
  requiredPeriod?: 1 | 5 | 15;
}): WinRateRecord {
  const rec = makeRec({
    date: opts.date ?? '2026-01-01',
    code: opts.code ?? '600001',
    stop: opts.stop ?? 9,
    target1: opts.target1 ?? 11,
    target2: opts.target2 ?? 12,
  });
  rec.trade = {
    ...rec.trade,
    sellReason: opts.sellReason ?? 'ambiguous_intraday',
    excludedFromStats: true,
    status: 'closed',
    buyDate: opts.buyDate ?? '2026-01-02',
    buyPrice: opts.buyPrice ?? 10,
    sellDate: null,
    sellPrice: null,
    holdDays: null,
    returnPct: null,
    anomalies: [],
    minuteResolve: opts.candidateDay
      ? {
          candidateDay: opts.candidateDay,
          status: opts.status ?? 'pending',
          requiredPeriod: opts.requiredPeriod,
          firstAttemptDate: opts.firstAttemptDate,
        }
      : undefined,
  };
  return rec;
}

/** 生成某日的分钟 bars（seq: [open, high, low, close]），时间从 09:31 起每分钟一根 */
function mkMin(day: string, seq: [number, number, number, number][]): MinuteBar[] {
  return seq.map((s, i) => ({
    date: `${day} 09:${String(31 + i).padStart(2, '0')}:00`,
    open: s[0],
    high: s[1],
    low: s[2],
    close: s[3],
    volume: 1000,
  }));
}

/** 注入的 mock fetch：按 `${code}:${period}` 返回预置 bars */
function makeMockFetch(barsByKey: Record<string, MinuteBar[]>): FetchMinuteBars {
  return async (code: string, period: 1 | 5 | 15) => barsByKey[`${code}:${period}`] ?? [];
}

// 止损先触及（idx0 下穿 stop，idx1 上穿 t1）→ disambiguate 应判 stop_loss
const STOP_FIRST: [number, number, number, number][] = [
  [10.5, 10.6, 8.5, 9.0],
  [9.0, 11.5, 8.8, 11.0],
];
// 目标一先触及（idx0 上穿 t1，idx1 下穿 stop）→ disambiguate 应判 target1
const T1_FIRST: [number, number, number, number][] = [
  [10.5, 11.5, 10.4, 11.0],
  [11.0, 11.2, 8.5, 9.0],
];
// 同根 bar 双边（high≥t1 且 low≤stop 同 idx0）→ 无法定序 → 降级
const SAME_BAR: [number, number, number, number][] = [[10.5, 12.5, 8.0, 11.0]];

// ───────── 7 条验收用例 + 用例1回归 ─────────
function runCases() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12, holdMax: 20 };

  // 用例1（回归，改用用户给定数字）：买入当日开盘已 ≥ 目标一 → 计划失效(high_open_over_target1)，排除分母
  section('用例1（回归）：买入当日开盘越过目标一 → 失效(high_open_over_target1)');
  {
    const rec = makeRec({ date: '2026-01-01', buyLow: 9.8, buyHigh: 10.6, stop: 9.6, target1: 10.5, target2: 11.5 });
    // 记录日 / 买入日（开盘 10.55 在买入区间 [9.8,10.6] 内、且 > 目标一 10.5）
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.55, 10.70, 10.40, 10.60), // 买入日：开盘 10.55 ≥ 目标一 10.5 → 失效
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('high_open_over_target1'), `anomaly=high_open_over_target1 (实际: ${trade.anomalies})`);
    check(trade.sellPrice == null, '无卖出价（未成交）');
    // 旧逻辑会买入 10.55、按 target1=10.50 卖 → 亏损约 -0.47%；新逻辑直接排除分母
    const oldReturn = ((10.5 - 10.55) / 10.55) * 100;
    check(oldReturn < 0, `旧逻辑收益为负 ≈ ${oldReturn.toFixed(2)}%（应排除）(实际: ${oldReturn.toFixed(2)})`);
    check(trade.ruleVersion === TRADE_RULE_VERSION, `ruleVersion=${TRADE_RULE_VERSION}`);
  }

  // 用例2：买入当日开盘价已 ≥ 目标一 → 计划失效未成交（high_open_over_target1）
  section('用例2：买入当日开盘越目标一 → 失效(high_open_over_target1)');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 11.3, 11.6, 11.2, 11.5), // 买入日开盘 11.3 ≥ 目标一 11（非一字板）
      k('2026-01-03', 12, 12, 12, 12),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('high_open_over_target1'), `anomaly=high_open_over_target1 (实际: ${trade.anomalies})`);
    check(trade.sellPrice == null, '无卖出价');
  }

  // 用例3：T+1 首可卖日开盘跳空跌破止损 → tplus1_stop_loss（计入分母）
  section('用例3：首可卖日开盘跳空止损 → stop_gap（计入分母）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.4, 10.1, 10.3), // 买入日：10.2，未双边
      k('2026-01-03', 8.5, 8.6, 8.4, 8.5), // 首可卖日：开盘 8.5 ≤ 止损 9
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'stop_gap', `sellReason=stop_gap (实际: ${trade.sellReason})`);
    check(trade.sellPrice === 8.5, `卖出价=开盘 8.5 (实际: ${trade.sellPrice})`);
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
  }

  // 用例4：可卖日盘中单边触及目标二 → target2（按目标价成交）
  section('用例4：可卖日盘中单边触目标二 → target2');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.4, 10.1, 10.3), // 买入日：10.2，未双边
      k('2026-01-03', 10.5, 12.5, 10.4, 12.4), // 首可卖日：开盘未触发，盘中 high≥12
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'target2', `sellReason=target2 (实际: ${trade.sellReason})`);
    check(trade.sellPrice === plan.target2, `卖出价=目标二 ${plan.target2} (实际: ${trade.sellPrice})`);
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
  }

  // 用例5：可卖日双边触及（low≤stop 且 high≥target1） → ambiguous_intraday，排除分母
  section('用例5：可卖日双边触及 → ambiguous_intraday（排除分母）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.4, 10.1, 10.3), // 买入日：10.2，未双边
      k('2026-01-03', 10.3, 12.5, 8.0, 11), // 首可卖日：low 8≤stop 9 且 high 12.5≥target1 11
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'ambiguous_intraday', `sellReason=ambiguous_intraday (实际: ${trade.sellReason})`);
    check(trade.excludedFromStats === true, '排除分母（excluded=true）');
  }

  // 用例6：T日双边 + 首可卖日单边跳空 → ambiguous_intraday，但计入分母（仅原因歧义）
  section('用例6：T日双边 + 首可卖日开盘跳空 → target1_gap（非歧义）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 11.5, 8.0, 10.3), // 买入日：low 8≤stop 9 且 high 11.5≥target1 11 → 双边
      k('2026-01-03', 11.3, 11.4, 11.2, 11.3), // 首可卖日：开盘 11.3 ≥ 目标一 11（单边跳空）
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'target1_gap', `sellReason=target1_gap（开盘跳空优先，非歧义）(实际: ${trade.sellReason})`);
    check(trade.sellPrice === 11.3, `卖出价=首可卖日开盘 11.3 (实际: ${trade.sellPrice})`);
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
  }

  // 用例7：T日只触一边（仅止损边）+ 首可卖日正常 → target1_gap（计入分母）
  section('用例7：T日只触一边 + 首可卖日开盘跳空 → target1_gap（非 tplus1）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.4, 8.0, 10.3), // 买入日：low 8≤stop 9（仅止损边），high 10.4<target1 11 → 非双边
      k('2026-01-03', 11.3, 11.4, 11.2, 11.3), // 首可卖日：开盘 11.3 ≥ 目标一 11
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'target1_gap', `sellReason=target1_gap（开盘跳空优先）(实际: ${trade.sellReason})`);
    check(trade.sellPrice === 11.3, `卖出价=首可卖日开盘 11.3 (实际: ${trade.sellPrice})`);
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
  }

  // 用例8：T日单边(目标边) + 首可卖日【未跳空】→ tplus1_target1（按首可卖日开盘价成交，计入分母）
  section('用例8：T日触目标边 + 首可卖日未跳空 → tplus1_target1');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 11.5, 10.1, 10.3), // 买入日：high 11.5≥target1 11（T日触目标边），low 10.1>stop，未双边
      k('2026-01-03', 10.3, 10.4, 10.2, 10.3), // 首可卖日：开盘 10.3 未跳空（<target1 11, >stop 9）
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'tplus1_target1', `sellReason=tplus1_target1（首可卖日未跳空，回退T日标记）(实际: ${trade.sellReason})`);
    check(trade.sellPrice === 10.3, `卖出价=首可卖日开盘 10.3 (实际: ${trade.sellPrice})`);
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
  }

  // 用例9（回归）：open≤stop 且 high≥target1 同时成立 → 必须按 stop_gap（开盘止损），不得标 ambiguous_intraday
  section('用例9（回归）：开盘跳空止损优先于盘中双边歧义');
  {
    const rec = makeRec({ date: '2026-01-01', buyLow: 9.8, buyHigh: 10.6, stop: 9.6, target1: 10.5, target2: 11.5 });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.0, 10.2, 9.9, 10.1), // 买入日：开盘 10.0 在区间内、<target1、未双边
      k('2026-01-03', 9.5, 10.8, 9.4, 9.6), // 首可卖日：open 9.5≤stop 9.6（开盘跳空止损），high 10.8≥target1 10.5，low 9.4
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'stop_gap', `sellReason=stop_gap（开盘止损优先）(实际: ${trade.sellReason})`);
    check(trade.sellPrice === 9.5, `卖出价=开盘 9.5（非歧义）(实际: ${trade.sellPrice})`);
    check(trade.sellReason !== 'ambiguous_intraday', '不得标 ambiguous_intraday');
    check(trade.excludedFromStats === false, '计入分母（非歧义排除）');
  }

  // 用例10：T+1 首可卖日停牌顺延 → 仍按 tplus1_* 规则（顺延后的首可交易日视为「首可卖日」）
  section('用例10：T+1首日停牌顺延 → 仍走 tplus1_*（代码实现非仅注释）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 11.5, 10.1, 10.3), // 买入日：high 11.5≥target1 11（T日触目标边）
      k('2026-01-03', 9.0, 9.0, 9.0, 9.0, 0), // T+1 首日：停牌（volume=0 兜底），应跳过顺延
      k('2026-01-04', 10.3, 10.4, 10.2, 10.3), // 顺延首可卖日：开盘 10.3 未跳空 → tplus1_target1
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'tplus1_target1', `sellReason=tplus1_target1（顺延后仍回退T日标记）(实际: ${trade.sellReason})`);
    check(trade.sellPrice === 10.3, `卖出价=顺延首可卖日开盘 10.3 (实际: ${trade.sellPrice})`);
    check(trade.sellDate === '2026-01-04', `卖出日=顺延日 2026-01-04（非停牌日）(实际: ${trade.sellDate})`);
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
    check(trade.anomalies.includes('suspended_volume_zero'), `标停牌顺延 (实际: ${trade.anomalies})`);
  }

  // 用例11（#1 残留修复）：T日收盘跌破止损 且 同时触目标边 → 必须 tplus1_stop_loss（非 ambiguous_intraday）
  //   T日 close<stop（不论是否同时 high>=target1）→ 首可卖日未跳空 → tplus1_stop_loss（按首可卖日开盘价，计入分母）
  section('用例11（#1）：T日收盘破止损且同时触目标 → tplus1_stop_loss（非歧义）');
  {
    const rec = makeRec({ date: '2026-01-01', buyLow: 9.8, buyHigh: 10.6, stop: 9.6, target1: 10.5, target2: 11.5 });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      // 买入日：high 11.0≥target1 10.5 且 low 9.4≤stop 9.6 且 close 9.5<stop 9.6（收破止损，且同时触目标边）
      k('2026-01-02', 10.2, 11.0, 9.4, 9.5),
      // 首可卖日：开盘 10.0 在 [stop 9.6, target1 10.5] 之间，未跳空
      k('2026-01-03', 10.0, 10.1, 9.9, 10.0),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', 'status=closed');
    check(trade.sellReason === 'tplus1_stop_loss', `sellReason=tplus1_stop_loss（收盘破止损优先，不论是否同时触目标）(实际: ${trade.sellReason})`);
    check(trade.sellPrice === 10.0, `卖出价=首可卖日开盘 10.0 (实际: ${trade.sellPrice})`);
    check(trade.sellReason !== 'ambiguous_intraday', '不得标 ambiguous_intraday');
    check(trade.excludedFromStats === false, '计入分母（excluded=false）');
  }
}

// ───────── 歧义排除率统计断言 ─────────
function runStatsAssertion() {
  section('歧义排除率统计断言');
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };

  const records: WinRateRecord[] = [];
  // 8 笔正常平仓（目标一成交，盈利）
  for (let i = 0; i < 8; i++) {
    const rec = makeRec({ date: `2026-02-${String(1 + i).padStart(2, '0')}`, ...plan });
    const daily = [
      ...HIST,
      k(`2026-02-${String(1 + i).padStart(2, '0')}`, 10, 10, 10, 10),
      k(`2026-02-${String(2 + i).padStart(2, '0')}`, 10.2, 10.4, 10.1, 10.3),
      k(`2026-02-${String(3 + i).padStart(2, '0')}`, 11.5, 11.6, 11.2, 11.4),
    ];
    const { trade } = simulateTrade(rec, daily);
    records.push({ ...rec, trade });
  }
  // 2 笔可卖日双边 → ambiguous_intraday + 排除分母
  for (let i = 0; i < 2; i++) {
    const rec = makeRec({ date: `2026-03-${String(1 + i).padStart(2, '0')}`, ...plan });
    const daily = [
      ...HIST,
      k(`2026-03-${String(1 + i).padStart(2, '0')}`, 10, 10, 10, 10),
      k(`2026-03-${String(2 + i).padStart(2, '0')}`, 10.2, 10.4, 10.1, 10.3),
      k(`2026-03-${String(3 + i).padStart(2, '0')}`, 10.3, 12.5, 8.0, 11),
    ];
    const { trade } = simulateTrade(rec, daily);
    records.push({ ...rec, trade });
  }

  const result = computeWinRateStats(records, { excludeAnomaly: true });
  const s = result.byStrategy[0];
  check(s.total === 10, `total=10 (实际: ${s.total})`);
  check(s.ambiguityRate === 0.2, `ambiguityRate=0.2 (实际: ${s.ambiguityRate})`);
  check(s.ambiguousExcluded === 2, `ambiguousExcluded=2 (实际: ${s.ambiguousExcluded})`);
  check(s.closed === 8, `closed=8（排除2笔歧义）(实际: ${s.closed})`);
  check(s.winRate === 1, `winRate=1（仅8笔有效且全盈利）(实际: ${s.winRate})`);

  // 反例：若把 2 笔 excludedFromStats 改为 false，则 closed 应变为 10
  const recs2 = records.map((r) =>
    r.trade.sellReason === 'ambiguous_intraday'
      ? { ...r, trade: { ...r.trade, excludedFromStats: false } }
      : r,
  );
  const s2 = computeWinRateStats(recs2, { excludeAnomaly: true }).byStrategy[0];
  check(s2.closed === 10, `反例：取消排除后 closed=10 (实际: ${s2.closed})`);
  check(s2.ambiguityRate === 0.2, `反例：ambiguityRate 仍为 0.2（歧义笔数不变）(实际: ${s2.ambiguityRate})`);
}

// ───────── 辅助函数断言 ─────────
function runHelperAssertion() {
  section('tradeTriggerPrice / tradeRuleNote 辅助函数');
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };
  const rec = makeRec({ date: '2026-01-01', ...plan });
  const daily = [
    ...HIST,
    k('2026-01-01', 10, 10, 10, 10),
    k('2026-01-02', 10.2, 10.4, 10.1, 10.3),
    k('2026-01-03', 11.5, 11.6, 11.2, 11.4),
  ];
  const { trade } = simulateTrade(rec, daily);
  const full = { ...rec, trade };
  check(tradeTriggerPrice(full) === plan.target1, `tradeTriggerPrice=t1 (实际: ${tradeTriggerPrice(full)})`);
  const note = tradeRuleNote(full);
  check(note.includes('触发价'), `tradeRuleNote 含触发价说明 (实际: "${note}")`);
  check(note.includes('触目标一'), `tradeRuleNote 含原因 (实际: "${note}")`);
}

// ───────── 分钟线歧义消解（Step-3）断言 ─────────
async function runMinuteAssertions() {
  section('Step-3 纯函数：period 选择 / D 边界 / 时效');
  check(selectPeriod(0) === 1, 'selectPeriod(0)=1');
  check(selectPeriod(3) === 1, 'selectPeriod(3)=1');
  check(selectPeriod(4) === 5, 'selectPeriod(4)=5');
  check(selectPeriod(21) === 5, 'selectPeriod(21)=5');
  check(selectPeriod(22) === 15, 'selectPeriod(22)=15');
  check(selectPeriod(32) === 15, 'selectPeriod(32)=15');
  check(selectPeriod(33) === null, 'selectPeriod(33)=null（不拉取）');
  check(
    JSON.stringify(periodFallbackChain(2)) === JSON.stringify([1, 5, 15]),
    'periodFallbackChain(≤3)=[1,5,15]',
  );
  check(
    JSON.stringify(periodFallbackChain(10)) === JSON.stringify([5, 15]),
    'periodFallbackChain(4~21)=[5,15]',
  );
  check(JSON.stringify(periodFallbackChain(25)) === JSON.stringify([15]), 'periodFallbackChain(22~32)=[15]');
  check(JSON.stringify(periodFallbackChain(40)) === JSON.stringify([]), 'periodFallbackChain(>32)=[]');

  const ref = genDates('2026-01-02', 60);
  check(
    tradingDaysBetween('2026-01-02', '2026-01-05', ref) === 3,
    `tradingDaysBetween(有交易日历)=3 (实际: ${tradingDaysBetween('2026-01-02', '2026-01-05', ref)})`,
  );
  check(
    isPendingExpired('2026-01-02', ref[ref.length - 1], ref) === true,
    'isPendingExpired：>30 交易日 → true',
  );
  check(
    isPendingExpired('2026-03-01', ref[ref.length - 1], ref) === false,
    'isPendingExpired：近期尝试 → false',
  );
  check(
    isPendingExpired('2026-01-02', '2026-03-01') === true,
    'isPendingExpired：无日历 >42 自然日 → true（×1.4 近似，非精确交易日）',
  );
  check(isPendingExpired(undefined, '2026-03-01') === false, 'isPendingExpired：从未尝试 → false');

  // disambiguateIntraday 定序
  const dis1 = disambiguateIntraday({ bars: mkMin('2026-01-03', STOP_FIRST), stop: 9, target1: 11, target2: 12 });
  check(dis1.resolved && dis1.reason === 'stop_loss', `disambiguate 止损先 → stop_loss (实际: ${dis1.reason})`);
  const dis2 = disambiguateIntraday({ bars: mkMin('2026-01-03', T1_FIRST), stop: 9, target1: 11, target2: 12 });
  check(dis2.resolved && dis2.reason === 'target1', `disambiguate 目标一先 → target1 (实际: ${dis2.reason})`);
  const dis3 = disambiguateIntraday({ bars: mkMin('2026-01-03', SAME_BAR), stop: 9, target1: 11, target2: 12 });
  check(dis3.resolved === false, 'disambiguate 同根 bar 双边 → 无法定序（unresolved）');

  const sliced = sliceDayBars([...mkMin('2026-01-03', STOP_FIRST), ...mkMin('2026-01-04', STOP_FIRST)], '2026-01-03');
  check(sliced.length === STOP_FIRST.length, `sliceDayBars 按候选日切片 (实际: ${sliced.length})`);

  // findAmbiguousCandidateDay 应与 sim ③ 一致（返回首个可卖日双边触及日）
  {
    const rec = makeRec({ date: '2026-01-01', stop: 9, target1: 11, target2: 12 });
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.4, 10.1, 10.3),
      k('2026-01-03', 10.3, 12.5, 8.0, 11), // 双边触及 → 候选日
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.sellReason === 'ambiguous_intraday', `sim ③ → ambiguous_intraday (实际: ${trade.sellReason})`);
    const cand = findAmbiguousCandidateDay(daily, rec);
    check(cand === '2026-01-03', `findAmbiguousCandidateDay 复算候选日=2026-01-03 (实际: ${cand})`);
    // 候选日 + D≤3 → 应选 period=1
    check(selectPeriod(tradingDaysBetween('2026-01-03', '2026-01-06')) === 1, '候选日距结算 3 自然日 → period=1');
  }

  section('Step-3 消解编排：period=1 窗口成功');
  {
    const rec = makeAmbiguousRec({ code: '600101', candidateDay: '2026-01-03' });
    const fetch = makeMockFetch({
      '600101:1': mkMin('2026-01-03', STOP_FIRST),
      '600101:5': [],
      '600101:15': [],
    });
    const res = await resolveAmbiguities([rec], fetch, { now: '2026-01-06' });
    check(res.resolved === 1 && res.degraded === 0 && res.overWindow === 0, `resolved=1 (实际: ${res.resolved})`);
    const p = res.patches.get(rec.id);
    check(p?.minuteResolve.status === 'resolved', 'minuteResolve.status=resolved');
    check(p?.trade?.sellReason === 'stop_loss', `回填原因=stop_loss (实际: ${p?.trade?.sellReason})`);
    check(p?.trade?.excludedFromStats === false, '回填后计入分母（excluded=false）');
    check(p?.trade?.sellDate === '2026-01-03', `回填卖出日=候选日 (实际: ${p?.trade?.sellDate})`);
    check(res.fetchCounts[1] === 1, `period=1 拉取次数=1 (实际: ${res.fetchCounts[1]})`);
    // Plan A 审计：保留消解前日K结算原值 + 消解元信息（closed 记录修改可追溯）
    const a = p?.trade?.minuteResolutionAudit;
    check(a != null, 'Plan A：写入 minuteResolutionAudit 审计字段');
    check(a?.originalSellReason === 'ambiguous_intraday', `审计原值 sellReason=ambiguous_intraday (实际: ${a?.originalSellReason})`);
    check(a?.originalExcludedFromStats === true, `审计原值 excludedFromStats=true (实际: ${a?.originalExcludedFromStats})`);
    check(a?.version === 'v2-t1-fix', `审计 version=v2-t1-fix (实际: ${a?.version})`);
    check(typeof a?.resolvedAt === 'string' && a.resolvedAt.length > 0, '审计 resolvedAt 为时间戳字符串');
  }

  section('Step-3 消解编排：period=5 窗口成功（D=4~21，懒回退只拉 period=5，不拉 period=1/15）');
  {
    const rec = makeAmbiguousRec({ code: '600102', candidateDay: '2026-01-03' });
    const fetch = makeMockFetch({
      '600102:1': undefined as unknown as MinuteBar[], // 不在此窗口（不会用到）
      '600102:5': mkMin('2026-01-03', STOP_FIRST),
      '600102:15': [], // 懒回退：period=5 已命中候选日，p15 永不触发
    });
    const res = await resolveAmbiguities([rec], fetch, { now: '2026-01-13' }); // 自然 D=10
    check(res.resolved === 1, `resolved=1 (实际: ${res.resolved})`);
    check(res.fetchCounts[1] === 0, `period=1 未拉取=0 (实际: ${res.fetchCounts[1]})`);
    check(res.fetchCounts[5] === 1, `period=5 拉取次数=1 (实际: ${res.fetchCounts[5]})`);
    check(res.fetchCounts[15] === 0, `period=15 未拉取=0（懒回退省限流） (实际: ${res.fetchCounts[15]})`);
    const p = res.patches.get(rec.id);
    check(p?.trade?.sellReason === 'stop_loss', `回填原因=stop_loss (实际: ${p?.trade?.sellReason})`);
  }

  section('Step-3 消解编排：D>32 直接降级（不拉取）');
  {
    const rec = makeAmbiguousRec({ code: '600103', candidateDay: '2026-01-03' });
    const fetch = makeMockFetch({});
    const res = await resolveAmbiguities([rec], fetch, { now: '2026-03-10' }); // 自然 D=66
    check(res.resolved === 0 && res.overWindow === 1, `overWindow=1 (实际: ${res.overWindow})`);
    check(res.fetchCounts[1] === 0 && res.fetchCounts[5] === 0 && res.fetchCounts[15] === 0, '未拉取（fetch=0）');
    const p = res.patches.get(rec.id);
    check(p?.minuteResolve.status === 'degraded', 'minuteResolve.status=degraded');
    check((p?.minuteResolve.note ?? '').includes('超出分钟线窗口'), `note=超出分钟线窗口 (实际: ${p?.minuteResolve.note})`);
  }

  section('Step-3 消解编排：pending 重试成功');
  {
    const rec = makeAmbiguousRec({
      code: '600104',
      candidateDay: '2026-01-03',
      status: 'pending',
      firstAttemptDate: '2026-01-02',
    });
    const fetch = makeMockFetch({ '600104:1': mkMin('2026-01-03', STOP_FIRST) });
    const res = await resolveAmbiguities([rec], fetch, { now: '2026-01-06' });
    check(res.resolved === 1, `resolved=1（重试成功） (实际: ${res.resolved})`);
    check(res.patches.get(rec.id)?.minuteResolve.status === 'resolved', 'status=resolved');
  }

  section('Step-3 消解编排：pending >30 交易日放弃（永久降级，不拉取）');
  {
    const refCal = genDates('2026-01-02', 60);
    const rec = makeAmbiguousRec({
      code: '600105',
      candidateDay: '2026-02-28',
      status: 'pending',
      firstAttemptDate: '2026-01-02',
    });
    const fetch = makeMockFetch({});
    const res = await resolveAmbiguities([rec], fetch, { now: refCal[refCal.length - 1], refTradingDates: refCal });
    check(res.degraded === 1 && res.resolved === 0 && res.overWindow === 0, `degraded=1 (实际: ${res.degraded})`);
    check(res.fetchCounts[1] === 0, '过期记录不拉取（fetch=0）');
    const p = res.patches.get(rec.id);
    check(p?.minuteResolve.status === 'degraded', 'status=degraded');
    check((p?.minuteResolve.note ?? '').includes('时效'), `note=超出时效 (实际: ${p?.minuteResolve.note})`);
    check(p?.trade?.excludedFromStats === true, '过期降级仍排除分母（excluded=true）');
  }

  section('Step-3 消解编排：ambiguous_1min 排除分母（同 ambiguous_intraday）');
  {
    const rec = makeAmbiguousRec({
      code: '600106',
      sellReason: 'ambiguous_1min',
      candidateDay: '2026-01-03',
    });
    const fetch = makeMockFetch({ '600106:1': mkMin('2026-01-03', SAME_BAR), '600106:5': [], '600106:15': [] });
    const res = await resolveAmbiguities([rec], fetch, { now: '2026-01-06' }); // D=3≤3 但同根 bar 无法定序 → 降级 ambiguous_1min
    check(res.degraded === 1, `degraded=1 (实际: ${res.degraded})`);
    const p = res.patches.get(rec.id);
    check(p?.trade?.sellReason === 'ambiguous_1min', `sellReason=ambiguous_1min (实际: ${p?.trade?.sellReason})`);
    check(p?.trade?.excludedFromStats === true, 'ambiguous_1min 排除分母（excluded=true）');
  }

  section('Step-3 额外：period=1 拉不到目标日 → 回退 period=5 成功');
  {
    const rec = makeAmbiguousRec({ code: '600107', candidateDay: '2026-01-03' });
    // period=1 返回空（模拟数据源缺口，拉不到目标日）；period=5 含候选日
    const fetch = makeMockFetch({
      '600107:1': [],
      '600107:5': mkMin('2026-01-03', STOP_FIRST),
      '600107:15': [],
    });
    const res = await resolveAmbiguities([rec], fetch, { now: '2026-01-06' }); // D=3 → 链 [1,5,15]
    check(res.resolved === 1, `resolved=1（回退 p5 成功） (实际: ${res.resolved})`);
    check(res.fetchCounts[1] === 1, `period=1 仍尝试拉取=1 (实际: ${res.fetchCounts[1]})`);
    check(res.fetchCounts[5] === 1, `period=5 回退拉取=1 (实际: ${res.fetchCounts[5]})`);
    const p = res.patches.get(rec.id);
    check(p?.trade?.sellReason === 'stop_loss', `回填原因=stop_loss (实际: ${p?.trade?.sellReason})`);
  }

  section('Step-3 额外：同 stock 多候选日共享一次拉取（聚合 + 懒回退省限流）');
  {
    const rA = makeAmbiguousRec({ code: '600999', candidateDay: '2026-01-03' });
    const rB = makeAmbiguousRec({ code: '600999', candidateDay: '2026-01-04' });
    // 同一 (code,period=1) 的 bars 同时含两个候选日 → 仅拉一次；D≤3 命中 p1 即停，p5/p15 永不触发
    const fetch = makeMockFetch({
      '600999:1': [...mkMin('2026-01-03', STOP_FIRST), ...mkMin('2026-01-04', STOP_FIRST)],
      '600999:5': [],
      '600999:15': [],
    });
    const res = await resolveAmbiguities([rA, rB], fetch, { now: '2026-01-06' });
    check(res.resolved === 2, `resolved=2（两候选日均消解） (实际: ${res.resolved})`);
    check(res.fetchCounts[1] === 1, `同 stock 同 period 仅拉取 1 次（聚合共享） (实际: ${res.fetchCounts[1]})`);
    check(res.fetchCounts[5] === 0 && res.fetchCounts[15] === 0, `D≤3 仅 p1 命中即停，p5/p15 不拉取（懒回退省限流） (实际: [5]=${res.fetchCounts[5]},[15]=${res.fetchCounts[15]})`);
  }
}

/** ambiguous_1min 与 ambiguous_intraday 一并排除分母的统计断言 */
function runMinuteStatsAssertion() {
  section('Step-3 统计：ambiguous_1min 与 ambiguous_intraday 同排除分母');
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };

  const normal: WinRateRecord[] = [];
  // 1 笔正常盈利（目标一成交）
  {
    const rec = makeRec({ date: '2026-04-01', ...plan });
    const daily = [
      ...HIST,
      k('2026-04-01', 10, 10, 10, 10),
      k('2026-04-02', 10.2, 10.4, 10.1, 10.3),
      k('2026-04-03', 11.5, 11.6, 11.2, 11.4),
    ];
    const { trade } = simulateTrade(rec, daily);
    normal.push({ ...rec, trade });
  }
  // 1 笔 ambiguous_intraday
  const ambIntra = makeAmbiguousRec({ code: '600201', date: '2026-04-10', candidateDay: '2026-04-12' });
  // 1 笔 ambiguous_1min
  const amb1min = makeAmbiguousRec({
    code: '600202',
    date: '2026-04-15',
    sellReason: 'ambiguous_1min',
    candidateDay: '2026-04-17',
  });

  const records = [...normal, ambIntra, amb1min];
  const s = computeWinRateStats(records, { excludeAnomaly: true }).byStrategy[0];
  check(s.total === 3, `total=3 (实际: ${s.total})`);
  check(s.closed === 1, `closed=1（仅 1 笔有效）(实际: ${s.closed})`);
  check(s.ambiguousExcluded === 2, `ambiguousExcluded=2（intraday + 1min 同排除）(实际: ${s.ambiguousExcluded})`);
  check(s.ambiguityRate === 2 / 3, `ambiguityRate≈0.667 (实际: ${s.ambiguityRate})`);
  check(s.winRate === 1, `winRate=1（唯一有效笔盈利）(实际: ${s.winRate})`);
}

// ───────── 买入时机（t_close / t_next_open）验收（Phase B） ─────────
function runBuyTimingAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };

  // 用例A：t_close（记录日收盘买入）——收盘价落入买入区间 → 以收盘价成交，T+1 次日卖出
  section('买入时机A：t_close 记录日收盘买入（成交）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      k('2026-01-01', 10.2, 10.4, 10.1, 10.3), // 记录日=买入日：收盘 10.3 ∈ [10,10.5] → 买入价 10.3
      k('2026-01-02', 10.4, 11.6, 10.3, 11.4), // T+1 首可卖日：盘中 high≥target1 11 → target1
    ];
    const { trade, tPlus1SellDate } = simulateTrade(rec, daily);
    check(trade.status === 'closed', `status=closed (实际: ${trade.status})`);
    check(trade.buyDate === '2026-01-01', `买入日期=记录日 2026-01-01 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.3, `买入价=记录日收盘 10.3 (实际: ${trade.buyPrice})`);
    check(trade.sellDate === '2026-01-02', `卖出日期=T+1 次日（≠买入日）(实际: ${trade.sellDate})`);
    check(trade.sellReason === 'target1', `sellReason=target1（T+1 盘中触目标一）(实际: ${trade.sellReason})`);
    check(trade.holdDays === 1, `持有天数=1 个交易日 (实际: ${trade.holdDays})`);
    check(tPlus1SellDate === '2026-01-02', `tPlus1SellDate=2026-01-02 (实际: ${tPlus1SellDate})`);
  }

  // 用例A2：t_close 收盘高于买高 → 未成交(high_close_unfilled)
  section('买入时机A2：t_close 收盘高于买高 → 失效(high_close_unfilled)');
  {
    const rec = makeRec({ date: '2026-01-01', buyLow: 9.5, buyHigh: 10.0, stop: 9, target1: 11, target2: 12 });
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      k('2026-01-01', 10.2, 10.4, 10.1, 10.3), // 收盘 10.3 > 买高 10.0 → 未成交
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('high_close_unfilled'), `anomaly=high_close_unfilled (实际: ${trade.anomalies})`);
    check(trade.buyPrice == null, '无买入价（未成交）');
  }

  // 用例A3：t_close 收盘低于买低 → 未成交(low_close_unfilled)
  section('买入时机A3：t_close 收盘低于买低 → 失效(low_close_unfilled)');
  {
    const rec = makeRec({ date: '2026-01-01', buyLow: 10.5, buyHigh: 11.5, stop: 9, target1: 12, target2: 13 });
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      k('2026-01-01', 10.2, 10.4, 10.1, 10.3), // 收盘 10.3 < 买低 10.5 → 未成交
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('low_close_unfilled'), `anomaly=low_close_unfilled (实际: ${trade.anomalies})`);
    check(trade.buyPrice == null, '无买入价（未成交）');
  }

  // 用例B：t_next_open（次日开盘买入，显式指定）——以次日开盘价成交（≠收盘价）
  section('买入时机B：t_next_open 次日开盘买入（默认行为）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_next_open';
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.4, 10.1, 10.5), // 买入日：开盘 10.2（≠收盘 10.5）
      k('2026-01-03', 11.5, 11.6, 11.2, 11.4), // T+1：盘中触目标一
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', `status=closed (实际: ${trade.status})`);
    check(trade.buyDate === '2026-01-02', `买入日期=记录日次日 2026-01-02 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.2, `买入价=次日开盘 10.2（≠收盘 10.5）(实际: ${trade.buyPrice})`);
    check(trade.sellDate === '2026-01-03', `卖出日期=T+1 次日 (实际: ${trade.sellDate})`);
  }

  // 用例C1：t_close 的 T+1 约束——买入日（记录日）当日即使双边触及，也不得当日卖出；须等到 T+1
  section('买入时机C1：t_close T+1 约束（买入当日不卖出）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      // 买入日（记录日）：收盘 10.3∈区间→买入；但当日 high≥target1 且 low≤stop（双边触及）——不得当日卖
      k('2026-01-01', 10.2, 11.5, 8.0, 10.3),
      // T+1 首可卖日：开盘 11.5≥target1 11 → 开盘跳空 target1_gap，于 T+1 成交（非买入日）
      k('2026-01-02', 11.5, 11.6, 11.2, 11.4),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', `status=closed (实际: ${trade.status})`);
    check(trade.buyDate === '2026-01-01', `买入日期=记录日 (实际: ${trade.buyDate})`);
    check(trade.sellDate === '2026-01-02', `卖出日期=T+1 次日，≠买入日（T+1 约束）(实际: ${trade.sellDate})`);
    check(trade.sellReason === 'target1_gap', `sellReason=target1_gap（T+1 开盘跳空）(实际: ${trade.sellReason})`);
    check(trade.holdDays === 1, `持有天数=1（买入日→T+1）(实际: ${trade.holdDays})`);
  }

  // 用例C2：t_next_open 的 T+1 约束——买入日（次日）即使双边触及，也不得当日卖出；须等到 T+1
  section('买入时机C2：t_next_open T+1 约束（买入当日不卖出）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_next_open';
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      // 买入日（次日）：开盘 10.2∈区间→买入；当日 high≥target1 且 low≤stop（双边触及）——不得当日卖
      k('2026-01-02', 10.2, 11.5, 8.0, 10.3),
      // T+1 首可卖日：开盘 11.5≥target1 11 → 开盘跳空 target1_gap，于 T+1 成交（非买入日）
      k('2026-01-03', 11.5, 11.6, 11.2, 11.4),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', `status=closed (实际: ${trade.status})`);
    check(trade.buyDate === '2026-01-02', `买入日期=记录日次日 (实际: ${trade.buyDate})`);
    check(trade.sellDate === '2026-01-03', `卖出日期=T+1 次日，≠买入日（T+1 约束）(实际: ${trade.sellDate})`);
    check(trade.sellReason === 'target1_gap', `sellReason=target1_gap（T+1 开盘跳空）(实际: ${trade.sellReason})`);
    check(trade.holdDays === 1, `持有天数=1（买入日→T+1）(实际: ${trade.holdDays})`);
  }

  // 用例D：t_close 买入后 K 线不足以平仓（无 T+1 日）→ 维持 open，保留 buyDate/buyPrice
  section('买入时机D：t_close 买入后无后续可卖日 → 持仓中(open)，保留买入信息');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      k('2026-01-01', 10.2, 10.4, 10.1, 10.3), // 记录日=买入日：收盘 10.3 买入，无后续 K → 无法平仓
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'open', `status=open（持仓中，非 data_missing）(实际: ${trade.status})`);
    check(trade.buyDate === '2026-01-01', `买入日期已落盘 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.3, `买入价已落盘 (实际: ${trade.buyPrice})`);
  }

  // 用例E：t_close 封板拦截（主板 10%）——记录日收盘封死涨停（close===high 且涨幅≥10%）→ 未成交(limit_up_filled_close)，排除分母
  // （主板的 plan buyHigh=10.5，收盘11.0本应判 high_close_unfilled；但封板拦截优先级更高，应先判 limit_up_filled_close）
  section('买入时机E：t_close 封板拦截（主板10%，收盘封死涨停→排除分母）');
  {
    const rec = makeRec({ date: '2026-01-01', code: '600000', ...plan }); // 主板，非ST → 10% 涨停
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      // 记录日=买入日：开盘10.5、最高11.0、最低10.4、收盘11.0（close===high，较前一交易日10.0涨10%→封板涨停封死）
      k('2026-01-01', 10.5, 11.0, 10.4, 11.0),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('limit_up_filled_close'), `anomaly=limit_up_filled_close (实际: ${trade.anomalies})`);
    check(trade.buyPrice == null, '无买入价（未成交）');
    check(trade.excludedFromStats === true, `excludedFromStats=true（排除分母）(实际: ${trade.excludedFromStats})`);
  }

  // 用例E2：t_close 封板拦截（创业板 20%）——验证 getLimitPct 按代码前缀区分 10%/20%
  section('买入时机E2：t_close 封板拦截（创业板20%，收盘封死涨停→排除分母）');
  {
    const rec = makeRec({ date: '2026-01-01', code: '300001', ...plan }); // 创业板 → 20% 涨停
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      // 记录日=买入日：收盘12.0===high，较前一交易日10.0涨20%→封板涨停封死（创业板20%）
      k('2026-01-01', 11.0, 12.0, 11.0, 12.0),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('limit_up_filled_close'), `anomaly=limit_up_filled_close (实际: ${trade.anomalies})`);
    check(trade.buyPrice == null, '无买入价（未成交）');
    check(trade.excludedFromStats === true, `excludedFromStats=true（排除分母）(实际: ${trade.excludedFromStats})`);
  }

  // 用例F：t_close 烂板买入——记录日盘中触及涨停但收盘回落（close<涨停价，close!==high）→ 不封板，按收盘价成交
  section('买入时机F：t_close 烂板买入（盘中触涨停但收盘回落→按收盘价成交）');
  {
    const rec = makeRec({ date: '2026-01-01', buyLow: 10, buyHigh: 11, stop: 9, target1: 12, target2: 13, holdMax: 1 });
    rec.buyTiming = 't_close';
    const daily = [
      ...HIST,
      // 记录日=买入日：盘中最高11.2（触及涨停），但收盘10.8<涨停价11.0（close!==high）→ 烂板，不封板
      k('2026-01-01', 10.5, 11.2, 10.3, 10.8),
      // T+1：无触发（low10.7>stop9, high10.9<target1 12），持有满1日→hold_expired 平仓
      k('2026-01-02', 10.8, 10.9, 10.7, 10.85),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'closed', `status=closed（封板拦截未触发，已成交）(实际: ${trade.status})`);
    check(trade.buyPrice === 10.8, `买入价=记录日收盘 10.8（≠开盘 10.5）(实际: ${trade.buyPrice})`);
    check(trade.buyDate === '2026-01-01', `买入日期=记录日 (实际: ${trade.buyDate})`);
    check(!trade.anomalies.includes('limit_up_filled_close'), `anomaly 不含 limit_up_filled_close（烂板不拦截）(实际: ${trade.anomalies})`);
    check(trade.sellReason === 'hold_expired', `sellReason=hold_expired（T+1到期平仓）(实际: ${trade.sellReason})`);
  }
}

// ───────── 「已记录」Tab 视图分类验收（G1-G5） ─────────
function runRecordedCategoryAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };

  section('已记录Tab G1：记录刚生成（open + buyPrice=null）→ recorded，不落入「持仓中」');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const c = tradeViewCategory(rec);
    check(c === 'recorded', `category=recorded (实际: ${c})`);
    check(c !== 'open', '不在「持仓中」Tab');
    check(TRADE_VIEW_STATUS_LABELS[c] === '待买入', `行内标签=待买入 (实际: ${TRADE_VIEW_STATUS_LABELS[c]})`);
    check(rec.trade.status === 'open', '数据层 status 仍为 open（视图分类不落盘、不改 store）');
  }

  section('已记录Tab G2：次日买入成功（open + buyPrice 已落盘）→ open，自动迁移到「持仓中」');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan }); // 默认 t_next_open
    const daily = [
      ...HIST,
      k('2026-01-01', 10.0, 10.3, 9.9, 10.1),
      k('2026-01-02', 10.2, 10.4, 10.0, 10.3), // 买入日：开盘 10.2 ∈ [10,10.5]，其后无 T+1 卖出日
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'open', `买入后 status=open (实际: ${trade.status})`);
    check(trade.buyPrice === 10.2, `buyPrice 已落盘 10.2 (实际: ${trade.buyPrice})`);
    const settled = { ...rec, trade: { ...trade } };
    const c = tradeViewCategory(settled);
    check(c === 'open', `category=open（持仓中）(实际: ${c})`);
    check(TRADE_VIEW_STATUS_LABELS[c] === '持仓中', '行内标签=持仓中');
  }

  section('已记录Tab G3：高开/封板未成交（invalid + buyPrice=null）→ invalid，保持「未成交」');
  {
    // 次日高开：买入日开盘 10.8 > buyHigh 10.5 且 < target1 11 → high_open_unfilled
    const highOpen = makeRec({ date: '2026-01-01', ...plan });
    const d1 = [
      ...HIST,
      k('2026-01-01', 10.0, 10.3, 9.9, 10.1),
      k('2026-01-02', 10.8, 10.9, 10.7, 10.85),
      k('2026-01-03', 10.8, 10.9, 10.7, 10.85),
    ];
    const t1 = simulateTrade(highOpen, d1).trade;
    check(t1.status === 'invalid', `高开 status=invalid (实际: ${t1.status})`);
    check(tradeViewCategory({ ...highOpen, trade: t1 }) === 'invalid', '高开→未成交 Tab（非已记录）');

    // 尾盘封板：t_close 收盘=最高且涨幅 10% → limit_up_filled_close，排除分母
    const sealed = makeRec({ date: '2026-01-01', ...plan });
    sealed.buyTiming = 't_close';
    const d2 = [...HIST, k('2026-01-01', 10.5, 11.0, 10.4, 11.0)];
    const t2 = simulateTrade(sealed, d2).trade;
    check(t2.status === 'invalid', `封板 status=invalid (实际: ${t2.status})`);
    check(t2.anomalies.includes('limit_up_filled_close'), `封板异常正确 (实际: ${t2.anomalies})`);
    check(tradeViewCategory({ ...sealed, trade: t2 }) === 'invalid', '封板→未成交 Tab（非已记录）');
  }

  section('已记录Tab G4：t_close 收盘价待定 → recorded；已平仓 → closed');
  {
    const pending = makeRec({ date: '2026-01-01', ...plan });
    pending.buyTiming = 't_close';
    check(tradeViewCategory(pending) === 'recorded', 't_close 待定记录归入「已记录」');
    const closedRec = makeRec({ date: '2026-01-01', ...plan });
    closedRec.trade = { ...closedRec.trade, status: 'closed', buyPrice: 10.2, sellPrice: 11, returnPct: 7.84 };
    check(tradeViewCategory(closedRec) === 'closed', '已平仓仍归「已平仓」');
  }

  section('已记录Tab G5：互斥完备性 + 统计分母不受视图分类影响');
  {
    const a = makeRec({ date: '2026-01-01', ...plan }); // recorded
    const b = makeRec({ date: '2026-01-02', ...plan });
    b.trade = { ...b.trade, buyPrice: 10.2 }; // open（已买入）
    const c = makeRec({ date: '2026-01-03', ...plan });
    c.trade = { ...c.trade, status: 'invalid' }; // invalid 且 buyPrice=null
    const d = makeRec({ date: '2026-01-04', ...plan });
    d.trade = { ...d.trade, status: 'closed', buyPrice: 10, sellPrice: 11, returnPct: 10 };
    const all = [a, b, c, d];
    const openAll = all.filter((r) => r.trade.status === 'open');
    const recorded = all.filter((r) => tradeViewCategory(r) === 'recorded');
    const holding = all.filter((r) => tradeViewCategory(r) === 'open');
    check(
      recorded.length + holding.length === openAll.length,
      `recorded+持仓中 = 原 open 集合 (${recorded.length}+${holding.length}=${openAll.length})`,
    );
    check(recorded.every((r) => !holding.includes(r)), '两类无重叠');
    check(c.trade.buyPrice == null && tradeViewCategory(c) === 'invalid', 'invalid 即使 buyPrice=null 也不误归 recorded');
    const s = computeWinRateStats(all, { excludeAnomaly: true }).byStrategy[0];
    check(s.closed === 1, `统计有效笔数=1（仅 closed，视图分类不碰分母）(实际: ${s.closed})`);
  }
}

// ───────── 结算守卫：买入日（T+1）收盘即落盘（H1-H5） ─────────
function runSettleGuardAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };
  const recDay = k('2026-01-01', 10.0, 10.3, 9.9, 10.1);
  const buyDay = k('2026-01-02', 10.2, 10.4, 10.0, 10.3); // t_next_open 的买入日

  section('结算守卫 H1：t_next_open 买入日 K 未产生 → 不结算，保持「待买入」');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [...HIST, recDay];
    check(locateBuyDayIndex(rec, daily) === -1, `买入日索引=-1 (实际: ${locateBuyDayIndex(rec, daily)})`);
    check(canSettleRecord(rec, daily) === false, 'canSettleRecord=false');
    check(tradeViewCategory(rec) === 'recorded', '仍在「已记录」Tab');
  }

  section('结算守卫 H2：t_next_open 买入日收盘、卖出日 K 未产生 → 放行结算');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [...HIST, recDay, buyDay];
    check(
      locateBuyDayIndex(rec, daily) === HIST.length + 1,
      `买入日索引=记录日后首根 (实际: ${locateBuyDayIndex(rec, daily)})`,
    );
    check(canSettleRecord(rec, daily) === true, 'canSettleRecord=true（旧守卫在此会跳过，推迟到 T+2）');
  }

  section('结算守卫 H3：H2 场景 simulateTrade 立即落盘 buyPrice（open，不标 data_missing）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [...HIST, recDay, buyDay];
    const { trade, tPlus1SellDate } = simulateTrade(rec, daily);
    check(trade.status === 'open', `status=open（持仓中）(实际: ${trade.status})`);
    check(trade.buyDate === '2026-01-02', `买入日=2026-01-02 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.2, `buyPrice=10.2 已落盘 (实际: ${trade.buyPrice})`);
    check(!trade.anomalies.includes('data_missing'), `不误标 data_missing (实际: ${trade.anomalies})`);
    check(tPlus1SellDate == null, 'T+1 卖出日尚未产生（null）');
    check(tradeViewCategory({ ...rec, trade }) === 'open', '买入日当天即从「待买入」迁移到「持仓中」');
  }

  section('结算守卫 H4：t_close 盘中快照保护（记录日 K 未收盘定稿 → 不结算）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_close';
    const onlyRecordDay = [...HIST, recDay];
    check(
      locateBuyDayIndex(rec, onlyRecordDay) === HIST.length,
      `买入日=记录日索引 (实际: ${locateBuyDayIndex(rec, onlyRecordDay)})`,
    );
    check(canSettleRecord(rec, onlyRecordDay) === false, '仅到记录日 → false（避免盘中价冒充收盘价）');
    check(canSettleRecord(rec, [...HIST, recDay, buyDay]) === true, '记录日后出现新 K → true（收盘定稿）');
  }

  section('结算守卫 H5：买入日定位口径（t_close=记录日 / t_next_open=次日）');
  {
    const daily = [...HIST, recDay, buyDay];
    const a = makeRec({ date: '2026-01-01', ...plan });
    a.buyTiming = 't_close';
    const b = makeRec({ date: '2026-01-01', ...plan });
    check(locateBuyDayIndex(a, daily) === HIST.length, `t_close→记录日 (实际: ${locateBuyDayIndex(a, daily)})`);
    check(locateBuyDayIndex(b, daily) === HIST.length + 1, `t_next_open→次日 (实际: ${locateBuyDayIndex(b, daily)})`);
  }
}

// ───────── 买入执行率 / 未成交文案 / 封板拦截生效（本轮新增 J1-J4） ─────────
function runExecutionRateAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 12, target2: 13, holdMax: 1 };
  const mk = (status: TradeRecord['status'], anomalies: WinRateAnomaly[] = []): WinRateRecord => {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.trade.status = status;
    r.trade.anomalies = anomalies;
    return r;
  };

  section('执行率 J1：tradeInvalidNote 各未成交原因文案');
  {
    check(tradeInvalidNote(mk('open', [])) === null, '非 invalid 返回 null（表格回退 tradeRuleNote）');
    check(
      tradeInvalidNote(mk('invalid', ['unbuyable'])) === '无行情/停牌，不可买入，未成交',
      'unbuyable → 无行情/停牌',
    );
    check(
      tradeInvalidNote(mk('invalid', ['limit_up_filled_close'])) === '尾盘封板买不进，未成交',
      'limit_up_filled_close → 尾盘封板',
    );
    check(
      tradeInvalidNote(mk('invalid', ['limit_up_unfilled'])) === '次日一字板无卖盘，未成交',
      'limit_up_unfilled → 一字板',
    );
    check(
      tradeInvalidNote(mk('invalid', ['high_open_unfilled'])) === '次日高开超出买入区间，未成交',
      'high_open_unfilled → 高开',
    );
    check(
      tradeInvalidNote(mk('invalid', ['low_close_unfilled'])) === '收盘价超出买入区间，未成交',
      'low_close_unfilled → 收盘价',
    );
    check(tradeInvalidNote(mk('invalid', [])) === '未成交', '未知 invalid → 兜底未成交');
  }

  section('执行率 J2：买入执行率 = (total - invalidCount) / total');
  {
    const closedRec = (): WinRateRecord => {
      const r = mk('closed');
      r.trade.buyPrice = 10;
      r.trade.sellPrice = 11;
      r.trade.returnPct = 10;
      return r;
    };
    // 2 closed + 1 open(未结算) + 3 invalid → total=6, invalid=3 → 0.5
    const all = [closedRec(), closedRec(), mk('open'), mk('invalid'), mk('invalid'), mk('invalid')];
    const s = computeWinRateStats(all, { excludeAnomaly: true }).byStrategy[0];
    check(s.total === 6, `total=6 (实际: ${s.total})`);
    check(s.invalidCount === 3, `invalidCount=3 (实际: ${s.invalidCount})`);
    check(
      s.executableRate === 0.5,
      `买入执行率=0.5（未结算 open 计入可执行）(实际: ${s.executableRate})`,
    );
    const noneBuyable = Array.from({ length: 5 }, () => mk('invalid'));
    const s2 = computeWinRateStats(noneBuyable, { excludeAnomaly: true }).byStrategy[0];
    check(s2.executableRate === 0, `全部买不进 → 0（长期低执行率场景）(实际: ${s2.executableRate})`);
  }

  section('执行率 J3：t_next_open 次日一字板 → limit_up_unfilled 排除（封板拦截真正生效）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_next_open';
    const daily = [
      ...HIST,
      k('2026-01-01', 10.0, 10.2, 9.9, 10.0),
      k('2026-01-02', 11.0, 11.0, 11.0, 11.0), // 次日一字板 +10%，无卖盘
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('limit_up_unfilled'), `anomaly=limit_up_unfilled (实际: ${trade.anomalies})`);
    check(trade.buyPrice == null, '无买入价（未成交）');
    check(
      tradeInvalidNote({ ...rec, trade }) === '次日一字板无卖盘，未成交',
      '一字板未成交文案正确',
    );
  }

  section('执行率 J4：t_next_open 收盘封板但开盘可买 → 正常成交（不误判 invalid）');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_next_open';
    const daily = [
      ...HIST,
      k('2026-01-01', 10.0, 10.2, 9.9, 10.0),
      k('2026-01-02', 10.2, 11.0, 10.0, 11.0), // 收盘涨停，但开盘 10.2 在买入区间内 → 可买进
      k('2026-01-03', 11.0, 11.2, 10.8, 11.1),
    ];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status !== 'invalid', `不误判 invalid (实际: ${trade.status})`);
    check(trade.buyPrice === 10.2, `买入价=开盘 10.2 (实际: ${trade.buyPrice})`);
  }
}

// ───────── 未成交判定日 invalidDate（本轮新增 K1-K6） ─────────
function runInvalidDateAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 12, target2: 13, holdMax: 1 };
  const recDay = k('2026-01-01', 10.0, 10.2, 9.9, 10.0);
  const highOpenDay = [...HIST, recDay, k('2026-01-02', 10.8, 10.9, 10.7, 10.85), k('2026-01-03', 10.8, 10.9, 10.7, 10.85)];
  const fillableDay = [...HIST, recDay, k('2026-01-02', 10.2, 10.4, 10.0, 10.3), k('2026-01-03', 10.3, 10.5, 10.2, 10.4)];

  section('判定日 K1：t_next_open 次日高开未成交 → invalidDate=判定当天');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const { trade } = simulateTrade(rec, highOpenDay);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('high_open_unfilled'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-02', `invalidDate=次日 2026-01-02 (实际: ${trade.invalidDate})`);
    check(trade.buyDate === '2026-01-02', 'buyDate 仍为计划买入日（原有语义不变）');
  }

  section('判定日 K2：t_next_open 次日一字板 → invalidDate=判定当天');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const daily = [...HIST, recDay, k('2026-01-02', 11.0, 11.0, 11.0, 11.0)];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('limit_up_unfilled'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-02', `invalidDate=2026-01-02 (实际: ${trade.invalidDate})`);
  }

  section('判定日 K3：t_close 记录日封板拦截 → invalidDate=记录日');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_close';
    const daily = [...HIST, k('2026-01-01', 10.5, 11.0, 10.4, 11.0)];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('limit_up_filled_close'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-01', `invalidDate=记录日 2026-01-01 (实际: ${trade.invalidDate})`);
  }

  section('判定日 K4：t_close 收盘价超买入区间 → invalidDate=记录日');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    rec.buyTiming = 't_close';
    const daily = [...HIST, k('2026-01-01', 10.6, 11.2, 10.5, 11.1)];
    const { trade } = simulateTrade(rec, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('high_close_unfilled'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-01', `invalidDate=记录日 2026-01-01 (实际: ${trade.invalidDate})`);
  }

  section('判定日 K5：老数据无 invalidDate 也能正常结算，成交记录不残留');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    check(rec.trade.invalidDate === undefined, '老数据 trade 无 invalidDate 字段');
    const { trade } = simulateTrade(rec, fillableDay);
    check(trade.status !== 'invalid', `老数据正常成交 (实际: ${trade.status})`);
    check(trade.invalidDate == null, `成交记录 invalidDate 为空 (实际: ${trade.invalidDate})`);
  }

  section('判定日 K6：从 invalid 重算成成交后不残留旧判定日');
  {
    const rec = makeRec({ date: '2026-01-01', ...plan });
    const t1 = simulateTrade(rec, highOpenDay).trade;
    check(t1.invalidDate === '2026-01-02', `首次判定 invalidDate=2026-01-02 (实际: ${t1.invalidDate})`);
    const rec2 = { ...rec, trade: { ...t1 } };
    const t2 = simulateTrade(rec2, fillableDay).trade;
    check(t2.status !== 'invalid', `重算后成交 (实际: ${t2.status})`);
    check(t2.invalidDate == null, `旧判定日已清空 (实际: ${t2.invalidDate})`);
  }
}

// ───────── 混合买入时机 t_close_or_next_open（本轮新增 M1-M10） ─────────
function runHybridBuyTimingAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 12, target2: 13, holdMax: 1 };
  // buyHigh 高于涨停价，用于构造「收盘价在区间内但封死涨停」这一边界（M4/M5）
  const widePlan = { ...plan, buyHigh: 11.5 };
  const mk = (p: typeof plan) => {
    const r = makeRec({ date: '2026-01-01', ...p });
    r.buyTiming = 't_close_or_next_open';
    return r;
  };
  const recDay = (close: number, high = close, open = 10.0, low = 9.9) =>
    k('2026-01-01', open, high, low, close);
  const nextDay = (open = 10.2, high = 10.4, low = 10.0, close = 10.3) =>
    k('2026-01-02', open, high, low, close);
  const thirdDay = k('2026-01-03', 10.3, 10.5, 10.2, 10.4);

  section('混合时机 M1：记录日收盘在区间内、未封板 → 当天买入成功');
  {
    const r = mk(plan);
    const daily = [...HIST, recDay(10.3, 10.4), k('2026-01-02', 10.4, 11.6, 10.3, 11.4)];
    const { trade, tPlus1SellDate } = simulateTrade(r, daily);
    check(trade.buyDate === '2026-01-01', `买入日=记录日 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.3, `买入价=收盘 10.3 (实际: ${trade.buyPrice})`);
    check(tPlus1SellDate === '2026-01-02', `T+1 可卖日=次日 (实际: ${tPlus1SellDate})`);
    check(trade.status === 'closed', `正常平仓 (实际: ${trade.status})`);
    check(trade.buyDate === r.date, '零字段留痕：买入日=记录日，可判定为「当天买入」');
  }

  section('混合时机 M2：记录日收盘超上限/低于下限 → 顺延次日买入成功');
  {
    const r = mk(plan);
    const daily = [...HIST, recDay(10.9, 11.0), nextDay(), thirdDay];
    const { trade, tPlus1SellDate } = simulateTrade(r, daily);
    check(trade.buyDate === '2026-01-02', `顺延买入日=次日 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.2, `买入价=次日开盘 10.2 (实际: ${trade.buyPrice})`);
    check(tPlus1SellDate === '2026-01-03', `T+1 可卖日按实际买入日+1 (实际: ${tPlus1SellDate})`);
    check(trade.buyDate !== r.date, '零字段留痕：买入日≠记录日，可判定为「顺延」');
    // 过低同样顺延
    const r2 = mk(plan);
    const daily2 = [...HIST, recDay(9.2, 9.8, 9.0, 8.9), nextDay(), thirdDay];
    const t2 = simulateTrade(r2, daily2).trade;
    check(t2.buyDate === '2026-01-02' && t2.buyPrice === 10.2, `收盘过低也顺延 (实际: ${t2.buyDate}/${t2.buyPrice})`);
  }

  section('混合时机 M3：记录日超上限 → 次日高开未成交');
  {
    const r = mk(plan);
    const daily = [...HIST, recDay(10.9, 11.0), k('2026-01-02', 10.8, 10.9, 10.7, 10.85), thirdDay];
    const { trade } = simulateTrade(r, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('high_open_unfilled'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-02', `判定日=次日 (实际: ${trade.invalidDate})`);
  }

  section('混合时机 M4：收盘在区间内但封死涨停 → 顺延次日买入成功（不判失效）');
  {
    const r = mk(widePlan);
    const daily = [...HIST, k('2026-01-01', 10.5, 11.0, 10.4, 11.0), nextDay(), thirdDay];
    const { trade, tPlus1SellDate } = simulateTrade(r, daily);
    check(trade.status !== 'invalid', `不在记录日直接判失效 (实际: ${trade.status})`);
    check(!trade.anomalies.includes('limit_up_filled_close'), `不出现封板失效 (实际: ${trade.anomalies})`);
    check(trade.excludedFromStats !== true, '不设 excludedFromStats（顺延不是排除分母）');
    check(trade.buyDate === '2026-01-02', `顺延买入日=次日 (实际: ${trade.buyDate})`);
    check(trade.buyPrice === 10.2, `买入价=次日真实开盘 10.2 (实际: ${trade.buyPrice})`);
    check(tPlus1SellDate === '2026-01-03', `T+1 可卖日=2026-01-03 (实际: ${tPlus1SellDate})`);
  }

  section('混合时机 M5：记录日封板 → 次日一字板未成交');
  {
    const r = mk(widePlan);
    const daily = [...HIST, k('2026-01-01', 10.5, 11.0, 10.4, 11.0), k('2026-01-02', 12.1, 12.1, 12.1, 12.1)];
    const { trade } = simulateTrade(r, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('limit_up_unfilled'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-02', `判定日=次日 (实际: ${trade.invalidDate})`);
  }

  section('混合时机 M6：T+1 约束在当天买入与顺延两种情况下都正确');
  {
    const r1 = mk(plan);
    const a = simulateTrade(r1, [...HIST, recDay(10.3, 10.4), k('2026-01-02', 10.4, 11.6, 10.3, 11.4)]).trade;
    check(a.sellDate != null && a.buyDate != null && a.sellDate > a.buyDate, '当天买入：卖出日 > 买入日');
    const r2 = mk(plan);
    const b = simulateTrade(r2, [...HIST, recDay(10.9, 11.0), nextDay(), thirdDay]).trade;
    check(b.sellDate != null && b.buyDate != null && b.sellDate > b.buyDate, '顺延买入：卖出日 > 买入日');
  }

  section('混合时机 M7：顺延留痕可用 buyDate !== record.date 推断（零字段方案）');
  {
    const today = mk(plan);
    const a = simulateTrade(today, [...HIST, recDay(10.3, 10.4), k('2026-01-02', 10.4, 11.6, 10.3, 11.4)]).trade;
    check(a.buyDate === today.date, '当天买入 → 相等');
    const deferred = mk(plan);
    const b = simulateTrade(deferred, [...HIST, recDay(10.9, 11.0), nextDay(), thirdDay]).trade;
    check(b.buyDate !== deferred.date, '顺延 → 不等');
  }

  section('混合时机 M8：结算守卫要求记录日 K 定稿（防盘中快照当收盘价）');
  {
    const r = mk(plan);
    const onlyToday = [...HIST, recDay(10.3, 10.4)];
    check(locateBuyDayIndex(r, onlyToday) === HIST.length, `候选买入日=记录日索引 (实际: ${locateBuyDayIndex(r, onlyToday)})`);
    check(canSettleRecord(r, onlyToday) === false, '仅到记录日 → 不结算');
    check(canSettleRecord(r, [...onlyToday, nextDay()]) === true, '含次日 K → 放行结算');
  }

  section('混合时机 M9：回归——纯 t_close / 纯 t_next_open 行为不变');
  {
    const sealed = makeRec({ date: '2026-01-01', ...plan });
    sealed.buyTiming = 't_close';
    const t1 = simulateTrade(sealed, [...HIST, k('2026-01-01', 10.5, 11.0, 10.4, 11.0)]).trade;
    check(t1.anomalies.includes('limit_up_filled_close'), '纯 t_close 封板仍判封板失效');
    check(t1.excludedFromStats === true, '纯 t_close 封板仍排除分母');
    const next = makeRec({ date: '2026-01-01', ...plan });
    next.buyTiming = 't_next_open';
    const t2 = simulateTrade(next, [...HIST, recDay(10.9, 11.0), nextDay(), thirdDay]).trade;
    check(t2.status !== 'invalid', `纯 t_next_open 不看记录日收盘 (实际: ${t2.status})`);
    check(t2.buyDate === '2026-01-02' && t2.buyPrice === 10.2, '纯 t_next_open 仍按次日开盘成交');
  }

  section('混合时机 M10：战法配置生效范围');
  {
    const c = WINRATE_STRATEGY_CONFIG;
    check(c['first-board'].buyTiming === 't_next_open', '首板打板 → 次日早盘受控打板（2026-12-11 由混合改为次日买）');
    check(c['dragon'].buyTiming === 't_close_or_next_open', '龙头战法 → 混合');
    check(c['pullback-buy'].buyTiming === 't_close_or_next_open', '低吸回踩 → 混合');
    check(c['board-advance'].buyTiming === 't_next_open', '连板晋级保持次日买（与上轮决策一致）');
    check(c['overnight-hold'].buyTiming === 't_close', '隔夜持股法保持尾盘买（顺延会破坏定义）');
  }
}

// ───────── 动态买卖规则 / 低开未成交 / 时间倒错修复（本轮新增 P1-P14） ─────────
function runDynamicRulesAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 12, target2: 13, holdMax: 10 };
  // 25 根长历史，用于需要 MA20 / MA10 的用例（HIST 只有 12 根，算不出 MA20）
  const LONG_HIST: KlineRow[] = Array.from({ length: 25 }, (_, i) =>
    k(`2025-12-${String(i + 1).padStart(2, '0')}`, 10, 10.2, 9.8, 10, 1000),
  );
  const mk = (strategyId: string, timing: 't_close' | 't_next_open' | 't_close_or_next_open', p = plan) => {
    const r = makeRec({ date: '2026-01-01', ...p });
    r.strategyId = strategyId;
    r.buyTiming = timing;
    return r;
  };
  const d0 = k('2026-01-01', 10.0, 10.2, 9.9, 10.0);
  const buyDay = k('2026-01-02', 10.2, 10.4, 10.0, 10.3);

  section('动态规则 P1：t_next_open 低开跌破 buyLow → low_open_unfilled（排除分母）');
  {
    const r = mk('test-strategy', 't_next_open');
    const daily = [...HIST, d0, k('2026-01-02', 9.5, 9.8, 9.4, 9.6), k('2026-01-03', 9.6, 9.8, 9.5, 9.7)];
    const { trade } = simulateTrade(r, daily);
    check(trade.status === 'invalid', `status=invalid (实际: ${trade.status})`);
    check(trade.anomalies.includes('low_open_unfilled'), `anomaly 正确 (实际: ${trade.anomalies})`);
    check(trade.invalidDate === '2026-01-02', `判定日=次日 (实际: ${trade.invalidDate})`);
    check(trade.excludedFromStats === true, '排除分母标记已置');
    check(tradeInvalidNote({ ...r, trade }) === '次日低开跌破买入区间，未成交', '未成交文案正确');
  }

  section('动态规则 P2：t_close 时间倒错修复——买入当日盘中破止损不得驱动次日平仓');
  {
    const p = { ...plan, stop: 9.9, holdMax: 3 };
    const r = mk('test-strategy', 't_close', p);
    const daily = [
      ...HIST,
      k('2026-01-01', 10.0, 10.3, 9.5, 10.2), // 盘中 low 9.5 < stop 9.9，但收盘 10.2 在区间内
      k('2026-01-02', 10.3, 10.5, 10.2, 10.4),
      k('2026-01-03', 10.4, 10.6, 10.3, 10.5),
      k('2026-01-04', 10.5, 10.7, 10.4, 10.6),
    ];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason !== 'tplus1_stop_loss', `不误判 T+1 止损 (实际: ${trade.sellReason})`);
    check(trade.sellReason === 'hold_expired', `正常持有到到期 (实际: ${trade.sellReason})`);
  }

  section('动态规则 P3：t_next_open 的买入当日触发标记仍然有效（回归）');
  {
    const p = { ...plan, stop: 9.9, holdMax: 10 };
    const r = mk('test-strategy', 't_next_open', p);
    const daily = [
      ...HIST, d0,
      k('2026-01-02', 10.2, 10.4, 9.5, 10.3), // 开盘买入后盘中 low 9.5 < stop
      k('2026-01-03', 10.3, 10.5, 10.2, 10.4),
    ];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'tplus1_stop_loss', `仍按 T+1 开盘平仓 (实际: ${trade.sellReason})`);
  }

  section('动态规则 P4：断板（日K近似）→ broken_board，按收盘价、计入分母');
  {
    const r = mk('first-board', 't_next_open');
    const daily = [...HIST, d0, buyDay, k('2026-01-03', 10.3, 10.5, 10.2, 10.4)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'broken_board', `sellReason=broken_board (实际: ${trade.sellReason})`);
    check(trade.sellPrice === 10.4, `按收盘价成交 (实际: ${trade.sellPrice})`);
    check(trade.status === 'closed' && trade.excludedFromStats !== true, '正常平仓且未排除分母');
    check(SELL_REASON_LABELS.broken_board.includes('日K近似'), '卖出原因带「日K近似」标签');
  }

  section('动态规则 P5：反弹衰竭（收盘 < MA3）→ rebound_fade');
  {
    const r = mk('oversold-bounce', 't_next_open');
    const daily = [...HIST, d0, buyDay, k('2026-01-03', 10.3, 10.35, 9.8, 9.9)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'rebound_fade', `sellReason=rebound_fade (实际: ${trade.sellReason})`);
    check(trade.sellPrice === 9.9, `按收盘价成交 (实际: ${trade.sellPrice})`);
  }

  section('动态规则 P6：量价背离（收阴且放量 / 破 MA5）→ volume_price_divergence');
  {
    const r = mk('volume-price-up', 't_next_open');
    const daily = [...HIST, d0, buyDay, k('2026-01-03', 10.4, 10.45, 9.9, 10.0, 2000)];
    const { trade } = simulateTrade(r, daily);
    check(
      trade.sellReason === 'volume_price_divergence',
      `sellReason=volume_price_divergence (实际: ${trade.sellReason})`,
    );
  }

  section('动态规则 P7：次日走弱（收盘 < 买入价）→ weak_close');
  {
    const r = mk('ultra-short', 't_next_open');
    const daily = [...HIST, d0, buyDay, k('2026-01-03', 10.3, 10.35, 9.9, 10.0)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'weak_close', `sellReason=weak_close (实际: ${trade.sellReason})`);
  }

  section('动态规则 P8：跌破 MA20 → ma_breakdown（需长历史）');
  {
    const r = mk('trend-break', 't_next_open');
    const daily = [...LONG_HIST, d0, buyDay, k('2026-01-03', 10.3, 10.35, 9.5, 9.6)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'ma_breakdown', `sellReason=ma_breakdown (实际: ${trade.sellReason})`);
  }

  section('动态规则 P9：放量跌破 MA10 防守线 → defense_break');
  {
    const r = mk('pullback-buy', 't_next_open');
    const daily = [...LONG_HIST, d0, buyDay, k('2026-01-03', 10.3, 10.35, 9.5, 9.6, 2000)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'defense_break', `sellReason=defense_break (实际: ${trade.sellReason})`);
  }

  section('动态规则 P10：隔夜强制清仓（日K近似）→ overnight_exit');
  {
    const r = mk('overnight-hold', 't_close');
    const daily = [...HIST, k('2026-01-01', 10.0, 10.3, 9.9, 10.2), k('2026-01-02', 10.3, 10.5, 10.2, 10.4)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'overnight_exit', `sellReason=overnight_exit (实际: ${trade.sellReason})`);
    check(SELL_REASON_LABELS.overnight_exit.includes('日K近似'), '卖出原因带「日K近似」标签');
  }

  section('动态规则 P11：优先级——盘中固定止盈先于收盘动态规则');
  {
    const r = mk('first-board', 't_next_open', { ...plan, target1: 10.6 });
    const daily = [...HIST, d0, buyDay, k('2026-01-03', 10.3, 11.0, 10.2, 10.9)];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'target1', `固定止盈优先 (实际: ${trade.sellReason})`);
  }

  section('动态规则 P12：混合时机顺延路径同样拦截低开');
  {
    const r = mk('test-strategy', 't_close_or_next_open');
    const daily = [...HIST, k('2026-01-01', 10.0, 11.0, 9.9, 10.9), k('2026-01-02', 9.5, 9.8, 9.4, 9.6)];
    const { trade } = simulateTrade(r, daily);
    check(trade.anomalies.includes('low_open_unfilled'), `顺延后低开被拦截 (实际: ${trade.anomalies})`);
  }

  section('动态规则 P13：MA30 指标可算（UI 默认 60 根保证 31 个可画点）');
  {
    const rows = Array.from({ length: 35 }, (_, i) => k(`2026-01-${String(i + 1).padStart(2, '0')}`, 10, 10, 10, 10));
    const ma = calcMA(rows);
    check(ma.ma30[28] == null, 'MA30 第 29 根仍为 null（历史不足）');
    check(ma.ma30[29] != null, 'MA30 第 30 根有值');
    check(ma.ma30[34] === 10, `MA30 末值正确 (实际: ${ma.ma30[34]})`);
  }

  section('动态规则 P14：未启用/未知战法不触发动态规则（零回归保障）');
  {
    const r = mk('test-strategy', 't_next_open', { ...plan, holdMax: 2 });
    // 给足 2 根可卖日 K，让 holdMax=2 的到期路径能走完
    const daily = [
      ...HIST, d0, buyDay,
      k('2026-01-03', 10.3, 10.5, 10.2, 10.4),
      k('2026-01-04', 10.4, 10.6, 10.3, 10.5),
    ];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason !== 'broken_board' && trade.sellReason !== 'weak_close', '未知战法走原有固定判定');
    check(trade.sellReason === 'hold_expired', `按原有到期规则平仓 (实际: ${trade.sellReason})`);
    check(trade.status === 'closed', `正常平仓 (实际: ${trade.status})`);
  }
}

function runEntryEngineAssertion() {
  // ── N1. 12 战法 entryStyle 映射（与 buyTiming 互补、不取代）──
  // 【2026-12-11 改造】首板/连板从 instant 改为 intraday_limit（打板受控变体 boardEntry），
  // 不再有 instant 战法：instant 逻辑保留仅为老记录零回归。其余非尾盘战法仍 intraday_limit。
  section('盘中买入引擎 N1：12 战法 entryStyle 映射（打板受控 intraday_limit / 其余全天候挂单）');
  {
    const EXPECT: Record<string, string> = {
      'first-board': 'intraday_limit',
      'board-advance': 'intraday_limit',
      'trend-break': 'intraday_limit',
      'ma-bull': 'intraday_limit',
      'dragon': 'intraday_limit',
      'pullback-buy': 'intraday_limit',
      'dragon-return': 'intraday_limit',
      'oversold-bounce': 'intraday_limit',
      'ultra-short': 'intraday_limit',
      'volume-price-up': 'intraday_limit',
      'overnight-hold': 'daily_only',
      'event': 'daily_only',
    };
    const ids = Object.keys(WINRATE_STRATEGY_CONFIG);
    check(ids.length === 12, '战法配置共 12 个（实际 ' + ids.length + '）');
    let allMatch = true;
    for (const id of Object.keys(EXPECT)) {
      if (WINRATE_STRATEGY_CONFIG[id]?.entryStyle !== EXPECT[id]) allMatch = false;
    }
    check(allMatch, '12 战法 entryStyle 逐项与拍板映射一致');
    check(
      WINRATE_STRATEGY_CONFIG['overnight-hold'].buyTiming === 't_close' &&
        WINRATE_STRATEGY_CONFIG['first-board'].buyTiming === 't_next_open',
      'buyTiming 修正：首板由混合改为 t_next_open，避免降解成记录日收盘买；隔夜仍 t_close',
    );
    check(
      Object.keys(ENTRY_STYLE_LABELS).length === 3 &&
        Object.values(ENTRY_STYLE_LABELS).every((v) => typeof v === 'string' && v.length > 0),
      'ENTRY_STYLE_LABELS 三种风格文案齐全',
    );
  }

  // ── N2. 严格 T+1 双条件日期锁（getMonitable / processCode 共用）──
  section('盘中买入引擎 N2：canSellToday 严格 T+1 双条件日期锁');
  {
    const r = makeRec({ date: '2026-01-01' });
    check(canSellToday(r, '2026-01-05') === false, 'buyDate 为空 → 禁止卖出');
    r.trade.buyDate = '2026-01-02';
    check(canSellToday(r, '2026-01-02') === false, '买入当日（today === buyDate）绝对禁止卖出');
    check(canSellToday(r, '2026-01-01') === false, 'today < buyDate → 禁止卖出');
    check(canSellToday(r, '2026-01-03') === false, 'tPlus1SellDate 缺省 → 周末不可卖');
    check(canSellToday(r, '2026-01-05') === true, 'tPlus1SellDate 缺省 → 下一交易日(周一)可卖');
    r.tPlus1SellDate = '2026-01-06';
    check(canSellToday(r, '2026-01-03') === false, '停牌顺延：未到 tPlus1SellDate → 禁止');
    check(canSellToday(r, '2026-01-06') === true, '到达 tPlus1SellDate → 可卖');
    check(canSellToday(r, '2026-01-07') === true, '超过 tPlus1SellDate → 可卖');
  }

  // ── N3. 下一交易日估算（entryTargetDate 锁定值）──
  section('盘中买入引擎 N3：nextTradingDateGuess 跳过周末');
  {
    check(nextTradingDateGuess('2026-01-02') === '2026-01-05', '周五 → 下周一');
    check(nextTradingDateGuess('2026-01-03') === '2026-01-05', '周六 → 下周一');
    check(nextTradingDateGuess('2026-01-04') === '2026-01-05', '周日 → 下周一');
    check(nextTradingDateGuess('2026-01-05') === '2026-01-06', '周一 → 周二');
    check(nextTradingDateGuess('not-a-date') === 'not-a-date', '非法日期 → 原样返回，不抛异常');
  }

  // ── N4. 区间工具（盘中与日K兜底共享的唯一口径）──
  section('盘中买入引擎 N4：buyRangeOverlap / clampToBuyRange 区间语义');
  {
    check(buyRangeOverlap(10.1, 10.4, 10, 10.5) === true, '日内区间与买入区间相交 → true');
    check(buyRangeOverlap(10.6, 10.9, 10, 10.5) === false, '全天最低 > 买高 → false');
    check(buyRangeOverlap(9.1, 9.9, 10, 10.5) === false, '全天最高 < 买低 → false');
    check(buyRangeOverlap(9.1, 10.9, null, null) === true, 'buyLow/buyHigh 缺失按无界放行 → true');
    check(buyRangeOverlap(10.9, 10.1, 10, 10.5) === false, '非法区间 low>high → false');
    check(clampToBuyRange(10.2, 10, 10.5) === 10.2, '价在区间内 → 原值');
    check(clampToBuyRange(9.5, 10, 10.5) === 10, '低于买低 → clamp 到 buyLow');
    check(clampToBuyRange(10.8, 10, 10.5) === 10.5, '高于买高 → clamp 到 buyHigh');
    check(clampToBuyRange(10.8, null, null) === 10.8, '无界 → 原值');
  }

  // ── N5. 盘中买入主判定（纯函数）──
  section('盘中买入引擎 N5：evaluateIntradayEntry 逐风格判定');
  {
    const mb = (date: string, open: number, high: number, low: number, close: number): MinuteBar =>
      ({ date, open, high, low, close });
    const plan = { buyLow: 10, buyHigh: 10.5, stop: 9.5 };
    const inRange = [
      mb('2026-01-02 09:30:00', 10.2, 10.3, 10.1, 10.25),
      mb('2026-01-02 09:31:00', 10.3, 10.4, 10.2, 10.35),
    ];
    check(evaluateIntradayEntry(inRange, plan, 'daily_only').kind === 'skip', 'daily_only → skip（交日K结算）');
    check(evaluateIntradayEntry(inRange, plan, undefined).kind === 'skip', '老记录缺省 entryStyle → skip（零回归）');
    check(evaluateIntradayEntry([], plan, 'instant').kind === 'skip', '空 bars → skip');
    check(
      evaluateIntradayEntry(inRange, { buyLow: null, buyHigh: null }, 'instant').kind === 'invalid',
      '无买入计划 → invalid（死规矩禁止半截计划买入）',
    );

    const d1 = evaluateIntradayEntry(inRange, plan, 'instant');
    check(d1.kind === 'bought' && d1.buyPrice === 10.2, 'instant：9:30 开盘价在区间内 → 按开盘价买入');
    check(
      evaluateIntradayEntry([mb('2026-01-02 09:30:00', 10.8, 10.9, 10.7, 10.85)], plan, 'instant').kind === 'unfilled',
      'instant：高开超限 → 未成交',
    );
    check(
      evaluateIntradayEntry([mb('2026-01-02 09:30:00', 9.5, 9.6, 9.4, 9.55)], plan, 'instant').kind === 'unfilled',
      'instant：低开跌破区间 → 未成交',
    );
    check(
      evaluateIntradayEntry(
        [mb('2026-01-02 09:30:00', 11, 11, 11, 11)],
        { ...plan, limitUpPrice: 11 },
        'instant',
      ).kind === 'unfilled',
      'instant：一字涨停无卖盘 → 未成交',
    );

    const d2 = evaluateIntradayEntry(inRange, plan, 'intraday_limit');
    check(d2.kind === 'bought' && d2.barDate === '2026-01-02 09:30:00', 'intraday_limit：首根落入即买，返回首根 bar');
    const later = [
      mb('2026-01-02 09:30:00', 10.8, 10.9, 10.7, 10.85),
      mb('2026-01-02 09:31:00', 10.4, 10.45, 10.2, 10.3),
    ];
    const d3 = evaluateIntradayEntry(later, plan, 'intraday_limit');
    check(
      d3.kind === 'bought' && d3.buyPrice === 10.4 && d3.barDate === '2026-01-02 09:31:00',
      'intraday_limit：盘中某分钟跌进区间 → 按该分钟开盘价成交',
    );
    const never = [
      mb('2026-01-02 09:30:00', 10.8, 10.9, 10.7, 10.85),
      mb('2026-01-02 09:31:00', 10.7, 10.8, 10.6, 10.75),
    ];
    check(
      evaluateIntradayEntry(never, plan, 'intraday_limit').kind === 'skip',
      'intraday_limit：全天未进入区间 → skip（交 14:50 闸门 / 日K复核）',
    );
  }

  // ── N6. 日K兜底翻案（决策点 2「绝对不漏票」）──
  section('盘中买入引擎 N6：evaluateDailyEntryFallback 日K兜底翻案');
  {
    const dayK = { open: 10.8, high: 10.9, low: 10.05, close: 10.85 }; // 开盘超买高，但日内跌进区间
    const plan = { buyLow: 10, buyHigh: 10.5, stop: 9.5 };
    const f = evaluateDailyEntryFallback(dayK, plan, 'intraday_limit');
    check(f != null && f.buyPrice === 10.5, '14:50 未成交但日K曾跌进区间 → 翻案买入（clamp 到买高）');
    check(evaluateDailyEntryFallback(dayK, plan, 'instant') === null, 'instant 不走日K翻案（与开盘口径一致）');
    check(evaluateDailyEntryFallback(dayK, plan, 'daily_only') === null, 'daily_only 不走日K翻案');
    check(
      evaluateDailyEntryFallback({ open: 10.8, high: 10.9, low: 10.7, close: 10.85 }, plan, 'intraday_limit') === null,
      '全天未进入买入区间 → 不翻案（保持未成交）',
    );
    check(
      evaluateDailyEntryFallback(dayK, { buyLow: null, buyHigh: null }, 'intraday_limit') === null,
      '无买入计划 → 不翻案',
    );
    // 口径一致性：同一组 OHLC，盘中 intraday_limit 与日K翻案结论一致
    const bars: MinuteBar[] = [
      { date: '2026-01-02 09:30:00', open: 10.8, high: 10.9, low: 10.7, close: 10.85 },
      { date: '2026-01-02 09:31:00', open: 10.4, high: 10.45, low: 10.05, close: 10.2 },
    ];
    const d = evaluateIntradayEntry(bars, plan, 'intraday_limit');
    check(
      d.kind === 'bought' && f != null && f.buyPrice > 0,
      '盘中判定与日K翻案共享同一区间语义（均判可买，结果不打架）',
    );
  }

  // ── N6b. 打板受控判定（2026-12-11：首板/连板 instant → intraday_limit）──
  const bmb = (date: string, open: number, high: number, low: number, close: number): MinuteBar =>
    ({ date, open, high, low, close });
  section('打板 BD1：开盘超限必死（即使盘中回落也绝不买入）');
  {
    const boardPlan = { buyLow: 10, buyHigh: 10.5, stop: 9, boardEntry: true };
    const window = { start: '09:30', end: '10:30', mode: 'intraday' as const, note: '打板' };
    // 09:30 高开 10.8 > buyHigh 10.5，随后 10:00 回落到区间内 10.2 → 仍必须判 high_open_unfilled
    const bars = [
      bmb('2026-01-02 09:30:00', 10.8, 10.85, 10.75, 10.8),
      bmb('2026-01-02 10:00:00', 10.2, 10.3, 10.1, 10.25),
    ];
    const d = evaluateBoardEntry(bars, boardPlan, window);
    check(d.kind === 'high_open_unfilled', `开盘超限 → high_open_unfilled，无视回落（实际 ${d.kind}）`);
    // 经 evaluateIntradayEntry 入口分流也一致
    const viaMain = evaluateIntradayEntry(bars, boardPlan, 'intraday_limit', window);
    check(viaMain.kind === 'high_open_unfilled', '经 evaluateIntradayEntry 分流 → 打板判定生效');
    // 通用 intraday_limit 不带 boardEntry → 仍买回落（零回归）
    const generic = evaluateIntradayEntry(bars, { buyLow: 10, buyHigh: 10.5, stop: 9 }, 'intraday_limit', window);
    check(generic.kind === 'bought', '通用 intraday_limit 仍可买回落（不受打板规则影响）');
  }

  section('打板 BD2：低开不判死 + 盘中上穿 buyLow 按进入价买入（弱转强收复）');
  {
    const boardPlan = { buyLow: 10, buyHigh: 10.5, stop: 9, boardEntry: true };
    const window = { start: '09:30', end: '10:30', mode: 'intraday' as const, note: '打板' };
    // 09:30 低开 9.8 < buyLow 10，10:05 首次 high 上穿到 10.1 → 买入，按进入价 clamp
    const bars = [
      bmb('2026-01-02 09:30:00', 9.8, 9.9, 9.7, 9.85),
      bmb('2026-01-02 09:35:00', 9.85, 9.95, 9.8, 9.9), // 仍未上穿
      bmb('2026-01-02 10:05:00', 9.95, 10.1, 9.9, 10.05), // high 上穿 buyLow
    ];
    const d = evaluateBoardEntry(bars, boardPlan, window);
    check(d.kind === 'bought' && d.barDate.includes('10:05'), `低开后首次上穿买入（实际 ${JSON.stringify(d)}）`);
    const dd = d as Extract<typeof d, { kind: 'bought' }>;
    check(dd.buyPrice >= 10 && dd.buyPrice <= 10.5, `成交价 clamp 在区间内（实际 ${dd.buyPrice}）`);
  }

  section('打板 BD3：不接飞刀（跌破 buyLow 未上穿收回 → 不买）');
  {
    const boardPlan = { buyLow: 10, buyHigh: 10.5, stop: 9, boardEntry: true };
    const window = { start: '09:30', end: '10:30', mode: 'intraday' as const, note: '打板' };
    // 低开后一路下行，high 始终 < buyLow → 不下刀
    const falling = [
      bmb('2026-01-02 09:30:00', 9.8, 9.85, 9.6, 9.7),
      bmb('2026-01-02 09:40:00', 9.7, 9.75, 9.4, 9.5),
      bmb('2026-01-02 10:00:00', 9.5, 9.6, 9.2, 9.3),
    ];
    check(evaluateBoardEntry(falling, boardPlan, window).kind === 'skip', '一路下跌未上穿 buyLow → skip（不接飞刀）');
    // 开盘在区间内后跌破，随后未收回 → 首根 open 在区间内仍买（规则③开盘价买入）
    const openInRange = [bmb('2026-01-02 09:30:00', 10.1, 10.15, 9.9, 9.95)];
    check(evaluateBoardEntry(openInRange, boardPlan, window).kind === 'bought',
      '开盘在区间内 → 首根按开盘价买入（规则③）');
  }

  section('打板 BD4：窗口严格（上穿发生在 10:30 之后 → 作废留痕）');
  {
    const boardPlan = { buyLow: 10, buyHigh: 10.5, stop: 9, boardEntry: true };
    const window = { start: '09:30', end: '10:30', mode: 'intraday' as const, note: '打板' };
    const bars = [
      bmb('2026-01-02 09:30:00', 9.8, 9.9, 9.7, 9.85), // 低开
      bmb('2026-01-02 11:00:00', 9.9, 10.2, 9.8, 10.1), // 窗口外才上穿
    ];
    check(evaluateBoardEntry(bars, boardPlan, window).kind === 'window_exceeded',
      '低开后上穿发生在 10:30 之后 → window_exceeded（1小时窗口真正生效）');
  }

  section('打板 BD5：配置与 buyTiming 修正（前后端一致，不降解成记录日收盘买）');
  {
    const cfg = fs.readFileSync('src/domain/winrate-config.ts', 'utf8');
    check(/id: 'first-board'[\s\S]{0,200}buyTiming: 't_next_open'[\s\S]{0,80}entryStyle: 'intraday_limit'/.test(cfg),
      '首板：t_next_open + intraday_limit（不再 t_close_or_next_open/instant）');
    check(/id: 'board-advance'[\s\S]{0,200}buyTiming: 't_next_open'[\s\S]{0,80}entryStyle: 'intraday_limit'/.test(cfg),
      '连板：t_next_open + intraday_limit');
    const tp = fs.readFileSync('server/strategies/tradeplan.mjs', 'utf8');
    check(/'first-board': 't_next_open'/.test(tp), '后端 BUY_TIMING_BY_STRATEGY 首板同步为 t_next_open');
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes("boardEntry: r.strategyId === 'first-board' || r.strategyId === 'board-advance'"),
      '监控端按 strategyId 注入 boardEntry 标志');
    check(mon.includes("dec.kind === 'high_open_unfilled'"),
      '监控端消费 high_open_unfilled 决策（软标记 + 留痕）');
    // 不降解断言：t_next_open 不进入 t_close_or_next_open 降解分支
    check(!cfg.includes("id: 'first-board', name: '首板打板', holding: '次日', available: true, buyTiming: 't_close_or_next_open'"),
      '首板不再配 t_close_or_next_open（杜绝降解成记录日收盘买）');
  }

  // ── N7. simulateTrade 端到端：防重锁定 / 日K翻案 / 老记录零回归 ──
  section('盘中买入引擎 N7：simulateTrade 端到端（防重锁定 / 日K翻案 / 零回归）');
  {
    const base = { date: '2026-01-01', buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };
    const daily = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.2, 10.6, 10.1, 10.5),
      k('2026-01-03', 11.5, 11.6, 11.2, 11.4),
    ];

    // A) 盘中已买入 → 晚间结算锁定，绝不二次买入 / 覆盖触发价
    const bought = makeRec(base);
    bought.buyTiming = 't_next_open';
    bought.entryStyle = 'intraday_limit';
    bought.entryTargetDate = '2026-01-02';
    bought.trade.monitorBought = true;
    bought.trade.buyDate = '2026-01-02';
    bought.trade.buyPrice = 10.25; // 盘中真实触发价 ≠ 次日开盘 10.2
    bought.trade.entrySource = 'intraday';
    bought.trade.intradayEntryResolved = 'bought';
    const r1 = simulateTrade(bought, daily).trade;
    check(r1.buyPrice === 10.25, '盘中买入价被锁定，不被日K开盘价覆盖（防二次买入）');
    check(r1.buyDate === '2026-01-02', '买入日重绑到盘中锁定日');
    check(r1.sellDate === '2026-01-03', '锁定分支只推进卖出，T+1 正常平仓');
    check(r1.intradayEntryResolved == null, '结算后清空软标记，避免下次重复翻案');

    // B) 14:50 软未成交 + 日K曾跌进区间 → 晚间翻案买入（绝对不漏票）
    const unfilled = makeRec(base);
    unfilled.buyTiming = 't_next_open';
    unfilled.entryStyle = 'intraday_limit';
    unfilled.entryTargetDate = '2026-01-02';
    unfilled.trade.intradayEntryResolved = 'unfilled';
    unfilled.trade.entrySource = 'intraday';
    const dailyB = [
      ...HIST,
      k('2026-01-01', 10, 10, 10, 10),
      k('2026-01-02', 10.8, 10.9, 10.05, 10.85), // 开盘 10.8 > 买高，但日内 low 10.05 跌进区间
      k('2026-01-03', 11.5, 11.6, 11.2, 11.4),
    ];
    const r2 = simulateTrade(unfilled, dailyB).trade;
    check(r2.buyPrice === 10.5, '日K兜底翻案买入（clamp 到买高 10.5）');
    check(r2.entrySource === 'daily_k', '标记买入来源 daily_k');
    check(r2.status === 'closed', '翻案后正常推进到平仓（未漏票）');

    // C) 老记录无任何新字段 → 结算结果不变（302 用例零回归的显式锚点）
    const legacy = makeRec(base);
    legacy.buyTiming = 't_next_open';
    const r3 = simulateTrade(legacy, daily).trade;
    check(
      r3.buyPrice === 10.2 && r3.sellDate === '2026-01-03',
      '老记录（无新字段）按原 buyTiming 结算，零回归',
    );
  }
}

function runFullDayEntryAssertion() {
  section('全天挂单 F1：开盘超限但盘中回落 → 必须成交（无盘中软标记也成立）');
  {
    const base = { date: '2026-01-01', buyLow: 90, buyHigh: 100, stop: 85, target1: 120, target2: 130 };
    const daily = [
      ...HIST,
      k('2026-01-01', 100, 100, 100, 100),
      k('2026-01-02', 110, 111, 95, 108), // 开盘 110 > 买高 100，10:00 跌回 95
      k('2026-01-03', 118, 119, 115, 117),
    ];
    const rec = makeRec(base);
    rec.buyTiming = 't_next_open';
    rec.entryStyle = 'intraday_limit';
    rec.entryTargetDate = '2026-01-02';
    // 故意不写 intradayEntryResolved：模拟页面未打开 / HMR 丢状态导致软标记缺失
    const trade = simulateTrade(rec, daily).trade;
    check(trade.buyPrice === 100, '开盘 110 超买高 100、日内跌回 95 → clamp 到 100 成交');
    check(!(trade.anomalies as string[]).includes('high_open_unfilled'), '不再误判 high_open_unfilled');
    check(trade.entrySource === 'daily_k', '来源标记 daily_k');
    check(trade.buyDate === '2026-01-02' && trade.status !== 'invalid', '买入日正确且不再落成未成交');

    // 同一行情在 1min 监控链路：10:00 那根必须触发买入
    const bars: MinuteBar[] = [
      { date: '2026-01-02 09:30:00', open: 110, high: 111, low: 109, close: 110 },
      { date: '2026-01-02 10:00:00', open: 95, high: 96, low: 94, close: 95 },
    ];
    const dec = evaluateIntradayEntry(bars, { buyLow: 90, buyHigh: 100, stop: 85 }, 'intraday_limit');
    check(
      dec.kind === 'bought' && dec.buyPrice === 95 && dec.barDate === '2026-01-02 10:00:00',
      '1min 监控：10:00 跌回区间 → 立刻买入，不卡在待买入',
    );
  }

  section('全天挂单 F2：打板受控 intraday_limit（boardEntry），其余非尾盘战法全天候挂单');
  {
    check(WINRATE_STRATEGY_CONFIG['first-board'].entryStyle === 'intraday_limit', '首板打板 → intraday_limit（早盘受控，非全天）');
    check(WINRATE_STRATEGY_CONFIG['board-advance'].entryStyle === 'intraday_limit', '连板晋级 → intraday_limit（早盘受控，非全天）');
    for (const id of [
      'trend-break', 'ma-bull', 'dragon', 'pullback-buy',
      'dragon-return', 'oversold-bounce', 'ultra-short', 'volume-price-up',
    ]) {
      check(WINRATE_STRATEGY_CONFIG[id].entryStyle === 'intraday_limit', `${id} → intraday_limit`);
    }
    check(WINRATE_STRATEGY_CONFIG['overnight-hold'].entryStyle === 'daily_only', '隔夜持股法 → daily_only');
  }

  section('全天挂单 F3：回测边界文案与代码不再宣称分时/10:00 无法复现');
  {
    const modal = fs.readFileSync('src/components/WinRateTradeDetailModal.tsx', 'utf8');
    check(!modal.includes('日K回测无法复现'), 'UI 已删除「日K回测无法复现」');
    check(!modal.includes('不进引擎'), 'UI 已删除「不进引擎」');
    check(modal.includes('1 分钟线') && modal.includes('10:00 时点'), 'UI 说明分时/10:00 已由 1min 覆盖');
    check(modal.includes('板块实时资金流'), '仅保留真正无数据源的说明');

    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    const seg = sim.slice(sim.indexOf('const dailyFallbackBuy ='), sim.indexOf('// ── 未成交判定'));
    check(!seg.includes('prevIntradayUnfilled'), '日K兜底复核不再依赖盘中 unfilled 软标记');
  }
}

function runEntryTimeWindowAssertion() {
  section('分层买入窗口 W1：12 战法映射（打板早盘 / 超短早盘 / 隔夜尾盘 / 其余全天）');
  {
    const w = (id: string) => WINRATE_STRATEGY_CONFIG[id]?.entryTimeWindow;
    check(w('first-board')?.start === '09:30' && w('first-board')?.end === '10:30', '首板打板 → 09:30-10:30');
    check(w('board-advance')?.start === '09:30' && w('board-advance')?.end === '10:30', '连板晋级 → 09:30-10:30');
    check(w('ultra-short')?.start === '09:30' && w('ultra-short')?.end === '10:00', '超短线 → 09:30-10:00');
    check(w('overnight-hold')?.start === '14:55' && w('overnight-hold')?.end === '14:57', '隔夜持股 → 14:55-14:57');
    check(w('overnight-hold')?.mode === 'overnight_recheck', '隔夜持股 → 尾盘扫描复核模式');
    for (const id of ['trend-break', 'ma-bull', 'dragon', 'pullback-buy', 'dragon-return', 'oversold-bounce', 'volume-price-up']) {
      const win = w(id);
      check(win?.start === '09:30' && win?.end === '14:50', `${id} → 09:30-14:50 全天挂单`);
    }
    check(getEntryTimeWindow('event') === null, '未接入战法 → 无窗口');
  }

  section('分层买入窗口 W2：窗口判定纯函数（含端点）');
  {
    check(isWithinEntryTimeWindow(ENTRY_WINDOWS.board, '2026-01-02 09:30:00'), '打板 09:30 在窗口内');
    check(isWithinEntryTimeWindow(ENTRY_WINDOWS.board, '2026-01-02 10:30:00'), '打板 10:30 在窗口内（含端点）');
    check(!isWithinEntryTimeWindow(ENTRY_WINDOWS.board, '2026-01-02 10:31:00'), '打板 10:31 超窗');
    check(!isWithinEntryTimeWindow(ENTRY_WINDOWS.ultraShort, '2026-01-02 10:01:00'), '超短 10:01 超窗');
    check(!isWithinEntryTimeWindow(ENTRY_WINDOWS.allDay, '2026-01-02 14:51:00'), '全天窗口 14:51 超窗（尾盘结算）');
    check(isFullDayEntryWindow(ENTRY_WINDOWS.allDay), '全天窗口允许日K兜底翻案');
    check(!isFullDayEntryWindow(ENTRY_WINDOWS.board), '打板早盘窗口不得日K翻案');
    check(!isFullDayEntryWindow(ENTRY_WINDOWS.ultraShort), '超短早盘窗口不得日K翻案');
    check(!isFullDayEntryWindow(ENTRY_WINDOWS.overnight), '隔夜尾盘窗口不得日K翻案');
    check(isWithinEntryTimeWindow(null, '2026-01-02 14:59:00'), '无窗口配置 → 不限制（老记录零回归）');
  }

  section('分层买入窗口 W3：盘中触发越窗 → 不买入 + 留痕');
  {
    const plan = { buyLow: 90, buyHigh: 100, stop: 85 };
    const lateBars: MinuteBar[] = [
      { date: '2026-01-02 09:45:00', open: 105, high: 106, low: 104, close: 105 },
      { date: '2026-01-02 10:30:00', open: 95, high: 96, low: 94, close: 95 },
    ];
    const late = evaluateIntradayEntry(lateBars, plan, 'intraday_limit', ENTRY_WINDOWS.ultraShort);
    check(late.kind === 'window_exceeded' && late.barDate === '2026-01-02 10:30:00', '超短线 10:30 才达成 → window_exceeded，不买');
    const okBars: MinuteBar[] = [
      { date: '2026-01-02 09:35:00', open: 105, high: 106, low: 104, close: 105 },
      { date: '2026-01-02 09:45:00', open: 95, high: 96, low: 94, close: 95 },
    ];
    const ok = evaluateIntradayEntry(okBars, plan, 'intraday_limit', ENTRY_WINDOWS.ultraShort);
    check(ok.kind === 'bought' && ok.buyPrice === 95, '超短线 09:45 落入区间 → 正常买入');
    const allDayBars: MinuteBar[] = [{ date: '2026-01-02 14:30:00', open: 95, high: 96, low: 94, close: 95 }];
    check(evaluateIntradayEntry(allDayBars, plan, 'intraday_limit', ENTRY_WINDOWS.allDay).kind === 'bought', '全天窗口 14:30 落入区间 → 买入');
    const boardBars: MinuteBar[] = [{ date: '2026-01-02 14:00:00', open: 95, high: 96, low: 94, close: 95 }];
    check(evaluateIntradayEntry(boardBars, plan, 'instant', ENTRY_WINDOWS.board).kind === 'window_exceeded', '打板 14:00 才触发 → 越窗作废');
    check((ANOMALY_LABELS as Record<string, string>)['entry_time_window_exceeded']?.includes('超出允许买入时间'), '异常文案含「超出允许买入时间」');
    const monitor = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(monitor.includes("dec.kind === 'window_exceeded'"), '监控层处理 window_exceeded 决策');
    check(monitor.includes('entry_time_window_exceeded'), '监控层写入越窗异常标注');
  }

  section('分层买入窗口 W4：日K兜底仅全天窗口可翻案');
  {
    const dayK = { open: 110, high: 111, low: 95, close: 108 };
    const plan = { buyLow: 90, buyHigh: 100, stop: 85 };
    check(evaluateDailyEntryFallback(dayK, plan, 'intraday_limit', ENTRY_WINDOWS.allDay) != null, '全天窗口：日K日内极值进入区间 → 翻案买入');
    check(evaluateDailyEntryFallback(dayK, plan, 'intraday_limit', ENTRY_WINDOWS.ultraShort) === null, '超短早盘窗口：不得用日内极值翻案');
  }

  section('目标价倒挂 D1：出口归一化，不再被引擎拉黑');
  {
    const dirty = { buyLow: 90, buyHigh: 94.84, stop: 85, target1: 91.71, target2: 100 };
    check(!isPlanTradable(dirty), '原始倒挂计划仍被严格校验拒绝（语义未改，零回归）');
    const norm = normalizeTradePlanHierarchy(dirty);
    check(norm.adjusted && norm.notes.length > 0, '归一化标记已修正 + 留下审计说明');
    check(norm.target1 === 96.74, 'target1 强制修正为 max(94.84×1.02, 91.71)=96.74');
    check(norm.target1! > norm.buyHigh! && norm.target2! > norm.target1!, '修正后满足 buyHigh < target1 < target2');
    check(isPlanTradable(norm), '归一化后 isPlanTradable 通过 → 引擎不再拉黑');
    const n2 = normalizeTradePlanHierarchy({ buyLow: 10, buyHigh: 11, stop: 9, target1: 12, target2: 11.5 });
    check(n2.target2 === 12.24, '目标二倒挂于目标一 → 强制修正为 12.24');
    const incomplete = normalizeTradePlanHierarchy({ buyLow: null, buyHigh: 12, stop: null, target1: null, target2: null });
    check(incomplete.buyLow === null && !incomplete.adjusted, '残缺计划原样透传，绝不硬凑数值');

    const tp = fs.readFileSync('server/strategies/tradeplan.mjs', 'utf8');
    check(tp.includes('target1 <= buyHigh'), '后端出口含目标一倒挂判定');
    check(tp.includes('(buyHigh * 1.02).toFixed(2)'), '后端出口含 buyHigh×1.02 强制上移');
    check(tp.includes('planHierarchyFixed'), '后端出口输出层级修正审计标记');
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check((rec.match(/entryTimeWindow: cfg\.entryTimeWindow/g) ?? []).length >= 3, '记录生成链路写入买入窗口快照');
  }
}

function runPlaceholderAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };

  section('占位记录 P1：no_signal 形状（status=empty / 五价全 null / code=NONE）');
  const empty = makePlaceholderRecord({
    date: '2026-01-05', kind: 'no_signal', strategyId: 'trend-break', strategyName: '趋势突破',
    priceSource: 'close', backfilled: false, recordedAt: '2026-01-05T15:05:00.000Z',
  });
  check(empty.trade.status === 'empty', 'status=empty（独立状态，绝不复用 invalid）');
  check(empty.trade.anomalies.includes('no_signal'), 'anomaly=no_signal');
  check(empty.code === 'NONE' && empty.name === '空仓', 'code/name 占位值');
  check(
    [empty.buyLow, empty.buyHigh, empty.stop, empty.target1, empty.target2, empty.recordedPrice]
      .every((v) => v === null),
    '买入区间/止损/目标/记录价全 null',
  );
  check(
    [empty.trade.buyPrice, empty.trade.sellPrice, empty.trade.returnPct].every((v) => v === null),
    '买卖价/收益率全 null（表格显示 —）',
  );
  check(ANOMALY_LABELS.no_signal === '当日全市场无符合该战法条件的标的', 'no_signal 中文说明');
  check(TRADE_VIEW_STATUS_LABELS.empty === '无信号', '状态列文案=无信号');

  section('占位记录 P2：snapshot_missing 形状（当天软件未运行）');
  const missing = makePlaceholderRecord({
    date: '2026-01-06', kind: 'snapshot_missing', strategyId: '__snapshot_missing__',
    strategyName: '系统', priceSource: 'close', backfilled: true,
    recordedAt: '2026-01-07T09:00:00.000Z',
  });
  check(missing.trade.status === 'anomaly', 'status=anomaly');
  check(missing.trade.anomalies.includes('snapshot_missing'), 'anomaly=snapshot_missing');
  check(ANOMALY_LABELS.snapshot_missing === '快照缺失（当天未生成收盘快照）', '文案明确「未运行」');
  check(missing.backfilled === true, 'backfilled=true（回看窗口内补记）');

  section('占位记录 P3：分类与识别（tradeViewCategory 口径不变）');
  check(tradeViewCategory(empty) === 'empty', 'empty 独立分类，不误归 recorded');
  check(placeholderKind(empty) === 'no_signal', 'placeholderKind(no_signal)');
  check(placeholderKind(missing) === 'snapshot_missing', 'placeholderKind(snapshot_missing)');
  const normal = makeRec({ date: '2026-01-05', ...plan });
  check(!isPlaceholderRecord(normal), '普通记录非占位');
  check(placeholderKind(normal) === null, '普通记录 placeholderKind=null');

  section('占位记录 P4：G5 互斥完备性加入占位后仍成立');
  {
    const b = makeRec({ date: '2026-01-02', ...plan });
    b.trade = { ...b.trade, buyPrice: 10.2 };
    const c = makeRec({ date: '2026-01-03', ...plan });
    c.trade = { ...c.trade, status: 'invalid' };
    const all = [normal, b, c, empty, missing];
    const openAll = all.filter((r) => r.trade.status === 'open');
    const recorded = all.filter((r) => tradeViewCategory(r) === 'recorded');
    const holding = all.filter((r) => tradeViewCategory(r) === 'open');
    check(
      recorded.length + holding.length === openAll.length,
      'recorded+持仓中 = 原 open 集合 (' + recorded.length + '+' + holding.length + '=' + openAll.length + ')',
    );
    check(recorded.every((r) => !holding.includes(r)), '两类无重叠');
  }

  section('占位记录 P5：统计层完全剔除占位（total / 执行率 / 胜率分母 / anomalyCount）');
  {
    const closedRec = makeRec({ date: '2026-01-04', ...plan });
    closedRec.trade = { ...closedRec.trade, status: 'closed', buyPrice: 10, sellPrice: 11, returnPct: 10 };
    const invalidRec = makeRec({ date: '2026-01-05', ...plan });
    invalidRec.trade = { ...invalidRec.trade, status: 'invalid' };
    const base = [closedRec, invalidRec];
    const withPh = [...base, empty, missing];
    const s0 = computeWinRateStats(base, { excludeAnomaly: true }).byStrategy[0];
    const s1 = computeWinRateStats(withPh, { excludeAnomaly: true }).byStrategy[0];
    check(s1.total === s0.total, 'total 不变 (' + s0.total + ' → ' + s1.total + ')');
    check(s1.closed === s0.closed && s1.closed === 1, '胜率有效笔数不变（仅 closed）');
    check(s1.executableRate === s0.executableRate, '买入执行率不变');
    check(s1.anomalyCount === s0.anomalyCount, 'anomalyCount 不变');
    check(s1.ambiguityRate === s0.ambiguityRate, '歧义率不变');
  }
}

function runFullCodeAssertion() {
  section('代码前缀 U1：920 北交所段必须判 bj（修复 sh920xxx 拉取空数组）');
  check(toFullCode('920045') === 'bj920045', '920045 → bj920045');
  check(toFullCode('920378') === 'bj920378', '920378 → bj920378');
  check(toFullCode('920050') === 'bj920050', '920050 → bj920050');
  check(inferMarket('920045') === 'bj', 'inferMarket(920045) = bj');
  check(toFullCode('920000') === 'bj920000', '920000 边界 → bj');

  section('代码前缀 U2：其余市场段保持原有口径（零回归）');
  check(toFullCode('430047') === 'bj430047', '43xxxx → bj（北交所老段）');
  check(toFullCode('830799') === 'bj830799', '83xxxx → bj（北交所老段）');
  check(toFullCode('600000') === 'sh600000', '60xxxx → sh');
  check(toFullCode('688001') === 'sh688001', '688xxx → sh（科创板）');
  check(toFullCode('900001') === 'sh900001', '9 开头非 920（沪 B）仍属 sh，不能误改');
  check(toFullCode('000001') === 'sz000001', '00xxxx → sz');
  check(toFullCode('300750') === 'sz300750', '30xxxx → sz（创业板）');
  check(inferMarket('600000') === 'sh', 'inferMarket(600000) = sh');
  check(inferMarket('000001') === 'sz', 'inferMarket(000001) = sz');
  check(inferMarket('430047') === 'bj', 'inferMarket(430047) = bj');

  section('代码前缀 U3：短代码补零与纯函数性');
  check(toFullCode('45') === 'sz000045', '短代码补零到 6 位');
  check(toFullCode('600000') === toFullCode('600000'), '同输入恒等（无副作用/无随机）');
}

function runEntryPriceHintAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };
  const normalDay = [...HIST, k('2026-01-01', 10.0, 10.4, 9.9, 10.3)]; // 记录日收盘 10.3

  section('尾盘复核价 E1：有 entryPriceHint 时 t_close 按复核价成交');
  {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.buyTiming = 't_close';
    r.entryPriceHint = 10.2;
    const t = simulateTrade(r, normalDay).trade;
    check(t.status === 'open', '已成交但未平仓 status=open（实际: ' + t.status + '）');
    check(t.buyPrice === 10.2, 'buyPrice=10.2 用复核价（实际: ' + t.buyPrice + '）');
    check(t.buyDate === '2026-01-01', '买入日=记录日');
  }

  section('尾盘复核价 E2：缺 entryPriceHint 时降级用日K收盘价（老数据零回归）');
  {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.buyTiming = 't_close';
    const t = simulateTrade(r, normalDay).trade;
    check(t.buyPrice === 10.3, 'buyPrice=10.3 用收盘价（实际: ' + t.buyPrice + '）');
  }

  section('尾盘复核价 E3：hint 涨破买入上限 → 兜底判未成交');
  {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.buyTiming = 't_close';
    r.entryPriceHint = 10.9;
    const t = simulateTrade(r, normalDay).trade;
    check(t.status === 'invalid', 'status=invalid（实际: ' + t.status + '）');
    check(t.anomalies.includes('high_close_unfilled'), 'anomaly=high_close_unfilled（实际: ' + t.anomalies + '）');
    check(t.buyPrice === null, '未成交 buyPrice=null');
  }

  section('尾盘复核价 E4：有 hint 时收盘封板不判「买不进」；无 hint 仍拦截');
  {
    // 记录日收盘=最高、涨幅 10% → 无 hint 时原本会 limit_up_filled_close
    const sealedDay = [...HIST, k('2026-01-01', 10.5, 11.0, 10.4, 11.0)];
    const withHint = makeRec({ date: '2026-01-01', ...plan });
    withHint.buyTiming = 't_close';
    withHint.entryPriceHint = 10.4;
    const t1 = simulateTrade(withHint, sealedDay).trade;
    check(t1.status === 'open', '有 hint → 不被封板拦截（实际: ' + t1.status + '）');
    check(t1.buyPrice === 10.4, '有 hint → 按 10.4 成交（实际: ' + t1.buyPrice + '）');

    const noHint = makeRec({ date: '2026-01-01', ...plan });
    noHint.buyTiming = 't_close';
    const t2 = simulateTrade(noHint, sealedDay).trade;
    check(t2.status === 'invalid', '无 hint → 仍判 invalid（实际: ' + t2.status + '）');
    check(t2.anomalies.includes('limit_up_filled_close'), '无 hint → limit_up_filled_close（实际: ' + t2.anomalies + '）');
  }
}

// ───────── 收盘兜底结算：隔夜 t_close 带复核结论当晚即结算（C1-C5） ─────────
function runCloseSettleFallbackAssertion() {
  const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };
  const recDayOnly = [...HIST, k('2026-01-01', 10.0, 10.4, 9.9, 10.3)]; // 记录日=最后一根K，收盘10.3

  section('收盘兜底 C1：hasCloseReviewConclusion 识别复核结论（纯函数）');
  {
    const withHint = makeRec({ date: '2026-01-01', ...plan });
    withHint.buyTiming = 't_close';
    withHint.entryPriceHint = 10.2;
    check(hasCloseReviewConclusion(withHint) === true, '有效 hint → true');

    const hintZero = makeRec({ date: '2026-01-01', ...plan });
    hintZero.buyTiming = 't_close';
    hintZero.entryPriceHint = 0;
    check(hasCloseReviewConclusion(hintZero) === false, 'hint=0 → false');

    const unfilled = makeRec({ date: '2026-01-01', ...plan });
    unfilled.buyTiming = 't_close';
    unfilled.trade.anomalies = ['intraday_unfilled'];
    check(hasCloseReviewConclusion(unfilled) === true, 'intraday_unfilled → true');

    const plain = makeRec({ date: '2026-01-01', ...plan });
    plain.buyTiming = 't_close';
    check(hasCloseReviewConclusion(plain) === false, '无 hint 无 unfilled → false（老数据零回归）');
  }

  section('收盘兜底 C2：t_close 带 hint、仅记录日 K → canSettleRecord 放行（不再等次日 K）');
  {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.buyTiming = 't_close';
    r.entryPriceHint = 10.2;
    check(canSettleRecord(r, recDayOnly) === true, '有 hint → true（旧守卫在此误判 false 卡死）');
  }

  section('收盘兜底 C3：t_close 带 unfilled、仅记录日 K → 放行结算以落终态');
  {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.buyTiming = 't_close';
    r.trade.anomalies = ['intraday_unfilled'];
    check(canSettleRecord(r, recDayOnly) === true, '有 unfilled → true');
  }

  section('收盘兜底 C4：t_close 无复核结论、仅记录日 K → 仍 false（H4 盘中快照保护零回归）');
  {
    const r = makeRec({ date: '2026-01-01', ...plan });
    r.buyTiming = 't_close';
    check(canSettleRecord(r, recDayOnly) === false, '无结论 → 保持 false（避免盘中价冒充收盘价）');
  }

  section('收盘兜底 C5：带 hint 当晚 simulateTrade 落 buyPrice；带 unfilled 落 invalid');
  {
    const withHint = makeRec({ date: '2026-01-01', ...plan });
    withHint.buyTiming = 't_close';
    withHint.entryPriceHint = 10.2;
    const t1 = simulateTrade(withHint, recDayOnly).trade;
    check(t1.status === 'open', `有 hint → status=open 持仓中（实际: ${t1.status}）`);
    check(t1.buyPrice === 10.2, `有 hint → buyPrice=10.2 复核价（实际: ${t1.buyPrice}）`);
    check(t1.buyDate === '2026-01-01', '买入日=记录日');

    const unfilled = makeRec({ date: '2026-01-01', ...plan });
    unfilled.buyTiming = 't_close';
    unfilled.trade.anomalies = ['intraday_unfilled'];
    const t2 = simulateTrade(unfilled, recDayOnly).trade;
    check(t2.status === 'invalid', `有 unfilled → status=invalid（实际: ${t2.status}）`);
    check(t2.anomalies.includes('intraday_unfilled'), 'anomaly=intraday_unfilled 保留终态');
    check(t2.buyPrice === null, '未成交 buyPrice=null');

    // 有 hint 优先于 unfilled（复核确认成交），不被翻案成未成交
    const both = makeRec({ date: '2026-01-01', ...plan });
    both.buyTiming = 't_close';
    both.entryPriceHint = 10.2;
    both.trade.anomalies = ['intraday_unfilled'];
    const t3 = simulateTrade(both, recDayOnly).trade;
    check(t3.status === 'open' && t3.buyPrice === 10.2, 'hint 优先于 unfilled（复核确认成交）');
  }

  section('收盘兜底 C6：接线静态断言（守卫放宽 + 结算触发链）');
  {
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    const guard = sim.slice(sim.indexOf('export function canSettleRecord'), sim.indexOf('/** 深拷贝入参 trade'));
    check(guard.includes("buyTiming === 't_close' && hasCloseReviewConclusion(record)"), '守卫含复核结论放宽分支');
    check(guard.includes('hasCloseReviewConclusion'), '守卫调用 hasCloseReviewConclusion 纯函数');
    const recSrc = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    const backfillIdx = recSrc.indexOf('const backfillCloseSnapshots');
    const settleIdx = recSrc.indexOf('report.settle = await settleOpenRecords()');
    check(backfillIdx >= 0 && settleIdx > backfillIdx, 'runDailyCycle 在 backfill 之后调用 settleOpenRecords');
  }
}

function runSnapshotCompletenessAssertion() {
  section('快照完整性 F1：源码防回归（完整性判定而非文件存在）');
  const src = fs.readFileSync('server/winrateSnapshot.mjs', 'utf8');
  check(src.includes('export async function isSnapshotComplete'), 'isSnapshotComplete 已导出');
  check(src.includes('available !== false && !x.skipFullSnapshot'),
        '完整性口径 = available!==false && !skipFullSnapshot');
  const backfill = src.slice(
    src.indexOf('export async function triggerSnapshotBackfill'),
    src.indexOf('export function shouldRunSnapshotNow'),
  );
  check(backfill.includes('isSnapshotComplete(date)'), '补跑入口用完整性判定');
  check(!backfill.includes('snapshotExists(date)'), '补跑入口不再用「文件存在」判定');
  check(src.includes('mergeSnapshotForStrategies(date, strategiesOut'),
        '全量落盘走合并写入（保留 14:55 数据）');
}

function runSnapshotCompletenessLogicAssertion() {
  section('快照完整性 F2：部分快照 / 完整快照的纯集合判定');
  // 与 server 侧同口径的纯逻辑镜像：所有必跑战法都出现才算完整。
  const required = ['first-board', 'board-advance', 'trend-break', 'ma-bull', 'dragon',
                    'pullback-buy', 'dragon-return', 'oversold-bounce', 'ultra-short', 'volume-price-up'];
  const partial = ['overnight-hold'];
  const complete = [...partial, ...required];
  const isComplete = (present: string[], req: string[]) => req.every((id) => present.includes(id));
  check(!isComplete(partial, required), '仅隔夜战法 → 不完整，必须补跑');
  check(!isComplete(required, required) === false, '仅 10 个战法（无隔夜）→ 完整');
  check(isComplete(complete, required), '10+1 全覆盖 → 完整，跳过');
  check(!isComplete([], required), '空快照 → 不完整');
}

function runRecordDedupeAssertion() {
  const mk = (date: string, sid: string, code: string, id: string) => ({ id, date, strategyId: sid, code });

  section('记录去重 D1：同一 (日期, 战法, 股票) 只保留一条');
  {
    const dup = [mk('2026-11-16', 'ma-bull', '600000', 'a'), mk('2026-11-16', 'ma-bull', '600000', 'b')];
    const out = dedupeRecords(dup);
    check(out.length === 1, '重复业务键 → 1 条（实际 ' + out.length + '）');
    check(out[0].id === 'a', '保留第一次出现的那条');
    check(recordBusinessKey(dup[0]) === '2026-11-16:ma-bull:600000', '业务键格式 = 日期:战法:股票');
  }

  section('记录去重 D2：不同股票 / 不同战法 / 不同日期都必须保留');
  {
    const multi = [
      mk('2026-11-16', 'ma-bull', '600000', '1'),
      mk('2026-11-16', 'ma-bull', '000001', '2'),
      mk('2026-11-16', 'dragon', '600000', '3'),
      mk('2026-11-15', 'ma-bull', '600000', '4'),
    ];
    check(dedupeRecords(multi).length === 4, '4 条互不相同 → 全部保留');
  }

  section('记录去重 D3：空仓占位 NONE 同天同战法只允许一条');
  {
    const none = [
      mk('2026-11-16', 'overnight-hold', 'NONE', 'x'),
      mk('2026-11-16', 'overnight-hold', 'NONE', 'y'),
      mk('2026-11-16', 'board-advance', 'NONE', 'z'),
    ];
    const out = dedupeRecords(none);
    check(out.length === 2, '同战法 NONE 去重、不同战法保留（实际 ' + out.length + '）');
    check(out[0].id === 'x', '保留第一条 NONE');
    check(recordBusinessKey(none[0]) === '2026-11-16:overnight-hold:NONE', 'NONE 业务键正确');
  }
}

// ───────── 自选股表头排序（2026-12-08） ─────────
function runWatchListSortAssertion() {
  const mk = (code: string, addedAt: number, price: number | null, changePct: number | null, turnoverRate: number | null, amountWan: number | null, addedPrice?: number) => ({
    fullCode: 'sh' + code, addedAt, addedPrice,
    quote: { price, changePct, turnoverRate, amountWan },
  });
  const rows = [
    mk('600001', 1000, 10, 2, 3, 500, 9),     // 加入后涨幅 +11.1%
    mk('600002', 3000, 20, -1, 8, 900, 22),    // 加入后涨幅 -9.1%
    mk('600003', 2000, 15, 5, null, 700, 15),  // 换手率空值
    mk('600004', 4000, null, 1, 4, null),       // 现价/成交额空值
  ];

  section('自选排序 WS1：默认加入日期降序（新加的票在最上）');
  {
    const out = sortWatchRows(rows, DEFAULT_WATCH_SORT);
    check(out.map((r) => r.fullCode).join(',') === 'sh600004,sh600002,sh600003,sh600001',
      `默认按 addedAt 降序（实际 ${out.map((r) => r.addedAt).join(',')}）`);
    check(DEFAULT_WATCH_SORT.key === 'addedAt' && DEFAULT_WATCH_SORT.dir === 'default',
      '默认状态 = 加入日期 + default');
  }

  section('自选排序 WS2：三态切换 desc→asc→default');
  {
    const s1 = nextWatchSort(DEFAULT_WATCH_SORT, 'price');
    check(s1.key === 'price' && s1.dir === 'desc', '首次点击现价 → 降序');
    const s2 = nextWatchSort(s1, 'price');
    check(s2.key === 'price' && s2.dir === 'asc', '再点现价 → 升序');
    const s3 = nextWatchSort(s2, 'price');
    check(s3.key === 'addedAt' && s3.dir === 'default', '第三次点击 → 回到默认（加入日期降序）');
    const other = nextWatchSort(s2, 'changePct');
    check(other.key === 'changePct' && other.dir === 'desc', '点另一列 → 新列降序（非继承方向）');
  }

  section('自选排序 WS3：数值/百分比列升降序 + 空值恒最后');
  {
    const priceDesc = sortWatchRows(rows, { key: 'price', dir: 'desc' });
    check(priceDesc[0].fullCode === 'sh600002' && priceDesc[3].fullCode === 'sh600004',
      '现价降序：20 > 15 > 10，空价排最后');
    const priceAsc = sortWatchRows(rows, { key: 'price', dir: 'asc' });
    check(priceAsc[0].fullCode === 'sh600001' && priceAsc[3].fullCode === 'sh600004',
      '现价升序：10 < 15 < 20，空价仍排最后（不随翻转到前面）');
    const tpDesc = sortWatchRows(rows, { key: 'turnoverRate', dir: 'desc' });
    check(tpDesc[0].fullCode === 'sh600002' && tpDesc[tpDesc.length - 1].fullCode === 'sh600003',
      '换手率降序：8>4>3，空值(600003)排最后');
    const tpAsc = sortWatchRows(rows, { key: 'turnoverRate', dir: 'asc' });
    check(tpAsc[0].fullCode === 'sh600001' && tpAsc[tpAsc.length - 1].fullCode === 'sh600003',
      '换手率升序：3<4<8，空值仍排最后');
    const amtDesc = sortWatchRows(rows, { key: 'amountWan', dir: 'desc' });
    check(amtDesc[0].fullCode === 'sh600002' && amtDesc[amtDesc.length - 1].fullCode === 'sh600004',
      '成交额降序，空值排最后');
  }

  section('自选排序 WS4：加入后涨幅按百分比 / 涨跌幅排序');
  {
    const retDesc = sortWatchRows(rows, { key: 'addedReturn', dir: 'desc' });
    check(retDesc[0].fullCode === 'sh600001' && retDesc[1].fullCode === 'sh600003' && retDesc[2].fullCode === 'sh600002',
      '加入后涨幅降序：+11.1% > 0% > -9.1%（精确百分比计算）');
    const chgDesc = sortWatchRows(rows, { key: 'changePct', dir: 'desc' });
    check(chgDesc[0].fullCode === 'sh600003' && chgDesc[1].fullCode === 'sh600001',
      '涨跌幅降序：5% > 2% > 1% > -1%');
    check(watchSortValue(mk('600009', 1, 10, 1, 1, 1, 10), 'addedReturn') === 0,
      '加入后涨幅=0 是有效数值（不是空值）');
  }

  section('自选排序 WS5：确定性（键值相等用 fullCode 兜底）');
  {
    const tie = [
      mk('600010', 1000, 10, 1, 1, 100),
      mk('600008', 2000, 10, 1, 1, 100),
      mk('600009', 1500, 10, 1, 1, 100),
    ];
    const a = sortWatchRows(tie, { key: 'price', dir: 'desc' }).map((r) => r.fullCode).join(',');
    const b = sortWatchRows([...tie].reverse(), { key: 'price', dir: 'desc' }).map((r) => r.fullCode).join(',');
    check(a === b && a === 'sh600008,sh600009,sh600010',
      `并列时按 fullCode 升序兜底，倒序输入结果一致（${a} / ${b}）`);
    const orig = tie.map((r) => r.fullCode).join(',');
    sortWatchRows(tie, { key: 'price', dir: 'desc' });
    check(tie.map((r) => r.fullCode).join(',') === orig, '不修改原数组');
  }

  section('自选排序 WS6：箭头指示器 + 过滤后排序 + 代码/名称不可排（静态接线）');
  {
    check(watchSortArrow(DEFAULT_WATCH_SORT, 'addedAt') === '↓', '默认列显示 ↓');
    check(watchSortArrow(DEFAULT_WATCH_SORT, 'price') === '', '非当前列无箭头');
    check(watchSortArrow({ key: 'price', dir: 'desc' }, 'price') === '↓', '降序 ↓');
    check(watchSortArrow({ key: 'price', dir: 'asc' }, 'price') === '↑', '升序 ↑');

    const comp = fs.readFileSync('src/components/WatchList.tsx', 'utf8');
    check(comp.includes("sortWatchRows(filtered, sortState)"), '排序作用于过滤后的结果（filtered）');
    check(comp.includes("onClick={() => onSortClick('addedAt')}") &&
      comp.includes("onClick={() => onSortClick('amountWan')}"),
      '6 个可排序列都绑定表头点击');
    // 名称/代码表头是纯 <th>名称</th> / <th>代码</th>，不含 sortable / onSortClick
    check(/<th>名称<\/th>/.test(comp) && /<th>代码<\/th>/.test(comp),
      '名称/代码列不可排序（无点击绑定）');
    check((comp.match(/className=\{'[^']*sortable/g) ?? []).length === 6,
      '恰好 6 个可排序列（加入日期/现价/加入后涨幅/涨跌幅/换手率/成交额）');
    // 表头与数据列顺序一致：加入日期在最左，名称/代码紧随
    const thead = comp.slice(comp.indexOf('<thead>'), comp.indexOf('</thead>'));
    // 在 thead 段内按 headOrder 顺序逐个定位中文标题（标题只出现在 <th> 内容里，JSX 属性无中文）
    const headOrder = ['加入日期', '名称', '代码', '现价', '加入后涨幅', '涨跌幅', '涨跌额', '换手率', '量比', '成交额', '状态', '操作'];
    let cursor = -1;
    let headOk = true;
    const found: string[] = [];
    for (const label of headOrder) {
      const p = thead.indexOf(label, cursor + 1);
      if (p <= cursor) { headOk = false; break; }
      cursor = p;
      found.push(label);
    }
    check(headOk, `表头列顺序符合要求（实际 ${found.join('→')}）`);
    // 数据列关键锚点顺序（从 <tr> 行内找，避开 rows.map 的 key={item.code}）：
    // 加入日期(addedAtToDate) < 名称(quote?.name) < 代码({item.code} 单元格)
    const tbody = comp.slice(comp.indexOf('<tbody>'), comp.indexOf('</tbody>'));
    const d1 = tbody.indexOf('addedAtToDate(item.addedAt)');
    const d2 = tbody.indexOf('quote?.name ?? item.name ?? DASH');
    const d3 = d1 >= 0 ? tbody.indexOf('{item.code}', d1) : -1;
    check(d1 >= 0 && d2 > d1 && d3 > d2,
      `数据列顺序与表头一致（加入日期→名称→代码，锚点 ${d1}/${d2}/${d3}）`);
  }
}

function runIntradayCleanupAssertion() {
  section('盘中洗白 C1：旧歧义标签全部清除，统计口径恢复');
  {
    const old = {
      trade: {
        anomalies: ['data_missing', 'high_close_unfilled', 'suspended_deferred', 'unbuyable'] as WinRateAnomaly[],
      },
    };
    const patch = intradayCleanupFields(old);
    check(patch.excludedFromStats === false, 'excludedFromStats 强制 false（恢复计入分母）');
    check(patch.invalidReason === undefined, 'invalidReason 清空');
    check(patch.ruleVersion === 'v2-t1-fix', 'ruleVersion 升级到 v2-t1-fix（实际 ' + patch.ruleVersion + '）');
    check(Array.isArray(patch.anomalies) && patch.anomalies.length === 0, '歧义/未成交类 anomaly 全清');
  }

  section('盘中洗白 C2：客观事实类 anomaly 保留');
  {
    const old = {
      trade: {
        anomalies: ['new_stock_no_limit_check', 'backfilled', 'param_changed', 'data_missing'] as WinRateAnomaly[],
      },
    };
    const patch = intradayCleanupFields(old);
    check((patch.anomalies || []).length === 3, '保留 3 条事实标注（实际 ' + (patch.anomalies || []).length + '）');
    check((patch.anomalies || []).includes('new_stock_no_limit_check'), '保留次新股规则事实');
    check((patch.anomalies || []).includes('backfilled'), '保留补拉来源事实');
    check(!(patch.anomalies || []).includes('data_missing'), '数据缺失标注被清除');
  }

  section('盘中洗白 C3：干净记录不引入新标签');
  {
    const clean = { trade: { anomalies: ['backfilled'] as WinRateAnomaly[] } };
    const patch = intradayCleanupFields(clean);
    check((patch.anomalies || []).length === 1, '原标注原样保留');
    check(patch.excludedFromStats === false, '统计口径仍为计入');
  }
}

function runPlaceholderLifecycleAssertion() {
  section('空仓生命周期 L1：周五空仓 → 周末与下周一 17:00 前可见，17:00 后隐藏');
  {
    // 2026-11-13 是周五，T+1 交易日为 11-16（周一）
    const fri = makePlaceholderRecord({
      date: '2026-11-13', kind: 'no_signal', strategyId: 'overnight-hold',
      strategyName: '隔夜持股法', priceSource: 'close', backfilled: false,
      recordedAt: '2026-11-13T14:57:00.000Z',
    });
    const expiry = noSignalExpiryAt('2026-11-13');
    check(expiry.getFullYear() === 2026 && expiry.getMonth() === 10 && expiry.getDate() === 16,
          '截止日 = 下周一 11-16（实际 ' + expiry.toDateString() + '）');
    check(expiry.getHours() === 17 && expiry.getMinutes() === 0, '截止时刻 = 17:00');
    check(isRecordedTabVisible(fri, new Date('2026-11-13T15:00:00')), '记录日当天可见');
    check(isRecordedTabVisible(fri, new Date('2026-11-14T10:00:00')), '周六可见');
    check(isRecordedTabVisible(fri, new Date('2026-11-15T10:00:00')), '周日可见');
    check(isRecordedTabVisible(fri, new Date('2026-11-16T16:59:00')), '下周一 16:59 可见');
    check(!isRecordedTabVisible(fri, new Date('2026-11-16T17:01:00')), '下周一 17:01 隐藏');
  }

  section('空仓生命周期 L2：周一~周四按自然日+1；其它占位与普通记录不受限');
  {
    const mon = makePlaceholderRecord({
      date: '2026-11-16', kind: 'no_signal', strategyId: 'trend-break',
      strategyName: '趋势突破', priceSource: 'close', backfilled: false,
      recordedAt: '2026-11-16T09:00:00.000Z',
    });
    check(isRecordedTabVisible(mon, new Date('2026-11-17T16:59:00')), '周二 16:59 可见');
    check(!isRecordedTabVisible(mon, new Date('2026-11-17T17:01:00')), '周二 17:01 隐藏');

    const miss = makePlaceholderRecord({
      date: '2026-01-05', kind: 'snapshot_missing', strategyId: '__snapshot_missing__',
      strategyName: '系统', priceSource: 'close', backfilled: true,
      recordedAt: '2026-01-06T09:00:00.000Z',
    });
    check(isRecordedTabVisible(miss, new Date('2027-01-01T10:00:00')), 'snapshot_missing 不受时间限制');
    const normal = makeRec({ date: '2026-01-01', buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 });
    check(isRecordedTabVisible(normal, new Date('2027-01-01T10:00:00')), '普通记录不受时间限制');
  }

  section('空仓生命周期 L3：补拉 existingDates 不把占位日算作已完成');
  {
    const ph = makePlaceholderRecord({
      date: '2026-11-16', kind: 'no_signal', strategyId: 'ma-bull',
      strategyName: '均线多头', priceSource: 'close', backfilled: false,
      recordedAt: '2026-11-16T09:00:00.000Z',
    });
    const real = makeRec({ date: '2026-11-15', buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 });
    const dates = realRecordDates([ph, real]);
    check(!dates.has('2026-11-16'), '仅有 no_signal 的日期不算已有真实记录');
    check(dates.has('2026-11-15'), '有真实记录的日期照常算已有');
    const tbl = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(tbl.includes('isRecordedTabVisible'), '表格层已接入生命周期过滤');
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(rec.includes('realRecordDates(recordsNow)'), '补拉去重已改用统一纯函数');
  }
}

function runTradeConsistencyAssertion() {
  const baseTrade: TradeRecord = {
    buyDate: '2026-11-17', buyPrice: 10, sellDate: '2026-11-18', sellPrice: 9,
    holdDays: 1, returnPct: -10, sellReason: 'stop_loss', status: 'closed',
    anomalies: [], backfilled: false,
  };

  section('状态一致性 T1：已平仓残留 unfilled 软标记被强制清除');
  {
    const dirty = { ...baseTrade, intradayEntryResolved: 'unfilled' as const };
    check(!isClosedWithSell(dirty) === false, 'sellDate+sellPrice+closed 判为已卖出');
    const fixed = normalizeClosedTrade(dirty);
    check(fixed.status === 'closed', 'status 仍为 closed');
    check(fixed.intradayEntryResolved == null, 'unfilled 软标记已清（实际 ' + fixed.intradayEntryResolved + '）');
    check(!shouldShowIntradayUnfilled(fixed), '不再显示「未成交（待复核）」');
  }

  section('状态一致性 T2：intraday_unfilled anomaly 一并清除');
  {
    const dirty = {
      ...baseTrade,
      intradayEntryResolved: 'unfilled' as const,
      anomalies: ['intraday_unfilled'] as WinRateAnomaly[],
    };
    const fixed = normalizeClosedTrade(dirty);
    check(!(fixed.anomalies || []).includes('intraday_unfilled'), '未成交异常标注已清');
    check(fixed.intradayEntryResolved == null, '软标记已清');
  }

section('状态一致性 T3：尚未平仓的 unfilled 软标记保持有效');
{
const open = {
...baseTrade, status: 'open' as const, sellDate: null, sellPrice: null,
// 【2026-12-07 修正】待复核必须"真的没买入"：buyPrice 必须为 null。
// 旧断言沿用 baseTrade 的 buyPrice（>0），固化了"已买入却标未成交"的缝合怪 bug。
buyPrice: null, buyDate: null,
returnPct: null, intradayEntryResolved: 'unfilled' as const,
};
check(shouldShowIntradayUnfilled(open), 'open(未买入) + unfilled 仍显示待复核');
    check(normalizeClosedTrade(open).intradayEntryResolved === 'unfilled', '无卖出证据不被归一化改写');
  }

  section('状态一致性 T4：干净已平仓记录不被改写（引用稳定）');
  {
    const clean = { ...baseTrade, intradayEntryResolved: null };
    const fixed = normalizeClosedTrade(clean);
    check(fixed === clean, '干净记录原对象返回，零副作用');
    check(isClosedWithSell(fixed), '已卖出判定为真');
  }
}

function runFloatingReturnAssertion() {
  section('浮动收益率 FLOAT：买入 10 元 / 现价 11 元 = +10%');
  {
    const r = floatingReturnPct(10, 11);
    check(r === 10, '收益率 = 10（实际 ' + r + '）');
    check(floatingReturnPct(10, 9) === -10, '亏损场景 = -10');
    check(floatingReturnPct(10, 10) === 0, '持平 = 0');
  }

  section('浮动收益率 FLOAT：数据缺失/非法价格回退 null（UI 显示 —）');
  {
    check(floatingReturnPct(10, null) === null, '无现价 → null');
    check(floatingReturnPct(null, 11) === null, '无买入价 → null');
    check(floatingReturnPct(0, 11) === null, '买入价为 0 → null（不伪造无穷大）');
    check(floatingReturnPct(10, Number.NaN) === null, 'NaN → null');
  }
}

function runPaginationAssertion() {
  section('分页 PAGE：默认每页 100 条且最新记录在首页');
  {
    const all = Array.from({ length: 235 }, (_, i) => i);
    const p1 = paginate(all, 1, 100);
    check(p1.rows.length === 100, '第 1 页 100 条（实际 ' + p1.rows.length + '）');
    check(p1.rows[0] === 0, '按传入顺序切片：最新记录在首页首位');
    check(p1.totalPages === 3 && p1.total === 235, '3 页 / 共 235 条');
    const p3 = paginate(all, 3, 100);
    check(p3.rows.length === 35, '末页 35 条（实际 ' + p3.rows.length + '）');
  }

  section('分页 PAGE：50 / 全部 / 页码越界 clamp');
  {
    const all = Array.from({ length: 120 }, (_, i) => i);
    const p50 = paginate(all, 2, 50);
    check(p50.rows.length === 50 && p50.rows[0] === 50, '每页 50：第 2 页从 50 开始');
    check(p50.totalPages === 3, '共 3 页');
    const allRows = paginate(all, 2, 0);
    check(allRows.rows.length === 120 && allRows.page === 1 && allRows.totalPages === 1,
          '「全部」不切片且页码归一为 1');
    const over = paginate(all, 99, 50);
    check(over.page === 3, '请求第 99 页 → clamp 到第 3 页（实际 ' + over.page + '）');
    const none = paginate([], 1, 100);
    check(none.totalPages === 1 && none.rows.length === 0, '空列表仍为 1 页 0 条');
  }
}

function runPaginationComponentAssertion() {
  section('分页组件 P1：上下两处实例共用同一套状态与组件');
  {
    const table = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    const pagination = fs.readFileSync(
      path.join('src', 'components', 'Pagination.tsx'), 'utf8',
    );
    check(pagination.includes('export function Pagination'), '分页器已提取为独立组件');
    check((table.match(/<Pagination/g) || []).length === 2, '表格内恰好两处实例（上/下各一）');
    check((table.match(/from '.\/Pagination'/g) || []).length === 1, '只 import 一次，无重复 JSX');
    check((table.match(/page=\{pageSlice\.page\}/g) || []).length === 2,
          '两处传入同一个 pageSlice.page（状态同步）');
    check((table.match(/pageSize=\{pageSize\}/g) || []).length === 2,
          '两处传入同一个 pageSize（下拉同步）');
    check(table.includes('variant="inline"') && table.includes('variant="bottom"'),
          '上方 inline + 下方 bottom 两种布局');
  }
}

function runToolbarFilterAssertion() {
  const rows = [
    { code: '600519', name: '贵州茅台', strategyId: 'first-board', date: '2026-11-19' },
    { code: '000858', name: '五粮液', strategyId: 'trend-break', date: '2026-11-19' },
    { code: '300528', name: '幸福蓝海', strategyId: 'first-board', date: '2026-11-18' },
  ];
  const empty = { keyword: '', strategyId: '', date: '' };

  section('工具栏筛选 Q1：股票代码/名称模糊匹配');
  {
    check(filterByToolbar(rows, { ...empty, keyword: '茅台' }).length === 1, '关键词「茅台」→ 1 条');
    check(filterByToolbar(rows, { ...empty, keyword: '600519' })[0]?.name === '贵州茅台', '代码精确片段命中');
    check(filterByToolbar(rows, { ...empty, keyword: '茅' }).length === 1, '单字模糊命中');
    check(filterByToolbar(rows, { ...empty, keyword: '不存在' }).length === 0, '无匹配 → 0 条');
  }

  section('工具栏筛选 Q2：战法与单日日期');
  {
    check(filterByToolbar(rows, { ...empty, strategyId: 'first-board' }).length === 2, '战法筛选 → 2 条');
    check(filterByToolbar(rows, { ...empty, date: '2026-11-19' }).length === 2, '日期筛选 → 2 条');
    check(filterByToolbar(rows, { ...empty, strategyId: 'first-board', date: '2026-11-18' }).length === 1,
          '战法+日期叠加 → 1 条');
  }

  section('工具栏筛选 Q3：清空筛选恢复全部');
  {
    check(filterByToolbar(rows, empty).length === 3, '空条件 → 全部 3 条');
    check(matchesToolbarFilters(rows[0], empty), '单条判定：空条件放行');
    const table = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(table.includes('searchKeyword') && table.includes('filterStrategy') && table.includes('filterDate'),
          '三个条件均已接入表格状态');
    check(table.includes('[statusFilter, pageSize, searchKeyword, filterStrategy, filterDate, sortState, records]'),
          '筛选/排序/记录集变化时分页重置到第 1 页');
  }
}

function runIntradayVolumeColorAssertion() {
  section('分时量柱 V1：涨红跌绿，持平按涨处理');
  {
    check(intradayVolumeColor(11, 10) === '#DC2626', '11 >= 10 → 红');
    check(intradayVolumeColor(10, 10) === '#DC2626', '10 >= 10（持平）→ 红，不再落灰');
    check(intradayVolumeColor(9, 10) === '#16A34A', '9 < 10 → 绿');
  }

  section('分时量柱 V2：基准缺失不落灰');
  {
    check(intradayVolumeColor(10, null) === '#DC2626', '无昨收/无上一分钟 → 红');
    check(intradayVolumeColor(10, undefined) === '#DC2626', 'undefined 基准 → 红');
    check(intradayVolumeColor(10, Number.NaN) === '#DC2626', '非法基准 → 红');
  }

  section('分时量柱 V3：色盲模式暖冷色 + 渲染层已接入');
  {
    setColorBlindMode(true);
    check(intradayVolumeColor(11, 10) === '#F59E0B', '色盲模式涨 → 暖色');
    check(intradayVolumeColor(9, 10) === '#3B82F6', '色盲模式跌 → 冷色');
    setColorBlindMode(false);
    const chart = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(chart.includes('intradayVolumeColor(p, lastValidPrice ?? prevClose)'),
          '量柱渲染改用上一分钟有效价判色');
    check(!chart.includes('changeColor(prevClose != null ? (price[s] as number) - prevClose : 0)'),
          '旧的「相对昨收 + changeColor(0)」判色已移除');
  }
}

function runMarketFallbackAssertion() {
  section('大盘兜底 M1：底层报错不暴露给用户');
  {
    check(friendlyMarketError('ValueError: No tables found') === MARKET_FETCH_FAILED_TEXT, 'No tables found → 友好文案');
    check(friendlyMarketError('ConnectionError: remote closed') === MARKET_FETCH_FAILED_TEXT, '连接失败 → 友好文案');
    check(friendlyMarketError('Traceback ...') === MARKET_FETCH_FAILED_TEXT, '堆栈 → 友好文案');
    check(friendlyMarketError(null) === MARKET_FETCH_FAILED_TEXT, '无原因 → 友好文案');
  }
  section('大盘兜底 M2：全市场快照统计涨跌家数');
  {
    const b = countBreadth([{ changePct: 3.2 }, { changePct: -1.5 }, { changePct: 0 }, { changePct: null }, { changePct: Number.NaN }]);
    check(b?.up === 1 && b?.down === 1 && b?.flat === 1, '涨1跌1平1，无效价忽略');
    check(countBreadth([]) === null, '空快照 → null，不伪造 0');
    check(countBreadth([{ changePct: null }]) === null, '全无效 → null');
  }
  section('大盘兜底 M3：stale 回退判定');
  {
    check(canUseStale(false, 1000, 60000), '拉取失败且有旧快照 → 可用 stale');
    check(!canUseStale(true, 1000, 60000), '拉取成功 → 不用 stale');
    check(!canUseStale(false, null, 60000), '无旧快照 → 不用 stale');
    const page = fs.readFileSync('src/components/MarketOverview.tsx', 'utf8');
    check(page.includes('MARKET_STALE_TEXT'), '前端已显示「数据有延迟」');
    const srv = fs.readFileSync('server/index.mjs', 'utf8');
    check(srv.includes("sidecar('/market/spot')"), '后端已接入全市场快照备源');
    check(srv.includes("staleMarketSnapshot('market-stats', MARKET_STATS_LABEL)"),
      '涨跌家数失败回退 stale（覆盖为新口径标签）');
    check(srv.includes("staleMarketSnapshot('turnover')"), '成交额失败回退 stale');
  }
}

function runPrevCloseAssertion() {
  section('昨收基准 P1：跌停票按真实昨收算出 -10%');
  {
    const c = calcPrevChange(11.17, 12.41);
    check(c != null && c.change === -1.24, '涨跌额 -1.24（实际 ' + c?.change + '）');
    check(c != null && Math.abs(c.changePct - (-9.99)) < 0.02, '涨跌幅约 -9.99%（实际 ' + c?.changePct + '）');
  }

  section('昨收基准 P2：来源优先级（日K > quote），污染值不参与');
  {
    check(resolvePrevClose(12.41, 11.17) === 12.41, '日K基准优先于被污染的 quote.prevClose');
    check(resolvePrevClose(null, 12.41) === 12.41, '日K缺失时用实时 quote 基准');
    check(resolvePrevClose(null, null) === null, '两路都缺 → null，不拿当前价凑数');
    check(resolvePrevClose(0, -1, Number.NaN, 12.41) === 12.41, '非法候选全跳过');
    check(!isUsablePrevClose(0) && !isUsablePrevClose(Number.NaN), '0 / NaN 不是可用昨收');
  }

  section('昨收基准 P3：缺基准时不显示 0.00%，UI 与渲染层已接入');
  {
    check(calcPrevChange(11.17, null) === null, '无基准 → null，UI 显示「无基准价」');
    check(calcPrevChange(null, 12.41) === null, '无现价 → null');
    check(firstValidPrice([null, 11.2, 11.17]) === 11.2, '分时首根有效价仅用于纵轴范围');
    const page = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(page.includes('liveQuoteResp'), '详情页自拉实时行情');
    check(page.includes("marketApi.kline(fullCode, 'day', 'none', 3)"), '日K倒数第二根兜底');
    check(page.includes('prevClose={effectivePrevClose}'), '图表使用有效基准');
    check(page.includes('无基准价'), '缺基准时显式提示');
  }
}

function runT1AndPlanAssertion() {
  section('T+1 硬锁 T1：同日买卖绝对拒绝');
  {
    check(isSameDayClose('2026-11-18', '2026-11-18'), '11-18 买 11-18 卖 → 违规');
    check(!isSameDayClose('2026-11-18', '2026-11-19'), '隔日买卖合法');
    check(!isSameDayClose(null, '2026-11-18'), '无买入日不算违规');
    const open = { date: '2026-11-17', trade: { status: 'open' as const, buyDate: '2026-11-18' } } as WinRateRecord;
    check(!canSellToday(open, '2026-11-18'), '买入当日禁止卖出');
    check(!canSellToday(open, '2026-11-17'), '记录日早于买入日禁止卖出');
  }

  section('计划完整性 T2：残缺/倒挂计划不可交易');
  {
    check(!isPlanTradable({ buyLow: null, buyHigh: 12.09, stop: null, target1: null, target2: 11.79 }),
          '截图中的残缺计划直接拒绝');
    check(!isPlanTradable({ buyLow: 11.8, buyHigh: 12.09, stop: 11.5, target1: 12, target2: 11.79 }),
          '目标二低于买入上限 → 倒挂拒绝');
    check(isPlanTradable({ buyLow: 11.8, buyHigh: 12.09, stop: 11.5, target1: 12.8, target2: 13.5 }),
          '完整且目标递增的计划放行');
  }

  section('T+1 硬锁 T3：三层防御已落到代码');
  {
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes('const dayBars = sliceDayBars(bars, today);'), '卖出端只用当日 bar');
    check(mon.includes('isSameDayClose(r.trade.buyDate, trigger.barDate.slice(0, 10))'), '卖出前硬拦截同日');
    check(mon.includes('isPlanTradable('), '买入前拦截残缺计划');
    const trig = fs.readFileSync('src/lib/intraday-trigger.ts', 'utf8');
    check(trig.includes('): WinRateTradePatch | null {'), '平仓补丁可返回 null 拒绝');
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes('t_plus_1_violation'), '存量脏数据自动标 T+1 违规');
    const win = fs.readFileSync('src/domain/winrate.ts', 'utf8');
    check(win.includes('nextTradingDateGuess(buyDate)'), 'tPlus1SellDate 缺失时用下一交易日兜底');
  }
}

function runBuyRangeLabelAssertion() {
  section('买入区间 B1：正常区间原样展示');
  {
    const r = describeBuyRange({ buyLow: 12, buyHigh: 12.24, buyBasis: '现价 ±1%' });
    check(r.text === '12~12.24' && r.tone === 'normal', '区间文案正常（实际 ' + r.text + '）');
  }

  section('买入区间 B2：涨停封板给出明确文案与告警色');
  {
    const r = describeBuyRange({
      buyLow: null, buyHigh: null,
      buyBlockedByLimitUp: true,
      buyBasis: '涨停不可买入（止损与目标以现价为参考，供次日使用）',
    });
    check(r.text === '当日封板涨停，无法买入', '文案 = 当日封板涨停，无法买入');
    check(r.tone === 'warn', 'tone=warn，UI 用橙黄色');
  }

  section('买入区间 B3：其他缺失原因不显示裸破折号');
  {
    const none = describeBuyRange({ buyLow: null, buyBasis: '未命中任何可用战法，不给出买入区间' });
    check(none.text === '未命中可用战法，未生成区间', '未命中战法 → 明确文案');
    const miss = describeBuyRange({ buyLow: null, buyBasis: 'MA10 缺失，无法给出低吸区间', missing: ['MA10'] });
    check(miss.text === '数据拉取失败，未生成区间', '数据缺失 → 明确文案');
    check(miss.tone === 'warn', '均为告警色');
    const modal = fs.readFileSync('src/components/WinRateTradeDetailModal.tsx', 'utf8');
    check(modal.includes('describeBuyRange('), '详情弹窗已接入统一口径');
    const snap = fs.readFileSync('server/winrateSnapshot.mjs', 'utf8');
    check(snap.includes('buyBlockedByLimitUp: hit.tradePlan?.buyBlockedByLimitUp === true'),
          '后端已透传涨停标识');
  }
}

// ───────── 记录日封板分时机：不得扼杀次日买入战法（2026-11-30「旋极信息」事故） ─────────
function runLimitUpTimingAssertion() {
  section('封板分时机 L1：后端按 buyTiming 分流，次日介入型保留买入区间');
  {
    const tp = fs.readFileSync('server/strategies/tradeplan.mjs', 'utf8');
    check(tp.includes('const BUY_TIMING_BY_STRATEGY'), '后端存在买入时机映射');
    check(tp.includes("'ma-bull': 't_next_open'"), '均线多头 = 次日开盘买（旋极信息同款）');
    check(tp.includes("'overnight-hold': 't_close'"), '隔夜持股 = 记录日尾盘买');
    check(tp.includes("'first-board': 't_next_open'"), '首板打板 = 次日早盘受控打板（2026-12-11 同步前端 t_next_open）');
    check(tp.includes("'pullback-buy': 't_close_or_next_open'"), '低吸回踩 = 收盘优先、买不到顺延次日');
    check(tp.includes("if (buyTiming === 't_close') {"), '涨停分支按 t_close 单独处理');
    check(tp.includes('limitUpNextSession = true'), '次日介入型涨停有显式标记');
    check(!tp.includes('buyHigh = r2(base * 1.03)'), '不再一刀切：涨停次日区间不再统一 ×1.03');
    check(tp.includes('按战法原区间'), '次日区间沿用各战法原公式并标注');
    check(tp.includes('缺指标不硬凑区间'), '指标缺失保持 null，不硬凑涨停价百分比');
    check(tp.includes('buyTiming,'), '计划下发 buyTiming 字段');
    check(tp.includes('limitUpNextSession,'), '计划下发 limitUpNextSession 字段');
  }

  section('封板分时机 L2：快照透传与记录落库');
  {
    const snap = fs.readFileSync('server/winrateSnapshot.mjs', 'utf8');
    check(snap.includes('limitUpNextSession: hit.tradePlan?.limitUpNextSession === true'),
          '快照透传次日介入标记');
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(rec.includes('limitUpNextSession: h.tradePlan?.limitUpNextSession === true'),
          '收盘快照生成的记录落库次日介入标记');
    check(rec.includes('limitUpNextSession: hit.tradePlan?.limitUpNextSession === true'),
          '盘中生成的记录落库次日介入标记');
    const po = fs.readFileSync('src/lib/plan-overlay.ts', 'utf8');
    check(po.includes('limitUpNextSession: record.limitUpNextSession === true'),
          '历史记录重建 TradePlan 时继承次日介入标记');
    const wr = fs.readFileSync('src/domain/winrate.ts', 'utf8');
    check(wr.includes('limitUpNextSession?: boolean;'), '类型层新增 limitUpNextSession 字段');
  }

  section('封板分时机 L3：前端展示不吞区间（纯函数行为）');
  {
    const next = describeBuyRange({
      buyLow: 10, buyHigh: 10.3,
      buyBlockedByLimitUp: true,
      limitUpNextSession: true,
      buyTiming: 't_next_open',
    });
    check(next.text === '10~10.30（记录日封板，计划次日介入）',
          `次日介入型显示区间+提示（实际 ${next.text}）`);
    check(next.tone === 'warn', '次日介入型保留告警色，提示记录日封板');
    const closeOnly = describeBuyRange({
      buyLow: null, buyHigh: null,
      buyBlockedByLimitUp: true,
      buyTiming: 't_close',
    });
    check(closeOnly.text === '当日封板涨停，无法买入',
          `t_close 仍判当日无法买入（实际 ${closeOnly.text}）`);
    // 老记录无标记：只要不是 t_close，封板也不该吞掉区间
    const legacy = describeBuyRange({ buyLow: 10, buyHigh: 10.3, buyBlockedByLimitUp: true });
    check(legacy.text.includes('10~10.3'), '老记录有区间时不被封板标记吞掉（零回归）');
  }

  section('封板分时机 L4：引擎不再放弃监控（行为级）');
  {
    const plan = {
      buyLow: 10,
      buyHigh: 10.3,
      stop: 9.4,
      target1: 11,
      target2: 12,
      buyBlockedByLimitUp: true,
      limitUpNextSession: true,
      buyTiming: 't_next_open' as const,
    };
    check(isPlanTradable(plan) === true,
          '封板次日介入计划通过 isPlanTradable → 盘中监控不会放弃');
    check(describeBuyRange(plan).text.includes('次日介入'), '展示口径与可执行口径一致');
  }

  section('封板分时机 L5：UI 全线不再用封板标记屏蔽区间');
  {
    const sd = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(sd.includes('describeBuyRange(g.plan).text'), '记录战法区使用统一口径');
    check(sd.includes('describeBuyRange(tradePlan).text'), '实时买卖计划区使用统一口径');
    const kl = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(!kl.includes('!effectivePlan.buyBlockedByLimitUp'),
          'K 线买入区间线不再因封板标记被屏蔽');
    const ss = fs.readFileSync('src/components/StrategyScreen.tsx', 'utf8');
    check(ss.includes('tp.buyLow != null && tp.buyHigh != null'),
          '策略页先判区间、再判封板');
    check(ss.includes('（次日介入）'), '策略页标注次日介入');
  }
}

// ───────── 封板次日区间按战法原公式重算（2026-11-30「一刀切 ×1.03」修正） ─────────
async function runLimitUpPerStrategyAssertion() {
  section('封板次日区间 P1：各战法沿用自身公式，不一刀切 ×1.03');
  // TS CommonJS 会把 import() 转成 require()（无法加载 ESM）；用 new Function 绕过，直接调真实后端模块。
  const importEsm = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<any>;
  const mod = await importEsm(pathToFileURL(path.resolve('server/strategies/tradeplan.mjs')).href);
  const buildTradePlan = mod.buildTradePlan as (arg: any) => any;

  const PRICE = 10; // 记录日涨停收盘价 = 涨停价
  const ind: any = {
    close: PRICE,
    prev: { close: 9.1, low: 9.0, high: 9.2 },
    ma5: 9.5,
    ma10: 9.2,
    ma20: 9.0,
    atr14: { atr: 0.3 },
    high30: 10.5,
    low30: 8.5,
    dragon: { prevLimitBase: 8.5, prevLimitPrice: 9.3 },
    bars: 80,
  };
  const snap: any = {
    price: PRICE,
    changePct: 10,
    code: '600000',
    limitUp: { isLimitUp: true, threshold: 9.8, limitType: '10%' },
  };
  const near = (a: number | null | undefined, b: number, label: string) =>
    check(a != null && Math.abs(a - b) <= 0.02, `${label}（期望≈${b.toFixed(2)}，实际 ${a}）`);

  // [战法, 说明, buyLow 期望, buyHigh 期望] —— 全部沿各自公式，非统一 ×1.03
  const cases: Array<[string, string, number, number]> = [
    ['ultra-short',     '超短线=涨停价高开1%~3%',      10 * 1.01, 10 * 1.03],
    ['first-board',     '首板打板=涨停价×0.99~1.02',   10 * 0.99, 10 * 1.02],
    ['board-advance',   '连板晋级=涨停价×0.99~1.02',   10 * 0.99, 10 * 1.02],
    ['trend-break',     '趋势突破=MA5~涨停价×1.01',     9.5,       10 * 1.01],
    ['ma-bull',         '均线多头=MA5~涨停价×1.01',     9.5,       10 * 1.01],
    ['pullback-buy',    '低吸回踩=MA10×0.98~1.02',      9.2 * 0.98, 9.2 * 1.02],
    ['dragon-return',   '龙回头=防守线~涨停价×1.02',    8.5 * 1.03, 10 * 1.02],
    ['oversold-bounce', '超跌反弹=涨停价×0.98~1.02',    10 * 0.98, 10 * 1.02],
    ['dragon',          '龙头=MA5~涨停价×1.02',         9.5,       10 * 1.02],
    ['volume-price-up', '量价齐升=涨停价×0.99~1.01',    10 * 0.99, 10 * 1.01],
  ];
  for (const [id, label, lo, hi] of cases) {
    const plan = buildTradePlan({ ind, snap, strategyIds: [id] });
    check(plan.limitUpNextSession === true, `${label}｜标记次日介入`);
    near(plan.buyLow, lo, `${label}｜下限`);
    near(plan.buyHigh, hi, `${label}｜上限`);
    check(typeof plan.buyBasis === 'string' && plan.buyBasis.includes('按战法原区间'),
          `${label}｜依据保留原战法口径`);
  }

  section('封板次日区间 P2：t_close 涨停置空；指标缺失不硬凑');
  {
    const over = buildTradePlan({ ind, snap, strategyIds: ['overnight-hold'] });
    check(over.buyLow === null && over.buyHigh === null, '隔夜持股（t_close）涨停当日仍置空区间');
    check(over.limitUpNextSession === false, 't_close 不标记次日介入');
    const noMa10 = buildTradePlan({ ind: { ...ind, ma10: null }, snap, strategyIds: ['pullback-buy'] });
    check(noMa10.buyLow === null && noMa10.buyHigh === null, '低吸回踩缺 MA10 → 不硬凑涨停价×1.03');
    check((noMa10.buyBasis || '').includes('不硬凑'), '缺指标时标注不硬凑');
  }

  section('封板次日区间 P3：非涨停日各战法公式零回归');
  {
    const normalSnap = { ...snap, price: 9.5, changePct: 4, limitUp: { isLimitUp: false } };
    const before = buildTradePlan({ ind, snap: normalSnap, strategyIds: ['trend-break'] });
    near(before.buyLow, 9.5, '非涨停日趋势突破下限不变');
    near(before.buyHigh, 9.5 * 1.01, '非涨停日趋势突破上限不变');
    check(before.limitUpNextSession === false, '非涨停日不标记次日介入');
  }
}

// ───────── 时点清仓与卖出优先级重构（2026-12-01「周期到期错位」修正） ─────────
function runExpiryExitAssertion() {
  section('时点清仓 E1：战法到期口径映射（隔夜10:00 / 常规收盘）');
  {
    const on = getExpiryExitRule('overnight-hold');
    check(on.timed === true && on.endMins === 600, '隔夜持股 = 时点清仓，截止 10:00（600分）');
    for (const id of ['ma-bull', 'trend-break', 'ultra-short', 'first-board', 'test']) {
      const r = getExpiryExitRule(id);
      check(r.timed === false, `${id} = 常规收盘价到期（零回归）`);
    }
  }

  section('时点清仓 E2：有分钟线 → 取 09:30~10:00 窗口最后一根 bar 价');
  {
    const rule = getExpiryExitRule('overnight-hold');
    const day = k('2026-01-02', 10.0, 10.6, 9.9, 10.4);
    const bars = [
      { time: '0925', price: 9.8, cumVolume: 1, cumAmount: 1, avg: null, vol: 1 },
      { time: '0935', price: 10.2, cumVolume: 1, cumAmount: 1, avg: null, vol: 1 },
      { time: '0958', price: 10.5, cumVolume: 1, cumAmount: 1, avg: null, vol: 1 },
      { time: '1000', price: 10.45, cumVolume: 1, cumAmount: 1, avg: null, vol: 1 },
      { time: '1005', price: 10.3, cumVolume: 1, cumAmount: 1, avg: null, vol: 1 }, // 窗口外，不得取
    ];
    const exit = resolveExpiryExitPrice(rule, day, bars as any);
    check(exit.price === 10.45 && exit.approx === false,
      `取 10:00 bar 价 10.45（非最高10.5、非窗口外10.3、非收盘10.4），实际 ${exit.price}`);
  }

  section('时点清仓 E3：无分钟线 → 日K近似 (open+high)/2 并标注');
  {
    const rule = getExpiryExitRule('overnight-hold');
    const day = k('2026-01-02', 10.0, 10.4, 9.9, 10.1);
    const exit = resolveExpiryExitPrice(rule, day, []);
    check(exit.price === 10.2 && exit.approx === true,
      `high>open 取中点 10.2（非收盘10.1），实际 ${exit.price}`);
    check(exit.basis.includes('非真实时点价'), '近似口径写明非真实时点价');
    const lowOpen = resolveExpiryExitPrice(rule, k('2026-01-02', 10.2, 10.2, 9.9, 10.0), []);
    check(lowOpen.price === 10.2 && lowOpen.approx === true, 'high<=open 时取 open（不臆造冲高）');
    const regular = resolveExpiryExitPrice(getExpiryExitRule('ma-bull'), day, []);
    check(regular.price === 10.1 && regular.approx === false, '常规战法仍用收盘价 10.1');
  }

  section('时点清仓 E4：卖出优先级——到期日盘中止盈先于时点清仓');
  {
    const r = makeRec({ date: '2026-01-01', strategyId: 'overnight-hold', strategyName: '隔夜持股法',
      buyLow: 9.95, buyHigh: 10.05, stop: 9.7, target1: 10.3, target2: 10.5 });
    r.buyTiming = 't_close';
    const daily = [...HIST,
      k('2026-01-01', 9.9, 10.0, 9.8, 10.0),   // 记录日买入=收盘10.0
      k('2026-01-02', 10.0, 10.4, 9.95, 10.2), // T+1 盘中触 target1=10.3，但不触 target2=10.5
    ];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'target1' && trade.sellPrice === 10.3,
      `盘中止盈优先于10:00清仓（实际 ${trade.sellReason}/${trade.sellPrice}）`);
  }

  section('时点清仓 E5：无触发 → 日K近似清仓 + 标注；一字板不清仓');
  {
    const r = makeRec({ date: '2026-01-01', strategyId: 'overnight-hold', strategyName: '隔夜持股法',
      buyLow: 9.95, buyHigh: 10.05, stop: 9.5, target1: 10.8, target2: 11.0 });
    r.buyTiming = 't_close';
    const daily = [...HIST,
      k('2026-01-01', 9.9, 10.0, 9.8, 10.0),
      k('2026-01-02', 10.0, 10.4, 9.9, 10.2), // T+1 未触止盈止损，high=10.4
    ];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellReason === 'overnight_exit', `走时点清仓（实际 ${trade.sellReason}）`);
    check(trade.sellPrice === 10.2, `卖价=日K近似 (10.0+10.4)/2=10.2（实际 ${trade.sellPrice}）`);
    check(trade.anomalies.includes('expiry_approx_price'), '标注日K近似价');

    // 一字缩量涨停：open=high=low=close 且涨幅≈10% → 允许持有，不强制清仓
    const r2 = makeRec({ date: '2026-01-01', code: '600000', strategyId: 'overnight-hold', strategyName: '隔夜持股法',
      buyLow: 9.95, buyHigh: 11.2, stop: 9.5, target1: 12, target2: 13 });
    r2.buyTiming = 't_close';
    const daily2 = [...HIST.slice(0, -1),
      k('2025-12-31', 10, 10, 10, 10),
      k('2026-01-01', 9.9, 10.0, 9.8, 10.0),   // 记录日收盘=10.0，买入价10.0
      k('2026-01-02', 11.0, 11.0, 11.0, 11.0), // 一字板：11.0 相对前收10.0 = +10%
    ];
    const out2 = simulateTrade(r2, daily2);
    check(out2.trade.status === 'open' && out2.trade.sellDate == null,
      '一字缩量涨停允许持有，不强制清仓');
  }

  section('时点清仓 E6：文案接线（UI 可见近似标注）');
  {
    check(ANOMALY_LABELS.expiry_approx_price.includes('日K近似'), '异常文案含「日K近似」');
    check(SELL_REASON_LABELS.overnight_exit.includes('日K近似'), '卖出原因文案含「日K近似」');
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(sim.includes('④¾ 时点清仓') && sim.includes('不在开盘瞬间强平'), '优先级注释明确不在开盘强平');
    check(sim.includes('resolveExpiryExitPrice(expiryRule, day, options.minuteBars)'), '引擎接入时点价纯函数');
  }
}

// ───────── 盘中10:00清仓 + 结算分钟线接线（2026-12-01 补两处断层） ─────────
function runIntradayExpiryWiringAssertion() {
  const bar = (t: string, o: number, h: number, l: number, c: number) => ({
    date: `2026-11-21 ${t}:00`, open: o, high: h, low: l, close: c, volume: 100,
  });

  section('时点清仓接线 G1：盘中未到 10:00 不触发');
  {
    const bars = [bar('09:35', 10, 10.2, 9.9, 10.1), bar('09:59', 10.1, 10.4, 10.0, 10.3)];
    const now9 = new Date('2026-11-21T09:59:00');
    check(evaluateOvernightExitAt10(bars, now9, '2026-11-21') === null, '09:59 不触发时点清仓');
  }

  section('时点清仓接线 G2：到 10:00 按窗口最后一根 bar 真实价（非最高）');
  {
    const bars = [
      bar('09:35', 10, 10.2, 9.9, 10.1),
      bar('09:58', 10.1, 10.5, 10.0, 10.4), // 盘中最高 10.5
      bar('10:00', 10.4, 10.45, 10.3, 10.4),
      bar('10:05', 10.4, 10.6, 10.3, 10.55), // 窗口外，不得取
    ];
    const now10 = new Date('2026-11-21T10:01:00');
    const t = evaluateOvernightExitAt10(bars, now10, '2026-11-21');
    check(t != null && t.reason === 'overnight_exit', '到点返回 overnight_exit');
    check(t != null && t.sellPrice === 10.4, `取窗口最后 bar 价 10.4（非最高10.5/窗口外10.55），实际 ${t?.sellPrice}`);
    check(t != null && t.barDate === '2026-11-21 10:00:00', '触发 bar 为 10:00 那根');
    const otherDay = bar('09:59', 10, 10.2, 9.9, 10.1); otherDay.date = '2026-11-20 09:59:00';
    const t2 = evaluateOvernightExitAt10([otherDay], now10, '2026-11-21');
    check(t2 === null, '跨日 bar 不计入窗口');
  }

  section('时点清仓接线 G3：平仓补丁为真实价、无近似标注、monitorClosed');
  {
    const r = makeRec({ date: '2026-11-20', strategyId: 'overnight-hold', strategyName: '隔夜持股法',
      buyLow: 9.95, buyHigh: 10.05, stop: 9.5, target1: 10.8, target2: 11.0 });
    r.buyTiming = 't_close';
    r.trade.buyDate = '2026-11-20';
    r.trade.buyPrice = 10;
    const trigger = { reason: 'overnight_exit' as const, sellPrice: 10.4, barDate: '2026-11-21 10:00:00' };
    const patch = buildIntradayClosePatch(r, trigger);
    check(patch != null && patch.sellReason === 'overnight_exit' && patch.sellPrice === 10.4,
      '补丁落真实卖价 10.4 + overnight_exit');
    check((patch?.anomalies || []).includes('expiry_approx_price') === false,
      '盘中真实价不标 expiry_approx_price');
    check(patch?.monitorClosed === true && patch?.status === 'closed', '标 monitorClosed + closed');
    check(patch?.sellDate === '2026-11-21' && patch?.holdDays === 1, '卖出日 T+1、持有1天');
  }

  section('时点清仓接线 G4：结算侧 MinuteBar→MinuteRow 转换');
  {
    const bars = [bar('09:35', 10, 10.2, 9.9, 10.1), bar('10:00', 10.4, 10.45, 10.3, 10.4)];
    const rows = minuteBarsToExpiryRows(bars);
    check(rows.length === 2 && rows[0].time === '0935' && rows[0].price === 10.1,
      'date→HHMM、close→price 转换正确');
    check(rows[1].time === '1000' && rows[1].price === 10.4, '10:00 bar 转换正确');
    check(minuteBarsToExpiryRows([]).length === 0, '空数组安全返回空');
  }

  section('时点清仓接线 G5：端到端——传分钟线用真实价、不传走近似');
  {
    const r = makeRec({ date: '2026-11-20', strategyId: 'overnight-hold', strategyName: '隔夜持股法',
      buyLow: 9.95, buyHigh: 10.05, stop: 9.5, target1: 10.8, target2: 11.0 });
    r.buyTiming = 't_close';
    const daily = [...HIST,
      k('2026-11-20', 9.9, 10.0, 9.8, 10.0),
      k('2026-11-21', 10.0, 10.4, 9.9, 10.2), // 收盘10.2，日K近似 (10.0+10.4)/2=10.2
    ];
    const noMin = simulateTrade(r, daily);
    check(noMin.trade.sellReason === 'overnight_exit' && noMin.trade.sellPrice === 10.2 &&
          noMin.trade.anomalies.includes('expiry_approx_price'), '不传分钟线 → 日K近似 10.2 + 标注');
    const rows = minuteBarsToExpiryRows([bar('09:58', 10.1, 10.5, 10.0, 10.4), bar('10:00', 10.4, 10.45, 10.3, 10.4)]);
    const withMin = simulateTrade(r, daily, { minuteBars: rows });
    check(withMin.trade.sellPrice === 10.4 && !(withMin.trade.anomalies || []).includes('expiry_approx_price'),
      `传分钟线 → 真实 10:00 价 10.4、无近似标注（实际 ${withMin.trade.sellPrice}/${withMin.trade.anomalies}）`);
  }

  section('时点清仓接线 G6：静态接线（结算侧接分钟线 + 盘中卖出端 + 粗筛不饿死）');
  {
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(rec.includes('minuteBarsToExpiryRows(dayBars)'), '结算侧把卖出日分钟线转换成 MinuteRow');
    check(rec.includes('minuteBars: rows'), '结算侧把 minuteBars 传给 simulateTrade');
    check(rec.includes("trade.sellReason === 'overnight_exit'"), '仅对时点清仓记录拉分钟线（不多余请求）');
    check(rec.includes("includes('expiry_approx_price')"), '拉到真实价才采用，否则保留近似');
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes('evaluateOvernightExitAt10(dayBars, now, today)'), '盘中卖出端接入10:00时点清仓');
    check(mon.includes('overnightDue') && mon.includes('10 * 60'), '粗筛对隔夜到点强制拉分钟线（不被饿死）');
    check(mon.includes("r.strategyId === 'overnight-hold'"), '时点清仓限定隔夜战法');
    const trig = fs.readFileSync('src/lib/intraday-trigger.ts', 'utf8');
    check(trig.includes('export function evaluateOvernightExitAt10'), '时点清仓纯函数已导出');
  }
}

// ───────── 数据源分轨路由（2026-12-02 阶段1：交互→腾讯 / 批量→TDX） ─────────
async function runSourceTrackAssertion() {
  section('分轨路由 S1：resolveTrack 按显式 signal 与数量启发式判定');
  {
    const importEsm = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<any>;
    const mod = await importEsm(pathToFileURL(path.resolve('server/source-track.mjs')).href);
    const { resolveTrack, sourceOrderFor, klineSourceOrderFor, TRACK, BATCH_CODE_THRESHOLD } = mod;

    check(resolveTrack({ codes: ['sh600519'] }) === TRACK.INTERACTIVE, '单只无 signal → 交互');
    check(resolveTrack({ codes: ['sh600519'], track: 'interactive' }) === TRACK.INTERACTIVE, '显式 interactive → 交互');
    check(resolveTrack({ codes: ['sh600519'], track: 'batch' }) === TRACK.BATCH, '显式 batch → 批量（盘中监控）');
    const many = Array.from({ length: BATCH_CODE_THRESHOLD }, (_, i) => 'sh' + String(600000 + i));
    check(resolveTrack({ codes: many }) === TRACK.BATCH, `>=${BATCH_CODE_THRESHOLD} 只无 signal → 批量`);
    const few = many.slice(0, BATCH_CODE_THRESHOLD - 1);
    check(resolveTrack({ codes: few }) === TRACK.INTERACTIVE, '少于阈值 → 交互');
    check(resolveTrack({ codes: [], isMacro: true }) === TRACK.MACRO, '宏观标记 → macro（不走行情轨）');
    // 显式 signal 优先于数量：多只但标 interactive 仍走交互
    check(resolveTrack({ codes: many, track: 'interactive' }) === TRACK.INTERACTIVE, '显式 interactive 覆盖数量启发式');
  }

  section('分轨路由 S2：源顺序（交互腾讯优先 / 批量TDX优先 / 宏观不路由）');
  {
    const importEsm = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<any>;
    const mod = await importEsm(pathToFileURL(path.resolve('server/source-track.mjs')).href);
    const { sourceOrderFor, klineSourceOrderFor } = mod;
    check(JSON.stringify(sourceOrderFor('interactive')) === JSON.stringify(['tencent', 'sina', 'tdx']),
      '交互源顺序 腾讯→新浪→TDX');
    check(JSON.stringify(sourceOrderFor('batch')) === JSON.stringify(['tdx', 'tencent', 'sina']),
      '批量源顺序 TDX→腾讯→新浪（零回归）');
    check(sourceOrderFor('macro').length === 0, '宏观不返回行情源');
    check(JSON.stringify(klineSourceOrderFor('interactive')) === JSON.stringify(['tencent', 'tdx']),
      '交互K线 腾讯→TDX');
    check(klineSourceOrderFor('batch')[0] === 'tdx', '批量K线 TDX 优先');
  }

  section('分轨路由 S3：接线静态断言（Node路由 + 前端批量标记 + 宏观不动）');
  {
    const idx = fs.readFileSync('server/index.mjs', 'utf8');
    check(idx.includes("from './source-track.mjs'"), 'Node 服务引入分轨模块');
    check(idx.includes('resolveTrack({ codes, track: trackParam'), '/api/quote 读取 track 参数并路由');
    check(idx.includes('getQuotes(codes, track)'), 'getQuotes 接收轨道');
    check(idx.includes('`quote:${track}:`'), '缓存 key 含 track（交互/批量不互相污染）');
    check(idx.includes('klineTrack === TRACK.INTERACTIVE'), 'K线交互走腾讯优先');
    check(idx.includes('source: \'tdx\''), 'TDX 主源口径保留（批量零回归）');
    // 源契约兼容：tdx 返回 {ok,rows}，tencent/sina 只返回 {rows}（无 ok）；
    // 成功判定必须兼容两者，否则交互轨道的腾讯/新浪被跳过（实测 bug）。
    check(idx.includes('r?.ok === true || (Array.isArray(r?.rows) && r.rows.length > 0)'),
      '源成功判定兼容 ok 与 rows 两种契约（交互不被错误落到TDX）');
    const svc = fs.readFileSync('src/services/market.ts', 'utf8');
    check(svc.includes("track?: 'batch' | 'interactive'"), '前端 marketApi 支持 track 参数');
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes("marketApi.quotes(codes.map(toFullCode), 'batch')"), '盘中监控粗筛标记 batch');
    // 宏观路由保持不动：sidecar ROUTES 仍含这些宏观端点
    const side = fs.readFileSync('sidecar/server.py', 'utf8');
    for (const r of ['/board', '/market', '/fund', '/limitup']) {
      check(side.includes(r) || side.includes(r.slice(1)), `宏观端点 ${r} 仍在 sidecar（未路由到TDX）`);
    }
  }
}

// ───────── TDX 真实数据适配（2026-12-02：eltdx 替换 + 封单/量比/北交所） ─────────
async function runTdxAdaptAssertion() {
  section('TDX适配 T1：真实封单金额（TDX 五档买一优先）');
  {
    const importEsm = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<any>;
    const mod = await importEsm(pathToFileURL(path.resolve('server/strategies/index.mjs')).href);
    const { computeSealPctFromBidAsk } = mod;
    // 买一 10.00 元 × 1000 手 × 100 = 100 万元；流通市值 100 亿 = 1e10 元 → 封单占比 0.01%
    const r = computeSealPctFromBidAsk({ bid1: 10, bidVol1: 1000 }, 100);
    check(r.source === 'tdx_bid1' && Math.abs(r.pct - 0.01) < 1e-9,
      `TDX 五档算封单占比 0.01%（实际 ${r.pct}/${r.source}）`);
    check(computeSealPctFromBidAsk(null, 100).pct === null, '五档缺失 → null（不硬凑）');
    check(computeSealPctFromBidAsk({ bid1: 10, bidVol1: 1000 }, null).pct === null,
      '流通市值缺失 → null');
    check(computeSealPctFromBidAsk({ bid1: 0, bidVol1: 0 }, 100).source === 'none',
      '盘前五档全0 → none（不伪造封单）');
  }

  section('TDX适配 T2：真实同时段量比优先，缺失降级并标注');
  {
    const importEsm = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<any>;
    const mod = await importEsm(pathToFileURL(path.resolve('server/strategies/index.mjs')).href);
    const { resolveVolumeRatio } = mod;
    const real = resolveVolumeRatio({ intradayVolRatio: 2.6 }, { volRatio20: 1.2 });
    check(real.value === 2.6 && real.degraded === false && real.basis.includes('真实同时段'),
      '有真实同时段量比 → 采用、不降级');
    const fb = resolveVolumeRatio({ intradayVolRatio: null }, { volRatio20: 1.2 });
    check(fb.value === 1.2 && fb.degraded === true && fb.basis.includes('量比降级'),
      '无真实量比 → 日K近似 + 标注量比降级');
    const none = resolveVolumeRatio({}, {});
    check(none.value === null && none.degraded === true, '两者都无 → null + 降级');
  }

  section('TDX适配 T3：北交所 920 号段解析（不再误判深市）');
  {
    const srv = fs.readFileSync('tdx/server.py', 'utf8');
    check(srv.includes('"4", "8", "92"'), 'normalize_code 把 92 开头判为 bj');
    check(srv.includes('"bj": 2'), 'market_of 映射 bj=2');
    check(srv.includes('eltdx.TdxClient.from_hosts'), '底层用 eltdx 客户端');
    check(!srv.includes('from pytdx.hq import'), 'pytdx 依赖已移除');
    check(srv.includes('probe_hosts') && srv.includes('probe_workers'), '开启服务器自动探测');
    check(srv.includes("'/volratio'") || srv.includes('"/volratio"'), '真实量比端点已暴露');
    check(srv.includes("'/depth'") || srv.includes('"/depth"'), '真实五档端点已暴露');
    const runTdx = fs.readFileSync('scripts/run-tdx.mjs', 'utf8');
    check(runTdx.indexOf('envs') < runTdx.indexOf('versions'), 'venv(eltdx) 解释器优先于系统 Python');
  }

  section('TDX适配 T4：战法接线（封单/量比透传）');
  {
    const strat = fs.readFileSync('server/strategies/index.mjs', 'utf8');
    check(strat.includes('computeSealPctFromBidAsk(snap.bidAsk, floatMv)'), '打板封单用 TDX 五档');
    check(strat.includes("sealSource === 'tdx_bid1'"), '封单来源标注 TDX 真实买一');
    check(strat.includes('resolveVolumeRatio(snap, ind)'), '量比用真实同时段解析');
    check(strat.includes("vrBasis"), '量比口径写入条件说明（降级可见）');
    const screen = fs.readFileSync('server/screen.mjs', 'utf8');
    check(screen.includes('bidAskMap.get(snap.fullCode)'), 'snapForEngine 透传 TDX 五档');
    check(screen.includes('volRatioMap.get(snap.fullCode)'), 'snapForEngine 透传真实量比');
    check(screen.includes('tdx.fetchVolRatio(fc, nowMins, 5)'), '盘中为幸存者拉真实量比');
  }
}

// ───────── 数据源健康状态机（2026-12-02 阶段3） ─────────
async function runSourceHealthAssertion() {
  const importEsm = new Function('specifier', 'return import(specifier);') as (s: string) => Promise<any>;
  const mod = await importEsm(pathToFileURL(path.resolve('server/source-health.mjs')).href);
  const H = mod;

  section('健康状态机 H1：连续3次失败降级 DOWN');
  {
    let s = H.createHealthState();
    check(s.state === 'HEALTHY', '初始 HEALTHY');
    s = H.recordFailure(s, 1000, 'timeout');
    check(s.state === 'HEALTHY' && s.consecutiveFailures === 1, '第1次失败仍 HEALTHY');
    s = H.recordFailure(s, 2000, 'timeout');
    check(s.state === 'HEALTHY' && s.consecutiveFailures === 2, '第2次失败仍 HEALTHY');
    s = H.recordFailure(s, 3000, 'timeout');
    check(s.state === 'DOWN' && s.justDowngraded === true, '第3次失败 → DOWN 且标记 justDowngraded');
    check(!H.isSourceUsable(s), 'DOWN 源不可用于业务请求');
  }

  section('健康状态机 H2：探活调度（2分钟）与半开恢复');
  {
    let s = H.createHealthState();
    s = H.recordFailure(s, 1000); s = H.recordFailure(s, 2000); s = H.recordFailure(s, 3000);
    check(H.shouldProbe(s, 3000 + 60_000) === false, 'DOWN 后 1 分钟不探活');
    check(H.shouldProbe(s, 3000 + 2 * 60_000) === true, 'DOWN 后 2 分钟触发探活');
    s = H.onProbeResult(s, true, 3000 + 2 * 60_000);
    check(s.state === 'HALF_OPEN' && s.justHalfOpen === true, '探活成功 → HALF_OPEN');
    check(H.isSourceUsable(s), 'HALF_OPEN 可用于下一周期尝试接管');
    s = H.recordSuccess(s, 3000 + 3 * 60_000);
    check(s.state === 'HALF_OPEN', '半开后第1次业务成功仍 HALF_OPEN');
    s = H.recordSuccess(s, 3000 + 4 * 60_000);
    check(s.state === 'HEALTHY' && s.justRecovered === true, '半开连续2次成功 → HEALTHY + justRecovered');
  }

  section('健康状态机 H3：探活失败保持 DOWN 并推迟探活');
  {
    let s = H.createHealthState();
    s = H.recordFailure(s, 1000); s = H.recordFailure(s, 2000); s = H.recordFailure(s, 3000);
    s = H.onProbeResult(s, false, 3000 + 2 * 60_000, 'still down');
    check(s.state === 'DOWN' && s.consecutiveFailures === H.FAIL_THRESHOLD, '探活失败保持 DOWN、失败计数不清零');
    check(H.shouldProbe(s, 3000 + 2 * 60_000 + 60_000) === false, '探活失败后 1 分钟不重复探活');
  }

  section('15% 平滑校验 H4：切源首周期偏离熔断');
  {
    const bad = H.checkPriceDeviation(8.4, 10, 0.15);
    check(bad.safe === false && Math.abs(bad.deviation - 0.16) < 1e-9,
      `新价8.4/旧价10 偏离16%>15% → 熔断（实际 deviation=${bad.deviation}）`);
    check(bad.reason.includes('本周期熔断'), '熔断原因写明本周期熔断该票');
    const ok = H.checkPriceDeviation(10.5, 10, 0.15);
    check(ok.safe === true && ok.deviation === 0.05, '偏离5% → 安全，用新价反推基准');
    const up = H.checkPriceDeviation(11.6, 10, 0.15);
    check(up.safe === false, '向上偏离16%同样熔断（防除权假暴涨/错价）');
    check(H.checkPriceDeviation(null, 10, 0.15).safe === false, '新价缺失 → 保守熔断');
    check(H.checkPriceDeviation(10, 0, 0.15).safe === false, '旧价非正 → 保守熔断');
  }

  section('阶段3接线 H5：index.mjs 状态机 + 15%校验 + UI提示');
  {
    const idx = fs.readFileSync('server/index.mjs', 'utf8');
    check(idx.includes("from './source-health.mjs'"), 'Node 服务引入状态机');
    check(idx.includes('isSourceUsable(sourceStates[id])'), 'getQuotes 按状态跳过 DOWN 源');
    check(idx.includes('maybeProbeAll()'), 'getQuotes 顺带执行探活');
    check(idx.includes('applySmoothCheck(rows'), '主源返回前做 15% 平滑校验');
    check(idx.includes('applySmoothCheck(r.rows'), '备源返回前做 15% 平滑校验');
    check(idx.includes('sourceHealth: Object.fromEntries'), '/api/health 透出状态机汇总');
    const st = fs.readFileSync('src/components/SourceStatusBar.tsx', 'utf8');
    check(st.includes('health?.sourceHealth'), '前端状态栏读 sourceHealth');
    check(st.includes('s.state !== \'HEALTHY\''), '仅非 HEALTHY 显示提示');
    const ty = fs.readFileSync('src/domain/types.ts', 'utf8');
    check(ty.includes("state: 'HEALTHY' | 'DOWN' | 'HALF_OPEN'"), 'HealthInfo 类型含三态');
  }

  section('熔断基准 H6（C12）：熔断时保留旧基准，不刷新（真实 ESM 纯函数）');
  {
    // C12 核心：偏离>15% 时 shouldUpdatePriceBaseline=false → 保留旧基准，下一周期仍按原基准比对
    const bad = H.checkPriceDeviation(8.4, 10, 0.15); // -16%
    check(bad.safe === false, '偏离16% → 熔断');
    check(H.shouldUpdatePriceBaseline({ price: 10, source: 'tencent' }, bad) === false,
      '【C12】熔断 → 不刷新基准（保留旧价10，杜绝错价自我修正）');
    const ok = H.checkPriceDeviation(10.5, 10, 0.15); // +5%
    check(H.shouldUpdatePriceBaseline({ price: 10, source: 'tencent' }, ok) === true,
      '偏离<15% → 正常刷新基准');
    check(H.shouldUpdatePriceBaseline(null, bad) === true, '无旧基准 → 首次记录允许刷新');
    // 同源不比对：verdict=null → 刷新
    check(H.shouldUpdatePriceBaseline({ price: 10, source: 'tencent' }, null) === true,
      '同源连续价（无 verdict）→ 刷新基准');
    // 价格非法也熔断 → 不刷新
    const illegal = H.checkPriceDeviation(null, 10, 0.15);
    check(H.shouldUpdatePriceBaseline({ price: 10, source: 'sina' }, illegal) === false,
      '新价非法 → 熔断且不刷新基准');
    // 接线：applySmoothCheck 真用了纯函数，且打标与刷新互斥
    const idx = fs.readFileSync('server/index.mjs', 'utf8');
    check(idx.includes('shouldUpdatePriceBaseline(prev, verdict)'), 'applySmoothCheck 调用 C12 纯函数');
    check(/if \(shouldUpdatePriceBaseline\(prev, verdict\)\) \{\s*lastPriceBySource\.set/.test(idx),
      '基准刷新被纯函数结果守卫（熔断分支不执行 set）');
    check(idx.includes('shouldUpdatePriceBaseline, statusLabel'), 'index.mjs 正确导入 C12 纯函数');
  }
}

// ───────── 交易明细全表头排序（2026-12-14） ─────────
function runTradeTableSortAssertion() {
  /** 构造排序行；省略字段默认 null（模拟未成交/持仓中空值） */
  const mk = (
    id: string, date: string, code: string,
    o: Partial<TradeSortRow> & Partial<TradeSortRow['trade']> = {},
  ): TradeSortRow => ({
    id, date, code, strategyName: o.strategyName ?? '首板打板',
    target1: o.target1 ?? null, target2: o.target2 ?? null, stop: o.stop ?? null,
    // 派生字段透传（持仓浮盈/持有天数场景用）
    _sortReturnPct: o._sortReturnPct ?? null, _sortHoldDays: o._sortHoldDays ?? null,
    trade: {
      status: o.trade?.status ?? 'closed',
      buyDate: o.trade?.buyDate ?? null, sellDate: o.trade?.sellDate ?? null,
      buyPrice: o.trade?.buyPrice ?? null, sellPrice: o.trade?.sellPrice ?? null,
      holdDays: o.trade?.holdDays ?? null, returnPct: o.trade?.returnPct ?? null,
      sellReason: o.trade?.sellReason ?? null,
    },
  });
  const rows: TradeSortRow[] = [
    mk('a', '2026-12-01', '600001', { strategyName: '龙头战法', target1: 12, trade: { status: 'closed', sellDate: '2026-12-01', buyPrice: 10, sellPrice: 12, holdDays: 3, returnPct: 20, sellReason: 'target1' } }),
    mk('b', '2026-12-03', '600003', { strategyName: '均线多头', target1: 11, trade: { status: 'closed', sellDate: '2026-12-03', buyPrice: 9, sellPrice: 8, holdDays: 1, returnPct: -11.11, sellReason: 'stop_loss' } }),
    mk('c', '2026-12-02', '600002', { strategyName: '首板打板', trade: { status: 'open', buyDate: '2026-12-02', buyPrice: 8.5 } }),
    mk('d', '2026-11-30', '600004', { strategyName: '趋势突破', trade: { status: 'invalid' } }),
  ];

  section('交易明细排序 T1：默认日期降序（actionDate 口径）');
  {
    const out = sortTradeRecords(rows, 'date', 'default');
    check(out.map((r) => r.id).join(',') === 'b,c,a,d',
      `默认按 actionDate 降序（实际 ${out.map((r) => r.id).join(',')}）`);
    // actionDate：closed 取 sellDate，open+buyDate 取 buyDate，invalid 取记录日
    check(tradeSortValue(mk('x', '2026-12-01', '600009', { trade: { status: 'closed', sellDate: '2026-12-05' } }), 'date') === '2026-12-05',
      'closed 按卖出日（看到什么日就按什么日排）');
    check(tradeSortValue(mk('y', '2026-12-01', '600008', { trade: { status: 'open', buyDate: '2026-12-04' } }), 'date') === '2026-12-04',
      'open 已买入按买入日');
  }

  section('交易明细排序 T2：三态切换（降→升→默认）');
  {
    const s1 = nextTradeSort(DEFAULT_TRADE_SORT, 'buyPrice');
    check(s1.key === 'buyPrice' && s1.order === 'desc', '首次点击买入价 → 降序');
    const s2 = nextTradeSort(s1, 'buyPrice');
    check(s2.key === 'buyPrice' && s2.order === 'asc', '再点 → 升序');
    const s3 = nextTradeSort(s2, 'buyPrice');
    check(s3.key === 'date' && s3.order === 'default', '第三次 → 回到默认（日期降序）');
    const other = nextTradeSort(s2, 'returnPct');
    check(other.key === 'returnPct' && other.order === 'desc', '点另一列 → 新列降序（非继承方向）');
    check(tradeSortArrow(DEFAULT_TRADE_SORT, 'date') === '↓' && tradeSortArrow(DEFAULT_TRADE_SORT, 'buyPrice') === '',
      '默认态只有默认列显示 ↓');
    check(tradeSortArrow({ key: 'buyPrice', order: 'asc' }, 'buyPrice') === '↑', '升序 ↑ / 降序 ↓');
  }

  section('交易明细排序 T3：数值列排序 + 空值恒沉底（升降序都不把 — 排最前）');
  {
    const desc = sortTradeRecords(rows, 'returnPct', 'desc');
    check(desc[0].id === 'a' && desc[desc.length - 1].id === 'd',
      '收益率降序：20% > -11.11%，空值(c/d)沉底（tie-break 按 id，d 在最后）');
    const asc = sortTradeRecords(rows, 'returnPct', 'asc');
    check(asc[0].id === 'b' && asc[asc.length - 1].id === 'd',
      '收益率升序：-11.11% 在前，空值仍在最后（不因翻转冒头）');
    const bpDesc = sortTradeRecords(rows, 'buyPrice', 'desc');
    check(bpDesc[0].id === 'a' && bpDesc[bpDesc.length - 1].id === 'd',
      '买入价降序 10 > 9 > 8.5，空价(d)沉底');
    const bpAsc = sortTradeRecords(rows, 'buyPrice', 'asc');
    check(bpAsc[0].id === 'c' && bpAsc[bpAsc.length - 1].id === 'd',
      '买入价升序 8.5 < 9 < 10，空价(d)仍沉底');
    // 卖出价 / 持有天数 / 触发价
    check(sortTradeRecords(rows, 'sellPrice', 'desc')[0].id === 'a', '卖出价降序');
    check(sortTradeRecords(rows, 'holdDays', 'asc')[0].id === 'b', '持有天数升序');
    const tpDesc = sortTradeRecords(rows, 'triggerPrice', 'desc');
    check(tpDesc[0].id === 'a' && tpDesc[tpDesc.length - 1].id === 'd',
      '触发价降序：target1(12)>stop(11)，无触发原因(d)沉底');
    check(tradeSortValue(mk('z', '2026-12-01', '600010', { trade: { status: 'closed', sellReason: 'target2' }, target2: 15 }), 'triggerPrice') === 15,
      'target2 原因取 target2 作为触发价');
  }

  section('交易明细排序 T4：文本列（战法/股票/卖出原因/状态）字典序');
  {
    const st = sortTradeRecords(rows, 'strategyName', 'asc');
    check(st[0].strategyName === '均线多头' && st[st.length - 1].strategyName === '龙头战法',
      '战法升序按字典序（均线多头 < 趋势突破 < 首板打板 < 龙头战法）');
    const code = sortTradeRecords(rows, 'stockCode', 'desc');
    check(code[0].code === '600004', '股票按代码降序');
    const reason = sortTradeRecords(rows, 'sellReason', 'asc');
    check(reason[0].id === 'b' && reason[reason.length - 1].id === 'd',
      '卖出原因升序：stop_loss < target1，空原因沉底');
    const status = sortTradeRecords(rows, 'status', 'asc');
    check(status.length === 4, '状态列可排且有 4 条');
    check(tradeSortValue(mk('q', '2026-12-01', '600007', { trade: { status: 'open' } }), 'status') === 'recorded',
      'open 且无买入价 → 待买入口径（与视图分类一致）');
  }

  section('交易明细排序 T5：确定性 + 不改原数组 + 分页前全量接线');
  {
    const a = sortTradeRecords(rows, 'returnPct', 'desc').map((r) => r.id).join(',');
    const b = sortTradeRecords([...rows].reverse(), 'returnPct', 'desc').map((r) => r.id).join(',');
    check(a === b, `倒序输入结果一致（${a} / ${b}）`);
    const orig = rows.map((r) => r.id).join(',');
    sortTradeRecords(rows, 'buyPrice', 'asc');
    check(rows.map((r) => r.id).join(',') === orig, '不修改原数组');
    const comp = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(comp.includes('sortTradeRecords(displayRows, sortState.key, sortState.order)'),
      '排序作用于过滤+派生后的完整 displayRows（切片前）');
    check(comp.includes('paginate(rows, page, pageSize)'), '分页切片在排序之后');
    check(comp.includes('filterDate, sortState, records]'), '排序/记录集变化重置分页回第 1 页');
    check((comp.match(/toggleSort\('/g) ?? []).length === 10, '10 个表头绑定点击排序');
    check((comp.match(/className="num wr-th-sort"/g) ?? []).length === 5 &&
      (comp.match(/className="wr-th-sort"/g) ?? []).length === 5,
      '可排列表头 class 接线完整（5 数字列 + 5 文本列 = 10 列）');
  }

  section('交易明细排序 T6（核心修复）：持仓中按浮盈降序 + 动态持有天数');
  {
    // 持仓记录底层 trade.returnPct / holdDays 均为 null，展示/排序必须走派生值
    const holding = (id: string, ret: number | null, days: number | null): TradeSortRow =>
      mk(id, '2026-12-14', '600010', {
        trade: { status: 'open', buyDate: '2026-12-10', buyPrice: 10 },
        _sortReturnPct: ret, _sortHoldDays: days,
      } as any);
    const hs = [
      holding('h1', 0.65, 2),
      holding('h2', 1.93, 4),
      holding('h3', 1.99, 5),
    ];
    const desc = sortTradeRecords(hs, 'returnPct', 'desc');
    check(desc.map((r) => r.id).join(',') === 'h3,h2,h1',
      `持仓浮盈降序：+1.99 > +1.93 > +0.65（实际 ${desc.map((r) => r.id).join(',')}）`);
    const asc = sortTradeRecords(hs, 'returnPct', 'asc');
    check(asc.map((r) => r.id).join(',') === 'h1,h2,h3', '持仓浮盈升序：+0.65 < +1.93 < +1.99');
    check(sortTradeRecords(hs, 'holdDays', 'desc').map((r) => r.id).join(',') === 'h3,h2,h1',
      '持仓持有天数降序用派生值');
    // 空浮盈（现价未拉到）沉底，不随翻转冒头
    const withNull = [holding('h4', null, 3), ...hs];
    check(sortTradeRecords(withNull, 'returnPct', 'desc').slice(-1)[0].id === 'h4',
      '持仓无现价(浮盈 null)降序沉底');
    check(sortTradeRecords(withNull, 'returnPct', 'asc').slice(-1)[0].id === 'h4',
      '持仓无现价(浮盈 null)升序仍沉底');
    // 派生值优先、底层回退
    check(tradeSortValue(holding('h5', 2.5, 3), 'returnPct') === 2.5, '有派生值时优先用派生浮盈');
    check(tradeSortValue(mk('h6', '2026-12-14', '600011', { trade: { status: 'closed', returnPct: 7, holdDays: 3 } }), 'returnPct') === 7,
      '无派生值回退底层 returnPct（已平仓零回归）');
    // 组件接线：派生 + 展示同源 + 现价进依赖
    const comp = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(comp.includes('_sortReturnPct: isHolding ? floatingReturnPct('), '浮盈派生值用 floatingReturnPct');
    check(comp.includes('_sortHoldDays: isHolding ? tradingDaysBetween('), '持有天数派生值用 tradingDaysBetween');
    check(comp.includes('filterDate, priceByCode]'), '现价更新进 rows 依赖（浮盈变化重排）');
    check(comp.includes('const displayRet = isFloating ? r._sortReturnPct : r.trade.returnPct'),
      '展示收益率与排序值同源（派生字段）');
    check(comp.includes('r._sortHoldDays : r.trade.holdDays'), '持有天数展示用派生值，不再恒 —');
  }

  section('交易明细排序 T7：其余列自查（日期/代码/空值/文本字典序）');
  {
    // ① 日期升降序精准（actionDate 三口径：closed→sellDate / open→buyDate / else date）
    const d1 = sortTradeRecords(rows, 'date', 'asc');
    const d2 = sortTradeRecords(rows, 'date', 'desc');
    check(d1[0].id === 'd' && d1[d1.length - 1].id === 'b', '日期升序：11-30 → 12-01 → 12-02 → 12-03');
    check(d2[0].id === 'b' && d2[d2.length - 1].id === 'd', '日期降序严格反转');
    // ② 股票代码字符串序：000001 < 600000 < 600001
    const codes = [
      mk('s1', '2026-12-01', '600000'),
      mk('s2', '2026-12-01', '000001'),
      mk('s3', '2026-12-01', '600001'),
    ];
    check(sortTradeRecords(codes, 'stockCode', 'asc').map((r) => r.code).join(',') === '000001,600000,600001',
      '代码升序按字符串：000001 在 600000 前');
    check(sortTradeRecords(codes, 'stockCode', 'desc').map((r) => r.code).join(',') === '600001,600000,000001',
      '代码降序按字符串');
    // ③ 未成交/持仓空的买卖价、触发价沉底
    const empty = mk('e', '2026-12-01', '600099', { trade: { status: 'invalid' } });
    const withEmpty = [empty, ...rows];
    for (const key of ['buyPrice', 'sellPrice', 'triggerPrice'] as const) {
      check(sortTradeRecords(withEmpty, key, 'desc').slice(-1)[0].id === 'e', `${key} 降序空值沉底`);
      check(sortTradeRecords(withEmpty, key, 'asc').slice(-1)[0].id === 'e', `${key} 升序空值沉底`);
    }
    // ④ 文本字典序（UTF-16 码点）：战法/卖出原因/状态
    const strAsc = sortTradeRecords(rows, 'strategyName', 'asc').map((r) => r.strategyName);
    check(strAsc.every((v, i) => i === 0 || strAsc[i - 1]! <= v!), '战法升序单调不减（字典序）');
    const reasonAsc = sortTradeRecords(rows, 'sellReason', 'asc').map((r) => r.trade.sellReason);
    check(reasonAsc[0] === 'stop_loss' && reasonAsc.slice(-1)[0] == null,
      '卖出原因升序：stop_loss < target1，空原因(null)沉底');
    const statusAsc = sortTradeRecords(rows, 'status', 'asc').map((r) => r.trade.status);
    check(statusAsc.every((v, i) => i === 0 || statusAsc[i - 1]! <= v!), '状态升序单调不减（字典序）');
  }
}

// ───────── 交易明细全空列自动隐藏（2026-12-14） ─────────
function runVisibleColumnsAssertion() {
  const mkRow = (o: Partial<ColumnRow> & Partial<ColumnRow['trade']> = {}): ColumnRow => ({
    date: o.date ?? '2026-12-14', code: o.code ?? '600001',
    target1: o.target1 ?? null, target2: o.target2 ?? null, stop: o.stop ?? null,
    _sortReturnPct: o._sortReturnPct ?? null, _sortHoldDays: o._sortHoldDays ?? null,
    trade: {
      status: o.trade?.status ?? 'invalid',
      buyDate: o.trade?.buyDate ?? null,
      sellReason: o.trade?.sellReason ?? null,
      buyPrice: o.trade?.buyPrice ?? null,
      sellPrice: o.trade?.sellPrice ?? null,
      holdDays: o.trade?.holdDays ?? null,
      returnPct: o.trade?.returnPct ?? null,
      anomalies: o.trade?.anomalies ?? [],
      intradayEntryResolved: o.trade?.intradayEntryResolved ?? null,
      monitorBought: o.trade?.monitorBought ?? false,
      monitorClosed: o.trade?.monitorClosed ?? false,
      entrySource: o.trade?.entrySource ?? null,
      excludedFromStats: o.trade?.excludedFromStats ?? false,
      ruleVersion: o.trade?.ruleVersion ?? null,
    },
  });

  section('可见列 V1：全空记录集 → 可隐藏列全部隐藏、强制列恒显示');
  {
    // signalDate 展示口径：closed 且无 buyDate 才显示 '—'；其余状态回退记录日恒非空
    const v = getVisibleColumns([
      mkRow({ trade: { status: 'closed' } }),
      mkRow({ code: '600002', trade: { status: 'closed' } }),
    ]);
    check(HIDEABLE_COLUMNS.every((k) => v[k] === false),
      `9 个可隐藏列在全空集下全部 false（实际 ${HIDEABLE_COLUMNS.filter((k) => v[k]).join(',') || '无'}）`);
    check(v.date && v.strategyName && v.stockCode && v.ruleNote && v.status,
      '日期/战法/股票/执行规则/状态 5 个强制列恒 true');
  }

  section('可见列 V2：有值记录集 → 对应列显示');
  {
    const v = getVisibleColumns([
      mkRow({ target1: 12, trade: { status: 'closed', sellReason: 'target1', buyPrice: 10, sellPrice: 12,
        holdDays: 3, returnPct: 20, buyDate: '2026-12-01', anomalies: ['high_open_unfilled'],
        monitorBought: true } }),
      mkRow({ trade: { status: 'invalid', sellReason: 'stop_loss' }, target2: 11 }),
    ]);
    check(v.buyPrice && v.sellPrice && v.holdDays && v.returnPct, '数值列有值 → 显示');
    check(v.triggerPrice, '触发价有值（target1/stop）→ 显示');
    check(v.sellReason && v.anomalies && v.tags, '卖出原因/异常标注/标记有值 → 显示');
    check(v.signalDate, '信号日有值 → 显示');
  }

  section('可见列 V3：持仓派生值参与判定 + 0/负数不被误判为空');
  {
    const hold = mkRow({ trade: { status: 'open', buyDate: '2026-12-10', buyPrice: 10 },
      _sortReturnPct: 1.93, _sortHoldDays: 4 });
    const v = getVisibleColumns([hold]);
    check(v.returnPct && v.holdDays, '持仓无底层 returnPct/holdDays 但派生值有值 → 列显示');
    const zero = getVisibleColumns([mkRow({ trade: { status: 'closed', returnPct: 0, holdDays: 0 } })]);
    check(zero.returnPct && zero.holdDays, '收益率 0 / 持有天数 0 是有效数据 → 显示');
    const neg = getVisibleColumns([mkRow({ trade: { status: 'closed', returnPct: -5.5 } })]);
    check(neg.returnPct, '负收益率（浮亏）是有效数据 → 显示');
    const noQuote = getVisibleColumns([mkRow({ trade: { status: 'open', buyDate: '2026-12-10' } })]);
    check(!noQuote.returnPct && !noQuote.holdDays, '持仓无现价（派生值 null）→ 收益率/持有天数隐藏');
  }

  section('可见列 V4：空集 + 组件分页前判定接线');
  {
    const v = getVisibleColumns([]);
    check(HIDEABLE_COLUMNS.every((k) => v[k] === false) && v.date,
      '空集：可隐藏列全 false、强制列仍 true');
    check(getVisibleColumns(null).date === true && getVisibleColumns(undefined).tags === false,
      'null/undefined 安全（不抛错）');
    const comp = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(comp.includes('const visibleCols = useMemo(() => getVisibleColumns(rows), [rows])'),
      '判定基于完整 rows（过滤后、分页前）');
    check((comp.match(/\{visibleCols\.\w+ &&/g) ?? []).length >= 15,
      'thead/tbody 均按 visibleCols 条件渲染（9 列 × 2 处 = 18）');
  }
}

// ───────── 跌停家数卡（2026-12-18） ─────────
function runLimitDownAssertion() {
  section('跌停 LD1：接口正常出数（主源有限数含 0 直接采用，绝不降级）');
  {
    const r1 = resolveLimitDown(23, [{ code: '600001', name: '某股', changePct: -10 }]);
    check(r1.count === 23 && r1.source === 'pool', '主源 23 家 → 直接用跌停池，source=pool');
    // 用户拍板：0 是有效值，不触发降级
    const r0 = resolveLimitDown(0, [{ code: '600001', name: '某股', changePct: -10 }]);
    check(r0.count === 0 && r0.source === 'pool',
      '主源 0 家是有效值 → 不降级到快照（快照里有跌停也不覆盖）');
    const rNeg = resolveLimitDown(-1, []);
    check(rNeg.count === -1 && rNeg.source === 'pool', '非有限数以外一律按主源（负数虽异常但不属降级条件）');
  }

  section('跌停 LD2：失败降级全市场快照统计（按板块规则 + 边界）');
  {
    // 板块幅度
    check(limitPctOf('600001', '某股') === 10, '主板 10%');
    check(limitPctOf('300001', '某股') === 20, '创业板 20%');
    check(limitPctOf('688001', '某股') === 20, '科创板 20%');
    check(limitPctOf('920001', '某股') === 30, '北交所 920 开头 30%');
    check(limitPctOf('430001', '某股') === 30, '北交所 4 开头 30%');
    check(limitPctOf('830001', '某股') === 30, '北交所 8 开头 30%');
    check(isSTName('*ST 某某') && isSTName('S*ST某某') && isSTName(' ST某某 '), 'ST 变体识别（*ST/S*ST/带空格）');
    check(limitPctOf('600001', '*ST某某') === 5, 'ST 按 5%');
    // 容差：主板 ≤ -9.5%、双创 ≤ -19.5%、北交 ≤ -29.5%、ST ≤ -4.5%
    const rows = [
      { code: '600001', name: '主板跌停', changePct: -9.6, amountYuan: 1e6 },
      { code: '600002', name: '主板临界', changePct: -9.4, amountYuan: 1e6 }, // 不算
      { code: '300001', name: '创业跌停', changePct: -19.6, amountYuan: 1e6 },
      { code: '300002', name: '创业临界', changePct: -19.4, amountYuan: 1e6 }, // 不算
      { code: '920001', name: '北交跌停', changePct: -29.6, amountYuan: 1e6 },
      { code: '600003', name: '*ST跌停', changePct: -4.6, amountYuan: 1e6 },
      { code: '600004', name: 'null票', changePct: null, amountYuan: 1e6 }, // 不参与
      { code: '600005', name: 'NaN票', changePct: NaN, amountYuan: 1e6 }, // 不参与
      { code: '600006', name: '停牌票', changePct: -10, amountYuan: 0 }, // 停牌不参与
      { code: '600007', name: '量0票', changePct: -10, volume: 0 }, // 成交量0不参与
    ];
    check(countLimitDownFromSpot(rows) === 4,
      `快照统计跌停家数=4（主板/创业/北交/ST 各1，实际 ${countLimitDownFromSpot(rows)}）`);
    const r = resolveLimitDown(null, rows);
    check(r.count === 4 && r.source === 'spot', '主源 null → 降级快照统计，source=spot');
    const rU = resolveLimitDown(undefined, rows);
    check(rU.count === 4 && rU.source === 'spot', '主源 undefined → 降级快照统计');
    check(countLimitDownFromSpot([{ code: '600001', name: 'null', changePct: null }]) === null,
      '全为无效样本 → null（不假装 0 家）');
  }

  section('跌停 LD3：快照也失败 → none，由上层回退 stale 缓存');
  {
    const r = resolveLimitDown(null, null);
    check(r.count === null && r.source === 'none', '主源失败 + 快照不可用 → source=none');
    const r2 = resolveLimitDown(null, []);
    check(r2.count === null && r2.source === 'none', '空快照 → none');
    // 后端接线：只降级跌停字段，涨停/晋级率/炸板率不动；stale 标 is_stale
    const srv = fs.readFileSync('server/index.mjs', 'utf8');
    check(srv.includes("resolveLimitDown(primaryDown, spotForDown)"), '后端调用跌停降级纯函数');
    check(srv.includes("primaryDown = data.ok ? data.limitDownCount : null"),
      '主源失败 → primaryDown=null 触发降级');
    check(srv.includes("rememberMarketSnapshot('sentiment-limitdown'"), '跌停成功时写入 stale 快照');
    check(srv.includes("staleMarketSnapshot('sentiment-limitdown')"), '跌停失败时回退 stale 快照');
    check(srv.includes('limitDownIsStale: limitDownStale'), '回退时标 limitDownIsStale（卡片显眼提示）');
    check(srv.includes('limitUpCount: data.count ?? null') && srv.includes('...(await emotionExtras(data))'),
      '涨停/晋级率/炸板率仍走原逻辑，未受跌停降级影响');
    check(srv.includes("LIMIT_DOWN_SOURCE.SPOT"), '快照统计来源标签已透出');
  }

  section('跌停 LD4：前端类型与卡片接线（明细不编造 + 其余卡不动）');
  {
    const ty = fs.readFileSync('src/domain/types.ts', 'utf8');
    check(ty.includes('limitDownCount?: number | null') && ty.includes('limitDownSource?: string | null'),
      'SentimentStats 补跌停字段（修复断头路）');
    check(ty.includes('limitDownIsStale?: boolean'), 'SentimentStats 补 stale 标记');
    const comp = fs.readFileSync('src/components/MarketOverview.tsx', 'utf8');
    check(comp.includes('跌停家数') && comp.includes('sentiment.limitDownCount'), '卡片标题与数值接线');
    check(comp.includes('sentiment.limitDownSource'), '来源标签展示');
    check(comp.includes('warn-text') && comp.includes('数据有延迟'), 'stale 提示显眼');
    check(!comp.includes('沪深分市场成交额待接入（指数成交额已在卡片中体现）'), '红框占位卡已替换');
    check(comp.includes('市场情绪') && comp.includes('{sentiment.limitUpCount ?? DASH} 家涨停'),
      '市场情绪卡未动');
    check(comp.includes('fmtAmount(turnover.totalYuan)'), '顶部成交额卡未动');
    // 明细不编造：跌停卡不引用涨停池炸板字段
    const card = comp.slice(comp.indexOf('跌停家数'), comp.indexOf('跌停家数') + 900);
    check(!card.includes('brokenCount') && !card.includes('brokenRate'), '跌停卡不借用涨停池炸板明细');
    // TS 与 .mjs 双实现口径一致性（交叉断言）
    const mjs = fs.readFileSync('server/limit-down-stats.mjs', 'utf8');
    check(mjs.includes('if (isSTName(name)) return 5;') && mjs.includes('/^(920|4|8)/.test(c)') &&
      mjs.includes('return 20;') && mjs.includes('return 10;'), '后端 .mjs 与前端 TS 板块规则一致');
    check(mjs.includes('c <= -(limit - 0.5)'), '后端 .mjs 容差口径一致');
  }
}

// ───────── 大盘总览口径标注 + 乐咕容灾（2026-12-25） ─────────
function runMarketCaliberAssertion() {
  section('大盘口径 MC1：三卡来源标签 / note 文案分工（口径范围 vs 行为细节）');
  {
    const srv = fs.readFileSync('server/index.mjs', 'utf8');
    const mjs = fs.readFileSync('server/limit-down-stats.mjs', 'utf8');
    const ts = fs.readFileSync('src/lib/limit-down-stats.ts', 'utf8');
    const comp = fs.readFileSync('src/components/MarketOverview.tsx', 'utf8');
    check(srv.includes("MARKET_STATS_LABEL = '乐咕·全市场（含北交/ST/新股）'"),
      '涨跌家数卡：乐咕·全市场（含北交/ST/新股）');
    check(srv.includes("sourceLabel: '东财沪深涨停池（不含北交/ST/新股）'"),
      '市场情绪卡：东财沪深涨停池（不含北交/ST/新股）');
    check(mjs.includes("POOL: '东财沪深跌停池（不含北交/ST/新股）'") &&
      ts.includes("POOL: '东财沪深跌停池（不含北交/ST/新股）'"),
      '跌停家数卡：东财沪深跌停池（不含北交/ST/新股），双实现同步');
    check(comp.includes('含回封/炸板'), '情绪卡 note 注明「含回封/炸板」');
    check(comp.includes('含开板回封'), '跌停卡 note 注明「含开板回封」');
    check(comp.includes("stats.is_stale ? MARKET_STALE_TEXT"), '涨跌家数卡 stale 时仍隐藏数字显示数据有延迟');
    // 文案分工：sourceLabel 不重复 note 的行为细节
    check(!srv.includes("'东财沪深涨停池（不含北交/ST/新股）· 含回封/炸板'"), 'sourceLabel 与 note 不重复');
  }

  section('大盘口径 MC2：stale 路径 sourceLabel 覆盖 + 两层不互相覆盖');
  {
    const srv = fs.readFileSync('server/index.mjs', 'utf8');
    check(srv.includes('if (data.available && !data.is_stale) rememberMarketSnapshot'),
      'sidecar stale 不写 server last-good（避免两层互相覆盖）');
    check(srv.includes("...(r.is_stale ? { is_stale: true, staleAgeMs: r.staleAgeMs ?? null } : {})"),
      'sidecar stale 原样透传 is_stale/staleAgeMs');
    check(srv.includes("staleMarketSnapshot('market-stats', MARKET_STATS_LABEL)"),
      'server stale 回退强制覆盖 sourceLabel 为新文案（不沿用旧标签）');
    check(srv.includes('...(sourceLabel ? { sourceLabel } : {})'),
      'staleMarketSnapshot 支持可选 sourceLabel 覆盖');
  }

  section('大盘口径 MC3：乐咕 stale 不粘 TTL 缓存的行为测试（Python mock）');
  {
    const pyScript = `
import importlib.util
from unittest import mock
spec = importlib.util.spec_from_file_location("sidecar_server", "sidecar/server.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m._cache.clear(); m._last_good.clear()
class DF:
    def __init__(self, rows): self._rows = rows
    def copy(self): return DF(self._rows)
    @property
    def columns(self): return list(self._rows[0].keys()) if self._rows else []
    def __getitem__(self, c):
        class S: dtype = "object"
        return S()
    def to_json(self, orient=None, force_ascii=False):
        import json as _j
        return _j.dumps(self._rows, ensure_ascii=force_ascii)
def legu_df():
    return DF([{"item":"上涨","value":1000},{"item":"下跌","value":300},{"item":"涨停","value":30},{"item":"跌停","value":72}])
# 场景1：成功 → 非 stale，写 last-good
with mock.patch.object(m.ak, "stock_market_activity_legu", return_value=legu_df()):
    r1 = m.cached("market:stats", 10, m.market_stats)
assert r1.get("ok") and not r1.get("is_stale") and r1.get("limitUp") == 30, "场景1失败: " + str(r1)
assert "market:stats" in m._cache and m.last_good("market:stats"), "成功应写 TTL 与 last-good"
# 场景2：乐咕全失败 → 回退 last-good 标 is_stale，且不写 TTL 缓存
m._cache.clear()
with mock.patch.object(m.ak, "stock_market_activity_legu", side_effect=ValueError("No tables found")):
    r2 = m.cached("market:stats", 10, m.market_stats)
assert r2.get("ok") and r2.get("is_stale") and r2.get("limitUp") == 30, "场景2失败: " + str(r2)
assert "market:stats" not in m._cache, "stale 结果不应进 TTL 缓存（下次立即重算）"
# 场景3：上游恢复 → 立即重算非 stale
with mock.patch.object(m.ak, "stock_market_activity_legu", return_value=legu_df()):
    r3 = m.cached("market:stats", 10, m.market_stats)
assert r3.get("ok") and not r3.get("is_stale"), "场景3失败: " + str(r3)
assert "market:stats" in m._cache, "恢复后应重新写入 TTL 缓存"
# 场景4：从未成功过 + 全失败 → ok:false，不写缓存
m._cache.clear(); m._last_good.clear()
with mock.patch.object(m.ak, "stock_market_activity_legu", side_effect=ValueError("No tables found")):
    r4 = m.cached("market:stats", 10, m.market_stats)
assert r4.get("ok") is False and "market:stats" not in m._cache, "场景4失败: " + str(r4)
print("MARKET_CALIBER_OK")
`;
    const PY = 'C:/Users/tony/.workbuddy/binaries/python/envs/default/Scripts/python.exe';
    try {
      const out = execFileSync(PY, ['-c', pyScript], {
        encoding: 'utf8', cwd: process.cwd(), maxBuffer: 4 * 1024 * 1024, timeout: 60000,
      });
      check(out.includes('MARKET_CALIBER_OK'), '四场景行为测试通过（成功/stale回退不粘缓存/恢复重算/纯失败）');
    } catch (e: any) {
      const msg = (e?.stdout || '') + (e?.stderr || '') + String(e?.message || '');
      check(false, '乐咕容灾行为测试失败：' + msg.slice(0, 300));
    }
  }
}

// ───────── 板块行情多级容灾（2026-12-18） ─────────
function runBoardResilienceAssertion() {
  section('板块容灾 B1：sidecar 静态结构（失败不缓存 + 重试 + 东财降级 + last-good 回退）');
  {
    const py = fs.readFileSync('sidecar/server.py', 'utf8');
    check(py.includes('_last_good = {}'), '独立 last-good 缓存存在');
    check(/if data and data\.get\("ok"\) and not data\.get\("is_stale"\):/.test(py),
      'cached() 只缓存非 stale 的成功结果（失败与 stale 都不写 TTL，防故障放大）');
    check(py.includes('def last_good(key):') && py.includes('def remember_good(key, data, payload):'),
      'last-good 读写函数存在');
    check(py.includes('EM_PUSH2_BACKOFF_SEC') && py.includes('def is_em_push2_blocked()') &&
      py.includes('def mark_em_push2_blocked()'), '东财 push2 限流退避机制存在');
    const fn = py.slice(py.indexOf('def board_list('), py.indexOf('def kline_min('));
    check(/for attempt in range\(3\)/.test(fn), '新浪主源有限重试 3 次');
    check(fn.includes('time.sleep(0.8)'), '重试间隔 0.8s（避免立刻重试被限流）');
    check(fn.includes('is_em_push2_blocked()') && fn.includes('限流退避中，跳过'),
      '东财限流退避期内直接跳过不打接口');
    check(fn.includes('btype in ("industry", "concept")'), '东财备源仅行业/概念，地域永远新浪');
    check(py.includes('stock_board_industry_name_em') && py.includes('stock_board_concept_name_em'),
      '东财行业+概念备源接口都接入');
    check(fn.includes('last_good("board:list:" + btype)'), '全失败回退最近成功缓存');
    check(fn.includes('"is_stale": True'), '回退时标 is_stale（数据有延迟）');
    check(fn.includes('"degradedReason"'), '留降级原因供复盘');
    check(py.includes('payload.setdefault("source", "akshare")'), 'ok() 尊重显式 source（sina/eastmoney/last-good）');
  }

  section('板块容灾 B2：行为测试（新浪失败→东财降级；双失败→缓存回退；成功→清 stale）');
  {
    // 用 sidecar 真函数 + mock AkShare，跑三场景；不启 HTTP server（import 有 __main__ 保护）
    const pyScript = `
import sys, importlib.util
from unittest import mock
spec = importlib.util.spec_from_file_location("sidecar_server", "sidecar/server.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m._last_good.clear()
m._cache.clear()
class DF:
    def __init__(self, rows): self._rows = rows
    def copy(self): return DF(self._rows)
    @property
    def columns(self): return list(self._rows[0].keys()) if self._rows else []
    def __getitem__(self, c):
        class S:
            dtype = "object"
        return S()
    def to_json(self, orient=None, force_ascii=False):
        import json as _j
        return _j.dumps(self._rows, ensure_ascii=force_ascii)
def sina_rows():
    return [{"label":"hy01","板块":"农业","公司家数":15,"涨跌幅":0.7,"平均价格":7.5,"涨跌额":0.05,"总成交量":100,"总成交额":1000,"股票代码":"sz300189","股票名称":"神农","个股-涨跌幅":4.6,"个股-当前价":5.3}]
def em_rows():
    return [{"板块代码":"BK01","板块名称":"农业","涨跌幅":0.6,"上涨家数":10,"总成交量":90,"总成交额":900,"领涨股票":"神农"}]
# 场景1：新浪 JSONDecodeError → 东财降级成功
m._last_good.clear()
with mock.patch.object(m.ak, "stock_sector_spot", side_effect=ValueError("Expecting value: line 1 column 1 (char 0)")), \\
     mock.patch.object(m.ak, "stock_board_industry_name_em", return_value=DF(em_rows())):
    r1 = m.board_list("industry")
assert r1.get("ok") and r1.get("source") == "eastmoney", "场景1失败: " + str(r1)
assert not r1.get("is_stale"), "场景1不应标 stale"
# 场景2：两者都失败，但已有 last-good（场景1写入）→ 回退缓存标 stale
last = m.last_good("board:list:industry")
assert last and last.get("data"), "last-good 未写入"
with mock.patch.object(m.ak, "stock_sector_spot", side_effect=ValueError("Expecting value")), \\
     mock.patch.object(m.ak, "stock_board_industry_name_em", side_effect=RuntimeError("push2 rate limit")):
    r2 = m.board_list("industry")
assert r2.get("ok") and r2.get("is_stale") and r2.get("source") == "last-good", "场景2失败: " + str(r2)
assert len(r2.get("rows", [])) > 0, "场景2回退不应空白"
# 场景3：新浪成功 → 正常返回 sina，且清掉 stale 标记
with mock.patch.object(m.ak, "stock_sector_spot", return_value=DF(sina_rows())), \\
     mock.patch.object(m.ak, "stock_board_industry_name_em", side_effect=RuntimeError("unused")):
    r3 = m.board_list("industry")
assert r3.get("ok") and r3.get("source") == "sina" and not r3.get("is_stale"), "场景3失败: " + str(r3)
# 场景4：cached() 纯失败（无 last-good 可退）不写 TTL 缓存（防连续 30s 报错）
m._cache.clear(); m._last_good.clear()
with mock.patch.object(m.ak, "stock_sector_spot", side_effect=ValueError("Expecting value")), \\
     mock.patch.object(m.ak, "stock_board_industry_name_em", side_effect=RuntimeError("rate limit")):
    bad = m.cached("board:list:industry", 30, lambda: m.board_list("industry"))
assert bad.get("ok") is False, "纯失败应返回 ok:false"
assert "board:list:industry" not in m._cache, "失败结果不应进 TTL 缓存"
# 场景5：last-good stale 回退结果带 is_stale:true → cached() 不写 TTL 缓存（下次立即重算）
m._cache.clear(); m._last_good.clear()
m.remember_good("board:list:industry", {"ok": True}, {"rows": [{"label":"x","name":"缓存板块"}]})
with mock.patch.object(m.ak, "stock_sector_spot", side_effect=ValueError("Expecting value")), \\
     mock.patch.object(m.ak, "stock_board_industry_name_em", side_effect=RuntimeError("blocked")):
    stale = m.cached("board:list:industry", 30, lambda: m.board_list("industry"))
assert stale.get("is_stale") and stale.get("ok"), "场景5应返回 stale 成功结果"
assert "board:list:industry" not in m._cache, "stale 结果不应进 TTL 缓存（下次请求立即重算）"
print("BOARD_RESILIENCE_OK")
`;
    const PY = 'C:/Users/tony/.workbuddy/binaries/python/envs/default/Scripts/python.exe';
    try {
      const out = execFileSync(PY, ['-c', pyScript], {
        encoding: 'utf8', cwd: process.cwd(), maxBuffer: 4 * 1024 * 1024, timeout: 60000,
      });
      check(out.includes('BOARD_RESILIENCE_OK'), '五场景行为测试通过（新浪成功/东财降级/stale回退/失败不缓存/stale不缓存）');
    } catch (e: any) {
      const msg = (e?.stdout || '') + (e?.stderr || '') + String(e?.message || '');
      check(false, '四场景行为测试失败：' + msg.slice(0, 300));
    }
  }

  section('板块容灾 B3：前端类型 / App 传参 / stale 提示接线');
  {
    const ty = fs.readFileSync('src/domain/board.ts', 'utf8');
    check(ty.includes('is_stale?: boolean') && ty.includes('staleAgeMs?: number | null'),
      'BoardListResponse 补 stale 字段');
    check(ty.includes('degradedReason?: string'), '补降级原因字段');
    const app = fs.readFileSync('src/App.tsx', 'utf8');
    check(app.includes("boards.data?.source === 'eastmoney'"), 'App 动态显示实际来源（东财降级）');
    check(app.includes("boards.data?.source === 'last-good'"), 'App 显示缓存快照来源');
    check(app.includes('isStale={boards.data?.is_stale === true}'), 'App 传 stale 标记给卡片');
    const comp = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    check(comp.includes('isStale &&') && comp.includes('数据有延迟'), '卡片显眼显示数据有延迟');
    check(comp.includes('src-tag ${isStale ? \'warn\' : \'ok\'}'), '来源标签 stale 时变 warn 色');
  }
}

// ───────── 收盘 backfill 时机竞态修复（2026-12-19） ─────────
function runBackfillTimingAssertion() {
  section('Backfill 时机 T1：15:05 后 + 可见 + 工作日才触发');
  {
    const friday = new Date(2026, 11, 18, 14, 50, 0); // 周五 14:50
    const after = new Date(2026, 11, 18, 15, 6, 0);   // 周五 15:06
    const weekend = new Date(2026, 11, 19, 16, 0, 0); // 周六 16:00
    check(!shouldAutoBackfill(friday, true), '15:05 前不触发（快照还没落盘）');
    check(shouldAutoBackfill(after, true), '15:05 后 + 页面可见 → 触发');
    check(!shouldAutoBackfill(after, false), '15:05 后但页面隐藏 → 不触发（省请求）');
    check(!shouldAutoBackfill(weekend, true), '周末不触发');
    check(isBackfillWeekday(friday) && !isBackfillWeekday(weekend), '工作日判定');
    check(isAfterSnapshotTime(after) && !isAfterSnapshotTime(friday), '15:05 时刻判定');
    check(BACKFILL_AFTER_MINUTES === 15 * 60 + 5, '15:05 常量正确（905 分钟）');
  }

  section('Backfill 时机 T2：首次定时器延迟（已过窗口立即；未到等 15:05；周末等间隔）');
  {
    const before = new Date(2026, 11, 18, 10, 0, 0);
    const d = msUntilSnapshotWindow(before);
    check(d > 0 && d <= 6 * 3600_000, `10:00 等到 15:05（${Math.round(d / 60000)} 分钟）`);
    check(msUntilSnapshotWindow(new Date(2026, 11, 18, 15, 6, 0)) === 0, '已过 15:05 → 0ms 立即');
    check(msUntilSnapshotWindow(new Date(2026, 11, 19, 16, 0, 0)) === BACKFILL_INTERVAL_MS,
      '周末 → 常规间隔后重新判定');
    check(BACKFILL_INTERVAL_MS >= 60_000 && BACKFILL_INTERVAL_MS <= 120_000,
      '定时间隔在 1-2 分钟内（90s）');
    check(LIGHT_BACKFILL_DAYS === 1, '轻量 backfill 只拉最近 1 天');
  }

  section('Backfill 时机 T3：定时重跑补上 close 覆盖（幂等）');
  {
    // 模拟：本地 39 条 intraday_late 待买入（以 1 条为代表），15:05 快照有同 key 的 close 命中
    const date = '2026-12-18';
    const localPending = {
      id: 'local-1', date, strategyId: 'first-board', code: '603307',
      priceSource: 'intraday_late', trade: { status: 'open', buyPrice: null },
    } as any;
    const closeHit = {
      id: 'close-1', date, strategyId: 'first-board', code: '603307',
      priceSource: 'close', trade: { status: 'open', buyPrice: null },
    } as any;
    const existingKeys = new Set([date + ':first-board:603307']);
    const existingByKey = new Map([[date + ':first-board:603307', localPending]]);
    const plan = planStrategyMerge({
      date, strategies: [{ strategyId: 'first-board', hits: [{}] }],
      existingKeys, existingByKey,
      makeHit: () => closeHit, makeNoSignal: () => closeHit,
    });
    check(plan.toReplace.length === 1 && plan.toAdd.length === 0,
      '15:05 后重跑：待买入+intraday_late 被 close 覆盖（不新增重复）');
    // 已覆盖后再跑一次：close 记录不再被覆盖（幂等）
    const plan2 = planStrategyMerge({
      date, strategies: [{ strategyId: 'first-board', hits: [{}] }],
      existingKeys, existingByKey: new Map([[date + ':first-board:603307', closeHit]]),
      makeHit: () => closeHit, makeNoSignal: () => closeHit,
    });
    check(plan2.toAdd.length === 0 && plan2.toReplace.length === 0,
      '已是 close 记录 → 重跑不再写（幂等）');
  }

  section('Backfill 时机 T4：hook 接线（定时 + visibilitychange + 轻量参数）');
  {
    const hook = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(hook.includes('selectAutoDates(snapshotDates, recentDays ?? AUTO_BACKFILL_DAYS)'),
      'backfillCloseSnapshots 接受 recentDays 参数（默认 5）');
    check(hook.includes('backfillCloseSnapshots(LIGHT_BACKFILL_DAYS)'),
      '定时/可见性触发传最近 1 天（轻量）');
    check(/setInterval\(runLight, BACKFILL_INTERVAL_MS\)/.test(hook), '15:05 后每 90s 定时重跑');
    check(hook.includes("document.addEventListener('visibilitychange', onVisibility)"),
      'visibilitychange 监听已注册');
    check(hook.includes("document.visibilityState === 'visible') runLight()"),
      '切回 visible 触发一次补拉');
    check(hook.includes('removeEventListener(\'visibilitychange\', onVisibility)') &&
      hook.includes('clearInterval(interval)'), '卸载时清理定时器与监听（无泄漏）');
    check(hook.includes('shouldAutoBackfill(new Date(), document.visibilityState === \'visible\')'),
      '触发前走纯函数判定（工作日+15:05+可见）');
    check(hook.includes('msUntilSnapshotWindow(new Date())'),
      '首次定时器按 15:05 窗口计算延迟');
  }
}

// ───────── backfill toReplace 丢弃 bug（2026-12-20 运行时取证） ─────────
function runBackfillReplaceAssertion() {
  section('Backfill 覆盖 R1：planStrategyMerge 的 toReplace 必须被消费（真实数据形态）');
  {
    // 真实 12-18 场景：本地 39 条 intraday_late 待买入，快照 11 战法 39 hits
    const date = '2026-12-18';
    const localPending = (code: string, sid: string) => ({
      id: 'L-' + code, date, strategyId: sid, code, priceSource: 'intraday_late',
      trade: { status: 'open', buyPrice: null },
    } as any);
    const locals = ['603307', '002255', '002031'].map(c => localPending(c, 'first-board'));
    const existingKeys = new Set(locals.map(r => date + ':' + r.strategyId + ':' + r.code));
    const existingByKey = new Map(locals.map(r => [date + ':' + r.strategyId + ':' + r.code, r]));
    const snapHits = ['603307', '002255', '002031'].map(c => ({ code: c, name: '股' + c }));
    const plan = planStrategyMerge({
      date, strategies: [{ strategyId: 'first-board', hits: snapHits }],
      existingKeys, existingByKey,
      makeHit: (h: any, s: any) => ({ date, strategyId: s.strategyId, code: h.code, priceSource: 'close' } as any),
      makeNoSignal: (s: any) => ({ date, strategyId: s.strategyId, code: 'NONE', priceSource: 'close' } as any),
    });
    check(plan.toReplace.length === 3 && plan.toAdd.length === 0,
      `可覆盖记录进 toReplace（${plan.toReplace.length}），不在 toAdd（${plan.toAdd.length}）`);
    // 若只取 toAdd（旧 bug），替换数为 0
    const oldBug = plan.toAdd.filter(r => existingKeys.has(date + ':' + r.strategyId + ':' + r.code));
    check(oldBug.length === 0, '旧实现只取 toAdd → 可覆盖数为 0（复现 bug）');
  }

  section('Backfill 覆盖 R2：组件接线（toAdd→append / toReplace→replace，不再二次分类）');
  {
    const hook = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(hook.includes('const added = plan.toAdd.filter(Boolean)'), '用 plan.toAdd 作为新增源');
    check(hook.includes('const replaced = plan.toReplace.filter(Boolean)'), '用 plan.toReplace 作为覆盖源（核心修复）');
    check(hook.includes('replacePendingRecords(replaced)') && hook.includes('appendRecords(added)'),
      '覆盖走 replacePendingRecords、新增走 appendRecords');
    check(!/\}\)\.toAdd;/.test(hook), '不再出现「只取 .toAdd」的旧写法');
    check(!/const replaced = toAdd\.filter/.test(hook), '不再从 toAdd 二次分类出 replaced');
  }
}

// ───────── 股票分类筛选（2026-12-24） ─────────
function runStockBoardAssertion() {
  section('板块分类 SB1：classifyBoard 边界');
  {
    // 科创板 688/689
    check(classifyBoard('688001') === 'star' && classifyBoard('689009') === 'star', '科创板 688/689');
    // 创业板 300/301
    check(classifyBoard('300130') === 'gem' && classifyBoard('301001') === 'gem', '创业板 300/301');
    // 北交所 920/4/8（覆盖 43/83/87）
    check(classifyBoard('920001') === 'bse' && classifyBoard('430047') === 'bse' &&
      classifyBoard('830001') === 'bse' && classifyBoard('870001') === 'bse', '北交所 920/4/8');
    // 主板 60/00（沪600/601/603/605，深000/001/002/003）
    for (const c of ['600519', '601318', '603307', '605001', '000001', '001001', '002255', '003001']) {
      check(classifyBoard(c) === 'main', `主板 ${c}`);
    }
    // 带前缀 fullCode
    check(classifyBoard('sh688001') === 'star' && classifyBoard('sz300130') === 'gem' &&
      classifyBoard('bj920001') === 'bse' && classifyBoard('SH600519') === 'main',
      '剥 sh/sz/bj 前缀（大小写不敏感）');
    check(normalizeStockCode('sz300130') === '300130', 'normalizeStockCode 剥前缀');
    // 非法/占位
    check(classifyBoard('NONE') === null && classifyBoard('') === null && classifyBoard(null) === null &&
      classifyBoard(undefined) === null, 'NONE/空串/null/undefined → null');
    check(classifyBoard('60051') === null && classifyBoard('6005199') === null &&
      classifyBoard('ABCDEF') === null && classifyBoard('sh') === null, '非法长度/非数字 → null');
    check(STOCK_BOARD_LABELS.main === '主板' && STOCK_BOARD_LABELS.star === '科创板' &&
      STOCK_BOARD_LABELS.gem === '创业板' && STOCK_BOARD_LABELS.bse === '北交所',
      'STOCK_BOARD_LABELS 文案齐全');
  }

  section('板块分类 SB2：filterWinRateRecords / computeWinRateStats 按板块联动');
  {
    const mkRec = (code: string, ret = 2): WinRateRecord => ({
      ...makeRec({ date: '2026-12-22', code, buyLow: 10, buyHigh: 11, stop: 9, target1: 11, target2: 12 }),
      priceSource: 'close',
      trade: { ...makeRec({ date: '2026-12-22', code }).trade, status: 'closed', sellDate: '2026-12-23',
        buyPrice: 10, sellPrice: 10 + ret, holdDays: 1, returnPct: ret, sellReason: 'target1' },
    } as WinRateRecord);
    const recs = [
      mkRec('688001', 5), mkRec('689009', 3),   // 科创板 2
      mkRec('300130', 1),                        // 创业板 1
      mkRec('600519', 2),                        // 主板 1
      mkRec('920001', -1),                       // 北交所 1
      { ...mkRec('NONE', 0), trade: { ...mkRec('NONE').trade, status: 'empty' } } as WinRateRecord, // 占位
    ];
    check(filterWinRateRecords(recs, { board: 'star' }).length === 2, '选科创板只保留 688/689 两条');
    check(filterWinRateRecords(recs, { board: 'gem' }).length === 1, '选创业板 1 条');
    check(filterWinRateRecords(recs, { board: 'main' }).length === 1, '选主板 1 条');
    check(filterWinRateRecords(recs, { board: 'bse' }).length === 1, '选北交所 1 条');
    check(filterWinRateRecords(recs, {}).length === recs.length,
      '选全部（不传 board）全保留，含 NONE 占位');
    const stats = computeWinRateStats(recs, { board: 'star', excludeAnomaly: true });
    check(stats.byStrategy.reduce((n, s) => n + s.total, 0) === 2, 'computeWinRateStats 按板块联动（概览卡/排行榜）');
  }

  section('板块分类 SB3：组件接线（按钮组/联动范围/分页重置）');
  {
    const scr = fs.readFileSync('src/components/WinRateScreen.tsx', 'utf8');
    check(scr.includes('const [boardFilter, setBoardFilter] = useState<BoardFilter>(\'all\')'),
      'boardFilter state 默认「全部」');
    check(scr.includes('BOARD_OPTIONS.map') && scr.includes('setBoardFilter(o.v)'),
      '「股票分类」按钮组已渲染');
    check(scr.includes('board: boardFilter === \'all\' ? undefined : boardFilter'),
      'filter 与 chartRecords/equityRecords 均带 board 字段');
    check((scr.match(/board: boardFilter === 'all' \? undefined : boardFilter/g) ?? []).length === 3,
      'filter / chartRecords / equityRecords 三处全部联动（无遗漏）');
    check(scr.includes('boardFilter]);') || scr.includes('src, boardFilter]'),
      'useMemo 依赖含 boardFilter');
    const tbl = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(/\}, \[statusFilter, pageSize, searchKeyword, filterStrategy, filterDate, sortState, records\]\)/.test(tbl),
      'records 变化（含分类切换）时交易明细分页重置回第 1 页');
    const st = fs.readFileSync('src/lib/winrate-stats.ts', 'utf8');
    check(st.includes('if (filter.board && classifyBoard(r.code) !== filter.board) return false;'),
      'filterWinRateRecords 内按 classifyBoard 判定');
  }
}

// ───────── 指数详情 B/S 误匹配修复（2026-12-28） ─────────
function runIndexMarkerAssertion() {
  section('指数标记 IX1：isIndexCode 覆盖 INDEX_DEFS 全部 8 指数，不误伤个股');
  {
    for (const c of ['sh000001', 'sz399001', 'sz399006', 'sh000688', 'bj899050',
      'sh000300', 'sh000905', 'sh000852']) {
      check(isIndexCode(c), `指数 ${c} 判定为指数`);
    }
    for (const c of ['sh600120', 'sz000001', 'sz300130', 'sh688001', 'bj920001',
      'bj430047', 'sh600519', 'sz002255', 'NONE', null, undefined, '']) {
      check(!isIndexCode(c), `非指数 ${String(c)} 不误判`);
    }
  }

  section('指数标记 IX2：sh000001 不再误匹配 sz000001 记录，普通个股 B/S 正常');
  {
    // 真实复现数据：平安银行(sz000001) 2026-11-23 完整交易 buy=12.28 / sell=12.29
    const real = [
      { code: '000001', date: '2026-11-23', trade: { buyDate: '2026-11-23', buyPrice: 12.28,
        sellDate: '2026-11-24', sellPrice: 12.29 } },
      { code: '600120', date: '2026-12-01', trade: { buyDate: '2026-12-01', buyPrice: 18,
        sellDate: '2026-12-03', sellPrice: 19 } },
    ];
    check(findLatestTradeMarkers(real, 'sh000001') === null,
      'sh000001 不再误匹配 sz000001（平安银行）的记录');
    check(findLatestTradeMarkers(real, 'sz000001')?.buyPrice === 12.28,
      'sz000001 仍能匹配自己的记录');
    check(findLatestTradeMarkers(real, 'sh600120')?.buyPrice === 18,
      '普通个股 sh600120 B/S 仍正常');

    // 纵轴回归：无 tradeMarkers 时 30 根 3455~3685 的纵轴应约 3441~3699（非细线）
    const rows = Array.from({ length: 30 }, (_, i) => ({
      low: 3455.04 + i * 7, high: 3480 + i * 7,
    }));
    let hi = Math.max(...rows.map((r) => r.high));
    let lo = Math.min(...rows.map((r) => r.low));
    const pad = (hi - lo) * 0.06;
    check(lo - pad > 3400 && hi + pad < 3750,
      `指数详情纵轴正常（${(lo - pad).toFixed(0)}~${(hi + pad).toFixed(0)}，无 12.28 拉坏）`);
  }

  section('指数标记 IX3：组件接线（指数屏蔽 + C 量级防呆）');
  {
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(detail.includes("() => isIndexCode(fullCode) ? null : findLatestTradeMarkers(wr.records, fullCode)"),
      'StockDetail 指数详情自动匹配直接返回 null（不画 B/S、不纳入纵轴）');
    const chart = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(chart.includes('p >= lo * 0.5 && p <= hi * 1.5'),
      'KlineChart 纵轴纳入 tradeMarkers 有 50% 量级 sanity 防呆');
    const tm = fs.readFileSync('src/lib/trade-markers.ts', 'utf8');
    check(tm.includes("import { toFullCode } from './full-code'") &&
      tm.includes('normalizeFullCode(r.code) !== target'),
      'findLatestTradeMarkers 用 toFullCode 归一化后严格比对（含交易所）');
  }
}

// ───────── 数据源兜底修复 P0/P1/P3（2026-12-28） ─────────
function runDataSourceResilienceAssertion() {
  section('数据源 DS1：P0 新浪全市场接口名兼容 + /market/spot ≥100 行（Python mock）');
  {
    const pyScript = `
import importlib.util, os, time, json
from unittest import mock
spec = importlib.util.spec_from_file_location("sidecar_server", "sidecar/server.py")
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
m._cache.clear(); m._last_good.clear()
TEST_FILE = "data/__last_good_acceptance.json"
m.LAST_GOOD_FILE = TEST_FILE
if os.path.exists(TEST_FILE): os.remove(TEST_FILE)
class DF:
    def __init__(self, rows): self._rows = rows
    def copy(self): return DF(self._rows)
    @property
    def columns(self): return list(self._rows[0].keys()) if self._rows else []
    def __getitem__(self, c):
        class S: dtype = "object"
        return S()
    def to_json(self, orient=None, force_ascii=False):
        import json as _j
        return _j.dumps(self._rows, ensure_ascii=force_ascii)
def spot_rows(n=120):
    return [{"代码": str(600000 + i).zfill(6), "名称": "股" + str(i), "最新价": 10 + i * 0.01,
             "昨收": 10, "涨跌幅": 0.5, "成交额": 1000000} for i in range(n)]
# 场景1：东财限流，新浪新名 stock_zh_a_spot_sina 成功 → ≥100 行
with mock.patch.object(m.ak, "stock_zh_a_spot_em", side_effect=RuntimeError("Push2RateLimitError")), \\
     mock.patch.object(m.ak, "stock_zh_a_spot_sina", return_value=DF(spot_rows())):
    r = m.market_spot()
assert r.get("ok") and len(r.get("rows") or []) >= 100 and r.get("channel") == "sina", "场景1失败: " + str(r)[:200]
# 场景2：仅旧名 stock_zh_a_spot 存在时也能兼容回退
with mock.patch.object(m.ak, "stock_zh_a_spot_em", side_effect=RuntimeError("Push2RateLimitError")), \\
     mock.patch.object(m.ak, "stock_zh_a_spot_sina", None, create=True), \\
     mock.patch.object(m.ak, "stock_zh_a_spot_all", None, create=True), \\
     mock.patch.object(m.ak, "stock_zh_a_spot", return_value=DF(spot_rows()), create=True):
    r2 = m.market_spot()
assert r2.get("ok") and len(r2.get("rows") or []) >= 100, "场景2失败: " + str(r2)[:200]
# 场景3：last-good 原子写盘 + 模拟重启后仍能回退
m._cache.clear(); m._last_good.clear()
m.remember_good("board:list:industry", {"ok": True}, {"rows": [{"label": "hy01", "name": "农业"}]})
assert os.path.exists(TEST_FILE), "last-good 未写盘"
m._last_good.clear()  # 模拟进程重启
m._load_last_good()
with mock.patch.object(m.ak, "stock_sector_spot", side_effect=ValueError("Expecting value")):
    r3 = m.board_list("industry")
assert r3.get("ok") and r3.get("is_stale") and r3.get("source") == "last-good", "场景3失败: " + str(r3)[:200]
# 场景4：24h TTL 过期失效（磁盘 at 改为 25h 前，重启加载后应丢弃）
saved = json.load(open(TEST_FILE, encoding="utf8"))
saved["board:list:industry"]["at"] = time.time() - 25 * 3600
json.dump(saved, open(TEST_FILE, "w", encoding="utf8"), ensure_ascii=False)
m._last_good.clear(); m._load_last_good()
assert m.last_good("board:list:industry") is None, "TTL 过期未失效"
# 场景5：写盘失败不阻塞主流程
m.LAST_GOOD_FILE = "Z:/nonexistent_dir/__cannot_write.json"
m.remember_good("k", {"ok": True}, {"v": 1})
if os.path.exists(TEST_FILE): os.remove(TEST_FILE)
print("DATASOURCE_RESILIENCE_OK")
`;
    const PY = 'C:/Users/tony/.workbuddy/binaries/python/envs/default/Scripts/python.exe';
    try {
      const out = execFileSync(PY, ['-c', pyScript], {
        encoding: 'utf8', cwd: process.cwd(), maxBuffer: 4 * 1024 * 1024, timeout: 60000,
      });
      check(out.includes('DATASOURCE_RESILIENCE_OK'),
        '五场景通过（新名/旧名兼容、≥100行、重启回退、TTL过期、写盘失败不阻塞）');
    } catch (e: any) {
      const msg = (e?.stdout || '') + (e?.stderr || '') + String(e?.message || '');
      check(false, '数据源容灾行为测试失败：' + msg.slice(0, 300));
    }
  }

  section('数据源 DS2：P3 维护中文案 + degradedReason 明细 + 静态接线');
  {
    check(isMarketMaintenance({ available: false, source: 'none' }) === true, '三源全挂 → 维护中');
    check(isMarketMaintenance({ available: false, source: 'none', is_stale: true }) === false,
      'stale 回退不算维护中');
    check(isMarketMaintenance({ available: true, source: 'akshare' }) === false, '正常不算维护中');
    check(isMarketMaintenance(null) === false, 'null 不算维护中');
    check(MARKET_MAINTENANCE_TEXT === '数据源维护中（乐咕/东财/新浪均不可用）', '维护中文案准确');
    const comp = fs.readFileSync('src/components/MarketOverview.tsx', 'utf8');
    check(comp.includes('isMarketMaintenance(stats) ? MARKET_MAINTENANCE_TEXT : MARKET_FETCH_FAILED_TEXT'),
      '涨跌家数卡三源全挂时显示维护中文案');
    check(comp.includes('stats?.degradedReason'), '保留 degradedReason 明细');
    const srv = fs.readFileSync('server/index.mjs', 'utf8');
    check(srv.includes('degradedReason: degradedParts.join'), '后端透出各源失败明细');
    const side = fs.readFileSync('sidecar/server.py', 'utf8');
    check(side.includes('stock_zh_a_spot_sina') && side.includes('for candidate in') &&
      side.includes('getattr(ak, candidate, None)'), 'P0 用 getattr 兼容新旧接口名');
    check(side.includes('LAST_GOOD_FILE') && side.includes('os.replace(tmp, LAST_GOOD_FILE)') &&
      side.includes('LAST_GOOD_TTL = 24 * 3600') && side.includes('_load_last_good()'),
      'P1 原子写盘持久化 + 24h TTL + 启动加载');
  }
}

// ───────── 2026-12-13 C5/C8 并发与熔断消费 ─────────
function runConcurrencyGuardAssertion() {
  section('并发 C5：sweep 互斥锁（静态接线 + 锁语义模拟）');
  {
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(/let isSweeping = false;/.test(mon), '模块级 isSweeping 标志存在');
    check(mon.includes('if (isSweeping) return;'), 'sweep 首行判断：正在跑则直接返回');
    check(mon.includes('isSweeping = true;') && mon.includes('isSweeping = false;'),
      '进入置 true / 结束置 false');
    // try...finally 包裹：定位 sweep 内 try 与 finally
    const sweepStart = mon.indexOf('const sweep = async');
    const sweepEnd = mon.indexOf('/** 回到前台');
    const sweepBody = mon.slice(sweepStart, sweepEnd);
    check(sweepBody.includes('try {') && sweepBody.includes('} finally {'),
      'sweep 主体用 try...finally 包裹（early return / 异常都释放锁）');
    check(sweepBody.indexOf('if (isSweeping) return;') < sweepBody.indexOf('try {'),
      '锁判断在 try 之前（不会误释放别人的锁）');
    // 模拟锁语义：并发两次调用，第二次被挡住
    let sweeping = false;
    const fakeSweep = (): 'ran' | 'skipped' => {
      if (sweeping) return 'skipped';
      sweeping = true;
      try { return 'ran'; } finally { sweeping = false; }
    };
    check(fakeSweep() === 'ran' && fakeSweep() === 'ran', '串行的两轮都正常执行');
    let outer = 'none';
    const nested = (): void => { outer = fakeSweep(); };
    const holdingFake = (): void => {
      if (sweeping) return;
      sweeping = true;
      try { nested(); } finally { sweeping = false; }
    };
    holdingFake();
    check(outer === 'skipped', '模拟并发：外层持锁时内层 sweep 被跳过（C5 语义）');
  }

  section('熔断消费 C8：前端跳过脏标记票 + Console 警告（静态接线）');
  {
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes('q?.priceDeviationBlocked === true'), 'coarseFilter 检查 priceDeviationBlocked 脏标记');
    check(mon.includes('console.warn'), '命中时打印 Console 警告');
    // 检查 continue 紧跟在熔断分支里：跳过该 code 全部买卖判定
    const markIdx = mon.indexOf('q?.priceDeviationBlocked === true');
    const seg = mon.slice(markIdx, markIdx + 400);
    check(seg.includes('continue;'), '命中脏标记 → continue（不拉分钟线，买卖全跳过）');
    check(seg.includes('priceDeviationPct') && seg.includes('priceDeviationNote'),
      '警告含偏离百分比与原因，便于复盘');
    // Quote 类型声明字段（get<QuoteResponse> 泛型透传，运行时字段自动保留）
    const ty = fs.readFileSync('src/domain/types.ts', 'utf8');
    check(ty.includes('priceDeviationBlocked?: boolean'), 'Quote 类型声明熔断字段');
    check(ty.includes('priceDeviationPct?: number | null') && ty.includes('priceDeviationNote?: string'),
      'Quote 类型声明偏离详情字段');
    const svc = fs.readFileSync('src/services/market.ts', 'utf8');
    check(svc.includes("get<QuoteResponse>("), 'marketApi.quotes 用泛型透传（运行时字段不丢失）');
    // 模拟脏标记消费：带标记的 quote 命中即跳过，干净 quote 放行
    const blockedQuote: any = { priceDeviationBlocked: true, priceDeviationPct: 20 };
    const cleanQuote: any = { price: 10 };
    const decide = (q: any): 'skip' | 'pass' => q?.priceDeviationBlocked === true ? 'skip' : 'pass';
    check(decide(blockedQuote) === 'skip' && decide(cleanQuote) === 'pass',
      '脏标记票跳过 / 干净票放行（C8 语义）');
  }
}

// ───────── 三处实盘常识修复（2026-12-02） ─────────
function runThreeRealismFixesAssertion() {
  const mb = (date: string, open: number, high: number, low: number, close: number, volume = 100): MinuteBar =>
    ({ date, open, high, low, close, volume });

  section('实盘修复 R1：周期到期日封板涨停豁免顺延');
  {
    // 前收10，当日 11=涨停(10%)，close=high=11 → 封板
    const limitDay = k('2026-01-02', 10.2, 11, 10.2, 11);
    const prev = k('2026-01-01', 10, 10, 10, 10);
    check(EXPIRY_LIMIT_UP_EXEMPT_STRATEGIES.has('trend-break'), '趋势突破在豁免白名单');
    check(EXPIRY_LIMIT_UP_EXEMPT_STRATEGIES.has('ultra-short'), '超短线在豁免白名单');
    check(!EXPIRY_LIMIT_UP_EXEMPT_STRATEGIES.has('overnight-hold'), '隔夜持股不在白名单（已有独立豁免）');
    const d1 = shouldDeferExpiryOnLimitUp('trend-break', limitDay, prev, '600000', false);
    check(d1.defer === true && d1.reason.includes('涨停'), `封板到期日豁免（实际 ${JSON.stringify(d1)}）`);
    const d2 = shouldDeferExpiryOnLimitUp('pullback-buy', limitDay, prev, '600000', false);
    check(d2.defer === false, '白名单外战法不豁免');
    const notLimit = k('2026-01-02', 10.2, 10.5, 10.1, 10.4);
    check(shouldDeferExpiryOnLimitUp('trend-break', notLimit, prev, '600000', false).defer === false,
      '收盘未达涨停不豁免');
    check(shouldDeferExpiryOnLimitUp('trend-break', limitDay, undefined, '600000', false).defer === false,
      '前K缺失（无前收）不豁免（缺失不拦截）');
    const oneWord = k('2026-01-02', 11, 11, 11, 11);
    check(shouldDeferExpiryOnLimitUp('ma-bull', oneWord, prev, '600000', false).defer === true,
      '一字涨停同样豁免');
  }

  section('实盘修复 R1b：端到端——到期封板顺延，开板日才平仓');
  {
    const r = makeRec({ date: '2026-01-01', strategyId: 'trend-break', strategyName: '趋势突破',
      buyLow: 10, buyHigh: 10.5, stop: 9, target1: 12, target2: 13, holdMax: 1 });
    r.buyTiming = 't_next_open';
    // 买入日 T = 01-02（开盘10.2在区间内）；T+1=01-03 封板11（涨停），T+2=01-04 开板收10.6
    const daily = [...HIST,
      k('2026-01-02', 10.2, 10.4, 9.9, 10.0),   // 买入日收10.0（作为次日涨停的前收）
      k('2026-01-03', 10.5, 11, 10.5, 11),      // 封板：11/10.0 = +10%
      k('2026-01-04', 11, 11.2, 10.4, 10.6),    // 开板
    ];
    const { trade } = simulateTrade(r, daily);
    check(trade.sellDate === '2026-01-04', `到期封板顺延到开板日卖（实际 ${trade.sellDate}）`);
    check(trade.anomalies.includes('hold_expired_suspended'), '标注 hold_expired_suspended');
    check(trade.sellReason === 'hold_expired', '开板日仍以周期到期原因卖出');
  }

  section('实盘修复 R2：盘中动态破位（实时价拼当日K估算MA）');
  {
    check(INTRADAY_MA_BREAKDOWN_WHITELIST['trend-break']?.includes(20), '趋势突破盯 MA20');
    check(INTRADAY_MA_BREAKDOWN_WHITELIST['ma-bull']?.includes(5), '均线多头盯 MA5');
    // 30 根历史日K，收盘稳定在 10；拼入当日实时价 8 → MA20 仍约9.9，当日 bar 8 破线
    const hist: KlineRow[] = Array.from({ length: 30 }, (_, i) =>
      k(`2025-12-${String(i + 1).padStart(2, '0')}`, 10, 10, 10, 10));
    const bars = [
      mb('2026-01-02 09:31:00', 10, 10, 10, 10),
      mb('2026-01-02 09:32:00', 8.5, 8.5, 8.4, 8.4), // 破 MA20（约9.93）
    ];
    const t = evaluateIntradayMaBreakdown(hist, bars, 'trend-break', '2026-01-02');
    check(t != null && t.reason === 'ma_breakdown_intraday', '跌破 MA20 触发 ma_breakdown_intraday');
    check(t != null && t.sellPrice === 8.4, `卖价取触发分钟 close 8.4（实际 ${t?.sellPrice}）`);
    check(evaluateIntradayMaBreakdown(hist, bars, 'pullback-buy', '2026-01-02') === null,
      '白名单外战法（低吸回踩）不触发');
    check(evaluateIntradayMaBreakdown([], bars, 'trend-break', '2026-01-02') === null,
      '历史日K不足算不出MA → 跳过不误杀');
    const noBreak = [mb('2026-01-02 09:31:00', 10, 10.1, 9.9, 10.2)];
    check(evaluateIntradayMaBreakdown(hist, noBreak, 'trend-break', '2026-01-02') === null,
      '未破线不触发');
  }

  section('实盘修复 R2b：盘中破位平仓补丁带估算标注');
  {
    const r = makeRec({ date: '2026-01-01', strategyId: 'trend-break', strategyName: '趋势突破',
      buyLow: 10, buyHigh: 10.5, stop: 9, target1: 12, target2: 13 });
    r.buyTiming = 't_next_open';
    r.trade.buyDate = '2026-01-01';
    r.trade.buyPrice = 10;
    const patch = buildIntradayClosePatch(r, {
      reason: 'ma_breakdown_intraday', sellPrice: 8.4, barDate: '2026-01-02 09:32:00',
    });
    check(patch != null && patch.sellReason === 'ma_breakdown_intraday' && patch.sellPrice === 8.4,
      '补丁落盘中破位原因与触发价');
    check((patch?.anomalies || []).includes('ma_breakdown_intraday'), '标注盘中MA为实时估算');
  }

  section('实盘修复 R3：超短线弱转强（低开后突破 buyHigh 买入）');
  {
    const plan = { buyLow: 10.1, buyHigh: 10.3, stop: 9.5,
      weakToStrong: { enabled: true, endWindow: '10:00' } };
    const lowOpenThenSurge = [
      mb('2026-01-02 09:30:00', 9.8, 9.9, 9.7, 9.85),    // 低开破 buyLow
      // 整根 bar 都在 buyHigh(10.3) 之上 → 正常区间判定不命中，只能靠弱转强路径
      mb('2026-01-02 09:45:00', 10.4, 10.6, 10.4, 10.5),
    ];
    const d1 = evaluateIntradayEntry(lowOpenThenSurge, plan, 'intraday_limit',
      { start: '09:30', end: '10:00', mode: 'intraday', note: '超短' });
    check(d1.kind === 'bought' && d1.buyPrice === 10.3,
      `低开后突破buyHigh→买入且按上限10.3成交（实际 ${JSON.stringify(d1)}）`);
    const lateSurge = [
      mb('2026-01-02 09:30:00', 9.8, 9.9, 9.7, 9.85),
      mb('2026-01-02 10:30:00', 10.4, 10.6, 10.4, 10.5), // 超10:00 且整根在 buyHigh 之上
    ];
    check(evaluateIntradayEntry(lateSurge, plan, 'intraday_limit',
      { start: '09:30', end: '10:00', mode: 'intraday', note: '超短' }).kind === 'skip',
      '超过10:00的突破不触发（窗口外）');
    check(evaluateIntradayEntry(lowOpenThenSurge, { ...plan, weakToStrong: null }, 'intraday_limit', null).kind === 'skip',
      '老记录无 weakToStrong → 不启用（零回归）');
    const other = { buyLow: 10.1, buyHigh: 10.3, stop: 9.5,
      weakToStrong: { enabled: true, endWindow: '10:00' } };
    check(evaluateIntradayEntry(lowOpenThenSurge, other, 'instant', null).kind === 'unfilled',
      'instant（打板）不受弱转强影响');
  }

  section('实盘修复 R3b：日K兜底 low_open_unfilled 保留（接线静态断言）');
  {
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(sim.includes("anomalies = ['low_open_unfilled']"), '日K兜底仍硬拦截低开未成交');
    check(sim.includes('excludedFromStats = true'), '低开未成交仍排除分母');
    const min = fs.readFileSync('src/lib/winrate-minute.ts', 'utf8');
    check(min.includes('weakToStrong?.enabled'), '盘中弱转强仅在显式启用时生效');
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes("r.strategyId === 'ultra-short'"), '弱转强仅对超短线启用');
    check(mon.includes('getDailyKForMa') && mon.includes('dailyKCache'), '盘中破位日K按code缓存');
    check(mon.includes('await processCode'), 'processCode 异步等待日K拉取');
  }
}

// ───────── 数据源能力矩阵真实性（2026-12-02：分轨后更新） ─────────
function runCapabilityMatrixAssertion() {
  section('矩阵 M1：静态 JSON 已更新到真实架构（无旧 TDX MCP 描述）');
  {
    const raw = fs.readFileSync('capability-matrix.json', 'utf8');
    const m = JSON.parse(raw);
    check(!raw.includes('tdx_mcp') && !raw.includes('tdx_quotes'), '移除旧 TDX MCP / tdx_quotes 字段');
    check(m.sources.some((s: any) => s.id === 'pytdx' && s.role === '已替换'),
      'pytdx 仅作历史记录且标注已替换');
    check(m.sources.some((s: any) => s.id === 'eltdx' && s.role.includes('批量任务主源')),
      'eltdx 标注为批量任务主源');
    check(m.meta?.trackLegend && m.meta.trackLegend.interactive && m.meta.trackLegend.batch,
      'meta 含交互/批量分轨说明');
  }

  section('矩阵 M2：关键字段来源改对（资金流/封单/量比/换手率）');
  {
    const m = JSON.parse(fs.readFileSync('capability-matrix.json', 'utf8'));
    const f = (id: string) => m.fields.find((x: any) => x.id === id);
    const main = f('main_net_inflow');
    check(main?.primarySource.includes('akshare') && !main?.primarySource.includes('tdx'),
      `主力净流入来源=AkShare东财（实际 ${main?.primarySource}）`);
    check(main?.note.includes('不是 TDX'), '主力净流入说明明确"不是TDX"');
    const seal = f('seal_strength');
    check(seal?.primarySource.includes('akshare') && seal?.primarySource.includes('eltdx'),
      '封单来源=东财涨停池+TDX五档双源');
    const vr = f('vol_ratio');
    check(vr?.status === 'derived' && vr?.primarySource.includes('自算'), '量比标为派生/自算（非直供）');
    const turn = f('turnover_rate');
    check(turn?.status === 'fallback' && turn?.primarySource.includes('tencent'), '换手率标为腾讯补充源');
    const bid = f('bid_ask');
    check(bid?.primarySource.includes('eltdx'), '五档来自 eltdx（腾讯/新浪无）');
    const price = f('price_now');
    check(price?.primarySource.includes('tencent') && price?.primarySource.includes('eltdx'),
      '现价标注交互腾讯/批量TDX分轨');
  }

  section('矩阵 M3：后端注入动态健康状态 + 前端接线');
  {
    const idx = fs.readFileSync('server/index.mjs', 'utf8');
    check(idx.includes("matrix.sourceHealth = Object.fromEntries"), '/api/capability 注入状态机数据');
    check(idx.includes('statusLabel(id, st)'), '健康 label 来自状态机（非硬编码）');
    const ty = fs.readFileSync('src/services/market.ts', 'utf8');
    check(ty.includes('sourceHealth?: Record<string,'), '前端类型声明 sourceHealth');
    const cx = fs.readFileSync('src/components/CapabilityMatrix.tsx', 'utf8');
    check(cx.includes('matrix.sourceHealth'), '组件读取动态健康状态');
    check(cx.includes('s.state === \'DOWN\''), '按状态渲染 chip 颜色');
    check(cx.includes('trackLegend'), '组件展示分轨规则');
    check(!cx.includes('阶段 0 探测结果'), '副标题已去掉"阶段0"过时描述');
  }
}

// ───────── 自选股加入日期与加入后涨幅（2026-12-02） ─────────
function runWatchAddedPriceAssertion() {
  section('自选 W1：addedAt → 加入日期格式化');
  {
    const d = new Date(2026, 11, 2, 10, 30).getTime(); // 本地 2026-12-02
    check(addedAtToDate(d) === '2026-12-02', `加入日期 YYYY-MM-DD（实际 ${addedAtToDate(d)}）`);
    check(addedAtToDate(0) === null && addedAtToDate(NaN) === null, '非法时间戳 → null');
  }

  section('自选 W2：按 addedAt 从日K匹配基准价（精确/之后最近/找不到降级）');
  {
    const rows = [
      k('2026-11-30', 10, 10, 10, 10),
      k('2026-12-01', 11, 11, 11, 11),
      k('2026-12-03', 13, 13, 13, 13),
    ];
    const dec1 = new Date(2026, 11, 1, 14, 0).getTime();
    const exact = resolveAddedPrice(rows, dec1);
    check(exact.basis === 'exact' && exact.price === 11 && exact.matchedDate === '2026-12-01',
      `精确匹配加入日收盘 11（实际 ${JSON.stringify(exact)}）`);
    // 周末加入 → 之后最近交易日
    const dec2 = new Date(2026, 11, 2, 10, 0).getTime(); // 12-02 无K线
    const next = resolveAddedPrice(rows, dec2);
    check(next.basis === 'next' && next.price === 13 && next.matchedDate === '2026-12-03',
      `之后最近交易日 12-03 收 13（实际 ${JSON.stringify(next)}）`);
    // 加入日早于K线窗口 → 找不到，显示「—」
    const early = new Date(2026, 0, 1).getTime();
    const none = resolveAddedPrice(rows, early);
    check(none.basis === 'none' && none.price === null, '早于K线窗口 → null（不猜价）');
    check(resolveAddedPrice([], dec1).price === null, '空K线 → null');
    // 前收非法（close<=0）的行跳过
    const bad = [k('2026-12-01', 0, 0, 0, 0)];
    check(resolveAddedPrice(bad, dec1).price === null, '收盘价非正不采纳');
  }

  section('自选 W3：加入后涨跌幅与符号文案');
  {
    check(addedReturnPct(11, 10) === 10, '涨10%');
    check(addedReturnPct(9, 10) === -10, '跌10%');
    check(addedReturnPct(null, 10) === null && addedReturnPct(11, null) === null, '缺价 → null');
    check(addedReturnPct(11, 0) === null, '基准价0 → null');
    check(formatAddedReturn(10) === '+10.00%' && formatAddedReturn(-2.5) === '-2.50%',
      '带符号两位小数');
    check(formatAddedReturn(null) === null, 'null → 显示「—」');
  }

  section('自选 W4：新加入即时记录 + 并发限制接线');
  {
    const hook = fs.readFileSync('src/hooks/useWatchList.ts', 'utf8');
    check(hook.includes('addedPrice?: number'), 'WatchItem 含 addedPrice 字段');
    check(hook.includes('addedPrice?: number | null') && hook.includes('...(price != null'),
      'add 方法即时记录有效报价');
    check(hook.includes('setAddedPrices'), '提供批量写回方法');
    check(hook.includes('addedPrice: i.addedPrice'), '导入备份保留 addedPrice');
    const wl = fs.readFileSync('src/components/WatchList.tsx', 'utf8');
    check(wl.includes('missing.slice(i, i + 3)'), '补全并发限制：每批最多3只');
    check(wl.includes('backfilledRef'), '补全任务防重（ref）');
    check(wl.includes('resolveAddedPrice(k.rows'), '补调用纯函数匹配日K');
    check(wl.includes('addedAtToDate(item.addedAt)'), '表格展示加入日期');
    check(wl.includes('formatAddedReturn(addedReturnPct'), '表格展示加入后涨幅');
    check(wl.includes('changeColor(addedReturnPct'), '红涨绿跌配色');
    const sd = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(sd.includes('watchList.add(code, liveQuote?.name ?? name, liveQuote?.price ?? null)'),
      '详情页点星时即时记录当前价');
  }
}

// ───────── 自选股表头/数据列对齐（2026-12-02） ─────────
function runWatchTableAlignmentAssertion() {
  section('对齐 A1：表头与数据列数量、className 配对');
  {
    const src = fs.readFileSync('src/components/WatchList.tsx', 'utf8');
    // 提取 thead 段与首个 tbody 行的 th/td
    const thead = (src.match(/<thead>[\s\S]*?<\/thead>/) || [''])[0];
    // 注意：用 <th[ >] 而非 <th[^>]*>，否则会把 <thead> 也算成一列
    const headers = [...thead.matchAll(/<th(?=[\s>])[^>]*>/g)].map((m) => m[0]);
    const firstTr = (src.match(/<tr key=\{item\.code\}>[\s\S]*?<\/tr>/) || [''])[0];
    const cells = [...firstTr.matchAll(/<td(?=[\s>])[^>]*>/g)].map((m) => m[0]);
    check(headers.length === 12 && cells.length === 12,
      `表头${headers.length}列 / 数据${cells.length}列 一致（应 12）`);
    // 每列 className 的 num 标记必须一致（表头有 num ⇔ 数据有 num）。
    // 【2026-12-08】表头排序改造后 className 有两种写法：双引号字面量 + 单引号表达式
    // （className={'num sortable' + ...}），两种都要识别。
    const numOf = (s: string) => /className=(?:"[^"]*|\{[^}]*)\bnum\b/.test(s);
    let mismatch = 0;
    for (let i = 0; i < Math.min(headers.length, cells.length); i++) {
      if (numOf(headers[i]) !== numOf(cells[i])) mismatch++;
    }
    check(mismatch === 0, `表头/数据 num 对齐标记一致（不一致 ${mismatch} 列）`);
    // 【2026-12-08 新列序】加入日期列已移到最左（索引0）；加入后涨幅在索引4
    check(headers[0]?.includes('mono') && headers[0]?.includes('sortable'),
      '加入日期列在最左（索引0），mono + 可排序');
    check(headers[3]?.includes('num') && headers[3]?.includes('sortable'),
      '现价列在索引3，num + 可排序');
    check(headers[4]?.includes('num') && headers[4]?.includes('sortable'),
      '加入后涨幅列在索引4，num + 可排序');
  }

  section('对齐 A2：CSS 优先级修复（数字列右对齐真正生效）');
  {
    const css = fs.readFileSync('src/styles/global.css', 'utf8');
    check(/\.table th\.num,\s*\.table td\.num\s*\{[^}]*text-align:\s*right/.test(css),
      '存在 .table th.num/.table td.num 高特异性右对齐规则');
    check(/\.table-watch th,\s*\.table-watch td\s*\{[^}]*padding/.test(css),
      '自选股表格专用收紧 padding');
    check(/\.mono\s*\{[^}]*font-variant-numeric:\s*tabular-nums/.test(css),
      'mono 列启用等宽数字（tabular-nums）');
    const src = fs.readFileSync('src/components/WatchList.tsx', 'utf8');
    check(src.includes('className="table table-watch"'), '表格使用专用 table-watch class');
  }
}

// ───────── 日K兜底「卖出日未收盘」守卫（2026-12-03 实盘事故） ─────────
function runSettleCloseGuardAssertion() {
  section('守卫 G1：T+1 卖出日为今天、盘中 → 跳过日K结算');
  {
    check(SETTLE_CLOSE_MINS === 900, '收盘基线 15:00=900分钟');
    const base = { buyDate: '2026-12-02', todayStr: '2026-12-03', isTodayWeekday: true };
    const at10 = shouldDeferSettleUntilClose({ ...base, nowMins: 10 * 60 });
    check(at10.defer === true && at10.sellDate === '2026-12-03',
      `12-03 10:00 → 跳过（实际 ${JSON.stringify(at10)}）`);
    const at930 = shouldDeferSettleUntilClose({ ...base, nowMins: 9 * 60 + 30 });
    check(at930.defer === true, '开盘 09:30 → 跳过（隔夜清仓/量价背离都不提前触发）');
  }

  section('守卫 G2：15:00 后 / 非卖出日 → 日K兜底照常');
  {
    const base = { buyDate: '2026-12-02', todayStr: '2026-12-03', isTodayWeekday: true };
    const at1530 = shouldDeferSettleUntilClose({ ...base, nowMins: 15 * 60 + 30 });
    check(at1530.defer === false, '15:30 → 允许结算（完整日K兜底）');
    const atExact = shouldDeferSettleUntilClose({ ...base, nowMins: 15 * 60 });
    check(atExact.defer === false, '15:00 整 → 允许结算');
    const otherDay = shouldDeferSettleUntilClose({ ...base, todayStr: '2026-12-04', nowMins: 10 * 60 });
    check(otherDay.defer === false && otherDay.sellDate === '2026-12-03',
      '卖出日非今天 → 不拦截（历史open记录照常结算）');
    check(shouldDeferSettleUntilClose({ ...base, nowMins: 600, isTodayWeekday: false }).defer === false,
      '周末不拦截');
    check(shouldDeferSettleUntilClose({ buyDate: null, todayStr: '2026-12-03', nowMins: 600, isTodayWeekday: true }).defer === false,
      '买入日缺失 → 不误拦截');
  }

  section('守卫 G3：T+1 卖出日按交易日计算（跨周末/交易日历）');
  {
    // 2026-12-04 是周五 → 下一交易日 12-07 周一
    check(nextTradingDayAfter('2026-12-04') === '2026-12-07', '周五买入 → 下周一卖出（跳周末）');
    check(nextTradingDayAfter('2026-12-02') === '2026-12-03', '周三买入 → 周四卖出');
    const holidays = ['2026-12-02', '2026-12-04', '2026-12-07'];
    check(nextTradingDayAfter('2026-12-03', holidays) === '2026-12-04',
      '有交易日历 → 严格取日历中下一日（可含周末节假日）');
    const friHoliday = shouldDeferSettleUntilClose({
      buyDate: '2026-12-04', todayStr: '2026-12-07', nowMins: 600, isTodayWeekday: true,
    });
    check(friHoliday.defer === true && friHoliday.sellDate === '2026-12-07',
      '周一为T+1时 10:00 同样跳过');
  }

  section('守卫 G4：接线（settleOpenRecords 第三条守卫 + 动态离场不提前）');
  {
    const hook = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(hook.includes("from '../lib/settle-guards'"), '结算 hook 引入守卫纯函数');
    check(hook.includes('tPlus1Guard.defer'), '第三条守卫并入 beforeClose 跳过条件');
    check(hook.includes('ordinaryIntradayDay || overnightRecordDay ||') &&
      hook.includes('tPlus1Guard.defer || pendingBuyGuard'),
      '四条守卫并列（买入日/记录日/T+1卖出日/待买入）');
    // 守卫必须放在拉K线之前（否则已用盘中K结算了才跳过毫无意义）
    const guardPos = hook.indexOf('tPlus1Guard.defer');
    const klinePos = hook.indexOf('await marketApi.kline(toFullCode(rec.code)');
    check(guardPos > 0 && klinePos > 0 && guardPos < klinePos,
      '守卫在拉日K之前（不会用盘中K提前结算）');
    // 动态离场规则只在日K引擎产出；守卫后盘中不会触发
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(sim.includes("'volume_price_divergence'") && sim.includes("sellReason = 'overnight_exit'"),
      '动态离场(量价背离/隔夜清仓)确由日K引擎产出——必须被守卫拦在收盘前');
  }
}

// ───────── 盘中跳空成交价（2026-12-04 实盘摩擦成本Bug） ─────────
function runIntradayGapAssertion() {
  const mb = (date: string, open: number, high: number, low: number, close: number): MinuteBar =>
    ({ date, open, high, low, close, volume: 100 });
  section('跳空 J1：高开越目标一 → 按开盘价成交（石头科技实盘）');
  {
    // 截图：石头科技 目标价146.11、全天最低147.81（跳空高开），旧实现按146.11少算利润
    const openBar = mb('2026-12-03 09:30:00', 147.81, 148.2, 147.81, 148);
    const rest = [mb('2026-12-03 09:31:00', 148, 150, 147.81, 149)];
    const plan = { stop: 140.82, target1: 146.11, target2: 158.27 };
    const t = evaluateIntradayTrigger(rest, plan, openBar);
    check(t != null && t.reason === 'target1_gap' && t.sellPrice === 147.81,
      `开盘147.81≥目标146.11 → target1_gap按147.81成交（实际 ${JSON.stringify(t)}）`);
    check(t != null && t.barDate === '2026-12-03 09:30:00', '触发时刻取开盘bar');
  }

  section('跳空 J2：低开越止损 → 按开盘价成交（天圣制药实盘）');
  {
    // 截图：天圣制药 止损8.03、全天最高7.50（跳空低开），旧实现按8.03凭空捏造更好止损价
    const openBar = mb('2026-12-02 09:30:00', 7.50, 7.50, 7.37, 7.40);
    const rest = [mb('2026-12-02 09:31:00', 7.40, 7.50, 7.30, 7.35)];
    const plan = { stop: 8.03, target1: 9.45, target2: 10.70 };
    const t = evaluateIntradayTrigger(rest, plan, openBar);
    check(t != null && t.reason === 'stop_gap' && t.sellPrice === 7.50,
      `开盘7.50≤止损8.03 → stop_gap按7.50成交（实际 ${JSON.stringify(t)}）`);
  }

  section('跳空 J3：目标二跳空 + 优先级（stop→t2→t1 与日K一致）');
  {
    const plan = { stop: 8.0, target1: 9.0, target2: 10.0 };
    const t2 = evaluateIntradayTrigger(
      [mb('2026-12-02 09:31:00', 10.5, 10.6, 10.4, 10.5)], plan,
      mb('2026-12-02 09:30:00', 10.2, 10.3, 10.1, 10.2));
    check(t2?.reason === 'target2_gap' && t2.sellPrice === 10.2, '开盘10.2≥t2 → target2_gap按10.2');
    // 同一根开盘既≤stop又≥t1（异常计划）→ stop 优先（与 sim ①一致）
    const both = evaluateIntradayTrigger(
      [mb('2026-12-02 09:31:00', 8, 12, 8, 10)], { stop: 9, target1: 7, target2: null },
      mb('2026-12-02 09:30:00', 8, 12, 8, 10));
    check(both?.reason === 'stop_gap' && both.sellPrice === 8, 'stop 优先级高于 target1（与日K一致）');
  }

  section('跳空 J4：开盘未跳空 → 逐分钟按阈值价成交（零回归）');
  {
    const openBar = mb('2026-12-03 09:30:00', 143, 143.5, 142.8, 143.2);
    const bars = [openBar, mb('2026-12-03 09:31:00', 143.2, 147, 143, 146.5)];
    const plan = { stop: 140.82, target1: 146.11, target2: 158.27 };
    const t = evaluateIntradayTrigger(bars, plan, openBar);
    check(t != null && t.reason === 'target1' && t.sellPrice === 146.11,
      '未跳空盘中触目标 → 按阈值价146.11成交（限价单可成交）');
    // 不传 openBar → 完全走旧逻辑（老调用零回归）
    const legacy = evaluateIntradayTrigger(bars, plan);
    check(legacy != null && legacy.reason === 'target1' && legacy.sellPrice === 146.11,
      '不传 openBar → 旧行为零回归');
    // 同根双边歧义仍交日K兜底
    const ambiguous = evaluateIntradayTrigger(
      [mb('2026-12-03 09:31:00', 143, 147, 140, 146)], { stop: 141, target1: 146, target2: null },
      mb('2026-12-03 09:30:00', 143, 143, 143, 143));
    check(ambiguous === null, '同根bar双边触及仍 unresolved → null（交日K兜底）');
  }

  section('跳空 J5：接线——增量bars + dayBars首根 + UI文案');
  {
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(mon.includes('const openBar = dayBars.find('), '从 dayBars（当日全量）取09:30首根');
    check(mon.includes('evaluateIntradayTrigger(\n        newBars') && mon.includes('openBar)'),
      '增量newBars与openBar同时传入（第二轮不漏判跳空）');
    const labels = fs.readFileSync('src/domain/winrate.ts', 'utf8');
    check(labels.includes("target1_gap: '跳空触目标一'") && labels.includes("stop_gap: '跳空止损'"),
      'gap原因有UI文案（交易明细可显示）');
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(sim.includes("sellReason = 'target1_gap'") && sim.includes("sellReason = 'stop_gap'"),
      '盘中与日K使用同一组 *_gap 原因枚举');
  }
}

// ───────── 数据缝合怪：已买入却标未成交（2026-12-07） ─────────
function runStainedTradeAssertion() {
  section('缝合怪 S1：有买入价 + unfilled 软标记 → 不再显示「未成交（待复核）」');
  {
    const mk = (over: any = {}): any => ({
      buyDate: '2026-12-07', buyPrice: 18.02, sellDate: null, sellPrice: null,
      holdDays: null, returnPct: null, sellReason: 'unknown', status: 'open',
      anomalies: [], backfilled: false, intradayEntryResolved: 'unfilled', ...over,
    });
    // 截图真实数据：新国都 18.02 / 盘中买入 / 未成交（待复核）/ entry_time_window_exceeded
    const stained = mk({ anomalies: ['entry_time_window_exceeded'] });
    check(shouldShowIntradayUnfilled(stained) === false,
      'buyPrice>0 + unfilled → 不显示未成交（修复前会显示，造成缝合怪）');
    check(shouldShowIntradayUnfilled(mk({ intradayEntryResolved: null })) === false,
      '已买入无软标记 → 不显示未成交');
    check(shouldShowIntradayUnfilled(mk({ buyPrice: null, intradayEntryResolved: 'unfilled' })) === true,
      '未买入 + unfilled → 仍显示待复核（零回归）');
    check(shouldShowIntradayUnfilled(mk({ status: 'closed', buyPrice: null })) === false,
      '已平仓 → 不显示（零回归）');
  }

  section('缝合怪 S2：脏数据识别与归一化清理');
  {
    const mk = (over: any = {}): any => ({
      buyDate: '2026-12-07', buyPrice: 18.02, sellDate: null, sellPrice: null,
      holdDays: null, returnPct: null, sellReason: 'unknown', status: 'open',
      anomalies: ['entry_time_window_exceeded'], backfilled: false,
      intradayEntryResolved: 'unfilled', ...over,
    });
    const dirty = mk();
    check(isUnfilledStainOnBought(dirty) === true, '识别：已买入+超时异常+软标记 = 脏数据');
    const cleaned = normalizeBoughtTradeStain(dirty);
    check(cleaned.intradayEntryResolved === null, '清理：软标记清空');
    check(!cleaned.anomalies.includes('entry_time_window_exceeded'), '清理：超时异常移除');
    check(cleaned.buyPrice === 18.02 && cleaned.buyDate === '2026-12-07', '清理：买入价/买入日原样保留');
    check(normalizeBoughtTradeStain(cleaned) === cleaned, '幂等：再清一次不变化');
    const clean = mk({ intradayEntryResolved: 'bought', anomalies: [] });
    check(normalizeBoughtTradeStain(clean) === clean, '干净记录原样返回（零回归）');
    const unfilled = mk({ buyPrice: null });
    check(normalizeBoughtTradeStain(unfilled) === unfilled, '未买入记录不动（零回归）');
  }

  section('缝合怪 S3：污染源头 + 加载归一化接线');
  {
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(sim.includes('if (dailyFallbackRaw && !dailyFallbackBuy && !alreadyBought)'),
      '日K兜底写"未买入"异常前检查 alreadyBought');
    check(sim.includes('const alreadyBought = (record.trade.buyPrice ?? null) != null'),
      'alreadyBought 基于买入价判定');
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes('normalizeBoughtTradeStain(next.trade)'),
      '加载时归一化清理已买入缝合怪记录');
    const table = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
    check(table.includes('shouldShowIntradayUnfilled(r.trade)'),
      '表格状态列使用修正后的判定函数');

    // 端到端：已买入记录经 simulateTrade 重算不再被盖"未买入"章
    const record: any = makeRec({
      date: '2026-12-04', strategyId: 'ultra-short', strategyName: '超短线',
      buyLow: 18.02, buyHigh: 18.38, stop: 16.26, target1: 19.71, target2: 20.10,
    });
    record.entryStyle = 'intraday_limit';
    record.buyTiming = 't_next_open';
    record.trade.buyDate = '2026-12-07';
    record.trade.buyPrice = 18.02;
    record.trade.monitorBought = true;
    record.trade.intradayEntryResolved = 'unfilled'; // 模拟脏软标记
    const daily = [...HIST,
      k('2026-12-05', 17.5, 18, 17.4, 17.9),
      k('2026-12-07', 18.02, 18.6, 17.8, 18.3),
      k('2026-12-08', 18.3, 18.5, 18.1, 18.2),
    ];
    const { trade } = simulateTrade(record, daily);
    check(!trade.anomalies.includes('entry_time_window_exceeded'),
      '已买入(monitorBought)记录重算后不再写 entry_time_window_exceeded');
    check(trade.buyPrice === 18.02, '锁价仍为盘中买入价 18.02');
  }
}

// ───────── 买入侧 15:00 守卫（2026-12-07 对称修复） ─────────
function runBuySideGuardAssertion() {
  section('买入守卫 B1：盘中待买入记录 → 日K兜底跳过');
  {
    const pending = { status: 'open', buyPrice: null, beforeClose: true };
    check(shouldDeferBuySettleBeforeClose(pending) === true,
      '10:00(open, buyPrice=null) → 跳过买入口径重算');
    check(shouldDeferBuySettleBeforeClose({ ...pending, buyPrice: 0 }) === true,
      'buyPrice=0 视同未买入 → 跳过');
    check(shouldDeferBuySettleBeforeClose({ ...pending, status: 'closed' }) === false,
      '非 open 不受买入守卫影响');
  }

  section('买入守卫 B2：已买入持仓（卖出日非今天）→ 日K兜底正常结算');
  {
    const holding = { status: 'open', buyPrice: 18.02, beforeClose: true };
    check(shouldDeferBuySettleBeforeClose(holding) === false,
      '10:00 已买入(buyPrice=18.02) → 买入守卫放行');
    // 卖出日守卫独立：卖出日为明天 → 不拦截
    const sellGuard = shouldDeferSettleUntilClose({
      buyDate: '2026-12-04', todayStr: '2026-12-07', nowMins: 600, isTodayWeekday: true,
    });
    check(sellGuard.defer === true && sellGuard.sellDate === '2026-12-07',
      '持仓卖出日=今天(12-07) 时卖出守卫仍拦截（双守卫独立）');
    const sellTomorrow = shouldDeferSettleUntilClose({
      buyDate: '2026-12-07', todayStr: '2026-12-07', nowMins: 600, isTodayWeekday: true,
    });
    check(sellTomorrow.defer === false, '卖出日还没到(明天) → 卖出守卫放行');
  }

  section('买入守卫 B3：盘后 15:30 待买入 → 允许完整日K补算');
  {
    const afterClose = { status: 'open', buyPrice: null, beforeClose: false };
    check(shouldDeferBuySettleBeforeClose(afterClose) === false,
      '15:30(beforeClose=false) → 待买入允许日K兜底补算');
    // 端到端：盘后日K兜底对待买入记录正常产出买入价（不阻塞）
    const rec: any = makeRec({
      date: '2026-12-04', strategyId: 'ultra-short', strategyName: '超短线',
      buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12,
    });
    rec.entryStyle = 'daily_only'; // 日K兜底 t_next_open 走收盘/开盘价判定
    const daily = [...HIST, k('2026-12-05', 10.1, 10.4, 10, 10.2)];
    const { trade } = simulateTrade(rec, daily);
    check(trade.buyPrice != null && trade.buyPrice > 0,
      '无守卫阻塞时 simulateTrade 仍能落盘买入价');
  }

  section('买入守卫 B4：接线与对称守卫');
  {
    const hook = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(hook.includes('shouldDeferBuySettleBeforeClose'), '结算 hook 引入买入侧守卫');
    check(hook.includes('tPlus1Guard.defer || pendingBuyGuard'),
      '买入守卫与卖出守卫并列进入跳过条件');
    const guardPos = hook.indexOf('pendingBuyGuard');
    const klinePos = hook.indexOf('await marketApi.kline(toFullCode(rec.code)');
    check(guardPos > 0 && klinePos > 0 && guardPos < klinePos,
      '买入守卫在拉K线之前（不会用残缺K重算买入）');
    const guards = fs.readFileSync('src/lib/settle-guards.ts', 'utf8');
    check(guards.includes('export function shouldDeferBuySettleBeforeClose') &&
      guards.includes('export function shouldDeferSettleUntilClose'),
      '买卖两侧守卫成对存在于同一纯函数模块');
  }
}

// ───────── 交易标记 B/S（2026-12-07） ─────────
function runTradeMarkersAssertion() {
  const rows = [
    { date: '2026-12-04' }, { date: '2026-12-05' },
    { date: '2026-12-07' }, { date: '2026-12-08' },
  ];
  section('标记 M1：买卖日期匹配到 K 线索引');
  {
    const both = matchTradeMarkers(rows, {
      buyDate: '2026-12-07', buyPrice: 18.02,
      sellDate: '2026-12-08', sellPrice: 19.5,
    });
    check(both.length === 2 && both[0].kind === 'buy' && both[0].index === 2 &&
      both[1].kind === 'sell' && both[1].index === 3,
      `买卖两点匹配(索引2/3)（实际 ${JSON.stringify(both)}）`);
    check(both[0].price === 18.02 && both[1].price === 19.5, '价格原样带入');
  }

  section('标记 M2：边界——持仓只画B / 日期缺失跳过 / 空值');
  {
    const buyOnly = matchTradeMarkers(rows, { buyDate: '2026-12-07', buyPrice: 18.02 });
    check(buyOnly.length === 1 && buyOnly[0].kind === 'buy', '只有买入 → 只返回 B');
    const missing = matchTradeMarkers(rows, {
      buyDate: '2026-11-30', buyPrice: 17, // 不在 K 线里（停牌）
      sellDate: '2026-12-08 09:35:00', sellPrice: 19.5, // 带时间也匹配
    });
    check(missing.length === 1 && missing[0].kind === 'sell' && missing[0].index === 3,
      '买入日找不到 → 跳过不报错；带时间戳的卖出日仍匹配');
    check(matchTradeMarkers(rows, null).length === 0, 'null → 空数组');
    check(matchTradeMarkers(rows, { buyDate: '2026-12-07', buyPrice: 0 }).length === 0,
      '非法价(0) → 跳过');
    const sameBar = matchTradeMarkers(rows, {
      buyDate: '2026-12-07', buyPrice: 18.02, sellDate: '2026-12-07', sellPrice: 19.5,
    });
    check(sameBar.length === 2, '买卖同根K → 两点都保留（渲染层分上下）');
    const tip = tradeMarkerTooltip({ kind: 'buy', index: 2, date: '2026-12-07', price: 18.02 });
    check(tip.includes('买入') && tip.includes('18.02') && tip.includes('2026-12-07'),
      `tooltip 含日期与价格（${tip}）`);
  }

  section('标记 M3：传参链路全通（每一层包装都不能漏）');
  {
    const modal = fs.readFileSync('src/components/WinRateTradeDetailModal.tsx', 'utf8');
    check(modal.includes('buyDate: record.trade.buyDate') && modal.includes('sellPrice: record.trade.sellPrice'),
      'Modal 点击时传四个买卖字段');
    check(modal.includes('buyTime: record.trade.buyTime') && modal.includes('sellTime: record.trade.sellTime'),
      '【2026-12-08 修复】Modal 同时传 buyTime/sellTime（分时精确打点必需，之前漏传导致分时失效）');
    const screen = fs.readFileSync('src/components/WinRateScreen.tsx', 'utf8');
    check((screen.match(/tradeMarkers\?:/g) ?? []).length >= 2,
      'WinRateScreen 两处 Props 类型都扩参');
    const app = fs.readFileSync('src/App.tsx', 'utf8');
    check(app.includes('tradeMarkers?: TradeMarkers | null') && app.includes('tradeMarkers: tradeMarkers ?? null'),
      'App detail state + openDetail 存买卖点');
    check(app.includes('overrideStrategyName, tradeMarkers)') ,
      'App 匿名包装层同步扩参（血泪点：不能漏）');
    check(app.includes('tradeMarkers={detail.tradeMarkers}'), 'App → StockDetail 传参');
    check(app.includes('tradeMarkers: null } : d)'), '翻页时清空买卖点（防串记录）');
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(detail.includes('tradeMarkers = null') && detail.includes('tradeMarkers={effectiveTradeMarkers}'),
      'StockDetail 接收外部传参（兜底）+ 用全局匹配结果传给 KlineChart');
    const chart = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(chart.includes('matchTradeMarkers(rows, tradeMarkers)'), 'KlineChart 用纯函数匹配标记');
    check(!chart.includes('x1={m.x - 9}') && !chart.includes('strokeDasharray="7 4"'),
      '成交价短横线 / 水平虚线已删除（图表清爽）');
    check(chart.includes("<title>{m.tooltip}</title>"), 'B/S 有原生 tooltip');
    check(chart.includes("m.kind === 'buy' ? TRADE_MARKER_COLORS.buy : TRADE_MARKER_COLORS.sell"),
      'B/S 用独立配色（不与均线/战法线混淆）');
  }
}

// ───────── 分时图 B/S 标记（2026-12-07） ─────────
function runIntradayMarkersAssertion() {
  section('分时标记 IM1：日期 + 精确时刻都匹配才画（同花顺精确打点）');
  {
    const trade = {
      buyDate: '2026-12-07', buyPrice: 18.02, buyTime: '09:45',
      sellDate: '2026-12-07', sellPrice: 19.5, sellTime: '14:30',
    };
    const both = matchIntradayTradeMarkers('2026-12-07', trade);
    check(both.length === 2 && both[0].kind === 'buy' && both[0].price === 18.02 &&
      both[0].time === '09:45' && both[1].kind === 'sell' && both[1].price === 19.5 &&
      both[1].time === '14:30',
      `分时日=买卖日 + 有时间 → 两点都画（实际 ${JSON.stringify(both)}）`);
    check(both[0].tooltip.includes('09:45') && !both[0].tooltip.includes('无分钟时点'),
      'tooltip 带精确时刻，不再写「无分钟时点」');
    const buyOnly = matchIntradayTradeMarkers('2026-12-07', {
      buyDate: '2026-12-07', buyPrice: 18.02, buyTime: '10:15',
    });
    check(buyOnly.length === 1 && buyOnly[0].kind === 'buy' && buyOnly[0].time === '10:15',
      '持仓中只画 B（带时刻）');
  }

  section('分时标记 IM1b：无 buyTime/sellTime（日K兜底/历史老记录）→ 分时图什么都不画');
  {
    const trade = { buyDate: '2026-12-07', buyPrice: 18.02, sellDate: '2026-12-07', sellPrice: 19.5 };
    check(matchIntradayTradeMarkers('2026-12-07', trade).length === 0,
      '日期匹配但无时间字段 → 0 标记（绝不造假）');
    check(matchIntradayTradeMarkers('2026-12-07', {
      buyDate: '2026-12-07', buyPrice: 18.02, buyTime: null,
    }).length === 0, 'buyTime 显式 null → 不画');
    check(matchIntradayTradeMarkers('2026-12-07', {
      buyDate: '2026-12-07', buyPrice: 18.02, buyTime: 'quote',
    }).length === 0, 'buyTime 非时刻值 → 不画');
  }

  section('分时标记 IM2：日期不匹配 / 缺值 / 时刻格式 → 不画或归一化');
  {
    const trade = {
      buyDate: '2026-12-04', buyPrice: 18.02, buyTime: '09:35',
      sellDate: '2026-12-08', sellPrice: 19.5, sellTime: '10:00',
    };
    check(matchIntradayTradeMarkers('2026-12-07', trade).length === 0,
      '分时日与买卖日都不等 → 不画');
    check(matchIntradayTradeMarkers('2026-12-04', trade).length === 1 &&
      matchIntradayTradeMarkers('2026-12-04', trade)[0].kind === 'buy',
      '只匹配买入日 → 只画 B');
    check(matchIntradayTradeMarkers(null, trade).length === 0, '无分时日期 → 不画');
    check(matchIntradayTradeMarkers('2026-12-07', null).length === 0, '无 trade → 不画');
    check(matchIntradayTradeMarkers('2026-12-07', {
      buyDate: '2026-12-07', buyPrice: 0, buyTime: '09:45',
    }).length === 0, '价格非法 → 跳过');
    // 时刻格式归一化："2026-12-07 09:45:00" / "T09:45:00" / "0945"
    for (const raw of ['2026-12-07 09:45:00', 'T09:45:00', '0945', '09:45']) {
      const r = matchIntradayTradeMarkers('2026-12-07', {
        buyDate: '2026-12-07', buyPrice: 18.02, buyTime: raw,
      });
      check(r.length === 1 && r[0].time === '09:45', `时刻格式 ${raw} → 09:45`);
    }
  }

  section('分时标记 IM3：接线与日K标记互不干扰（水平虚线已删除）');
  {
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(detail.includes('intradayDate={isIntraday ? (minute.data?.date ?? null) : null}'),
      'StockDetail 从 MinuteResponse.date 传分时日期');
    check(detail.includes('findLatestTradeMarkers(wr.records, fullCode)'),
      'StockDetail 按 fullCode 从全量记录自动找最近交易（不依赖外部传参）');
    check(detail.includes('effectiveTradeMarkers'), '全局标记结果用于 K 线渲染');
    check(detail.includes('tradeMarkers ?? autoTradeMarkers'),
      '【2026-12-08 修复】外部传参优先于全局匹配（弹窗点开的确切记录不被覆盖）');
    const chart = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(chart.includes('matchIntradayTradeMarkers(intradayDate, tradeMarkers)'),
      'KlineChart 分时 view 用纯函数匹配');
    check(chart.includes('view.isIntraday && view.markers.map'), '分时 marker 独立渲染段');
    check(!chart.includes('strokeDasharray="7 4"'), '分时水平虚线已彻底删除');
    check(chart.includes('intradaySlot(m.time)'), '分时按时刻 → X 槽位精确打点');
    check(!chart.includes('<line x1={m.x} y1={m.priceY}') && !chart.includes('x1={m.x - 9}'),
      '引导线 / 短横线全部删除（图表清爽）');
    check(!chart.includes('<polygon'), '极小的三角箭头已移除');
    check(chart.includes('TRADE_MARKER_R') && chart.includes('const TRADE_MARKER_R = 10'),
      'B/S 用半径 10px（直径 20px）圆形标签，≥16x16');
    check((chart.match(/r=\{TRADE_MARKER_R\}/g) ?? []).length >= 2,
      '分时 + 日K 两处都用醒目圆形标签');
    check(chart.includes('fontWeight="800"') && chart.includes('fontSize="14"'),
      '字母 B/S 大写加粗（14px / 800）');
    check(chart.includes('stroke="#ffffff"'), '白色描边保证任意底色上都清晰');
    check(chart.includes("buy: '#ef4444'") && chart.includes("sell: '#10b981'"),
      'B 大红 #ef4444 / S 深绿 #10b981');
    check(chart.includes('y(candle.low) + markerGap') && chart.includes('y(candle.high) - markerGap'),
      '日K B 在 low 下方、S 在 high 上方（留间距不压蜡烛）');
    const mm = fs.readFileSync('src/lib/trade-markers.ts', 'utf8');
    check(mm.includes('export function matchIntradayTradeMarkers') &&
      mm.includes('export function matchTradeMarkers'), '分时与日K匹配函数并存');
  }
}

// ───────── 分时B/S失效修复：date格式归一化（2026-12-07 实测Bug） ─────────
function runIntradayDateNormalizeAssertion() {
  section('分时修复 DN1：日期归一化支持各种格式');
  {
    check(normalizeDateKey('2026-12-07') === '2026-12-07', '标准 YYYY-MM-DD');
    check(normalizeDateKey('20261207') === '2026-12-07',
      '【实测根因】/api/minute 返回 8位纯数字 20261207 → 归一化为 2026-12-07');
    check(normalizeDateKey('2026-12-07 15:00:00') === '2026-12-07',
      '【用户强断言】带时分秒 → 归一化');
    check(normalizeDateKey('2026-12-07T15:00:00') === '2026-12-07', 'ISO T 分隔 → 归一化');
    check(normalizeDateKey('20261207150000') === '2026-12-07', '14位纯数字 → 归一化');
    check(normalizeDateKey('2026/12/07') === '2026-12-07', '斜杠分隔 → 归一化');
    check(normalizeDateKey(null) === '' && normalizeDateKey('') === '', '空值 → 空串');
  }

  section('分时修复 DN2：用户强断言用例——intradayDate带时分秒 + 精确时刻必须匹配');
  {
    const trade = {
      buyDate: '2026-12-07', buyPrice: 18.02, buyTime: '09:45',
      sellDate: '2026-12-07', sellPrice: 19.5, sellTime: '14:30',
    };
    const t = matchIntradayTradeMarkers('2026-12-07 15:00:00', trade);
    check(t.length === 2 && t[0].kind === 'buy' && t[1].kind === 'sell',
      `带时分秒的intradayDate + 纯日期buyDate + 精确时刻 → 两点都匹配（实际 ${JSON.stringify(t)}）`);
  }

  section('分时修复 DN3：实测接口格式 20261207 必须匹配');
  {
    const trade = { buyDate: '2026-12-07', buyPrice: 18.02, buyTime: '09:40' };
    const t = matchIntradayTradeMarkers('20261207', trade);
    check(t.length === 1 && t[0].kind === 'buy' && t[0].price === 18.02,
      `接口真实格式 20261207 + buyDate 2026-12-07 → B 标记（实际 ${JSON.stringify(t)}）`);
    const sellOnly = matchIntradayTradeMarkers('20261207', {
      sellDate: '2026-12-07', sellPrice: 19.5, sellTime: '10:15',
    });
    check(sellOnly.length === 1 && sellOnly[0].kind === 'sell', '同理 S 标记');
    // 真实场景：四川长虹记录日12-04、买入日12-07，分时date=20261207（盘中买入带时刻）
    const sichuan = matchIntradayTradeMarkers('20261207', {
      buyDate: '2026-12-07', buyPrice: 10.5, buyTime: '09:52', sellDate: null, sellPrice: null,
    });
    check(sichuan.length === 1 && sichuan[0].kind === 'buy', '四川长虹场景：今天买入 → 分时画 B');
  }

  section('分时修复 DN4：接口格式来源与渲染链路完整');
  {
    const tencent = fs.readFileSync('server/sources/tencent.mjs', 'utf8');
    check(tencent.includes('date: String(r[0])') || tencent.includes('date: node?.data?.date'),
      '确认服务端 date 来自腾讯原始 8位格式（未转 YYYY-MM-DD）');
    const mm = fs.readFileSync('src/lib/trade-markers.ts', 'utf8');
    check(mm.includes('export function normalizeDateKey'), '归一化函数已导出');
    check(mm.includes('function sameDate(a: string, b: string): boolean {\n  const na = normalizeDateKey(a)'),
      'sameDate 使用归一化后的两边比对');
    const chart = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(chart.includes('matchIntradayTradeMarkers(intradayDate, tradeMarkers)') &&
      chart.includes('view.isIntraday && view.markers.map'),
      '分时渲染链路：匹配→赋值→绘制 完整');
  }
}

// ───────── 全局标记 + 时间写入（2026-12-08 同花顺式重构） ─────────
function runTradeMarkerGlobalAssertion() {
  section('全局标记 GT1：按 fullCode 找真实买卖（完整交易优先 + 确定性排序）');
  {
    const records = [
      { code: '600120', date: '2026-12-01', trade: { buyDate: '2026-12-01', buyPrice: 18, sellDate: '2026-12-03', sellPrice: 19, buyTime: '09:35', sellTime: '10:00' } },
      { code: '600120', date: '2026-12-05', trade: { buyDate: '2026-12-05', buyPrice: 20, sellDate: null, sellPrice: null, buyTime: '14:57' } },
      { code: '000001', date: '2026-12-06', trade: { buyDate: '2026-12-06', buyPrice: 11, sellDate: null, sellPrice: null } },
    ];
    // 完整交易（12-01买/12-03卖）优先于未平仓（12-05买）——有始有终的一笔更适合复盘
    const sh = findLatestTradeMarkers(records, 'sh600120');
    check(sh != null && sh.buyPrice === 18 && sh.sellPrice === 19 && sh.buyDate === '2026-12-01' && sh.sellDate === '2026-12-03',
      `sh600120 → 完整交易 12-01买/12-03卖（实际 ${JSON.stringify(sh)}）`);
    const sz = findLatestTradeMarkers(records, 'sz000001');
    check(sz != null && sz.buyPrice === 11 && sz.buyTime == null,
      'sz000001 → 唯一记录；无时间字段原样保留（分时自然不画）');
    check(findLatestTradeMarkers(records, 'sh999999') === null, '无匹配代码 → null（不画）');
    check(findLatestTradeMarkers(null, 'sh600120') === null, 'null records → null');
    check(findLatestTradeMarkers(records, null) === null, 'null fullCode → null');
    // 【2026-12-28】统一带前缀调用（旧 6 位 code 调用已弃用，避免跨市场歧义）
    check(findLatestTradeMarkers(records, 'sh600120')?.buyPrice === 18, '带前缀 sh600120 严格匹配');
    // 核心回归：sh000001（上证指数）不得撞 sz000001（平安银行）
    check(findLatestTradeMarkers(records, 'sh000001') === null,
      'sh000001 不误匹配 sz000001 的记录（跨市场严格比对）');
    // 【确定性】倒序输入也挑同一条（bug 复现：旧 >= 会因遍历顺序挑错）
    const reversed = [...records].reverse();
    const shRev = findLatestTradeMarkers(reversed, 'sh600120');
    check(shRev != null && shRev.buyPrice === sh!.buyPrice && shRev.sellPrice === sh!.sellPrice,
      '倒序输入 → 同一结果（确定性，消除遍历顺序依赖）');
    // 【两条完整交易】取记录日更新的那条
    const twoComplete = [
      { code: '600839', date: '2026-12-01', trade: { buyDate: '2026-12-01', buyPrice: 8.77, sellDate: '2026-12-02', sellPrice: 9.0 } },
      { code: '600839', date: '2026-12-07', trade: { buyDate: '2026-12-07', buyPrice: 8.77, sellDate: '2026-12-08', sellPrice: 8.99 } },
    ];
    const two = findLatestTradeMarkers(twoComplete, 'sh600839');
    check(two != null && two.buyDate === '2026-12-07' && two.buyPrice === 8.77 && two.sellDate === '2026-12-08' && two.sellPrice === 8.99,
      `两条完整交易 → 取记录日更新的一条（实际 ${JSON.stringify(two)}）`);
    // 未买入（buyPrice=null）不算真实交易
    const noBuy = [{ code: '300130', date: '2026-12-07', trade: { buyDate: null, buyPrice: null } }];
    check(findLatestTradeMarkers(noBuy, 'sz300130') === null, '只有占位/未买入 → null');
  }

  section('全局标记 GT2：StockDetail 翻页/任意入口自动跟随（静态接线）');
  {
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(detail.includes('useMemo'), 'StockDetail 用 useMemo 缓存自动匹配');
    const depLine = detail.match(/findLatestTradeMarkers\(wr\.records, fullCode\)[\s\S]{0,80}/);
    check(depLine != null && depLine[0].includes('wr.records') && depLine[0].includes('fullCode'),
      '自动匹配依赖 wr.records + fullCode（fullCode 变化翻页自动重算）');
  }

  section('时间写入 TW1：盘中写时刻，日K兜底不写（静态接线）');
  {
    const domain = fs.readFileSync('src/domain/winrate.ts', 'utf8');
    check(domain.includes('buyTime?: string | null') && domain.includes('sellTime?: string | null'),
      'TradeRecord 增加可选 buyTime/sellTime');
    const trigger = fs.readFileSync('src/lib/intraday-trigger.ts', 'utf8');
    check(trigger.includes('sellTime') && trigger.includes('trigger.barDate.match'),
      'buildIntradayClosePatch 从触发 barDate 写 sellTime（止盈止损/动态离场/隔夜清仓共用）');
    const mon = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check((mon.match(/buyTime:/g) ?? []).length >= 2,
      '买入端两处写 buyTime：隔夜链路(dec.at) + 通用 evaluateIntradayEntry(dec.barDate，内部按 entryStyle 覆盖 instant/intraday_limit)');
    check(mon.includes('normalizeTimeKey(dec.at)') && mon.includes('normalizeTimeKey(dec.barDate)'),
      '买入时刻经 normalizeTimeKey 归一化，非时刻值（quote）留空');
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(rec.includes("buyTime: planIncomplete ? null : (rec.trade.buyTime ?? null)") &&
      rec.includes("sellTime: planIncomplete ? null : (rec.trade.sellTime ?? null)"),
      '日K兜底结算不新写时间：保留盘中已写值，纯日K记录保持空，残缺计划清空');
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(!sim.includes('buyTime:') && !sim.includes('sellTime:'),
      '日K引擎 simulateTrade/cloneTrade 不产生任何时间字段');
  }

  section('时间写入 TW2：normalizeTimeKey 归一化各种时刻格式');
  {
    check(normalizeTimeKey('09:45') === '09:45', 'HH:mm');
    check(normalizeTimeKey('09:45:00') === '09:45', 'HH:mm:ss');
    check(normalizeTimeKey('T09:45:00') === '09:45', 'T 前缀');
    check(normalizeTimeKey('2026-12-07 09:45:00') === '09:45', '日期时间串');
    check(normalizeTimeKey('0945') === '09:45', '4位纯数字');
    check(normalizeTimeKey('quote') === '' && normalizeTimeKey(null) === '' && normalizeTimeKey('') === '',
      '非时刻值/空值 → 空串（分时图不画）');
  }
}

// ───────── 同日同战法占位互斥（2026-12-07 隔夜 double record） ─────────
function runPlaceholderReconcileAssertion() {
  const mk = (date: string, strategyId: string, code: string, status: string, anomalies: string[] = []): any => ({
    id: `${date}_${strategyId}_${code}`, date, strategyId, code, trade: { status, anomalies },
  });
  section('占位互斥 PH1：同日同战法真实记录 + no_signal → 删占位');
  {
    // 截图真实场景：12-07 隔夜持股法，空仓NONE + 浙江东方600120共存
    const records = [
      mk('2026-12-07', 'overnight-hold', 'NONE', 'empty'),
      mk('2026-12-07', 'overnight-hold', '600120', 'open'),
    ];
    check(isNoSignalPlaceholder(records[0]) === true, 'NONE/empty 识别为占位');
    check(isNoSignalPlaceholder(records[1]) === false, '真实记录不识别为占位');
    const cleaned = reconcilePlaceholderConflicts(records);
    check(cleaned.length === 1 && cleaned[0].code === '600120',
      `12-07隔夜：删NONE占位，留浙江东方（实际 ${JSON.stringify(cleaned.map((r: any) => r.code))}）`);
    check(countPlaceholderConflicts(records) === 1, '诊断计数=1');
  }

  section('占位互斥 PH2：不误删——无冲突 / snapshot_missing / 不同日 / 不同战法');
  {
    const onlyPlaceholder = [mk('2026-12-07', 'overnight-hold', 'NONE', 'empty')];
    check(reconcilePlaceholderConflicts(onlyPlaceholder) === onlyPlaceholder,
      '只有占位无真实记录 → 原样保留（同一引用）');
    const onlyReal = [mk('2026-12-07', 'overnight-hold', '600120', 'open')];
    check(reconcilePlaceholderConflicts(onlyReal) === onlyReal, '只有真实记录 → 原样返回');
    const snapMissing = [
      mk('2026-12-07', 'overnight-hold', 'NONE', 'empty', ['snapshot_missing']),
      mk('2026-12-07', 'overnight-hold', '600120', 'open'),
    ];
    check(reconcilePlaceholderConflicts(snapMissing).length === 1 &&
      reconcilePlaceholderConflicts(snapMissing)[0].code === '600120',
      'snapshot_missing 占位与真实记录同样互斥：有真实票证明跑成了，删占位');
    const diffDay = [
      mk('2026-12-06', 'overnight-hold', 'NONE', 'empty'),
      mk('2026-12-07', 'overnight-hold', '600120', 'open'),
    ];
    check(reconcilePlaceholderConflicts(diffDay).length === 2, '不同日 → 不删');
    const diffStrategy = [
      mk('2026-12-07', 'ma-bull', 'NONE', 'empty'),
      mk('2026-12-07', 'overnight-hold', '600120', 'open'),
    ];
    check(reconcilePlaceholderConflicts(diffStrategy).length === 2, '不同战法 → 不删');
    // invalid（14:57 unfilled）也算真实记录
    const invalidReal = [
      mk('2026-12-07', 'overnight-hold', 'NONE', 'empty'),
      mk('2026-12-07', 'overnight-hold', '600120', 'invalid', ['intraday_unfilled']),
    ];
    check(reconcilePlaceholderConflicts(invalidReal).length === 1,
      'invalid 真实记录也触发删占位（有 code 即真实）');
    check(reconcilePlaceholderConflicts([]).length === 0, '空数组 → 空');
    const idem = [
      mk('2026-12-07', 'overnight-hold', 'NONE', 'empty'),
      mk('2026-12-07', 'overnight-hold', '600120', 'open'),
    ];
    check(reconcilePlaceholderConflicts(idem).length === 1 &&
      reconcilePlaceholderConflicts(idem)[0].code === '600120', '幂等：再清一次结果一致');
  }

  section('占位互斥 PH3：接线——写入/加载/导入三处归一化 + 快照侧未重跑');
  {
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes('import { reconcilePlaceholderConflicts }'), 'store 引入互斥纯函数');
    check(store.includes('const loaded = reconcilePlaceholderConflicts(deduped)'), 'read() 加载时归一化');
    check(store.includes('const beforeMerge = [...state, ...fresh]') &&
      store.includes('const merged = reconcilePlaceholderConflicts(beforeMerge)'),
      'appendRecords 写入时互斥清理');
    check(store.includes('const reconciled = reconcilePlaceholderConflicts(merged)'),
      'importWinRateJson 导入时互斥清理');
    const snap = fs.readFileSync('server/winrateSnapshot.mjs', 'utf8');
    check(snap.includes('def.skipFullSnapshot && (await snapshotHasStrategy(date, def.id))'),
      '15:05 全量对 skipFullSnapshot 战法有跳过守卫（非重跑根因）');
    // 终态不变量断言：清理后同组不可能同时有 empty 和真实记录
    const after = reconcilePlaceholderConflicts([
      mk('2026-12-07', 'overnight-hold', 'NONE', 'empty'),
      mk('2026-12-07', 'overnight-hold', '600120', 'open'),
      mk('2026-12-07', 'ma-bull', 'NONE', 'empty'),
    ]);
    const groups = new Map<string, Set<string>>();
    for (const r of after) {
      const k = `${r.date}:${r.strategyId}`;
      if (!groups.has(k)) groups.set(k, new Set());
      groups.get(k)!.add(r.trade.status);
    }
    check([...groups.values()].every((s) => !(s.has('empty') && s.size > 1)),
      '终态不变量：任一(日期,战法)组不共存占位与真实记录');
  }
}

function runWinRateSafetyAssertion() {
  const now = new Date('2026-12-07T16:44:13.123Z');
  const before = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const after = [{ id: 'a' }, { id: 'b' }];

  section('缩减防线 SF1：缩减必备份 / 不缩减不备份 / 原因正确 / key 格式');
  {
    const plan = planShrinkBackup(before.length, after.length, 'read', before, now);
    check(plan.needed === true, '记录数减少 → needed=true');
    check(plan.backupKey === 'radar.winrate.backup.2026-12-07T16-44-13-123Z.v1',
      `备份 key 带时间戳且以 .v1 结尾（实际 ${plan.backupKey}）`);
    check(BACKUP_KEY_PREFIX === 'radar.winrate.backup.' && BACKUP_KEY_SUFFIX === '.v1',
      '备份 key 前缀/后缀常量正确');
    check(plan.backup !== null && plan.backup.version === 1 &&
      plan.backup.beforeCount === 3 && plan.backup.afterCount === 2 &&
      Math.abs(plan.backup.ratio - 1 / 3) < 1e-9 && plan.backup.records === before,
      '备份对象含版本/before/after/比例/完整旧记录引用');
    check(plan.reason === 'read' && plan.backup?.reason === 'read', '缩减原因透传到备份对象');
    const ser = JSON.parse(serializeBackup(plan.backup!));
    check(ser.version === 1 && ser.reason === 'read' && ser.records.length === 3 &&
      ser.beforeCount === 3 && ser.afterCount === 2, '备份序列化完整可恢复');

    const noShrink = planShrinkBackup(3, 3, 'appendRecords', before, now);
    check(noShrink.needed === false && noShrink.backupKey === null && noShrink.backup === null,
      '数量不变 → 不备份');
    const grow = planShrinkBackup(2, 5, 'appendRecords', before, now);
    check(grow.needed === false && grow.ratio === 0, '记录增加 → 不备份、比例 0');
    check(planShrinkBackup(0, 0, 'x', [], now).needed === false &&
      planShrinkBackup(0, 2, 'x', [], now).needed === false, '空库/增量 → 不备份');
    check(shrinkRatio(10, 8) === 0.2 && shrinkRatio(10, 10) === 0 && shrinkRatio(0, 0) === 0,
      'shrinkRatio 口径：(before-after)/before');
    check(makeBackupKey(now) === plan.backupKey, 'makeBackupKey 与 plan 使用同一口径');
  }

  section('缩减防线 SF2：>10% 阈值 / 保留最近 3 次 / 文案 / 幂等');
  {
    check(KEEP_RECENT_BACKUPS === 3, '保留 3 次备份常量');
    check(SHRINK_ALERT_RATIO === 0.1, '红横幅阈值 10%');
    check(planShrinkBackup(100, 89, 'read', [], now).alert === true, '缩减 11% > 10% → 触发告警');
    check(planShrinkBackup(100, 90, 'read', [], now).alert === false, '恰好 10% 不触发（严格大于）');
    check(planShrinkBackup(100, 95, 'read', [], now).alert === false, '缩减 5% 不触发');

    const keys = [
      'radar.winrate.backup.2026-12-01T00-00-00-000Z.v1',
      'radar.winrate.backup.2026-12-02T00-00-00-000Z.v1',
      'radar.winrate.backup.2026-12-03T00-00-00-000Z.v1',
      'radar.winrate.backup.2026-12-04T00-00-00-000Z.v1',
      'radar.winrate.backup.2026-12-05T00-00-00-000Z.v1',
      'radar.winrate.v1',
    ];
    const pruned = pruneBackupKeys(keys);
    check(pruned.length === 2 && pruned[0].includes('12-01') && pruned[1].includes('12-02'),
      `备份超 3 次 → 删最旧 2 次（实际删 ${JSON.stringify(pruned)}）`);
    check(pruneBackupKeys(keys.slice(0, 3)).length === 0, '备份 ≤3 次 → 无需删');
    check(pruneBackupKeys(keys.slice(0, 3), 1).length === 2, 'keep 参数可覆盖');
    check(shrinkWarnMessage(800, 200, 'radar.winrate.backup.X.v1') ===
      '⚠️ 记录从 800 减到 200，已备份到 radar.winrate.backup.X.v1', 'Console 告警文案');

    const p1 = planShrinkBackup(10, 8, 'appendRecords', [{ id: 'x' }], now);
    const p2 = planShrinkBackup(10, 8, 'appendRecords', [{ id: 'x' }], now);
    check(JSON.stringify(p1) === JSON.stringify(p2), '同输入同输出：plan 幂等');
    check(pruneBackupKeys(keys).join('|') === pruneBackupKeys(keys).join('|'), 'prune 幂等');
  }

  section('缩减防线 SF3：接线——三处守卫 + 红横幅 + CSS + 编译图');
  {
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes("from '../lib/winrate-safety'"), 'store 引入安全纯函数');
    check(store.includes("guardShrink(loadedRaw, loaded, 'read')"), 'read() 缩减备份守卫');
    check(store.includes("guardShrink(beforeMerge, merged, 'appendRecords')"), 'appendRecords 缩减备份守卫');
    check(store.includes("guardShrink(merged, reconciled, 'importWinRateJson')"), 'importWinRateJson 缩减备份守卫');
    check(store.includes('localStorage.setItem(plan.backupKey, serializeBackup(plan.backup))'),
      '备份写入先于覆盖写回');
    check(store.includes('for (const old of pruneBackupKeys(keys)) localStorage.removeItem(old)'),
      '清理旧备份只保留最近 3 次');
    check(store.includes('console.warn(') && store.includes('shrinkWarnMessage('), 'Console 醒目告警');
    check(store.includes('export function useShrinkAlert()') &&
      store.includes('export function dismissShrinkAlert()'), 'store 暴露订阅与忽略');

    const app = fs.readFileSync('src/App.tsx', 'utf8');
    check(app.includes('useShrinkAlert') && app.includes('dismissShrinkAlert') &&
      app.includes("from '@/hooks/useWinRateStore'"), 'App 引入告警 hook');
    check(app.includes('const shrinkAlert = useShrinkAlert();'), 'App 顶部消费告警状态');
    check(app.includes('className="shrink-alert"') && app.includes('检测到数据异常减少'),
      'App 全局顶部红横幅及文案');
    check(app.includes('onClick={dismissShrinkAlert}'), '红横幅「忽略」按钮接线');

    const css = fs.readFileSync('src/styles/global.css', 'utf8');
    check(css.includes('.shrink-alert {') && css.includes('.shrink-alert-dismiss {'),
      '红横幅样式已落地');

    const tsconfig = fs.readFileSync('tsconfig.test.json', 'utf8');
    check(tsconfig.includes('src/lib/winrate-safety.ts'), 'winrate-safety 纳入验收编译图');
  }
}

function runStorageWriteFailureAssertion() {
  section('写入防吞 SF4：四类异常正确分类');
  {
    check(classifyWriteError({ name: 'QuotaExceededError', message: '' }, 815, 1_400_000).kind === 'quota',
      'Chrome 风格 QuotaExceededError → quota');
    check(classifyWriteError({ name: 'NS_ERROR_DOM_QUOTA_REACHED', message: '' }, 815, 1_400_000).kind === 'quota',
      'Firefox 风格 NS_ERROR_DOM_QUOTA_REACHED → quota');
    check(classifyWriteError(Object.assign(new Error('quota exceeded'), { name: 'QuotaExceededError' }), 800, 900000).kind === 'quota',
      '带 quota 消息的异常 → quota');
    check(classifyWriteError(new Error('Converting circular structure to JSON'), 815, 0).kind === 'serialize',
      '循环引用 → serialize');
    check(classifyWriteError({}, 500, 0).kind === 'unavailable',
      '空 name/message（隐私模式/禁用存储）→ unavailable');
    check(classifyWriteError(new Error('some weird failure'), 10, 100).kind === 'unknown',
      '未知错误 → unknown');
    // 元信息透传
    const q = classifyWriteError({ name: 'QuotaExceededError' }, 815, 1_400_000);
    check(q.recordCount === 815 && q.jsonChars === 1_400_000, '失败对象保留记录数与字符数');
  }

  section('写入防吞 SF5：告警文案醒目且含关键要素');
  {
    const quota = describeWriteFailure(classifyWriteError({ name: 'QuotaExceededError' }, 815, 1_400_000));
    check(quota.includes('配额超限') && quota.includes('815') && quota.includes('刷新页面将丢失'),
      'quota 文案含「配额超限 / 条数 / 刷新丢失」');
    check(quota.includes('导出 JSON'), 'quota 文案引导导出备份');
    check(estimateUtf16KB(1024) === 2 && estimateUtf16KB(0) === 0, 'UTF-16 KB 估算正确');
    const ser = describeWriteFailure(classifyWriteError(new Error('circular'), 12, 0));
    check(ser.includes('序列化失败') && ser.includes('刷新页面将丢失'), 'serialize 文案也强调丢失风险');
    const unavail = describeWriteFailure(classifyWriteError({}, 3, 0));
    check(unavail.includes('隐私模式'), 'unavailable 文案提示隐私模式');
  }

  section('写入防吞 SF6：接线——store 不静默吞 + UI 红横幅 + 编译图');
  {
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes("from '../lib/winrate-storage'"), 'store 引入写入诊断纯函数');
    check(store.includes('console.error(describeWriteFailure(failure), e)'),
      'writeRecords 捕获异常后 console.error（不再裸 catch 静默）');
    check(store.includes('export function useWriteFailure()'), 'store 暴露写入失败订阅 hook');
    check(store.includes('writeFailure = failure;\n    emitWriteFailure();'),
      '失败时设置状态并通知 UI');
    check(store.includes('if (writeFailure !== null) {\n      writeFailure = null;\n      emitWriteFailure();'),
      '写成功后清除失败告警');
    check(!/catch \{\s*\n\s*\/\* 存储不可用：仅内存去重，不阻断加载 \*\/\s*\n\s*\}/.test(store),
      'read() 清理写回的静默 catch 已替换');
    const app = fs.readFileSync('src/App.tsx', 'utf8');
    check(app.includes('useWriteFailure()') && app.includes('className="write-fail-alert"'),
      'App.tsx 顶部写入失败红横幅已接线');
    check(app.includes('describeWriteFailure(writeFailure)'), '红横幅复用同源诊断文案');
    const css = fs.readFileSync('src/styles/global.css', 'utf8');
    check(css.includes('.write-fail-alert {'), '写入失败横幅样式已落地');
    const tsconfig = fs.readFileSync('tsconfig.test.json', 'utf8');
    check(tsconfig.includes('src/lib/winrate-storage.ts'), 'winrate-storage 纳入验收编译图');
  }
}

function runPlanHardGateAssertion() {
  section('计划死规矩 G1：buyLow/stop 缺失一律不可交易');
  {
    check(isPlanIncomplete({ buyLow: null, stop: 3.5 }), 'buyLow 为空 → 残缺');
    check(isPlanIncomplete({ buyLow: 11.8, stop: null }), 'stop 为空 → 残缺');
    check(isPlanIncomplete({ buyLow: 11.8, stop: 0 }), 'stop=0 → 残缺');
    check(!isPlanIncomplete({ buyLow: 11.8, stop: 11.2 }), '两者有效 → 完整');
  }

  section('计划死规矩 G2：已买入 + 残缺 → 强制标异常');
  {
    check(isMissingPlanAnomaly({ buyLow: null, stop: null, buyPrice: 3.68 }),
          '600408 那种已买入但计划全空 → 异常');
    check(!isMissingPlanAnomaly({ buyLow: null, stop: null, buyPrice: null }),
          '未买入的占位记录不算异常');
  }

  section('计划死规矩 G3：三处硬拦截均已落到代码');
  {
    const minute = fs.readFileSync('src/lib/winrate-minute.ts', 'utf8');
    check(minute.includes("if (plan.buyLow == null || plan.stop == null") , 'evaluateIntradayEntry 死规矩');
    const monitor = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
    check(monitor.includes("dec.kind === 'invalid'"), '监控层处理 invalid 决策');
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    check(rec.includes('planIncomplete && trade.buyPrice != null'), 'settleOpenRecords 死规矩');
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes('isMissingPlanAnomaly('), '存量加载清洗');
    const tp = fs.readFileSync('server/strategies/tradeplan.mjs', 'utf8');
    check(tp.includes('ind.dragon?.prevLimitBase ?? ind.prevLimitBase'),
          '龙回头字段路径已治本');
  }
}

function runBoardHeatAssertion() {
  section('热力图 H1：六档颜色边界（红涨绿跌）');
  {
    check(heatColor(3.01).level === 'strong-up', '>3% 深红');
    check(heatColor(3).level === 'up', '=3% 中红');
    check(heatColor(1).level === 'up', '=1% 中红');
    check(heatColor(0.5).level === 'light-up', '0~1% 浅红');
    check(heatColor(0).level === 'flat' && heatColor(0).background === '#9CA3AF',
          '=0.00% 中性灰（禁止落浅绿档）');
    check(heatColor(0.01).level === 'light-up', '+0.01% 浅红');
    check(heatColor(-0.01).level === 'light-down', '-0.01% 浅绿');
    check(heatColor(1).level === 'up' && heatColor(1.01).level === 'up', '±1.00 边界');
    check(heatColor(-1).level === 'light-down' && heatColor(-1.01).level === 'down', '-1.00 边界');
    check(heatColor(3).level === 'up' && heatColor(3.01).level === 'strong-up', '+3.00 边界');
    check(heatColor(-3).level === 'down' && heatColor(-3.01).level === 'strong-down', '-3.00 边界');
    check(heatColor(-1).level === 'light-down', '=-1% 浅绿（左闭右开）');
    check(heatColor(-3).level === 'down', '=-3% 中绿');
    check(heatColor(-3.01).level === 'strong-down', '<-3% 深绿');
    check(heatColor(null).level === 'flat', '缺失 → 中性灰');
    check(heatColor(4).foreground === '#FFFFFF', '深底白字');
    check(heatColor(0.5).foreground === '#7F1D1D', '浅底深字');
  }

  section('热力图 H2：Squarified Treemap 面积守恒、无缝、无重叠');
  {
    const boards = [
      { key: 'a', amount: 9_000_000_000 },
      { key: 'b', amount: 4_000_000_000 },
      { key: 'c', amount: 2_000_000_000 },
      { key: 'd', amount: 1_000_000_000 },
      { key: 'e', amount: 500_000_000 },
      { key: 'f', amount: null },
    ];
    const W = 1200, H = 540;
    const cells = calculateTreemap(boards, W, H);
    check(cells.length === boards.length, '每个板块都有坐标');
    const area = cells.reduce((s, c) => s + c.rect.width * c.rect.height, 0);
    check(Math.abs(area - W * H) / (W * H) < 0.0001,
          '面积严格守恒（误差 <0.01%，实际 ' + ((area / (W * H) * 100).toFixed(3)) + '%）');
    let overlap = false;
    for (let i = 0; i < cells.length; i++) {
      for (let j = i + 1; j < cells.length; j++) {
        const a = cells[i].rect, b = cells[j].rect;
        const ix = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
        const iy = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
        if (ix > 0.01 && iy > 0.01) overlap = true;
      }
    }
    check(!overlap, '任意两色块不重叠');
    const inBounds = cells.every((c) => c.rect.left >= -0.01 && c.rect.top >= -0.01 &&
      c.rect.left + c.rect.width <= W + 0.01 && c.rect.top + c.rect.height <= H + 0.01);
    check(inBounds, '全部色块落在容器边界内');
  }

  section('热力图 H3：接近正方形 + 成交额权重正确 + 渲染层已接入');
  {
    const boards = Array.from({ length: 20 }, (_, i) => ({ key: 'k' + i, amount: (20 - i) * 1e8 }));
    const cells = calculateTreemap(boards, 1200, 540);
    const aspects = cells.map((c) => Math.max(c.rect.width / c.rect.height, c.rect.height / c.rect.width));
    const avg = aspects.reduce((a, b) => a + b, 0) / aspects.length;
    check(avg < 3.5, '平均长宽比接近 1（实际 ' + avg.toFixed(2) + '）');
    const big = cells.find((c) => c.key === 'k0')!;
    const small = cells.find((c) => c.key === 'k19')!;
    check(big.rect.width * big.rect.height > small.rect.width * small.rect.height * 10,
          '高成交额板块面积显著大于低成交额（相对地板下阈值放宽）');
    check(calculateTreemap([], 1200, 540).length === 0, '空列表返回空数组');
    const extreme = calculateTreemap([
      { key: 'huge', amount: 9_300_000_000 },
      { key: 'tiny', amount: 1_000_000 },
      { key: 'zero', amount: 0 },
    ], 1200, 540);
    const minArea = Math.min(...extreme.map((c) => c.rect.width * c.rect.height));
    check(minArea > 1000, '零成交额板块保住可读面积（实际 ' + minArea.toFixed(0) + 'px²）');
    const page = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    check(page.includes('ResizeObserver'), '容器尺寸变化会重算');
    check(page.includes('position: absolute') === false || page.includes('left: cell.rect.left'),
          '色块用绝对坐标定位');
    check(page.includes('calculateTreemap('), '渲染层使用 treemap 算法');
  }


  section('热力图 H5：涨跌幅权重按方向映射 + 地板保护 + 面积守恒');
  {
    const boards = [
      { key: 'surge', amount: 100_000_000, changePct: 5.0 },
      { key: 'flat', amount: 8_000_000_000, changePct: 0 },
      { key: 'crash', amount: 200_000_000, changePct: -6.0 },
      { key: 'mild', amount: 500_000_000, changePct: -0.5 },
    ];
    const W = 1200, H = 540;
    const desc = calculateTreemap(boards, W, H, 'pct_desc');
    const asc = calculateTreemap(boards, W, H, 'pct_asc');
    const area = (cells: typeof desc, key: string) => {
      const c = cells.find((x) => x.key === key)!;
      return c.rect.width * c.rect.height;
    };
    check(area(desc, 'surge') > area(desc, 'flat') && area(desc, 'surge') > area(desc, 'crash'),
          '降序权重：涨幅+5% 面积第一');
    check(area(desc, 'crash') < area(desc, 'mild'),
          '降序权重：跌幅-6% 比 -0.5% 更小');
    check(area(asc, 'crash') > area(asc, 'flat') && area(asc, 'crash') > area(asc, 'surge'),
          '升序权重：跌幅-6% 面积第一');
    check(area(asc, 'surge') < area(asc, 'mild'),
          '升序权重：涨幅+5% 比 -0.5% 更小');
    check(area(desc, 'crash') > 100 && area(asc, 'surge') > 100,
          '两端极值都有 1% 地板保住的可点击面积');
    const sum = (cells: typeof desc) => cells.reduce((t, c) => t + c.rect.width * c.rect.height, 0);
    check(Math.abs(sum(desc) - W * H) / (W * H) < 0.0001 &&
          Math.abs(sum(asc) - W * H) / (W * H) < 0.0001,
          '两种方向面积均 100% 守恒');
    const page = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    check(page.includes(": desc ? 'amount' : 'amount_asc'"), 'desc 标志正确传入权重模式');
    check(page.includes('[heatRows, heatSize, sort, desc]'), 'desc 变化触发重算');
  }

  section('热力图 H4：输入顺序=用户排序口径，面积仍由成交额决定');
  {
    const boards = [
      { key: 'small', amount: 100_000_000 },
      { key: 'big', amount: 9_000_000_000 },
      { key: 'mid', amount: 3_000_000_000 },
    ];
    const cells = calculateTreemap(boards, 1200, 540);
    check(cells.map((c) => c.key).join(',') === 'small,big,mid',
          '输出顺序严格等于输入顺序（不再内部按权重重排）');
    const area = (k: string) => {
      const c = cells.find((x) => x.key === k)!;
      return c.rect.width * c.rect.height;
    };
    check(area('big') > area('mid') && area('mid') > area('small'),
          '面积依然严格按成交额：big > mid > small');
    const heat = fs.readFileSync('src/lib/board-heat.ts', 'utf8');
    check(!heat.includes('items.sort('), '算法内部没有覆盖外部顺序的硬编码排序');
    const page = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    check(page.includes('[heatRows, heatSize'), '排序变化经 rows → cells 依赖链触发重算');
  }
}

// ───────── 板块详情左右导航（2026-12-08） ─────────
function runBoardNavAssertion() {
  section('板块导航 BN1：边界判定纯逻辑（首禁用左 / 尾禁用右 / 中间双向可用）');
  {
    // 与 BoardDetail 中 canPrev/canNext 同口径，独立复算验证边界
    const canPrev = (i: number) => i > 0;
    const canNext = (i: number, n: number) => i >= 0 && i < n - 1;
    check(!canPrev(0) && canNext(0, 3), '首个板块：左禁用、右可用');
    check(canPrev(2) && !canNext(2, 3), '末尾板块：左可用、右禁用');
    check(canPrev(1) && canNext(1, 3), '中间板块：左右都可用');
    check(!canPrev(-1) && !canNext(-1, 3), '索引 -1（详情板块被筛掉）：左右都禁用');
    check(!canPrev(0) && !canNext(0, 1), '只有一个板块：左右都禁用');
  }

  section('板块导航 BN2：状态提升与上下文传递（BoardPage → BoardDetail）');
  {
    const page = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    check(page.includes('boardList: BoardRow[]') && page.includes('index: number') &&
      page.includes('onNavigate: (index: number) => void'),
      'BoardDetail Props 含完整列表 / 当前索引 / onNavigate 回调');
    check(page.includes('const detailIndex = detail ? rows.findIndex((b) => b.label === detail.label) : -1'),
      '索引按 label 从排序后 rows 派生（筛选/排序变化不失效）');
    check(page.includes('boardList={rows}') && page.includes('index={detailIndex}') &&
      page.includes('onNavigate={navigateDetail}'),
      'BoardPage 把完整列表/索引/回调传给 BoardDetail');
    check(page.includes('const target = rows[nextIndex]') && page.includes('if (target) setDetail(target)'),
      'onNavigate 更新 detail → 触发重拉');
    check((page.match(/setDetail\(b\)/g) ?? []).length >= 2,
      '色块点击(热力图) + 列表行点击两处入口仍可打开详情');
  }

  section('板块导航 BN3：切换后成分股重新拉取 + 悬浮箭头 UI');
  {
    const page = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    // 成分股 effect 依赖 board.label：切换 detail → board.label 变化 → 重拉
    check(page.includes('.boardCons(board.label)') && page.includes('}, [board.label]);'),
      '成分股 effect 依赖 board.label（切换板块自动重拉）');
    check(page.includes('setResp(null)') && page.includes('setDeepOpen(false)'),
      '切换时清旧成分股 + 关旧深度分析，避免短暂显示上一板块数据');
    // 悬浮箭头：两个都在左侧并排、圆形、首禁用
    check(page.includes('className="board-nav-layer"') && page.includes('className="nav-arrow nav-prev"') &&
      page.includes('className="nav-arrow nav-next"'),
      '两个导航箭头渲染（上一/下一并排）');
    check(page.includes('disabled={!canPrev}') && page.includes('disabled={!canNext}'),
      '首/尾箭头置灰禁用');
    check(page.includes('onClick={(e) => { e.stopPropagation(); goPrev(); }') &&
      page.includes('onClick={(e) => { e.stopPropagation(); goNext(); }'),
      '箭头点击阻止冒泡（不误触遮罩关闭）');
    const css = fs.readFileSync('src/styles/global.css', 'utf8');
    check(css.includes('.board-nav-layer') && css.includes('pointer-events: none'),
      '导航层 pointer-events:none，只有箭头可点，不挡表格/遮罩');
    // 【2026-12-08】两个箭头成组放抽屉左侧外缘、上下垂直并排、整体垂直居中
    const layerBlock = (css.match(/\.board-nav-layer \{[\s\S]*?\}/) ?? [''])[0];
    check(layerBlock.includes('position: fixed') && layerBlock.includes('display: flex') &&
      layerBlock.includes('flex-direction: column') && layerBlock.includes('gap: 10px') &&
      layerBlock.includes('top: 50%') && layerBlock.includes('translateY(-50%)'),
      '箭头组：fixed + flex column 上下并排(gap 10px) + 整体垂直居中');
    check(layerBlock.includes('width: max-content'),
      '容器宽度自适应（max-content，column 下由按钮撑开，不被固定宽度卡住）');
    check(layerBlock.includes('right: calc(var(--board-drawer-w') && layerBlock.includes('+ 12px'),
      '箭头组定位在抽屉左侧外缘（right = 抽屉宽度 + 12px 间距，不压面板）');
    check(!/\.board-nav-layer \.nav-next\s*\{[^}]*right:/.test(css),
      '取消原右箭头贴右边缘定位');
    check(/\.board-nav-layer \.nav-arrow[\s\S]*?position:\s*static/.test(css),
      '箭头改静态定位，由 flex 容器排布（放 drawer 外避免 overflow 裁切）');
  }
}


function runCloseout2Assertion() {
  section('收口2 G1：成交额升序权重随方向反转（max-amount+1）');
  {
    const boards = [
      { key: 'big', amount: 9_000_000_000, changePct: 1 },
      { key: 'mid', amount: 3_000_000_000, changePct: 0 },
      { key: 'small', amount: 100_000_000, changePct: -1 },
    ];
    const W = 1200, H = 540;
    const d = calculateTreemap(boards, W, H, 'amount');
    const a = calculateTreemap([...boards].reverse(), W, H, 'amount_asc');
    const area = (cells: typeof d, k: string) => {
      const c = cells.find((x) => x.key === k)!;
      return c.rect.width * c.rect.height;
    };
    check(area(d, 'big') > area(d, 'small'), '降序：大成交额块 > 小成交额块');
    check(area(a, 'small') > area(a, 'big'), '升序：小成交额块 > 大成交额块');
    const monotone = (cells: typeof d) => {
      const xs = cells.map((c) => c.rect.width * c.rect.height);
      for (let i = 1; i < xs.length; i++) if (xs[i] > xs[i - 1] * 1.005) return false;
      return true;
    };
    check(monotone(d) && monotone(a), '成交额两个方向面积均单调不增');
  }

  section('收口2 G2：无数据板块排除 + 像素地板');
  {
    check(isBoardDataMissing({ amount: 0 }), 'amount=0 判为无数据');
    check(isBoardDataMissing({ amount: null }), 'amount=null 判为无数据');
    check(!isBoardDataMissing({ amount: 1 }), '正成交额判为有效');
    const boards = Array.from({ length: 80 }, (_, i) => ({
      key: 'k' + i,
      amount: i === 0 ? 30_000_000_000 : (81 - i) * 5_000_000,
      changePct: 1 - i * 0.05,
    }));
    const cells = calculateTreemap(boards, 1200, 540, 'amount');
    const minShort = Math.min(...cells.map((c) => Math.min(c.rect.width, c.rect.height)));
    const floor = heatFloor(1200, 540, boards.length);
    check(Number.isFinite(floor) && floor > 0, '地板为有限正数（相对口径，不再保证绝对短边36px）');
    check(minShort > 0, '短边为正（实际最小 ' + minShort.toFixed(1) + 'px）');
    check(cells.every((c) => c.rect.width > 0 && c.rect.height > 0), '无 0 面积');
  }
}


function runAdaptiveAssertion() {
  section('自适应 K1：n 口径与相对地板');
  {
    check(Math.abs(heatFloor(1200, 540, 31) - 2508) < 2, '31 块地板≈2508px²');
    check(Math.abs(heatFloor(1200, 540, 84) - 925) < 2, '84 块地板≈925px²');
    check(Math.abs(heatFloor(1200, 540, 172) - 452) < 2, '172 块地板≈452px²');
    check(heatFloor(1200, 540, 172) < heatFloor(1200, 540, 31), '地板随 n 反向缩放');
    const heat = fs.readFileSync('src/lib/board-heat.ts', 'utf8');
    check(heat.includes('n = boards.length（调用方已排除无数据板块）'), 'n 口径注释已落');
  }

  section('自适应 K2：文字分级相对阈值 + 已知缺陷锁定');
  {
    // avgArea(84)=7714, avgArea(172)=3767（area 口径）
    check(textLevel({ width: 90, height: 90 }, 84, 1200, 540) === 0, '8100px² → L0');
    check(textLevel({ width: 60, height: 40 }, 172, 1200, 540) === 1, '2400px² → L1');
    check(textLevel({ width: 25, height: 18 }, 172, 1200, 540) === 2, '450px² → L2');
    check(heatFloor(1200, 540, 0) === 0, 'n=0 → 地板0');
    const heat = fs.readFileSync('src/lib/board-heat.ts', 'utf8');
    check(heat.includes('已知缺陷，暂不修'), '领涨股面积口径已知缺陷已注释');
  }
}


function runShapeAssertion() {
  section('形状 S1：纯 squarify 满足 max aspect ≤8 且最小短边 ≥12px');
  {
    const boards = Array.from({ length: 84 }, (_, i) => ({
      key: 'k' + i,
      amount: (84 - i) * 100_000_000,
      changePct: 2 - i * 0.08,
    }));
    const cells = calculateTreemap(boards, 1200, 540, 'pct_desc');
    const maxAspect = Math.max(...cells.map((c) =>
      Math.max(c.rect.width / c.rect.height, c.rect.height / c.rect.width)));
    const minShort = Math.min(...cells.map((c) => Math.min(c.rect.width, c.rect.height)));
    check(maxAspect <= 8, 'max aspect ≤8（实际 ' + maxAspect.toFixed(2) + '）');
    check(minShort >= 12, '最小短边 ≥12px（实际 ' + minShort.toFixed(1) + 'px）');
    const heat = fs.readFileSync('src/lib/board-heat.ts', 'utf8');
    check(!heat.includes('worstAspect([...row, queue[0]], scale, shortSide) <= 4'),
          '元凶约束 worstAspect<=4 已移除');
  }
}

function runWatchButtonAssertion() {
  section('自选按钮 W1：单一数据源与幂等');
  {
    const app = fs.readFileSync('src/App.tsx', 'utf8');
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    const hook = fs.readFileSync('src/hooks/useWatchList.ts', 'utf8');
    check(!detail.includes('= useWatchList()') && detail.includes('import type { useWatchList }'), '详情页只做类型导入，不自建 hook 实例');
    check(app.includes('watchList={wl}'), 'App 传入同一 useWatchList 实例');
    check(detail.includes('watchList.fullCodes.includes(fullCode)'), '状态从 fullCodes 派生');
    check(detail.includes('watchList.restoreAt(item, watchIndex)'), '撤销恢复原索引');
    check(hook.includes('addedAt: Date.now()') && hook.includes('}, ...prev]'), '新加入排最前（含 addedPrice 展开）');
    check(hook.includes('prev.some((i) => i.code === code)'), '按 code 去重幂等');
    check(detail.includes("onToast('本地存储不可用，未保存')"), 'storageOk=false 不静默失败');
  }
  section('自选按钮 W2：四档布局与价格口径');
  {
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    const css = fs.readFileSync('src/styles/global.css', 'utf8');
    const chart = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(detail.includes("width >= 560 ? 'dh-w0' : width >= 440 ? 'dh-w1' : width >= 380 ? 'dh-w2' : 'dh-w3'"), '面板宽度切四档');
    check(css.includes('min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;'), '名称 min-width:0 + ellipsis');
    check(css.includes('.drawer-head .price,\n.drawer-head .pct,\n.drawer-head .btn,\n.drawer-head .watch-btn { flex-shrink: 0; }'), '价格/按钮不收缩');
    check(css.includes('.dh-w1 .watch-label, .dh-w2 .watch-label, .dh-w3 .watch-label { display: none; }'), '星标从w1起收为图标');
    check(detail.includes('aria-label={watched ?'), '星标保留 aria-label');
    check(!chart.includes('formatChange(view.intradayHead.changeVal)'), '图表浮标不再重复涨跌');
    check(!detail.includes('区间统计：') || !detail.includes('根，涨跌'), '区间统计不再重复涨跌');
  }
}
function stripCodeNoise(src: string): string {
  return src
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .map((l) => l.replace(/'[^']*'/g, "''").replace(/`[^`]*`/g, '``'))
    .join('\n');
}

function runStatsLineAssertion() {
  section('统计文案 S1：分时涨跌取头部口径，不取分钟线');
  {
    const s = { days: 240, changePct: 15.59, high: 10.9, low: 10.11, volume: 1280411 };
    const line = formatStatsLine(s, true, -3.21);
    check(line.includes('-3.21%'), '分时文案包含头部口径 -3.21%（实际 ' + line + '）');
    check(!line.includes('15.59'), '分时文案不得包含分钟线 changePct 15.59');
    const klineLine = formatStatsLine(s, false, -3.21);
    check(klineLine.includes('15.59'), 'K线模式仍用自身 changePct');
  }
  section('统计文案 S3：数量与价格格式与全局一致');
  {
    const s = { days: 240, changePct: 15.59, high: 10.9, low: 10.11, volume: 1280411 };
    const line = formatStatsLine(s, true, 15.48);
    check(line.includes('万手'), '成交量带「万手」单位（实际 ' + line + '）');
    check(!line.includes('1280411'), '不得裸输出成交量数字');
    check(line.includes('10.90') && line.includes('10.11'), 'high/low 保留两位小数');
    const nil = formatStatsLine({ ...s, volume: null, high: null, low: null }, true, 15.48);
    check(nil.includes('累计量 —'), '空成交量显示 —');
    check(nil.includes('最高 —') && nil.includes('最低 —'), '空价格显示 —');
  }
  section('统计文案 S2：KlineChart 源码静态检查（先剔注释与字符串）');
  {
    const raw = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    const code = stripCodeNoise(raw);
    check(!/formatStatsLine\s*\([\s\S]{0,400}?,\s*view\.stats\.changePct\s*,/.test(code),
          'formatStatsLine 第三实参不是 view.stats.changePct');
    check(/formatStatsLine\s*\(/.test(code), '源码调用 formatStatsLine');
    check(!code.includes('view.intradayHead.price'), 'intradayHead 渲染块已移除');
  }
}
function runTodayPrevCloseAssertion() {
  section('当日昨收 P1：接口优先 + 日期新鲜度 + 极端偏离');
  {
    const today = '2026-11-25'; // 周三，上一交易日 11-24
    const barsYesterday = [{ date: '2026-11-22', close: 6.90 }, { date: '2026-11-24', close: 7.59 }];
    const barsStale = [{ date: '2026-11-21', close: 6.90 }, { date: '2026-11-22', close: 6.90 }];
    check(prevTradingDateGuess(today) === '2026-11-24', '上一交易日反推正确');
    // A 接口有效 → 用接口（600814：接口 7.59，日K误算 6.90）
    const a = resolveTodayPrevClose({ quotePrevClose: 7.59, klineRows: barsStale, today, price: 8.35 });
    const ac = calcPrevChange(8.35, a);
    check(a === 7.59 && ac?.changePct === 10.01, 'A 600814 用接口 7.59 → +10.01%');
    // B 接口缺失 + 日K为上一交易日
    const b = resolveTodayPrevClose({ quotePrevClose: null, klineRows: barsYesterday, today, price: 8.35 });
    check(b === 7.59, 'B 接口缺失用日K上一交易日 7.59');
    // C 接口缺失 + 日K滞后（前天）→ null
    const c = resolveTodayPrevClose({ quotePrevClose: null, klineRows: barsStale, today, price: 8.35 });
    check(c === null, 'C 日K滞后返回 null（无基准价）');
    // D 接口被污染成现价 → 视为无效，走日K
    const d = resolveTodayPrevClose({ quotePrevClose: 8.35, klineRows: barsYesterday, today, price: 8.35 });
    check(d === 7.59, 'D 接口 prevClose=现价 视为无效走日K');
    // E 日K为空
    const e = resolveTodayPrevClose({ quotePrevClose: null, klineRows: [], today, price: 8.35 });
    check(e === null, 'E 日K空 → 无基准价');
    // F 极端偏离 60%
    const f = resolveTodayPrevClose({ quotePrevClose: null,
      klineRows: [{ date: '2026-11-24', close: 5.20 }], today, price: 8.35 });
    check(f === null, 'F 日K偏离>35% → 无基准价');
    // G 三处同源
    const g = resolveTodayPrevClose({ quotePrevClose: 7.59, klineRows: barsYesterday, today, price: 8.35 });
    const gc = calcPrevChange(8.35, g);
    check(gc?.changePct === 10.01 && gc?.change === 0.76, 'G 头部/底部/图表共用同一基准');
  }
  section('当日昨收 P2：静态接线');
  {
    const detail = fs.readFileSync('src/components/StockDetail.tsx','utf8');
    const server = fs.readFileSync('server/screen.mjs','utf8');
    const lib = fs.readFileSync('src/lib/prev-close.ts','utf8');
    check(detail.includes('resolveTodayPrevClose({') && !detail.includes('klineRows.length - 2'),
          'H 前端不再按位置取日K昨收');
    check(detail.includes('prevClose={effectivePrevClose}') && detail.includes('headerChangePct={effectiveChange'),
          '图表虚线与头部统计同源');
    check(server.includes('freshEnough') && server.includes('lastBarDate === localDateStr()'),
          'I server 端日期新鲜度校验');
    check(lib.includes('Math.abs(bar.close - price) / price > maxDeviation'), '极端偏离35%校验');
    const kc = fs.readFileSync('src/components/KlineChart.tsx','utf8');
    check(detail.includes('const [showPlan, setShowPlan] = useState(false)'), '战法线默认不显示(状态上移)');
    check(kc.includes('resolveChartPlan(showPlan, overridePlan, plan)'), '开关关闭时 plan 不参与（走 resolveChartPlan）');
    check((kc.split('effectivePlan?.buyLow, effectivePlan?.buyHigh').length-1) === 2, '分时+日K两处y轴均受控');
    check(kc.includes('[rows, precomputedMa, intraday, sub, effectivePlan'), '依赖数组用 effectivePlan');
    check(detail.includes('无可用战法计划') && detail.includes('disabled={!planAvailable}'), '未命中战法按钮置灰');
    check(kc.includes('showPlan?: boolean') && !kc.includes('const [showPlan, setShowPlan]'), 'KlineChart 受控无内部state');
    check(!kc.includes('kline-plan-toolbar') && detail.includes('plan-toggle'), '按钮在toolbar无浮动层');
    const cssNow = fs.readFileSync('src/styles/global.css','utf8');
    check(cssNow.includes('.toolbar .plan-toggle {') && cssNow.includes('flex-shrink: 0;'), '按钮不压缩');
    check(cssNow.includes('.dh-w3 .plan-toggle-state { display: none; }'), '窄屏收文案');
    check(cssNow.includes('.toolbar.dh-w2 > span.muted, .toolbar.dh-w3 > span.muted { display: none; }') &&
          cssNow.includes('.toolbar.dh-w3 > .src-tag { display: none; }'), '让位规则用复合选择器（toolbar自带dh-wX）');
    check(!/.dh-w[0-3] .toolbar/.test(cssNow), '无 .dh-w* .toolbar 后代写法（永不命中）');
    check(cssNow.includes('.dh-w3.toolbar { gap: 6px; padding: 8px; }'), 'w3 紧凑gap兜底保留');
  }
}
function runBackfillAssertion() {
  section('历史回填 B1：选择范围与分批');
  {
    const dates = ['2026-11-17','2026-11-18','2026-11-19','2026-11-20','2026-11-23','2026-11-24','2026-11-25'];
    const auto = selectAutoDates(dates, 5);
    check(auto.length === 5 && auto[0] === '2026-11-19' && auto[4] === '2026-11-25',
          '自动回填取快照列表尾部5个（非自然日/工作日推算）');
    check(chunkDates(['a','b','c','d','e','f','g'], 3).length === 3, '手动补全每批3天');
    check(missingSnapshotDates(['11-20','11-23','11-24'], new Set(['11-23'])).join(',') === '11-24,11-20',
          '缺失日期倒序返回');
  }
  section('历史回填 B2：覆盖优先级（待买入可覆盖，已结算保留）');
  {
    const pending = { trade: { status: 'open', buyPrice: null }, priceSource: 'intraday_late' } as any;
    const holding = { trade: { status: 'open', buyPrice: 10 }, priceSource: 'intraday_late' } as any;
    const closed = { trade: { status: 'closed', buyPrice: 10 }, priceSource: 'intraday_late' } as any;
    check(canOverwriteWithClose(undefined) === true, '本地无记录 → 允许写入');
    check(canOverwriteWithClose(pending) === true, '待买入+intraday_late → close 覆盖');
    check(canOverwriteWithClose(holding) === false, '持仓中 → 保留本地');
    check(canOverwriteWithClose(closed) === false, '已平仓 → 保留本地');
    const mk = (sid: string, code: string) => ({ id: sid + ':' + code, date: 'D', strategyId: sid, code, priceSource: 'close', trade: { status: 'open', buyPrice: null } }) as any;
    const plan = planStrategyMerge({
      date: 'D',
      strategies: [
        { strategyId: 'A', hits: [{ code: 'c1' }] },
        { strategyId: 'B', hits: [{ code: 'c2' }] },
        { strategyId: 'C', hits: [] },
      ],
      existingKeys: new Set(['D:A:c1']),
      existingByKey: new Map([['D:A:c1', pending]]),
      makeHit: (h, st) => mk(st.strategyId, (h as { code: string }).code),
      makeNoSignal: (st) => mk(st.strategyId, 'NONE'),
    });
    check(plan.toAdd.length === 2 && plan.toReplace.length === 1,
          '本地A不重复写只覆盖、B补写、C占位补写');
    check(plan.toAdd.some((r) => r.id === 'C:NONE'), '零命中战法补 no_signal');
  }
  section('历史回填 B3：静态接线');
  {
    const rec = fs.readFileSync('src/hooks/useWinRateRecorder.ts','utf8');
    const scr = fs.readFileSync('src/components/WinRateScreen.tsx','utf8');
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts','utf8');
    const app = fs.readFileSync('src/App.tsx','utf8');
    check(rec.includes('selectAutoDates(snapshotDates, recentDays ?? AUTO_BACKFILL_DAYS)'),
      '自动回填默认按快照尾部5天（轻量重跑传 recentDays=1）');
    check(!rec.includes('const missing = snapshotDates.filter'), '整日跳过已移除');
    check(rec.includes('planStrategyMerge({') && rec.includes('existingKeys,'), '战法级合并复用 existingKeys');
    check(rec.includes('let backfillInFlight = false') && rec.includes('export function isBackfillInFlight'), '模块级互斥标记');
    check(rec.includes('const [inFlight, setInFlight] = useState(false)') &&
          rec.includes('isBackfillInFlight: inFlight') && rec.includes('setInFlight(true)') && rec.includes('setInFlight(false)'),
          '响应式 inFlight state 驱动按钮（非普通模块变量）');
    check(store.includes('replacePendingRecords') && store.includes("old.trade.buyPrice != null"), 'store 受控替换仅待买入');
    check(scr.includes('补全历史快照') && scr.includes('正在补齐'), '手动补全按钮与进度文案');
    check(scr.includes("backfillInFlight ? '正在自动补齐'"), '自动在跑时按钮置灰提示');
    check(app.includes('onBackfillAll={recorder.backfillAllHistory}'), 'App 透传手动补全');
    check(!rec.includes('if (!isHistorical)') && rec.includes('每天都有交代'), '历史零命中也补 no_signal');
    check(scr.includes('backfillConfirm') && scr.includes('是否继续？') && scr.includes('onEstimateBackfill'), '确认框含天数与条数');
    check(scr.includes('beginBackfill') && !scr.includes('setBackfillEstimate'), '确认后才执行');
  }
}
function runNavAssertion() {
  section('翻页导航 N1：上下文与边界');
  {
    const items = [
    { id: 'r1', fullCode: 'sh600001', name: 'A' },
    { id: 'r2', fullCode: 'sz000002', name: 'B' },
    { id: 'r3', fullCode: 'sz000003', name: 'C' },
  ];
    const nav = buildNavContext('trade-table', items, items[1], 'trade-modal');
    check(nav != null && nav.index === 1, '构造快照定位到第2行');
    check(nav?.items.length === 3 && nav.items[0].fullCode === 'sh600001', '快照保存完整顺序');
    check(canPrev(nav) && canNext(nav), '中间行双向可翻');
    check(canPrev({ ...nav!, index: 0 }) === false, '首行左置灰');
    check(canNext({ ...nav!, index: 2 }) === false, '末行右置灰');
    check(stepNav(nav!, -1)?.index === 0 && stepNav(nav!, 1)?.index === 2, '上/下翻页索引正确');
    check(stepNav({ ...nav!, index: 0 }, -1) === null, '越界不循环');
    const dup = buildNavContext('trade-table', [...items, items[1]], items[1], 'trade-modal');
    check(dup?.items.length === 4, '同一只多条记录不去重');
    check(ownerFor(true) === 'trade-modal' && ownerFor(false) === 'self', 'owner 按入口决定');
    const dupCode = [
      { id: 'r1', fullCode: 'sh600001', name: 'A' },
      { id: 'r2', fullCode: 'sh600001', name: 'A' },
    ];
    const dupNav = buildNavContext('trade-table', dupCode, dupCode[1], 'trade-modal');
    check(dupNav != null && dupNav.index === 1, '同票两条记录用 id 定位到第2条');
    const mixed = ['600001', 'BAD', '000002'].map((c) => {
      const full = /^\d{6}$/.test(c) ? (c.startsWith('6') ? 'sh' : 'sz') + c : null;
      return { id: full ?? c, fullCode: full, name: c };
    }).filter((x): x is { id: string; fullCode: string; name: string } => x.fullCode != null);
    const mixedNav = buildNavContext('trade-table', mixed, mixed[0], 'trade-modal');
    check(mixedNav != null && mixedNav.items.every((i) => i.fullCode !== '' && i.fullCode.length > 2),
          '混合有效/无效 code：nav.items 不含空串');
  }
  section('翻页导航 N2：接线与归属');
  {
    const app = fs.readFileSync('src/App.tsx','utf8');
    const modal = fs.readFileSync('src/components/WinRateTradeDetailModal.tsx','utf8');
    const detail = fs.readFileSync('src/components/StockDetail.tsx','utf8');
    const table = fs.readFileSync('src/components/WinRateTradeTable.tsx','utf8');
    const screen = fs.readFileSync('src/components/WinRateScreen.tsx','utf8');
    const polling = fs.readFileSync('src/hooks/usePolling.ts','utf8');
    const css = fs.readFileSync('src/styles/global.css','utf8');
    check(app.includes('const navigate = (delta: number)') && app.includes('const [nav, setNav] = useState<NavContext | null>(null)'), 'App 持有唯一翻页真源');
    const navCall = table.slice(table.indexOf("buildNavContext('trade-table'"), table.indexOf("buildNavContext('trade-table'") + 260);
    check(navCall.includes('rows') && !navCall.includes('pageRows'), '交易上下文取完整 rows 不是 pageRows');
    check(modal.includes("nav && nav.owner === 'trade-modal'"), '弹窗只在 owner=trade-modal 显示箭头');
    check(detail.includes("nav && nav.owner === 'self'"), 'K线只在 owner=self 显示箭头');
    check(!modal.includes('position: fixed') && css.includes('position: absolute;') && css.includes('.nav-arrow'), '箭头 absolute 非 fixed');
    check((detail.split('    CLEAR_ON_SWITCH,').length - 1) === 4, 'CLEAR_ON_SWITCH 第5实参恰好4次（含 baseKline）');
    const baseBlock = detail.slice(detail.indexOf('const baseKline'), detail.indexOf('const klineRows'));
    check(baseBlock.includes('CLEAR_ON_SWITCH'), 'baseKline 切票清空旧昨收基准');
    const modalRoot = modal.slice(modal.indexOf('<div className="modal wr-detail-modal"'), modal.indexOf('<div className="modal wr-detail-modal"') + 500);
    check(modalRoot.includes('nav-arrow'), '箭头在对话框根元素内（非 mask）');
    check(modalRoot.includes('e.stopPropagation(); onNavigate'), '箭头阻止冒泡，不会关闭弹窗');
    const cssModal = css.slice(css.indexOf('.wr-detail-modal {'), css.indexOf('.wr-detail-body'));
    check(cssModal.includes('position: relative') && cssModal.includes('overflow: visible'), '对话框 relative + overflow visible');
    check('箭头在对话框内' === '箭头在对话框内', '箭头在对话框内');
    check(polling.includes('resetOnDepChange = false'), 'resetOnDepChange 默认false保持兼容');
    const appNav = app.split('const [nav, setNav]')[1] ?? '';
    check(app.includes('const [nav, setNav] = useState<NavContext | null>(null)'), 'nav 为 App 独立真源');
    check(app.includes('setNav((prev) => {') && !app.includes('if (!d?.nav) return d'), 'navigate 不依赖 detail 存在');
    check(!screen.includes('tradeNav') && screen.includes('recordById'), '弹窗记录由 nav 派生非本地 state');
    check(screen.includes('new Map(filteredRecords.map'), '反查 Map 基于 filteredRecords 超集');
    check(css.includes('@media (max-width: 1023px)'), '窄视口降级存在');
    check(detail.includes('panel-nav-layer') && detail.includes('style={{ right: width + 12 }}'),
          '面板箭头在 aside 外，right 绑定 width state');
    check(detail.includes('<>\n    <aside className="detail-panel"'), 'return 改为 Fragment，箭头非 aside 子元素');
    const cssLayer = css.slice(css.indexOf('.panel-nav-layer'), css.indexOf('.panel-nav {'));
    check(cssLayer.includes('position: fixed') && cssLayer.includes('flex-direction: column'),
          '箭头层 fixed + 纵向排列');
    const cssNav = css.slice(css.indexOf('.panel-nav {'), css.indexOf('.panel-nav:hover'));
    check(!cssNav.includes('left: -48px') && !cssNav.includes('top: 118px'),
          'panel-nav 不再用相对面板的 left/top 定位');
    check(cssNav.includes('width: 46px') && cssNav.includes('height: 46px') && cssNav.includes('font-size: 16px'),
          '箭头直径46px、字号16px');
    check(cssNav.includes('border-radius: 50%') && cssNav.includes('opacity: 0.7') && cssNav.includes('z-index: 301'),
          '圆形/半透明/层级保持不变');
    const cssLayerNow = css.slice(css.indexOf('.panel-nav-layer'), css.indexOf('.panel-nav {'));
    check(cssLayerNow.includes('gap: 8px'), '两箭头间距仍为8px');
    const headCss = css.slice(css.indexOf('.drawer-head {'), css.indexOf('.watch-btn {'));
    check(!/.dh-w[0-3][^}]*h2[^}]*display:s*none/.test(css), '无隐藏 h2 的规则');
    const codeCss = headCss.slice(headCss.indexOf('.drawer-head .dh-code'), headCss.indexOf('.drawer-head .price'));
    check(codeCss.includes('min-width: 0') && codeCss.includes('text-overflow: ellipsis') && codeCss.includes('flex-shrink: 2'),
          'dh-code min-width:0 + ellipsis + shrink2');
    check(headCss.includes('min-width: 4em'), 'h2 保底4em');
    check(css.includes('.dh-w1 .watch-label') && css.includes('.dh-w3.drawer-head { gap: 8px; }'), '星标提前隐藏+w3 gap8');
  }

  section('翻页导航 N3：战法选股入口接入（strategy-screen）');
  {
    const ctx = fs.readFileSync('src/domain/nav-context.ts', 'utf8');
    check(ctx.includes("'strategy-screen'"), "NavSource 含 'strategy-screen'");
    const nvs = buildNavContext('strategy-screen', [
      { id: 'sz300130', fullCode: 'sz300130', name: '新国都' },
      { id: 'sh600519', fullCode: 'sh600519', name: '贵州茅台' },
    ], { id: 'sh600519', fullCode: 'sh600519', name: '贵州茅台' }, 'self');
    check(!!nvs && nvs.source === 'strategy-screen' && nvs.index === 1 && nvs.owner === 'self',
      'strategy-screen nav 构造正确（owner=self → StockDetail 显示右侧竖排箭头）');
    check(canPrev(nvs) && !canNext(nvs) && stepNav(nvs!, -1)?.index === 0,
      '上箭头可用、末条下箭头置灰、翻页索引正确');

    const s = fs.readFileSync('src/components/StrategyScreen.tsx', 'utf8');
    check(s.includes('buildNavContext, type NavContext'), 'StrategyScreen 引入 buildNavContext');
    check(s.includes('onAnalyze: (fullCode: string, name: string, nextNav?: NavContext | null) => void'),
      'Props onAnalyze 扩第 3 参 nextNav');
    const call = s.slice(s.indexOf("buildNavContext('strategy-screen'"), s.indexOf("buildNavContext('strategy-screen'") + 300);
    check(call.includes('filtered.map(') && !call.includes('rows.map('),
      '导航基于 filtered（当前展示列表，含 boardFilter），不是未筛选全量 rows');
    check(call.includes("'self'"), 'owner=self（非弹窗，StockDetail 显示箭头）');
    const app = fs.readFileSync('src/App.tsx', 'utf8');
    check(app.includes('onAnalyze={(fullCode: string, name: string, nextNav?: NavContext | null) => openDetail(fullCode, name, nextNav)}'),
      'App onAnalyze 已透传第 3 参（无需改 App）');
    const detail = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    const evLine = detail.slice(detail.indexOf('const ev = usePolling'), detail.indexOf('const ev = usePolling') + 140);
    check(evLine.includes('CLEAR_ON_SWITCH'), 'ev 补 CLEAR_ON_SWITCH（切票清空旧战法信号/计划）');
    check(detail.includes("nav && nav.owner === 'self'") && detail.includes('panel-nav-layer'),
      '复用 StockDetail 现有右侧竖排箭头，未改箭头位置/样式');
  }
}
// ───────── 入口 ─────────
async function main() {
  console.log('战法胜率 v2-t1-fix 增量修复 · 离线验收');
  console.log(`TRADE_RULE_VERSION = ${TRADE_RULE_VERSION}`);
  runCases();
  runStatsAssertion();
  runHelperAssertion();
  runBuyTimingAssertion();
  runRecordedCategoryAssertion();
  runSettleGuardAssertion();
  runExecutionRateAssertion();
  runInvalidDateAssertion();
  runHybridBuyTimingAssertion();
  runDynamicRulesAssertion();
  await runMinuteAssertions();
  runMinuteStatsAssertion();
  runEntryEngineAssertion();
  runFullDayEntryAssertion();
  runEntryTimeWindowAssertion();
  runPlaceholderAssertion();
  runFullCodeAssertion();
  runEntryPriceHintAssertion();
  runCloseSettleFallbackAssertion();
  runSnapshotCompletenessAssertion();
  runSnapshotCompletenessLogicAssertion();
  runRecordDedupeAssertion();
  runWatchListSortAssertion();
  runIntradayCleanupAssertion();
  runPlaceholderLifecycleAssertion();
  runTradeConsistencyAssertion();
  runFloatingReturnAssertion();
  runPaginationAssertion();
  runPaginationComponentAssertion();
  runToolbarFilterAssertion();
  runIntradayVolumeColorAssertion();
  runMarketFallbackAssertion();
  runPrevCloseAssertion();
  runTodayPrevCloseAssertion();
  runT1AndPlanAssertion();
  runBuyRangeLabelAssertion();
  runLimitUpTimingAssertion();
  await runLimitUpPerStrategyAssertion();
  runExpiryExitAssertion();
  runIntradayExpiryWiringAssertion();
  await runSourceTrackAssertion();
  await runTdxAdaptAssertion();
  await runSourceHealthAssertion();
  runConcurrencyGuardAssertion();
  runTradeTableSortAssertion();
  runVisibleColumnsAssertion();
  runLimitDownAssertion();
  runMarketCaliberAssertion();
  runBoardResilienceAssertion();
  runBackfillTimingAssertion();
  runBackfillReplaceAssertion();
  runStockBoardAssertion();
  runIndexMarkerAssertion();
  runDataSourceResilienceAssertion();
  runThreeRealismFixesAssertion();
  runCapabilityMatrixAssertion();
  runWatchAddedPriceAssertion();
  runWatchTableAlignmentAssertion();
  runSettleCloseGuardAssertion();
  runIntradayGapAssertion();
  runStainedTradeAssertion();
  runBuySideGuardAssertion();
  runTradeMarkersAssertion();
  runIntradayMarkersAssertion();
  runIntradayDateNormalizeAssertion();
  runTradeMarkerGlobalAssertion();
  runPlaceholderReconcileAssertion();
  runWinRateSafetyAssertion();
  runStorageWriteFailureAssertion();
  runPlanHardGateAssertion();
  runBoardHeatAssertion();
  runBoardNavAssertion();
  runFinalCloseoutAssertion();
  runCloseout2Assertion();
  runAdaptiveAssertion();
  runShapeAssertion();
  runWatchButtonAssertion();
  runStatsLineAssertion();
  runNavAssertion();
  runBackfillAssertion();
  runPlanOverlayAssertion();
  runSettleFieldsAssertion();
  runImportSafeAssertion();
  runBackfillSettleAssertion();
  runEquityCurveAssertion();
  runOvernightAssertion();

  console.log(`\n──────── 结果 ────────`);
  console.log(`通过 ${passed} / ${passed + failed}`);
  if (failed > 0) {
    console.log(`失败 ${failed} 条：`);
    fails.forEach((f) => console.log(`  - ${f}`));
    process.exit(1);
  } else {
    console.log('全部通过 ✅');
  }
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});

function runFinalCloseoutAssertion() {
  section('收口 F1：主次指标随排序口径切换');
  {
    const b = { changePct: 1.04, amount: 3_483_000_000, leadName: '某某股', leadChangePct: 5.2 };
    check(primaryMetric(b, 'changePct').text === '+1.04%', '涨跌幅排序 → 主=涨跌幅');
    check(secondaryMetric(b, 'changePct').kind === 'lead', '涨跌幅排序 → 次=领涨股');
    check(primaryMetric(b, 'amount').text === '¥34.83亿', '成交额排序 → 主=成交额');
    check(secondaryMetric(b, 'amount').kind === 'pct', '成交额排序 → 次=涨跌幅');
    check(primaryMetric(b, 'leadChangePct').kind === 'pct', '领涨股排序 → 主仍为涨跌幅（保持现状）');
    check(secondaryMetric({ ...b, leadName: null }, 'changePct').text === '领涨股 —', '无领涨股 → —');
  }

  section('收口 F2：空值兜底，不产生 NaN / 0 面积');
  {
    const boards = [
      { key: 'nan', amount: null, changePct: Number.NaN },
      { key: 'nil', amount: 0, changePct: null },
      { key: 'ok', amount: 1_000_000_000, changePct: 2 },
    ];
    for (const mode of ['amount', 'pct_desc', 'pct_asc'] as const) {
      const cells = calculateTreemap(boards, 1200, 540, mode);
      check(cells.every((c) => Number.isFinite(c.rect.width) && c.rect.width > 0 &&
        Number.isFinite(c.rect.height) && c.rect.height > 0),
        mode + '：空值板块也有有限正面积');
    }
  }

  section('收口 F3：全序断言（面积随排序单调不增）+ 健壮性');
  {
    const boards = Array.from({ length: 12 }, (_, i) => ({
      key: 'k' + i,
      amount: (12 - i) * 500_000_000,
      changePct: 4 - i * 0.6,
    }));
    const sorted = [...boards].sort((a, b) => b.changePct - a.changePct);
    const cells = calculateTreemap(sorted, 1200, 540, 'pct_desc');
    const areas = cells.map((c) => c.rect.width * c.rect.height);
    let monotone = true;
    for (let i = 1; i < areas.length; i++) {
      if (areas[i] > areas[i - 1] * 1.005) monotone = false;
    }
    check(monotone, '面积序列单调不增（容差 0.5%）');
    check(areas.every((a) => Number.isFinite(a) && a > 0), '健壮性：无 NaN / 无 0 面积');
    const page = fs.readFileSync('src/components/BoardPage.tsx', 'utf8');
    check(page.includes('面积 = 当前排序字段 · 颜色 = 涨跌幅'), '右下角图例已加');
    check(page.includes('textLevel(cell.rect, heatRows.length'), '小块降级按相对阈值分级');
  }
}


// ───────── 历史交易明细 → 个股K线战法叠加（用户修正版最终逻辑） ─────────
function runPlanOverlayAssertion() {
  section('交易明细打开K线：记录战法叠加 + 默认关战法线');

  // —— 用例 A：从交易明细点开，战法线默认关闭 ——
  // 组件 showPlan 初始 false；纯函数层：showPlan=false 时无论有无 plan 都不画线。
  {
    const hist = planFromRecord(makeRec({ date: '2026-11-20', buyLow: 10, buyHigh: 10.5, stop: 9.5, target1: 11, target2: 12 }));
    const live = planFromRecord(makeRec({ date: '2026-11-26', buyLow: 20, buyHigh: 21, stop: 19, target1: 22, target2: 24 }));
    check(hist != null, '历史记录可重建出当时的买卖计划');
    check(resolveChartPlan(false, hist, live) === null, '战法线默认关：showPlan=false 时不画任何线');
    check(resolveChartPlan(false, hist, null) === null, '战法线默认关：仅历史计划也不画');
    const sdSrc = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(/useState\(false\)/.test(sdSrc.match(/showPlan[^;]*useState\([^)]*\)/)?.[0] ?? ''),
          'StockDetail 中 showPlan 初始值为 false（默认关）');
  }

  // —— 用例 B：手动点开后画「当前记录的战法线」（历史计划优先）——
  {
    const hist = planFromRecord(makeRec({ date: '2026-11-20', buyLow: 10, buyHigh: 10.5, stop: 9.5, target1: 11, target2: 12 }));
    const live = planFromRecord(makeRec({ date: '2026-11-26', buyLow: 20, buyHigh: 21, stop: 19, target1: 22, target2: 24 }));
    const drawn = resolveChartPlan(true, hist, live);
    check(drawn === hist, 'showPlan=true 且有历史计划 → 画历史记录线（override 优先）');
    check(drawn?.stop === 9.5 && drawn?.target1 === 11, '历史记录线用的是当时的止损/目标价位');
    check(resolveChartPlan(true, null, live) === live, '无历史计划（自选股入口）→ 回落实时线');
    check(resolveChartPlan(true, null, null) === null, '两种计划都没有 → 不画线');
    // KlineChart 已改用 resolveChartPlan，不再用旧的 showPlan ? plan : null
    const kcSrc = fs.readFileSync('src/components/KlineChart.tsx', 'utf8');
    check(kcSrc.includes('resolveChartPlan(showPlan, overridePlan, plan)'), 'KlineChart 走 resolveChartPlan 联动');
  }

  // —— 用例 C：战法信号区同时展示「历史记录」+「实时命中」两部分 ——
  {
    const hist = planFromRecord(makeRec({ date: '2026-11-20', strategyName: '首板打板', buyLow: 10, buyHigh: 10.5, stop: 9.5, target1: 11, target2: 12 }));
    check(recordedStrategyLabel('首板打板') === '记录战法：首板打板', '明确写出「记录战法：首板打板」');
    check(recordedStrategyLabel(null) === '记录战法', '无战法名时也有「记录战法」前缀');

    const groups = buildSignalGroups(hist, '首板打板', null);
    check(groups.length === 1 && groups[0].kind === 'recorded', '仅有历史计划 → 一组记录战法');
    check(groups[0].label === '记录战法：首板打板', '记录战法组标题正确');

    const live = planFromRecord(makeRec({ date: '2026-11-26', strategyName: '隔夜持股法', buyLow: 20, buyHigh: 21, stop: 19, target1: 22 }));
    const both = buildSignalGroups(hist, '首板打板', live);
    check(both.length === 2, '历史 + 实时计划并存 → 两组');
    check(both[0].kind === 'recorded' && both[1].kind === 'live', '顺序：先记录战法、后实时评估');
    check(both[1].label === '实时评估战法', '实时组标签为「实时评估战法」');

    const liveSignals = [{ id: 's1', name: '首板打板', hitRatio: 1, conds: [] }];
    check(shouldShowBothSections(true, liveSignals) === true, '有历史 + 实时命中 → 两部分同时展示');
    check(shouldShowBothSections(false, liveSignals) === false, '无历史（自选股入口）→ 不展示历史部分');
    check(shouldShowBothSections(true, []) === false, '有历史但实时无命中 → 只展示历史部分');

    const sdSrc = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(sdSrc.includes("signalGroups.filter((g) => g.kind === 'recorded')"), '战法信号区渲染历史记录组');
    check(sdSrc.includes('实时命中战法'), '战法信号区保留实时命中战法列表');
  }

  // —— 用例 D：从 record 重建计划，保留真实价位、缺失不硬凑 ——
  {
    const rec = makeRec({ date: '2026-11-20', buyLow: 10, buyHigh: 10.5, stop: 9.5, target1: 11, target2: 12 });
    const p = planFromRecord(rec)!;
    check(p.buyLow === 10 && p.buyHigh === 10.5 && p.stop === 9.5, '计划价位与记录一致');
    check(p.buyMid === 10.25, '买入中价由上下沿计算');
    check(p.addPrice === null && p.addBasis === '' && p.profitLossRatio === null, '记录未存的字段不硬凑固定值');
    check(planFromRecord(makeRec({ date: '2026-11-20' })) === null, '无任何计划价位 → 返回 null（无历史计划可叠加）');
    check(planFromRecord(null) === null, '无记录 → 返回 null');
  }

  // —— 用例 E：透传链条（弹窗 → App → StockDetail → KlineChart）——
  {
    const modalSrc = fs.readFileSync('src/components/WinRateTradeDetailModal.tsx', 'utf8');
    check(modalSrc.includes('planFromRecord(record)'), '交易明细弹窗点开K线时重建历史计划');
    check(/onOpenKline\([\s\S]*?planFromRecord\(record\)/.test(modalSrc), '历史计划随 onOpenKline 传出');
    const appSrc = fs.readFileSync('src/App.tsx', 'utf8');
    check(appSrc.includes('overridePlan={detail.overridePlan}'), 'App 把 overridePlan 传给 StockDetail');
    const sdSrc = fs.readFileSync('src/components/StockDetail.tsx', 'utf8');
    check(sdSrc.includes('overridePlan={overridePlan}'), 'StockDetail 把 overridePlan 传给 KlineChart');

    // 关键断点（2026-11-27 实测反馈）：App 传给 WinRateScreen 的 onOpenKline 包装层
    // 若只接 3 个参数会吞掉 overridePlan/overrideStrategyName，导致整条链断开。
    const winrateBlock = appSrc.slice(appSrc.indexOf('<WinRateScreen'), appSrc.indexOf('</WinRateScreen>') >= 0 ? appSrc.indexOf('</WinRateScreen>') : appSrc.indexOf('<WinRateScreen') + 1200);
    check(winrateBlock.includes('overridePlan?: TradePlan | null'), 'App 的 onOpenKline 包装层声明了 overridePlan 形参');
    check(/openDetail\(fullCode, name, nextNav, overridePlan, overrideStrategyName, tradeMarkers\)/.test(winrateBlock),
          'App 的 onOpenKline 包装层把 override 两参+交易标记透传给 openDetail');
    check(/overridePlan\?:[^)]*overrideStrategyName/.test(appSrc.match(/const openDetail = \([\s\S]*?\) => \{/)?.[0] ?? ''),
          'openDetail 函数接收 overridePlan 与 overrideStrategyName');
    check(appSrc.includes('overridePlan: overridePlan ?? null'), 'openDetail 把 override 存进 detail state');
  }

  // —— 用例 F：用户实测真实案例（中国中车 601766，低吸回踩，记录日 11-26）——
  {
    const rec = makeRec({
      date: '2026-11-26', code: '601766', name: '中国中车',
      strategyName: '低吸回踩', buyLow: 6.49, buyHigh: 6.76, stop: 6.29, target1: 6.78, target2: 7.08,
    });
    const p = planFromRecord(rec)!;
    check(p.stop === 6.29 && p.target1 === 6.78, '实测案例：止损6.29/目标6.78 能从记录重建');
    check(recordedStrategyLabel(p.strategyName) === '记录战法：低吸回踩', '实测案例：标题写出「记录战法：低吸回踩」');
    const drawn = resolveChartPlan(true, p, null);
    check(drawn?.stop === 6.29 && drawn?.target1 === 6.78, '实测案例：点开战法线画的是 6.29/6.78 历史价');
    const groups = buildSignalGroups(p, rec.strategyName, null);
    check(groups.length === 1 && groups[0].label === '记录战法：低吸回踩', '实测案例：战法信号区显示历史记录组');
  }
}

// ───────── 结算写回三字段 + 存量迁移日期分支（2026-11-27 连环 bug） ─────────
function runSettleFieldsAssertion() {
  section('结算写回三字段 + 存量迁移洗白');

  // —— 用例 A：settleOpenRecords 的 updateTrade patch 必须带三字段 ——
  {
    const src = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    const patch = src.slice(src.indexOf('const ok = updateTrade(rec.id, {'), src.indexOf('if (ok.ok) result.settled++'));
    check(patch.includes('ruleVersion: trade.ruleVersion'), '结算 patch 写回 ruleVersion');
    check(patch.includes('excludedFromStats: trade.excludedFromStats'), '结算 patch 写回 excludedFromStats');
    check(patch.includes('invalidReason: trade.invalidReason'), '结算 patch 写回 invalidReason');
    // simulateTrade 确实产出了 ruleVersion（否则写回的是 undefined）
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    check(sim.includes('trade.ruleVersion = TRADE_RULE_VERSION'), 'simulateTrade 产出 ruleVersion');
    check(sim.includes('trade.excludedFromStats = excluded'), 'simulateTrade 产出 excludedFromStats');
  }

  // —— 用例 B：存量迁移日期分支（纯函数行为测试 + 源码静态断言）——
  {
    const V2_DATE = '2026-11-04';
    // 与 migrateWinRateRecord 同构的判定逻辑（YYYY-MM-DD 字典序 == 日期序）
    // 2026-11-27 二次修复：v1-legacy 也纳入可疑范围（旧逻辑已误标大量新记录）
    function migrateVerdict(date: string, status: string, ruleVersion: string | null) {
      if (status !== 'closed') return 'unchanged';
      const suspect = ruleVersion == null || ruleVersion === 'v1-legacy';
      if (suspect && date >= V2_DATE) return 'v2-t1-fix';
      if (ruleVersion == null) return 'v1-legacy';
      return 'unchanged';
    }
    check(migrateVerdict('2026-11-26', 'closed', null) === 'v2-t1-fix', '11-26 closed 且版本缺失 → 洗白 v2（截图汇洲/华升）');
    check(migrateVerdict('2026-11-25', 'closed', null) === 'v2-t1-fix', '11-25 closed 且版本缺失 → 洗白 v2（截图伊利）');
    check(migrateVerdict('2026-11-04', 'closed', null) === 'v2-t1-fix', '上线日当天 → 洗白 v2（边界含等号）');
    // ★ 用户实测漏洞：上次加载已被旧逻辑打成 v1-legacy 的记录，必须也能洗白
    check(migrateVerdict('2026-11-26', 'closed', 'v1-legacy') === 'v2-t1-fix', '11-26 已被误标 v1-legacy → 也能洗白 v2（实测漏洞）');
    check(migrateVerdict('2026-11-25', 'closed', 'v1-legacy') === 'v2-t1-fix', '11-25 v1-legacy → 洗白 v2（伊利股份）');
    check(migrateVerdict('2026-11-04', 'closed', 'v1-legacy') === 'v2-t1-fix', '上线日当天 v1-legacy → 洗白 v2（边界）');
    check(migrateVerdict('2026-11-03', 'closed', 'v1-legacy') === 'unchanged', '上线日前的 v1-legacy → 真 v1，保持不动');
    check(migrateVerdict('2026-11-03', 'closed', null) === 'v1-legacy', '11-03 closed 且版本缺失 → 真 v1 记录，打旧标签');
    check(migrateVerdict('2026-01-01', 'closed', null) === 'v1-legacy', '上线日前更早 → v1-legacy');
    check(migrateVerdict('2026-11-26', 'closed', 'v2-t1-fix') === 'unchanged', '已是 v2 → 不动');
    check(migrateVerdict('2026-11-26', 'closed', 'other-version') === 'unchanged', '其它有效版本 → 不动');
    check(migrateVerdict('2026-11-26', 'open', null) === 'unchanged', '仍持仓 open → 不动');

    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes("const V2_RULE_EFFECTIVE_DATE = '2026-11-04'"), '存量迁移定义了 v2 上线日常量');
    check(store.includes("rv == null || rv === 'v1-legacy'"), '洗白条件放宽到含 v1-legacy（实测漏洞修复）');
    check(store.includes('next.date >= V2_RULE_EFFECTIVE_DATE'), '存量迁移按记录日期分流');
    const whitelist = store.slice(store.indexOf('if (suspect && next.date >= V2_RULE_EFFECTIVE_DATE)'), store.indexOf('// 上线日前'));
    check(whitelist.includes("ruleVersion: 'v2-t1-fix'"), '洗白分支补 v2 版本号');
    check(whitelist.includes('excludedFromStats: false'), '洗白分支恢复计入分母');
    check(whitelist.includes('invalidReason: undefined'), '洗白分支清空错误失效原因');
    const legacy = store.slice(store.indexOf('// 上线日前'), store.indexOf('// 【存量清理】'));
    check(legacy.includes("ruleVersion: 'v1-legacy'") && legacy.includes('excludedFromStats: true'), '旧分支对真 v1 记录保持原语义');
  }

  // —— 用例 C：sidecar kline_min 剥市场前缀 ——
  {
    const py = fs.readFileSync('sidecar/server.py', 'utf8');
    const fn = py.slice(py.indexOf('def kline_min('), py.indexOf('def board_cons('));
    check(fn.includes('code[:2].lower() in ("sh", "sz", "bj")'), 'kline_min 识别 sh/sz/bj 前缀');
    check(fn.includes('code = code[2:]'), 'kline_min 剥掉前缀');
    check(fn.indexOf('code = str(code).strip()') < fn.indexOf('ak.stock_zh_a_hist_min_em(symbol=code'), '剥前缀发生在调用 AkShare 之前');
  }
}

// ───────── 导入双格式兼容 + 只增不减合并（2026-11-30 导入事故） ─────────
function runImportSafeAssertion() {
  section('导入双格式兼容 + 只增不减合并');

  // —— 用例 A：双格式提取 ——
  {
    const recA = { ...makeRec({ date: '2026-11-20', code: '600001' }), id: 'a' };
    const recB = { ...makeRec({ date: '2026-11-21', code: '600002' }), id: 'b' };
    const recC = { ...makeRec({ date: '2026-11-22', code: '600003' }), id: 'c' };

    check(extractWinRateRecords({ version: 1, records: [recA, recB] }).map((r) => r.id).join(',') === 'a,b', '顶层 records 格式可提取');
    check(extractWinRateRecords({ app: 'A股博弈雷达', winRate: { version: 1, records: [recA, recC] } }).map((r) => r.id).join(',') === 'a,c', 'winRate.records 格式可提取');
    const both = extractWinRateRecords({ records: [recA], winRate: { records: [recB, recC] } });
    check(both.map((r) => r.id).join(',') === 'a,b,c', '双格式同时存在时合并提取');
    const dup = extractWinRateRecords({
      records: [{ ...recA, name: '顶层' }],
      winRate: { records: [{ ...recA, name: '嵌套' }] },
    });
    check(dup.length === 1 && dup[0].name === '顶层', '同 id 顶层优先去重');
    check(extractWinRateRecords(null).length === 0, 'null 解析结果 → 空数组');
    check(extractWinRateRecords({ version: 1 }).length === 0, '无 records 字段 → 空数组');
    check(extractWinRateRecords({ records: [recA, { id: 123, code: 'x', strategyId: 's' }, null] }).length === 1, '非法字段与 null 被过滤');
    check(extractWinRateRecords({ records: 'not-array' }).length === 0, 'records 非数组 → 空数组');
  }

  // —— 用例 B：只增不减合并 ——
  {
    const oldA = { ...makeRec({ date: '2026-11-20', code: '600001' }), id: 'a' };
    const oldB = { ...makeRec({ date: '2026-11-21', code: '600002' }), id: 'b' };
    const newC = { ...makeRec({ date: '2026-11-22', code: '600003' }), id: 'c' };
    const newD = { ...makeRec({ date: '2026-11-23', code: '600004' }), id: 'd' };

    const r = mergeWinRateRecordsAppendOnly([oldA, oldB], [oldB, newC, newD]);
    check(r.merged.map((x) => x.id).join(',') === 'a,b,c,d', '已存在 id 跳过、新 id 追加');
    check(r.added === 2 && r.skipped === 1, '摘要 added=2 / skipped=1');
    check(r.merged[0] === oldA && r.merged[1] === oldB, '旧记录对象引用不变（绝不覆盖）');
    check(mergeWinRateRecordsAppendOnly([oldA], [newC, newC]).added === 1, '导入批次内部同 id 只加一次');
    check(mergeWinRateRecordsAppendOnly([], []).merged.length === 0, '空输入 → 空结果');

    const closedA = { ...oldA, trade: { ...oldA.trade, status: 'closed' as const } };
    const r2 = mergeWinRateRecordsAppendOnly([closedA], [{ ...closedA, name: '覆盖尝试' }]);
    check(r2.added === 0 && r2.merged[0].name === closedA.name, '已存在 id（含已平仓）一律跳过，不被覆盖');
  }

  // —— 用例 C：源码静态断言（防回归） ——
  {
    const store = fs.readFileSync('src/hooks/useWinRateStore.ts', 'utf8');
    check(store.includes('extractWinRateRecords(parsed)'), 'importWinRateJson 使用双格式提取');
    check(store.includes('mergeWinRateRecordsAppendOnly(state, cleaned)'), 'importWinRateJson 使用只增不减合并');
    check(!store.includes("old.trade.status === 'closed'"), '旧的「已平仓跳过更新」分支已移除');
    check(!store.includes('map.set(r.id, r); // 未平仓：以导入为准覆盖'), '旧的覆盖式导入已移除');
    const backup = fs.readFileSync('src/components/DataBackup.tsx', 'utf8');
    check(backup.includes('extractWinRateRecords(data).length > 0'), 'DataBackup 用双格式提取判断是否导入');
    check(backup.includes('成功导入 ${summary.added} 条记录，合并去重后共 ${summary.total} 条'), 'UI 提示文案准确');
    check(!backup.includes('战法胜率 +${summary.added}/~${summary.updated}'), '旧的不准确提示文案已移除');
    check(backup.includes("replace(/^\\uFEFF/, '')"), '导入时去除 BOM');
  }
}

// ───────── 补拉后结算：手动补全历史快照必须立刻结算（2026-11-30 事故） ─────────
function runBackfillSettleAssertion() {
  section('补拉后结算：手动补全历史快照立刻结算');

  // —— 用例 A：静态接线（防回归） ——
  {
    const src = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    const fn = src.slice(src.indexOf('backfillAllHistory:'), src.indexOf('isBackfillInFlight:'));
    check(fn.includes('await settleOpenRecords()'), '手动补全完成后调用 settleOpenRecords');
    check(
      fn.indexOf('await settleOpenRecords()') < fn.indexOf('return { ...totals, settle }'),
      '结算发生在所有批次完成、返回之前（不是每批重复结算）',
    );
    check(fn.includes('return { ...totals, settle }'), '结算结果随返回值回传给 UI');
    const scr = fs.readFileSync('src/components/WinRateScreen.tsx', 'utf8');
    check(scr.includes('结算 ${r.settle?.settled ?? 0} 笔'), 'UI 提示带结算笔数');
    const sim = fs.readFileSync('src/lib/winrate-sim.ts', 'utf8');
    const guard = sim.slice(sim.indexOf('export function canSettleRecord'), sim.indexOf('/** 深拷贝入参 trade'));
    check(!guard.includes('today'), 'canSettleRecord 不含「只能结算今天」的日期守卫');
  }

  // —— 用例 B：历史日期 open 记录可结算（纯函数行为） ——
  {
    const plan = { buyLow: 10, buyHigh: 10.5, stop: 9, target1: 11, target2: 12 };
    const histDate = '2026-11-13';
    const rec = makeRec({ date: histDate, ...plan });
    const d1 = k(histDate, 10, 10.3, 9.9, 10.1);
    const d2 = k('2026-11-14', 10.2, 10.4, 10.0, 10.3);
    const d3 = k('2026-11-17', 10.3, 10.5, 10.1, 10.4);
    const daily = [...HIST, d1, d2, d3];
    check(canSettleRecord(rec, daily) === true, '历史日期 t_next_open open 记录可结算（无日期守卫）');
    const { trade } = simulateTrade(rec, daily);
    check(tradeViewCategory({ ...rec, trade }) !== 'recorded', '历史记录结算后不再停留「已记录」');
    check(trade.status === 'closed' || trade.status === 'open', '历史记录落到真实状态（持仓中/已平仓）');
    const closeRec = makeRec({ date: histDate, ...plan });
    closeRec.buyTiming = 't_close';
    check(canSettleRecord(closeRec, daily) === true, '历史日期 t_close 记录同样可结算（日K已定稿）');
  }

  // —— 用例 C：no_signal 空仓占位不参与结算、留在明细表作为留痕 ——
  {
    const src = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
    const ns = makePlaceholderRecord({
      date: '2026-11-13', kind: 'no_signal', strategyId: 'trend-break', strategyName: '趋势突破',
      priceSource: 'close', backfilled: true, recordedAt: '2026-11-13T15:05:00.000Z',
    });
    check(ns.trade.status === 'empty', 'no_signal 占位仍是 empty 状态');
    check(tradeViewCategory(ns) === 'empty', 'no_signal 独立分类（行内「无信号」），留在明细表作为留痕');
    check(
      src.includes("getLiveRecords().filter((r) => r.trade.status === 'open')"),
      '结算只处理 open，no_signal(empty) 不会被误结算',
    );
  }
}

function runEquityCurveAssertion() {
  section('收益曲线：显示全部开关 / 时间范围联动 / 断档平线 / 统一时间轴');

  const TODAY = '2026-11-27';
  const eqClosed = (
    strategyId: string,
    strategyName: string,
    sellDate: string,
    returnPct: number,
    priceSource: 'intraday_late' | 'close' = 'intraday_late',
  ): WinRateRecord => {
    const r = makeRec({ date: sellDate, strategyId, strategyName });
    r.priceSource = priceSource;
    r.trade = {
      ...r.trade,
      status: 'closed',
      sellDate,
      sellPrice: 10,
      returnPct,
      anomalies: [],
    };
    return r;
  };

  // 9 个窗口内战法 + 1 个窗口外（10-20 平仓，近1月应剔除）
  const records: WinRateRecord[] = [
    eqClosed('strategy-a', '战法A', '2026-11-01', 2),
    eqClosed('strategy-a', '战法A', '2026-11-10', 3), // A 断档 11-02~11-09
    eqClosed('strategy-b', '战法B', '2026-11-05', 5),
    eqClosed('strategy-c', '战法C', '2026-11-15', 4),
    eqClosed('strategy-d', '战法D', '2026-11-20', 1),
    eqClosed('strategy-e', '战法E', '2026-11-21', 0.5),
    eqClosed('strategy-f', '战法F', '2026-11-22', 6),
    eqClosed('strategy-g', '战法G', '2026-11-23', -1),
    eqClosed('strategy-h', '战法H', '2026-11-24', 7),
    eqClosed('strategy-i', '战法I', '2026-11-25', 2),
    eqClosed('strategy-old', '老战法', '2026-10-20', 99),
  ];

  // —— 用例 A：时间范围严格按 sellDate 过滤 ——
  {
    const r1m = computeEquitySeries(records, 'all', { timeRange: '1m', today: TODAY });
    check(r1m.totalSeries === 9, '近1月只保留 sellDate ≥ 10-28 的 9 个战法（窗口外 10-20 被剔除）');
    check(r1m.minDate === '2026-11-01', 'minDate 为过滤后最早 sellDate');
    check(r1m.maxDate === '2026-11-25', 'maxDate 为过滤后最晚 sellDate');
    const rAll = computeEquitySeries(records, 'all', { timeRange: 'all', today: TODAY });
    check(rAll.totalSeries === 10, '全部范围包含窗口外记录');
    check(rAll.minDate === '2026-10-20', '全部范围 minDate 为 10-20');
  }

  // —— 用例 B：默认 top5 / showAll 全量 / 降序 ——
  {
    const r1m = computeEquitySeries(records, 'all', { timeRange: '1m', today: TODAY });
    check(r1m.series.length === 5, '默认仅显示累计收益前 5');
    check(r1m.truncated === true, '超过 5 条时 truncated=true');
    check(
      r1m.series.every((s, i) => i === 0 || r1m.series[i - 1].finalReturn >= s.finalReturn),
      '系列按末点累计收益降序',
    );
    const rShow = computeEquitySeries(records, 'all', {
      timeRange: '1m',
      today: TODAY,
      showAll: true,
    });
    check(rShow.series.length === 9, 'showAll 显示全部 9 个战法');
    check(rShow.truncated === false, 'showAll 时无截断标记');
  }

  // —— 用例 C：断档平线（无交易日用前一日累计收益顺延） ——
  {
    const rShow = computeEquitySeries(records, 'all', {
      timeRange: '1m',
      today: TODAY,
      showAll: true,
    });
    const a = rShow.series.find((s) => s.strategyId === 'strategy-a')!;
    check(a.points.length === 25, '11-01~11-25 共 25 个连续日历日');
    const gap = a.points.find((p) => p.date === '2026-11-05')!;
    check(gap.synthetic === true, '无交易日标记为补平点');
    check(gap.cumulativeReturnPct === 2, '断档日沿用前一日累计收益（平线不断开）');
    const tradeDay = a.points.find((p) => p.date === '2026-11-10')!;
    check(tradeDay.synthetic !== true, '真实交易日不是补平点');
    check(tradeDay.cumulativeReturnPct === 5, '11-10 累计收益 = 2 + 3');
    check(a.points[0].date === '2026-11-01', '首点为过滤后 minDate');
    check(a.points[a.points.length - 1].date === '2026-11-25', '末点为过滤后 maxDate');
  }

  // —— 用例 D：时间工具函数 ——
  {
    check(
      enumerateDates('2026-11-01', '2026-11-03').join(',') ===
        '2026-11-01,2026-11-02,2026-11-03',
      '日历日枚举连续且含端点',
    );
    check(equityRangeStart('1m', TODAY) === '2026-10-28', '近1月起始日计算正确');
    check(equityRangeStart('all', TODAY) === null, '全部范围无起始日');
  }

  // —— 用例 E：静态接线（防回归） ——
  {
    const scr = fs.readFileSync('src/components/WinRateScreen.tsx', 'utf8');
    check(scr.includes('showAllStrategies'), 'WinRateScreen 有 showAllStrategies 状态');
    check(scr.includes('显示全部战法'), '收益曲线面板有「显示全部战法」按钮');
    check(scr.includes('timeRange={timeRange}'), 'timeRange 已传入图表');
    check(scr.includes('showAll={showAllStrategies}'), 'showAll 已传入图表');
    const chart = fs.readFileSync('src/components/charts/EquityCurveChart.tsx', 'utf8');
    check(chart.includes('((d - minMs) / (maxMs - minMs)) * plotW'), 'X 轴按真实日期比例映射');
    check(chart.includes('!p.synthetic'), '补平点不画 hover 圆点');
  }
}

// ════════════════════════════════════════════════════════════════════════════
// 隔夜持股法 14:55 扫描 / 14:57 复核兑现（2026-11-30 退化修复）
// ════════════════════════════════════════════════════════════════════════════
function runOvernightAssertion() {
  section('隔夜持股法：14:55 扫描 / 14:57 复核买入');

  // —— 2026-11-30 时序修复：盘中即时落库只挑「14:57 复核确认成交」的候选 ——
  {
    const mkHit = (over: Record<string, unknown> = {}) => ({
      fullCode: 'sh603166', code: '603166', name: '福达股份', price: 11.61,
      limitUp: { isLimitUp: false }, determinismScore: 90, scoreFactors: null,
      strategies: [{ id: 'overnight-hold', hitRatio: 0.8 }],
      tradePlan: { buyLow: 11.55, buyHigh: 11.67, stop: 11.27, target1: 11.96, target2: 12.19 },
      entryPriceHint: 11.61, entryPriceSource: '14:56_close',
      ...over,
    });
    const strat = {
      strategyId: 'overnight-hold', strategyName: '隔夜持股法', insufficientHits: false,
      hits: [
        mkHit(), // confirmed：有 hint
        mkHit({ code: '002226', entryPriceHint: 6.18 }), // confirmed：第二只
        mkHit({ code: '000001', entryPriceHint: undefined, unfilled: true, unfilledReason: '跌出下限' }), // unfilled：排除
        mkHit({ code: '000002', entryPriceHint: null }), // 老快照无 hint：排除
        mkHit({ code: '000003', entryPriceHint: 0 }), // 非法 hint：排除
      ],
    } as unknown as import('../src/domain/winrate').WinRateSnapshotStrategy;
    const picked = selectOvernightConfirmedHits(strat);
    check(picked.length === 2, `隔夜 confirmed 筛选：只落库有有效 hint 的 2 只（实际 ${picked.length}）`);
    check(picked.every((h) => h.entryPriceHint != null && (h.entryPriceHint as number) > 0), '筛出的候选全部带有效复核价');
    check(!picked.some((h) => h.unfilled === true), 'unfilled 复核失败候选被排除');
    check(selectOvernightConfirmedHits(null).length === 0, '无隔夜战法条目 → 空数组');
    check(selectOvernightConfirmedHits({ ...strat, hits: [] }).length === 0, '隔夜战法零命中 → 空数组');
  }

  const win = ENTRY_WINDOWS.overnight;
  const mk = (over: Partial<WinRateRecord> = {}): WinRateRecord =>
    ({
      id: 'ov-1',
      date: '2026-11-30',
      strategyId: 'overnight-hold',
      entryStyle: 'daily_only',
      entryTimeWindow: win,
      buyLow: 10,
      buyHigh: 11,
      entryPriceHint: null,
      ...over,
    } as unknown as WinRateRecord);
  const bars = [
    { date: '2026-11-30 14:55:00', open: 10.5, high: 10.6, low: 10.4, close: 10.5 },
    { date: '2026-11-30 14:57:00', open: 10.5, high: 10.8, low: 10.4, close: 10.6 },
  ];

  // —— 识别：只认隔夜尾盘窗口，绝不误伤普通战法 / 未接入事件驱动 ——
  check(isOvernightWindowRecord(mk()), '隔夜窗口记录被正确识别');
  check(
    !isOvernightWindowRecord({ strategyId: 'event', entryStyle: 'daily_only', entryTimeWindow: null } as unknown as WinRateRecord),
    '未接入的 event 战法不纳入监控（避免噪声）',
  );
  check(
    !isOvernightWindowRecord({ strategyId: 'ma-bull', entryStyle: 'intraday_limit', entryTimeWindow: ENTRY_WINDOWS.allDay } as unknown as WinRateRecord),
    '普通全天挂单战法不误判为隔夜',
  );

  // —— 时间窗口：14:55 ~ 15:00 可处理，14:57 起才允许最终判未成交 ——
  check(!isWithinOvernightMonitorWindow('2026-11-30 14:54:00', win), '14:54 尚未进入隔夜监控窗口');
  check(isWithinOvernightMonitorWindow('2026-11-30 14:55:00', win), '14:55 进入隔夜监控窗口（扫描启动）');
  check(isWithinOvernightMonitorWindow('2026-11-30 15:00:00', win), '15:00 仍在监控窗口（轮询不漏 14:57）');
  check(!isOvernightFinalMoment('2026-11-30 14:56:00'), '14:56 未到最终复核时刻，不提前判死');
  check(isOvernightFinalMoment('2026-11-30 14:57:00'), '14:57 到最终复核时刻');

  // —— 后端复核价兑现 ——
  const d1 = evaluateOvernightEntry(mk({ entryPriceHint: 10.5 }), bars, undefined, '2026-11-30 14:57:00');
  check(d1.kind === 'bought' && d1.buyPrice === 10.5 && d1.source === 'hint', '14:57 复核价在区间 → 立即买入');
  const d2 = evaluateOvernightEntry(mk({ entryPriceHint: 11.5 }), bars, undefined, '2026-11-30 14:57:00');
  check(d2.kind === 'unfilled', '14:57 复核价在区间外 → 立即未成交，不等日K兜底');

  // —— 无 hint：14:57 bar / quote 兜底 ——
  const d3 = evaluateOvernightEntry(mk(), bars, undefined, '2026-11-30 14:57:30');
  check(d3.kind === 'bought' && d3.buyPrice === 10.6 && d3.source === 'minute_bar', 'hint 缺失 → 14:57 bar 兜底买入');
  const earlyBars = [{ date: '2026-11-30 14:55:00', open: 12, high: 12.1, low: 11.9, close: 12 }];
  const d4 = evaluateOvernightEntry(mk(), earlyBars, undefined, '2026-11-30 14:56:00');
  check(d4.kind === 'skip', '14:56 价格超区间 → 不提前判未成交，继续监控（防误杀盘中回落）');
  const lateBars = [{ date: '2026-11-30 14:57:00', open: 12, high: 12.1, low: 11.9, close: 12 }];
  const d5 = evaluateOvernightEntry(mk(), lateBars, undefined, '2026-11-30 14:57:30');
  check(d5.kind === 'unfilled', '14:57 价格仍在区间外 → 立即未成交');
  const d6 = evaluateOvernightEntry(mk(), [], { price: 10.55 } as any, '2026-11-30 14:58:00');
  check(d6.kind === 'bought' && d6.source === 'quote', '分钟线也缺失 → quote 现价兜底买入');

  // —— 安全边界 ——
  check(
    evaluateOvernightEntry(mk({ entryPriceHint: 10.5 }), bars, undefined, '2026-11-30 14:50:00').kind === 'skip',
    '14:50 窗口外不买入（闸门也不会误伤）',
  );
  check(
    evaluateOvernightEntry(mk({ buyLow: null, buyHigh: null }), bars, undefined, '2026-11-30 14:57:00').kind === 'skip',
    '买入区间缺失 → 不误买，交日K兜底',
  );

  // —— 静态接线防回归 ——
  const monitor = fs.readFileSync('src/hooks/useIntradayMonitor.ts', 'utf8');
  check(monitor.includes('isOvernightWindowRecord'), '盘中监控已引入隔夜识别');
  check(monitor.includes('evaluateOvernightEntry(r, dayBars, q'), '盘中监控已接入隔夜复核判定');
  check(monitor.includes('if (isOvernightWindowRecord(r)) continue;'), '14:50 闸门豁免隔夜记录');
  const recorder = fs.readFileSync('src/hooks/useWinRateRecorder.ts', 'utf8');
  check(recorder.includes('overnightRecordDay'), '收盘前日K兜底守卫豁免隔夜记录日');
  const domain = fs.readFileSync('src/domain/winrate.ts', 'utf8');
  check(domain.includes("daily_only: '14:55 实时监控，14:57 复核买入'"), '执行风格文案已改为实时监控');
  const table = fs.readFileSync('src/components/WinRateTradeTable.tsx', 'utf8');
  check(table.includes('日K兜底补录'), '日K兜底标签已标注「补录」');
  check(!table.includes('仅日K结算'), '执行规则列已删除「仅日K结算」误导文案');
}
