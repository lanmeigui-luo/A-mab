"""
通达信直连行情服务（Python，端口 8789）—— eltdx 版

为什么要有这个服务：
  WorkBuddy 的「通达信 MCP」工具只在会话内有效，常驻的 Node 服务拿不到。
  本服务用 eltdx（适配新协议的通达信行情客户端）直连通达信行情服务器，
  不依赖任何会话、不依赖 OAuth，Node 侧可把通达信当真正的数据源。

底层库迁移（2026-12-02）：
  - 旧实现用 pytdx，2026-12-02 实测其行情接口全面失效：
    get_security_quotes 返回空数组、get_security_bars 抛 TdxFunctionCallError，
    仅 xdxr 可用；8 台国泰君安服务器在 eltdx 探测下仍存活（20-37ms），
    证明是 pytdx 协议失效而非服务器下线。
  - 换用 eltdx 3.3.7（官方 PyPI，清华镜像无此包），实测：
    probe_hosts 46/46 存活、1min/日K 真实数据、五档结构完整（盘前值为0属正常）、
    bars.get 原生支持 qfq/hfq 复权。
  - 服务进程用隔离 venv 的 python：C:/Users/tony/.workbuddy/binaries/python/envs/default/Scripts/python.exe
    （见 scripts/run-tdx.mjs 的解释器解析）。

设计原则（与项目一致）：
  - 只转发真实返回，不做补值或模拟
  - 失败返回 ok=false + reason，由 Node 侧降级到腾讯/新浪
  - 慢操作走缓存
  - HTTP 接口路径与返回字段保持与旧版一致（Node sources/tdx.mjs 零改动）
"""

import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

try:
    import eltdx
except ImportError:
    print("eltdx 未安装，请先 pip install eltdx（官方 PyPI：pip install eltdx -i https://pypi.org/simple）", file=sys.stderr)
    sys.exit(1)

PORT = int(os.environ.get("TDX_PORT", "8789"))

# 连接池规模（D2 拍板：先维持 12；eltdx 探测出 46 台可用服务器，后续可按需扩）
POOL_SIZE = int(os.environ.get("TDX_POOL_SIZE", "12"))
# 探测开关：默认开，用 eltdx 内置服务器列表自动探测可用主站
PROBE_HOSTS = os.environ.get("TDX_PROBE_HOSTS", "1") != "0"
# 旧 pytdx 实测过的国泰君安组，作为 probe 的补充候选（并存而非依赖）
EXTRA_HOSTS = [
    "117.34.114.16:7709", "117.34.114.18:7709", "117.34.114.13:7709",
    "117.34.114.17:7709", "117.34.114.27:7709", "117.34.114.14:7709",
    "117.34.114.15:7709", "117.34.114.20:7709",
]

# 对外周期名 → eltdx period 名
# eltdx 实测：day/week/month/5min/15min/30min/60min/1min（注意是 '1min' 不是 'm1'）
PERIOD_MAP = {
    "day": "day", "week": "week", "month": "month",
    "m1": "1min", "1min": "1min",
    "m5": "5min", "5min": "5min",
    "m15": "15min", "15min": "15min",
    "m30": "30min", "30min": "30min",
    "m60": "60min", "60min": "60min",
}

# eltdx 接受带前缀 fullCode（sh/sz/bj）或裸代码，内部自动识别市场。
# 北交所 920 号段实测 bj920002 与裸 920002 都能正确解析（market_id=2）。
def normalize_code(full):
    """sh600519 / 600519 / bj920002 → eltdx 接受的 full_code 字符串"""
    s = str(full or "").strip()
    if s[:2].lower() in ("sh", "sz", "bj"):
        return s[:2].lower() + s[2:]
    # 裸代码：按首位推断前缀（920 北交所新号段、4/8 老北交所、6/9 沪、其余深）
    c = s[-6:]
    if c.startswith(("4", "8", "92")):
        return "bj" + c
    if c.startswith(("6", "9")):
        return "sh" + c
    return "sz" + c


def market_of(full):
    """对外 market 字段：1=沪 0=深 2=北（与旧版 Node 契约一致）"""
    s = normalize_code(full)
    return {"sh": 1, "sz": 0, "bj": 2}.get(s[:2], 0)


