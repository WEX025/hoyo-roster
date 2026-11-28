import test from "node:test";
import assert from "node:assert/strict";
import { createPageBrowser, pageRoundSource, pageSourceNames, readDom } from "../src/hoyo_roster/client_page.mjs";
import { createMetrics } from "../src/hoyo_roster/client_metrics.mjs";
import { createPageLanes } from "../src/hoyo_roster/page_lanes.mjs";
import { createHsrPageLanes } from "../src/hoyo_roster/games/hsr/page_lanes.mjs";
import { runInNewContext } from "node:vm";
import { dismissSchemeNotice, createZzzPageSource } from "../src/hoyo_roster/games/zzz/page_source.mjs";
import { PAGE as HSR_PAGE, createHsrPageSource, createHsrSelectionPool, resolveHsrRelics, sampleHsrDetail } from "../src/hoyo_roster/games/hsr/page_source.mjs";

const URL = "https://act.mihoyo.com/ys/event/calculator/index.html#/character";

test("in-browser Star Rail sampling requires two matching live observations after a transition", async () => {
  const input = { icon: "synthetic", name: "Synthetic", level: "80", sliceMs: 760 };
  const notices = ["载入中", "载入中", "加载失败", "载入中", "加载失败", "加载失败"];
  let index = 0, elapsed = 0;
  const waits = [];
  const result = await runInNewContext(`(${sampleHsrDetail.toString()})(input)`, {
    input, Date: { now: () => elapsed },
    setTimeout(callback, delay) { waits.push(delay); elapsed += delay; index++; callback(); },
    document: {
      querySelector: () => ({ getAttribute: () => index === 0 ? "previous" : input.icon }),
      querySelectorAll: selector => selector === ".tool-suggestion"
        ? [{ innerText: notices[index], getClientRects: () => [{}] }] : [],
    },
    getComputedStyle: () => ({ visibility: "visible" }),
  });
  assert.equal(result.stable, true);
  assert.equal(result.value.waiting, "load-error");
  assert.deepEqual(waits, [40, 40, 35, 40, 35]);
});

test("a Star Rail page keeps reading its own relics while another page resolves a shared set", async () => {
  const item = name => ({ name, level: "+3", rarity: "5",
    icon: "https://act-webstatic.mihoyo.com/darkmatter/hkrpg/" + name + ".png" });
  const shared = item("Shared"), unique = item("Unique"), cache = new Map();
  let finishShared;
  const inFlight = new Promise(resolve => { finishShared = resolve; });
  const first = resolveHsrRelics([shared], cache, () => inFlight);
  const visited = [];
  const second = resolveHsrRelics([shared, null, unique], cache, async (slot, relic) => {
    visited.push([slot, relic.name]);
    return "Unique Set";
  });
  assert.deepEqual(visited, [[2, "Unique"]]);
  finishShared("Shared Set");
  assert.deepEqual((await first).map(relic => relic?.set), ["Shared Set"]);
  assert.deepEqual(await second, [
    { name: "Shared", level: 3, rarity: 5, set: "Shared Set" },
    null,
    { name: "Unique", level: 3, rarity: 5, set: "Unique Set" },
  ]);
  await resolveHsrRelics([shared, unique], cache, () => assert.fail("already observed"));
});

test("Star Rail uses a matched visible set reference and rejects conflicting observations", async () => {
  const equipped = { name: "Synthetic", level: "+3", rarity: "5",
    icon: "https://act-webstatic.mihoyo.com/darkmatter/hkrpg/synthetic.png" };
  const cache = new Map();
  const unexpectedPopup = () => assert.fail("the same icon already has a visible set reference");
  const item = { ...equipped, observedSet: "Synthetic Set" };
  const expected = [{ name: equipped.name, level: 3, rarity: 5, set: item.observedSet }];
  assert.deepEqual(await resolveHsrRelics([item], cache, unexpectedPopup), expected);
  assert.deepEqual(await resolveHsrRelics([equipped], cache, unexpectedPopup), expected);
  await assert.rejects(resolveHsrRelics([{ ...item, observedSet: "Different Set" }], cache, unexpectedPopup),
    { code: "SOURCE_DATA_INVALID" });
});

test("Star Rail applies a complete visible set only to that observation", async () => {
  const piece = (name, observedSet) => ({ name, observedSet, level: "+3", rarity: "5",
    icon: "https://act-webstatic.mihoyo.com/darkmatter/hkrpg/" + name + ".png" });
  const head = piece("Head", "Cavern"), orb = piece("Orb", "Planar");
  const items = [head, piece("Hands"), piece("Body"), piece("Feet"), orb, piece("Rope")];
  const complete = [
    { icon: head.icon, set: "Cavern", planar: false },
    { icon: orb.icon, set: "Planar", planar: true },
  ];
  const cache = new Map();
  const noPopup = () => assert.fail("the visible full set covers all slots");
  const current = await resolveHsrRelics(items, cache, noPopup, complete);
  assert.deepEqual(current.map(item => item.set), ["Cavern", "Cavern", "Cavern", "Cavern", "Planar", "Planar"]);
  assert.equal(cache.size, 2);

  const dialogs = [];
  const popup = async (slot, item) => { dialogs.push(slot); return item.name === "Rope" ? "Other" : "Cavern"; };
  await resolveHsrRelics([items[5]], cache, popup);
  const dispute = await resolveHsrRelics(items, cache, popup, complete);
  assert.deepEqual(dispute.map(item => item.set), ["Cavern", "Cavern", "Cavern", "Cavern", "Planar", "Other"]);
  assert.deepEqual(dialogs, [0, 1, 2, 3]);

  dialogs.length = 0;
  await resolveHsrRelics([head, items[1], null, items[3], orb, items[5]], new Map(), popup, complete);
  assert.deepEqual(dialogs, [1, 3]);
});

test("Star Rail reference sets require the live asset collection, slot, and a matching official observation", async () => {
  const title = "停转的萨尔索图";
  const equipment = (name, image, collection = "abc") => ({ name, level: "+3", rarity: "5",
    icon: `https://act-webstatic.mihoyo.com/darkmatter/hkrpg/prod_gf_cn/item_icon_${collection}/${image}.png` });
  const orb = equipment("萨尔索图的移动城市", "orb");
  const rope = equipment("萨尔索图的晨昏界线", "rope");
  const slots = (orb, rope) => [null, null, null, null, orb, rope];
  const cache = new Map();
  const noPopup = () => assert.fail("the live orb confirms the set");
  const first = await resolveHsrRelics(slots({ ...orb, observedSet: title }, rope), cache, noPopup);
  assert.equal(first[5].set, title);
  assert.equal(cache.size, 1); // Only the direct observation was cached.

  for (const [known, requested] of [
    [slots({ ...orb, observedSet: title }, null), slots(rope, null)],
    [slots({ ...orb, observedSet: title }, null),
      slots(null, equipment(rope.name, "rope", "another"))],
    [slots({ ...orb, observedSet: "保留旧称" }, null), slots(null, rope)],
  ]) {
    const direct = new Map();
    await resolveHsrRelics(known, direct, noPopup);
    const calls = [];
    await resolveHsrRelics(requested, direct, async (slot, relic) => {
      calls.push([slot, relic.name]);
      return "弹层确认";
    });
    assert.deepEqual(calls, [[requested[4] ? 4 : 5, rope.name]]);
  }
});

