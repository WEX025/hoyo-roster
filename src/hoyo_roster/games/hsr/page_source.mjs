import { createHash } from "node:crypto";
import { hitPoint, missedPageAction, pagePanelLimits, pageSourceNames, readDom } from "../../client_page.mjs";
import { sourceFailure } from "../../client_network.mjs";
import { referenceRelicSet } from "./relic_reference.mjs";

export const PAGE = "https://act.mihoyo.com/sr/event/cultivation-tool/index.html";
const PATHS = ["毁灭", "巡猎", "智识", "同谐", "虚无", "存护", "丰饶", "记忆", "欢愉"];
const CORE_TRACES = ["普攻", "战技", "终结技", "天赋"];
const TRACE_LEVEL = /^(\d+)(?:\s*\+(\d+))?$/;
const PICKER = ".popup-picker-layout.card-picker-layout";
const ACCOUNT = ".account-switch .switch-container";
const TOOLBAR = ".tool-suggestion .character-bar .character-item";
const OPEN_PICKER = ".tool-suggestion .character-bar .control-all";
const SUGGESTION_PAGE = PAGE + "#/tools/suggestion";
const UNOWNED = "07a06ed248d6cbe7e7632c69382638d70d51cf92f339988b3424b9a6868254b6";

function asset(value) {
  if (!value) return null;
  const parsed = new URL(value, PAGE);
  if (parsed.origin !== "https://act-webstatic.mihoyo.com" ||
      !/^\/darkmatter\/hkrpg\/[\w/-]+\.(?:png|webp)$/.test(parsed.pathname)) return null;
  return parsed.origin + parsed.pathname;
}

function rosterCards(tab) {
  return readDom(tab.playwright, selector => {
    const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility === "visible";
    const picker = [...document.querySelectorAll(selector)].find(visible);
    if (!picker || picker.querySelector(".header .title")?.innerText.trim() !== "选择角色") return null;
    const items = [...picker.querySelectorAll(".path-filter .item")];
    return {
      path: items.find(e => e.classList.contains("active"))?.innerText.trim(),
      paths: items.map(e => e.innerText.trim()),
      cards: [...picker.querySelectorAll(".card-wrapper")].filter(visible).map(card => ({
        display_name: card.querySelector(".name")?.innerText.trim(),
        level: card.querySelector(".tag")?.innerText.trim(),
        rarity: card.querySelector(".image-card")?.className.match(/\bimage-card--rarity-(\d)\b/)?.[1],
        icon: card.querySelector("img.img")?.getAttribute("src"),
        // This is a visible image label reading 未拥有, not application state.
        badges: [...card.querySelectorAll("img.state-tag")].map(img => img.getAttribute("src")),
      })),
    };
  }, PICKER);
}

function pickerPath(tab) {
  return readDom(tab.playwright, selector =>
    document.querySelector(selector + " .path-filter .item.active")?.innerText.trim(), PICKER);
}

function catalogKey(observation) {
  return JSON.stringify([...observation.cards].sort((a, b) => a.icon.localeCompare(b.icon)));
}

function pickerHasLayout(tab) {
  return readDom(tab.playwright, selector => {
    if (location.hash !== "#/tools/suggestion") return false;
    const controls = document.querySelectorAll(selector);
    if (controls.length !== 1) return false;
    const [control] = controls;
    const rect = control.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(control).visibility === "visible";
  }, OPEN_PICKER);
}

