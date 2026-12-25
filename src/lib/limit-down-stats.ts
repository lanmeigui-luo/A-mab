/**
 * limit-down-stats.ts —— 跌停家数统计与降级（纯函数，零依赖，可离线验收）
 *
 * 2026-12-18：大盘总览「跌停家数」卡。主源复用涨停池同源的东财跌停池
 * （sidecar /market/limitup → ak.stock_zt_pool_dtgc_em，已透出 limitDownCount）；
 * 主源失败或字段缺失时，降级用全市场快照按板块涨跌停限制统计。
 *
 * 关键纪律：
 * - 主源 limitDownCount === 0 是【有效值】（当天确实没有跌停），绝不触发降级；
 *   只有 null / undefined / 非有限数才降级。
 * - 不编造明细：跌停池没给「封死/炸板」细分，就不产出这些字段。
 * - 快照统计只认真实 changePct；null/NaN/停牌（成交量 0）一律不参与，更不计跌停。
 */

/** 全市场快照行（duck typing，与 sidecar /market/spot 输出字段一致） */
export interface SpotRow {
  code?: string | null;
  name?: string | null;
  changePct?: number | null;
  /** 成交量（手）—— 快照当前无此字段；若上游提供则用于停牌判定 */
  volume?: number | null;
  /** 成交额（元）—— 快照有此字段；为 0 视为停牌 */
  amountYuan?: number | null;
}

/** 跌停来源标签（展示用，与后端 sourceLabel 一致） */
export const LIMIT_DOWN_SOURCE = {
  POOL: '东财沪深跌停池（不含北交/ST/新股）',
  SPOT: '全市场快照统计（跌停）',
  STALE: '缓存快照',
} as const;

/** 跌停统计结果 */
export interface LimitDownResult {
  count: number | null;
  source: 'pool' | 'spot' | 'none';
  /** 是否缓存回退 */
  is_stale?: boolean;
}

/** ST 变体识别：ST / *ST / S*ST / SST（去空格后含 ST 即命中，覆盖用户列举的所有变体） */
export function isSTName(name: string | null | undefined): boolean {
  if (typeof name !== 'string') return false;
  return name.replace(/\s/g, '').toUpperCase().includes('ST');
}

/** 板块涨跌停幅度（%）：ST 5% / 北交所 30% / 创业板·科创板 20% / 主板 10% */
export function limitPctOf(code: string | null | undefined, name: string | null | undefined): number {
  if (isSTName(name)) return 5;
  const c = String(code ?? '').trim();
  // 北交所：920 / 4 / 8 开头（必须优先于主板判断，避免 8xxxxx 被当深市）
  if (/^(920|4|8)/.test(c)) return 30;
  // 创业板 30 开头 / 科创板 688 开头
  if (c.startsWith('30') || c.startsWith('688')) return 20;
  return 10;
}

/** 停牌判定：有成交量字段且为 0、或成交额明确为 0 → 停牌，不参与统计 */
function isSuspended(r: SpotRow): boolean {
  if (r.volume != null && Number.isFinite(r.volume) && r.volume <= 0) return true;
  if (r.amountYuan != null && Number.isFinite(r.amountYuan) && r.amountYuan <= 0) return true;
  return false;
}

/**
 * 全市场快照统计跌停家数。
 * 规则：changePct 为 null/NaN 或停牌不参与；changePct <= -(limit - 0.5) 计跌停；
 * 容差 0.5 个百分点防浮点误差（主板 ≤ -9.5%、双创 ≤ -19.5%、北交 ≤ -29.5%、ST ≤ -4.5%）。
 * 有效样本为 0 时返回 null（不假装「0 家」，与跌停池口径一致）。
 */
export function countLimitDownFromSpot(rows: readonly SpotRow[] | null | undefined): number | null {
  if (!Array.isArray(rows)) return null;
  let count = 0;
  let sampled = 0;
  for (const r of rows) {
    const c = r?.changePct;
    if (typeof c !== 'number' || !Number.isFinite(c)) continue; // null/NaN 不参与
    if (isSuspended(r)) continue; // 停牌不参与
    sampled++;
    const limit = limitPctOf(r.code, r.name);
    if (c <= -(limit - 0.5)) count++;
  }
  return sampled > 0 ? count : null;
}

/**
 * 主源优先 + 降级判定。
 * - primary 为有限数（含 0）→ 直接采用，source='pool'；
 * - primary 为 null/undefined/非有限数 → 用 spotRows 统计，source='spot'；
 * - 快照也拿不到有效样本 → count=null，source='none'（由上层回退 stale 缓存）。
 */
export function resolveLimitDown(
  primary: number | null | undefined,
  spotRows: readonly SpotRow[] | null | undefined,
): LimitDownResult {
  if (typeof primary === 'number' && Number.isFinite(primary)) {
    return { count: primary, source: 'pool' };
  }
  const count = countLimitDownFromSpot(rowsOrNull(spotRows));
  return { count, source: count == null ? 'none' : 'spot' };
}

function rowsOrNull(rows: readonly SpotRow[] | null | undefined): readonly SpotRow[] | null {
  return Array.isArray(rows) ? rows : null;
}
