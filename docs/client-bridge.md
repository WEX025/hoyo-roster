# 客户端浏览器桥接

## 完整工作流与低层入口

三款游戏的完整同步使用[持久化前台工作流](timed-collection.md)的 `openCollectionWorkflow`。该入口内部调用 `client_runtime.mjs` 的 `createRosterHost(browser)` 来装配官网页面读取器。低层接口供客户端集成和独立登录使用，两层都接收当前客户端提供的实际内置浏览器对象。

| 文件 | 职责 |
| --- | --- |
| `client_runtime.mjs` | 装配三款游戏的页面读取器 |
| `client_host.mjs` | 浏览器占用、登录交接、私有管道、取消和进程生命周期 |
| `client_page.mjs` | 官方页面导航、只读 DOM、页面稳定性检查及读源时限 |
| `page_lanes.mjs` | 核验辅助页面的身份和名单，提供通用详情批次读取 |
| `games/hsr/page_lanes.mjs` | 星铁合并读取身份和名单，按角色调度多页详情 |
| `games/*/page_source.mjs`、`games/*/page.py` | 各游戏的页面操作、字段校验和保存策略 |
| `page_source.py`、`page_snapshot.py` | 核验来源、双轮比较、快照验证及原子保存 |

低层宿主通过 `host.startTask({ python, cwd, game, operation, storageRoot, runtimeRoot, uid, parallelGames })` 启动 Python 私有工作进程。`python` 和绝对路径 `cwd` 为必填项，`game` 与 `operation` 默认分别为 `all` 和 `sync`。支持 `sync`、`discover` 与 `login`。`parallelGames: false` 串行执行同一套读取器。结果根及覆盖参数见[本机使用](local-use.md#客户端集成的结果路径)。

独立登录可用 `createClientHost(browser)`，无需装配读源器。负责采集的宿主缺少读源器时返回 `SOURCE_ADAPTER_MISSING`。已装配读源器且某游戏缺少必要页面能力时返回 `CLIENT_SOURCE_UNAVAILABLE`。

## 推进与登录交接

低层集成在主动工具回合里 `await pumpWindow(task)`。短窗口最多使用十秒启动预算，返回前收拢在途动作。需要较长前台调用时可使用 `pumpSlice`。启动预算、来源时限和收尾见[持久化工作流](timed-collection.md#固定状态机)。

`host.pendingQuestion()` 返回登录问题与本次 `attempt`，游戏定向登录还返回 `game`。本人在官方页面完成并明确确认后调用 `await host.answerLogin("completed", question.attempt)`。尚未完成时提交 `waiting`，取消时调用 `task.cancel()`。并行任务报告 `canAdvanceWhileWaiting` 时，可继续在前台推进其他游戏。

正常收尾关闭本次新建的辅助采集页并恢复临时视口。异常或取消后，低层调用方应先等待 `task.completion`，再调用 `await host.releasePageSettings()`。共享浏览器和主页面继续保留。

## 管道与扩展

私有管道使用单行 UTF-8 JSON，帧上限 16 MiB。请求包含 `version`、递增 `id`、`method`、`session` 和 `params`。首次 `session.attach` 的会话标识为 null，之后请求和响应绑定同一随机会话。响应包含 `version`、`id`、`session`、`result` 和 `error`。成功时 `error` 为 null，失败时 `result` 为 null。不同游戏的响应可乱序并按 ID 交付。

`--client-stdio` 由低层宿主在启动工作进程时传入，通过私有管道运行。普通终端使用公开命令检查安装或工作流状态。

`session.attach` 返回 `browser` 和 `source_reader`。可选的 `page_round_reader: true` 声明星铁支持 `page:round`。每款游戏通过 `source.check` 检查本次操作所需的页面来源。发现其他游戏同时拥有可用身份且无需登录时，可继续并行读取。

采集时 `login.open` 传入 `game`，宿主打开或复用该游戏已注册的官方页面。`source.read` 支持 `page:identity`、`page:roster`、`page:detail` 和并行星铁的 `page:round`。`page:round` 合并本轮身份和拥有名单读取。登录失效复核使用对应游戏当前 `generation` 及 `recheck: true` 的 `page:identity`。用户确认后，只更新对应游戏的代次，宿主拒绝该游戏的过期请求。

来源记录包含 `json`、`origin` 和 `evidence`。`origin` 为 `{kind: "official-page", game, url}`，`evidence` 为 `{surface, generation}`。业务 JSON 只流经私有管道，公开进度和计时只记录固定状态与数量。

低层 `createClientHost` 接受 `readSource`、`sourceNames`、`checkSources` 和 `pageRoundReader`。读源回调接收活浏览器、取消信号、游戏、来源、参数和会话代次。运行时使用项目内置的 `createRosterHost` 装配。

## 验证边界

[开发指南](../CONTRIBUTING.md)的测试用合成身份和来源走真实进程、协议、双轮及保存。真实选择器与字段覆盖见[平台验收](release-validation.md)。
