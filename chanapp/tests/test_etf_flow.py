"""核心宽基 ETF（汇金池）盘中脉冲与盘后官方份额净申赎模块单测（离线 mock，不访问外网）。"""
from __future__ import annotations

import io
import json
from pathlib import Path
import tempfile
import time
import unittest
import zipfile
from unittest import mock

from fastapi.testclient import TestClient

from chanapp.api import main as api_main
from chanapp.engine import data as engine_data
from chanapp.engine import etf_flow as ef


def _build_mock_szse_xlsx(rows: list[tuple[str, str, str, str]]) -> bytes:
    """构造与深交所 scsj_fund_jjgm 一致的最小 inlineStr xlsx 字节流。"""
    buf = io.BytesIO()
    xml_rows = [
        '<row r="1">'
        '<c r="A1" t="inlineStr"><is><t>日期</t></is></c>'
        '<c r="B1" t="inlineStr"><is><t>基金代码</t></is></c>'
        '<c r="C1" t="inlineStr"><is><t>基金简称</t></is></c>'
        '<c r="D1" t="inlineStr"><is><t>基金规模(份)</t></is></c>'
        '</row>'
    ]
    for idx, (dt, code, name, shares) in enumerate(rows, start=2):
        xml_rows.append(
            f'<row r="{idx}">'
            f'<c r="A{idx}" t="inlineStr"><is><t>{dt}</t></is></c>'
            f'<c r="B{idx}" t="inlineStr"><is><t>{code}</t></is></c>'
            f'<c r="C{idx}" t="inlineStr"><is><t>{name}</t></is></c>'
            f'<c r="D{idx}" t="inlineStr"><is><t>{shares}</t></is></c>'
            f'</row>'
        )
    sheet_xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        '<sheetData>' + "".join(xml_rows) + '</sheetData></worksheet>'
    )
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml.encode("utf-8"))
    return buf.getvalue()


