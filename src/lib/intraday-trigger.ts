/**
 * intraday-trigger.ts —— 盘中实时监控的「触发判定 + 平仓补丁构建」（纯函数层）
 *
 * 设计原则：纯函数、无副作用、不读 localStorage / 不调 API / 不碰 React。
 * 复用 winrate-minute.ts 的 disambiguateIntraday（盘中定序 + 同根 bar 双边歧义返回 unresolved）。
 *
 * 与日K结算的差异（透明度优先、保留数据真实性）：
 *  - 同根 bar 双边歧义（止损与某目标落在同一根 1min bar）→ 返回 null，不平仓，
 *    交由日K结算（simulateTrade）兜底，不强行判定，避免伪造成交顺序。
 *  - 【2026-12-04 实盘摩擦成本修复】开盘跳空：09:30 首根 bar 的 open 已越过阈值时，
 *    按 open 成交（reason=target1_gap/target2_gap/stop_gap），与日K simulateTrade 口径完全一致；
 *    不再死板按阈值价成交（实盘：石头科技目标146.11但开盘≥147.81少算利润；
 *    天圣制药止损8.03但开盘≤7.50却按8.03成交凭空捏造更好止损价）。
 *  - 开盘未跳空才逐分钟找 high/low 触阈值，按阈值价成交（限价单盘中可成交）；
 *    holdDays 用自然日近似（无交易日历），daily-K 结算不会再改已平仓记录，属已知的轻量近似。
 *  - 成交即洗白：盘中 1min 判定成功意味着交易链路清晰，旧记录的 excludedFromStats /
 *    invalidReason / v1-legacy / ambiguous_* 等历史脏标签全部清除。
 */

import type { WinRateRecord, SellReason } from '../domain/winrate';
import type { KlineRow } from '../domain/types';
import type { WinRateTradePatch } from '../hooks/useWinRateStore';
import { disambiguateIntraday, tradingDaysBetween, type MinuteBar } from './winrate-minute';
import { isSameDayClose } from './trade-plan-validity';
import { intradayCleanupFields } from './intraday-cleanup';
import { calcMA } from './indicators';

/** 一笔记录的买卖计划（止损 / 目标一 / 目标二） */
export interface IntradayPlan {
  stop: number | null;
  target1: number | null;
  target2: number | null;
}

/** 触发结果：具体卖出原因 + 触发价 + 触发 bar 的时刻 */
export interface IntradayTrigger {
  reason: SellReason;
  sellPrice: number;
  /** 触发 bar 的日期时间，如 "2026-11-06 14:32:00" */
  barDate: string;
}

/**
 * 评估一批分钟 bar 是否触发盘中平仓。
 *  - 空计划（止损/目标全空）→ null（无可判定条件）。
 *  - 【开盘跳空优先】若提供 openBar（当日09:30首根）且其 open 已越过阈值 → 按 open 成交、
 *    reason=*_gap，与日K simulateTrade ①分支口径完全一致（stop→target2→target1 优先级）。
 *    必须显式传 openBar：调用方用增量 newBars 判触发，第二轮起 newBars 不含09:30首根，
 *    只有从 dayBars 取首根才能保证跳空永不被漏判。
 *  - 开盘未跳空 → disambiguateIntraday 逐分钟判定；同根双边歧义 → null（交日K兜底）。
 *  - 否则返回最早触发（优先级 止损→目标二→目标一）。
 */
export function evaluateIntradayTrigger(
  bars: MinuteBar[],
  plan: IntradayPlan,
  openBar?: MinuteBar | null,
): IntradayTrigger | null {
  if (!bars.length) return null;
  if (plan.stop == null && plan.target1 == null && plan.target2 == null) return null;

  // ① 开盘跳空（时间上最早发生）：与日K simulateTrade ① 完全同口径——stop→t2→t1，按 open 成交。
  if (openBar && Number.isFinite(openBar.open) && openBar.open > 0) {
    const gap: { reason: SellReason; price: number } | null =
      plan.stop != null && openBar.open <= plan.stop
        ? { reason: 'stop_gap', price: openBar.open }
        : plan.target2 != null && openBar.open >= plan.target2
          ? { reason: 'target2_gap', price: openBar.open }
          : plan.target1 != null && openBar.open >= plan.target1
            ? { reason: 'target1_gap', price: openBar.open }
            : null;
    if (gap) return { reason: gap.reason, sellPrice: gap.price, barDate: openBar.date };
  }

  // ② 开盘未跳空：逐分钟找首次触阈值（限价单可在阈值价成交）
  const res = disambiguateIntraday({
    bars,
    stop: plan.stop,
    target1: plan.target1,
    target2: plan.target2,
  });
  if (!res.resolved || !res.reason || res.sellPrice == null || res.idx == null) return null;

  const bar = bars[res.idx];
  return { reason: res.reason, sellPrice: res.sellPrice, barDate: bar.date };
}

