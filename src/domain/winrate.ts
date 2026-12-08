/**
 * 战法胜率统计 —— P1 数据层核心类型
 *
 * 约定（与 types.ts 一致）：所有「拿不到」的数值字段一律为 null，
 * 禁止使用 0 / 占位值 / 模拟值填充。
 *
 * 字段范围（按需求 spec）：
 *   - 信号快照：日期 / 战法 / 代码 / 名称 / 确定性评分 / 信号强度
 *   - 记录时价格 / 买入区间 / 止损 / 目标1 / 目标2 / 持有周期 / T+1 可卖日期
 *   - 执行明细（见 TradeRecord）：买入日期·价 / 卖出日期·价 / 持有天数 / 收益率 / 卖出原因 / 状态 / 异常标注
 *   - 参数版本 / 补记录标记
 *
 * 注：P1 仅落地数据层（类型 + 存储），记录引擎（P2）、页面（P5）、自绘图表（P3）后续接入。
 */

/** 交易状态 */
export type TradeStatus =
  | 'open' // 已记录、尚未平仓（模拟持有中）
  | 'closed' // 已平仓（收益率已结算，不可再编辑）
  | 'invalid' // 信号失效（v1 仅留接口，引擎后续判定）
  | 'anomaly' // 数据异常（如价格缺失），仅标记不计入正常胜率
  | 'empty'; // 空仓占位：当日全市场无符合该战法条件的标的（不参与统计/结算）

/**
 * 买入时机：
 *  - t_close：记录日收盘买入；封板或收盘价超区间 → 直接未成交。
 *  - t_next_open（默认）：记录日次日开盘买入。
 *  - t_close_or_next_open：优先记录日收盘买入（收盘价在区间内且未封死涨停）；
 *    买不到（收盘过高/过低、或封死涨停）则顺延次日，按 t_next_open 规则判定。
 *    顺延与否可用 trade.buyDate !== record.date 推断，无需额外字段。
 *  三种时机统一 T+1：首次可卖日 = 实际买入日的下一交易日。
 */
export type BuyTiming = 't_close' | 't_next_open' | 't_close_or_next_open';

/**
 * 盘中买入风格（与 buyTiming 互补，不取代）——「盘中实时买入引擎」引入。
 *  - instant：打板类，买入日 9:30 第一分钟按开盘价一次性判定（高开超限 / 一字板 / 低开 → 未成交）。
 *  - intraday_limit：低吸 / 趋势类，买入日盘中每分钟检查价格是否进入 [buyLow, buyHigh]，
 *    只要有一分钟落入区间即模拟买入；14:50 仍未触发则打软标记，交晚间日K兜底翻案。
 *  - daily_only：尾盘买入类（隔夜持股法），买入发生在【记录日】14:55 扫描 / 14:57 分钟线复核，
 *    由盘中监控直接兑现复核价（entryPriceHint），次日开盘绝不参与；日K兜底仅为最后保险。
 * 缺省（老记录无此字段）一律按 daily_only 处理：不参与盘中买入，保持历史口径零回归。
 */
export type EntryStyle = 'instant' | 'intraday_limit' | 'daily_only';

/**
 * 分层买入时间窗口（「逼近真实实盘买卖规则」）：战法只允许在窗口内触发买入。
 *  - 首板打板 / 连板晋级 → 09:30-10:30（早盘打板，下午直接作废）
 *  - 超短线战法 → 09:30-10:00（早盘定生死，过时作废）
 *  - 隔夜持股法 → 14:55 扫描 / 14:57 复核（尾盘型，由盘中监控直接兑现复核价，非「仅日K结算」）
 *  - 其余 intraday_limit 战法 → 09:30-14:50（全天挂单，留 10 分钟尾盘结算）
 * start/end 为 'HH:MM' 且含端点；mode='overnight_recheck' 表示尾盘扫描复核型。
 */
export interface EntryTimeWindow {
  start: string;
  end: string;
  mode?: 'intraday' | 'overnight_recheck';
  /** 人类可读说明（UI/审计用） */
  note?: string;
}

/** 买入风格中文文案（UI 唯一出处） */
export const ENTRY_STYLE_LABELS: Record<EntryStyle, string> = {
  instant: '9:30 开盘判定',
  intraday_limit: '盘中回踩进区间',
  daily_only: '14:55 实时监控，14:57 复核买入',
};

/**
 * 卖出原因。
 * 时间语义（v2-t1-fix 起唯一口径）：A 股 T+1，买入后首个可交易日才能卖；
 * 每根可卖日 K 线按「先判开盘跳空(时间最早) → 再判盘中(双边歧义/单边) → 最后到期」的优先级，
 * 谁先触发谁成交（按时间，不采用「止损优先」保守假设）。
 *  - 开盘跳空（任意可卖日，含 T+1 首可卖日）：open≤stop→stop_gap；open≥target2→target2_gap；open≥target1→target1_gap（按开盘价成交）。
 *  - T+1 首可卖日开盘【未】跳空、但买入当日(T日)已触发某一边 → tplus1_*（按首可卖日开盘价成交，计入分母）。
 *  - 可卖日双边触及（low≤stop 且 high≥target1）→ ambiguous_intraday：可卖日双边排除分母；T日双边(首可卖日未跳空)计入分母仅原因歧义。
 *  - 盘中单边：low≤stop→stop_loss；high≥target2→target2；high≥target1→target1（按对应价成交）。
 *  - 收盘确认动态规则（v-dynamic-exit 起）：以上均未触发时，按当日收盘价判战法专属动态离场
 *    （断板/破均线/反弹衰竭/走弱/量价背离/隔夜清仓等），按收盘价成交、正常计入胜率。
 *    仅实现日K(OHLCV)可判定条件；连板池/封单/板块实时资金流等无数据源的条件不进引擎，
 *    分时与 10:00 时点已由 1min 分钟线覆盖，可由盘中监控与日K兜底复现。
 */
