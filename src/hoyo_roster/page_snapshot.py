"""Shared observation validation and atomic storage, with injected game policies."""

from contextlib import contextmanager
from datetime import UTC, datetime
from hashlib import sha256
from pathlib import Path
import re
import json
import time

import portalocker

from . import paths, platform_io as io
from .errors import (
    SourceDataInvalid,
    WrongAccount,
    WorkspaceError,
)
from .game_runtime import GameResult, RoleResult
from .models import OwnedRole
from .page_source import PAGE_SOURCES
from .storage.common import AtomicWriteError, MetadataError, atomic_write_metadata, load_metadata
from .user_workspace import direct_configuration, private_directory


def text(value):
    if not isinstance(value, str) or not value.strip() or len(value) > 65536:
        raise SourceDataInvalid()
    return value


def number(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,4}", value):
        raise SourceDataInvalid()
    return int(value)


def identity(value, game):
    if (
        not isinstance(value, dict)
        or set(value) != {"uid", "nickname", "region"}
        or not isinstance(value["uid"], str)
        or not re.fullmatch(r"[1-9][0-9]{0,31}", value["uid"])
    ):
        raise SourceDataInvalid()
    text(value["nickname"])
    text(value["region"])
    return OwnedRole(game, value["uid"], value["region"])


def roster(value):
    if (
        not isinstance(value, dict)
        or "rows" not in value
        or value.keys() - {"rows", "excluded_unowned", "detail_batch_limit"}
    ):
        raise SourceDataInvalid()
    if "detail_batch_limit" in value and (
        type(value["detail_batch_limit"]) is not int or not 1 <= value["detail_batch_limit"] <= 1000
    ):
        raise SourceDataInvalid()
    rows = value["rows"]
    if not isinstance(rows, list) or not rows or len(rows) > 1000:
        raise SourceDataInvalid()
    result = []
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"name", "level"}:
            raise SourceDataInvalid()
        name, level = text(row["name"]), row["level"]
        if not isinstance(level, str) or not re.fullmatch(r"Lv\.[1-9][0-9]{0,3}", level):
            raise SourceDataInvalid()
        result.append({"name": name, "level": int(level[3:])})
    if len({r["name"] for r in result}) != len(result):
        raise SourceDataInvalid()
    if "excluded_unowned" in value and (
        type(value["excluded_unowned"]) is not int or value["excluded_unowned"] < 0
    ):
        raise SourceDataInvalid()
    return result


def validate_snapshot(value, game, normalize):
    required = {"format", "game", "state", "scope", "profile", "roster", "details", "synced_at"}
    if (
        not isinstance(value, dict)
        or set(value) != required
        or value["format"] != "hoyo-roster-page-v1"
        or value["game"] != game
        or value["state"] != "partial"
        or value["scope"] != "rendered-owned-characters"
    ):
        raise SourceDataInvalid()
    identity(value["profile"], game)
    # Validate the stored shape without coercing numeric values or changing ordering.
    rows = value["roster"]
    if not isinstance(rows, list) or not rows:
        raise SourceDataInvalid()
    for row in rows:
        if (
            not isinstance(row, dict)
            or set(row) != {"name", "level"}
            or type(row["level"]) is not int
            or not 1 <= row["level"] <= 9999
        ):
            raise SourceDataInvalid()
        text(row["name"])
    names = [r["name"] for r in rows]
    if names != sorted(set(names)) or not isinstance(value["details"], list):
        raise SourceDataInvalid()
    details = value["details"]
    if [d.get("name") for d in details if isinstance(d, dict)] != names:
        raise SourceDataInvalid()
    for detail in details:
        normalize(detail, stored=True)
        if "level" in detail and detail["level"] != next(
            r["level"] for r in rows if r["name"] == detail["name"]
        ):
            raise SourceDataInvalid()
    try:
        stamp = datetime.fromisoformat(value["synced_at"].replace("Z", "+00:00"))
        if stamp.utcoffset().total_seconds() != 0:
            raise ValueError()
    except (TypeError, ValueError, AttributeError):
        raise SourceDataInvalid() from None


