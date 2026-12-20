/**
 * useWinRateRecorder.ts —— P2b：战法胜率「记录 / 结算 / 补记录」React hook
 *
 * 数据来源：marketApi.screen（真实选股） / marketApi.kline（真实日 K）。
 * 不写 UI、不接 App.tsx、不碰 StrategyScreen/StockDetail/DataBackup。
 * 本次为 P2b 唯一新增文件；并按 P2b 授权扩展 P1 的 winrate.ts（加 recordedAt / priceSource）
 * 与 winrate-config.ts（加 DEFAULT_RECORD_CUTOFF）。
 *
 * ───────────────────────────────────────────────────────────────────────
 * 探查结论（实现依据）：
 *  1. ScreenHit.tradePlan 是「命中主战法（最低风险优先）」的单份计划，非 per-strategy。
 *     → 记录时对每个 enabled 战法单独调用 screen({ ids: [strategyId] })，使 tradePlan/score 唯一归属该战法。
 *  2. hit.score 为 ScoreResult 主战法总分；per-strategy 调用后 score.total 即「该战法当日确定性评分」。
 *  3. hit.strategies[].id 与 winrate-config.strategyId 同源（STRATEGY_DEFS），可直接对齐。
 *  4. 记录日收盘价取 hit.price（screen 已带；盘中为实时快照），无需另调 kline。
 *  5. 停牌/涨停判定（记录日不可买入）：hit.limitUp.isLimitUp === true 或 hit.price == null
 *     → status='invalid' + anomaly='unbuyable'，不进分母（invalid 不计入 closed 胜率）。
 *  6. screen 在 14:50 调用时 hits 稳定返回（盘中 trading=true，rankings 有真实现价），带 TradePlan 与
 *     score 口径与盘中任意时刻一致；无 14:50 专属不稳定。
 *
 * ══════════════════════════════════════════════════════════════════════════
 * 【触发时机口径】（短期方案 / 长期后端收盘快照另立任务，不在 P2b 范围）
 *  - 记录窗口 = 14:50 ~ 15:00（交易时段内，工作日）。窗口内应用打开才触发当日信号记录；
 *    窗口外（<14:50 或 >=15:00）只推进已持仓记录（调 sim 结算），不做新记录。
 *  - 15:00 后打开且当日无记录：不调 screen，当日标记「待后端快照」，由 getPendingDays() 暴露，不写假记录。
 *  - 每条记录写 recordedAt（ISO 含时分）与 priceSource='intraday_late'，明确为「盘中尾盘快照」。
 *  - 统计层（P3/P5）须按 priceSource 隔离口径：intraday_late 记录与未来 close 记录【不可混算】。
 *  - 后端收盘快照（priceSource='close'）列为后续独立任务：由后端在收盘后跑排行榜生成 close 记录，
 *    回填 getPendingDays() 返回的待补日期；P2b 不实现该路径、不写假数据。
 * ══════════════════════════════════════════════════════════════════════════
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { marketApi } from '../services/market';
import {
  shouldAutoBackfill, msUntilSnapshotWindow, BACKFILL_INTERVAL_MS, LIGHT_BACKFILL_DAYS,
} from '../lib/backfill-timing';
import type { ScreenHit, StrategyHit } from '../domain/strategy';
import type { KlineRow } from '../domain/types';
import type { BuyTiming } from '../domain/winrate';
import {
  listEnabledStrategies,
  getWinRateConfig,
  STRATEGY_PARAM_VERSION,
  TRADE_RULE_VERSION,
  type StrategyWinRateConfig,
} from '../domain/winrate-config';
import {
  simulateTrade, canSettleRecord, minuteBarsToExpiryRows, type SimSuspensionRange,
} from '../lib/winrate-sim';
import {
  findAmbiguousCandidateDay,
  resolveAmbiguities,
  toMinuteBar,
  selectPeriod,
  tradingDaysBetween,
  type FetchMinuteBars,
  type MinuteBar,
} from '../lib/winrate-minute';
import {
  genWinRateRecordId,
  nextTradingDateGuess,
  makePlaceholderRecord,
  realRecordDates,
  type WinRateRecord,
  type TradeRecord,
  type WinRateAnomaly,
  type WinRateSnapshot,
  type MinuteResolveMeta,
} from '../domain/winrate';
import { useWinRateStore, getLiveRecords, applyMinuteResolution, registerMinuteResolver } from './useWinRateStore';
import { isWithinRecordWindow, isWeekday, MARKET_CLOSE_MINS } from '../lib/tradingTime';
import { shouldDeferSettleUntilClose, shouldDeferBuySettleBeforeClose } from '../lib/settle-guards';
import { dedupeRecords } from '../lib/record-dedupe';
import { toFullCode } from '../lib/full-code';
import { isOvernightWindowRecord, selectOvernightConfirmedHits } from '../lib/overnight-entry';
import {
  selectAutoDates, planStrategyMerge, missingSnapshotDates, chunkDates, yieldToUI,
} from '../lib/winrate-backfill';

const RECORD_TOP_N = 5;
const KLINE_COUNT = 250;
const REF_INDEX_CODE = 'sh000001';
/** 待补日期回看窗口（自然日）：getPendingDays 仅回看最近 N 天的工作日 */
const PENDING_LOOKBACK_DAYS = 15;
/** 回填互斥锁：自动回填与手动补全不能并发。模块级单例，跨 hook 实例共享。 */
let backfillInFlight = false;
export function isBackfillInFlight(): boolean { return backfillInFlight; }
/** 自动回填范围：固定 5 天（以快照日期列表尾部为准，见 selectAutoDates 注释） */
const AUTO_BACKFILL_DAYS = 5;

/** 本地日期 YYYY-MM-DD（避免 UTC 偏移吞日期） */
function localDate(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 仅开发期使用，生产禁用：用途是本地调试 winrate 页面（无视 14:50-15:00 记录窗口、应用打开即记当日 Top5）。
 * 守卫：首行 if (!import.meta.env.DEV) return false —— 生产构建（DEV===false）下整个函数早退返回 false，
 *       URL 参数与 localStorage 均不读取，避免被外部链接误触发写入假记录。
 * 触发方式（仅在 DEV 下生效）：
 *   1) URL 查询参数 ?wrForce=1
 *   2) localStorage['wrDevForce']==='1'
 */
function isForceRecordEnabled(): boolean {
  if (!import.meta.env.DEV) return false;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('wrForce') === '1') return true;
    if (localStorage.getItem('wrDevForce') === '1') return true;
  } catch {
    /* 非浏览器环境安全降级 */
  }
  return false;
}

// 全市场唯一口径已下沉到 src/lib/full-code.ts（920 北交所前缀修复）。
// re-export 保持 useIntradayMonitor 的既有 import 路径不变。
export { toFullCode };

/** 模块级：分钟线拉取（marketApi.klineMin → MinuteBar[]），供内联结算、启动重试与盘中实时监控共用 */
export const fetchMinuteBars: FetchMinuteBars = async (
  code6: string,
  period: 1 | 5 | 15,
  limit = 1000,
): Promise<MinuteBar[]> => {
  try {
    const res = await marketApi.klineMin(code6, String(period), 'qfq', limit);
    return (res.rows ?? []).map(toMinuteBar);
  } catch {
    return [];
  }
};

