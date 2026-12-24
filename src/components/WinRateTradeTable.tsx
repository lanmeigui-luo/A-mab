import { useEffect, useMemo, useState } from 'react';
import { buildNavContext, type NavContext } from '@/domain/nav-context';
import type { WinRateRecord } from '../domain/winrate';
import {
  SELL_REASON_LABELS,
  TRADE_VIEW_STATUS_LABELS,
  ANOMALY_LABELS,
  tradeTriggerPrice,
  tradeRuleNote,
  tradeInvalidNote,
  tradeViewCategory,
  placeholderKind,
  isPlaceholderRecord,
  isRecordedTabVisible,
  type TradeViewCategory,
} from '../domain/winrate';
import { shouldShowIntradayUnfilled } from '../lib/trade-consistency';
import { floatingReturnPct } from '../lib/floating-return';
import { tradingDaysBetween } from '../lib/winrate-minute';
import { paginate } from '../lib/paginate';
import { Pagination } from './Pagination';
import { filterByToolbar } from '../lib/record-filters';
import { toFullCode } from '../lib/full-code';
import { usePolling } from '../hooks/usePolling';
import { marketApi } from '../services/market';
import type { QuoteResponse } from '../domain/types';
import {
  sortTradeRecords, nextTradeSort, tradeSortArrow, DEFAULT_TRADE_SORT,
  type TradeSortKey, type TradeSortState,
} from '../lib/trade-table-sort';
import { getVisibleColumns } from '../lib/visible-columns';

/** 'recorded' 为展示层分类（已记录/待买入），不是数据层 TradeStatus */
type StatusFilter = 'all' | TradeViewCategory;