export type SellReason =
  | 'target1' // 触及目标一（盘中单边）
  | 'target2' // 触及目标二（盘中单边）
  | 'stop_loss' // 触发止损（盘中单边）
  | 'hold_expired' // 持有周期到期（按战法持有上限自动了结）
  | 'signal_invalid' // 信号失效（v1 仅留接口）
  | 'manual' // 手动卖出
  | 'unknown' // 待回填 / 尚未判定
  | 'tplus1_target1' // T+1 首可卖日开盘【未】跳空、但买入当日(T日)已触目标一 → 按首可卖日开盘价成交，计入分母
  | 'tplus1_target2' // T+1 首可卖日开盘未跳空、但T日已触目标二 → 按首可卖日开盘价成交，计入分母
  | 'tplus1_stop_loss' // T+1 首可卖日开盘未跳空、但T日已触止损边 → 按首可卖日开盘价成交，计入分母
  | 'target1_gap' // 任意可卖日(含 T+1 首可卖日)开盘跳空越过目标一（按开盘价成交）
  | 'target2_gap' // 任意可卖日开盘跳空越过目标二（按开盘价成交）
  | 'stop_gap' // 任意可卖日开盘跳空跌破止损（按开盘价成交）
  | 'ambiguous_intraday' // 日K（仅 OHLC）无法判定盘中 high/low 先后：双边触及。可卖日双边→排除分母；买入当日双边→计入分母仅原因歧义
  | 'ambiguous_1min' // 分钟线（period=1）仍无法判定盘中 high/low 先后（序列缺失 / 同根 bar 双边）→ 排除分母（同 ambiguous_intraday）
  // ── 动态离场（日K尾盘确认制，按收盘价成交，正常计入胜率）──
  | 'broken_board' // 断板：收盘价 < 今日涨停价（日K近似，无法判连板池）
  | 'ma_breakdown' // 收盘跌破关键均线（MA20 / MA5 排列走坏）
  | 'defense_break' // 放量跌破防守线（收盘 < MA10 且量 > 5 日均量）
  | 'rebound_fade' // 反弹衰竭：收盘价 < MA3
  | 'weak_close' // 次日走弱：收盘价 < 买入价
  | 'volume_price_divergence' // 量价背离：收阴且放量，或收盘跌破 MA5
  | 'ma_breakdown_intraday' // 盘中1min跌破关键均线（用实时价拼当日K估算MA，按触发分钟close成交）
  | 'overnight_exit'; // 隔夜战法次日强制清仓（日K近似：无法判 10:00 时点，按收盘价离场）

/**
 * 异常标注（数据质量标记，不参与统计，仅展示提示）。
 * 语义 key 唯一出处在此；中文文案统一由 ANOMALY_LABELS 提供，
 * 任何逻辑层只使用英文 key，展示层再从 ANOMALY_LABELS 取中文。
 */
export type WinRateAnomaly =
  | 'high_open_unfilled' // 次日高开，未成交
  | 'low_open_unfilled' // 次日低开跌破买入区间下限，未成交（排除分母）
  | 'high_close_unfilled' // 记录日收盘高于买高，未成交
  | 'low_close_unfilled' // 记录日收盘低于买低，未成交
  | 'limit_up_unfilled' // 次日一字涨停，未成交
  | 'limit_up_filled_close' // t_close 记录日收盘封板涨停，未成交（实盘买不进，排除分母）
  | 'unbuyable' // 不可买入（如已退市）
  | 'suspended_deferred' // 停牌顺延（按 suspensionRanges 跳过）
  | 'suspended_volume_zero' // 停牌顺延兜底（volume=0）
  | 'delisted_closed' // 已退市，无法回测
  | 'data_missing' // 数据缺失（K 线断档）
  | 'new_stock_no_limit_check' // 次新股，跳过一字板判定
  | 'backfilled' // 由补记录流程产生（非实时触发）
  | 'high_open_over_target1' // 买入当日开盘价已 ≥ 目标一，计划失效未成交
  | 'param_changed' // 参数版本变更
  | 'no_signal' // 当日全市场无符合该战法条件的标的（占位记录）
  | 'snapshot_missing' // 该交易日无收盘快照（自动任务未运行）
  | 'intraday_unfilled'
  | 't_plus_1_violation' // 同日买卖，违反 T+1（已排除分母）
  | 'entry_time_window_exceeded' // 盘中条件达成，但触发时刻超出该战法允许的买入时间窗口（不买，留痕复盘）
  | 'expiry_approx_price' // 时点清仓（如隔夜10:00）无分钟线，成交价用日K近似（(open+high)/2），非真实时点价
  | 'hold_expired_suspended' // 周期到期日收盘封死涨停 → 顺延至开板日卖（实盘封板卖不掉/强势股不错杀）
  | 'ma_breakdown_intraday' // 盘中1min实时价拼当日K算MA，跌破关键均线即时离场（MA为估算值，与收盘MA有微小误差）
  | 'missing_plan_anomaly'; // 已买入但买卖计划残缺（买入区间/止损缺失） // 14:55 选中但 14:57 复核未成交（价格超出买入区间/停牌）

