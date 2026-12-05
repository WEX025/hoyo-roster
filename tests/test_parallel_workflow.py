"""Concurrent page tasks retain identity, two passes, recovery and protocol correlation."""

import asyncio
import json
import os
import threading

import pytest

from hoyo_roster import cli
from hoyo_roster.client import ClientSession, StdioPort
from hoyo_roster.errors import ClientProtocolError
from hoyo_roster.models import PAGE_GAMES
from tests.test_page_workflow import PagePort, arguments, snapshots


@pytest.fixture(autouse=True)
def no_delays(monkeypatch):
    from hoyo_roster.request_gate import RequestGate

    async def reserve(self, **kwargs):
        return 0

    monkeypatch.setattr(RequestGate, "reserve", reserve)


@pytest.mark.parametrize(
    "options, expected",
    [
        ([], 1000),
        (["--cross-game-interval-ms", "2000"], 2000),
        (["--game", "genshin"], 2000),
        (["--no-parallel-games"], 2000),
        (["--operation", "discover"], 2000),
    ],
)
def test_worker_selects_interval_for_actual_operation(tmp_path, monkeypatch, options, expected):
    from hoyo_roster.request_gate import RequestGate

    observed = set()

    async def observe(gate, **kwargs):
        observed.add(gate.cross_game_interval_ms)
        return 0

    monkeypatch.setattr(RequestGate, "reserve", observe)
    assert cli.main(arguments(tmp_path, *options), client=PagePort().client()) == 0
    assert observed == {expected}


class ConcurrentPort(PagePort):
    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.active = set()
        self.peak = 0

    async def exchange(self, message):
        game = message["params"].get("game")
        if message["method"] != "source.read":
            return await super().exchange(message)
        assert game not in self.active
        self.active.add(game)
        self.peak = max(self.peak, len(self.active))
        try:
            await asyncio.sleep(0.002 if game == "genshin" else 0.001)
            return await super().exchange(message)
        finally:
            self.active.remove(game)


class GameLoginPort(ConcurrentPort):
    def __init__(self):
        super().__init__()
        self.expired_games = set()
        self.expire_game_at = set()

    def source_error(self, game, source):
        error = super().source_error(game, source)
        if (game, source, self.counts[game, source]) in self.expire_game_at:
            self.expired_games.add(game)
        return "AUTHENTICATION_REQUIRED" if game in self.expired_games else error

    async def exchange(self, message):
        result = await super().exchange(message)
        if message["method"] == "login.confirm" and result["result"] == "completed":
            self.expired_games.discard(self.login_game)
        return result


@pytest.mark.parametrize(
    "flags, peak", [((), 3), (("--parallel-games",), 3), (("--no-parallel-games",), 1)]
)
def test_default_parallel_and_explicit_serial_save_two_complete_passes(
    tmp_path, capsys, flags, peak
):
    port = ConcurrentPort()
    assert cli.main(arguments(tmp_path, *flags), client=port.client()) == 0
    assert port.peak == peak
    assert len(snapshots(tmp_path)) == 3
    for game in PAGE_GAMES:
        assert port.counts[game, "page:roster"] == 2
        assert port.counts[game, "page:detail"] == 2
    assert "TASK_STATUS=PASS" in capsys.readouterr().out


@pytest.mark.parametrize("changed", [False, True])
def test_parallel_recovery_restarts_only_the_affected_game_and_rechecks_identity(tmp_path, changed, capsys):
    port = GameLoginPort()
    port.expire_game_at.add(("zzz", "page:detail", 1))
    port.login_changes_account = changed
    assert cli.main(arguments(tmp_path, "--parallel-games"), client=port.client()) == int(changed)
    assert sum(c["method"] == "login.confirm" for c in port.calls) == 1
    assert [c["params"] for c in port.calls if c["method"] == "login.open"] == [{"game": "zzz"}]
    if changed:
        assert all(p.parent.parent.name != "zzz" for p in snapshots(tmp_path))
    else:
        assert len(snapshots(tmp_path)) == 3
        output = capsys.readouterr().out.splitlines()
        assert [line for line in output if line.startswith("COLLECTION_MODE=")] == [
            "COLLECTION_MODE=PARALLEL"
        ]
        for game in PAGE_GAMES:
            states = [
                line.split(":")[1] for line in output if line.startswith(f"GAME_STATE={game}:")
            ]
            expected = ["CHECKING_IDENTITY", "COLLECTING"]
            if game == "zzz":
                expected += ["WAITING_LOGIN", "CHECKING_IDENTITY", "COLLECTING"]
            assert states == [*expected, "COMPLETED"]
        assert port.counts["genshin", "page:roster"] == 2
        assert port.counts["zzz", "page:roster"] == 3


