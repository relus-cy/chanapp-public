"""麦蕊 provider：路径、参数、行映射、范围校验、危险入口、脱敏（spec §5.1、§5.2）。"""
import json
import unittest
from datetime import datetime
from pathlib import Path

from chanapp.engine.kline.providers import mairui, raw

FIX = Path(__file__).resolve().parent / "fixtures" / "kline_raw" / "mairui"
ERR = Path(__file__).resolve().parent / "fixtures" / "kline_errors"   # 不进契约哈希
LICENCE = "SECRET-LICENCE-123"


def fixture(name):
    rec = json.loads((FIX / name).read_text())
    return rec["status"], rec["body"]


def error_fixture(name):
    rec = json.loads((ERR / name).read_text())
    return rec["status"], rec["body"]


class Transport:
    def __init__(self, response):
        self.response, self.calls = response, []

    def __call__(self, path, params, timeout):
        self.calls.append((path, params))
        if isinstance(self.response, Exception):
            raise self.response
        return self.response


class MairuiTests(unittest.TestCase):
    def provider(self, response):
        t = Transport(response)
        return mairui.MairuiProvider(transport=t, licence=LICENCE), t

    def test_day_history_maps_raw_rows(self):
        p, t = self.provider(fixture("day-300209-2024q4.json"))
        rows = p.day_history("sz300209", "2024-10-01", "2025-01-31")
        self.assertEqual(t.calls[0], ("/hsstock/history/300209.SZ/d/n/{L}",
                                      {"st": "20241001", "et": "20250131"}))
        self.assertEqual({r.volume_unit for r in rows}, {"lot"})
        self.assertTrue(all(isinstance(r.sf, int) and r.provenance == "final" for r in rows))

    def test_index_uses_index_endpoint(self):
        p, t = self.provider(fixture("idx-day-000001-2024q4.json"))
        p.day_history("sh000001", "2024-09-01", "2025-01-31")
        self.assertEqual(t.calls[0][0], "/hsindex/history/000001.SH/d/{L}")

    def test_minute_history_iso_params_and_closed_state(self):
        p, t = self.provider(fixture("m5-600036-20240927.json"))
        rows = p.minute_history("sh600036", "m5", "2024-09-27 09:30", "2024-09-27 15:00",
                                now=datetime(2026, 9, 28, 10))
        self.assertEqual(t.calls[0][1], {"st": "2024-09-27 09:30:00", "et": "2024-09-27 15:00:00"})
        self.assertEqual(len(rows), 48)
        self.assertEqual({r.state for r in rows}, {"closed"})
        self.assertEqual(rows[23].slot_end, "2024-09-27 11:30")

    def test_minute_rows_drop_vendor_pc(self):
        p, _ = self.provider(fixture("m5-600036-20240927.json"))
        row = p.minute_history("sh600036", "m5", "2024-09-27 09:30", "2024-09-27 15:00",
                               now=datetime(2026, 9, 28, 10))[0]
        self.assertFalse(hasattr(row, "pc"))

    def test_out_of_range_rows_raise(self):
        p, _ = self.provider(fixture("day-300209-2024q4.json"))
        with self.assertRaises(raw.ProviderRangeError):
            p.day_history("sz300209", "2024-12-01", "2024-12-10")

    def test_server_error_for_new_listing(self):
        p, _ = self.provider(fixture("m5-688806-500.json"))
        with self.assertRaises(raw.ProviderServerError):
            p.minute_history("sh688806", "m5", "2026-08-01 09:30", "2026-08-31 15:00",
                             now=datetime(2026, 9, 28, 10))

    def test_minute_live_drops_rows_not_today(self):
        p, t = self.provider(fixture("latest-600036-lt2.json"))
        rows = p.minute_live("sh600036", "m5", now=datetime(2026, 9, 28, 9, 58))
        self.assertEqual(t.calls[0][1], {"lt": 2})
        # 09:40 已过去仍记 forming：盘中值只能由定稿的 history 行转为 closed
        self.assertEqual([(r.slot_end, r.state) for r in rows], [("2026-09-28 09:40", "forming")])

    def test_minute_live_empty_is_not_error(self):
        p, _ = self.provider((200, []))
        self.assertEqual(p.minute_live("sh600036", "m5", now=datetime(2026, 10, 1, 10)), [])

    def test_index_minute_live_uses_index_latest_and_drops_prior_day(self):
        # 09-28 V1 录制（P3 指数路径）：指数 latest 与个股同样推进；首行是上一交易日的停牌占位（sf=1），按当日过滤
        p, t = self.provider(fixture("latest-idx-000001-lt2.json"))
        rows = p.minute_live("sh000001", "m5", now=datetime(2026, 9, 28, 9, 31))
        self.assertEqual(t.calls[0], ("/hsindex/latest/000001.SH/5/{L}", {"lt": 2}))
        self.assertEqual([(r.slot_end, r.state, r.trade_state, r.close) for r in rows],
                         [("2026-09-28 09:35", "forming", "traded", 3878.41)])

    def test_fund_preopen_ref_reads_fund_realtime_endpoint(self):
        # 场内基金不在个股端点（/hsstock/real/time 对 ETF 回 404/503），参考前收取基金实时的 yc（2026-12-01 录制）
        p, t = self.provider(fixture("fd-real-588710.json"))
        row = p.preopen_ref("sh588710", "2026-12-01")
        self.assertEqual(t.calls[0], ("/fd/real/time/588710/{L}", {}))
        self.assertEqual((row.code, row.trade_date, row.provenance, row.pc, row.close), ("sh588710", "2026-12-01", "preopen", 0.85, None))

    def test_preopen_ref_only_when_dated_today(self):
        p, _ = self.provider(fixture("real-600036.json"))
        self.assertIsNone(p.preopen_ref("sh600036", "2026-09-28"))
        row = p.preopen_ref("sh600036", "2026-09-24")
        self.assertEqual((row.provenance, row.pc, row.close), ("preopen", 40.6, None))

    def test_opening_auction_accepts_settled_stock_and_fund(self):
        payload = {"t": "2026-12-23 09:25:02", "o": 34.88, "h": 34.88, "l": 34.88, "p": 34.88,
                   "yc": 35.33, "cje": 4897500.0, "v": 1404}
        p, t = self.provider((200, payload))
        row = p.opening_auction("sh688432", "2026-12-23", "m15")
        self.assertEqual(t.calls[0], ("/hsstock/real/time/688432/{L}", {}))
        self.assertEqual((row.slot_end, row.open, row.close, row.volume, row.volume_unit, row.amount,
                          row.state, row.trade_state),
                         ("2026-12-23 09:45", 34.88, 34.88, 1404.0, "lot", 4897500.0, "forming", "traded"))
        row_m5 = p.opening_auction("sh688432", "2026-12-23", "m5")
        self.assertEqual(row_m5.slot_end, "2026-12-23 09:35")
        pf, tf = self.provider(fixture("fd-real-588710.json"))
        row_f = pf.opening_auction("sh588710", "2026-12-01", "m15")
        self.assertEqual(tf.calls[0], ("/fd/real/time/588710/{L}", {}))
        self.assertEqual((row_f.slot_end, row_f.close, row_f.state), ("2026-12-01 09:45", 0.806, "forming"))

    def test_opening_auction_rejects_early_wrong_day_zero_or_index(self):
        for body in (
            {"t": "2026-12-23 09:24:59", "p": 34.88, "o": 34.88, "v": 100},
            {"t": "2026-12-22 09:25:02", "p": 34.88, "o": 34.88, "v": 100},
            {"t": "2026-12-23 09:25:02", "p": 0, "o": 0, "v": 0},
        ):
            p, _ = self.provider((200, body))
            self.assertIsNone(p.opening_auction("sh688432", "2026-12-23", "m15"))
        p, t = self.provider((200, {"t": "2026-12-23 09:25:02", "p": 3800.0, "v": 100}))
        self.assertIsNone(p.opening_auction("sh000001", "2026-12-23", "m15"))
        self.assertEqual(t.calls, [])

    def test_instrument_list_date(self):
        p, t = self.provider(fixture("instr-600036.json"))
        row = p.instrument("sh600036")
        self.assertEqual(t.calls[0][0], "/hsstock/instrument/600036.SH/{L}")
        self.assertEqual(row.list_date, "2002-04-09")   # 录制值 od 为 ISO 形式

    def test_calendar_marks_weekdays_closed_when_absent(self):
        p, _ = self.provider(fixture("cal-2026.json"))
        rows = {r.date: r.is_open for r in p.calendar(2026)}
        self.assertTrue(rows["2026-01-05"])
        self.assertFalse(rows["2026-01-01"])

    def test_truncated_or_empty_calendar_leaves_absent_weekdays_unknown(self):
        # 计划 A 决定 5：年表不完整时缺席工作日视为未知，不能写成休市而停掉这些日子的采集
        status, body = fixture("cal-2026.json")
        p, _ = self.provider((status, [d for d in body if d < "20260701"]))
        rows = {r.date: r.is_open for r in p.calendar(2026)}
        self.assertTrue(rows["2026-01-05"])
        self.assertNotIn("2026-01-01", rows)
        self.assertNotIn("2026-09-28", rows)
        p, _ = self.provider((status, []))
        self.assertEqual(p.calendar(2026), [])

    def test_errors_are_redacted(self):
        p, _ = self.provider(ConnectionError(f"GET https://x/{LICENCE} failed"))
        with self.assertRaises(raw.ProviderError) as ctx:
            p.day_history("sh600036", "2026-09-01", "2026-09-02")
        self.assertNotIn(LICENCE, str(ctx.exception))
        self.assertIsNone(ctx.exception.__cause__)
        self.assertTrue(ctx.exception.__suppress_context__)

    def test_transport_failure_is_connection_class_but_http_4xx_is_not(self):
        # 连接类失败冷却整个源；4xx 是标的级（如代码不存在），只退避该标的
        p, _ = self.provider(ConnectionError("timeout"))
        with self.assertRaises(raw.ProviderConnectionError):
            p.day_history("sh600036", "2026-09-01", "2026-09-02")
        p, _ = self.provider((404, {"msg": "no such code"}))
        with self.assertRaises(raw.ProviderError) as ctx:
            p.day_history("sh600036", "2026-09-01", "2026-09-02")
        self.assertNotIsInstance(ctx.exception, raw.ProviderConnectionError)

    def test_missing_licence_is_non_self_healing(self):
        # 证书没配：整个源不可用、不会自愈，与证书无效同类处理（不进连接类冷却循环）
        p = mairui.MairuiProvider(licence="")
        with self.assertRaises(raw.ProviderAuthError) as ctx:
            p.day_history("sh600036", "2026-09-01", "2026-09-02")
        self.assertEqual((ctx.exception.vendor_code, ctx.exception.vendor_message),
                         ("未设置", "MAIRUI_LICENCE 未设置"))

    def test_vendor_error_codes_are_non_self_healing_and_echoed(self):
        # 以供应商错误码为准：429 正文 "101:…"、404 JSON code；原话原样带出（证书回显已脱敏）
        for name, code, message in (
                ("mairui-429-quota.json", "101", "Licence证书当日请求已超限"),
                ("mairui-404-licence.json", "404", "Licence证书不存在")):
            p, _ = self.provider(error_fixture(name))
            with self.assertRaises(raw.ProviderAuthError, msg=name) as ctx:
                p.minute_live("sz300209", "m15", now=datetime(2026, 9, 28, 12, 33))
            self.assertEqual((ctx.exception.vendor_code, ctx.exception.vendor_message), (code, message))
            self.assertNotIn(LICENCE, str(ctx.exception))

    def test_failures_without_vendor_code_stay_ordinary(self):
        # 正文为空的 404（路径或代码不存在）与 5xx 没有供应商错误码：照旧是标的级/服务端失败
        p, _ = self.provider(error_fixture("mairui-404-empty.json"))
        with self.assertRaises(raw.ProviderError) as ctx:
            p.day_history("sh600036", "2026-09-01", "2026-09-02")
        self.assertNotIsInstance(ctx.exception, (raw.ProviderAuthError, raw.ProviderConnectionError))
        p, _ = self.provider((500, {"code": 500, "message": "busy"}))
        with self.assertRaises(raw.ProviderServerError):
            p.day_history("sh600036", "2026-09-01", "2026-09-02")

    def test_every_public_fetch_requests_only_unadjusted_endpoints(self):
        # 原生 f/fr 复权在 300209 重整上错误：任何公开取数方法实际请求的路径都不得带复权段
        p, t = self.provider((200, {}))
        now = datetime(2026, 9, 28, 10)
        for code in ("sz300209", "sh000001"):
            p.day_history(code, "2026-09-01", "2026-09-02")
            for freq in ("m15", "m5"):
                p.minute_history(code, freq, "2026-09-01 09:30", "2026-09-01 15:00", now=now)
                p.minute_live(code, freq, now=now)
        p.preopen_ref("sh600036", "2026-09-28")
        p.calendar(2026)
        p.instruments()
        p.instrument("sh600036")
        paths = [path for path, _ in t.calls]
        self.assertEqual([path for path in paths if {"f", "fr"} & set(path.split("/"))], [])
        self.assertEqual(paths, [
            "/hsstock/history/300209.SZ/d/n/{L}",
            "/hsstock/history/300209.SZ/15/n/{L}",
            "/hsstock/latest/300209.SZ/15/n/{L}",
            "/hsstock/history/300209.SZ/5/n/{L}",
            "/hsstock/latest/300209.SZ/5/n/{L}",
            "/hsindex/history/000001.SH/d/{L}",
            "/hsindex/history/000001.SH/15/{L}",
            "/hsindex/latest/000001.SH/15/{L}",
            "/hsindex/history/000001.SH/5/{L}",
            "/hsindex/latest/000001.SH/5/{L}",
            "/hsstock/real/time/600036/{L}",
            "/tcalendar/list/2026/{L}",
            "/hslt/list/{L}",
            "/hsstock/instrument/600036.SH/{L}",
        ])