/** 异常标注中文文案（唯一出处；逻辑层只用 key） */
export const ANOMALY_LABELS: Record<WinRateAnomaly, string> = {
  high_open_unfilled: '高开未成交',
  low_open_unfilled: '低开未成交',
  high_close_unfilled: '收盘高于买高(未成交)',
  low_close_unfilled: '收盘低于买低(未成交)',
  limit_up_unfilled: '一字板未成交',
  limit_up_filled_close: '封板涨停未成交(排除)',
  unbuyable: '不可买入',
  suspended_deferred: '停牌顺延',
  suspended_volume_zero: '停牌顺延(volume=0兜底)',
  delisted_closed: '已退市',
  data_missing: '数据缺失',
  new_stock_no_limit_check: '次新股不适用涨停判定',
  backfilled: '补记录',
  param_changed: '参数版本变更',
  no_signal: '当日全市场无符合该战法条件的标的',
  snapshot_missing: '快照缺失（当天未生成收盘快照）',
  intraday_unfilled: '14:57 复核未成交（价格超出买入区间）',
  t_plus_1_violation: 'T+1 违规（同日买卖，已排除分母）',
  entry_time_window_exceeded: '触发超时，超出允许买入时间（本笔未买入）',
  expiry_approx_price: '时点清仓无分钟线，卖价为日K近似（非真实时点价）',
  hold_expired_suspended: '到期日封板涨停，卖出顺延至开板日',
  ma_breakdown_intraday: '盘中跌破均线（盘中均线为实时估算，与收盘MA有微小误差）',
  missing_plan_anomaly: '计划残缺（缺买入区间/止损，已排除分母）',
  high_open_over_target1: '高开越过目标一(未成交)',
};

/** 卖出原因中文文案（UI 唯一出处；逻辑层只用 SellReason key） */
export const SELL_REASON_LABELS: Record<SellReason, string> = {
  target1: '触及目标一',
  target2: '触及目标二',
  stop_loss: '触发止损',
  hold_expired: '持有到期',
  signal_invalid: '信号失效',
  manual: '手动卖出',
  unknown: '待判定',
  tplus1_target1: 'T+1触目标一(次日开盘)',
  tplus1_target2: 'T+1触目标二(次日开盘)',
  tplus1_stop_loss: 'T+1止损(次日开盘)',
  target1_gap: '跳空触目标一',
  target2_gap: '跳空触目标二',
  stop_gap: '跳空止损',
  ambiguous_intraday: '日K无法判定盘中先后',
  ambiguous_1min: '分钟线无法判定盘中先后',
  broken_board: '断板离场（日K近似）',
  ma_breakdown: '跌破关键均线',
  defense_break: '放量跌破防守线',
  rebound_fade: '反弹衰竭(收盘破MA3)',
  weak_close: '走弱离场(收盘低于买入价)',
  volume_price_divergence: '量价背离离场',
  ma_breakdown_intraday: '盘中破均线（实时估算）',
  overnight_exit: '隔夜清仓（日K近似）',
};

/**
 * 取某笔交易的「触发阈值价」（触发成交的价格门槛）：
 *  - 目标 / 跳空原因 → 对应 target1 / target2；止损原因 → stop；
 *  - 其余（到期 / 未知 / 歧义 / 手动 / 失效）→ null。
 * 注意：实际成交价（sellPrice）可能因开盘跳空而偏离该阈值，二者需分开展示。
 */
export function tradeTriggerPrice(record: WinRateRecord): number | null {
  const r = record.trade.sellReason;
  if (r === 'target1' || r === 'target1_gap' || r === 'tplus1_target1') return record.target1;
  if (r === 'target2' || r === 'target2_gap' || r === 'tplus1_target2') return record.target2;
  if (r === 'stop_loss' || r === 'stop_gap' || r === 'tplus1_stop_loss') return record.stop;
  return null;
}

/**
 * 分钟线歧义消解元数据（TradeRecord.minuteResolve）。
 * 仅当记录因「日K 双边歧义（ambiguous_intraday / ambiguous_1min，均已排除分母）」需分钟线二次判定时填充。
 * 层级（period 选择，详见 winrate-minute.ts）：
 *  - 候选日距结算日 D≤3 → period=1（1min，~4 交易日窗口）
 *  - 4≤D≤21 → period=5（5min，~21 交易日）
 *  - 22≤D≤32 → period=15（15min，~32 交易日，数据源最深的墙）
 *  - D>32 → 不拉取，直接降级 ambiguous_intraday（"超出分钟线窗口"）
 * 回退链：首选 period 拉不到候选日 → 试更粗 period（p1→p5→p15）→ 仍拉不到才降级。
 */
export type MinuteResolveStatus = 'pending' | 'resolved' | 'degraded';

export interface MinuteResolveMeta {
  /** 歧义候选日（sim ③ 首个可卖日双边触及的那天；也是分钟线切片定位日） */
  candidateDay: string;
  /** pending=待重试；resolved=已消解回填；degraded=永久降级（超窗口/超时效/无法定序） */
  status: MinuteResolveStatus;
  /** 初次选定的 period（按 D 边界），用于回退链与展示 */
  requiredPeriod?: 1 | 5 | 15;
  /** 首次进入 pending 的日期（时效判定基准；>30 交易日/42 自然日则放弃） */
  firstAttemptDate?: string;
  /** 降级 / 失败原因，如 "超出分钟线窗口"、"超出时效(>30交易日/42自然日)"、"1min无法消解" */
  note?: string;
  /** 消解后的具体卖出原因（status='resolved' 时填充） */
  resolvedReason?: SellReason;
}

