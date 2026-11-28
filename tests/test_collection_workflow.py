"""Durable orchestration executes actual identity, double passes and atomic saves."""

from hashlib import sha256
import json
import os
from pathlib import Path

import pytest

from hoyo_roster import cli, collection_environment, platform_io as io
from hoyo_roster.collection_control import dispatch, config_options
from hoyo_roster.collection_environment import inventory
from hoyo_roster.collection_report import make_report
from hoyo_roster.collection_state import RunStore, fingerprint
from hoyo_roster.errors import WorkspaceError
from hoyo_roster.games import page_normalizers
from hoyo_roster.models import PAGE_GAMES
from hoyo_roster.page_snapshot import identity
from hoyo_roster.request_gate import RequestGate
from hoyo_roster.storage.common import atomic_write_metadata
from hoyo_roster.user_workspace import private_directory
from tests.test_page_workflow import PagePort, gs_detail, hsr_detail


@pytest.mark.parametrize(
    "options, parallel, interval",
    [
        ({}, True, 1000),
        ({"parallelGames": True}, True, 1000),
        ({"parallelGames": False}, False, 2000),
        ({"crossGameIntervalMs": 1500}, True, 1500),
        ({"crossGameIntervalMs": 2000}, True, 2000),
    ],
)
def test_new_workflow_scheduling_defaults_and_overrides(options, parallel, interval):
    config = config_options(options)
    assert config["parallel_games"] is parallel
    assert config["cross_game_interval_ms"] == interval


def saved_checkpoints(store, *, nickname="Synthetic", synced_at="2026-01-01T00:00:10Z"):
    """Write only the artifacts consumed by the report, without running collection."""
    started, closed = "2026-01-01T00:00:00Z", "2026-01-01T00:00:10Z"
    profile = {"uid": "123456789", "nickname": nickname, "region": "Synthetic region"}
    normalizers = page_normalizers()
    details = {
        "genshin": normalizers["genshin"](gs_detail()),
        "zzz": normalizers["zzz"](
            {
                "name": "Alpha",
                "display_name": "Synthetic agent",
                "current_weapon": "EMPTY",
                "current_skills": "当前技能等级\n02\n03\n04\n05\n06\n07",
                "current_discs": "当前装备驱动盘\n尚未装备驱动盘",
            }
        ),
        "hsr": normalizers["hsr"](hsr_detail()),
    }
    with store.edit() as value:
        value["created_at"] = started
        value["version"] = {"source_sha": "synthetic", "package_digest": "synthetic-package"}
        value["attempts"] = [
            {
                "number": 1,
                "started_at": started,
                "closed_at": closed,
                "outcome": "PASS",
            }
        ]
        for game, detail in details.items():
            path = private_directory(store.root / "results" / game) / "snapshot.json"
            atomic_write_metadata(
                path,
                {
                    "format": "hoyo-roster-page-v1",
                    "game": game,
                    "state": "partial",
                    "scope": "rendered-owned-characters",
                    "profile": profile,
                    "synced_at": synced_at,
                    "roster": [{"name": "Alpha", "level": detail.get("level", 90)}],
                    "details": [detail],
                },
            )
            value["pinned"][game] = fingerprint(identity(profile, game))
            value["completed"][game] = {
                "snapshot": path.relative_to(store.root).as_posix(),
                "sha256": sha256(path.read_bytes()).hexdigest(),
                "attempt": 1,
                "verified_attempt": 1,
                "committed_at": closed,
                "double_pass": True,
            }


@pytest.fixture
def baseline_run(tmp_path):
    store = RunStore.create(
        tmp_path / "baseline",
        config_options({"crossGameIntervalMs": 2000}),
        {"pid": io.launch_parent_pid(), "token": "baseline"},
    )
    saved_checkpoints(store)
    make_report(store, normalizers=page_normalizers())
    with store.edit() as value:
        store.phase(value, "SUCCEEDED")
    return store


