"""缠论分析自用 web app API。

GET /api/chart?code=&freq=week|day|m120|m60|m30|m15&adjust=qfq|raw&rule_profile=&signal_scope=
（5 分已下线：freq=m5 回 400「不再提供」，不读数据；15 分只在能合成它的市场可选，港股回 400）
返回 {kline, macd{rows}, structure{bi,xd,zs,zs_xd,forming}, signals, rule_profile, calculation_id,
      evidence, channels, resonance, meta}；meta 为门面返回体（去掉 bars）加 data_version、bars 根数、
first_dt、last_dt 与 analysis_tokens {day, m60, m30}（AI 请求令牌的唯一来源）。
另含 "quotes" 键 {code: 报价行}（自选各项与当前代码，行结构同 /api/quotes）：与 bars 同一次读事务——价格卡、
自选各行与图中末根 bar 同快照。
响应带弱 ETag（整包哈希，剔除按秒变化的 stale_age_s）与 Cache-Control: no-cache；If-None-Match 命中回 304 空体。
带 before 为历史分页：只支持 day/week/m120/m60/m30/m15；必须回传 meta.token，不符或缺失返回
409 {"detail": "数据已更新", "token": 当前令牌}（扁平响应体），客户端整窗重载。
主图当前周期与 resonance、analysis_tokens 出自同一次 bundle 读取（当前周期不在日/60/30 时一并读入）。
resonance：多周期摘要（日/60/30）；某级缺数据则该级缺省；structure_short 为真表示该级输入未取够默认窗口。

GET /api/status：采集器状态（自选股的数据集新鲜度、缺口、绑定与探针、额度）。

GET /api/session：各市场此刻是否在交易时段，{checked_at, markets:{cn:{open}, hk:{open}}}；
按东八区现在时刻、交易日历钩子与 engine/session.py 时段计算，Cache-Control: no-store。
前端自动刷新与「交易中 / 已收盘」只认这个结果。

自选股：GET/POST /api/watchlist，DELETE /api/watchlist/{code}，
POST /api/watchlist/{code}/star（星标置顶；文件保持 append 序，响应星标在前），
PUT /api/watchlist/{code}/tags（自定义标签：strip/去空/保序去重/每条≤12 字符/≤8 条）
持久化到个人自选路径（WATCHLIST_PATH，否则由实例目录或缓存根派生，见 engine/instance_paths.py）；
仓库 watchlist.json 只作种子：个人文件不存在时读它，写入不回写种子。

搜索查看记录：POST /api/views {code, name, freq, adjust}（用户打开图表时记一次事件并更新最近列表），
GET /api/views → {recent: [{code, name, freq, adjust, first_viewed_at, last_viewed_at, views, watched}]}（最近在前）；
持久化到 VIEW_LOG_PATH；未设时设了 WATCHLIST_PATH 则与它同目录，否则在实例目录，再否则在缓存目录
（engine/instance_paths.py）。

用户画线（chanapp/api/drawings.py）：GET /api/drawings?code=，PUT /api/drawings/{code}/{id} {body, base_revision}，
DELETE /api/drawings/{code}/{id}?base_revision=（软删除），DELETE /api/drawings/{code}（清空该标的）；
条件写不符回 409 {"detail", "current"}。路径 DRAWINGS_PATH，否则随 WATCHLIST_PATH / 实例目录 / 缓存目录。
提醒线：GET /api/alert-lines?code=（code 可省，省略为全部标的）→ {alert_lines: [{code, drawing_id, direction, price,
drawn_adjust, drawn_price, latest {price, price_time, stale}}]}：带 alert 的未删除水平线，price 换算到当前原始价口径
（换算见 chanapp/api/drawings.py:alert_lines），latest 与 /api/quotes 同口径，换算与报价同一次读事务。chanapp 不判定
触发、不发通知，由读取方决定；/api/chart 不含这些数据。

/api/chart?refetch=1 先整段重取主图周期与共振依赖的分析窗口再读取，结果在响应头 X-Refetch-Status
（ok / partial / failed / busy / disabled；busy 为同一标的已有重拉或追赶在途、本次没有重取；
demo 模式为 disabled，照常读取）。同一标的重拉在途时读取只读现有快照（不等它的锁），
没有可服务快照时 503「正在更新」。

联想搜索：GET /api/search?q=（外部联想接口，返回 [{code,name,type}]，仅 sh/sz/hk）。

报价：GET /api/quotes?code=（自选报价表，另含不在自选里的当前代码 code；全部代码同一次读事务）、
GET /api/quote?code=（单代码，页面不再使用，保留兼容）。两个市场的报价行都只取门面 quote（K 线事实派生）的
price、pct、limit_up、price_time、price_label（最新/竞价/昨收；demo 为历史）、stale，事实缺失时价格为空并标
price_unavailable，不经显示层。

显示层：GET /api/f10?code=（F10+资金流+板块涨幅）。缓存过期先回旧数据并后台异步刷新，仅首冷同步抓取；
degraded=True 一律表示「本次回的是过期旧缓存」，此时 fetch_time 为旧缓存时间（数据年龄）。

AI 完全分类：GET /api/analysis?code=&freq=&adjust=&tokens=（chanapp/api/analysis.py）。

运行：.venv-chan/bin/python -m uvicorn chanapp.api.main:app --host 127.0.0.1 --port 8899
"""
from __future__ import annotations