/** 本地日历日 YYYY-MM-DD（不用 toISOString，避免 GMT+8 凌晨 UTC 日期偏移一天） */
function localDay(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** 展示行 = 原始记录 + 派生排序值（持仓浮盈 / 动态持有天数），排序与渲染共用同一份值 */
type DisplayRow = WinRateRecord & { _sortReturnPct: number | null; _sortHoldDays: number | null };

interface Props {
  /** 已按页面筛选（战法/时间/来源/持有周期）过滤后的记录 */
  records: WinRateRecord[];
  /** 行点击：打开单笔详情弹层（P5b） */
  onSelect?: (record: WinRateRecord, nav: NavContext | null) => void;
}

const STATUS_FILTERS: { v: StatusFilter; l: string }[] = [
  { v: 'all', l: '全部' },
  { v: 'recorded', l: '已记录' },
  { v: 'open', l: '持仓中' },
  { v: 'closed', l: '已平仓' },
  { v: 'invalid', l: '未成交' },
];

/**
 * 第一列「日期」= 实际动作发生日。**排序与渲染共用本函数**，避免两处口径漂移。
 *  - 已平仓 → 卖出日 sellDate
 *  - 持仓中（open 且已有 buyDate）→ 买入日 buyDate
 *  - 已记录（open 但 buyDate 为空）/ 未成交 / 异常 → 记录日 date
 * 字段缺失一律回退记录日；不按 buyDate+holdDays 推算（holdDays 是交易日数，按自然日相加会跨周末/节假日算错）。
 */
function actionDate(r: WinRateRecord): string {
  if (r.trade.status === 'closed') return r.trade.sellDate ?? r.date;
  if (r.trade.status === 'open' && r.trade.buyDate) return r.trade.buyDate;
  return r.date;
}

/**
 * 第四列「信号 / 判定日」= 信号 / 建仓 / 判定日，与第一列互补，保证复盘时两个日期都不丢：
 *  - 未成交 → 判定当天 invalidDate（次日高开/一字板、记录日封板等）；
 *    老数据或记录生成阶段直接判 invalid 的记录没有该字段，回退记录日 r.date 并说明
 *  - 已平仓 → 买入日 buyDate（卖出日已在第一列）
 *  - 其余（已记录/持仓中）→ 记录日 date
 */
function signalDate(r: WinRateRecord): string | null {
  if (r.trade.status === 'invalid') return r.trade.invalidDate ?? r.date;
  if (r.trade.status === 'closed') return r.trade.buyDate;
  return r.date;
}

/**
 * 已记录行的买入计划文案（按买入风格 + 买入时机）。
 * entryStyle 是 buyTiming 的补充维度（互补不取代）：有 entryStyle 的新记录展示盘中实时口径，
 * 老记录（无 entryStyle）回退原有 buyTiming 文案，零回归。
 */
function buyTimingPlanLabel(
  t: WinRateRecord['buyTiming'],
  style: WinRateRecord['entryStyle'],
): string {
  if (style === 'instant') return '9:30 开盘价判定买入（高开 / 一字板 / 低开则未成交）';
  if (style === 'intraday_limit') return '盘中价格进入买入区间即买入（14:50 未触发交日K复核）';
  if (style === 'daily_only') return '14:55 实时监控，14:57 复核买入';
  if (t === 't_close') return '记录日尾盘买入（收盘价待定）';
  if (t === 't_close_or_next_open') return '记录日收盘优先，买不到顺延次日';
  return '次日开盘买入';
}

/**
 * 混合时机顺延留痕（零字段方案）：实际买入/判定日与记录日不同即为顺延。
 * 不加 anomaly —— winrate-stats 的 excludeAnomaly 会把带任意 anomaly 的记录排除胜率分母。
 */
function deferredNote(r: WinRateRecord): string {
  if (r.buyTiming !== 't_close_or_next_open') return '';
  const actual = r.trade.buyDate ?? r.trade.invalidDate;
  if (!actual) return '';
  return actual === r.date ? ' · 记录日收盘买入' : ' · 记录日买不到，顺延次日';
}

/** 交易明细表：支持按战法/时间/收益率排序，按状态筛选；异常标注仅经 ANOMALY_LABELS 取中文 */
export function WinRateTradeTable({ records, onSelect }: Props) {
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  // 【2026-12-14】全表头排序状态：三态（降→升→默认日期降序），纯函数 nextTradeSort 管理
  const [sortState, setSortState] = useState<TradeSortState>(DEFAULT_TRADE_SORT);
  const toggleSort = (k: TradeSortKey) => setSortState((prev) => nextTradeSort(prev, k));
  const sortMark = (k: TradeSortKey) => {
    const arrow = tradeSortArrow(sortState, k);
    return arrow ? ' ' + arrow : '';
  };
  // 分页：默认每页 100 条；pageSize=0 表示「全部」。Tab 或每页条数变化时回到第 1 页。
  const [pageSize, setPageSize] = useState<50 | 100 | 0>(100);
  const [page, setPage] = useState(1);
  // 工具栏三条件：股票模糊搜索 / 战法单选 / 单日日期
  const [searchKeyword, setSearchKeyword] = useState('');
  const [filterStrategy, setFilterStrategy] = useState('');
  const [filterDate, setFilterDate] = useState('');
  useEffect(() => {
    // 【2026-12-14】排序变化也回第 1 页：保证第 1 页显示全局排序后的前 100 名
    // 【2026-12-24】records 变化（如股票分类筛选切换）也回第 1 页，避免停在第 2 页看到空表
    setPage(1);
  }, [statusFilter, pageSize, searchKeyword, filterStrategy, filterDate, sortState, records]);

  // 【持仓浮盈】一次性提取所有 open + 有买入价的 fullCode，用 usePolling 30s 批量拉现价。
  // 失败保留上次数据（usePolling 自带），拿不到就回退 '—'，绝不在渲染循环里单只请求。
  const holdingCodes = useMemo(() => {
    const set = new Set<string>();
    for (const r of records) {
      if (r.trade.status === 'open' && r.trade.buyPrice != null) set.add(toFullCode(r.code));
    }
    return [...set].sort();
  }, [records]);
  const codesKey = holdingCodes.join(',');
  const quoteResp = usePolling<QuoteResponse>(
    () => marketApi.quotes(holdingCodes),
    30_000,
    [codesKey],
    holdingCodes.length > 0,
  );
  const priceByCode = useMemo(() => {
    const m = new Map<string, number>();
    for (const q of quoteResp.data?.rows ?? []) {
      if (q?.price != null && q.price > 0) m.set(q.fullCode, q.price);
    }
    return m;
  }, [quoteResp.data]);

  const strategyOptions = useMemo(() => {
    const m = new Map<string, string>();
    for (const r of records) {
      if (r.strategyId && r.strategyName) m.set(r.strategyId, r.strategyName);
    }
    return [...m.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [records]);

  const rows = useMemo(() => {
    let r = records;
    // 按视图分类筛选：open 且 buyPrice==null 归「已记录」，「持仓中」严格为已买入未卖出。
    // 「已记录」Tab 额外纳入两类审计占位记录；tradeViewCategory 本身口径不变（G5 零回归）。
    if (statusFilter !== 'all') {
      r = r.filter((x) => {
        if (statusFilter === 'recorded') {
          // no_signal 占位仅展示到 T+1 交易日 17:00；「全部」Tab 不走这里，永久保留。
          if (!isRecordedTabVisible(x)) return false;
          if (isPlaceholderRecord(x)) return true;
        }
        return tradeViewCategory(x) === statusFilter;
      });
    }
    // 工具栏三条件叠加在当前视图（statusFilter 结果）之上；日期按表格首列 actionDate 判定。
    r = r.filter((x) =>
      filterByToolbar(
        [{ code: x.code, name: x.name, strategyId: x.strategyId, date: actionDate(x) }],
        { keyword: searchKeyword, strategyId: filterStrategy, date: filterDate },
      ).length > 0,
    );
    // 若某日已有真实记录（快照事后补跑成功），剔除该日的 snapshot_missing 占位，避免状态矛盾。
    const realDates = new Set(
      records.filter((x) => !isPlaceholderRecord(x)).map((x) => x.date),
    );
    r = r.filter(
      (x) => !(placeholderKind(x) === 'snapshot_missing' && realDates.has(x.date)),
    );
    // 【2026-12-14 修复】先派生展示值再排序：持仓(open + buyDate)的收益率是前端用实时现价算的浮盈、
    // 持有天数是「今天 - buyDate」，底层 trade.returnPct / trade.holdDays 为 null。
    // 派生值与渲染共用同一份（DisplayRow._sortReturnPct / _sortHoldDays），杜绝「显示浮盈、排序读 null」。
    const today = localDay();
    const displayRows: DisplayRow[] = r.map((x) => {
      const isHolding = x.trade.status === 'open' && x.trade.buyDate != null;
      const live = isHolding ? priceByCode.get(toFullCode(x.code)) : undefined;
      return {
        ...x,
        _sortReturnPct: isHolding ? floatingReturnPct(x.trade.buyPrice, live) : null,
        _sortHoldDays: isHolding ? tradingDaysBetween(x.trade.buyDate as string, today) : null,
      };
    });
    // 全表头排序：作用于过滤+派生后、分页切片前的完整数据集；
    // 空值恒沉底、确定性 tie-break 均由纯函数保证（见 trade-table-sort.ts）。
    return sortTradeRecords(displayRows, sortState.key, sortState.order);
  }, [records, statusFilter, sortState, searchKeyword, filterStrategy, filterDate, priceByCode]);

  // 【2026-12-14】全空列自动隐藏：判断基于过滤+派生后的完整 rows（分页前），
  // 翻页不会引起列跳动；强制列（日期/战法/股票/执行规则/状态）恒显示。
  const visibleCols = useMemo(() => getVisibleColumns(rows), [rows]);

  // rows 已是全局排序后的完整集（默认日期降序，最新在第 1 页），此处只做分页切片。
  const pageSlice = useMemo(() => paginate(rows, page, pageSize), [rows, page, pageSize]);
  const pageRows = pageSlice.rows;

  return (
    <div className="panel">
      <div className="panel-head">
        <h2>交易明细</h2>
        <span className="muted">共 {rows.length} 条</span>
      </div>

      <div className="wr-table-toolbar">
        <div className="seg">
          {STATUS_FILTERS.map((s) => (
            <button
              key={s.v}
              className={`seg-btn ${statusFilter === s.v ? 'on' : ''}`}
              onClick={() => setStatusFilter(s.v)}
            >
              {s.l}
            </button>
          ))}
        </div>
        <div className="wr-table-filters">
          <input
            className="wr-filter-input"
            type="search"
            placeholder="搜代码/名称"
            value={searchKeyword}
            onChange={(e) => setSearchKeyword(e.target.value)}
          />
          <select
            className="wr-filter-select"
            value={filterStrategy}
            onChange={(e) => setFilterStrategy(e.target.value)}
          >
            <option value="">全部战法</option>
            {strategyOptions.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>
          <input
            className="wr-filter-input wr-filter-date"
            type="date"
            value={filterDate}
            onChange={(e) => setFilterDate(e.target.value)}
          />
        </div>
        <Pagination
          variant="inline"
          page={pageSlice.page}
          totalPages={pageSlice.totalPages}
          total={pageSlice.total}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
        />
      </div>

      {rows.length === 0 ? (
        <div className="empty">当前筛选无交易明细</div>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                {/* 【2026-12-14】全表头排序：10 列可点击（升序/降序/默认日期降序三态），空值恒沉底；
                    「信号/判定日」「执行规则」「异常标注」「标记」为说明性列，不参与排序 */}
                <th className="wr-th-sort" onClick={() => toggleSort('date')}>
                  日期{sortMark('date')}
                </th>
                <th className="wr-th-sort" onClick={() => toggleSort('strategyName')}>
                  战法{sortMark('strategyName')}
                </th>
                <th className="wr-th-sort" onClick={() => toggleSort('stockCode')}>
                  股票{sortMark('stockCode')}
                </th>
                {visibleCols.signalDate && <th>信号 / 判定日</th>}
                {visibleCols.buyPrice && (
                  <th className="num wr-th-sort" onClick={() => toggleSort('buyPrice')}>
                    买入价{sortMark('buyPrice')}
                  </th>
                )}
                {visibleCols.sellPrice && (
                  <th className="num wr-th-sort" onClick={() => toggleSort('sellPrice')}>
                    卖出价{sortMark('sellPrice')}
                  </th>
                )}
                {visibleCols.triggerPrice && (
                  <th className="num wr-th-sort" onClick={() => toggleSort('triggerPrice')}>
                    触发价{sortMark('triggerPrice')}
                  </th>
                )}
                {visibleCols.holdDays && (
                  <th className="num wr-th-sort" onClick={() => toggleSort('holdDays')}>
                    持有天数{sortMark('holdDays')}
                  </th>
                )}
                {visibleCols.returnPct && (
                  <th className="num wr-th-sort" onClick={() => toggleSort('returnPct')}>
                    收益率{sortMark('returnPct')}
                  </th>
                )}
                {visibleCols.sellReason && (
                  <th className="wr-th-sort" onClick={() => toggleSort('sellReason')}>
                    卖出原因{sortMark('sellReason')}
                  </th>
                )}
                <th>执行规则</th>
                <th className="wr-th-sort" onClick={() => toggleSort('status')}>
                  状态{sortMark('status')}
                </th>
                {visibleCols.anomalies && <th>异常标注</th>}
                {visibleCols.tags && <th>标记</th>}
              </tr>
            </thead>
            <tbody>
              {pageRows.map((r) => {
                const category = tradeViewCategory(r);
                // 【2026-12-14 修复】展示值直接取排序前算好的派生字段，与排序输入严格同源；
                // 持仓 = 浮盈(实时现价)，已平仓 = 底层 returnPct。无现价时浮盈为 null → '—'。
                const isFloating = r.trade.status === 'open' && r.trade.buyDate != null;
                const displayRet = isFloating ? r._sortReturnPct : r.trade.returnPct;
                const anomalies = r.trade.anomalies.map((a) => ANOMALY_LABELS[a]).join('、');
                return (
                  <tr
                    key={r.id}
                    className={onSelect ? 'wr-row-click' : undefined}
                    onClick={onSelect ? () => onSelect(r, buildNavContext('trade-table',
                      rows
                          .map((x) => ({ id: x.id, fullCode: toFullCode(x.code), name: x.name ?? x.code }))
                          .filter((x): x is { id: string; fullCode: string; name: string } => x.fullCode != null),
                      { id: r.id, fullCode: toFullCode(r.code) ?? '', name: r.name ?? r.code }, 'trade-modal')) : undefined}
                    title={onSelect ? '点击查看交易详情' : undefined}
                  >
                    {/* 实际动作发生日（见 actionDate）；悬停 title 始终给出记录日，便于复盘核对选股日 */}
                    <td className="mono" title={`记录日 ${r.date}`}>
                      {actionDate(r)}
                    </td>
                    <td>{r.strategyName}</td>
                    <td>
                      <span className="wr-stock">{r.name}</span>
                      <span className="wr-code">{r.code}</span>
                    </td>
                    {visibleCols.signalDate && (
                      <td
                        className="mono"
                        title={
                          r.trade.status === 'invalid' && !r.trade.invalidDate
                            ? '老数据未落盘判定日，此处显示记录日'
                            : undefined
                        }
                      >
                        {signalDate(r) ?? '—'}
                      </td>
                    )}
                    {visibleCols.buyPrice && (
                      <td className="num mono">
                        {r.trade.buyPrice == null ? '—' : r.trade.buyPrice.toFixed(2)}
                      </td>
                    )}
                    {visibleCols.sellPrice && (
                      <td className="num mono">
                        {r.trade.sellPrice == null ? '—' : r.trade.sellPrice.toFixed(2)}
                      </td>
                    )}
                    {visibleCols.triggerPrice && (
                      <td className="num mono">
                        {(() => {
                          const tp = tradeTriggerPrice(r);
                          return tp == null ? '—' : tp.toFixed(2);
                        })()}
                      </td>
                    )}
                    {/* 【2026-12-14 修复】持仓持有天数用派生值（今天 - buyDate），与排序同源；已平仓读底层 */}
                    {visibleCols.holdDays && (
                      <td className="num mono">
                        {(isFloating ? r._sortHoldDays : r.trade.holdDays) ?? '—'}
                      </td>
                    )}
                    {visibleCols.returnPct && (
                      <td
                        className={`num mono ${
                          displayRet == null ? '' : displayRet >= 0 ? 'ret-pos' : 'ret-neg'
                        }${isFloating ? ' wr-floating' : ''}`}
                        title={isFloating ? '浮动盈亏（基于实时现价，30 秒刷新）' : '最终收益率'}
                      >
                        {displayRet == null
                          ? '—'
                          : `${isFloating && displayRet > 0 ? '+' : ''}${displayRet.toFixed(2)}%`}
                      </td>
                    )}
                    {visibleCols.sellReason && (
                      <td>{placeholderKind(r) ? '—' : SELL_REASON_LABELS[r.trade.sellReason]}</td>
                    )}
                    <td className="wr-rule-note">
                      {(() => {
                        const pk = placeholderKind(r);
                        if (pk) return ANOMALY_LABELS[pk];
                        const invalid = tradeInvalidNote(r);
                        const defer = deferredNote(r);
                        if (invalid) return invalid + defer;
                        if (category === 'recorded') return buyTimingPlanLabel(r.buyTiming, r.entryStyle);
                        return tradeRuleNote(r) + defer;
                      })()}
                    </td>
                    <td>
                      <span className={`wr-status wr-status-${category}`}>
                        {/* 盘中 14:50 未成交为软标记（status 仍 open，晚间日K兜底可翻案），
                            此处单独展示「未成交（待复核）」让状态流转可见；不改 tradeViewCategory 分类口径 */}
                        {placeholderKind(r) === 'no_signal'
                          ? '无信号'
                          : placeholderKind(r) === 'snapshot_missing'
                          ? '快照缺失（当天软件未运行）'
                          : shouldShowIntradayUnfilled(r.trade)
                          ? '未成交（待复核）'
                          : TRADE_VIEW_STATUS_LABELS[category]}
                      </span>
                    </td>
                    {visibleCols.anomalies && <td className="wr-anom">{anomalies || '—'}</td>}
                    {visibleCols.tags && (
                      <td className="wr-tags">
                        {r.trade.monitorBought && <span className="chip">盘中买入</span>}
                        {r.trade.monitorClosed && <span className="chip">盘中平仓</span>}
                        {shouldShowIntradayUnfilled(r.trade) && (
                          <span className="chip warn">盘中未成交·待复核</span>
                        )}
                        {r.trade.entrySource === 'daily_k' && <span className="chip muted">日K兜底补录</span>}
                        {r.trade.excludedFromStats && <span className="chip warn">已排除分母</span>}
                        {r.trade.anomalies.includes('t_plus_1_violation') && (
                          <span className="chip warn">T+1 违规</span>
                        )}
                        {r.trade.anomalies.includes('missing_plan_anomaly') && (
                          <span className="chip warn">计划残缺</span>
                        )}
                        {r.trade.sellReason === 'ambiguous_intraday' && (
                          <span className="chip muted">歧义</span>
                        )}
                        {r.trade.ruleVersion === 'v1-legacy' && (
                          <span className="chip muted">历史规则</span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Pagination
        variant="bottom"
        page={pageSlice.page}
        totalPages={pageSlice.totalPages}
        total={pageSlice.total}
        pageSize={pageSize}
        onPageChange={setPage}
        onPageSizeChange={setPageSize}
      />
    </div>
  );
}