/**
 * 分钟线歧义消解执行器（模块级单例逻辑）：
 * 扫描所有 status='pending' 的分钟消解记录 → 按 (code,period) 聚合拉取 → 盘中对候选日定序 → 回填或降级。
 * 回填通过 applyMinuteResolution（已平仓记录的定向例外，仅 minuteResolve 元数据存在才可改）。
 * 触发路径（不另起定时器）：
 *   ① 结算时：settleOpenRecords 日K模拟后调用（成功回填 / 失败标 pending 等下次）；
 *   ② 加载时：useWinRateStore.read() 发现 pending → scheduleStartupPendingRetry 调用本函数；
 *   ③ 应用启动：runDailyCycle → settleOpenRecords 末尾顺带调用。
 */
async function resolvePendingMinutes(): Promise<void> {
  const recs = getLiveRecords().filter((r) => r.trade.minuteResolve?.status === 'pending');
  if (recs.length === 0) return;
  const refDates = await getReferenceTradingDates().catch(() => null);
  const res = await resolveAmbiguities(recs, fetchMinuteBars, {
    now: new Date(),
    refTradingDates: refDates,
  });
  for (const [id, patch] of res.patches) {
    applyMinuteResolution(id, patch.trade ?? {}, patch.minuteResolve);
  }
}

/** 取记录日后首个交易日索引（K 线按日期升序；与 sim 同义，仅用于预估/守卫） */
function firstIndexAfter(daily: KlineRow[], date: string): number {
  for (let i = 0; i < daily.length; i++) {
    if (daily[i].date > date) return i;
  }
  return -1;
}

/** (date, strategyId) 是否已记录（存在任意一条） */
function existsForDate(records: WinRateRecord[], date: string, strategyId: string): boolean {
  return records.some((r) => r.date === date && r.strategyId === strategyId);
}

/**
 * 收盘快照（口径 A）→ WinRateRecord[]。
 * 镜像 recordStrategy 的记录构造，但来源是后端快照而非实时 screen：
 *  - priceSource 固定 'close'（与 intraday_late 统计层隔离）
 *  - backfilled：仅历史日（非当日）置 true，当日收盘快照视为合法同日记录
 *  - T+1 结算全部留前端 settleOpenRecords（tPlus1SellDate 留 null，结算时按 buyDate 重算）
 *  - holdDays / paramVersion / strategyName 取前端 winrate-config（与盘中记录同源）
 */
function recordsFromSnapshot(snapshot: WinRateSnapshot, isHistorical: boolean): WinRateRecord[] {
  const created: WinRateRecord[] = [];
  const recordedAt = snapshot.generatedAt ?? new Date().toISOString();
  for (const strat of snapshot.strategies) {
    const cfg = getWinRateConfig(strat.strategyId);
    if (!cfg) continue; // 后端有但前端配置未映射的战法：跳过，不写脏数据
    if ((strat.hits ?? []).length === 0) {
      // 历史零命中同样写 no_signal：用户诉求是「每天都有交代」。
      // 快照只含当时已上线战法，不会给未上线战法补占位；不补会造成历史日之间不一致
      // （11-23 有 2 个占位、11-19 没有）。
      {
        created.push(makePlaceholderRecord({
          date: snapshot.date,
          kind: 'no_signal',
          strategyId: strat.strategyId,
          strategyName: strat.strategyName ?? cfg.strategyName,
          priceSource: 'close',
          backfilled: false,
          recordedAt,
          buyTiming: cfg.buyTiming,
          entryStyle: cfg.entryStyle,
          entryTimeWindow: cfg.entryTimeWindow,
          holdDays: cfg.holdDays,
          paramVersion: cfg.paramVersion,
        }));
      }
      continue;
    }
    for (const h of strat.hits ?? []) {
      // 仅行情缺失（停牌/退市/无报价）判不可买入；涨停票照常生成 open 记录，
      // 交由结算侧 simulateTrade 按 buyTiming 判定封板/一字板/高开未成交。
      const unbuyable = h.price == null;
      // 【方案 D】14:55 选中但 14:57 复核未成交：终态 invalid + intraday_unfilled，
      // 不进结算、不计胜率分母，但保留在明细里供审计。
      const reviewUnfilled = h.unfilled === true;
      const trade: TradeRecord = {
        buyDate: null,
        buyPrice: null,
        sellDate: null,
        sellPrice: null,
        holdDays: null,
        returnPct: null,
        sellReason: 'unknown',
        status: unbuyable || reviewUnfilled ? 'invalid' : 'open',
        anomalies: unbuyable ? ['unbuyable'] : reviewUnfilled ? ['intraday_unfilled'] : [],
        backfilled: isHistorical,
      };
      const rec: WinRateRecord = {
        id: genWinRateRecordId(),
        date: snapshot.date,
        strategyId: strat.strategyId,
        strategyName: strat.strategyName ?? cfg.strategyName,
        code: h.code,
        name: h.name,
        determinismScore: h.determinismScore ?? null,
        scoreFactors: h.scoreFactors ?? null,
        signalStrength: h.strategies.find((s) => s.id === strat.strategyId)?.hitRatio ?? null,
        signalStrengthSource: 'hitRatio',
        recordedPrice: h.price ?? null,
        // 【方案 D】14:57 复核确认的买入价（尾盘战法专用）；缺失时回测回退日K收盘价
        entryPriceHint: h.entryPriceHint ?? null,
        buyLow: h.tradePlan?.buyLow ?? null,
        buyHigh: h.tradePlan?.buyHigh ?? null,
        buyBasis: h.tradePlan?.buyBasis ?? null,
        buyBlockedByLimitUp: h.tradePlan?.buyBlockedByLimitUp === true,
        // 记录日封板但计划次日介入：必须随记录落库，否则详情/K线会把已生成的次日区间误判为作废。
        limitUpNextSession: h.tradePlan?.limitUpNextSession === true,
        missing: Array.isArray(h.tradePlan?.missing) ? h.tradePlan.missing : [],
        stop: h.tradePlan?.stop ?? null,
        target1: h.tradePlan?.target1 ?? null,
        target2: h.tradePlan?.target2 ?? null,
        holdDays: cfg.holdDays,
        tPlus1SellDate: null, // 由结算逻辑重算
        paramVersion: cfg.paramVersion,
        // 快照记录必须继承战法配置的买入时机与买入风格，否则会一律按默认 t_next_open 模拟，
        // 与 t_close 战法（首板打板/龙头/隔夜持股）配置相悖，也不会被盘中买入引擎接管。
        buyTiming: cfg.buyTiming,
        entryStyle: cfg.entryStyle,
        entryTimeWindow: cfg.entryTimeWindow,
        // 收盘快照同样锁定「记录日之后第一个交易日」为唯一盘中触发日；
        // 历史快照回填时该日已过，不会误触发（晚间日K兜底正常结算）。
        entryTargetDate: cfg.entryStyle === 'daily_only' ? null : nextTradingDateGuess(snapshot.date),
        ruleVersion: TRADE_RULE_VERSION,
        backfilled: isHistorical,
        recordedAt,
        priceSource: 'close',
        insufficientHits: strat.insufficientHits,
        trade,
      };
      created.push(rec);
    }
  }
  // 防御：同一快照内若因数据源抖动出现同 (战法, 股票) 重复，入库前按业务键去重。
  return dedupeRecords(created);
}

