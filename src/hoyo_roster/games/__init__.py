"""Python composition for the official-page game adapters."""

from importlib import import_module

from ..models import PAGE_GAMES


def page_collector(game):
    return import_module(f"{__name__}.{game}.page")


def page_normalizers():
    return {game: page_collector(game).normalize for game in PAGE_GAMES}
