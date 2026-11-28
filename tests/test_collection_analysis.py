"""Timing constraints and installed package verification."""

import json
import shutil
import subprocess
import sys

import pytest

from hoyo_roster.collection_analysis import (
    foreground_handoff_seconds,
    union_ms,
    validate_start_intervals,
)
from tools import verify_installation
from tools.verify_installation import verify


def test_union_rejects_invalid_timing():
    assert union_ms([(0, 10), (2, 4), (9, 11), (12, 20)]) == 19
    with pytest.raises(ValueError):
        union_ms([(1, float("nan"))])


def test_wall_overlap_counts_triple_coverage_only_once():
    spans = [(0, 10), (2, 8), (3, 7), (10, 15), (15, 15)]
    assert union_ms(spans) == 15
    assert union_ms(spans, minimum_active=2) == 6


def test_handoff_uses_only_gaps_between_windows():
    def window(kind, minute, seconds):
        return {
            "kind": f"window_{kind}",
            "start_at" if kind == "begin" else "end_at": f"2026-11-28T10:{minute:02}:{seconds:02}Z",
        }

    events = [
        window("begin", 0, 0),
        window("end", 0, 10),
        window("begin", 0, 14),
        window("end", 1, 0),
        window("begin", 1, 0),
        window("end", 1, 10),
    ]
    assert foreground_handoff_seconds(events) == 4
    assert foreground_handoff_seconds(events[:2]) == 0
    assert foreground_handoff_seconds([events[1], {"kind": "window_begin"}]) == 0


def test_installation_checks_inventory_and_bytes(tmp_path, monkeypatch, capsys):
    root, installed = tmp_path / "repo", tmp_path / "installed"
    source = root / "src/hoyo_roster"
    source.mkdir(parents=True)
    source.joinpath("entry.mjs").write_text("synthetic", encoding="utf-8")
    shutil.copytree(source, installed)
    for args in (
        ["init", "-q"],
        ["add", "."],
        [
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=synthetic@example.invalid",
            "commit",
            "-qm",
            "synthetic",
        ],
    ):
        subprocess.run(["git", *args], cwd=root, check=True, capture_output=True)
    assert verify(root, installed)["installation_matches_source"]
    assert verify(root, installed)["source_worktree_clean"]
    monkeypatch.setattr(verify_installation, "ROOT", root)
    monkeypatch.setattr(verify_installation.hoyo_roster, "__file__", str(installed / "__init__.py"))
    monkeypatch.setattr(sys, "argv", ["verify_installation.py"])
    assert verify_installation.main() == 0
    assert json.loads(capsys.readouterr().out)["installation_matches_source"]
    installed.joinpath("entry.mjs").write_text("stale", encoding="utf-8")
    installed.joinpath("extra.mjs").write_text("unexpected", encoding="utf-8")
    result = verify(root, installed)
    assert result["mismatched_files"] == result["unexpected_installed_files"] == 1
    assert not result["installation_matches_source"]


def test_staggered_source_starts_require_page_lanes_and_protect_other_calls():
    def page(game, started):
        return {"game": game, "method": "source.read", "pageRead": True, "started": started}

    calls = [page("genshin", 0), page("zzz", 1000), page("genshin", 2000)]
    validate_start_intervals(calls, 1000)
    for invalid in (
        calls + [page("genshin", 3500)],
        calls + [{"method": "service.prepare", "started": 3100}],
        calls + [{"game": "zzz", "method": "source.read", "started": 3100}],
    ):
        with pytest.raises(ValueError, match="SOURCE_START_GATE_VIOLATION"):
            validate_start_intervals(invalid, 1000)
    with pytest.raises(ValueError, match="SOURCE_START_GATE_VIOLATION"):
        validate_start_intervals(calls, 1500)
