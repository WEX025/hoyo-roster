import { sourceFailure, missedPageAction } from "./client_page.mjs";

export async function together(signal, work) {
  const controller = new AbortController();
  const group = AbortSignal.any([signal, controller.signal]);
  const tasks = work.map(async run => {
    try { return await run(group); }
    catch (error) { controller.abort(error); throw error; }
  });
  try { return await Promise.all(tasks); }
  catch (error) { await Promise.allSettled(tasks); throw error; }
}

function rosterContents(result) {
  const { rows, excluded_unowned } = JSON.parse(result.json);
  return JSON.stringify([excluded_unowned, rows.map(({ name, level }) => [name, level]).sort()]);
}

// Auxiliary pages have independent state and must prove the same account.
export function createPageGroup(ui, create, openTimeoutMs) {
  const primary = { ui, source: create(ui, true) };
  const peers = [];
  let role = null;
  let generation = null;
  const identityChanged = query => query.recheck || generation !== query.generation;
  const hasIdentity = query => role !== null && generation === query.generation;

  const read = (lane, query, signal) => lane.ui.readSource(lane.source, { ...query, signal });
  const readPeerRoster = (lane, query, signal) => lane.ui.readSource({
    url: lane.source.url, read: lane.source.readPeerRoster,
  }, { ...query, signal });
  const assertRole = result => {
    if (result.json !== role) throw sourceFailure("WRONG_ACCOUNT");
  };
  function optionalFailure(error, group, deadline) {
    if (group.aborted || ["WRONG_ACCOUNT", "AUTHENTICATION_REQUIRED", "RATE_LIMITED", "RISK_CONTROL", "SOURCE_DATA_INVALID"].includes(error.code)) return false;
    return deadline?.aborted || error.code === "CLIENT_PAGE_UNAVAILABLE" || missedPageAction(error);
  }

  async function usePeer(lane, group, timeoutMs, observe, { retireOnMiss = true } = {}) {
    const deadline = AbortSignal.timeout(timeoutMs);
    try { return await observe(AbortSignal.any([group, deadline])); }
    catch (error) {
      if (!optionalFailure(error, group, deadline)) throw error;
      if (retireOnMiss) await lane.close();
      return null;
    }
  }

  async function openExtra(group, opened, observe) {
    const deadline = AbortSignal.timeout(openTimeoutMs);
    const signal = AbortSignal.any([group, deadline]);
    let peer;
    try {
      peer = await ui.openPeer(primary.source.peerUrl ?? primary.source.url, signal);
      opened.add(peer);
      const lane = { ...peer, source: create(peer.ui, false) };
      return await observe(lane, signal);
    } catch (error) {
      if (peer) {
        await peer.close();
        opened.delete(peer);
      }
      if (optionalFailure(error, group, deadline)) return null;
      throw error;
    }
  }

  async function readIdentity(query, preparePrimary, { prewarm = 0, peerTimeoutMs } = {}) {
    if (identityChanged(query)) {
      const previous = peers.splice(0);
      await Promise.all(previous.map(peer => peer.close()));
    }
    const opened = new Set();
    try {
      const checks = await together(query.signal, [
        async signal => {
          const identity = await read(primary, query, signal);
          const preparation = await preparePrimary?.(identity, signal);
          return { identity, preparation };
        },
        ...peers.map(lane => {
          const check = async signal => ({ lane, identity: await read(lane, query, signal) });
          return peerTimeoutMs === undefined ? check : group => usePeer(lane, group, peerTimeoutMs, check);
        }),
        ...Array.from({ length: role === null && !query.recheck ? prewarm : 0 }, () => group =>
          openExtra(group, opened, async (lane, signal) => ({ lane, identity: await read(lane, query, signal) }))),
      ]);
      const [observedPrimary, ...others] = checks.filter(Boolean);
      role = observedPrimary.identity.json;
      generation = query.generation;
      for (const entry of others) assertRole(entry.identity);
      peers.splice(0, peers.length, ...others.map(entry => entry.lane));
      return observedPrimary;
    } catch (error) {
      await Promise.all([...opened].map(peer => peer.close()));
      throw error;
    }
  }

  async function observeRoster(lane, query, signal) {
    if (lane !== primary && lane.source.readPeerRoster) {
      return { lane, bind: await readPeerRoster(lane, query, signal) };
    }
    return { lane, result: await read(lane, query, signal) };
  }

  function openRosterPeer(query, group, opened) {
    return openExtra(group, opened, async (lane, signal) => {
      if (lane.source.preparePeerRoster) {
        const { identity, result } = await lane.ui.readSource({
          url: lane.source.url, read: lane.source.preparePeerRoster,
        }, { ...query, signal });
        assertRole(identity);
        return { lane, result };
      }
      assertRole(await read(lane, { ...query, source: "page:identity", params: {} }, signal));
      return observeRoster(lane, query, signal);
    });
  }

  async function readVerifiedRoster(query, { opened, missing, peerTimeoutMs, primaryResult }) {
    const observed = await together(query.signal, [
      signal => primaryResult ? { lane: primary, result: primaryResult } : observeRoster(primary, query, signal),
      ...peers.map(lane => group => usePeer(lane, group, peerTimeoutMs,
        signal => observeRoster(lane, query, signal))),
      ...Array.from({ length: missing }, () => group => openRosterPeer(query, group, opened)),
    ]);
    const entries = observed.filter(Boolean);
    const [{ result }] = entries;
    const roster = rosterContents(result);
    const verified = [primary];
    for (const entry of entries.slice(1)) {
      if (entry.bind) {
        if (!entry.bind(primary.source)) { await entry.lane.close(); continue; }
      }
      else if (rosterContents(entry.result) !== roster) throw sourceFailure("SOURCE_DATA_INVALID");
      verified.push(entry.lane);
    }

    peers.splice(0, peers.length, ...verified.slice(1));
    return { result, verified };
  }

  return { primary, peers, identityChanged, hasIdentity, read, readPeerRoster, assertRole,
    usePeer, openExtra, readIdentity, observeRoster, openRosterPeer, readVerifiedRoster };
}

