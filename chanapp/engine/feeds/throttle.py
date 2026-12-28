"""显示层请求限速（display_feed、feeds/baseline_backup 与 search 共用）。

K 线 raw provider 各自管理传输，不经过本模块。
"""
from __future__ import annotations

import threading
import time

_locks: dict[object, threading.Lock] = {}
_last_ts: dict[object, float] = {}


def throttle(min_interval: float, *, channel: str | None = None) -> None:
    """按调用方指定的 channel（缺省按 min_interval）限速（线程安全）。"""
    key: object = channel if channel is not None else min_interval
    lock = _locks.setdefault(key, threading.Lock())
    with lock:
        wait = min_interval - (time.monotonic() - _last_ts.get(key, 0.0))
        if wait > 0:
            time.sleep(wait)
        _last_ts[key] = time.monotonic()
