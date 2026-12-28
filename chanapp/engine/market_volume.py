"""A 股大盘与核心宽基实时量能观测（显示层，不经 K 线事实库）。

主源：东方财富（批量快照 ulist.np/get 盘中自采 1 分钟序列 + 磁盘滚存近 4 日历史基线；
     仅在冷启动无历史或出现多分钟缺口时，按单只指数低频向 push2his trends2/get 与 fflow/kline/get 增量补齐）；
备源：腾讯行情（批量快照 qt.gtimg.cn + 5 日 1 分钟分时 web.ifzq.gtimg.cn/appstock/app/day/query）。

设计约束：
- 严格「同源比同源」：主源与备源各自维护独立的历史基线缓存，切源时整套切换，绝不混用东财今日与腾讯昨日；
  冷启动阶段在东财上证与深证尚未补齐有效历史基线与当日连续分时前，自动回落腾讯备源；
- 中证2000（2.932000）仅东财支持，切到腾讯备源时该项标记 available=False，不影响其余指数；
- 服务端统一缓存（快照 TTL 8 秒、盘中 1 分钟曲线由 ulist 快照实时推进并持久化落盘，次日自动滚存历史基线），
  前台读路径绝不因 push2his 限流而阻塞，多标签页不放大上游请求；
- 全部金额统一为「亿元」，不依赖 engine/kline/ 模块（由 test_architecture_guards.py 守护）。
"""
from __future__ import annotations

import json
import logging
import math
import re
import statistics
import threading
import time
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Callable
from zoneinfo import ZoneInfo

from . import cache_store, swr
from .feeds.throttle import throttle as _throttle_fn

log = logging.getLogger(__name__)

_TZ = ZoneInfo("Asia/Shanghai")

SNAPSHOT_TTL_S = 8.0
TRENDS_TTL_S = 60.0
PRIMARY_THROTTLE_S = 0.25
PUSH2HIS_THROTTLE_S = 0.6
BACKUP_THROTTLE_S = 0.25
BACKOFF_AFTER_FAILURES = 2
BACKOFF_SECONDS = 30.0
HIS_BACKOFF_SCHEDULE: tuple[float, ...] = (60.0, 300.0, 900.0, 1800.0)
MAX_HIST_DAYS = 5
TARGET_HIST_DAYS = 4
MIN_ROLLOVER_SLOTS = 235
MAX_LIVE_GAP_SLOTS = 2
_SAMPLER_TICK_S = 15.0
_DISK_SAVE_INTERVAL_S = 60.0

_EM_HEADERS = {
    "Accept": "*/*",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
}
_EM_ULIST_URL = "https://push2.eastmoney.com/api/qt/ulist.np/get"
_EM_TRENDS_URL = "https://push2his.eastmoney.com/api/qt/stock/trends2/get"
_EM_FFLOW_URL = "https://push2.eastmoney.com/api/qt/stock/fflow/kline/get"
_TC_QT_URL = "https://qt.gtimg.cn/q={codes}"
_TC_FDAYS_URL = "https://web.ifzq.gtimg.cn/appstock/app/day/query?code={code}"

# 规范化 241 个 A 股分钟槽位：09:30（集合竞价）+ 09:31..11:30（120）+ 13:01..15:00（120）
SLOTS: tuple[str, ...] = tuple(
    [f"{m // 60:02d}:{m % 60:02d}" for m in range(9 * 60 + 30, 11 * 60 + 31)]
    + [f"{m // 60:02d}:{m % 60:02d}" for m in range(13 * 60 + 1, 15 * 60 + 1)]
)
SLOT_INDEX: dict[str, int] = {hm: i for i, hm in enumerate(SLOTS)}

# (key, em_secid, tc_code_or_None, name, can_open_kline)
INDEX_SPECS: tuple[tuple[str, str, str | None, str, bool], ...] = (
    ("sh000001", "1.000001", "sh000001", "上证指数", True),
    ("sz399001", "0.399001", "sz399001", "深证成指", True),
    ("sh000016", "1.000016", "sh000016", "上证50", True),
    ("sh000300", "1.000300", "sh000300", "沪深300", True),
    ("sh000688", "1.000688", "sh000688", "科创50", True),
    ("sh000852", "1.000852", "sh000852", "中证1000", True),
    ("csi932000", "2.932000", None, "中证2000", False),
    ("sz399006", "0.399006", "sz399006", "创业板指", True),
)

_TC_ROW_RE = re.compile(r'v_((?:sh|sz)\d{6})="([^"\r\n]*)";')

_em_session = None
_em_session_lock = threading.Lock()
_refresh_lock = threading.Lock()
_sampler_lock = threading.Lock()
_sampler_stop = threading.Event()
_sampler_thread: threading.Thread | None = None

_primary_backoff = swr.BackoffPolicy(BACKOFF_AFTER_FAILURES, BACKOFF_SECONDS)
_his_backoff = swr.ExpBackoffPolicy(HIS_BACKOFF_SCHEDULE)
_backup_backoff = swr.BackoffPolicy(BACKOFF_AFTER_FAILURES, BACKOFF_SECONDS)

# 每个来源独立缓存：{baseline_day, hist_days, baselines, today_ts, today_amts, ...}
_source_state: dict[str, dict] = {}
_last_payload: dict | None = None
_last_payload_ts: float = 0.0


def _reset_state() -> None:
    """测试辅助：清空内存缓存与退避状态。"""
    global _last_payload, _last_payload_ts
    _primary_backoff.reset()
    _his_backoff.reset()
    _backup_backoff.reset()
    _source_state.clear()
    _last_payload = None
    _last_payload_ts = 0.0


def _cache_file() -> Path:
    from . import data as engine_data
    d = Path(engine_data.CACHE_DIR) / "display"
    d.mkdir(parents=True, exist_ok=True)
    return d / "market_volume_eastmoney.json"


def _finite(v) -> float | None:
    try:
        num = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return num if math.isfinite(num) else None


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


def _em_get_json(url: str, params: dict) -> dict:
    if "push2his." in url or "trends2" in url or "fflow" in url:
        _throttle_fn(PUSH2HIS_THROTTLE_S, channel="em_push2his")
    else:
        _throttle_fn(PRIMARY_THROTTLE_S)
    try:
        r = _get_em_session().get(url, params=params, headers=_EM_HEADERS, timeout=10)
        r.raise_for_status()
        return r.json()
    except Exception:
        _get_em_session(refresh=True)
        raise