def test_parallel_recovery_does_not_reuse_confirmation_for_another_expiry(tmp_path):
    port = GameLoginPort()
    for n in [1, 2]:
        port.expire_game_at.add(("zzz", "page:detail", n))
    assert cli.main(arguments(tmp_path, "--parallel-games"), client=port.client()) == 1
    assert sum(c["method"] == "login.confirm" for c in port.calls) == 1


def test_local_recheck_leaves_active_peer_running(tmp_path):
    class LocalExpiry(ConcurrentPort):
        def __init__(self):
            super().__init__()
            self.peer_reading = asyncio.Event()
            self.probe_finished = asyncio.Event()
            self.peer_finished = False

        async def exchange(self, message):
            params = message["params"]
            if (
                params.get("game") == "genshin"
                and params.get("source") == "page:roster"
                and not self.peer_finished
            ):
                self.peer_reading.set()
                await asyncio.wait_for(self.probe_finished.wait(), 2)
                self.peer_finished = True
            if params.get("game") == "zzz" and params.get("source") == "page:detail":
                await asyncio.wait_for(self.peer_reading.wait(), 2)
            result = await super().exchange(message)
            if params.get("game") == "zzz" and params.get("recheck"):
                self.probe_finished.set()
            return result

    port = LocalExpiry()
    port.fail_at["zzz", "page:detail", 1] = "AUTHENTICATION_REQUIRED"
    assert cli.main(arguments(tmp_path), client=port.client()) == 0
    assert port.peer_finished and len(snapshots(tmp_path)) == 3
    assert port.counts["genshin", "page:roster"] == 2
    assert port.counts["zzz", "page:roster"] == 3
    assert not any(c["method"].startswith("login.") for c in port.calls)


def test_healthy_identity_with_persistent_denial_only_fails_that_game(tmp_path):
    port = ConcurrentPort()
    for n in (1, 2):
        port.fail_at["zzz", "page:detail", n] = "AUTHENTICATION_REQUIRED"
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    assert {p.parent.parent.name for p in snapshots(tmp_path)} == {"genshin", "hsr"}
    assert port.counts["genshin", "page:detail"] == 2
    assert port.counts["zzz", "page:detail"] == 2
    assert not any(c["method"].startswith("login.") for c in port.calls)


def test_initial_login_precedes_three_double_passes_and_preserves_parallelism(tmp_path, capsys):
    port = ConcurrentPort(authenticated=False)
    assert cli.main(arguments(tmp_path), client=port.client()) == 0
    output = capsys.readouterr().out
    assert output.count("COLLECTION_MODE=PARALLEL") == 1
    assert sum(c["method"] == "login.confirm" for c in port.calls) == 1
    confirm = next(i for i, c in enumerate(port.calls) if c["method"] == "login.confirm")
    reads = [c["params"] for c in port.calls if c["method"] == "source.read"]
    assert all(
        c["params"].get("source", "page:identity") == "page:identity" for c in port.calls[:confirm]
    )
    after = [c["params"] for c in port.calls[confirm:] if c["method"] == "source.read"]
    for game in PAGE_GAMES:
        sources = [c["source"] for c in after if c["game"] == game]
        assert sources[0] == "page:identity"
        assert sources.count("page:roster") == 2
    assert sum(c["source"] == "page:roster" for c in reads) == 2 * len(PAGE_GAMES)


def test_repeated_startup_auth_failure_stops_unverified_game(tmp_path):
    port = GameLoginPort()
    for n in (1, 3):
        port.expire_game_at.add(("zzz", "page:identity", n))
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    assert sum(c["method"] == "login.confirm" for c in port.calls) == 1
    assert port.counts["zzz", "page:roster"] == 0


def test_startup_login_requires_fresh_identity_before_that_game_collects(tmp_path):
    port = GameLoginPort()
    port.expire_game_at.add(("zzz", "page:identity", 1))
    port.fail_at["zzz", "page:identity", 3] = "SOURCE_DATA_INVALID"
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    assert port.counts["zzz", "page:roster"] == 0