/** 保留两位小数（与 sim 口径一致） */
function r2(x: number): number {
  return Math.round(x * 100) / 100;
}

/**
 * 【2026-12-01 时点清仓】隔夜持股法盘中到期判定（纯函数）。
 *
 * 触发条件（三件同时满足）：
 *  1. 当前时刻 ≥ 10:00（隔夜持股要求次日 10:00 前清仓）；
 *  2. 当日 09:30~10:00 窗口内存在真实 1min bar（否则无法给出真实时点价，交日K兜底）；
 *  3. 调用方已确认盘中止损/止盈未触发（evaluateIntradayTrigger 返回 null）。
 *
 * 成交价取窗口内最后一根 bar 的 close（与日K兜底 resolveExpiryExitPrice 同口径，
 * 不乐观取最高点）。返回 null 表示尚不满足，交由下一轮继续监控。
 */
export function evaluateOvernightExitAt10(
  bars: MinuteBar[],
  now: Date,
  sellDate: string,
): IntradayTrigger | null {
  const mins = now.getHours() * 60 + now.getMinutes();
  if (mins < 10 * 60) return null;

  const dayBars = bars.filter(
    (b) => b.date === sellDate || b.date.startsWith(sellDate + ' ') || b.date.startsWith(sellDate + 'T'),
  );
  const window = dayBars.filter((b) => {
    const m = b.date.match(/(?:[T ])(\d{2}):(\d{2})/);
    if (!m) return false;
    const t = Number(m[1]) * 60 + Number(m[2]);
    return t >= 9 * 60 + 30 && t <= 10 * 60 && Number.isFinite(b.close);
  });
  if (window.length === 0) return null;

  const last = window[window.length - 1];
  return { reason: 'overnight_exit', sellPrice: last.close, barDate: last.date };
}

/**
 * 【2026-12-02 修复2】盘中动态破位白名单：战法 → 关键均线周期。
 * 只做趋势突破(MA20) / 均线多头(MA5,MA10)；低吸回踩等下一轮再加。
 * 隔夜持股/打板类不在白名单（它们的离场语义不同，避免误伤）。
 */
export const INTRADAY_MA_BREAKDOWN_WHITELIST: Readonly<Record<string, readonly number[]>> = Object.freeze({
  'trend-break': [20],
  'ma-bull': [5, 10],
});

/**
 * 【2026-12-02 修复2】盘中动态破位判定（纯函数，可离线验收）。
 *
 * 数据口径（诚实标注）：盘中拿不到"今日定稿收盘价"，这里用**当日最后一根 1min bar 的 close
 * 作为今日收盘价**，与历史日K拼成"临时当日K"后算 MA5/MA10/MA20。
 * 因此盘中均线是【实时估算】，与收盘后真实 MA 有微小误差；触发时写 anomaly='ma_breakdown_intraday'
 * 并在 UI 标注"盘中均线为实时估算"，绝不冒充收盘 MA。
 *
 * @param dailyK 历史日K（不含当日，按日期升序）
 * @param dayBars 当日 1min bars（按时间升序）
 * @param strategyId 战法 id（不在白名单 → null）
 * @param today YYYY-MM-DD（用于拼当日K的 date）
 * @returns 首个跌破关键均线的 bar 触发；数据不足/无跌破 → null
 */
