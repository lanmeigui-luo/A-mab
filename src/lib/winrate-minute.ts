/**
 * winrate-minute.ts —— 分钟线歧义消解（Step-3 纯函数层）
 *
 * 设计原则：纯函数、无副作用、不读 localStorage / 不调 API / 不碰 React / 不碰 winrate-sim。
 * 输入候选记录（sellReason=ambiguous_intraday[excluded] 或 ambiguous_1min 或 pending）+ 注入的 fetchBars，
 * 输出消解结果（回填具体原因 / 标 pending 待重试 / 降级 ambient_1min / 超窗口）。
 *
 * ───────────────────────────────────────────────────────────────────────
 * 层级与边界（按需求 spec 修订）：
 *  - 候选日 = 歧义候选日（首个可卖日双边触及日）；D = 候选日距结算执行日的交易日距离。
 *  - D≤3   → period=1（1min，~4 交易日窗口）
 *  - 4≤D≤21 → period=5（5min，~21 交易日窗口）
 *  - 22≤D≤32 → period=15（15min，~32 交易日窗口，数据源最深的墙）
 *  - D>32   → 不拉取，直接降级 ambiguous_intraday（"超出分钟线窗口"），不重试
 *  - 回退链：首选 period 拉到的 bars 不含候选日 → 试更粗 period（p1→p5→p15，受 D 上界约束）→ 仍拉不到才降级。
 *    即 period=1 一失败不立即降级，而是回退到 period=5/15（若 D 允许）。
 *  - 聚合：按 (code, period) 分组，同一 stock 同一 period 只拉一次；同 stock 多候选日共享该次拉取的 bars。
 *  - ambiguous_1min 与 ambiguous_intraday 一样排除分母（excludedFromStats=true）。
 *    层级注释：1min 窗口仅 ~4 天，候选 D>4 落 period=5/15 或降级；即便落在 period=1 窗口内、
 *    但 1min 数据仍无法消解（序列缺失 / 同根 bar 双边无法定序）→ 记 ambiguous_1min。
 *
 * 时效（pending 重试放弃）：
 *  - 有交易日历工具（refTradingDates）→ 按交易日计数，>30 交易日放弃。
 *  - 无交易日历 → 自然日 ×1.4 ≈ 42 自然日近似（注释：非精确交易日），>42 自然日放弃。
 *  - 不硬编码"30 天"。
 * ───────────────────────────────────────────────────────────────────────
 */

import type { WinRateRecord, TradeRecord, SellReason, MinuteResolveMeta, EntryStyle, EntryTimeWindow } from '../domain/winrate';
import type { KlineRow } from '../domain/types';
import { TRADE_RULE_VERSION } from '../domain/winrate-config';
import { isWithinEntryTimeWindow, isFullDayEntryWindow } from './tradingTime';

/** 单根分钟 K 线（由服务端 kline-min 的 KlineRow 映射而来，仅取 OHLC） */
export interface MinuteBar {
  date: string; // 分钟 K 的日期时间，如 "2026-01-03 09:31:00"
  open: number;
  high: number;
  low: number;
  close: number;
  volume?: number;
}

/** fetchBars：注入的分钟线拉取函数（便于测试 mock；真实实现走 marketApi.klineMin） */
export type FetchMinuteBars = (code: string, period: 1 | 5 | 15, limit?: number) => Promise<MinuteBar[]>;

/** 时效阈值：30 交易日（有交易日历时）；无日历时按 42 自然日近似（×1.4，非精确交易日） */
const PENDING_ABANDON_TRADING_DAYS = 30;
const PENDING_ABANDON_NATURAL_DAYS = 42;

