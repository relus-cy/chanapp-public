"""静态前端资源缓存头回归测试：index.html 与 JS 均须返回 Cache-Control: no-cache，
同时保留 ETag 条件请求（304 Not Modified），避免发版后新 HTML 配旧版缓存 JS。
"""
import unittest

from fastapi.testclient import TestClient

from chanapp.tests import cache_support


class StaticCacheHeadersTests(unittest.TestCase):
    def setUp(self):
        cache_support.set_env(self, "COLLECTOR_ENABLED", "0")
        cache_support.isolate_cache_dir(self)
        from chanapp.api.main import app
        self.c = TestClient(app)

    def test_index_and_js_require_revalidation_with_etag_304(self):
        r_idx = self.c.get("/")
        self.assertEqual(r_idx.status_code, 200)
        self.assertEqual(r_idx.headers.get("cache-control"), "no-cache")

        r_js = self.c.get("/market_volume.js")
        self.assertEqual(r_js.status_code, 200)
        self.assertEqual(r_js.headers.get("cache-control"), "no-cache")
        etag = r_js.headers.get("etag")
        self.assertTrue(etag, "静态 JS 响应应保留 ETag 以支持 304 协商缓存")

        r_304 = self.c.get("/market_volume.js", headers={"If-None-Match": etag})
        self.assertEqual(r_304.status_code, 304)
        self.assertEqual(r_304.headers.get("cache-control"), "no-cache")


if __name__ == "__main__":
    unittest.main()