/** 交易执行规则说明（UI 展示用：触发价 / 歧义 / 历史规则标识） */
export function tradeRuleNote(record: WinRateRecord): string {
  const sr = SELL_REASON_LABELS[record.trade.sellReason];
  const tp = tradeTriggerPrice(record);
  let s = sr;
  if (tp != null) s += `（触发价 ${tp.toFixed(2)}）`;
  if (record.trade.excludedFromStats) s += ' · 日K/分钟线歧义已排除分母';
  else if (record.trade.sellReason === 'ambiguous_intraday' || record.trade.sellReason === 'ambiguous_1min')
    s += ' · 无法判定盘中先后(计入)';
  // Plan A：分钟线消解回填（原 ambiguous_* → 具体原因），保留日K结算原值可追溯
  if (record.trade.minuteResolutionAudit) {
    const o = record.trade.minuteResolutionAudit.originalSellReason;
    s += ` · 分钟线消解(原:${SELL_REASON_LABELS[o] ?? o})`;
  }
  if (record.trade.ruleVersion === 'v1-legacy') s += ' · 历史规则记录';
  return s;
}

/**
 * 未成交记录的执行规则说明（UI 唯一出处，纯函数便于离线验收）。
 * 仅对 status==='invalid' 返回具体中文原因；其余返回 null，由调用方回退到 tradeRuleNote。
 * 注意：anomaly='unbuyable' 自「收窄 unbuyable」起仅表示停牌/退市/无行情，
 * 涨停封板未成交由 limit_up_filled_close（t_close）/ limit_up_unfilled（t_next_open 一字板）表达。
 */
export function tradeInvalidNote(record: WinRateRecord): string | null {
  if (record.trade.status !== 'invalid') return null;
  const a = record.trade.anomalies;
  if (a.includes('unbuyable')) return '无行情/停牌，不可买入，未成交';
  if (a.includes('limit_up_filled_close')) return '尾盘封板买不进，未成交';
  if (a.includes('limit_up_unfilled')) return '次日一字板无卖盘，未成交';
  if (a.includes('high_open_unfilled')) return '次日高开超出买入区间，未成交';
  if (a.includes('low_open_unfilled')) return '次日低开跌破买入区间，未成交';
  if (a.includes('high_close_unfilled') || a.includes('low_close_unfilled'))
    return '收盘价超出买入区间，未成交';
  return '未成交';
}

/** 交易状态中文文案（数据层 status 的 UI 唯一出处） */
export const TRADE_STATUS_LABELS: Record<TradeStatus, string> = {
  open: '持仓中',
  closed: '已平仓',
  invalid: '未成交',
  anomaly: '异常',
  empty: '空仓',
};

/**
 * 交易明细视图分类：在数据层 status 之上细分出「已记录/待买入」。
 * 仅用于展示层筛选与文案，**不写入 store、不改变 TradeStatus、不参与统计**。
 */
export type TradeViewCategory = TradeStatus | 'recorded';

/**
 * 交易明细 Tab 分类（UI 唯一判定口径，纯函数便于离线验收）。
 *  - open 且 buyPrice == null：记录已生成、买入动作尚未发生 → 'recorded'（已记录/待买入）
 *  - open 且 buyPrice != null：已成功买入、尚未卖出 → 'open'（持仓中）
 *  - 其余 closed / invalid / anomaly 原样返回；高开/封板等未成交保持归「未成交」
 *
 * 只划分 open 集合且互斥完备：recorded ∪ open 恰等于原 open 集合，不重不漏。
 * 统计层（winrate-stats 的 eligible）只取 closed，故本分类不影响胜率分母。
 */
export function tradeViewCategory(record: WinRateRecord): TradeViewCategory {
  if (record.trade.status === 'open' && record.trade.buyPrice == null) return 'recorded';
  return record.trade.status;
}

/** 明细表状态列文案（含视图分类 recorded）；Tab 标题用「已记录」，行内标签用「待买入」 */
export const TRADE_VIEW_STATUS_LABELS: Record<TradeViewCategory, string> = {
  ...TRADE_STATUS_LABELS,
  recorded: '待买入',
  empty: '无信号',
};

/** 信号强度来源（v1 取 StrategyHit.hitRatio，预留枚举便于后续切换） */
export type SignalStrengthSource = 'hitRatio';

/** 因子分解（ScoreResult.factors）；直接复用 strategy.ts 的类型，不另定义 */
import type { ScoreFactor } from './strategy';

/**
 * TradeRecord：单次模拟买入 → 卖出的执行明细。
 * 只增不改；状态为 closed 后不可再编辑。
 */