export function evaluateIntradayMaBreakdown(
  dailyK: KlineRow[],
  dayBars: MinuteBar[],
  strategyId: string,
  today: string,
): IntradayTrigger | null {
  const periods = INTRADAY_MA_BREAKDOWN_WHITELIST[strategyId];
  if (!periods || !dayBars.length) return null;

  // 用最后一根 bar 的 close 当"今日收盘价"，拼当日K（open=首bar open, high/low=当日极值）
  const last = dayBars[dayBars.length - 1];
  const todayClose = last.close;
  if (!Number.isFinite(todayClose) || !(todayClose > 0)) return null;
  const dayK: KlineRow = {
    date: today,
    open: dayBars[0].open,
    high: Math.max(...dayBars.map((b) => Math.max(b.open, b.close, b.high))),
    low: Math.min(...dayBars.map((b) => Math.min(b.open, b.close, b.low))),
    close: todayClose,
    volume: dayBars.reduce((s, b) => s + (b.volume || 0), 0),
  };
  const rows = [...dailyK.filter((r) => r.date !== today), dayK];
  const ma = calcMA(rows);
  const idx = rows.length - 1;
  const levels = periods.map((p) => (p === 5 ? ma.ma5[idx] : p === 10 ? ma.ma10[idx] : ma.ma20[idx]))
    .filter((v): v is number => v != null && Number.isFinite(v) && v > 0);
  if (!levels.length) return null; // 历史不足算不出 MA → 跳过，不误杀

  // 逐根 bar 找首个 close 跌破任一关键均线的时刻（与固定止损止盈同一优先级：先到先成交）
  // 用"实时估算 MA"（同一组 levels）逐根比较；盘中 MA 随最后价变动，这里以当前拼K的 MA 为线。
  for (const b of dayBars) {
    if (!Number.isFinite(b.close)) continue;
    const broken = levels.some((lv) => b.close < lv);
    if (broken) {
      return { reason: 'ma_breakdown_intraday', sellPrice: b.close, barDate: b.date };
    }
  }
  return null;
}

/**
 * 由触发结果构建平仓补丁：落 sellReason / sellPrice / sellDate / returnPct / holdDays /
 * status='closed' / monitorClosed=true（透明度标记），并保留原 anomalies。
 * 注意：holdDays 用自然日近似（tradingDaysBetween 无 refTradingDates 时按自然日），
 * 属盘中实时监控的已知轻量近似——已平仓记录不被日K结算再次改写。
 */
export function buildIntradayClosePatch(
  record: WinRateRecord,
  trigger: IntradayTrigger,
): WinRateTradePatch | null {
  // 【绝对硬拦截】买入日与卖出日相同 → 违反 A 股 T+1，直接拒绝生成平仓补丁。
  const sellDateGuard = trigger.barDate.length >= 10 ? trigger.barDate.slice(0, 10) : trigger.barDate;
  if (isSameDayClose(record.trade.buyDate, sellDateGuard)) return null;
  const buyPrice = record.trade.buyPrice;
  const sellPrice = trigger.sellPrice;
  const returnPct =
    buyPrice != null && sellPrice != null ? r2(((sellPrice - buyPrice) / buyPrice) * 100) : null;
  const sellDate = trigger.barDate.length >= 10 ? trigger.barDate.slice(0, 10) : trigger.barDate;
  const buyDate = record.trade.buyDate;
  const holdDays = buyDate != null ? tradingDaysBetween(buyDate, sellDate) : null;
  const cleanup = intradayCleanupFields(record);
  // 【2026-12-02 修复2】盘中破均线：MA 由实时价拼当日K估算，必须标注口径（非收盘MA）
  const anomalies = [...(cleanup.anomalies || [])];
  if (trigger.reason === 'ma_breakdown_intraday' && !anomalies.includes('ma_breakdown_intraday')) {
    anomalies.push('ma_breakdown_intraday');
  }

  // 【2026-12-08 分时精确打点】盘中监控触发 → 写入卖出时刻 HH:mm（日K兜底不写此字段）。
  // barDate 形如 "2026-12-07 09:45:00" / "2026-12-07T09:45:00"，取时间部分。
  const tm = trigger.barDate.match(/(?:[T ])(\d{1,2}):(\d{2})/);
  const sellTime = tm ? `${tm[1].padStart(2, '0')}:${tm[2]}` : null;

  return {
    // 【洗白】1min 实时判定成功 = 成交清晰：恢复计入分母、清旧规则失效说明、
    // 升级规则版本、剔除历史歧义/未成交类 anomaly（详见 src/lib/intraday-cleanup.ts）。
    ...cleanup,
    sellReason: trigger.reason,
    sellPrice,
    sellDate,
    sellTime,
    returnPct,
    holdDays,
    status: 'closed',
    monitorClosed: true,
    anomalies,
  };
}