# ---------- eltdx 客户端（单例） ----------
def _build_client():
    kwargs = dict(
        pool_size=POOL_SIZE,
        timeout=6.0,
        heartbeat_interval=30.0,
    )
    if PROBE_HOSTS:
        # probe_hosts=True 让客户端内部自动探测 eltdx 内置服务器列表；
        # 同时把旧 pytdx 验证过的国泰君安组并入候选，提升冗余。
        kwargs["probe_hosts"] = True
        kwargs["probe_timeout"] = 1.2
        kwargs["probe_workers"] = 32
    try:
        import eltdx.hosts as H
        candidates = list(H.DEFAULT_HOSTS) + list(H.FALLBACK_HOSTS) + EXTRA_HOSTS
        seen = set()
        candidates = [h for h in candidates if not (h in seen or seen.add(h))]
        kwargs["hosts"] = candidates
    except Exception:
        pass  # 拿不到 host 列表时让 from_hosts 用默认
    return eltdx.TdxClient.from_hosts(**kwargs)


client = _build_client()
_stats_lock = threading.Lock()
_stats = {"connects": 1, "reconnects": 0, "errors": 0}


def health_payload():
    """健康检查：ping + 一只样本报价（复用 /health 契约字段）"""
    t0 = time.time()
    reason = None
    sample = None
    try:
        ping = client.ping()
        if not ping:
            reason = "ping 无响应"
    except Exception as e:
        reason = "%s: %s" % (type(e).__name__, str(e)[:120])
    if reason is None:
        try:
            snap = client.quotes.get_snapshots("sh600519")
            arr = list(snap) if snap else []
            if arr:
                sample = _norm_quote(arr[0], "sh600519")
            else:
                reason = "样本报价为空"
        except Exception as e:
            reason = "%s: %s" % (type(e).__name__, str(e)[:120])
    with _stats_lock:
        st = dict(_stats)
    return {
        "ok": reason is None,
        "reason": reason,
        "port": PORT,
        "poolSize": POOL_SIZE,
        "server_count": getattr(client, "server_count", None),
        "stats": st,
        "sample": sample,
        "elapsedMs": int((time.time() - t0) * 1000),
        "time": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }


# ---------- 字段归一化（保持 Node 契约） ----------
def _qlevel(level):
    """eltdx QuoteLevel → 对外标量"""
    if level is None:
        return None, None
    return getattr(level, "price", None), getattr(level, "volume", None)


def _norm_quote(s, full_code):
    """eltdx QuoteSnapshot → 与腾讯源一致的字段命名（含五档）"""
    if not s:
        return None
    price = getattr(s, "last_price", None)
    last = getattr(s, "pre_close_price", None)
    # 盘前 price=0 是正常（无当日成交），对外保持 0 原值不伪造。
    # 但 change/changePct 必须由 eltdx 直供字段取；盘前 eltdx 给的是 0-昨收 的伪值，
    # 此时应置 null（未产生成交=涨跌幅无意义），绝不能给出 -100% 这种误导值。
    raw_change = getattr(s, "change", None)
    raw_pct = getattr(s, "change_pct", None)
    no_trade = price is not None and price == 0
    change = None if no_trade else raw_change
    change_pct = None if no_trade else raw_pct
    vol = getattr(s, "total_hand", None)      # 手
    amount = getattr(s, "amount", None)       # 元
    market_id = getattr(s, "market_id", None)
    market_str = {1: "sh", 0: "sz", 2: "bj"}.get(market_id, normalize_code(full_code)[:2])
    bid = list(getattr(s, "buy_levels", ()) or ())
    ask = list(getattr(s, "sell_levels", ()) or ())
    bidask = {}
    for i in range(5):
        bp, bv = _qlevel(bid[i] if i < len(bid) else None)
        ap, av = _qlevel(ask[i] if i < len(ask) else None)
        bidask["bid%d" % (i + 1)] = bp
        bidask["bidVol%d" % (i + 1)] = bv
        bidask["ask%d" % (i + 1)] = ap
        bidask["askVol%d" % (i + 1)] = av
    return {
        "fullCode": full_code,
        "code": getattr(s, "code", None),
        "market": market_str,
        "price": price,
        "prevClose": last,
        "open": getattr(s, "open_price", None),
        "high": getattr(s, "high_price", None),
        "low": getattr(s, "low_price", None),
        "volume": vol,
        "amountYuan": amount,
        "amountWan": amount / 10000 if amount else None,
        "change": change,
        "changePct": change_pct,
        "servertime": _time_raw_to_str(getattr(s, "time_raw", None)),
        "bidAsk": bidask,
        # 换手率/市值/PE：通达信行情接口不直接给，标 None 不用假值
        "turnoverRate": None,
        "floatMvYi": None,
        "pe": None,
        "missing": ["换手率", "流通市值", "PE（通达信行情接口不提供，需其他源补充）"],
    }