def _tc_get_text(url: str, *, encoding: str = "utf-8") -> str:
    _throttle_fn(BACKUP_THROTTLE_S)
    req = urllib.request.Request(url, headers={"User-Agent": _EM_HEADERS["User-Agent"]})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.read().decode(encoding, errors="replace")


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


def _build_baseline_from_days(day_maps: dict[str, list[float]], hist_days: list[str]) -> dict:
    """从最近若干历史交易日的 241 分钟成交额序列构建昨日与中位基准。"""
    n = len(SLOTS)
    if not hist_days:
        zeros = [0.0] * n
        return {"ya": zeros, "ma": zeros, "af": 0.0}
    arrays = [day_maps[d] for d in hist_days if d in day_maps]
    if not arrays:
        zeros = [0.0] * n
        return {"ya": zeros, "ma": zeros, "af": 0.0}
    ya = [round(x, 2) for x in arrays[-1]]
    ma = [round(statistics.median(arr[i] for arr in arrays), 2) for i in range(n)]
    af = round(sum(sum(arr) for arr in arrays) / len(arrays), 1)
    return {"ya": ya, "ma": ma, "af": af}


# ---------- 东方财富主源 ----------


def _yi_or_none(raw: float | None) -> float | None:
    return round(raw / 1e8, 2) if raw is not None else None


def _fetch_em_snapshots() -> tuple[str | None, str | None, dict[str, dict]]:
    secids = ",".join(spec[1] for spec in INDEX_SPECS)
    payload = _em_get_json(_EM_ULIST_URL, {
        "fltt": 2,
        "secids": secids,
        "fields": "f2,f3,f5,f6,f12,f14,f18,f34,f35,f62,f66,f72,f78,f84,f124,f184",
    })
    diff = (payload.get("data") or {}).get("diff") or []
    by_code = {str(item.get("f12")): item for item in diff if item.get("f12") is not None}
    out: dict[str, dict] = {}
    latest_ts: float = 0.0
    for key, secid, _, name, can_kline in INDEX_SPECS:
        code6 = secid.split(".", 1)[1]
        item = by_code.get(code6)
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
        super_raw = _finite(item.get("f66"))
        large_raw = _finite(item.get("f72"))
        med_raw = _finite(item.get("f78"))
        small_raw = _finite(item.get("f84"))
        ts = _finite(item.get("f124"))
        net_pct = _finite(item.get("f184"))
        if price is None or amt_raw is None:
            continue
        if ts and ts > latest_ts:
            latest_ts = ts
        outer_ratio = None
        if outer_raw is not None and outer_raw >= 0:
            denom = (outer_raw + inner_raw) if (inner_raw is not None and (outer_raw + inner_raw) > 0) else (vol_raw or 0.0)
            if denom > 0 and outer_raw > 0:
                outer_ratio = round(max(0.0, min(100.0, outer_raw / denom * 100.0)), 1)
        out[key] = {
            "name": name,
            "secid": secid,
            "can_kline": can_kline,
            "available": True,
            "price": round(price, 2),
            "pct": round(pct, 2) if pct is not None else (round((price / pc - 1) * 100, 2) if pc else 0.0),
            "pc": round(pc, 2) if pc is not None else None,
            "snap_amt": round(amt_raw / 1e8, 2),
            "net_inflow": _yi_or_none(net_raw),
            "net_inflow_pct": round(net_pct, 2) if net_pct is not None else None,
            "super_inflow": _yi_or_none(super_raw),
            "large_inflow": _yi_or_none(large_raw),
            "med_inflow": _yi_or_none(med_raw),
            "small_inflow": _yi_or_none(small_raw),
            "outer_ratio": outer_ratio,
        }
    if "sh000001" not in out or "sz399001" not in out:
        raise RuntimeError("东财快照缺少上证或深证指数")
    snap_date = None
    snap_time = None
    if latest_ts > 0:
        dt = datetime.fromtimestamp(latest_ts, tz=_TZ)
        snap_date = dt.strftime("%Y-%m-%d")
        snap_time = dt.strftime("%Y-%m-%d %H:%M:%S")
    return snap_date, snap_time, out


def _fetch_em_fflow_for(secid: str) -> tuple[str | None, list[float]]:
    """拉取东财当日 1 分钟主力净流入累计曲线（软依赖，单标异常由调用方吞掉隔离）。"""
    payload = _em_get_json(_EM_FFLOW_URL, {
        "lmt": 0,
        "klt": 1,
        "secid": secid,
        "fields1": "f1,f2,f3,f7",
        "fields2": "f51,f52",
    })
    klines = (payload.get("data") or {}).get("klines") or []
    pts: dict[int, float] = {}
    trade_day: str | None = None
    last_idx = -1
    for row in klines:
        parts = str(row).split(",")
        if len(parts) < 2:
            continue
        ts_str = parts[0]
        if len(ts_str) < 16:
            continue
        day, hm = ts_str[:10], ts_str[11:16]
        idx = _slot_from_hm(hm)
        val = _finite(parts[1])
        if idx is None or val is None:
            continue
        if trade_day is None or day >= trade_day:
            if trade_day is not None and day > trade_day:
                pts.clear()
                last_idx = -1
            trade_day = day
            pts[idx] = round(val / 1e8, 2)
            if idx > last_idx:
                last_idx = idx
    if trade_day is None or last_idx < 0:
        return None, []
    series: list[float] = []
    carry = 0.0
    for i in range(last_idx + 1):
        if i in pts:
            carry = pts[i]
        series.append(carry)
    return trade_day, series