from typing import Annotated, Literal

import hashlib
import json
import logging
import re
import sqlite3
import sys
import threading
import time
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from fastapi import FastAPI, HTTPException, Path as Path_, Query, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

# 允许以模块（python -m uvicorn chanapp.api.main:app）或脚本方式运行
_PKG_ROOT = Path(__file__).resolve().parent.parent
if str(_PKG_ROOT.parent) not in sys.path:
    sys.path.insert(0, str(_PKG_ROOT.parent))

import chanapp  # noqa: E402
from chanapp.api import analysis as api_analysis  # noqa: E402
from chanapp.api import view_log as api_view_log  # noqa: E402
from chanapp.api import drawings as api_drawings  # noqa: E402
from chanapp.engine import atomic_file  # noqa: E402
from chanapp.engine import chart_payload as engine_chart_payload  # noqa: E402
from chanapp.engine import data as engine_data  # noqa: E402
from chanapp.engine import data_identity  # noqa: E402
from chanapp.engine import display_feed as engine_feed  # noqa: E402
from chanapp.engine import etf_flow as engine_etf_flow  # noqa: E402
from chanapp.engine import instance_paths, period_preferences  # noqa: E402
from chanapp.engine import market_volume as engine_market_volume  # noqa: E402
from chanapp.engine import search as engine_search  # noqa: E402
from chanapp.engine import sector_flow as engine_sector_flow  # noqa: E402
from chanapp.engine import session as engine_session  # noqa: E402

log = logging.getLogger(__name__)

# chanapp.* 的 INFO 日志（[timing] 等）在 uvicorn 默认配置下会被 root 吞掉，显式配置
_chanapp_log = logging.getLogger("chanapp")
if not _chanapp_log.handlers:
    _h = logging.StreamHandler()
    _h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    _chanapp_log.addHandler(_h)
_chanapp_log.setLevel(logging.INFO)
_chanapp_log.propagate = False  # root 日后若也配 handler，避免日志双写


@asynccontextmanager
async def lifespan(app: FastAPI):
    # 配置失败必须阻止启动，不能被下方采集器的运行故障隔离吞掉。
    with engine_data.configure_instance():
        async with collector_lifespan():
            yield


@asynccontextmanager
async def collector_lifespan():
    started = False
    sampler_started = False
    mv_sampler_started = False
    etf_sampler_started = False
    try:
        started = engine_data.start_collector(lambda: [w["code"] for w in _read_watchlist_raw()])
    except Exception:
        log.error("采集器启动失败", exc_info=True)
    if started and not engine_data.is_demo():
        def _is_cn_open() -> bool:
            return engine_session.is_session_open(
                datetime.now(ZoneInfo("Asia/Shanghai")).replace(tzinfo=None), "cn"
            )

        try:
            sampler_started = engine_sector_flow.start_sampler(_is_cn_open)
        except Exception:
            log.error("板块资金采样器启动失败", exc_info=True)
        try:
            mv_sampler_started = engine_market_volume.start_sampler(_is_cn_open)
        except Exception:
            log.error("大盘量能采样器启动失败", exc_info=True)
        try:
            etf_sampler_started = engine_etf_flow.start_sampler(_is_cn_open)
        except Exception:
            log.error("宽基 ETF 采样器启动失败", exc_info=True)
    try:
        yield
    finally:
        if etf_sampler_started:
            engine_etf_flow.stop_sampler()
        if mv_sampler_started:
            engine_market_volume.stop_sampler()
        if sampler_started:
            engine_sector_flow.stop_sampler()
        if started:
            engine_data.stop_collector()


app = FastAPI(title="chanapp", version=chanapp.__version__, docs_url=None, redoc_url=None, lifespan=lifespan)


class PeriodSelection(BaseModel):
    selected: list[str]
    revision: str