export async function sampleHsrDetail(expected) {
  const sample = () => {
    const visible = e => e && e.getClientRects().length > 0 && getComputedStyle(e).visibility === "visible";
    const selected = document.querySelector(".tool-suggestion .character-bar .character-item.is-active img.img");
    if (selected?.getAttribute("src")?.split("?")[0] !== expected.icon) return { waiting: "portrait" };
    if ([...document.querySelectorAll(".card-picker-layout")].some(visible)) return { waiting: "picker" };
    const body = [...document.querySelectorAll(".tool-suggestion .suggestion-detail")].find(visible);
    if (!body) {
      const tool = [...document.querySelectorAll(".tool-suggestion")].find(visible);
      const failed = tool?.innerText.includes("加载失败");
      return { waiting: failed ? "load-error" : "content" };
    }
    const txt = e => e?.innerText?.trim();
    const level = txt(body.querySelector(".suggestion-level__cur-level"));
    const name = txt(body.querySelector(".suggestion-summary .avatar-name"));
    if (name !== expected.name) return { waiting: "name" };
    if (level !== expected.level) return { waiting: "level" };
    const ownedRelics = body.querySelector(".suggestion-relic .cards-mine");
    const coneSection = [...body.querySelectorAll(".suggestion-equipment .section")]
      .find(section => txt(section.querySelector(".title")) === "当前光锥");
    if (!ownedRelics || !coneSection) return { waiting: "equipment" };
    const cone = coneSection.querySelector(".equipment-card.current");
    const coneText = txt(coneSection.querySelector(".cols"));
    const relicIcon = node => node?.getAttribute("src")?.split("?")[0];
    const setReferences = new Map();
    const matchedSegments = [];
    for (const card of body.querySelectorAll(".suggestion-relic .cards-reco .relic-recommended")) {
      const match = card.querySelector(".card-cover--matched");
      const label = card.querySelector(".fg .info");
      const image = card.querySelector("img.img:is(.relic-set--regular, .relic-set--planar)");
      const icon = relicIcon(image);
      const set = txt(label);
      if (!icon || !set || !visible(card) || !visible(match) || !visible(label)) continue;
      if (!setReferences.has(icon)) setReferences.set(icon, set);
      else if (setReferences.get(icon) !== set) setReferences.set(icon, null);
      const planar = image.classList.contains("relic-set--planar");
      if (visible(image) && txt(match) === (planar ? "2" : "4")) matchedSegments.push({ icon, set, planar });
    }
    // Associate the value column only with the labels from that same current table.
    const panel = [...body.querySelectorAll(".suggestion-property .property-table")].map(table => ({
      heading: txt(table.querySelector(".prop-value .table-th")),
      names: [...table.querySelectorAll(".prop-name .table-td")].map(txt),
      values: [...table.querySelectorAll(".prop-value .table-td")].map(cell => ({
        value: [...cell.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
          .map(node => node.textContent).join("").trim(),
        rank_bonuses: [...cell.querySelectorAll(".rank-affections")].map(bonus => ({
          value: txt(bonus.querySelector(".add-num")),
          rank: txt(bonus.querySelector(".rank-num .rank")),
        })),
      })),
    }));
    return {
      name,
      level,
      traces: [...body.querySelectorAll(".skills-index__list .skills-index__item")].map(item => [
        txt(item.querySelector(".skills-index__name")), txt(item.querySelector(".skills-index__num")),
      ]),
      lightCone: coneText === "未装备光锥" ? null : cone ? {
        name: txt(cone.querySelector(".equipment-name")),
        level: txt(cone.querySelector(".equipment-level")),
        rarity: cone.className.match(/\bequipment-card--(\d)\b/)?.[1],
      } : false,
      relics: [...ownedRelics.querySelectorAll(".relic-dressed")].map(card => {
        if (txt(card) === "未穿戴") return null;
        const image = card.querySelector("img.img");
        return { name: txt(card.querySelector(".info .name")), level: txt(card.querySelector(".info .level")),
          rarity: card.querySelector(".image-card")?.className.match(/\bimage-card--rarity-(\d)\b/)?.[1],
          icon: image?.getAttribute("src"), observedSet: setReferences.get(relicIcon(image)) ?? null };
      }),
      panel, matchedSegments,
    };
  };
  if (!expected.sliceMs || typeof setTimeout !== "function") return { value: sample(), stable: null };
  const deadline = Date.now() + expected.sliceMs;
  let value, previous;
  do {
    value = sample();
    const candidate = !value.waiting || value.waiting === "load-error";
    const encoded = candidate ? JSON.stringify(value) : undefined;
    if (candidate && encoded === previous) return { value, stable: true };
    previous = encoded;
    // These timers and all DOM access stay within this bounded read-only call.
    await new Promise(resolve => setTimeout(resolve, candidate ? 35 : 40));
  } while (Date.now() < deadline);
  return { value, stable: false };
}

function currentPanel(tables) {
  if (tables.length !== 1) throw sourceFailure("SOURCE_DATA_INVALID");
  const [{ heading, names, values }] = tables;
  if (heading !== "当前数值" || names.length !== values.length || new Set(names).size !== names.length ||
      names.some(name => !name)) throw sourceFailure("SOURCE_DATA_INVALID");
  return Object.fromEntries(names.flatMap((name, i) => {
    const { value, rank_bonuses } = values[i];
    if (["-", "--", "—", "暂无"].includes(value) && !rank_bonuses.length) return [];
    return [[name, {
      value,
      rank_bonuses: rank_bonuses.map(bonus => ({ value: bonus.value, rank: Number(bonus.rank) })),
    }]];
  }));
}

function fullSetLabels(items, matchedSegments) {
  const labels = [];
  if (items.length !== 6 || !matchedSegments.length) return labels;
  // A marked recommendation that accounts for every slot of its type can
  // identify the other equipped pieces once its icon identifies one of them.
  for (const [start, end, planar] of [[0, 4, false], [4, 6, true]]) {
    const matches = matchedSegments.filter(match => match.planar === planar);
    const equipped = items.slice(start, end);
    if (matches.length !== 1 || !equipped.every(Boolean)) continue;
    const [{ icon, set }] = matches;
    if (!equipped.some(item => asset(item.icon) === icon && item.observedSet === set) ||
        equipped.some(item => item.observedSet && item.observedSet !== set)) continue;
    for (let slot = start; slot < end; slot++) labels[slot] = set;
  }
  return labels;
}

function verifiedReferenceSet(item, slot, icon, direct) {
  const expected = referenceRelicSet(item.name, slot);
  const collection = icon.slice(0, icon.lastIndexOf("/") + 1);
  if (!expected || !/\/prod_gf_cn\/item_icon_[a-z0-9]+\/$/.test(collection)) return null;
  let confirmed = false;
  for (const [key, actual] of direct) {
    if (typeof actual !== "string") continue;
    const [directIcon, name] = JSON.parse(key);
    if (!directIcon.startsWith(collection) || referenceRelicSet(name) !== expected) continue;
    if (actual !== expected) return null;
    confirmed = true;
  }
  return confirmed ? expected : null;
}

export async function resolveHsrRelics(items, sets, observe, matchedSegments = [], useReference = true) {
  const inferred = fullSetLabels(items, matchedSegments);
  const relics = [], shared = [], unconfirmed = [], referenced = [];
  for (const [slot, item] of items.entries()) {
    if (item === null) {
      relics.push(null);
      continue;
    }
    const icon = asset(item.icon);
    if (!icon) throw sourceFailure("SOURCE_DATA_INVALID");
    const key = JSON.stringify([icon, item.name]);
    const relic = { name: item.name, level: Number(item.level), rarity: Number(item.rarity), set: null };
    relics.push(relic);
    const known = sets.get(key);
    if (typeof known === "string") {
      if (item.observedSet && item.observedSet !== known) throw sourceFailure("SOURCE_DATA_INVALID");
      relic.set = known;
      continue;
    }
    if (known) {
      // Another tab owns this lookup. Observe other slots before awaiting it.
      shared.push({ relic, observed: known, observedSet: item.observedSet });
      continue;
    }
    // A visible matched card in the official page names the set for this
    // exact icon. The item itself and its stats still come from equipped gear.
    if (item.observedSet) {
      relic.set = item.observedSet;
      sets.set(key, relic.set);
      continue;
    }
    if (inferred[slot]) {
      unconfirmed.push(slot);
      continue;
    }
    const reference = useReference ? verifiedReferenceSet(item, slot, icon, sets) : null;
    if (reference) {
      relic.set = reference;
      referenced.push({ slot, icon });
      continue;
    }
    const observed = Promise.resolve(observe(slot, item));
    sets.set(key, observed);
    try {
      relic.set = await observed;
      if (sets.get(key) === observed) sets.set(key, relic.set);
    } catch (error) {
      if (sets.get(key) === observed) sets.delete(key);
      throw error;
    }
  }
  await Promise.all(shared.map(async ({ relic, observed, observedSet }) => {
    relic.set = await observed;
    if (observedSet && relic.set !== observedSet) throw sourceFailure("SOURCE_DATA_INVALID");
  }));
  const badgeConflict = unconfirmed.length &&
    relics.some((relic, slot) => inferred[slot] && relic?.set && relic.set !== inferred[slot]);
  const referenceConflict = referenced.some(({ slot, icon }) =>
    verifiedReferenceSet(items[slot], slot, icon, sets) !== relics[slot].set);
  if (badgeConflict || referenceConflict) {
    return resolveHsrRelics(items, sets, observe, [], false);
  }
  // The full-set indicator applies to this observation only. Other characters
  // still require their own full-set evidence or a directly checked piece.
  for (const slot of unconfirmed) relics[slot].set = inferred[slot];
  return relics;
}

export function createHsrSelectionPool() {
  const waiting = [];
  let active = 0;
  let verification = false;
  let reduceUntil = 0;
  const cooling = () => performance.now() < reduceUntil;
  const dispatch = () => {
    const limit = cooling() ? 1 : 2;
    while (active < limit && waiting.length) {
      active++;
      waiting.shift().grant();
    }
  };
  return {
    at: 0,
    get verification() { return verification; },
    get intervalMs() { return cooling() ? 320 : 215; },
    startPass(second = false) {
      verification = second;
      reduceUntil = 0;
    },
    reduceConcurrency() { reduceUntil = performance.now() + 2500; },
    async read(signal, action) {
      signal.throwIfAborted();
      await new Promise((resolve, reject) => {
        const abort = () => {
          waiting.splice(waiting.indexOf(ticket), 1);
          reject(signal.reason);
        };
        const ticket = { grant() {
          signal.removeEventListener("abort", abort);
          resolve();
        } };
        waiting.push(ticket);
        signal.addEventListener("abort", abort, { once: true });
        dispatch();
      });
      try {
        signal.throwIfAborted();
        return await action();
      } finally {
        active--;
        dispatch();
      }
    },
  };
}

export function createHsrPageSource(ui, {
  sets = new Map(), selection = createHsrSelectionPool(), ownsCache = true, diagnosticPage,
} = {}) {
  let epoch = null;
  let rosterEvidence = null;
  let classifiedCatalog = null;
  let passes = 0;
  let identityContext = null;
  let verifyPickerAgain = false;
  const measured = (key, signal, action) => ui.measure("hsr." + key, signal, action);
  const click = (tab, locator, signal) => ui.click(tab, locator, signal, { snapshot: false });

  async function paceSelection(signal) {
    signal.throwIfAborted();
    const now = performance.now();
    const scheduled = Math.max(now, selection.at);
    // The official pages can render independently. A short gap between
    // selections avoids sending several character changes in one UI turn.
    selection.at = scheduled + selection.intervalMs;
    if (scheduled > now) await ui.call(signal, () => new Promise(resolve => setTimeout(resolve, scheduled - now)));
  }

  async function closePicker(tab, signal) {
    const picker = tab.playwright.locator(PICKER);
    if (!(await ui.call(signal, () => picker.isVisible()))) return;
    await clickObserved(tab, picker.locator(".collapse-button"), async () => !(await picker.isVisible()), signal);
    await ui.wait(signal, () => picker.isVisible(), open => !open, { timeoutMs: 5000 });
  }

  async function identity(tab, signal) {
    await closePicker(tab, signal);
    return ui.identity(tab, signal, async () => {
      await ui.authenticatedControl(tab, ACCOUNT, signal);
      const switchRole = tab.playwright.getByRole("banner").getByText("切换角色", { exact: true });
      const roleVisible = async () => {
        if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
        return tab.playwright.locator(".game-role-list").isVisible();
      };
      const open = async (control, visible) => {
        if (await ui.call(signal, visible)) return;
        await clickObserved(tab, control, visible, signal);
        try { await ui.wait(signal, visible, Boolean, { timeoutMs: 1000 }); }
        catch (error) {
          if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
          if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
          if (!(await ui.call(signal, visible))) await click(tab, control, signal);
          await ui.wait(signal, visible, Boolean, { timeoutMs: 2400 });
        }
      };
      await open(tab.playwright.locator(ACCOUNT), () => switchRole.isVisible());
      await open(switchRole, roleVisible);
    });
  }

  async function preparePickerControl(tab, signal) {
    const state = () => readDom(tab.playwright, () => {
      const control = document.querySelector(".tool-suggestion .character-bar .control-all");
      const main = document.querySelector(".tool-suggestion .main-wrapper > .main");
      if (!control || !main) return null;
      const rect = control.getBoundingClientRect(), content = main.getBoundingClientRect();
      const point = [Math.floor((Math.max(0, content.left) + Math.min(innerWidth, content.right)) / 2),
        Math.floor((Math.max(0, content.top) + Math.min(innerHeight, content.bottom)) / 2)];
      return { ready: control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)),
        scroll: main.scrollTop, height: innerHeight, point };
    });
    const observed = await ui.wait(signal, state, Boolean, { timeoutMs: 5000 });
    // Opening a gear card can scroll the suggestion panel until its fixed
    // account header covers the character bar. Restore the visible scroll pane.
    if (observed.ready) return;
    if (observed.scroll > 0) {
      if (typeof tab.ax?.scroll !== "function") throw sourceFailure("CLIENT_SOURCE_UNAVAILABLE");
      const pages = Math.min(4, Math.max(1, Math.ceil(observed.scroll / Math.max(1, observed.height))));
      await ui.call(signal, () => tab.ax.scroll(observed.point, "up", pages));
    }
    await ui.wait(signal, state, value => Boolean(value?.ready), { timeoutMs: 5000 });
  }

  async function suggestion(tab, signal) {
    const select = tab.playwright.locator(OPEN_PICKER);
    if (!(await ui.call(signal, () => select.isVisible()))) {
      const laidOut = () => pickerHasLayout(tab);
      // A mounted control can still be covered by the fixed account header.
      // preparePickerControl handles scrolling and verifies its click target.
      if (await measured("suggestion-layout", signal, laidOut)) return select;
      const guide = tab.playwright.locator(".menu-item").filter({ hasText: "养成建议" });
      try {
        await measured("suggestion-menu", signal, () => click(tab, guide, signal));
        await measured("suggestion-control", signal, () =>
          ui.wait(signal, laidOut, Boolean, { timeoutMs: 3500 }));
      } catch (error) {
        let layout;
        if (missedPageAction(error) && !signal.aborted) {
          try {
            layout = await ui.call(signal, () => readDom(tab.playwright, () => {
              const guideRoute = location.hash === "#/tools/suggestion";
              const guide = document.querySelector(".tool-suggestion");
              const text = guide?.innerText ?? "";
              const controls = [...document.querySelectorAll(".character-bar .control-all")];
              const control = guide?.querySelector(".character-bar .control-all");
              let box = "no-control";
              if (control) {
                const rect = control.getBoundingClientRect();
                const style = getComputedStyle(control);
                box = controls.length > 1 ? "multiple-controls" :
                  !rect.width || !rect.height ? "zero-size" :
                    style.visibility !== "visible" ? "hidden-control" :
                      rect.bottom <= 0 || rect.right <= 0 || rect.top >= innerHeight || rect.left >= innerWidth
                        ? "offscreen-control" :
                        control.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
                          ? "ready-control" : "covered-control";
              }
              const kind = !guideRoute ? "other-route" : !guide ? "no-guide" :
                /加载失败|获取失败/.test(text) ? "load-error" : /加载中/.test(text) ? "loading" :
                  control ? box :
                    guide.querySelector(".character-bar img.img") ? "portraits-only" :
                      guide.querySelector(".character-bar") ? "empty-toolbar" : "no-toolbar";
              const overlay = [...document.querySelectorAll(".game-role-list,.card-picker-layout,.gt-dialog__main")]
                .some(node => node.getClientRects().length > 0);
              return kind + (overlay ? "-overlay" : "");
            }));
            if (diagnosticPage !== undefined) {
              await measured("suggestion-miss-" + diagnosticPage + "-" + layout, signal, () => undefined);
            }
          } catch { signal.throwIfAborted(); }
        }
        if (layout === "zero-size") {
          if (!ownsCache) verifyPickerAgain = true;
          const unavailable = sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
          unavailable.zeroSizePicker = true;
          throw unavailable;
        }
        throw error;
      }
    }
    return select;
  }

  async function openRoster(tab, signal) {
    const selector = tab.playwright.locator(PICKER);
    const pickerVisible = () => selector.isVisible();
    if (!(await ui.call(signal, pickerVisible))) {
      const select = await suggestion(tab, signal);
      await preparePickerControl(tab, signal);
      await clickObserved(tab, select, pickerVisible, signal);
      await ui.wait(signal, pickerVisible, Boolean, { timeoutMs: 2200 });
    }
    const scan = (path, active) => ui.wait(active, () => rosterCards(tab), value =>
      value?.path === path && value.cards.length > 0 && value.cards.every(row =>
        row.display_name && /^等级[1-9]\d?$/.test(row.level ?? "") && /^[45]$/.test(row.rarity ?? "") &&
        asset(row.icon) && row.badges.every(badge => badge)), { stable: true, stableMs: 90, timeoutMs: 3500 });
    let filterConfirmed = false;
    const choosePath = async (path, active) => {
      if (!(await ui.call(active, pickerVisible))) throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
      const target = selector.locator(".path-filter").getByText(path, { exact: true });
      let selected = false;
      const selectedPath = async () => { selected = await pickerPath(tab) === path; return selected; };
      const press = async () => {
        try { await ui.call(active, () => target.click({ timeoutMs: 550 })); }
        catch (error) {
          if (!missedPageAction(error) || active.aborted) throw error;
          throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
        }
      };
      let useCoordinates = filterConfirmed;
      if (!filterConfirmed && typeof tab.ax?.click === "function" && typeof target.evaluate === "function") {
        try {
          await measured("roster-filter-ready", active, () => ui.wait(active, () => hitPoint(target), Boolean,
            { timeoutMs: 550, maxPollMs: 35 }));
          useCoordinates = true;
        } catch (error) {
          if (active.aborted || !missedPageAction(error)) throw error;
        }
      }
      await clickObserved(tab, target, selectedPath, active, 0, press, { useCoordinates });
      if (!selected) {
        try { await ui.wait(active, selectedPath, Boolean, { timeoutMs: 500 }); }
        catch (error) {
          if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED" || !(await ui.call(active, pickerVisible))) throw error;
          if (!(await ui.call(active, selectedPath))) await press();
          await ui.wait(active, selectedPath, Boolean, { timeoutMs: 1200 });
        }
      }
      filterConfirmed = true;
    };
    const current = await ui.wait(signal, () => pickerPath(tab), Boolean, { timeoutMs: 2200 });
    if (current !== "全部") await choosePath("全部", signal);
    const all = await scan("全部", signal);
    if (JSON.stringify(all.paths) !== JSON.stringify(["全部", ...PATHS])) throw sourceFailure("SOURCE_DATA_INVALID");
    return { all, scan, choosePath };
  }

  async function readFilters(picker, paths, signal, accept) {
    for (const path of paths) {
      const { cards } = await measured("roster-filter", signal, async () => {
        await measured("roster-filter-select", signal, () => picker.choosePath(path, signal));
        return measured("roster-filter-cards", signal, () => picker.scan(path, signal));
      });
      signal.throwIfAborted();
      accept(path, cards);
    }
  }

  async function readRoster(tab, signal, readers, together, primed) {
    let picker = primed;
    const byPath = new Map();
    const accept = (path, cards) => {
      if (byPath.has(path)) throw sourceFailure("SOURCE_DATA_INVALID");
      byPath.set(path, cards);
    };
    const readPrimary = async (paths, active) => {
      picker ??= await measured("roster-picker", active, () => openRoster(tab, active));
      await readFilters(picker, paths, active, accept);
    };
    if (classifiedCatalog) {
      picker ??= await measured("roster-picker", signal, () => openRoster(tab, signal));
      if (catalogKey(picker.all) === classifiedCatalog.key) {
        // The fresh All list supplies this round's ownership, levels, portraits
        // and rarity. The verified classification supplies only the path.
        await measured("roster-current-catalog", signal, () => {
          for (const path of PATHS) byPath.set(path, []);
          for (const card of picker.all.cards) {
            const path = classifiedCatalog.paths.get(asset(card.icon));
            byPath.get(path).push(card);
          }
        });
      }
    }
    const groupSize = Math.ceil(PATHS.length / (readers.length + 1));
    const local = PATHS.slice(0, groupSize);
    const work = readers.map((read, index) => active =>
      read(PATHS.slice((index + 1) * groupSize, (index + 2) * groupSize), active, accept));
    let primaryMiss = false;
    const readLocal = async active => {
      try { await readPrimary(local, active); }
      catch (error) {
        if (!picker || active.aborted || !missedPageAction(error)) throw error;
        primaryMiss = true;
      }
    };
    if (!byPath.size && readers.length) {
      const [, ...results] = await together(signal, [readLocal, ...work]);
      const ready = results.findIndex(result => result !== null);
      if (primaryMiss && ready >= 0) {
        const missing = PATHS.filter(path => !byPath.has(path));
        if (missing.length) {
          await measured("roster-peer-resume", signal, () => readers[ready](missing, signal, accept, picker.all));
        }
        primaryMiss = PATHS.some(path => !byPath.has(path));
      }
    } else if (!byPath.size) await readLocal(signal);
    if (primaryMiss) {
      const prior = picker.all;
      picker = await measured("roster-resume", signal, async () => {
        if (await ui.page(PAGE, signal) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
        const current = await identity(tab, signal);
        if (JSON.stringify(current) !== JSON.stringify(identityContext.role)) throw sourceFailure("WRONG_ACCOUNT");
        const reopened = await openRoster(tab, signal);
        if (catalogKey(prior) !== catalogKey(reopened.all)) throw sourceFailure("SOURCE_DATA_INVALID");
        return reopened;
      });
    }
    const missing = PATHS.filter(path => !byPath.has(path));
    if (missing.length) await readPrimary(missing, signal);
    const { all } = picker;
    const remaining = new Map(all.cards.map(card => [asset(card.icon), card]));
    if (remaining.size !== all.cards.length) throw sourceFailure("SOURCE_DATA_INVALID");
    const classified = new Map();
    const owned = new Map();
    for (const path of PATHS) {
      for (const card of byPath.get(path)) {
        const icon = asset(card.icon);
        const original = remaining.get(icon);
        if (!original || JSON.stringify(original) !== JSON.stringify(card)) throw sourceFailure("SOURCE_DATA_INVALID");
        remaining.delete(icon);
        classified.set(icon, path);
        if (card.badges.length) {
          if (card.badges.length !== 1 ||
              createHash("sha256").update(card.badges[0]).digest("hex") !== UNOWNED) throw sourceFailure("SOURCE_DATA_INVALID");
          continue;
        }
        const { display_name } = card;
        const name = display_name === "开拓者" ? `${display_name}（${path}）` : display_name;
        if (owned.has(name)) throw sourceFailure("SOURCE_DATA_INVALID");
        owned.set(name, { name, display_name, path, level: Number(card.level.slice(2)), rarity: Number(card.rarity), icon });
      }
    }
    await closePicker(tab, signal);
    if (remaining.size || !owned.size) throw sourceFailure("SOURCE_DATA_INVALID");
    if (ownsCache) classifiedCatalog = { key: catalogKey(all), paths: classified };
    const byIcon = new Map([...owned.values()].map(entry => [entry.icon, entry.name]));
    const toolbar = await ui.call(signal, () => readDom(tab.playwright, selector =>
      [...document.querySelectorAll(selector + " img.img")].map(image => image.getAttribute("src")), TOOLBAR));
    const order = toolbar.map(icon => byIcon.get(asset(icon))).filter(Boolean);
    return { owned, order: [...new Set([...order, ...owned.keys()])], total: all.cards.length };
  }

  async function rosterTab({ params, generation, signal }) {
    const tab = await ui.page(PAGE, signal);
    if (identityContext?.tab !== tab || identityContext.generation !== generation) throw sourceFailure("SOURCE_DATA_INVALID");
    ui.assertIdentity(identityContext.role, params);
    if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
    if (verifyPickerAgain) {
      await measured("picker-layout-recheck", signal, async () => {
        if (!(await pickerHasLayout(tab))) throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
        verifyPickerAgain = false;
      });
    }
    return tab;
  }

  async function readRosterPaths(query, paths, accept, expectedCatalog) {
    const tab = await rosterTab(query);
    const { signal } = query;
    const picker = await measured("roster-peer-picker", signal, () => openRoster(tab, signal));
    let close = true;
    try {
      if (expectedCatalog && catalogKey(expectedCatalog) !== catalogKey(picker.all)) {
        throw sourceFailure("SOURCE_DATA_INVALID");
      }
      await readFilters(picker, paths, signal, accept);
    }
    catch (error) { close = missedPageAction(error); throw error; }
    finally { if (close && !signal.aborted) await closePicker(tab, signal); }
  }

  async function recordRoster(tab, generation, signal, readers = [], together, primed) {
    epoch = null;
    rosterEvidence = null;
    const observe = () => measured("roster", signal, () => readRoster(tab, signal, readers, together, primed));
    let observation;
    try { observation = await observe(); }
    catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED" || signal.aborted) throw error;
      observation = await measured("roster-repair", signal, async () => {
        if (await ui.page(PAGE, signal) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
        const current = await identity(tab, signal);
        if (JSON.stringify(current) !== JSON.stringify(identityContext.role)) throw sourceFailure("WRONG_ACCOUNT");
        return readRoster(tab, signal, []);
      });
    }
    const { owned, order, total } = observation;
    epoch = owned;
    rosterEvidence = { generation, owned };
    const second = passes++ > 0;
    if (ownsCache) selection.startPass(second);
    const traversal = second ? [...order].reverse() : order;
    const rows = traversal.map(name => ({ name, level: "Lv." + owned.get(name).level }));
    return ui.record("hsr", await ui.call(signal, () => tab.url()), "owned-selector",
      { rows, excluded_unowned: total - rows.length }, generation);
  }

  async function primeRoster(query) {
    const tab = await rosterTab(query);
    const { signal } = query;
    try { return { tab, picker: await measured("roster-picker", signal, () => openRoster(tab, signal)) }; }
    catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED" || signal.aborted) throw error;
      return null;
    }
  }

  async function readRosterTogether(query, readers, together, primed) {
    const tab = await rosterTab(query);
    const { signal } = query;
    const reusable = primed?.tab === tab && await ui.call(signal, () => tab.playwright.locator(PICKER).isVisible()) &&
      await ui.call(signal, () => pickerPath(tab)) === "全部";
    return recordRoster(tab, query.generation, signal, readers, together, reusable ? primed.picker : undefined);
  }

  async function readPeerRoster(query) {
    epoch = null;
    await rosterTab(query);
    return primary => {
      const observed = primary.rosterEvidence();
      if (observed?.generation !== query.generation) throw sourceFailure("SOURCE_DATA_INVALID");
      // The account and catalog are already verified. Each detail read proves
      // its own current portrait and name on this page before producing data.
      epoch = observed.owned;
      return true;
    };
  }

  async function clickObserved(tab, target, changed, signal, minimumMs = 0, fallback = () => click(tab, target, signal),
    { useCoordinates = true } = {}) {
    const point = useCoordinates && typeof tab.ax?.click === "function" && typeof target.evaluate === "function"
      ? await ui.call(signal, () => hitPoint(target))
      : null;
    if (point) {
      try { await ui.call(signal, () => tab.ax.click(point)); }
      catch (error) {
        if (signal.aborted || !missedPageAction(error)) throw error;
      }
      if (minimumMs) await ui.call(signal, () => new Promise(resolve => setTimeout(resolve, minimumMs)));
      try {
        await ui.wait(signal, changed, Boolean, { timeoutMs: 500, maxPollMs: 25 });
        return;
      } catch (error) {
        if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      }
      // If the observed transition happened late, do not toggle it back.
      if (await ui.call(signal, changed)) return;
    }
    try { await fallback(); }
    catch (error) {
      // A client deadline can be reported after the browser applied the click.
      if (signal.aborted || !missedPageAction(error) || !(await ui.call(signal, changed))) throw error;
      await measured("click-ack-after-timeout", signal, () => undefined);
    }
  }

  async function readRelicSet(tab, index, item, signal) {
    const card = tab.playwright.locator(".suggestion-detail .cards-mine .relic-dressed").nth(index);
    const popup = tab.playwright.locator(".gt-dialog__main").filter({ has: tab.playwright.locator(".relic-detail") });
    const popupVisible = () => popup.isVisible();
    await measured("relic-open", signal, () =>
      clickObserved(tab, card.locator(".image-card-with-tag--clickable"), popupVisible, signal));
    const details = await measured("relic-data", signal, () => ui.wait(signal, async () => {
      if (!(await popupVisible())) return null;
      return readDom(popup, node => ({
        name: node.querySelector(".gt-dialog__header .title")?.innerText.trim(),
        set: node.querySelector(".relic-detail .right .name")?.innerText.trim(),
        stars: node.querySelectorAll(".relic-detail .stars .star").length,
      }));
    }, value => Boolean(value?.name && value.set && value.stars), { timeoutMs: 5000, maxPollMs: 50 }));
    await measured("relic-close", signal, () => clickObserved(tab,
      popup.locator(".gt-dialog__header .close-button"), async () => !(await popupVisible()), signal, 100));
    await ui.wait(signal, popupVisible, open => !open, { timeoutMs: 5000 });
    if (details.name !== item.name || details.stars !== Number(item.rarity)) throw sourceFailure("SOURCE_DATA_INVALID");
    return details.set;
  }

  async function preparePickerSelection(tab, entry, signal) {
    const image = tab.playwright.locator(`img.img[src^="${entry.icon}"]`);
    const picker = tab.playwright.locator(PICKER);
    const pickerVisible = () => picker.isVisible();
    if (!(await ui.call(signal, pickerVisible))) {
      const select = await measured("picker-tool", signal, () => suggestion(tab, signal));
      await measured("picker-control", signal, () => preparePickerControl(tab, signal));
      await measured("picker-open", signal, async () => {
        await clickObserved(tab, select, pickerVisible, signal);
        await ui.wait(signal, pickerVisible, Boolean, { timeoutMs: 2200 });
      });
    }
    const selected = await ui.wait(signal, () => pickerPath(tab), Boolean);
    if (selected !== "全部") {
      await clickObserved(tab, picker.locator(".path-filter").getByText("全部", { exact: true }),
        async () => await pickerPath(tab) === "全部", signal);
      await ui.wait(signal, () => pickerPath(tab), path => path === "全部");
    }
    const card = picker.locator(".card-wrapper").filter({ has: image })
      .filter({ has: tab.playwright.getByText(entry.display_name, { exact: true }) });
    await measured("picker-card", signal, () =>
      ui.wait(signal, () => card.count(), count => count === 1, { timeoutMs: 5000 }));
    return async () => {
      await paceSelection(signal);
      await measured("picker-select", signal, () => clickObserved(tab, card, async () => !(await pickerVisible()), signal));
      try { await ui.wait(signal, pickerVisible, open => !open, { timeoutMs: 800 }); }
      catch (error) {
        if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
        // A foreground switch can leave the picker still open after a click.
        // Only retry while the same exact target is still visible.
        if (await ui.call(signal, () => card.isVisible())) {
          await measured("picker-select-repair", signal, () => click(tab, card, signal));
        }
        await ui.wait(signal, pickerVisible, open => !open, { timeoutMs: 5000 });
      }
    };
  }

  async function selectInPicker(tab, entry, signal) {
    const select = await measured("picker-prepare", signal, () => preparePickerSelection(tab, entry, signal));
    await select();
  }

  async function waitForDetailSurface(tab, entry, signal) {
    const tool = tab.playwright.locator(".tool-suggestion");
    const target = tool.locator(".suggestion-detail .suggestion-summary").getByText(entry.display_name, { exact: true });
    if (typeof target.or !== "function" || typeof target.waitFor !== "function") return;
    const failure = tool.getByText(/加载失败/);
    try { await ui.call(signal, () => target.or(failure).first().waitFor({ state: "visible", timeout: 1350 })); }
    catch (error) {
      if (signal.aborted || !missedPageAction(error)) throw error;
    }
  }

  function toolbarFor(tab, entry) {
    const image = tab.playwright.locator(`img.img[src^="${entry.icon}"]`);
    const target = tab.playwright.locator(TOOLBAR).filter({ has: image });
    const state = () => readDom(tab.playwright, ({ toolbar, portrait, picker }) => {
      const activeModal = [...document.querySelectorAll(picker)].some(e => e.getClientRects().length > 0);
      const scroll = document.querySelector(".tool-suggestion .main-wrapper > .main")?.scrollTop ?? 0;
      const matches = [...document.querySelectorAll(toolbar)].filter(node =>
        node.querySelector("img.img")?.getAttribute("src")?.split("?")[0] === portrait);
      if (matches.length !== 1) return { unique: false, active: false, point: null, scroll, activeModal };
      const [node] = matches;
      const box = node.getBoundingClientRect();
      const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
      const point = node.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
      let horizontal = null;
      const rail = !point && node.closest(".character-bar .left");
      if (rail) {
        const bounds = rail.getBoundingClientRect();
        const left = Math.max(0, bounds.left), right = Math.min(innerWidth, bounds.right);
        if (right > left && y >= bounds.top && y < bounds.bottom && (x < left || x >= right)) {
          const anchor = Math.round((left + right) / 2);
          // The accessibility action scrolls by viewport-width pages. Use it
          // only if the predicted landing leaves the exact portrait in view.
          const pages = Math.round((x - anchor) / innerWidth) || Math.sign(x - anchor);
          const next = Math.max(0, Math.min(rail.scrollWidth - rail.clientWidth, rail.scrollLeft + pages * innerWidth));
          const landing = x + rail.scrollLeft - next;
          if (landing > left + 5 && landing < right - 5 && rail.contains(document.elementFromPoint(anchor, y))) {
            horizontal = { point: [anchor, y], direction: pages < 0 ? "left" : "right", pages: Math.abs(pages) };
          }
        }
      }
      return { unique: true, active: node.classList.contains("is-active"), scroll, activeModal, point, horizontal };
    }, { toolbar: TOOLBAR, portrait: entry.icon, picker: PICKER });
    return { target, state };
  }

  async function showCharacter(tab, entry, signal, toolbar, preparedPicker) {
    const { target, state } = toolbar;
    const usePicker = async () => {
      if (preparedPicker) await preparedPicker();
      else await selectInPicker(tab, entry, signal);
      await measured("picker-portrait", signal, () => ui.wait(signal, state,
        value => value.active && !value.activeModal, { timeoutMs: 750 }));
    };
    if (preparedPicker) return usePicker();
    let observed = await ui.call(signal, state);
    if (observed.activeModal) {
      await usePicker();
    } else if (!observed.active) {
      if (observed.unique && !observed.active) {
        try {
          await paceSelection(signal);
          await measured("toolbar-select", signal, () => ui.call(signal, () =>
            observed.point && typeof tab.ax?.click === "function"
              ? tab.ax.click(observed.point) : target.click({ timeoutMs: 550 })));
        } catch (error) {
          if (!missedPageAction(error)) throw error;
        }
        try { observed = await ui.wait(signal, state, value => value.active, { timeoutMs: 450 }); }
        catch (error) {
          if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
          observed = await ui.call(signal, state);
        }
      }
      if (!observed.active) await usePicker();
    }
  }

  async function observeCharacter(tab, entry, signal, toolbar, {
    repair = true, reassignOnLoadFailure = false, alreadyActive = false, preparedPicker,
  } = {}) {
    if (!alreadyActive) await measured("character-selection", signal, () =>
      showCharacter(tab, entry, signal, toolbar, preparedPicker));
    // Opening peer tabs and relic dialogs makes the first read busier.
    // Let the browser's selector wait wake us before an in-page sample there.
    const nativeWait = !selection.verification && !alreadyActive;
    let waiting = "sections";
    const sample = sliceMs => readDom(tab.playwright, sampleHsrDetail, {
      icon: entry.icon, name: entry.display_name, level: String(entry.level), sliceMs,
    });
    const visibleDetail = async () => {
      let { value, stable } = await sample(alreadyActive ? 240 : nativeWait ? 160 : 760);
      if (stable === null && (!value.waiting || value.waiting === "load-error")) {
        const first = JSON.stringify(value);
        await ui.call(signal, () => new Promise(resolve => setTimeout(resolve, 35)));
        ({ value } = await ui.call(signal, () => sample(0)));
        stable = first === JSON.stringify(value);
      }
      waiting = value.waiting ?? "sections";
      return { value, stable };
    };
    let data;
    try {
      if (nativeWait) await measured("detail-readiness", signal, () => waitForDetailSurface(tab, entry, signal));
      const timeoutMs = alreadyActive ? 350 : (repair ? 2200 : 3500) + (nativeWait ? 0 : 1350);
      const observation = await measured("detail-data", signal, () => ui.wait(signal, visibleDetail, ({ value, stable }) =>
      stable && (value.waiting === "load-error" || (!value.waiting &&
      CORE_TRACES.every(name => value.traces.some(([key, level]) => key === name && TRACE_LEVEL.test(level ?? ""))) &&
      value.lightCone !== false && (value.lightCone === null || value.lightCone.name && value.lightCone.level && value.lightCone.rarity) &&
      value.relics.length === 6 && value.relics.every(item =>
        item === null || item.name && /^\+\d+$/.test(item.level ?? "") && item.rarity && asset(item.icon)))),
      { maxPollMs: 50, timeoutMs }));
      data = observation.value;
    } catch (error) {
      if (alreadyActive || error.code !== "SOURCE_REQUEST_NOT_OBSERVED" || signal.aborted) throw error;
      await measured("detail-wait-" + waiting, signal, () => undefined);
      if (waiting === "content") selection.reduceConcurrency();
      if (!repair || reassignOnLoadFailure || waiting !== "content") throw error;
      // A highlighted avatar without the current detail pane has only
      // acknowledged navigation. Re-select that exact owned card once.
      if (await ui.page(PAGE, signal) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
      if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
      await selectInPicker(tab, entry, signal);
      return observeCharacter(tab, entry, signal, toolbar, { repair: false });
    }
    if (data.waiting === "load-error") {
      selection.reduceConcurrency();
      if (alreadyActive || !repair || reassignOnLoadFailure) throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
      await measured("official-reload", signal, async () => {
        if (await ui.page(PAGE, signal) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
        if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
        if (await ui.navigate(tab, PAGE, signal, { reload: true }) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
        const current = await identity(tab, signal);
        if (JSON.stringify(current) !== JSON.stringify(identityContext.role)) throw sourceFailure("WRONG_ACCOUNT");
        await suggestion(tab, signal);
      });
      return observeCharacter(tab, entry, signal, toolbar, { repair: false });
    }
    return data;
  }

  async function readCharacter(tab, entry, signal, options) {
    // Only character changes load the official suggestion. Relic panels are
    // read on their own tab after this slot has moved to the next character.
    const toolbar = toolbarFor(tab, entry);
    let existing = await ui.call(signal, toolbar.state);
    if (!existing.active && !existing.point && !existing.activeModal && existing.scroll > 0) {
      await measured("toolbar-restore", signal, () => preparePickerControl(tab, signal));
      existing = await ui.call(signal, toolbar.state);
    }
    if (!existing.active && !existing.activeModal && existing.horizontal && typeof tab.ax?.scroll === "function") {
      const { point, direction, pages } = existing.horizontal;
      try {
        existing = await measured("toolbar-scroll", signal, async () => {
          await ui.call(signal, () => tab.ax.scroll(point, direction, pages));
          return ui.wait(signal, toolbar.state, state => state.point || state.activeModal || state.active, { timeoutMs: 130 });
        });
      } catch (error) {
        if (signal.aborted || !(missedPageAction(error) || error.code === "CLIENT_SOURCE_UNAVAILABLE")) throw error;
        existing = await ui.call(signal, toolbar.state);
      }
    }
    let data;
    if (existing.active && !existing.activeModal) {
      try {
        data = await measured("visible-observation", signal, () =>
          observeCharacter(tab, entry, signal, toolbar, { alreadyActive: true }));
      } catch (error) {
        if (signal.aborted || !missedPageAction(error)) throw error;
      }
    }
    if (!data) {
      // Opening a picker and resolving an exact card need no load permit.
      const preparedPicker = existing.activeModal || !existing.unique
        ? await measured("picker-prepare", signal, () => preparePickerSelection(tab, entry, signal)) : undefined;
      data = await selection.read(signal, () => measured("observation", signal, () =>
        observeCharacter(tab, entry, signal, toolbar, { ...options, preparedPicker })));
    }
    const traces = data.traces.map(([name, text]) => {
      const level = TRACE_LEVEL.exec(text ?? "");
      if (name === undefined || !level) throw sourceFailure("SOURCE_DATA_INVALID");
      return { name: name || null, level: Number(level[1]), bonus: Number(level[2] ?? 0) };
    });
    const cone = data.lightCone;
    if (cone && !/^Lv\.[1-9]\d?$/.test(cone.level)) throw sourceFailure("SOURCE_DATA_INVALID");
    const panel = currentPanel(data.panel);
    const relics = await resolveHsrRelics(data.relics, sets,
      (index, item) => readRelicSet(tab, index, item, signal), data.matchedSegments);
    const { icon, ...row } = entry;
    return {
      ...row, traces, equipment: {
        light_cone: cone && { name: cone.name, level: Number(cone.level.slice(3)), rarity: Number(cone.rarity) },
        relics, panel,
      },
    };
  }

  async function read({ source, params, body, signal, generation, recheck = false, reassignOnLoadFailure = false }) {
    if (body !== null || !params || typeof params !== "object" || Array.isArray(params)) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    const keys = Object.keys(params).sort().join(",");
    let tab = source === "page:detail" ? identityContext?.tab : await ui.page(PAGE, signal);
    if (source === "page:identity") {
      epoch = null;
      rosterEvidence = null;
      if (keys) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
      if (recheck || identityContext?.tab !== tab || identityContext.generation !== generation) {
        if (ownsCache) {
          sets.clear();
          classifiedCatalog = null;
          passes = 0;
        }
        const current = new URL(await ui.call(signal, () => tab.url()));
        const freshPeer = !ownsCache && !recheck && !identityContext && current.href === SUGGESTION_PAGE;
        if (!freshPeer) {
          const reload = !current.search && ["", "#/tools/suggestion", "#/tools/calculation"].includes(current.hash);
          tab = await ui.navigate(tab, PAGE, signal, { reload });
        }
      }
      let role;
      try { role = await measured("identity", signal, () => identity(tab, signal)); }
      catch (error) {
        if (!ownsCache || error.code !== "SOURCE_REQUEST_NOT_OBSERVED" || signal.aborted) throw error;
        role = await measured("identity-repair", signal, async () => {
          if (await ui.page(PAGE, signal) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
          if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
          tab = await ui.navigate(tab, PAGE, signal, { reload: true });
          return identity(tab, signal);
        });
      }
      identityContext = { tab, generation, role };
      return ui.record("hsr", await ui.call(signal, () => tab.url()), "role-selector", role, generation);
    }
    if (!pageSourceNames.includes(source) || keys !== (source === "page:roster" ? "region,uid" : "names,region,uid") ||
        !/^[1-9]\d{0,31}$/.test(params.uid) || typeof params.region !== "string") throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    if (!tab || identityContext?.tab !== tab || identityContext.generation !== generation) throw sourceFailure("SOURCE_DATA_INVALID");
    ui.assertIdentity(identityContext.role, params);
    if (source === "page:roster") {
      if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
      return recordRoster(tab, generation, signal);
    }
    const { names } = params;
    if (!epoch || !Array.isArray(names) || names.length < 1 || names.length > pagePanelLimits.hsr ||
        new Set(names).size !== names.length || names.some(name => !epoch.has(name))) throw sourceFailure("SOURCE_DATA_INVALID");
    await ui.verifyPage(tab, PAGE, signal);
    const details = [];
    for (const name of names) details.push(await measured("detail", signal, () =>
      readCharacter(tab, epoch.get(name), signal, { reassignOnLoadFailure })));
    return ui.record("hsr", await ui.call(signal, () => tab.url()), "current-cultivation", { details }, generation);
  }

  return Object.freeze({ url: PAGE, peerUrl: SUGGESTION_PAGE, read, readPeerRoster, primeRoster, readRosterTogether, readRosterPaths,
    rosterEvidence: () => rosterEvidence,
    available: async ({ signal }) => await ui.available(PAGE, signal) ? [...pageSourceNames] : [] });
}
