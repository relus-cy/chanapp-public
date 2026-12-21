"""A 股板块盘中实时资金流向（显示层，不经 K 线事实库）。

提供两套严格隔离的数据源视图（绝不跨源混画）：
1. 东方财富（eastmoney）：行业板块（495 个，含申万/东财一二三级）与概念板块，口径为主力净流入（超大单+大单）。
   - 稳态采用低频快照采样（每次 2 次 clist/get 取净流入/流出前列，加可选 1 次批量 ulist 取星标板块），
     规避东财按 IP 突发断连；
   - 首次展示或新进榜板块以节流方式按需调用 fflow/kline/get 回补 09:30 至今的 1 分钟盘中曲线。
2. 新浪财经（sina）：新浪行业（48 个）、概念板块、证监会行业，口径为全资金净流入（主买−主卖）。
   - 新浪无盘中历史分钟接口，由服务端按分钟槽位持续采样并按交易日落盘缓存，逐步累积盘中曲线。

设计约束：
- 不导入 engine/kline/ 模块（由 test_architecture_guards.py 守护）；
- 全部金额统一为「亿元」，缓存落于 <CACHE_DIR>/display/sector_flow_{source}_{category}.json；
- 独立 BackoffPolicy(2, 30) 退避，异常时保留当日已有缓存并标记 stale/degraded。
"""
from __future__ import annotations

import json
import logging
import math
import re
import threading
import time
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path
from typing import Callable
from zoneinfo import ZoneInfo

from . import cache_store, swr
from .feeds.throttle import throttle as _throttle_fn

log = logging.getLogger(__name__)

_TZ = ZoneInfo("Asia/Shanghai")

# 规范化 241 个 A 股分钟槽位：09:30（集合竞价）+ 09:31..11:30（120）+ 13:01..15:00（120）
SLOTS: tuple[str, ...] = tuple(
    [f"{m // 60:02d}:{m % 60:02d}" for m in range(9 * 60 + 30, 11 * 60 + 31)]
    + [f"{m // 60:02d}:{m % 60:02d}" for m in range(13 * 60 + 1, 15 * 60 + 1)]
)
SLOT_INDEX: dict[str, int] = {hm: i for i, hm in enumerate(SLOTS)}

EM_SNAPSHOT_TTL_S = 60.0
SINA_SNAPSHOT_TTL_S = 30.0
FORCE_MIN_INTERVAL_S = 8.0
EM_THROTTLE_S = 0.65
SINA_THROTTLE_S = 0.35
BACKOFF_AFTER_FAILURES = 2
BACKOFF_SECONDS = 30.0
EM_SYNC_BACKFILL_LIMIT = 4
EM_BG_BACKFILL_INTERVAL_S = 0.85
MAX_PINNED = 10
EM_RANK_FETCH_SIZE = 20

_EM_HEADERS = {
    "Accept": "*/*",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
}
_SINA_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    "Referer": "https://vip.stock.finance.sina.com.cn/",
}

_EM_CLIST_URL = "https://push2.eastmoney.com/api/qt/clist/get"
_EM_ULIST_URL = "https://push2.eastmoney.com/api/qt/ulist.np/get"
_EM_FFLOW_URL = "https://push2.eastmoney.com/api/qt/stock/fflow/kline/get"
_SINA_BKZJ_URL = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_bkzj_bk"

_EM_CODE_RE = re.compile(r"^BK\d{3,6}$")
_SINA_CODE_RE = re.compile(r"^[A-Za-z0-9_]{2,40}$")

SOURCE_META: dict[str, dict] = {
    "eastmoney": {
        "label": "东方财富",
        "caliber": "主力净流入（超大单+大单）",
        "caliber_short": "主力净流入",
        "supports_backfill": True,
        "categories": (
            ("industry", "行业板块", "m:90+t:2"),
            ("concept", "概念板块", "m:90+t:3"),
        ),
    },
    "sina": {
        "label": "新浪财经",
        "caliber": "全资金净流入（主动买入−主动卖出，服务运行期采样累积）",
        "caliber_short": "全资金净流入",
        "supports_backfill": False,
        "categories": (
            ("industry", "新浪行业", "0"),
            ("concept", "概念板块", "1"),
            ("zjh", "证监会行业", "2"),
        ),
    },
}

