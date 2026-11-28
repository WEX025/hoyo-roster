"""Star Rail's official page source runs on the shared browser session."""

from hoyo_roster.errors import ClientSourceUnavailable, SourceAdapterMissing
from hoyo_roster.page_source import PAGE_SOURCES, PageSource
from hoyo_roster.page_snapshot import run_page_game

from .page import PAGE, normalize


async def run(args, session, progress):
    required = PAGE_SOURCES[:1] if args.operation == "discover" else PAGE_SOURCES
    if args.operation == "sync" and session.parallel and session.client.page_round_reader:
        required = (*required, "page:round")
    if not session.client.source_reader:
        raise SourceAdapterMissing(required)
    if not session.client.page_reader:
        raise ClientSourceUnavailable(required)
    await session.client.require_sources("hsr", required)
    return await run_page_game(
        args,
        session,
        progress=progress,
        game="hsr",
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