def test_report_times_startup_through_the_last_snapshot_write(baseline_run):
    with baseline_run.edit() as value:
        value["created_at"] = "2025-12-31T23:59:55Z"
        for game, second in [("genshin", 7), ("zzz", 8), ("hsr", 6)]:
            value["completed"][game]["committed_at"] = f"2026-01-01T00:00:0{second}Z"

    report = make_report(baseline_run, normalizers=page_normalizers())
    assert report["time_to_write_seconds"] == 13
    assert report["collection_seconds"] == 10
    assert report["workflow_seconds"] > report["time_to_write_seconds"]


@pytest.mark.parametrize("damage", ["two-games", "flat-logs", "snapshot", "report"])
def test_bad_baseline_rejected_before_workflow_creation(tmp_path, baseline_run, damage):
    baseline = baseline_run.root
    if damage == "flat-logs":
        baseline = private_directory(tmp_path / "experimental")
        atomic_write_metadata(baseline / "result.json", {"code": 0})
    elif damage == "two-games":
        with baseline_run.edit() as value:
            del value["completed"]["hsr"]
    elif damage == "snapshot":
        snapshot = baseline / baseline_run.read()["completed"]["hsr"]["snapshot"]
        atomic_write_metadata(snapshot, {"changed": True})
    else:
        (baseline / "report" / "summary.json").unlink()
    directory = tmp_path / "current"
    with pytest.raises(WorkspaceError, match="^WORKFLOW_BASELINE_INVALID$"):
        dispatch(
            {
                "action": "create",
                "directory": str(directory),
                "options": {"baseline": str(baseline)},
                "owner": {"pid": 0, "token": "current"},
            }
        )
    assert not directory.exists()


@pytest.mark.parametrize("nickname,same_data", [("Synthetic", True), ("Changed", False)])
def test_report_uses_pinned_baseline_even_if_original_artifacts_go_away(
    tmp_path, baseline_run, nickname, same_data
):
    assert make_report(baseline_run, normalizers=page_normalizers())["collection_seconds"] == 10
    directory = tmp_path / "current"
    dispatch(
        {
            "action": "create",
            "directory": str(directory),
            "options": {"baseline": str(baseline_run.root), "crossGameIntervalMs": 2000},
            "owner": {"pid": io.launch_parent_pid(), "token": "current"},
        }
    )
    store = RunStore(directory)
    stamp = store.read()["config"]["baseline"]
    assert set(stamp) == {
        "source_sha",
        "data_digest",
        "collection_seconds",
        "time_to_write_seconds",
    }
    baseline_run.root.rename(tmp_path / "moved-baseline")
    saved_checkpoints(store, nickname=nickname, synced_at="2026-01-02T00:00:10Z")
    comparison = make_report(store, normalizers=page_normalizers())["comparison"]
    assert comparison["baseline_seconds"] == 10
    assert comparison["baseline_time_to_write_seconds"] == 10
    assert comparison["saved_time_to_write_seconds"] == 0
    assert comparison["same_source"] is True
    assert comparison["data_equal"] is same_data


@pytest.fixture
def prepared(tmp_path, monkeypatch):
    async def reserve(self, **kwargs):
        return 0

    monkeypatch.setattr(RequestGate, "reserve", reserve)
    # The synthetic Python port has no host timing events.
    config = config_options({"runtimeRoot": str(tmp_path / "runtime"), "crossGameIntervalMs": 2000})
    store = RunStore.create(
        tmp_path / "run", config, {"pid": io.launch_parent_pid(), "token": "synthetic"}
    )
    digest = sha256(
        json.dumps(
            inventory(__import__("pathlib").Path(config["package_directory"])), sort_keys=True
        ).encode()
    ).hexdigest()
    with store.edit() as value:
        value["version"] = {"source_sha": "synthetic", "package_digest": digest}
        store.phase(value, "WAITING_BROWSER")
    dispatch({"action": "begin", "directory": str(store.root), "token": "synthetic"})
    return store