_EM_FALLBACK_CODES: dict[str, tuple[str, ...]] = {
    "industry": (
        "BK1201", "BK1202", "BK1203", "BK1204", "BK1205", "BK1206", "BK1207", "BK1208",
        "BK1209", "BK1210", "BK1211", "BK1212", "BK1213", "BK1214", "BK1215", "BK1216",
        "BK1217", "BK1218", "BK1219", "BK1220", "BK0427", "BK0428", "BK0429", "BK0437",
        "BK0438", "BK0448", "BK0450", "BK0451", "BK0456", "BK0457", "BK0459", "BK0464",
        "BK0465", "BK0470", "BK0471", "BK0473", "BK0474", "BK0475", "BK0478", "BK0479",
        "BK0480", "BK0481", "BK0486", "BK0735", "BK0736", "BK0737", "BK1037", "BK1038",
        "BK1238", "BK1326", "BK1327", "BK1331", "BK1338", "BK1340", "BK1408", "BK1575",
        "BK1591",
    ),
    "concept": (
        "BK0800", "BK0815", "BK0816", "BK0853", "BK0865", "BK0896", "BK0917", "BK0968",
        "BK0981", "BK0999", "BK1007", "BK1031", "BK1090", "BK1111", "BK1128", "BK1136",
        "BK1145", "BK1158", "BK1173", "BK1184", "BK1186", "BK1190", "BK1646", "BK1650",
        "BK0596", "BK0804", "BK0867",
    ),
}

_em_session = None
_em_session_lock = threading.Lock()
_state_lock = threading.Lock()
_backfill_lock = threading.Lock()
_backfill_running: set[tuple[str, str]] = set()

_backoffs: dict[str, swr.BackoffPolicy] = {
    "eastmoney": swr.BackoffPolicy(BACKOFF_AFTER_FAILURES, BACKOFF_SECONDS),
    "sina": swr.BackoffPolicy(BACKOFF_AFTER_FAILURES, BACKOFF_SECONDS),
}
# clist/get 对按 IP 频控更敏感，单独冷却 300s，冷却期直接走单次批量 ulist.np/get
_em_clist_backoff = swr.BackoffPolicy(1, 300.0)

# (source, category) -> daily state dict
_store: dict[tuple[str, str], dict] = {}
_last_fetch_ts: dict[tuple[str, str], float] = {}

_sampler_stop = threading.Event()
_sampler_thread: threading.Thread | None = None
_sampler_lock = threading.Lock()


def _reset_state() -> None:
    """测试辅助：清空内存缓存与退避状态。"""
    with _state_lock:
        _store.clear()
        _last_fetch_ts.clear()
    for policy in _backoffs.values():
        policy.reset()
    _em_clist_backoff.reset()
    with _backfill_lock:
        _backfill_running.clear()


def _now_shanghai() -> datetime:
    return datetime.now(_TZ)


def _finite(v) -> float | None:
    try:
        num = float(v)
    except (TypeError, ValueError, OverflowError):
        return None
    return num if math.isfinite(num) else None


def _slot_from_hm(hm: str) -> int | None:
    if not hm or len(hm) < 5:
        return None
    hm5 = hm[:5]
    if hm5 == "13:00":
        return SLOT_INDEX["11:30"]
    return SLOT_INDEX.get(hm5)


def _clamp_slot_idx(hm: str | None) -> int:
    if not hm or len(hm) < 5:
        return 0
    hm5 = hm[:5]
    if hm5 in SLOT_INDEX:
        return SLOT_INDEX[hm5]
    if hm5 < "09:30":
        return 0
    if "11:30" < hm5 <= "13:00":
        return SLOT_INDEX["11:30"]
    return len(SLOTS) - 1


def _cache_dir() -> Path:
    from . import data as engine_data
    d = Path(engine_data.CACHE_DIR) / "display"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _cache_file(source: str, category: str) -> Path:
    return _cache_dir() / f"sector_flow_{source}_{category}.json"


