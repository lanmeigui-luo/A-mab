/**
 * index-code.ts —— 指数代码判定（纯函数，零依赖，可离线验收）
 *
 * 2026-12-28：指数详情页不应画个股 B/S 买卖标记（指数无买入/卖出交易）。
 * 覆盖 INDEX_DEFS 全部 8 个指数：
 *   sh000001 / sz399001 / sz399006 / sh000688 / bj899050 / sh000300 / sh000905 / sh000852
 * 前缀口径：sh000 / sz399 / bj899；与个股代码段（沪 60/68、深 00/30、北 4/8/920）不重叠。
 */

export function isIndexCode(fullCode: string | null | undefined): boolean {
  if (typeof fullCode !== 'string') return false;
  return /^(sh000|sz399|bj899)/i.test(fullCode.trim());
}