/**
 * 【2026-11-30 隔夜时序修复】从当天快照提取「14:57 复核确认成交」的隔夜候选，转为 open 记录（纯函数）。
 *
 * 背景：后端 14:55 扫描 / 14:57 复核已把 confirmed 候选（带 entryPriceHint）写进当天快照，
 * 但前端旧机制要等 15:05 后 backfillCloseSnapshots 才把快照转记录落库 —— 那时已过 15:00，
 * useIntradayMonitor 的 isWithinTradingHours() 直接 return，14:57 监控窗口内根本没有记录可判，
 * 导致「后端复核成功、前端永远待买入」的时序错位（实测 11-30 福达股份）。
 *
 * 本函数只挑【有有效 entryPriceHint 且未 unfilled 的隔夜 confirmed 命中】，转成标准 open 记录，
 * 供 useIntradayMonitor 在 14:55~15:00 盘中窗口即时落库，使 evaluateOvernightEntry 能兑现 hint。
 * 复核失败（unfilled）不在此落库，由 15:05 backfill 兜底写成 invalid + intraday_unfilled 留痕。
 * 纯函数（不触碰 store），便于离线验收直接覆盖。
 */
export function extractOvernightConfirmedRecords(snap: WinRateSnapshot): WinRateRecord[] {
  const overnight = (snap.strategies || []).find((s) => s.strategyId === 'overnight-hold');
  const confirmedHits = selectOvernightConfirmedHits(overnight);
  if (confirmedHits.length === 0) return [];
  const partialSnap: WinRateSnapshot = {
    ...snap,
    strategies: [{ ...overnight!, hits: confirmedHits }],
  };
  return recordsFromSnapshot(partialSnap, false).filter(
    (r) => r.strategyId === 'overnight-hold' && r.trade.status === 'open',
  );
}

/**
 * 模块级缓存：参考交易日历（高流动性指数日 K 日期序列）。
 * 用于区分「市场休市（参考日历本就缺该日）」与「个股停牌（参考日历有、个股 K 缺）」，
 * 后者合并为连续停牌区间传给 simulateTrade。指数 K 取数失败则返回 null，停用区间构造。
 */
let refTradingDates: string[] | null = null;
let refLoading: Promise<string[] | null> | null = null;

async function getReferenceTradingDates(): Promise<string[] | null> {
  if (refTradingDates) return refTradingDates;
  if (refLoading) return refLoading;
  refLoading = (async () => {
    try {
      const k = await marketApi.kline(REF_INDEX_CODE, 'day', 'qfq', KLINE_COUNT);
      const dates = (k.rows ?? []).map((r) => r.date).sort();
      refTradingDates = dates.length ? dates : null;
      return refTradingDates;
    } catch {
      return null;
    }
  })();
  return refLoading;
}

/**
 * 用参考日历构造个股停牌区间：参考日历中存在、但个股 K 序列缺失（且位于记录日之后）的交易日，
 * 视为个股停牌，合并为连续区间。市场休市日本就不在参考日历中，不会误判为停牌。
 */
function buildSuspensionRanges(
  stockDaily: KlineRow[],
  refDates: string[] | null,
  fromDate: string,
): SimSuspensionRange[] {
  if (!refDates || refDates.length === 0) return [];
  const stockSet = new Set(stockDaily.map((r) => r.date));
  const ranges: SimSuspensionRange[] = [];
  let curStart: string | null = null;
  let curEnd: string | null = null;
  for (const d of refDates) {
    if (d <= fromDate) continue;
    if (!stockSet.has(d)) {
      if (curStart == null) {
        curStart = d;
        curEnd = d;
      } else {
        curEnd = d;
      }
    } else if (curStart != null) {
      ranges.push({ from: curStart, to: curEnd as string });
      curStart = null;
      curEnd = null;
    }
  }
  if (curStart != null) ranges.push({ from: curStart, to: curEnd as string });
  return ranges;
}

export interface RecordStrategyResult {
  strategyId: string;
  recorded: number;
  invalid: number;
  /** 命中数 < RECORD_TOP_N（样本不足）；P1 的 WinRateRecord 无此字段，仅在此汇报层暴露 */
  insufficientHits: boolean;
  errors: string[];
}

export interface SettleResult {
  settled: number;
  /** 买入日 K 未产生，或 t_close 记录日 K 尚未收盘定稿 → 跳过，保持「已记录/待买入」，留待后续结算 */
  skippedNoBuyDay: number;
  /** 当天正由盘中 1min 引擎接管（未收盘）→ 跳过日K结算，避免用盘中未定稿 OHLC 抢先定买入价 */
  skippedIntraday: number;
  errors: number;
}

export interface DailyReport {
  date: string;
  /** 记录窗口内且当日已覆盖（新记录或已存在） */
  recorded: boolean;
  /** 当前是否处于记录窗口（14:50-15:00） */
  windowOpen: boolean;
  /** 15:00 后打开且当日无记录 → 当日为待后端快照 */
  pendingToday: boolean;
  recordResults: RecordStrategyResult[];
  settle: SettleResult;
  /** 待后端收盘快照回填的日期（含历史未记录工作日，回看 PENDING_LOOKBACK_DAYS） */
  pendingDays: string[];
  /** 收盘快照（口径 A）补拉结果：本次回填的日期与新增记录数 */
  backfilledDays?: string[];
  backfilledAdded?: number;
  /** 本次打开是否触发了当日收盘快照后台补跑 */
  snapshotBackfillTriggered?: boolean;
  note?: string;
}

