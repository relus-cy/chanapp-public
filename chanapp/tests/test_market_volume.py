"""大盘与宽基实时量能模块与 /api/market-volume 单元测试（离线 mock，不访问外网）。"""
from __future__ import annotations

import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from chanapp.api import main as api_main
from chanapp.engine import data as engine_data
from chanapp.engine import market_volume as mv


def _em_snap_payload(ts: int = 1796873400):
    rows = []
    for key, secid, _, name, _ in mv.INDEX_SPECS:
        code6 = secid.split(".", 1)[1]
        base = 3000.0 if key == "sh000001" else 1000.0
        is_main = key in ("sh000001", "sz399001")
        rows.append({
            "f2": base * 1.01,
            "f3": 1.0,
            "f5": 200_000_000 if is_main else 50_000_000,
            "f6": 500e8 if is_main else 100e8,
            "f12": code6,
            "f14": name,
            "f18": base,
            "f34": 110_000_000 if is_main else 28_000_000,
            "f35": 90_000_000 if is_main else 22_000_000,
            "f62": -12.5e8 if key == "sh000001" else (8.4e8 if key == "sz399001" else 3.2e8),
            "f66": 5.0e8 if key == "sh000001" else 2.0e8,
            "f72": -17.5e8 if key == "sh000001" else 1.2e8,
            "f78": -4.0e8,
            "f84": 16.5e8,
            "f124": ts,
            "f184": -0.25 if key == "sh000001" else (0.17 if key == "sz399001" else 0.32),
        })
    return {"data": {"diff": rows}}


def _em_fflow_payload(secid: str, day: str = "2026-12-10"):
    klines = []
    target = -12.0e8 if secid == "1.000001" else (8.0e8 if secid == "0.399001" else 3.0e8)
    for idx in range(1, 10):
        slot = mv.SLOTS[idx]
        val = target * (idx / 9.0)
        klines.append(f"{day} {slot},{val:.1f}")
    return {"data": {"klines": klines}}


def _em_trends_payload(secid: str, ndays: int):
    # 2026-12-09 完整前一日（简化构造若干分钟）+ 2026-12-10 开盘 10 分钟
    trends = []
    if ndays > 1:
        for slot in mv.SLOTS:
            trends.append(f"2026-12-09 {slot},1000.00,1000000000.00")
    for idx in range(10):
        slot = mv.SLOTS[idx]
        # 每分钟 40 亿（两市各 400 亿；宽基 8 亿 → 10 分钟 80 亿），快照 500/100 亿时会补到末根
        amt = 40e8 if secid in ("1.000001", "0.399001") else 8e8
        trends.append(f"2026-12-10 {slot},{1000 + idx:.2f},{amt:.2f}")
    return {"data": {"trends": trends}}


def _tc_qt_text():
    lines = []
    for key, _, tc_code, name, _ in mv.INDEX_SPECS:
        if not tc_code:
            continue
        fields = [""] * 50
        fields[1] = name
        fields[2] = tc_code[2:]
        fields[3] = "3650.00" if key == "sh000001" else "1050.00"
        fields[4] = "3600.00" if key == "sh000001" else "1000.00"
        fields[30] = "20261210093900"
        fields[32] = "1.39"
        fields[37] = "4200000" if key in ("sh000001", "sz399001") else "900000"  # 万元
        lines.append(f'v_{tc_code}="' + "~".join(fields) + '";')
    return "\n".join(lines)


def _tc_fdays_text(code: str):
    # 包含 13:00 午盘占位行以验证正确跳过，且为累计成交额（元）
    y_rows = []
    cum = 0.0
    for slot in mv.SLOTS:
        cum += 10e8
        y_rows.append(f"{slot.replace(':', '')} 1000.00 10000 {cum:.2f}")
        if slot == "11:30":
            y_rows.append(f"1300 1000.00 10000 {cum:.2f}")  # 重复午盘锚点
    t_rows = []
    cum_t = 0.0
    step = 40e8 if code in ("sh000001", "sz399001") else 8e8
    for idx in range(10):
        cum_t += step
        t_rows.append(f"{mv.SLOTS[idx].replace(':', '')} {1000 + idx:.2f} 10000 {cum_t:.2f}")
    return json.dumps({
        "code": 0,
        "data": {
            code: {
                "data": [
                    {"date": "20261210", "data": t_rows},
                    {"date": "20261209", "data": y_rows},
                ]
            }
        },
    })


