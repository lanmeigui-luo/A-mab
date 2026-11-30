/**
 * EquityCurveChart.tsx —— P4 收益曲线（全自绘 SVG，不引图表库）
 *
 * 输入：已筛选的 WinRateRecord[] + 数据来源口径（src 顶部筛选）。
 * 规则（硬性）：
 *  - 单一来源：每战法 1 条折线（按战法固定配色）。
 *  - 'all'：每战法×来源 2 条线（intraday_late 实线 / close 虚线），不混算。
 *  - 默认最多 5 条（按末点累计收益降序），showAll=true 显示全部；图例注明截断状态。
 *  - X 轴基于筛选后数据的 minDate~maxDate 真实日期比例；无交易日用前值补平线，不断开。
 *  - 空数据：显示「暂无数据」，不画坐标系、不崩。
 *  - 单点：画一个圆点 + 一条水平参考线，不崩。
 *  - 0 参考线始终存在。
 *  - hover：每点 `<title>` 显示日期与累计收益率。
 */

import { useMemo } from 'react';
import type { WinRateRecord } from '../../domain/winrate';
import {
  computeEquitySeries,
  formatLocalDate,
  type SrcFilter,
  type EquityTimeRange,
} from './chartUtils';

interface Props {
  records: WinRateRecord[];
  priceSourceFilter: SrcFilter;
  /** 与顶部筛选器联动：按 sellDate 严格过滤曲线 */
  timeRange?: EquityTimeRange | null;
  /** true = 显示全部战法；默认仅累计收益前 5 */
  showAll?: boolean;
  /** 基准日 YYYY-MM-DD（便于离线验收固定时间窗口） */
  today?: string;
}

const W = 760;
const H = 320;
const M = { left: 50, right: 18, top: 18, bottom: 42 };