export interface TradeRecord {
  /** 买入日期 YYYY-MM-DD；T+1 实际可买日可能为记录日后首个交易日 */
  buyDate: string | null;
  /** 买入价（元）；记录时无成交模拟则为 null */
  buyPrice: number | null;
  /**
   * 买入时刻 HH:mm（仅盘中监控实时触发时写入，如 "09:45"）。
   * 日K兜底结算的买卖绝对不写此字段（留空）——分时图据此精确打点，无时间则不画，绝不造假。
   */
  buyTime?: string | null;
  /** 卖出日期 YYYY-MM-DD；未卖出为 null */
  sellDate: string | null;
  /** 卖出价（元）；未卖出为 null */
  sellPrice: number | null;
  /**
   * 卖出时刻 HH:mm（仅盘中监控实时触发时写入，如 "10:15"）。
   * 日K兜底结算的买卖绝对不写此字段（留空）。
   */
  sellTime?: string | null;
  /** 实际持有天数（交易日）；未平仓为 null */
  holdDays: number | null;
  /** 收益率 % = (sellPrice - buyPrice) / buyPrice * 100；未平仓为 null */
  returnPct: number | null;
  /** 卖出原因（v1 仅记录字段） */
  sellReason: SellReason;
  /** 交易状态 */
  status: TradeStatus;
  /** 异常标注（可叠加多条） */
  anomalies: WinRateAnomaly[];
  /** 是否由补记录流程产生（非应用打开时实时触发） */
  backfilled: boolean;
  /** 结算规则版本（v2-t1-fix 起）：区分旧规则（v1-legacy，目标价成交口径错误）与新规则 */
  ruleVersion?: string;
  /** 失效 / 排除原因说明（如旧规则记录标「目标价成交口径错误」） */
  invalidReason?: string;
  /**
   * 未成交判定日 YYYY-MM-DD（status==='invalid' 时由 simulateTrade 落盘）。
   * 取判定所用那根日 K 的 date：t_next_open=次日开盘高开/一字板日，t_close=记录日收盘封板/价格超区间日。
   * 可选字段：老数据（含记录生成阶段因无行情直接判 invalid 的记录）没有该字段，展示层须回退记录日 r.date。
   * 注意该日期历史上也存在 buyDate 里，但 buyDate 是「买入日期」语义，勿混用。
   */
  invalidDate?: string | null;
  /** 是否从胜率分母中排除（日K歧义等）：true=不计入胜率/盈亏比，但仍可在明细表查看 */
  excludedFromStats?: boolean;
  /** 分钟线歧义消解元数据（ambiguous_intraday / ambiguous_1min 待二次判定时填充；详见 MinuteResolveMeta） */
  minuteResolve?: MinuteResolveMeta;
  /**
   * 分钟线消解审计（Plan A：满足"记录可审计"合规）。
   * 当一笔 ambiguous_intraday / ambiguous_1min 记录经分钟线二次判定被回填为具体原因时，
   * 本字段保留【消解前的日K结算原值】+ 消解元信息，使 closed 记录的修改可追溯、原判定不丢失。
   * 原值（original*）取自日K结算时落库的 sellReason/sellPrice/returnPct/excludedFromStats；
   * resolvedAt 为消解执行时刻，version 为消解逻辑版本（= TRADE_RULE_VERSION）。
   * 若记录从未被分钟线消解（或本身非歧义记录），本字段为 null/undefined。
   */
  minuteResolutionAudit?: {
    originalSellReason: SellReason;
    originalSellPrice: number | null;
    originalReturnPct: number | null;
    originalExcludedFromStats: boolean;
    resolvedAt: string | null;
    version: string | null;
  } | null;
  /**
   * 是否由「盘中实时监控」（前端常驻 1min 引擎）平仓。
   * 透明度标记：详情页据此显示「盘中实时监控平仓」，与日K结算平仓区分；不改变已平仓本质。
   */
  monitorClosed?: boolean;
  /**
   * 是否由「盘中实时监控」触发买入（防重 + 透明度）。
   * 置 true 后，晚间日K结算（simulateTrade）锁定该买入价、跳过买入重算，
   * 保证不会二次买入或覆盖盘中真实触发价（用户拍板的防重标记）。
   */
  monitorBought?: boolean;
  /** 买入来源：intraday=盘中实时触发；daily_k=日K兜底结算；null / 缺省=尚未判定 */
  entrySource?: 'intraday' | 'daily_k' | null;
  /**
   * 盘中买入判定结果标记：
   *  - 'bought'：盘中已触发买入（配合 monitorBought）；
   *  - 'unfilled'：9:30 未成交 / 14:50 仍未触发，【软标记】（status 仍为 open），
   *    晚间日K兜底有权翻案重判，保证「绝对不漏票」；
   *  - null / 缺省：尚未做盘中判定（老记录 / 非盘中接管日）。
   * 注意：绝不落成终态 status='invalid'——settleOpenRecords 只处理 open，标 invalid 会永远无法翻案。
   */
  intradayEntryResolved?: 'bought' | 'unfilled' | null;
}

/** 价格/信号来源口径：区分盘中尾盘快照与未来收盘快照，统计层据此隔离，不可混算 */
export type PriceSource = 'intraday_late' | 'close';

/**
 * WinRateRecord：一条「战法信号 → 模拟交易」的完整记录。
 * 由记录引擎（P2）在应用打开时检查并补记录；P1 仅定义数据层。
 */