def _fetch_em_trends_for(secid: str, ndays: int) -> tuple[str | None, list[str], dict[str, list[float]], dict[str, list[float]]]:
    payload = _em_get_json(_EM_TRENDS_URL, {
        "secid": secid,
        "fields1": "f1,f2,f3,f8",
        "fields2": "f51,f53,f57",
        "ndays": ndays,
        "iscr": 0,
    })
    trends = (payload.get("data") or {}).get("trends") or []
    amts_by_day: dict[str, list[float]] = {}
    prices_by_day: dict[str, list[float]] = {}
    last_slot_by_day: dict[str, int] = {}
    for row in trends:
        parts = str(row).split(",")
        if len(parts) < 3:
            continue
        ts_str = parts[0]
        if len(ts_str) < 16:
            continue
        day, hm = ts_str[:10], ts_str[11:16]
        idx = _slot_from_hm(hm)
        if idx is None:
            continue
        price = _finite(parts[1])
        amt = _finite(parts[2])
        if price is None or amt is None:
            continue
        if day not in amts_by_day:
            amts_by_day[day] = [0.0] * len(SLOTS)
            prices_by_day[day] = [0.0] * len(SLOTS)
            last_slot_by_day[day] = -1
        amts_by_day[day][idx] = round(max(0.0, amt / 1e8), 2)
        prices_by_day[day][idx] = round(price, 2)
        if idx > last_slot_by_day[day]:
            last_slot_by_day[day] = idx
    days = sorted(amts_by_day.keys())
    if not days:
        return None, [], {}, {}
    latest_day = days[-1]
    hist_days = days[:-1]
    # 截断最新交易日到最后一个有数据的分钟槽位
    last_idx = max(0, last_slot_by_day[latest_day])
    amts_by_day[latest_day] = amts_by_day[latest_day][: last_idx + 1]
    prices_by_day[latest_day] = prices_by_day[latest_day][: last_idx + 1]
    return latest_day, hist_days, amts_by_day, prices_by_day


# ---------- 腾讯备源 ----------


def _fetch_tc_snapshots() -> tuple[str | None, str | None, dict[str, dict]]:
    codes = [spec[2] for spec in INDEX_SPECS if spec[2]]
    text = _tc_get_text(_TC_QT_URL.format(codes=",".join(codes)), encoding="gb18030")
    raw_rows = {code: body.split("~") for code, body in _TC_ROW_RE.findall(text)}
    out: dict[str, dict] = {}
    latest_stamp = ""
    for key, secid, tc_code, name, can_kline in INDEX_SPECS:
        if not tc_code:
            out[key] = {
                "name": name,
                "secid": secid,
                "can_kline": can_kline,
                "available": False,
            }
            continue
        fields = raw_rows.get(tc_code)
        if not fields or len(fields) <= 37:
            continue
        price = _finite(fields[3])
        pc = _finite(fields[4])
        pct = _finite(fields[32])
        amt_wan = _finite(fields[37])
        stamp = fields[30] if len(fields) > 30 else ""
        if price is None or amt_wan is None:
            continue
        if len(stamp) >= 14 and stamp[:14].isdigit() and stamp[:14] > latest_stamp:
            latest_stamp = stamp[:14]
        out[key] = {
            "name": name,
            "secid": secid,
            "can_kline": can_kline,
            "available": True,
            "price": round(price, 2),
            "pct": round(pct, 2) if pct is not None else (round((price / pc - 1) * 100, 2) if pc else 0.0),
            "pc": round(pc, 2) if pc is not None else None,
            "snap_amt": round(amt_wan / 1e4, 2),
        }
    if not (out.get("sh000001") or {}).get("available") or not (out.get("sz399001") or {}).get("available"):
        raise RuntimeError("腾讯快照缺少上证或深证指数")
    snap_date = None
    snap_time = None
    if len(latest_stamp) == 14:
        snap_date = f"{latest_stamp[:4]}-{latest_stamp[4:6]}-{latest_stamp[6:8]}"
        snap_time = f"{snap_date} {latest_stamp[8:10]}:{latest_stamp[10:12]}:{latest_stamp[12:14]}"
    return snap_date, snap_time, out


def _fetch_tc_fdays_for(tc_code: str) -> tuple[str | None, list[str], dict[str, list[float]], dict[str, list[float]]]:
    text = _tc_get_text(_TC_FDAYS_URL.format(code=tc_code), encoding="utf-8")
    payload = json.loads(text)
    day_list = ((payload.get("data") or {}).get(tc_code) or {}).get("data") or []
    amts_by_day: dict[str, list[float]] = {}
    prices_by_day: dict[str, list[float]] = {}
    last_slot_by_day: dict[str, int] = {}
    for entry in day_list:
        raw_d = str(entry.get("date") or "")
        if len(raw_d) != 8 or not raw_d.isdigit():
            continue
        day = f"{raw_d[:4]}-{raw_d[4:6]}-{raw_d[6:8]}"
        rows = entry.get("data") or []
        amts = [0.0] * len(SLOTS)
        prices = [0.0] * len(SLOTS)
        prev_cum = 0.0
        last_idx = -1
        for line in rows:
            parts = str(line).split()
            if len(parts) < 4 or len(parts[0]) != 4:
                continue
            hm = f"{parts[0][:2]}:{parts[0][2:]}"
            if hm == "13:00":
                # 腾讯 13:00 是午盘起点占位，累计额与 11:30 相同，跳过以免与 241 槽位错位
                continue
            idx = SLOT_INDEX.get(hm)
            if idx is None:
                continue
            price = _finite(parts[1])
            cum_cny = _finite(parts[3])
            if price is None or cum_cny is None:
                continue
            delta_yi = max(0.0, (cum_cny - prev_cum) / 1e8)
            prev_cum = max(prev_cum, cum_cny)
            amts[idx] = round(delta_yi, 2)
            prices[idx] = round(price, 2)
            if idx > last_idx:
                last_idx = idx
        if last_idx >= 0:
            amts_by_day[day] = amts
            prices_by_day[day] = prices
            last_slot_by_day[day] = last_idx
    days = sorted(amts_by_day.keys())
    if not days:
        return None, [], {}, {}
    latest_day = days[-1]
    hist_days = days[:-1]
    last_idx = max(0, last_slot_by_day[latest_day])
    amts_by_day[latest_day] = amts_by_day[latest_day][: last_idx + 1]
    prices_by_day[latest_day] = prices_by_day[latest_day][: last_idx + 1]
    return latest_day, hist_days, amts_by_day, prices_by_day


# ---------- 统一刷新与拼装 ----------


