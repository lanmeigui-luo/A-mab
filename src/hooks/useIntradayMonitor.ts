/**
 * useIntradayMonitor.ts —— 盘中 1 分钟级实时监控（方案 A：前端常驻）
 *
 * 设计要点（与用户拍板的决策点一致）：
 *  1. 挂载点：在 App 根调用，全局常驻，任意页面都生效，不依赖 winrate Tab 打开。
 *  2. 同根 bar 双边歧义：evaluateIntradayTrigger 复用 disambiguateIntraday，
 *     同一根 1min bar 双边触及 → 返回 null，不平仓，交由日K结算（simulateTrade）兜底，
 *     绝不伪造成交顺序（保留数据真实性）。
 *  3. 透明度：命中平仓的记录置 monitorClosed=true，详情页可识别「盘中实时监控平仓」。
 *
 * ── 盘中实时买入引擎（本轮新增）────────────────────────────────────────
 *  4. 买入监控：状态为「待买入」（status=open 且 buyPrice==null，沿用既有语义、不新增 pending）
 *     且 entryTargetDate === today 的记录，按 entryStyle 盘中判定：
 *       · instant（仅首板打板 / 连板晋级等纯打板）：9:30 第一分钟按开盘价一次性判定
 *         （高开超限 / 一字板 / 低开 → 未成交）；错过开盘即失去打板意义。
 *       · intraday_limit（其余所有非尾盘战法）：盘中每分钟检查价格是否进入 [buyLow,buyHigh]，
 *         落入即模拟买入；开盘超限也绝不放弃，全天候挂单到 14:50。
 *       · daily_only（隔夜持股）：14:55 扫描 / 14:57 复核，盘中直接兑现后端复核价
 *         （entryPriceHint），无 hint 时用 14:57 bar / quote 兜底；区间外立刻未成交。日K兜底仅最后保险。
 *  5. 状态流转：待买入 → 持仓中（盘中 bought）→ 未成交（软标记，14:50 闸门）。
 *     「未成交」绝不落成终态 status='invalid'：settleOpenRecords 只处理 open，标 invalid
 *     会永远无法翻案。软标记（status 仍 open）让晚间日K兜底有权复判，保证绝对不漏票。
 *  6. 防重：盘中买入写 monitorBought=true，simulateTrade 据此锁定买入价、只推进卖出，
 *     晚间日K兜底绝不二次买入 / 覆盖触发价。
 *  7. 严格 T+1：卖出判定双条件 canSellToday() 同时加在 getMonitable() 与 processCode() 两处，
 *     买入当日（today === buyDate）哪怕盘中触及止损也绝对禁止卖出。
 *  8. 限流（用户拍板）：/api/quote 一次批量粗筛（当日 high/low 极值做「本轮不可能有动作」的
 *     安全跳过）+ 按 code 去重串行 + 不新增后端端点；粗筛失败一律保守放行拉分钟线。
 *
 * 实时机制：
 *  - 60s 轮询（仅交易时段内），逐股票拉最近 ~60 根 1min，按时间顺序判定最早触发点。
 *  - 后台标签页时浏览器会节流/暂停定时器；回到前台（visibilitychange→visible）时触发
 *    「缺口回填」：用更长窗口（~240 根 1min ≈ 4 交易日）回放缺失的分钟 bar，按时间顺序补判。
 *  - 买入判定必须先 sliceDayBars(bars, today) 切片当日，避免缺口回填的跨日 bar 串日误判。
 *  - 用 per-code 游标（lastCursor）记录已处理到的最新 bar 时刻，避免重复判定同一根 bar。
 */

