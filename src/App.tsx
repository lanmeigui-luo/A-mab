import { useEffect, useState } from 'react';
import { SourceStatusBar } from '@/components/SourceStatusBar';
import { MarketOverview } from '@/components/MarketOverview';
import { WatchList } from '@/components/WatchList';
import { StockDetail } from '@/components/StockDetail';
import type { NavContext } from '@/domain/nav-context';
import { stepNav, currentItem } from '@/domain/nav-context';
import type { TradePlan } from '@/domain/strategy';
import { StrategyScreen } from '@/components/StrategyScreen';
import { BoardPage } from '@/components/BoardPage';
import { CapabilityMatrix } from '@/components/CapabilityMatrix';
import { DataBackup } from '@/components/DataBackup';
import { ModelSettings } from '@/components/ModelSettings';
import { WinRateScreen } from '@/components/WinRateScreen';
import { usePolling } from '@/hooks/usePolling';
import { useWatchList } from '@/hooks/useWatchList';
import { useStrategyParams } from '@/hooks/useStrategyParams';
import { useColorBlind } from '@/hooks/useColorBlind';
import { useWinRateRecorder } from '@/hooks/useWinRateRecorder';
import { useIntradayMonitor } from '@/hooks/useIntradayMonitor';
import { useShrinkAlert, dismissShrinkAlert, useWriteFailure } from '@/hooks/useWinRateStore';
import { marketApi } from '@/services/market';
import { INDEX_DEFS } from '@/domain/types';
import type { BoardType } from '@/domain/board';
import type { ScreenResponse, StrategyDef } from '@/domain/strategy';
import type { TradeMarkers } from '@/lib/trade-markers';
import { describeWriteFailure } from '@/lib/winrate-storage';

const INDEX_CODES = INDEX_DEFS.map((d) => d.code);

type TabKey = 'watch' | 'strategy' | 'board' | 'capability' | 'winrate';