def _load_disk_state(source: str, category: str) -> dict | None:
    path = _cache_file(source, category)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("trade_date"), str):
        return None
    if not isinstance(raw.get("sectors"), dict) or not isinstance(raw.get("series"), dict):
        return None
    # 将 series 的槽位键统一转成 int
    series: dict[str, dict[int, float]] = {}
    for code, pts in raw["series"].items():
        if not isinstance(pts, dict):
            continue
        parsed: dict[int, float] = {}
        for k, v in pts.items():
            try:
                ik = int(k)
            except (TypeError, ValueError):
                continue
            fv = _finite(v)
            if 0 <= ik < len(SLOTS) and fv is not None:
                parsed[ik] = round(fv, 2)
        if parsed:
            series[str(code)] = parsed
    sample_slots = sorted({
        int(x) for x in (raw.get("sample_slots") or [])
        if isinstance(x, int) or (isinstance(x, str) and x.isdigit())
    })
    backfilled = {str(x) for x in (raw.get("backfilled") or []) if isinstance(x, str)}
    return {
        "trade_date": raw["trade_date"],
        "update_time": str(raw.get("update_time") or ""),
        "minute_idx": int(raw.get("minute_idx") or 0),
        "sectors": dict(raw["sectors"]),
        "series": series,
        "backfilled": backfilled,
        "sample_slots": [x for x in sample_slots if 0 <= x < len(SLOTS)],
    }


def _save_disk_state(source: str, category: str, state: dict) -> None:
    try:
        payload = {
            "ts": time.time(),
            "trade_date": state["trade_date"],
            "update_time": state["update_time"],
            "minute_idx": state["minute_idx"],
            "sectors": state["sectors"],
            "series": {
                code: {str(k): v for k, v in sorted(pts.items())}
                for code, pts in state["series"].items()
            },
            "backfilled": sorted(state["backfilled"]),
            "sample_slots": sorted(set(state["sample_slots"])),
        }
        cache_store.publish_json(_cache_file(source, category), payload)
    except Exception:
        log.warning("保存板块资金缓存失败 %s/%s", source, category, exc_info=True)


def _new_daily_state(trade_date: str) -> dict:
    return {
        "trade_date": trade_date,
        "update_time": "",
        "minute_idx": 0,
        "sectors": {},
        "series": {},
        "backfilled": set(),
        "sample_slots": [],
    }


def _get_or_load_state(source: str, category: str) -> dict | None:
    key = (source, category)
    with _state_lock:
        cur = _store.get(key)
    if cur is not None:
        return cur
    disk = _load_disk_state(source, category)
    if disk is not None:
        with _state_lock:
            _store.setdefault(key, disk)
            return _store[key]
    return None


def _normalize_source_category(source: str, category: str) -> tuple[str, str, str, str]:
    src = (source or "eastmoney").strip().lower()
    if src not in SOURCE_META:
        raise ValueError(f"unsupported source: {source}")
    cats = SOURCE_META[src]["categories"]
    cat_in = (category or "").strip().lower()
    for cid, clabel, param in cats:
        if cid == cat_in:
            return src, cid, clabel, param
    if not cat_in:
        cid, clabel, param = cats[0]
        return src, cid, clabel, param
    raise ValueError(f"unsupported category for {src}: {category}")


def _normalize_pinned(source: str, pinned: list[str] | tuple[str, ...] | None) -> list[str]:
    if not pinned:
        return []
    pat = _EM_CODE_RE if source == "eastmoney" else _SINA_CODE_RE
    out: list[str] = []
    seen: set[str] = set()
    for raw in pinned:
        code = str(raw or "").strip()
        if not code or code in seen or not pat.fullmatch(code):
            continue
        seen.add(code)
        out.append(code)
        if len(out) >= MAX_PINNED:
            break
    return out


# ---------- 东方财富抓取 ----------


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
    _throttle_fn(EM_THROTTLE_S)
    try:
        r = _get_em_session().get(url, params=params, headers=_EM_HEADERS, timeout=10)
        r.raise_for_status()
        return r.json()
    except Exception:
        # 东财边缘节点偶发断连时刷新会话供下次调用重建连接
        _get_em_session(refresh=True)
        raise