export interface WinRateRecord {
  /** 唯一 id（创建时生成，导入去重用） */
  id: string;
  /** 记录日期 YYYY-MM-DD（功能启用后的真实日期，不补伪造历史） */
  date: string;
  /** 战法 id（对应后端 STRATEGY_DEFS.id） */
  strategyId: string;
  /** 战法名称快照 */
  strategyName: string;
  /** 6 位代码 */
  code: string;
  /** 名称快照 */
  name: string;
  /** 确定性评分（ScoreResult.total）；拿不到为 null */
  determinismScore: number | null;
  /** 因子分解（ScoreResult.factors）历史快照；落库时一并保存，供 P5 单笔详情展示各因子贡献；旧记录缺省为 null */
  scoreFactors?: ScoreFactor[] | null;
  /** 信号强度（v1 取 StrategyHit.hitRatio）；拿不到为 null */
  signalStrength: number | null;
  /** 信号强度来源（v1 固定 'hitRatio'） */
  signalStrengthSource: SignalStrengthSource;
  /** 记录时价格（元）；拿不到为 null */
  recordedPrice: number | null;
  /** 【方案 D】14:57 复核确认的买入价；尾盘战法专用，缺失时回测回退日K收盘价 */
  entryPriceHint?: number | null;
  /** 买入区间（元）；拿不到为 null */
  buyLow: number | null;
  buyHigh: number | null;
  /** 买入区间空值原因（涨停 / 未命中战法 / 数据缺失），旧记录缺省 */
  buyBasis?: string | null;
  buyBlockedByLimitUp?: boolean;
  /** 记录日封板但计划顺延次日介入（次日区间已生成，不得判为整笔作废） */
  limitUpNextSession?: boolean;
  missing?: string[];
  /** 止损价（元）；拿不到为 null */
  stop: number | null;
  /** 目标价（元）；拿不到为 null */
  target1: number | null;
  target2: number | null;
  /** 持有周期（交易日），由战法 holding 推导；拿不到为 null */
  holdDays: { min: number; max: number } | null;
  /** T+1 可卖日期（A 股 T+1，首个可卖出交易日）；拿不到为 null */
  tPlus1SellDate: string | null;
  /** 买入时机：t_close=记录日收盘买入；t_next_open=记录日次日开盘买入（默认）；缺省按 t_next_open 处理 */
  buyTiming?: BuyTiming;
  /** 盘中买入风格（记录时快照自 winrate-config，与 buyTiming 互补、不取代）；老记录缺省按 daily_only */
  entryStyle?: EntryStyle;
  /**
   * 买入时间窗口快照（记录时取自 winrate-config 的战法配置）。
   * 盘中监控与日K兜底买入前必须校验触发时刻落在本窗口内；窗口外达成条件不买、留痕。
   * 老记录缺省为 null → 按 strategyId 查配置兜底；仍无配置则不限制（历史口径零回归）。
   */
  entryTimeWindow?: EntryTimeWindow | null;
  /**
   * 唯一允许盘中触发买入的日期（YYYY-MM-DD，用户拍板的日期锁）。
   *  - t_next_open：记录日之后的第一个交易日（nextTradingDateGuess 估算，节假日由日K兜底补位）；
   *  - t_close_or_next_open：顺延的次日（记录日尾盘买入交日K兜底，盘中只盯次日）；
   *  - t_close / daily_only：null（完全不参与盘中买入监控）。
   * 历史旧记录缺省为 null → 不参与盘中买入，零回归。
   */
  entryTargetDate?: string | null;
  /** 战法参数快照版本（对应 winrate-config 的 paramVersion） */
  paramVersion: string;
  /** 结算规则版本（v2-t1-fix 起）：标记该记录按哪版卖出判定口径生成 */
  ruleVersion?: string;
  /** 失效 / 排除原因说明（如旧规则记录标「目标价成交口径错误」） */
  invalidReason?: string;
  /** 是否由补记录流程产生 */
  backfilled: boolean;
  /** 记录时刻 ISO（含时分秒）；盘中尾盘快照 vs 收盘快照的区分依据 */
  recordedAt: string | null;
  /** 价格/信号来源口径：intraday_late=14:50-15:00 盘中尾盘快照；close=后端收盘快照（未来） */
  priceSource: PriceSource | null;
  /** 该记录所属战法当日命中样本是否不足（命中数 < RECORD_TOP_N=5）；统计层据此标记样本不足。默认 false */
  insufficientHits: boolean;
  /** 执行明细 */
  trade: TradeRecord;
}

/** priceSource 分口径统计（P3 新增）：同一战法下按数据来源拆出的两组独立统计 */
export interface PriceSourceBreakdown {
  /** 盘中尾盘快照（intraday_late）口径统计；无该来源记录为 null */
  intraday_late: WinRateStats | null;
  /** 收盘快照（close）口径统计；无该来源记录为 null */
  close: WinRateStats | null;
}

/** WinRateStats：单战法胜率聚合（P3/P5 页面用；P1 仅定义类型） */
export interface WinRateStats {
  strategyId: string;
  strategyName: string;
  /** 信号总数 */
  total: number;
  /** 已平仓数 */
  closed: number;
  /** 盈利数（returnPct > 0） */
  wins: number;
  /** 亏损数（returnPct <= 0） */
  losses: number;
  /** 胜率 = wins / closed；无平仓为 null */
  winRate: number | null;
  /** 平均收益率 %；无平仓为 null */
  avgReturnPct: number | null;
  /** 平均持有天数；无平仓为 null */
  avgHoldDays: number | null;
  /** 盈亏比（总盈利 / 总亏损绝对值）；无亏损为 null */
  profitFactor: number | null;
  /** 信号失效数（status==='invalid'；实盘买不进的记录） */
  invalidCount: number;
  /**
   * 买入执行率 = (total - invalidCount) / total；无记录为 null。
   * 衡量「选出来的票里有多少实盘真能买进」，只与能否买入有关：
   * 尚未结算的 open（已记录/持仓中）计入可执行，不因未平仓被误判为买不进。
   * 长期 < 0.2 说明该战法实盘几乎买不进，胜率再高也不可信。
   */
  executableRate: number | null;
  /** 异常标注数（含任意 anomaly 的记录数） */
  anomalyCount: number;
  /** 有效样本不足（closed < 10）标记；true 时胜率仅供参考 */
  insufficientSample: boolean;
  /** 最大回撤 %（基于该战法 closed 有效记录的累计收益曲线）；样本不足为 null */
  maxDrawdown: number | null;
  /** 命中样本不足（insufficientHits）记录数；供「样本不足命中占比」展示 */
  insufficientHitsCount: number;
  /** 最大单笔盈利 %（closed 有效记录中收益率最高的一笔；无盈利为 null） */
  maxProfitPct: number | null;
  /** 最大单笔亏损 %（closed 有效记录中收益率最低的一笔，为负值；无亏损为 null） */
  maxLossPct: number | null;
  /** 持有天数为空（未平仓/异常）的记录数；不计入持有周期分布，单独计数 */
  unbucketedCount: number;
  /** 因日K歧义（ambiguous_intraday）被排除出分母的记录数 */
  ambiguousExcluded: number;
  /** 歧义比例 = 全部 ambiguous_intraday 笔数 / 总记录数（>20% 提示胜率置信度低）；无记录为 null */
  ambiguityRate: number | null;
  /** 数据来源分口径统计（P3 新增）；intraday_late 与 close 不可混算，须分别查看 */
  priceSourceBreakdown?: PriceSourceBreakdown;
}

