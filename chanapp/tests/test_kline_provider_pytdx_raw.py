"""pytdx raw 冷备：13:00→11:30、占位过滤、回绕报错、不复权、个股日线不在范围（spec §5.2、§8，D11a）。

录制 fixture 驱动，不联网、不导入 pytdx。
"""
import copy
import json
import unittest
from datetime import datetime
from pathlib import Path

from chanapp.engine.kline.providers import pytdx_raw, raw

FIX = Path(__file__).resolve().parent / "fixtures" / "kline_raw" / "pytdx"


def _rows(name):
    return json.loads((FIX / name).read_text())["rows"]


class FakeTdx:
    """模拟 pytdx 分页：offset 0 为最新一页；页内按时间升序（与 pytdx 一致）。"""

    def __init__(self, rows, page=None):
        self.rows, self.page, self.calls = rows, page, []

    def __call__(self, kind, category, market, num, offset, count):
        self.calls.append((kind, category, market, num, offset, count))
        size = self.page or count
        end = len(self.rows) - offset
        if end <= 0:
            return []
        return copy.deepcopy(self.rows[max(0, end - min(size, count)):end])


class LaggyServer:
    """模拟单连接上的应答队列：慢请求按 pytdx 默认（raise_exception=False）返回 None，
    应答迟到后留在连接上，被同一连接的下一个请求读走；断开连接即丢弃。"""

    def __init__(self, data, slow=()):
        self.data, self.slow, self.served = data, set(slow), []
        self.hosts = iter(["h1", "h2", "h3", "h4"])

    def pool(self):
        pool = pytdx_raw._HostPool()
        server = self

        class Api:
            def __init__(self, host):
                self.host, self.queue = host, []

            def _bars(self, category, market, num, offset, count):
                rows = server.data[num]
                end = len(rows) - offset
                self.queue.append(copy.deepcopy(rows[max(0, end - count):end]) if end > 0 else [])
                if (num, offset) in server.slow:
                    server.slow.discard((num, offset))
                    return None
                server.served.append((self.host, num, offset))
                return self.queue.pop(0)

            get_index_bars = get_security_bars = _bars

            def disconnect(self):
                self.queue.clear()

        def ensure_conn():
            if pool._api is None:
                pool._host = next(server.hosts)
                pool._api = Api(pool._host)
        pool._ensure_conn = ensure_conn
        return pool