class EtfFlowCoreTests(unittest.TestCase):
    def setUp(self):
        ef._reset_state()

    def tearDown(self):
        ef._reset_state()

    def test_pool_catalog_counts_match_huijin23_and_all35(self):
        h23 = [s for s in ef.ETF_SPECS if s["huijin23"]]
        all35 = list(ef.ETF_SPECS)
        self.assertEqual(len(h23), 23, "汇金基线池应精确为 23 只")
        self.assertEqual(len(all35), 35, "扩展全池应精确为 35 只")
        anchors = [s for s in ef.ETF_SPECS if s["anchor"]]
        self.assertGreaterEqual(len(anchors), 8)

    def test_parse_szse_xlsx_and_sse_json_units(self):
        raw_xlsx = _build_mock_szse_xlsx([
            ("2026-12-22", "159919", "沪深300ETF嘉实", "21,323,016,600"),
            ("2026-12-23", "159919", "沪深300ETF嘉实", "21,423,016,600"),
            ("2026-12-23", "159001", "非跟踪货币ETF", "99,999,999,999"),
        ])
        parsed_sz = ef.parse_szse_scale_xlsx(raw_xlsx)
        self.assertEqual(parsed_sz["2026-12-23"]["sz159919"], 21_423_016_600.0)
        self.assertNotIn("sz159001", parsed_sz["2026-12-23"], "非目标池代码应直接丢弃防缓存膨胀")

        sse_payload = {
            "result": [
                {"STAT_DATE": "2026-12-23", "SEC_CODE": "510300", "TOT_VOL": "6706938.77"},
                {"STAT_DATE": "2026-12-23", "SEC_CODE": "511990", "TOT_VOL": "9000000.00"},
            ]
        }
        parsed_sh = ef.parse_sse_scale_json(sse_payload)
        # 上交所 TOT_VOL 单位为万份，须转为份
        self.assertAlmostEqual(parsed_sh["sh510300"], 67_069_387_700.0, places=0)
        self.assertNotIn("sh511990", parsed_sh)

    def test_daily_series_reconciles_sync_date_and_filters_share_splits(self):
        # 构造 4 天数据：
        # 12-21 -> 12-22：sh510300 正常净申购 +5 亿份 × 4.00 元 = +20.0 亿元；sz159919 净赎回 -1 亿份 × 4.00 = -4.0 亿元（合计 +16.0 亿）
        # 12-22 -> 12-23：sh510300 发生 1:2 份额拆分（份额×2，净值÷2），应被识别为折算置 0.0，sz159919 净申购 +2 亿份 × 4.10 = +8.2 亿元
        # 12-24：仅有深市披露，沪市未披露 → sync_date 必须停在 2026-12-23，不得拿单边数据伪造全池暴跌/零值
        shares = {
            "2026-12-21": {"sh510300": 100e8, "sz159919": 50e8, "sh563360": 80e8},
            "2026-12-22": {"sh510300": 105e8, "sz159919": 49e8, "sh563360": 75e8},
            "2026-12-23": {"sh510300": 210e8, "sz159919": 51e8, "sh563360": 70e8},
            "2026-12-24": {"sz159919": 52e8},  # 仅深市单边
        }
        navs = {
            "sh510300": {"2026-12-21": 4.0, "2026-12-22": 4.0, "2026-12-23": 2.0},
            "sz159919": {"2026-12-21": 4.0, "2026-12-22": 4.0, "2026-12-23": 4.1, "2026-12-24": 4.1},
            "sh563360": {"2026-12-21": 1.0, "2026-12-22": 1.0, "2026-12-23": 1.0},
        }
        idx_closes = {
            "all": {"2026-12-21": 3550.0, "2026-12-22": 3560.0, "2026-12-23": 3578.0},
            "hs300": {"2026-12-21": 3900.0, "2026-12-22": 3910.0, "2026-12-23": 3921.0},
        }

        res23 = ef.compute_daily_view(shares, navs, idx_closes, pool="huijin23")
        self.assertEqual(res23["sync_date"], "2026-12-23")
        self.assertEqual(res23["sh_latest_date"], "2026-12-23")
        self.assertEqual(res23["sz_latest_date"], "2026-12-24")
        self.assertEqual(res23["dates"], ["2026-12-21", "2026-12-22", "2026-12-23"])
        # 首日无前值净申赎为 0，12-22 为 +20.0 - 4.0 = +16.0，12-23 拆分的 510300 记 0.0 + 159919 的 +8.2 = +8.2
        self.assertAlmostEqual(res23["net_buy"][1], 16.0, places=1)
        self.assertAlmostEqual(res23["net_buy"][2], 8.2, places=1)
        # 拆分不改变真实持仓市值：210亿份 * 2.0元 + 51亿份 * 4.1元 = 420 + 209.1 = 629.1 亿
        self.assertAlmostEqual(res23["hold_mv"][2], 629.1, places=1)

        # all35 纳入 sh563360（12-23 净赎回 -5 亿份 * 1.0 = -5.0 亿 → 8.2 - 5.0 = +3.2 亿）
        res35 = ef.compute_daily_view(shares, navs, idx_closes, pool="all35")
        self.assertAlmostEqual(res35["net_buy"][2], 3.2, places=1)

    def test_sse_em_share_fallback_skips_unrolled_yesterday_snapshot(self):
        # 东财 stock/get f84 与前一日份额完全相同 → 判定未滚动跳过，不伪造当日沪市数据
        prev_sh = {"sh510300": 67_000_000_000.0, "sh510050": 26_000_000_000.0}

        def fake_em_share(code: str):
            if code == "sh510300":
                return 67_000_000_000.0  # 陈旧未变
            if code == "sh510050":
                return 26_500_000_000.0  # 已更新 +5 亿份
            return None

        filled = ef._fill_sse_from_em_fallback(prev_sh, fetch_fn=fake_em_share)
        self.assertNotIn("sh510300", filled)
        self.assertEqual(filled.get("sh510050"), 26_500_000_000.0)

    def test_intraday_anchor_rvol_detects_etf_intervention_surge(self):
        with tempfile.TemporaryDirectory() as tmpdir, \
             mock.patch.object(engine_data, "CACHE_DIR", tmpdir):
            # 模拟 15 分钟分时：510300 在第 12-14 分钟突发 5 倍巨量脉冲
            def fake_em_ulist():
                out = {}
                for s in ef.ETF_SPECS:
                    amt = 48.0 if s["code"] == "sh510300" else 5.0
                    out[s["code"]] = {
                        "price": 4.02,
                        "pc": 4.00,
                        "pct": 0.5,
                        "snap_amt": amt,
                        "net_inflow": 6.5 if s["code"] == "sh510300" else 0.2,
                        "net_inflow_pct": 13.5,
                        "outer_ratio": 64.0 if s["code"] == "sh510300" else 50.0,
                    }
                return "2026-12-24", "2026-12-24 09:44:10", out

            def fake_em_trends(secid: str, ndays: int):
                n_slots = len(ef.SLOTS)
                hist = {"2026-12-22": [1.0] * n_slots, "2026-12-23": [1.0] * n_slots}
                p_hist = {"2026-12-22": [4.0] * n_slots, "2026-12-23": [4.0] * n_slots}
                today = [1.0] * 15
                t_price = [4.0] * 15
                if secid == "1.510300":
                    today[12], today[13], today[14] = 11.0, 12.0, 13.0
                    t_price[12], t_price[13], t_price[14] = 4.01, 4.02, 4.03
                hist["2026-12-24"] = today
                p_hist["2026-12-24"] = t_price
                return "2026-12-24", ["2026-12-22", "2026-12-23"], hist, p_hist

            with mock.patch.object(ef, "_fetch_em_etf_snapshots", side_effect=fake_em_ulist), \
                 mock.patch.object(ef, "_fetch_em_etf_trends", side_effect=fake_em_trends), \
                 mock.patch.object(ef, "_ensure_daily_async", return_value=None):
                payload = ef.get_etf_flow(pool="huijin23")

        self.assertTrue(payload["available"])
        self.assertEqual(payload["pool"], "huijin23")
        surges = payload["surges"]
        self.assertTrue(any(ev["code"] == "sh510300" and ev["kind"] == "etf" for ev in surges),
                        f"510300 巨量脉冲应生成 ETF 护盘异动事件，实际: {surges}")
        hs300_grp = next(g for g in payload["groups"] if g["id"] == "hs300")
        self.assertGreater(hs300_grp["max_rvol"], 4.0)

    def test_intraday_baseline_persists_with_ts_and_advances_via_ulist_without_push2his(self):
        with tempfile.TemporaryDirectory() as tmpdir, \
             mock.patch.object(engine_data, "CACHE_DIR", tmpdir):
            phase = {"step": 0}
            trends_calls = {"n": 0}

            def fake_em_ulist():
                out = {}
                for s in ef.ETF_SPECS:
                    amt = (16.0 if phase["step"] == 0 else 17.5) if s["code"] == "sh510300" else 5.0
                    out[s["code"]] = {
                        "price": 4.02 if phase["step"] == 0 else 4.03,
                        "pc": 4.00,
                        "pct": 0.5,
                        "snap_amt": amt,
                        "net_inflow": 2.0,
                        "net_inflow_pct": 10.0,
                        "outer_ratio": 55.0,
                    }
                ts_str = "2026-12-24 09:44:10" if phase["step"] == 0 else "2026-12-24 09:45:10"
                return "2026-12-24", ts_str, out

            def fake_em_trends(secid: str, ndays: int):
                if phase["step"] > 0:
                    raise AssertionError("稳态盘中不应再调用锚点 ETF push2his")
                trends_calls["n"] += 1
                n_slots = len(ef.SLOTS)
                hist = {"2026-12-22": [1.0] * n_slots, "2026-12-23": [1.0] * n_slots}
                p_hist = {"2026-12-22": [4.0] * n_slots, "2026-12-23": [4.0] * n_slots}
                hist["2026-12-24"] = [1.0] * 15
                p_hist["2026-12-24"] = [4.02] * 15
                return "2026-12-24", ["2026-12-22", "2026-12-23"], hist, p_hist

            base_mono = time.monotonic()
            with mock.patch.object(ef, "_fetch_em_etf_snapshots", side_effect=fake_em_ulist), \
                 mock.patch.object(ef, "_fetch_em_etf_trends", side_effect=fake_em_trends), \
                 mock.patch.object(ef, "_ensure_daily_async", return_value=None), \
                 mock.patch.object(ef.time, "monotonic", return_value=base_mono):
                first = ef.get_etf_flow(pool="huijin23")

            base_file = Path(tmpdir) / "display" / "etf_intraday_base_eastmoney.json"
            self.assertTrue(base_file.exists(), "锚点基线落盘必须含合法 ts 并成功写入磁盘")
            saved = json.loads(base_file.read_text(encoding="utf-8"))
            self.assertIn("ts", saved)
            self.assertIn("sh510300", saved["baselines"])

            phase["step"] = 1
            with mock.patch.object(ef, "_fetch_em_etf_snapshots", side_effect=fake_em_ulist), \
                 mock.patch.object(ef, "_fetch_em_etf_trends", side_effect=fake_em_trends), \
                 mock.patch.object(ef, "_ensure_daily_async", return_value=None), \
                 mock.patch.object(ef.time, "monotonic", return_value=base_mono + 70.0):
                nxt = ef.get_etf_flow(pool="huijin23")

            self.assertEqual(first["source"], "eastmoney")
            self.assertEqual(nxt["source"], "eastmoney")
            self.assertEqual(trends_calls["n"], sum(1 for s in ef.ETF_SPECS if s["anchor"]))

    def test_stale_multi_minute_gap_does_not_fabricate_fake_surge(self):
        # 回归测试：当锚点分时停留在 09:39（len=10），而快照已推进到 10:01（slot=31）且 push2his 断连时，
        # 不得补 21 个零槽并把多分钟累计差额硬塞进末根制造 dpct=0.0 的假护盘脉冲
        with tempfile.TemporaryDirectory() as tmpdir, \
             mock.patch.object(engine_data, "CACHE_DIR", tmpdir):
            st = ef._ensure_intraday_state("eastmoney")
            st["disk_loaded"] = True
            st["baseline_day"] = "2026-12-28"
            st["baselines"]["sh510300"] = [0.2] * len(ef.SLOTS)
            st["today_amts"]["sh510300"] = [0.2] * 10
            st["today_prices"]["sh510300"] = [4.0] * 10
            st["today_complete"]["sh510300"] = True

            def fake_em_ulist():
                out = {}
                for s in ef.ETF_SPECS:
                    out[s["code"]] = {
                        "price": 4.0,
                        "pc": 4.0,
                        "pct": 0.0,
                        "snap_amt": 20.0 if s["code"] == "sh510300" else 5.0,
                        "net_inflow": 0.0,
                        "net_inflow_pct": 0.0,
                        "outer_ratio": 50.0,
                    }
                return "2026-12-28", "2026-12-28 10:01:05", out

            with mock.patch.object(ef, "_fetch_em_etf_snapshots", side_effect=fake_em_ulist), \
                 mock.patch.object(ef, "_fetch_em_etf_trends", side_effect=RuntimeError("curl: (56)")), \
                 mock.patch.object(ef, "_fetch_tc_etf_fdays", side_effect=RuntimeError("tc down")), \
                 mock.patch.object(ef, "_ensure_daily_async", return_value=None):
                payload = ef.get_etf_flow(pool="huijin23")

        self.assertEqual(payload["surges"], [], "多分钟未回补缺口不得制造假护盘脉冲")

    def test_transitional_tencent_seed_restores_anchor_rvol_when_push2his_blocked(self):
        with tempfile.TemporaryDirectory() as tmpdir, \
             mock.patch.object(engine_data, "CACHE_DIR", tmpdir):
            def fake_em_ulist():
                out = {}
                for s in ef.ETF_SPECS:
                    out[s["code"]] = {
                        "price": 4.02,
                        "pc": 4.00,
                        "pct": 0.5,
                        "snap_amt": 15.0 if s["code"] == "sh510300" else 5.0,
                        "net_inflow": 2.0,
                        "net_inflow_pct": 10.0,
                        "outer_ratio": 58.0,
                    }
                return "2026-12-28", "2026-12-28 09:44:10", out

            def fake_tc_fdays(code: str):
                n_slots = len(ef.SLOTS)
                hist = {"2026-12-25": [0.5] * n_slots, "2026-12-28": [1.0] * 15}
                p_hist = {"2026-12-25": [4.0] * n_slots, "2026-12-28": [4.02] * 15}
                return "2026-12-28", ["2026-12-25"], hist, p_hist

            with mock.patch.object(ef, "_fetch_em_etf_snapshots", side_effect=fake_em_ulist), \
                 mock.patch.object(ef, "_fetch_em_etf_trends", side_effect=RuntimeError("curl: (56)")), \
                 mock.patch.object(ef, "_fetch_tc_etf_fdays", side_effect=fake_tc_fdays), \
                 mock.patch.object(ef, "_ensure_daily_async", return_value=None):
                payload = ef.get_etf_flow(pool="huijin23")

            base_file = Path(tmpdir) / "display" / "etf_intraday_base_eastmoney.json"
            self.assertTrue(base_file.exists())

        self.assertEqual(payload["source"], "eastmoney")
        self.assertIsNotNone(payload["live_summary"]["max_rvol"])
        self.assertIsNotNone(payload["live_summary"]["same_slot_ratio"])
        self.assertGreater(payload["live_summary"]["max_rvol"], 1.5)


class EtfFlowApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(api_main.app)

    def test_demo_mode_never_calls_upstream(self):
        with mock.patch.object(api_main.engine_data, "is_demo", return_value=True), \
             mock.patch.object(ef, "get_etf_flow", side_effect=AssertionError("demo 模式不得访问上游")):
            r = self.client.get("/api/etf-flow?pool=huijin23")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["mode"], "demo")
        self.assertFalse(body["available"])

    def test_invalid_pool_returns_400_and_error_returns_502(self):
        with mock.patch.object(api_main.engine_data, "is_demo", return_value=False):
            bad = self.client.get("/api/etf-flow?pool=unknown")
            self.assertEqual(bad.status_code, 400)
            with mock.patch.object(api_main.engine_etf_flow, "get_etf_flow", side_effect=RuntimeError("boom")):
                err = self.client.get("/api/etf-flow?pool=huijin23")
                self.assertEqual(err.status_code, 502)


if __name__ == "__main__":
    unittest.main()
