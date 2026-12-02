/**
 * source-track.mjs —— 行情数据源「场景化分轨」路由（纯函数，可离线单测）
 *
 * 背景（2026-12-02 阶段1）：TDX 本来就是行情主源（server/index.mjs getQuotes tdx 优先）。
 * 但 TDX 是 TCP 直连 + 新建连接开销，腾讯是 HTTP + 缓存，交互场景腾讯更快；
 * 批量请求（盘中监控/全市场扫描）走 TDX 才能防腾讯限流、拿五档/复权深度。
 * 故按请求特征分轨，**绝不全局一刀切**：
 *   - 轨道A 交互（interactive）：主源腾讯 → 新浪 → TDX（仅都挂时才用 TDX，容忍延迟）
 *   - 轨道B 批量（batch）：主源 TDX → 腾讯（严格限流）→ 东财/新浪
 *   - 轨道C 宏观（macro）：TDX 不提供，保持 AkShare/东财现状（本模块不参与）
 *
 * 设计原则：
 *  1. 纯函数、零副作用、无外部依赖，便于离线验收直接 require。
 *  2. 显式 signal 优先（前端传 track='batch'），数量启发式兜底（>=20 只视为批量）。
 *  3. index/etf 等交互标的不会因数量误判走 TDX（除非显式 batch）。
 */

/** 轨道标识 */
export const TRACK = Object.freeze({
  INTERACTIVE: 'interactive', // 轨道A：交互，腾讯优先
  BATCH: 'batch',             // 轨道B：批量，TDX 优先
  MACRO: 'macro',             // 轨道C：宏观，保持现状（不由本模块路由）
});

/** 批量阈值：单个请求 >= 20 只视为批量（用户约定 >20 强制 TDX） */
export const BATCH_CODE_THRESHOLD = 20;

/**
 * 判定请求所属轨道（纯函数）。
 * @param {Object} req
 * @param {string[]} req.codes            请求的股票代码数组
 * @param {string} [req.track]            前端显式声明：'batch' | 'interactive'
 * @param {boolean} [req.isMacro=false]   是否宏观/板块请求（轨道C，直接透传不走行情轨）
 * @returns {'interactive'|'batch'|'macro'}
 */
export function resolveTrack({ codes = [], track, isMacro = false } = {}) {
  if (isMacro) return TRACK.MACRO;
  if (track === TRACK.BATCH) return TRACK.BATCH;
  if (track === TRACK.INTERACTIVE) return TRACK.INTERACTIVE;
  // 启发式兜底：未显式声明时按数量判定（>=20 视为批量）
  return Array.isArray(codes) && codes.length >= BATCH_CODE_THRESHOLD
    ? TRACK.BATCH
    : TRACK.INTERACTIVE;
}

/**
 * 按轨道返回行情源顺序（源 id 数组，引擎按序尝试）。
 * 'tencent' / 'sina' / 'tdx' 与 server/sources/* 模块 id 对齐。
 * @param {'interactive'|'batch'|'macro'} track
 */
export function sourceOrderFor(track) {
  if (track === TRACK.BATCH) return ['tdx', 'tencent', 'sina'];
  if (track === TRACK.INTERACTIVE) return ['tencent', 'sina', 'tdx'];
  return []; // macro 不走行情分轨
}

/**
 * 按轨道返回 K 线源顺序。
 * 轨道A 单只 K 线走腾讯（原生复权、HTTP 快）；轨道B 批量 K 线走 TDX（防限流）。
 * @param {'interactive'|'batch'|'macro'} track
 */
export function klineSourceOrderFor(track) {
  if (track === TRACK.BATCH) return ['tdx', 'tencent'];
  if (track === TRACK.INTERACTIVE) return ['tencent', 'tdx'];
  return [];
}
