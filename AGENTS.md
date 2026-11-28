# hoyo-roster

hoyo-roster 用 Python 3.12 和当前 AI 客户端的内置浏览器采集原神、绝区零和崩坏：星穹铁道的国服官网养成页，保存本机私有快照。核心代码在 `src/hoyo_roster/`，游戏实现在其中的 `games/`，回归测试在 `tests/`。

## 每次执行

- 业务模块为共享登录和三个游戏采集器。各游戏负责官方身份核验、采集、标准化、校验和保存。游戏之间不相互导入，公共层通过装配入口接收游戏回调和契约。
- 每款游戏只保留一套官网页面采集。通过客户端支持的正常页面交互和只读 DOM 获取实际显示的数据。能力缺失时报告固定错误。禁止独立启动浏览器，禁止用 HTTP、隐藏应用状态或搬运认证材料代替页面采集。
- 登录由用户在官方页面操作。Agent 不索取、读取或代填登录凭据，不代发短信、勾选协议或提交登录。确认只用于本次登录尝试。共享登录交接原浏览器会话，由游戏核验官方身份。认证恢复统一交给 `SessionService`。
- 三款游戏的完整同步使用 `openCollectionWorkflow`。按 `nextAction` 推进同一任务。各游戏身份核验通过后独立采集，默认并行，每游戏同一时刻只有一条读源请求。不得另起任务绕过锁与节流，收尾保留共享浏览器。
- 双轮数据一致且身份核验通过后才能原子保存 `OFFICIAL_PAGE / PARTIAL` 快照。恢复时只复用同版本且校验通过的已提交快照，并重新核验官方身份。未提交的游戏重做双轮。事务和锁释放后才报告通过。
- 认证材料、原始响应、真实 UID、昵称、设备头及账号截图不得进入对话、日志或仓库。浏览器对象和登录确认不得落盘。个人结果只留本机，`data/` 只跟踪 `.gitkeep`。发布、部署、合并和修改 CI/Actions 需要用户授权。

## 按任务先读

上面的规则适用于每个任务。处理任务前，阅读匹配行的「必读」。涉及多项时读对应各行。「按需」只在任务涉及该细节时阅读。只改文字或排版时，读受影响的文档即可。修改行为说明时，核对对应的代码或契约。

| 任务 | 必读 | 按需 |
| --- | --- | --- |
| 实际同步、更新或继续采集三款游戏数据 | [local-roster 技能](.agents/skills/local-roster/SKILL.md) | 初次安装或查找结果时读[本机使用](docs/local-use.md)，需要核对阶段或恢复契约时读[持久化工作流](docs/timed-collection.md) |
| 改共享登录、模块边界或并发调度 | [四模块工作流](docs/workflow.md) | 核对时序参数或恢复状态时读[持久化工作流](docs/timed-collection.md#固定状态机) |
| 改游戏选择器、字段映射、校验或快照格式 | [页面记录](docs/page-observations.md) | 涉及页面能力和来源证据时读[客户端桥接](docs/client-bridge.md#管道与扩展) |
| 改浏览器宿主、私有管道或接入独立登录 | [客户端桥接](docs/client-bridge.md) | 涉及用户确认和身份交接时读[登录和交接](docs/workflow.md#登录和交接) |
| 改任务状态、持久化恢复或计时报告 | [持久化工作流](docs/timed-collection.md) | 核对游戏阶段时读[游戏和保存](docs/workflow.md#游戏和保存) |
| 查项目范围或支持的游戏 | [README](README.md) | 涉及各游戏字段时读[页面记录](docs/page-observations.md#字段与来源) |
| 安装、查看本机结果或检查运行状态 | [本机使用](docs/local-use.md) | 查支持范围时读[平台边界](docs/platform-support.md) |
| 改代码、运行回归或打包 | [开发指南](CONTRIBUTING.md) | 核对发行入口时读[持久化工作流](docs/timed-collection.md) |
| 改平台权限、文件系统或原子写入 | [平台边界](docs/platform-support.md) | 核对私有数据边界时读[隐私说明](docs/privacy.md) |
| 改隐私、脱敏或数据留存 | [隐私说明](docs/privacy.md) | 核对不同平台路径时读[本机使用](docs/local-use.md#客户端集成的结果路径) |
| 新报或更新实机、平台、性能验收结论 | [验收记录](docs/release-validation.md) | 核对计时口径时读[产物和计时](docs/timed-collection.md#产物和计时) |

## 完成前验证

- 文档变更运行 `python tools/check_workflow.py`。提交前运行 `python tools/check_private_data.py`。
- 改代码或打包时，按[开发指南](CONTRIBUTING.md)选择相关检查。Python 回归使用 `python -m pytest`，浏览器桥接和前台工作流使用 Node 测试。测试使用临时目录和合成身份、来源。涉及宿主与管道的改动做跨进程回归，发行内容变更做干净安装核对。
- 改官网选择器需在支持的客户端实页验收。分别报告合成测试与真实验收，按实际验证的平台、客户端和进程恢复范围记录结果。
