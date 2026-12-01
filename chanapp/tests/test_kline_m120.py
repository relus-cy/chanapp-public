"""120 分周期：会话槽位、分钟事实读时合成（A 股 m15、港股 m30 / 供应商前复权缓存）、分页与形成中的桶。

决策：沿用 sessions._grid 的会话内分桶，每个会话重新起桶，尾部短桶保留；不新增取数项，不改采集窗口。
"""
import tempfile
import unittest
from unittest import mock
from datetime import datetime
from pathlib import Path

from chanapp.engine import data
from chanapp.engine.kline import bindings, calendar, config, facts, hk_vendor_qfq as vq, periods, sessions, views
from chanapp.engine.kline.rows import CalendarRow, FetchItem, RawDayRow, RawMinuteRow, new_batch_id

CN, HK = "sh600926", "hk00700"
CN_DAYS = ["2026-09-23", "2026-09-24", "2026-09-25", "2026-09-28"]
CN_NOW = datetime(2026, 9, 28, 10, 0)
HK_DAYS = ["2026-09-21", "2026-09-22", "2026-09-23", "2026-09-24", "2026-09-25"]
HK_NOW = datetime(2026, 9, 28, 10, 20)
TODAY = "2026-09-28"


class SessionSlotTests(unittest.TestCase):
    def test_m120_slots_restart_each_session_and_keep_short_tail(self):
        self.assertEqual(sessions.slots("CN", "m120"), ("11:30", "15:00"))
        self.assertEqual(sessions.slots("HK", "m120"), ("11:30", "12:00", "15:00", "16:00"))

    def test_bucket_end_of_m120(self):
        self.assertEqual(sessions.bucket_end("CN", "m120", "09:45"), "11:30")
        self.assertEqual(sessions.bucket_end("CN", "m120", "13:15"), "15:00")
        self.assertEqual(sessions.bucket_end("HK", "m120", "11:30"), "11:30")
        self.assertEqual(sessions.bucket_end("HK", "m120", "11:45"), "12:00")
        self.assertEqual(sessions.bucket_end("HK", "m120", "15:30"), "16:00")
        self.assertIsNone(sessions.bucket_end("CN", "m120", "12:30"))

    def test_window_minute_freq_stays_m60(self):
        self.assertEqual(config.WINDOW_MINUTE_FREQ, "m60")


class WindowTests(unittest.TestCase):
    def test_m120_does_not_widen_the_collection_window(self):
        # 不新增取数项、不改采集窗口：补窗口与手动重拉对 m120 都按 WINDOW_MINUTE_FREQ（m60）请求；m15、m60 原样
        worker = mock.Mock()
        worker.ensure_window.return_value = True
        with mock.patch.object(data, "_collector", return_value=worker), \
                mock.patch.object(data.collector, "is_enabled", return_value=True):
            data._ensure(CN, ["m120", "m60", "m15", "day"], required=True)
            data.refetch_window(CN, "m120")
        self.assertEqual([c.args[1] for c in worker.ensure_window.call_args_list], ["m60", "m60", "m15", "day"])
        worker.refetch_window.assert_called_once_with(CN, "m60")


def cn_minute(slot, o, h, l, c, vol, state="closed"):
    return RawMinuteRow(CN, slot[:10], slot, o, h, l, c, vol, "lot", 1.0, state, "traded", "b")


def cn_day(date, close):
    return RawDayRow(CN, date, close, close, close, close, 100.0, "lot", 1.0, "CNY", close, 0, "final", "b")


