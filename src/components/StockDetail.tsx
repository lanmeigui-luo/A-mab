import { useMemo, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { usePolling } from '@/hooks/usePolling';
import { resolveTodayPrevClose, calcPrevChange } from '@/lib/prev-close';

/** 本地日期 YYYY-MM-DD（避免 UTC 偏移吞日期） */
function localDateStr(d = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
import { marketApi, type EvalResponse } from '@/services/market';
import { KlineChart, type SubIndicator } from '@/components/KlineChart';
import { findLatestTradeMarkers, type TradeMarkers } from '@/lib/trade-markers';
import { isIndexCode } from '@/lib/index-code';
import { DeepAnalysis } from '@/components/DeepAnalysis';
import type { Quote, QuoteResponse, MinuteResponse, KlineResponse } from '@/domain/types';
import type { useWatchList } from '@/hooks/useWatchList';
import type { NavContext } from '@/domain/nav-context';
import { canPrev, canNext } from '@/domain/nav-context';
import { changeColor, formatChange, formatPct } from '@/lib/market-colors';
import { DASH, fmtAmount, fmtNum, fmtVolume } from '@/lib/format';
import { calcMA, rangeStats } from '@/lib/indicators';
import { useWinRateStore } from '@/hooks/useWinRateStore';
import { computeWinRateStats, filterWinRateRecords } from '@/lib/winrate-stats';
import { TRADE_VIEW_STATUS_LABELS, tradeViewCategory } from '@/domain/winrate';
import { buildSignalGroups } from '@/lib/plan-overlay';
import { describeBuyRange } from '@/lib/buy-range-label';
import type { TradePlan } from '@/domain/strategy';

// 切股票时清空旧轮询数据；具名常量避免布尔位置歧义（enabled 与 resetOnDepChange 都是 boolean）
const CLEAR_ON_SWITCH = true;

interface Props {
  fullCode: string;
  name: string;
  quote?: Quote;
  resp: QuoteResponse | null;
  /** App 的 useWatchList() 实例；详情页绝不自建第二个 hook 实例 */
  watchList: ReturnType<typeof useWatchList>;
  onToast: (text: string, undo?: () => void) => void;
  nav?: NavContext | null;
  onNavigate?: (delta: number) => void;
  onClose: () => void;
  /** 从交易明细点开时传入的历史计划（当时的买卖计划快照）；普通入口为 null */
  overridePlan?: TradePlan | null;
  /** 历史记录战法名（如「首板打板」）；与 overridePlan 配套 */
  overrideStrategyName?: string | null;
  /** 【2026-12-07】实际买卖点，供 K 线画 B/S 标记；普通入口为 null */
  tradeMarkers?: TradeMarkers | null;
}

type PeriodKey = 'minute' | 'day' | 'week' | 'month' | 'm5' | 'm15' | 'm30' | 'm60';

const PERIODS: { key: PeriodKey; label: string; available: boolean }[] = [
  { key: 'minute', label: '分时', available: true },
  { key: 'day', label: '日K', available: true },
  { key: 'week', label: '周K', available: true },
  { key: 'month', label: '月K', available: true },
  { key: 'm60', label: '60分', available: true },
  { key: 'm30', label: '30分', available: true },
  { key: 'm15', label: '15分', available: true },
  { key: 'm5', label: '5分', available: true },
];

const FQ: { key: 'qfq' | 'hfq' | 'none'; label: string }[] = [
  { key: 'qfq', label: '前复权' },
  { key: 'hfq', label: '后复权' },
  { key: 'none', label: '不复权' },
];

export function StockDetail({ fullCode, name, quote, resp, watchList, onToast, nav, onNavigate, onClose, overridePlan = null, overrideStrategyName = null, tradeMarkers = null }: Props) {
  const [period, setPeriod] = useState<PeriodKey>('minute');
  const [fq, setFq] = useState<'qfq' | 'hfq' | 'none'>('qfq');
  const [showMa, setShowMa] = useState(true);
  const [showBoll, setShowBoll] = useState(false);
  const [sub, setSub] = useState<SubIndicator>('vol');
  // 默认显示 30 根（视图更聚焦）；选项含 30。请求与均线计算见下方 fetchCount / precomputedMa。
  const [count, setCount] = useState(30);
  const [deepOpen, setDeepOpen] = useState(false);
  // 战法线显隐：上移到详情页持有，默认 false、不持久化；切股票不重置
  const [showPlan, setShowPlan] = useState(false);

  // 右边缘侧栏宽度（可拖拽左缘伸缩）
  const [width, setWidth] = useState(460);
  const startResize = (e: ReactMouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: MouseEvent) => {
      const nw = Math.min(920, Math.max(340, startW + (startX - ev.clientX)));
      setWidth(nw);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      document.body.style.userSelect = '';
    };
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // 单股评估：命中战法 + 评分 + 买卖计划（与选股结果同一套规则）
  const ev = usePolling<EvalResponse>(() => marketApi.eval(fullCode), 60000, [fullCode], true, CLEAR_ON_SWITCH);
  const tradePlan = ev.data?.tradePlan ?? null;
  const signals = ev.data?.strategies ?? [];
  // 可画线计划：历史记录优先（从交易明细进来），否则用实时评估的 plan
  const planAvailable = overridePlan ?? tradePlan;
  // 战法信号区两组内容：历史记录战法（若有）+ 实时评估战法（若有），可并存
  const signalGroups = buildSignalGroups(overridePlan, overrideStrategyName, tradePlan);

  const isIntraday = period === 'minute';
  const isMinute = period.startsWith('m') && period !== 'month';

  // 【prevClose 防污染】详情页自己拉实时行情，不依赖父组件自选股轮询的旧快照。
  // 父组件传入的 quote 仅作首帧占位，实时值到达后立刻覆盖。
  const liveQuoteResp = usePolling<QuoteResponse>(
    () => marketApi.quotes([fullCode]),
    5000,
    [fullCode],
    true,
    CLEAR_ON_SWITCH,
  );
  const liveQuote = liveQuoteResp.data?.rows?.[0] ?? quote;
  // 昨收基准兜底：日K倒数第二根（不复权），比 quote.prevClose 更可靠；只拉 3 根，开销可忽略。
  const baseKline = usePolling<KlineResponse>(
    () => marketApi.kline(fullCode, 'day', 'none', 3),
    60000,
    [fullCode],
    true,
    CLEAR_ON_SWITCH,
  );
  const klineRows = baseKline.data?.rows ?? [];
  // 当日昨收统一由纯函数判定：接口优先，日K兜底须过日期新鲜度 + 极端偏离双校验。
  // 不再按数组位置取 length-2 —— 盘中日K不含当天，位置取会退到前天（600814 事故根因）。
  const effectivePrevClose = resolveTodayPrevClose({
    quotePrevClose: liveQuote?.prevClose,
    klineRows,
    today: localDateStr(),
    price: liveQuote?.price ?? null,
  });
  const effectiveChange = calcPrevChange(liveQuote?.price ?? null, effectivePrevClose);

  // 分时（腾讯当日分钟序列）：仅在分时周期激活轮询，避免空轮询
  const minute = usePolling<MinuteResponse>(
    () => marketApi.minute(fullCode),
    15000,
    [fullCode],
    isIntraday,
    CLEAR_ON_SWITCH,
  );

  // MA30 需要至少 30 根 K 才有第一个值：若只请求 30 根，MA30 曲线几乎全空。
  // 因此选择 30 时实际请求 60 根（其余档位按原值），用完整数据算好均线后再截取最后 count 个点。
  const fetchCount = count <= 30 ? 60 : count;

  const kline = usePolling<KlineResponse>(
    () =>
      isMinute
        ? marketApi.klineMin(fullCode.slice(2), period.slice(1), fq, 320)
        : marketApi.kline(fullCode, period, fq, fetchCount),
    isMinute ? 60000 : 30000,
    [fullCode, period, fq, count],
    !isIntraday,
    CLEAR_ON_SWITCH,
  );

  const klineDataRows = kline.data?.rows;
  /** 图表只渲染最后 count 根，视野聚焦 */
  const visibleRows = useMemo(() => (klineDataRows ?? []).slice(-count), [klineDataRows, count]);
  /** 均线基于完整取数计算，再截最后 count 个点；避免 MA30 因样本不足而画不出来 */
  const precomputedMa = useMemo(() => {
    if (!klineDataRows?.length) return null;
    const full = calcMA(klineDataRows);
    const tail = (a: (number | null)[]) => a.slice(-count);
    return {
      ma5: tail(full.ma5),
      ma10: tail(full.ma10),
      ma20: tail(full.ma20),
      ma30: tail(full.ma30),
      ma60: tail(full.ma60),
    };
  }, [klineDataRows, count]);

  // 当前周期实际使用的取数通道（分时→minute，其余→kline）
  const active = isIntraday ? minute : kline;

  const contextText = useMemo(() => {
    const lines = [
      `标的：${quote?.name ?? name}（${fullCode}）`,
      `行情快照：现价 ${quote?.price ?? DASH}，涨跌幅 ${
        quote?.changePct != null ? quote.changePct.toFixed(2) + '%' : DASH
      }，换手率 ${quote?.turnoverRate != null ? quote.turnoverRate.toFixed(2) + '%' : DASH}`,
      `成交：成交量 ${fmtVolume(quote?.volume ?? null)}，成交额 ${fmtAmount(quote?.amountWan ?? null)}`,
      `振幅 ${quote?.amplitude != null ? quote.amplitude + '%' : DASH} · PE ${
        quote?.pe != null ? quote.pe.toFixed(2) : DASH
      }`,
      `涨停价 ${quote?.limitUpPrice ?? DASH}（现价等于涨停价即为涨停状态）`,
      '量比：数据缺失（当前通道不提供，不得推测）',
      '主力净流入：数据缺失（本页未接入资金流排名，不得推测）',
    ];

    if (isIntraday) {
      const rows = minute.data?.rows ?? [];
      const last = rows[rows.length - 1];
      const prevClose = effectivePrevClose;
      lines.push(
        `分时（腾讯当日分钟序列，数据源 ${minute.data?.sourceLabel ?? DASH}）：共 ${rows.length} 个分钟点`,
      );
      if (last) {
        const pct =
          prevClose != null && prevClose !== 0
            ? ((last.price - prevClose) / prevClose) * 100
            : null;
        lines.push(
          `当前价 ${fmtNum(last.price)}，均价 ${fmtNum(last.avg)}，相对昨收 ${
            pct != null ? pct.toFixed(2) + '%' : DASH
          }`,
          `累计成交 ${fmtVolume(last.cumVolume)}，累计成交额 ${fmtAmount(last.cumAmount / 10000)}`,
        );
      }
    } else {
      const rows = klineDataRows ?? [];
      // 均线用完整取数算（保证 MA30 有值），区间统计对应用户实际看到的可见窗口
      const ma = rows.length ? calcMA(rows) : null;
      const stats = visibleRows.length ? rangeStats(visibleRows) : null;
      const last = rows[rows.length - 1];
      if (last && ma) {
        const i = rows.length - 1;
        lines.push(
          `K线（${period}，${
            isMinute ? 'AkShare 东财分钟线' : fq
          }）：最新 ${last.date} 开${last.open} 高${last.high} 低${last.low} 收${last.close} 量${last.volume}`,
          `均线：MA5 ${fmtNum(ma.ma5[i])} / MA10 ${fmtNum(ma.ma10[i])} / MA20 ${fmtNum(ma.ma20[i])} / MA30 ${fmtNum(ma.ma30[i])} / MA60 ${fmtNum(ma.ma60[i])}`,
        );
      }
      if (stats) {
        lines.push(
          `区间统计：${stats.days} 根，最高 ${stats.high}，最低 ${stats.low}`,
        );
      }
    }

    lines.push('事件与公告：数据缺失（本页未接入公告通道，不得推测）');
    return lines.join('\n');
  }, [quote, name, fullCode, minute.data, kline.data, period, fq, isIntraday, isMinute, visibleRows]);

  const color = changeColor(effectiveChange?.changePct ?? null);

  // P5a：个股联动 —— 复用 store + computeWinRateStats / filterWinRateRecords，按 6 位 code 过滤
  const wr = useWinRateStore();
  const stockCode = fullCode.slice(2);
  const stockRecords = useMemo(
    () => filterWinRateRecords(wr.records, { code: stockCode, excludeAnomaly: true }),
    [wr.records, stockCode],
  );
  // 【2026-12-08 标记选取】优先级：外部传参 > 全局匹配。
  // 外部传参来自交易详情弹窗点开的那【一笔确切记录】（含精确 buyTime/sellTime），是最权威口径；
  // 全局匹配仅在没有外部传参时兜底（自选股/大盘等普通入口、或翻页时被 App 清空后的导航）。
  // 2026-12-08 事故：曾把全局匹配设为优先，导致多记录股票挑错记录（tooltip 显示卖出价配买入文案）。
  const autoTradeMarkers = useMemo(
    // 【2026-12-28】指数不画个股 B/S 买卖标记，也不纳入 K 线纵轴
    () => isIndexCode(fullCode) ? null : findLatestTradeMarkers(wr.records, fullCode),
    [wr.records, fullCode],
  );
  const effectiveTradeMarkers = tradeMarkers ?? autoTradeMarkers;
  const stockStats = useMemo(
    () => computeWinRateStats(wr.records, { code: stockCode, excludeAnomaly: true }),
    [wr.records, stockCode],
  );
  const stockLatest = useMemo(() => {
    if (stockRecords.length === 0) return null;
    const sorted = [...stockRecords].sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      const ra = a.recordedAt ?? '';
      const rb = b.recordedAt ?? '';
      return ra < rb ? 1 : -1;
    });
    return sorted[0];
  }, [stockRecords]);
  const stockWinRate = useMemo(() => {
    let closed = 0;
    let wins = 0;
    for (const s of stockStats.byStrategy) {
      closed += s.closed;
      wins += s.wins;
    }
    return closed > 0 ? { rate: wins / closed, closed } : null;
  }, [stockStats]);

  // 【自选状态】单一数据源：App 传入的 watchList，详情页不存副本
  const watched = watchList.fullCodes.includes(fullCode);
  const watchIndex = watchList.items.findIndex((i) => i.fullCode === fullCode);
  // 四档宽度降级：用面板宽度 state，优先级 涨跌幅 > 名称 > 代码 > 涨跌额
  const headClass = width >= 560 ? 'dh-w0' : width >= 440 ? 'dh-w1' : width >= 380 ? 'dh-w2' : 'dh-w3';
  const onToggleWatch = () => {
    const code = fullCode.slice(2);
    if (!watchList.storageOk) { onToast('本地存储不可用，未保存'); return; }
    if (watched) {
      const item = watchList.items[watchIndex];
      watchList.remove(code);
      onToast('已移出自选 · 撤销', item ? () => watchList.restoreAt(item, watchIndex) : undefined);
    } else {
      // 【2026-12-02】加入自选时即时记录当前报价为基准价（无报价则留空交后台补全）
      const r = watchList.add(code, liveQuote?.name ?? name, liveQuote?.price ?? null);
      if (!r.ok) { onToast(r.reason ?? '加入失败'); return; }
      onToast('已加入自选');
    }
  };

  return (
    <>
    <aside className="detail-panel" style={{ width }}>
      <div className="detail-resize" onMouseDown={startResize} title="拖拽调整宽度" />
      <header className={`drawer-head ${headClass}`}>
        <h2 title={liveQuote?.name ?? name}>{liveQuote?.name ?? name}</h2>
        <span className="mono muted dh-code">{fullCode}</span>
        <span className="price" style={{ color }}>
          {fmtNum(liveQuote?.price ?? null)}
        </span>
        <span className="pct" style={{ color }} title={effectivePrevClose == null ? '无基准价' : undefined}>
          {effectiveChange ? formatPct(effectiveChange.changePct) + '%' : (liveQuote ? '无基准价' : DASH)}
        </span>
        <span className="pct dh-change" style={{ color }}>
          {effectiveChange ? formatChange(effectiveChange.change) : DASH}
        </span>
        <span className="spacer" />
        <button
          className={`watch-btn ${watched ? 'on' : ''}`}
          onClick={onToggleWatch}
          title={watched ? '取消自选' : '加入自选'}
          aria-label={watched ? `取消自选 ${fullCode}` : `加入自选 ${fullCode}`}
        >
          <span className="watch-star" aria-hidden="true">{watched ? '★' : '☆'}</span>
          <span className="watch-label">{watched ? '已自选' : '加自选'}</span>
        </button>
        <button className="btn" onClick={onClose}>
          收起
        </button>
        </header>

        <div className={`toolbar ${headClass}`}>
          <div className="seg">
            {PERIODS.map((p) => (
              <button
                key={p.key}
                className={`seg-btn ${period === p.key ? 'on' : ''} ${p.available ? '' : 'disabled'}`}
                title={p.available ? '' : '分钟线通道暂不可用（阶段 4 接入）'}
                onClick={() => p.available && setPeriod(p.key)}
                disabled={!p.available}
              >
                {p.label}
              </button>
            ))}
          </div>

          {!isIntraday && (
            <div className="seg">
              {FQ.map((f) => (
                <button
                  key={f.key}
                  className={`seg-btn ${fq === f.key ? 'on' : ''}`}
                  onClick={() => setFq(f.key)}
                >
                  {f.label}
                </button>
              ))}
            </div>
          )}

          {!isIntraday && (
            <label className="check">
              <input type="checkbox" checked={showMa} onChange={(e) => setShowMa(e.target.checked)} />
              MA
            </label>
          )}
          {!isIntraday && (
            <label className="check">
              <input type="checkbox" checked={showBoll} onChange={(e) => setShowBoll(e.target.checked)} />
              BOLL
            </label>
          )}

          {/* 副图指标切换（需求 7.2 P1，分时模式不显示） */}
          {!isIntraday && (
            <div className="seg">
              {([
                { key: 'vol', label: '成交量' },
                { key: 'macd', label: 'MACD' },
                { key: 'kdj', label: 'KDJ' },
                { key: 'rsi', label: 'RSI' },
              ] as { key: SubIndicator; label: string }[]).map((s) => (
                <button
                  key={s.key}
                  className={`seg-btn ${sub === s.key ? 'on' : ''}`}
                  onClick={() => setSub(s.key)}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}

          {!isIntraday && (
            <div className="seg">
              {[30, 60, 120, 250].map((c) => (
                <button key={c} className={`seg-btn ${count === c ? 'on' : ''}`} onClick={() => setCount(c)}>
                  {c}
                </button>
              ))}
            </div>
          )}

          <span className="spacer" />
          <span className="src-tag ok">{active.data?.sourceLabel ?? '加载中'}</span>
          {active.data?.elapsedMs != null && <span className="muted">{active.data.elapsedMs} ms</span>}
          <button className="btn primary" onClick={() => setDeepOpen(true)}>
            深度分析
          </button>
          <button
            className={"btn plan-toggle" + (showPlan ? ' on' : '')}
            disabled={!planAvailable}
            title={!planAvailable ? '当前无可用战法计划' : (showPlan ? '关闭战法线' : '显示战法线')}
            aria-pressed={showPlan}
            onClick={() => { if (planAvailable) setShowPlan((v) => !v); }}
          >
            战法线<span className="plan-toggle-state">{showPlan ? '：开' : '：关'}</span>
          </button>
        </div>

        {active.error ? (
          <div className="alert error">
            {isIntraday ? '分时' : 'K 线'}获取失败：{active.error}（已保留上一次数据）
          </div>
        ) : null}

        {active.loading && !active.data ? (
          <div className="empty">加载中…</div>
        ) : active.data && active.data.rows.length === 0 ? (
          <div className="empty">{isIntraday ? '今日暂无分时数据' : '暂无该周期 K 线数据'}</div>
        ) : (
          <KlineChart
            rows={isIntraday ? [] : visibleRows}
            precomputedMa={isIntraday ? null : precomputedMa}
            intraday={isIntraday ? (minute.data?.rows ?? []) : null}
            intradayDate={isIntraday ? (minute.data?.date ?? null) : null}
          headerPrice={liveQuote?.price ?? null}
          headerChangePct={effectiveChange?.changePct ?? null}
            prevClose={effectivePrevClose}
            showMa={showMa}
            showBoll={showBoll}
            sub={sub}
            plan={tradePlan}
            overridePlan={overridePlan}
            showPlan={showPlan}
            signals={signals}
            tradeMarkers={effectiveTradeMarkers}
          />
        )}

        {/* —— 战法信号区（需求 7.1）—— */}
        <section className="detail-section">
          <div className="ds-head">
            战法信号
            {ev.data?.contextAvailable && (
              <span className="muted">
                {' '}· 上下文：资金{ev.data.contextAvailable.fund ? '✓' : '✕'} 板块
                {ev.data.contextAvailable.board ? '✓' : '✕'} 涨停池
                {ev.data.contextAvailable.limitPool ? '✓' : '✕'}
              </span>
            )}
            {ev.data?.elapsedMs != null && <span className="muted"> · {ev.data.elapsedMs} ms</span>}
          </div>
          {ev.error && <div className="alert error">战法评估失败：{ev.error}</div>}

          {/* 第一部分：历史记录战法（从交易明细点开时）——明确写出「记录战法：xxx」+ 当时的买卖计划 */}
          {signalGroups.filter((g) => g.kind === 'recorded').map((g) => (
            <div key="recorded" className="cond-box recorded-signal-box">
              <div className="cond-group">
                <strong>{g.label}</strong>
                {g.plan && (
                  <div className="recorded-plan-summary">
                    <div>
                      <span>买入区间</span>
                      <strong>{describeBuyRange(g.plan).text}</strong>
                    </div>
                    <div>
                      <span>止损价</span>
                      <strong>{g.plan.stop != null ? fmtNum(g.plan.stop) : DASH}</strong>
                    </div>
                    <div>
                      <span>目标1</span>
                      <strong>{g.plan.target1 != null ? fmtNum(g.plan.target1) : DASH}</strong>
                    </div>
                    <div>
                      <span>目标2</span>
                      <strong>{g.plan.target2 != null ? fmtNum(g.plan.target2) : DASH}</strong>
                    </div>
                  </div>
                )}
                <div className="muted" style={{ marginTop: 6 }}>
                  以上为该笔交易记录当时的买卖计划快照，非当前实时评估。
                </div>
              </div>
            </div>
          ))}

          {/* 第二部分：实时评估战法（原有 /api/eval 命中列表），与历史记录并存 */}
          <div className="live-signal-head muted" style={{ marginTop: 8 }}>
            {signalGroups.some((g) => g.kind === 'recorded') ? '实时命中战法' : ''}
          </div>
          {!ev.error && signals.length === 0 && (
            <div className="empty">
              {ev.data?.ok === false
                ? (ev.data.reason ?? '无法评估')
                : '当前未命中任何战法'}
            </div>
          )}
          {signals.length > 0 && (
            <div className="cond-box">
              {signals.map((s) => (
                <div key={s.id} className="cond-group">
                  <strong>
                    {s.name}
                    <span className="muted"> · 条件命中 {(s.hitRatio * 100).toFixed(0)}%</span>
                  </strong>
                  <ul>
                    {s.conds.map((c) => (
                      <li key={c.key} className={c.pass ? 'pass' : 'fail'}>
                        {c.pass ? '✓' : c.na ? '–' : '✕'} {c.key}：{c.detail}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* —— 买卖计划区（需求 7.3）—— */}
        <section className="detail-section">
          <div className="ds-head">
            买卖计划
            {tradePlan && (
              <span className="muted">
                {' '}· 依据「{tradePlan.strategyName}」 · 建议仓位 {tradePlan.suggestPositionPct}% · 持有{' '}
                {tradePlan.holding}
              </span>
            )}
          </div>
          {!tradePlan ? (
            <div className="empty">无可用战法依据，不给出买卖价</div>
          ) : (
            <div className="plan-box">
              <div className="plan-grid">
                <div>
                  <span>买入区间</span>
                  <strong>{describeBuyRange(tradePlan).text}</strong>
                  <em>{tradePlan.buyBasis}</em>
                </div>
                <div>
                  <span>加仓价</span>
                  <strong>{tradePlan.addPrice != null ? fmtNum(tradePlan.addPrice) : DASH}</strong>
                  <em>{tradePlan.addBasis}</em>
                </div>
                <div>
                  <span>止损价</span>
                  <strong>
                    {tradePlan.stop != null ? fmtNum(tradePlan.stop) : DASH}
                    {tradePlan.stopLossPct != null ? `（${tradePlan.stopLossPct}%）` : ''}
                  </strong>
                  <em>{tradePlan.stopBasis}</em>
                </div>
                <div>
                  <span>目标1</span>
                  <strong>
                    {tradePlan.target1 != null ? fmtNum(tradePlan.target1) : DASH}
                    {tradePlan.target1GainPct != null ? `（+${tradePlan.target1GainPct}%）` : ''}
                  </strong>
                  <em>{tradePlan.target1Basis}</em>
                </div>
                <div>
                  <span>目标2</span>
                  <strong>
                    {tradePlan.target2 != null ? fmtNum(tradePlan.target2) : DASH}
                    {tradePlan.target2GainPct != null ? `（+${tradePlan.target2GainPct}%）` : ''}
                  </strong>
                  <em>{tradePlan.target2Basis}</em>
                </div>
                <div>
                  <span>盈亏比</span>
                  <strong>
                    {tradePlan.profitLossRatio != null ? tradePlan.profitLossRatio.toFixed(2) : DASH}
                  </strong>
                  <em>{tradePlan.note}</em>
                </div>
              </div>
              {tradePlan.missing.length > 0 && (
                <div className="muted">
                  输入缺失：{tradePlan.missing.join('、')}（对应项不可算，未用固定值硬凑）
                </div>
              )}
              {/* 隔夜持股法专有：次日强制卖出窗口与开盘情形处置（需求 4.2 / 6.3） */}
              {tradePlan.sellWindow && (
                <div className="sell-box">
                  <div className="plan-head">次日卖出计划 · {tradePlan.sellWindow}</div>
                  {!!tradePlan.sellRules?.length && (
                    <ul className="sell-rules">
                      {tradePlan.sellRules.map((r) => (
                        <li key={r.case}>
                          <span className="sr-case">{r.case}</span>
                          <span className="sr-action">{r.action}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {tradePlan.overnightRisk && (
                    <div className="sell-risk">风险提示：{tradePlan.overnightRisk}</div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        <div className="detail-metrics">
          <div className="metric">
            <div className="metric-label">换手率</div>
            <div className="metric-value">{quote?.turnoverRate != null ? quote.turnoverRate + '%' : DASH}</div>
          </div>
          <div className="metric">
            <div className="metric-label">成交量</div>
            <div className="metric-value">{fmtVolume(quote?.volume ?? null)}</div>
          </div>
          <div className="metric">
            <div className="metric-label">成交额</div>
            <div className="metric-value">{fmtAmount(quote?.amountWan ?? null)}</div>
          </div>
          <div className="metric">
            <div className="metric-label">振幅</div>
            <div className="metric-value">{quote?.amplitude != null ? quote.amplitude + '%' : DASH}</div>
          </div>
          <div className="metric">
            <div className="metric-label">涨停价</div>
            <div className="metric-value">{fmtNum(quote?.limitUpPrice ?? null)}</div>
          </div>
          <div className="metric">
            <div className="metric-label">量比</div>
            <div className="metric-value muted">{DASH}</div>
            <div className="metric-note">通道不提供，非模拟值</div>
          </div>
        </div>

        {/* —— 该股战法胜率记录（P5a 跨页面联动，纯数据展示，不涉及单笔详情弹窗）—— */}
        <section className="detail-section">
          <div className="ds-head">该股战法胜率记录</div>
          {stockRecords.length === 0 ? (
            <div className="empty">该股暂无战法胜率记录</div>
          ) : (
            <>
              <div className="plan-head">
                {stockWinRate ? (
                  <>
                    该股历史胜率：<strong>{(stockWinRate.rate * 100).toFixed(0)}%</strong>（共{' '}
                    {stockWinRate.closed} 次平仓）
                  </>
                ) : (
                  <>该股历史胜率：暂无平仓记录（共 {stockRecords.length} 次记录）</>
                )}
              </div>
              {stockLatest && (
                <div className="muted" style={{ marginTop: 6 }}>
                  最近一次：{stockLatest.strategyName} · {stockLatest.date} ·{' '}
                  {stockLatest.trade.status === 'closed' && stockLatest.trade.returnPct != null
                    ? `${stockLatest.trade.returnPct > 0 ? '+' : ''}${stockLatest.trade.returnPct}%`
                    : TRADE_VIEW_STATUS_LABELS[tradeViewCategory(stockLatest)]}
                </div>
              )}
            </>
          )}
        </section>

        <div className="notes">
          <div>数据来源：{resp?.sourceLabel ?? active.data?.sourceLabel ?? DASH}</div>
          {isIntraday && (
            <div className="warn-text">
              分时走腾讯当日分钟序列，仅含<b>当日</b>数据；盘后或休市时段可能返回空，属正常现象，不会用模拟数据填补。
            </div>
          )}
          {isMinute && (
            <div className="warn-text">
              分钟线走 AkShare（东财）通道，该通道在本机<b>间歇性可达</b>（已内置 6 次代理/直连交替重试）。
              若下方显示获取失败，请稍后重试或切回日K；不会用模拟数据填补。
            </div>
          )}
          {active.data?.notes?.map((n) => <div key={n}>{n}</div>)}
        </div>

      {deepOpen && (
        <DeepAnalysis
          kind="stock"
          title={`${quote?.name ?? name} ${fullCode}`}
          contextText={contextText}
          onClose={() => setDeepOpen(false)}
        />
      )}
    </aside>
    {nav && nav.owner === 'self' && (
      <div className="panel-nav-layer" style={{ right: width + 12 }}>
        <button className="panel-nav panel-prev" onClick={() => onNavigate?.(-1)}
                disabled={!canPrev(nav)} title="上一只" aria-label="上一只">◀</button>
        <button className="panel-nav panel-next" onClick={() => onNavigate?.(1)}
                disabled={!canNext(nav)} title="下一只" aria-label="下一只">▶</button>
      </div>
    )}
    </>
  );
}
