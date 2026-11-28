"""Validate the account data displayed in the Star Rail cultivation tool."""

import re

from hoyo_roster.errors import SourceDataInvalid
from hoyo_roster.page_source import PageSource
from hoyo_roster.page_snapshot import run_page_game, text

PAGE = "https://act.mihoyo.com/sr/event/cultivation-tool/index.html"
PATHS = {"毁灭", "巡猎", "智识", "同谐", "虚无", "存护", "丰饶", "记忆", "欢愉"}
CORE_TRACES = {"普攻", "战技", "终结技", "天赋"}


def integer(value, maximum, *, minimum=1):
    if type(value) is not int or not minimum <= value <= maximum:
        raise SourceDataInvalid()
    return value


def fields(value, keys):
    if not isinstance(value, dict) or set(value) != keys:
        raise SourceDataInvalid()
    return value


def label(value):
    value = text(value)
    if value != value.strip() or len(value) > 120 or any(ord(c) < 32 for c in value):
        raise SourceDataInvalid()
    return value


def cone(value):
    if value is None:
        return None
    value = fields(value, {"name", "level", "rarity"})
    return {
        "name": label(value["name"]),
        "level": integer(value["level"], 80),
        "rarity": integer(value["rarity"], 5, minimum=3),
    }


def relics(records):
    if not isinstance(records, list) or len(records) != 6:
        raise SourceDataInvalid()
    result = []
    for item in records:
        if item is None:
            result.append(None)
            continue
        item = fields(item, {"name", "level", "rarity", "set"})
        result.append(
            {
                "name": label(item["name"]),
                "level": integer(item["level"], 15, minimum=0),
                "rarity": integer(item["rarity"], 5, minimum=2),
                "set": label(item["set"]),
            }
        )
    return result


def number_display(value):
    value = label(value)
    if not re.fullmatch(r"[+-]?[0-9]{1,12}(?:\.[0-9]{1,6})?%?", value):
        raise SourceDataInvalid()
    return value


def panel_values(value):
    if not isinstance(value, dict) or len(value) > 20:
        raise SourceDataInvalid()
    result = {}
    for name, record in value.items():
        record = fields(record, {"value", "rank_bonuses"})
        bonuses = record["rank_bonuses"]
        if not isinstance(bonuses, list) or len(bonuses) > 6:
            raise SourceDataInvalid()
        normalized = []
        for bonus in bonuses:
            bonus = fields(bonus, {"value", "rank"})
            normalized.append(
                {"value": number_display(bonus["value"]), "rank": integer(bonus["rank"], 6)}
            )
        result[label(name)] = {"value": number_display(record["value"]), "rank_bonuses": normalized}
    return result


def normalize(raw, *, stored=False):
    raw = fields(raw, {"name", "display_name", "level", "path", "rarity", "traces", "equipment"})
    if not isinstance(raw["path"], str) or raw["path"] not in PATHS:
        raise SourceDataInvalid()
    name, display_name, path = label(raw["name"]), label(raw["display_name"]), raw["path"]
    if name != (f"{display_name}（{path}）" if display_name == "开拓者" else display_name):
        raise SourceDataInvalid()
    traces = raw["traces"]
    if not isinstance(traces, list) or not 4 <= len(traces) <= 12:
        raise SourceDataInvalid()
    names = set()
    for trace in traces:
        fields(trace, {"name", "level", "bonus"})
        if trace["name"] is not None:
            trace_name = label(trace["name"])
            if trace_name in names:
                raise SourceDataInvalid()
            names.add(trace_name)
        integer(trace["level"], 20, minimum=0)
        integer(trace["bonus"], 10, minimum=0)
    if not CORE_TRACES <= names:
        raise SourceDataInvalid()
    equipment = fields(raw["equipment"], {"light_cone", "relics", "panel"})
    return {
        "name": name,
        "display_name": display_name,
        "level": integer(raw["level"], 80),
        "path": path,
        "rarity": integer(raw["rarity"], 5, minimum=4),
        "traces": traces,
        "equipment": {
            "light_cone": cone(equipment["light_cone"]),
            "relics": relics(equipment["relics"]),
            "panel": panel_values(equipment["panel"]),
        },
    }


async def run(args, session, progress):
    combined = args.operation == "sync" and session.parallel and session.client.page_round_reader
    return await run_page_game(
        args,
        session,
        progress=progress,
        game="hsr",
        round_source="round" if combined else None,
        batch_size=48 if session.parallel else 12,
        normalize=normalize,
        source=PageSource(
            session,
            "hsr",
            PAGE,
            "current-cultivation",
            fragments=("", "/tools/suggestion", "/tools/calculation"),
        ),
    )
