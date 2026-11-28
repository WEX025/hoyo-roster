// Composition root: game modules do not import one another or own login/browser lifetime.
import { createClientHost } from "./client_host.mjs";
import { createPageBrowser, pageBatchLimits, pageLaneCounts, pagePanelLimits, sourceStep } from "./client_page.mjs";
import { createPageLanes } from "./page_lanes.mjs";
import { createGenshinPageSource } from "./games/genshin/page_source.mjs";
import { createHsrPageSource, createHsrSelectionPool } from "./games/hsr/page_source.mjs";
import { createZzzPageSource } from "./games/zzz/page_source.mjs";
import { createMetrics } from "./client_metrics.mjs";

export function createRosterHost(browser) {
  const metrics = createMetrics();
  const ui = createPageBrowser(browser, metrics);
  const portraits = new Map(), sets = new Map(), selection = createHsrSelectionPool();
  let hsrPage = 0;
  let hsrPeerQueue = Promise.resolve();
  const prepareHsrPeer = (signal, prepare) => {
    // Opening the suggestion tool already loads its default character.
    // Reserve one suggestion permit for one auxiliary startup at a time.
    const planned = hsrPeerQueue.then(() =>
      selection.read(signal, () => ui.measure("hsr.detail-peer-setup", signal, prepare)));
    hsrPeerQueue = planned.catch(() => undefined);
    return planned;
  };
  const page = (game, create, perCharacter = false) => createPageLanes(ui, create,
    { count: pageLaneCounts[game], rosterPeers: game === "hsr" ? 2 : undefined, deferBatchPeers: game === "genshin",
      size: pagePanelLimits[game], batchLimit: pageBatchLimits[game], perCharacter,
      prepareDetailPeer: game === "hsr" ? prepareHsrPeer : undefined });
  const pages = {
    genshin: page("genshin", createGenshinPageSource),
    zzz: page("zzz", (panel, primary) => createZzzPageSource(panel, { portraits, ownsCache: primary })),
    hsr: page("hsr", (panel, primary) => createHsrPageSource(panel,
      { sets, selection, ownsCache: primary, diagnosticPage: hsrPage++ }), true),
  };
  const host = createClientHost(browser, {
    pageRoundReader: true,
    checkSources: query => sourceStep(query, active => pages[active.game].available(active)),
    readSource: query => metrics.measure("source.read", () => sourceStep(query, active =>
      ui.readSource(pages[active.game], active)), { game: query.game, source: query.source }),
  });
  const startTask = host.startTask.bind(host);
  host.releasePageSettings = ui.release;
  host.drainMetrics = metrics.drain;
  host.startTask = options => {
    const task = startTask(options);
    const pump = task.pump.bind(task);
    task.pump = async options => {
      const state = await pump(options);
      if (state.done) await ui.release();
      return state;
    };
    return task;
  };
  return host;
}