def _patch_live_tip(today_amts: list[float], today_prices: list[float], snap: dict, target_idx: int | None) -> tuple[list[float], list[float]]:
    """用最新 10 秒快照补齐/校正末端正在形成的分钟槽位，使累计成交额与快照零差。"""
    ta = list(today_amts)
    tp = list(today_prices)
    if not ta:
        return ta, tp
    if target_idx is not None and target_idx >= len(ta):
        last_p = tp[-1] if tp else (snap.get("price") or 0.0)
        while len(ta) <= target_idx:
            ta.append(0.0)
            tp.append(last_p)
    if snap.get("price") is not None:
        tp[-1] = round(snap["price"], 2)
    snap_amt = snap.get("snap_amt")
    if snap_amt is not None:
        prev_sum = sum(ta[:-1])
        tail = max(0.0, snap_amt - prev_sum)
        # 仅当快照额不小于已有分钟累计（盘中推进），或差距较小时校正末根
        if snap_amt >= prev_sum:
            ta[-1] = round(tail, 2)
    return ta, tp


def _patch_flow_tip(today_flows: list[float] | None, snap: dict, target_idx: int | None) -> list[float] | None:
    """将当日 1 分钟累计主力净流入序列延伸并对齐至最新快照值。"""
    if not today_flows:
        return None
    tf = list(today_flows)
    if target_idx is not None and target_idx >= len(tf):
        carry = tf[-1]
        while len(tf) <= target_idx:
            tf.append(carry)
    net_now = snap.get("net_inflow")
    if net_now is not None and tf:
        tf[-1] = round(net_now, 2)
    return tf


def _ensure_source_state(source: str) -> dict:
    st = _source_state.setdefault(source, {
        "baseline_day": None,
        "hist_days": [],
        "baselines": {},
        "history_days": {},
        "history_seeded": {},
        "today_ts": 0.0,
        "today_amts": {},
        "today_prices": {},
        "today_flows": {},
        "today_complete": {},
        "today_seeded": {},
        "snap_ts": 0.0,
        "snap_date": None,
        "snap_time": None,
        "snaps": {},
        "disk_loaded": False,
        "last_save_ts": 0.0,
    })
    st.setdefault("history_days", {})
    st.setdefault("history_seeded", {})
    st.setdefault("today_flows", {})
    st.setdefault("today_complete", {})
    st.setdefault("today_seeded", {})
    st.setdefault("disk_loaded", False)
    st.setdefault("last_save_ts", 0.0)
    return st


def _rebuild_em_baselines(st: dict, ref_date: str | None) -> None:
    """从 history_days（严格早于 ref_date）重建各指数最近 4 个交易日的历史基线。"""
    history_days: dict[str, dict[str, list[float]]] = st["history_days"]
    valid_dates = sorted(d for d in history_days if (not ref_date or d < ref_date))
    baselines: dict[str, dict] = {}
    best_hist_days: list[str] = []
    for key, _, _, _, _ in INDEX_SPECS:
        key_days = [d for d in valid_dates if key in history_days[d] and len(history_days[d][key]) == len(SLOTS)]
        if not key_days:
            continue
        use_days = key_days[-TARGET_HIST_DAYS:]
        day_maps = {d: history_days[d][key] for d in use_days}
        baselines[key] = _build_baseline_from_days(day_maps, use_days)
        if len(use_days) > len(best_hist_days) or (len(use_days) == len(best_hist_days) and use_days > best_hist_days):
            best_hist_days = use_days
    st["baselines"] = baselines
    st["hist_days"] = best_hist_days


def _prune_history_days(history_days: dict[str, dict[str, list[float]]], history_seeded: dict[str, set[str]] | None = None) -> None:
    dates = sorted(history_days.keys())
    if len(dates) > MAX_HIST_DAYS:
        for old_d in dates[:-MAX_HIST_DAYS]:
            history_days.pop(old_d, None)
            if history_seeded is not None:
                history_seeded.pop(old_d, None)


def _load_em_disk_state(st: dict) -> None:
    if st.get("disk_loaded"):
        return
    st["disk_loaded"] = True
    try:
        raw = json.loads(_cache_file().read_text(encoding="utf-8"))
    except Exception:
        return
    if not isinstance(raw, dict):
        return
    raw_hist = raw.get("history_days")
    if isinstance(raw_hist, dict):
        for d, day_obj in raw_hist.items():
            if not isinstance(d, str) or len(d) != 10 or not isinstance(day_obj, dict):
                continue
            for key, arr in day_obj.items():
                if isinstance(arr, list) and len(arr) == len(SLOTS):
                    vals = [_finite(v) for v in arr]
                    if all(v is not None for v in vals):
                        st["history_days"].setdefault(d, {})[key] = [round(max(0.0, v), 2) for v in vals]
    raw_seeded = raw.get("history_seeded")
    if isinstance(raw_seeded, dict):
        for d, keys in raw_seeded.items():
            if isinstance(d, str) and d in st["history_days"] and isinstance(keys, list):
                st["history_seeded"][d] = {str(k) for k in keys}
    _prune_history_days(st["history_days"], st["history_seeded"])

    raw_today = raw.get("today")
    if isinstance(raw_today, dict):
        tdate = raw_today.get("date")
        if isinstance(tdate, str) and len(tdate) == 10:
            st["baseline_day"] = tdate
            amts = raw_today.get("amts") or {}
            prices = raw_today.get("prices") or {}
            flows = raw_today.get("flows") or {}
            complete = raw_today.get("complete") or {}
            today_seeded = raw_today.get("seeded") or {}
            if isinstance(amts, dict):
                for key, arr in amts.items():
                    if isinstance(arr, list) and 1 <= len(arr) <= len(SLOTS):
                        vals = [_finite(v) for v in arr]
                        if all(v is not None for v in vals):
                            st["today_amts"][key] = [round(max(0.0, v), 2) for v in vals]
                            p_arr = prices.get(key) if isinstance(prices, dict) else None
                            if isinstance(p_arr, list) and len(p_arr) == len(vals):
                                p_vals = [_finite(v) for v in p_arr]
                                if all(v is not None for v in p_vals):
                                    st["today_prices"][key] = [round(v, 2) for v in p_vals]
                            f_arr = flows.get(key) if isinstance(flows, dict) else None
                            if isinstance(f_arr, list) and 1 <= len(f_arr) <= len(SLOTS):
                                f_vals = [_finite(v) for v in f_arr]
                                if all(v is not None for v in f_vals):
                                    st["today_flows"][key] = [round(v, 2) for v in f_vals]
                            st["today_complete"][key] = bool(complete.get(key, True)) if isinstance(complete, dict) else True
                            if isinstance(today_seeded, dict) and today_seeded.get(key):
                                st["today_seeded"][key] = True
    _rebuild_em_baselines(st, st["baseline_day"])


