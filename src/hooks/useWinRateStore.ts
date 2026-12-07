import { useCallback, useSyncExternalStore } from 'react';
import type { WinRateRecord, TradeRecord, MinuteResolveMeta } from '../domain/winrate';
import { dedupeRecords, recordBusinessKey } from '../lib/record-dedupe';
import { reconcilePlaceholderConflicts } from '../lib/placeholder-reconcile';
import { extractWinRateRecords, mergeWinRateRecordsAppendOnly } from '../lib/winrate-import';
import { normalizeClosedTrade, normalizeBoughtTradeStain } from '../lib/trade-consistency';
import { isSameDayClose } from '../lib/trade-plan-validity';
import { isMissingPlanAnomaly } from '../lib/plan-missing';
import {
  planShrinkBackup, pruneBackupKeys, serializeBackup, shrinkWarnMessage,
} from '../lib/winrate-safety';
import {
  classifyWriteError, describeWriteFailure, type StorageWriteFailure,
} from '../lib/winrate-storage';

const STORAGE_KEY = 'radar.winrate.v1';
const SCHEMA_VERSION = 1;

/** updateTrade 允许回写的字段：trade 核心字段 + tPlus1SellDate（次新股结算时回填）。已平仓记录整条禁改。 */
export type WinRateTradePatch = Partial<TradeRecord> & { tPlus1SellDate?: string | null; minuteResolve?: MinuteResolveMeta };

interface Persisted {
  version: number;
  records: WinRateRecord[];
}

// ───────────────────────────────────────────────────────────────────────
// 模块级单例：所有 hook 实例共享同一份 state，append/update 后 notify 所有订阅者。
// ───────────────────────────────────────────────────────────────────────
let state: WinRateRecord[] = read();
let storageOk = true; // 默认 true；首次写入失败才降级为 false
const listeners = new Set<() => void>();

// 分钟线歧义消解：由 useWinRateRecorder 在模块加载时注册 resolver（注入 fetchBars）。
// read() 加载后若发现 pending 记录，做一次启动扫描（一次性，非定时器）。
let minuteResolver: (() => Promise<void>) | null = null;
let startupScanScheduled = false;

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** getSnapshot 返回稳定引用：state 未变更时引用不变，避免 useSyncExternalStore 无限渲染 */
function getSnapshot(): WinRateRecord[] {
  return state;
}

/** 同步读取最新内存 state（绕过 React ref 的渲染延迟）：供结算/补拉在同一次周期内读到刚写入的记录 */
export function getLiveRecords(): WinRateRecord[] {
  return state;
}

/** storageOk 为原始 boolean，按值比较，同样可安全做 snapshot */
function getStorageOkSnapshot(): boolean {
  return storageOk;
}

/**
 * v2-t1-fix 规则上线日（YYYY-MM-DD）：此日及以后生成的记录不可能是 v1 遗留。
 * 2026-11-27 连环 bug：结算写回漏 ruleVersion/excludedFromStats，导致新记录 closed 后
 * ruleVersion 仍为 null，被本迁移误判成 v1-legacy + 假的「日K/分钟线歧义」。
 * 修法：按记录日期分流——≥ 上线日且(ruleVersion 缺失 或 已被误标 v1-legacy) = 写回 bug 受害者，洗白回 v2；
 *       上线日前的才是真 v1 记录，保持原迁移语义。
 */
const V2_RULE_EFFECTIVE_DATE = '2026-11-04';

/**
 * 旧记录迁移：v1 时代已平仓记录的目标价成交口径有误（目标价被当固定成交价、忽略开盘跳空），
 * 标 v1-legacy 并从胜率分母排除（不修改成交价，仅置 excludedFromStats=true，仍可在明细表查看）。
 * 新规则（v2-t1-fix）或仍持仓（open）的记录不受影响。
 * 2026-11-27 起：日期 ≥ V2_RULE_EFFECTIVE_DATE 的 closed 记录，若 ruleVersion 缺失
 * 或已被旧逻辑误标为 v1-legacy，一律判为「结算写回漏字段」的 bug 受害记录，
 * 洗白为 v2 并恢复计入分母；上线日前的真 v1 记录保持原语义。
 */
