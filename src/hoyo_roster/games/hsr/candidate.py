"""Inspect and clean up existing Star Rail API candidates using the shared policy."""

from pathlib import Path

from hoyo_roster.storage.candidate import (
    CandidateErrors,
    CandidateInspection,
    CandidatePolicy,
    CandidateScope,
)
from hoyo_roster.storage.candidate import (
    cleanup_candidate as _cleanup_candidate,
)
from hoyo_roster.storage.candidate import (
    inspect_candidates as _inspect_candidates,
)


class CandidateValidationError(Exception):
    code = "CANDIDATE_VALIDATION_ERROR"


class CandidateCleanupError(Exception):
    code = "CANDIDATE_CLEANUP_ERROR"


GAME = "honkai-star-rail"
CANDIDATE_OWNER = "hsr-character-state-sync"
SCHEMA_PATHS = (
    Path("schemas/common/definitions.schema.json"),
    Path("schemas/repository-manifest.schema.json"),
    Path("schemas/honkai-star-rail/profile.schema.json"),
    Path("schemas/honkai-star-rail/roster.schema.json"),
    Path("schemas/honkai-star-rail/build.schema.json"),
)
CONTRACT_PATHS = (
    Path("data/manifest.json"),
    Path("tools/validate_repository.py"),
    *SCHEMA_PATHS,
)


def candidate_policy(scope: CandidateScope | None = None) -> CandidatePolicy:
    return CandidatePolicy(
        owner=CANDIDATE_OWNER,
        scope=scope,
        candidate_base=None,
        target_relative=Path("data") / GAME,
        contract_paths=CONTRACT_PATHS,
        errors=CandidateErrors(
            validation=CandidateValidationError,
            cleanup=CandidateCleanupError,
            inspection=CandidateValidationError,
            residue=CandidateValidationError,
        ),
    )


def inspect_candidates(
    *,
    candidate_base: Path | None = None,
    uid: str | None = None,
    region: str | None = None,
) -> tuple[CandidateInspection, ...]:
    return _inspect_candidates(
        candidate_policy(CandidateScope.identity(GAME, uid, region) if uid else None),
        candidate_base=candidate_base,
    )


def cleanup_candidate(
    run_id: str,
    *,
    candidate_base: Path | None = None,
    uid: str | None = None,
    region: str | None = None,
) -> None:
    _cleanup_candidate(
        candidate_policy(CandidateScope.identity(GAME, uid, region) if uid else None),
        run_id,
        candidate_base=candidate_base,
    )