def _save_em_disk_state(st: dict, *, force: bool = False) -> None:
    now_m = time.monotonic()
    if not force and (now_m - st.get("last_save_ts", 0.0)) < _DISK_SAVE_INTERVAL_S:
        return
    if not st["history_days"] and not st["today_amts"]:
        return
    payload = {
        "ts": time.time(),
        "version": 1,
        "history_days": st["history_days"],
        "history_seeded": {d: sorted(ks) for d, ks in st["history_seeded"].items() if ks},
        "today": {
            "date": st["baseline_day"],
            "amts": st["today_amts"],
            "prices": st["today_prices"],
            "flows": st["today_flows"],
            "complete": st["today_complete"],
            "seeded": {k: True for k, v in st["today_seeded"].items() if v},
        },
    }
    try:
        cache_store.publish_json(_cache_file(), payload)
        st["last_save_ts"] = now_m
    except Exception as exc:
        log.warning("大盘量能东财缓存落盘失败: %s", exc)


def _roll_em_day_if_needed(st: dict, new_date: str | None) -> bool:
    """交易日切换时将前一日完整的自采 1m 序列自动滚存为历史基线日。"""
    prev_date = st.get("baseline_day")
    if not new_date or not prev_date or new_date <= prev_date:
        return False
    n_slots = len(SLOTS)
    for key, arr in list(st["today_amts"].items()):
        if st["today_complete"].get(key) and len(arr) >= MIN_ROLLOVER_SLOTS:
            padded = list(arr[:n_slots])
            if len(padded) < n_slots:
                padded.extend([0.0] * (n_slots - len(padded)))
            st["history_days"].setdefault(prev_date, {})[key] = padded
            if not st["today_seeded"].get(key):
                st["history_seeded"].get(prev_date, set()).discard(key)
    _prune_history_days(st["history_days"], st["history_seeded"])
    st["today_amts"].clear()
    st["today_prices"].clear()
    st["today_flows"].clear()
    st["today_complete"].clear()
    st["today_seeded"].clear()
    st["baseline_day"] = new_date
    _rebuild_em_baselines(st, new_date)
    return True


def _merge_em_snapshots_into_today(
    st: dict,
    snap_date: str | None,
    snap_time: str | None,
    snaps: dict[str, dict],
) -> bool:
    """用最新批量快照推进东财当日 1 分钟成交额/价格/资金流曲线（免去每分钟轮询 push2his）。"""
    if not snap_date or not snaps:
        return False
    snap_hm = snap_time[11:16] if snap_time and len(snap_time) >= 16 else None
    slot_idx = _clamp_slot_idx(snap_hm)
    if slot_idx is None:
        # 09:30 前盘前阶段：保留上一个完整交易日数据，不提前清空当日序列
        return False

    changed = False
    if _roll_em_day_if_needed(st, snap_date):
        changed = True
    elif st.get("baseline_day") is None:
        st["baseline_day"] = snap_date
        _rebuild_em_baselines(st, snap_date)
    elif snap_date < st["baseline_day"]:
        return False

    for key, snap in snaps.items():
        if not snap.get("available"):
            continue
        amt = snap.get("snap_amt")
        price = snap.get("price")
        net = snap.get("net_inflow")
        if amt is None or price is None:
            continue

        ta = st["today_amts"].get(key)
        tp = st["today_prices"].get(key)
        tf = st["today_flows"].get(key)

        if not ta:
            if slot_idx == 0:
                st["today_amts"][key] = [round(max(0.0, amt), 2)]
                st["today_prices"][key] = [round(price, 2)]
                if net is not None:
                    st["today_flows"][key] = [round(net, 2)]
                st["today_complete"][key] = True
                changed = True
            else:
                # 盘中冷启动：等待 trends2 回补 09:30..slot_idx，避免将半日总额全塞进首槽
                st["today_complete"][key] = False
            continue

        if not st["today_complete"].get(key):
            continue

        cur_last = len(ta) - 1
        if not tp or len(tp) < len(ta):
            tp = [round(price, 2)] * len(ta)
            st["today_prices"][key] = tp

        if slot_idx <= cur_last:
            prev_sum = sum(ta[:-1])
            if amt >= prev_sum:
                ta[-1] = round(amt - prev_sum, 2)
            tp[-1] = round(price, 2)
            if tf and net is not None:
                tf[-1] = round(net, 2)
        else:
            gap = slot_idx - cur_last
            if gap <= MAX_LIVE_GAP_SLOTS:
                prev_sum = sum(ta)
                delta = max(0.0, amt - prev_sum)
                if gap == 1:
                    ta.append(round(delta, 2))
                else:
                    per = round(delta / gap, 2)
                    rem = round(max(0.0, delta - per * (gap - 1)), 2)
                    ta.extend([per] * (gap - 1))
                    ta.append(rem)
                tp.extend([round(price, 2)] * gap)
                if tf:
                    carry = tf[-1]
                    for _ in range(gap - 1):
                        tf.append(carry)
                    tf.append(round(net, 2) if net is not None else carry)
                changed = True
            else:
                # 缺槽超过 2 分钟：标记不完整，交由后台 trends2 回补，绝不把多分钟差额堆进单槽制造假放量
                st["today_complete"][key] = False
    return changed


def _scale_seeded_today(ta: list[float], snap_amt: float | None) -> list[float]:
    """过渡期用腾讯当日分时补缺口时，若与东财快照存在小幅跨源口径差（如创业板指 ~0.9%），
    按比例缩放各槽使总和与快照对齐，避免把跨源差额全塞入末根造成假放量脉冲。"""
    if not ta or snap_amt is None or snap_amt <= 0:
        return list(ta)
    tc_sum = sum(ta)
    if tc_sum <= 0:
        return list(ta)
    ratio = snap_amt / tc_sum
    if abs(ratio - 1.0) <= 0.05:
        scaled = [round(max(0.0, v * ratio), 2) for v in ta]
        diff = round(snap_amt - sum(scaled), 2)
        if scaled and scaled[-1] + diff >= 0:
            scaled[-1] = round(scaled[-1] + diff, 2)
        return scaled
    return list(ta)


