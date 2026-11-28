from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from hoyo_roster import paths, platform_io as io
from hoyo_roster.errors import WorkspaceError
from hoyo_roster.models import OwnedRole
from hoyo_roster.page_snapshot import PageSnapshotStore
from hoyo_roster.user_workspace import direct_configuration

UID = "123456789"
ROOT = Path(__file__).resolve().parents[1]


def git(root, *args):
    return subprocess.run(["git", "-C", str(root), *args], capture_output=True, check=True).stdout


@pytest.fixture
def checkout(tmp_path):
    root = tmp_path / "clone"
    root.mkdir()
    git(root, "init", "-q")
    (root / "pyproject.toml").write_text('[project]\nname = "hoyo-roster"\n')
    (root / "src/hoyo_roster").mkdir(parents=True)
    (root / "src/hoyo_roster/cli.py").write_text("# synthetic project marker\n")
    (root / "data").mkdir(mode=0o755)
    (root / "data/.gitkeep").touch()
    (root / ".gitignore").write_text((ROOT / ".gitignore").read_text())
    return root


def page_store(game, uid, root=None):
    role = OwnedRole(game, uid, "Synthetic region")
    return PageSnapshotStore(direct_configuration(game, uid, storage_root=root), role, None)


def installed_metadata(monkeypatch, root):
    monkeypatch.setattr(paths, "__file__", str(root.parent / "site-packages/hoyo_roster/paths.py"))
    monkeypatch.setattr(
        paths.metadata,
        "distribution",
        lambda name: SimpleNamespace(
            read_text=lambda file: json.dumps({"url": root.as_uri(), "dir_info": {}})
        ),
    )


@pytest.mark.parametrize("cwd_kind", ["root", "subdir", "other"])
@pytest.mark.parametrize("installation", ["source", "editable", "normal"])
def test_defaults_are_anchored_to_verified_project(
    checkout, tmp_path, monkeypatch, cwd_kind, installation
):
    if installation == "normal":
        installed_metadata(monkeypatch, checkout)
    else:
        monkeypatch.setattr(paths, "__file__", str(checkout / "src/hoyo_roster/paths.py"))
    cwd = (
        checkout
        if cwd_kind == "root"
        else (checkout / "docs" if cwd_kind == "subdir" else tmp_path / "other")
    )
    cwd.mkdir(exist_ok=True)
    if cwd_kind == "other":
        git(cwd, "init", "-q")
    monkeypatch.chdir(cwd)
    config = direct_configuration("genshin", UID)
    assert config.storage_root == checkout / "data"


@pytest.mark.parametrize("missing", ["wheel", "removed", "wrong-project", "not-git"])
def test_no_verified_source_falls_back_to_user_directory(checkout, monkeypatch, missing):
    installed_metadata(monkeypatch, checkout)
    if missing == "wheel":
        monkeypatch.setattr(
            paths.metadata,
            "distribution",
            lambda name: SimpleNamespace(read_text=lambda file: None),
        )
    elif missing == "removed":
        monkeypatch.setattr(
            paths.metadata,
            "distribution",
            lambda name: SimpleNamespace(
                read_text=lambda file: json.dumps(
                    {"url": (checkout / "missing").as_uri(), "dir_info": {}}
                )
            ),
        )
    elif missing == "wrong-project":
        (checkout / "pyproject.toml").write_text('[project]\nname = "other-project"\n')
    else:
        import shutil

        shutil.rmtree(checkout / ".git")
    monkeypatch.chdir(checkout)
    assert paths.project_repository() is None
    assert paths.default_storage_root().expanduser() == paths.default_private_root() / "results"


