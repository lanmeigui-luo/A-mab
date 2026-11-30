/**
 * plan-normalize.ts —— 买卖计划层级归一化（纯函数，可离线验收）
 *
 * 背景（2026-11-30「目标价倒挂死锁」事故）：
 * 上游偶尔生成买高 > 目标一的倒挂计划（如 buyHigh=94.84 / target1=91.71）。
 * 底层严格校验 isPlanTradable 判定计划非法 → getPendingEntries 直接排除 →
 * 盘中监控连尝试都不尝试，形成「引擎死锁」。
 *
 * 本模块在【判定前】把可修复的倒挂层级强制修正，口径与后端 buildTradePlan 出口一致：
 *   target1 <= buyHigh  → target1 = max(buyHigh * 1.02, 原 target1)
 *   target2 <= target1  → target2 = max(target1 * 1.02, 原 target2)
 * 修正后满足 stop < buyLow <= buyHigh < target1 < target2（缺字段的残缺计划不在此修，
 * 仍由 isPlanTradable / isPlanIncomplete 严格拦截）。
 *
 * 注意：不修改 isPlanTradable 的语义——它继续严格拒绝倒挂计划，保证既有验收零回归；
 * 引擎调用方在调用它【之前】先归一化，从而实现「倒挂不再拉黑」。
 */

import type { PlanLike } from './trade-plan-validity';

export interface NormalizedPlan {
  buyLow: number | null;
  buyHigh: number | null;
  stop: number | null;
  target1: number | null;
  target2: number | null;
  /** 是否发生过修正（供审计/留痕） */
  adjusted: boolean;
  /** 人类可读修正说明 */
  notes: string[];
}

const r2 = (v: number): number => Math.round(v * 100) / 100;

function valid(v: number | null | undefined): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

/**
 * 归一化买卖计划层级。输入残缺（buyLow/stop/target1 缺失）时原样透传，不做任何硬凑；
 * 仅修复「字段齐全但层级倒挂」的计划。
 */
export function normalizeTradePlanHierarchy(plan: PlanLike | null | undefined): NormalizedPlan {
  let buyLow = plan?.buyLow ?? null;
  let buyHigh = plan?.buyHigh ?? null;
  let stop = plan?.stop ?? null;
  let target1 = plan?.target1 ?? null;
  let target2 = plan?.target2 ?? null;
  const notes: string[] = [];

  if (valid(target1) && valid(buyHigh) && target1 <= buyHigh) {
    const fixed = Math.max(r2(buyHigh * 1.02), target1);
    notes.push(`目标一 ${r2(target1)} 倒挂于买高 ${r2(buyHigh)}，强制修正为 ${fixed}`);
    target1 = fixed;
  }
  if (valid(target2) && valid(target1) && target2 <= target1) {
    const fixed = Math.max(r2(target1 * 1.02), target2);
    notes.push(`目标二 ${r2(target2)} 倒挂于目标一 ${r2(target1)}，强制修正为 ${fixed}`);
    target2 = fixed;
  }

  return { buyLow, buyHigh, stop, target1, target2, adjusted: notes.length > 0, notes };
}