def _em_has_seeded_data(st: dict, ref_date: str | None) -> bool:
    if any(st["today_seeded"].values()):
        return True
    valid_dates = sorted(d for d in st["history_days"] if (not ref_date or d < ref_date))[-TARGET_HIST_DAYS:]
    for d in valid_dates:
        if st["history_seeded"].get(d):
            return True
    return False


def _seed_em_missing_from_tencent(st: dict, *, stop_event: threading.Event | None = None) -> int:
    """东财 push2his 限流期间，用腾讯 5 日分时为缺失基线/缺口的指数（7 只）提供冷启动过渡种子；
    绝不覆盖已有的东财原生历史日，后续盘中仍由东财 ulist 自采推进并在次日自动滚存替换。"""
    if _backup_backoff.blocked():
        return 0
    ref_date = st.get("baseline_day") or st.get("snap_date")
    seeded_count = 0
    for key, _, tc_code, _, _ in INDEX_SPECS:
        if stop_event is not None and stop_event.is_set():
            break
        if not tc_code:
            continue
        has_base = key in st["baselines"]
        has_today = bool(st["today_amts"].get(key)) and bool(st["today_complete"].get(key))
        if has_base and has_today:
            continue
        try:
            day, hdays, amap, pmap = _fetch_tc_fdays_for(tc_code)
        except Exception as exc:
            log.debug("东财过渡基线借用腾讯分时失败 key=%s: %s", key, exc)
            continue
        if not day:
            continue
        if st.get("baseline_day") is None:
            st["baseline_day"] = day
        elif day > st["baseline_day"]:
            _roll_em_day_if_needed(st, day)

        updated = False
        for d in hdays:
            arr = amap.get(d)
            if not arr or len(arr) != len(SLOTS):
                continue
            # 仅填补尚未有东财原生数据的历史日
            if key not in st["history_days"].get(d, {}):
                st["history_days"].setdefault(d, {})[key] = arr
                st["history_seeded"].setdefault(d, set()).add(key)
                updated = True

        if not has_today and day == st["baseline_day"] and amap.get(day):
            ta = list(amap[day])
            tp = list(pmap[day])
            snap = st["snaps"].get(key)
            if snap and snap.get("available") and st.get("snap_date") == day:
                ta = _scale_seeded_today(ta, snap.get("snap_amt"))
                snap_hm = st["snap_time"][11:16] if st["snap_time"] and len(st["snap_time"]) >= 16 else None
                target_idx = _clamp_slot_idx(snap_hm)
                if target_idx is not None and target_idx - (len(ta) - 1) <= MAX_LIVE_GAP_SLOTS:
                    ta, tp = _patch_live_tip(ta, tp, snap, target_idx)
            st["today_amts"][key] = ta
            st["today_prices"][key] = tp
            st["today_complete"][key] = True
            st["today_seeded"][key] = True
            updated = True

        if updated:
            _prune_history_days(st["history_days"], st["history_seeded"])
            _rebuild_em_baselines(st, st["baseline_day"])
            _save_em_disk_state(st, force=True)
            seeded_count += 1
    return seeded_count


def _em_primary_ready(st: dict) -> bool:
    for key in ("sh000001", "sz399001"):
        base = st["baselines"].get(key)
        if not base or not st["today_amts"].get(key) or not st["today_complete"].get(key):
            return False
    return True


def _em_keys_needing_backfill(st: dict, *, include_topup: bool = False) -> list[tuple[str, str, int, bool]]:
    """返回仍需从 push2his 增量补齐的指数列表，始终优先上证与深证。"""
    ref_date = st.get("baseline_day") or st.get("snap_date")
    history_days = st["history_days"]
    history_seeded = st["history_seeded"]
    urgent: list[tuple[str, str, int, bool]] = []
    topup: list[tuple[str, str, int, bool]] = []
    for key, secid, _, _, _ in INDEX_SPECS:
        hist_count = sum(
            1 for d, m in history_days.items()
            if (not ref_date or d < ref_date) and key in m and len(m[key]) == len(SLOTS)
        )
        native_hist_count = sum(
            1 for d, m in history_days.items()
            if (not ref_date or d < ref_date)
            and key in m
            and len(m[key]) == len(SLOTS)
            and key not in history_seeded.get(d, set())
        )
        missing_base = hist_count < 1
        missing_today = (not st["today_amts"].get(key)) or (not st["today_complete"].get(key))
        need_fflow = (not st["today_flows"].get(key)) and (missing_base or missing_today)
        if missing_base or missing_today:
            ndays = 5 if native_hist_count < TARGET_HIST_DAYS else 1
            urgent.append((key, secid, ndays, need_fflow))
        elif include_topup and native_hist_count < TARGET_HIST_DAYS:
            topup.append((key, secid, 5, False))
    return urgent + topup