function migrateWinRateRecord(r: WinRateRecord): WinRateRecord {
  const next: WinRateRecord = {
    ...r,
    insufficientHits: r.insufficientHits ?? false,
    scoreFactors: r.scoreFactors ?? null,
  };
  if (next.trade?.status === 'closed') {
    const rv = next.trade.ruleVersion;
    // 2026-11-27 二次修复：上一版迁移已把大量新记录误标成 v1-legacy，它们的 ruleVersion
    // 不再是 null，会完美避开「ruleVersion == null」的洗白条件。故把 v1-legacy 也纳入可疑范围：
    // 日期 ≥ v2 上线日 + (版本缺失 或 v1-legacy) → 必是写回 bug 受害者，强制洗白。
    const suspect = rv == null || rv === 'v1-legacy';
    if (suspect && next.date >= V2_RULE_EFFECTIVE_DATE) {
      // 洗白分支：新规则已上线，v1 标签是误标 → 恢复 v2、计入分母、清失效原因
      next.trade = {
        ...next.trade,
        ruleVersion: 'v2-t1-fix',
        excludedFromStats: false,
        invalidReason: undefined,
      };
    } else if (rv == null) {
      // 上线日前：真 v1 遗留记录（尚未打标），保持原迁移语义
      next.trade = {
        ...next.trade,
        ruleVersion: 'v1-legacy',
        invalidReason: '目标价成交口径错误（旧规则，已排除）',
        excludedFromStats: true,
      };
    }
    // 其余：rv==='v1-legacy' 且 date<上线日 → 真 v1，保持；rv 为其它有效版本 → 不动
  }
  // 【存量清理】历史脏数据：有 sellDate/sellPrice 却残留 unfilled 软标记 → 加载时洗掉，
  // 保证「已平仓」记录不会在表格里显示「未成交（待复核）」。
  if (next.trade) {
    // 【T+1 脏数据清洗】同日买卖属违规记录：标记为 anomaly 并排除分母，绝不静默统计。
    if (isSameDayClose(next.trade.buyDate, next.trade.sellDate)) {
      next.trade = {
        ...next.trade,
        status: 'anomaly',
        excludedFromStats: true,
        invalidReason: '违规同日买卖（T+1 击穿），已排除统计',
        anomalies: [...new Set([...(next.trade.anomalies || []), 't_plus_1_violation' as never])],
      };
    }
    // 【存量脏数据】已买入但计划残缺（如 600408 龙回头）：强制标异常、排除分母。
    if (isMissingPlanAnomaly({ buyLow: next.buyLow, stop: next.stop, buyPrice: next.trade.buyPrice })) {
      next.trade = {
        ...next.trade,
        status: 'anomaly',
        excludedFromStats: true,
        invalidReason: '买卖计划残缺（买入区间或止损缺失），禁止买入',
        anomalies: [...new Set([...(next.trade.anomalies || []), 'missing_plan_anomaly' as never])],
      };
    }
    next.trade = normalizeClosedTrade(next.trade);
    // 【2026-12-07 数据缝合怪清理】已买入（buyPrice>0、status=open）却残留
    // intradayEntryResolved='unfilled' / entry_time_window_exceeded 的记录：加载时清标记，
    // 保留真实买入价与买入日。否则「持仓中」Tab 会显示「未成交（待复核）」的矛盾状态。
    next.trade = normalizeBoughtTradeStain(next.trade);
  }
  return next;
}

