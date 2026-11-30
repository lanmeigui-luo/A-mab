/**
 * tradingTime.ts —— 交易时段判定（纯函数，无副作用，可被 monitor / recorder / UI 共用）
 *
 * 从 useWinRateRecorder.ts 抽取出来，避免多个模块各自复制一份时点判定逻辑。
 * 仅依赖 winrate-config 的 DEFAULT_RECORD_CUTOFF（记录窗口截止时刻），不读 API / 不碰 React。
 */

import { DEFAULT_RECORD_CUTOFF } from '../domain/winrate-config';
import type { EntryTimeWindow } from '../domain/winrate';

/** 解析 'HH:MM' → 当日分钟数 */
export function parseHHMM(hhmm: string): number {
  const [h, m] = hhmm.split(':').map((x) => parseInt(x, 10));
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

/** 记录窗口截止时刻（默认 14:50 → 890） */
export const RECORD_CUTOFF_MINS = parseHHMM(DEFAULT_RECORD_CUTOFF);
/** 收盘时刻（15:00 → 900） */
export const MARKET_CLOSE_MINS = 15 * 60;

/** 是否工作日（周一~周五） */
export function isWeekday(d: Date): boolean {
  const day = d.getDay();
  return day !== 0 && day !== 6;
}

/** 交易时段（工作日 9:30-15:00）。后端排行榜仅在此能发现新候选。 */
export function isWithinTradingHours(d = new Date()): boolean {
  if (!isWeekday(d)) return false;
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins >= 9 * 60 + 30 && mins <= MARKET_CLOSE_MINS;
}

/** 记录窗口：交易时段内 且 当前时刻 ∈ [14:50, 15:00] */
export function isWithinRecordWindow(d = new Date()): boolean {
  if (!isWithinTradingHours(d)) return false;
  const mins = d.getHours() * 60 + d.getMinutes();
  return mins >= RECORD_CUTOFF_MINS && mins <= MARKET_CLOSE_MINS;
}

/** 从 bar 日期时间串（'YYYY-MM-DD HH:MM:SS' / ISO 'T'）提取 'HH:MM'；无法解析返回 null */
function hhmmFromBar(at: string): string | null {
  const m = at.match(/(?:[T ])(\d{2}):(\d{2})/);
  return m ? `${m[1]}:${m[2]}` : null;
}

/**
 * 买入触发时刻是否落在战法允许的时间窗口 [start, end] 内（含端点）。
 *  - window 为 null（老记录且无配置）→ 不限制，保持历史口径零回归。
 *  - 无法解析时刻（bar 无时分）→ 保守放行，绝不因解析失败误杀真实成交。
 * 纯函数，供盘中监控（bar.date）与验收共用。
 */
export function isWithinEntryTimeWindow(
  window: EntryTimeWindow | null | undefined,
  at: string | Date,
): boolean {
  if (!window) return true;
  const hhmm = typeof at === 'string' ? hhmmFromBar(at) :
    `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
  if (!hhmm) return true;
  const mins = parseHHMM(hhmm);
  return mins >= parseHHMM(window.start) && mins <= parseHHMM(window.end);
}

/**
 * 窗口是否覆盖「全天可买时段」（09:30-14:50）。
 * 只有全天窗口的战法才允许晚间日K兜底用日内极值（low/high）翻案；
 * 打板早盘窗口 / 超短早盘窗口 / 隔夜尾盘窗口一律不得用日内极值翻案。
 * window 为 null（老记录无配置）→ 返回 true 维持原行为，零回归。
 */
export function isFullDayEntryWindow(window: EntryTimeWindow | null | undefined): boolean {
  if (!window) return true;
  return parseHHMM(window.start) <= 9 * 60 + 30 && parseHHMM(window.end) >= 14 * 60 + 50;
}
