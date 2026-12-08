"""架构边界与契约护栏：将文档里的可机械执行约束落成自动测试，随 unittest 与 CI 运行。

覆盖：
1. K 线门面边界：除显式白名单外，api/、engine/、scripts/ 不绕过 engine/data.py 直连 engine/kline/；
2. 显示层与 K 线层解耦：engine/kline/ 不依赖 display_feed/feeds，display_feed 不重新引入报价入口；
3. engine/kline/__init__.py 零顶层导入；
4. raw provider 隔离与惰性导入：顶层只导入标准库与 engine.kline 内部模块，不跨源导入其他 provider，不触碰事实库/采集器；
5. 事实库写路径边界：write_txn 与 commit_* 写入调用只留在既定写路径模块内；
6. 门面冻结签名：get_bars、get_bars_bundle、get_bars_history 的参数名、传参方式与默认值不被意外改写；
7. 测试隔离：chanapp/tests/ 不直接导入第三方行情 SDK（provider 单测用录制 fixture，真实源冒烟不进 tests/）。
"""
from __future__ import annotations

import ast
import importlib
import inspect
from pathlib import Path
import sys
import unittest

from chanapp.engine import data as engine_data
from chanapp.engine import display_feed
from chanapp.engine.kline.providers import catalog as provider_catalog

PKG_ROOT = Path(__file__).resolve().parents[1]
KLINE_DIR = PKG_ROOT / "engine" / "kline"
PROVIDERS_DIR = KLINE_DIR / "providers"
TESTS_DIR = PKG_ROOT / "tests"

# 除 engine/kline/、engine/data.py 与 tests/ 外，允许引用 engine.kline 纯辅助函数的显式白名单
ALLOWED_EXTERNAL_KLINE_IMPORTS: dict[str, set[tuple[str, str]]] = {
    "api/drawings.py": {("chanapp.engine.kline.rows", "kind_of")},
    "engine/chart_payload.py": {("chanapp.engine.kline.rows", "kind_of")},
    "engine/display_feed.py": {("chanapp.engine.kline.instance", "is_demo")},
    "scripts/check_instance_config.py": {("chanapp.engine.kline.instance", "load_instance")},
}

# 允许直接调用 facts.write_txn / facts.commit_* 的模块集合
ALLOWED_FACTS_WRITERS = {
    "engine/kline/facts.py",
    "engine/kline/collector.py",
    "engine/kline/bindings.py",
    "engine/kline/hk_vendor_qfq.py",
}

FACTS_WRITE_ATTRS = frozenset({
    "write_txn",
    "commit_day_rows",
    "commit_minute_rows",
    "commit_preopen_pc",
})

PROVIDER_FORBIDDEN_MODULES = frozenset({
    "sqlite3",
    "chanapp.engine.kline.facts",
    "chanapp.engine.kline.collector",
    "chanapp.engine.kline.views",
    "chanapp.engine.kline.bindings",
})

MARKET_VENDOR_SDKS = frozenset({
    "baostock",
    "pytdx",
    "longport",
    "yfinance",
    "akshare",
})


def _module_name_for(rel_path: str) -> str:
    parts = list(Path(rel_path).with_suffix("").parts)
    if parts and parts[-1] == "__init__":
        parts = parts[:-1]
    return ".".join(["chanapp", *parts])


def _resolve_import_from(current_module: str, is_pkg_init: bool, node: ast.ImportFrom) -> str:
    if node.level == 0:
        return node.module or ""
    pkg_parts = current_module.split(".") if is_pkg_init else current_module.split(".")[:-1]
    up = node.level - 1
    if up > len(pkg_parts):
        base: list[str] = []
    else:
        base = pkg_parts[: len(pkg_parts) - up]
    if node.module:
        base.append(node.module)
    return ".".join(base)


def _iter_imports(tree: ast.AST, rel_path: str, *, top_level_only: bool = False) -> list[tuple[int, str, str]]:
    """返回 [(lineno, target_module, imported_name)]；import x 记为 (line, x, '')。"""
    current_mod = _module_name_for(rel_path)
    is_pkg_init = Path(rel_path).name == "__init__.py"
    nodes = tree.body if (top_level_only and isinstance(tree, ast.Module)) else list(ast.walk(tree))
    out: list[tuple[int, str, str]] = []
    for node in nodes:
        if isinstance(node, ast.Import):
            for alias in node.names:
                out.append((node.lineno, alias.name, ""))
        elif isinstance(node, ast.ImportFrom):
            resolved = _resolve_import_from(current_mod, is_pkg_init, node)
            for alias in node.names:
                out.append((node.lineno, resolved, alias.name))
    return out