@pytest.mark.parametrize(
    ("slow", "fast"), [("genshin", "hsr"), ("hsr", "genshin"), ("zzz", "genshin")]
)
def test_fast_game_commits_before_peer_finishes_first_identity(tmp_path, slow, fast, capsys):
    class DelayedIdentity(ConcurrentPort):
        async def exchange(self, message):
            params = message["params"]
            if (
                params.get("game") == slow
                and params.get("source") == "page:identity"
                and not self.counts[slow, "page:identity"]
            ):
                async with asyncio.timeout(2):
                    while fast not in {p.parent.parent.name for p in snapshots(tmp_path)}:
                        await asyncio.sleep(0.001)
                assert self.counts[fast, "page:roster"] == self.counts[fast, "page:detail"] == 2
            return await super().exchange(message)

    assert cli.main(arguments(tmp_path), client=DelayedIdentity().client()) == 0
    events = capsys.readouterr().out.splitlines()
    assert events.index(f"GAME_STATE={fast}:COMPLETED") < events.index(
        f"GAME_STATE={slow}:COLLECTING"
    )
    for game in (fast, slow):
        assert [e.split(":")[1] for e in events if e.startswith(f"GAME_STATE={game}:")] == [
            "CHECKING_IDENTITY",
            "COLLECTING",
            "COMPLETED",
        ]


def test_healthy_games_finish_while_another_waits_for_login(tmp_path, capsys):
    class DelayedLogin(GameLoginPort):
        async def exchange(self, message):
            if message["method"] == "login.confirm":
                async with asyncio.timeout(2):
                    while {p.parent.parent.name for p in snapshots(tmp_path)} != {"genshin", "hsr"}:
                        await asyncio.sleep(0.001)
            return await super().exchange(message)

    port = DelayedLogin()
    port.expired_games.add("zzz")
    assert cli.main(arguments(tmp_path), client=port.client()) == 0
    events = capsys.readouterr().out.splitlines()
    assert events.index("GAME_STATE=genshin:COMPLETED") < events.index("PROGRESS=LOGIN_COMPLETED")
    assert events.index("GAME_STATE=hsr:COMPLETED") < events.index("PROGRESS=LOGIN_COMPLETED")
    assert sum(c["method"] == "login.confirm" for c in port.calls) == 1
    assert len(snapshots(tmp_path)) == 3


@pytest.mark.parametrize("shared_login", [False, True])
def test_other_expired_game_refreshes_before_requesting_its_own_login(tmp_path, shared_login):
    class QueuedLogin(GameLoginPort):
        def __init__(self):
            super().__init__()
            self.zzz_login = asyncio.Event()
            self.hsr_probe = asyncio.Event()

        async def exchange(self, message):
            method, params = message["method"], message["params"]
            if method == "source.read" and params["game"] == "hsr":
                await asyncio.wait_for(self.zzz_login.wait(), 2)
                if params.get("recheck") and not self.generation:
                    result = await super().exchange(message)
                    self.hsr_probe.set()
                    return result
            if method == "login.open" and params["game"] == "zzz":
                self.zzz_login.set()
            if method == "login.confirm" and self.login_game == "zzz":
                await asyncio.wait_for(self.hsr_probe.wait(), 2)
                if shared_login:
                    self.expired_games.discard("hsr")
            return await super().exchange(message)

    port = QueuedLogin()
    port.expired_games.update(("zzz", "hsr"))
    assert cli.main(arguments(tmp_path), client=port.client()) == 0
    opened = [call["params"]["game"] for call in port.calls if call["method"] == "login.open"]
    assert opened == (["zzz"] if shared_login else ["zzz", "hsr"])
    assert len(snapshots(tmp_path)) == 3


def test_new_identity_cannot_commit_before_active_pinned_peer_revalidates(tmp_path):
    class ChangedAccount(GameLoginPort):
        def __init__(self):
            super().__init__()
            self.genshin_in_roster = asyncio.Event()
            self.zzz_checked_final_identity = asyncio.Event()

        async def exchange(self, message):
            method, params = message["method"], message["params"]
            if method == "login.confirm":
                await asyncio.wait_for(self.genshin_in_roster.wait(), 2)
            if method == "source.read" and params["game"] == "hsr":
                await asyncio.wait_for(self.zzz_checked_final_identity.wait(), 2)
            if method == "source.read" and params["game"] == "genshin" and params["source"] == "page:roster":
                self.genshin_in_roster.set()
                await asyncio.wait_for(self.zzz_checked_final_identity.wait(), 2)
            result = await super().exchange(message)
            if method == "source.read" and params["game"] == "zzz" and params["source"] == "page:identity":
                if self.counts["zzz", "page:identity"] == 5:
                    self.zzz_checked_final_identity.set()
            return result

    port = ChangedAccount()
    port.expired_games.add("zzz")
    port.login_changes_account = True
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    assert port.zzz_checked_final_identity.is_set()
    assert all(p.parent.parent.name != "zzz" for p in snapshots(tmp_path))


