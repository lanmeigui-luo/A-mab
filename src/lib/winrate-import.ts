import type { WinRateRecord } from '../domain/winrate';

/**
 * 从导入 JSON 的解析结果中提取战法胜率记录（2026-11-30 导入事故修复）。
 *
 * 兼容历史上出现过的两种导出格式：
 *   ① 完整备份包（DataBackup.snapshot）：{ app, version, winRate: { version, records } }
 *   ② 纯 winrate 存储（exportWinRateJson / 数据找回导出）：{ version, exportedAt, records }
 *
 * 两处同时存在时全部提取并按 id 去重（顶层优先），绝不因为包络格式差异丢记录。
 */
export function extractWinRateRecords(parsed: unknown): WinRateRecord[] {
  if (!parsed || typeof parsed !== 'object') return [];
  const obj = parsed as Record<string, unknown>;

  const nestedRaw = obj.winRate;
  const nested =
    nestedRaw && typeof nestedRaw === 'object' && Array.isArray((nestedRaw as Record<string, unknown>).records)
      ? ((nestedRaw as Record<string, unknown>).records as unknown[])
      : [];
  const top = Array.isArray(obj.records) ? (obj.records as unknown[]) : [];

  const out: WinRateRecord[] = [];
  const seen = new Set<string>();
  // 顶层在前、嵌套在后：同一 id 同时出现时以顶层为准（纯 winrate 导出优先）
  for (const r of [...top, ...nested]) {
    if (!r || typeof r !== 'object') continue;
    const rec = r as Record<string, unknown>;
    if (typeof rec.id !== 'string' || typeof rec.code !== 'string' || typeof rec.strategyId !== 'string') continue;
    if (seen.has(rec.id)) continue;
    seen.add(rec.id);
    out.push(r as WinRateRecord);
  }
  return out;
}

/** 只增不减合并结果 */
export interface AppendOnlyMergeResult {
  merged: WinRateRecord[];
  added: number;
  skipped: number;
}

/**
 * 只增不减合并：以 existing 全体为基底，新 id 追加，已存在 id 一律跳过。
 *
 * 2026-11-30 事故复盘：旧实现用 Map + setRecords(merged) 的「替换式」合并，
 * 且对未平仓记录以导入为准覆盖，中途曾让用户看到记录数骤降到 104 条。
 * 导入属于数据救援场景，必须保证：旧记录一条不少、一条不改。
 */
export function mergeWinRateRecordsAppendOnly(
  existing: WinRateRecord[],
  incoming: WinRateRecord[],
): AppendOnlyMergeResult {
  const ids = new Set(existing.map((r) => r.id));
  const fresh: WinRateRecord[] = [];
  let skipped = 0;
  for (const r of incoming) {
    if (!r || typeof r.id !== 'string' || ids.has(r.id)) {
      skipped++;
      continue;
    }
    ids.add(r.id); // incoming 内部同 id 只保留第一条
    fresh.push(r);
  }
  return { merged: [...existing, ...fresh], added: fresh.length, skipped };
}