def _parse_em_row(item: dict) -> tuple[dict | None, float]:
    code = str(item.get("f12") or "").strip()
    name = str(item.get("f14") or "").strip()
    net_raw = _finite(item.get("f62"))
    if not code or not name or net_raw is None:
        return None, 0.0
    pct = _finite(item.get("f3"))
    net_pct = _finite(item.get("f184"))
    super_raw = _finite(item.get("f66"))
    large_raw = _finite(item.get("f72"))
    med_raw = _finite(item.get("f78"))
    small_raw = _finite(item.get("f84"))
    ts = _finite(item.get("f124")) or 0.0
    return {
        "code": code,
        "name": name,
        "pct": round(pct, 2) if pct is not None else None,
        "net": round(net_raw / 1e8, 2),
        "net_pct": round(net_pct, 2) if net_pct is not None else None,
        "super_net": round(super_raw / 1e8, 2) if super_raw is not None else None,
        "large_net": round(large_raw / 1e8, 2) if large_raw is not None else None,
        "medium_net": round(med_raw / 1e8, 2) if med_raw is not None else None,
        "small_net": round(small_raw / 1e8, 2) if small_raw is not None else None,
        "in_amount": None,
        "out_amount": None,
        "leader_code": None,
        "leader_name": None,
        "leader_pct": None,
    }, ts


def _fetch_em_ulist_batch(codes: list[str], fields: str) -> tuple[dict[str, dict], float]:
    rows: dict[str, dict] = {}
    latest_ts = 0.0
    # 单批最多 60 个，避免 URL 过长
    for i in range(0, len(codes), 60):
        chunk = codes[i:i + 60]
        if not chunk:
            continue
        payload = _em_get_json(_EM_ULIST_URL, {
            "fltt": 2,
            "secids": ",".join(f"90.{c}" for c in chunk),
            "fields": fields,
        })
        for item in (payload.get("data") or {}).get("diff") or []:
            parsed, ts = _parse_em_row(item)
            if parsed is not None:
                rows[parsed["code"]] = parsed
                if ts > latest_ts:
                    latest_ts = ts
    return rows, latest_ts


def _fetch_em_snapshot(category: str, fs: str, top_n: int, pinned: list[str]) -> tuple[str, str, int, dict[str, dict]]:
    pz = max(EM_RANK_FETCH_SIZE, top_n)
    fields = "f12,f14,f3,f62,f66,f72,f78,f84,f184,f124"
    rows: dict[str, dict] = {}
    latest_ts = 0.0

    if not _em_clist_backoff.blocked():
        common = {
            "pn": 1, "pz": pz, "np": 1, "fltt": 2, "invt": 2,
            "fid": "f62", "fs": fs, "fields": fields,
        }
        try:
            in_payload = _em_get_json(_EM_CLIST_URL, {**common, "po": 1})
            out_payload = _em_get_json(_EM_CLIST_URL, {**common, "po": 0})
            for payload in (in_payload, out_payload):
                for item in (payload.get("data") or {}).get("diff") or []:
                    parsed, ts = _parse_em_row(item)
                    if parsed is not None:
                        rows[parsed["code"]] = parsed
                        if ts > latest_ts:
                            latest_ts = ts
            if rows:
                _em_clist_backoff.record_success()
        except Exception:
            _em_clist_backoff.record_failure()
            log.warning("东财 clist/get 不可用，降级为批量 ulist.np/get (%s)", category)

    if not rows:
        # 降级路径：核心板块清单 + 用户星标，单次批量 ulist.np/get 获取，不受 clist 频控影响
        fallback_codes: list[str] = list(_EM_FALLBACK_CODES.get(category, ()))
        for c in pinned:
            if c not in fallback_codes:
                fallback_codes.append(c)
        rows, latest_ts = _fetch_em_ulist_batch(fallback_codes, fields)
    else:
        missing_pinned = [c for c in pinned if c not in rows]
        if missing_pinned:
            try:
                p_rows, p_ts = _fetch_em_ulist_batch(missing_pinned, fields)
                rows.update(p_rows)
                if p_ts > latest_ts:
                    latest_ts = p_ts
            except Exception:
                log.warning("东财星标板块批量补拉失败: %s", missing_pinned, exc_info=True)
    if not rows:
        raise RuntimeError("东财板块资金快照为空")
    dt = datetime.fromtimestamp(latest_ts, tz=_TZ) if latest_ts > 0 else _now_shanghai()
    trade_date = dt.strftime("%Y-%m-%d")
    update_time = dt.strftime("%Y-%m-%d %H:%M:%S")
    minute_idx = _clamp_slot_idx(dt.strftime("%H:%M"))
    return trade_date, update_time, minute_idx, rows