class PytdxRawTests(unittest.TestCase):
    NOW = datetime(2026, 9, 15, 10, 0)

    def history(self, rows, code="sz300209", start="2026-09-14 09:30", end="2026-09-14 15:00", now=None):
        q = FakeTdx(rows)
        out = pytdx_raw.PytdxRawProvider(query=q).minute_history(code, "m5", start, end, now=now or self.NOW)
        return out, q

    def test_1300_label_normalised_to_1130_and_unique(self):
        rows, _ = self.history(_rows("m5-handwritten.json"))
        labels = [r.slot_end[11:] for r in rows]
        self.assertEqual(labels, ["09:35", "11:25", "11:30", "13:05"])
        self.assertEqual(len({r.slot_end for r in rows}), len(rows))

    def test_both_1130_and_1300_on_same_day_is_error(self):
        data = _rows("m5-handwritten.json")
        extra = dict(data[2], datetime="2026-09-14 11:30")
        with self.assertRaises(raw.ProviderError):
            self.history(data[:2] + [extra] + data[2:])

    def test_placeholder_rows_dropped(self):
        rows, _ = self.history(_rows("m5-handwritten.json"))
        self.assertNotIn("2026-09-14 13:10", {r.slot_end for r in rows})
        self.assertTrue(all(r.volume >= 1 for r in rows))

    def test_volume_wraparound_raises(self):
        data = _rows("m5-handwritten.json")
        data[1]["vol"] = float(2 ** 32)
        with self.assertRaises(raw.ProviderError):
            self.history(data)

    def test_recorded_index_m5_is_raw_share_closed(self):
        rows, q = self.history(_rows("m5-sh000001-20260811.json"), code="sh000001",
                               start="2026-08-11 09:30", end="2026-08-11 15:00")
        self.assertEqual(q.calls[0][:4], ("index", 0, 1, "000001"))
        self.assertEqual(len(rows), 48)
        self.assertEqual(rows[23].slot_end, "2026-08-11 11:30")
        self.assertEqual({(r.volume_unit, r.state, r.trade_state) for r in rows}, {("share", "closed", "traded")})

    def test_stock_m5_uses_security_bars(self):
        rows, q = self.history(_rows("m5-sz300209-20260811.json"), code="sz300209",
                               start="2026-08-11 09:30", end="2026-08-11 15:00")
        self.assertEqual(q.calls[0][:4], ("stock", 0, 0, "300209"))
        self.assertEqual(len(rows), 48)

    def test_history_filters_to_requested_range(self):
        rows, _ = self.history(_rows("m5-sh000001-20260811.json"), code="sh000001",
                               start="2026-08-11 13:00", end="2026-08-11 14:00")
        self.assertEqual((rows[0].slot_end, rows[-1].slot_end), ("2026-08-11 13:05", "2026-08-11 14:00"))

    def test_history_pages_back_until_start(self):
        data = _rows("m5-sh000001-20260811.json")
        q = FakeTdx(data, page=10)
        rows = pytdx_raw.PytdxRawProvider(query=q, page=10).minute_history(
            "sh000001", "m5", "2026-08-11 09:30", "2026-08-11 15:00", now=self.NOW)
        self.assertEqual(len(rows), 48)
        self.assertEqual([c[4] for c in q.calls], [0, 10, 20, 30, 40])   # 第 5 页不足一页即见底
        q2 = FakeTdx(data, page=10)
        rows = pytdx_raw.PytdxRawProvider(query=q2, page=10).minute_history(
            "sh000001", "m5", "2026-08-11 14:00", "2026-08-11 15:00", now=self.NOW)
        self.assertEqual([c[4] for c in q2.calls], [0, 10])   # 已翻过起点即停
        self.assertEqual((len(rows), rows[0].slot_end), (13, "2026-08-11 14:00"))   # 范围两端闭区间，同麦蕊

    def test_minute_live_keeps_today_as_forming(self):
        data = _rows("m5-sh000001-20260811.json")
        q = FakeTdx(data)
        rows = pytdx_raw.PytdxRawProvider(query=q).minute_live("sh000001", "m5", now=datetime(2026, 8, 11, 15, 5))
        self.assertEqual(len(rows), 48)
        self.assertEqual({r.state for r in rows}, {"forming"})
        none = pytdx_raw.PytdxRawProvider(query=FakeTdx(data)).minute_live(
            "sh000001", "m5", now=datetime(2026, 8, 12, 9, 40))
        self.assertEqual(none, [])

    def test_index_day_is_lot_with_previous_close(self):
        q = FakeTdx(_rows("day-sh000001-202609.json"))
        rows = pytdx_raw.PytdxRawProvider(query=q).day_history("sh000001", "2026-09-02", "2026-09-11")
        self.assertEqual(q.calls[0][:4], ("index", 9, 1, "000001"))
        self.assertEqual(rows[0].trade_date, "2026-09-02")
        self.assertIsNotNone(rows[0].pc)
        for prev, cur in zip(rows, rows[1:]):
            self.assertEqual(cur.pc, prev.close)
        self.assertEqual({(r.volume_unit, r.currency, r.sf, r.provenance) for r in rows},
                         {("lot", "CNY", 0, "final")})

    def test_stock_day_is_out_of_scope(self):
        q = FakeTdx(_rows("day-sh000001-202609.json"))
        with self.assertRaises(raw.ProviderUnsupported):
            pytdx_raw.PytdxRawProvider(query=q).day_history("sz300209", "2026-09-01", "2026-09-11")
        self.assertEqual(q.calls, [])

    def test_only_m5_minutes(self):
        with self.assertRaises(raw.ProviderUnsupported):
            self.history_freq("m30")

    def history_freq(self, freq):
        return pytdx_raw.PytdxRawProvider(query=FakeTdx([])).minute_history(
            "sh000001", freq, "2026-08-11 09:30", "2026-08-11 15:00", now=self.NOW)

    def test_host_breaker_opens_after_three_failures(self):
        state = pytdx_raw._HostState()
        for _ in range(pytdx_raw.HOST_MAX_FAILURES):
            self.assertTrue(state.allow())
            state.record_failure()
        self.assertFalse(state.allow())
        state.cool_until = 0
        self.assertTrue(state.allow())

    def test_unsorted_page_sorted_and_day_placeholder_filtered(self):
        # 迁自旧 test_kline_providers：输出按时间升序；日线盘前占位（denormal vol）同样过滤
        data = _rows("day-sh000001-202609.json")
        placeholder = dict(data[-1], datetime="2026-09-14 15:00", vol=5.877471754111438e-39)
        q = FakeTdx(list(reversed(data)) + [placeholder])
        rows = pytdx_raw.PytdxRawProvider(query=q).day_history("sh000001", "2026-09-01", "2026-09-30")
        self.assertEqual([r.trade_date for r in rows], sorted(r.trade_date for r in rows))
        self.assertNotIn("2026-09-14", {r.trade_date for r in rows})
        rows, _ = self.history(list(reversed(_rows("m5-handwritten.json"))))
        self.assertEqual([r.slot_end[11:] for r in rows], ["09:35", "11:25", "11:30", "13:05"])

    def test_injected_query_connection_failure_is_connection_error(self):
        def down(*args):
            raise TimeoutError("timed out")
        with self.assertRaises(raw.ProviderConnectionError):
            pytdx_raw.PytdxRawProvider(query=down).day_history("sh000001", "2026-09-01", "2026-09-11")

    def test_host_pool_all_hosts_unreachable_is_connection_error(self):
        pool = pytdx_raw._HostPool()

        def refuse():
            raise ConnectionRefusedError("refused")
        pool._ensure_conn = refuse
        with self.assertRaises(raw.ProviderConnectionError):
            pool.query("index", 9, 1, "000001", 0, 10)

    def test_host_pool_empty_data_everywhere_is_not_connection_error(self):
        pool = pytdx_raw._HostPool()

        class Api:
            def get_index_bars(self, *args):
                return []
        pool._ensure_conn = lambda: setattr(pool, "_api", Api())
        with self.assertRaises(raw.ProviderError) as cm:
            pool.query("index", 9, 1, "000001", 0, 10)
        self.assertNotIsInstance(cm.exception, raw.ProviderConnectionError)

    def test_host_pool_reports_wrapped_original_exception(self):
        # 2026-10-24 保活：主站回桩应答（K 线 body 只有 2 字节），pytdx 解析越界后包成
        # TdxFunctionCallError("calling function error")，原因只在 original_exception 里，旧日志看不到
        import struct
        pool = pytdx_raw._HostPool()

        class TdxFunctionCallError(Exception):
            pass

        class Api:
            def get_security_bars(self, *args):
                err = TdxFunctionCallError("calling function error")
                try:
                    struct.unpack("<HH", b"")
                except struct.error as e:
                    err.original_exception = e
                raise err
        pool._ensure_conn = lambda: setattr(pool, "_api", Api())
        with self.assertLogs(pytdx_raw.log, "WARNING") as logs, \
                self.assertRaises(raw.ProviderConnectionError) as cm:
            pool.query("stock", 1, 1, "600036", 0, 800)
        cause = "calling function error <- struct.error: unpack requires a buffer of 4 bytes"
        self.assertIn(cause, str(cm.exception))
        self.assertEqual(len(logs.output), pytdx_raw.FAILOVER_ATTEMPTS)
        self.assertTrue(all(cause in line for line in logs.output), logs.output)

    def test_late_page_is_never_read_as_another_codes_page(self):
        # 回放 09-26 串包链：翻页超时时 pytdx 默认返回 None、迟到的响应留在连接上；
        # 旧实现把 None 当作见底（截断 A）并沿用连接，下一只 B 读走 A 的迟到页。
        a = _rows("m5-sh000001-20260811.json")
        b = _rows("m5-sz300209-20260811.json")
        server = LaggyServer({"000001": a, "300209": b}, slow={("000001", 10)})
        provider = pytdx_raw.PytdxRawProvider(query=server.pool().query, page=10)
        with self.assertRaises(raw.ProviderConnectionError):
            provider.minute_history("sh000001", "m5", "2026-08-11 09:30", "2026-08-11 15:00", now=self.NOW)
        rows = provider.minute_history("sz300209", "m5", "2026-08-11 09:30", "2026-08-11 15:00", now=self.NOW)
        expected = sorted((r["datetime"], r["close"]) for r in b)
        self.assertEqual([(r.slot_end, r.close) for r in rows], [(d[:16], c) for d, c in expected])

    def test_failed_continuation_page_does_not_fail_over_mid_fetch(self):
        # 不同主站的最新一根可能不同，按偏移翻页跨站拼接会错位或断档：翻页中途失败整批放弃
        a = _rows("m5-sh000001-20260811.json")
        server = LaggyServer({"000001": a}, slow={("000001", 10)})
        pool = server.pool()
        with self.assertRaises(raw.ProviderConnectionError):
            pytdx_raw.PytdxRawProvider(query=pool.query, page=10).minute_history(
                "sh000001", "m5", "2026-08-11 09:30", "2026-08-11 15:00", now=self.NOW)
        self.assertEqual([h for h, _, _ in server.served], ["h1"])

    def test_market_num_rejects_hk(self):
        with self.assertRaises(raw.ProviderError):
            pytdx_raw._market_num("hk00700")

    def test_latest_trading_day_for_host_freshness_gate(self):
        f = pytdx_raw._latest_trading_day
        self.assertEqual(f(datetime(2026, 9, 14, 9, 29)), "2026-09-11")   # 周一开盘前 → 上周五
        self.assertEqual(f(datetime(2026, 9, 14, 9, 30)), "2026-09-14")
        self.assertEqual(f(datetime(2026, 9, 13, 12, 0)), "2026-09-11")   # 周日 → 周五

    def test_category_mapping(self):
        self.assertEqual(pytdx_raw.CATEGORY, {"m5": 0, "m15": 1, "m30": 2, "m60": 3, "day": 9})
        self.assertEqual(pytdx_raw._market_num("sh000001"), (1, "000001"))
        self.assertEqual(pytdx_raw._market_num("sz300209"), (0, "300209"))


