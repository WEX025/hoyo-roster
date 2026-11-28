"""Native, offline platform acceptance in disposable roots; never opens a login page."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

from hoyo_roster import platform_io as io
from hoyo_roster.auth import runtime_scope
from hoyo_roster.games.genshin.page import CATEGORIES, normalize
from hoyo_roster.models import OwnedRole
from hoyo_roster.page_snapshot import PageSnapshotStore
from hoyo_roster.user_workspace import direct_configuration


def check() -> None:
    with tempfile.TemporaryDirectory(prefix="hoyo-platform-", dir=io.temporary_root()) as temporary:
        root = Path(temporary).resolve()
        result, auth = root / "results", root / "auth"

        # The public selector rejects user-supplied device namespaces; these roots
        # were generated here and acquire their extended form only inside storage.
        def ordinary(path):
            value = str(path)
            return Path(value[4:]) if os.name == "nt" and value.startswith("\\\\?\\") else path

        role = OwnedRole("genshin", "123456789", "Synthetic region")
        config = direct_configuration(role.game, role.uid, storage_root=ordinary(result))
        store = PageSnapshotStore(config, role, normalize)
        snapshot = {
            "format": "hoyo-roster-page-v1",
            "game": role.game,
            "state": "partial",
            "scope": "rendered-owned-characters",
            "profile": {"uid": role.uid, "nickname": "Synthetic", "region": role.region},
            "roster": [{"name": "Synthetic", "level": 1}],
            "details": [
                {
                    "name": "Synthetic",
                    "level": 1,
                    "skills": [
                        {"category": kind, "name": "Synthetic", "displayed_level": 1}
                        for kind in CATEGORIES
                    ],
                    "weapon": None,
                }
            ],
            "synced_at": "2026-11-28T00:00:00Z",
        }
        code = """import sys, portalocker
from pathlib import Path
from hoyo_roster.platform_io import exclusive_lock
try:
    with exclusive_lock(Path(sys.argv[1])):
        pass
except portalocker.exceptions.LockException:
    sys.exit(23)
"""
        lock = store.user_root / "workspace.lock"
        with store.locked():
            assert (
                subprocess.run(
                    [sys.executable, "-c", code, str(lock)], capture_output=True
                ).returncode
                == 23
            )
            assert store.save(snapshot)
            before = store.current_file.read_bytes()
            updated = {
                **snapshot,
                "roster": [{"name": "Synthetic", "level": 2}],
                "details": [{**snapshot["details"][0], "level": 2}],
            }
            with patch.object(io, "sync_file", side_effect=OSError("synthetic flush failure")):
                try:
                    store.save(updated)
                except OSError:
                    pass
                else:
                    raise AssertionError("flush failure was ignored")
            assert store.current_file.read_bytes() == before
            assert store.save(updated)
            assert not store.save(updated)
            assert io.private(store.root) and io.private(store.current_file)
        assert (
            subprocess.run([sys.executable, "-c", code, str(lock)], capture_output=True).returncode
            == 0
        )

        runtime = runtime_scope(ordinary(auth))
        runtime_lock = runtime / "session.lock"
        with io.exclusive_lock(runtime_lock):
            assert (
                subprocess.run(
                    [sys.executable, "-c", code, str(runtime_lock)], capture_output=True
                ).returncode
                == 23
            )
        assert (
            subprocess.run(
                [sys.executable, "-c", code, str(runtime_lock)], capture_output=True
            ).returncode
            == 0
        )
        unconnected = subprocess.run(
            [sys.executable, "-m", "hoyo_roster", "--game", "genshin", "--operation", "discover"],
            capture_output=True,
        )
        assert unconnected.returncode == 1
        assert b"CLIENT_BROWSER_REQUIRED" in unconnected.stdout
        assert (
            subprocess.run(
                [sys.executable, "-m", "hoyo_roster", "--help"], capture_output=True
            ).returncode
            == 0
        )
    print(f"NATIVE_PLATFORM={sys.platform}")
    print(
        "PRIVATE_PERMISSIONS=PASS\nPROCESS_LOCK=PASS\nCLIENT_SESSION_LOCK=PASS\nSAVE_ATOMIC=PASS\nCLI=PASS"
    )
    if os.name == "nt":
        print("WINDOWS_DIRECTORY_FSYNC=NOT_AVAILABLE\nPOWER_LOSS_ACCEPTANCE=NOT_RUN")
    print("LIVE_LOGIN=NOT_RUN\nLIVE_COLLECTION=NOT_RUN")


if __name__ == "__main__":
    try:
        check()
    except Exception:
        print("PLATFORM_SMOKE=FAIL\nERROR_CODE=PLATFORM_SMOKE_FAILED")
        sys.exit(1)
    print("PLATFORM_SMOKE=PASS")