def _time_raw_to_str(v):
    """eltdx time_raw（如 8451601 = 08:45:16）→ 'HH:MM:SS'；无法解析返回 None"""
    try:
        n = int(v)
        h = n // 1000000
        m = (n // 10000) % 100
        sec = (n // 100) % 100
        if 0 <= h <= 23 and 0 <= m <= 59 and 0 <= sec <= 59:
            return "%02d:%02d:%02d" % (h, m, sec)
    except Exception:
        pass
    return None


# ---------- 业务函数 ----------
def fetch_quotes(full_codes):
    """批量报价（eltdx 内部连接池并发，单请求可带多只）"""
    t0 = time.time()
    try:
        codes = [normalize_code(c) for c in full_codes]
        snaps = client.quotes.get_snapshots(codes)
        arr = list(snaps) if snaps else []
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "%s: %s" % (type(e).__name__, str(e)[:200]), "rows": []}
    # 按 full_code 对齐（eltdx 返回顺序可能与入参不同）
    by_code = {}
    for s in arr:
        fc = getattr(s, "full_code", None) or (
            (getattr(s, "exchange", "") or "") + (getattr(s, "code", "") or "")
        )
        if fc:
            by_code[fc.lower()] = s
    rows = []
    for orig, norm in zip(full_codes, codes):
        s = by_code.get(norm.lower()) or (arr[0] if len(arr) == 1 else None)
        q = _norm_quote(s, orig)
        if q:
            rows.append(q)
    return {
        "ok": len(rows) > 0,
        "rows": rows,
        "count": len(rows),
        "requested": len(full_codes),
        "elapsedMs": int((time.time() - t0) * 1000),
        "server": "通达信行情服务器（eltdx 直连）",
        "sourceLabel": "通达信（eltdx 直连）",
    }


def fetch_depth(full_code):
    """真实五档（独立端点，供打板封单金额专用）"""
    t0 = time.time()
    try:
        page = client.quotes.get_depth(normalize_code(full_code))
        records = list(getattr(page, "records", ()) or ())
        if not records:
            return {"ok": False, "reason": "五档返回空", "rows": []}
        r = records[0]
        bid = list(getattr(r, "buy_levels", ()) or ())
        ask = list(getattr(r, "sell_levels", ()) or ())
        levels = []
        for i in range(5):
            bp, bv = _qlevel(bid[i] if i < len(bid) else None)
            ap, av = _qlevel(ask[i] if i < len(ask) else None)
            levels.append({"level": i + 1, "bid": bp, "bidVol": bv, "ask": ap, "askVol": av})
        return {
            "ok": True,
            "code": full_code,
            "lastPrice": getattr(r, "last_price", None),
            "levels": levels,
            "elapsedMs": int((time.time() - t0) * 1000),
            "source": "tdx",
        }
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "%s: %s" % (type(e).__name__, str(e)[:200]), "rows": []}


