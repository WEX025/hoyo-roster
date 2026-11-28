"""Collect private local Genshin, Zenless Zone Zero, and Honkai: Star Rail data.

Online collection uses the client's built-in browser. Star Rail uses its
official cultivation page. Genshin excludes artifacts and full stat panels.
"""

from __future__ import annotations
import argparse
import asyncio
import re
from pathlib import Path
from .errors import OperationError, WorkspaceError
from .progress import emit
from .platform_io import run_async
from .models import PAGE_GAMES
from .workflow import run_task as run

OPERATIONS = ("discover", "sync", "login")


class PrivateArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        # argparse's message can contain UID/token values. Only expose a known option name.
        option = re.match(r"argument (--[a-z-]+):", message)
        known = {action.option_strings[0] for action in self._actions if action.option_strings}
        parameter = option.group(1) if option and option.group(1) in known else "UNKNOWN"
        hint = (
            "操作可选：" + ", ".join(OPERATIONS)
            if parameter == "--operation"
            else "检查 --help 中的参数。"
        )
        self.exit(
            2,
            f"LOCAL_WORKSPACE=FAIL\nERROR_CODE=ARGUMENTS_INVALID\nPARAMETER={parameter}\n提示={hint}\n",
        )


def build_parser() -> argparse.ArgumentParser:
    parser = PrivateArgumentParser(
        prog="hoyo-roster",
        description=__doc__,
        epilog="在线操作须由 AI 客户端内置浏览器宿主建立双向管道；本人在官方页面登录并确认。没有客户端连接时不启动浏览器。",
    )
    parser.add_argument(
        "--game",
        choices=(*PAGE_GAMES, "all"),
        help="选择 genshin/zzz/hsr/all；默认 all，登录后自动发现本人 UID",
    )
    parser.add_argument(
        "--uid",
        help="可选的精确身份选择；默认登录后自动发现，无需预先填写；仍须官方身份核验",
    )
    parser.add_argument("--operation", choices=OPERATIONS, default="sync")
    parser.add_argument(
        "--parallel-games",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="默认交叠各游戏；--no-parallel-games 改为串行；跨游戏普通页面同步默认间隔一秒，同游戏两秒",
    )
    parser.add_argument(
        "--storage-root",
        type=Path,
        help="结果根目录（绝对路径）；默认为已核验源码仓库 data/，无源码时为系统用户数据根的 results/；不改变客户端浏览器会话",
    )
    parser.add_argument("--runtime-root", type=Path, help="仓库外私有调度/锁元数据根；不保存登录态")
    parser.add_argument(
        "--client-stdio", action="store_true", help="客户端宿主专用双向管道；不要在普通终端运行"
    )
    parser.add_argument(
        "--cross-game-interval-ms",
        choices=(1000, 1500, 2000),
        type=int,
        help=argparse.SUPPRESS,
    )
    parser.add_argument("--stream-characters", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--collection-run", type=Path, help=argparse.SUPPRESS)
    parser.add_argument("--version", action="version", version="0.1.0rc1")
    return parser


def main(argv: list[str] | None = None, *, client=None) -> int:
    args = build_parser().parse_args(argv)
    if args.collection_run is not None and (
        not args.client_stdio
        or args.operation != "sync"
        or args.game != "all"
        or args.uid is not None
    ):
        print("LOCAL_WORKSPACE=FAIL\nERROR_CODE=WORKFLOW_OPTIONS_INVALID")
        return 1
    if args.client_stdio and client is None:
        from .worker import serve

        return serve(args)
    try:
        return run_async(run(args, client=client))
    except WorkspaceError as error:
        hint = (
            "当前 Python 的 Windows asyncio 接口未经兼容审阅；使用已验证的 CPython 3.12.14，或按 platform-support 文档重新验证运行时。"
            if str(error) == "WINDOWS_ASYNCIO_UNSUPPORTED_RUNTIME"
            else "请按 docs/local-use.md 检查参数、路径和工作流状态。"
        )
        print(f"LOCAL_WORKSPACE=FAIL\nERROR_CODE={error}\n提示={hint}")
        return 1
    except OperationError as error:
        print(
            "LOCAL_WORKSPACE=FAIL\nERROR_CODE="
            + error.code
            + "\n提示=请检查客户端内置浏览器连接及受支持的数据读取能力；详见 docs/local-use.md。"
        )
        return 1
    except (KeyboardInterrupt, asyncio.CancelledError):
        emit("CANCELLED")
        print("ERROR_CODE=INTERRUPTED")
        return 130
    except Exception:
        print(
            "LOCAL_WORKSPACE=FAIL\nERROR_CODE=LOCAL_OPERATION_FAILED\n提示=请按 docs/local-use.md 检查工作流状态。"
        )
        return 1
