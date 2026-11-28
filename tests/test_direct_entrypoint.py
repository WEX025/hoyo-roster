import pytest

from tests.fixtures import UID_A


def test_help_describes_star_rail_page_collection(local_tool, capsys):
    with pytest.raises(SystemExit) as error:
        local_tool.main(["--help"])
    assert error.value.code == 0
    help_message = " ".join(capsys.readouterr().out.split())
    assert "Star Rail uses its official cultivation page." in help_message


@pytest.mark.parametrize(
    "arguments",
    [
        ["--game", "invalid-private-input", "--uid", UID_A],
        ["--game", "genshin", "--uid"],
        ["--game", "genshin", "--uid", UID_A, "--headed", "--headless"],
    ],
)
def test_parser_errors_do_not_echo_sensitive_arguments(local_tool, capsys, arguments):
    with pytest.raises(SystemExit) as error:
        local_tool.main(arguments)
    assert error.value.code == 2
    output = capsys.readouterr().err
    assert "ARGUMENTS_INVALID" in output and UID_A not in output
    assert "invalid-private-input" not in output


@pytest.mark.parametrize(
    "operation", ["init", "inspect", "recover", "cleanup-generation", "cleanup-candidate"]
)
def test_cli_rejects_retired_operations_before_accessing_results(local_tool, tmp_path, operation):
    result = tmp_path / "results"
    with pytest.raises(SystemExit) as error:
        local_tool.main(["--operation", operation, "--storage-root", str(result)])
    assert error.value.code == 2
    assert not result.exists()
