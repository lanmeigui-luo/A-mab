/**
 * winrate-storage.ts —— localStorage 写入失败诊断纯函数（零依赖，可离线验收）
 *
 * 背景（2026-12-07）：用户点击「补全历史快照」后内存显示 800+ 条，强制刷新回到 209 条。
 * 根因：useWinRateStore.writeRecords 用裸 catch 静默吞掉 QuotaExceededError，
 * 内存 state 先更新到 800、写盘失败却无人知晓，UI 仍显示「成功」。
 *
 * 本模块把错误分类与告警文案下沉为纯函数：
 * - 不碰 localStorage、不用 @/ 别名，可安全进入 tsconfig.test.json 编译图；
 * - 相同输入恒等输出，便于离线验收覆盖 quota / serialize / unavailable / unknown 四类。
 */

/** 写入失败类别 */
export type StorageFailureKind = 'quota' | 'serialize' | 'unavailable' | 'unknown';

/** 一次写入失败的诊断结果 */
export interface StorageWriteFailure {
  kind: StorageFailureKind;
  /** 本次尝试写入的记录数 */
  recordCount: number;
  /** 序列化后字符数（serialize 失败时为 0） */
  jsonChars: number;
  /** 原始错误名/消息，便于追溯 */
  detail: string;
}

/**
 * 把 setItem / stringify 抛出的异常分类。
 *
 * 覆盖浏览器差异：
 * - Chrome/Safari: name=QuotaExceededError, code=22
 * - Firefox: name=NS_ERROR_DOM_QUOTA_REACHED, code=1014
 * - 隐私模式/禁用存储：异常常无 name/message → unavailable
 */
export function classifyWriteError(
  err: unknown,
  recordCount: number,
  jsonChars = 0,
): StorageWriteFailure {
  const e = err as { name?: string; message?: string } | null;
  const name = typeof e?.name === 'string' ? e.name : '';
  const msg = typeof e?.message === 'string' ? e.message : '';
  const lower = (name + ' ' + msg).toLowerCase();

  let kind: StorageFailureKind = 'unknown';
  if (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    /\bquota\b|exceeded|22|1014/.test(lower)
  ) {
    kind = 'quota';
  } else if (/circular|json|stringify|call stack/i.test(lower)) {
    kind = 'serialize';
  } else if (!name && !msg) {
    kind = 'unavailable';
  }

  return { kind, recordCount, jsonChars, detail: msg || name || '未知错误' };
}

/** 字符数 → UTF-16 约合 KB 文案（浏览器 localStorage 多按 UTF-16 计容） */
export function estimateUtf16KB(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.round((chars * 2) / 1024);
}

/**
 * 生成醒目告警文案。所有类别都强调「仅在内存、刷新会丢失、立即导出」，
 * 因为写失败后 UI 仍显示内存里的 800 条，用户极易误以为已持久化。
 */
export function describeWriteFailure(f: StorageWriteFailure): string {
  const kb = estimateUtf16KB(f.jsonChars);
  const size = kb > 0 ? `（约 ${kb} KB）` : '';
  const tail = `数据只在内存中，刷新页面将丢失！请立即到「数据备份」导出 JSON。`;
  switch (f.kind) {
    case 'quota':
      return `⚠️ 本地存储配额超限：${f.recordCount} 条记录${size}未能写入。${tail}`;
    case 'serialize':
      return `⚠️ 记录序列化失败：${f.recordCount} 条记录未能写入（${f.detail}）。${tail}`;
    case 'unavailable':
      return `⚠️ 本地存储不可用：${f.recordCount} 条记录未能写入（隐私模式或存储被禁用）。${tail}`;
    default:
      return `⚠️ 记录写入失败：${f.recordCount} 条记录未能写入（${f.detail}）。${tail}`;
  }
}