class AggregationTests(unittest.TestCase):
    def test_m15_facts_aggregate_into_two_cn_buckets(self):
        rows = [{"slot_end": f"2026-09-25 {t}", "trade_date": "2026-09-25", "open": 1.0, "high": 2.0, "low": 0.5,
                 "close": 1.5, "volume": 1, "volume_unit": "share", "amount": None, "state": "closed",
                 "trade_state": "traded"} for t in ("09:45", "11:30", "13:15", "15:00")]
        bars = periods.aggregate_minutes(rows, market="CN", fact_freq="m15", target_freq="m120")
        self.assertEqual([(b["dt"], b["slots"]) for b in bars],
                         [("2026-09-25 11:30", 2), ("2026-09-25 15:00", 2)])

    def test_m30_facts_cannot_make_m15_but_make_m120(self):
        with self.assertRaises(periods.UnsupportedPeriod):
            periods.aggregate_minutes([], market="HK", fact_freq="m30", target_freq="m15")
        self.assertEqual(periods.aggregate_minutes([], market="HK", fact_freq="m30", target_freq="m120"), [])


class CnViewTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.conn = facts.open_facts(Path(tmp.name) / facts.DB_NAME)
        self.addCleanup(self.conn.close)
        self.fact = bindings.binding("CN", "stock", FetchItem.MINUTE_HISTORY).minute_fact_freq
        kw = dict(market="CN", kind="stock", binding_gen=1)
        with facts.write_txn(self.conn):
            calendar.store_rows(self.conn, [CalendarRow("CN", d, True) for d in CN_DAYS], source="t")
        facts.commit_day_rows(self.conn, [cn_day("2026-09-23", 99.0), cn_day("2026-09-24", 99.5),
                                          cn_day("2026-09-25", 100.0)],
                              item="day_history", source="mairui", today=TODAY, **kw)
        slots = sessions.slots("CN", "m15")
        history = [cn_minute(f"2026-09-25 {t}", 100 + i, 102 + i, 99 + i, 101 + i, 10 * (i + 1))
                   for i, t in enumerate(slots)]
        facts.commit_minute_rows(self.conn, history, item="minute_history", fact_freq=self.fact,
                                 source="mairui", today=TODAY, **kw)
        live = [cn_minute("2026-09-28 09:45", 120, 122, 119, 121, 10),
                cn_minute("2026-09-28 10:00", 121, 125, 120, 124, 5, state="forming")]
        facts.commit_minute_rows(self.conn, live, item="minute_live", fact_freq=self.fact,
                                 source="mairui", today=TODAY, **kw)

    def read(self, **kw):
        return views.read_view(self.conn, CN, "m120", adjust="raw", now=CN_NOW, **kw)

    def test_closed_day_is_two_literal_bars_and_today_bar_is_forming(self):
        bars = self.read().bars
        got = [(b["dt"], b["open"], b["high"], b["low"], b["close"], b["volume"], b["forming"]) for b in bars]
        self.assertEqual(got, [
            ("2026-09-25 11:30", 100, 109, 99, 108, 36000.0, False),
            ("2026-09-25 15:00", 108, 117, 107, 116, 100000.0, False),
            ("2026-09-28 11:30", 120, 125, 119, 124, 1500.0, True)])

    def test_pagination_before_returns_only_earlier_buckets(self):
        page = self.read(before="2026-09-25 15:00")
        self.assertEqual([b["dt"] for b in page.bars], ["2026-09-25 11:30"])
        self.assertFalse(page.has_more)
        limited = self.read(limit=1)
        self.assertEqual([b["dt"] for b in limited.bars], ["2026-09-28 11:30"])
        self.assertTrue(limited.has_more)
        older = self.read(limit=1, before="2026-09-28 11:30")
        self.assertEqual([b["dt"] for b in older.bars], ["2026-09-25 15:00"])
        self.assertTrue(older.has_more)

    def test_status_matches_m60(self):
        m120 = self.read()
        m60 = views.read_view(self.conn, CN, "m60", adjust="raw", now=CN_NOW)
        self.assertEqual((m120.stale, m120.degraded, m120.source, m120.volume_unit),
                         (m60.stale, m60.degraded, m60.source, m60.volume_unit))
        self.assertEqual(m120.bars[-1]["forming"], m60.bars[-1]["forming"])

    def test_resonance_bundle_is_unaffected(self):
        bundle = views.read_bundle(self.conn, CN, ["day", "m60", "m120"], adjust="raw", now=CN_NOW)
        self.assertEqual(set(bundle), {"day", "m60", "m120"})


