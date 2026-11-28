"""Timing interval checks shared by the durable collection report."""

from datetime import datetime
import math

from .models import PAGE_GAMES


def stamp(value):
    parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if parsed.tzinfo is None:
        raise ValueError("INVALID_TIME")
    return parsed.timestamp()


def union_ms(spans, *, minimum_active=1):
    """Return wall-clock coverage, counting each instant only once."""
    changes = []
    for start, end in spans:
        if not all(math.isfinite(n) for n in (start, end)) or end < start:
            raise ValueError("INVALID_SPAN")
        if start < end:
            changes.extend(((start, 1), (end, -1)))

    total, active, previous = 0, 0, None
    for instant, delta in sorted(changes):
        if active >= minimum_active and previous is not None:
            total += instant - previous
        active += delta
        previous = instant
    return total


def foreground_handoff_seconds(events):
    """Count transport or operator gaps between foreground windows in one attempt."""
    end = None
    total = 0
    for event in events:
        try:
            if event["kind"] == "window_end":
                end = stamp(event["end_at"])
            elif event["kind"] == "window_begin" and end is not None:
                total += max(0, stamp(event["start_at"]) - end)
                end = None
        except (KeyError, TypeError, AttributeError, ValueError):
            end = None
    return total


def validate_start_intervals(clients, interval_ms):
    if type(interval_ms) is not int or interval_ms not in (1000, 1500, 2000):
        raise ValueError("INVALID_SOURCE_INTERVAL")
    calls = sorted(
        (row for row in clients if row["method"] in ("source.read", "service.prepare")),
        key=lambda row: row["started"],
    )
    previous = None
    previous_game = None
    game_starts = {}
    for row in calls:
        start = row["started"]
        if not math.isfinite(start):
            raise ValueError("INVALID_TIME")
        game = (
            row.get("game")
            if row.get("pageRead") is True and row["method"] == "source.read"
            else None
        )
        if game is not None and game not in PAGE_GAMES:
            raise ValueError("SOURCE_TIMING_INCOMPLETE")
        gap = interval_ms if game and previous_game and game != previous_game else 2000
        if previous is not None and start - previous < gap - 1:
            raise ValueError("SOURCE_START_GATE_VIOLATION")
        if game in game_starts and start - game_starts[game] < 1999:
            raise ValueError("SOURCE_START_GATE_VIOLATION")
        if game:
            game_starts[game] = start
        previous, previous_game = start, game
