/**
 * stock-board.ts —— A 股股票板块分类（纯函数，零依赖，可离线验收）
 *
 * 2026-12-24：战法胜率页「股票分类」筛选器口径。
 * 输入可以是 6 位纯数字代码，也可以是带市场前缀的 fullCode（sh600519 / sz300130 / bj920001）；
 * 先剥 sh/sz/bj 前缀，再要求剩余为 6 位纯数字，否则返回 null（含 'NONE' 空仓占位、null、非法长度）。
 *
 * 分类优先级（互不相交，无歧义）：
 * - 科创板：688 / 689 开头
 * - 创业板：300 / 301 开头
 * - 北交所：920 / 4 / 8 开头（覆盖 43/83/87 等旧代码）
 * - 主板：60 / 00 开头（沪 600/601/603/605、深 000/001/002/003）
 */

export type StockBoard = 'main' | 'star' | 'gem' | 'bse';

/** 筛选器显示文案（「全部」由筛选器 UI 单独处理，不在此枚举内） */
export const STOCK_BOARD_LABELS: Record<StockBoard, string> = {
  main: '主板',
  star: '科创板',
  gem: '创业板',
  bse: '北交所',
};

/** 剥市场前缀并校验 6 位纯数字；非法返回 null */
export function normalizeStockCode(code: string | null | undefined): string | null {
  if (typeof code !== 'string') return null;
  let c = code.trim().toLowerCase();
  if (/^(sh|sz|bj)/.test(c)) c = c.slice(2);
  return /^\d{6}$/.test(c) ? c : null;
}

/** 按股票代码判定所属板块；无法识别或空仓占位（NONE）返回 null */
export function classifyBoard(code: string | null | undefined): StockBoard | null {
  const c = normalizeStockCode(code);
  if (!c) return null;
  if (/^(688|689)/.test(c)) return 'star';
  if (/^(300|301)/.test(c)) return 'gem';
  if (/^(920|4|8)/.test(c)) return 'bse';
  if (/^(60|00)/.test(c)) return 'main';
  return null;
}
