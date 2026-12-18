import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BoardConsResponse, BoardRow, BoardStock, BoardType } from '@/domain/board';
import { BOARD_TYPES } from '@/domain/board';
import { marketApi } from '@/services/market';
import { buildNavContext, type NavContext } from '@/domain/nav-context';
import { changeColor, formatPct } from '@/lib/market-colors';
import {
  heatColor,
  calculateTreemap,
  isBoardDataMissing,
  textLevel,
  primaryMetric,
  secondaryMetric,
} from '@/lib/board-heat';
import { DASH, fmtNum } from '@/lib/format';
import { DeepAnalysis } from '@/components/DeepAnalysis';

interface Props {
  list: BoardRow[] | null;
  loading: boolean;
  error: string | null;
  type: BoardType;
  onType: (t: BoardType) => void;
  elapsedMs?: number;
  source?: string;
  /** 主源全部失败，回退最近成功缓存：数据有延迟，显眼提示 */
  isStale?: boolean;
  staleAgeMs?: number | null;
}

type SortKey = 'changePct' | 'amount' | 'leadChangePct';
/** 视图模式：卡片视图突出涨跌幅/领涨股，列表视图看全字段 */
type ViewMode = 'heatmap' | 'list';

function yuan(v: number | null): string {
  if (v == null) return DASH;
  const yi = v / 1e8;
  return yi >= 1 ? yi.toFixed(2) + ' 亿' : (v / 1e4).toFixed(2) + ' 万';
}

