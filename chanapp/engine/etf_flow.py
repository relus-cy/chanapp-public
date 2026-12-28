"""核心宽基 ETF（汇金池）盘中脉冲放量与盘后官方份额净申赎双层联动（显示层，不经 K 线事实库）。

双层结构：
1. 盘中层（T+0）：
   - 全池 35 只宽基 ETF 批量快照（东财 ulist.np/get 主源 / 腾讯 qt.gtimg.cn 备源，15 秒 TTL）；
   - 各宽基组旗舰锚点 ETF 近 5 日 1 分钟分时对比（东财 trends2/get 主源 / 腾讯 fdays 备源，60 秒 TTL），
     检测脱离日内季节性的 3 分钟去季节化 RVOL 护盘放量脉冲，并计算全池同时点累计成交放大倍数。
2. 盘后份额层（T 晚 / T+1，历史覆盖 2021-08-12 至今）：
   - 沪市官方每日 ETF 规模（query.sse.com.cn，万份 → 份；最新已完成交易日缺失时以东财 stock/get f84 防陈旧兜底）；
   - 深市官方每日基金规模（www.szse.cn scsj_fund_jjgm SHOWTYPE=xlsx，标准库 zipfile+ElementTree 流式解析，份）；
   - 基金历史单位净值（fund.eastmoney.com/pingzhongdata/{code}.js Data_netWorthTrend，元/份）；
   - 公式：当日净申赎(亿元) = (T日总份额 - T-1日总份额) * T日单位净值 / 1e8，内置份额拆分/合并折算归零，
     并按沪深两市共同已披露同步日（sync_date）截断对齐。
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import io
import json
import logging
import math
from pathlib import Path
import random
import re
import statistics
import threading
import time
from typing import Callable
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from zoneinfo import ZoneInfo

from . import cache_store, swr
from .feeds.throttle import throttle as _throttle_fn

log = logging.getLogger(__name__)

_TZ = ZoneInfo("Asia/Shanghai")

HIST_START_DATE = "2021-08-12"
SNAPSHOT_TTL_S = 15.0
TRENDS_TTL_S = 60.0
PUSH2HIS_THROTTLE_S = 0.6
HIS_BACKOFF_SCHEDULE: tuple[float, ...] = (60.0, 300.0, 900.0, 1800.0)
MAX_HIST_DAYS = 5
TARGET_HIST_DAYS = 4
MIN_ROLLOVER_SLOTS = 235
MAX_LIVE_GAP_SLOTS = 2
_SAMPLER_TICK_S = 15.0
_DISK_SAVE_INTERVAL_S = 60.0
DAILY_SYNCED_TTL_S = 6 * 3600.0
DAILY_PENDING_TTL_S = 900.0
DAILY_FORCE_MIN_S = 30.0

ETF_RVOL_TH = 2.4
ETF_ACCEL_TH = 1.55
ETF_MIN_W3_YI = 1.2
ETF_SURGE_COOLDOWN = 5

SLOTS: tuple[str, ...] = tuple(
    [f"{m // 60:02d}:{m % 60:02d}" for m in range(9 * 60 + 30, 11 * 60 + 31)]
    + [f"{m // 60:02d}:{m % 60:02d}" for m in range(13 * 60 + 1, 15 * 60 + 1)]
)
SLOT_INDEX: dict[str, int] = {hm: i for i, hm in enumerate(SLOTS)}

# (group_id, group_name, em_index_secid, tc_index_code, index_name)
GROUP_SPECS: tuple[tuple[str, str, str, str, str], ...] = (
    ("hs300", "沪深300", "1.000300", "sh000300", "沪深300"),
    ("zz1000", "中证1000", "1.000852", "sh000852", "中证1000"),
    ("sz50", "上证50", "1.000016", "sh000016", "上证50"),
    ("zz500", "中证500", "1.000905", "sh000905", "中证500"),
    ("cyb", "创业板", "0.399006", "sz399006", "创业板指"),
    ("kc50", "科创50", "1.000688", "sh000688", "科创50"),
    ("a500", "中证A500", "1.000510", "sh000510", "中证A500"),
    ("other", "其他宽基", "1.000906", "sh000906", "中证800"),
)
GROUP_META: dict[str, dict] = {
    gid: {"id": gid, "name": gname, "em_secid": em_sec, "tc_code": tc_c, "index_name": iname}
    for gid, gname, em_sec, tc_c, iname in GROUP_SPECS
}

# 35 只核心宽基 ETF（23 只 2025 年报汇金持仓基线 + 12 只中证 A500 等扩展宽基）
_RAW_ETFS: tuple[tuple[str, str, str, bool, bool], ...] = (
    # 沪深300 (4 base + 1 ext)
    ("sh510300", "沪深300ETF 华泰柏瑞", "hs300", True, True),
    ("sh510310", "沪深300ETF 易方达", "hs300", True, True),
    ("sh510330", "沪深300ETF 华夏", "hs300", True, False),
    ("sz159919", "沪深300ETF 嘉实", "hs300", True, False),
    ("sh515330", "沪深300ETF 天弘", "hs300", False, False),
    # 上证50 (2 base)
    ("sh510050", "上证50ETF 华夏", "sz50", True, True),
    ("sh510100", "上证50ETF 易方达", "sz50", True, False),
    # 中证500 (3 base)
    ("sh510500", "中证500ETF 南方", "zz500", True, True),
    ("sh512500", "中证500ETF 华夏", "zz500", True, False),
    ("sz159922", "中证500ETF 嘉实", "zz500", True, False),
    # 中证1000 (4 base + 1 ext)
    ("sh512100", "中证1000ETF 南方", "zz1000", True, True),
    ("sz159845", "中证1000ETF 华夏", "zz1000", True, False),
    ("sh560010", "中证1000ETF 广发", "zz1000", True, False),
    ("sz159629", "中证1000ETF 富国", "zz1000", True, False),
    ("sz159633", "中证1000ETF 易方达", "zz1000", False, False),
    # 创业板 (3 base + 1 ext)
    ("sz159915", "创业板ETF 易方达", "cyb", True, True),
    ("sz159952", "创业板ETF 广发", "cyb", True, False),
    ("sz159977", "创业板ETF 天弘", "cyb", True, False),
    ("sz159949", "创业板ETF 嘉实", "cyb", False, False),
    # 科创50 (2 base + 1 ext)
    ("sh588080", "科创50ETF 易方达", "kc50", True, True),
    ("sh588050", "科创50ETF 工银", "kc50", True, False),
    ("sh588000", "科创50ETF 华夏", "kc50", False, True),
    # 中证A500 (8 ext)
    ("sh563360", "A500ETF 华泰柏瑞", "a500", False, True),
    ("sh512050", "A500ETF 华夏", "a500", False, False),
    ("sh563800", "A500ETF 广发", "a500", False, False),
    ("sh563220", "A500ETF 富国", "a500", False, False),
    ("sz159338", "中证A500ETF 国泰", "a500", False, False),
    ("sz159352", "A500ETF 南方", "a500", False, False),
    ("sz159361", "A500ETF 易方达", "a500", False, False),
    ("sz159351", "A500ETF 嘉实", "a500", False, False),
    # 其他宽基 (5 base)
    ("sh510180", "上证180ETF 华安", "other", True, False),
    ("sh510230", "金融ETF 国泰", "other", True, False),
    ("sz159901", "深证100ETF 易方达", "other", True, False),
    ("sh515800", "中证800ETF 汇添富", "other", True, False),
    ("sh560050", "MSCI中国A50ETF 汇添富", "other", True, False),
)

ETF_SPECS: tuple[dict, ...] = tuple(
    {
        "code": code,
        "code6": code[2:],
        "market": code[:2],
        "secid": ("1." if code.startswith("sh") else "0.") + code[2:],
        "name": name,
        "group_id": gid,
        "huijin23": h23,
        "anchor": anchor,
    }
    for code, name, gid, h23, anchor in _RAW_ETFS
)

_BY_CODE: dict[str, dict] = {s["code"]: s for s in ETF_SPECS}
_SH_CODE6_TO_FULL: dict[str, str] = {s["code6"]: s["code"] for s in ETF_SPECS if s["market"] == "sh"}
_SZ_CODE6_TO_FULL: dict[str, str] = {s["code6"]: s["code"] for s in ETF_SPECS if s["market"] == "sz"}

_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"
_EM_HEADERS = {"Accept": "*/*", "User-Agent": _UA}
_EM_ULIST_URL = "https://push2.eastmoney.com/api/qt/ulist.np/get"
_EM_STOCK_URL = "https://push2.eastmoney.com/api/qt/stock/get"
_EM_TRENDS_URL = "https://push2his.eastmoney.com/api/qt/stock/trends2/get"
_EM_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
_EM_NAV_JS_URL = "https://fund.eastmoney.com/pingzhongdata/{code6}.js"
_SSE_SCALE_URL = "https://query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE={ymd}"
_SZSE_SCALE_XLSX_URL = "https://www.szse.cn/api/report/ShowReport"
_TC_QT_URL = "https://qt.gtimg.cn/q={codes}"
_TC_FDAYS_URL = "https://web.ifzq.gtimg.cn/appstock/app/day/query?code={code}"
_TC_KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param={code},day,{beg},{end},1500"

_TC_ROW_RE = re.compile(r'v_((?:sh|sz)\d{6})="([^"\r\n]*)";')
_NAV_TREND_RE = re.compile(r"Data_netWorthTrend\s*=\s*(\[.*?\]);", re.DOTALL)
_CELL_COL_RE = re.compile(r"^([A-Z]+)")

_em_session = None
_em_session_lock = threading.Lock()
_intraday_lock = threading.Lock()
_daily_lock = threading.Lock()
_sampler_lock = threading.Lock()
_sampler_stop = threading.Event()
_sampler_thread: threading.Thread | None = None

_primary_backoff = swr.BackoffPolicy(2, 30.0)
_his_backoff = swr.ExpBackoffPolicy(HIS_BACKOFF_SCHEDULE)
_backup_backoff = swr.BackoffPolicy(2, 30.0)

_intraday_state: dict[str, dict] = {}
_last_intraday: dict | None = None
_last_intraday_ts: float = 0.0

_daily_mem_cache: dict | None = None
_daily_last_trigger_ts: float = 0.0
_daily_worker_running: bool = False
_daily_worker_done = threading.Event()
_daily_worker_done.set()
_daily_progress_pct: int = 0


def _reset_state() -> None:
    """测试辅助：清空内存状态与退避计数。"""
    global _last_intraday, _last_intraday_ts, _daily_mem_cache, _daily_last_trigger_ts, _daily_worker_running, _daily_progress_pct
    _primary_backoff.reset()
    _his_backoff.reset()
    _backup_backoff.reset()
    _intraday_state.clear()
    _last_intraday = None
    _last_intraday_ts = 0.0
    _daily_mem_cache = None
    _daily_last_trigger_ts = 0.0
    _daily_worker_running = False
    _daily_progress_pct = 0
    _daily_worker_done.set()


def _finite(v) -> float | None:
    try:
        num = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return num if math.isfinite(num) else None


def _cache_dir() -> Path:
    from . import data as engine_data
    d = Path(engine_data.CACHE_DIR) / "display"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _get_em_session(refresh: bool = False):
    global _em_session
    with _em_session_lock:
        if _em_session is None or refresh:
            from curl_cffi import requests as creq
            old, _em_session = _em_session, creq.Session(impersonate="chrome")
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
        return _em_session


def _em_get_json(url: str, params: dict, *, throttle_s: float = 0.25) -> dict:
    if "push2his." in url or "trends2" in url or "kline" in url:
        _throttle_fn(max(throttle_s, PUSH2HIS_THROTTLE_S), channel="em_push2his")
    elif throttle_s > 0:
        _throttle_fn(throttle_s)
    try:
        r = _get_em_session().get(url, params=params, headers=_EM_HEADERS, timeout=12)
        r.raise_for_status()
        return r.json()
    except Exception:
        _get_em_session(refresh=True)
        raise


def _http_get_bytes(url: str, *, referer: str, timeout: float = 15.0) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": _UA, "Referer": referer})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


def _slot_from_hm(hm: str) -> int | None:
    if hm == "13:00":
        return SLOT_INDEX["11:30"]
    return SLOT_INDEX.get(hm)


def _clamp_slot_idx(hm: str | None) -> int | None:
    if not hm or len(hm) < 5:
        return None
    if hm in SLOT_INDEX:
        return SLOT_INDEX[hm]
    if hm < "09:30":
        return None
    if "11:30" < hm <= "13:00":
        return SLOT_INDEX["11:30"]
    if hm > "15:00":
        return len(SLOTS) - 1
    return None


# ---------- 官方日频份额与净值解析 ----------


def parse_sse_scale_json(payload: dict) -> dict[str, float]:
    """解析上交所 ETF 每日规模 JSON（TOT_VOL 单位为万份，统一转换为份，仅保留目标池代码）。"""
    rows = (payload or {}).get("result") or []
    out: dict[str, float] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        c6 = str(row.get("SEC_CODE") or "").strip()
        full = _SH_CODE6_TO_FULL.get(c6)
        if not full:
            continue
        raw_vol = str(row.get("TOT_VOL") or "").replace(",", "").strip()
        wan = _finite(raw_vol)
        if wan is not None and wan > 0:
            out[full] = round(wan * 1e4, 2)
    return out


def parse_szse_scale_xlsx(raw_bytes: bytes) -> dict[str, dict[str, float]]:
    """用标准库 zipfile+ElementTree 流式解析深交所 scsj_fund_jjgm xlsx（单位为份，仅保留目标池代码）。"""
    out: dict[str, dict[str, float]] = {}
    with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
        shared: list[str] = []
        if "xl/sharedStrings.xml" in zf.namelist():
            ss_root = ET.fromstring(zf.read("xl/sharedStrings.xml"))
            for si in ss_root.iter():
                if si.tag.endswith("}si") or si.tag == "si":
                    texts = [t.text or "" for t in si.iter() if t.tag.endswith("}t") or t.tag == "t"]
                    shared.append("".join(texts))

        sheet_name = "xl/worksheets/sheet1.xml"
        if sheet_name not in zf.namelist():
            candidates = [n for n in zf.namelist() if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")]
            if not candidates:
                return out
            sheet_name = sorted(candidates)[0]

        with zf.open(sheet_name) as fp:
            for _, elem in ET.iterparse(fp, events=("end",)):
                if not (elem.tag.endswith("}row") or elem.tag == "row"):
                    continue
                if elem.attrib.get("r") == "1":
                    elem.clear()
                    continue
                vals: dict[str, str] = {}
                for cell in elem:
                    if not (cell.tag.endswith("}c") or cell.tag == "c"):
                        continue
                    ref = cell.attrib.get("r") or ""
                    m = _CELL_COL_RE.match(ref)
                    if not m:
                        continue
                    col = m.group(1)
                    if col not in ("A", "B", "D"):
                        continue
                    ctype = cell.attrib.get("t") or ""
                    txt = ""
                    if ctype == "inlineStr":
                        parts = [n.text or "" for n in cell.iter() if n.tag.endswith("}t") or n.tag == "t"]
                        txt = "".join(parts)
                    else:
                        v_node = next((n for n in cell if n.tag.endswith("}v") or n.tag == "v"), None)
                        raw_v = (v_node.text or "") if v_node is not None else ""
                        if ctype == "s" and raw_v.isdigit():
                            idx = int(raw_v)
                            txt = shared[idx] if 0 <= idx < len(shared) else ""
                        else:
                            txt = raw_v
                    vals[col] = txt.strip()
                c6 = vals.get("B", "").zfill(6) if vals.get("B") else ""
                full = _SZ_CODE6_TO_FULL.get(c6)
                dt = vals.get("A", "")[:10]
                if full and len(dt) == 10 and dt[4] == "-" and dt[7] == "-":
                    sh_val = _finite(vals.get("D", "").replace(",", ""))
                    if sh_val is not None and sh_val > 0:
                        out.setdefault(dt, {})[full] = round(sh_val, 2)
                elem.clear()
    return out


def _fetch_em_single_share(code: str) -> float | None:
    """东财 stock/get f84 基金总份额（份），仅用于沪市最近交易日上交所官方接口未达时的防陈旧兜底。"""
    spec = _BY_CODE.get(code)
    if not spec:
        return None
    payload = _em_get_json(_EM_STOCK_URL, {
        "invt": 2,
        "fltt": 2,
        "fields": "f57,f84",
        "secid": spec["secid"],
    }, throttle_s=0.12)
    val = _finite((payload.get("data") or {}).get("f84"))
    return round(val, 2) if (val is not None and val > 0) else None


def _fill_sse_from_em_fallback(prev_sh: dict[str, float], *, fetch_fn=_fetch_em_single_share) -> dict[str, float]:
    """当最近已完成交易日上交所官方份额暂缺时，用东财 f84 兜底，剔除与前一日完全一致的未滚动旧快照。"""
    filled: dict[str, float] = {}
    for spec in ETF_SPECS:
        if spec["market"] != "sh":
            continue
        code = spec["code"]
        try:
            cur = fetch_fn(code)
        except Exception:
            cur = None
        if not cur or cur <= 0:
            continue
        prev = prev_sh.get(code)
        if prev and abs(cur - prev) <= max(1.0, prev * 1e-6):
            continue
        filled[code] = cur
    return filled


def _fetch_sse_day(ymd: str) -> dict[str, float]:
    raw = _http_get_bytes(_SSE_SCALE_URL.format(ymd=ymd), referer="https://www.sse.com.cn/", timeout=12.0)
    return parse_sse_scale_json(json.loads(raw.decode("utf-8", errors="replace")))


def _fetch_szse_range(start_ymd: str, end_ymd: str) -> dict[str, dict[str, float]]:
    params = urllib.parse.urlencode({
        "SHOWTYPE": "xlsx",
        "CATALOGID": "scsj_fund_jjgm",
        "TABKEY": "tab1",
        "txtStart": start_ymd,
        "txtEnd": end_ymd,
        "jjlb": "ETF",
        "random": f"{random.random():.10f}",
    })
    raw = _http_get_bytes(
        f"{_SZSE_SCALE_XLSX_URL}?{params}",
        referer="https://www.szse.cn/market/fund/volume/etf/index.html",
        timeout=25.0,
    )
    return parse_szse_scale_xlsx(raw)


def _fetch_fund_nav_history(code: str) -> dict[str, float]:
    spec = _BY_CODE[code]
    raw = _http_get_bytes(
        _EM_NAV_JS_URL.format(code6=spec["code6"]),
        referer="https://fund.eastmoney.com/",
        timeout=15.0,
    ).decode("utf-8", errors="replace")
    m = _NAV_TREND_RE.search(raw)
    if not m:
        return {}
    arr = json.loads(m.group(1))
    out: dict[str, float] = {}
    for item in arr:
        if not isinstance(item, dict):
            continue
        ts_ms = _finite(item.get("x"))
        nav = _finite(item.get("y"))
        if ts_ms is None or nav is None or nav <= 0:
            continue
        ymd = datetime.fromtimestamp(ts_ms / 1000.0, tz=_TZ).strftime("%Y-%m-%d")
        if ymd >= HIST_START_DATE:
            out[ymd] = round(nav, 6)
    return out


def _fetch_index_daily_closes(em_secid: str, tc_code: str, beg_ymd: str = HIST_START_DATE) -> dict[str, float]:
    beg_compact = beg_ymd.replace("-", "")
    try:
        payload = _em_get_json(_EM_KLINE_URL, {
            "fields1": "f1,f2,f3",
            "fields2": "f51,f53",
            "klt": 101,
            "fqt": 0,
            "secid": em_secid,
            "beg": beg_compact,
            "end": "20991231",
            "smplmt": 10000,
            "lmt": 5000,
        }, throttle_s=0.15)
        klines = (payload.get("data") or {}).get("klines") or []
        out: dict[str, float] = {}
        for line in klines:
            parts = str(line).split(",")
            if len(parts) >= 2 and len(parts[0]) == 10:
                c = _finite(parts[1])
                if c is not None and c > 0:
                    out[parts[0]] = round(c, 2)
        if out:
            return out
    except Exception as exc:
        log.debug("东财指数日K拉取失败 secid=%s: %s", em_secid, exc)

    try:
        end_ymd = datetime.now(_TZ).strftime("%Y-%m-%d")
        raw = _http_get_bytes(
            _TC_KLINE_URL.format(code=tc_code, beg=beg_ymd, end=end_ymd),
            referer="https://gu.qq.com/",
            timeout=15.0,
        ).decode("utf-8", errors="replace")
        rows = (((json.loads(raw).get("data") or {}).get(tc_code) or {}).get("day")) or []
        out_tc: dict[str, float] = {}
        for r in rows:
            if isinstance(r, list) and len(r) >= 3 and len(str(r[0])) == 10:
                c = _finite(r[2])
                if c is not None and c > 0:
                    out_tc[str(r[0])] = round(c, 2)
        return out_tc
    except Exception as exc:
        log.debug("腾讯指数日K拉取失败 code=%s: %s", tc_code, exc)
        return {}


# ---------- 日频净申赎与持仓市值核心计算 ----------


def compute_daily_view(
    shares_by_day: dict[str, dict[str, float]],
    navs_by_code: dict[str, dict[str, float]],
    index_closes: dict[str, dict[str, float]],
    *,
    pool: str = "huijin23",
) -> dict:
    """按选定池（huijin23 / all35）计算两市同步日对齐的每日净申赎、持仓市值与各宽基分组序列。"""
    if pool not in ("huijin23", "all35"):
        raise ValueError(f"unsupported pool: {pool}")

    active_specs = [s for s in ETF_SPECS if (pool == "all35" or s["huijin23"])]
    active_codes = {s["code"] for s in active_specs}
    sh_codes = {s["code"] for s in active_specs if s["market"] == "sh"}
    sz_codes = {s["code"] for s in active_specs if s["market"] == "sz"}

    sh_days: list[str] = []
    sz_days: list[str] = []
    both_days: list[str] = []
    for d in sorted(shares_by_day.keys()):
        day_map = shares_by_day.get(d) or {}
        has_sh = any(c in day_map for c in sh_codes)
        has_sz = any(c in day_map for c in sz_codes)
        if has_sh:
            sh_days.append(d)
        if has_sz:
            sz_days.append(d)
        if has_sh and has_sz:
            both_days.append(d)

    sh_latest = sh_days[-1] if sh_days else None
    sz_latest = sz_days[-1] if sz_days else None
    sync_date = both_days[-1] if both_days else None
    valid_dates = [d for d in both_days if sync_date and d <= sync_date]

    if not valid_dates:
        return {
            "available": False,
            "sync_date": sync_date,
            "sh_latest_date": sh_latest,
            "sz_latest_date": sz_latest,
            "dates": [],
            "net_buy": [],
            "hold_mv": [],
            "index_name": "上证指数",
            "index_close": [],
            "kpi": {"latest_net": None, "net_5d": None, "net_20d": None, "total_hold_mv": None},
            "per_etf": {},
            "per_group": {},
        }

    n_days = len(valid_dates)
    total_net = [0.0] * n_days
    total_hold = [0.0] * n_days
    grp_net: dict[str, list[float]] = {gid: [0.0] * n_days for gid, *_ in GROUP_SPECS}
    grp_hold: dict[str, list[float]] = {gid: [0.0] * n_days for gid, *_ in GROUP_SPECS}
    per_etf: dict[str, dict] = {}

    for spec in active_specs:
        code = spec["code"]
        gid = spec["group_id"]
        nav_map = navs_by_code.get(code) or {}
        # 若最早期交易日缺当日净值，用最早一条可用净值作初始兜底
        first_known_nav = next((nav_map[k] for k in sorted(nav_map.keys())), None)

        prev_share: float | None = None
        last_nav: float | None = first_known_nav
        prev_nav: float | None = None
        etf_nets: list[float] = [0.0] * n_days
        etf_holds: list[float] = [0.0] * n_days

        for idx, d in enumerate(valid_dates):
            v = (shares_by_day.get(d) or {}).get(code)
            nn = nav_map.get(d)
            if nn is not None and nn > 0:
                prev_nav = last_nav
                last_nav = nn
            if v is None or v <= 0:
                continue
            eff_nav = last_nav
            if eff_nav is None or eff_nav <= 0:
                prev_share = v
                continue

            net_yi = 0.0
            if prev_share is not None and prev_share > 0:
                net_yi = ((v - prev_share) * eff_nav) / 1e8
                # 份额合并/拆分折算归零：份额骤变 >30% 且净值反向等比变动（乘积≈1）
                if v != prev_share and prev_nav and prev_nav > 0:
                    rs = v / prev_share
                    rn = eff_nav / prev_nav
                    if abs(rs - 1.0) > 0.30 and (rs - 1.0) * (rn - 1.0) < 0 and 0.6 < rs * rn < 1.6:
                        net_yi = 0.0

            hold_yi = (v * eff_nav) / 1e8
            etf_nets[idx] = net_yi
            etf_holds[idx] = hold_yi
            total_net[idx] += net_yi
            total_hold[idx] += hold_yi
            grp_net[gid][idx] += net_yi
            grp_hold[gid][idx] += hold_yi
            prev_share = v

        per_etf[code] = {
            "latest_net": round(etf_nets[-1], 2),
            "net_5d": round(sum(etf_nets[-5:]), 2),
            "net_20d": round(sum(etf_nets[-20:]), 2),
            "hold_mv": round(etf_holds[-1], 1),
        }

    total_net_r = [round(x, 2) for x in total_net]
    total_hold_r = [round(x, 1) for x in total_hold]
    all_idx_map = index_closes.get("all") or {}
    all_idx_series = _align_index_series(valid_dates, all_idx_map)

    per_group: dict[str, dict] = {}
    for gid, gname, _, _, iname in GROUP_SPECS:
        g_specs = [s for s in active_specs if s["group_id"] == gid]
        if not g_specs:
            continue
        gn = [round(x, 2) for x in grp_net[gid]]
        gh = [round(x, 1) for x in grp_hold[gid]]
        per_group[gid] = {
            "index_name": iname,
            "net_buy": gn,
            "hold_mv": gh,
            "index_close": _align_index_series(valid_dates, index_closes.get(gid) or all_idx_map),
            "latest_net": gn[-1] if gn else 0.0,
            "net_5d": round(sum(gn[-5:]), 2),
            "net_20d": round(sum(gn[-20:]), 2),
            "hold_mv_latest": gh[-1] if gh else 0.0,
        }

    return {
        "available": True,
        "sync_date": sync_date,
        "sh_latest_date": sh_latest,
        "sz_latest_date": sz_latest,
        "dates": valid_dates,
        "net_buy": total_net_r,
        "hold_mv": total_hold_r,
        "index_name": "上证指数",
        "index_close": all_idx_series,
        "kpi": {
            "latest_net": total_net_r[-1],
            "net_5d": round(sum(total_net_r[-5:]), 2),
            "net_20d": round(sum(total_net_r[-20:]), 2),
            "total_hold_mv": total_hold_r[-1],
        },
        "per_etf": per_etf,
        "per_group": per_group,
    }


def _align_index_series(dates: list[str], close_map: dict[str, float]) -> list[float | None]:
    out: list[float | None] = []
    carry: float | None = None
    for d in dates:
        v = close_map.get(d)
        if v is not None:
            carry = v
        out.append(carry)
    return out


# ---------- 日频缓存持久化与渐进回补 ----------


def _daily_cache_path() -> Path:
    return _cache_dir() / "etf_shares_daily.json"


def _load_daily_cache() -> dict:
    global _daily_mem_cache
    if _daily_mem_cache is not None:
        return _daily_mem_cache
    p = _daily_cache_path()
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
        if isinstance(raw, dict) and isinstance(raw.get("shares"), dict):
            _daily_mem_cache = raw
            return raw
    except Exception:
        pass
    empty = {
        "version": 1,
        "ts": 0.0,
        "backfill_complete": False,
        "shares": {},
        "navs": {},
        "index_closes": {},
    }
    _daily_mem_cache = empty
    return empty


def _save_daily_cache(state: dict) -> None:
    global _daily_mem_cache
    state["ts"] = time.time()
    _daily_mem_cache = state
    try:
        cache_store.publish_json(_daily_cache_path(), state)
    except Exception:
        log.warning("保存宽基 ETF 历史份额缓存失败", exc_info=True)


def _expected_latest_finished_weekday(now_dt: datetime) -> str:
    # 当日 20:30 前期望最新已披露日为上一工作日；20:30 后开始尝试当日
    d = now_dt.date() if (now_dt.hour > 20 or (now_dt.hour == 20 and now_dt.minute >= 30)) else (now_dt.date() - timedelta(days=1))
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return d.strftime("%Y-%m-%d")


def _weekdays_between(start_d: date, end_d: date) -> list[str]:
    out: list[str] = []
    cur = start_d
    while cur <= end_d:
        if cur.weekday() < 5:
            out.append(cur.strftime("%Y-%m-%d"))
        cur += timedelta(days=1)
    return out


def _refresh_daily_window(state: dict, start_d: date, end_d: date, *, refresh_tail_days: int = 0) -> None:
    shares: dict[str, dict[str, float]] = state.setdefault("shares", {})
    # 1) 深市按至多 175 天分块拉取 xlsx
    cur_s = start_d
    while cur_s <= end_d:
        cur_e = min(end_d, cur_s + timedelta(days=175))
        need_sz = refresh_tail_days > 0 or not any(
            any(k.startswith("sz") for k in (shares.get(d) or {}))
            for d in _weekdays_between(cur_s, cur_e)
        )
        if need_sz:
            try:
                sz_chunk = _fetch_szse_range(cur_s.strftime("%Y-%m-%d"), cur_e.strftime("%Y-%m-%d"))
                for d, m in sz_chunk.items():
                    shares.setdefault(d, {}).update(m)
            except Exception as exc:
                log.warning("深市 ETF 规模区间拉取失败 %s~%s: %s", cur_s, cur_e, exc)
        cur_s = cur_e + timedelta(days=1)

    # 2) 沪市仅拉缺失沪市数据的日期（加上最近 refresh_tail_days 个工作日用于捕获晚间新披露）
    wdays = _weekdays_between(start_d, end_d)
    tail_set = set(wdays[-refresh_tail_days:]) if refresh_tail_days > 0 else set()
    # 若深市已有历史交易日集合，对超过 15 天前的历史日期仅拉深市确认开市的日子，天然跳过节假日零空跑
    cutoff_recent = (end_d - timedelta(days=15)).strftime("%Y-%m-%d")
    todo_sh = []
    for d in wdays:
        has_sh = any(k.startswith("sh") for k in (shares.get(d) or {}))
        if has_sh and d not in tail_set:
            continue
        if d < cutoff_recent and shares:
            has_sz = any(k.startswith("sz") for k in (shares.get(d) or {}))
            if not has_sz:
                continue
        todo_sh.append(d)

    if todo_sh:
        def _one_sse(ymd: str) -> tuple[str, dict[str, float]]:
            try:
                return ymd, _fetch_sse_day(ymd)
            except Exception:
                return ymd, {}

        with ThreadPoolExecutor(max_workers=5) as pool:
            for ymd, m in pool.map(_one_sse, todo_sh):
                if m:
                    shares.setdefault(ymd, {}).update(m)


def _refresh_navs_and_indices(state: dict, target_sync_hint: str) -> None:
    navs: dict[str, dict[str, float]] = state.setdefault("navs", {})
    todo_codes = [
        s["code"] for s in ETF_SPECS
        if not navs.get(s["code"]) or max(navs[s["code"]].keys()) < target_sync_hint
    ]
    if todo_codes:
        def _one_nav(code: str) -> tuple[str, dict[str, float]]:
            try:
                return code, _fetch_fund_nav_history(code)
            except Exception:
                return code, {}

        with ThreadPoolExecutor(max_workers=6) as pool:
            for code, m in pool.map(_one_nav, todo_codes):
                if m:
                    navs.setdefault(code, {}).update(m)

    idx_closes: dict[str, dict[str, float]] = state.setdefault("index_closes", {})
    idx_targets = [("all", "1.000001", "sh000001")] + [(gid, em_s, tc_c) for gid, _, em_s, tc_c, _ in GROUP_SPECS]
    for key, em_sec, tc_c in idx_targets:
        existing = idx_closes.get(key) or {}
        if not existing or max(existing.keys()) < target_sync_hint:
            beg = max(existing.keys()) if len(existing) > 200 else HIST_START_DATE
            fetched = _fetch_index_daily_closes(em_sec, tc_c, beg_ymd=beg)
            if fetched:
                idx_closes.setdefault(key, {}).update(fetched)


def _daily_worker_run() -> None:
    global _daily_worker_running, _daily_progress_pct
    try:
        state = _load_daily_cache()
        now_dt = datetime.now(_TZ)
        today_d = now_dt.date()
        exp_ymd = _expected_latest_finished_weekday(now_dt)

        # 第一阶段：优先补齐近 45 个自然日（约 30 个交易日）+ 净值 + 指数日线，首屏立刻可用
        _daily_progress_pct = max(_daily_progress_pct, 10)
        recent_start = today_d - timedelta(days=45)
        _refresh_daily_window(state, recent_start, today_d, refresh_tail_days=4)

        # 若深市已在 exp_ymd 出数而沪市缺席，尝试东财 stock/get f84 防陈旧兜底
        shares = state.get("shares") or {}
        exp_map = shares.get(exp_ymd) or {}
        has_sz_exp = any(k.startswith("sz") for k in exp_map)
        has_sh_exp = any(k.startswith("sh") for k in exp_map)
        if has_sz_exp and not has_sh_exp:
            prev_sh: dict[str, float] = {}
            for d in reversed(sorted(shares.keys())):
                if d >= exp_ymd:
                    continue
                m = {k: v for k, v in (shares.get(d) or {}).items() if k.startswith("sh")}
                if m:
                    prev_sh = m
                    break
            fb = _fill_sse_from_em_fallback(prev_sh)
            if fb:
                shares.setdefault(exp_ymd, {}).update(fb)

        _refresh_navs_and_indices(state, exp_ymd)
        _daily_progress_pct = 35 if not state.get("backfill_complete") else 100
        _save_daily_cache(state)

        # 第二阶段：若尚未回补完 2021-08-12 起的 5 年历史，按半年分段从新往旧断点回补并逐段落盘
        if not state.get("backfill_complete"):
            hist_start = datetime.strptime(HIST_START_DATE, "%Y-%m-%d").date()
            chunks: list[tuple[date, date]] = []
            cur_end = recent_start - timedelta(days=1)
            while cur_end >= hist_start:
                cur_beg = max(hist_start, cur_end - timedelta(days=175))
                chunks.append((cur_beg, cur_end))
                cur_end = cur_beg - timedelta(days=1)
            total_c = max(1, len(chunks))
            for idx, (c_beg, c_end) in enumerate(chunks, start=1):
                _refresh_daily_window(state, c_beg, c_end, refresh_tail_days=0)
                _daily_progress_pct = min(98, 35 + int((idx / total_c) * 63))
                _save_daily_cache(state)
            # 确认历史覆盖到 2021 年才置 backfill_complete
            have_2021 = any(d.startswith("2021-") for d in (state.get("shares") or {}))
            if have_2021:
                state["backfill_complete"] = True
            _daily_progress_pct = 100
            _save_daily_cache(state)
    except Exception:
        log.warning("宽基 ETF 日频份额后台更新异常", exc_info=True)
    finally:
        with _daily_lock:
            _daily_worker_running = False
            _daily_worker_done.set()


def _ensure_daily_async(*, force: bool = False) -> None:
    global _daily_worker_running, _daily_last_trigger_ts
    state = _load_daily_cache()
    now_wall = time.time()
    now_dt = datetime.now(_TZ)
    exp_ymd = _expected_latest_finished_weekday(now_dt)

    shares = state.get("shares") or {}
    both_days = [
        d for d in sorted(shares.keys())
        if any(k.startswith("sh") for k in shares[d]) and any(k.startswith("sz") for k in shares[d])
    ]
    sync_ymd = both_days[-1] if both_days else ""
    age = now_wall - float(state.get("ts") or 0.0)
    ttl = DAILY_SYNCED_TTL_S if (sync_ymd >= exp_ymd and state.get("backfill_complete")) else DAILY_PENDING_TTL_S

    with _daily_lock:
        if _daily_worker_running:
            return
        if force:
            if (now_wall - _daily_last_trigger_ts) < DAILY_FORCE_MIN_S and both_days:
                return
        else:
            if both_days and age < ttl and state.get("backfill_complete"):
                return
            if not state.get("backfill_complete") and (now_wall - _daily_last_trigger_ts) < 60.0 and both_days:
                return
        _daily_worker_running = True
        _daily_last_trigger_ts = now_wall
        _daily_worker_done.clear()

    t = threading.Thread(target=_daily_worker_run, name="etf-flow-daily", daemon=True)
    t.start()
    if not both_days:
        _daily_worker_done.wait(timeout=1.5)


# ---------- 盘中快照与旗舰 ETF 1 分钟 RVOL 脉冲检测 ----------


def _fetch_em_etf_snapshots() -> tuple[str | None, str | None, dict[str, dict]]:
    secids = ",".join(s["secid"] for s in ETF_SPECS)
    payload = _em_get_json(_EM_ULIST_URL, {
        "fltt": 2,
        "secids": secids,
        "fields": "f2,f3,f5,f6,f12,f14,f18,f34,f35,f62,f124,f184",
    })
    diff = (payload.get("data") or {}).get("diff") or []
    by_c6 = {str(item.get("f12")): item for item in diff if item.get("f12") is not None}
    out: dict[str, dict] = {}
    latest_ts = 0.0
    for spec in ETF_SPECS:
        item = by_c6.get(spec["code6"])
        if not item:
            continue
        price = _finite(item.get("f2"))
        pct = _finite(item.get("f3"))
        vol_raw = _finite(item.get("f5"))
        amt_raw = _finite(item.get("f6"))
        pc = _finite(item.get("f18"))
        outer_raw = _finite(item.get("f34"))
        inner_raw = _finite(item.get("f35"))
        net_raw = _finite(item.get("f62"))
        ts = _finite(item.get("f124"))
        net_pct = _finite(item.get("f184"))
        if price is None or amt_raw is None:
            continue
        if ts and ts > latest_ts:
            latest_ts = ts
        outer_ratio = None
        if outer_raw is not None and outer_raw > 0:
            denom = (outer_raw + inner_raw) if (inner_raw is not None and (outer_raw + inner_raw) > 0) else (vol_raw or 0.0)
            if denom > 0:
                outer_ratio = round(max(0.0, min(100.0, outer_raw / denom * 100.0)), 1)
        out[spec["code"]] = {
            "price": round(price, 3),
            "pc": round(pc, 3) if pc is not None else None,
            "pct": round(pct, 2) if pct is not None else (round((price / pc - 1) * 100, 2) if pc else 0.0),
            "snap_amt": round(amt_raw / 1e8, 2),
            "net_inflow": round(net_raw / 1e8, 2) if net_raw is not None else None,
            "net_inflow_pct": round(net_pct, 2) if net_pct is not None else None,
            "outer_ratio": outer_ratio,
        }
    if len(out) < 10:
        raise RuntimeError("东财 ETF 批量快照返回不足")
    snap_date = snap_time = None
    if latest_ts > 0:
        dt = datetime.fromtimestamp(latest_ts, tz=_TZ)
        snap_date = dt.strftime("%Y-%m-%d")
        snap_time = dt.strftime("%Y-%m-%d %H:%M:%S")
    return snap_date, snap_time, out


def _fetch_tc_etf_snapshots() -> tuple[str | None, str | None, dict[str, dict]]:
    codes = ",".join(s["code"] for s in ETF_SPECS)
    _throttle_fn(0.25)
    text = _http_get_bytes(_TC_QT_URL.format(codes=codes), referer="https://gu.qq.com/", timeout=10.0).decode("gb18030", errors="replace")
    raw_rows = {code: body.split("~") for code, body in _TC_ROW_RE.findall(text)}
    out: dict[str, dict] = {}
    latest_stamp = ""
    for spec in ETF_SPECS:
        fields = raw_rows.get(spec["code"])
        if not fields or len(fields) <= 37:
            continue
        price = _finite(fields[3])
        pc = _finite(fields[4])
        outer_v = _finite(fields[7])
        inner_v = _finite(fields[8])
        pct = _finite(fields[32])
        amt_wan = _finite(fields[37])
        stamp = fields[30] if len(fields) > 30 else ""
        if price is None or amt_wan is None:
            continue
        if len(stamp) >= 14 and stamp[:14].isdigit() and stamp[:14] > latest_stamp:
            latest_stamp = stamp[:14]
        outer_ratio = None
        if outer_v is not None and inner_v is not None and (outer_v + inner_v) > 0 and outer_v > 0:
            outer_ratio = round(outer_v / (outer_v + inner_v) * 100.0, 1)
        out[spec["code"]] = {
            "price": round(price, 3),
            "pc": round(pc, 3) if pc is not None else None,
            "pct": round(pct, 2) if pct is not None else (round((price / pc - 1) * 100, 2) if pc else 0.0),
            "snap_amt": round(amt_wan / 1e4, 2),
            "net_inflow": None,
            "net_inflow_pct": None,
            "outer_ratio": outer_ratio,
        }
    if len(out) < 10:
        raise RuntimeError("腾讯 ETF 批量快照返回不足")
    snap_date = snap_time = None
    if len(latest_stamp) == 14:
        snap_date = f"{latest_stamp[:4]}-{latest_stamp[4:6]}-{latest_stamp[6:8]}"
        snap_time = f"{snap_date} {latest_stamp[8:10]}:{latest_stamp[10:12]}:{latest_stamp[12:14]}"
    return snap_date, snap_time, out


def _fetch_em_etf_trends(secid: str, ndays: int) -> tuple[str | None, list[str], dict[str, list[float]], dict[str, list[float]]]:
    payload = _em_get_json(_EM_TRENDS_URL, {
        "secid": secid,
        "fields1": "f1,f2,f3,f8",
        "fields2": "f51,f53,f57",
        "ndays": ndays,
        "iscr": 0,
    }, throttle_s=0.22)
    trends = (payload.get("data") or {}).get("trends") or []
    amts_by_day: dict[str, list[float]] = {}
    prices_by_day: dict[str, list[float]] = {}
    last_slot_by_day: dict[str, int] = {}
    for row in trends:
        parts = str(row).split(",")
        if len(parts) < 3 or len(parts[0]) < 16:
            continue
        day, hm = parts[0][:10], parts[0][11:16]
        idx = _slot_from_hm(hm)
        price = _finite(parts[1])
        amt = _finite(parts[2])
        if idx is None or price is None or amt is None:
            continue
        if day not in amts_by_day:
            amts_by_day[day] = [0.0] * len(SLOTS)
            prices_by_day[day] = [0.0] * len(SLOTS)
            last_slot_by_day[day] = -1
        amts_by_day[day][idx] = round(max(0.0, amt / 1e8), 3)
        prices_by_day[day][idx] = round(price, 3)
        if idx > last_slot_by_day[day]:
            last_slot_by_day[day] = idx
    days = sorted(amts_by_day.keys())
    if not days:
        return None, [], {}, {}
    latest = days[-1]
    li = max(0, last_slot_by_day[latest])
    amts_by_day[latest] = amts_by_day[latest][: li + 1]
    prices_by_day[latest] = prices_by_day[latest][: li + 1]
    return latest, days[:-1], amts_by_day, prices_by_day


def _fetch_tc_etf_fdays(tc_code: str) -> tuple[str | None, list[str], dict[str, list[float]], dict[str, list[float]]]:
    _throttle_fn(0.22)
    raw = _http_get_bytes(_TC_FDAYS_URL.format(code=tc_code), referer="https://gu.qq.com/", timeout=10.0).decode("utf-8", errors="replace")
    day_list = ((json.loads(raw).get("data") or {}).get(tc_code) or {}).get("data") or []
    amts_by_day: dict[str, list[float]] = {}
    prices_by_day: dict[str, list[float]] = {}
    last_slot_by_day: dict[str, int] = {}
    for entry in day_list:
        rd = str(entry.get("date") or "")
        if len(rd) != 8 or not rd.isdigit():
            continue
        day = f"{rd[:4]}-{rd[4:6]}-{rd[6:8]}"
        amts = [0.0] * len(SLOTS)
        prices = [0.0] * len(SLOTS)
        prev_cum = 0.0
        last_idx = -1
        for line in entry.get("data") or []:
            parts = str(line).split()
            if len(parts) < 4 or len(parts[0]) != 4:
                continue
            hm = f"{parts[0][:2]}:{parts[0][2:]}"
            if hm == "13:00":
                continue
            idx = SLOT_INDEX.get(hm)
            price = _finite(parts[1])
            cum_cny = _finite(parts[3])
            if idx is None or price is None or cum_cny is None:
                continue
            amts[idx] = round(max(0.0, (cum_cny - prev_cum) / 1e8), 3)
            prev_cum = max(prev_cum, cum_cny)
            prices[idx] = round(price, 3)
            if idx > last_idx:
                last_idx = idx
        if last_idx >= 0:
            amts_by_day[day] = amts
            prices_by_day[day] = prices
            last_slot_by_day[day] = last_idx
    days = sorted(amts_by_day.keys())
    if not days:
        return None, [], {}, {}
    latest = days[-1]
    li = max(0, last_slot_by_day[latest])
    amts_by_day[latest] = amts_by_day[latest][: li + 1]
    prices_by_day[latest] = prices_by_day[latest][: li + 1]
    return latest, days[:-1], amts_by_day, prices_by_day


def _build_median_baseline(day_maps: dict[str, list[float]], hist_days: list[str]) -> list[float]:
    arrays = [day_maps[d] for d in hist_days if d in day_maps]
    if not arrays:
        return [0.0] * len(SLOTS)
    return [round(statistics.median(arr[i] for arr in arrays), 3) for i in range(len(SLOTS))]


def _analyze_anchor_rvol(
    spec: dict,
    ta: list[float],
    tp: list[float],
    ma: list[float],
    snap: dict,
    trade_date: str,
) -> tuple[float | None, float | None, list[dict]]:
    """计算锚点 ETF 当前 3 分钟 RVOL、同时点累计倍数及盘中护盘脉冲事件。"""
    if not ta or not ma:
        return None, None, []
    m = len(ta) - 1
    eff_m = m
    if m >= 3 and m < len(SLOTS) - 1 and ta[m] < (ta[m - 1] or 0.0) * 0.45:
        eff_m = m - 1

    w3 = sum(ta[max(0, eff_m - 2): eff_m + 1])
    hw3 = sum(ma[max(0, eff_m - 2): eff_m + 1])
    cur_rvol = round(w3 / hw3, 2) if hw3 > 0.01 else None

    cur_cum = sum(ta[: m + 1])
    med_cum = sum(ma[: m + 1])
    same_ratio = round(cur_cum / med_cum, 2) if med_cum > 0.05 else None

    events: list[dict] = []
    if len(ta) >= 9:
        cd = 0
        for i in range(8, eff_m + 1):
            if cd > 0:
                cd -= 1
                continue
            wi = ta[i] + ta[i - 1] + ta[i - 2]
            hi = ma[i] + ma[i - 1] + ma[i - 2]
            p5 = (sum(ta[i - 7: i - 2]) / 5.0) * 3.0
            rv = wi / hi if hi > 0.01 else 0.0
            ac = wi / p5 if p5 > 0.01 else 0.0
            if wi >= ETF_MIN_W3_YI and rv >= ETF_RVOL_TH and ac >= ETF_ACCEL_TH:
                dpct = 0.0
                if i < len(tp) and i >= 3 and tp[i - 3] > 0:
                    dpct = round((tp[i] / tp[i - 3] - 1.0) * 100.0, 2)
                t_slot = SLOTS[i]
                events.append({
                    "id": f"{trade_date}|{spec['code']}|{t_slot}",
                    "kind": "etf",
                    "key": spec["code"],
                    "code": spec["code"],
                    "group_id": spec["group_id"],
                    "name": spec["name"],
                    "huijin23": spec["huijin23"],
                    "idx": i,
                    "time": t_slot,
                    "w3": round(wi, 2),
                    "rvol": round(rv, 2),
                    "accel": round(ac, 2),
                    "dpct": dpct,
                    "outer_ratio": snap.get("outer_ratio"),
                    "dir": "gold",
                    "label": "ETF护盘脉冲",
                })
                cd = ETF_SURGE_COOLDOWN
    return cur_rvol, same_ratio, events


def _ensure_intraday_state(source: str) -> dict:
    st = _intraday_state.setdefault(source, {
        "baseline_day": None,
        "baselines": {},
        "history_days": {},
        "today_ts": 0.0,
        "today_amts": {},
        "today_prices": {},
        "today_complete": {},
        "snap_ts": 0.0,
        "snap_date": None,
        "snap_time": None,
        "snaps": {},
        "disk_loaded": False,
        "last_save_ts": 0.0,
    })
    st.setdefault("history_days", {})
    st.setdefault("today_complete", {})
    st.setdefault("disk_loaded", False)
    st.setdefault("last_save_ts", 0.0)
    return st


def _prune_intraday_history(history_days: dict[str, dict[str, list[float]]]) -> None:
    dates = sorted(history_days.keys())
    if len(dates) > MAX_HIST_DAYS:
        for old_d in dates[:-MAX_HIST_DAYS]:
            history_days.pop(old_d, None)


def _rebuild_em_anchor_baselines(st: dict, ref_date: str | None) -> None:
    history_days: dict[str, dict[str, list[float]]] = st["history_days"]
    valid_dates = sorted(d for d in history_days if (not ref_date or d < ref_date))
    baselines = dict(st.get("baselines") or {})
    for spec in ETF_SPECS:
        if not spec["anchor"]:
            continue
        code = spec["code"]
        code_days = [d for d in valid_dates if code in history_days[d] and len(history_days[d][code]) == len(SLOTS)]
        if not code_days:
            continue
        use_days = code_days[-TARGET_HIST_DAYS:]
        baselines[code] = _build_median_baseline({d: history_days[d][code] for d in use_days}, use_days)
    st["baselines"] = baselines


def _load_em_intraday_disk(st: dict) -> None:
    if st.get("disk_loaded"):
        return
    st["disk_loaded"] = True
    base_file = _cache_dir() / "etf_intraday_base_eastmoney.json"
    try:
        raw = json.loads(base_file.read_text(encoding="utf-8"))
    except Exception:
        return
    if not isinstance(raw, dict):
        return
    raw_hist = raw.get("history_days")
    if isinstance(raw_hist, dict):
        for d, day_obj in raw_hist.items():
            if not isinstance(d, str) or len(d) != 10 or not isinstance(day_obj, dict):
                continue
            for code, arr in day_obj.items():
                if isinstance(arr, list) and len(arr) == len(SLOTS):
                    vals = [_finite(v) for v in arr]
                    if all(v is not None for v in vals):
                        st["history_days"].setdefault(d, {})[code] = [round(max(0.0, v), 3) for v in vals]
    _prune_intraday_history(st["history_days"])

    raw_today = raw.get("today")
    if isinstance(raw_today, dict):
        tdate = raw_today.get("date")
        if isinstance(tdate, str) and len(tdate) == 10:
            st["baseline_day"] = tdate
            amts = raw_today.get("amts") or {}
            prices = raw_today.get("prices") or {}
            complete = raw_today.get("complete") or {}
            if isinstance(amts, dict):
                for code, arr in amts.items():
                    if isinstance(arr, list) and 1 <= len(arr) <= len(SLOTS):
                        vals = [_finite(v) for v in arr]
                        if all(v is not None for v in vals):
                            st["today_amts"][code] = [round(max(0.0, v), 3) for v in vals]
                            p_arr = prices.get(code) if isinstance(prices, dict) else None
                            if isinstance(p_arr, list) and len(p_arr) == len(vals):
                                p_vals = [_finite(v) for v in p_arr]
                                if all(v is not None for v in p_vals):
                                    st["today_prices"][code] = [round(v, 3) for v in p_vals]
                            st["today_complete"][code] = bool(complete.get(code, True)) if isinstance(complete, dict) else True
    elif isinstance(raw.get("day"), str) and isinstance(raw.get("baselines"), dict):
        # 兼容旧版只存当日 baselines 的落盘格式
        st["baseline_day"] = raw["day"]
        st["baselines"] = dict(raw["baselines"])

    _rebuild_em_anchor_baselines(st, st["baseline_day"])


def _save_em_intraday_disk(st: dict, *, force: bool = False) -> None:
    now_m = time.monotonic()
    if not force and (now_m - st.get("last_save_ts", 0.0)) < _DISK_SAVE_INTERVAL_S:
        return
    if not st["history_days"] and not st["baselines"] and not st["today_amts"]:
        return
    base_file = _cache_dir() / "etf_intraday_base_eastmoney.json"
    payload = {
        "ts": time.time(),
        "version": 2,
        "day": st["baseline_day"],
        "baselines": st["baselines"],
        "history_days": st["history_days"],
        "today": {
            "date": st["baseline_day"],
            "amts": st["today_amts"],
            "prices": st["today_prices"],
            "complete": st["today_complete"],
        },
    }
    try:
        cache_store.publish_json(base_file, payload)
        st["last_save_ts"] = now_m
    except Exception as exc:
        log.warning("宽基 ETF 盘中基线落盘失败: %s", exc)


def _roll_em_intraday_day_if_needed(st: dict, new_date: str | None) -> bool:
    prev_date = st.get("baseline_day")
    if not new_date or not prev_date or new_date <= prev_date:
        return False
    n_slots = len(SLOTS)
    for code, arr in list(st["today_amts"].items()):
        if st["today_complete"].get(code) and len(arr) >= MIN_ROLLOVER_SLOTS:
            padded = list(arr[:n_slots])
            if len(padded) < n_slots:
                padded.extend([0.0] * (n_slots - len(padded)))
            st["history_days"].setdefault(prev_date, {})[code] = padded
    _prune_intraday_history(st["history_days"])
    st["today_amts"].clear()
    st["today_prices"].clear()
    st["today_complete"].clear()
    st["baselines"].clear()
    st["baseline_day"] = new_date
    _rebuild_em_anchor_baselines(st, new_date)
    return True


def _merge_em_etf_snapshots_into_today(
    st: dict,
    snap_date: str | None,
    snap_time: str | None,
    snaps: dict[str, dict],
) -> bool:
    """用 35 只批量快照同步推进 9 只旗舰锚点 ETF 的 1m 曲线，盘中免去轮询 push2his。"""
    if not snap_date or not snaps:
        return False
    snap_hm = snap_time[11:16] if snap_time and len(snap_time) >= 16 else None
    slot_idx = _clamp_slot_idx(snap_hm)
    if slot_idx is None:
        return False

    changed = False
    if _roll_em_intraday_day_if_needed(st, snap_date):
        changed = True
    elif st.get("baseline_day") is None:
        st["baseline_day"] = snap_date
        _rebuild_em_anchor_baselines(st, snap_date)
    elif snap_date < st["baseline_day"]:
        return False

    for spec in ETF_SPECS:
        if not spec["anchor"]:
            continue
        code = spec["code"]
        snap = snaps.get(code)
        if not snap:
            continue
        amt = snap.get("snap_amt")
        price = snap.get("price")
        if amt is None or price is None:
            continue

        ta = st["today_amts"].get(code)
        tp = st["today_prices"].get(code)
        if not ta:
            if slot_idx == 0:
                st["today_amts"][code] = [round(max(0.0, amt), 3)]
                st["today_prices"][code] = [round(price, 3)]
                st["today_complete"][code] = True
                changed = True
            else:
                st["today_complete"][code] = False
            continue

        if not st["today_complete"].get(code):
            continue

        cur_last = len(ta) - 1
        if not tp or len(tp) < len(ta):
            tp = [round(price, 3)] * len(ta)
            st["today_prices"][code] = tp

        if slot_idx <= cur_last:
            prev_sum = sum(ta[:-1])
            if amt >= prev_sum:
                ta[-1] = round(amt - prev_sum, 3)
            tp[-1] = round(price, 3)
        else:
            gap = slot_idx - cur_last
            if gap <= MAX_LIVE_GAP_SLOTS:
                prev_sum = sum(ta)
                delta = max(0.0, amt - prev_sum)
                if gap == 1:
                    ta.append(round(delta, 3))
                else:
                    per = round(delta / gap, 3)
                    rem = round(max(0.0, delta - per * (gap - 1)), 3)
                    ta.extend([per] * (gap - 1))
                    ta.append(rem)
                tp.extend([round(price, 3)] * gap)
                changed = True
            else:
                st["today_complete"][code] = False
    return changed


def _em_anchors_needing_backfill(st: dict, *, include_topup: bool = False) -> list[tuple[dict, int]]:
    ref_date = st.get("baseline_day") or st.get("snap_date")
    history_days = st["history_days"]
    urgent: list[tuple[dict, int]] = []
    topup: list[tuple[dict, int]] = []
    for spec in ETF_SPECS:
        if not spec["anchor"]:
            continue
        code = spec["code"]
        hist_count = sum(
            1 for d, m in history_days.items()
            if (not ref_date or d < ref_date) and code in m and len(m[code]) == len(SLOTS)
        )
        has_base = code in st["baselines"] or hist_count >= 1
        missing_today = (not st["today_amts"].get(code)) or (not st["today_complete"].get(code))
        if (not has_base) or missing_today:
            ndays = 5 if (not has_base or hist_count < TARGET_HIST_DAYS) else 1
            urgent.append((spec, ndays))
        elif include_topup and hist_count < TARGET_HIST_DAYS:
            topup.append((spec, 5))
    return urgent + topup


def _backfill_em_anchors(
    st: dict,
    *,
    max_anchors: int | None = None,
    include_topup: bool = False,
) -> int:
    pending = _em_anchors_needing_backfill(st, include_topup=include_topup)
    if not pending:
        return 0
    succeeded = 0
    attempted = 0
    for spec, ndays in pending:
        if _his_backoff.blocked():
            break
        if max_anchors is not None and attempted >= max_anchors:
            break
        attempted += 1
        code = spec["code"]
        try:
            day, hdays, amap, pmap = _fetch_em_etf_trends(spec["secid"], ndays)
        except Exception as exc:
            _his_backoff.record_failure()
            log.debug("锚点 ETF 分时回补跳过 code=%s ndays=%s: %s", code, ndays, exc)
            continue
        _his_backoff.record_success()
        if not day:
            continue
        if st.get("baseline_day") is None:
            st["baseline_day"] = day
        elif day > st["baseline_day"]:
            _roll_em_intraday_day_if_needed(st, day)
        for d in hdays:
            arr = amap.get(d)
            if arr and len(arr) == len(SLOTS):
                st["history_days"].setdefault(d, {})[code] = arr
        _prune_intraday_history(st["history_days"])
        if hdays:
            _rebuild_em_anchor_baselines(st, st["baseline_day"])
            if code not in st["baselines"]:
                st["baselines"][code] = _build_median_baseline(amap, hdays)
        if day == st["baseline_day"] and amap.get(day):
            st["today_amts"][code] = amap[day]
            st["today_prices"][code] = pmap[day]
            st["today_complete"][code] = True
        _save_em_intraday_disk(st, force=True)
        succeeded += 1
    return succeeded


def _scale_seeded_etf_today(ta: list[float], snap_amt: float | None) -> list[float]:
    if not ta or snap_amt is None or snap_amt <= 0:
        return list(ta)
    tc_sum = sum(ta)
    if tc_sum <= 0:
        return list(ta)
    ratio = snap_amt / tc_sum
    if abs(ratio - 1.0) <= 0.05:
        scaled = [round(max(0.0, v * ratio), 3) for v in ta]
        diff = round(snap_amt - sum(scaled), 3)
        if scaled and scaled[-1] + diff >= 0:
            scaled[-1] = round(scaled[-1] + diff, 3)
        return scaled
    return list(ta)


def _seed_em_anchors_from_tencent(st: dict, *, stop_event: threading.Event | None = None) -> int:
    """东财 push2his 限流期间，用腾讯 5 日分时为缺失基线/缺口的 9 只锚点 ETF 提供过渡种子；
    绝不覆盖已有历史日，后续盘中仍由东财 ulist 自采推进并在次日自动滚存替换。"""
    if _backup_backoff.blocked():
        return 0
    seeded = 0
    for spec in ETF_SPECS:
        if stop_event is not None and stop_event.is_set():
            break
        if not spec["anchor"]:
            continue
        code = spec["code"]
        has_base = code in st["baselines"]
        has_today = bool(st["today_amts"].get(code)) and bool(st["today_complete"].get(code))
        if has_base and has_today:
            continue
        try:
            day, hdays, amap, pmap = _fetch_tc_etf_fdays(code)
        except Exception as exc:
            log.debug("锚点 ETF 过渡基线借用腾讯分时失败 code=%s: %s", code, exc)
            continue
        if not day:
            continue
        if st.get("baseline_day") is None:
            st["baseline_day"] = day
        elif day > st["baseline_day"]:
            _roll_em_intraday_day_if_needed(st, day)

        updated = False
        for d in hdays:
            arr = amap.get(d)
            if arr and len(arr) == len(SLOTS) and code not in st["history_days"].get(d, {}):
                st["history_days"].setdefault(d, {})[code] = arr
                updated = True
        if not has_today and day == st["baseline_day"] and amap.get(day):
            ta = list(amap[day])
            snap = st["snaps"].get(code)
            if snap and st.get("snap_date") == day:
                ta = _scale_seeded_etf_today(ta, snap.get("snap_amt"))
            st["today_amts"][code] = ta
            st["today_prices"][code] = list(pmap[day])
            st["today_complete"][code] = True
            updated = True
        if updated:
            _prune_intraday_history(st["history_days"])
            if hdays:
                _rebuild_em_anchor_baselines(st, st["baseline_day"])
                if code not in st["baselines"]:
                    st["baselines"][code] = _build_median_baseline(amap, hdays)
            _save_em_intraday_disk(st, force=True)
            seeded += 1
    return seeded


def _refresh_intraday(source: str, now_mono: float, force: bool = False) -> dict:
    st = _ensure_intraday_state(source)
    if source == "eastmoney":
        _load_em_intraday_disk(st)

    if force or not st["snaps"] or (now_mono - st["snap_ts"]) >= SNAPSHOT_TTL_S:
        if source == "eastmoney":
            s_date, s_time, snaps = _fetch_em_etf_snapshots()
        else:
            s_date, s_time, snaps = _fetch_tc_etf_snapshots()
        st["snap_date"] = s_date
        st["snap_time"] = s_time
        st["snaps"] = snaps
        st["snap_ts"] = now_mono
        if source == "eastmoney":
            slot_changed = _merge_em_etf_snapshots_into_today(st, s_date, s_time, snaps)
            _save_em_intraday_disk(st, force=slot_changed and st.get("last_save_ts", 0.0) == 0.0)

    if source == "eastmoney":
        if _em_anchors_needing_backfill(st, include_topup=False):
            if not _sampler_running():
                _backfill_em_anchors(st, max_anchors=None, include_topup=False)
            elif not st["baselines"]:
                _backfill_em_anchors(st, max_anchors=1, include_topup=False)
            if _em_anchors_needing_backfill(st, include_topup=False):
                _seed_em_anchors_from_tencent(st)
        st["today_ts"] = now_mono
    else:
        snap_date = st["snap_date"]
        base_file = _cache_dir() / f"etf_intraday_base_{source}.json"
        if not st["baselines"] and snap_date:
            try:
                disk_b = json.loads(base_file.read_text(encoding="utf-8"))
                if isinstance(disk_b, dict) and disk_b.get("day") == snap_date and isinstance(disk_b.get("baselines"), dict):
                    st["baselines"] = disk_b["baselines"]
                    st["baseline_day"] = snap_date
            except Exception:
                pass

        need_baseline = (not st["baselines"]) or (snap_date and st["baseline_day"] != snap_date)
        need_today = force or need_baseline or (now_mono - st["today_ts"]) >= TRENDS_TTL_S

        if need_baseline or need_today:
            trade_day = st["baseline_day"]
            anchors = [s for s in ETF_SPECS if s["anchor"]]
            for spec in anchors:
                try:
                    day, hdays, amap, pmap = _fetch_tc_etf_fdays(spec["code"])
                except Exception as exc:
                    log.debug("锚点 ETF 分时拉取跳过 code=%s: %s", spec["code"], exc)
                    continue
                if not day:
                    continue
                if trade_day is None or day > trade_day:
                    trade_day = day
                if need_baseline and hdays:
                    st["baselines"][spec["code"]] = _build_median_baseline(amap, hdays)
                st["today_amts"][spec["code"]] = amap[day]
                st["today_prices"][spec["code"]] = pmap[day]

            if trade_day:
                st["baseline_day"] = trade_day
                if need_baseline and st["baselines"]:
                    try:
                        cache_store.publish_json(base_file, {"ts": time.time(), "day": trade_day, "baselines": st["baselines"]})
                    except Exception as exc:
                        log.warning("宽基 ETF 备源基线落盘失败: %s", exc)
            st["today_ts"] = now_mono

    trade_date = st["baseline_day"] or st["snap_date"] or datetime.now(_TZ).strftime("%Y-%m-%d")
    same_day = bool(st["snap_date"] and st["snap_date"] == trade_date)
    snap_hm = st["snap_time"][11:16] if st["snap_time"] and len(st["snap_time"]) >= 16 else None
    target_idx = _clamp_slot_idx(snap_hm) if same_day else None

    rvols: dict[str, float | None] = {}
    same_ratios: dict[str, float | None] = {}
    all_surges: list[dict] = []
    anchor_cur_sum = 0.0
    anchor_med_sum = 0.0
    anchor_h23_cur_sum = 0.0
    anchor_h23_med_sum = 0.0

    for spec in ETF_SPECS:
        if not spec["anchor"]:
            continue
        code = spec["code"]
        ta_raw = st["today_amts"].get(code)
        tp_raw = st["today_prices"].get(code)
        ma = st["baselines"].get(code)
        snap = st["snaps"].get(code) or {}
        is_complete = st["today_complete"].get(code, True) if source == "eastmoney" else True
        if not ta_raw or not ma or not is_complete:
            continue
        ta = list(ta_raw)
        tp = list(tp_raw or [])
        stale_gap = False
        if same_day and target_idx is not None:
            gap = target_idx - (len(ta) - 1)
            if gap > MAX_LIVE_GAP_SLOTS:
                # 存在未回补的多分钟缺口时，绝不补零并将累计差额堆入末根制造假脉冲
                stale_gap = True
            else:
                if gap >= 1:
                    lp = tp[-1] if tp else (snap.get("price") or 0.0)
                    prev_s = sum(ta)
                    snap_amt = snap.get("snap_amt")
                    if snap_amt is not None and snap_amt >= prev_s:
                        delta = snap_amt - prev_s
                        if gap == 1:
                            ta.append(round(delta, 3))
                        else:
                            per = round(delta / gap, 3)
                            rem = round(max(0.0, delta - per * (gap - 1)), 3)
                            ta.extend([per] * (gap - 1))
                            ta.append(rem)
                    else:
                        ta.extend([0.0] * gap)
                    tp.extend([lp] * gap)
                elif snap.get("snap_amt") is not None and ta:
                    prev_s = sum(ta[:-1])
                    if snap["snap_amt"] >= prev_s:
                        ta[-1] = round(snap["snap_amt"] - prev_s, 3)
                if snap.get("price") is not None and tp:
                    tp[-1] = round(snap["price"], 3)
        elif same_day and snap.get("snap_amt") is not None and ta:
            prev_s = sum(ta[:-1])
            if snap["snap_amt"] >= prev_s:
                ta[-1] = round(snap["snap_amt"] - prev_s, 3)
        if stale_gap:
            continue
        rv, sr, evs = _analyze_anchor_rvol(spec, ta, tp, ma, snap, trade_date)
        rvols[code] = rv
        same_ratios[code] = sr
        all_surges.extend(evs)
        c_sum = sum(ta)
        m_sum = sum(ma[: len(ta)])
        anchor_cur_sum += c_sum
        anchor_med_sum += m_sum
        if spec["huijin23"]:
            anchor_h23_cur_sum += c_sum
            anchor_h23_med_sum += m_sum

    all_surges.sort(key=lambda e: (-e["idx"], -e["rvol"]))
    return {
        "source": source,
        "source_label": "东财主源" if source == "eastmoney" else "腾讯备源",
        "degraded": source != "eastmoney",
        "trade_date": trade_date,
        "updated_at": st["snap_time"] or datetime.now(_TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "snaps": dict(st["snaps"]),
        "rvols": rvols,
        "same_ratios": same_ratios,
        "pool_same_ratio_h23": round(anchor_h23_cur_sum / anchor_h23_med_sum, 2) if anchor_h23_med_sum > 0.1 else None,
        "pool_same_ratio_all35": round(anchor_cur_sum / anchor_med_sum, 2) if anchor_med_sum > 0.1 else None,
        "surges": all_surges,
    }


def _sampler_step() -> None:
    """盘中后台采样单步：用 35 只批量快照持续推进 9 只锚点 1m 曲线，并低频逐只回补缺失基线。"""
    with _intraday_lock:
        now_mono = time.monotonic()
        st = _ensure_intraday_state("eastmoney")
        _load_em_intraday_disk(st)
        if not st["snaps"] or (now_mono - st["snap_ts"]) >= (_SAMPLER_TICK_S - 1.0):
            try:
                s_date, s_time, snaps = _fetch_em_etf_snapshots()
                st["snap_date"] = s_date
                st["snap_time"] = s_time
                st["snaps"] = snaps
                st["snap_ts"] = now_mono
                _merge_em_etf_snapshots_into_today(st, s_date, s_time, snaps)
                _save_em_intraday_disk(st)
            except Exception as exc:
                log.debug("宽基 ETF 后台快照采样失败: %s", exc)
        if not _his_backoff.blocked():
            _backfill_em_anchors(st, max_anchors=1, include_topup=True)
        if _em_anchors_needing_backfill(st, include_topup=False):
            _seed_em_anchors_from_tencent(st, stop_event=_sampler_stop)


def _sampler_running() -> bool:
    t = _sampler_thread
    return t is not None and t.is_alive()


def start_sampler(is_cn_open_fn: Callable[[], bool]) -> bool:
    """在真实模式且采集器启用时启动宽基 ETF 盘中自采与低频基线回补线程（demo 模式不得调用）。"""
    global _sampler_thread
    with _sampler_lock:
        if _sampler_thread is not None and _sampler_thread.is_alive():
            return False
        _sampler_stop.clear()

        def _loop() -> None:
            if _sampler_stop.wait(1.0):
                return
            while not _sampler_stop.is_set():
                try:
                    if is_cn_open_fn():
                        _sampler_step()
                except Exception:
                    log.warning("宽基 ETF 后台采样异常", exc_info=True)
                _sampler_stop.wait(_SAMPLER_TICK_S)

        _sampler_thread = threading.Thread(target=_loop, name="etf-flow-sampler", daemon=True)
        _sampler_thread.start()
        return True


def stop_sampler() -> None:
    global _sampler_thread
    with _sampler_lock:
        _sampler_stop.set()
        t = _sampler_thread
        _sampler_thread = None
    if t is not None and t.is_alive():
        t.join(timeout=2.0)


def _get_intraday(*, force: bool = False) -> dict:
    global _last_intraday, _last_intraday_ts
    with _intraday_lock:
        now_mono = time.monotonic()
        if not force and _last_intraday is not None and (now_mono - _last_intraday_ts) < SNAPSHOT_TTL_S:
            return _last_intraday

        errors: list[str] = []
        for source, policy in (("eastmoney", _primary_backoff), ("tencent", _backup_backoff)):
            if policy.blocked():
                errors.append(f"{source}: 退避中")
                continue
            try:
                res = _refresh_intraday(source, now_mono, force=force)
                policy.record_success()
                _last_intraday = res
                _last_intraday_ts = now_mono
                return res
            except Exception as exc:
                policy.record_failure()
                log.warning("宽基 ETF 盘中拉取失败 source=%s: %s", source, exc)
                errors.append(f"{source}: {exc}")

        if _last_intraday is not None:
            return {**_last_intraday, "degraded": True, "stale": True}
        raise RuntimeError("宽基 ETF 数据暂不可用（" + "；".join(errors) + "）")


# ---------- 对外门面 ----------


def get_etf_flow(*, pool: str = "huijin23", force: bool = False) -> dict:
    """返回核心宽基 ETF 盘中实时状态、旗舰脉冲事件及 5 年官方份额净申赎序列。"""
    norm_pool = (pool or "huijin23").strip().lower()
    if norm_pool not in ("huijin23", "all35"):
        raise ValueError(f"unsupported pool: {pool}")

    intra = _get_intraday(force=force)
    _ensure_daily_async(force=force)

    d_state = _load_daily_cache()
    daily_view = compute_daily_view(
        d_state.get("shares") or {},
        d_state.get("navs") or {},
        d_state.get("index_closes") or {},
        pool=norm_pool,
    )

    active_specs = [s for s in ETF_SPECS if (norm_pool == "all35" or s["huijin23"])]
    snaps = intra["snaps"]
    rvols = intra["rvols"]
    per_etf_daily = daily_view.get("per_etf") or {}
    per_grp_daily = daily_view.get("per_group") or {}

    total_live_amt = 0.0
    total_live_net = 0.0
    has_live_net = False
    max_pool_rvol = 0.0

    groups_out: list[dict] = []
    for gid, gname, _, _, iname in GROUP_SPECS:
        g_specs = [s for s in active_specs if s["group_id"] == gid]
        if not g_specs:
            continue
        etf_rows: list[dict] = []
        g_live_amt = 0.0
        g_live_net = 0.0
        g_has_net = False
        g_max_rvol = 0.0
        for s in g_specs:
            code = s["code"]
            sn = snaps.get(code) or {}
            ed = per_etf_daily.get(code) or {}
            amt = sn.get("snap_amt") or 0.0
            ni = sn.get("net_inflow")
            rv = rvols.get(code)
            g_live_amt += amt
            if ni is not None:
                g_live_net += ni
                g_has_net = True
            if rv is not None and rv > g_max_rvol:
                g_max_rvol = rv
            etf_rows.append({
                "code": code,
                "name": s["name"],
                "huijin23": s["huijin23"],
                "anchor": s["anchor"],
                "price": sn.get("price"),
                "pct": sn.get("pct"),
                "live_amt": round(amt, 2),
                "net_inflow": ni,
                "outer_ratio": sn.get("outer_ratio"),
                "rvol": rv,
                "latest_net": ed.get("latest_net"),
                "net_5d": ed.get("net_5d"),
                "net_20d": ed.get("net_20d"),
                "hold_mv": ed.get("hold_mv"),
            })
        total_live_amt += g_live_amt
        if g_has_net:
            total_live_net += g_live_net
            has_live_net = True
        if g_max_rvol > max_pool_rvol:
            max_pool_rvol = g_max_rvol
        gd = per_grp_daily.get(gid) or {}
        groups_out.append({
            "id": gid,
            "name": gname,
            "index_name": iname,
            "count": len(etf_rows),
            "live_amt": round(g_live_amt, 1),
            "live_net_inflow": round(g_live_net, 2) if g_has_net else None,
            "max_rvol": round(g_max_rvol, 2) if g_max_rvol > 0 else None,
            "latest_net": gd.get("latest_net"),
            "net_5d": gd.get("net_5d"),
            "net_20d": gd.get("net_20d"),
            "hold_mv": gd.get("hold_mv_latest"),
            "etfs": etf_rows,
        })

    surges = [
        ev for ev in intra["surges"]
        if (norm_pool == "all35" or ev.get("huijin23"))
    ]

    return {
        "mode": "real",
        "available": True,
        "pool": norm_pool,
        "pool_count": len(active_specs),
        "source": intra["source"],
        "source_label": intra["source_label"],
        "degraded": bool(intra.get("degraded")),
        "stale": bool(intra.get("stale")),
        "trade_date": intra["trade_date"],
        "updated_at": intra["updated_at"],
        "live_summary": {
            "total_amt": round(total_live_amt, 1),
            "total_net_inflow": round(total_live_net, 2) if has_live_net else None,
            "max_rvol": round(max_pool_rvol, 2) if max_pool_rvol > 0 else None,
            "same_slot_ratio": intra["pool_same_ratio_all35"] if norm_pool == "all35" else intra["pool_same_ratio_h23"],
        },
        "surges": surges,
        "groups": groups_out,
        "daily": {
            **daily_view,
            "building": _daily_worker_running,
            "backfill_complete": bool(d_state.get("backfill_complete")),
            "backfill_progress": _daily_progress_pct if _daily_worker_running else (100 if d_state.get("backfill_complete") else 0),
        },
    }
