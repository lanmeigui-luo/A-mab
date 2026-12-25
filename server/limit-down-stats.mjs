/**
 * limit-down-stats.mjs —— 跌停家数统计与降级（Node 后端真用）
 * 与 src/lib/limit-down-stats.ts 同口径（验收交叉断言锁定）：
 * - ST 变体 5% / 北交所 920,4,8 → 30% / 创业板·科创板 20% / 主板 10%
 * - changePct null/NaN 或停牌(成交量0/成交额0) 不参与
 * - 容差 changePct <= -(limit - 0.5)
 * - 主源 limitDownCount === 0 是有效值，绝不降级；仅 null/undefined/非有限数降级
 */

export const LIMIT_DOWN_SOURCE = {
  POOL: '东财沪深跌停池（不含北交/ST/新股）',
  SPOT: '全市场快照统计（跌停）',
  STALE: '缓存快照',
};

export function isSTName(name) {
  if (typeof name !== 'string') return false;
  return name.replace(/\s/g, '').toUpperCase().includes('ST');
}

export function limitPctOf(code, name) {
  if (isSTName(name)) return 5;
  const c = String(code ?? '').trim();
  if (/^(920|4|8)/.test(c)) return 30;
  if (c.startsWith('30') || c.startsWith('688')) return 20;
  return 10;
}

function isSuspended(r) {
  if (r.volume != null && Number.isFinite(r.volume) && r.volume <= 0) return true;
  if (r.amountYuan != null && Number.isFinite(r.amountYuan) && r.amountYuan <= 0) return true;
  return false;
}

export function countLimitDownFromSpot(rows) {
  if (!Array.isArray(rows)) return null;
  let count = 0, sampled = 0;
  for (const r of rows) {
    const c = r?.changePct;
    if (typeof c !== 'number' || !Number.isFinite(c)) continue;
    if (isSuspended(r)) continue;
    sampled++;
    const limit = limitPctOf(r.code, r.name);
    if (c <= -(limit - 0.5)) count++;
  }
  return sampled > 0 ? count : null;
}

export function resolveLimitDown(primary, spotRows) {
  if (typeof primary === 'number' && Number.isFinite(primary)) {
    return { count: primary, source: 'pool' };
  }
  const count = countLimitDownFromSpot(Array.isArray(spotRows) ? spotRows : null);
  return { count, source: count == null ? 'none' : 'spot' };
}
