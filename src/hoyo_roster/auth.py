"""Shared client session lifetime and request scheduling, with no browser ownership."""

from __future__ import annotations

import asyncio
import errno
from pathlib import Path

import portalocker

from . import paths, platform_io as io
from .client import ClientSession
from .config import Settings
from .errors import (
    AuthenticationRecoveryFailed,
    AuthenticationRequired,
    ClientSourceUnavailable,
    OperationError,
    WrongAccount,
    WorkspaceError,
    ClientProtocolError,
)
from .models import PAGE_GAMES
from .login import login
from .request_gate import RequestGate
from .storage.common import secure_private_directory, MetadataError

MODULE_ROOT = Path(__file__).resolve().parent


def runtime_scope(value: Path | None = None) -> Path:
    root = (value if value is not None else paths.default_private_root()).expanduser()
    if not root.is_absolute():
        raise WorkspaceError("INVALID_RUNTIME_ROOT")
    if io.WINDOWS and str(root).startswith("\\\\"):
        raise WorkspaceError("UNSUPPORTED_PRIVATE_FILESYSTEM")
    try:
        io.check_components(root)
        resolved = root.resolve()
        repository = paths.project_repository()
        if (
            paths.containing_repository(resolved) is not None
            or (repository is not None and repository.is_relative_to(resolved))
            or resolved.is_relative_to(MODULE_ROOT)
            or MODULE_ROOT.is_relative_to(resolved)
        ):
            raise WorkspaceError("UNSAFE_RUNTIME_ROOT")
        return secure_private_directory(secure_private_directory(root) / "client-runtime-v1")
    except (MetadataError, io.UnsafePath, OSError) as error:
        cause = error.__cause__ if isinstance(error, MetadataError) else error
        if isinstance(cause, OSError) and cause.errno in {errno.EACCES, errno.EPERM, errno.EROFS}:
            raise WorkspaceError("RUNTIME_NOT_WRITABLE") from None
        raise WorkspaceError("UNSAFE_PRIVATE_DIRECTORY") from None


class SessionService:
    """Borrow one attached client session. Never close it or create authentication files."""

    def __init__(self, client: ClientSession, root: Path | None = None):
        self.client = client
        self.root = root
        self.version = 0
        self._generations = dict.fromkeys(PAGE_GAMES, 0)
        self._auth_lock = asyncio.Lock()
        self._verification_lock = asyncio.Lock()
        self._checks = {}
        self._pinned_versions = {}
        self._verified_versions = {}
        self._finished = {}
        self._account_failure = None
        self._identity_changed = asyncio.Event()
        self._lock = None
        self.parallel = False

    async def __aenter__(self):
        # Prove a real host connection before selecting any private runtime paths.
        await self.client.attach()
        self.scope = runtime_scope(self.root)
        self.gate = RequestGate(Settings(external_root=self.scope))
        self._lock = io.exclusive_lock(self.scope / "session.lock")
        try:
            self._lock.__enter__()
        except portalocker.exceptions.LockException:
            raise WorkspaceError("USER_WORKSPACE_BUSY") from None
        return self

    async def __aexit__(self, *exc):
        # The host owns browser/page retention even on cancellation or failure.
        self._lock.__exit__(*exc)

    def generation(self, game):
        return self._generations[game]

    def stop_account(self, error):
        if self._account_failure is None:
            self._account_failure = error
            self._signal_identity_change()

    def check_account(self):
        if self._account_failure is not None:
            raise self._account_failure

    async def call_source(self, method, params, *, generation):
        self.check_account()
        game = params["game"]
        if generation != self.generation(game):
            raise AuthenticationRequired()
        result = await self.client.call(method, {**params, "generation": generation})
        self.check_account()
        if generation != self.generation(game):
            raise AuthenticationRequired()
        return result

    async def identity(self, progress, check, *, probe):
        """Let each game supply its official identity reader."""
        try:
            return await check()
        except AuthenticationRequired:
            return await self.ensure_authenticated(progress, probe=probe, verify_current=check)

    async def collect(self, progress, read):
        """Restart only this game's unfinished transaction after local verification."""
        game = progress.game
        start_generation = self.generation(game)
        locally_restarted = False
        expected, check = self._checks[game]

        async def probe():
            if await check() != expected:
                raise WrongAccount()

        while True:
            generation = self.generation(game)
            try:
                return await read()
            except AuthenticationRequired:
                await self.ensure_authenticated(
                    progress, probe=probe, allow_login=generation == start_generation
                )
                if self.generation(game) == generation and locally_restarted:
                    # The official identity is healthy but this source still denies access.
                    raise ClientSourceUnavailable() from None
                locally_restarted = self.generation(game) == generation
                progress.update("COLLECTING")
                print("AUTH_RECOVERY=RESTART_CURRENT_GAME", flush=True)

    async def ensure_authenticated(self, progress, *, probe, verify_current=None, allow_login=True):
        """Serialize prompts, leaving all other game reads in the shared browser active."""
        observed_version = self.version
        try:
            return await probe()
        except AuthenticationRequired:
            pass

        progress.update("WAITING_LOGIN")
        async with self._auth_lock:
            self.check_account()
            if observed_version != self.version:
                progress.update("CHECKING_IDENTITY")
                try:
                    return await probe()
                except AuthenticationRequired:
                    pass
            if not allow_login:
                raise AuthenticationRecoveryFailed()
            progress.update("WAITING_LOGIN")
            game = progress.game
            try:
                handoff = await login(self.client, game)
            except OperationError as error:
                error.stop_account = True
                raise
            if handoff.session is not self.client or not handoff.user_confirmed:
                raise ClientProtocolError()
            self._generations[game] += 1
            self.version += 1
            self._signal_identity_change()
            progress.update("CHECKING_IDENTITY")
            await self.verify_finished()
            try:
                return await (verify_current or probe)()
            except AuthenticationRequired:
                raise AuthenticationRecoveryFailed() from None

    async def recover(self, game=None):
        if self.parallel:
            raise ClientProtocolError()
        await login(self.client, game)

    async def verify_finished(self, *, include_failed=False):
        async with self._verification_lock:
            version = self.version
            for game in PAGE_GAMES:
                if (
                    game in self._finished
                    and (include_failed or self._finished[game])
                    and game in self._checks
                    and self._verified_versions[game] < version
                ):
                    expected, check = self._checks[game]
                    if await check() != expected:
                        raise WrongAccount()
                    self.note_identity(game, version)

    async def check_before_write(self, game):
        """A newly pinned identity must agree with the identities pinned before login."""
        while True:
            self.check_account()
            version = self.version
            if not version or self._pinned_versions[game] < version:
                return
            stale = {
                other for other, pinned in self._pinned_versions.items()
                if pinned < version and self._verified_versions[other] < version
            }
            if not stale:
                return
            if stale & self._finished.keys():
                await self.verify_finished(include_failed=True)
            else:
                await self._identity_changed.wait()

    def _signal_identity_change(self):
        self._identity_changed.set()
        self._identity_changed = asyncio.Event()

    def finish_game(self, game, *, success):
        self._finished[game] = success
        self._signal_identity_change()

    def note_identity(self, game, version):
        self._verified_versions[game] = version
        self._signal_identity_change()

    def pin(self, game, roles, check):
        previous = self._checks.get(game)
        if previous is not None and previous[0] != roles:
            raise WrongAccount()
        self._checks[game] = (roles, check)
        self._pinned_versions.setdefault(game, self.version)
