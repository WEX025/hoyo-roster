"""Publication and static documentation regressions using synthetic fixtures."""

import importlib.util
import subprocess
import sys
from decimal import Decimal, localcontext
from pathlib import Path

import pytest

from hoyo_roster import cli
from hoyo_roster.jsonio import StrictJsonError, json_bytes

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize(
    "instruction,expected",
    [
        ("Use --operation logout", "OBSOLETE_WORKFLOW_INSTRUCTION"),
        ("Use --operation inspect", "UNDOCUMENTED_OPERATION"),
        ("Use --operation invented-command", "UNDOCUMENTED_OPERATION"),
        ('Call host.answerLogin("completed")', "UNSCOPED_LOGIN_ANSWER"),
        ("关闭本工具和确切浏览器", "OBSOLETE_BROWSER_OWNERSHIP"),
    ],
)
def test_workflow_guard_rejects_stale_public_instructions(instruction, expected):
    spec = importlib.util.spec_from_file_location(
        "workflow_guard", ROOT / "tools/check_workflow.py"
    )
    guard = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(guard)
    operations = set(cli.build_parser()._option_string_actions["--operation"].choices)
    assert any(
        issue.startswith(expected + ":")
        for issue in guard.document_problems(instruction, "synthetic.md", operations)
    )
    assert not guard.document_problems(
        "浏览器管理 Cookie/token，不导出 Profile。退出登录（logout）由用户在官方页面操作。"
        "--operation discover。"
        'host.answerLogin("completed", question.attempt)',
        "synthetic.md",
        operations,
    )


@pytest.mark.parametrize(
    "value", (Decimal("1.2300"), Decimal("-0.000"), Decimal("1E-30"), Decimal("1E+30"))
)
def test_exact_encoding_ignores_decimal_context(value):
    with localcontext() as context:
        context.prec = 2
        data = json_bytes({"value": value})
    assert Decimal(__import__("json").loads(data, parse_float=Decimal)["value"]) == value


@pytest.mark.parametrize("value", (Decimal("NaN"), Decimal("Infinity"), float("nan")))
def test_nonfinite_encoding_rejected(value):
    with pytest.raises(StrictJsonError):
        json_bytes({"value": value})


@pytest.mark.parametrize("optimize", (False, True))
@pytest.mark.parametrize(
    "shape,code",
    (
        ("absent", "WHEEL_MISSING"),
        ("empty", "WHEEL_MISSING"),
        ("wheel-only", "SDIST_MISSING"),
        ("zero-wheel", "WHEEL_EMPTY"),
        ("corrupt", "ARCHIVE_INVALID"),
    ),
)
def test_distribution_requires_real_artifacts(tmp_path, optimize, shape, code):
    dist = tmp_path / "dist"
    if shape != "absent":
        dist.mkdir()
    if shape not in {"absent", "empty"}:
        (dist / "example.whl").write_bytes(b"" if shape == "zero-wheel" else b"invalid")
    if shape in {"zero-wheel", "corrupt"}:
        (dist / "example.tar.gz").write_bytes(b"invalid")
    result = subprocess.run(
        [
            sys.executable,
            *(["-O"] if optimize else []),
            str(ROOT / "tools/verify_distribution.py"),
            "--dist-dir",
            str(dist),
        ],
        capture_output=True,
        text=True,
    )
    assert result.returncode == 1 and f"ERROR_CODE={code}" in result.stdout
    assert "RESOURCES=PASS" not in result.stdout


@pytest.mark.parametrize("optimize", (False, True))
@pytest.mark.parametrize("empty", (None, "wheel", "sdist"))
def test_distribution_archive_positive_and_empty_controls(tmp_path, optimize, empty):
    import io
    import shutil
    import tarfile
    import zipfile

    (tmp_path / "tools").mkdir()
    (tmp_path / "src/hoyo_roster").mkdir(parents=True)
    (tmp_path / "third_party").mkdir()
    (tmp_path / "dist").mkdir()
    script = tmp_path / "tools/verify_distribution.py"
    shutil.copyfile(ROOT / "tools/verify_distribution.py", script)
    (tmp_path / "src/hoyo_roster/__init__.py").write_bytes(b"# synthetic public package\n")
    (tmp_path / "third_party/NOTICE").write_bytes(b"synthetic notice")
    wheel = tmp_path / "dist/synthetic.whl"
    sdist = tmp_path / "dist/synthetic.tar.gz"
    with zipfile.ZipFile(wheel, "w") as archive:
        archive.writestr("hoyo_roster/__init__.py", b"# synthetic public package\n")
        archive.writestr("synthetic.dist-info/licenses/LICENSE", b"synthetic license")
        archive.writestr("synthetic.dist-info/licenses/third_party/NOTICE", b"synthetic notice")
    resources = [
        "src/hoyo_roster/__init__.py",
        "LICENSE",
        "THIRD_PARTY_NOTICES.md",
        "AGENTS.md",
        "CLAUDE.md",
        ".agents/skills/local-roster/SKILL.md",
        "docs/timed-collection.md",
        "tools/verify_installation.py",
        "data/.gitkeep",
    ]
    with tarfile.open(sdist, "w:gz") as archive:
        for name in resources:
            content = b"# synthetic public package\n" if name.startswith("src/") else b""
            member = tarfile.TarInfo("synthetic/" + name)
            member.size = len(content)
            archive.addfile(member, io.BytesIO(content))
    if empty is not None:
        (wheel if empty == "wheel" else sdist).write_bytes(b"")
    result = subprocess.run(
        [sys.executable, *(["-O"] if optimize else []), str(script)], capture_output=True, text=True
    )
    if empty is None:
        assert (
            result.returncode == 0
            and "WHEEL_RESOURCES=PASS" in result.stdout
            and "SDIST_RESOURCES=PASS" in result.stdout
        )
    else:
        assert result.returncode == 1 and f"ERROR_CODE={empty.upper()}_EMPTY" in result.stdout
