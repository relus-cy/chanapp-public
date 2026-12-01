"""场内基金（ETF/LOF）端到端：经 /api/chart 首开一只拆分过份额的 ETF。

采集器与 pytdx provider 都是真实实现，只把 pytdx 的网络查询换成按代码生成的假行情（拆分前价 3.0、
2026-08-17 起 1:3 扩股后价 1.0），麦蕊换成记录请求的假源。实现前列出的失败方式：
- ETF 被当个股，K 线请求发到麦蕊个股端点（实测回 503），图表无数据；
- 拆分日没有参考前收，前复权链断在拆分日，拆分前只剩不复权价（图上 -67% 断崖）；
- 不复权视图把拆分前价也缩放了；
- 分钟周期同样断崖，或分钟事实没有由 pytdx 取。
"""
import json
import tempfile
import unittest
from datetime import date, timedelta
from pathlib import Path

from fastapi.testclient import TestClient

from chanapp.engine import data as engine_data
from chanapp.engine.kline import collector, facts, sessions
from chanapp.engine.kline.providers.pytdx_raw import CATEGORY, PytdxRawProvider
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


class GeneratedTdx:
    """按 pytdx 分页语义（offset 0 为最新一页，页内升序）给出整段日线与 m15；每槽 1 手、日线 16 手。"""

    def __init__(self, last="2026-09-25"):
        self.calls, self.last = [], last

    def _rows(self, category):
        price = lambda d: 3.0 if d < SPLIT else 1.0
        if category == CATEGORY["day"]:
            return [{"open": price(d), "high": price(d), "low": price(d), "close": price(d), "vol": 16.0,
                     "amount": price(d) * 1600, "datetime": f"{d} 15:00"}
                    for d in _weekdays("2024-01-01", self.last)]
        return [{"open": price(d), "high": price(d), "low": price(d), "close": price(d), "vol": 100.0,
                 "amount": price(d) * 100, "datetime": f"{d} {t}"}
                for d in _weekdays("2026-01-01", self.last) for t in sessions.slots("CN", "m15")]

    def __call__(self, kind, category, market, num, offset, count):
        self.calls.append((kind, category, market, num, offset, count))
        rows = self._rows(category)
        end = len(rows) - offset
        return rows[max(0, end - count):end] if end > 0 else []


def split_xdxr(market, num):
    return [{"year": 2026, "month": 8, "day": 17, "category": 11, "name": "扩缩股", "fenhong": None,
             "peigujia": None, "songzhuangu": None, "peigu": None, "suogu": 3.0}]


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
        self.mairui, self.tdx = Recording(), GeneratedTdx()
        worker = collector.Collector(self.dir, providers={"mairui": self.mairui,
                                                          "pytdx": PytdxRawProvider(query=self.tdx, xdxr=split_xdxr)},
                                     clock=self.clock, watchlist_fn=lambda: [A])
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

    def test_first_open_of_split_etf_is_continuous_and_fetched_from_pytdx(self):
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
        self.assertEqual({(c[0], c[1]) for c in self.tdx.calls},
                         {("fund", CATEGORY["day"]), ("fund", CATEGORY["m15"])})
        conn = facts.open_facts(self.dir / facts.DB_NAME)
        self.addCleanup(conn.close)
        split_row = [r for r in facts.read_day_rows(conn, ETF) if r["trade_date"] == SPLIT][0]
        self.assertEqual((split_row["pc"], split_row["close"], split_row["source"]), (1.0, 1.0, "pytdx"))


if __name__ == "__main__":
    unittest.main()
