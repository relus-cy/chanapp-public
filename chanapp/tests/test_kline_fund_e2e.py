"""场内基金（ETF/LOF）端到端：经 /api/chart 首开一只拆分过份额的 ETF。

采集器、BaoStock 日线 provider 与东方财富分钟 provider 都是真实实现，只把网络查询换成按代码生成的假行情
（拆分前价 3.0、2026-08-17 起 1:3 扩股后价 1.0，拆分日 BaoStock 原生给出 preclose=1.0），麦蕊换成记录请求的假源。
实现前列出的失败方式：
- ETF 被当个股，K 线请求发到麦蕊个股端点（实测回 503），图表无数据；
- 拆分日没有参考前收，前复权链断在拆分日，拆分前只剩不复权价（图上 -67% 断崖）；
- 不复权视图把拆分前价也缩放了；
- 分钟周期同样断崖，或分钟事实没有由 eastmoney 取。
"""
import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from chanapp.engine import data as engine_data
from chanapp.engine.kline import collector, facts, sessions
from chanapp.engine.kline.providers.baostock_raw import BaostockRawProvider
from chanapp.engine.kline.providers.eastmoney_raw import EastmoneyRawProvider
from chanapp.tests import cache_support
from chanapp.tests.test_kline_collector import Clock, _enable_collector, _list_since
from chanapp.tests.test_kline_viewing_tracking import A, INDEX, Recording, at

ETF = "sh588710"
SPLIT = "2026-08-17"


def _weekdays(start, end):
    day, last = date.fromisoformat(start), date.fromisoformat(end)
    while day <= last:
        if day.weekday() < 5:
            yield day.isoformat()
        day += timedelta(days=1)


class GeneratedBaostock:
    """按 BaoStock query_history_k_data_plus 语义返回日线（拆分日 preclose=1.0，其余为前收盘）。"""

    FIELDS = ["date", "open", "high", "low", "close", "preclose", "volume", "amount", "tradestatus"]

    def __init__(self, last="2026-09-25"):
        self.calls, self.last = [], last

    def __call__(self, fn_name, **params):
        self.calls.append((fn_name, params))
        if fn_name != "query_history_k_data_plus":
            return [], []
        start, end = params["start_date"], params["end_date"]
        rows = []
        for d in _weekdays("2024-01-01", self.last):
            if not (start <= d <= end):
                continue
            p = 3.0 if d < SPLIT else 1.0
            pc = 1.0 if d == SPLIT else p
            rows.append([d, f"{p:.3f}", f"{p:.3f}", f"{p:.3f}", f"{p:.3f}", f"{pc:.3f}",
                         "1600", f"{p * 1600:.2f}", "1"])
        return self.FIELDS, rows


class GeneratedEastmoney:
    """按 push2his kline/get 语义返回 m15 分钟线（每槽 1 手）。"""

    def __init__(self, last="2026-09-25"):
        self.calls, self.last = [], last

    def __call__(self, url, params, timeout):
        self.calls.append((url, params))
        beg = params["beg"]
        end = params["end"]
        start_d = f"{beg[:4]}-{beg[4:6]}-{beg[6:8]}" if len(beg) == 8 else "2026-01-01"
        end_d = f"{end[:4]}-{end[4:6]}-{end[6:8]}" if len(end) == 8 else self.last
        klines = []
        for d in _weekdays("2026-01-01", self.last):
            if not (start_d <= d <= end_d):
                continue
            p = 3.0 if d < SPLIT else 1.0
            for t in sessions.slots("CN", "m15"):
                klines.append(f"{d} {t},{p:.3f},{p:.3f},{p:.3f},{p:.3f},1,{p * 100:.2f}")
        return 200, {"rc": 0, "data": {"code": params["secid"].split(".")[-1], "klines": klines}}


class FundEndToEnd(unittest.TestCase):
    def setUp(self):
        _enable_collector(self)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        cache_support.isolate_cache_dir(self, self.dir)
        cache_support.set_env(self, "ANALYSIS_CACHE_DIR", str(self.dir / "analysis"))
        watchlist = self.dir / "watchlist.json"
        watchlist.write_text(json.dumps([{"code": A, "name": "招商银行"}], ensure_ascii=False))
        cache_support.set_env(self, "WATCHLIST_PATH", str(watchlist))
        cache_support.set_env(self, "VIEW_LOG_PATH", str(self.dir / "views.sqlite"))
        _list_since(self.dir, [A, INDEX], "2010-01-04")
        self.clock = Clock(at("2026-09-26", 20).timestamp())          # 周六晚
        self.mairui = Recording()
        self.bs = GeneratedBaostock()
        self.em = GeneratedEastmoney()
        worker = collector.Collector(self.dir, providers={
            "mairui": self.mairui,
            "baostock": BaostockRawProvider(query=self.bs),
            "eastmoney": EastmoneyRawProvider(fetch=self.em),
        }, clock=self.clock, watchlist_fn=lambda: [A])
        self.addCleanup(collector._shared.clear)
        self.addCleanup(engine_data._window_attempts.clear)
        collector._shared.clear()
        collector._shared[str(self.dir.resolve())] = worker
        engine_data._window_attempts.clear()
        from chanapp.api.main import app
        self.api = TestClient(app)

    def chart(self, freq, adjust="qfq"):
        engine_data._window_attempts.clear()
        r = self.api.get(f"/api/chart?code={ETF}&freq={freq}&adjust={adjust}")
        self.assertEqual(r.status_code, 200, r.text[:300])
        return r.json()

    @staticmethod
    def closes(payload, *days):
        by_day = {}
        for bar in payload["kline"]:
            by_day.setdefault(bar["time"][:10], bar["close"])
        return tuple(by_day.get(d) for d in days)

    def test_first_open_of_split_etf_is_continuous_and_fetched_from_baostock_and_eastmoney(self):
        day = self.chart("day")
        self.assertGreaterEqual(day["meta"]["bars"], 500)
        first = day["kline"][0]["time"][:10]
        self.assertLess(first, "2025-01-01")                           # 首屏从拆分前一年多开始
        self.assertEqual(self.closes(day, first, "2026-08-14", SPLIT, "2026-09-25"), (1.0, 1.0, 1.0, 1.0))
        raw = self.chart("day", adjust="raw")
        self.assertEqual(self.closes(raw, "2026-08-14", SPLIT), (3.0, 1.0))
        m60 = self.chart("m60")
        self.assertGreater(m60["meta"]["bars"], 100)
        self.assertEqual({bar["close"] for bar in m60["kline"]}, {1.0})
        self.assertEqual([c for c in self.mairui.calls if c[1] == ETF], [])   # 麦蕊不收 ETF 的 K 线请求
        self.assertTrue(any(p["code"] == "sh.588710" for _, p in self.bs.calls))
        self.assertTrue(any(p["secid"] == "1.588710" and p["klt"] == "15" for _, p in self.em.calls))
        conn = facts.open_facts(self.dir / facts.DB_NAME)
        self.addCleanup(conn.close)
        split_row = [r for r in facts.read_day_rows(conn, ETF) if r["trade_date"] == SPLIT][0]
        self.assertEqual((split_row["pc"], split_row["close"], split_row["source"]), (1.0, 1.0, "baostock"))
        m15_rows = facts.read_minute_rows(conn, ETF, "m15", f"{SPLIT} 00:00", f"{SPLIT} 23:59")
        self.assertTrue(m15_rows)
        self.assertEqual({r["source"] for r in m15_rows}, {"eastmoney"})


if __name__ == "__main__":
    unittest.main()