import { useCallback, useEffect, useRef } from 'react';
import { useWinRateStore, getLiveRecords, type WinRateTradePatch } from './useWinRateStore';
import { fetchMinuteBars, toFullCode, extractOvernightConfirmedRecords } from './useWinRateRecorder';
import { marketApi } from '../services/market';
import { isWithinTradingHours, RECORD_CUTOFF_MINS, isWeekday } from '../lib/tradingTime';
import {
  evaluateIntradayTrigger,
  buildIntradayClosePatch,
  evaluateOvernightExitAt10,
  evaluateIntradayMaBreakdown,
  INTRADAY_MA_BREAKDOWN_WHITELIST,
} from '../lib/intraday-trigger';
import { intradayCleanupFields } from '../lib/intraday-cleanup';
import { isPlanTradable, isSameDayClose } from '../lib/trade-plan-validity';
import {
  evaluateIntradayEntry,
  sliceDayBars,
  type MinuteBar,
  type EntryPlan,
} from '../lib/winrate-minute';
import { canSellToday, type WinRateRecord } from '../domain/winrate';
import { normalizeTimeKey } from '../lib/trade-markers';
import { getEntryTimeWindow } from '../domain/winrate-config';
import { normalizeTradePlanHierarchy } from '../lib/plan-normalize';
import {
  isOvernightWindowRecord,
  evaluateOvernightEntry,
  isWithinOvernightMonitorWindow,
} from '../lib/overnight-entry';
import type { Quote } from '../domain/types';

/** 轮询间隔（毫秒）：1 分钟 */
const POLL_INTERVAL_MS = 60_000;
/** 实时轮询窗口：最近 ~60 根 1min（约 1 交易日） */
const NORMAL_LIMIT = 60;
/** 缺口回填窗口：最多 ~240 根 1min（约 4 交易日） */
const GAP_FILL_LIMIT = 240;
/** /api/quote 单次上限（server/index.mjs slice(0, 200)） */
const QUOTE_BATCH = 200;
/**
 * 【2026-12-13 C5 修复】sweep 互斥锁（模块级，两个入口共用）。
 * setInterval 轮询与 visibilitychange 缺口回填可能并发触发；旧实现只锁隔夜候选同步，
 * sweep 整体无锁 → 两个并发轮次可同时判 bought 重复写同一记录。此标志保证串行。
 */
let isSweeping = false;

/**
 * 【2026-12-02 修复2】盘中破均线用日K缓存：同一票当日只拉一次。
 * 结构：fullCode → { date, rows }。日期变化自动失效（跨日不复用）。
 */
const dailyKCache = new Map<string, { date: string; rows: any[] }>();
/** 动态破位判定需要的日K根数（含MA20历史） */
const MA_DAILY_BARS = 60;

async function getDailyKForMa(fullCode: string, today: string): Promise<any[]> {
  const cached = dailyKCache.get(fullCode);
  if (cached && cached.date === today) return cached.rows;
  try {
    const res = await marketApi.kline(fullCode, 'day', 'qfq', MA_DAILY_BARS);
    const rows = (res?.rows ?? []) as any[];
    dailyKCache.set(fullCode, { date: today, rows });
    return rows;
  } catch {
    return []; // 拉取失败 → 跳过动态判定（缺失不误杀），由固定止损止盈+日K兜底处理
  }
}