def _fetch_em_fflow(code: str) -> tuple[str | None, dict[int, float]]:
    payload = _em_get_json(_EM_FFLOW_URL, {
        "lmt": 0,
        "klt": 1,
        "secid": f"90.{code}",
        "fields1": "f1,f2,f3,f7",
        "fields2": "f51,f52,f53,f54,f55,f56",
    })
    klines = (payload.get("data") or {}).get("klines") or []
    by_day: dict[str, dict[int, float]] = {}
    for row in klines:
        parts = str(row).split(",")
        if len(parts) < 2:
            continue
        ts_str = parts[0].strip()
        if len(ts_str) < 16:
            continue
        day, hm = ts_str[:10], ts_str[11:16]
        idx = _slot_from_hm(hm)
        val = _finite(parts[1])
        if idx is None or val is None:
            continue
        by_day.setdefault(day, {})[idx] = round(val / 1e8, 2)
    if not by_day:
        return None, {}
    latest_day = sorted(by_day.keys())[-1]
    return latest_day, by_day[latest_day]


# ---------- 新浪财经抓取 ----------


def _sina_get_json(params: dict) -> list:
    _throttle_fn(SINA_THROTTLE_S)
    url = f"{_SINA_BKZJ_URL}?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(url, headers=_SINA_HEADERS)
    with urllib.request.urlopen(req, timeout=10) as resp:
        text = resp.read().decode("utf-8", errors="replace")
    data = json.loads(text)
    if not isinstance(data, list):
        raise RuntimeError("新浪板块资金返回结构异常")
    return data


def _parse_sina_row(item: dict) -> dict | None:
    code = str(item.get("category") or "").strip()
    name = str(item.get("name") or "").strip()
    net_raw = _finite(item.get("netamount"))
    if not code or not name or net_raw is None:
        return None
    pct_raw = _finite(item.get("avg_changeratio"))
    ratio_raw = _finite(item.get("ratioamount"))
    in_raw = _finite(item.get("inamount"))
    out_raw = _finite(item.get("outamount"))
    ts_chg = _finite(item.get("ts_changeratio"))
    return {
        "code": code,
        "name": name,
        "pct": round(pct_raw * 100.0, 2) if pct_raw is not None else None,
        "net": round(net_raw / 1e8, 2),
        "net_pct": round(ratio_raw * 100.0, 2) if ratio_raw is not None else None,
        "super_net": None,
        "large_net": None,
        "medium_net": None,
        "small_net": None,
        "in_amount": round(in_raw / 1e8, 2) if in_raw is not None else None,
        "out_amount": round(out_raw / 1e8, 2) if out_raw is not None else None,
        "leader_code": str(item.get("ts_symbol") or "").strip() or None,
        "leader_name": str(item.get("ts_name") or "").strip() or None,
        "leader_pct": round(ts_chg * 100.0, 2) if ts_chg is not None else None,
    }


def _fetch_sina_snapshot(fenlei: str) -> tuple[str, str, int, dict[str, dict]]:
    rows: dict[str, dict] = {}
    batches = [
        {"page": 1, "num": 100, "sort": "netamount", "asc": 0, "fenlei": fenlei},
    ]
    # 概念板块超过 100 条，额外取净流出前列确保负向榜完整
    if fenlei == "1":
        batches.append({"page": 1, "num": 40, "sort": "netamount", "asc": 1, "fenlei": fenlei})
    for params in batches:
        for item in _sina_get_json(params):
            parsed = _parse_sina_row(item)
            if parsed is not None:
                rows[parsed["code"]] = parsed
    if not rows:
        raise RuntimeError("新浪板块资金快照为空")
    dt = _now_shanghai()
    trade_date = dt.strftime("%Y-%m-%d")
    update_time = dt.strftime("%Y-%m-%d %H:%M:%S")
    minute_idx = _clamp_slot_idx(dt.strftime("%H:%M"))
    return trade_date, update_time, minute_idx, rows