def fetch_kline(full_code, period="day", count=120, adjust="none"):
    """K 线。eltdx 原生支持 qfq/hfq 复权；失败时降级不复权并如实标注。"""
    t0 = time.time()
    p = PERIOD_MAP.get(period, "day")
    adj = adjust if adjust in ("none", "qfq", "hfq") else "none"
    try:
        series = client.bars.get(normalize_code(full_code), period=p, count=count, adjust=adj)
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "通达信 K 线取数失败：%s: %s" % (type(e).__name__, str(e)[:200])}

    adjust_used = adj
    adjust_note = None
    if adj in ("qfq", "hfq") and p != "day":
        # 分钟线原生复权不可用 → 明确标注不复权（不硬凑）
        adjust_used = "none"
        adjust_note = "分钟线原生不支持复权，本次返回不复权（除权日附近需谨慎）"

    bars = list(getattr(series, "bars", ()) or ())
    rows = []
    for b in bars:
        dt = getattr(b, "time", None)
        dt_str = dt.strftime("%Y-%m-%d %H:%M:%S") if hasattr(dt, "strftime") else str(dt or "")
        rows.append({
            "date": dt_str[:10],
            "datetime": dt_str,
            "open": getattr(b, "open", None),
            "close": getattr(b, "close", None),
            "high": getattr(b, "high", None),
            "low": getattr(b, "low", None),
            "volume": getattr(b, "volume_lots", None),   # 手（eltdx 已归一）
            "amount": getattr(b, "amount", None),        # 元
        })
    if adj in ("qfq", "hfq") and adjust_note is None:
        adjust_note = "复权由 eltdx 原生直供（qfq/hfq scale+offset，非本机自算）"
    return {
        "ok": len(rows) > 0,
        "rows": rows,
        "count": len(rows),
        "period": period,
        "fq": adjust_used,
        "fqNote": adjust_note,
        "elapsedMs": int((time.time() - t0) * 1000),
        "source": "tdx",
        "sourceLabel": "通达信（eltdx 直连）",
    }


def fetch_intraday(full_code, count=60):
    """当日分时序列：用 5 分钟 K 线回溯，算累计均价（旧口径保持）"""
    t0 = time.time()
    try:
        series = client.bars.get(normalize_code(full_code), period="5min", count=count)
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "通达信分时取数失败：%s: %s" % (type(e).__name__, str(e)[:200])}
    rows = []
    cum_vol_hand = 0.0
    cum_amount = 0.0
    for b in list(getattr(series, "bars", ()) or ()):
        dt = getattr(b, "time", None)
        dt_str = dt.strftime("%Y-%m-%d %H:%M:%S") if hasattr(dt, "strftime") else str(dt or "")
        vol_hand = float(getattr(b, "volume_lots", 0) or 0)   # eltdx 已是手
        amount = float(getattr(b, "amount", 0) or 0)
        cum_vol_hand += vol_hand
        cum_amount += amount
        cum_avg = (cum_amount / (cum_vol_hand * 100.0)) if cum_vol_hand > 0 else None
        rows.append({
            "date": dt_str[:10],
            "time": dt_str[11:16] if len(dt_str) >= 16 else "",
            "datetime": dt_str,
            "open": getattr(b, "open", None),
            "close": getattr(b, "close", None),
            "high": getattr(b, "high", None),
            "low": getattr(b, "low", None),
            "volume": vol_hand,
            "amount": amount,
            "cumAvg": cum_avg,
            "cumVol": cum_vol_hand,
        })
    # 只保留最后一个交易日的 bar
    if rows:
        last_date = rows[-1]["date"]
        rows = [r for r in rows if r["date"] == last_date]
    return {
        "ok": len(rows) > 0,
        "rows": rows,
        "count": len(rows),
        "date": rows[-1]["date"] if rows else None,
        "dayAvg": rows[-1]["cumAvg"] if rows else None,
        "elapsedMs": int((time.time() - t0) * 1000),
        "source": "tdx",
        "sourceLabel": "通达信（5 分钟序列）",
    }