function read(): WinRateRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const p = JSON.parse(raw) as Persisted;
    if (!p || p.version !== SCHEMA_VERSION || !Array.isArray(p.records)) return [];
    // 仅保留结构合法、含 id / code / strategyId 的记录；旧数据补默认字段并迁移旧规则记录
    const loadedRaw = p.records
      .filter(
        (r) => r && typeof r.id === 'string' && typeof r.code === 'string' && typeof r.strategyId === 'string',
      )
      .map((r) => migrateWinRateRecord(r));
    // 【启动清理】同一 (日期, 战法, 股票) 只保留第一条。历史 bug：StrictMode 双调用 +
    // appendRecords 仅按随机 id 去重 → 同业务键写入两条内容相同、id 不同的记录。
    const deduped = dedupeRecords(loadedRaw);
    // 【2026-12-07 占位互斥】同日同战法若既有真实记录又有 no_signal 占位 → 删占位。
    // 根因：后端快照(空hits→占位)与前端 recordStrategy(命中→真实)两条独立链路各写一次，
    // 占位 code='NONE' 与真实 code 业务键不同，dedupe 拦不住。
    const loaded = reconcilePlaceholderConflicts(deduped);
    if (loaded.length !== loadedRaw.length) {
      // 【防线】加载清理导致记录数变化：减少时先备份旧数据再覆盖写回
      guardShrink(loadedRaw, loaded, 'read');
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: SCHEMA_VERSION, records: loaded }));
      } catch (e) {
        // 【防吞】清理后写回失败同样显式诊断：否则内存已清理、磁盘仍是脏数据，
        // 下次刷新重复清理且用户毫不知情。
        const failure = classifyWriteError(e, loaded.length, 0);
        console.error(describeWriteFailure(failure), e);
        writeFailure = failure;
        emitWriteFailure();
      }
    }
    // 启动扫描：发现 pending 分钟消解记录则触发一次重试（非交易时段打开应用顺带重试；非定时器）
    if (loaded.some((r) => r.trade.minuteResolve?.status === 'pending')) scheduleStartupPendingRetry();
    return loaded;
  } catch {
    return [];
  }
}

/**
 * 分钟线歧义消解回填：允许更新「已平仓但 sellReason 为 ambiguous_intraday/ambiguous_1min」的记录。
 * 这是对 useWinRateStore「已平仓不可改」规则的定向例外——仅用于把日K歧义的 closed 记录
 * 通过分钟线二次判定细化为具体原因（excludedFromStats=false）或永久降级，不改变其已平仓本质。
 * 仅当记录本身带有 minuteResolve 元数据时才生效，其它 closed 记录仍拒绝修改。
 */
export function applyMinuteResolution(
  recordId: string,
  patch: WinRateTradePatch,
  minuteResolve: MinuteResolveMeta,
): boolean {
  if (!state.some((r) => r.id === recordId && r.trade.minuteResolve != null)) return false;
  let done = false;
  const { tPlus1SellDate, ...tradePatch } = patch;
  const next = state.map((r) => {
    if (r.id !== recordId || r.trade.minuteResolve == null) return r;
    done = true;
    const updated: WinRateRecord = { ...r, trade: { ...r.trade, ...tradePatch } };
    updated.trade.minuteResolve = minuteResolve;
    if (tPlus1SellDate !== undefined) updated.tPlus1SellDate = tPlus1SellDate;
    return updated;
  });
  if (done) setRecords(next);
  return done;
}

/** 注册分钟线消解重试器（由 useWinRateRecorder 注入 fetchBars 后调用） */
export function registerMinuteResolver(fn: () => Promise<void>): void {
  minuteResolver = fn;
}

/** 启动扫描：若 resolver 已注册立即执行；否则 defer 到模块加载完成后（一次性，非定时器） */
function scheduleStartupPendingRetry(): void {
  if (startupScanScheduled) return;
  startupScanScheduled = true;
  if (minuteResolver) {
    void minuteResolver();
    return;
  }
  // resolver 尚未注册（模块加载顺序：useWinRateStore 先于 useWinRateRecorder 初始化）→ 延后到加载完成后执行
  setTimeout(() => {
    if (minuteResolver) void minuteResolver();
  }, 0);
}

// ───────────────────────────────────────────────────────────────────────
// 【2026-12-07 最高优先级防线】不可逆缩减前置备份
// 任何「操作后记录数 < 操作前」的写回，必须先备份操作前完整数据到独立 key，
// 保留最近 3 次，并在 Console 打印醒目告警。缩减 >10% 时通知 UI 红横幅。
// ───────────────────────────────────────────────────────────────────────

/** 前端红横幅消费的缩减告警状态（稳定引用，供 useSyncExternalStore） */
export interface ShrinkAlert {
  before: number;
  after: number;
  ratio: number;
  backupKey: string;
  reason: string;
}
let shrinkAlert: ShrinkAlert | null = null;
const shrinkListeners = new Set<() => void>();