# ---------- 合并、回补与响应构建 ----------


def _merge_snapshot(source: str, category: str, trade_date: str, update_time: str,
                    minute_idx: int, rows: dict[str, dict]) -> dict:
    key = (source, category)
    with _state_lock:
        state = _store.get(key)
        if state is None:
            disk = _load_disk_state(source, category)
            if disk is not None:
                state = disk
        if state is None or state["trade_date"] != trade_date:
            state = _new_daily_state(trade_date)
        state["update_time"] = update_time
        state["minute_idx"] = max(state["minute_idx"], minute_idx)
        for code, row in rows.items():
            state["sectors"][code] = row
            pts = state["series"].setdefault(code, {})
            pts[minute_idx] = row["net"]
        if minute_idx not in state["sample_slots"]:
            state["sample_slots"].append(minute_idx)
            state["sample_slots"].sort()
        _store[key] = state
    _save_disk_state(source, category, state)
    return state


def _select_ranked_codes(state: dict, top_n: int, pinned: list[str]) -> tuple[list[dict], list[dict], list[dict], list[str]]:
    sectors = list(state["sectors"].values())
    pos = sorted([r for r in sectors if r["net"] > 0], key=lambda r: (-r["net"], r["code"]))
    neg = sorted([r for r in sectors if r["net"] < 0], key=lambda r: (r["net"], r["code"]))
    top_in = pos[:top_n]
    top_out = neg[:top_n]
    # 若市场一边倒导致某一侧不足，不硬塞另一侧，真实呈现当日结构
    pinned_rows: list[dict] = []
    for code in pinned:
        row = state["sectors"].get(code)
        if row is not None:
            pinned_rows.append(row)
    plot_codes: list[str] = []
    for grp in (top_in, top_out, pinned_rows):
        for r in grp:
            if r["code"] not in plot_codes:
                plot_codes.append(r["code"])
    return top_in, top_out, pinned_rows, plot_codes


def _apply_em_backfill_one(category: str, code: str, expected_date: str) -> bool:
    if _backoffs["eastmoney"].blocked():
        return False
    try:
        day, pts = _fetch_em_fflow(code)
    except Exception:
        _backoffs["eastmoney"].record_failure()
        log.warning("东财板块分时资金回补失败 %s", code, exc_info=True)
        return False
    _backoffs["eastmoney"].record_success()
    key = ("eastmoney", category)
    with _state_lock:
        state = _store.get(key)
        if state is None or state["trade_date"] != expected_date:
            return False
        if pts and (day is None or day == expected_date):
            cur = state["series"].setdefault(code, {})
            for idx, val in pts.items():
                cur[idx] = val
            max_idx = max(pts.keys())
            if max_idx > state["minute_idx"]:
                state["minute_idx"] = max_idx
        state["backfilled"].add(code)
    return True


def _schedule_em_bg_backfill(category: str, codes: list[str], expected_date: str) -> None:
    if not codes:
        return
    key = ("eastmoney", category)
    with _backfill_lock:
        if key in _backfill_running:
            return
        _backfill_running.add(key)

    def _worker() -> None:
        updated = False
        try:
            for i, code in enumerate(codes):
                if _backoffs["eastmoney"].blocked():
                    break
                if i > 0:
                    time.sleep(EM_BG_BACKFILL_INTERVAL_S)
                if _apply_em_backfill_one(category, code, expected_date):
                    updated = True
        finally:
            if updated:
                with _state_lock:
                    st = _store.get(key)
                if st is not None:
                    _save_disk_state("eastmoney", category, st)
            with _backfill_lock:
                _backfill_running.discard(key)

    t = threading.Thread(target=_worker, name=f"sf-backfill-{category}", daemon=True)
    t.start()