def collect(store, port):
    return cli.main(
        [
            "--game",
            "all",
            "--client-stdio",
            "--collection-run",
            str(store.root),
            "--storage-root",
            str(store.root / "results"),
            "--runtime-root",
            store.read()["config"]["runtime_root"],
        ],
        client=port.client(),
    )


def reconnect(store):
    with store.edit() as value:
        value["owner"]["pid"] = 0
        value["attempts"][-1]["worker_pid"] = None  # the interrupted worker has exited
    store.claim({"pid": io.launch_parent_pid(), "token": "synthetic"})
    with store.edit() as value:
        store.phase(value, "WAITING_BROWSER")
    dispatch({"action": "begin", "directory": str(store.root), "token": "synthetic"})


@pytest.mark.parametrize("record_metrics", [False, True])
def test_automatic_validation_and_report_require_actual_commits(prepared, capsys, record_metrics):
    assert collect(prepared, PagePort()) == 0
    events = capsys.readouterr().out.splitlines()
    value = prepared.read()
    assert set(value["completed"]) == set(PAGE_GAMES)
    assert all(c["double_pass"] for c in value["completed"].values())
    if record_metrics:
        rows = []
        for sequence, event in enumerate(e for e in events if e.startswith("PAGE_SOURCE=")):
            game, operation = event.split("=", 1)[1].split(":")
            # Only the two roster reads in each pass overlap, by 5 ms each.
            start = 0 if not rows else rows[-1]["started"] + 20
            rows.append(
                dict(
                    kind="browser_metric",
                    operation="source.read",
                    source="page:" + operation,
                    game=game,
                    started=start,
                    duration_ms=10,
                )
            )
        roster_rows = [row for row in rows if row["source"] == "page:roster"]
        for a, b in zip(
            [r for r in roster_rows if r["game"] == "genshin"],
            [r for r in roster_rows if r["game"] == "zzz"],
        ):
            b["started"] = a["started"] + 5
        log = prepared.root / "attempts/0001/events.jsonl"
        log.write_text("".join(json.dumps(row) + "\n" for row in rows))
        io.set_private(log, 0o600)
    atomic_write_metadata(
        prepared.root / "attempts/0001/result.json",
        {
            "code": 0,
            "errorCode": None,
            "crossGameIntervalMs": value["config"]["cross_game_interval_ms"],
            "events": events,
        },
    )
    for action, expected in [
        ("finish", "VERIFYING"),
        ("verify", "REPORTING"),
        ("report", "SUCCEEDED"),
    ]:
        response = dispatch(
            {"action": action, "directory": str(prepared.root), "token": "synthetic"}
        )
        assert response["status"]["state"] == expected
        assert response["status"]["gameStates"] == dict.fromkeys(PAGE_GAMES, "COMPLETED")
    summary = json.loads((prepared.root / "report/summary.json").read_text())
    assert len(summary["games"]) == len(PAGE_GAMES)
    report_text = (prepared.root / "report/summary.md").read_text(encoding="utf-8")
    assert f"{len(PAGE_GAMES)} 款游戏均通过" in report_text
    assert summary["collection_modes"] == ["PARALLEL"]
    assert summary["cross_game_interval_ms"] == 2000
    assert summary["login_wait_seconds"] == 0
    assert summary["save_seconds_recorded"] > 0
    assert summary["metrics_complete"] == record_metrics
    assert summary["roster_detail_overlap_seconds_recorded"] == (0.01 if record_metrics else 0)
    if record_metrics:
        assert summary["source_active_seconds_recorded"] == (10 * len(rows) - 10) / 1000
    assert "123456789" not in json.dumps(summary)
    assert (prepared.root / "workflow-steps.md").is_file()


