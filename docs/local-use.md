# 本机使用

## 首次使用

按 [README](../README.md#安装) 安装 Python 3.12 包。在当前 AI 客户端的主动浏览器工具中导入 `hoyo-roster-workflow --entrypoint` 返回的入口。使用[持久化前台工作流](timed-collection.md#配置和调用)启动三款游戏的完整同步。

Codex 使用自身内置浏览器。每款游戏先核验同一浏览器会话中的官方身份。需要登录时，在官方页面自行完成凭据、验证和提交，再确认本次登录。无需预先提供 UID。确认后由游戏模块继续核验身份与采集。

## 查找结果

| 内容 | 位置 |
| --- | --- |
| 页面快照 | `<run>/results/page-observations-v1/` |
| 每款游戏的快照相对路径 | `<run>/workflow.json` 的 `completed.<游戏>.snapshot` |
| 最终报告 | `<run>/report/summary.md` 和 `<run>/report/summary.json` |

`<run>` 是传给 `openCollectionWorkflow` 的私有任务目录。结果按游戏和 UID 派生哈希隔离。字段和持久化行为见[页面记录](page-observations.md#保存格式)。

## 检查与恢复

执行 `hoyo-roster-workflow --status ABSOLUTE_RUN_DIRECTORY` 可查看工作流状态。看到登录问题时按[登录交接](timed-collection.md#固定状态机)处理。客户端进程中断后使用同一个任务目录和固定源码继续。已提交游戏会核验当前官方身份与快照，未提交游戏重做两轮。详见[持久化与恢复](timed-collection.md#持久化与恢复)。

## 客户端集成的结果路径

完整同步使用上面的任务目录。若直接使用[低层宿主](client-bridge.md)集成同一套页面采集器，`host.startTask` 的 `storageRoot` 可指定绝对结果根。默认结果根为已核验源码仓库的 `data/`，无可核验源码时为平台用户数据根的 `results/`。低层页面快照位于结果根的 `page-observations-v1/`，该入口报告 `RESULT_SCOPE` 和 `CURRENT_RESULT`。

系统用户数据根由 platformdirs 选择。macOS 使用 `~/Library/Application Support/hoyo-roster`，Windows 使用 `%LOCALAPPDATA%\hoyo-roster`，Linux 使用 `$XDG_DATA_HOME/hoyo-roster` 或 `~/.local/share/hoyo-roster`。工作流的 `runtimeRoot` 与宿主的 `runtimeRoot` 只设置仓库外的会话锁和节流元数据位置。

## 安装验证与卸载

用目标环境的 Python 执行 `python tools/verify_installation.py`，核对干净工作区、安装内容与固定源码。直接从安装环境加载包，以便校验发行文件。卸载 `hoyo-roster` Python 包只移除该环境中的包。浏览器会话和私有任务结果各自由客户端及用户管理。
