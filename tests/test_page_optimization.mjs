import test from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { createGenshinPageSource } from "../src/hoyo_roster/games/genshin/page_source.mjs";
import { createMetrics } from "../src/hoyo_roster/client_metrics.mjs";

function fixture({ delayedSelection = false, delayedBack = false, delayedLabels = false, missedClicks = 0, clickError = null,
  names = ["Alpha", "Beta", "Gamma", "Delta"], hitTestClicks = false, unsupported = null } = {}) {
  const selected = new Set();
  const counts = { reload: 0, back: 0, clicks: 0, markerReads: 0, paintedClicks: 0 };
  const pending = [];
  function advanceMarkers() {
    for (const action of [...pending]) if (--action.reads === 0) {
      action.toggle(); pending.splice(pending.indexOf(action), 1);
    }
  }
  let edit = false, nickname = "Synthetic", current, blocker = "none";
  let backReads = 0;
  let hiddenReads = 0;
  let noticeReads = null;
  const role = { uid: "123456789", nickname: "Synthetic", region: "Synthetic region" };
  const inputs = value => [{ value: String(value) }, { value: "90" }];
  const cards = names.map(name => ({
    querySelector(selector) {
      if (selector === ".gt-avatar-selected") return selected.has(name) ? {} : null;
      return { textContent: selector === ".gt-avatar-name p" ? "Lv.50" : name };
    },
  }));
  const containers = () => [...selected].map(name => ({
    querySelector(selector) {
      return { innerText: selector === ".avatar-section" ? name : "Synthetic weapon",
        textContent: "已同步拥有角色的信息", querySelectorAll: () => inputs(50) };
    },
    querySelectorAll: () => ["普通攻击", "元素战技", "元素爆发"].map(category => ({
      innerText: category + "\nSynthetic skill", querySelectorAll: () => inputs(1),
    })),
  }));
  const labels = names.map((textContent, index) => {
    const label = { textContent, getClientRects: () => !edit && hiddenReads-- <= 0 ? [{}] : [],
      getBoundingClientRect: () => ({ x: index, y: 1, width: 0, height: 0 }),
      contains: element => element === label,
      closest: selector => selector === ".character-item" ? { contains: () => false } : null };
    return label;
  });
  const document = { querySelector: () => ({}), querySelectorAll: selector => {
    if (selector === ".character-item") return cards;
    if (selector === ".character-item p.gt-mobile-caption-c2-3") return labels;
    return containers();
  }, elementFromPoint: x => {
    const currentBlocker = blocker;
    if (blocker === "closing") blocker = "none";
    if (currentBlocker === "none") return hitTestClicks ? labels[x] : null;
    return { closest: selector => (selector === ".character-popper") === (currentBlocker === "hover") ? {} : null };
  } };
  const target = name => ({ text: name, evaluate: async () => {
    if(name === "已拥有")return true;
    const state={point:hitTestClicks && blocker === "none" ? [names.indexOf(name), 1] : null,
      hover:blocker === "hover",blocked:blocker !== "none"};
    if(blocker === "closing")blocker="none";
    return state;
  }, isVisible: async () => name === unsupported?.reason
    ? noticeReads !== null && ++noticeReads >= 3 : !edit && (name === "已拥有" || hiddenReads-- <= 0),
    click: async () => {
      if (name === "选择角色") { blocker = "none"; return; }
      counts.clicks++;
      if (name === unsupported?.name) { noticeReads = 0; return; }
      if (missedClicks-- > 0) return;
      const toggle = () => { if (selected.has(name)) selected.delete(name); else selected.add(name); };
      if (delayedSelection) pending.push({ reads: 3, toggle }); else toggle();
      if (clickError) throw clickError;
    } });
  const tab = { id: "synthetic", reload: async () => { counts.reload++; edit = false; selected.clear(); },
    back: async () => { counts.back++; edit = false; backReads = delayedBack ? 3 : 0; hiddenReads = delayedLabels ? 3 : 0; },
    url: async () => "https://act.mihoyo.com/ys/event/calculator/index.html#/character" + (edit || backReads-- > 0 ? "/edit" : ""),
    playwright: {
      evaluate: async (fn, argument) => {
        advanceMarkers();
        return runInNewContext("(" + fn.toString() + ")(argument)", {
          document, argument, getComputedStyle: () => ({ visibility: "visible" }),
        });
      },
      domSnapshot: async () => "Synthetic state",
      getByText: target,
      getByRole: () => ({ click: async () => { edit = true; } }),
      locator: selector => ({
        count: async () => 1,
        innerText: async () => nickname,
        filter: ({ has }) => ({ click: target(has.text).click, getByText: target,
          evaluate: async fn => {
            counts.markerReads++;
            advanceMarkers();
            return fn(cards[names.indexOf(has.text)]);
          } }),
      }),
    } };
  if (hitTestClicks) tab.ax = { click: async ([index]) => {
    counts.paintedClicks++;
    await target(names[index]).click();
  } };
  current = tab;
  const ui = { page: async () => current, navigate: async (selected, _url, _signal, { reload = false } = {}) => {
    if (reload) await selected.reload(); else edit = false;
    return selected;
  }, identity: async () => ({ ...role }),
    assertIdentity: (a, b) => { if (a.uid !== b.uid || a.region !== b.region) throw Object.assign(new Error(), { code: "WRONG_ACCOUNT" }); },
    call: async (signal, action) => { signal.throwIfAborted(); const result = await action(); signal.throwIfAborted(); return result; },
    measure: async (_name, signal, action) => ui.call(signal, action),
    wait: async (signal, read, accept, { stable = false } = {}) => {
      let prior;
      for (let i = 0; i < 8; i++) {
        const value = await ui.call(signal, read), encoded = JSON.stringify(value);
        if (accept(value)) { if (!stable || encoded === prior) return value; prior = encoded; }
        else prior = undefined;
      }
      throw Object.assign(new Error("synthetic wait"), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
    },
    click: async (_tab, locator, signal) => {
      await ui.call(signal, locator.click);
      return unsupported && locator.text === unsupported.name ? unsupported.reason : "Synthetic state";
    },
    record: (_game, _url, _surface, data) => data,
  };
  const reader = createGenshinPageSource(ui);
  const query = (source, extra = {}, generation = 0) => ({ source, params: { uid: role.uid, region: role.region, ...extra }, body: null, generation, signal: new AbortController().signal });
  return { counts, reader, query, selected, setUid: uid => { role.uid = uid; }, setBlocker: value => { blocker = value; }, setNickname: n => { nickname = n; }, replacePage: () => { current = { ...tab, id: "replacement" }; } };
}

test("Genshin reuses only the current round, reconciles selected cards and returns the requested details", async () => {
  const f = fixture();
  const roster = await f.reader.read(f.query("page:roster"));
  assert.equal(roster.rows.length, 4);
  const first = await f.reader.read(f.query("page:detail", { names: ["Alpha", "Beta"] }));
  assert.deepEqual(Array.from(first.details, d => d.name), ["Alpha", "Beta"]);
  const second = await f.reader.read(f.query("page:detail", { names: ["Gamma", "Delta"] }));
  assert.deepEqual(Array.from(second.details, d => d.name), ["Gamma", "Delta"]);
  assert.equal(f.counts.reload, 1);
  assert.equal(f.counts.back, 1);
  assert.equal(f.counts.markerReads, 6); // One targeted read per settled toggle.
  await f.reader.read(f.query("page:roster"));
  assert.equal(f.counts.reload, 2); // A second pass must prepare fresh observations.
});

test("a freshly opened Genshin page verifies its role and roster without a second navigation", async () => {
  const f = fixture();
  const observed = await f.reader.preparePeerRoster(f.query("page:roster"));
  assert.equal(observed.identity.uid, f.query("page:roster").params.uid);
  assert.equal(observed.result.rows.length, 4);
  assert.equal(f.counts.reload, 0);
});

test("Genshin returns the same eight details as two groups of four", async () => {
  const names = Array.from({length: 8}, (_, n) => `Synthetic-${n}`);
  const batched = fixture({ names, hitTestClicks: true });
  const split = fixture({ names });
  for (const f of [batched, split]) await f.reader.read(f.query("page:roster"));
  const combined = await batched.reader.read(batched.query("page:detail", { names }));
  const first = await split.reader.read(split.query("page:detail", { names: names.slice(0, 4) }));
  const second = await split.reader.read(split.query("page:detail", { names: names.slice(4) }));
  assert.equal(JSON.stringify(combined.details), JSON.stringify([...first.details, ...second.details]));
  assert.equal(batched.counts.paintedClicks, 8);
  assert.equal(batched.counts.back, 0);
  assert.equal(split.counts.back, 1);
});

test("parallel Genshin batches observe a fresh owned selector before choosing the next group", async () => {
  const f = fixture();
  await f.reader.read(f.query("page:roster"));
  const read = names => f.reader.read({ ...f.query("page:detail", { names }), parallelPages: true });
  await read(["Alpha", "Beta"]);
  const second = await read(["Gamma", "Delta"]);
  assert.deepEqual(second.details.map(item => item.name), ["Gamma", "Delta"]);
  assert.equal(f.counts.back, 0);
  assert.equal(f.counts.reload, 2);
  assert.equal(f.counts.clicks, 4);
});

test("Genshin keeps the unsupported owned row in a full batch", async () => {
  const unsupported = {
    name: "奇偶·女性",
    reason: "完成特定任务可达成奇偶突破、升级条件，养成计算器中暂不支持奇偶相关的计算",
  };
  const supported = Array.from({length: 7}, (_, n) => `Synthetic-${n}`);
  const names = [...supported.slice(0, 3), unsupported.name, ...supported.slice(3)];
  const f = fixture({ names, unsupported, hitTestClicks: true });
  await f.reader.read(f.query("page:roster"));
  const result = await f.reader.read(f.query("page:detail", { names }));
  assert.equal(result.details.length, names.length);
  assert.deepEqual(result.details.find(detail => detail.name === unsupported.name),
    { ...unsupported, status: "unsupported" });
  assert.deepEqual(Array.from(result.details.filter(detail => detail.synced), detail => detail.name),
    supported);
  assert.deepEqual([...f.selected], supported);
});

test("Genshin refuses stale login generations, replaced pages and an observed changed nickname", async () => {
  for (const scenario of ["generation", "replacement", "identity"]) {
    const f = fixture();
    await f.reader.read(f.query("page:roster"));
    if (scenario === "replacement") f.replacePage();
    if (scenario === "identity") f.setNickname("Other synthetic person");
    await assert.rejects(f.reader.read(f.query("page:detail", { names: ["Alpha"] }, scenario === "generation" ? 1 : 0)),
      { code: scenario === "identity" ? "WRONG_ACCOUNT" : "SOURCE_DATA_INVALID" });
    f.setNickname("Synthetic");
    await assert.rejects(f.reader.read(f.query("page:detail", { names: ["Alpha"] })), { code: "SOURCE_DATA_INVALID" });
  }
});

test("Genshin waits for delayed selection rendering without toggling a pending click twice", async () => {
  const f = fixture({ delayedSelection: true });
  await f.reader.read(f.query("page:roster"));
  await f.reader.read(f.query("page:detail", { names: ["Alpha", "Beta"] }));
  const result = await f.reader.read(f.query("page:detail", { names: ["Gamma", "Delta"] }));
  assert.deepEqual(Array.from(result.details, d => d.name), ["Gamma", "Delta"]);
  assert.equal(f.counts.clicks, 6);
});

test("Genshin waits for back navigation even when the old selector is already visible", async () => {
  const f = fixture({ delayedBack: true });
  await f.reader.read(f.query("page:roster"));
  await f.reader.read(f.query("page:detail", { names: ["Alpha"] }));
  const result = await f.reader.read(f.query("page:detail", { names: ["Beta"] }));
  assert.equal(result.details[0].name, "Beta");
  assert.equal(f.counts.back, 1);
});

test("Genshin waits for returned card labels to render after route and owned-tab readiness", async () => {
  const f = fixture({ delayedLabels: true });
  await f.reader.read(f.query("page:roster"));
  await f.reader.read(f.query("page:detail", { names: ["Alpha"] }));
  const result = await f.reader.read(f.query("page:detail", { names: ["Beta"] }));
  assert.equal(result.details[0].name, "Beta");
});

test("Genshin verifies an applied click after the client's wrapped timeout but propagates unrelated errors", async () => {
  for (const timeout of [true, false]) {
    const clickError = new Error(timeout ? "Error: Timed out after 200ms waiting for selector synthetic" : "Synthetic transport failure");
    const f = fixture({ delayedSelection: true, clickError });
    await f.reader.read(f.query("page:roster"));
    const result = f.reader.read(f.query("page:detail", { names: ["Alpha"] }));
    if (timeout) assert.equal((await result).details[0].name, "Alpha");
    else await assert.rejects(result, /Synthetic transport failure/);
    assert.equal(f.counts.clicks, 1);
  }
});

test("Genshin repairs one observed missed action and rejects a persistently missing selection", async () => {
  for (const missedClicks of [1, 2]) {
    const f = fixture({ missedClicks });
    await f.reader.read(f.query("page:roster"));
    const result = f.reader.read(f.query("page:detail", { names: ["Alpha"] }));
    if (missedClicks === 1) assert.equal((await result).details.length, 1);
    else await assert.rejects(result, { code: "SOURCE_DATA_INVALID" });
    assert.equal(f.counts.clicks, 2);
  }
});

test("Genshin refreshes the official identity page after shared login instead of trusting a stale anonymous SPA", async () => {
  const f = fixture();
  const role = await f.reader.read({...f.query("page:identity"),params:{},generation:1});
  assert.equal(role.uid,"123456789");
  assert.equal(f.counts.reload,1);
  await assert.rejects(f.reader.read(f.query("page:detail",{names:["Alpha"]},1)),{code:"SOURCE_DATA_INVALID"});
});

test("Genshin rereads live identity without reloading an established page, refreshing for a new login generation", async () => {
  const f = fixture();
  const identityQuery = generation => ({ ...f.query("page:identity", {}, generation), params: {} });
  await f.reader.read(identityQuery(0));
  f.setUid("987654321");
  assert.equal((await f.reader.read(identityQuery(0))).uid, "987654321");
  assert.equal(f.counts.reload, 1);
  await f.reader.read(identityQuery(1));
  assert.equal(f.counts.reload, 2);
  f.replacePage();
  await f.reader.read(identityQuery(1));
  assert.equal(f.counts.reload, 3);
  await f.reader.read({ ...identityQuery(1), recheck: true });
  assert.equal(f.counts.reload, 4);
});

test("Genshin waits for a closing overlay without dismissing it or accepting a persistent blocker", async () => {
  const f=fixture();
  await f.reader.read(f.query("page:roster"));
  f.setBlocker("closing");
  const result=await f.reader.read(f.query("page:detail",{names:["Alpha"]}));
  assert.equal(result.details.length,1);
});

test("cancelling a cached round prevents any later navigation or returned details", async () => {
  const f = fixture();
  await f.reader.read(f.query("page:roster"));
  await f.reader.read(f.query("page:detail", { names: ["Alpha"] }));
  const controller = new AbortController(); controller.abort(new Error("Synthetic cancellation"));
  await assert.rejects(f.reader.read({ ...f.query("page:detail", { names: ["Beta"] }), signal: controller.signal }), /Synthetic cancellation/);
  assert.equal(f.counts.back, 0);
});

test("metrics keep unique fixed metadata, record failures and drain without retaining results", async () => {
  const metrics = createMetrics();
  assert.deepEqual(await metrics.measure("source.read", async () => ({ private: "synthetic" }), { game: "genshin" }), { private: "synthetic" });
  await assert.rejects(metrics.measure("source.read", async () => { throw new Error("synthetic private error"); }));
  const events = metrics.drain();
  assert.deepEqual(events.map(e => e.id), [1, 2]);
  assert.deepEqual(events.map(e => e.status), ["PASS", "FAIL"]);
  assert.ok(events.every(e => e.duration_ms >= 0));
  assert.equal(JSON.stringify(events).includes("synthetic"), false);
  assert.deepEqual(metrics.drain(), []);
});

test("active runner pumps only single requests and hands back login questions immediately", async () => {
  const { pumpWindow } = await import("../src/hoyo_roster/client_runner.mjs");
  let pumps = 0, records = 0;
  const task = { status: () => ({ done: false, question: null }), pump: async options => {
    assert.equal(options.maxRequests, 1); pumps++;
    return { done: false, question: { attempt: 1 } };
  } };
  assert.equal((await pumpWindow(task, { onStep: () => { records++; } })).question.attempt, 1);
  assert.equal(pumps, 1); assert.equal(records, 1);
  await pumpWindow(task, { budgetMs: 0 });
  assert.equal(pumps, 1);
});

for (const clipped of [false, true]) test(`ZZZ reuses a roster and verifies the selected owned card (clipped=${clipped})`, async () => {
  const { createZzzPageSource } = await import("../src/hoyo_roster/games/zzz/page_source.mjs");
  const role = { uid: "123456789", region: "Synthetic", nickname: "Synthetic" };
  let captionClicks = 0, readyChecks = 0;
  let opened = false, currentName = "Initial", scans = 0, reloads = 0, captionPrepared = false;
  const rect = () => ({ x: 0, y: 0, width: 100, height: 100 });
  const header = { textContent: "选择代理人", getBoundingClientRect: rect, contains: () => true };
  const cardFor = name => ({ getBoundingClientRect: rect,
    contains: () => true, querySelector: selector => selector === ".gt-card__content.active" ? (name === currentName ? {} : null) : { textContent: name, getBoundingClientRect: rect },
    closest: selector => selector === ".gt-dialog__main" ? { querySelector: () => header } :
      clipped && !captionPrepared ? { getBoundingClientRect: () => ({ left: 0, right: 100, top: 0, bottom: 30 }) } : null,
    innerText: "Lv.50 " + name });
  const marker = text => ({ textContent: text, children: [], getBoundingClientRect: rect,
    parentElement: { innerText: text + " synthetic " + currentName, parentElement: { innerText: text + " synthetic " + currentName } },
    closest: () => ({ innerText: text + " synthetic " + currentName }) });
  const document = { elementFromPoint: () => ({}), body: { innerText: "Synthetic" }, querySelectorAll(selector) {
    if (selector === ".agent-list__row .gt-card") { scans++; return [cardFor("Alpha"), cardFor("Beta")]; }
    if (selector === "div.relative.z-2") return [{ textContent: currentName, parentElement: { classList: { contains: () => true } } }];
    if (selector === "p,div") return ["当前音擎", "当前技能等级", "当前装备驱动盘"].map(marker);
    if (selector === ".agent-list__row") return opened ? [{ getBoundingClientRect: rect, querySelectorAll: () => [cardFor("Alpha"),cardFor("Beta")] }] : [];
    return [];
  } };
  const target = name => ({ isVisible: async () => name === "选择代理人" ? opened : true,
    click: async () => {
      captionClicks++;
      assert.ok(readyChecks > 0);
      captionPrepared = true;
      opened = name === "Beta" && currentName !== name;
      currentName = name;
    } });
  const tab = { id: "synthetic", reload: async () => { reloads++; }, url: async () => "https://act.mihoyo.com/zzz/gt/character-builder-h/index.html#/",
    playwright: { evaluate: async (fn, arg) => runInNewContext("(" + fn.toString() + ")(arg)", {
      document, arg, innerWidth: 1280, innerHeight: 720,
    }),
      getByRole: () => ({ isVisible: async () => false }), getByText: target,
      locator: () => ({ click: async () => { opened = true; captionPrepared = false; }, filter: ({ has }) => ({
        isVisible: async () => opened, innerText: async () => "Lv.50 " + has.text,
        evaluate: async fn => runInNewContext("(" + fn.toString() + ")(card)", { card: cardFor(has.text), getComputedStyle: () => ({ visibility: "visible" }) }),
        getByText: target,
      }) }),
    } };
  // The card locator's text is only a synthetic matching label.
  const oldTarget = tab.playwright.getByText;
  tab.playwright.getByText = name => ({ ...oldTarget(name), text: name });
  const ui = { page: async () => tab, navigate: async selected => { await selected.reload(); return selected; }, identity: async () => role, assertIdentity: () => {},
    call: async (signal, fn) => { signal.throwIfAborted(); return fn(); },
    measure: async (name, _signal, fn) => {
      const result = await fn();
      if (name === "zzz.caption-ready") readyChecks++;
      return result;
    },
    click: async (_tab, locator) => { await locator.click(); return "当前技能等级"; },
    wait: async (_signal, read, accept) => {
      const value = await read();
      if (!accept(value)) throw Object.assign(new Error("Synthetic missed acknowledgement"), { code: "SOURCE_REQUEST_NOT_OBSERVED" });
      return value;
    },
    record: (_game, _url, _surface, value) => value,
  };
  const source = createZzzPageSource(ui);
  const query = (kind, names) => ({ source: "page:" + kind, body: null, generation: 0, signal: new AbortController().signal,
    params: { uid: role.uid, region: role.region, ...(names ? { names } : {}) } });
  await source.read(query("roster"));
  const first = await source.read(query("detail", ["Alpha"]));
  const batch = await source.read(query("detail", ["Alpha", "Beta"]));
  assert.equal(first.details[0].name, "Alpha"); assert.equal(first.details[0].display_name, "Alpha");
  assert.deepEqual(batch.details[0], first.details[0]);
  assert.equal(batch.details[1].name, "Beta"); assert.equal(batch.details[1].display_name, "Beta");
  assert.ok(batch.details[1].current_skills.includes("Beta"));
  for (const names of [["Beta", "Beta"], ["Beta", "Unknown"]]) {
    await assert.rejects(source.read(query("detail", names)), {code:"SOURCE_DATA_INVALID"});
  }
  const repeated = await source.read(query("detail", ["Beta"]));
  assert.equal(repeated.details[0].display_name, "Beta");
  assert.ok(repeated.details[0].current_skills.includes("Beta"));
  assert.equal(scans, 1);
  assert.equal(captionClicks, 5);
  assert.equal(readyChecks, 4);
  role.uid = "987654321";
  assert.equal((await source.read({ ...query("identity"), params: {} })).uid, "987654321");
  assert.equal(reloads, 1); // Only the roster refreshed; identity reopened its live panel.
  await source.read({ ...query("identity"), params: {}, generation: 1 });
  assert.equal(reloads, 2);
  await source.read({ ...query("identity"), params: {}, generation: 1, recheck: true });
  assert.equal(reloads, 3);
});


test("Genshin dismisses an observed character hover but refuses an unknown overlay", async () => {
  for (const kind of ["hover", "unknown"]) {
    const f = fixture();
    await f.reader.read(f.query("page:roster"));
    f.setBlocker(kind);
    const read = f.reader.read(f.query("page:detail", { names: ["Alpha"] }));
    if (kind === "hover") assert.equal((await read).details[0].name, "Alpha");
    else { await assert.rejects(read, { code: "SOURCE_DATA_INVALID" }); assert.equal(f.selected.size, 0); }
  }
});
