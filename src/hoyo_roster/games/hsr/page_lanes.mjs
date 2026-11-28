import { missedPageAction, pageBatchLimits, pageLaneCounts, pagePanelLimits, pageRoundSource, sourceFailure } from "../../client_page.mjs";
import { createPageGroup, detailNames, mergeDetails, readGroupedDetails, rosterWithDetailLimit, together } from "../../page_lanes.mjs";
import { createHsrPageSource, createHsrSelectionPool } from "./page_source.mjs";

export function createHsrCollector(ui) {
  const sets = new Map(), selection = createHsrSelectionPool();
  let diagnosticPage = 0;
  let peerQueue = Promise.resolve();
  const prepareDetailPeer = (signal, prepare) => {
    // Opening the suggestion tool already loads its default character.
    // Reserve one suggestion permit for one auxiliary startup at a time.
    const planned = peerQueue.then(() =>
      selection.read(signal, () => ui.measure("hsr.detail-peer-setup", signal, prepare)));
    peerQueue = planned.catch(() => undefined);
    return planned;
  };
  return createHsrPageLanes(ui, (panel, primary) => createHsrPageSource(panel,
    { sets, selection, ownsCache: primary, diagnosticPage: diagnosticPage++ }), {
    count: pageLaneCounts.hsr, rosterPeers: 2, size: pagePanelLimits.hsr, batchLimit: pageBatchLimits.hsr,
    prepareDetailPeer,
  });
}

