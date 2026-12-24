import { Component, useMemo, useState } from 'react';
import type { ReactNode, ErrorInfo } from 'react';
import { useWinRateStore } from '../hooks/useWinRateStore';
import { computeWinRateStats, filterWinRateRecords, HOLD_DAYS_BUCKETS } from '../lib/winrate-stats';
import type { WinRateFilter } from '../lib/winrate-stats';
import type { PriceSource } from '../domain/winrate';
import { listEnabledStrategies } from '../domain/winrate-config';
import { isWithinTradingHours } from '../lib/tradingTime';
import { WinRateOverviewCard } from './WinRateOverviewCard';
import { WinRateTradeTable } from './WinRateTradeTable';
import { WinRateTradeDetailModal } from './WinRateTradeDetailModal';
import type { NavContext } from '@/domain/nav-context';
import { currentItem } from '@/domain/nav-context';
import type { TradePlan } from '@/domain/strategy';
import { EquityCurveChart } from './charts/EquityCurveChart';
import { HoldDaysWinRateChart } from './charts/HoldDaysWinRateChart';
import { SellReasonDistributionChart } from './charts/SellReasonDistributionChart';
import { STOCK_BOARD_LABELS, type StockBoard } from '../lib/stock-board';

type TimeRange = '1w' | '1m' | '3m' | '1y' | 'all';
type SrcFilter = 'all' | PriceSource;
type BoardFilter = 'all' | StockBoard;

const TIME_RANGES: { v: TimeRange; l: string; days: number | null }[] = [
  { v: '1w', l: '近1周', days: 7 },
  { v: '1m', l: '近1月', days: 30 },
  { v: '3m', l: '近3月', days: 90 },
  { v: '1y', l: '近1年', days: 365 },
  { v: 'all', l: '全部', days: null },
];

const SRC_OPTIONS: { v: SrcFilter; l: string }[] = [
  { v: 'all', l: '全部' },
  { v: 'intraday_late', l: '盘中尾盘' },
  { v: 'close', l: '收盘' },
];

const BOARD_OPTIONS: { v: BoardFilter; l: string }[] = [
  { v: 'all', l: '全部' },
  { v: 'main', l: STOCK_BOARD_LABELS.main },
  { v: 'star', l: STOCK_BOARD_LABELS.star },
  { v: 'gem', l: STOCK_BOARD_LABELS.gem },
  { v: 'bse', l: STOCK_BOARD_LABELS.bse },
];

function localDateStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function dateMinusDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return localDateStr(d);
}

/** 战法胜率主页面（P3）：筛选区 + 口径说明 + 概览卡 + 排行榜 + 明细表 + P4 占位 + 免责声明 */