def find_kline_facade_violations(rel_path: str, source: str) -> list[str]:
    tree = ast.parse(source, filename=rel_path)
    allowed = ALLOWED_EXTERNAL_KLINE_IMPORTS.get(rel_path, set())
    violations: list[str] = []
    for lineno, mod, name in _iter_imports(tree, rel_path):
        full = f"{mod}.{name}" if name else mod
        touches_kline = (
            mod == "chanapp.engine.kline"
            or mod.startswith("chanapp.engine.kline.")
            or full == "chanapp.engine.kline"
            or full.startswith("chanapp.engine.kline.")
        )
        if not touches_kline:
            continue
        if (mod, name) in allowed:
            continue
        violations.append(f"{rel_path}:{lineno} imports {full}")
    return violations


def find_provider_violations(rel_path: str, source: str, sibling_providers: set[str]) -> list[str]:
    tree = ast.parse(source, filename=rel_path)
    own_stem = Path(rel_path).stem
    others = sibling_providers - {own_stem}
    violations: list[str] = []

    # 1) 顶层导入只能是标准库或 chanapp.engine.kline.*（第三方 SDK 必须惰性导入）
    stdlib = sys.stdlib_module_names
    for lineno, mod, name in _iter_imports(tree, rel_path, top_level_only=True):
        root = mod.split(".")[0]
        is_allowed = (
            root in stdlib
            or mod == "chanapp.engine.kline"
            or mod.startswith("chanapp.engine.kline.")
        )
        if not is_allowed:
            target = f"{mod}.{name}" if name else mod
            violations.append(f"{rel_path}:{lineno} top-level non-stdlib import: {target}")

    # 2) 全文件不得导入其他 provider 或事实库/采集器/视图/绑定
    for lineno, mod, name in _iter_imports(tree, rel_path, top_level_only=False):
        full = f"{mod}.{name}" if name else mod
        for other in others:
            other_mod = f"chanapp.engine.kline.providers.{other}"
            if mod == other_mod or full == other_mod or mod.startswith(other_mod + "."):
                violations.append(f"{rel_path}:{lineno} cross-provider import: {full}")
        for forbidden in PROVIDER_FORBIDDEN_MODULES:
            if mod == forbidden or full == forbidden or mod.startswith(forbidden + "."):
                violations.append(f"{rel_path}:{lineno} forbidden provider import: {full}")
    return violations


def find_facts_write_violations(rel_path: str, source: str) -> list[str]:
    if rel_path in ALLOWED_FACTS_WRITERS:
        return []
    tree = ast.parse(source, filename=rel_path)
    violations: list[str] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Attribute) and node.attr in FACTS_WRITE_ATTRS:
            violations.append(f"{rel_path}:{node.lineno} references .{node.attr}")
        elif isinstance(node, ast.ImportFrom):
            for alias in node.names:
                if alias.name in FACTS_WRITE_ATTRS:
                    violations.append(f"{rel_path}:{node.lineno} imports {alias.name}")
    return violations


def find_test_vendor_sdk_imports(rel_path: str, source: str) -> list[str]:
    tree = ast.parse(source, filename=rel_path)
    violations: list[str] = []
    for lineno, mod, _ in _iter_imports(tree, rel_path, top_level_only=False):
        root = mod.split(".")[0]
        if root in MARKET_VENDOR_SDKS:
            violations.append(f"{rel_path}:{lineno} imports vendor SDK {root}")
    return violations


def _param_spec(fn) -> list[tuple[str, inspect._ParameterKind, object]]:
    sig = inspect.signature(fn)
    return [(p.name, p.kind, p.default) for p in sig.parameters.values()]