def compute_intraday_vol_ratio(bars, now_minutes=None, compare_days=5):
    """
    【2026-12-02 真实量比】当前分钟均量 / 过去 N 日【同时段】均量（纯函数）。

    bars: 1min bar 列表（含当日，元素有 date/time/volume），升序。
    实现口径：
      - 当日截至 now_minutes 的分钟均量 = 当日累计成交量 / 当日已过分钟数；
      - 过去 compare_days 个交易日，各自截至同一时刻的分钟均量，再取平均；
      - 比值 = 当日均量 / 过去同时段均量。
    数据不足（历史交易日 <1 或当日无成交）→ 返回 None，不硬凑。
    """
    from collections import defaultdict
    by_day = defaultdict(list)
    for b in bars:
        d = getattr(b, "date", None) or str(getattr(b, "time", ""))[:10]
        t = getattr(b, "time", None)
        tm = t.strftime("%H:%M") if hasattr(t, "strftime") else str(t or "")[-5:-3] + ":" + str(t or "")[-2:]
        try:
            hh, mm = int(tm[:2]), int(tm[3:5])
        except Exception:
            continue
        vol = float(getattr(b, "volume_lots", 0) or 0)
        by_day[str(d)[:10]].append((hh * 60 + mm, vol))
    days = sorted(by_day.keys())
    if len(days) < 2:
        return None
    today = days[-1]
    cur_mins = now_minutes if now_minutes is not None else max(m for m, _ in by_day[today])
    # 当日截至 cur_mins 的均量
    cur_vols = [v for m, v in by_day[today] if m <= cur_mins]
    cur_minutes = len([m for m, _ in by_day[today] if m <= cur_mins])
    if not cur_vols or cur_minutes == 0:
        return None
    cur_avg = sum(cur_vols) / cur_minutes
    # 过去 N 日同时段均量
    hist_avgs = []
    for d in days[-1 - compare_days:-1]:
        hv = [v for m, v in by_day[d] if m <= cur_mins]
        hm = len([m for m, _ in by_day[d] if m <= cur_mins])
        if hv and hm > 0:
            hist_avgs.append(sum(hv) / hm)
    if not hist_avgs:
        return None
    hist_avg = sum(hist_avgs) / len(hist_avgs)
    if hist_avg <= 0:
        return None
    return cur_avg / hist_avg


def fetch_volratio(full_code, now_minutes=None, compare_days=5):
    """真实同时段量比（通过 eltdx 一次拉多日 1min K 线计算）"""
    t0 = time.time()
    try:
        series = client.bars.get(normalize_code(full_code), period="1min", count=700)
        bars = list(getattr(series, "bars", ()) or ())
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "%s: %s" % (type(e).__name__, str(e)[:200])}
    ratio = compute_intraday_vol_ratio(bars, now_minutes, compare_days)
    return {
        "ok": ratio is not None,
        "ratio": ratio,
        "reason": None if ratio is not None else "分钟线历史不足，无法算同时段量比",
        "bars": len(bars),
        "elapsedMs": int((time.time() - t0) * 1000),
        "source": "tdx",
    }


def fetch_finance(full_code):
    """财务概览，核心是 ipo_date（次新股硬排除）"""
    try:
        batch = client.corporate.finance_batch([normalize_code(full_code)])
        recs = list(getattr(batch, "records", ()) or ())
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "%s: %s" % (type(e).__name__, str(e)[:200])}
    if not recs:
        return {"ok": False, "reason": "财务数据为空"}
    r = recs[0]
    ipo = getattr(r, "ipo_date", None)
    ipo_str = ipo.strftime("%Y-%m-%d") if hasattr(ipo, "strftime") else (str(ipo)[:10] if ipo else None)
    upd = getattr(r, "updated_date", None)
    return {
        "ok": True,
        "ipoDate": ipo_str,
        "floatShares": getattr(r, "liu_tong_gu_ben_raw_float", None),
        "totalShares": getattr(r, "zong_gu_ben_raw_float", None),
        "industry": getattr(r, "industry", None) or getattr(r, "industry_raw", None),
        "updatedDate": upd.strftime("%Y-%m-%d") if hasattr(upd, "strftime") else (str(upd)[:10] if upd else None),
    }


def fetch_xdxr(full_code):
    """除权除息因子（eltdx adjustment_factors → 兼容旧字段名）"""
    try:
        resp = client.corporate.adjustment_factors(normalize_code(full_code))
        items = list(getattr(resp, "items", ()) or ())
    except Exception as e:
        with _stats_lock:
            _stats["errors"] += 1
        return {"ok": False, "reason": "%s: %s" % (type(e).__name__, str(e)[:200])}
    rows = []
    for it in items:
        d = getattr(it, "date", None)
        if not d:
            continue
        rows.append({
            "year": d.year, "month": d.month, "day": d.day,
            "category": 1, "name": "除权除息",
            "qfqScale": getattr(it, "qfq_scale", None),
            "qfqOffset": getattr(it, "qfq_offset", None),
            "hfqScale": getattr(it, "hfq_scale", None),
            "hfqOffset": getattr(it, "hfq_offset", None),
        })
    return {"ok": True, "rows": rows, "count": len(rows)}