def test_explicit_results_and_shared_runtime_roots(checkout, tmp_path, monkeypatch):
    from hoyo_roster.auth import runtime_scope

    monkeypatch.setattr(paths, "project_repository", lambda: checkout)
    stores = [page_store(game, uid) for game in ("genshin", "zzz") for uid in (UID, "987654321")]
    assert len({store.root for store in stores}) == 4
    assert not paths.default_private_root().exists()
    for store in stores:
        assert store.root.is_relative_to(io.filesystem_path(checkout / "data/page-observations-v1"))
        assert io.private(store.root)
    shared = runtime_scope(tmp_path / "auth")
    assert shared == runtime_scope(tmp_path / "auth")
    assert not shared.is_relative_to(checkout)
    if not io.WINDOWS:
        assert (checkout / "data").stat().st_mode & 0o777 == 0o755


@pytest.mark.parametrize(
    "kind",
    [
        "auth-repo",
        "auth-other-repo",
        "auth-parent",
        "results-other-repo",
        "results-code",
        "relative-result",
        "relative-auth",
        "auth-symlink",
    ],
)
def test_unsafe_or_relative_roots_are_rejected(checkout, tmp_path, monkeypatch, kind):
    monkeypatch.setattr(paths, "project_repository", lambda: checkout)
    result = checkout / "data"
    auth = tmp_path / "auth"
    error = "UNSAFE_RUNTIME_ROOT"
    if kind == "auth-repo":
        auth = checkout / "private"
    elif kind == "auth-other-repo":
        other = tmp_path / "other"
        other.mkdir()
        git(other, "init", "-q")
        auth = other / "auth"
    elif kind == "auth-parent":
        auth = checkout.parent
    elif kind == "results-other-repo":
        other = tmp_path / "other"
        other.mkdir()
        git(other, "init", "-q")
        result = other / "data"
        error = "UNSAFE_STORAGE_ROOT"
    elif kind == "results-code":
        result = checkout / "src"
        error = "UNSAFE_STORAGE_ROOT"
    elif kind == "relative-result":
        result = Path("data")
        error = "INVALID_STORAGE_ROOT"
    elif kind == "relative-auth":
        auth = Path("auth")
        error = "INVALID_RUNTIME_ROOT"
    elif kind == "auth-symlink":
        error = "UNSAFE_PRIVATE_DIRECTORY"
        auth.symlink_to(checkout / "data", target_is_directory=True)
    with pytest.raises(WorkspaceError, match=error):
        if kind.startswith("auth-") or kind == "relative-auth":
            from hoyo_roster.auth import runtime_scope

            runtime_scope(auth)
        page_store("genshin", UID, result)


def test_result_locks_are_independent_of_other_destinations(tmp_path):
    stores = [page_store("genshin", UID, tmp_path / name) for name in ("a", "b")]
    with stores[0].locked(), stores[1].locked():
        assert all((store.user_root / "workspace.lock").is_file() for store in stores)


def test_local_git_check_rejects_forced_and_already_tracked_paths_without_reading(checkout):
    script = ROOT / "tools/check_private_data.py"
    output = checkout / "data/synthetic-personal.json"
    output.write_text("synthetic private content")
    git(checkout, "add", ".")
    assert git(checkout, "ls-files", "--", "data/").decode().splitlines() == ["data/.gitkeep"]
    assert (
        subprocess.run(
            [sys.executable, str(script), "--root", str(checkout)], capture_output=True
        ).returncode
        == 0
    )
    git(checkout, "add", "-f", "data/synthetic-personal.json")
    output.unlink()  # Missing/unreadable private content is irrelevant: index paths suffice.
    failure = subprocess.run(
        [sys.executable, str(script), "--root", str(checkout)], capture_output=True
    )
    assert failure.returncode == 1
    assert b"TRACKED_DATA_COUNT=1" in failure.stdout
    assert b"synthetic-personal" not in failure.stdout
    assert b"synthetic private content" not in failure.stdout
    nested = checkout / "data/nested"
    nested.mkdir()
    (nested / ".gitkeep").touch()
    git(checkout, "add", "-f", "data/nested/.gitkeep")
    assert (
        subprocess.run(
            [sys.executable, str(script), "--root", str(checkout)], capture_output=True
        ).returncode
        == 1
    )
