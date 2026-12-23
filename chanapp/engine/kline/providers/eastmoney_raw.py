"""东方财富 push2his raw provider：A 股场内基金（ETF/LOF）分钟历史与盘中分钟（HTTP，无 SDK）。

- 只走 push2his.eastmoney.com/api/qt/stock/kline/get（不复权 fqt=0），不经过易受限流的 push2.eastmoney.com；
- 分钟时间标签原生为会话末端标签（09:45..11:30、13:15..15:00），与 sessions.slots 网格一致；
- 成交量原生单位为手（volume_unit="lot"），amount 为人民币元；
- 历史接口深度约 31 个交易日（约 500 根 m15），按请求区间 start..end 过滤返回，不因上游窗口较短报错；
- 仅服务分钟取数项（m5/m15），day_history 抛 ProviderUnsupported。
"""
from __future__ import annotations

import json
import math
import urllib.error
import urllib.parse
import urllib.request

from chanapp.engine.kline import sessions
from chanapp.engine.kline.providers.raw import (ProviderConnectionError, ProviderError,
                                                ProviderServerError, ProviderUnsupported)
from chanapp.engine.kline.rows import RawMinuteRow, market_of, new_batch_id

CONTRACT_VERSION = "eastmoney-raw-1"
_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
_HEADERS = {
    "Accept": "*/*",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
}
_KLT = {"m5": "5", "m15": "15"}
_TIMEOUT_S = 12


def _secid(code: str) -> str:
    """sh588710 → 1.588710，sz159516 → 0.159516。"""
    if code.startswith("sh"):
        return f"1.{code[2:]}"
    if code.startswith("sz"):
        return f"0.{code[2:]}"
    raise ProviderUnsupported(f"eastmoney 分钟源不支持该代码: {code}")


def _default_fetch(url: str, params: dict, timeout: float) -> tuple[int, object]:
    qs = urllib.parse.urlencode(params)
    req = urllib.request.Request(f"{url}?{qs}", headers=_HEADERS)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            status = getattr(resp, "status", 200)
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")[:300]
        return exc.code, body
    try:
        return status, json.loads(raw)
    except ValueError:
        return status, raw[:300]


def _parse_float(value: str) -> float | None:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


class EastmoneyRawProvider:
    name = "eastmoney"
    CONTRACT_VERSION = CONTRACT_VERSION

    def __init__(self, fetch=None):
        self._fetch = fetch or _default_fetch

    def _get_klines(self, code: str, fact_freq: str, *, beg: str, end: str, lmt: int) -> list[str]:
        if market_of(code) != "CN":
            raise ProviderUnsupported(f"eastmoney 分钟源只服务 A 股：{code}")
        klt = _KLT.get(fact_freq)
        if not klt:
            raise ProviderUnsupported(f"eastmoney 分钟源不支持周期 {fact_freq}")
        params = {
            "secid": _secid(code),
            "fields1": "f1,f2,f3",
            "fields2": "f51,f52,f53,f54,f55,f56,f57",
            "klt": klt,
            "fqt": "0",
            "beg": beg,
            "end": end,
            "lmt": str(lmt),
        }
        try:
            status, body = self._fetch(_KLINE_URL, params, _TIMEOUT_S)
        except ProviderError:
            raise
        except Exception as exc:  # noqa: BLE001 — 网络与超时统一归为连接类失败
            raise ProviderConnectionError(f"eastmoney push2his: {type(exc).__name__}: {exc}") from exc
        if status >= 500:
            raise ProviderServerError(f"eastmoney push2his HTTP {status}")
        if status != 200 or not isinstance(body, dict):
            raise ProviderError(f"eastmoney push2his HTTP {status}: {str(body)[:200]}")
        data = body.get("data")
        if data is None:
            return []
        klines = data.get("klines")
        if not isinstance(klines, list):
            return []
        return klines

    @staticmethod
    def _parse_rows(code: str, fact_freq: str, klines: list[str], *, closed: bool) -> list[RawMinuteRow]:
        grid = set(sessions.slots("CN", fact_freq))
        batch = new_batch_id()
        state = "closed" if closed else "forming"
        by_slot: dict[str, RawMinuteRow] = {}
        for line in klines:
            if not isinstance(line, str):
                continue
            parts = line.split(",")
            if len(parts) < 7:
                continue
            slot = parts[0].strip()[:16]
            if len(slot) != 16 or slot[11:] not in grid:
                continue
            o = _parse_float(parts[1])
            c = _parse_float(parts[2])
            h = _parse_float(parts[3])
            l = _parse_float(parts[4])
            v = _parse_float(parts[5])
            a = _parse_float(parts[6])
            if None in (o, h, l, c, v):
                continue
            trade_state = "traded" if v > 0 else "no_trade"
            by_slot[slot] = RawMinuteRow(
                code=code,
                trade_date=slot[:10],
                slot_end=slot,
                open=o,
                high=h,
                low=l,
                close=c,
                volume=v,
                volume_unit="lot",
                amount=a,
                state=state,
                trade_state=trade_state,
                batch_id=batch,
            )
        return [by_slot[k] for k in sorted(by_slot)]

    def day_history(self, code, start, end) -> list:
        raise ProviderUnsupported(f"eastmoney raw provider 不提供日线：{code}")

    def minute_history(self, code, fact_freq, start, end, *, now) -> list:
        beg = start[:10].replace("-", "")
        end_d = end[:10].replace("-", "")
        klines = self._get_klines(code, fact_freq, beg=beg, end=end_d, lmt=10000)
        cutoff = now.strftime("%Y-%m-%d %H:%M")
        rows = self._parse_rows(code, fact_freq, klines, closed=True)
        return [r for r in rows if start <= r.slot_end <= end and r.slot_end <= cutoff]

    def minute_live(self, code, fact_freq, *, now) -> list:
        today = now.date().isoformat()
        klines = self._get_klines(code, fact_freq, beg="0", end="20500101", lmt=32)
        rows = self._parse_rows(code, fact_freq, klines, closed=False)
        return [r for r in rows if r.trade_date == today]