class MarketVolumeEngineTests(unittest.TestCase):
    def setUp(self):
        self._tmpdir = tempfile.TemporaryDirectory()
        self._cache_patch = mock.patch.object(engine_data, "CACHE_DIR", self._tmpdir.name)
        self._cache_patch.start()
        mv._reset_state()

    def tearDown(self):
        mv._reset_state()
        self._cache_patch.stop()
        self._tmpdir.cleanup()

    def test_primary_eastmoney_fetches_all_8_indices_and_caches_snapshot(self):
        calls = {"ulist": 0, "trends": 0, "fflow": 0}

        def fake_em_get(url, params):
            if "ulist" in url:
                calls["ulist"] += 1
                # 2026-12-10 09:39:00 Asia/Shanghai
                return _em_snap_payload(ts=1796866740)
            if "fflow" in url:
                calls["fflow"] += 1
                return _em_fflow_payload(params["secid"])
            calls["trends"] += 1
            return _em_trends_payload(params["secid"], int(params["ndays"]))

        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get):
            first = mv.get_market_volume()
            second = mv.get_market_volume()

        self.assertEqual(first["source"], "eastmoney")
        self.assertFalse(first["degraded"])
        self.assertFalse(first["stale"])
        self.assertEqual(first["trade_date"], "2026-12-10")
        self.assertEqual(calls["ulist"], 1)
        self.assertEqual(calls["trends"], 8)
        self.assertEqual(calls["fflow"], 8)
        self.assertIs(first, second, "8 秒 TTL 内二次调用应直接命中内存快照")

        # 全部 8 个指数（含中证2000）均可用，快照额与今日分钟之和守恒，且含主力净流入、外盘比与 1m 净流入序列
        sh = first["indices"]["sh000001"]
        sz = first["indices"]["sz399001"]
        self.assertAlmostEqual(sh["net_inflow"], -12.5, places=2)
        self.assertAlmostEqual(sh["net_inflow_pct"], -0.25, places=2)
        self.assertAlmostEqual(sh["super_inflow"], 5.0, places=2)
        self.assertAlmostEqual(sh["outer_ratio"], 55.0, places=1)
        self.assertAlmostEqual(sz["net_inflow"], 8.4, places=2)
        for key, _, _, _, _ in mv.INDEX_SPECS:
            item = first["indices"][key]
            self.assertTrue(item["available"], f"{key} should be available on eastmoney")
            self.assertAlmostEqual(sum(item["ta"]), item["snap_amt"], places=1)
            self.assertEqual(len(item["ya"]), len(mv.SLOTS))
            self.assertEqual(len(item["ma"]), len(mv.SLOTS))
            self.assertEqual(len(item["tf"]), first["minute_idx"] + 1)
            self.assertAlmostEqual(item["tf"][-1], item["net_inflow"], places=2,
                                   msg="1m 净流入末端槽应与最新快照主力净流入对齐")

    def test_fflow_kline_failure_is_soft_isolated_and_keeps_eastmoney_primary(self):
        def fake_em_get(url, params):
            if "ulist" in url:
                return _em_snap_payload(ts=1796866740)
            if "fflow" in url:
                raise RuntimeError("fflow rate limited")
            return _em_trends_payload(params["secid"], int(params["ndays"]))

        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get):
            res = mv.get_market_volume()

        self.assertEqual(res["source"], "eastmoney", "fflow 单独失败不得触发切向腾讯备源")
        self.assertFalse(res["degraded"])
        self.assertAlmostEqual(res["indices"]["sh000001"]["net_inflow"], -12.5, places=2)
        self.assertIsNone(res["indices"]["sh000001"]["tf"])

    def test_fallback_to_tencent_degrades_only_csi2000_and_skips_1300(self):
        def fake_tc_get(url, *, encoding="utf-8"):
            if "qt.gtimg.cn" in url:
                return _tc_qt_text()
            code = url.split("code=")[1]
            return _tc_fdays_text(code)

        with mock.patch.object(mv, "_em_get_json", side_effect=RuntimeError("eastmoney reset")), \
             mock.patch.object(mv, "_tc_get_text", side_effect=fake_tc_get):
            res = mv.get_market_volume()

        self.assertEqual(res["source"], "tencent")
        self.assertTrue(res["degraded"])
        self.assertFalse(res["stale"])
        self.assertFalse(res["indices"]["csi932000"]["available"], "腾讯备源下中证2000应标记不可用")
        for key, _, tc_code, _, _ in mv.INDEX_SPECS:
            if tc_code:
                item = res["indices"][key]
                self.assertTrue(item["available"])
                self.assertIsNone(item["net_inflow"], "腾讯备源无指数主力资金流应置 None")
                self.assertIsNone(item["outer_ratio"], "腾讯备源无指数有效内外盘应置 None")
                self.assertIsNone(item["tf"])
                self.assertEqual(len(item["ya"]), len(mv.SLOTS), "跳过 13:00 占位后严格为 241 槽位")
                self.assertAlmostEqual(sum(item["ya"]), 2410.0, places=1)
                self.assertAlmostEqual(sum(item["ta"]), item["snap_amt"], places=1)

    def test_both_sources_fail_returns_stale_cache_when_available(self):
        def fake_em_get(url, params):
            if "ulist" in url:
                return _em_snap_payload(ts=1796866740)
            return _em_trends_payload(params["secid"], int(params["ndays"]))

        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get):
            ok = mv.get_market_volume()
            self.assertFalse(ok["stale"])

        with mock.patch.object(mv, "_em_get_json", side_effect=RuntimeError("em down")), \
             mock.patch.object(mv, "_tc_get_text", side_effect=RuntimeError("tc down")):
            stale = mv.get_market_volume(force=True)
        self.assertTrue(stale["stale"])
        self.assertTrue(stale["degraded"])
        self.assertEqual(stale["trade_date"], ok["trade_date"])

    def test_cold_start_all_fail_raises(self):
        with mock.patch.object(mv, "_em_get_json", side_effect=RuntimeError("em down")), \
             mock.patch.object(mv, "_tc_get_text", side_effect=RuntimeError("tc down")):
            with self.assertRaises(RuntimeError):
                mv.get_market_volume()

    def test_steady_state_advances_1m_from_ulist_without_calling_push2his(self):
        calls = {"ulist": 0, "trends": 0, "fflow": 0}
        # 2026-12-10 09:39:00 Asia/Shanghai
        t0_ts = 1796866740
        phase = {"step": 0}

        def fake_em_get(url, params):
            if "ulist" in url:
                calls["ulist"] += 1
                if phase["step"] == 0:
                    return _em_snap_payload(ts=t0_ts)
                # 1 分钟后 09:40:00，两市各增 45 亿，主力净流入变动
                payload = _em_snap_payload(ts=t0_ts + 60)
                for row in payload["data"]["diff"]:
                    if row["f12"] in ("000001", "399001"):
                        row["f6"] += 45e8
                        row["f62"] += 2.5e8
                    else:
                        row["f6"] += 10e8
                return payload
            if phase["step"] > 0:
                raise AssertionError(f"稳态盘中不得再调用 push2his/fflow: {url}")
            if "fflow" in url:
                calls["fflow"] += 1
                return _em_fflow_payload(params["secid"])
            calls["trends"] += 1
            return _em_trends_payload(params["secid"], int(params["ndays"]))

        base_mono = time.monotonic()
        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get), \
             mock.patch.object(mv.time, "monotonic", return_value=base_mono):
            first = mv.get_market_volume()
        self.assertEqual(first["source"], "eastmoney")
        self.assertEqual(first["minute_idx"], 9)
        self.assertEqual(calls["trends"], 8)

        # 70 秒后刷新（同时超过 8s 快照 TTL 与 60s 旧分时 TTL）：仅用 ulist 推进新槽位，零 push2his 调用
        phase["step"] = 1
        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get), \
             mock.patch.object(mv.time, "monotonic", return_value=base_mono + 70.0):
            nxt = mv.get_market_volume()
        self.assertEqual(nxt["source"], "eastmoney")
        self.assertFalse(nxt["degraded"])
        self.assertEqual(nxt["minute_idx"], 10)
        self.assertEqual(nxt["current_slot"], "09:40")
        self.assertEqual(calls["ulist"], 2)
        self.assertEqual(calls["trends"], 8)
        self.assertEqual(calls["fflow"], 8)
        sh = nxt["indices"]["sh000001"]
        self.assertAlmostEqual(sh["ta"][-1], 45.0, places=2)
        self.assertAlmostEqual(sum(sh["ta"]), sh["snap_amt"], places=1)
        self.assertEqual(len(sh["tf"]), 11)
        self.assertAlmostEqual(sh["tf"][-1], -10.0, places=2)

    def test_incremental_backfill_persists_partial_progress_and_recovers_primary(self):
        # 模拟上游分时接口限流且腾讯分时同样不可用时：第 1 次仅上证成功、深证断连 -> 上证已落盘保留；
        # 模拟进程重启后第 2 次不再重拉上证，补齐深证后立即切回东财主源
        trends_calls: list[str] = []
        allow_sz = {"ok": False}

        def fake_em_get(url, params):
            if "ulist" in url:
                return _em_snap_payload(ts=1796866740)
            if "fflow" in url:
                raise RuntimeError("fflow blocked")
            secid = params["secid"]
            trends_calls.append(secid)
            if secid == "1.000001" or (secid == "0.399001" and allow_sz["ok"]):
                return _em_trends_payload(secid, int(params["ndays"]))
            raise RuntimeError("curl: (56) Connection closed abruptly")

        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get), \
             mock.patch.object(mv, "_tc_get_text", side_effect=RuntimeError("tc unavailable")):
            with self.assertRaises(RuntimeError):
                mv.get_market_volume()

        cache_path = Path(self._tmpdir.name) / "display" / "market_volume_eastmoney.json"
        self.assertTrue(cache_path.exists(), "单只成功的上证基线应立即落盘保存")

        # 模拟服务重启，清空内存状态；开放深证后由后台单步回补，不应重复请求已落盘的上证
        mv._reset_state()
        trends_calls.clear()
        allow_sz["ok"] = True
        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get), \
             mock.patch.object(mv, "_tc_get_text", side_effect=RuntimeError("tc unavailable")):
            mv._sampler_step()
            recovered = mv.get_market_volume()

        self.assertNotIn("1.000001", trends_calls, "已落盘的上证基线与今日序列不应重复请求 push2his")
        self.assertIn("0.399001", trends_calls)
        self.assertEqual(recovered["source"], "eastmoney")
        self.assertFalse(recovered["degraded"])
        self.assertTrue(recovered["indices"]["sh000001"]["available"])
        self.assertTrue(recovered["indices"]["sz399001"]["available"])

    def test_transitional_tencent_seed_unlocks_eastmoney_flow_and_csi2000_snapshot(self):
        # 模拟东财 ulist 全通但 push2his 全部被限流：用腾讯 5 日分时为 7 只指数提供过渡基线，
        # 立即以东财主源输出两市主力净流入与外盘比，并为中证2000 透出 snapshot_only 实时快照
        def fake_em_get(url, params):
            if "ulist" in url:
                return _em_snap_payload(ts=1796866740)
            raise RuntimeError("curl: (56) Connection closed abruptly")

        def fake_tc_get(url, *, encoding="utf-8"):
            if "qt.gtimg.cn" in url:
                return _tc_qt_text()
            return _tc_fdays_text(url.split("code=")[1])

        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get), \
             mock.patch.object(mv, "_tc_get_text", side_effect=fake_tc_get):
            res = mv.get_market_volume()

        self.assertEqual(res["source"], "eastmoney")
        self.assertEqual(res["source_label"], "东财主源（基线过渡）")
        self.assertTrue(res["baseline_seeded"])
        self.assertFalse(res["degraded"])
        sh = res["indices"]["sh000001"]
        self.assertTrue(sh["available"])
        self.assertAlmostEqual(sh["net_inflow"], -12.5, places=2)
        self.assertAlmostEqual(sh["outer_ratio"], 55.0, places=1)
        self.assertAlmostEqual(sum(sh["ta"]), sh["snap_amt"], places=1)
        csi = res["indices"]["csi932000"]
        self.assertFalse(csi["available"])
        self.assertTrue(csi["snapshot_only"])
        self.assertAlmostEqual(csi["snap_amt"], 100.0, places=2)
        self.assertAlmostEqual(csi["net_inflow"], 3.2, places=2)
        self.assertAlmostEqual(csi["outer_ratio"], 56.0, places=1)

    def test_day_rollover_promotes_complete_day_to_history_without_push2his(self):
        # 磁盘中预置昨日（2026-12-25）完整 241 槽自采序列；次日 09:30 开盘时即使 push2his 全挂，
        # 也应自动滚存昨日为历史基线并用 ulist 09:30 快照直出东财主源
        full_day = [10.0] * len(mv.SLOTS)
        seed = {
            "ts": time.time(),
            "version": 1,
            "history_days": {},
            "today": {
                "date": "2026-12-25",
                "amts": {k: list(full_day) for k, _, _, _, _ in mv.INDEX_SPECS},
                "prices": {k: [3000.0] * len(mv.SLOTS) for k, _, _, _, _ in mv.INDEX_SPECS},
                "flows": {},
                "complete": {k: True for k, _, _, _, _ in mv.INDEX_SPECS},
            },
        }
        cache_path = Path(self._tmpdir.name) / "display" / "market_volume_eastmoney.json"
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        cache_path.write_text(json.dumps(seed), encoding="utf-8")

        # 2026-12-28 09:30:05 Asia/Shanghai
        open_ts = 1798421405

        def fake_em_get(url, params):
            if "ulist" in url:
                return _em_snap_payload(ts=open_ts)
            raise AssertionError(f"滚存基线 + 09:30 开盘自采不应依赖 push2his: {url}")

        with mock.patch.object(mv, "_em_get_json", side_effect=fake_em_get):
            res = mv.get_market_volume()

        self.assertEqual(res["source"], "eastmoney")
        self.assertFalse(res["degraded"])
        self.assertEqual(res["trade_date"], "2026-12-28")
        self.assertEqual(res["hist_days"], ["2026-12-25"])
        self.assertEqual(res["current_slot"], "09:30")
        self.assertEqual(res["minute_idx"], 0)
        self.assertTrue(res["indices"]["csi932000"]["available"])

    def test_em_get_json_refreshes_session_on_error_and_uses_push2his_channel(self):
        fake_sess = mock.MagicMock()
        fake_sess.get.side_effect = RuntimeError("curl: (56) Connection closed abruptly")
        channels: list[str | None] = []

        def fake_throttle(min_interval, *, channel=None):
            channels.append(channel)

        with mock.patch.object(mv, "_throttle_fn", side_effect=fake_throttle), \
             mock.patch.object(mv, "_get_em_session", return_value=fake_sess) as mock_sess:
            with self.assertRaises(RuntimeError):
                mv._em_get_json(mv._EM_TRENDS_URL, {"secid": "1.000001"})

        self.assertEqual(channels, ["em_push2his"])
        mock_sess.assert_any_call(refresh=True)


class MarketVolumeApiTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(api_main.app)

    def test_demo_mode_never_calls_upstream(self):
        with mock.patch.object(api_main.engine_data, "is_demo", return_value=True), \
             mock.patch.object(api_main.engine_market_volume, "get_market_volume",
                               side_effect=AssertionError("demo 模式不得访问上游")):
            r = self.client.get("/api/market-volume")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["mode"], "demo")
        self.assertFalse(body["available"])

    def test_real_mode_returns_payload_and_502_on_failure(self):
        sample = {"mode": "real", "available": True, "source": "eastmoney", "indices": {}}
        with mock.patch.object(api_main.engine_data, "is_demo", return_value=False), \
             mock.patch.object(api_main.engine_market_volume, "get_market_volume", return_value=sample):
            r = self.client.get("/api/market-volume")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["source"], "eastmoney")

        with mock.patch.object(api_main.engine_data, "is_demo", return_value=False), \
             mock.patch.object(api_main.engine_market_volume, "get_market_volume", side_effect=RuntimeError("fail")):
            r2 = self.client.get("/api/market-volume")
        self.assertEqual(r2.status_code, 502)


if __name__ == "__main__":
    unittest.main()
