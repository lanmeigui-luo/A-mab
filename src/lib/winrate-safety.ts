/**
 * winrate-safety.ts —— 不可逆数据缩减的安全防波堤（纯函数，零依赖，可离线验收）
 *
 * 背景（2026-12-07）：用户担忧「修完 Bug 导致数据被误删」。排查确认最近清理逻辑
 * （reconcilePlaceholderConflicts / dedupeRecords）不会误删真实记录，但前端数据层
 * 长期缺少一道硬防线：任何一次「记录数减少」都在无备份的情况下原地覆盖写回。
 * 本模块给出唯一口径：只要操作后记录数 < 操作前，必须先备份旧数据再覆盖。
 *
 * 设计约束：
 * - 零依赖、无 @/ 别名、无 localStorage 直接读写，可安全进入 tsconfig.test.json 编译图；
 * - 纯函数：相同输入恒等输出，now 可注入以便验收确定性；
 * - 备份 key 带时间戳：radar.winrate.backup.<timestamp>.v1，保留最近 3 次。
 */

/** 备份 key 前缀 */
export const BACKUP_KEY_PREFIX = 'radar.winrate.backup.';
/** 备份 key 后缀 */
export const BACKUP_KEY_SUFFIX = '.v1';
/** 保留最近 N 次备份 */
export const KEEP_RECENT_BACKUPS = 3;
/** 触发 UI 红横幅的缩减比例阈值（> 10%） */
export const SHRINK_ALERT_RATIO = 0.1;

/** 缩减备份对象（写入 backup key 的内容） */
export interface ShrinkBackup {
  version: number;
  /** 备份时间 ISO 字符串 */
  savedAt: string;
  /** 触发缩减的原因（如 'read-dedupe' / 'appendRecords' / 'importWinRateJson'） */
  reason: string;
  beforeCount: number;
  afterCount: number;
  /** 缩减比例 (before-after)/before，before=0 时为 0 */
  ratio: number;
  /** 完整的操作前记录（原样引用，写入时由调用方序列化） */
  records: readonly unknown[];
}

/** planShrinkBackup 的决策结果 */
export interface ShrinkBackupPlan {
  /** 是否需要备份（after < before） */
  needed: boolean;
  /** 缩减比例 */
  ratio: number;
  /** 备份 key（needed=true 时非空） */
  backupKey: string | null;
  /** 备份对象（needed=true 时非空） */
  backup: ShrinkBackup | null;
  /** 缩减原因透传 */
  reason: string;
  /** 是否超过 UI 告警阈值（ratio > SHRINK_ALERT_RATIO） */
  alert: boolean;
}

/**
 * 计算缩减比例。(before-after)/before；before<=0 或 before<=after 时 0。
 */
export function shrinkRatio(before: number, after: number): number {
  if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0 || after >= before) return 0;
  return (before - after) / before;
}

/**
 * 生成一个时间戳化的备份 key。
 * timestamp 用 ISO 去掉毫秒里的点、冒号替换为连字符，保证字典序即时间序。
 * 例：radar.winrate.backup.2026-12-07T16-44-13-123Z.v1
 */
export function makeBackupKey(now: Date): string {
  // 冒号与毫秒分隔点都换成连字符：字典序即时间序，且 key 内不再有多余的点
  const ts = now.toISOString().replace(/[:.]/g, '-');
  return BACKUP_KEY_PREFIX + ts + BACKUP_KEY_SUFFIX;
}

/**
 * 决策：一次「before → after」的记录数变化是否需要备份。
 *
 * @param beforeCount 操作前记录数
 * @param afterCount 操作后记录数
 * @param reason 触发原因（写入备份对象以便追溯）
 * @param beforeRecords 操作前的完整记录（仅 needed=true 时纳入备份）
 * @param now 注入的时间（验收确定性）
 */
export function planShrinkBackup<T>(
  beforeCount: number,
  afterCount: number,
  reason: string,
  beforeRecords: readonly T[] = [],
  now: Date = new Date(),
): ShrinkBackupPlan {
  const ratio = shrinkRatio(beforeCount, afterCount);
  const needed = afterCount < beforeCount;
  if (!needed) {
    return { needed: false, ratio: 0, backupKey: null, backup: null, reason, alert: false };
  }
  const backupKey = makeBackupKey(now);
  const backup: ShrinkBackup = {
    version: 1,
    savedAt: now.toISOString(),
    reason,
    beforeCount,
    afterCount,
    ratio,
    records: beforeRecords,
  };
  return {
    needed: true,
    ratio,
    backupKey,
    backup,
    reason,
    alert: ratio > SHRINK_ALERT_RATIO,
  };
}

/**
 * 从一组 localStorage key 中筛出备份 key，按 key（即时间戳）排序，
 * 返回超出保留数量、需要删除的旧 key。纯函数，不触碰存储。
 *
 * @param keys 所有 localStorage key
 * @param keep 保留最近几个，默认 3
 */
export function pruneBackupKeys(keys: readonly string[], keep: number = KEEP_RECENT_BACKUPS): string[] {
  const backups = keys
    .filter((k) => k.startsWith(BACKUP_KEY_PREFIX) && k.endsWith(BACKUP_KEY_SUFFIX))
    .slice()
    .sort();
  if (backups.length <= keep) return [];
  return backups.slice(0, backups.length - keep);
}

/**
 * 将备份对象序列化为写入 localStorage 的字符串（纯函数，便于验收）。
 */
export function serializeBackup(backup: ShrinkBackup): string {
  return JSON.stringify(backup);
}

/**
 * 控制台告警文案（与 App.tsx 红横幅同源口径）。
 */
export function shrinkWarnMessage(before: number, after: number, backupKey: string): string {
  return `⚠️ 记录从 ${before} 减到 ${after}，已备份到 ${backupKey}`;
}