if __name__ == "__main__":
    unittest.main()


class FundDayTests(unittest.TestCase):
    """场内基金（ETF/LOF）日线：pytdx 原始价 + 除权除息记录推参考前收（录制 2026-12-01 实录）。
    失败方式：拆分日 pc 仍等于前收（前复权把拆分当成 -67% 暴跌）；分红日 pc 未扣现金；
    半分位按浮点截断（1.945/2 落成 0.972）；除权记录取不到时照样交出 pc=前收 的行；仍走指数接口。"""

    def day(self, name, code, start, end, xdxr=None):
        data = json.loads((FIX / name).read_text())
        q = FakeTdx(data["rows"])
        calls = []

        def fake_xdxr(market, num):
            calls.append((market, num))
            if xdxr is not None:
                raise xdxr
            return copy.deepcopy(data["xdxr"])

        rows = pytdx_raw.PytdxRawProvider(query=q, xdxr=fake_xdxr).day_history(code, start, end)
        return rows, q, calls

    def test_split_day_reference_close_is_previous_close_divided_by_ratio(self):
        rows, q, calls = self.day("day-sh588710-split.json", "sh588710", "2026-08-11", "2026-08-21")
        self.assertEqual(q.calls[0][:4], ("fund", 9, 1, "588710"))
        self.assertEqual(calls, [(1, "588710")])
        by_day = {r.trade_date: r for r in rows}
        self.assertEqual((by_day["2026-08-14"].close, by_day["2026-08-17"].pc), (3.16, 1.053))
        self.assertEqual(by_day["2026-08-14"].pc, 3.13)               # 普通交易日：参考前收即前一日收盘
        self.assertEqual(by_day["2026-08-18"].pc, 1.114)
        self.assertEqual({(r.volume_unit, r.currency, r.sf, r.provenance) for r in rows},
                         {("lot", "CNY", 0, "final")})

    def test_two_splits_round_half_up_to_tick(self):
        rows, _, _ = self.day("day-sz159516-splits.json", "sz159516", "2026-03-24", "2026-07-17")
        by_day = {r.trade_date: r for r in rows}
        self.assertEqual(by_day["2026-03-30"].pc, 0.83)               # 1.66 / 2
        self.assertEqual(by_day["2026-07-10"].pc, 0.973)              # 1.945 / 2 = 0.9725，四舍五入到 0.001

    def test_cash_dividend_day_reference_close_deducts_per_share_cash(self):
        rows, _, _ = self.day("day-sh510300-dividend.json", "sh510300", "2026-01-13", "2026-01-23")
        by_day = {r.trade_date: r for r in rows}
        self.assertEqual(by_day["2026-01-19"].pc, 4.736)              # 4.859 − 1.23 / 10
        self.assertEqual(by_day["2026-01-20"].pc, 4.738)

    def test_xdxr_failure_fails_the_batch(self):
        with self.assertRaises(raw.ProviderConnectionError):
            self.day("day-sh588710-split.json", "sh588710", "2026-08-11", "2026-08-21",
                     xdxr=raw.ProviderConnectionError("down"))


class LargeVolumeTests(unittest.TestCase):
    """低价高成交的场内基金，一根 m15 的真实成交量可以超过 2**32 股（2026-12-01 生产首开 sz159516 时，
    9 月窗口翻页带到 07-31 09:45 那根，整批被当作回绕拒收，窗口取数失败、触发退避，当天参考前收也没确认）。
    回绕的判据是量与额对不上：成交额 ÷ 成交量 必须落在当根价位内。"""

    NOW = datetime(2026, 12, 1, 16, 0)

    def test_genuine_volume_above_2_pow_32_is_kept(self):
        q = FakeTdx(_rows("m15-sz159516-20260731.json"))
        rows = pytdx_raw.PytdxRawProvider(query=q).minute_history(
            "sz159516", "m15", "2026-07-31 09:30", "2026-07-31 15:00", now=self.NOW)
        self.assertEqual(len(rows), 16)
        first = rows[0]
        self.assertEqual((first.slot_end, first.volume, first.volume_unit), ("2026-07-31 09:45", 4524236800.0, "share"))
