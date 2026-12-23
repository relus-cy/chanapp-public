"""东方财富 push2his raw provider 单测（录制 fixture 驱动，不联网）。"""
import json
import unittest
from datetime import datetime
from pathlib import Path

from chanapp.engine.kline.providers import eastmoney_raw, raw

FIX = Path(__file__).resolve().parent / "fixtures" / "kline_raw" / "eastmoney"


def _fixture(name):
    return json.loads((FIX / name).read_text())


class FakeFetch:
    def __init__(self, response):
        self.response, self.calls = response, []

    def __call__(self, url, params, timeout):
        self.calls.append((url, params, timeout))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class EastmoneyRawTests(unittest.TestCase):
    def test_minute_history_maps_closed_rows_and_filters_range_and_cutoff(self):
        fetch = FakeFetch((200, _fixture("m15-588710.json")))
        p = eastmoney_raw.EastmoneyRawProvider(fetch=fetch)
        rows = p.minute_history("sh588710", "m15", "2026-12-22 09:30", "2026-12-22 15:00",
                                now=datetime(2026, 12, 22, 14, 50))
        _, params, _ = fetch.calls[0]
        self.assertEqual((params["secid"], params["klt"], params["fqt"]), ("1.588710", "15", "0"))
        self.assertEqual([r.slot_end for r in rows], ["2026-12-22 14:30", "2026-12-22 14:45"])
        self.assertEqual({(r.state, r.volume_unit, r.trade_state) for r in rows},
                         {("closed", "lot", "traded")})
        self.assertAlmostEqual(rows[0].open, 0.797)
        self.assertAlmostEqual(rows[0].close, 0.794)
        self.assertAlmostEqual(rows[0].high, 0.798)
        self.assertAlmostEqual(rows[0].low, 0.794)

    def test_minute_live_keeps_only_today_as_forming(self):
        payload = _fixture("m15-588710.json")
        payload["data"]["klines"] = list(payload["data"]["klines"]) + [
            "2026-12-23 09:45,0.780,0.785,0.788,0.779,100000,7850000.000",
            "2026-12-23 14:15,0.785,0.791,0.792,0.784,50000,3950000.000",
        ]
        fetch = FakeFetch((200, payload))
        p = eastmoney_raw.EastmoneyRawProvider(fetch=fetch)
        rows = p.minute_live("sh588710", "m15", now=datetime(2026, 12, 23, 14, 5))
        self.assertEqual([r.slot_end for r in rows], ["2026-12-23 09:45", "2026-12-23 14:15"])
        self.assertEqual({r.state for r in rows}, {"forming"})

    def test_sz_secid_and_off_grid_and_zero_volume_handling(self):
        payload = {
            "rc": 0,
            "data": {
                "code": "159516",
                "klines": [
                    "2026-12-23 09:30,1.0,1.0,1.0,1.0,10,1000",   # 网格外（09:30 非 m15 末端标签）
                    "2026-12-23 09:45,1.0,1.0,1.0,1.0,0,0",       # 零成交标 no_trade
                ],
            },
        }
        fetch = FakeFetch((200, payload))
        rows = eastmoney_raw.EastmoneyRawProvider(fetch=fetch).minute_live(
            "sz159516", "m15", now=datetime(2026, 12, 23, 9, 40))
        self.assertEqual(fetch.calls[0][1]["secid"], "0.159516")
        self.assertEqual([(r.slot_end, r.trade_state) for r in rows], [("2026-12-23 09:45", "no_trade")])

    def test_unsupported_operations_and_codes(self):
        p = eastmoney_raw.EastmoneyRawProvider(fetch=FakeFetch((200, {})))
        with self.assertRaises(raw.ProviderUnsupported):
            p.day_history("sh588710", "2026-12-01", "2026-12-23")
        with self.assertRaises(raw.ProviderUnsupported):
            p.minute_live("hk00700", "m15", now=datetime(2026, 12, 23, 10, 0))
        with self.assertRaises(raw.ProviderUnsupported):
            p.minute_live("sh588710", "m30", now=datetime(2026, 12, 23, 10, 0))

    def test_error_classification(self):
        with self.assertRaises(raw.ProviderConnectionError):
            eastmoney_raw.EastmoneyRawProvider(fetch=FakeFetch(TimeoutError("timeout"))).minute_live(
                "sh588710", "m15", now=datetime(2026, 12, 23, 10, 0))
        with self.assertRaises(raw.ProviderServerError):
            eastmoney_raw.EastmoneyRawProvider(fetch=FakeFetch((502, "bad gateway"))).minute_live(
                "sh588710", "m15", now=datetime(2026, 12, 23, 10, 0))
        with self.assertRaises(raw.ProviderError) as cm:
            eastmoney_raw.EastmoneyRawProvider(fetch=FakeFetch((404, "not found"))).minute_live(
                "sh588710", "m15", now=datetime(2026, 12, 23, 10, 0))
        self.assertNotIsInstance(cm.exception, (raw.ProviderConnectionError, raw.ProviderServerError))


if __name__ == "__main__":
    unittest.main()