export function rosterWithDetailLimit(result, limit) {
  return { ...result, json: JSON.stringify({ ...JSON.parse(result.json), detail_batch_limit: limit }) };
}

export function detailNames(query, ready, limit) {
  const names = query.params?.names;
  if (!ready || !Array.isArray(names) || !names.length || names.length > limit ||
      new Set(names).size !== names.length || names.some(name => typeof name !== "string" || !name)) {
    throw sourceFailure("SOURCE_DATA_INVALID");
  }
  return names;
}

export function readGroupedDetails(signal, prepared, names, size, batch) {
  const groups = prepared.map((_, index) => names.slice(index * size, (index + 1) * size));
  return together(signal, groups.flatMap((group, index) => group.length ? [active =>
    batch(prepared[index], group, active)] : []));
}

export function mergeDetails(results, names, deferred) {
  const details = results.flatMap(result => JSON.parse(result.json).details);
  const observed = deferred ? new Set(details.map(detail => detail.name)) : null;
  const pending = observed ? names.filter(name => !observed.has(name)) : [];
  return { ...results[0], json: JSON.stringify(pending.length ? { details, pending } : { details }) };
}

// A game's active source request may distribute detail to several verified pages.
export function createPageLanes(ui, create, {
  count, size, batchLimit = size * count, detailWindowMs = 28000, deferBatchPeers = false,
}) {
  const { primary, peers, hasIdentity, read, usePeer, readIdentity, observeRoster,
    openRosterPeer, readVerifiedRoster } = createPageGroup(ui, create, 5500);
  let prepared = [];
  let batchRoster = null;
  const detailLimit = () => deferBatchPeers ? batchLimit : Math.min(batchLimit, size * prepared.length);

  async function readRoster(query) {
    prepared = [];
    batchRoster = null;
    if (!hasIdentity(query)) throw sourceFailure("SOURCE_DATA_INVALID");
    if (deferBatchPeers) {
      const { result } = await observeRoster(primary, query, query.signal);
      batchRoster = rosterContents(result);
      prepared = [primary];
      return rosterWithDetailLimit(result, detailLimit());
    }
    const opened = new Set();
    try {
      const { result, verified } = await readVerifiedRoster(query, {
        opened, missing: count - peers.length - 1, peerTimeoutMs: 4500,
      });
      prepared = verified;
      return rosterWithDetailLimit(result, detailLimit());
    } catch (error) {
      await Promise.all([...opened].map(peer => peer.close()));
      throw error;
    }
  }

  async function readBatchedDetail(query, names, batch) {
    const canonical = batchRoster;
    batchRoster = null;
    const ready = [...prepared];
    const opened = new Set();
    const { uid, region } = query.params;
    const rosterQuery = { ...query, source: "page:roster", params: { uid, region } };
    const stopStartingAt = performance.now() + detailWindowMs;
    let next = 0;
    const collect = async (lane, signal) => {
      const results = [];
      while (next < names.length) {
        signal.throwIfAborted();
        if (next && performance.now() >= stopStartingAt) break;
        const group = names.slice(next, next + size);
        next += group.length;
        results.push(await batch(lane, group, signal));
      }
      return results;
    };
    const verify = prepare => async signal => {
      const entry = await prepare(signal);
      if (!entry) return [];
      if (rosterContents(entry.result) !== canonical) throw sourceFailure("SOURCE_DATA_INVALID");
      ready.push(entry.lane);
      return collect(entry.lane, signal);
    };
    const queued = canonical === null ? [] : [
      ...peers.map(lane => verify(group => usePeer(lane, group, 4500,
        signal => observeRoster(lane, rosterQuery, signal)))),
      ...Array.from({ length: count - peers.length - 1 }, () =>
        verify(group => openRosterPeer(rosterQuery, group, opened))),
    ];
    try {
      const groups = await together(query.signal, [...prepared.map(lane => signal => collect(lane, signal)), ...queued]);
      prepared = ready;
      peers.splice(0, peers.length, ...ready.slice(1));
      return { results: groups.flat(), deferred: next < names.length };
    } catch (error) {
      await Promise.all([...opened].map(peer => peer.close()));
      throw error;
    }
  }

  async function readDetail(query) {
    const names = detailNames(query, hasIdentity(query) && prepared.length, detailLimit());
    const batch = (lane, group, signal) => read(lane, {
      ...query, params: { ...query.params, names: group }, reassignOnLoadFailure: false,
    }, signal);
    if (deferBatchPeers) {
      const { results, deferred } = await readBatchedDetail(query, names, batch);
      return mergeDetails(results, names, deferred);
    }
    const results = await readGroupedDetails(query.signal, prepared, names, size, batch);
    return mergeDetails(results, names, false);
  }

  return Object.freeze({
    url: primary.source.url,
    available: async query => primary.source.available(query),
    read: async query => {
      if (!query.parallelPages) return read(primary, query, query.signal);
      if (query.source === "page:identity") {
        prepared = [];
        batchRoster = null;
        return (await readIdentity(query)).identity;
      }
      if (query.source === "page:roster") return readRoster(query);
      if (query.source === "page:detail") return readDetail(query);
      throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    },
  });
}