function emitShrink() {
  for (const l of shrinkListeners) l();
}

function subscribeShrink(listener: () => void): () => void {
  shrinkListeners.add(listener);
  return () => {
    shrinkListeners.delete(listener);
  };
}

function getShrinkAlertSnapshot(): ShrinkAlert | null {
  return shrinkAlert;
}

/** 红横幅「忽略」：仅清除本次告警状态，不影响已落盘的备份 */
export function dismissShrinkAlert() {
  if (shrinkAlert === null) return;
  shrinkAlert = null;
  emitShrink();
}

/**
 * 缩减守卫：比较操作前后记录数，若减少则备份旧数据 + 清理旧备份 + Console 告警。
 * 在每一次「可能减少记录数」的写回前调用。
 *
 * @param before 操作前完整记录（会被完整备份）
 * @param after 操作后记录
 * @param reason 触发原因（read / appendRecords / importWinRateJson）
 */
function guardShrink(before: WinRateRecord[], after: WinRateRecord[], reason: string): void {
  const plan = planShrinkBackup(before.length, after.length, reason, before);
  if (!plan.needed || !plan.backupKey || !plan.backup) return;
  let backedUp = false;
  try {
    localStorage.setItem(plan.backupKey, serializeBackup(plan.backup));
    backedUp = true;
    // 保留最近 3 次：枚举当前所有 key → 纯函数算出要删的旧 key → 删除
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k) keys.push(k);
    }
    for (const old of pruneBackupKeys(keys)) localStorage.removeItem(old);
  } catch {
    /* 存储不可用：备份失败不阻断主流程，但告警仍打印 */
  }
  console.warn(
    backedUp
      ? shrinkWarnMessage(before.length, after.length, plan.backupKey)
      : `⚠️ 记录从 ${before.length} 减到 ${after.length}，备份失败（存储不可用）`,
  );
  if (plan.alert) {
    shrinkAlert = {
      before: before.length,
      after: after.length,
      ratio: plan.ratio,
      backupKey: plan.backupKey,
      reason,
    };
    emitShrink();
  }
}

// ───────────────────────────────────────────────────────────────────────
// 写入失败防吞：任何 setItem / stringify 失败都必须显式诊断 + 通知 UI，
// 绝不允许「内存 800 条、磁盘 209 条」的静默分裂（2026-12-07 补拉回退事故）。
// ───────────────────────────────────────────────────────────────────────
let writeFailure: StorageWriteFailure | null = null;
const writeFailureListeners = new Set<() => void>();

function emitWriteFailure() {
  for (const l of writeFailureListeners) l();
}
function subscribeWriteFailure(listener: () => void): () => void {
  writeFailureListeners.add(listener);
  return () => {
    writeFailureListeners.delete(listener);
  };
}
function getWriteFailureSnapshot(): StorageWriteFailure | null {
  return writeFailure;
}

/** 写回 localStorage，返回是否成功（false 表示存储不可用 → storageOk 降级） */
function writeRecords(records: WinRateRecord[]): boolean {
  let payload: string;
  try {
    payload = JSON.stringify({ version: SCHEMA_VERSION, records });
  } catch (e) {
    const failure = classifyWriteError(e, records.length, 0);
    console.error(describeWriteFailure(failure), e);
    writeFailure = failure;
    emitWriteFailure();
    return false;
  }
  try {
    localStorage.setItem(STORAGE_KEY, payload);
    // 写成功：清除上一次的失败告警（稳定引用变化才触发订阅者）
    if (writeFailure !== null) {
      writeFailure = null;
      emitWriteFailure();
    }
    return true;
  } catch (e) {
    const failure = classifyWriteError(e, records.length, payload.length);
    // 【绝不静默吞】配额超限这类错误必须在 Console 醒目打印，并通知 UI 顶部告警。
    console.error(describeWriteFailure(failure), e);
    writeFailure = failure;
    emitWriteFailure();
    return false;
  }
}