def _period_preferences():
    preferences = period_preferences.current()
    if preferences is None:
        raise HTTPException(status_code=503, detail="周期偏好尚未初始化")
    return preferences


@app.get("/api/periods")
def api_periods():
    return JSONResponse(_period_preferences().snapshot(), headers={"Cache-Control": "no-store"})


@app.put("/api/periods")
def api_save_periods(selection: PeriodSelection):
    try:
        state = _period_preferences().save(selection.selected, selection.revision)
    except period_preferences.Conflict as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except OSError as exc:
        raise HTTPException(status_code=503, detail="周期偏好未能保存，请重试") from exc
    return JSONResponse(state, headers={"Cache-Control": "no-store"})


# ---------- /api/chart（组装逻辑在 engine/chart_payload.py，Pages 推送平面共用） ----------

_BEFORE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}([ ]\d{2}:\d{2}(:\d{2})?)?$")


def _normalize_before(before: str) -> str:
    """before 游标归一：ISO 'T' 转库内空格格式（字符串比较口径一致）；
    非法形态明确 400 降级，不静默按无参返回最新整窗。"""
    normalized = before.replace("T", " ")
    if not _BEFORE_RE.match(normalized):
        raise HTTPException(status_code=400,
                            detail="before 格式无效（YYYY-MM-DD[ HH:mm[:ss]]）")
    return normalized


HISTORY_PERIODS = ("day", "week", "m120", "m60", "m30", "m15")


def _conflict(**body) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": "数据已更新", **body})


def _without_age(value):
    if isinstance(value, dict):
        return {k: _without_age(v) for k, v in value.items() if k != "stale_age_s"}
    if isinstance(value, list):
        return [_without_age(v) for v in value]
    return value


def _etag_matches(header, etag) -> bool:
    """If-None-Match 的弱比较（RFC 9110 §13.1.2）：* 或列表中任一实体标签去掉 W/ 后与当前标签相同即命中。"""
    if not header:
        return False
    if header.strip() == "*":
        return True
    opaque = etag.removeprefix("W/")
    return any(t.strip().removeprefix("W/") == opaque for t in header.split(","))


def _chart_etag(payload) -> str:
    """弱 ETag：整包哈希，只剔除 stale_age_s（stale 时按秒变化，数据与状态都没变；否则 60 秒轮询每次整包重传）。
    stale 翻转、新提交与其余字段变化照常改变 ETag。按语义等价比较，所以用弱校验器（RFC 9110 §8.8.1）。"""
    canon = json.dumps(_without_age(payload), sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                       allow_nan=False)
    return 'W/"' + hashlib.sha256(canon.encode("utf-8")).hexdigest()[:32] + '"'


def _age_s(at) -> str:
    try:
        age = datetime.now(timezone.utc) - datetime.fromisoformat(at).astimezone()
    except (TypeError, ValueError):
        return "-"
    return f"{max(0, int(age.total_seconds()))}s"


def _served_state(dataset: dict, steps: list, refetch: str | None) -> str:
    """[timing] chart 行的数据状态段：本次实际服务的主图数据（是否首取、末根时间与是否形成中、最近一次提交距今、
    状态栏阶段、提示码）和请求路径实际运行的取数步骤（词表见 engine.data._note）。每个值都不含空格，按 key=value 检索；
    只有时间、状态与代码，不含价格。"""
    bars = dataset.get("bars") or []
    last = bars[-1] if bars else None
    phase = ((dataset.get("coverage") or {}).get("data_status") or {}).get("phase") or "-"
    notices = ",".join(dict.fromkeys(n["code"] for n in dataset.get("notices") or [] if n.get("code"))) or "-"
    fields = [f"cache={'hit' if dataset.get('from_cache') else 'first'}",
              f"last={last['dt'].replace(' ', 'T') if last else '-'}",
              f"forming={int(bool(last.get('forming'))) if last else '-'}",
              f"fetch_age={_age_s(dataset.get('fetch_time'))}", f"phase={phase}", f"notices={notices}",
              f"steps={','.join(steps) or '-'}"]
    if refetch:
        fields.append(f"refetch={refetch}")
    return " ".join(fields)