export function useWinRateRecorder() {
  const store = useWinRateStore();
  const { records, appendRecords, replacePendingRecords, updateTrade } = store;
  const recordsRef = useRef<WinRateRecord[]>(records);
  useEffect(() => {
    recordsRef.current = records;
  }, [records]);

  const [recording, setRecording] = useState(false);
  const [settling, setSettling] = useState(false);
  // P1：互斥锁的响应式镜像。模块级 backfillInFlight 仅用于跨实例互斥，
  // 这个 state 才是驱动「补全历史快照」按钮置灰的真源（普通变量变更不触发 re-render）。
  const [inFlight, setInFlight] = useState(false);
  const [lastReport, setLastReport] = useState<DailyReport | null>(null);

  /** 记录单个战法当日的 TopN 信号（screen 按该战法过滤 → 评分降序取前 5）。每条带 recordedAt/priceSource。 */
  const recordStrategy = useCallback(
    async (
      date: string,
      cfg: StrategyWinRateConfig,
      isBackfill: boolean,
    ): Promise<RecordStrategyResult> => {
      const res: RecordStrategyResult = {
        strategyId: cfg.strategyId,
        recorded: 0,
        invalid: 0,
        insufficientHits: false,
        errors: [],
      };
      try {
        // 关键：仅传该战法 id，使 hit 的 tradePlan / score 唯一归属该战法
        // 新记录一律走全市场扫描：默认 TopN 按涨幅降序截断，普涨日会把「量价齐升
        // 2-9%」这类区间型目标票整段挡在池外（漏斗截断偏差）。历史旧记录保持原口径，不回溯。
        const screen = await marketApi.screen({
          ids: [cfg.strategyId],
          sortBy: 'changePct',
          poolSize: 300,
          scan: 'full',
        });
        if (!screen.ok) {
          res.errors.push(screen.reason ?? 'screen 失败');
          return res;
        }
        const hits: ScreenHit[] = screen.hits ?? [];
        // 双保险：确保 hit 的 strategies 含本战法 id（ids 参数已保证）
        const matched = hits.filter((h) => h.strategies.some((s: StrategyHit) => s.id === cfg.strategyId));
        res.insufficientHits = matched.length < RECORD_TOP_N;
        const top = matched.slice(0, RECORD_TOP_N);

        const recordedAt = new Date().toISOString();
        const created: WinRateRecord[] = [];
        // 仅在「确认跑过且 0 命中」时生成占位：screen.ok=false / 抛异常走上面的错误分支，
        // 绝不把「接口挂了 / 任务没跑」伪装成「系统正常、当天没票」。
        if (matched.length === 0) {
          created.push(makePlaceholderRecord({
            date,
            kind: 'no_signal',
            strategyId: cfg.strategyId,
            strategyName: cfg.strategyName,
            priceSource: 'intraday_late',
            backfilled: isBackfill,
            recordedAt,
            buyTiming: cfg.buyTiming,
            entryStyle: cfg.entryStyle,
            entryTimeWindow: cfg.entryTimeWindow,
            holdDays: cfg.holdDays,
            paramVersion: cfg.paramVersion,
          }));
        }
        for (const hit of top) {
          // 仅行情缺失（停牌/退市/无报价）判不可买入；涨停票一律生成 open 记录，
          // 交由结算侧 simulateTrade 按 buyTiming 判定（t_close 封板 / t_next_open 一字板、高开）。
          // 旧逻辑把涨停票在记录生成时直接标 invalid，导致这些记录永不结算、封板拦截形同虚设。
          const unbuyable = hit.price == null;
          let tPlus1: string | null = null;
          const anomalies: WinRateAnomaly[] = [];
          if (!unbuyable) {
            // T+1 可卖日预估（best-effort）：记录时买入日 K 通常尚未产生，算不出属正常现象，
            // 绝不在记录时盖 data_missing（data_missing 只由结算逻辑在买入日真正缺失时判定）。
            // 买入时机分支：优先记录日的（t_close / 混合）取记录日索引；t_next_open 取次日。
            // 混合时机可能顺延，这里只是 best-effort 预估；结算时会按 trade.buyDate 重算 tPlus1SellDate。
            try {
              const k = await marketApi.kline(hit.fullCode, 'day', 'qfq', KLINE_COUNT);
              const daily = k.rows ?? [];
              const bt: BuyTiming = cfg.buyTiming ?? 't_next_open';
              const preferToday = bt === 't_close' || bt === 't_close_or_next_open';
              const idx = preferToday
                ? daily.findIndex((r) => r.date === date)
                : firstIndexAfter(daily, date);
              if (idx >= 0 && idx + 1 < daily.length) tPlus1 = daily[idx + 1].date;
              // 否则 tPlus1 保持 null，结算时由 simulateTrade 用完整 K 线重算（买入日未到，不标异常）
            } catch {
              /* tPlus1 保持 null，结算时由 simulateTrade 内部重算 */
            }
          }
          const trade: TradeRecord = {
            buyDate: null,
            buyPrice: null,
            sellDate: null,
            sellPrice: null,
            holdDays: null,
            returnPct: null,
            sellReason: 'unknown',
            status: unbuyable ? 'invalid' : 'open',
            anomalies: unbuyable ? ['unbuyable'] : anomalies,
            backfilled: isBackfill,
          };
          const rec: WinRateRecord = {
            id: genWinRateRecordId(),
            date,
            strategyId: cfg.strategyId,
            strategyName: cfg.strategyName,
            code: hit.code,
            name: hit.name,
            determinismScore: hit.score?.total ?? null,
            scoreFactors: hit.score?.factors ?? null,
            signalStrength: hit.strategies.find((s) => s.id === cfg.strategyId)?.hitRatio ?? null,
            signalStrengthSource: 'hitRatio',
            recordedPrice: hit.price ?? null,
            // 复用 TradePlan 买卖区间：t_close 涨停才置 null；次日介入型涨停仍有区间，
            // 由 limitUpNextSession 标记，不能按「涨停不可买入」丢弃。
            buyLow: hit.tradePlan?.buyLow ?? null,
            buyHigh: hit.tradePlan?.buyHigh ?? null,
            buyBasis: hit.tradePlan?.buyBasis ?? null,
            buyBlockedByLimitUp: hit.tradePlan?.buyBlockedByLimitUp === true,
            limitUpNextSession: hit.tradePlan?.limitUpNextSession === true,
            missing: Array.isArray(hit.tradePlan?.missing) ? hit.tradePlan.missing : [],
            stop: hit.tradePlan?.stop ?? null,
            target1: hit.tradePlan?.target1 ?? null,
            target2: hit.tradePlan?.target2 ?? null,
            // 持有周期取 winrate-config 已解析的 {min,max}（与 sim 读取口径一致）
            holdDays: cfg.holdDays,
            tPlus1SellDate: tPlus1,
            paramVersion: STRATEGY_PARAM_VERSION,
            buyTiming: cfg.buyTiming,
            // 【盘中实时买入引擎】记录时快照买入风格 + 锁定唯一盘中触发日。
            // daily_only（隔夜持股 / 未接入战法）不参与盘中监控，entryTargetDate 置 null。
            // 历史旧记录无这些字段 → 按 daily_only 处理，零回归。
            entryStyle: cfg.entryStyle,
            entryTimeWindow: cfg.entryTimeWindow,
            entryTargetDate: cfg.entryStyle === 'daily_only' ? null : nextTradingDateGuess(date),
            backfilled: isBackfill,
            // 触发时机口径：短期方案一律为盘中尾盘快照
            recordedAt,
            priceSource: 'intraday_late',
            // 命中样本不足（该战法当日命中数 < RECORD_TOP_N=5）；统计层据此标记样本不足
            insufficientHits: res.insufficientHits,
            trade,
          };
          created.push(rec);
        }
        // Bug1 修复：写入前按 (date, strategyId, code) 去重，避免同日同战法同股票重复记录。
        // 背景：appendRecords 仅按 id 去重，而每条记录生成随机新 id，抓不住「同日+同战法+同股票」的重复；
        // 例如在同一记录日对同战法重复触发（含 ?wrForce=1 多次）会把聚众股份 603037 记成两条。
        const existingCodes = new Set(
          recordsRef.current
            .filter((r) => r.date === date && r.strategyId === cfg.strategyId)
            .map((r) => r.code),
        );
        const fresh = created.filter((rec) => !existingCodes.has(rec.code));
        appendRecords(fresh);
        res.recorded = fresh.length;
        res.invalid = fresh.filter((r) => r.trade.status === 'invalid').length;
        return res;
      } catch (e) {
        res.errors.push((e as Error).message ?? String(e));
        return res;
      }
    },
    [appendRecords],
  );

  /**
   * 结算所有 status=open 记录（含「已记录/待买入」）：调 kline + simulateTrade，结果写回 store（已平仓不可改）。
   * 结算不受窗口限制；是否推进由 canSettleRecord 判定，买入日收盘即落盘 buyPrice。
   */
  const settleOpenRecords = useCallback(async (): Promise<SettleResult> => {
    const result: SettleResult = { settled: 0, skippedNoBuyDay: 0, skippedIntraday: 0, errors: 0 };
    // 读最新内存 state（而非 recordsRef.current）：保证同一次周期内刚 append 的补拉/记录记录也能被结算
    const openRecords = getLiveRecords().filter((r) => r.trade.status === 'open');
    if (openRecords.length === 0) return result;
    const now = new Date();
    const todayStr = localDate(now);
    const beforeClose = isWeekday(now) && now.getHours() * 60 + now.getMinutes() < MARKET_CLOSE_MINS;
    const refDates = await getReferenceTradingDates().catch(() => null);
    for (const rec of openRecords) {
      try {
        // 【盘中实时买入引擎】当天是盘中接管日且尚未收盘：交给 useIntradayMonitor 用真实
        // 1min 数据判定，不用盘中未定稿的日K抢先结算（否则会用不完整 OHLC 提前定买入价，
        // 绕过实时监控、且与晚间兜底口径不一致）。15:00 后或次日打开应用 → 守卫失效，
        // settleOpenRecords 正常执行晚间日K兜底（含 intraday_limit 翻案），保证绝对不漏票。
        // 收盘前【一律】跳过（不论盘中是否已判定 bought / unfilled）：若 14:50 已写 unfilled
        // 却放行，会用盘中未定稿日K抢先定案，把本该晚间翻案买入的票提前判未成交，违背
        // 「绝对不漏票」；bought 同理应等完整日K推进卖出。15:00 后 beforeClose=false，守卫自然失效。
        // 【隔夜 14:55/14:57 修复】隔夜持股法买入发生在记录日尾盘 14:57，收盘前交盘中监控兑现复核价；
        // 不能用盘中未定稿日K提前定案（会把已在 14:57 成交的票误判为封板未成交）。15:00 后守卫失效，
        // settleOpenRecords 正常日K兜底（simulateTrade 已支持 entryPriceHint 优先），保证最后保险仍在。
        const ordinaryIntradayDay =
          rec.entryTargetDate === todayStr &&
          rec.entryStyle != null &&
          rec.entryStyle !== 'daily_only';
        const overnightRecordDay = isOvernightWindowRecord(rec) && rec.date === todayStr;
        // 【2026-12-03 实盘事故守卫】第三条：卖出日(T+1)==今天且未收盘 → 强制跳过。
        // 实盘证据：时空科技(12-02买入/12-03开盘被隔夜清仓)、华友钴业(盘中实时价33.28被判量价背离)。
        // 根因：当日日K未定稿(close=盘中实时价、high/low只到当前)，盘中结算会提前触发
        // 动态离场(overnight_exit/破均线/量价背离)。守卫后交 useIntradayMonitor 用分钟线判；
        // 15:00 后 beforeClose=false，守卫自然失效，完整日K兜底照常(覆盖用户没开页面场景)。
        const tPlus1Guard = shouldDeferSettleUntilClose({
          buyDate: rec.trade.buyDate,
          todayStr,
          nowMins: now.getHours() * 60 + now.getMinutes(),
          isTodayWeekday: isWeekday(now),
          refDates,
        });
        // 【2026-12-07 买入侧守卫】待买入（open + buyPrice==null）在收盘前一律跳过日K重算，
        // 与卖出侧 T+1 守卫对称。根因：残缺日K的 close=盘中实时价、high/low 只到当前，
        // 用它判早盘买入窗口会把盘中已按真实分钟价买入的票覆盖成"触发超时未买入"缝合怪。
        // 已买入（buyPrice!=null）记录不受此守卫影响，照常走卖出侧守卫与结算；
        // 15:00 后 beforeClose=false，完整日K兜底照常补算买入（覆盖用户没开页面场景）。
        const pendingBuyGuard = shouldDeferBuySettleBeforeClose({
          status: rec.trade.status,
          buyPrice: rec.trade.buyPrice,
          beforeClose,
        });
        if (beforeClose && (ordinaryIntradayDay || overnightRecordDay ||
            tPlus1Guard.defer || pendingBuyGuard)) {
          result.skippedIntraday++;
          continue;
        }
        const k = await marketApi.kline(toFullCode(rec.code), 'day', 'qfq', KLINE_COUNT);
        const daily = k.rows ?? [];
        if (!daily.length) {
          // K 线彻底缺失（网络/源抖动，或代码前缀不被数据源识别）：留待下轮结算。
          // 但必须留下可见异常标注，避免记录静默卡死在「待买入」、异常列一直显示「—」。
          // 只写 anomalies、绝不改 status（状态机与 375 验收零回归）；下轮结算成功时
          // simulateTrade 会清空 anomalies，标记自动消失。
          if (!rec.trade.anomalies.includes('data_missing')) {
            updateTrade(rec.id, { anomalies: [...rec.trade.anomalies, 'data_missing'] });
          }
          result.errors++;
          continue;
        }
        // 结算推进判定（与 simulateTrade 共用 locateBuyDayIndex / canSettleRecord，纯函数可离线验收）：
        //  - 买入日 K 未产生 → 跳过，保持「已记录/待买入」，绝不标 data_missing；
        //  - t_close 买入日=记录日：记录窗口内该 K 可能是盘中快照，等记录日后出现新 K 才算收盘定稿；
        //  - t_next_open：买入日 K 一旦存在即为完整收盘日 K，即使其后的 T+1 卖出日 K 未产生也放行，
        //    交由 simulateTrade 的 tPlus1SellDate==null 分支落盘 buyPrice（返回 open，不标 data_missing）。
        //    这样「买入日（T+1）收盘即落盘」，记录当天即从「待买入」迁移到「持仓中」。
        //    旧实现在此处按 buyIdx+1>=length 跳过，会把买入价落盘推迟到 T+2。
        if (!canSettleRecord(rec, daily)) {
          result.skippedNoBuyDay++;
          continue;
        }
        const ranges = buildSuspensionRanges(daily, refDates, rec.date);
        let { trade } = simulateTrade(rec, daily, { suspensionRanges: ranges });
        // 【2026-12-01 时点清仓接分钟线】隔夜持股 T+1 若走到时点清仓（overnight_exit），
        // 先拉卖出日 9:30-10:00 的 1min 线，用真实 10:00 价重算；拉不到才保留日K近似（带标注）。
        // 只对命中 overnight_exit 的记录发请求，避免每笔结算都拉分钟线。
        if (trade.sellReason === 'overnight_exit' && trade.sellDate != null) {
          const code6 = String(rec.code ?? '').replace(/^(sh|sz|bj)/i, '').slice(-6);
          const expiryBars = await fetchMinuteBars(code6, 1, 500).catch(() => [] as Awaited<ReturnType<typeof fetchMinuteBars>>);
          const dayBars = expiryBars.filter(
            (b) => b.date === trade.sellDate || b.date.startsWith(trade.sellDate + ' ') || b.date.startsWith(trade.sellDate + 'T'),
          );
          const rows = minuteBarsToExpiryRows(dayBars);
          if (rows.length > 0) {
            const withMinutes = simulateTrade(rec, daily, {
              suspensionRanges: ranges,
              minuteBars: rows,
            });
            // 仅在确实拿到时点价（非近似）时采用，否则保留原日K近似结果
            if (withMinutes.trade.sellReason === 'overnight_exit' &&
                !(withMinutes.trade.anomalies || []).includes('expiry_approx_price')) {
              trade = withMinutes.trade;
            }
          }
        }
        // Step-3 分钟线歧义消解：仅对「日K 歧义（ambiguous_intraday 且已排除分母）」记录登记候选日 + pending 元数据。
        // winrate-sim 是日K引擎，不碰分钟线；候选日用 findAmbiguousCandidateDay 复刻 sim ③ 复算，二者口径一致。
        let minuteResolve: MinuteResolveMeta | undefined;
        if (trade.sellReason === 'ambiguous_intraday' && trade.excludedFromStats === true) {
          const cand = findAmbiguousCandidateDay(daily, rec, { suspensionRanges: ranges });
          if (cand) {
            // D = 候选日距结算执行日（now）的交易日距离；D>32 不拉取（由 resolveAmbiguities 判 overWindow）。
            const D = tradingDaysBetween(cand, localDate(), refDates);
            const rp = selectPeriod(D);
            minuteResolve = {
              candidateDay: cand,
              status: 'pending',
              requiredPeriod: rp ?? undefined,
              firstAttemptDate: localDate(),
            };
          }
        }
        // 修正次新股 tPlus1SellDate：记录时 K 仅到记录日（买入日尚未产生）→ tPlus1 估计为空/不准；
        // 结算时 K 已含买入日，按 buyDate 重算 T+1 可卖日回填（buyDate 缺失则保持原值）
        let tPlus1SellDate = rec.tPlus1SellDate;
        if (trade.buyDate != null) {
          const bi = daily.findIndex((r) => r.date === trade.buyDate);
          if (bi >= 0 && bi + 1 < daily.length) tPlus1SellDate = daily[bi + 1].date;
        }
        // 【最终死规矩】日K兜底结算同样不许让半截计划成交：
        // 一旦 buyLow 或 stop 缺失，即便 simulateTrade 给出了 buyPrice，也必须判 invalid。
        const planIncomplete =
          rec.buyLow == null ||
          rec.stop == null ||
          !Number.isFinite(rec.stop) ||
          rec.stop <= 0;
        if (planIncomplete && trade.buyPrice != null) {
          trade.status = 'invalid';
          trade.buyPrice = null;
          trade.sellPrice = null;
          trade.sellDate = null;
          trade.returnPct = null;
          trade.excludedFromStats = true;
          trade.invalidReason = '买卖计划残缺（买入区间或止损缺失），禁止买入';
          trade.anomalies = [...new Set([...(trade.anomalies || []), 'missing_plan_anomaly' as never])];
        }
        const ok = updateTrade(rec.id, {
          buyDate: trade.buyDate,
          buyPrice: trade.buyPrice,
          // 【2026-12-08】时间字段：日K兜底绝不新写入买卖时刻（保留盘中监控已写入的值；
          // 纯日K结算的记录这两个字段自始为空 → 分时图不画，绝不造假）。残缺计划撤销买入时清空。
          buyTime: planIncomplete ? null : (rec.trade.buyTime ?? null),
          invalidDate: trade.invalidDate ?? null, // 未成交判定日，明细表「信号 / 判定日」列使用
          sellDate: trade.sellDate,
          sellTime: planIncomplete ? null : (rec.trade.sellTime ?? null),
          sellPrice: trade.sellPrice,
          holdDays: trade.holdDays,
          returnPct: trade.returnPct,
          sellReason: trade.sellReason,
          status: trade.status,
          anomalies: trade.anomalies,
          // 【2026-11-27 连环 bug 修复】simulateTrade 已算出这三项，写回必须一并带上。
          // 旧实现漏写 → closed 记录 trade.ruleVersion 仍为 null → 下次加载被 migrateWinRateRecord
          // 误判成 v1-legacy（历史规则）+ excludedFromStats=true（假的日K/分钟线歧义）。
          ruleVersion: trade.ruleVersion,
          excludedFromStats: trade.excludedFromStats,
          invalidReason: trade.invalidReason,
          // 【2026-11-18 事故修复】simulateTrade 重算时已把盘中「未成交」软标记清成 null，
          // 必须一并写回；否则 status/sellPrice 是已平仓、软标记却残留，表格会显示缝合怪。
          intradayEntryResolved: trade.intradayEntryResolved,
          tPlus1SellDate,
          minuteResolve,
        });
        if (ok.ok) result.settled++;
        else result.errors++;
      } catch {
        result.errors++;
      }
    }
    // Step-3：日K结算后，立即尝试分钟线消解（成功回填 / 失败保持 pending 等待下次启动扫描重试）
    await resolvePendingMinutes().catch(() => undefined);
    return result;
  }, [updateTrade]);

  /** 待后端收盘快照回填的日期：回看最近 PENDING_LOOKBACK_DAYS 个自然日，返回其中无任何记录的工作日 */
  const getPendingDays = useCallback((): string[] => {
    const todayStr = localDate();
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - PENDING_LOOKBACK_DAYS);
    const out: string[] = [];
    const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    // 读最新内存 state（而非 recordsRef.current）：补拉后本周期内即可反映已回填日期
    const records = getLiveRecords();
    while (cursor <= end) {
      if (isWeekday(cursor)) {
        const ds = localDate(cursor);
        if (ds > todayStr) break; // 防御：不跨到未来
        const hasAny = records.some((r) => r.date === ds);
        if (!hasAny) out.push(ds);
      }
      cursor.setDate(cursor.getDate() + 1);
    }
    return out;
  }, []);

