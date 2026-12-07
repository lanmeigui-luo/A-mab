/**
 * placeholder-reconcile.ts —— 同日同战法「空仓占位 vs 真实记录」互斥清理（纯函数，可离线验收）
 *
 * 2026-12-07 实盘事故：隔夜持股法同一天(12-07)出现两条记录：
 *  - 空仓 NONE：status='empty'（no_signal 占位），来自后端 15:05 空 hits 快照；
 *  - 浙江东方 600120：真实记录，来自前端 recordStrategy 的另一次 screen 命中。
 * 同一天同战法不可能既空仓又有票。根因是两条独立链路各自写 localStorage，
 * 且占位 code='NONE' 与真实 code='600120' 业务键不同，dedupeRecords 拦不住。
 *
 * 本模块给出唯一不变量：同日同战法若有真实记录 → 必须清除该日该战法的所有 empty 占位
 * （no_signal / snapshot_missing 皆是 status='empty'；既然已有具体票，说明任务确实跑成了）。
 */

export interface ReconcileInput {
  date: string;
  strategyId: string;
  code: string;
  trade: { status: string; anomalies?: readonly string[] };
}

/** 是否为 no_signal 空仓占位 */
export function isNoSignalPlaceholder<T extends ReconcileInput>(r: T): boolean {
  return r.trade?.status === 'empty';
}

/** 是否为「真实记录」（有具体股票代码、非 no_signal / snapshot_missing 占位） */
function isRealRecord<T extends ReconcileInput>(r: T): boolean {
  if (isNoSignalPlaceholder(r)) return false;
  if ((r.trade?.anomalies || []).includes('snapshot_missing')) return false;
  return String(r.code || '').trim().length > 0 && String(r.code).toUpperCase() !== 'NONE';
}

/** 分组键：日期 + 战法（不含 code，正是冲突的维度） */
function groupKey(r: ReconcileInput): string {
  return `${r.date}:${r.strategyId}`;
}

/**
 * 清理同日同战法的 no_signal 占位（当该组存在真实记录时）。
 * - 返回新数组，不改入参；
 * - 无冲突时原样返回同一引用（零成本、幂等）；
 * - 只删 no_signal 占位，snapshot_missing 与其它记录一律保留。
 */
export function reconcilePlaceholderConflicts<T extends ReconcileInput>(records: readonly T[]): T[] {
  if (!Array.isArray(records) || records.length === 0) return [] as T[];
  const realGroups = new Set<string>();
  for (const r of records) {
    if (r && isRealRecord(r)) realGroups.add(groupKey(r));
  }
  if (realGroups.size === 0) return records as T[];
  const out = records.filter((r) => {
    if (!r) return false;
    if (!isNoSignalPlaceholder(r)) return true;
    return !realGroups.has(groupKey(r)); // 有真实记录 → 删占位
  });
  return out.length === records.length ? (records as T[]) : out;
}

/** 诊断：返回被判定为冲突的占位数量（供 dry-run / 验收） */
export function countPlaceholderConflicts(records: readonly ReconcileInput[]): number {
  const cleaned = reconcilePlaceholderConflicts(records);
  return records.length - cleaned.length;
}
