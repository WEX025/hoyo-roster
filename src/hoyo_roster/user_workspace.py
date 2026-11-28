"""Private directory and identity-scoped paths for page snapshots."""

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path

from . import paths, platform_io as io
from .errors import WorkspaceError
from .models import PAGE_GAMES
from .storage.common import MetadataError, secure_private_directory

_UID = re.compile(r"[1-9][0-9]{0,31}\Z")


def private_directory(path: Path) -> Path:
    """Create every new component privately; never chmod existing user directories."""
    try:
        return secure_private_directory(path)
    except MetadataError:
        raise WorkspaceError("UNSAFE_PRIVATE_DIRECTORY") from None


@dataclass(frozen=True, repr=False)
class UserConfiguration:
    user: str
    storage_root: Path


def direct_configuration(
    game: str,
    uid: str,
    *,
    storage_root: Path | None = None,
) -> UserConfiguration:
    """Resolve an explicit selector without reading or writing any config file."""
    if game not in PAGE_GAMES:
        raise WorkspaceError("INVALID_GAME")
    if not isinstance(uid, str) or not _UID.fullmatch(uid):
        raise WorkspaceError("INVALID_UID")
    storage_root = paths.default_storage_root() if storage_root is None else storage_root
    if not storage_root.expanduser().is_absolute():
        raise WorkspaceError("INVALID_STORAGE_ROOT")
    if io.WINDOWS and str(storage_root).startswith("\\\\"):
        raise WorkspaceError("UNSUPPORTED_PRIVATE_FILESYSTEM")
    digest = hashlib.sha256(f"direct:v1:{game}:{uid}".encode()).hexdigest()
    alias = f"direct-{game}-{digest[:48]}"
    return UserConfiguration(alias, storage_root)