@app.get("/api/chart")
def api_chart(request: Request,
              code: str = Query(..., min_length=2),
              freq: str = Query("day", pattern="^(week|day|m120|m60|m30|m15|m5)$"),
              adjust: Annotated[Literal["qfq", "raw"], Query()] = "qfq",
              rule_profile: Annotated[Literal["strict", "relaxed"], Query()] = "strict",
              signal_scope: Annotated[Literal["standard", "expanded"], Query()] = "expanded",
              before: str | None = Query(None),
              limit: int = Query(520, ge=1, le=2000),
              token: str | None = Query(None),
              refetch: bool = Query(False)):
    api_analysis.reject_retired_freq(freq)
    prefs = period_preferences.current()
    if prefs is not None and not prefs.allows(code, freq):
        raise HTTPException(status_code=400, detail="该周期未勾选或当前市场无法合成")
    if before is not None:
        return _chart_history(request, code, freq, _normalize_before(before), limit, adjust, token)

    t0 = time.monotonic()
    extra = {}
    if refetch:
        # 手动重拉：先整段重取主图周期与共振依赖的分析窗口（不改变关注状态），再照常读取；失败保留旧数据，照常服务。
        # 结果（ok / partial / failed / busy / disabled）放在响应头 X-Refetch-Status，不进响应体与 ETag
        try:
            status = (engine_data.refetch_window(code, freq) or {}).get("status") or "failed"
        except Exception:
            log.warning("手动重拉失败 code=%s", code, exc_info=True)
            status = "failed"
        extra["X-Refetch-Status"] = status
    try:
        # 主图与共振、AI 令牌一次读取（spec §6.3）：不再先单读主图、后读共振；当前代码与自选的报价同一次读事务内嵌
        quote_items = _quote_items(code)
        with engine_data.fetch_trace() as steps:      # 请求路径实际运行的取数步骤，只进下面的 [timing] 行
            dataset, bundle, raw_quotes = engine_chart_payload.read_chart_inputs(
                code, freq, adjust, [it["code"] for it in quote_items])
    except Exception as e:  # 数据层错误统一成 502；同一代码重拉在途且没有可服务快照时 503（不等重拉的锁）
        if isinstance(e, engine_data.RefetchBusy):
            raise HTTPException(status_code=503, detail="正在更新这只标的，请稍后再试", headers=extra or None) from e
        raise HTTPException(status_code=502, detail="行情暂不可用", headers=extra or None) from e
    t_bars = time.monotonic()

    timings: dict = {}
    try:
        payload = engine_chart_payload.build_chart_payload(code, freq, dataset, timings=timings,
                                                           rule_profile=rule_profile, signal_scope=signal_scope,
                                                           adjust=adjust, bundle=bundle,
                                                           quotes=_quote_rows(quote_items, raw_quotes))
    except Exception as e:
        log.exception("chart calculation failed code=%s freq=%s profile=%s", code, freq, rule_profile)
        raise HTTPException(status_code=502, detail="结构计算暂不可用", headers=extra or None) from e
    # 先算 ETag 再比 If-None-Match：命中 304 不序列化响应体（ETag 的规范化序列化同样拒绝 NaN）
    etag = _chart_etag(payload)
    headers = {"ETag": etag, "Cache-Control": "no-cache", **extra}
    hit = _etag_matches(request.headers.get("if-none-match"), etag)
    body = None if hit else json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
                                       allow_nan=False)
    t_end = time.monotonic()
    log.info("[timing] chart code=%s freq=%s bars=%dms compute=%dms resonance=%dms total=%dms etag=%s %s",
             code, freq, int((t_bars - t0) * 1000), timings["compute_ms"],
             timings["resonance_ms"], int((t_end - t0) * 1000), "304" if hit else "200",
             _served_state(dataset, steps, extra.get("X-Refetch-Status")))
    if hit:
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json", headers=headers)


def _chart_history(request: Request, code: str, freq: str, before: str, limit: int,
                   adjust: str, token: str | None):
    if freq not in HISTORY_PERIODS:
        raise HTTPException(status_code=400, detail="该周期暂不支持历史分页")
    try:
        # 缺 token 视为旧页面：门面按不符处理，同样 409 并带回当前令牌
        page = engine_data.get_bars_history(code, freq, before, limit, adjust=adjust, token=token)
    except Exception as exc:
        if isinstance(exc, engine_data.TokenMismatch):
            return _conflict(token=exc.token)
        log.warning("历史分页读取失败 code=%s freq=%s", code, freq, exc_info=True)
        raise HTTPException(status_code=503, detail="历史分页不可用") from exc
    if page is None:
        raise HTTPException(status_code=503, detail="历史分页不可用")
    body = json.dumps({
        "code": code,
        "freq": freq,
        "adjust": page["adjust"],
        "kline": engine_chart_payload.round_floats([{
            "time": bar["dt"],
            "open": bar["open"],
            "high": bar["high"],
            "low": bar["low"],
            "close": bar["close"],
            "volume": bar["volume"],
        } for bar in page["bars"]]),
        "meta": {
            "history": True,
            **{k: page[k] for k in ("token", "has_more", "oldest_dt", "incomplete_days", "notices",
                                     "coverage", "fqf", "stale")},
        },
    }, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    etag = 'W/"' + hashlib.sha256(body.encode("utf-8")).hexdigest()[:32] + '"'
    headers = {"ETag": etag, "Cache-Control": "no-cache"}
    if _etag_matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=304, headers=headers)
    return Response(content=body, media_type="application/json", headers=headers)


