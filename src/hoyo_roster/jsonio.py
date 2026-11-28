"""Strict JSON I/O for repository and lifecycle metadata."""

from __future__ import annotations

import json
from collections.abc import Mapping
from decimal import Decimal
from typing import Any


class StrictJsonError(ValueError):
    """Raised for JSON that is unsafe or outside the canonical encoding."""


def _reject_constant(value: str) -> None:
    raise StrictJsonError(f"non-finite JSON number is forbidden: {value}")


def _reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise StrictJsonError(f"duplicate JSON key: {key!r}")
        result[key] = value
    return result


def _decimal_json_token(value: Decimal) -> str:
    if not value.is_finite():
        raise ValueError("non-finite Decimal is forbidden")
    sign, digits_tuple, raw_exponent = value.as_tuple()
    if not isinstance(raw_exponent, int):
        raise ValueError("non-finite Decimal exponent is forbidden")
    exponent = raw_exponent
    digits = list(digits_tuple)
    if not any(digits):
        return "0"
    while digits[-1] == 0:
        digits.pop()
        exponent += 1
    coefficient = "".join(str(digit) for digit in digits)
    if exponent >= 0:
        token = coefficient + ("0" * exponent)
    else:
        point = len(coefficient) + exponent
        if point > 0:
            token = f"{coefficient[:point]}.{coefficient[point:]}"
        else:
            token = f"0.{('0' * -point)}{coefficient}"
    return f"-{token}" if sign else token


def _encode_json(
    value: Any,
    *,
    indent: int | None,
    level: int,
    sort_keys: bool,
) -> str:
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, Decimal):
        return _decimal_json_token(value)
    if isinstance(value, float):
        return _decimal_json_token(Decimal(str(value)))
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, Mapping):
        items: list[tuple[str, Any]] = []
        for key, child in value.items():
            if not isinstance(key, str):
                raise TypeError("JSON object keys must be strings")
            items.append((key, child))
        if sort_keys:
            items.sort(key=lambda item: item[0])
        if not items:
            return "{}"
        if indent is None:
            members = (
                f"{json.dumps(key, ensure_ascii=False)}:"
                f"{_encode_json(child, indent=None, level=level + 1, sort_keys=sort_keys)}"
                for key, child in items
            )
            return "{" + ",".join(members) + "}"
        child_prefix = " " * (indent * (level + 1))
        closing_prefix = " " * (indent * level)
        members = (
            f"{child_prefix}{json.dumps(key, ensure_ascii=False)}: "
            f"{_encode_json(child, indent=indent, level=level + 1, sort_keys=sort_keys)}"
            for key, child in items
        )
        return "{\n" + ",\n".join(members) + f"\n{closing_prefix}}}"
    if isinstance(value, list | tuple):
        if not value:
            return "[]"
        if indent is None:
            members = (
                _encode_json(child, indent=None, level=level + 1, sort_keys=sort_keys)
                for child in value
            )
            return "[" + ",".join(members) + "]"
        child_prefix = " " * (indent * (level + 1))
        closing_prefix = " " * (indent * level)
        members = (
            child_prefix + _encode_json(child, indent=indent, level=level + 1, sort_keys=sort_keys)
            for child in value
        )
        return "[\n" + ",\n".join(members) + f"\n{closing_prefix}]"
    raise TypeError(f"unsupported strict JSON value: {type(value).__name__}")


def _strict_json_bytes(
    value: Any,
    *,
    indent: int | None,
    sort_keys: bool,
    trailing_newline: bool,
) -> bytes:
    try:
        text = _encode_json(
            value,
            indent=indent,
            level=0,
            sort_keys=sort_keys,
        )
    except (TypeError, ValueError, OverflowError) as error:
        raise StrictJsonError("value cannot be encoded as strict JSON") from error
    if trailing_newline:
        text += "\n"
    return text.encode("utf-8")


def loads_json(value: str) -> Any:
    try:
        return json.loads(
            value,
            object_pairs_hook=_reject_duplicates,
            parse_constant=_reject_constant,
            parse_float=Decimal,
        )
    except json.JSONDecodeError as error:
        raise StrictJsonError("invalid JSON") from error


def json_bytes(value: Any, *, sort_keys: bool = False, compact: bool = False) -> bytes:
    return _strict_json_bytes(
        value, indent=None if compact else 2, sort_keys=sort_keys, trailing_newline=not compact
    )