/** 生成记录唯一 id（优先 crypto.randomUUID，降级时间戳+随机） */
export function genWinRateRecordId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    /* ignore */
  }
  return `wr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 严格 T+1 卖出日期锁（用户拍板双条件；必须同时用于 useIntradayMonitor 的
 * getMonitable() 与 processCode() 两处，双保险防跨日误卖）。
 *  - 买入当日（today === buyDate）盘中哪怕触及止损也绝对禁止卖出；必须在 T+1 日及以后。
 *  - 第二条件兼容 tPlus1SellDate 已按真实交易日历回填的记录（停牌顺延 / 节假日）。
 */
export function canSellToday(record: WinRateRecord, today: string): boolean {
  const buyDate = record.trade.buyDate;
  // 第一道绝对锁：买入当日无论触及什么价位都禁止卖出，先看日期字符串本身。
  if (!buyDate || today <= buyDate) return false;
  // 第二道：tPlus1SellDate 缺失时按「跳过周末」的下一交易日兜底，
  // 绝不让缺失字段把 T+1 防线整体短路（2026-11-19 事故直接成因之一）。
  const sellFloor = record.tPlus1SellDate ?? nextTradingDateGuess(buyDate);
  return today >= sellFloor;
}

/**
 * 估算「记录日之后的第一个交易日」：跳过周六 / 周日，不处理法定节假日。
 * 记录时未来 K 线尚未产生，无法从行情精确取得；节假日错位由晚间日K兜底补位（不漏票）。
 * 仅作为 entryTargetDate 的 best-effort 锁定值；实际买入日以结算按真实 K 线重算为准。
 * 纯函数便于离线验收（不依赖交易日历 / API）。
 */
export function nextTradingDateGuess(date: string): string {
  const d = new Date(date + 'T00:00:00');
  if (Number.isNaN(d.getTime())) return date;
  do {
    d.setDate(d.getDate() + 1);
  } while (d.getDay() === 0 || d.getDay() === 6);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// ════════════════════════════════════════════════════════════════════════════
// 收盘快照（口径 A） payload 类型
// 后端 server/winrateSnapshot.mjs 落盘的数据形状；前端拉取后转为 WinRateRecord。
// priceSource 固定 'close'，与盘中尾盘快照（intraday_late）统计层隔离、不可混算。
// ════════════════════════════════════════════════════════════════════════════

/** 快照中的单条命中（由后端 projectHit 投影自 ScreenHit，剔除体积大的 indicators / conds） */
export interface WinRateSnapshotHit {
  fullCode: string;
  code: string;
  name: string;
  /** 记录时价格（收盘快照 = 当日收盘价） */
  price: number | null;
  limitUp: { isLimitUp: boolean };
  /** 确定性评分（ScoreResult.total） */
  determinismScore: number | null;
  /** 因子分解（ScoreResult.factors），供单笔详情展示各因子贡献 */
  scoreFactors: ScoreFactor[] | null;
  /** 命中战法（含 hitRatio），前端取本战法 signalStrength */
  strategies: { id: string; hitRatio: number }[];
  /** 买卖计划（买区间 / 止损 / 目标） */
  tradePlan: {
    buyLow: number | null;
    buyHigh: number | null;
    stop: number | null;
    target1: number | null;
    target2: number | null;
    /** 买入时机（收盘买入 / 次日开盘买入）；后端未下发时前端按策略配置回填 */
    buyTiming?: BuyTiming;
    /** 买入区间生成依据 / 空值原因（涨停、未命中战法、数据缺失） */
    buyBasis?: string | null;
    /** 记录日封板（仅表示记录日买不到，不代表交易作废） */
    buyBlockedByLimitUp?: boolean;
    /** 记录日封板但顺延次日介入（次日区间已生成，前端不得判为「涨停不可买入」） */
    limitUpNextSession?: boolean;
    /** 计划计算时缺失的输入字段清单 */
    missing?: string[];
  };
  /**
   * 【方案 D】14:57 复核确认的买入价（元）。仅尾盘类战法（隔夜持股）由后端写入：
   * 14:55 扫描出候选 → 14:57 用分钟线复核价格仍在 [buyLow,buyHigh] 内才成交并落此价。
   * 缺失（老快照 / 其他战法）时回测按日K收盘价口径，零回归。
   */
  entryPriceHint?: number | null;
  /** 14:57 复核取价来源：14:56_close / 14:57_open / quote_fallback（审计用） */
  entryPriceSource?: string | null;
  /** 14:55 选中但 14:57 复核未成交（价格跌出下限 / 涨破上限 / 停牌） */
  unfilled?: boolean;
  /** 未成交原因（人类可读，供审计展示） */
  unfilledReason?: string | null;
}

/** 快照中单个战法的命中集合 */
export interface WinRateSnapshotStrategy {
  strategyId: string;
  strategyName: string;
  /** 该战法当日命中数 < TOP_N（样本不足）；统计层据此标记样本不足 */
  insufficientHits: boolean;
  hits: WinRateSnapshotHit[];
}

/** 单日收盘快照（data/snapshots/YYYY-MM-DD.json 的内容） */
export interface WinRateSnapshot {
  date: string;
  generatedAt: string;
  priceSource: 'close';
  topN: number;
  strategies: WinRateSnapshotStrategy[];
}

// ════════════════════════════════════════════════════════════════════════════
// 占位记录（用户拍板）：区分「跑过但没票」与「当天软件没跑」，两者都仅供审计展示。
//  - no_signal：status='empty'，每个 0 命中战法一条
//  - snapshot_missing：status='anomaly'，每个无快照交易日一条
// 共同约束：五价全 null、不进统计、不进结算（结算/监控只筛 status==='open'）。
// ════════════════════════════════════════════════════════════════════════════

export type PlaceholderKind = 'no_signal' | 'snapshot_missing';

/** 返回占位类型；普通记录返回 null。展示层与统计层共用，避免两处口径漂移。 */
export function placeholderKind(record: WinRateRecord): PlaceholderKind | null {
  if (record.trade.status === 'empty') return 'no_signal';
  if (record.trade.anomalies.includes('snapshot_missing')) return 'snapshot_missing';
  return null;
}

export function isPlaceholderRecord(record: WinRateRecord): boolean {
  return placeholderKind(record) !== null;
}

/**
 * 【空仓占位展示生命周期】no_signal 在「已记录」Tab 的隐藏截止时间：T+1 交易日 17:00。
 * 复用 nextTradingDateGuess（跳过周末；不处理法定节假日，前端无日历时的既定近似）：
 *  - 周一~周四：次日 17:00
 *  - 周五：下周一 17:00（整个周末继续展示）
 * 用本地时区构造，避开 UTC 偏移；非法日期回退 new Date(0)（视为已过期，保守隐藏）。
 */
export function noSignalExpiryAt(date: string): Date {
  const next = nextTradingDateGuess(date);
  if (!next || next === date) return new Date(0);
  const parts = next.split('-').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return new Date(0);
  return new Date(parts[0], parts[1] - 1, parts[2], 17, 0, 0, 0);
}

/**
 * 「已记录」Tab 是否应展示该记录：
 *  - 非 no_signal（普通记录 / snapshot_missing）恒 true，不受时间限制；
 *  - no_signal 仅在 [记录日, T+1 17:00) 内可见，到点即从已记录 Tab 隐藏。
 * 注意：「全部」Tab 不调用本函数，占位记录在那里永久保留供回溯。
 */
export function isRecordedTabVisible(record: WinRateRecord, now: Date = new Date()): boolean {
  if (placeholderKind(record) !== 'no_signal') return true;
  return now.getTime() < noSignalExpiryAt(record.date).getTime();
}

/**
 * 从记录集合提取「已有真实交易记录」的日期集合。
 * 占位记录（no_signal / snapshot_missing）不算：否则某日只有占位时，
 * backfillCloseSnapshots 会误判该日已补拉完成，真实快照永远补不进来（漏票）。
 */
export function realRecordDates(records: WinRateRecord[]): Set<string> {
  return new Set(
    (Array.isArray(records) ? records : [])
      .filter((r) => !isPlaceholderRecord(r))
      .map((r) => r.date),
  );
}

export interface MakePlaceholderOptions {
  date: string;
  kind: PlaceholderKind;
  strategyId: string;
  strategyName: string;
  priceSource: PriceSource;
  backfilled: boolean;
  recordedAt: string;
  buyTiming?: BuyTiming;
  entryStyle?: EntryStyle;
  entryTimeWindow?: EntryTimeWindow | null;
  holdDays?: { min: number; max: number } | null;
  paramVersion?: string;
}

/** 构造占位记录：不写任何行情/买卖价，绝不用占位值冒充真实数据。 */
export function makePlaceholderRecord(o: MakePlaceholderOptions): WinRateRecord {
  const isNoSignal = o.kind === 'no_signal';
  const trade: TradeRecord = {
    buyDate: null,
    buyPrice: null,
    sellDate: null,
    sellPrice: null,
    holdDays: null,
    returnPct: null,
    sellReason: 'unknown',
    status: isNoSignal ? 'empty' : 'anomaly',
    anomalies: [o.kind],
    backfilled: o.backfilled,
  };
  return {
    id: genWinRateRecordId(),
    date: o.date,
    strategyId: o.strategyId,
    strategyName: o.strategyName,
    code: 'NONE',
    name: isNoSignal ? '空仓' : '快照缺失',
    determinismScore: null,
    scoreFactors: null,
    signalStrength: null,
    signalStrengthSource: 'hitRatio',
    recordedPrice: null,
    buyLow: null,
    buyHigh: null,
    stop: null,
    target1: null,
    target2: null,
    holdDays: o.holdDays ?? null,
    tPlus1SellDate: null,
    buyTiming: o.buyTiming,
    entryStyle: o.entryStyle,
    entryTimeWindow: o.entryTimeWindow ?? null,
    entryTargetDate: null,
    paramVersion: o.paramVersion ?? '',
    backfilled: o.backfilled,
    recordedAt: o.recordedAt,
    priceSource: o.priceSource,
    insufficientHits: false,
    trade,
  };
}
