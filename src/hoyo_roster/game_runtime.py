"""Game result types and progress output shared by the page collectors."""

from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from .models import OwnedRole

ACCOUNT_STOP_CODES = frozenset(
    {
        "WRONG_ACCOUNT",
        "ACCOUNT_IDENTITY_MISMATCH",
        "IDENTITY_MISMATCH",
        "RATE_LIMITED",
        "RISK_CONTROL",
        "AUTHENTICATION_REQUIRED",
        "AUTH_RECOVERY_FAILED",
        "CLIENT_PROTOCOL_ERROR",
        "CLIENT_BROWSER_REQUIRED",
        "CLIENT_BROWSER_UNAVAILABLE",
        "CLIENT_PAGE_UNAVAILABLE",
        "USER_WORKSPACE_BUSY",
        "REQUEST_SCHEDULE_INVALID",
        "WORKFLOW_CHECKPOINT_CHANGED",
        "WORKFLOW_OWNER_MISMATCH",
        "WORKFLOW_BUSY",
        "LOGIN_CANCELLED",
        "LOGIN_TIMEOUT",
    }
)


def stops_account(error, code):
    return getattr(error, "stop_account", False) or code in ACCOUNT_STOP_CODES


@dataclass(frozen=True, slots=True, repr=False)
class RoleResult:
    role: OwnedRole
    status: str
    error_code: str | None = None
    result_scope: Path | None = None
    current_result: Path | None = None
    commit_state: str = "NOT_COMMITTED"


@dataclass(frozen=True, slots=True)
class GameResult:
    game: str
    status: str
    roles: tuple[RoleResult, ...] = field(default_factory=tuple)
    error_code: str | None = None
    stop_account: bool = False
    missing_sources: tuple[str, ...] = ()

    @property
    def failed(self):
        return self.status == "FAIL" or any(role.status == "FAIL" for role in self.roles)

    def report(self, *, finalized=True):
        status = self.status if finalized or self.status != "PASS" else "RESULT_AVAILABLE"
        print(f"GAME={self.game}\nGAME_STATUS={status}", flush=True)
        if self.error_code:
            print(f"ERROR_CODE={self.error_code}", flush=True)
        if self.missing_sources:
            print("FAILED_STAGE=SOURCE_CAPABILITY\nCOLLECTION_STATUS=NOT_COLLECTED", flush=True)
            for source in self.missing_sources:
                print(f"MISSING_SOURCE={source}", flush=True)
        for role in self.roles:
            print(f"ROLE_STATUS={role.status}", flush=True)
            if role.error_code:
                print(f"ERROR_CODE={role.error_code}", flush=True)
            for name, value in (
                ("RESULT_SCOPE", role.result_scope),
                ("CURRENT_RESULT", role.current_result),
            ):
                if value is not None:
                    print(f"{name}={value}", flush=True)
            print(f"COMMIT_STATE={role.commit_state}")
