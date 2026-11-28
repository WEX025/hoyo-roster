// Composition root: game modules do not import one another or own login/browser lifetime.
import { createClientHost } from "./client_host.mjs";
import { createPageBrowser, sourceStep } from "./client_page.mjs";
import { createGenshinCollector } from "./games/genshin/page_source.mjs";
import { createHsrCollector } from "./games/hsr/page_lanes.mjs";
import { createZzzCollector } from "./games/zzz/page_source.mjs";
import { createMetrics } from "./client_metrics.mjs";

export function createRosterHost(browser) {
  const metrics = createMetrics();
  const ui = createPageBrowser(browser, metrics);
  const pages = {
    genshin: createGenshinCollector(ui),
    zzz: createZzzCollector(ui),
    hsr: createHsrCollector(ui),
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
