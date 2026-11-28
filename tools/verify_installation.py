"""Compare the loaded public package with this fixed checkout, never authentication data."""

import argparse
import json
from pathlib import Path

import hoyo_roster
from hoyo_roster.installation import verify as verify

ROOT = Path(__file__).resolve().parents[1]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    result = verify(ROOT, Path(hoyo_roster.__file__).resolve().parent)
    passed = bool(
        result["source_worktree_clean"]
        and result["installation_matches_source"]
        and result["source_sha"]
    )
    print(json.dumps(result, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