// 错误边界（长期保留）：渲染期抛错时显示到页面，避免 React 静默卸载整棵树。
class WinRateErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[WinRateScreen ErrorBoundary] 捕获渲染错误:', error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="wr-screen">
          <div className="panel" style={{ border: '1px solid #dc2626' }}>
            <div className="panel-head">
              <h2 style={{ color: '#dc2626' }}>渲染错误（ErrorBoundary 捕获）</h2>
            </div>
            <pre style={{ whiteSpace: 'pre-wrap', color: '#b91c1c', fontSize: 12 }}>
              {String(this.state.error.stack || this.state.error.message)}
            </pre>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function WinRateScreenInner({
  nav,
  onNavChange,
  onOpenKline,
  onCloseKline,
  onNavigate,
  onBackfillAll,
  onEstimateBackfill,
  backfillInFlight,
}: {
  nav?: NavContext | null;
  onNavChange?: (nav: NavContext | null) => void;
  onOpenKline?: (fullCode: string, name: string, nav?: NavContext | null, overridePlan?: TradePlan | null, overrideStrategyName?: string | null, tradeMarkers?: { buyDate?: string | null; buyPrice?: number | null; sellDate?: string | null; sellPrice?: number | null } | null) => void;
  onCloseKline?: () => void;
  onNavigate?: (delta: number) => void;
  onBackfillAll?: (onProgress?: (date: string, done: number, total: number) => void) => Promise<{ days: number; added: number; settle?: { settled: number } }>;
  onEstimateBackfill?: () => Promise<{ days: number; records: number }>;
  backfillInFlight?: boolean;
}) {
  const { records, storageOk } = useWinRateStore();
  const [backfillProgress, setBackfillProgress] = useState<string | null>(null);
  const [backfillToast, setBackfillToast] = useState<string | null>(null);
  const [backfillConfirm, setBackfillConfirm] = useState<string | null>(null);
  const beginBackfill = async () => {
    if (!onBackfillAll || backfillInFlight) return;
    setBackfillConfirm(null);
    setBackfillProgress('正在准备…');
    const r = await onBackfillAll((date, done, total) => setBackfillProgress(`正在补齐 ${date} · ${done}/${total}`));
    setBackfillProgress(null);
    setBackfillToast(`已补齐 ${r.days} 天 / ${r.added} 条，结算 ${r.settle?.settled ?? 0} 笔`);
    window.setTimeout(() => setBackfillToast(null), 5000);
  };
  const onBackfillClick = async () => {
    if (!onBackfillAll || backfillInFlight) return;
    const est = await (onEstimateBackfill?.() ?? Promise.resolve({ days: 0, records: 0 }));
    setBackfillConfirm(`将补齐 ${est.days} 天 / 约 ${est.records} 条记录，是否继续？`);
  };
  const enabled = useMemo(() => listEnabledStrategies(), []);
  const enabledIds = useMemo(() => enabled.map((c) => c.strategyId), [enabled]);
  const [selected, setSelected] = useState<string[]>(enabledIds);
  const [timeRange, setTimeRange] = useState<TimeRange>('1m');
  // 收益曲线默认只画累计收益前 5，点「显示全部战法」后展示所有产生过交易的战法
  const [showAllStrategies, setShowAllStrategies] = useState(false);
  const [holdBucket, setHoldBucket] = useState<string>('');
  // 默认展示全部来源：收盘快照补拉的记录是 priceSource='close'，
  // 旧默认值 'intraday_late' 会让这些记录在明细表里完全不可见（口径隔离提示见概览卡）。
  const [src, setSrc] = useState<SrcFilter>('all');
  // 股票分类筛选：全部时不限制（含 NONE 空仓占位）；选具体板块时占位自然被过滤
  const [boardFilter, setBoardFilter] = useState<BoardFilter>('all');
  // 弹窗记录从 App 的单一 nav 真源派生；selectedRecord 不再是本地 state。

  const filter: WinRateFilter = useMemo(() => {
    const tr = TIME_RANGES.find((t) => t.v === timeRange)!;
    return {
      strategyIds: selected,
      dateFrom: tr.days != null ? dateMinusDays(tr.days) : undefined,
      holdDaysBucket: holdBucket || undefined,
      priceSource: src,
      excludeAnomaly: true,
      board: boardFilter === 'all' ? undefined : boardFilter,
    };
  }, [selected, timeRange, holdBucket, src, boardFilter]);

  const result = useMemo(() => computeWinRateStats(records, filter), [records, filter]);
  const filteredRecords = useMemo(() => filterWinRateRecords(records, filter), [records, filter]);

  // 反查 Map 基于 filteredRecords（超集）：nav.items 来自表格 rows（子集），必须能查到
  const recordById = useMemo(
    () => new Map(filteredRecords.map((r) => [r.id, r])),
    [filteredRecords],
  );
  const selectedRecord = useMemo(() => {
    if (!nav || nav.source !== 'trade-table') return null;
    const item = currentItem(nav);
    return item ? recordById.get(item.id) ?? null : null;
  }, [nav, recordById]);

  // P0补充#1：统计页提示分钟线消歧修正笔数（其成交价/收益率由分钟线回填，计入分母，与纯日K口径不同）
  const disambiguationCorrections = useMemo(
    () => filteredRecords.filter((r) => r.trade?.minuteResolutionAudit).length,
    [filteredRecords],
  );

  // P4 图表用记录：尊重时间/战法/数据来源筛选，但去掉「持有周期」过滤
  // （分桶分布图自身即按桶拆分，套用该过滤会让分布退化为单桶）。
  const chartRecords = useMemo(
    () =>
      filterWinRateRecords(records, {
        strategyIds: selected,
        dateFrom:
          TIME_RANGES.find((t) => t.v === timeRange)?.days != null
            ? dateMinusDays(TIME_RANGES.find((t) => t.v === timeRange)!.days!)
            : undefined,
        priceSource: src,
        excludeAnomaly: true,
        board: boardFilter === 'all' ? undefined : boardFilter,
      }),
    [records, selected, timeRange, src, boardFilter],
  );

  // 收益曲线严格按 sellDate 与 timeRange 联动：这里只按战法/来源/股票分类过滤，不按记录日过滤，
  // 日期窗口交给 computeEquitySeries 用 sellDate 判定（其余两张图仍用 chartRecords）。
  const equityRecords = useMemo(
    () =>
      filterWinRateRecords(records, {
        strategyIds: selected,
        priceSource: src,
        excludeAnomaly: true,
        board: boardFilter === 'all' ? undefined : boardFilter,
      }),
    [records, selected, src, boardFilter],
  );

  const toggleStrategy = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const hasData = records.length > 0;
  const hasFiltered = filteredRecords.length > 0;
  const openCount = records.filter((r) => r.trade.status === 'open').length;
  // 盘中实时买入引擎：把 open 拆成「待买入 / 持仓中」，让状态流转在 banner 上可见
  const pendingBuyCount = records.filter(
    (r) => r.trade.status === 'open' && r.trade.buyPrice == null,
  ).length;
  const holdingCount = openCount - pendingBuyCount;

  return (
    <div className="wr-screen">
      {/* 盘中实时监控 banner：仅交易时段内显示，提示用户当前有持仓正在被 1 分钟级引擎监控 */}
      {isWithinTradingHours() && (
        <div
          className="wr-monitor-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginBottom: 12,
            padding: '8px 14px',
            borderRadius: 8,
            background: 'linear-gradient(90deg, #fff7ed, #fef3c7)',
            border: '1px solid #fcd34d',
            color: '#92400e',
            fontSize: 13,
            fontWeight: 600,
          }}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: '#f59e0b',
              display: 'inline-block',
            }}
          />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span>
              盘中实时监控中（持仓 {holdingCount} 笔 · 待买入 {pendingBuyCount} 笔）
            </span>
            <span style={{ fontSize: 11, fontWeight: 400, opacity: 0.85 }}>
              9:30 起按战法规则盘中触发买入；14:50 仍未触发的记录交晚间日K兜底复核，绝不漏票。卖出严格 T+1。
            </span>
          </div>
        </div>
      )}
      {/* 顶部筛选区 + 统计口径说明 */}
      <div className="panel wr-filter">
        <div className="panel-head">
          <h2>战法胜率筛选</h2>
          {!storageOk && <span className="chip warn">本地存储不可用</span>}
      <button className="btn" disabled={!!backfillInFlight || !!backfillProgress}
              title={backfillInFlight ? '正在自动补齐' : '补全所有历史快照缺口（每批3天）'}
              onClick={onBackfillClick}>
        {backfillInFlight ? '正在自动补齐' : '补全历史快照'}
      </button>
      {backfillProgress && <span className="muted">{backfillProgress}</span>}
      {backfillToast && <span className="chip">{backfillToast}</span>}
      {backfillConfirm && (
        <span className="chip warn" data-testid="backfill-confirm">
          {backfillConfirm}
          <button className="link" onClick={beginBackfill}>确认</button>
          <button className="link" onClick={() => setBackfillConfirm(null)}>取消</button>
        </span>
      )}
        </div>

        <div className="wr-filters">
          <div className="wr-fgroup wr-src-box">
            <span className="wr-flabel">数据来源（口径隔离，位置显眼）</span>
            <div className="seg">
              {SRC_OPTIONS.map((o) => (
                <button
                  key={o.v}
                  className={`seg-btn ${src === o.v ? 'on' : ''}`}
                  onClick={() => setSrc(o.v)}
                >
                  {o.l}
                </button>
              ))}
            </div>
          </div>

          <div className="wr-fgroup wr-grow">
            <span className="wr-flabel">战法（多选，默认全选）</span>
            <div className="wr-chips">
              {enabled.map((c) => (
                <button
                  key={c.strategyId}
                  className={`wr-chip ${selected.includes(c.strategyId) ? 'on' : ''}`}
                  onClick={() => toggleStrategy(c.strategyId)}
                >
                  {c.strategyName}
                </button>
              ))}
            </div>
          </div>

          <div className="wr-fgroup">
            <span className="wr-flabel">时间范围</span>
            <div className="seg">
              {TIME_RANGES.map((t) => (
                <button
                  key={t.v}
                  className={`seg-btn ${timeRange === t.v ? 'on' : ''}`}
                  onClick={() => setTimeRange(t.v)}
                >
                  {t.l}
                </button>
              ))}
            </div>
          </div>

          <div className="wr-fgroup">
            <span className="wr-flabel">持有周期</span>
            <div className="seg">
              <button
                className={`seg-btn ${holdBucket === '' ? 'on' : ''}`}
                onClick={() => setHoldBucket('')}
              >
                全部
              </button>
              {HOLD_DAYS_BUCKETS.map((b) => (
                <button
                  key={b.label}
                  className={`seg-btn ${holdBucket === b.label ? 'on' : ''}`}
                  onClick={() => setHoldBucket(b.label)}
                >
                  {b.label}
                </button>
              ))}
            </div>
          </div>

          <div className="wr-fgroup">
            <span className="wr-flabel">股票分类</span>
            <div className="seg">
              {BOARD_OPTIONS.map((o) => (
                <button
                  key={o.v}
                  className={`seg-btn ${boardFilter === o.v ? 'on' : ''}`}
                  onClick={() => setBoardFilter(o.v)}
                >
                  {o.l}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="alert warn wr-caliber">
          胜率基于历史模拟交易；intraday_late 为盘中尾盘记录，与 close
          收盘记录不可混算；样本不足10笔标注仅供参考。持有周期为累积上限桶（≤N天），持有天数为空的记录（未平仓/异常）不计入分布并单独计数。
          卖出规则（v2-t1-fix）：A股T+1，买入后首个可交易日才能卖；目标价1/2为触发阈值，实际成交价按T+1可卖日真实开盘/盘中价执行（开盘跳空按开盘价、盘中单边按对应触发价）。日K仅OHLC无法判定盘中高低先后，可卖日双边触及标「日K歧义」并排除分母；歧义比例&gt;20%时该战法卡片标黄，胜率置信度低，建议接入分钟数据。
        </div>
      </div>

      {disambiguationCorrections > 0 && (
        <div className="alert info wr-disambig">
          本页含 <b>{disambiguationCorrections}</b> 笔「分钟线消歧修正」记录：其成交价与收益率由分钟线回填（原在日K口径下因买卖点歧义被排除分母），与纯日K原始结算口径不同。
          明细表「审计」字段可核对消歧前的日K原始值。
        </div>
      )}

      {!hasData ? (
        <div className="empty wr-empty">
          暂无胜率记录。请在交易时段 14:50–15:00 打开应用以触发盘中尾盘记录；收盘记录（close）由后端快照后续回填。
        </div>
      ) : !hasFiltered ? (
        <div className="empty wr-empty">
          {src === 'close'
            ? '当前仅有盘中尾盘记录，收盘快照尚未接入。'
            : src === 'intraday_late'
              ? '当前仅有收盘记录，盘中尾盘记录暂无。'
              : '当前筛选条件下无记录（可能该数据来源暂无数据，或所选时间/战法无命中）。'}
        </div>
      ) : (
        <>
          {/* 概览卡 */}
          <div className="panel">
            <div className="panel-head">
              <h2>战法概览</h2>
              <span className="muted">
                「全部」为混合口径：概览卡主胜率按盘中尾盘 / 收盘拆开并排展示（不池化）；建议切换具体来源看单口径
              </span>
            </div>
            <div className="wr-overview-grid">
              {result.byStrategy.map((s) => (
                <WinRateOverviewCard key={s.strategyId} stats={s} priceSourceFilter={src} />
              ))}
            </div>
          </div>

          {/* 胜率排行榜 */}
          <div className="panel">
            <div className="panel-head">
              <h2>胜率排行榜</h2>
              <span className="muted">按胜率降序（不足样本量标注仅供参考）</span>
            </div>
            <div className="wr-rank">
              {result.ranking.map((r, i) => {
                const bd = result.byStrategy.find((b) => b.strategyId === r.strategyId)?.priceSourceBreakdown;
                return (
                  <div key={r.strategyId} className="wr-rank-row">
                    <div className="wr-rank-main">
                      <span className="wr-rank-no">{i + 1}</span>
                      <span className="wr-rank-name">{r.strategyName}</span>
                      {r.insufficientSample && <span className="chip warn">样本不足</span>}
                    </div>
                    <div className="wr-rank-meta">
                      <span className="wr-rank-win">
                        胜率 {r.winRate == null ? '—' : `${(r.winRate * 100).toFixed(1)}%`}
                      </span>
                      <span>样本 {r.closed}</span>
                      {src === 'all' && bd && (bd.intraday_late || bd.close) && (
                        <span className="wr-rank-split">
                          尾盘{' '}
                          {bd.intraday_late?.winRate == null
                            ? '—'
                            : `${(bd.intraday_late.winRate * 100).toFixed(1)}%`}
                          {' · '}收盘{' '}
                          {bd.close?.winRate == null
                            ? '—'
                            : `${(bd.close.winRate * 100).toFixed(1)}%`}
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 交易明细表 */}
          <WinRateTradeTable records={filteredRecords} onSelect={(_r, nextNav) => onNavChange?.(nextNav)} />

          {/* P4 图表层（全自绘 SVG，按数据来源口径隔离） */}
          <div className="panel">
            <div className="panel-head">
              <h2>收益曲线（累计收益率，多战法对比）</h2>
              <span className="muted">按战法固定配色；「全部」口径下每战法分盘中尾盘/收盘两条线（实线/虚线）</span>
              <button
                type="button"
                className={`wr-chart-toggle ${showAllStrategies ? 'on' : ''}`}
                onClick={() => setShowAllStrategies((v) => !v)}
                title={showAllStrategies ? '恢复仅显示累计收益前 5 的战法' : '显示所有产生过交易记录的战法'}
              >
                {showAllStrategies ? '仅前5' : '显示全部战法'}
              </button>
            </div>
            <EquityCurveChart
              records={equityRecords}
              priceSourceFilter={src}
              timeRange={timeRange}
              showAll={showAllStrategies}
            />
          </div>

          <div className="panel">
            <div className="panel-head">
              <h2>持有周期胜率（累积上限桶）</h2>
              <span className="muted">每桶独立统计胜率与样本；n&lt;10 半透明标样本不足，n=0 不跳过</span>
            </div>
            <HoldDaysWinRateChart records={chartRecords} priceSourceFilter={src} />
          </div>

          <div className="panel">
            <div className="panel-head">
              <h2>卖出原因分布</h2>
              <span className="muted">有效平仓交易按卖出原因统计笔数与占比</span>
            </div>
            <SellReasonDistributionChart records={chartRecords} priceSourceFilter={src} />
          </div>
        </>
      )}

      {/* 页面底部免责声明（固定原文） */}
      <div className="wr-disclaimer">
        本应用仅供学习研究，不构成投资建议，股市有风险，入市需谨慎。胜率统计基于历史模拟，不代表未来收益。
      </div>

      {/* 单笔交易详情（P5b，纯展示，居中弹层） */}
      <WinRateTradeDetailModal
        record={selectedRecord}
        onClose={() => {
          onNavChange?.(null);
          onCloseKline?.();
        }}
        nav={nav}
        onNavigate={(delta: number) => onNavigate?.(delta)}
        onOpenKline={onOpenKline}
      />
    </div>
  );
}

export function WinRateScreen({
  nav,
  onNavChange,
  onOpenKline,
  onCloseKline,
  onNavigate,
  onBackfillAll,
  onEstimateBackfill,
  backfillInFlight,
}: {
  nav?: NavContext | null;
  onNavChange?: (nav: NavContext | null) => void;
  onOpenKline?: (fullCode: string, name: string, nav?: NavContext | null, overridePlan?: TradePlan | null, overrideStrategyName?: string | null, tradeMarkers?: { buyDate?: string | null; buyPrice?: number | null; sellDate?: string | null; sellPrice?: number | null } | null) => void;
  onCloseKline?: () => void;
  onNavigate?: (delta: number) => void;
  onBackfillAll?: (onProgress?: (date: string, done: number, total: number) => void) => Promise<{ days: number; added: number; settle?: { settled: number } }>;
  onEstimateBackfill?: () => Promise<{ days: number; records: number }>;
  backfillInFlight?: boolean;
}) {
  return (
    <WinRateErrorBoundary>
      <WinRateScreenInner
        nav={nav} onNavChange={onNavChange}
        onOpenKline={onOpenKline} onCloseKline={onCloseKline} onNavigate={onNavigate}
        onBackfillAll={onBackfillAll} onEstimateBackfill={onEstimateBackfill} backfillInFlight={backfillInFlight}
      />
    </WinRateErrorBoundary>
  );
}
