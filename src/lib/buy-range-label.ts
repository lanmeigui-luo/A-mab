/**
 * buy-range-label.ts —— 买入区间展示口径（纯函数，可离线验收）
 *
 * 后端 buildTradePlan 置空买入区间的情况：
 *  1) t_close 战法当日封板涨停：buyBlockedByLimitUp=true，区间为 null → 当日无法买入；
 *  2) 未命中可用战法 / 数据不足：buyBasis 写明缺口。
 * 2026-11-30 起，t_next_open / t_close_or_next_open 战法记录日封板**不再置空区间**，
 * 而是沿用各战法原本的买入公式（以涨停价为基准，各自引用 MA5/MA10/ATR/前高/防守线）
 * 生成次日区间，并标 limitUpNextSession=true；绝不再一刀切 [涨停价, 涨停价×1.03]。
 * 此时 buyBlockedByLimitUp 仍为 true（仅表示记录日买不到），但不能显示成「无法买入」。
 * 前端过去只显示 '—'，用户看不懂。这里统一转成明确文案 + 告警色调。
 */

export interface BuyRangeSource {
  buyLow?: number | null;
  buyHigh?: number | null;
  buyBasis?: string | null;
  buyBlockedByLimitUp?: boolean;
  /** 记录日封板但顺延次日介入（次日区间已生成） */
  limitUpNextSession?: boolean;
  /** 买入时机：t_close 才会因封板彻底作废；缺省按次日买入处理，老记录零回归 */
  buyTiming?: 't_close' | 't_next_open' | 't_close_or_next_open' | null;
  /** 计划计算时缺失的输入字段（仅作说明，不影响文案判定） */
  missing?: string[];
}

export interface BuyRangeLabel {
  text: string;
  /** warn = 橙黄色告警；normal = 常规 */
  tone: 'normal' | 'warn';
}

const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2));

export function describeBuyRange(rec: BuyRangeSource | null | undefined): BuyRangeLabel {
  if (rec?.buyLow != null && rec.buyHigh != null) {
    const range = fmt(rec.buyLow) + '~' + fmt(rec.buyHigh);
    // 记录日封板但计划次日介入：区间有效，附提示；绝不能吞掉已生成的买入区间。
    if (rec.buyBlockedByLimitUp === true && rec.limitUpNextSession === true) {
      return { text: `${range}（记录日封板，计划次日介入）`, tone: 'warn' };
    }
    // 老记录没有 limitUpNextSession 标记：只要不是 t_close，封板也不代表作废。
    if (rec.buyBlockedByLimitUp === true && rec.buyTiming !== 't_close') {
      return { text: `${range}（记录日封板，计划次日介入）`, tone: 'warn' };
    }
    return { text: range, tone: 'normal' };
  }
  if (rec?.buyBlockedByLimitUp === true) {
    return { text: '当日封板涨停，无法买入', tone: 'warn' };
  }
  const basis = (rec?.buyBasis || '').trim();
  if (basis.includes('未命中任何可用战法')) {
    return { text: '未命中可用战法，未生成区间', tone: 'warn' };
  }
  if (basis.includes('涨停基准价缺失') || basis.includes('无法给出低吸区间')) {
    return { text: '数据拉取失败，未生成区间', tone: 'warn' };
  }
  return { text: '数据拉取失败，未生成区间', tone: 'warn' };
}