/**
 * 战法级快照回填：每个候选日期都拉快照，按 date:strategyId:code 与本地合并。
 * 覆盖优先级：待买入+intraday_late 才被 close 覆盖；持仓/已平仓/未成交一律保留本地。
 * 幂等：同 key 已存在且不可覆盖 → 跳过；重复执行不产生新记录。
 * @param dates 要回填的日期列表（自动=尾部5天；手动=剩余全部）
 * @param opts.onProgress 进度回调（日期, 已完成数, 总数）
 */
async function backfillByStrategy(
  dates: string[],
  opts: { auto: boolean; onProgress?: (date: string, done: number, total: number) => void } = { auto: true },
): Promise<{ days: number; added: number; replaced: number; skippedDates: string[] }> {
  if (backfillInFlight || dates.length === 0) return { days: 0, added: 0, replaced: 0, skippedDates: [] };
  backfillInFlight = true;
  setInFlight(true);
  const out = { days: 0, added: 0, replaced: 0, skippedDates: [] as string[] };
  try {
    for (let idx = 0; idx < dates.length; idx++) {
      const d = dates[idx];
      opts.onProgress?.(d, idx + 1, dates.length);
      try {
        const snapRes = await marketApi.winrateSnapshot(d);
        if (!snapRes.ok || !('snapshot' in snapRes) || !snapRes.snapshot) { out.skippedDates.push(d); continue; }
        const snap = snapRes.snapshot;
        const recordsNow = getLiveRecords();
        const existingKeys = new Set(recordsNow.map((r) => r.date + ':' + r.strategyId + ':' + r.code));
        const existingByKey = new Map(recordsNow.map((r) => [r.date + ':' + r.strategyId + ':' + r.code, r]));
        const isHistorical = d !== localDate();
        const fresh = recordsFromSnapshot(snap, isHistorical);
        const byKey = new Map(fresh.map((r) => [r.date + ':' + r.strategyId + ':' + r.code, r]));
        const plan = planStrategyMerge({
          date: d,
          strategies: (snap.strategies || []).map((s) => ({
            strategyId: s.strategyId, strategyName: s.strategyName, hits: s.hits ?? [],
          })),
          existingKeys,
          existingByKey,
          makeHit: (_hit, strat) => {
            const k = d + ':' + strat.strategyId + ':' + ((_hit as { code?: string }).code ?? '');
            return byKey.get(k) as WinRateRecord;
          },
          makeNoSignal: (strat) => {
            const k = d + ':' + strat.strategyId + ':NONE';
            return byKey.get(k) as WinRateRecord;
          },
        });
        // 【2026-12-20 修复】必须分别消费 toAdd 与 toReplace：
        // 旧实现只取 .toAdd 再按 existingKeys 二次分类，而 planStrategyMerge 已把
        // 「可覆盖的待买入 intraday_late」放进 toReplace（不在 toAdd）——导致 39 条 close 记录
        // 被静默丢弃，backfill 跑多少次都覆盖不了。这里直接用纯函数的两个结果，不重复分类。
        const added = plan.toAdd.filter(Boolean);
        const replaced = plan.toReplace.filter(Boolean);
        if (replaced.length) replacePendingRecords(replaced);
        if (added.length) appendRecords(added);
        out.added += added.length;
        out.replaced += replaced.length;
        if (added.length || replaced.length) out.days++;
      } catch { out.skippedDates.push(d); }
      await yieldToUI(); // 批间让出主线程
    }
  } finally {
    backfillInFlight = false;
    setInFlight(false);
  }
  return out;
}

  /**
   * 收盘快照补拉（口径 A）：应用打开时，拉取后端已落盘但本地缺失的收盘快照，
   * 转为 WinRateRecord（priceSource='close'）写入 store，随后由 settleOpenRecords 结算 T+1。
   * 与 recordStrategy 同等去重：按 (date, strategyId, code) 跳过已存在记录。
   * 任何网络/解析异常都静默吞掉，绝不阻断应用打开或原结算流程。
   */
  const backfillCloseSnapshots = useCallback(async (recentDays?: number): Promise<{
    dates: string[]; added: number; snapshotBackfillTriggered: boolean;
  }> => {
    const out = { dates: [] as string[], added: 0, snapshotBackfillTriggered: false };
    try {
      const datesRes = await marketApi.winrateSnapshotDates();
      // 后端已实现「userData 优先 + 项目根兜底」双读；空列表不再直接返回，仍需检测快照缺失日
      const snapshotDates = datesRes.ok && Array.isArray(datesRes.dates) ? datesRes.dates : [];
      const todayStr = localDate();
      const recordsNow = recordsRef.current;
      // 关键：existingDates 只认「真实记录」。占位记录不算，否则后续快照补出真实命中时
      // 该日会被跳过、永远补不进来（漏票）。判定口径统一到 src/domain/winrate.ts 的纯函数，
      // 可被离线验收直接覆盖（纯 hooks 逻辑无法进 tsconfig.test.json 编译图）。
      const existingDates = realRecordDates(recordsNow);
      const existingKeys = new Set(
        recordsNow.map((r) => r.date + ':' + r.strategyId + ':' + r.code),
      );
      const createdAll: WinRateRecord[] = [];

      // (1) 快照缺失日：回看窗口内的工作日，无快照、无真实记录、且非今天 → 每天一条 snapshot_missing
      const snapSet = new Set(snapshotDates);
      // 【自动补跑】今天是工作日、已过 15:05、当日快照缺失 → fire-and-forget 触发后端异步补跑。
      // 全市场扫描 11 个战法约 20 分钟，后端 setImmediate 立即返回，不阻塞应用打开；
      // 本次页面不会立刻看到结果，完成后刷新页面由 backfill 补录。
      const nowForBackfill = new Date();
      const afterSnapshotWindow =
        nowForBackfill.getHours() * 60 + nowForBackfill.getMinutes() >= 15 * 60 + 5;
      if (isWeekday(nowForBackfill) && afterSnapshotWindow && !snapSet.has(todayStr)) {
        marketApi.runWinrateSnapshot().catch(() => undefined);
        out.snapshotBackfillTriggered = true;
      }
      const start = new Date();
      start.setDate(start.getDate() - PENDING_LOOKBACK_DAYS);
      const end = new Date();
      const cursor = new Date(start.getFullYear(), start.getMonth(), start.getDate());
      const nowIso = new Date().toISOString();
      const nowForPlaceholder = new Date();
      const todayAfterClose =
        nowForPlaceholder.getHours() * 60 + nowForPlaceholder.getMinutes() >= 15 * 60 + 5;
      while (cursor <= end) {
        if (isWeekday(cursor)) {
          const ds = localDate(cursor);
          // 历史日：直接标缺失。今天：只在已过 15:05 且当日快照仍不存在时标，
          // 避免把「还没收盘」误判成「软件没跑」；补跑成功后 snapSet 含今天，占位自动消失
          // （展示层还会剔除「同日已有真实记录」的 snapshot_missing 行，双保险）。
          const dateEligible = ds < todayStr || (ds === todayStr && todayAfterClose);
          if (dateEligible && !snapSet.has(ds) && !existingDates.has(ds)) {
            createdAll.push(makePlaceholderRecord({
              date: ds,
              kind: 'snapshot_missing',
              strategyId: '__snapshot_missing__',
              strategyName: '系统',
              priceSource: 'close',
              backfilled: true,
              recordedAt: nowIso,
            }));
          }
        }
        cursor.setDate(cursor.getDate() + 1);
      }

      // (2) 自动回填范围 = snapshotDates 倒序取前 AUTO_BACKFILL_DAYS 个（尾部5天）。
      // 这是「快照日期列表的尾部5个」，不是自然日往回推5天，也不是最近5个工作日。
      // 更早的缺口留给「补全历史快照」手动入口，避免一次性灌入全部历史。
      // 战法级合并：每个候选日期都拉快照，按 date:strategyId:code 与本地比对，不再按整日跳过。
      // 互斥：手动补全进行中时自动回填跳过本轮，下次打开再补。
      if (!isBackfillInFlight()) {
        // 【2026-12-19】轻量重跑只拉最近 recentDays 天（默认 5；定时/可见性触发传 1），避免全量扫。
        const autoDates = selectAutoDates(snapshotDates, recentDays ?? AUTO_BACKFILL_DAYS);
        const autoResult = await backfillByStrategy(autoDates, { auto: true });
        out.added += autoResult.added;
        out.dates = [...new Set([...out.dates, ...autoDates.filter((d) => !autoResult.skippedDates.includes(d))])];
      }
      // (3) 统一按 (date, strategyId, code) 去重后写入；占位 code='NONE' 天然唯一
      const fresh = createdAll.filter(
        (r) => !existingKeys.has(r.date + ':' + r.strategyId + ':' + r.code),
      );
      if (fresh.length) {
        const { added } = appendRecords(fresh);
        out.added += added;
        out.dates = [...new Set(fresh.map((r) => r.date))];
      }
    } catch {
      /* 后端不可达等：保持静默，不影响应用打开 */
    }
    return out;
  }, [appendRecords]);

  /**
   * 每日周期入口（应用打开时调用）：
   *  - 第一步（口径 A）：拉后端已落盘、本地缺失的收盘快照（priceSource='close'）补录，
   *    随后由 settleOpenRecords 对其中 status=open 的记录做 T+1 结算。
   *  - 记录窗口内（14:50-15:00）：对每个未记录的 enabled 战法补记当日 TopN（priceSource='intraday_late'）。
   *  - 窗口外（<14:50 或 >=15:00）：不记录新候选。>=15:00 且当日无记录 → 当日标记「待后端快照」（见 pendingDays）。
   *  - 始终：结算所有 open 记录（买入日已发生的才结算，未来的跳过）。
   */
  const runDailyCycle = useCallback(async (): Promise<DailyReport> => {
    const now = new Date();
    const date = localDate(now);

    // 1) 收盘快照补拉（口径 A）：先把后端已落盘、本地缺失的 close 记录补进来，再算后续状态
    const backfill = await backfillCloseSnapshots();

    // 2) 基于补拉后的最新记录计算当日/待补状态（读最新内存 state，避免同周期内读到旧值）
    const liveRecords = getLiveRecords();
    const windowOpen = isWithinRecordWindow(now);
    const afterClose = isWeekday(now) && now.getHours() >= 15;
    const todayExists = listEnabledStrategies().every((c) =>
      existsForDate(liveRecords, date, c.strategyId),
    );
    const pendingToday = afterClose && !todayExists;

    const report: DailyReport = {
      date,
      recorded: false,
      windowOpen,
      pendingToday,
      recordResults: [],
      settle: { settled: 0, skippedNoBuyDay: 0, skippedIntraday: 0, errors: 0 },
      pendingDays: getPendingDays(),
      backfilledDays: backfill.dates,
      backfilledAdded: backfill.added,
      snapshotBackfillTriggered: backfill.snapshotBackfillTriggered,
    };

    if (!windowOpen && !isForceRecordEnabled()) {
      report.note =
        windowOpen === false && afterClose
          ? '已收盘且当日无记录：当日标记「待后端快照」，不写假记录；仅结算历史 open 记录。'
          : '当前不在记录窗口（14:50-15:00 交易时段内）：仅结算历史 open 记录，不做新记录。';
      setSettling(true);
      report.settle = await settleOpenRecords();
      setSettling(false);
      setLastReport(report);
      return report;
    }

    const enabled = listEnabledStrategies();
    const initialExisted = new Set(
      enabled.filter((c) => existsForDate(liveRecords, date, c.strategyId)).map((c) => c.strategyId),
    );

    setRecording(true);
    for (const cfg of enabled) {
      if (initialExisted.has(cfg.strategyId)) continue;
      const r = await recordStrategy(date, cfg, false);
      report.recordResults.push(r);
    }
    setRecording(false);

    report.recorded =
      report.recordResults.length > 0 || enabled.every((c) => initialExisted.has(c.strategyId));

    setSettling(true);
    report.settle = await settleOpenRecords();
    setSettling(false);

    report.pendingDays = getPendingDays();
    setLastReport(report);
    return report;
  }, [backfillCloseSnapshots, recordStrategy, settleOpenRecords, getPendingDays]);

  /**
   * 【2026-12-19】收盘快照 backfill 时机竞态修复：
   * runDailyCycle 只在 mount 跑一次；若用户 14:55-15:00 打开页面并在 15:05 后一直开着，
   * 后端落盘的 close 记录永远不会被补进来。这里补两个触发：
   *  ① 15:05 后每 90s 轻量重跑（只拉最近 1 天快照，backfillByStrategy 自带 in-flight 互斥）；
   *  ② 页面 visibilitychange → visible 时重跑一次（覆盖切后台后回来）。
   * 两者都只在「工作日 + 已过 15:05 + 页面可见」时触发；已覆盖/已有 close 记录由
   * planStrategyMerge + canOverwriteWithClose + appendRecords 幂等保证不重复写。
   */
  useEffect(() => {
    const runLight = () => {
      if (!shouldAutoBackfill(new Date(), document.visibilityState === 'visible')) return;
      backfillCloseSnapshots(LIGHT_BACKFILL_DAYS).catch(() => undefined);
    };
    let interval: ReturnType<typeof setInterval> | null = null;
    const kickoff = setTimeout(() => {
      runLight();
      interval = setInterval(runLight, BACKFILL_INTERVAL_MS);
    }, msUntilSnapshotWindow(new Date()));
    const onVisibility = () => {
      if (document.visibilityState === 'visible') runLight();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimeout(kickoff);
      if (interval) clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [backfillCloseSnapshots]);

  return {
    records,
    recording,
    settling,
    lastReport,
    recordStrategy,
    settleOpenRecords,
    getPendingDays,
    runDailyCycle,
    /** 手动补全所有历史缺口（含自动范围外），每批3天，批间让出主线程；幂等可中断 */
    backfillAllHistory: (onProgress?: (date: string, done: number, total: number) => void) => {
      if (backfillInFlight) return Promise.resolve({ days: 0, added: 0, replaced: 0, skippedDates: ['in-flight'], settle: undefined });
      return (async () => {
        const datesRes = await marketApi.winrateSnapshotDates().catch(() => null);
        const snapshotDates = datesRes?.ok && Array.isArray(datesRes.dates) ? datesRes.dates : [];
        const recordedDates = new Set(getLiveRecords().filter((r) => r.trade?.status !== 'empty').map((r) => r.date));
        const missing = missingSnapshotDates(snapshotDates, recordedDates);
        const batches = chunkDates(missing, 3);
        const totals = { days: 0, added: 0, replaced: 0, skippedDates: [] as string[] };
        let done = 0;
        for (const batch of batches) {
          const r = await backfillByStrategy(batch, {
            auto: false,
            onProgress: (date, idxInBatch) => onProgress?.(date, done + idxInBatch, missing.length),
          });
          totals.days += r.days; totals.added += r.added; totals.replaced += r.replaced;
          totals.skippedDates.push(...r.skippedDates);
          done += batch.length;
          await yieldToUI();
        }
        // 【2026-11-30 事故修复】手动补全是独立于 runDailyCycle 的入口：补进来的历史 close
        // 记录是 status=open / buyPrice=null（「已记录/待买入」），不在这里结算就会永远卡住。
        // canSettleRecord 无「只能结算今天」的日期守卫，历史日期 open 记录照常按买入日 K 判定；
        // 放在所有批次之后统一跑一次，避免每批重复结算（实盘 6 天 227 条曾全部卡死）。
        const settle = await settleOpenRecords();
        return { ...totals, settle };
      })();
    },
    isBackfillInFlight: inFlight,
  /** 预估手动补全规模（只读不写）：await 快照日期 + 逐日读 snapshot，返回天数与条数 */
  estimateBackfill: async (): Promise<{ days: number; records: number }> => {
    const datesRes = await marketApi.winrateSnapshotDates().catch(() => null);
    const snapshotDates = datesRes?.ok && Array.isArray(datesRes.dates) ? datesRes.dates : [];
    const recordedDates = new Set(getLiveRecords().filter((r) => r.trade?.status !== 'empty').map((r) => r.date));
    const missing = missingSnapshotDates(snapshotDates, recordedDates);
    let records = 0;
    for (const d of missing) {
      try {
        const snapRes = await marketApi.winrateSnapshot(d);
        if (snapRes.ok && 'snapshot' in snapRes && snapRes.snapshot) {
          records += (snapRes.snapshot.strategies || []).reduce(
            (n: number, s: { hits?: unknown[] }) => n + (s.hits || []).length + ((s.hits || []).length === 0 ? 1 : 0), 0);
        }
      } catch { /* 单日失败不计入预估 */ }
    }
    return { days: missing.length, records };
  },
  };
}

// 模块加载即注册分钟线消解执行器（注入 fetchMinuteBars + resolveAmbiguities + applyMinuteResolution）。
// 供 useWinRateStore.read() 启动扫描时调用；运行期 registerMinuteResolver 已就绪，settleOpenRecords 内联触发亦可用。
registerMinuteResolver(resolvePendingMinutes);