function BoardDetail({
  board,
  boardList,
  index,
  onNavigate,
  onClose,
  onOpenKline,
}: {
  board: BoardRow;
  /** 当前（搜索+排序后）的完整板块列表，用于左右导航 */
  boardList: BoardRow[];
  /** 当前 board 在 boardList 中的索引 */
  index: number;
  /** 切换到指定索引的板块；BoardPage 更新 detail → board.label 变化 → 本组件 effect 重拉成分股 */
  onNavigate: (index: number) => void;
  onClose: () => void;
  onOpenKline: (fullCode: string, name: string, nav?: NavContext | null) => void;
}) {
  const canPrev = index > 0;
  const canNext = index >= 0 && index < boardList.length - 1;
  const goPrev = () => { if (canPrev) onNavigate(index - 1); };
  const goNext = () => { if (canNext) onNavigate(index + 1); };
  const [resp, setResp] = useState<BoardConsResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [deepOpen, setDeepOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setErr(null);
    // 【2026-12-08 板块导航】切换板块时重置深度分析弹窗与旧成分股，避免短暂显示上一板块数据
    setDeepOpen(false);
    setResp(null);
    marketApi
      .boardCons(board.label)
      .then((r) => alive && setResp(r))
      .catch((e) => alive && setErr(String(e.message || e)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [board.label]);

  const rows = useMemo(
    () => [...(resp?.rows ?? [])].sort((a, b) => (b.changePct ?? -Infinity) - (a.changePct ?? -Infinity)),
    [resp],
  );

  const boardContext = useMemo(() => {
    const top = rows.slice(0, 8);
    const lines = [
      `板块：${board.name}（${board.label}）`,
      `板块涨跌幅：${board.changePct != null ? board.changePct.toFixed(2) + '%' : DASH}`,
      `成分股数量：${board.count ?? DASH} · 板块均价：${board.avgPrice ?? DASH}`,
      `板块总成交额：${yuan(board.amount)}`,
      `领涨股：${board.leadName ?? DASH}（${
        board.leadChangePct != null ? formatPct(board.leadChangePct) + '%' : DASH
      }）`,
      '',
      '成分股涨跌幅前 8（真实数据）：',
      ...top.map((s) => `  ${s.code} ${s.name} ${s.changePct != null ? s.changePct.toFixed(2) + '%' : DASH} 换手${s.turnoverRate != null ? s.turnoverRate.toFixed(2) + '%' : DASH}`),
      '',
      '板块净流入：数据缺失（新浪源不提供，不得推测）',
      '板块内涨跌家数：数据缺失（新浪源不提供，不得推测）',
      '细分概念/二级行业：数据缺失（未接入，不得推测）',
    ];
    return lines.join('\n');
  }, [board, rows]);

  return (
    <div className="drawer-mask" onClick={onClose}>
      <div className="drawer" onClick={(e) => e.stopPropagation()}>
        <header className="drawer-head">
          <h2>{board.name}</h2>
          <span className="mono muted">{board.label}</span>
          <span className="price" style={{ color: changeColor(board.changePct) }}>
            {board.changePct != null ? board.changePct.toFixed(2) + '%' : DASH}
          </span>
          <span className="spacer" />
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </header>

        <div className="detail-metrics">
          <div className="metric">
            <div className="metric-label">成分股</div>
            <div className="metric-value">{board.count ?? DASH}</div>
          </div>
          <div className="metric">
            <div className="metric-label">板块均价</div>
            <div className="metric-value">{fmtNum(board.avgPrice)}</div>
          </div>
          <div className="metric">
            <div className="metric-label">总成交额</div>
            <div className="metric-value">{yuan(board.amount)}</div>
          </div>
          <div className="metric">
            <div className="metric-label">领涨股</div>
            <div className="metric-value" style={{ fontSize: 14 }}>
              {board.leadName ?? DASH}
            </div>
            <div className="metric-note">
              {board.leadPrice != null ? `${board.leadPrice} ` : ''}
              {board.leadChangePct != null ? formatPct(board.leadChangePct) + '%' : ''}
            </div>
          </div>
        </div>

        <section className="panel">
          <header className="panel-head">
            <h2>成分股</h2>
            <span className="muted">按涨跌幅降序 · {resp?.count ?? 0} 只</span>
            <span className="spacer" />
          <span className="src-tag ok">AkShare（新浪板块）</span>
          {resp?.elapsedMs != null && <span className="muted">{resp.elapsedMs} ms</span>}
          <button className="btn primary" onClick={() => setDeepOpen(true)}>
            板块深度分析
          </button>
        </header>

          {err && <div className="alert error">成分股获取失败：{err}</div>}
          {loading && <div className="empty">加载中…</div>}
          {!loading && rows.length === 0 && <div className="empty">暂无成分股</div>}

          {rows.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>代码</th>
                    <th>名称</th>
                    <th className="num">现价</th>
                    <th className="num">涨跌幅</th>
                    <th className="num">换手率</th>
                    <th className="num">成交额</th>
                    <th className="num">PE</th>
                    <th className="num">流通市值</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((s: BoardStock) => {
                    const color = changeColor(s.changePct);
                    return (
                      <tr key={s.code}>
                        <td className="mono muted">{s.code}</td>
                        <td>{s.name}</td>
                        <td className="num mono" style={{ color }}>{fmtNum(s.price)}</td>
                        <td className="num mono" style={{ color }}>
                          {s.changePct != null ? formatPct(s.changePct) + '%' : DASH}
                        </td>
                        <td className="num mono">
                          {s.turnoverRate != null ? s.turnoverRate.toFixed(2) + '%' : DASH}
                        </td>
                        <td className="num mono">{yuan(s.amount)}</td>
                        <td className="num mono">{fmtNum(s.pe)}</td>
                        <td className="num mono">
                          {s.floatMvWan != null ? (s.floatMvWan / 10000).toFixed(2) + ' 亿' : DASH}
                        </td>
                        <td>
                          <button className="link" onClick={() => onOpenKline(s.fullCode, s.name, buildNavContext('board-cons',
                              rows.map((x) => ({ id: x.fullCode, fullCode: x.fullCode, name: x.name })),
                              { id: s.fullCode, fullCode: s.fullCode, name: s.name }, 'self'))}>
                            K线
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div className="notes">
            <div>成交额单位已由元自动换算为万元/亿元；流通市值由万元换算为亿元</div>
            <div>命中战法与确定性评分需逐股拉取 K 线计算，暂未在本页展示</div>
          </div>
        </section>
      </div>

      {/* 【2026-12-08】悬浮导航箭头（上一/下一并排放在抽屉左侧外缘）：容器放 drawer 外避免 overflow-y:auto 裁切；
          点击切换板块 → onNavigate → BoardPage 更新 detail → board.label 变化 → 上方 effect 重拉成分股 */}
      <div className="board-nav-layer">
        <button
          className="nav-arrow nav-prev"
          onClick={(e) => { e.stopPropagation(); goPrev(); }}
          disabled={!canPrev}
          title={`上一板块（${Math.max(index, 1)}/${boardList.length}）`}
          aria-label="上一板块"
        >
          ◀
        </button>
        <button
          className="nav-arrow nav-next"
          onClick={(e) => { e.stopPropagation(); goNext(); }}
          disabled={!canNext}
          title={`下一板块（${index + 1}/${boardList.length}）`}
          aria-label="下一板块"
        >
          ▶
        </button>
      </div>

      {deepOpen && (
        <DeepAnalysis
          kind="board"
          title={`${board.name} ${board.label}`}
          contextText={boardContext}
          onClose={() => setDeepOpen(false)}
        />
      )}
    </div>
  );
}

export function BoardPage({
  list,
  loading,
  error,
  type,
  onType,
  elapsedMs,
  source,
  isStale,
  staleAgeMs,
  onOpenKline,
}: Props & { onOpenKline: (fullCode: string, name: string) => void }) {
  const [keyword, setKeyword] = useState('');
  const [view, setView] = useState<ViewMode>('heatmap');
  const [sort, setSort] = useState<SortKey>('changePct');
  const [desc, setDesc] = useState(true);
  const [detail, setDetail] = useState<BoardRow | null>(null);

  // Squarified Treemap 需要容器实际像素尺寸：ResizeObserver 跟随窗口/侧栏变化重算。
  const heatRef = useRef<HTMLDivElement | null>(null);
  const [heatSize, setHeatSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = heatRef.current;
    if (!el) return;
    const update = () => setHeatSize({ w: el.clientWidth, h: el.clientHeight });
    update();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(update);
      ro.observe(el);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [view]);

  const rows = useMemo(() => {
    const arr = (list ?? []).filter((b) => !keyword || (b.name ?? '').includes(keyword));
    return [...arr].sort((a, b) => {
      const av = (a[sort] ?? -Infinity) as number;
      const bv = (b[sort] ?? -Infinity) as number;
      return desc ? bv - av : av - bv;
    });
  }, [list, keyword, sort, desc]);

  const rowByLabel = useMemo(() => new Map(rows.map((b) => [b.label, b])), [rows]);
  // 【2026-12-08 板块详情导航】当前详情板块在排序后列表中的索引（按 label 派生，避免筛选/排序变化后 detail 引用过期）
  const detailIndex = detail ? rows.findIndex((b) => b.label === detail.label) : -1;
  const navigateDetail = useCallback(
    (nextIndex: number) => {
      const target = rows[nextIndex];
      if (target) setDetail(target);
    },
    [rows],
  );
  // 【P1】无数据板块不进 treemap（列表模式仍保留并标注）
  const heatRows = useMemo(() => rows.filter((b) => !isBoardDataMissing(b)), [rows]);
  const cells = useMemo(
    () =>
      calculateTreemap(
        // 面积口径跟随排序键与方向；amount 升序用 max-amount+1（非 -amount）
        heatRows.map((b) => ({ key: b.label, amount: b.amount, changePct: b.changePct })),
        heatSize.w,
        heatSize.h,
        sort === 'changePct'
          ? desc ? 'pct_desc' : 'pct_asc'
          : desc ? 'amount' : 'amount_asc',
      ),
    [heatRows, heatSize, sort, desc],
  );

  return (
    <section className="panel">
      <header className="panel-head">
        <h2>板块行情</h2>
        <span className="muted">
          {list?.length ?? 0} 个板块
          {elapsedMs ? ` · ${elapsedMs} ms` : ''}
        </span>
        <span className="spacer" />
        <input
          className="input"
          placeholder="搜索板块"
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
      </header>

      <div className="toolbar">
        <div className="seg">
          {BOARD_TYPES.map((t) => (
            <button
              key={t.key}
              className={`seg-btn ${type === t.key ? 'on' : ''}`}
              onClick={() => onType(t.key)}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="seg">
          {([
            { k: 'changePct', label: '涨跌幅' },
            { k: 'amount', label: '成交额' },
            { k: 'leadChangePct', label: '领涨股' },
          ] as { k: SortKey; label: string }[]).map((s) => (
            <button
              key={s.k}
              className={`seg-btn ${sort === s.k ? 'on' : ''}`}
              onClick={() => (sort === s.k ? setDesc(!desc) : (setSort(s.k), setDesc(true)))}
            >
              {s.label} {sort === s.k ? (desc ? '↓' : '↑') : ''}
            </button>
          ))}
        </div>

        <span className="spacer" />
        {/* 卡片 / 列表视图切换（需求第六章） */}
        <div className="seg">
          {([
            { k: 'heatmap', label: '热力图' },
            { k: 'list', label: '列表' },
          ] as { k: ViewMode; label: string }[]).map((v) => (
            <button
              key={v.k}
              className={`seg-btn ${view === v.k ? 'on' : ''}`}
              onClick={() => setView(v.k)}
            >
              {v.label}
            </button>
          ))}
        </div>
        {source && <span className={`src-tag ${isStale ? 'warn' : 'ok'}`}>{source}</span>}
      </div>

      {isStale && (
        <div className="alert warn">
          数据有延迟（最近一次成功缓存{staleAgeMs != null
            ? ` · ${Math.round(staleAgeMs / 60000)} 分钟前`
            : ''}），正在恢复中；以下为缓存数据，非实时行情。
        </div>
      )}
      {error && <div className="alert error">板块列表获取失败：{error}</div>}
      {loading && !list && <div className="empty">加载中…</div>}
      {!loading && rows.length === 0 && <div className="empty">未找到匹配板块</div>}

      {rows.length > 0 && view === 'heatmap' && (
        <div className="board-heatmap" ref={heatRef}>
          {cells.map((cell) => {
            const b = rowByLabel.get(cell.key);
            if (!b) return null;
            const heat = heatColor(b.changePct);
            const primary = primaryMetric(b, sort);
            const secondary = secondaryMetric(b, sort);
            // 文字等级随板块数自适应（平均块短边推导），不再硬编码 60/46
            const level = textLevel(cell.rect, heatRows.length, heatSize.w, heatSize.h);
            const title = [
              b.name,
              `成交额 ${yuan(b.amount)}`,
              `涨跌幅 ${b.changePct != null ? formatPct(b.changePct) + '%' : DASH}`,
              b.leadName && b.leadName.trim()
                ? `领涨股 ${b.leadName} ${b.leadChangePct != null ? formatPct(b.leadChangePct) + '%' : ''}`
                : '领涨股数据源暂未提供',
            ].join(' · ');
            return (
              <button
                key={cell.key}
                className={`heat-tile heat-l${level}`}
                style={{
                  left: cell.rect.left,
                  top: cell.rect.top,
                  width: cell.rect.width,
                  height: cell.rect.height,
                  backgroundColor: heat.background,
                  color: heat.foreground,
                }}
                onClick={() => setDetail(b)}
                title={title}
              >
                <span className="heat-name">{b.name}</span>
                <span className="heat-pct">{primary.text}</span>
                {level === 0 && <span className="heat-lead">{secondary.text}</span>}
              </button>
            );
          })}
          <div className="heat-legend">面积 = 当前排序字段 · 颜色 = 涨跌幅</div>
        </div>
      )}

      {rows.length > 0 && view === 'list' && (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>板块</th>
                <th className="num">涨跌幅</th>
                <th className="num">总成交额</th>
                <th className="num">均价</th>
                <th className="num">公司家数</th>
                <th>领涨股</th>
                <th className="num">领涨涨幅</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((b) => (
                <tr key={b.label}>
                  <td>
                    {b.name}
                    {isBoardDataMissing(b) && <span className="board-no-data">无数据</span>}
                  </td>
                  <td className="num mono" style={{ color: changeColor(b.changePct) }}>
                    {isBoardDataMissing(b) ? DASH : (b.changePct != null ? formatPct(b.changePct) + '%' : DASH)}
                  </td>
                  <td className="num mono">
                    {isBoardDataMissing(b) ? DASH : yuan(b.amount)}
                  </td>
                  <td className="num mono">{fmtNum(b.avgPrice)}</td>
                  <td className="num mono">{b.count ?? DASH}</td>
                  <td>{b.leadName ?? DASH}</td>
                  <td className="num mono" style={{ color: changeColor(b.leadChangePct) }}>
                    {b.leadChangePct != null ? formatPct(b.leadChangePct) + '%' : DASH}
                  </td>
                  <td>
                    <button className="link" onClick={() => setDetail(b)}>
                      成分股
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="notes">
        <div>
          数据源：AkShare → 新浪板块。新浪的 label 可直接下钻成分股，三类板块口径一致、响应约 150-260ms
        </div>
        <div>
          弃用同花顺概念板块行情：实测返回两个月前的日期（2026-07-31），不能用于实时排序
        </div>
        <div>板块净流入与板块内涨跌家数：新浪源不提供，暂不展示（不使用模拟值）</div>
      </div>

      {detail && (
        <BoardDetail
          board={detail}
          boardList={rows}
          index={detailIndex}
          onNavigate={navigateDetail}
          onClose={() => setDetail(null)}
          onOpenKline={onOpenKline}
        />
      )}
    </section>
  );
}
