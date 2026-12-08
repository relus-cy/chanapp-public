# AGENTS.md

个人缠论分析 Web 应用。安装与 demo 见 [README](README.md)；开发与测试见 [CONTRIBUTING](CONTRIBUTING.md#测试)；配置、数据契约、周期与分析、运维、支持与限制见 `docs/`。

- **布局**：仓库根是运行目录，所有命令在仓库根执行。Python 包在 `chanapp/`（`api/`、`engine/`、`web/`、`tests/`、`samples/demo/`、`scripts/`）；在线来源适配在 `chanapp/engine/kline/providers/`，安装清单见 `catalog.py`。
- **契约与边界**：`chanapp/engine/data.py` 冻结签名、门面隔离、provider 惰性导入与事实库写路径由 `chanapp/tests/test_architecture_guards.py` 与 `test_kline_facade.py` 机械守护；字段语义见 `docs/data-contract.md`。
- **测试**：改代码后执行 [CONTRIBUTING · 测试](CONTRIBUTING.md#测试) 的全量检查（含 `chanapp/web/` 变更时的浏览器验收与手动回归）。provider 测试用录制 fixture，真实源冒烟脚本不进 `chanapp/tests/`。
- **凭据**：只经环境变量传入，值不进代码、配置、日志、文档与提交；变量名见 `docs/configuration.md`。
- **提交**：Conventional Commits（`commit-msg` hook）+ `.gitleaks.toml` 凭据/本机路径扫描（姓名、邮箱等一般个人信息须自行检查）；不要用 `--no-verify` 绕过。
- **文档**：行为或配置变化时同步更新 `docs/` 对应页面。