def test_status_preserves_independent_states_and_closes_interrupted_attempt(prepared):
    request = {"directory": str(prepared.root), "token": "synthetic"}
    states = {"genshin": "FAILED", "zzz": "COLLECTING", "hsr": "CHECKING_IDENTITY"}
    assert (
        dispatch({**request, "action": "observe", "gameStates": states})["status"]["gameStates"]
        == states
    )
    assert dispatch({**request, "action": "inspect"})["status"]["gameStates"] == states
    stopped = dispatch({**request, "action": "cancel"})
    assert stopped["status"]["gameStates"] == {
        "genshin": "FAILED",
        "zzz": "CANCELLED",
        "hsr": "CANCELLED",
    }


def test_reconnect_reuses_committed_game_after_fresh_identity_only(prepared):
    first = PagePort()
    first.fail_at[("zzz", "page:roster", 1)] = "SOURCE_DATA_INVALID"
    assert collect(prepared, first) == 1
    assert set(prepared.read()["completed"]) == {"genshin", "hsr"}
    original = dict(prepared.read()["completed"]["genshin"])
    reconnect(prepared)
    second = PagePort()
    assert collect(prepared, second) == 0
    for game in ("genshin", "hsr"):
        assert second.counts[game, "page:identity"] == 1
        assert second.counts[game, "page:roster"] == 0
    assert second.counts[("zzz", "page:roster")] == 2
    now = prepared.read()["completed"]["genshin"]
    assert now["sha256"] == original["sha256"] and now["attempt"] == 1
    assert now["verified_attempt"] == 2


@pytest.mark.parametrize("damage", ["account", "snapshot"])
def test_reconnect_stops_on_account_or_snapshot_change_before_more_collection(prepared, damage):
    assert collect(prepared, PagePort()) == 0
    reconnect(prepared)
    if damage == "snapshot":
        file = io.filesystem_path(
            prepared.root / prepared.read()["completed"]["genshin"]["snapshot"]
        )
        value = json.loads(file.read_text())
        value["profile"]["nickname"] = "Changed synthetic"
        atomic_write_metadata(file, value)
    port = PagePort()
    if damage == "account":
        port.uid = "987654321"
    assert collect(prepared, port) == 1
    assert port.counts[("genshin", "page:roster")] == 0
    # Parallel peers may already be checking identity; neither may collect a roster.
    assert port.counts[("zzz", "page:roster")] == 0


def test_no_resume_while_another_controller_or_worker_is_alive(prepared):
    with pytest.raises(WorkspaceError, match="WORKFLOW_BUSY"):
        prepared.claim({"pid": os.getpid(), "token": "different"})
    with prepared.edit() as value:
        value["owner"]["pid"] = 0
        value["attempts"][-1]["worker_pid"] = os.getpid()
    with pytest.raises(WorkspaceError, match="WORKFLOW_WORKER_STILL_RUNNING"):
        prepared.claim({"pid": os.getpid(), "token": "different"})


def test_failed_verification_cannot_publish_success(prepared):
    with prepared.edit() as value:
        prepared.phase(value, "VERIFYING")
    with pytest.raises(WorkspaceError, match="WORKFLOW_CHECKPOINT_MISSING"):
        dispatch({"action": "verify", "directory": str(prepared.root), "token": "synthetic"})
    assert not (prepared.root / "report/summary.json").exists()


def test_terminal_cancel_and_retry_rules(prepared):
    for action in ["cancel", "cancel"]:
        response = dispatch(
            {"action": action, "directory": str(prepared.root), "token": "synthetic"}
        )
        assert response["status"]["state"] == "CANCELLED"
    dispatch({"action": "retry", "directory": str(prepared.root), "token": "synthetic"})
    dispatch(
        {
            "action": "fail",
            "directory": str(prepared.root),
            "token": "synthetic",
            "error": "WRONG_ACCOUNT",
        }
    )
    with pytest.raises(WorkspaceError, match="WORKFLOW_RETRY_FORBIDDEN"):
        dispatch({"action": "retry", "directory": str(prepared.root), "token": "synthetic"})


