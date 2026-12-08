/**
 * watchlist-sort.ts —— 自选股列表表头排序（纯函数，零依赖，可离线验收）
 *
 * 2026-12-08：自选股列表支持表头点击排序。本模块只做「取值 + 三态切换 + 排序」，
 * 不碰 React / DOM / 具体 Quote 类型（duck typing），保证可进 tsconfig.test.json 编译图。
 *
 * 规则（用户拍板）：
 * - 默认：加入日期(addedAt) 降序，新加的票在最上；
 * - 点击可排序列：降序 → 升序 → 默认（加入日期降序）三态循环；
 * - 空值（null/undefined/非有限数）恒排最后，不随升降序翻转；
 * - 名称/代码列不参与排序（枚举里没有，调用方不绑定点击即可）；
 * - 排序作用于搜索过滤后的结果（调用方先过滤再调用本函数）；
 * - 确定性：键值相等时用 fullCode 兜底，保证任意遍历顺序结果一致。
 */

/** 可排序字段（名称/代码不在其中，天然不可排） */
export type WatchSortKey = 'addedAt' | 'price' | 'addedReturn' | 'changePct' | 'turnoverRate' | 'amountWan';

/** 三态：降序 / 升序 / 默认（加入日期降序） */
export type WatchSortDir = 'desc' | 'asc' | 'default';

export interface WatchSortState {
  key: WatchSortKey;
  dir: WatchSortDir;
}

export const DEFAULT_WATCH_SORT: WatchSortState = { key: 'addedAt', dir: 'default' };

/** 排序行的最小结构（duck typing，不依赖 WatchItem/Quote 具体类型） */
export interface WatchSortRow {
  fullCode: string;
  addedAt: number;
  quote?: {
    price?: number | null;
    changePct?: number | null;
    turnoverRate?: number | null;
    amountWan?: number | null;
  } | null;
  addedPrice?: number | null;
}

/**
 * 取某行的排序数值；空值返回 null（排末尾）。
 * - addedReturn（加入后涨幅）由 price / addedPrice 推导，与展示口径 addedReturnPct 一致；
 * - 其余字段直接取 quote 上的数值，非有限数视为空。
 */
export function watchSortValue(row: WatchSortRow, key: WatchSortKey): number | null {
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  switch (key) {
    case 'addedAt':
      return num(row.addedAt);
    case 'price':
      return num(row.quote?.price);
    case 'changePct':
      return num(row.quote?.changePct);
    case 'turnoverRate':
      return num(row.quote?.turnoverRate);
    case 'amountWan':
      return num(row.quote?.amountWan);
    case 'addedReturn': {
      const price = num(row.quote?.price);
      const base = num(row.addedPrice);
      if (price == null || base == null || base <= 0) return null;
      return Math.round(((price - base) / base * 100) * 100) / 100;
    }
    default:
      return null;
  }
}

/**
 * 表头点击的三态切换：
 * - 当前不是该列 → 该列 desc；
 * - 该列 desc → 该列 asc；
 * - 该列 asc → 默认（addedAt default）。
 */
export function nextWatchSort(current: WatchSortState, clicked: WatchSortKey): WatchSortState {
  if (current.key !== clicked) return { key: clicked, dir: 'desc' };
  if (current.dir === 'desc') return { key: clicked, dir: 'asc' };
  return { ...DEFAULT_WATCH_SORT };
}

/**
 * 按排序状态对行排序（不改原数组）。default 态等价于 addedAt desc。
 *
 * 空值恒排最后：升降序都把 null 放到末尾；非空之间按 dir 比较。
 * 键值相等时用 fullCode 字典序兜底（确定性）。
 */
export function sortWatchRows<T extends WatchSortRow>(rows: readonly T[], state: WatchSortState): T[] {
  const arr = Array.isArray(rows) ? [...rows] : [];
  const key = state.dir === 'default' ? 'addedAt' : state.key;
  const desc = state.dir !== 'asc'; // default 与 desc 都是降序
  return arr.sort((a, b) => {
    const va = watchSortValue(a, key);
    const vb = watchSortValue(b, key);
    if (va == null && vb == null) return fullCodeTieBreak(a, b);
    if (va == null) return 1;  // 空值恒最后
    if (vb == null) return -1;
    if (va === vb) return fullCodeTieBreak(a, b);
    return desc ? vb - va : va - vb;
  });
}

function fullCodeTieBreak(a: WatchSortRow, b: WatchSortRow): number {
  const sa = String(a.fullCode ?? '');
  const sb = String(b.fullCode ?? '');
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** 表头箭头指示器：default 态只在默认列显示 ↓，其它列无箭头；desc/asc 显示 ↓/↑ */
export function watchSortArrow(state: WatchSortState, col: WatchSortKey): '↑' | '↓' | '' {
  if (state.key !== col) return '';
  if (state.dir === 'default') return '↓';
  return state.dir === 'desc' ? '↓' : '↑';
}