def _backfill_em_indices(
    st: dict,
    *,
    max_indices: int | None = None,
    include_topup: bool = False,
) -> int:
    """按单只指数增量回补东财基线/缺口，每成功 1 只立即落盘，避免 1 只失败丢弃全量成果。"""
    pending = _em_keys_needing_backfill(st, include_topup=include_topup)
    if not pending:
        return 0
    succeeded = 0
    attempted = 0
    for key, secid, ndays, need_fflow in pending:
        if _his_backoff.blocked():
            break
        if max_indices is not None and attempted >= max_indices:
            break
        attempted += 1
        try:
            day, hdays, amap, pmap = _fetch_em_trends_for(secid, ndays)
        except Exception as exc:
            _his_backoff.record_failure()
            log.warning("大盘量能东财分时回补失败 key=%s ndays=%s: %s", key, ndays, exc)
            continue
        _his_backoff.record_success()
        if not day:
            continue
        if st.get("baseline_day") is None:
            st["baseline_day"] = day
        elif day > st["baseline_day"]:
            _roll_em_day_if_needed(st, day)
        for d in hdays:
            arr = amap.get(d)
            if arr and len(arr) == len(SLOTS):
                st["history_days"].setdefault(d, {})[key] = arr
                st["history_seeded"].get(d, set()).discard(key)
        _prune_history_days(st["history_days"], st["history_seeded"])
        _rebuild_em_baselines(st, st["baseline_day"])

        if day == st["baseline_day"] and amap.get(day):
            st["today_amts"][key] = amap[day]
            st["today_prices"][key] = pmap[day]
            st["today_complete"][key] = True
            st["today_seeded"].pop(key, None)
            snap = st["snaps"].get(key)
            if snap and snap.get("available") and st.get("snap_date") == day:
                snap_hm = st["snap_time"][11:16] if st["snap_time"] and len(st["snap_time"]) >= 16 else None
                target_idx = _clamp_slot_idx(snap_hm)
                if target_idx is not None and target_idx - (len(st["today_amts"][key]) - 1) <= MAX_LIVE_GAP_SLOTS:
                    ta, tp = _patch_live_tip(st["today_amts"][key], st["today_prices"][key], snap, target_idx)
                    st["today_amts"][key] = ta
                    st["today_prices"][key] = tp

        if need_fflow and day == st["baseline_day"]:
            try:
                f_day, f_series = _fetch_em_fflow_for(secid)
                if f_day == day and f_series:
                    st["today_flows"][key] = f_series
            except Exception as exc:
                log.debug("指数分钟资金流拉取跳过 key=%s: %s", key, exc)

        _save_em_disk_state(st, force=True)
        succeeded += 1
    return succeeded