/** KlineRow（服务端 kline-min 返回）→ MinuteBar */
export function toMinuteBar(row: KlineRow): MinuteBar {
  return { date: row.date, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume };
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

function normalizeDate(now: Date | string): string {
  if (typeof now === 'string') return now.length >= 10 ? now.slice(0, 10) : now;
  return now.toISOString().slice(0, 10);
}

function dateLT(a: string, b: string): boolean {
  return a < b;
}

/** 交易日距离 D：有 refTradingDates 按交易日计数；否则按自然日差（近似）。fromDate 不含、toDate 含。 */
export function tradingDaysBetween(fromDate: string, toDate: Date | string, refTradingDates?: string[] | null): number {
  const toStr = normalizeDate(toDate);
  if (refTradingDates && refTradingDates.length) {
    let n = 0;
    for (const d of refTradingDates) if (dateLT(fromDate, d) && d <= toStr) n++;
    return n;
  }
  // 无交易日历：自然日近似（注释：非精确交易日）
  const a = Date.parse(fromDate + 'T00:00:00');
  const b = Date.parse(toStr + 'T00:00:00');
  return Math.floor((b - a) / 86400000);
}

/** pending 是否过期（放弃重试）：有交易日历按 >30 交易日；否则按 >42 自然日（×1.4，非精确交易日） */
export function isPendingExpired(
  firstAttemptDate: string | undefined,
  now: Date | string,
  refTradingDates?: string[] | null,
): boolean {
  if (!firstAttemptDate) return false; // 从未尝试过 → 不视为过期，可直接重试
  const td = tradingDaysBetween(firstAttemptDate, now, refTradingDates);
  if (refTradingDates && refTradingDates.length) {
    return td > PENDING_ABANDON_TRADING_DAYS;
  }
  return td > PENDING_ABANDON_NATURAL_DAYS; // 42 自然日 ≈ 30 交易日（×1.4 近似，非精确交易日）
}

/** 选择 period（按 D 边界）；>32 返回 null（不拉取） */
export function selectPeriod(daysBetween: number): 1 | 5 | 15 | null {
  if (daysBetween <= 3) return 1;
  if (daysBetween <= 21) return 5;
  if (daysBetween <= 32) return 15;
  return null;
}

/** period 回退链（按 D 上界约束）：从最细到最粗。D>32 返回空（不拉取） */
export function periodFallbackChain(daysBetween: number): (1 | 5 | 15)[] {
  if (daysBetween > 32) return [];
  if (daysBetween >= 22) return [15];
  if (daysBetween >= 4) return [5, 15];
  return [1, 5, 15];
}

/** 从一坨分钟 bars 中切片出候选日（date 以 candidateDay 开头） */
export function sliceDayBars(bars: MinuteBar[], candidateDay: string): MinuteBar[] {
  return bars.filter((b) => b.date === candidateDay || b.date.startsWith(candidateDay + ' ') || b.date.startsWith(candidateDay + 'T'));
}

// ════════════════════════════════════════════════════════════════════════════
// 盘中实时买入引擎 · 共享纯函数层
// 盘中监控（1min bars）与晚间日K兜底（单根日K）【复用同一套区间语义】，
// 避免两条链路给出不一致的买入结论（用户拍板决策点 3「兜底判定必须复用相同 entryStyle 逻辑」）。
// ════════════════════════════════════════════════════════════════════════════

/** 买入计划（只用区间，止损 / 目标属于卖出端） */
export interface EntryPlan {
  buyLow: number | null;
  buyHigh: number | null;
  /** 止损价（元）；盘中买入死规矩要求必须有效，缺失直接 invalid */
  stop?: number | null;
  /** 当日涨停价（instant 一字板判定用）；缺失按「不拦截」，由日K兜底处理 */
  limitUpPrice?: number | null;
  /**
   * 【2026-12-02 修复3】超短线弱转强许可（仅 intraday_limit + 超短线战法）。
   * 低开跌破 buyLow 后，若 09:30-10:00 内强力拉升突破 buyHigh，允许买入。
   * 老记录无此字段 → 不启用，零回归。
   */
  weakToStrong?: {
    enabled: boolean;
    /** 超短线早盘窗口结束时刻（默认 '10:00'） */
    endWindow: string;
  } | null;
  /**
   * 【2026-12-11 打板专用】首板打板 / 连板晋级在 intraday_limit 模式下的受控判定开关。
   * 规则：①09:30 开盘 open>buyHigh → high_open_unfilled 全天作废（即使回落）；
   *      ②低开(open<buyLow)不判死，早盘窗口内首次 high>=buyLow 按进入价买入；
   *      ③开盘在区间内正常买；④盘中跌破 buyLow 且未上穿收回 → 不买（不接飞刀）。
   * 仅打板战法置 true；其余 intraday_limit 战法保持通用逻辑（零回归）。
   */
  boardEntry?: boolean;
}

/** 盘中买入判定结果 */
export type EntryDecision =
  | { kind: 'bought'; buyPrice: number; barDate: string }
  /** instant 9:30 一次性判定为未成交（高开超限 / 一字板 / 低开） */
  | { kind: 'unfilled' }
  /** 【2026-12-11 打板专用】09:30 开盘 open>buyHigh（高开超限）→ 全天作废，即使盘中回落 */
  | { kind: 'high_open_unfilled'; barDate: string }
  /** 买卖计划残缺（buyLow 或 stop 缺失）→ 绝对禁止买入，直接终态 invalid */
  | { kind: 'invalid' }
  /**
   * 价格条件已达成，但触发时刻落在该战法允许买入窗口之外 → 不买，留痕复盘。
   * barDate = 首个窗口外触发 bar；调用方写 entry_time_window_exceeded 异常标注，不进持仓。
   */
  | { kind: 'window_exceeded'; barDate: string }
  /** 尚未触发 / 不适用 / 无计划：保持「待买入」，继续监控或交日K兜底 */
  | { kind: 'skip' };

/**
 * 价格区间 [low, high] 是否与买入区间 [buyLow, buyHigh] 有交集。
 * 字段缺失一律按「无界」放行（沿用领域约定：缺失不拦截、不用 0 冒充行情）。
 * 这是「绝对不漏票」的核心判据：只要当日曾有一刻价格落入区间，即认为可买。
 */
export function buyRangeOverlap(
  low: number,
  high: number,
  buyLow: number | null,
  buyHigh: number | null,
): boolean {
  if (!(low <= high)) return false;
  if (buyHigh != null && low > buyHigh) return false; // 全天最低都高于买高
  if (buyLow != null && high < buyLow) return false; // 全天最高都低于买低
  return true;
}

/** 把成交价 clamp 进买入区间（开盘价在区间内直接用开盘价，否则取最近边界） */
export function clampToBuyRange(price: number, buyLow: number | null, buyHigh: number | null): number {
  let p = price;
  if (buyLow != null && p < buyLow) p = buyLow;
  if (buyHigh != null && p > buyHigh) p = buyHigh;
  return p;
}

/**
 * 【2026-12-11 打板专用受控判定】首板打板 / 连板晋级从 instant 改为 intraday_limit 后，
 * 用本函数严格约束早盘打板语义（绝不「突破就买」）。调用方需保证 bars 已按同一交易日切片、升序。
 *
 * 四条规则：
 *  ① 开盘超限必死：09:30 首根 open > buyHigh → high_open_unfilled，当天后续哪怕回落也绝不买入；
 *     一字涨停（open≥涨停价且四价相等）同样买不进 → unfilled。
 *  ② 低开不判死 + 抓弱转强：open < buyLow 时继续监控，窗口内首次出现 high>=buyLow（盘中进入/收复区间）
 *     → 按进入价成交（clamp 到区间）；若始终未上穿 buyLow → 不买。
 *  ③ 开盘在区间内：正常按盘中落入区间的价格买入（等价于通用 intraday_limit 首根命中）。
 *  ④ 不接飞刀：盘中跌破 buyLow 且未上穿收回的 bar 不触发买入——买点必须是「high 曾上穿 buyLow」的那根，
 *     严格低于 buyLow 的 bar（high<buyLow）直接跳过，绝不在下跌途中接刀。
 *
 * 与前修复的关系：通用 intraday_limit 刻意允许「开盘超限后回落买入」（见 evaluateIntradayEntry 注释），
 * 本函数仅服务打板战法（plan.boardEntry=true），两条语义互不干扰。
 */
export function evaluateBoardEntry(
  bars: MinuteBar[],
  plan: EntryPlan,
  window?: EntryTimeWindow | null,
): EntryDecision {
  if (bars.length === 0 || plan.buyLow == null || plan.buyHigh == null) return { kind: 'skip' };
  const first = bars[0];

  // ① 开盘超限必死：一字涨停 / 高开超 buyHigh → 全天作废，不看后续任何回落 bar
  const oneWordLimit =
    plan.limitUpPrice != null &&
    first.open >= plan.limitUpPrice &&
    first.open === first.high && first.high === first.low && first.low === first.close;
  if (oneWordLimit) return { kind: 'unfilled' };
  if (first.open > plan.buyHigh) return { kind: 'high_open_unfilled', barDate: first.date };

  // ③ 开盘在区间内（open ∈ [buyLow, buyHigh]）→ 首根即买入，按开盘价（已在区间内）
  if (first.open >= plan.buyLow && first.open <= plan.buyHigh) {
    if (!isWithinEntryTimeWindow(window, first.date)) {
      return { kind: 'window_exceeded', barDate: first.date };
    }
    return { kind: 'bought', buyPrice: first.open, barDate: first.date };
  }

  // ② + ④ 低开（open < buyLow）：窗口内找首根「high 上穿 buyLow」的 bar。
  // high<buyLow 的 bar 一律跳过（④ 不接飞刀：下跌途中不买）；首次 high>=buyLow 才买（② 弱转强收复）。
  for (const b of bars) {
    const high = Math.max(b.open, b.close, b.high);
    if (high < plan.buyLow) continue; // 仍在区间下方 → 不接飞刀
    if (!isWithinEntryTimeWindow(window, b.date)) {
      // 上穿发生在窗口外：记录留痕，但不买（打板窗口严格，过时作废）
      return { kind: 'window_exceeded', barDate: b.date };
    }
    // 按进入价成交：开盘已在上穿后的区间内用开盘价，否则 clamp 到 buyLow（进入区间的第一刻）
    return { kind: 'bought', buyPrice: clampToBuyRange(b.open, plan.buyLow, plan.buyHigh), barDate: b.date };
  }

  return { kind: 'skip' }; // 全天未上穿 buyLow → 不买（飞刀未收回）
}

/**
 * 盘中买入主判定（纯函数，供 useIntradayMonitor 与离线验收共用）。
 * 调用方必须先按【同一交易日】切片（sliceDayBars）并按时间升序传入，避免缺口回填串日。
 *  - daily_only（含老记录缺省）→ skip：完全不参与盘中买入，只交日K结算。
 *  - instant → 只看第一根 bar（9:30）的 open：一字板 / 高开超限 / 低开 → unfilled，否则买入。
 *  - intraday_limit → 找第一根「价格区间与买入区间有交集」的 bar，落入即买（clamp 成交价）。
 * 无买入计划（buyLow 与 buyHigh 同为 null，如涨停票）→ skip，交日K兜底，绝不误买。
 */
export function evaluateIntradayEntry(
  bars: MinuteBar[],
  plan: EntryPlan,
  entryStyle: EntryStyle | null | undefined,
  window?: EntryTimeWindow | null,
): EntryDecision {
  const style = entryStyle ?? 'daily_only';
  if (style === 'daily_only' || bars.length === 0) return { kind: 'skip' };
  // 【绝对死规矩】买入下限或止损缺失 ⇒ 半截计划，一律 invalid，绝不买入。
  // 不区分战法：龙回头的路径错位、低吸的 MA10 缺失、超跌反弹的 low30 缺失全部在此封死。
  if (plan.buyLow == null || plan.stop == null || !Number.isFinite(plan.stop) || plan.stop <= 0) {
    return { kind: 'invalid' };
  }
  if (plan.buyHigh == null) return { kind: 'skip' };

  // 【2026-12-11】打板专用受控判定：首板/连板改 intraday_limit 后，走严格早盘打板语义，
  // 绝不复用通用 intraday_limit 的「开盘超限后回落也买」（那会变成无脑接回落）。
  if (style === 'intraday_limit' && plan.boardEntry === true) {
    return evaluateBoardEntry(bars, plan, window);
  }

  if (style === 'instant') {
    const first = bars[0];
    const oneWordLimit =
      plan.limitUpPrice != null &&
      first.open >= plan.limitUpPrice &&
      first.open === first.high &&
      first.high === first.low &&
      first.low === first.close;
    if (oneWordLimit) return { kind: 'unfilled' }; // 一字涨停无卖盘，买不进
    if (plan.buyHigh != null && first.open > plan.buyHigh) return { kind: 'unfilled' }; // 高开超限
    if (plan.buyLow != null && first.open < plan.buyLow) return { kind: 'unfilled' }; // 低开跌破区间
    // 打板只在窗口内做 9:30 一次性判定（首板/连板 09:30-10:30）；窗口外触发即作废留痕。
    if (!isWithinEntryTimeWindow(window, first.date)) {
      return { kind: 'window_exceeded', barDate: first.date };
    }
    return { kind: 'bought', buyPrice: first.open, barDate: first.date };
  }

  // intraday_limit：逐分钟找首个【落在买入窗口内】且进入买入区间的 bar。
  // 窗口外的触发不买、记下首个越窗时刻；若整段只有越窗触发 → window_exceeded 留痕。
  let exceededBarDate: string | null = null;
  for (const b of bars) {
    const low = Math.min(b.open, b.close, b.low);
    const high = Math.max(b.open, b.close, b.high);
    if (!buyRangeOverlap(low, high, plan.buyLow, plan.buyHigh)) continue;
    if (!isWithinEntryTimeWindow(window, b.date)) {
      if (!exceededBarDate) exceededBarDate = b.date;
      continue;
    }
    return {
      kind: 'bought',
      buyPrice: clampToBuyRange(b.open, plan.buyLow, plan.buyHigh),
      barDate: b.date,
    };
  }

  // 【2026-12-02 修复3】超短线弱转强：低开跌破 buyLow 后全天不进区间，
  // 若在 weakToStrong 窗口内（09:30-10:00）强力拉升突破 buyHigh → 允许买入。
  // 触发线 = 突破 buyHigh（严格口径，不用昨收）；成交价 clamp 到 buyHigh（不追高超上限）。
  // 老记录无 weakToStrong → 不启用（零回归）；日K兜底的 low_open_unfilled 不受影响（仍硬拦截）。
  if (plan.weakToStrong?.enabled && plan.buyHigh != null && bars.length > 0) {
    const firstOpen = bars[0].open;
    const lowOpened = plan.buyLow != null && firstOpen < plan.buyLow;
    if (lowOpened) {
      // 复用与正常买入同一套窗口判定口径（09:30 → 战法窗口结束时刻）
      const weakWindow: EntryTimeWindow = {
        start: '09:30', end: plan.weakToStrong.endWindow || '10:00',
        mode: 'intraday', note: '超短线弱转强窗口',
      };
      for (const b of bars) {
        if (!isWithinEntryTimeWindow(weakWindow, b.date)) continue;
        const high = Math.max(b.open, b.close, b.high);
        if (high > plan.buyHigh) {
          return {
            kind: 'bought',
            buyPrice: plan.buyHigh, // 突破 buyHigh 后按上限成交，不追高
            barDate: b.date,
          };
        }
      }
    }
  }

  if (exceededBarDate) return { kind: 'window_exceeded', barDate: exceededBarDate };
  return { kind: 'skip' };
}

/**
 * 日K兜底买入复核（与 evaluateIntradayEntry 共享 buyRangeOverlap / clampToBuyRange，口径唯一）。
 * 对「entryStyle=intraday_limit + 非 t_close」的记录【无条件】启用，不再要求盘中 unfilled 软标记：
 * 用买入日日内 low/high 复核是否曾进入买入区间；进过 → 判定买入，
 * 保证「开盘超限、盘中回落进区间」的票不被日K开盘价判死（绝对不漏票）。
 * 返回 null = 全天未进入（交 simulateTrade 按开盘价原逻辑处理未成交）。
 * instant（首板打板 / 连板晋级）/ daily_only 不走此处：instant 按开盘价判定以保持开盘秒买语义，
 * daily_only 尾盘买入本就不参与盘中监控。
 * 【时间窗口】仅覆盖 09:30-14:50 的全天挂单战法允许日K翻案；早盘窗口（打板/超短）
 * 与尾盘窗口（隔夜）不得用日内极值翻案——日K无法证明极值发生在允许时段。
 */
export function evaluateDailyEntryFallback(
  dayK: { open: number; high: number; low: number; close: number },
  plan: EntryPlan,
  entryStyle: EntryStyle | null | undefined,
  window?: EntryTimeWindow | null,
): { buyPrice: number } | null {
  if ((entryStyle ?? 'daily_only') !== 'intraday_limit') return null;
  // 日K只有 OHLC、无分钟时点，无法证明日内极值发生在允许窗口内。
  // 只有覆盖 09:30-14:50 的全天挂单战法才允许用日内极值翻案；
  // 打板 / 超短 / 隔夜窗口一律不翻案（避免用下午的极值冒充早盘买点）。
  if (!isFullDayEntryWindow(window)) return null;
  if (plan.buyLow == null && plan.buyHigh == null) return null;
  const low = Math.min(dayK.open, dayK.close, dayK.low);
  const high = Math.max(dayK.open, dayK.close, dayK.high);
  if (!buyRangeOverlap(low, high, plan.buyLow, plan.buyHigh)) return null;
  return { buyPrice: clampToBuyRange(dayK.open, plan.buyLow, plan.buyHigh) };
}

export interface DisambiguateInput {
  bars: MinuteBar[]; // 当日分钟序列（已切片）
  stop: number | null;
  target1: number | null;
  target2: number | null;
}

export interface DisambiguateResult {
  resolved: boolean;
  reason?: SellReason; // 'stop_loss' | 'target1' | 'target2'
  sellPrice?: number;
  /** 触发 bar 在输入序列中的索引（供调用方取触发时刻）；未定序/歧义时为 undefined */
  idx?: number;
}

/**
 * 盘中定序：遍历当日分钟 bar，找「首次下穿 stop（low≤stop）」与「首次上穿 target（high≥target）」的先后。
 * 优先级（与 sim ③ 盘中单边一致）：止损先 → 目标二 → 目标一。
 * 若止损与某目标落在同一根 bar（idx 相同）→ 该粒度无法定序 → resolved=false（交由上层降级 ambiguous_1min/intrad）。
 */
export function disambiguateIntraday(input: DisambiguateInput): DisambiguateResult {
  let firstStopIdx = -1;
  let firstT2Idx = -1;
  let firstT1Idx = -1;
  for (let i = 0; i < input.bars.length; i++) {
    const b = input.bars[i];
    if (firstStopIdx < 0 && input.stop != null && b.low <= input.stop) firstStopIdx = i;
    if (firstT2Idx < 0 && input.target2 != null && b.high >= input.target2) firstT2Idx = i;
    if (firstT1Idx < 0 && input.target1 != null && b.high >= input.target1) firstT1Idx = i;
  }
  const candidates = [
    { idx: firstStopIdx, reason: 'stop_loss' as SellReason, price: input.stop! },
    { idx: firstT2Idx, reason: 'target2' as SellReason, price: input.target2! },
    { idx: firstT1Idx, reason: 'target1' as SellReason, price: input.target1! },
  ].filter((c) => c.idx >= 0);
  if (candidates.length === 0) return { resolved: false };
  candidates.sort((a, b) => a.idx - b.idx);
  const win = candidates[0];
  // 若止损与某目标在同一根 bar → 该粒度无法定序
  const sameBar = candidates.filter((c) => c.idx === win.idx);
  if (sameBar.length > 1) return { resolved: false };
  return { resolved: true, reason: win.reason, sellPrice: win.price, idx: win.idx };
}

/** 复刻 sim ③：从日 K 找出首个可卖日双边触及（low≤stop 且 high≥target1，且开盘未跳空）的候选日 */
export function findAmbiguousCandidateDay(
  daily: KlineRow[],
  record: WinRateRecord,
  options?: { suspensionRanges?: { from: string; to: string }[] },
): string | null {
  const buyIdx = firstIndexAfter(daily, record.date);
  if (buyIdx < 0) return null;
  const stop = record.stop;
  const t1 = record.target1;
  const t2 = record.target2;
  if (stop == null || t1 == null) return null;
  const inSusp = (d: string) =>
    !!options?.suspensionRanges?.some((r) => r.from <= d && d <= r.to);
  for (let i = buyIdx + 1; i < daily.length; i++) {
    const day = daily[i];
    if (inSusp(day.date) || day.volume === 0) continue; // 停牌/零量跳过（顺延）
    // ① 开盘跳空 → sim 不会走到 ③，该日非歧义候选
    if (day.open <= stop) continue;
    if (t2 != null && day.open >= t2) continue;
    if (day.open >= t1) continue;
    // ③ 盘中双边触及（与 sim ③ 一致）→ 候选日
    if (day.low <= stop && day.high >= t1) return day.date;
    // ④ 单边 / 到期 → 不会是 ambiguous_intraday(排除)，跳过
  }
  return null;
}

function firstIndexAfter(klines: KlineRow[], date: string): number {
  for (let i = 0; i < klines.length; i++) {
    if (dateLT(date, klines[i].date)) return i;
  }
  return -1;
}

// ───────── 消解编排 ─────────

export interface ResolveOpts {
  /** 结算执行日（now） */
  now: Date | string;
  /** 交易日历（用于 D 计算与时效判定）；无则自然日近似 */
  refTradingDates?: string[] | null;
}

export interface MinuteResolvePatch {
  trade?: Partial<TradeRecord>;
  minuteResolve: MinuteResolveMeta;
}

export interface ResolveResult {
  patches: Map<string, MinuteResolvePatch>;
  /** 成功消解并回填（excludedFromStats=false） */
  resolved: number;
  /** 永久降级（超窗口/超时效/无法定序 → ambiguous_1min 或 ambiguous_intraday） */
  degraded: number;
  /** D>32 直接降级（未拉取） */
  overWindow: number;
  /** 各 period 实际拉取次数（按 (code,period) 聚合后） */
  fetchCounts: { 1: number; 5: number; 15: number };
}

function needsResolution(r: WinRateRecord): boolean {
  const sr = r.trade.sellReason;
  const st = r.trade.minuteResolve?.status;
  if (st === 'resolved' || st === 'degraded') return false;
  if (sr === 'ambiguous_intraday' && r.trade.excludedFromStats === true) return true;
  if (sr === 'ambiguous_1min') return true;
  if (st === 'pending') return true;
  return false;
}

function buildResolvedPatch(
  r: WinRateRecord,
  res: DisambiguateResult,
  candidateDay: string,
  period: 1 | 5 | 15,
  ref?: string[] | null,
): MinuteResolvePatch {
  const buyPrice = r.trade.buyPrice;
  const sellPrice = res.sellPrice ?? 0;
  const returnPct = buyPrice != null ? ((sellPrice - buyPrice) / buyPrice) * 100 : null;
  const holdDays =
    r.trade.buyDate != null ? tradingDaysBetween(r.trade.buyDate, candidateDay, ref) : r.trade.holdDays;
  // Plan A 审计：保留消解前的日K结算原值，使 closed 记录的修改可追溯（合规"记录可审计"）。
  const audit = {
    originalSellReason: r.trade.sellReason,
    originalSellPrice: r.trade.sellPrice,
    originalReturnPct: r.trade.returnPct,
    originalExcludedFromStats: r.trade.excludedFromStats ?? false,
    resolvedAt: new Date().toISOString(),
    version: TRADE_RULE_VERSION,
  };
  return {
    trade: {
      sellReason: res.reason!,
      sellPrice: round2(sellPrice),
      returnPct: returnPct != null ? round2(returnPct) : null,
      holdDays: holdDays ?? null,
      excludedFromStats: false,
      status: 'closed',
      sellDate: candidateDay,
      anomalies: r.trade.anomalies,
      minuteResolutionAudit: audit,
    },
    minuteResolve: { candidateDay, status: 'resolved', requiredPeriod: period, resolvedReason: res.reason! },
  };
}

/**
 * 批量消解编排（纯函数 + 注入 fetchBars）。
 *  - 聚合：按 (code, period) 分组，同一 stock 同一 period 只拉一次。
 *  - 回退：候选日不在某 period 拉到的 bars 中 → 试更粗 period（受 D 上界约束）。
 *  - 返回 patches（按记录 id）+ 计数 + 各 period 拉取次数。
 */
export async function resolveAmbiguities(
  records: WinRateRecord[],
  fetchBars: FetchMinuteBars,
  opts: ResolveOpts,
): Promise<ResolveResult> {
  const nowStr = normalizeDate(opts.now);
  const ref = opts.refTradingDates;
  const candidates = records.filter(needsResolution);

  // 结果容器（提前声明：过期 pending 在规划前即直接降级填入）
  const patches = new Map<string, MinuteResolvePatch>();
  let resolved = 0;
  let degraded = 0;
  let overWindow = 0;

  // (code:period) → MinuteBar[] 拉取缓存（含失败空数组）；保证同 (code,period) 在全流程内仅拉取一次（聚合），
  // 但【不再预先把整条回退链全部拉取】——改为逐候选「懒回退」：先试首选 period，切片命中候选日才用，
  // 否则按 chain 顺序试更粗 period。从而 D∈[5,21] 只需 period=5（p15 永不触发），省限流。
  const barsCache = new Map<string, MinuteBar[]>();
  const fetchedSet = new Set<string>();
  async function getBars(code: string, period: 1 | 5 | 15): Promise<MinuteBar[]> {
    const key = `${code}:${period}`;
    if (fetchedSet.has(key)) return barsCache.get(key) ?? [];
    fetchedSet.add(key);
    try {
      const bars = await fetchBars(code, period);
      barsCache.set(key, bars ?? []);
    } catch {
      barsCache.set(key, []); // 拉取失败 → 空，后续按 pending 待重试处理
    }
    return barsCache.get(key) ?? [];
  }

  // 1) 计算每候选的候选日、D、回退链与过期判定；过期 pending 直接降级（不拉取）
  const perRecord = new Map<
    string,
    { candidateDay: string; status: 'fresh' | 'pending'; meta?: MinuteResolveMeta; D: number; chain: (1 | 5 | 15)[] }
  >();
  for (const r of candidates) {
    const meta = r.trade.minuteResolve;
    const candidateDay = meta?.candidateDay ?? null;
    if (!candidateDay) continue;
    const kind: 'fresh' | 'pending' = meta?.status === 'pending' ? 'pending' : 'fresh';
    // 过期 pending：提前判定，直接降级且【不进入拉取规划】（避免无谓 fetch）。无 ref 时按自然日 ×1.4≈42 近似。
    if (kind === 'pending' && meta?.firstAttemptDate && isPendingExpired(meta.firstAttemptDate, nowStr, ref)) {
      const D = tradingDaysBetween(candidateDay, nowStr, ref);
      const reason: SellReason = D <= 3 ? 'ambiguous_1min' : 'ambiguous_intraday';
      patches.set(r.id, {
        minuteResolve: { candidateDay, status: 'degraded', note: '超出时效(>30交易日/42自然日)' },
        ...(reason === 'ambiguous_1min'
          ? { trade: { sellReason: 'ambiguous_1min' as SellReason, excludedFromStats: true } }
          : {}),
      });
      degraded++;
      continue;
    }
    const D = tradingDaysBetween(candidateDay, nowStr, ref);
    perRecord.set(r.id, { candidateDay, status: kind, meta, D, chain: periodFallbackChain(D) });
  }

  // 2) 逐候选消解（懒回退：先试首选 period，切片命中候选日才用；否则按 chain 试更粗 period）
  for (const r of candidates) {
    const info = perRecord.get(r.id);
    if (!info) continue;
    const { candidateDay, meta, D, chain } = info;

    // D>32 → 超出分钟线窗口，不拉取，直接降级
    if (D > 32) {
      patches.set(r.id, {
        minuteResolve: { candidateDay, status: 'degraded', note: '超出分钟线窗口(>32交易日)' },
      });
      overWindow++;
      continue;
    }

    // 懒回退消解：沿 chain 顺序，首个切片命中候选日的 period 用于定序；命中即停（避免冗余拉取更粗 period）
    let done: MinuteResolvePatch | null = null;
    for (const p of chain) {
      const bars = await getBars(r.code, p);
      const dayBars = sliceDayBars(bars, candidateDay);
      if (dayBars.length === 0) continue; // 候选日不在该 period 窗口 → 试更粗 period（懒回退）
      const res = disambiguateIntraday({ bars: dayBars, stop: r.stop, target1: r.target1, target2: r.target2 });
      if (res.resolved && res.reason) {
        done = buildResolvedPatch(r, res, candidateDay, p, ref);
        break;
      }
    }
    if (done) {
      patches.set(r.id, done);
      resolved++;
      continue;
    }

    // 链条耗尽：区分 transient 拉取失败（bars 全空）与 永久无法消解（有数据但无法定序/窗口外）
    const anyFetched = chain.some((p) => (barsCache.get(`${r.code}:${p}`) ?? []).length > 0);
    if (!anyFetched) {
      // 拉取失败（transient）→ 保留 pending 等待下次重试
      patches.set(r.id, {
        minuteResolve: {
          candidateDay,
          status: 'pending',
          requiredPeriod: chain[0],
          firstAttemptDate: meta?.firstAttemptDate ?? nowStr,
          note: '拉取失败待重试',
        },
      });
    } else {
      // 有数据但无法定序 / 窗口外 → 永久降级
      const reason: SellReason = D <= 3 ? 'ambiguous_1min' : 'ambiguous_intraday';
      patches.set(r.id, {
        minuteResolve: { candidateDay, status: 'degraded', note: reason === 'ambiguous_1min' ? '1min无法消解' : '窗口外/无法定序' },
        ...(reason === 'ambiguous_1min'
          ? { trade: { sellReason: 'ambiguous_1min' as SellReason, excludedFromStats: true } }
          : {}),
      });
      degraded++;
    }
  }

  // fetchCounts：仅统计本流程实际尝试拉取的 (code,period)（聚合后）
  const fetchCounts = { 1: 0, 5: 0, 15: 0 };
  for (const key of fetchedSet) {
    const p = Number(key.split(':')[1]);
    if (p === 1 || p === 5 || p === 15) fetchCounts[p]++;
  }

  return { patches, resolved, degraded, overWindow, fetchCounts };
}
