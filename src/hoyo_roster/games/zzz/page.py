"""ZZZ owns current-section mapping, excluding all recommendation/preview data."""

import re

from hoyo_roster.errors import SourceDataInvalid
from hoyo_roster.page_source import PageSource
from hoyo_roster.page_snapshot import run_page_game, text

PAGE = "https://act.mihoyo.com/zzz/gt/character-builder-h/index.html#/"
MARKERS = {
    "current_weapon": "当前音擎",
    "current_skills": "当前技能等级",
    "current_discs": "当前装备驱动盘",
}
MINDSCAPE_HINT = re.compile(r"^意象影画[ \t]*0?([1-6])[ \t]*已激活(?=[，,\s]|$)")


def normalize(raw, *, stored=False):
    required = {"name", "display_name", *MARKERS}
    if stored and isinstance(raw, dict) and "mindscape" in raw:
        required.add("mindscape")
    if not isinstance(raw, dict) or set(raw) != required:
        raise SourceDataInvalid()
    text(raw["name"])
    text(raw["display_name"])
    result = dict(raw)
    for key, marker in MARKERS.items():
        if key == "current_weapon" and (
            (not stored and raw[key] == "EMPTY") or (stored and raw[key] is None)
        ):
            result[key] = None
            continue
        value = text(raw[key])
        if not value.startswith(marker) or any(
            s in value for s in ("未拥有该代理人", "音擎推荐", "驱动盘推荐", "技能升级建议")
        ):
            raise SourceDataInvalid()

    observed_ranks = set()
    for line in raw["current_skills"].splitlines():
        match = MINDSCAPE_HINT.match(line.strip())
        if match:
            observed_ranks.add(int(match.group(1)))
    mindscape = observed_ranks.pop() if len(observed_ranks) == 1 else None
    if "mindscape" in raw and (
        type(raw["mindscape"]) is not type(mindscape) or raw["mindscape"] != mindscape
    ):
        raise SourceDataInvalid()
    result["mindscape"] = mindscape
    return result


async def run(args, session, progress):
    return await run_page_game(
        args,
        session,
        progress=progress,
        game="zzz",
        batch_size=24 if session.parallel else 8,
        normalize=normalize,
        source=PageSource(session, "zzz", PAGE, "current-agent-sections"),
    )