export function EquityCurveChart({ records, priceSourceFilter, timeRange, showAll, today }: Props) {
  const { series, minDate, maxDate, truncated } = useMemo(
    () => computeEquitySeries(records, priceSourceFilter, { timeRange, showAll, today }),
    [records, priceSourceFilter, timeRange, showAll, today],
  );

  if (series.length === 0) {
    return <div className="wr-chart-empty">暂无数据</div>;
  }

  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;

  // X 域统一为派生结果给出的 [minDate, maxDate]（真实日历日，而非点索引）
  const dateMs = (s: string): number => new Date(`${s}T00:00:00`).getTime();
  const minMs = minDate ? dateMs(minDate) : NaN;
  const maxMs = maxDate ? dateMs(maxDate) : NaN;

  // Y 域：始终包含 0
  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (const s of series) {
    for (const p of s.points) {
      if (p.cumulativeReturnPct < dataMin) dataMin = p.cumulativeReturnPct;
      if (p.cumulativeReturnPct > dataMax) dataMax = p.cumulativeReturnPct;
    }
  }
  if (!isFinite(dataMin) || !isFinite(dataMax)) {
    dataMin = -1;
    dataMax = 1;
  }
  let yMin = Math.min(0, dataMin);
  let yMax = Math.max(0, dataMax);
  if (yMin === yMax) {
    yMin -= 1;
    yMax += 1;
  } else {
    const pad = (yMax - yMin) * 0.12;
    yMin -= pad;
    yMax += pad;
  }

  const xFor = (date: string): number => {
    if (!isFinite(minMs) || !isFinite(maxMs) || minMs === maxMs) return M.left + plotW / 2;
    const d = dateMs(date);
    if (!isFinite(d)) return M.left;
    return M.left + ((d - minMs) / (maxMs - minMs)) * plotW;
  };
  const yFor = (val: number): number => {
    if (yMax === yMin) return M.top + plotH / 2;
    return M.top + (1 - (val - yMin) / (yMax - yMin)) * plotH;
  };

  // X 轴刻度：在 [minDate, maxDate] 上按真实时间均匀取 6 点（含端点）
  const xTicks: { i: number; d: string }[] = [];
  if (isFinite(minMs) && isFinite(maxMs)) {
    if (minMs === maxMs) {
      xTicks.push({ i: 0, d: minDate! });
    } else {
      for (let i = 0; i < 6; i++) {
        const t = minMs + ((maxMs - minMs) * i) / 5;
        xTicks.push({ i, d: formatLocalDate(new Date(t)) });
      }
    }
  }

  // Y 轴刻度（含 0）
  const yTicks: number[] = [];
  const yIntervals = 4;
  for (let k = 0; k <= yIntervals; k++) {
    yTicks.push(yMin + ((yMax - yMin) * k) / yIntervals);
  }

  return (
    <div className="wr-chart">
      <svg className="wr-chart-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="收益曲线">
        {/* Y 网格 + 刻度 */}
        {yTicks.map((v, k) => {
          const y = yFor(v);
          const isZero = Math.abs(v) < 1e-6;
          return (
            <g key={`y${k}`}>
              <line
                x1={M.left}
                x2={W - M.right}
                y1={y}
                y2={y}
                stroke={isZero ? '#9ca3af' : '#eef0f2'}
                strokeWidth={isZero ? 1.2 : 1}
                strokeDasharray={isZero ? '4 3' : undefined}
              />
              <text x={M.left - 6} y={y + 3} className="wr-chart-axis" textAnchor="end">
                {v.toFixed(0)}%
              </text>
            </g>
          );
        })}

        {/* X 轴刻度 */}
        {xTicks.map((t) => (
          <text
            key={`x${t.i}`}
            x={xFor(t.d)}
            y={H - M.bottom + 16}
            className="wr-chart-axis"
            textAnchor="middle"
          >
            {t.d.slice(5)}
          </text>
        ))}

        {/* 各系列折线 / 单点 */}
        {series.map((s) => {
          // 补平点只用于连成平线，不画 hover 圆点，避免满屏小圆点与误导性「有交易」暗示
          const realPoints = s.points.filter((p) => !p.synthetic);
          if (realPoints.length === 1) {
            const p = realPoints[0];
            const x = xFor(p.date);
            const y = yFor(p.cumulativeReturnPct);
            return (
              <g key={s.id}>
                <line
                  x1={M.left}
                  x2={W - M.right}
                  y1={y}
                  y2={y}
                  stroke={s.color}
                  strokeWidth={1}
                  strokeDasharray="5 4"
                  opacity={0.7}
                />
                <circle cx={x} cy={y} r={4} fill={s.color}>
                  <title>{`${s.label}\n${p.date}  累计 ${p.cumulativeReturnPct > 0 ? '+' : ''}${p.cumulativeReturnPct}%`}</title>
                </circle>
              </g>
            );
          }
          const d = s.points
            .map((p, i) => `${i === 0 ? 'M' : 'L'}${xFor(p.date).toFixed(1)} ${yFor(p.cumulativeReturnPct).toFixed(1)}`)
            .join(' ');
          return (
            <g key={s.id}>
              <path
                d={d}
                fill="none"
                stroke={s.color}
                strokeWidth={2}
                strokeDasharray={s.dashed ? '6 4' : undefined}
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              {realPoints.map((p) => (
                <circle
                  key={`${s.strategyId}-${p.date}-${s.source ?? 'na'}`}
                  cx={xFor(p.date)}
                  cy={yFor(p.cumulativeReturnPct)}
                  r={3}
                  fill={s.color}
                >
                  <title>{`${s.label}\n${p.date}  累计 ${p.cumulativeReturnPct > 0 ? '+' : ''}${p.cumulativeReturnPct}%`}</title>
                </circle>
              ))}
            </g>
          );
        })}
      </svg>

      {/* 图例（HTML，便于样式与色盲模式） */}
      <div className="wr-chart-legend">
        {series.map((s) => (
          <span key={s.id} className="wr-chart-legend-item">
            <i
              className="wr-chart-swatch"
              style={{
                background: s.dashed ? 'transparent' : s.color,
                borderColor: s.color,
                borderStyle: s.dashed ? 'dashed' : 'solid',
              }}
            />
            {s.label}
          </span>
        ))}
        {truncated && <span className="wr-chart-note">仅显示前5（按累计收益降序）</span>}
      </div>
    </div>
  );
}