/** UI 顶部「写入失败」红横幅消费；写成功后自动清除 */
export function useWriteFailure(): StorageWriteFailure | null {
  return useSyncExternalStore(subscribeWriteFailure, getWriteFailureSnapshot);
}

/** 唯一的状态变更入口：替换内存 state → 持久化 → 通知所有订阅者 */
function setRecords(next: WinRateRecord[]) {
  state = next;
  const ok = writeRecords(state);
  if (ok !== storageOk) storageOk = ok;
  emit();
}

// 跨标签页同步：仅在其他标签页写入 STORAGE_KEY 时触发（同标签页写入已由 setRecords 直接 notify）
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key === STORAGE_KEY) {
      state = read();
      emit();
    }
  });
}

/** 导入合并摘要 */
export interface ImportSummary {
  ok: boolean;
  reason?: string;
  /** 新增（id 不存在） */
  added: number;
  /** 历史字段：导入已改为只增不减，恒为 0（保留以兼容既有调用方） */
  updated: number;
  /** 跳过（id 存在且已平仓 / 非法） */
  skipped: number;
  /** 合并后总数 */
  total: number;
}

/**
 * 战法胜率记录：本地优先，存 localStorage（key=radar.winrate.v1），无云端、无账号。
 * 范式照搬 useWatchList：版本化 schema + 多标签页 storage 同步 + 导出/导入。
 * 约束：只增不改；已平仓（trade.status==='closed'）记录不可编辑。
 *
 * P2c 改造：store 改为【模块级单例】——所有组件实例共享同一份内存 state，
 * 通过 useSyncExternalStore 订阅；append/update 后 notify 所有订阅者，
 * 跨标签页 storage event 同步与 storageOk 降级逻辑原样保留。对外 API 签名不变。
 */
/** 供 App.tsx 顶部红横幅订阅的缩减告警（缩减 >10% 才有值） */
export function useShrinkAlert(): ShrinkAlert | null {
  return useSyncExternalStore(subscribeShrink, getShrinkAlertSnapshot);
}

