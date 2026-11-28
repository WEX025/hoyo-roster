# 开发与反馈

先读 [AGENTS.md](AGENTS.md) 和[四模块工作流](docs/workflow.md)。Python 3.12 包保存数据与运行游戏逻辑；client_runtime.mjs 在 AI 客户端装配各游戏读源插件，client_host.mjs 借用同一个内置浏览器。不得新增独立登录浏览器或认证材料搬运；公共宿主和 DOM 层不导入游戏实现。

    python -m pip install -e '.[dev]'
    python -m pytest -q
    node --test tests/test_*.mjs
    python tools/platform_smoke.py
    python -m ruff check src tests tools --select F
    python -m ruff format --check src tests tools
    python tools/check_workflow.py
    python tools/check_private_data.py
    python -m build
    python tools/verify_distribution.py

Node 测试覆盖浏览器宿主、页面优化、并发采集和工作流恢复。跨进程测试启动项目 `.venv` 中的平台原生 Python。测试使用新临时范围内的合成身份、来源、结果和 runtime。

测试使用合成浏览器和来源，执行真实登录协调、身份核验、双轮比较、规范化、原子保存和恢复。覆盖取消与迟到结果、过期确认、跨进程锁，以及已提交检查点的身份和文件校验。check_workflow 用于静态检查。

真实登录由用户在内置浏览器自行完成；AI 主动询问后继续。页面路径验收需要实际读取官方身份、拥有名单及全部对应的当前详情，两轮比较并原子保存，明确报告 partial；不能用合成记录、公开推荐或确认登录代替这些证据。字段与来源契约见[页面记录](docs/page-observations.md)，宿主接口见[客户端桥接](docs/client-bridge.md)。

只报告固定错误和脱敏步骤，不附账号、凭据、原始响应、个人截图或 JSON。data/ 只跟踪 .gitkeep；提交前检查索引路径。正常同步不上传个人结果，不新增发布、合并、部署、后台服务或 CI/Actions。

POSIX 与 Windows I/O、目录/权限及断电边界见[平台支持](docs/platform-support.md)。本项目使用 MIT；依赖版本和许可证见[第三方声明](THIRD_PARTY_NOTICES.md)。固定源码与工作区状态、实际命令、PASS/FAIL/NOT_RUN 必须分别记录。
