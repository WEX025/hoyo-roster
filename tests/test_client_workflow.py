"""Shared login, host protocol and source capability regression tests."""

import asyncio
from io import BytesIO

import pytest

from hoyo_roster import cli
from hoyo_roster.auth import SessionService
from hoyo_roster.client import ClientSession, StdioPort
from hoyo_roster.errors import ClientProtocolError, LoginCancelled
from hoyo_roster.login import login
from tests.fixtures import FakePort


@pytest.fixture(autouse=True)
def no_source_delay(monkeypatch):
    from hoyo_roster.request_gate import RequestGate

    async def reserve(self, **kwargs):
        return 0

    monkeypatch.setattr(RequestGate, "reserve", reserve)


def arguments(tmp_path, *extra):
    return [
        "--storage-root",
        str(tmp_path / "results"),
        "--runtime-root",
        str(tmp_path / "runtime"),
        *extra,
    ]


def test_login_returns_same_live_client_without_identity_or_business_work(tmp_path):
    port = FakePort(authenticated=False)

    async def run():
        client = port.client()
        await client.attach()
        handoff = await login(client)
        assert handoff.session is client and handoff.user_confirmed

    asyncio.run(run())
    assert [c["method"] for c in port.calls] == ["session.attach", "login.open", "login.confirm"]
    assert not (tmp_path / "results").exists()


def test_waiting_then_cancel_never_reads_game_sources():
    port = FakePort()
    port.answers = ["waiting", "cancel"]

    async def run():
        client = port.client()
        await client.attach()
        with pytest.raises(LoginCancelled):
            await login(client)

    asyncio.run(run())
    assert [c["method"] for c in port.calls].count("login.open") == 1
    assert not any(c["method"] == "source.read" for c in port.calls)


def test_explicit_recovery_cannot_open_login_in_an_active_parallel_session(tmp_path):
    port = FakePort()

    async def run():
        async with SessionService(port.client(), tmp_path / "runtime") as session:
            session.parallel = True
            with pytest.raises(ClientProtocolError):
                await session.recover()

    asyncio.run(run())
    assert not any(c["method"].startswith("login.") for c in port.calls)


def test_same_version_waiters_share_login_and_late_failure_uses_verified_version(tmp_path):
    from hoyo_roster.errors import AuthenticationRequired
    from hoyo_roster.progress import GameProgress

    port = FakePort()

    async def expired():
        await asyncio.sleep(0)
        if not port.generation:
            raise AuthenticationRequired()
        return "recovered"

    async def run():
        async with SessionService(port.client(), tmp_path / "runtime") as session:
            results = await asyncio.gather(
                *(session.ensure_authenticated(GameProgress(game), probe=expired)
                  for game in ("zzz", "hsr"))
            )
            assert results == ["recovered", "recovered"]
            assert session.version == session.generation("zzz") == 1
            assert session.generation("hsr") == 0

    asyncio.run(run())
    assert sum(c["method"] == "login.confirm" for c in port.calls) == 1


def test_confirmed_but_still_expired_game_does_not_invalidate_peer_generations(tmp_path):
    from hoyo_roster.errors import AuthenticationRecoveryFailed, AuthenticationRequired
    from hoyo_roster.game_runtime import stops_account
    from hoyo_roster.progress import GameProgress

    async def check():
        raise AuthenticationRequired()

    async def run():
        async with SessionService(FakePort().client(), tmp_path / "runtime") as session:
            with pytest.raises(AuthenticationRecoveryFailed) as caught:
                await session.ensure_authenticated(GameProgress("zzz"), probe=check)
            assert not stops_account(caught.value, caught.value.code)
            assert session.generation("genshin") == session.generation("hsr") == 0

    asyncio.run(run())