export function useWinRateStore() {
  const records = useSyncExternalStore(subscribe, getSnapshot);
  const storageOkVal = useSyncExternalStore(subscribe, getStorageOkSnapshot);

  /** 仅追加：批量新增记录，不修改已有记录（id 去重） */
  const appendRecords = useCallback((incoming: WinRateRecord[]): { added: number } => {
    if (!Array.isArray(incoming) || incoming.length === 0) return { added: 0 };
    const existingIds = new Set(state.map((r) => r.id));
    // 【双重去重】id 之外必须再按业务键拦一层：记录 id 是随机新值，StrictMode 双调用 /
    // 并发补拉时仅按 id 判断会把「同一天同战法同股票」写两遍（2026-11-16 实测事故）。
    const existingBiz = new Set(state.map((r) => recordBusinessKey(r)));
    const fresh: WinRateRecord[] = [];
    for (const r of incoming) {
      if (!r || typeof r.id !== 'string') continue;
      if (existingIds.has(r.id)) continue;
      const k = recordBusinessKey(r);
      if (existingBiz.has(k)) continue;
      existingBiz.add(k); // 同一批 incoming 内部也去重
      fresh.push(r);
    }
    if (fresh.length === 0) return { added: 0 };
    // 【2026-12-07 占位互斥】写入真实记录后，清理同日同战法的 no_signal 占位。
    // 两条独立链路（后端空快照→占位 / 前端screen命中→真实）会先后写入，
    // 占位 code='NONE' 与真实 code 业务键不同，上面的 biz 去重拦不住。
    const beforeMerge = [...state, ...fresh];
    const merged = reconcilePlaceholderConflicts(beforeMerge);
    // 【防线】占位互斥清理若导致净减少，先备份再写回
    guardShrink(beforeMerge, merged, 'appendRecords');
    setRecords(merged);
    return { added: fresh.length };
  }, []);

  /**
   * 受保护的更新接口：仅允许更新未平仓（status !== 'closed'）记录的 trade 字段。
   * 已平仓记录拒绝修改（只增不改）。
   * 允许一并回写 tPlus1SellDate（次新股结算时由 recorder 传入；仍受已平仓保护约束）。
   */
  const updateTrade = useCallback(
    (recordId: string, patch: WinRateTradePatch): { ok: boolean; reason?: string } => {
      let done = false;
      const { tPlus1SellDate, minuteResolve, ...tradePatch } = patch;
      const next = state.map((r) => {
        if (r.id !== recordId) return r;
        if (r.trade.status === 'closed') return r; // 已平仓不可编辑
        done = true;
        const updated: WinRateRecord = {
          ...r,
          trade: { ...r.trade, ...tradePatch },
        };
        if (tPlus1SellDate !== undefined) updated.tPlus1SellDate = tPlus1SellDate;
        // minuteResolve 是 TradeRecord 子字段（非 WinRateRecord 顶层），单独落位
        if (minuteResolve !== undefined) updated.trade.minuteResolve = minuteResolve;
        return updated;
      });
      if (done) setRecords(next);
      return done ? { ok: true } : { ok: false, reason: '记录不存在或已平仓（不可编辑）' };
    },
    [],
  );

  /** 导出 JSON（含版本与导出时间） */
  const exportWinRateJson = useCallback((): string => {
    return JSON.stringify(
      { version: SCHEMA_VERSION, exportedAt: new Date().toISOString(), records: state },
      null,
      2,
    );
  }, []);

  /**
   * 导入 JSON：兼容双格式（顶层 records / winRate.records），按 id 只增不减合并。
   *
   * 2026-11-30 事故修复：旧实现用 Map + setRecords(merged) 的「替换式」合并，
   * 且对未平仓记录以导入为准覆盖，中途曾让用户看到记录数骤降。
   * 导入属于数据救援场景，必须保证旧记录一条不少、一条不改：
   * 已存在 id 一律跳过（不再区分 open/closed），仅新 id 追加。
   */
  const importWinRateJson = useCallback((text: string): ImportSummary => {
    try {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
      const incoming = extractWinRateRecords(parsed);
      if (incoming.length === 0) {
        return { ok: false, reason: '未找到可识别的 records 数组', added: 0, updated: 0, skipped: 0, total: state.length };
      }
      const cleaned = incoming.map((r) => migrateWinRateRecord(r));
      const { merged, added, skipped } = mergeWinRateRecordsAppendOnly(state, cleaned);
      // 【2026-12-07 占位互斥】导入备份后同样清理同日同战法冲突占位（避免旧脏数据回流）
      const reconciled = reconcilePlaceholderConflicts(merged);
      // 【防线】导入合并后若因占位清理净减少，先备份再写回
      guardShrink(merged, reconciled, 'importWinRateJson');
      setRecords(reconciled); // merged 以 state 全体为基底：只增不减，绝不覆盖旧记录
      return { ok: true, added, updated: 0, skipped, total: reconciled.length };
    } catch (e) {
      return { ok: false, reason: (e as Error).message, added: 0, updated: 0, skipped: 0, total: state.length };
    }
  }, []);

  /**
   * 受控替换：仅替换「待买入（status=open 且 buyPrice==null）」的记录，用于收盘快照覆盖盘中计划。
   * 已持仓/已平仓/未成交一律保留本地，绝不覆盖（与 14:50 盘中口径隔离）。
   * 按业务键匹配；返回实际替换条数。
   */
  const replacePendingRecords = useCallback((incoming: WinRateRecord[]): { replaced: number } => {
    if (!Array.isArray(incoming) || incoming.length === 0) return { replaced: 0 };
    const byKey = new Map(incoming.map((r) => [recordBusinessKey(r), r]));
    let replaced = 0;
    const next = state.map((old) => {
      const n = byKey.get(recordBusinessKey(old));
      if (!n) return old;
      if (old.trade.status !== 'open' || old.trade.buyPrice != null) return old;
      replaced++;
      return n;
    });
    if (replaced) setRecords(next);
    return { replaced };
  }, []);
  const getById = useCallback((id: string): WinRateRecord | null => state.find((r) => r.id === id) ?? null, []);

  return {
    records,
    total: records.length,
    appendRecords,
    replacePendingRecords,
    updateTrade,
    exportWinRateJson,
    importWinRateJson,
    getById,
    storageOk: storageOkVal,
  };
}
