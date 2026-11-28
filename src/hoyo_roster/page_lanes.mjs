import { sourceFailure } from "./client_network.mjs";
import { missedPageAction, pageRoundSource } from "./client_page.mjs";

async function together(signal, work) {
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

// A game still has one source request in flight. Its official pages have
// independent selection state and must prove the same account before using it.
export function createPageLanes(ui, create, {
  count, size, batchLimit = size * count, perCharacter = false, detailWindowMs = 28000, rosterPeers = count - 1,
  deferBatchPeers = false, prepareDetailPeer = (_signal, prepare) => prepare(),
}) {
  const primary = { ui, source: create(ui, true) };
  const peers = [];
  let role = null;
  let generation = null;
  let prepared = [];
  let batchRoster = null;
  let rosterPass = 0;
  let triedLatePeers = false;
  const visited = new Map();
  const pausedDetailPages = new Set();
  const deferPeers = perCharacter && rosterPeers < count - 1 && !!primary.source.readPeerRoster;
  const detailLimit = () => deferBatchPeers || (deferPeers && rosterPass === 1)
    ? batchLimit : Math.min(batchLimit, size * prepared.length);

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
    const deadline = AbortSignal.timeout(perCharacter ? 4500 : 5500);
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

  async function readIdentity(query, preparePrimary) {
    prepared = [];
    batchRoster = null;
    if (query.recheck || generation !== query.generation) {
      rosterPass = 0;
      triedLatePeers = false;
      visited.clear();
      const previous = peers.splice(0);
      await Promise.all(previous.map(peer => peer.close()));
    }
    const opened = new Set();
    const prewarm = perCharacter && role === null && !query.recheck;
    try {
      const checks = await together(query.signal, [
        async signal => {
          const identity = await read(primary, query, signal);
          const preparation = await preparePrimary?.(identity, signal);
          return { identity, preparation };
        },
        ...peers.map(lane => {
          const check = async signal => ({ lane, identity: await read(lane, query, signal) });
          return perCharacter ? group => usePeer(lane, group, 2400, check) : check;
        }),
        ...Array.from({ length: prewarm ? rosterPeers : 0 }, () => group =>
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

  async function readRoster(query, primaryResult, primed) {
    prepared = [];
    batchRoster = null;
    pausedDetailPages.clear();
    if (role === null || generation !== query.generation) throw sourceFailure("SOURCE_DATA_INVALID");
    if (deferBatchPeers) {
      const { result } = await observeRoster(primary, query, query.signal);
      batchRoster = rosterContents(result);
      prepared = [primary];
      return { ...result, json: JSON.stringify({ ...JSON.parse(result.json), detail_batch_limit: detailLimit() }) };
    }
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
      const enoughPeers = perCharacter && (rosterPass > 0 ? peers.length > 0
        : primary.source.readRosterTogether && peers.length >= 3);
      const missing = enoughPeers || (deferPeers && rosterPass === 0) ? 0 : count - peers.length - 1;
      const next = await together(query.signal, [
        signal => primaryResult ? { lane: primary, result: primaryResult } : observeRoster(primary, query, signal),
        ...peers.map(lane => group => usePeer(lane, group, perCharacter ? 1800 : 4500,
          signal => observeRoster(lane, query, signal))),
        ...Array.from({ length: missing }, () => group => openRosterPeer(query, group, opened)),
      ]);
      const entries = next.filter(Boolean);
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
      prepared = verified;
      peers.splice(0, peers.length, ...prepared.slice(1));
      rosterPass++;
      return { ...result, json: JSON.stringify({ ...JSON.parse(result.json), detail_batch_limit: detailLimit() }) };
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
    const names = query.params?.names;
    if (generation !== query.generation || !prepared.length || !Array.isArray(names) ||
        !names.length || names.length > detailLimit() || new Set(names).size !== names.length ||
        names.some(name => typeof name !== "string" || !name)) {
      throw sourceFailure("SOURCE_DATA_INVALID");
    }
    const batch = (lane, group, signal, reassignOnLoadFailure = false) => read(lane, {
      ...query, params: { ...query.params, names: group }, reassignOnLoadFailure,
    }, signal);
    let groups, results, deferred = false;
    if (deferBatchPeers) {
      ({ results, deferred } = await readBatchedDetail(query, names, batch));
    } else if (perCharacter && (prepared.length > 1 || deferPeers)) {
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
      results = round.flat();
    } else {
      groups = prepared.map((_, index) => names.slice(index * size, (index + 1) * size));
    }
    results ??= await together(query.signal, groups.flatMap((group, index) => group.length ? [signal =>
      batch(prepared[index], group, signal)] : []));
    const details = results.flatMap(result => JSON.parse(result.json).details);
    const observed = deferred ? new Set(details.map(detail => detail.name)) : null;
    const pending = observed ? names.filter(name => !observed.has(name)) : [];
    return { ...results[0], json: JSON.stringify(pending.length ? { details, pending } : { details }) };
  }

  async function readRound(query) {
    const params = query.params;
    if (!perCharacter || query.body !== null || !params || Array.isArray(params) || typeof params !== "object" ||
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
      return perCharacter && sources.length ? [...sources, pageRoundSource] : sources;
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