# ---------- 采集状态 ----------


@app.get("/api/status")
def api_status():
    return engine_data.status([w["code"] for w in _read_watchlist_raw()])


# ---------- 交易时段（前端自动刷新的唯一口径） ----------

_MARKET_TZ = ZoneInfo("Asia/Shanghai")   # A 股与港股同为 UTC+8


def _session_now() -> datetime:
    """东八区现在时刻（naive），与 engine/session.py 的 now 口径一致，不依赖服务器时区。"""
    return datetime.now(_MARKET_TZ).replace(tzinfo=None)


@app.get("/api/session")
def api_session():
    now = _session_now()
    if engine_data.is_demo():
        return JSONResponse(content={"mode": "demo", "checked_at": now.replace(tzinfo=_MARKET_TZ).isoformat(timespec="seconds"),
                                     "markets": {m: {"open": False} for m in ("cn", "hk")}},
                            headers={"Cache-Control": "no-store"})
    body = {"checked_at": now.replace(tzinfo=_MARKET_TZ).isoformat(timespec="seconds"),
            "markets": {m: {"open": engine_session.is_session_open(now, m)} for m in ("cn", "hk")}}
    return JSONResponse(content=body, headers={"Cache-Control": "no-store"})


# ---------- 联想搜索（自选股添加） ----------


@app.get("/api/search")
def api_search(q: str = Query("")) -> list[dict]:
    """外部联想接口：返回 [{code, name, type}]，仅 sh/sz/hk。空 q 返回 []。"""
    try:
        return engine_search.search(q)
    except Exception as e:  # 上游失败统一成 502
        raise HTTPException(status_code=502, detail=f"联想搜索失败：{e}") from e


# ---------- 自选股 CRUD ----------

_WATCHLIST_LOCK = threading.RLock()


def _state_paths() -> instance_paths.InstancePaths:
    # 请求时解析：测试可逐例注入环境变量或门面 CACHE_DIR。
    return instance_paths.current(engine_data.CACHE_DIR)


def _read_watchlist_raw() -> list[dict]:
    # 文件保持 append 序；旧数据无 starred/tags 字段，归一化为 False / []
    with _WATCHLIST_LOCK:
        p = _state_paths().watchlist
        if not p.exists():
            p = instance_paths.WATCHLIST_SEED      # 种子只读：首次写入才生成个人文件
        if not p.exists():
            return []
        raw = json.loads(p.read_text(encoding="utf-8"))
        return [dict(w, starred=bool(w.get("starred")), tags=_norm_tags(w.get("tags"))) for w in raw]


def _norm_tags(v) -> list[str]:
    # 仅接受 list，元素只保留 strip 后非空的 str
    if not isinstance(v, list):
        return []
    return [t.strip() for t in v if isinstance(t, str) and t.strip()]


def _ordered(items: list[dict]) -> list[dict]:
    # 星标置顶（稳定排序，组内保持 append 序）；排序只作用于响应，不落盘
    return sorted(items, key=lambda w: 0 if w["starred"] else 1)