def _build_payload(source: str, category: str, state: dict, top_n: int,
                   pinned: list[str], *, stale: bool, degraded: bool,
                   backfill_pending: int = 0) -> dict:
    meta = SOURCE_META[source]
    cat_label = next(cl for cid, cl, _ in meta["categories"] if cid == category)
    top_in, top_out, pinned_rows, plot_codes = _select_ranked_codes(state, top_n, pinned)
    in_set = {r["code"] for r in top_in}
    out_set = {r["code"] for r in top_out}

    def _row_view(r: dict) -> dict:
        return {**r, "backfilled": r["code"] in state["backfilled"]}

    series_out: dict[str, dict] = {}
    for code in plot_codes:
        row = state["sectors"].get(code)
        if not row:
            continue
        pts_map = state["series"].get(code) or {}
        pts = [[idx, val] for idx, val in sorted(pts_map.items())]
        if not pts:
            pts = [[state["minute_idx"], row["net"]]]
        side = "in" if code in in_set else ("out" if code in out_set else ("in" if row["net"] >= 0 else "out"))
        series_out[code] = {
            "code": code,
            "name": row["name"],
            "side": side,
            "backfilled": code in state["backfilled"],
            "points": pts,
        }

    catalog = sorted(
        (
            {"code": r["code"], "name": r["name"], "net": r["net"], "pct": r["pct"]}
            for r in state["sectors"].values()
        ),
        key=lambda x: (-x["net"], x["code"]),
    )

    m_idx = max(0, min(int(state["minute_idx"]), len(SLOTS) - 1))
    return {
        "mode": "real",
        "available": True,
        "source": source,
        "source_label": meta["label"],
        "caliber": meta["caliber"],
        "caliber_short": meta["caliber_short"],
        "category": category,
        "category_label": cat_label,
        "categories": [{"id": cid, "label": cl} for cid, cl, _ in meta["categories"]],
        "trade_date": state["trade_date"],
        "update_time": state["update_time"],
        "minute_idx": m_idx,
        "current_slot": SLOTS[m_idx],
        "supports_backfill": meta["supports_backfill"],
        "backfill_pending": backfill_pending,
        "sample_count": len(state["sample_slots"]),
        "total_sectors": len(state["sectors"]),
        "degraded": degraded,
        "stale": stale,
        "slots": list(SLOTS),
        "top_inflow": [_row_view(r) for r in top_in],
        "top_outflow": [_row_view(r) for r in top_out],
        "pinned_rows": [_row_view(r) for r in pinned_rows],
        "catalog": catalog,
        "series": series_out,
    }