/** 本地日期 YYYY-MM-DD（避免 UTC 偏移吞日期） */
function localDate(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 行情代码规范化：去掉市场前缀、取末 6 位，保证与 WinRateRecord.code 对齐 */
function normCode(s: string): string {
  return String(s ?? '').replace(/^(sh|sz|bj)/i, '').slice(-6);
}

/**
 * 可被盘中监控【平仓】的记录：已买入 + 有止损/目标 + 严格 T+1 日期锁（双条件第一处）。
 * 买入当日（today === buyDate）盘中哪怕触及止损也绝对禁止卖出，必须在 T+1 日及以后。
 */
function getMonitable(today: string): WinRateRecord[] {
  return getLiveRecords().filter(
    (r) =>
      r.trade.status === 'open' &&
      r.trade.buyPrice != null &&
      (r.stop != null || r.target1 != null || r.target2 != null) &&
      canSellToday(r, today),
  );
}

/**
 * 可被盘中监控【买入】的记录（待买入）：
 *  - status=open 且 buyPrice==null（沿用既有「待买入」语义，不新增 pending 数据层状态）
 *  - intradayEntryResolved 未判定（bought / unfilled 都不再参与，天然幂等）
 *  - 两类买入日：
 *      · 普通战法：entryStyle 非 null / 非 daily_only 且 entryTargetDate === today（用户拍板日期锁）
 *      · 隔夜持股法（2026-11-30 退化修复）：entryStyle=daily_only、entryTargetDate 恒为 null，
 *        但买入发生在【记录日尾盘】14:55~14:57，必须纳入；用 r.date === today 锁定记录日。
 *  历史旧记录无 entryStyle / entryTargetDate → 自动排除，零回归。
 */
function getPendingEntries(today: string): WinRateRecord[] {
  return getLiveRecords().filter(
    (r) =>
      r.trade.status === 'open' &&
      r.trade.buyPrice == null &&
      r.trade.intradayEntryResolved == null &&
      ((r.entryStyle != null &&
        r.entryStyle !== 'daily_only' &&
        r.entryTargetDate === today) ||
        (isOvernightWindowRecord(r) && r.date === today)) &&
      // 计划残缺（止损/目标一缺失）→ 不允许盘中买入；目标倒挂先归一化再判，
      // 不再因上游脏数据把整条记录拉黑（2026-11-30「目标价倒挂死锁」事故）。
      isPlanTradable(normalizeTradePlanHierarchy(r)),
  );
}

interface CodeGroup {
  sell: WinRateRecord[];
  buy: WinRateRecord[];
}

/** 按 6 位 code 聚合，保证同只股票只拉一次分钟线 / 只占一次粗筛名额 */
function groupByCode(sell: WinRateRecord[], buy: WinRateRecord[]): Map<string, CodeGroup> {
  const m = new Map<string, CodeGroup>();
  const ensure = (code: string): CodeGroup => {
    let g = m.get(code);
    if (!g) {
      g = { sell: [], buy: [] };
      m.set(code, g);
    }
    return g;
  };
  for (const r of sell) ensure(r.code).sell.push(r);
  for (const r of buy) ensure(r.code).buy.push(r);
  return m;
}

interface CoarseResult {
  /** 本轮需要拉 1min bars 的 code（粗筛后幸存者） */
  fetchCodes: Set<string>;
  /** 用 quote 即可安全判定「9:30 未成交」的 instant 记录（开盘价固定不变，不拉分钟线） */
  directUnfilled: WinRateRecord[];
}

/**
 * /api/quote 粗筛（用户拍板限流方案：不新增后端端点、按 code 去重串行）。
 * Quote 带【当日累计 high/low 极值】，用于「截至当前本轮不可能有动作」的安全跳过：
 *  - 卖出：全天未触及任何一边 → 本轮拉分钟线也不会有触发，跳过；下一轮 quote 更新后若触及再拉（不漏票）。
 *  - intraday_limit 买入：截至当前全天极值未与买入区间有交集 → 本轮跳过。
 *  - instant 买入：q.open 是固定开盘价，越界 / 一字板可【直接判未成交】（终态，不拉分钟线）。
 * 字段缺失（null）一律保守放行，绝不用 0 冒充行情；粗筛失败（接口异常）→ quotes 为空 → 全部放行。
 * 注意：粗筛是【每轮动态】的，不是一次性排除——high 单调升 / low 单调降，触及一旦发生 quote 极值
 * 就会反映，下一轮自然重新纳入，故不会漏票。
 */
function coarseFilter(groups: Map<string, CodeGroup>, quotes: Map<string, Quote>, now: Date): CoarseResult {
  const fetchCodes = new Set<string>();
  const directUnfilled: WinRateRecord[] = [];
  for (const [code, g] of groups) {
    const q = quotes.get(code);
    // 【2026-12-13 C8 熔断消费】后端 applySmoothCheck 在切源价偏离>15% 时给 quote 打标；
    // 命中则本轮对该票【买卖全部跳过】（不拉分钟线、不判未成交），防错价/除权假暴跌引发误判。
    // 下一轮 quote 恢复正常（标记消失）自动重新纳入，无需额外状态。
    if (q?.priceDeviationBlocked === true) {
      console.warn(`[盘中监控] ${code} 切源价偏离 ${q.priceDeviationPct ?? '?'}%（${q.priceDeviationNote ?? '数据源异常'}），本周期熔断买卖判定`);
      continue;
    }
    let needFetch = false;

    // 卖出组：只要有一条可能已触发，就需要分钟线定序
    for (const r of g.sell) {
      // 【时点清仓】隔夜持股到 10:00 后必须拉分钟线取窗口真实价，不能被「全天未触止盈」粗筛跳过
      // （它恰恰是没触止盈的那批，untouched=true 会把时点清仓彻底饿死）。
      const overnightDue =
        (r.strategyId === 'overnight-hold' || isOvernightWindowRecord(r)) &&
        now.getHours() * 60 + now.getMinutes() >= 10 * 60;
      if (overnightDue) {
        needFetch = true;
        break;
      }
      const untouched =
        q != null &&
        q.low != null &&
        q.high != null &&
        (r.stop == null || q.low > r.stop) &&
        (r.target1 == null || q.high < r.target1) &&
        (r.target2 == null || q.high < r.target2);
      if (!untouched) {
        needFetch = true;
        break;
      }
    }

    for (const r of g.buy) {
      // 隔夜持股法：14:55 扫描 / 14:57 复核，必须拉 1min 取 14:57 bar 兜底，
      // 绝不能被 quote 粗筛「当前价不在区间」提前判死（盘中回落仍可能成交）。
      if (isOvernightWindowRecord(r)) {
        needFetch = true;
        continue;
      }
      const style = r.entryStyle ?? 'daily_only';
      if (style === 'instant' && q != null && q.open != null) {
        const oneWordLimit =
          q.limitUpPrice != null &&
          q.high != null &&
          q.low != null &&
          q.open >= q.limitUpPrice &&
          q.high === q.low;
        const overHigh = r.buyHigh != null && q.open > r.buyHigh;
        const underLow = r.buyLow != null && q.open < r.buyLow;
        if (oneWordLimit || overHigh || underLow) {
          directUnfilled.push(r); // 开盘价固定，9:30 判定为终态，无需分钟线
        } else {
          needFetch = true; // 开盘价在区间内 → 拉真实 9:30 bar 做一字板 / 成交确认
        }
        continue;
      }
      if (style === 'intraday_limit' && q != null && q.high != null && q.low != null) {
        const noOverlap =
          (r.buyHigh != null && q.low > r.buyHigh) || // 全天最低都高于买高
          (r.buyLow != null && q.high < r.buyLow); // 全天最高都低于买低
        if (!noOverlap) needFetch = true;
        continue;
      }
      // 无 quote / daily_only / 未知风格 → 保守拉分钟线
      needFetch = true;
    }

    if (needFetch) fetchCodes.add(code);
  }
  return { fetchCodes, directUnfilled };
}

/**
 * 处理单只股票：拉分钟线 → 切片当日 bars → 逐记录判定买入 / 卖出。
 * 游标（lastCursor）只用于卖出端避免重复判定；买入端用【全部当日 bars】覆盖缺口回填
 * （买入一旦成功即退出待买入集合，天然幂等）。
 */
async function processCode(
  code: string,
  group: CodeGroup,
  bars: MinuteBar[],
  today: string,
  now: Date,
  lastCursor: Map<string, string>,
  updateTrade: (id: string, patch: WinRateTradePatch) => { ok: boolean; reason?: string },
  quotes: Map<string, Quote>,
  handledBuyIds: Set<string>,
): Promise<void> {
  if (!bars.length) return;
  const cursor = lastCursor.get(code);
  // 【T+1 事故修复】买入/卖出都必须只处理【当日】bar。
  // 旧实现卖出端用 newBars（首次运行时 cursor 为空 = 全部历史 bar），
  // 历史 bar 的日期被写成 sellDate，而 T+1 判定用的是 today，直接击穿同日买卖锁。
  const dayBars = sliceDayBars(bars, today);
  const newBars = cursor ? dayBars.filter((b) => b.date > cursor) : dayBars;
  const q = quotes.get(code);

  // ── 卖出端 ──
  for (const r of group.sell) {
    // 严格 T+1 双条件锁（第二处，用户明确要求与 getMonitable() 同时加）
    if (!canSellToday(r, today)) continue;

    // ① 止损/止盈触发（用 newBars 只判增量，避免重复判历史 bar）
    // 【2026-12-04 跳空修复】开盘跳空判定必须用【当日09:30首根】（从 dayBars 取），
    // 不能用 newBars 首根——第二轮起 newBars 只含新增 bar，已不含 09:30，会漏判跳空。
    const openBar = dayBars.find((b) => {
      const m = b.date.match(/(?:[T ])(\d{2}):(\d{2})/);
      if (!m) return false;
      const mins = Number(m[1]) * 60 + Number(m[2]);
      return mins >= 9 * 60 + 30;
    }) ?? null;
    const trigger = newBars.length > 0
      ? evaluateIntradayTrigger(
        newBars, { stop: r.stop, target1: r.target1, target2: r.target2 }, openBar)
      : null;
    if (trigger) {
      // 第三道硬拦截：卖出行日期绝不能等于买入日；trigger.barDate 也要落在 today。
      if (isSameDayClose(r.trade.buyDate, trigger.barDate.slice(0, 10))) continue;
      if (trigger.barDate.slice(0, 10) !== today) continue;
      const patch = buildIntradayClosePatch(r, trigger);
      if (patch) updateTrade(r.id, patch);
      continue;
    }

    // ② 【2026-12-02 修复2】动态破位：趋势/均线类持仓，若盘中分钟线跌破关键均线（实时估算）立即卖。
    //    只对白名单战法拉日K（缓存当日，成本可控）；日K拉不到→跳过，不误杀。
    if (r.strategyId && INTRADAY_MA_BREAKDOWN_WHITELIST[r.strategyId]) {
      const daily = await getDailyKForMa(code, today);
      if (daily.length && dayBars.length) {
        const maTrigger = evaluateIntradayMaBreakdown(daily, dayBars, r.strategyId, today);
        if (maTrigger && !isSameDayClose(r.trade.buyDate, maTrigger.barDate.slice(0, 10)) &&
            maTrigger.barDate.slice(0, 10) === today) {
          const patch = buildIntradayClosePatch(r, maTrigger);
          if (patch) updateTrade(r.id, patch);
          continue;
        }
      }
    }

    // ③ 【2026-12-01 时点清仓】隔夜持股法：10:00 到点、止损止盈均未触发 → 按 10:00 窗口真实价平仓。
    //    用 dayBars（当日全量）找 10:00 窗口最后一根 bar；平仓后记录 closed 自动移出 sell 组，天然幂等。
    if (r.strategyId === 'overnight-hold' || isOvernightWindowRecord(r)) {
      const exit = evaluateOvernightExitAt10(dayBars, now, today);
      if (exit && !isSameDayClose(r.trade.buyDate, exit.barDate.slice(0, 10))) {
        const patch = buildIntradayClosePatch(r, exit);
        if (patch) updateTrade(r.id, patch);
      }
    }
  }

  // ── 买入端 ──
  if (dayBars.length > 0) {
    for (const r of group.buy) {
      if (handledBuyIds.has(r.id)) continue; // 已由 quote 粗筛直接判未成交

      // ── 隔夜持股法专用链路（14:55 扫描 / 14:57 复核）────────────────────
      // 后端 winrateSnapshot.mjs 已在 14:57 用分钟线复核：成功写 entryPriceHint，
      // 前端此处优先兑现该复核价；hint 缺失时用 14:57 bar / quote 兜底。
      // 区间内立即转「持仓中」，区间外立刻判「未成交」，绝不等晚上日K兜底。
      if (isOvernightWindowRecord(r)) {
        const dec = evaluateOvernightEntry(r, dayBars, q, new Date());
        if (dec.kind === 'bought') {
          updateTrade(r.id, {
            ...intradayCleanupFields(r),
            buyDate: today,
            buyPrice: dec.buyPrice,
            // 【2026-12-08】盘中买入时刻（日K兜底不写）；at='quote' 无精确时刻则留空
            buyTime: normalizeTimeKey(dec.at) || null,
            status: 'open',
            monitorBought: true,
            entrySource: 'intraday',
            intradayEntryResolved: 'bought',
          });
        } else if (dec.kind === 'unfilled') {
          updateTrade(r.id, {
            intradayEntryResolved: 'unfilled',
            entrySource: 'intraday',
          });
        }
        // skip（未到 14:57 / 无价格）→ 保持待买入，下一轮继续监控
        continue;
      }

      const np = normalizeTradePlanHierarchy(r);
      const plan: EntryPlan = {
        buyLow: np.buyLow,
        buyHigh: np.buyHigh,
        // 【死规矩】止损必须一并传入，缺失时 evaluateIntradayEntry 直接判 invalid
        stop: np.stop,
        limitUpPrice: q?.limitUpPrice ?? null,
        // 【2026-12-02 修复3】仅超短线启用弱转强（低开后09:30-10:00突破buyHigh买入）
        weakToStrong: r.strategyId === 'ultra-short'
          ? { enabled: true, endWindow: '10:00' }
          : null,
        // 【2026-12-11】首板/连板走打板受控判定（开盘超限必死/低开抓上穿/不接飞刀），
        // 不复用通用 intraday_limit 的「开盘超限后回落也买」。
        boardEntry: r.strategyId === 'first-board' || r.strategyId === 'board-advance',
      };
      // 买入时间窗口：优先记录时快照，老记录按 strategyId 反查配置；均无则不限制（零回归）
      const entryWindow = r.entryTimeWindow ?? getEntryTimeWindow(r.strategyId);
      const dec = evaluateIntradayEntry(dayBars, plan, r.entryStyle, entryWindow);
      if (dec.kind === 'bought') {
        // 盘中实时成交 → 转「持仓中」，并打防重标记：晚间日K兜底据此锁定买入、绝不二次买入
        updateTrade(r.id, {
          // 【洗白】盘中真实成交同样代表链路清晰：清旧歧义标签、恢复统计口径
          ...intradayCleanupFields(r),
          buyDate: today,
          buyPrice: dec.buyPrice,
          // 【2026-12-08】盘中买入时刻（分钟 bar.date → HH:mm；日K兜底不写）
          buyTime: normalizeTimeKey(dec.barDate) || null,
          status: 'open',
          monitorBought: true,
          entrySource: 'intraday',
          intradayEntryResolved: 'bought',
        });
      } else if (dec.kind === 'invalid') {
        // 半截计划（buyLow 或 stop 缺失）→ 终态 invalid，强制排除分母，绝不进持仓
        updateTrade(r.id, {
          ...intradayCleanupFields(r),
          status: 'invalid',
          excludedFromStats: true,
          invalidReason: '买卖计划残缺（买入区间或止损缺失），禁止买入',
          anomalies: [...new Set([...(r.trade.anomalies || []), 'missing_plan_anomaly' as never])],
        });
      } else if (dec.kind === 'unfilled') {
        // instant 9:30 一次性判定未成交 → 软标记（status 仍 open），晚间日K兜底有权复判
        updateTrade(r.id, {
          intradayEntryResolved: 'unfilled',
          entrySource: 'intraday',
        });
      } else if (dec.kind === 'high_open_unfilled') {
        // 【2026-12-11 打板专用】09:30 开盘 open>buyHigh → 当天作废，绝不接回落；
        // 软标记 + 异常留痕（high_open_unfilled），与日K兜底 t_next_open 的同名判定口径一致。
        updateTrade(r.id, {
          intradayEntryResolved: 'unfilled',
          entrySource: 'intraday',
          anomalies: [...new Set([...(r.trade.anomalies || []), 'high_open_unfilled' as never])],
        });
      } else if (dec.kind === 'window_exceeded') {
        // 【分层买入时间窗口】价格条件达成，但触发时刻超出该战法允许买入时间：
        // 绝不买入，打软标记 + 异常留痕（entry_time_window_exceeded），供复盘。
        updateTrade(r.id, {
          intradayEntryResolved: 'unfilled',
          entrySource: 'intraday',
          anomalies: [...new Set([...(r.trade.anomalies || []), 'entry_time_window_exceeded' as never])],
        });
      }
      // skip → 保持「待买入」，下一轮继续监控
    }
  }

  lastCursor.set(code, bars[bars.length - 1].date);
}

export function useIntradayMonitor(): void {
  const { updateTrade, appendRecords } = useWinRateStore();
  const cursorRef = useRef<Map<string, string>>(new Map());
  /** 盘中隔夜候选同步互斥锁：避免 60s 轮询与 visibilitychange 回填并发落库 */
  const overnightSyncRef = useRef(false);

  /**
   * 【2026-11-30 隔夜时序修复】14:55~15:00 窗口内，从当天快照即时落库隔夜 confirmed 候选。
   * 后端 14:57 复核已把带 entryPriceHint 的候选写进快照，但旧链路要等 15:05 backfill 才落库，
   * 那时监控窗口已过 → 福达股份「后端成交、前端待买入」。这里在窗口内补上即时落库，
   * 使下面的 getPendingEntries 能拿到记录、由 evaluateOvernightEntry 兑现 hint。
   * 只增不减：按业务键过滤，appendRecords 内部再按 id + 业务键双重去重，已结算记录绝不覆盖。
   */
  const syncOvernightCandidates = useCallback(async (): Promise<void> => {
    const now = new Date();
    if (!isWithinOvernightMonitorWindow(now)) return;
    if (overnightSyncRef.current) return;
    overnightSyncRef.current = true;
    try {
      const snapRes = await marketApi.winrateSnapshot(localDate(now));
      if (!snapRes.ok || !('snapshot' in snapRes) || !snapRes.snapshot) return;
      const fresh = extractOvernightConfirmedRecords(snapRes.snapshot);
      if (fresh.length === 0) return;
      const existingKeys = new Set(
        getLiveRecords().map((r) => r.date + ':' + r.strategyId + ':' + r.code),
      );
      const toAdd = fresh.filter((r) => !existingKeys.has(r.date + ':' + r.strategyId + ':' + r.code));
      if (toAdd.length) appendRecords(toAdd);
    } catch {
      /* 快照端点不可达：保持静默，下一轮重试 */
    } finally {
      overnightSyncRef.current = false;
    }
  }, [appendRecords]);

  useEffect(() => {
    let alive = true;

    /** 一轮扫描：非交易时段直接跳过；/api/quote 粗筛 → 按 code 去重串行拉分钟线 → 判定 */
    const sweep = async (limit: number): Promise<void> => {
      // 【C5】互斥锁：轮询与可见性回填两个入口共用；已有轮次在跑则直接跳过本轮
      if (isSweeping) return;
      isSweeping = true;
      try {
      if (!isWithinTradingHours()) return;
      // 盘中隔夜候选即时落库（仅 14:55~15:00 窗口生效，其余时段零开销）
      await syncOvernightCandidates();
      const now = new Date();
      const today = localDate(now);
      const sellRecs = getMonitable(today);
      const buyRecs = getPendingEntries(today);
      if (sellRecs.length === 0 && buyRecs.length === 0) return;

      const groups = groupByCode(sellRecs, buyRecs);

      // 1) /api/quote 批量粗筛（一次请求；失败静默放行 → quotes 为空 → 全部拉分钟线）
      let quotes = new Map<string, Quote>();
      const codes = [...groups.keys()].slice(0, QUOTE_BATCH);
      if (codes.length) {
        try {
          // 盘中监控粗筛是后台批量请求 → track='batch' 走 TDX 主源（交互请求默认走腾讯）
          const res = await marketApi.quotes(codes.map(toFullCode), 'batch');
          for (const q of res.rows ?? []) quotes.set(normCode(q.code || q.fullCode), q);
        } catch {
          quotes = new Map(); // 粗筛不可用 → 保守放行，绝不因限流漏判
        }
      }

      const { fetchCodes, directUnfilled } = coarseFilter(groups, quotes, now);
      const handledBuyIds = new Set<string>();
      for (const r of directUnfilled) {
        handledBuyIds.add(r.id);
        updateTrade(r.id, {
          intradayEntryResolved: 'unfilled',
          entrySource: 'intraday',
        });
      }

      // 2) 按 code 去重、串行拉 1min bars（不新增后端端点；粗筛已砍掉大部分 code）
      for (const [code, group] of groups) {
        if (!alive) return;
        if (!fetchCodes.has(code)) continue;
        const bars = await fetchMinuteBars(code, 1, limit).catch(() => [] as MinuteBar[]);
        await processCode(code, group, bars, today, now, cursorRef.current, updateTrade, quotes, handledBuyIds);
      }

      // 3) 14:50 闸门：当天仍未触发买入的待买入记录 → 打软标记（status 保持 open），
      //    晚间日K兜底有权翻案复判，保证「绝对不漏票」。
      if (isWeekday(now) && now.getHours() * 60 + now.getMinutes() >= RECORD_CUTOFF_MINS) {
        for (const r of getPendingEntries(today)) {
          // 隔夜持股法 14:55 才扫描、14:57 才复核，14:50 闸门绝不能提前判死（2026-11-30 退化修复）
          if (isOvernightWindowRecord(r)) continue;
          updateTrade(r.id, {
            intradayEntryResolved: 'unfilled',
            entrySource: 'intraday',
          });
        }
      }
      } finally {
        // 【C5】无论正常结束、early return 还是异常，都必须释放锁，否则后续轮询永久饿死
        isSweeping = false;
      }
    };

    /** 回到前台：缺口回填，用更长窗口回放缺失的分钟 bar */
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      void sweep(GAP_FILL_LIMIT);
    };

    const timer = window.setInterval(() => void sweep(NORMAL_LIMIT), POLL_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [updateTrade, syncOvernightCandidates]);
}