class ArchitectureGuardTests(unittest.TestCase):
    def test_kline_facade_boundary(self):
        violations: list[str] = []
        for path in sorted(PKG_ROOT.rglob("*.py")):
            rel = path.relative_to(PKG_ROOT).as_posix()
            if rel.startswith(("tests/", "engine/kline/")) or rel == "engine/data.py":
                continue
            violations.extend(find_kline_facade_violations(rel, path.read_text(encoding="utf-8")))
        self.assertEqual(violations, [], "发现绕过 engine/data.py 门面的 kline 导入:\n" + "\n".join(violations))

    def test_kline_and_display_feed_decoupled(self):
        violations: list[str] = []
        for path in sorted(KLINE_DIR.rglob("*.py")):
            rel = path.relative_to(PKG_ROOT).as_posix()
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
            for lineno, mod, name in _iter_imports(tree, rel):
                full = f"{mod}.{name}" if name else mod
                if "display_feed" in full or ".feeds" in full or full.startswith("feeds"):
                    violations.append(f"{rel}:{lineno} imports {full}")
        self.assertEqual(violations, [], "engine/kline 不得依赖显示层:\n" + "\n".join(violations))
        for removed in ("get_quote", "get_quotes"):
            self.assertFalse(hasattr(display_feed, removed),
                             f"报价必须由 K 线事实派生，display_feed 不得重新暴露 {removed}")

    def test_kline_package_init_has_no_imports(self):
        init_path = KLINE_DIR / "__init__.py"
        tree = ast.parse(init_path.read_text(encoding="utf-8"), filename=str(init_path))
        imports = _iter_imports(tree, "engine/kline/__init__.py", top_level_only=False)
        self.assertEqual(imports, [], f"engine/kline/__init__.py 应保持零导入，实际: {imports}")

    def test_providers_lazy_import_third_party_and_stay_isolated(self):
        provider_files = [
            p for p in sorted(PROVIDERS_DIR.glob("*.py"))
            if p.stem not in ("__init__", "raw", "catalog")
        ]
        self.assertTrue(provider_files, "未发现任何 raw provider")
        sibling_names = {p.stem for p in provider_files}
        violations: list[str] = []
        for path in provider_files:
            rel = path.relative_to(PKG_ROOT).as_posix()
            violations.extend(find_provider_violations(rel, path.read_text(encoding="utf-8"), sibling_names))
        self.assertEqual(violations, [], "provider 隔离或惰性导入违规:\n" + "\n".join(violations))

    def test_every_provider_module_is_registered_with_contract_version(self):
        provider_modules = {
            f"chanapp.engine.kline.providers.{p.stem}"
            for p in PROVIDERS_DIR.glob("*.py")
            if p.stem not in ("__init__", "raw", "catalog")
        }
        registered_modules = {spec.module for spec in provider_catalog.REGISTRY.values()}
        self.assertEqual(provider_modules, registered_modules,
                         "providers/ 下的来源模块必须与 providers/catalog.py:REGISTRY 一一对应")
        for key, spec in provider_catalog.REGISTRY.items():
            with self.subTest(provider=key):
                mod = importlib.import_module(spec.module)
                self.assertTrue(hasattr(mod, "CONTRACT_VERSION") and mod.CONTRACT_VERSION)
                self.assertTrue(hasattr(mod, spec.factory), f"{spec.module} 缺少已注册工厂 {spec.factory}")

    def test_single_writer_boundary_for_facts(self):
        violations: list[str] = []
        for path in sorted(PKG_ROOT.rglob("*.py")):
            rel = path.relative_to(PKG_ROOT).as_posix()
            if rel.startswith("tests/"):
                continue
            violations.extend(find_facts_write_violations(rel, path.read_text(encoding="utf-8")))
        self.assertEqual(violations, [], "发现允许集合外的事实库写入调用:\n" + "\n".join(violations))

    def test_frozen_facade_signatures(self):
        PK = inspect.Parameter.POSITIONAL_OR_KEYWORD
        KO = inspect.Parameter.KEYWORD_ONLY
        EMPTY = inspect.Parameter.empty

        self.assertEqual(_param_spec(engine_data.get_bars), [
            ("code", PK, EMPTY),
            ("freq", PK, "day"),
            ("adjust", KO, "qfq"),
        ])
        self.assertEqual(_param_spec(engine_data.get_bars_bundle), [
            ("code", PK, EMPTY),
            ("freqs", PK, EMPTY),
            ("adjust", KO, "qfq"),
            ("primary", KO, None),
            ("quote_codes", KO, ()),
        ])
        self.assertEqual(_param_spec(engine_data.get_bars_history), [
            ("code", PK, EMPTY),
            ("freq", PK, EMPTY),
            ("before", PK, EMPTY),
            ("limit", PK, 520),
            ("adjust", KO, "qfq"),
            ("token", KO, None),
        ])

    def test_unit_tests_do_not_import_market_vendor_sdks(self):
        violations: list[str] = []
        for path in sorted(TESTS_DIR.rglob("*.py")):
            rel = path.relative_to(PKG_ROOT).as_posix()
            violations.extend(find_test_vendor_sdk_imports(rel, path.read_text(encoding="utf-8")))
        self.assertEqual(violations, [], "tests/ 不得直接导入行情 SDK（真实源冒烟不进 tests/）:\n" + "\n".join(violations))

    def test_guard_helpers_reject_synthetic_violations(self):
        self.assertTrue(find_kline_facade_violations(
            "api/main.py", "from chanapp.engine.kline import facts\n"))
        self.assertTrue(find_kline_facade_violations(
            "engine/chart_payload.py", "from .kline import views\n"))
        self.assertFalse(find_kline_facade_violations(
            "engine/chart_payload.py", "from chanapp.engine.kline.rows import kind_of\n"))

        siblings = {"mairui", "baostock_raw"}
        self.assertTrue(find_provider_violations(
            "engine/kline/providers/mairui.py", "import requests\n", siblings))
        self.assertFalse(find_provider_violations(
            "engine/kline/providers/mairui.py", "def fetch():\n    import requests\n", siblings))
        self.assertTrue(find_provider_violations(
            "engine/kline/providers/mairui.py", "def f():\n    from . import baostock_raw\n", siblings))
        self.assertTrue(find_provider_violations(
            "engine/kline/providers/mairui.py", "from chanapp.engine.kline import facts\n", siblings))

        self.assertTrue(find_facts_write_violations(
            "engine/kline/views.py", "with facts.write_txn(conn):\n    pass\n"))
        self.assertTrue(find_test_vendor_sdk_imports(
            "tests/test_smoke.py", "import baostock\n"))


if __name__ == "__main__":
    unittest.main()