def get_sector_flow(
    *,
    source: str = "eastmoney",
    category: str = "industry",
    top_n: int = 8,
    pinned: list[str] | tuple[str, ...] | None = None,
    force: bool = False,
    allow_bg_backfill: bool = True,
) -> dict:
    """获取指定来源与板块分类的盘中资金流向数据（服务端缓存 + 退避 + 节流回补）。"""
    src, cat, _, param = _normalize_source_category(source, category)
    top_clamped = max(3, min(15, int(top_n)))
    pinned_clean = _normalize_pinned(src, pinned)
    key = (src, cat)
    ttl = EM_SNAPSHOT_TTL_S if src == "eastmoney" else SINA_SNAPSHOT_TTL_S
    now_mono = time.monotonic()

    existing = _get_or_load_state(src, cat)
    with _state_lock:
        last_ts = _last_fetch_ts.get(key, 0.0)
    has_missing_pinned = bool(
        existing and any(c not in existing["sectors"] for c in pinned_clean)
    )
    need_fetch = (
        existing is None
        or has_missing_pinned
        or (force and (now_mono - last_ts) >= FORCE_MIN_INTERVAL_S)
        or (now_mono - last_ts) >= ttl
    )

    stale = False
    degraded = False
    state = existing

    if need_fetch:
        if _backoffs[src].blocked():
            if state is not None:
                stale = True
                degraded = True
            else:
                raise RuntimeError(f"{SOURCE_META[src]['label']} 板块资金源暂时退避")
        else:
            try:
                if src == "eastmoney":
                    tdate, utime, midx, rows = _fetch_em_snapshot(cat, param, top_clamped, pinned_clean)
                else:
                    tdate, utime, midx, rows = _fetch_sina_snapshot(param)
                _backoffs[src].record_success()
                state = _merge_snapshot(src, cat, tdate, utime, midx, rows)
                with _state_lock:
                    _last_fetch_ts[key] = time.monotonic()
            except Exception:
                _backoffs[src].record_failure()
                log.warning("板块资金快照刷新失败 %s/%s", src, cat, exc_info=True)
                if state is not None:
                    stale = True
                    degraded = True
                else:
                    raise

    assert state is not None

    # 东财按需节流回补当日 1 分钟盘中资金流曲线
    backfill_pending = 0
    if src == "eastmoney" and not _backoffs["eastmoney"].blocked():
        _, _, _, plot_codes = _select_ranked_codes(state, top_clamped, pinned_clean)
        missing = [c for c in plot_codes if c not in state["backfilled"]]
        if missing:
            sync_batch = missing[:EM_SYNC_BACKFILL_LIMIT]
            rest_batch = missing[EM_SYNC_BACKFILL_LIMIT:]
            changed = False
            for code in sync_batch:
                if _apply_em_backfill_one(cat, code, state["trade_date"]):
                    changed = True
                if _backoffs["eastmoney"].blocked():
                    break
            if changed:
                _save_disk_state("eastmoney", cat, state)
            remaining = [c for c in plot_codes if c not in state["backfilled"]]
            backfill_pending = len(remaining)
            if rest_batch and remaining and allow_bg_backfill and not _backoffs["eastmoney"].blocked():
                _schedule_em_bg_backfill(cat, remaining, state["trade_date"])

    return _build_payload(
        src, cat, state, top_clamped, pinned_clean,
        stale=stale, degraded=degraded, backfill_pending=backfill_pending,
    )


# ---------- 轻量盘中后台采样器（确保新浪与东财在开盘后持续累积曲线） ----------


def start_sampler(is_cn_open_fn: Callable[[], bool]) -> bool:
    """在真实模式且采集器启用时启动盘中低频采样线程（demo 模式不得调用）。"""
    global _sampler_thread
    with _sampler_lock:
        if _sampler_thread is not None and _sampler_thread.is_alive():
            return False
        _sampler_stop.clear()

        def _loop() -> None:
            last_sina = 0.0
            last_em = 0.0
            while not _sampler_stop.is_set():
                try:
                    if is_cn_open_fn():
                        now_m = time.monotonic()
                        if now_m - last_sina >= 60.0 and not _backoffs["sina"].blocked():
                            last_sina = now_m
                            try:
                                tdate, utime, midx, rows = _fetch_sina_snapshot("0")
                                _backoffs["sina"].record_success()
                                _merge_snapshot("sina", "industry", tdate, utime, midx, rows)
                                with _state_lock:
                                    _last_fetch_ts[("sina", "industry")] = time.monotonic()
                            except Exception:
                                _backoffs["sina"].record_failure()
                                log.warning("后台采样新浪行业资金失败", exc_info=True)
                        if now_m - last_em >= 120.0 and not _backoffs["eastmoney"].blocked():
                            last_em = now_m
                            try:
                                tdate, utime, midx, rows = _fetch_em_snapshot("industry", "m:90+t:2", 8, [])
                                _backoffs["eastmoney"].record_success()
                                _merge_snapshot("eastmoney", "industry", tdate, utime, midx, rows)
                                with _state_lock:
                                    _last_fetch_ts[("eastmoney", "industry")] = time.monotonic()
                            except Exception:
                                _backoffs["eastmoney"].record_failure()
                                log.warning("后台采样东财行业资金失败", exc_info=True)
                except Exception:
                    log.warning("板块资金后台采样异常", exc_info=True)
                _sampler_stop.wait(15.0)

        _sampler_thread = threading.Thread(target=_loop, name="sector-flow-sampler", daemon=True)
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