export default function App() {
  const [tab, setTab] = useState<TabKey>('watch');
  // 不可逆数据缩减告警（>10%）：红横幅消费 store 的模块级状态
  const shrinkAlert = useShrinkAlert();
  // 写入失败告警（配额超限等）：内存已更新但磁盘未落，刷新会丢失 → 顶部强告警
  const writeFailure = useWriteFailure();

  const health = usePolling(() => marketApi.health(), 30000);
  // 手动重连：按需求 1.5 重试 3 次、间隔 2 秒，失败后保留上次数据并标注
  const [reconnecting, setReconnecting] = useState(false);
  const [retryNote, setRetryNote] = useState<string | null>(null);
  // 详情页加自选的轻量 toast（3 秒自动消失，可带撤销回调）
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null);
  const showToast = (text: string, undo?: () => void) => {
    setToast({ text, undo });
    window.setTimeout(() => setToast((t) => (t?.text === text ? null : t)), 3000);
  };
  const reconnect = async () => {
    setReconnecting(true);
    setRetryNote(null);
    let lastErr = '';
    for (let i = 1; i <= 3; i++) {
      try {
        const h = await marketApi.health();
        if (h?.ok) {
          setRetryNote(`第 ${i} 次重连成功`);
          setReconnecting(false);
          return;
        }
        lastErr = '通道仍不可用';
      } catch (e) {
        lastErr = String((e as Error).message || e);
      }
      if (i < 3) await new Promise((r) => setTimeout(r, 2000));
    }
    setRetryNote(`重试 3 次仍失败（${lastErr}）· 已保留上次数据，数据可能已过期`);
    setReconnecting(false);
  };

  const quotes = usePolling(() => marketApi.quotes(INDEX_CODES), 5000);
  const stats = usePolling(() => marketApi.marketStats(), 10000);
  const sentiment = usePolling(() => marketApi.sentiment(), 30000);
  const turnover = usePolling(() => marketApi.turnover(), 10000);

  const wl = useWatchList();
  const sp = useStrategyParams();
  const cb = useColorBlind();

  // P2b 修复：应用打开即跑一次每日周期（记录/结算）。
  // 此前该调用点从未落地，导致 winrate Tab 始终 recordsLength=0。
  const recorder = useWinRateRecorder();
  // P2c：盘中 1 分钟级实时监控（前端常驻，全局生效，任意页面都跑）
  useIntradayMonitor();
  useEffect(() => {
    recorder.runDailyCycle().catch(() => undefined);
  }, [recorder.runDailyCycle]);

  // 【翻页单一真源】nav 独立持有，不再嵌在 detail 内。
  // detail 只描述「K 线面板当前显示哪只」；弹窗是否打开由 WinRateScreen 从 nav 派生。
  // 这样 K 线未打开（detail=null）时，弹窗翻页仍能推进 nav。
  const [nav, setNav] = useState<NavContext | null>(null);
  const [detail, setDetail] = useState<{
    fullCode: string;
    name: string;
    /** 从交易明细点开时的历史计划/战法名；自选股等普通入口为 null */
    overridePlan?: TradePlan | null;
    overrideStrategyName?: string | null;
    /** 【2026-12-07】实际买卖点，供 K 线画 B/S 标记；普通入口为 null */
    tradeMarkers?: TradeMarkers | null;
  } | null>(null);
  const navigate = (delta: number) => {
    setNav((prev) => {
      if (!prev) return prev;
      const next = stepNav(prev, delta);
      if (!next) return prev;
      const item = currentItem(next);
      // K 线面板开着时同步切到同一条；未开时只推进 nav，弹窗由派生自动跟随。
      // 翻页时清空历史计划：nav item 不带 plan，继续沿用上一条的 override 会显示错误记录战法。
      if (item) setDetail((d) => (d ? { fullCode: item.fullCode, name: item.name, overridePlan: null, overrideStrategyName: null, tradeMarkers: null } : d));
      return next;
    });
  };
  // 各入口打开详情：同时设置 nav 与 detail（nav 可为 null，如大盘指数/战法）
  // 后两个参数仅「交易明细 → 打开个股K线」入口传入，用于叠加历史记录战法。
  const openDetail = (
    fullCode: string,
    name: string,
    nextNav?: NavContext | null,
    overridePlan?: TradePlan | null,
    overrideStrategyName?: string | null,
    tradeMarkers?: TradeMarkers | null,
  ) => {
    setNav(nextNav ?? null);
    setDetail({
      fullCode, name,
      overridePlan: overridePlan ?? null,
      overrideStrategyName: overrideStrategyName ?? null,
      tradeMarkers: tradeMarkers ?? null,
    });
  };

  const watchQuotes = usePolling(
    () => (wl.fullCodes.length ? marketApi.quotes(wl.fullCodes) : Promise.resolve(null)),
    3000,
    [wl.fullCodes.join(',')],
  );

  // 战法：定义只拉一次；选股结果手动触发
  const [strategies, setStrategies] = useState<StrategyDef[]>([]);
  const [selected, setSelected] = useState<string[]>(['ultra-short', 'trend-break']);
  const [poolSize, setPoolSize] = useState(100);
  const [screen, setScreen] = useState<ScreenResponse | null>(null);
  const [screenErr, setScreenErr] = useState<string | null>(null);
  const [screening, setScreening] = useState(false);
  // 全市场深度扫描（scan=full）：默认关闭，保持原有 TopN 快路径；开启后走全市场快照 + 预筛
  const [fullScan, setFullScan] = useState(false);
  const [screenStartedAt, setScreenStartedAt] = useState<number | null>(null);
  const [screenElapsedSec, setScreenElapsedSec] = useState(0);

  useEffect(() => {
    marketApi
      .strategies()
      .then((r) => setStrategies(r.rows))
      .catch(() => setStrategies([]));
  }, []);

  const runScreen = async (useWatchAsPool = false) => {
    setScreening(true);
    setScreenErr(null);
    setScreenStartedAt(Date.now());
    setScreenElapsedSec(0);
    try {
      const r = await marketApi.screen({
        sortBy: 'changePct',
        poolSize,
        ids: selected,
        codes: useWatchAsPool ? wl.fullCodes : undefined,
        params: sp.params,
        // 默认不传（=topN 快路径）；仅当用户勾选「全市场深度扫描」时才走 scan=full
        scan: fullScan ? 'full' : undefined,
      });
      setScreen(r);
    } catch (e) {
      setScreenErr(String((e as Error).message || e));
    } finally {
      setScreening(false);
      setScreenStartedAt(null);
    }
  };

  // 选股进行中每秒刷新已耗时：长时间扫描时明确告知进度，避免被误认为卡死
  useEffect(() => {
    if (!screening || screenStartedAt == null) return;
    const tick = () => setScreenElapsedSec(Math.floor((Date.now() - screenStartedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [screening, screenStartedAt]);

  // 板块行情：切换类型时重新拉取
  const [boardType, setBoardType] = useState<BoardType>('industry');
  const boards = usePolling(() => marketApi.boardList(boardType), 30000, [boardType]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [backupOpen, setBackupOpen] = useState(false);

  const toggleStrategy = (id: string) =>
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));

  const detailQuote = detail
    ? watchQuotes.data?.rows.find((r) => r.fullCode === detail.fullCode)
    : undefined;

  return (
    <div className="app">
      {shrinkAlert && (
        <div className="shrink-alert" role="alert">
          <span className="shrink-alert-icon">⚠️</span>
          <span className="shrink-alert-text">
            检测到数据异常减少（{shrinkAlert.before} → {shrinkAlert.after}，缩减 {Math.round(shrinkAlert.ratio * 100)}%），
            已自动备份到 {shrinkAlert.backupKey}，请前往数据备份页导出恢复。
          </span>
          <button className="shrink-alert-dismiss" onClick={dismissShrinkAlert}>忽略</button>
        </div>
      )}
      {writeFailure && (
        <div className="write-fail-alert" role="alert">
          <span className="write-fail-alert-icon">🛑</span>
          <span className="write-fail-alert-text">
            {describeWriteFailure(writeFailure)}
          </span>
          <button
            className="write-fail-alert-action"
            onClick={() => setTab('winrate')}
          >前往导出</button>
        </div>
      )}
      <SourceStatusBar
        health={health.data}
        error={health.error}
        onReconnect={reconnect}
        reconnecting={reconnecting}
        retryNote={retryNote}
      />

      <main className="main">
        {/* 大盘总览：全局固定，所有 Tab 可见 */}
        <MarketOverview
          resp={quotes.data}
          error={quotes.error}
          stats={stats.data}
          sentiment={sentiment.data}
          turnover={turnover.data}
          onOpenIndex={(fullCode: string, name: string, nextNav?: NavContext | null) => openDetail(fullCode, name, nextNav)}
        />

        <nav className="tabs">
          <button className={`tab ${tab === 'watch' ? 'on' : ''}`} onClick={() => setTab('watch')}>
            自选股
          </button>
          <button className={`tab ${tab === 'strategy' ? 'on' : ''}`} onClick={() => setTab('strategy')}>
            战法选股
          </button>
          <button className={`tab ${tab === 'board' ? 'on' : ''}`} onClick={() => setTab('board')}>
            板块行情
          </button>
          <button className={`tab ${tab === 'capability' ? 'on' : ''}`} onClick={() => setTab('capability')}>
            数据源矩阵
          </button>
          <button className={`tab ${tab === 'winrate' ? 'on' : ''}`} onClick={() => setTab('winrate')}>
            战法胜率
          </button>
          <span className="spacer" />
          <label className="check" title="用暖色（涨）/ 冷色（跌）替代红绿，便于红绿色盲辨识">
            <input type="checkbox" checked={cb.on} onChange={cb.toggle} />
            色盲友好
          </label>
          <button className="tab" onClick={() => setBackupOpen(true)}>
            备份
          </button>
          <button className="tab" onClick={() => setSettingsOpen(true)}>
            设置 · 模型配置
          </button>
        </nav>

        {tab === 'watch' ? (
          <WatchList
            items={wl.items}
            resp={watchQuotes.data}
            error={watchQuotes.error}
            onAdd={wl.add}
            onBackfill={wl.setAddedPrices}
            onRemove={wl.remove}
            onOpenKline={(fullCode: string, name: string, nextNav?: NavContext | null) => openDetail(fullCode, name, nextNav)}
            storageOk={wl.storageOk}
          />
        ) : tab === 'strategy' ? (
          <StrategyScreen
            strategies={strategies}
            resp={screen}
            error={screenErr}
            loading={screening}
            selected={selected}
            onToggle={toggleStrategy}
            poolSize={poolSize}
            onPoolSize={setPoolSize}
            fullScan={fullScan}
            onFullScan={setFullScan}
            elapsedSec={screenElapsedSec}
            onRun={() => runScreen(false)}
            watchCodes={wl.fullCodes}
            onRunWithWatch={() => runScreen(true)}
            params={sp.params}
            onParamChange={sp.setParam}
            onResetParams={sp.resetStrategy}
            onAnalyze={(fullCode: string, name: string, nextNav?: NavContext | null) => openDetail(fullCode, name, nextNav)}
          />
        ) : tab === 'board' ? (
          <BoardPage
            list={boards.data?.ok ? boards.data.rows : null}
            loading={boards.loading}
            error={boards.error ?? (boards.data?.ok === false ? boards.data.reason ?? null : null)}
            type={boardType}
            onType={setBoardType}
            elapsedMs={boards.data?.elapsedMs}
            source={boards.data?.source === 'eastmoney' ? 'AkShare（东财行业板块·降级）'
              : boards.data?.source === 'last-good' ? 'AkShare（缓存快照）'
              : boards.data?.source === 'sina' ? 'AkShare（新浪板块）'
              : boards.data?.source ?? undefined}
            isStale={boards.data?.is_stale === true}
            staleAgeMs={boards.data?.staleAgeMs}
            onOpenKline={(fullCode: string, name: string, nextNav?: NavContext | null) => openDetail(fullCode, name, nextNav)}
          />
        ) : tab === 'winrate' ? (
          <WinRateScreen
            nav={nav}
            onOpenKline={(
              fullCode: string,
              name: string,
              nextNav?: NavContext | null,
              overridePlan?: TradePlan | null,
              overrideStrategyName?: string | null,
              tradeMarkers?: TradeMarkers | null,
            ) => openDetail(fullCode, name, nextNav, overridePlan, overrideStrategyName, tradeMarkers)}
            onCloseKline={() => setDetail(null)}
            onNavigate={navigate}
            onNavChange={setNav}
            onBackfillAll={recorder.backfillAllHistory}
            onEstimateBackfill={recorder.estimateBackfill}
            backfillInFlight={recorder.isBackfillInFlight}
          />
        ) : (
          <CapabilityMatrix />
        )}
      </main>

      {backupOpen && <DataBackup onClose={() => setBackupOpen(false)} />}

      {settingsOpen && (
        <ModelSettings onClose={() => setSettingsOpen(false)} onChange={() => undefined} />
      )}

      {detail && (
        <StockDetail
          fullCode={detail.fullCode}
          name={detail.name}
          quote={detailQuote}
          resp={watchQuotes.data}
          watchList={wl}
          onToast={showToast}
          nav={nav}
          onNavigate={navigate}
          onClose={() => setDetail(null)}
          overridePlan={detail.overridePlan}
          overrideStrategyName={detail.overrideStrategyName}
          tradeMarkers={detail.tradeMarkers}
        />
      )}

      {toast && (
        <div className="app-toast" role="status">
          <span>{toast.text}</span>
          {toast.undo && (
            <button className="link" onClick={() => { toast.undo?.(); setToast(null); }}>
              撤销
            </button>
          )}
        </div>
      )}

      <footer className="footer">
        <span>数据来源：{watchQuotes.data?.sourceLabel ?? quotes.data?.sourceLabel ?? '未连接'}</span>
        <span>本应用仅供学习研究，不构成投资建议，股市有风险，入市需谨慎。</span>
      </footer>
    </div>
  );
}