def _save_watchlist(items: list[dict]) -> None:
    with _WATCHLIST_LOCK:
        path = _state_paths().watchlist
        path.parent.mkdir(parents=True, exist_ok=True)
        atomic_file.replace(path, (json.dumps(items, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))


class WatchItem(BaseModel):
    code: str
    name: str


# ---------- 搜索查看记录（打开事件日志 + 最近查看列表；关注状态仍以自选为唯一事实） ----------

class ViewItem(BaseModel):
    code: Annotated[str, Field(pattern=r"^(sh|sz)\d{6}$|^hk\d{5}$")]
    name: str = ""
    freq: Literal["week", "day", "m120", "m60", "m30", "m15", "m5"] = "day"
    adjust: Literal["qfq", "raw"] = "qfq"


_view_logs: dict = {}


def _view_log() -> api_view_log.ViewLog:
    """按路径缓存的查看记录（路径每次请求解析，测试可逐例注入）。"""
    path = _state_paths().view_log
    log_ = _view_logs.get(path)
    if log_ is None:
        log_ = _view_logs[path] = api_view_log.ViewLog(path)
    return log_


def _recent_views() -> dict:
    watched = {w["code"] for w in _read_watchlist_raw()}
    return {"recent": [dict(r, watched=r["code"] in watched) for r in _view_log().recent()]}


@app.get("/api/views")
def list_views() -> dict:
    return _recent_views()


@app.post("/api/views")
def record_view(item: ViewItem) -> dict:
    """页面在用户选择代码打开图表时调用一次；自动刷新不调用。"""
    _view_log().record(item.code, item.name or item.code, item.freq, item.adjust)
    return _recent_views()


# ---------- 用户画线（按标的逐条存，条件写；内容语义归前端） ----------

_CODE_PATTERN = r"^(sh|sz)\d{6}$|^hk\d{5}$"
_DRAWING_ID_PATTERN = r"^[A-Za-z0-9_-]{8,64}$"
DrawingCode = Annotated[str, Path_(pattern=_CODE_PATTERN)]
DrawingId = Annotated[str, Path_(pattern=_DRAWING_ID_PATTERN)]


class DrawingWrite(BaseModel):
    body: dict
    base_revision: int | None = None


_drawing_stores: dict = {}
_drawing_stores_lock = threading.Lock()


def _drawing_store() -> api_drawings.DrawingStore:
    """按路径缓存的画线库（路径每次请求解析，测试可逐例注入）；加锁保证同一路径只有一个实例。"""
    path = _state_paths().drawings
    with _drawing_stores_lock:
        store = _drawing_stores.get(path)
        if store is None:
            try:
                store = _drawing_stores[path] = api_drawings.DrawingStore(path)
            except (OSError, sqlite3.Error) as exc:
                raise HTTPException(status_code=503, detail="画线存储不可用") from exc
    return store


def _drawing_conflict(exc: api_drawings.Conflict) -> JSONResponse:
    return JSONResponse(status_code=409, content={"detail": str(exc), "current": exc.current},
                        headers={"Cache-Control": "no-store"})


@app.get("/api/drawings")
def list_drawings(code: Annotated[str, Query(pattern=_CODE_PATTERN)]) -> JSONResponse:
    try:
        items = _drawing_store().items(code)
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail="画线读取失败") from exc
    return JSONResponse({"code": code, "drawings": items}, headers={"Cache-Control": "no-store"})


@app.put("/api/drawings/{code}/{drawing_id}")
def put_drawing(code: DrawingCode, drawing_id: DrawingId, item: DrawingWrite):
    try:
        return _drawing_store().put(code, drawing_id, item.body, item.base_revision)
    except api_drawings.Conflict as exc:
        return _drawing_conflict(exc)
    except api_drawings.LimitExceeded as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail="画线未能保存，请重试") from exc


@app.delete("/api/drawings/{code}/{drawing_id}")
def delete_drawing(code: DrawingCode, drawing_id: DrawingId, base_revision: int = Query(...)):
    try:
        return _drawing_store().delete(code, drawing_id, base_revision)
    except api_drawings.Conflict as exc:
        return _drawing_conflict(exc)
    except api_drawings.NotFound as exc:
        raise HTTPException(status_code=404, detail="画线不存在") from exc
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail="画线未能删除，请重试") from exc


@app.delete("/api/drawings/{code}")
def clear_drawings(code: DrawingCode) -> dict:
    try:
        return {"code": code, "deleted": _drawing_store().clear(code)}
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail="画线未能清空，请重试") from exc


@app.get("/api/alert-lines")
def list_alert_lines(code: Annotated[str | None, Query(pattern=_CODE_PATTERN)] = None) -> JSONResponse:
    try:
        lines = _drawing_store().alert_items(code)
    except sqlite3.Error as exc:
        raise HTTPException(status_code=503, detail="画线读取失败") from exc
    try:
        quotes, closes = engine_data.quotes_with_qfq_closes([x["code"] for x in lines],
                                                            api_drawings.qfq_ref_days(lines))
    except Exception as e:  # 数据层错误统一成 502
        raise HTTPException(status_code=502, detail="报价暂不可用") from e
    items = engine_chart_payload.round_floats(api_drawings.alert_lines(lines, quotes, closes))
    return JSONResponse({"alert_lines": items}, headers={"Cache-Control": "no-store"})


@app.get("/api/watchlist")
def list_watchlist() -> list[dict]:
    with _WATCHLIST_LOCK:
        return _ordered(_read_watchlist_raw())