# ---------- HTTP ----------
_cache = {}
_cache_lock = threading.Lock()


def cached(key, ttl, producer):
    now = time.time()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and now - hit["at"] < ttl:
            return {**hit["data"], "cached": True}
    data = producer()
    with _cache_lock:
        _cache[key] = {"at": now, "data": data}
    return {**data, "cached": False}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _send(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False, default=str).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        try:
            if u.path == "/health":
                self._send(health_payload())
            elif u.path == "/quotes":
                codes = (q.get("codes") or [""])[0]
                arr = [c for c in codes.split(",") if c]
                if not arr:
                    return self._send({"ok": False, "reason": "缺少 codes"}, 400)
                self._send(cached("q:" + ",".join(arr), 2, lambda: fetch_quotes(arr)))
            elif u.path == "/depth":
                code = (q.get("code") or [""])[0]
                if not code:
                    return self._send({"ok": False, "reason": "缺少 code"}, 400)
                self._send(cached("d:" + code, 2, lambda: fetch_depth(code)))
            elif u.path == "/kline":
                code = (q.get("code") or [""])[0]
                period = (q.get("period") or ["day"])[0]
                count = min(int((q.get("count") or ["120"])[0]), 800)
                adjust = (q.get("adjust") or ["none"])[0]
                if adjust not in ("none", "qfq", "hfq"):
                    adjust = "none"
                if not code:
                    return self._send({"ok": False, "reason": "缺少 code"}, 400)
                self._send(cached("k:%s:%s:%d:%s" % (code, period, count, adjust), 10,
                                  lambda: fetch_kline(code, period, count, adjust)))
            elif u.path == "/xdxr":
                code = (q.get("code") or [""])[0]
                if not code:
                    return self._send({"ok": False, "reason": "缺少 code"}, 400)
                self._send(cached("x:" + code, 3600, lambda: fetch_xdxr(code)))
            elif u.path == "/intraday":
                code = (q.get("code") or [""])[0]
                count = min(int((q.get("count") or ["60"])[0]), 400)
                if not code:
                    return self._send({"ok": False, "reason": "缺少 code"}, 400)
                self._send(cached("i:%s:%d" % (code, count), 20,
                                  lambda: fetch_intraday(code, count)))
            elif u.path == "/volratio":
                code = (q.get("code") or [""])[0]
                if not code:
                    return self._send({"ok": False, "reason": "缺少 code"}, 400)
                try:
                    nm = int((q.get("now_minutes") or ["0"])[0]) or None
                except Exception:
                    nm = None
                try:
                    cd = min(int((q.get("compare_days") or ["5"])[0]), 10)
                except Exception:
                    cd = 5
                self._send(cached("vr:%s:%s:%d" % (code, nm, cd), 20,
                                  lambda: fetch_volratio(code, nm, cd)))
            elif u.path == "/finance":
                code = (q.get("code") or [""])[0]
                if not code:
                    return self._send({"ok": False, "reason": "缺少 code"}, 400)
                self._send(cached("f:" + code, 86400, lambda: fetch_finance(code)))
            else:
                self._send({"ok": False, "reason": "未知路径 " + u.path}, 404)
        except Exception as e:
            self._send({"ok": False, "reason": "%s: %s" % (type(e).__name__, str(e)[:200])}, 500)


if __name__ == "__main__":
    import argparse
    _ap = argparse.ArgumentParser()
    _ap.add_argument("--port", type=int, default=None)
    _args = _ap.parse_known_args()[0]
    PORT = _args.port if _args.port is not None else int(os.environ.get("TDX_PORT", "8789"))
    httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    _actual = httpd.server_address[1]
    print("PORT=%d" % _actual, flush=True)
    print("[tdx] starting on %d, eltdx %s, pool=%d, probe=%s" %
          (_actual, eltdx.__version__, POOL_SIZE, PROBE_HOSTS), flush=True)
    httpd.serve_forever()