def vbar(slot, i):
    return {"trade_date": slot[:10], "slot_end": slot, "open": 50 + i, "high": 52 + i, "low": 49 + i,
            "close": 51 + i, "volume": 100.0 * (i + 1), "amount": None, "volume_unit": "share"}


class HkViewTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.conn = facts.open_facts(Path(tmp.name) / facts.DB_NAME)
        self.addCleanup(self.conn.close)
        kw = dict(market="HK", kind="stock", binding_gen=1)
        facts.commit_day_rows(self.conn, [RawDayRow(HK, d, 50.0, 51.0, 49.0, 50.0, 1000, "share", None, "HKD",
                                                    50.0, 0, "final", new_batch_id()) for d in HK_DAYS],
                              item="day_history", source="longbridge", today=TODAY, **kw)
        with facts.write_txn(self.conn):
            for d in HK_DAYS:
                self.conn.execute("INSERT OR REPLACE INTO calendar(market, date, is_open, sessions, source,"
                                  " fetched_at) VALUES ('HK', ?, 1, '[]', 'test', ?)", (d, facts.now_iso()))
        vq.publish(self.conn, HK, "day", [{"trade_date": d, "open": 50.0, "high": 51.0, "low": 49.0, "close": 50.0,
                                           "volume": 1000.0, "amount": None, "volume_unit": "share"}
                                          for d in HK_DAYS], closed_through=HK_DAYS[-1])
        vq.publish(self.conn, HK, "m30", [vbar(f"2026-09-25 {t}", i)
                                          for i, t in enumerate(sessions.slots("HK", "m30"))],
                   closed_through=HK_DAYS[-1])
        live = [RawMinuteRow(HK, TODAY, f"{TODAY} 10:00", 70, 72, 69, 71, 100, "share", None, "closed", "traded", "b"),
                RawMinuteRow(HK, TODAY, f"{TODAY} 10:30", 71, 75, 70, 74, 50, "share", None, "forming", "traded", "b")]
        facts.commit_minute_rows(self.conn, live, item="minute_live", fact_freq="m30", source="longbridge",
                                 today=TODAY, **kw)

    def test_vendor_qfq_m30_cache_makes_four_buckets_and_a_forming_tail(self):
        view = views.read_view(self.conn, HK, "m120", adjust="qfq", now=HK_NOW)
        got = [(b["dt"], b["open"], b["high"], b["low"], b["close"], b["volume"], b["forming"]) for b in view.bars]
        self.assertEqual(got, [
            ("2026-09-25 11:30", 50, 55, 49, 54, 1000.0, False),
            ("2026-09-25 12:00", 54, 56, 53, 55, 500.0, False),
            ("2026-09-25 15:00", 55, 60, 54, 59, 3000.0, False),
            ("2026-09-25 16:00", 59, 62, 58, 61, 2100.0, False),
            ("2026-09-28 11:30", 70, 75, 69, 74, 150.0, True)])
        self.assertEqual(view.adjust_label, "前复权（供应商口径）")

    def test_vendor_pagination_before(self):
        page = views.read_view(self.conn, HK, "m120", adjust="qfq", before="2026-09-25 15:00", now=HK_NOW)
        self.assertEqual([b["dt"] for b in page.bars], ["2026-09-25 11:30", "2026-09-25 12:00"])
        one = views.read_view(self.conn, HK, "m120", adjust="qfq", before="2026-09-28 11:30", limit=1, now=HK_NOW)
        self.assertEqual([b["dt"] for b in one.bars], ["2026-09-25 16:00"])
        self.assertTrue(one.has_more)

    def test_hk_raw_path_gives_the_same_buckets(self):
        view = views.read_view(self.conn, HK, "m120", adjust="raw", now=HK_NOW)
        self.assertEqual([b["dt"] for b in view.bars], ["2026-09-28 11:30"])
        self.assertTrue(view.bars[-1]["forming"])


if __name__ == "__main__":
    unittest.main()