def test_missing_adapter_reports_each_game_without_login_or_result(tmp_path, capsys):
    port = FakePort(source_reader=False)
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    output = capsys.readouterr().out
    assert output.count("ERROR_CODE=SOURCE_ADAPTER_MISSING") == 3
    assert "GAME=genshin\nGAME_STATUS=FAIL" in output
    assert "GAME=zzz\nGAME_STATUS=FAIL" in output
    assert "GAME=hsr\nGAME_STATUS=FAIL" in output
    assert output.count("FAILED_STAGE=SOURCE_CAPABILITY") == 3
    assert output.count("MISSING_SOURCE=") == 9
    assert "TASK_STATUS=FAIL" in output
    assert not (tmp_path / "results").exists()
    assert [c["method"] for c in port.calls] == ["session.attach"]


@pytest.mark.parametrize(
    "reply",
    [
        None,
        {},
        {"available": "binding"},
        {"available": ["unknown"]},
        {"available": ["binding", "binding"]},
        {"available": [None]},
    ],
)
def test_malformed_capability_response_stops_account_before_sources(reply, tmp_path, capsys):
    class BadCapabilities(FakePort):
        async def exchange(self, message):
            result = await super().exchange(message)
            if message["method"] == "source.check":
                result["result"] = reply
            return result

    port = BadCapabilities()
    assert cli.main(arguments(tmp_path), client=port.client()) == 1
    assert not any(c["method"] in {"source.read", "login.open"} for c in port.calls)
    assert "ERROR_CODE=CLIENT_PROTOCOL_ERROR" in capsys.readouterr().out
    assert not (tmp_path / "results").exists()


def test_explicit_login_works_without_source_adapter(tmp_path, capsys):
    port = FakePort(source_reader=False)
    assert cli.main(arguments(tmp_path, "--operation", "login"), client=port.client()) == 0
    assert [c["method"] for c in port.calls] == ["session.attach", "login.open", "login.confirm"]
    assert "LOGIN_STATUS=USER_CONFIRMED" in capsys.readouterr().out
    assert not (tmp_path / "results").exists()


def test_no_host_fails_before_private_paths(tmp_path, capsys):
    assert cli.main(arguments(tmp_path)) == 1
    assert "ERROR_CODE=CLIENT_BROWSER_REQUIRED" in capsys.readouterr().out
    assert not (tmp_path / "runtime").exists() and not (tmp_path / "results").exists()


@pytest.mark.parametrize("operation", ["sync", "discover"])
def test_hsr_absent_page_capability_reports_failure_without_reading_sources(
    tmp_path, operation, capsys
):
    port = FakePort(source_names={})
    assert (
        cli.main(
            arguments(tmp_path, "--game", "hsr", "--operation", operation), client=port.client()
        )
        == 1
    )
    assert not any(c["method"] in {"source.read", "login.open"} for c in port.calls)
    assert "CLIENT_SOURCE_UNAVAILABLE" in capsys.readouterr().out


@pytest.mark.parametrize("mutation", ["session", "id", "version", "error", "extra"])
def test_mismatched_or_malformed_handoff_is_rejected(mutation):
    class Bad(FakePort):
        async def exchange(self, message):
            result = await super().exchange(message)
            if message["method"] != "session.attach":
                if mutation == "error":
                    result["error"] = "unknown-private-input"
                elif mutation == "extra":
                    result["extra"] = True
                else:
                    result[mutation] = False
            return result

    async def run():
        client = Bad().client()
        await client.attach()
        with pytest.raises(ClientProtocolError):
            await client.call("login.open", {"url": "unused"})

    asyncio.run(run())


@pytest.mark.parametrize("raw", [b"", b"{}\n", b"{bad}\n", b"{}"])
def test_stdio_frames_reject_eof_and_invalid_envelopes(raw):
    async def run():
        with pytest.raises(ClientProtocolError):
            await ClientSession(StdioPort(BytesIO(raw), BytesIO())).attach()

    asyncio.run(run())


def test_same_runtime_metadata_mutex_blocks_concurrent_tasks(tmp_path):
    port_a, port_b = FakePort(), FakePort()

    async def run():
        async with SessionService(port_a.client(), tmp_path / "runtime"):
            from hoyo_roster.errors import WorkspaceError

            with pytest.raises(WorkspaceError, match="USER_WORKSPACE_BUSY"):
                async with SessionService(port_b.client(), tmp_path / "runtime"):
                    pass

    asyncio.run(run())