export function createHsrPageLanes(ui, create, {
  count, size, batchLimit = size * count, detailWindowMs = 28000, rosterPeers = count - 1,
  prepareDetailPeer = (_signal, prepare) => prepare(),
}) {
  const { primary, peers, identityChanged, hasIdentity, read, readPeerRoster, assertRole,
    usePeer, openExtra, readIdentity: readGroupIdentity, readVerifiedRoster } = createPageGroup(ui, create, 4500);
  let prepared = [];
  let rosterPass = 0;
  let triedLatePeers = false;
  const visited = new Map();
  const pausedDetailPages = new Set();
  const deferPeers = rosterPeers < count - 1 && !!primary.source.readPeerRoster;
  const detailLimit = () => deferPeers && rosterPass === 1 ? batchLimit : Math.min(batchLimit, size * prepared.length);

  function readIdentity(query, preparePrimary) {
    prepared = [];
    if (identityChanged(query)) {
      rosterPass = 0;
      triedLatePeers = false;
      visited.clear();
    }
    return readGroupIdentity(query, preparePrimary, { prewarm: rosterPeers, peerTimeoutMs: 2400 });
  }

  async function readRoster(query, primaryResult, primed) {
    prepared = [];
    pausedDetailPages.clear();
    if (!hasIdentity(query)) throw sourceFailure("SOURCE_DATA_INVALID");
    const opened = new Set();
    try {
      if (!primaryResult && primary.source.readRosterTogether && (primed || peers.length > 1)) {
        const readers = peers.filter(lane => lane.source.readRosterPaths).slice(0, 2).map(lane => (paths, group, accept, expectedCatalog) =>
          usePeer(lane, group, 2100, signal => lane.ui.readSource({
            url: lane.source.url,
            read: observed => lane.source.readRosterPaths(observed, paths, accept, expectedCatalog),
          }, { ...query, signal }), { retireOnMiss: false }));
        primaryResult = await primary.ui.readSource({
          url: primary.source.url,
          read: observed => primary.source.readRosterTogether(observed, readers, together, primed),
        }, query);
      }
      // Use the surviving Star Rail pages for verification before opening any
      // replacements. Rechecking newly opened pages would delay the round.
      const enoughPeers = rosterPass > 0 ? peers.length > 0
        : primary.source.readRosterTogether && peers.length >= 3;
      const missing = enoughPeers || (deferPeers && rosterPass === 0) ? 0 : count - peers.length - 1;
      const { result, verified } = await readVerifiedRoster(query, {
        opened, missing, peerTimeoutMs: 1800, primaryResult,
      });
      prepared = verified;
      rosterPass++;
      return rosterWithDetailLimit(result, detailLimit());
    } catch (error) {
      await Promise.all([...opened].map(peer => peer.close()));
      throw error;
    }
  }

  async function readDetail(query) {
    const names = detailNames(query, hasIdentity(query) && prepared.length, detailLimit());
    const batch = (lane, group, signal, reassignOnLoadFailure = false) => read(lane, {
      ...query, params: { ...query.params, names: group }, reassignOnLoadFailure,
    }, signal);
    if (prepared.length === 1 && !deferPeers) {
      const results = await readGroupedDetails(query.signal, prepared, names, size, batch);
      return mergeDetails(results, names, false);
    }

    let deferred = false;
    // Each pass reads the full current detail. Reuse only the first pass's
    // visit order on surviving pages, beginning with their active portraits.
    const initial = prepared.filter(lane => !pausedDetailPages.has(lane));
    let opening = deferPeers && rosterPass === 1 && !triedLatePeers ? count - prepared.length : 0;
    triedLatePeers = true;
    const workers = initial.length + opening;
    const unassigned = new Set(names);
    const routes = Array.from({ length: workers }, (_, index) => rosterPass > 1
      ? [...(visited.get(initial[index]) ?? [])].reverse().filter(name => unassigned.delete(name)) : []);
    const pending = [...unassigned];
    const stopStartingAt = performance.now() + detailWindowMs;
    let next = 0;
    let active = 0;
    let completed = 0;
    const availablePages = () => prepared.length - pausedDetailPages.size;
    let wake;
    let changed = new Promise(resolve => { wake = resolve; });
    const notify = () => {
      wake();
      changed = new Promise(resolve => { wake = resolve; });
    };
    const retry = [];
    const runLane = async (lane, index, signal) => {
      const onAbort = () => notify();
      signal.addEventListener("abort", onAbort, { once: true });
      try { return await readCharacters(lane, index, signal); }
      finally { signal.removeEventListener("abort", onAbort); }
    };
    const readCharacters = async (lane, index, signal) => {
      const collected = [];
      const nearby = routes[index];
      while (true) {
        signal.throwIfAborted();
        const retryIndex = retry.findIndex(item => !item.tried.has(index));
        // Drain active characters and their permitted retries before handing
        // untouched names back to the caller for a new source request.
        if (retryIndex < 0 && completed && performance.now() >= stopStartingAt) {
          if (!active) {
            deferred = true;
            break;
          }
          await changed;
          continue;
        }
        const repair = retryIndex >= 0 ? retry.splice(retryIndex, 1)[0] : null;
        if (!repair && nearby.length === 0 && next < pending.length) {
          const claim = Math.min(3, Math.ceil((pending.length - next) / availablePages()));
          nearby.push(...pending.slice(next, next + claim));
          next += claim;
        }
        const donor = !repair && nearby.length === 0 && routes.find(route => route.length > 2);
        const name = repair ? repair.name : nearby.shift() ?? (donor ? donor.pop() : undefined);
        if (!name) {
          if (!active && !opening) break;
          await changed;
          continue;
        }
        active++;
        const tried = repair?.tried ?? new Set();
        tried.add(index);
        const canMove = tried.size < Math.min(3, availablePages() + opening);
        try {
          collected.push(await batch(lane, [name], signal, canMove));
          completed++;
          if (rosterPass === 1) {
            if (!visited.has(lane)) visited.set(lane, []);
            visited.get(lane).push(name);
          }
        }
        catch (error) {
          if (!canMove || signal.aborted || !missedPageAction(error)) throw error;
          retry.push({ name, tried });
          if (error.zeroSizePicker && lane !== primary && availablePages() > 3) {
            // Keep enough verified pages for retries. The next fresh roster
            // rechecks this page before it receives more detail work.
            pausedDetailPages.add(lane);
            pending.push(...nearby.splice(0));
            await ui.measure?.("hsr.detail-peer-zero-size", signal, () => undefined);
            break;
          }
        } finally {
          active--;
          notify();
        }
      }
      return collected;
    };
    const opened = new Set();
    const startPeer = index => async group => {
      let acquired;
      try {
        acquired = await prepareDetailPeer(group, () => openExtra(group, opened, async (lane, signal) => {
          assertRole(await read(lane, { ...query, source: "page:identity", params: {} }, signal));
          const { uid, region } = query.params;
          const bind = await readPeerRoster(lane, { ...query, source: "page:roster", params: { uid, region } }, signal);
          if (!bind(primary.source)) {
            await lane.close();
            return null;
          }
          prepared.push(lane);
          peers.push(lane);
          return lane;
        }));
      } finally {
        opening--;
        notify();
      }
      return acquired ? runLane(acquired, index, group) : [];
    };
    let round;
    try {
      round = await together(query.signal, [
        ...initial.map((lane, index) => signal => runLane(lane, index, signal)),
        ...Array.from({ length: opening }, (_, index) => startPeer(initial.length + index)),
      ]);
    } catch (error) {
      await Promise.all([...opened].map(peer => peer.close()));
      throw error;
    }
    if (retry.length) throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
    return mergeDetails(round.flat(), names, deferred);
  }

  async function readRound(query) {
    const params = query.params;
    if (!params || Array.isArray(params) || typeof params !== "object" ||
        !["", "region,uid"].includes(Object.keys(params).sort().join(","))) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    const { preparation } = await readIdentity({ ...query, source: "page:identity", params: {} }, async (identity, signal) => {
      const profile = JSON.parse(identity.json);
      if (Object.keys(params).length) ui.assertIdentity(profile, params);
      const rosterQuery = { ...query, source: "page:roster", params: { uid: profile.uid, region: profile.region } };
      const primaryResult = primary.source.readRosterTogether ? null : await read(primary, rosterQuery, signal);
      const primed = primary.source.primeRoster && await primary.ui.readSource({
        url: primary.source.url,
        read: primary.source.primeRoster,
      }, { ...rosterQuery, signal });
      return { profile, rosterQuery, primaryResult, primed };
    });
    const { profile, rosterQuery, primaryResult, primed } = preparation;
    const roster = await readRoster(rosterQuery, primaryResult, primed);
    return { ...roster, json: JSON.stringify({ profile, roster: JSON.parse(roster.json) }),
      evidence: { ...roster.evidence, surface: "round-profile-and-owned-roster" } };
  }

  return Object.freeze({ url: primary.source.url, available: async query => {
      const sources = await primary.source.available(query);
      return sources.length ? [...sources, pageRoundSource] : sources;
    },
    read: async query => {
      if (!query.parallelPages) return read(primary, query, query.signal);
      if (query.source === pageRoundSource) return readRound(query);
      if (query.source === "page:identity") return (await readIdentity(query)).identity;
      if (query.source === "page:roster") return readRoster(query);
      if (query.source === "page:detail") return readDetail(query);
      throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    } });
}