def test_prepare_rejects_dirty_source_before_install_or_browser(prepared, monkeypatch):
    # Exercise a source checkout even when the suite imports the installed wheel.
    # Git is mocked below, so this synthetic repository need not exist on disk.
    with prepared.edit() as value:
        value["config"]["repository"] = str(prepared.root.parent / "repository")
    calls = []

    def command(args, **kwargs):
        calls.append(args)
        return " M synthetic.py\n"

    monkeypatch.setattr(collection_environment, "command", command)
    with pytest.raises(WorkspaceError, match="WORKFLOW_SOURCE_DIRTY"):
        collection_environment.prepare(prepared)
    assert len(calls) == 1 and calls[0][-2:] == ["status", "--porcelain"]


def test_prepare_detects_unwritable_runtime_before_installation(prepared, monkeypatch):
    with prepared.edit() as value:
        value["config"]["repository"] = None

    def denied(*args):
        raise PermissionError()

    with monkeypatch.context() as failing:
        failing.setattr(io, "temporary_file", denied)
        failing.setattr(
            collection_environment, "inventory", lambda _: pytest.fail("late preflight")
        )
        with pytest.raises(WorkspaceError, match="RUNTIME_NOT_WRITABLE"):
            collection_environment.prepare(prepared)

    request = {"directory": str(prepared.root), "token": "synthetic"}
    dispatch({**request, "action": "fail", "error": "RUNTIME_NOT_WRITABLE"})
    dispatch({**request, "action": "retry"})
    assert dispatch({**request, "action": "prepare"})["status"]["state"] == "WAITING_BROWSER"


def test_worker_rejects_a_changed_package_before_browser_access(prepared):
    with prepared.edit() as value:
        value["version"]["package_digest"] = "0" * 64
    port = PagePort()
    assert collect(prepared, port) == 1
    assert port.calls == []


def test_preparation_updates_once_repairs_only_when_needed_and_rechecks(
    prepared, tmp_path, monkeypatch
):
    package = tmp_path / "public-package"
    package.mkdir()
    (package / "entry.mjs").write_text("// synthetic public code\n")
    expected = inventory(package)
    with prepared.edit() as value:
        value["version"] = None
        value["config"].update(
            package_directory=str(package),
            repository=str(tmp_path / "repo"),
            update=True,
            installation_artifact=str(tmp_path / "synthetic.whl"),
        )
    commands, installed = [], False

    def command(args, **kwargs):
        nonlocal installed
        commands.append(args)
        if args[0] == "git":
            if args[-4:] == ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]:
                return "origin/main\n"
            return "synthetic\n" if args[-2:] == ["rev-parse", "HEAD"] else ""
        if "pip" in args:
            environment = kwargs["env"]
            temporary = Path(environment["TEMP"])
            assert temporary == io.filesystem_path(prepared.root / "preparation-temp")
            assert environment["TMP"] == environment["TMPDIR"] == str(temporary)
            assert io.private(temporary)
            installed = True
            return ""
        return json.dumps(expected if installed else {})

    monkeypatch.setattr(collection_environment, "command", command)
    version = collection_environment.prepare(prepared)
    assert version["installation_repaired"]
    assert [c[3] for c in commands if c[0] == "git"] == [
        "status",
        "rev-parse",
        "fetch",
        "merge",
        "rev-parse",
    ]
    assert len([c for c in commands if "pip" in c]) == 1
    with prepared.edit() as value:
        value["version"] = version
    commands.clear()
    assert not collection_environment.prepare(prepared)["installation_repaired"]
    assert all("pip" not in c and "fetch" not in c for c in commands)


def test_worker_rejects_unrelated_launch_parent_before_reading(prepared):
    with prepared.edit() as value:
        value["owner"]["pid"] = os.getpid()
    port = PagePort()
    assert collect(prepared, port) == 1
    assert port.calls == []