class PageSnapshotStore:
    """One atomically replaced private snapshot for an official role."""

    def __init__(self, config, role, normalize):
        selected = config.storage_root.expanduser()
        io.check_components(selected)
        resolved = selected.resolve()
        repo = paths.project_repository()
        owner = paths.containing_repository(resolved)
        module = Path(__file__).resolve().parent
        if (
            resolved.is_relative_to(module)
            or module.is_relative_to(resolved)
            or (repo is not None and repo.is_relative_to(resolved))
            or (owner is not None and (repo is None or not resolved.is_relative_to(repo / "data")))
        ):
            raise WorkspaceError("UNSAFE_STORAGE_ROOT")
        if repo is not None and resolved == repo / "data" and selected.exists():
            if not io.repository_container_safe(selected):
                raise WorkspaceError("UNSAFE_PRIVATE_DIRECTORY")
            base = selected
        else:
            base = private_directory(selected)
        self.user_root = private_directory(base / "page-observations-v1" / config.user)
        digest = sha256(f"{role.game}:{role.uid}".encode()).hexdigest()
        self.root = private_directory(self.user_root / role.game / digest)
        self.current_file = self.root / "snapshot.json"
        self.role, self.normalize = role, normalize

    @contextmanager
    def locked(self):
        try:
            with io.exclusive_lock(self.user_root / "workspace.lock"):
                yield self
        except portalocker.exceptions.LockException:
            raise WorkspaceError("USER_WORKSPACE_BUSY") from None
        except (io.UnsafePath, OSError):
            raise WorkspaceError("UNSAFE_LOCK") from None

    def save(self, snapshot):
        validate_snapshot(snapshot, self.role.game, self.normalize)
        if identity(snapshot["profile"], self.role.game) != self.role:
            raise WrongAccount()
        if self.current_file.exists():
            previous = load_metadata(self.current_file, private=True)
            validate_snapshot(previous, self.role.game, self.normalize)
            if identity(previous["profile"], self.role.game) != self.role:
                raise WrongAccount()
            old = {r["name"]: r["level"] for r in previous["roster"]}
            new = {r["name"]: r["level"] for r in snapshot["roster"]}
            if not old.keys() <= new.keys() or any(new[n] < level for n, level in old.items()):
                raise SourceDataInvalid()
            previously_read = {
                d["name"] for d in previous["details"] if d.get("status") != "unsupported"
            }
            now_read = {d["name"] for d in snapshot["details"] if d.get("status") != "unsupported"}
            if not previously_read <= now_read:
                raise SourceDataInvalid()
            if {k: v for k, v in previous.items() if k != "synced_at"} == {
                k: v for k, v in snapshot.items() if k != "synced_at"
            }:
                return False
        atomic_write_metadata(self.current_file, snapshot)
        return True