@app.post("/api/watchlist")
def add_watch(item: WatchItem) -> list[dict]:
    with _WATCHLIST_LOCK:
        items = _read_watchlist_raw()
        if any(w["code"] == item.code for w in items):
            raise HTTPException(status_code=409, detail=f"{item.code} 已在自选中")
        items.append({"code": item.code, "name": item.name, "starred": False, "tags": []})
        _save_watchlist(items)
        return _ordered(items)


@app.delete("/api/watchlist/{code}")
def remove_watch(code: str) -> list[dict]:
    with _WATCHLIST_LOCK:
        items = _read_watchlist_raw()
        kept = [w for w in items if w["code"] != code]
        if len(kept) == len(items):
            raise HTTPException(status_code=404, detail=f"{code} 不在自选中")
        _save_watchlist(kept)
        return _ordered(kept)


@app.post("/api/watchlist/{code}/star")
def toggle_star(code: str) -> list[dict]:
    with _WATCHLIST_LOCK:
        items = _read_watchlist_raw()
        hit = next((w for w in items if w["code"] == code), None)
        if hit is None:
            raise HTTPException(status_code=404, detail=f"{code} 不在自选中")
        hit["starred"] = not hit["starred"]
        _save_watchlist(items)
        return _ordered(items)


class WatchTags(BaseModel):
    tags: list[str]


@app.put("/api/watchlist/{code}/tags")
def set_tags(code: str, body: WatchTags) -> list[dict]:
    with _WATCHLIST_LOCK:
        items = _read_watchlist_raw()
        hit = next((w for w in items if w["code"] == code), None)
        if hit is None:
            raise HTTPException(status_code=404, detail=f"{code} 不在自选中")
        tags: list[str] = []
        for raw in body.tags:
            t = raw.strip()[:12]
            if t and t not in tags:
                tags.append(t)
        hit["tags"] = tags[:8]
        _save_watchlist(items)
        return _ordered(items)


# ---------- 行情显示层（快照 / F10） ----------


_QUOTE_KEYS = ("price", "pct", "limit_up", "price_time", "price_label", "stale")
_QUOTE_CODE = r"^(sh|sz)\d{6}$|^hk\d{5}$"


def _quote_items(code: str | None) -> list[dict]:
    """报价范围：自选各项，另加不在自选里的当前代码（名称留空，页面按自选与最近查看取名）。"""
    items = _read_watchlist_raw()
    if code and not any(it["code"] == code for it in items):
        items.append({"code": code, "name": ""})
    return items


def _quote_rows(items: list[dict], raw: dict | None) -> dict | None:
    """{code: 报价行}：价格、涨跌与涨停只取门面 quote（K 线事实派生，两个市场同一口径）；该代码无事实时价格为空
    并标 price_unavailable。raw 为 None（门面不内嵌）时返回 None。"""
    if raw is None:
        return None
    rows = {}
    for item in items:
        q = raw.get(item["code"]) or {}
        row = {"name": item.get("name", "")}
        row.update({k: q.get(k) for k in _QUOTE_KEYS})
        row["limit_up"] = bool(row["limit_up"])
        row["price_unavailable"] = q.get("price") is None
        rows[item["code"]] = row
    return rows


@app.get("/api/quotes")
def api_quotes(code: str | None = Query(None, pattern=_QUOTE_CODE)):
    """自选报价表（另含不在自选里的当前代码 code）：全部代码同一次读事务。页面在图表不刷新的时段用它
    （例如当前代码休市而其他市场的自选仍在交易），图表刷新时报价随 /api/chart 内嵌。"""
    items = _quote_items(code)
    try:
        quotes = _quote_rows(items, engine_data.quotes([it["code"] for it in items]))
    except Exception as e:  # 数据层错误统一成 502
        raise HTTPException(status_code=502, detail="报价暂不可用") from e
    return {"data_version": data_identity.version([], {"quotes": quotes}), "quotes": quotes}


@app.get("/api/quote")
def api_quote(code: str = Query(..., pattern=_QUOTE_CODE)):
    """单代码报价，口径同 /api/quotes 的一行；事实读取失败时价格为空并标 price_unavailable。页面不再使用（报价随
    /api/chart 与 /api/quotes），保留兼容。"""
    try:
        q = engine_data.quote(code)
    except Exception:
        log.warning("事实行情读取失败 code=%s", code, exc_info=True)
        q = None
    return {"code": code, "quote": _quote_rows([{"code": code, "name": ""}], {code: q})[code], "degraded": False}


