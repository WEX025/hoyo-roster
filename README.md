# hoyo-roster

hoyo-roster 在当前 AI 客户端的内置浏览器里读取本人国服原神、绝区零和崩坏：星穹铁道的官网养成页，保存私有 JSON 快照。

## 登录与采集

完整同步使用[持久化前台工作流](docs/timed-collection.md)的 `openCollectionWorkflow`。在 Codex 中可使用 [local-roster skill](.agents/skills/local-roster/SKILL.md) 推进同一工作流。三款游戏默认并行，分别核验官方身份、采集两轮、逐项比较并原子写入。每个游戏在身份核验通过后即可开始。共享会话确实失效时，用户在内置浏览器的官方页面登录并确认，由各游戏重新核验身份。使用已有会话时无需再次登录。

游戏通过正常页面操作和只读 DOM 获取当前值。原神读取等级、技能和武器。绝区零读取等级、技能及当前音擎和驱动盘。星铁读取等级、命途、稀有度、行迹、当前光锥、遗器和页面显示的关键属性。字段和限制见[页面记录](docs/page-observations.md)。快照状态为 `OFFICIAL_PAGE / PARTIAL`。

## 安装

项目使用 Python 3.12。在源码目录安装：

    python3.12 -m venv .venv
    .venv/bin/python -m pip install .
    .venv/bin/hoyo-roster-workflow --entrypoint

Windows 可用 `py -3.12 -m venv .venv` 和 `.venv\Scripts\python.exe` 执行安装，再运行 `.venv\Scripts\hoyo-roster-workflow.exe --entrypoint`。把返回的入口加载到能操作当前内置浏览器的客户端工具中。启动步骤见[本机使用](docs/local-use.md)。

## 结果与隐私

完整工作流把快照写到私有任务目录的 `results/page-observations-v1/`。`workflow.json` 的 `completed.<游戏>.snapshot` 给出相对于任务目录的快照路径，`report/summary.md` 提供采集数量和计时。根据[恢复说明](docs/timed-collection.md#持久化与恢复)继续同一个任务。

浏览器管理登录态。正常采集只把业务数据写入本机，源码仓库只跟踪 `data/.gitkeep`。反馈时使用固定错误码和脱敏信息。见[隐私说明](docs/privacy.md)。

## 开发与验收

[开发指南](CONTRIBUTING.md)列出离线回归和构建命令。[当前平台状态](docs/release-validation.md#当前平台状态)记录实机证据及其范围。项目使用 [MIT 许可证](LICENSE)，依赖说明见[第三方声明](THIRD_PARTY_NOTICES.md)。项目代理规则见 [AGENTS.md](AGENTS.md)。