async def run_page_game(
    args,
    session,
    *,
    progress,
    game,
    source,
    normalize,
    batch_size,
    allow_pending_details=False,
    round_source=None,
):
    game_started = time.monotonic()
    required = PAGE_SOURCES[:1] if args.operation == "discover" else PAGE_SOURCES
    if round_source is not None:
        required = (*required, f"page:{round_source}")
    await session.client.require_sources(game, required)
    print(f"PAGE_GAME_BEGIN={game}", flush=True)
    checkpoint = getattr(args, "_collection_checkpoint", None)
    combined = round_source is not None and (
        checkpoint is None or game not in checkpoint.store.read()["completed"]
    )

    async def check(*, recheck=False, round_start=True, expected=None):
        if combined and round_start and not recheck:
            params = {"uid": expected.uid, "region": expected.region} if expected else None
            value = await source.read(round_source, params)
            if (
                not isinstance(value, dict)
                or set(value) != {"profile", "roster"}
                or not isinstance(value["roster"], dict)
            ):
                raise SourceDataInvalid()
            return identity(value["profile"], game), value["profile"], value["roster"]
        value = await source.read("identity", recheck=recheck)
        return identity(value, game), value, None

    async def probe():
        return await check(recheck=True)

    async def pinned_check():
        return ((await probe())[0],)

    identity_version = session.version
    role, profile, first_roster = await session.identity(progress, check, probe=probe)
    initial = (profile, first_roster)
    session.pin(game, (role,), pinned_check)
    session.note_identity(game, identity_version)
    if checkpoint is not None:
        checkpoint.pin(game, role)
    if args.uid is not None and args.uid != role.uid:
        raise WrongAccount()
    if args.operation == "discover":
        return GameResult(game, "PASS", (RoleResult(role, "VERIFIED"),))

    publish = getattr(args, "_character_event", None)

    def observed_details(chunk, names):
        if not isinstance(chunk, dict) or not isinstance(chunk.get("details"), list):
            raise SourceDataInvalid()
        if set(chunk) != {"details"} and (
            not (combined or allow_pending_details)
            or set(chunk) != {"details", "pending"}
            or not isinstance(chunk["pending"], list)
            or not chunk["pending"]
        ):
            raise SourceDataInvalid()
        normalized = [normalize(raw) for raw in chunk["details"]]
        mapped = {item["name"]: item for item in normalized}
        remaining = [name for name in names if name not in mapped]
        if (
            not mapped
            or len(normalized) != len(mapped)
            or not mapped.keys() <= set(names)
            or chunk.get("pending", []) != remaining
        ):
            raise SourceDataInvalid()
        return mapped

    async def read_pass(profile, raw_roster, previous=None):
        params = {"uid": role.uid, "region": role.region}
        if raw_roster is None:
            raw_roster = await source.read("roster", params)
        observed = roster(raw_roster)
        limit = min(batch_size, raw_roster.get("detail_batch_limit", batch_size))
        rows = sorted(observed, key=lambda row: row["name"])
        if previous is not None and rows != previous["roster"]:
            raise SourceDataInvalid()
        previous_details = {item["name"]: item for item in previous["details"]} if previous else {}
        details = {}
        # Follow the page's visual order for interaction locality. Check both
        # passes by name and keep the saved snapshot in canonical order.
        for start in range(0, len(observed), limit):
            batch = observed[start : start + limit]
            while batch:
                names = [row["name"] for row in batch]
                chunk = await source.read("detail", {**params, "names": names})
                mapped = observed_details(chunk, names)
                collected = [row for row in batch if row["name"] in mapped]
                if any(
                    mapped[row["name"]].get("level", row["level"]) != row["level"]
                    for row in collected
                ):
                    raise SourceDataInvalid()
                if previous is not None and any(
                    item != previous_details[name] for name, item in mapped.items()
                ):
                    raise SourceDataInvalid()
                details.update(mapped)
                if publish:
                    publish(
                        game,
                        "PREVIEW" if previous is None else "MATCHED",
                        [{**row, "detail": mapped[row["name"]]} for row in collected],
                    )
                print(f"PAGE_DETAILS_DONE={len(details)}", flush=True)
                batch = [row for row in batch if row["name"] not in mapped]
        return {
            "format": "hoyo-roster-page-v1",
            "game": game,
            "state": "partial",
            "scope": "rendered-owned-characters",
            "profile": profile,
            "roster": rows,
            "details": [details[row["name"]] for row in rows],
            "synced_at": "2000-01-01T00:00:00Z",
        }

    config = direct_configuration(game, role.uid, storage_root=args.storage_root)
    try:
        store = PageSnapshotStore(config, role, normalize)
    except (MetadataError, io.UnsafePath, OSError):
        raise WorkspaceError("UNSAFE_STORAGE_ROOT") from None
    with store.locked():
        if checkpoint is not None and checkpoint.completed(game, store.current_file, normalize):
            print(f"PAGE_GAME_REUSED={game}", flush=True)
            return GameResult(
                game,
                "PASS",
                (
                    RoleResult(
                        role,
                        "UNCHANGED",
                        result_scope=store.root,
                        current_result=store.current_file,
                        commit_state="COMMITTED",
                    ),
                ),
            )

        progress.update("COLLECTING")

        async def checked_profile(*, round_start=True):
            version = session.version
            observed_role, profile, raw_roster = await check(round_start=round_start, expected=role)
            if observed_role != role:
                raise WrongAccount()
            session.note_identity(game, version)
            return profile, raw_roster

        async def read_passes():
            nonlocal initial
            # Consume the boundary exactly once; any restart needs fresh evidence.
            profile, current_roster = initial if initial is not None else await checked_profile()
            initial = None
            try:
                print(f"PAGE_COLLECTION={game}\nPAGE_PASS=1", flush=True)
                first = await read_pass(profile, current_roster)
                middle, middle_roster = await checked_profile()
                if middle != profile:
                    raise SourceDataInvalid()
                print("PAGE_PASS=2", flush=True)
                second = await read_pass(middle, middle_roster, first)
                final, _ = await checked_profile(round_start=False)
                if final != middle:
                    raise SourceDataInvalid()
                return second
            except BaseException:
                if publish:
                    publish(game, "RESET", [])
                raise

        try:
            second = await session.collect(progress, read_passes)
            while True:
                guard_version = session.version
                await session.check_before_write(game)
                if session.version == guard_version:
                    break
                final, _ = await checked_profile(round_start=False)
                if final != second["profile"]:
                    raise SourceDataInvalid()
            validation_started = time.monotonic()
            validate_snapshot(second, game, normalize)
            print(
                "PAGE_TIMING="
                + json.dumps(
                    {
                        "game": game,
                        "phase": "validate",
                        "duration_ms": (time.monotonic() - validation_started) * 1000,
                    }
                ),
                flush=True,
            )
            second["synced_at"] = (
                datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
            )
            save_started = time.monotonic()
            changed = store.save(second)
            if checkpoint is not None:
                checkpoint.commit(game, store.current_file)
            print(
                "PAGE_TIMING="
                + json.dumps(
                    {
                        "game": game,
                        "phase": "save",
                        "duration_ms": (time.monotonic() - save_started) * 1000,
                    }
                ),
                flush=True,
            )
        except AtomicWriteError:
            return GameResult(
                game,
                "FAIL",
                (
                    RoleResult(
                        role,
                        "FAIL",
                        "ATOMIC_DURABILITY_UNKNOWN",
                        result_scope=store.root,
                        current_result=store.current_file,
                        commit_state="DURABILITY_UNKNOWN",
                    ),
                ),
                error_code="ATOMIC_DURABILITY_UNKNOWN",
            )
        except (MetadataError, io.UnsafePath, OSError):
            return GameResult(
                game,
                "FAIL",
                (RoleResult(role, "FAIL", "PAGE_SAVE_FAILED", result_scope=store.root),),
                error_code="PAGE_SAVE_FAILED",
            )
    print(
        "PAGE_TIMING="
        + json.dumps(
            {
                "game": game,
                "phase": "game",
                "duration_ms": (time.monotonic() - game_started) * 1000,
            }
        ),
        flush=True,
    )
    print(f"PAGE_GAME_SAVED={game}", flush=True)
    print(
        f"PAGE_DETAILS_UNAVAILABLE={sum(d.get('status') == 'unsupported' for d in second['details'])}",
        flush=True,
    )
    print(
        f"SNAPSHOT_KIND=OFFICIAL_PAGE\nCOLLECTION_STATUS=PARTIAL\nPAGE_CHARACTER_COUNT={len(second['roster'])}",
        flush=True,
    )
    return GameResult(
        game,
        "PASS",
        (
            RoleResult(
                role,
                "SAVED" if changed else "UNCHANGED",
                result_scope=store.root,
                current_result=store.current_file,
                commit_state="COMMITTED",
            ),
        ),
    )