def test_game_local_startup_failure_leaves_healthy_peer_running(tmp_path, capsys):
    port = ConcurrentPort()
    port.fail_at["zzz", "page:identity", 1] = "SOURCE_DATA_INVALID"
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    assert port.counts["genshin", "page:roster"] == 2
    assert {p.parent.parent.name for p in snapshots(tmp_path)} == {"genshin", "hsr"}
    events = capsys.readouterr().out.splitlines()
    assert "GAME_STATE=zzz:FAILED" in events
    assert "GAME_STATE=zzz:COLLECTING" not in events
    assert events.count("GAME_STATE=genshin:COMPLETED") == 1


def test_completed_game_is_preserved_when_peer_needs_recovery(tmp_path):
    class LateExpiry(ConcurrentPort):
        async def exchange(self, message):
            if (
                message["method"] == "source.read"
                and message["params"]["game"] == "zzz"
                and message["params"]["source"] == "page:roster"
                and not self.counts["zzz", "page:roster"]
            ):
                while "genshin" not in {p.parent.parent.name for p in snapshots(tmp_path)}:
                    await asyncio.sleep(0.001)
            return await super().exchange(message)

    port = LateExpiry()
    port.expire_at.add(("zzz", "page:roster", 1))
    assert cli.main(arguments(tmp_path, "--parallel-games"), client=port.client()) == 0
    assert port.counts["genshin", "page:roster"] == 2
    assert len(snapshots(tmp_path)) == 3


@pytest.mark.parametrize("bad_id", [False, True])
def test_private_pipe_routes_out_of_order_replies_and_rejects_unknown_ids(bad_id):
    # Exercise the production private-pipe transport. Windows socket.makefile
    # exposes a WinSock handle, not the CRT descriptor required by os.read.
    incoming_fd, writer_fd = os.pipe()
    reader_fd, outgoing_fd = os.pipe()
    reader, writer = os.fdopen(reader_fd, "rb"), os.fdopen(writer_fd, "wb")
    incoming, outgoing = os.fdopen(incoming_fd, "rb"), os.fdopen(outgoing_fd, "wb")

    def respond():
        requests = [json.loads(incoming.readline()) for _ in range(2)]
        for request in reversed(requests):
            outgoing.write(
                json.dumps(
                    {
                        "version": 1,
                        "id": 99 if bad_id else request["id"],
                        "session": "a" * 32,
                        "result": request["id"],
                        "error": None,
                    }
                ).encode()
                + b"\n"
            )
            outgoing.flush()

    thread = threading.Thread(target=respond, daemon=True)
    thread.start()

    async def run():
        client = ClientSession(StdioPort(reader, writer))
        client.session_ref = "a" * 32
        result = await asyncio.gather(
            client.call("source.read"), client.call("source.read"), return_exceptions=True
        )
        if bad_id:
            assert all(isinstance(x, ClientProtocolError) for x in result)
        else:
            assert result == [1, 2]

    try:
        asyncio.run(run())
        thread.join(timeout=1)
        assert not thread.is_alive()
    finally:
        for stream in [outgoing, writer, incoming, reader]:
            stream.close()


def test_two_healthy_auth_probes_do_not_block_each_other():
    from hoyo_roster.auth import SessionService
    from hoyo_roster.progress import GameProgress

    async def run():
        session = SessionService(ConcurrentPort().client())
        session.parallel = True
        entered, release = asyncio.Event(), asyncio.Event()

        async def slow():
            entered.set()
            await release.wait()
            return "slow"

        async def fast():
            return "fast"

        pending = asyncio.create_task(session.ensure_authenticated(GameProgress("zzz"), probe=slow))
        await entered.wait()
        try:
            assert await asyncio.wait_for(session.ensure_authenticated(GameProgress("hsr"), probe=fast), 1) == "fast"
            assert not pending.done()
        finally:
            release.set()
            assert await pending == "slow"
        assert session.version == 0

    asyncio.run(run())