@app.get("/api/f10")
def api_f10(code: str = Query(..., pattern="^(sh|sz|hk)\\d+$")):
    try:
        r = ({"f10": {}, "flow": {}, "industry_pct": None, "degraded": False,
              "ts": 0, "meta": {"mode": "demo"}} if engine_data.is_demo() else engine_feed.get_f10(code))
    except Exception as e:  # 数据层错误统一成 502
        raise HTTPException(status_code=502, detail="基本资料暂不可用") from e
    return {"data_version": r.get("data_version"), "meta": r.get("meta", {}),
            "f10": r["f10"], "flow": r["flow"], "industry_pct": r["industry_pct"],
            "degraded": r["degraded"],
            "fetch_time": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(r["ts"])) if r["ts"] else None}


@app.get("/api/market-volume")
def api_market_volume(force: bool = Query(False)):
    """A 股大盘与核心宽基实时量能快照及 1 分钟对比序列（显示层，不经 K 线事实库）。"""
    if engine_data.is_demo():
        return JSONResponse({"mode": "demo", "available": False, "indices": {}},
                            headers={"Cache-Control": "no-store"})
    try:
        body = engine_market_volume.get_market_volume(force=force)
    except Exception as e:
        raise HTTPException(status_code=502, detail="大盘量能暂不可用") from e
    return JSONResponse(body, headers={"Cache-Control": "no-store"})


@app.get("/api/etf-flow")
def api_etf_flow(
    pool: str = Query("huijin23"),
    force: bool = Query(False),
):
    """核心宽基 ETF（汇金池）盘中脉冲与盘后官方份额净申赎序列（显示层，不经 K 线事实库）。"""
    if engine_data.is_demo():
        return JSONResponse(
            {"mode": "demo", "available": False, "pool": pool, "groups": [], "surges": [], "daily": {"available": False}},
            headers={"Cache-Control": "no-store"},
        )
    try:
        body = engine_etf_flow.get_etf_flow(pool=pool, force=force)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=502, detail="宽基 ETF 数据暂不可用") from e
    return JSONResponse(body, headers={"Cache-Control": "no-store"})


@app.get("/api/sector-flow")
def api_sector_flow(
    source: str = Query("eastmoney"),
    category: str = Query("industry"),
    top: int = Query(5, ge=3, le=15),
    pinned: str = Query(""),
    force: bool = Query(False),
):
    """A 股板块盘中实时资金流向（东财 / 新浪独立视图，显示层，不经 K 线事实库）。"""
    if engine_data.is_demo():
        return JSONResponse(
            {"mode": "demo", "available": False, "source": source, "category": category,
             "top_inflow": [], "top_outflow": [], "pinned_rows": [], "catalog": [], "series": {}},
            headers={"Cache-Control": "no-store"},
        )
    pinned_list = [p.strip() for p in pinned.split(",") if p.strip()] if pinned else []
    try:
        body = engine_sector_flow.get_sector_flow(
            source=source,
            category=category,
            top_n=top,
            pinned=pinned_list,
            force=force,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=502, detail="板块资金暂不可用") from e
    return JSONResponse(body, headers={"Cache-Control": "no-store"})


@app.get("/api/sector-flow/stocks")
def api_sector_flow_stocks(
    source: str = Query("eastmoney"),
    category: str = Query("industry"),
    code: str = Query(...),
    limit: int = Query(3, ge=1, le=10),
):
    """板块内净流入/净流出前 N 个股资金明细（按需点击加载，不经 K 线事实库）。"""
    if engine_data.is_demo():
        return JSONResponse(
            {"mode": "demo", "available": False, "source": source, "code": code,
             "top_inflow": [], "top_outflow": [], "fallback_leader": None, "note": ""},
            headers={"Cache-Control": "no-store"},
        )
    try:
        body = engine_sector_flow.get_sector_stocks(
            source=source, category=category, code=code, limit=limit,
        )
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    except Exception as e:
        raise HTTPException(status_code=502, detail="板块个股明细暂不可用") from e
    return JSONResponse(body, headers={"Cache-Control": "no-store"})


# ---------- AI 完全分类 ----------
app.include_router(api_analysis.router)


# 静态托管 web/（含 index.html）
_WEB_DIR = _PKG_ROOT / "web"


class _RevalidatingStaticFiles(StaticFiles):
    """前端静态资源返回 Cache-Control: no-cache，保留 ETag/304 协商缓存，
    避免发版后浏览器用新 index.html 配旧版缓存 JS。"""

    async def get_response(self, path: str, scope) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code in (200, 304):
            response.headers.setdefault("Cache-Control", "no-cache")
        return response


@app.get("/")
def index():
    return FileResponse(_WEB_DIR / "index.html", headers={"Cache-Control": "no-cache"})


app.mount("/", _RevalidatingStaticFiles(directory=_WEB_DIR), name="web")