def _refresh_source(source: str, now_mono: float, force: bool = False) -> dict:
    st = _ensure_source_state(source)
    if source == "eastmoney":
        _load_em_disk_state(st)

    # 1) 快照：8 秒 TTL（批量 1 次请求）
    if force or not st["snaps"] or (now_mono - st["snap_ts"]) >= SNAPSHOT_TTL_S:
        if source == "eastmoney":
            snap_date, snap_time, snaps = _fetch_em_snapshots()
        else:
            snap_date, snap_time, snaps = _fetch_tc_snapshots()
        st["snap_date"] = snap_date
        st["snap_time"] = snap_time
        st["snaps"] = snaps
        st["snap_ts"] = now_mono
        if source == "eastmoney":
            slot_changed = _merge_em_snapshots_into_today(st, snap_date, snap_time, snaps)
            _save_em_disk_state(st, force=slot_changed and st.get("last_save_ts", 0.0) == 0.0)

    if source == "eastmoney":
        # 2) 先尝试东财 push2his 增量回补；若受限仍有缺口，再借腾讯 5 日分时作过渡种子，
        #    保证东财实时主力资金/外盘比与 7 只宽基曲线立即可用，次日起由东财自采自动滚存替换
        if _em_keys_needing_backfill(st, include_topup=False):
            if not _sampler_running():
                _backfill_em_indices(st, max_indices=None, include_topup=False)
            elif not _em_primary_ready(st):
                _backfill_em_indices(st, max_indices=1, include_topup=False)
            if _em_keys_needing_backfill(st, include_topup=False):
                _seed_em_missing_from_tencent(st)
        if not _em_primary_ready(st):
            raise RuntimeError("eastmoney 缺少上证或深证分时序列")
        st["today_ts"] = now_mono
    else:
        snap_date = st["snap_date"]
        need_baseline = (not st["baselines"]) or (snap_date and st["baseline_day"] != snap_date)
        need_today = force or need_baseline or (now_mono - st["today_ts"]) >= TRENDS_TTL_S
        if need_baseline or need_today:
            trade_day = st["baseline_day"]
            hist_days = list(st["hist_days"])
            for key, secid, tc_code, _, _ in INDEX_SPECS:
                if not tc_code:
                    continue
                day, hdays, amap, pmap = _fetch_tc_fdays_for(tc_code)
                if not day:
                    continue
                if trade_day is None or day > trade_day:
                    trade_day = day
                if need_baseline:
                    if hdays and len(hdays) >= len(hist_days):
                        hist_days = hdays
                    st["baselines"][key] = _build_baseline_from_days(amap, hdays)
                st["today_amts"][key] = amap[day]
                st["today_prices"][key] = pmap[day]
            if not st["today_amts"].get("sh000001") or not st["today_amts"].get("sz399001"):
                raise RuntimeError(f"{source} 缺少上证或深证分时序列")
            st["baseline_day"] = trade_day or snap_date
            st["hist_days"] = hist_days
            st["today_ts"] = now_mono

    trade_date = st["baseline_day"] or st["snap_date"] or datetime.now(_TZ).strftime("%Y-%m-%d")
    snap_hm = st["snap_time"][11:16] if st["snap_time"] and len(st["snap_time"]) >= 16 else None
    same_day_snap = bool(st["snap_date"] and st["snap_date"] == trade_date)
    target_idx = _clamp_slot_idx(snap_hm) if same_day_snap else None

    indices_out: dict[str, dict] = {}
    minute_idx = 0
    for key, secid, _, name, can_kline in INDEX_SPECS:
        snap = st["snaps"].get(key)
        base = st["baselines"].get(key)
        ta_raw = st["today_amts"].get(key)
        tp_raw = st["today_prices"].get(key)
        tf_raw = st["today_flows"].get(key) if source == "eastmoney" else None
        is_complete = st["today_complete"].get(key, True) if source == "eastmoney" else True
        if not snap or not snap.get("available") or not base or not ta_raw or not is_complete:
            row = {
                "name": name,
                "secid": secid,
                "can_kline": can_kline,
                "available": False,
            }
            if source == "eastmoney" and snap and snap.get("available"):
                # 仅有东财实时快照、尚缺历史基线（如冷启动首日的中证2000）：仍透出实时价/成交额/主力净流入/外盘比
                row.update({
                    "snapshot_only": True,
                    "pc": snap.get("pc"),
                    "price": snap.get("price"),
                    "pct": snap.get("pct"),
                    "snap_amt": snap.get("snap_amt"),
                    "net_inflow": snap.get("net_inflow"),
                    "net_inflow_pct": snap.get("net_inflow_pct"),
                    "super_inflow": snap.get("super_inflow"),
                    "large_inflow": snap.get("large_inflow"),
                    "med_inflow": snap.get("med_inflow"),
                    "small_inflow": snap.get("small_inflow"),
                    "outer_ratio": snap.get("outer_ratio"),
                })
            indices_out[key] = row
            continue
        ta, tp = _patch_live_tip(ta_raw, tp_raw or [], snap, target_idx) if same_day_snap else (list(ta_raw), list(tp_raw or []))
        tf = _patch_flow_tip(tf_raw, snap, target_idx) if (same_day_snap and tf_raw) else (list(tf_raw) if tf_raw else None)
        if key in ("sh000001", "sz399001"):
            minute_idx = max(minute_idx, len(ta) - 1)
        indices_out[key] = {
            "name": name,
            "secid": secid,
            "can_kline": can_kline,
            "available": True,
            "pc": snap.get("pc"),
            "price": snap.get("price"),
            "pct": snap.get("pct"),
            "snap_amt": snap.get("snap_amt"),
            "net_inflow": snap.get("net_inflow"),
            "net_inflow_pct": snap.get("net_inflow_pct"),
            "super_inflow": snap.get("super_inflow"),
            "large_inflow": snap.get("large_inflow"),
            "med_inflow": snap.get("med_inflow"),
            "small_inflow": snap.get("small_inflow"),
            "outer_ratio": snap.get("outer_ratio"),
            "tp": tp,
            "ta": ta,
            "tf": tf,
            "ya": base["ya"],
            "ma": base["ma"],
            "af": base["af"],
        }

    # 统一截断/对齐所有可用指数到同一 minute_idx（避免个别指数慢 1 槽）
    minute_idx = max(0, min(minute_idx, len(SLOTS) - 1))
    for item in indices_out.values():
        if not item.get("available"):
            continue
        while len(item["ta"]) <= minute_idx:
            item["ta"].append(0.0)
            item["tp"].append(item["tp"][-1] if item["tp"] else (item.get("price") or 0.0))
        item["ta"] = item["ta"][: minute_idx + 1]
        item["tp"] = item["tp"][: minute_idx + 1]
        if item.get("tf"):
            while len(item["tf"]) <= minute_idx:
                item["tf"].append(item["tf"][-1])
            item["tf"] = item["tf"][: minute_idx + 1]
            if same_day_snap and item.get("net_inflow") is not None:
                item["tf"][-1] = round(item["net_inflow"], 2)

    baseline_seeded = _em_has_seeded_data(st, trade_date) if source == "eastmoney" else False
    if source == "eastmoney":
        source_label = "东财主源（基线过渡）" if baseline_seeded else "东财主源"
    else:
        source_label = "腾讯备源"

    return {
        "mode": "real",
        "available": True,
        "source": source,
        "source_label": source_label,
        "baseline_seeded": baseline_seeded,
        "degraded": source != "eastmoney",
        "stale": False,
        "trade_date": trade_date,
        "updated_at": st["snap_time"] or datetime.now(_TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "current_slot": SLOTS[minute_idx],
        "minute_idx": minute_idx,
        "hist_days": list(st["hist_days"]),
        "indices": indices_out,
    }


def _sampler_step() -> None:
    """盘中后台采样单步：持续用 ulist 累积东财 1m 曲线，并低频逐只回补缺失基线/缺口。"""
    global _last_payload_ts
    with _refresh_lock:
        now_mono = time.monotonic()
        st = _ensure_source_state("eastmoney")
        _load_em_disk_state(st)
        if not st["snaps"] or (now_mono - st["snap_ts"]) >= (_SAMPLER_TICK_S - 1.0):
            try:
                snap_date, snap_time, snaps = _fetch_em_snapshots()
                st["snap_date"] = snap_date
                st["snap_time"] = snap_time
                st["snaps"] = snaps
                st["snap_ts"] = now_mono
                _merge_em_snapshots_into_today(st, snap_date, snap_time, snaps)
                _save_em_disk_state(st)
            except Exception as exc:
                log.debug("大盘量能后台快照采样失败: %s", exc)
        filled = 0
        if not _his_backoff.blocked():
            filled += _backfill_em_indices(st, max_indices=1, include_topup=True)
        if _em_keys_needing_backfill(st, include_topup=False):
            filled += _seed_em_missing_from_tencent(st, stop_event=_sampler_stop)
        if filled > 0 and _em_primary_ready(st):
            # 东财基线一旦就绪，立即清除退避与旧备源缓存，让下次前台轮询立刻切回东财主源
            _primary_backoff.reset()
            if _last_payload is not None and _last_payload.get("source") != "eastmoney":
                _last_payload_ts = 0.0


def _sampler_running() -> bool:
    t = _sampler_thread
    return t is not None and t.is_alive()


def start_sampler(is_cn_open_fn: Callable[[], bool]) -> bool:
    """在真实模式且采集器启用时启动大盘量能盘中自采与低频基线回补线程（demo 模式不得调用）。"""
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
                    log.warning("大盘量能后台采样异常", exc_info=True)
                _sampler_stop.wait(_SAMPLER_TICK_S)

        _sampler_thread = threading.Thread(target=_loop, name="market-volume-sampler", daemon=True)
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


def get_market_volume(*, force: bool = False) -> dict:
    """获取大盘与核心宽基实时量能快照及 1 分钟对比序列。

    优先东财主源；主源失败或退避时自动切换腾讯备源（整套同源切换）；
    两源均不可用时如有内存旧快照则返回 stale=True，冷启动全败抛 RuntimeError。
    """
    global _last_payload, _last_payload_ts
    with _refresh_lock:
        now_mono = time.monotonic()
        if not force and _last_payload is not None and (now_mono - _last_payload_ts) < SNAPSHOT_TTL_S:
            return _last_payload

        errors: list[str] = []
        for source, policy in (("eastmoney", _primary_backoff), ("tencent", _backup_backoff)):
            if policy.blocked():
                errors.append(f"{source}: 退避中")
                continue
            try:
                payload = _refresh_source(source, now_mono, force=force)
                policy.record_success()
                _last_payload = payload
                _last_payload_ts = now_mono
                return payload
            except Exception as exc:
                policy.record_failure()
                log.warning("大盘量能拉取失败 source=%s: %s", source, exc)
                errors.append(f"{source}: {exc}")

        if _last_payload is not None:
            return {**_last_payload, "degraded": True, "stale": True}
        raise RuntimeError("大盘量能暂不可用（" + "；".join(errors) + "）")
