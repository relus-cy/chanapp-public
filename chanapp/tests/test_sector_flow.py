"""板块盘中实时资金流向模块与 /api/sector-flow 单元测试（离线 mock，不访问外网）。"""
from __future__ import annotations

import tempfile
import unittest
from datetime import datetime
from unittest import mock
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

from chanapp.api import main as api_main
from chanapp.engine import data as engine_data
from chanapp.engine import sector_flow as sf

_TZ = ZoneInfo("Asia/Shanghai")


def _em_clist_payload(po: int, ts: int = 1797831600):
    if po == 1:
        rows = [
            {"f12": "BK1207", "f14": "计算机", "f3": 4.88, "f62": 92.7e8, "f66": 74.5e8,
             "f72": 18.2e8, "f78": -47.8e8, "f84": -42.1e8, "f184": 7.63, "f124": ts},
            {"f12": "BK1201", "f14": "电子", "f3": 2.41, "f62": 21.25e8, "f66": 15.0e8,
             "f72": 6.25e8, "f78": -9.0e8, "f84": -12.25e8, "f184": 3.12, "f124": ts},
        ]
    else:
        rows = [
            {"f12": "BK0438", "f14": "食品饮料", "f3": -1.42, "f62": -15.71e8, "f66": -10.0e8,
             "f72": -5.71e8, "f78": 6.5e8, "f84": 9.21e8, "f184": -4.2, "f124": ts},
            {"f12": "BK0475", "f14": "银行Ⅱ", "f3": -0.88, "f62": -7.34e8, "f66": -5.0e8,
             "f72": -2.34e8, "f78": 3.1e8, "f84": 4.24e8, "f184": -2.1, "f124": ts},
        ]
    return {"data": {"total": 495, "diff": rows}}


def _em_ulist_payload(ts: int = 1797831600):
    return {
        "data": {
            "diff": [
                {"f12": "BK1408", "f14": "机器人", "f3": 1.15, "f62": 5.07e8, "f66": 3.2e8,
                 "f72": 1.87e8, "f78": -2.0e8, "f84": -3.07e8, "f184": 1.5, "f124": ts},
            ]
        }
    }


def _em_fflow_payload(secid: str, day: str = "2026-12-21"):
    val_map = {"90.BK1207": 92.7, "90.BK1201": 21.25, "90.BK0438": -15.71, "90.BK0475": -7.34, "90.BK1408": 5.07}
    v = val_map.get(secid, 1.0)
    return {
        "data": {
            "code": secid.split(".", 1)[1],
            "klines": [
                f"{day} 09:31,{v * 0.2e8:.1f},0,0,0,0",
                f"{day} 09:35,{v * 0.5e8:.1f},0,0,0,0",
                f"{day} 10:30,{v * 0.8e8:.1f},0,0,0,0",
                f"{day} 13:40,{v * 1.0e8:.1f},0,0,0,0",
            ],
        }
    }


def _sina_payload(net_scale: float = 1.0):
    return [
        {
            "cate_type": "0", "category": "new_dzxx", "name": "电子信息",
            "avg_price": "12.29", "avg_changeratio": "0.0258", "turnover": "310.1",
            "inamount": str(648e8 * net_scale), "outamount": str(457e8 * net_scale),
            "netamount": str(191e8 * net_scale), "ratioamount": "0.1667",
            "ts_symbol": "sz300229", "ts_name": "拓尔思", "ts_changeratio": "0.20",
        },
        {
            "cate_type": "0", "category": "new_njhy", "name": "酿酒行业",
            "avg_price": "45.10", "avg_changeratio": "-0.0112", "turnover": "88.5",
            "inamount": str(120e8), "outamount": str(124e8),
            "netamount": str(-4e8 * net_scale), "ratioamount": "-0.021",
            "ts_symbol": "sh600519", "ts_name": "贵州茅台", "ts_changeratio": "-0.008",
        },
    ]


class SectorFlowEngineTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self._orig_cache = engine_data.CACHE_DIR
        engine_data.CACHE_DIR = self._tmp.name
        sf._reset_state()

    def tearDown(self):
        sf._reset_state()
        engine_data.CACHE_DIR = self._orig_cache
        self._tmp.cleanup()

    def test_eastmoney_snapshot_pinned_backfill_and_disk_reload(self):
        calls = {"clist": 0, "ulist": 0, "fflow": 0}

        def fake_em(url, params):
            if "clist" in url:
                calls["clist"] += 1
                return _em_clist_payload(int(params["po"]))
            if "ulist" in url:
                calls["ulist"] += 1
                return _em_ulist_payload()
            if "fflow" in url:
                calls["fflow"] += 1
                return _em_fflow_payload(params["secid"])
            raise AssertionError(f"unexpected url: {url}")

        with mock.patch.object(sf, "_em_get_json", side_effect=fake_em):
            first = sf.get_sector_flow(
                source="eastmoney", category="industry", top_n=8,
                pinned=["BK1408"], allow_bg_backfill=False,
            )
            # TTL 内二次读取不应重发快照请求
            second = sf.get_sector_flow(
                source="eastmoney", category="industry", top_n=8,
                pinned=["BK1408"], allow_bg_backfill=False,
            )

        self.assertEqual(first["source"], "eastmoney")
        self.assertEqual(first["category"], "industry")
        self.assertTrue(first["available"])
        self.assertTrue(first["supports_backfill"])
        self.assertFalse(first["degraded"])
        self.assertEqual(calls["clist"], 2)
        self.assertEqual(calls["ulist"], 1)
        # 首次同步最多补 EM_SYNC_BACKFILL_LIMIT=4 个，第二次补第 5 个
        self.assertEqual(calls["fflow"], 5)
        self.assertEqual(len(first["top_inflow"]), 3)
        self.assertEqual(first["top_inflow"][0]["code"], "BK1207")
        self.assertEqual(first["top_outflow"][0]["code"], "BK0438")
        self.assertIn("BK1408", second["series"])
        self.assertGreaterEqual(len(second["series"]["BK1207"]["points"]), 4)

        # 清空内存后模拟服务重启：磁盘持久化应恢复既有曲线，上游故障时可优雅降级
        sf._reset_state()
        with mock.patch.object(sf, "_em_get_json", side_effect=RuntimeError("conn reset")):
            degraded = sf.get_sector_flow(
                source="eastmoney", category="industry", top_n=8,
                pinned=["BK1408"], allow_bg_backfill=False,
            )
        self.assertTrue(degraded["stale"])
        self.assertTrue(degraded["degraded"])
        self.assertIn("BK1207", degraded["series"])

    def test_sina_progressive_sampling_and_daily_rollover(self):
        t1 = datetime(2026, 12, 21, 9, 35, 10, tzinfo=_TZ)
        t2 = datetime(2026, 12, 21, 9, 40, 10, tzinfo=_TZ)
        t3 = datetime(2026, 12, 22, 9, 35, 0, tzinfo=_TZ)

        with mock.patch.object(sf, "_sina_get_json", return_value=_sina_payload(1.0)), \
             mock.patch.object(sf, "_now_shanghai", return_value=t1):
            p1 = sf.get_sector_flow(source="sina", category="industry", top_n=8)
        self.assertEqual(p1["source"], "sina")
        self.assertFalse(p1["supports_backfill"])
        self.assertEqual(p1["sample_count"], 1)
        self.assertEqual(p1["series"]["new_dzxx"]["points"], [[5, 191.0]])

        # 下一时点采样应在同一交易日曲线上追加新点
        sf._last_fetch_ts.clear()
        with mock.patch.object(sf, "_sina_get_json", return_value=_sina_payload(1.2)), \
             mock.patch.object(sf, "_now_shanghai", return_value=t2):
            p2 = sf.get_sector_flow(source="sina", category="industry", top_n=8)
        self.assertEqual(p2["sample_count"], 2)
        self.assertEqual(p2["series"]["new_dzxx"]["points"], [[5, 191.0], [10, 229.2]])
        self.assertEqual(p2["top_inflow"][0]["leader_name"], "拓尔思")

        # 次日开盘自动滚日清空旧日采样
        sf._last_fetch_ts.clear()
        with mock.patch.object(sf, "_sina_get_json", return_value=_sina_payload(0.5)), \
             mock.patch.object(sf, "_now_shanghai", return_value=t3):
            p3 = sf.get_sector_flow(source="sina", category="industry", top_n=8)
        self.assertEqual(p3["trade_date"], "2026-12-22")
        self.assertEqual(p3["sample_count"], 1)
        self.assertEqual(p3["series"]["new_dzxx"]["points"], [[5, 95.5]])

    def test_sina_concept_fetches_both_inflow_and_outflow(self):
        seen_asc = []

        def fake_sina(url, params):
            seen_asc.append(params["asc"])
            return _sina_payload(1.0)

        with mock.patch.object(sf, "_sina_get_json", side_effect=fake_sina):
            res = sf.get_sector_flow(source="sina", category="concept", top_n=8)
        self.assertEqual(seen_asc, [0, 1])
        self.assertEqual(res["category"], "concept")

    def test_eastmoney_industry_dedupe_l1_and_concept_filter(self):
        # 1) 行业去重 + 清理 Ⅱ/Ⅲ 后缀：IT服务Ⅱ/Ⅲ 同值合并为「IT服务」，银行Ⅱ清理为「银行」
        raw_ind = {
            "BK1238": {"code": "BK1238", "name": "IT服务Ⅱ", "pct": 4.51, "net": 29.98},
            "BK1444": {"code": "BK1444", "name": "IT服务Ⅲ", "pct": 4.51, "net": 29.98},
            "BK0475": {"code": "BK0475", "name": "银行Ⅱ", "pct": -0.69, "net": -10.28},
            "BK1575": {"code": "BK1575", "name": "白酒Ⅲ", "pct": -0.02, "net": -4.70},
        }
        cleaned = sf._prepare_display_sectors("eastmoney", "industry", raw_ind, [])
        self.assertEqual(len(cleaned), 3, "同值 IT服务Ⅱ/Ⅲ 应合并为一条")
        self.assertIn("BK1238", cleaned)
        self.assertNotIn("BK1444", cleaned)
        self.assertEqual(cleaned["BK1238"]["name"], "IT服务")
        self.assertEqual(cleaned["BK0475"]["name"], "银行")
        self.assertEqual(cleaned["BK1575"]["name"], "白酒")

        # 2) 一级行业固定 31 个大类直接走单次批量 ulist（不触碰 clist）
        seen_urls = []

        def fake_l1(url, params):
            seen_urls.append(url)
            if "ulist" in url:
                return {"data": {"diff": [
                    {"f12": "BK1207", "f14": "计算机", "f3": 5.0, "f62": 90e8, "f124": 1797831600},
                    {"f12": "BK0475", "f14": "银行Ⅱ", "f3": -0.7, "f62": -10e8, "f124": 1797831600},
                ]}}
            return _em_fflow_payload(params["secid"])

        with mock.patch.object(sf, "_em_get_json", side_effect=fake_l1):
            l1 = sf.get_sector_flow(source="eastmoney", category="industry_l1", top_n=5, allow_bg_backfill=False)
        self.assertFalse(any("clist" in u for u in seen_urls), "一级行业应直接走 ulist，不调用 clist")
        self.assertEqual(len(sf._EM_L1_CODES), 31)
        self.assertEqual(l1["top_outflow"][0]["name"], "银行")

        # 3) 概念板块自动过滤融资融券/深股通/昨日涨停等非题材大池子
        raw_con = {
            "BK0596": {"code": "BK0596", "name": "融资融券", "pct": 1.8, "net": 180.0},
            "BK0804": {"code": "BK0804", "name": "深股通", "pct": 1.9, "net": 160.0},
            "BK0815": {"code": "BK0815", "name": "昨日涨停", "pct": 3.0, "net": 40.0},
            "BK0800": {"code": "BK0800", "name": "人工智能", "pct": 4.2, "net": 65.0},
        }
        filtered = sf._prepare_display_sectors("eastmoney", "concept", raw_con, [])
        self.assertEqual(list(filtered.keys()), ["BK0800"])

    def test_sector_stocks_eastmoney_and_sina_and_fallback(self):
        # 1) 东财正常返回净流入前 3 与净流出前 3
        def fake_em_stocks(url, params):
            if int(params["po"]) == 1:
                return {"data": {"diff": [
                    {"f12": "000066", "f13": 0, "f14": "中国长城", "f2": 13.77, "f3": 9.98, "f62": 20.7e8, "f184": 46.0},
                    {"f12": "600588", "f13": 1, "f14": "用友网络", "f2": 12.10, "f3": 5.2, "f62": 6.4e8, "f184": 18.0},
                ]}}
            return {"data": {"diff": [
                {"f12": "002230", "f13": 0, "f14": "科大讯飞", "f2": 48.20, "f3": -1.2, "f62": -4.5e8, "f184": -8.0},
            ]}}

        with mock.patch.object(sf, "_em_get_json", side_effect=fake_em_stocks):
            em_st = sf.get_sector_stocks(source="eastmoney", category="industry", code="BK1207", limit=3)
        self.assertFalse(em_st["degraded"])
        self.assertEqual(em_st["top_inflow"][0]["code"], "sz000066")
        self.assertTrue(em_st["top_inflow"][0]["can_kline"])
        self.assertEqual(em_st["top_inflow"][1]["code"], "sh600588")
        self.assertEqual(em_st["top_outflow"][0]["code"], "sz002230")

        # 2) 东财 clist 失败时优雅降级返回领涨股提示
        sf._reset_state()
        sf._store[("eastmoney", "industry")] = {
            "trade_date": "2026-12-21", "update_time": "", "minute_idx": 10,
            "sectors": {"BK1207": {"code": "BK1207", "name": "计算机", "net": 90.0, "leader_code": "sz002368", "leader_name": "太极股份", "leader_pct": 10.0}},
            "series": {}, "backfilled": set(), "sample_slots": [],
        }
        with mock.patch.object(sf, "_em_get_json", side_effect=RuntimeError("curl 56")):
            em_deg = sf.get_sector_stocks(source="eastmoney", category="industry", code="BK1207", limit=3)
        self.assertTrue(em_deg["degraded"])
        self.assertEqual(em_deg["fallback_leader"]["code"], "sz002368")

        # 3) 新浪返回净流入前 3 与净流出前 3
        def fake_sina_stocks(url, params):
            if params["asc"] == 0:
                return [{"symbol": "sz000066", "name": "中国长城", "trade": "13.77", "changeratio": "0.0998", "netamount": "2070000000", "ratioamount": "0.46"}]
            return [{"symbol": "sz002384", "name": "东山精密", "trade": "78.21", "changeratio": "-0.0027", "netamount": "-497000000", "ratioamount": "-0.08"}]

        with mock.patch.object(sf, "_sina_get_json", side_effect=fake_sina_stocks):
            sn_st = sf.get_sector_stocks(source="sina", category="industry", code="new_dzxx", limit=3)
        self.assertFalse(sn_st["degraded"])
        self.assertEqual(sn_st["top_inflow"][0]["code"], "sz000066")
        self.assertEqual(sn_st["top_outflow"][0]["code"], "sz002384")

    def test_eastmoney_clist_failure_falls_back_to_ulist_batch(self):
        calls = {"clist": 0, "ulist": 0, "fflow": 0}

        def fake_em(url, params):
            if "clist" in url:
                calls["clist"] += 1
                raise RuntimeError("curl 56 conn reset")
            if "ulist" in url:
                calls["ulist"] += 1
                return {
                    "data": {
                        "diff": _em_clist_payload(1)["data"]["diff"] + _em_clist_payload(0)["data"]["diff"]
                    }
                }
            if "fflow" in url:
                calls["fflow"] += 1
                return _em_fflow_payload(params["secid"])
            raise AssertionError(f"unexpected url: {url}")

        with mock.patch.object(sf, "_em_get_json", side_effect=fake_em):
            res = sf.get_sector_flow(source="eastmoney", category="industry", top_n=8, allow_bg_backfill=False)
            # 冷却期内第二次刷新不再打 clist，直接走 ulist
            sf._last_fetch_ts.clear()
            res2 = sf.get_sector_flow(source="eastmoney", category="industry", top_n=8, allow_bg_backfill=False)

        self.assertEqual(calls["clist"], 1)
        self.assertEqual(calls["ulist"], 2)
        self.assertEqual(res["top_inflow"][0]["code"], "BK1207")
        self.assertEqual(res2["top_outflow"][0]["code"], "BK0438")
        self.assertGreaterEqual(len(res["series"]["BK1207"]["points"]), 4)

    def test_invalid_source_or_category_raises_value_error(self):
        with self.assertRaises(ValueError):
            sf.get_sector_flow(source="unknown", category="industry")
        with self.assertRaises(ValueError):
            sf.get_sector_flow(source="eastmoney", category="zjh")


class SectorFlowApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(api_main.app)

    def test_demo_mode_never_calls_upstream(self):
        with mock.patch.object(api_main.engine_data, "is_demo", return_value=True), \
             mock.patch.object(api_main.engine_sector_flow, "get_sector_flow") as fetch_mock, \
             mock.patch.object(api_main.engine_sector_flow, "get_sector_stocks") as stocks_mock:
            r = self.client.get("/api/sector-flow?source=eastmoney&category=industry")
            r2 = self.client.get("/api/sector-flow/stocks?source=eastmoney&category=industry&code=BK1207")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["mode"], "demo")
        self.assertFalse(body["available"])
        self.assertEqual(r.headers.get("cache-control"), "no-store")
        fetch_mock.assert_not_called()
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json()["mode"], "demo")
        stocks_mock.assert_not_called()

    def test_real_mode_returns_payload_and_validates_params(self):
        fake = {"mode": "real", "available": True, "source": "sina", "category": "industry", "series": {}}
        with mock.patch.object(api_main.engine_data, "is_demo", return_value=False), \
             mock.patch.object(api_main.engine_sector_flow, "get_sector_flow", return_value=fake) as m:
            r = self.client.get("/api/sector-flow?source=sina&category=industry&top=8&pinned=new_dzxx,new_njhy&force=1")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["source"], "sina")
        m.assert_called_once_with(
            source="sina", category="industry", top_n=8,
            pinned=["new_dzxx", "new_njhy"], force=True,
        )

        with mock.patch.object(api_main.engine_data, "is_demo", return_value=False):
            bad = self.client.get("/api/sector-flow?source=invalid")
        self.assertEqual(bad.status_code, 400)

        with mock.patch.object(api_main.engine_data, "is_demo", return_value=False), \
             mock.patch.object(api_main.engine_sector_flow, "get_sector_flow", side_effect=RuntimeError("upstream down")):
            err = self.client.get("/api/sector-flow?source=eastmoney")
        self.assertEqual(err.status_code, 502)


if __name__ == "__main__":
    unittest.main()