test("Star Rail caps concurrent suggestion loads at two and starts the next page when a permit frees", { timeout: 2000 }, async () => {
  const pool = createHsrSelectionPool();
  pool.startPass();
  const signal = new AbortController().signal;
  const started = [];
  const releases = [];
  const held = Array.from({ length: 2 }, () => new Promise(resolve => releases.push(resolve)));
  const active = held.map((commit, index) => pool.read(signal, () => { started.push(index); return commit; }));
  const next = pool.read(signal, () => started.push(2));
  await Promise.resolve();
  try {
    assert.deepEqual(started, [0, 1]);
    releases[1]();
    await next;
    assert.deepEqual(started, [0, 1, 2]);
  } finally {
    for (const release of releases) release();
    await Promise.allSettled(active);
  }
});

for (const visibility of ["native", "layout", "zero-size", "horizontal"]) test(
  `Star Rail brings the exact portrait into reach before acquiring a load slot (${visibility})`, async () => {
  const profile = { uid: "1", region: "Synthetic" };
  const entry = { name: "Alpha", display_name: "Alpha", level: 80,
    icon: "https://act-webstatic.mihoyo.com/darkmatter/hkrpg/alpha.png" };
  const steps = [];
  let picker = false;
  let scrolled = false;
  let laidOut = visibility !== "zero-size";
  const card = { filter: () => card, count: async () => { steps.push("card"); return 1; } };
  const pickerControl = { isVisible: async () => picker, locator: () => card };
  const playwright = {
    locator: selector => selector.startsWith(".popup-picker-layout") ? pickerControl
      : selector.endsWith(".control-all") ? { isVisible: async () => visibility === "native" } : card,
    getByText: () => card,
    evaluate: async callback => {
      const script = callback.toString();
      if (script.includes("const guideRoute")) return "zero-size";
      if (script.includes("location.hash")) { steps.push("layout"); return laidOut; }
      if (script.includes("control.getBoundingClientRect")) return { ready: true };
      if (script.includes(".path-filter .item.active")) return "全部";
      assert.ok(script.includes("const activeModal"));
      if (visibility === "horizontal") return { unique: true, active: false,
        point: scrolled ? [12, 20] : null, horizontal: scrolled ? null : { point: [22, 26], direction: "right", pages: 2 },
        scroll: 0, activeModal: false };
      return { unique: false, active: false, point: null, scroll: 0, activeModal: false };
    },
  };
  const tab = { playwright, url: async () => HSR_PAGE, ax: { async scroll(point, direction, pages) {
    assert.deepEqual([point, direction, pages], [[22, 26], "right", 2]);
    scrolled = true;
    steps.push("scroll");
  } } };
  const ui = {
    page: async () => tab, navigate: async () => tab, authentication: async () => false, identity: async () => profile,
    assertIdentity: (actual, expected) => assert.equal(actual.uid, expected.uid),
    verifyPage: async actual => assert.equal(actual, tab),
    call: async (_signal, action) => action(), measure: async (_name, _signal, action) => action(),
    click: async () => { steps.push("open"); picker = laidOut; },
    wait: async (_signal, read, accept) => {
      const value = await read();
      if (!accept(value)) throw Object.assign(new Error(), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
      return value;
    },
    record: (_game, _url, _surface, value) => ({ json: JSON.stringify(value) }),
  };
  const source = createHsrPageSource(ui, { ownsCache: false, selection: {
    async read() {
      steps.push("permit");
      throw new Error("stop before load");
    },
  } });
  const query = { params: profile, signal: new AbortController().signal, generation: 1 };
  await source.read({ ...query, source: "page:identity", params: {} });
  const bind = await source.readPeerRoster(query);
  assert.ok(bind({ rosterEvidence: () => ({ generation: 1, owned: new Map([[entry.name, entry]]) }) }));
  const detail = source.read({ ...query, source: "page:detail", params: { ...profile, names: [entry.name] } });
  if (visibility === "zero-size") {
    await assert.rejects(detail, { code: "SOURCE_REQUEST_NOT_OBSERVED", zeroSizePicker: true });
    assert.ok(!steps.includes("permit"));
    await source.read({ ...query, source: "page:identity", params: {} });
    await assert.rejects(source.readPeerRoster(query), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
    laidOut = true;
    assert.equal(typeof await source.readPeerRoster(query), "function");
  } else if (visibility === "horizontal") {
    await assert.rejects(detail, { message: "stop before load" });
    assert.deepEqual(steps, ["scroll", "permit"]);
  } else {
    await assert.rejects(detail, { message: "stop before load" });
    assert.deepEqual(steps, [...(visibility === "layout" ? ["layout"] : []), "open", "card", "permit"]);
  }
});

test("a browser selector deadline is normalized without replacing explicit source errors", async () => {
  const ui = createPageBrowser({ tabs: {} });
  const signal = new AbortController().signal;
  const deadline = "Error: Playwright selector deadline exceeded";
  for (const code of [undefined, "AUTHENTICATION_REQUIRED", "RATE_LIMITED", "RISK_CONTROL"]) {
    const target = { click: async () => { throw Object.assign(new Error(deadline), { code }); } };
    await assert.rejects(ui.click({}, target, signal), { code: code ?? "SOURCE_REQUEST_NOT_OBSERVED" });
    await assert.rejects(ui.call(signal, async () => {
      throw Object.assign(new Error("Timed out after 150ms evaluating selector .synthetic: Playwright selector deadline exceeded"), { code });
    }), { code: code ?? "SOURCE_REQUEST_NOT_OBSERVED" });
  }
});

test("a combined round observes the primary role before its roster and can overlap the peer identity", { timeout: 2000 }, async () => {
  const seen = [];
  const profile = { uid: "1", region: "Synthetic", nickname: "Synthetic" };
  const roster = { rows: [{ name: "Alpha", level: "Lv.10" }] };
  let rosterStarted;
  const rosterStart = new Promise(resolve => { rosterStarted = resolve; });
  const readSource = (source, query) => source.read(query);
  const ui = {
    readSource,
    openPeer: async () => ({ ui: { readSource }, close: async () => {} }),
    assertIdentity: (role, expected) => {
      if (role.uid !== expected.uid || role.region !== expected.region) throw Object.assign(new Error(), { code: "WRONG_ACCOUNT" });
    },
  };
  const create = (_panel, primary) => ({ url: URL,
    available: async query => query.generation === 1 ? pageSourceNames : [],
    read: async query => {
      if (primary) seen.push(query.source);
      if (query.source === "page:roster") {
        assert.deepEqual(query.params, { uid: profile.uid, region: profile.region });
        if (primary) rosterStarted();
      } else if (!primary) await rosterStart;
      return { json: JSON.stringify(query.source === "page:identity" ? profile : roster), evidence: { generation: 1 } };
    },
  });
  const lanes = createHsrPageLanes(ui, create, { count: 2, size: 8 });
  const ordinary = createPageLanes(ui, create, { count: 2, size: 8 });
  assert.deepEqual(await lanes.available({ generation: 1 }), [...pageSourceNames, pageRoundSource]);
  assert.deepEqual(await lanes.available({ generation: 2 }), []);
  assert.deepEqual(await ordinary.available({ generation: 1 }), pageSourceNames);
  const round = params => lanes.read({ source: "page:round", parallelPages: true, params,
    generation: 1, signal: new AbortController().signal });
  const result = await round({});
  assert.deepEqual(JSON.parse(result.json), { profile, roster: { ...roster, detail_batch_limit: 16 } });
  assert.equal(result.evidence.surface, "round-profile-and-owned-roster");
  await assert.rejects(round({ uid: "2", region: profile.region }), { code: "WRONG_ACCOUNT" });
  assert.deepEqual(seen, ["page:identity", "page:roster", "page:identity"]);
});

test("parallel official pages prove one role and roster, then return disjoint detail subsets", async () => {
  for (const issue of [null, "role", "roster", "layout"]) {
    const closed = [], groups = [];
    const names = ["Alpha", "Beta", "Gamma", "Delta"];
    const rows = names.map(name => ({ name, level: "Lv.10" }));
    const readSource = (source, query) => source.read(query);
    const ui = { slot: 0, readSource, openPeer: async () => {
      if (issue === "layout") throw Object.assign(new Error(), { code: "CLIENT_PAGE_UNAVAILABLE" });
      return { ui: { slot: 1, readSource }, close: async () => closed.push(1) };
    } };
    const lane = createPageLanes(ui, panel => ({ url: URL, read: async query => {
      query.signal.throwIfAborted();
      let data;
      if (query.source === "page:identity") {
        data = { uid: issue === "role" && panel.slot ? "2" : "1", nickname: "Synthetic", region: "Synthetic" };
      } else if (query.source === "page:roster") {
        data = { rows: !panel.slot ? rows : issue === "roster" ? rows.slice(0, 3) : [...rows].reverse() };
      } else {
        groups.push(query.params.names);
        data = { details: query.params.names.map(name => ({ name })) };
      }
      return { json: JSON.stringify(data) };
    } }), { count: 2, size: 2 });
    const query = (source, extra = {}) => lane.read({ source: "page:" + source, parallelPages: true,
      signal: new AbortController().signal, params: {}, generation: 1, ...extra });
    await query("identity");
    if (issue === "role" || issue === "roster") {
      await assert.rejects(query("roster"), { code: issue === "role" ? "WRONG_ACCOUNT" : "SOURCE_DATA_INVALID" });
      await assert.rejects(query("detail", { params: { names } }), { code: "SOURCE_DATA_INVALID" });
      assert.deepEqual(closed, [1]);
      continue;
    }
    const roster = JSON.parse((await query("roster")).json);
    assert.equal(roster.detail_batch_limit, issue === "layout" ? 2 : 4);
    const selected = names.slice(0, roster.detail_batch_limit);
    const result = JSON.parse((await query("detail", { params: { names: selected } })).json);
    assert.deepEqual(result.details.map(row => row.name).sort(), [...selected].sort());
    assert.deepEqual(groups, issue === "layout" ? [["Alpha", "Beta"]] : [["Alpha", "Beta"], ["Gamma", "Delta"]]);
    await query("identity", { recheck: true });
    assert.deepEqual(closed, issue === "layout" ? [] : [1]);
  }
});

test("a newly opened page may prove its own role during its fresh roster read", async () => {
  const profile = { uid: "1", region: "Synthetic", nickname: "Synthetic" };
  const roster = { rows: [{ name: "Alpha", level: "Lv.10" }] };
  const record = value => ({ json: JSON.stringify(value) });
  const readSource = (source, query) => source.read(query);
  for (const mismatch of [false, true]) {
    let closed = false;
    const ui = { readSource, openPeer: async () => ({ ui: { readSource }, close: async () => { closed = true; } }) };
    const lanes = createPageLanes(ui, (_panel, primary) => ({
      url: URL,
      read: async query => {
        assert.ok(primary, "the new peer reads its role in the roster preparation");
        return record(query.source === "page:identity" ? profile : roster);
      },
      preparePeerRoster: async query => {
        assert.equal(query.params.uid, profile.uid);
        const identity = record(mismatch ? { ...profile, nickname: "Other role" } : profile);
        return { identity, result: record(roster) };
      },
    }), { count: 2, size: 8 });
    const query = { params: {}, parallelPages: true, generation: 1, signal: new AbortController().signal };
    await lanes.read({ ...query, source: "page:identity" });
    const result = lanes.read({ ...query, source: "page:roster", params: { uid: profile.uid, region: profile.region } });
    if (mismatch) {
      await assert.rejects(result, { code: "WRONG_ACCOUNT" });
      assert.equal(closed, true);
    } else assert.equal(JSON.parse((await result).json).detail_batch_limit, 16);
  }
});

test("batched detail pages join a running request after account and roster verification", { timeout: 2000 }, async () => {
  const profile = { uid: "1", region: "Synthetic", nickname: "Synthetic" };
  const names = ["Alpha", "Beta", "Gamma", "Delta"];
  const rows = names.map(name => ({ name, level: "Lv.10" }));
  const record = value => ({ json: JSON.stringify(value) });
  const readSource = (source, query) => source.read(query);
  for (const issue of [null, "layout", "role", "roster"]) {
    const groups = [];
    let primaryStarted, peerStarted, opens = 0;
    const primaryReading = new Promise(resolve => { primaryStarted = resolve; });
    const peerReading = new Promise(resolve => { peerStarted = resolve; });
    const ui = { readSource, async openPeer() {
      opens++;
      await primaryReading;
      if (issue === "layout") throw Object.assign(new Error(), { code: "CLIENT_PAGE_UNAVAILABLE" });
      return { ui: { readSource }, close: async () => {} };
    } };
    const lanes = createPageLanes(ui, (_panel, primary) => ({
      url: URL,
      async read(query) {
        if (query.source === "page:identity") return record(profile);
        if (query.source === "page:roster") return record({ rows });
        groups.push([primary, query.params.names]);
        if (primary) {
          primaryStarted();
          if (issue === null) await peerReading;
        } else peerStarted();
        return record({ details: query.params.names.map(name => ({ name })) });
      },
      async preparePeerRoster() {
        return {
          identity: record(issue === "role" ? { ...profile, uid: "2" } : profile),
          result: record({ rows: issue === "roster" ? rows.slice(1) : [...rows].reverse() }),
        };
      },
    }), { count: 2, size: 2, deferBatchPeers: true });
    const params = { uid: profile.uid, region: profile.region };
    const query = { parallelPages: true, generation: 1, signal: new AbortController().signal };
    await lanes.read({ ...query, source: "page:identity", params: {} });
    const roster = await lanes.read({ ...query, source: "page:roster", params });
    assert.equal(JSON.parse(roster.json).detail_batch_limit, names.length);
    assert.equal(opens, 0);
    const detail = lanes.read({ ...query, source: "page:detail", params: { ...params, names } });
    if (issue === "role" || issue === "roster") {
      await assert.rejects(detail, { code: issue === "role" ? "WRONG_ACCOUNT" : "SOURCE_DATA_INVALID" });
      assert.ok(groups.every(([primary]) => primary));
    } else {
      const value = JSON.parse((await detail).json);
      assert.deepEqual(value.details.map(row => row.name), names);
      assert.deepEqual(groups, [[true, names.slice(0, 2)], [issue === "layout", names.slice(2)]]);
    }
    assert.equal(opens, 1);
  }
});

test("batched detail pages finish an active group and leave untouched groups for the next request", async () => {
  const names = ["Alpha", "Beta", "Gamma", "Delta"];
  const record = value => ({ json: JSON.stringify(value) });
  const readSource = (source, query) => source.read(query);
  const lanes = createPageLanes({ readSource }, () => ({ url: URL, async read(query) {
    if (query.source === "page:identity") return record({ uid: "1", region: "Synthetic" });
    if (query.source === "page:roster") return record({ rows: names.map(name => ({ name, level: "Lv.10" })) });
    await new Promise(resolve => setTimeout(resolve, 20));
    return record({ details: query.params.names.map(name => ({ name })) });
  } }), { count: 1, size: 2, batchLimit: 4, deferBatchPeers: true, detailWindowMs: 5 });
  const read = (source, selected) => lanes.read({ source: "page:" + source,
    params: { uid: "1", region: "Synthetic", ...(selected && { names: selected }) },
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  await read("identity");
  const roster = JSON.parse((await read("roster")).json);
  assert.equal(roster.detail_batch_limit, names.length);
  const first = JSON.parse((await read("detail", names)).json);
  assert.deepEqual(first, { details: [{ name: "Alpha" }, { name: "Beta" }], pending: ["Gamma", "Delta"] });
  const rest = JSON.parse((await read("detail", first.pending)).json);
  assert.deepEqual(rest, { details: [{ name: "Gamma" }, { name: "Delta" }] });
});

test("an unobserved character moves once to another verified page without losing completed reads", async () => {
  const reads = [];
  const readSource = (source, query) => source.read(query);
  const ui = { slot: 0, readSource, openPeer: async () => ({ ui: { slot: 1, readSource }, close: async () => {} }) };
  const names = ["Alpha", "Beta", "Gamma", "Delta"];
  const lane = createHsrPageLanes(ui, panel => ({ url: URL, read: async query => {
    if (query.source === "page:identity") return { json: JSON.stringify({ uid: "1", region: "Synthetic" }) };
    if (query.source === "page:roster") return { json: JSON.stringify({ rows: names.map(name => ({ name, level: "Lv.10" })) }) };
    const [name] = query.params.names;
    reads.push([panel.slot, name]);
    if (name === "Beta" && panel.slot === 0) {
      assert.equal(query.reassignOnLoadFailure, true);
      throw Object.assign(new Error(), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
    }
    return { json: JSON.stringify({ details: [{ name }] }) };
  } }), { count: 2, size: 2 });
  const query = (source, params = {}) => lane.read({ source: "page:" + source, params,
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  await query("identity");
  await query("roster");
  const result = JSON.parse((await query("detail", { names })).json);
  assert.deepEqual(result.details.map(row => row.name).sort(), [...names].sort());
  assert.deepEqual(reads.filter(([, name]) => name === "Beta"), [[0, "Beta"], [1, "Beta"]]);
  assert.equal(reads.length, names.length + 1);
});

test("a zero-size Star Rail picker pauses its page until the next verified roster", async () => {
  const names = Array.from({ length: 16 }, (_, index) => "Character " + index);
  const profile = { uid: "1", region: "Synthetic" };
  const rows = names.map(name => ({ name, level: "Lv.10" }));
  const record = value => ({ json: JSON.stringify(value) });
  const readSource = (source, query) => source.read(query);
  let next = 1, misses = 0;
  const ui = { slot: 0, readSource, openPeer: async () => ({
    ui: { slot: next++, readSource }, close: async () => {},
  }) };
  const lanes = createHsrPageLanes(ui, panel => ({ url: URL, async read(query) {
    if (query.source === "page:identity") return record(profile);
    if (query.source === "page:roster") return record({ rows });
    if (panel.slot === 1) {
      misses++;
      throw Object.assign(new Error(), { code: "SOURCE_REQUEST_NOT_OBSERVED", zeroSizePicker: true });
    }
    return record({ details: query.params.names.map(name => ({ name })) });
  } }), { count: 4, size: 4 });
  const read = (source, params = {}) => lanes.read({ source: "page:" + source, params,
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  const check = async requested => {
    const result = JSON.parse((await read("detail", { ...profile, names: requested })).json);
    assert.deepEqual(result.details.map(row => row.name).sort(), [...requested].sort());
    assert.equal(result.pending, undefined);
  };
  await read("identity");
  await read("roster", profile);
  await check(names.slice(0, 8));
  assert.equal(misses, 1);
  await check(names.slice(8));
  assert.equal(misses, 1);
  await read("identity");
  await read("roster", profile);
  await check(names);
  assert.equal(misses, 2);
});

test("an unavailable Star Rail peer during account verification leaves the verified primary usable", async () => {
  let pass = 1;
  let closed = 0;
  const readSource = (source, query) => source.read(query);
  const ui = { readSource, openPeer: async () => ({ ui: { readSource }, close: async () => closed++ }) };
  const lanes = createHsrPageLanes(ui, (_panel, primary) => ({ url: URL, read: async query => {
    if (query.source === "page:identity") {
      if (!primary && pass === 2) throw Object.assign(new Error(), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
      return { json: JSON.stringify({ uid: "1", region: "Synthetic" }) };
    }
    return { json: JSON.stringify({ rows: [{ name: "Alpha", level: "Lv.10" }] }) };
  } }), { count: 2, size: 8 });
  const read = source => lanes.read({ source: "page:" + source, params: {},
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  await read("identity");
  assert.equal(JSON.parse((await read("roster")).json).detail_batch_limit, 16);
  pass = 2;
  await read("identity");
  assert.equal(JSON.parse((await read("roster")).json).detail_batch_limit, 8);
  assert.equal(closed, 2);
});

test("a roster filter timeout preserves earlier observations and lets a peer prove detail readiness", async () => {
  const closed = [], readPaths = [];
  const profile = { uid: "1", region: "Synthetic" };
  const roster = { rows: [{ name: "Alpha", level: "Lv.10" }] };
  const record = data => ({ json: JSON.stringify(data), evidence: { generation: 1 } });
  const readSource = (source, query) => source.read(query);
  let slot = 0;
  const ui = { slot, readSource, openPeer: async () => {
    const id = ++slot;
    return { ui: { slot: id, readSource }, close: async () => closed.push(id) };
  } };
  const lanes = createHsrPageLanes(ui, panel => ({
    url: URL,
    read: async query => record(query.source === "page:identity" ? profile : roster),
    readRosterPaths: async (query, paths, accept) => {
      assert.equal(query.params.uid, profile.uid);
      readPaths.push([panel.slot, paths]);
      accept(paths[0], [panel.slot]);
      if (panel.slot === 2) throw new Error("Error: Playwright selector deadline exceeded");
    },
    readRosterTogether: async (query, readers, together) => {
      const observed = new Map();
      const parts = await together(query.signal, readers.map((read, index) => signal =>
        read([index + 1], signal, (path, cards) => observed.set(path, cards))));
      assert.deepEqual(parts, [undefined, null]);
      assert.deepEqual(observed, new Map([[1, [1]], [2, [2]]]));
      return record(roster);
    },
  }), { count: 3, size: 8 });
  const query = { source: "page:round", params: {},
    parallelPages: true, signal: new AbortController().signal, generation: 1 };
  const result = JSON.parse((await lanes.read(query)).json);
  assert.deepEqual(readPaths, [[1, [1]], [2, [2]]]);
  assert.deepEqual(closed, []);
  assert.equal(slot, 2);
  assert.deepEqual(result.roster, { ...roster, detail_batch_limit: 24 });
});

test("Star Rail checks a delayed filter click and only restarts work that was missed", async () => {
  for (const scenario of ["missed", "applied", "peer"]) {
    const paths = ["毁灭", "巡猎", "智识", "同谐", "虚无", "存护", "丰饶", "记忆", "欢愉"];
    const cards = paths.map((_, i) => ({
      display_name: "Synthetic " + i, level: "等级10", rarity: "5", badges: [],
      icon: `https://act-webstatic.mihoyo.com/darkmatter/hkrpg/fake-${i}.png`,
    }));
    const role = { uid: "1", region: "Synthetic", nickname: "Synthetic" }, scanned = [], hitTests = [];
    let picker = false, selected = "全部", firstMiss = true, checked = 0;
    const missing = () => Object.assign(new Error("selector timeout"), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
    const playwright = {
      locator(selector) {
        return {
          isVisible: async () => selector.endsWith(".card-picker-layout") ? picker : true,
          click: async () => { picker = true; selected = "全部"; },
          locator(child) {
            if (child !== ".path-filter") return { click: async () => { picker = false; } };
            return { getByText: path => ({
              evaluate: async () => {
                hitTests.push(path);
                return path === "毁灭" ? [50, 60] : null;
              },
              click: async () => {
                if (path === "巡猎" && firstMiss) {
                  firstMiss = false;
                  if (scenario === "applied") selected = path;
                  throw missing();
                }
                selected = path;
              },
            }) };
          },
        };
      },
      async evaluate(read) {
        const script = read.toString();
        if (script.includes("control.getBoundingClientRect")) return { ready: true };
        if (script.includes(".path-filter .item.active")) return picker ? selected : undefined;
        if (script.includes(".card-wrapper")) {
          scanned.push(selected);
          return { path: selected, paths: ["全部", ...paths],
            cards: selected === "全部" ? cards : [cards[paths.indexOf(selected)]] };
        }
        assert.ok(script.includes("selector + \" img.img\""));
        return [];
      },
    };
    const tab = { playwright, url: async () => HSR_PAGE, ax: { click: async point => {
      assert.deepEqual(point, [50, 60]);
      assert.deepEqual(hitTests.slice(-2), ["毁灭", "毁灭"]);
      selected = "毁灭";
    } } };
    const ui = {
      page: async () => tab, navigate: async () => tab, authentication: async () => false,
      identity: async () => { checked++; return role; },
      assertIdentity: (observed, expected) => assert.equal(observed.uid, expected.uid),
      call: async (_signal, run) => run(), measure: async (_name, _signal, run) => run(),
      click: (_tab, locator) => locator.click(),
      wait: async (_signal, read, accept) => {
        const value = await read();
        if (!accept(value)) throw missing();
        return value;
      },
      record: (_game, _url, _surface, value) => ({ json: JSON.stringify(value) }),
    };
    const source = createHsrPageSource(ui), signal = new AbortController().signal;
    const query = { params: { uid: role.uid, region: role.region }, signal, generation: 1 };
    await source.read({ ...query, source: "page:identity", params: {} });
    if (scenario === "peer") {
      const assigned = [];
      const reader = async (group, _active, accept, expectedCatalog) => {
        assigned.push(group);
        if (expectedCatalog) assert.deepEqual(expectedCatalog.cards, cards);
        for (const path of group) accept(path, [cards[paths.indexOf(path)]]);
      };
      const together = (active, work) => Promise.all(work.map(read => read(active)));
      const result = await source.readRosterTogether(query, [reader], together);
      assert.deepEqual(assigned, [paths.slice(5), paths.slice(1, 5)]);
      assert.deepEqual(scanned, ["全部", "毁灭"]);
      assert.equal(checked, 1);
      assert.equal(JSON.parse(result.json).rows.length, paths.length);
      await assert.rejects(source.readRosterPaths(query, ["巡猎"], () => assert.fail("unverified catalog"),
        { cards: cards.slice(1) }), { code: "SOURCE_DATA_INVALID" });
      continue;
    }
    const result = await source.read({ ...query, source: "page:roster" });
    assert.deepEqual(hitTests.slice(0, 2), ["毁灭", "毁灭"]);
    assert.ok(hitTests.includes("巡猎"));
    assert.deepEqual(scanned, scenario === "applied" ? ["全部", ...paths] : ["全部", "毁灭", "全部", ...paths.slice(1)]);
    assert.equal(checked, scenario === "applied" ? 1 : 2);
    assert.equal(JSON.parse(result.json).rows.length, paths.length);

    scanned.length = 0;
    await source.read({ ...query, source: "page:identity", params: {} });
    if (scenario === "missed") cards[0] = { ...cards[0], level: "等级11" };
    const fresh = await source.read({ ...query, source: "page:roster" });
    assert.deepEqual(scanned, scenario === "missed" ? ["全部", ...paths] : ["全部"]);
    const firstRow = JSON.parse(fresh.json).rows.find(row => row.name === cards[0].display_name);
    assert.equal(firstRow.level, scenario === "missed" ? "Lv.11" : "Lv.10");
  }
});

test("Star Rail drains active reads and returns untouched names when a detail request runs long", async () => {
  const names = ["Alpha", "Beta", "Gamma", "Delta"];
  const readSource = (source, query) => source.read(query);
  const ui = { readSource, openPeer: async () => ({ ui: { readSource }, close: async () => {} }) };
  const lanes = createHsrPageLanes(ui, () => ({ url: URL, read: async query => {
    if (query.source === "page:identity") return { json: JSON.stringify({ uid: "1", region: "Synthetic" }) };
    if (query.source === "page:roster") return { json: JSON.stringify({ rows: names.map(name => ({ name, level: "Lv.10" })) }) };
    const [name] = query.params.names;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { json: JSON.stringify({ details: [{ name }] }) };
  } }), { count: 2, size: 2, detailWindowMs: 5 });
  const read = (source, params = {}) => lanes.read({ source: "page:" + source, params,
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  await read("identity");
  await read("roster");
  const first = JSON.parse((await read("detail", { names })).json);
  const observed = new Set(first.details.map(row => row.name));
  assert.equal(observed.size, 2);
  assert.deepEqual(first.pending, names.filter(name => !observed.has(name)));
  const second = JSON.parse((await read("detail", { names: first.pending })).json);
  assert.deepEqual(second.details.map(row => row.name).sort(), first.pending);
  assert.equal(second.pending, undefined);
});

test("Star Rail starts verified pages before late peers open and assigns each name once", { timeout: 2000 }, async () => {
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"];
  const profile = { uid: "1", region: "Synthetic" };
  const record = value => ({ json: JSON.stringify(value) });
  const readSource = (source, query) => source.read(query);
  const observations = [];
  const verified = new Set();
  let opens = 0, startDetail, releasePages;
  const firstDetail = new Promise(resolve => { startDetail = resolve; });
  const lateDetail = new Promise(resolve => { releasePages = resolve; });
  const ui = { id: 0, readSource, async openPeer() {
    const id = ++opens;
    if (id > 1) await firstDetail;
    return { ui: { id, readSource }, close: async () => {} };
  } };
  const lanes = createHsrPageLanes(ui, panel => ({
    url: URL,
    async read(query) {
      if (query.source === "page:identity") {
        verified.add(panel.id);
        return record(profile);
      }
      if (query.source === "page:roster") return record({ rows: names.map(name => ({ name, level: "Lv.10" })) });
      assert.ok(verified.has(panel.id));
      const [name] = query.params.names;
      observations.push([panel.id, name]);
      if (panel.id < 2) {
        startDetail();
        await lateDetail;
      } else releasePages();
      return record({ details: [{ name }] });
    },
    readPeerRoster: async () => () => verified.has(panel.id),
  }), { count: 4, rosterPeers: 1, size: 2 });
  const read = (source, params = {}) => lanes.read({ source: "page:" + source, params,
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  await read("identity");
  assert.equal(JSON.parse((await read("roster", profile)).json).detail_batch_limit, names.length);
  assert.equal(opens, 1);
  const result = JSON.parse((await read("detail", { ...profile, names })).json);
  assert.ok(observations[0][0] < 2);
  assert.ok(observations.some(([page]) => page >= 2));
  assert.deepEqual(result.details.map(row => row.name).sort(), [...names].sort());
});

test("the second Star Rail round rereads the first round's portraits in reverse on each verified page", async () => {
  const reads = [[], []];
  const readSource = (source, query) => source.read(query);
  const ui = { slot: 0, readSource, openPeer: async () => ({ ui: { slot: 1, readSource }, close: async () => {} }) };
  const names = ["Alpha", "Beta", "Gamma", "Delta", "Echo", "Foxtrot"];
  const lanes = createHsrPageLanes(ui, panel => ({ url: URL, read: async query => {
    if (query.source === "page:identity") return { json: JSON.stringify({ uid: "1", region: "Synthetic" }) };
    if (query.source === "page:roster") return { json: JSON.stringify({ rows: names.map(name => ({ name, level: "Lv.10" })) }) };
    const [name] = query.params.names;
    reads[panel.slot].push(name);
    return { json: JSON.stringify({ details: [{ name }] }) };
  } }), { count: 2, size: 3 });
  const run = (source, params = {}) => lanes.read({ source: "page:" + source, params,
    parallelPages: true, signal: new AbortController().signal, generation: 1 });
  await run("identity");
  await run("roster");
  await run("detail", { names });
  const first = reads.map(route => route.splice(0));
  await run("identity");
  await run("roster");
  const second = await run("detail", { names: [...names].reverse() });
  assert.deepEqual(reads, first.map(route => [...route].reverse()));
  assert.deepEqual(JSON.parse(second.json).details.map(item => item.name).sort(), [...names].sort());
});

test("observed anonymous game pages require manual login; hidden prompts and credentials are not read", async () => {
  const ui = createPageBrowser({ tabs:{} });
  for (const label of ["去登录", "你还没有登录哦", "需要先登录才能使用养成指南工具"]) {
    for (const shown of [true,false]) {
      const element = {innerText:label,children:[],getClientRects:()=>shown?[{}]:[]};
      const credential = {getClientRects:()=>[],getAttribute:()=>"手机号"};
      Object.defineProperty(credential,"value",{get:()=>assert.fail("must not read credentials")});
      const tab = {playwright:{evaluate:async (fn,arg)=>runInNewContext(`(${fn.toString()})(arg)`,{
        arg,document:{querySelectorAll:selector=>selector==="input"?[credential]:[element]},getComputedStyle:()=>({visibility:"visible"})
      }),locator:()=>({count:async()=>0})}};
      assert.equal(await ui.authentication(tab,new AbortController().signal),shown);
      if(shown) await assert.rejects(ui.authenticatedControl(tab,".account-center-icon",new AbortController().signal),{code:"AUTHENTICATION_REQUIRED"});
    }
  }
});

test("ZZZ retries only an explicit official error once, preserving the same page and auth errors", async () => {
  for (const scenario of ["recover", "still-fails", "unknown", "auth"]) {
    let failed = true, clicks = 0, identities = 0;
    const tab = { reload: async () => {}, url: async () => "https://act.mihoyo.com/zzz/gt/character-builder-h/index.html#/",
      playwright: { getByRole: () => ({ isVisible: async () => false }),
        getByText: text => ({ text, isVisible: async () => failed && text === "出错了，请重试" && scenario !== "unknown" }),
        locator: () => ({ count: async () => 1 }) } };
    const ui = { measure: async (_name, _signal, action) => action(), navigate: async selected => { await selected.reload(); return selected; }, page: async () => tab, call: async (_signal, action) => action(),
      identity: async selected => { assert.equal(selected, tab); identities++;
        if (failed) throw Object.assign(new Error("synthetic"), { code: scenario === "auth" ? "AUTHENTICATION_REQUIRED" : "SOURCE_REQUEST_NOT_OBSERVED" });
        return { uid: "123456789", nickname: "Synthetic", region: "Synthetic region" };
      }, click: async (selected, target) => { assert.equal(selected, tab); assert.equal(target.text, "重试"); clicks++; if (scenario === "recover") failed = false; },
      wait: async (_signal, read, accept) => assert.ok(accept(await read())), record: (...args) => args };
    const read = createZzzPageSource(ui).read({ source: "page:identity", params: {},
      signal: new AbortController().signal, generation: 0 });
    if (scenario === "recover") assert.equal((await read)[3].nickname, "Synthetic");
    else await assert.rejects(read, { code: scenario === "auth" ? "AUTHENTICATION_REQUIRED" : "SOURCE_REQUEST_NOT_OBSERVED" });
    assert.equal(clicks, ["recover", "still-fails"].includes(scenario) ? 1 : 0);
    assert.equal(identities, clicks + 1);
  }
});

test("ZZZ dismisses only the observed informational notice without changing schemes", async () => {
  for (const visible of [false, true]) {
    const calls = [];
    let shown = visible;
    const tab = { playwright: { getByRole: (role, options) => {
      calls.push([role, options]);
      return { role, isVisible: async () => shown };
    } } };
    const ui = { call: async (_signal, action) => action(), click: async (_tab, target) => {
      assert.equal(target.role, "button"); calls.push("acknowledge"); shown = false;
    }, wait: async (_signal, read, accept) => assert.ok(accept(await read())) };
    assert.equal(await dismissSchemeNotice(ui, tab, new AbortController().signal), visible);
    assert.deepEqual(calls, [["heading", { name: "方案更新提示", exact: true }],
      ...(visible ? [["button", { name: "知道了", exact: true }], "acknowledge"] : [])]);
  }
});

test("ZZZ waits for a closing notice instead of clicking a disappearing button", async () => {
  for (const race of [false, true]) {
    let shown = true, button = race, clicks = 0;
    const tab = { playwright: { getByRole: role => ({
      isVisible: async () => role === "heading" ? shown : button,
    }) } };
    const ui = { call: async (_signal, action) => action(),
      click: async () => { clicks++; button = false; shown = false; throw new Error("no_matches"); },
      wait: async (_signal, read, accept) => { shown = false; assert.ok(accept(await read())); } };
    assert.equal(await dismissSchemeNotice(ui, tab, new AbortController().signal), true);
    assert.equal(clicks, race ? 1 : 0);
  }
});
function fixture({ zero = false, retained = true, freshZero = false } = {}) {
  const calls = [];
  const page = { id: "owned", url: async () => URL, markHandoff: async () => calls.push("retain"),
    goto: async () => calls.push("goto"), close: async () => calls.push("close"),
    playwright: { evaluate: async fn => fn.toString().includes("location.href") ? URL : ({ width: zero ? 0 : 1280, height: zero ? 0 : 900 }),
      domSnapshot: async () => "safe state", locator: () => ({}), getByText: () => ({}) } };
  Object.defineProperty(page, "cookies", { get() { throw new Error("credential access forbidden"); } });
  const fresh = { ...page, id: "fresh", playwright: { ...page.playwright,
    evaluate: async fn => fn.toString().includes("location.href") ? URL : ({ width: freshZero ? 0 : 1280, height: freshZero ? 0 : 900 }) } };
  const browser = { tabs: { list: async () => retained ? [{ id: page.id, url: URL }] : [],
    get: async () => page, new: async () => { calls.push("new"); return fresh; } }, capabilities: {
    list: async () => [{ id: "viewport" }], get: async id => {
      assert.equal(id, "viewport");
      return { set: async () => { zero = false; freshZero = false; calls.push("layout"); }, reset: async () => calls.push("reset") };
    } } };
  return { browser, page, calls, ui: createPageBrowser(browser) };
}

test("a broken page control requires login only with a visible prompt on the same official document", async () => {
  for (const mode of ["prompt", "foreign", "hidden", "wrong-account", "rate-limit"]) {
    const f = fixture(), signal = new AbortController().signal;
    await f.ui.page(URL, signal);
    const code = mode === "wrong-account" ? "WRONG_ACCOUNT" : mode === "rate-limit" ? "RATE_LIMITED" : "SOURCE_REQUEST_NOT_OBSERVED";
    const read = async () => { throw Object.assign(new Error(), { code }); };
    let inspected = false;
    f.page.playwright.evaluate = async (fn, arg) => {
      inspected = true;
      const location = { origin: mode === "foreign" ? "https://example.org" : "https://act.mihoyo.com", pathname: "/ys/event/calculator/index.html" };
      const label = { getClientRects: () => mode === "hidden" ? [] : [{}], innerText: "去登录", children: [] };
      return runInNewContext("(" + fn.toString() + ")(arg)", { arg, location, getComputedStyle: () => ({ visibility: "visible" }),
        document: { querySelectorAll: selector => selector === "input" ? [] : [label] } });
    };
    await assert.rejects(f.ui.readSource({ url: URL, read }, { signal }), {
      code: mode === "prompt" ? "AUTHENTICATION_REQUIRED" : code,
    });
    assert.equal(inspected, !["wrong-account", "rate-limit"].includes(mode));
  }
});

test("UI reader borrows the same browser/tab and never requires CDP or credentials", async () => {
  const f = fixture();
  assert.equal(await f.ui.page(URL, new AbortController().signal), f.page);
  assert.deepEqual(f.calls, ["retain"]);
});

test("unmounted retained tab is replaced within the same browser without touching its credentials", async () => {
  const f = fixture({ zero: true });
  assert.equal((await f.ui.page(URL, new AbortController().signal)).id, "fresh");
  await f.ui.release();
  assert.deepEqual(f.calls, ["new", "goto", "retain"]);
});

test("a fresh zero viewport gets a temporary layout repair and is restored once", async () => {
  const f = fixture({ zero: true, freshZero: true, retained: false });
  await f.ui.page(URL, new AbortController().signal);
  await f.ui.release();
  await f.ui.release();
  assert.deepEqual(f.calls, ["new", "goto", "layout", "retain", "reset"]);
});

test("page record is explicitly UI provenance, without invented HTTP facts", () => {
  const f = fixture();
  const record = f.ui.record("genshin", URL, "owned-selector", { rows: [] }, 3);
  assert.deepEqual(record.origin, { kind: "official-page", game: "genshin", url: URL });
  assert.equal(record.evidence.generation, 3);
  assert.equal(record.json, '{"rows":[]}');
  assert.equal(Object.hasOwn(record.origin, "status"), false);
});

test("navigation retries a fixed transient error once at the identical official HTTPS URL", async () => {
  for (const mode of ["throw", "error-page", "repeated-error-page", "late-error-page", "blocked-error-tab"]) {
    let current = URL, retries = 0, metadata = URL, late = mode === "late-error-page", freshURL = "about:blank", created = 0;
    const networkPage = "data:text/html," + encodeURIComponent("<p>net::ERR_DNS_NO_MATCHING_SUPPORTED_ALPN</p>");
    if (mode === "blocked-error-tab") metadata = current = networkPage;
    const fresh = { id: "fresh", url: async () => freshURL, markHandoff: async () => {},
      goto: async target => { assert.equal(target, URL); retries++; freshURL = mode === "repeated-error-page" ? networkPage : URL; },
      playwright: { evaluate: async fn => fn.toString().includes("location.href") ? freshURL : { width: 1280, height: 900 },
        locator: () => ({}), getByText: () => ({}), domSnapshot: async () => "synthetic" } };
    const metrics = createMetrics(), ui = createPageBrowser({ tabs: {
      list: async () => [{ id: "synthetic", url: metadata }, ...(created ? [{ id: fresh.id, url: freshURL }] : [])],
      new: async () => { created++; return fresh; }, get: async () => assert.fail("must retain the recovered page"),
    } }, metrics);
    const tab = { id: "synthetic", url: async () => current, playwright: { evaluate: async () => {
      if (late) { late = false; metadata = networkPage; throw new Error("synthetic blocked error-document scope"); }
      return current;
    } }, reload: async () => {
      if (mode === "throw") throw new Error("Browser reported: net::ERR_CONNECTION_RESET");
      if (mode === "blocked-error-tab") throw new Error("unsupported URL " + networkPage);
      if (mode !== "late-error-page") current = networkPage;
    }, goto: async () => assert.fail("original error tab must remain untouched") };
    const navigation = ui.navigate(tab, URL, new AbortController().signal, { reload: true });
    if (mode === "repeated-error-page") await assert.rejects(navigation, { code: "CLIENT_REQUEST_FAILED" });
    else {
      assert.equal(await navigation, fresh);
      assert.equal(await ui.page(URL, new AbortController().signal), fresh);
    }
    assert.equal(retries, 1);
    assert.equal(created, 1);
    assert.equal(metrics.drain().filter(e => e.operation === "page.navigation-retry").length, 1);
  }
});

test("a DOM setup failure at an official URL is not enough to infer a recoverable network error", async () => {
  const error = new Error("synthetic client failure");
  const ui = createPageBrowser({ tabs: { list: async () => [{ id: "synthetic", url: URL }] } });
  const tab = { id: "synthetic", url: async () => URL, reload: async () => {},
    goto: async () => assert.fail("no fixed network error evidence"),
    playwright: { evaluate: async () => { throw error; } } };
  await assert.rejects(ui.navigate(tab, URL, new AbortController().signal, { reload: true }), error);
});

test("a visible foreign document cannot be recovered using stale network-error metadata", async () => {
  const ui = createPageBrowser({ tabs: { list: async () => [{ id: "synthetic", url: "data:text/html,net::ERR_TIMED_OUT" }] } });
  const tab = { id: "synthetic", url: async () => URL, reload: async () => {},
    goto: async () => assert.fail("foreign document must stop"),
    playwright: { evaluate: async () => "https://example.org/" } };
  await assert.rejects(ui.navigate(tab, URL, new AbortController().signal, { reload: true }), { code: "SOURCE_DATA_INVALID" });
});

test("navigation does not recover certificates, authentication, unknown redirects or cancelled calls", async () => {
  for (const mode of ["certificate", "mixed-security", "authentication", "redirect", "unknown-data", "cancelled"]) {
    const controller = new AbortController(), ui = createPageBrowser({ tabs: {} });
    const reason = new Error("synthetic cancellation");
    const problem = Object.assign(new Error(["certificate", "mixed-security"].includes(mode) ? "net::ERR_CERT_AUTHORITY_INVALID" :
      "net::ERR_TIMED_OUT"), mode === "authentication" ? { code: "AUTHENTICATION_REQUIRED" } :
      mode === "mixed-security" ? { code: "ERR_CONNECTION_RESET" } : {});
    let current = URL;
    const tab = { url: async () => current, goto: async () => assert.fail("forbidden navigation retry"), reload: async () => {
      if (mode === "redirect") current = "https://example.org/";
      else if (mode === "unknown-data") current = "data:text/html,unknown";
      else { if (mode === "cancelled") controller.abort(reason); throw problem; }
    } };
    await assert.rejects(ui.navigate(tab, URL, controller.signal, { reload: true }),
      mode === "cancelled" ? reason : ["redirect", "unknown-data"].includes(mode) ? { code: "SOURCE_DATA_INVALID" } : problem);
  }
});

test("stable loading rejects an intermediate roster before accepting two equal reads", async () => {
  const f = fixture();
  const values = [[], ["one"], ["one", "two"], ["one", "two"]];
  let count = 0;
  const result = await f.ui.wait(new AbortController().signal,
    async () => values[count++], r => r.length > 0, { stable: true, timeoutMs: 1500 });
  assert.deepEqual(result, ["one", "two"]);
  assert.equal(count, 4);
});

test("cancellation after a pending SDK call prevents retention and later actions", async () => {
  const f = fixture();
  const controller = new AbortController();
  f.page.playwright.evaluate = async () => { controller.abort(new Error("cancel")); return { width: 1280, height: 900 }; };
  await assert.rejects(f.ui.page(URL, controller.signal), /cancel/);
  assert.deepEqual(f.calls, []);
});

test("a DOM setup timeout stops preflight and records the failing public operation", async () => {
  const f = fixture(), metrics = createMetrics();
  const timeout = Object.assign(new Error("synthetic DOM setup timeout"), { name: "TimeoutError" });
  f.page.playwright.evaluate = async (_read, _argument, options) => {
    assert.ok(options.timeoutMs > 0 && options.timeoutMs < 45000);
    throw timeout;
  };
  await assert.rejects(createPageBrowser(f.browser, metrics).page(URL, new AbortController().signal), timeout);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(metrics.drain().map(e => [e.operation, e.status]), [
    ["page.tabs-list", "PASS"], ["page.tab-resolve", "PASS"],
    ["page.viewport-read", "FAIL"], ["page.preflight", "FAIL"],
  ]);
});

test("page and locator DOM reads preserve arguments and propagate client timeout failures", async () => {
  const argument = { synthetic: true }, timeout = new Error("synthetic timeout");
  const read = value => value;
  await assert.rejects(readDom({ evaluate: async (fn, arg, options) => {
    assert.equal(fn, read); assert.equal(arg, argument);
    assert.deepEqual(options, { timeoutMs: 5000 });
    throw timeout;
  } }, read, argument), timeout);
});

test("a replaced retained tab at an unexpected origin fails before any UI action", async () => {
  const f = fixture();
  await f.ui.page(URL, new AbortController().signal);
  f.browser.tabs.list = async () => [{ id: "owned", url: "https://example.com/" }];
  await assert.rejects(f.ui.page(URL, new AbortController().signal), { code: "SOURCE_DATA_INVALID" });
  assert.deepEqual(f.calls, ["retain"]);
});

test("identity closes an observed still-open panel with one bounded repair", async () => {
  let opened = true, clicks = 0;
  const ui = createPageBrowser({ tabs: {} });
  const tab = { playwright: {
    evaluate: async fn => fn.toString().includes('const fields') ? { loginVisible: false } :
      [{ uid: "123456789", nickname: "Synthetic", region: "Synthetic" }],
    locator: selector => ({ isVisible: async () => opened, click: async () => {
      assert.equal(selector, '.mhy-game-role-message-box-header-close-icon');
      clicks++; if (clicks === 2) opened = false;
    } }),
  } };
  const role = await ui.identity(tab, new AbortController().signal, async () => assert.fail('already open'));
  assert.equal(role.uid, '123456789'); assert.equal(clicks, 2); assert.equal(opened, false);
});

test("rendered rate or risk notices stop page access before business actions", async () => {
  for (const [message,visible,expected] of [["操作过于频繁，请稍后再试",true,"RATE_LIMITED"],
      ["请先完成安全验证",true,"RISK_CONTROL"],["请求太频繁",false,null],["方案更新提示",true,null]]) {
    const f=fixture();
    f.page.playwright.evaluate=async (fn,arg)=>runInNewContext("("+fn.toString()+")(arg)",{
      arg,document:{documentElement:{clientWidth:800,clientHeight:600},querySelectorAll:()=>[{
        innerText:message,getClientRects:()=>visible?[{}]:[]}]},getComputedStyle:()=>({visibility:"visible"})
    });
    const read=f.ui.page(URL,new AbortController().signal);
    if(expected) await assert.rejects(read,{code:expected});
    else assert.equal(await read,f.page);
  }
});

test("a verified bound page checks its current visible state in one browser read", async () => {
  for (const [scenario, expected] of [["ready", null], ["foreign", "SOURCE_DATA_INVALID"],
    ["login", "AUTHENTICATION_REQUIRED"], ["rate", "RATE_LIMITED"], ["risk", "RISK_CONTROL"],
    ["zero", "CLIENT_PAGE_UNAVAILABLE"]]) {
    const f = fixture(), signal = new AbortController().signal;
    await f.ui.page(URL, signal);
    let reads = 0;
    f.browser.tabs.list = async () => assert.fail("already bound to the verified page");
    f.page.url = async () => assert.fail("verify the visible document in the same observation");
    f.page.playwright.evaluate = async (fn, arg) => {
      reads++;
      const label = innerText => ({ innerText, children: [], getClientRects: () => [{}] });
      const location = new globalThis.URL(scenario === "foreign" ? "https://example.org/" : URL);
      return runInNewContext(`(${fn.toString()})(arg)`, { arg, location,
        getComputedStyle: () => ({ visibility: "visible" }),
        document: { documentElement: { clientWidth: scenario === "zero" ? 0 : 800, clientHeight: 600 },
          querySelectorAll(selector) {
            assert.notEqual(scenario, "foreign");
            if (selector.startsWith("[role=")) {
              if (scenario === "rate") return [label("操作过于频繁")];
              if (scenario === "risk") return [label("请先完成安全验证")];
            }
            return scenario === "login" && selector !== "input" ? [label("去登录")] : [];
          } },
      });
    };
    const check = f.ui.verifyPage(f.page, URL, signal);
    if (expected) await assert.rejects(check, { code: expected });
    else await check;
    assert.equal(reads, 1);
  }
});
