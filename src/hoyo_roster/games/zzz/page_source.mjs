import { missedPageAction, pageBatchLimits, pageLaneCounts, pagePanelLimits, pageSourceNames, readDom, sourceFailure } from "../../client_page.mjs";
import { createPageLanes } from "../../page_lanes.mjs";

export const PAGE = "https://act.mihoyo.com/zzz/gt/character-builder-h/index.html#/";
export const sourceNames = pageSourceNames;
const TOOLBAR = ".agent-list-container .agent-item-wrap";
const GRID = ".agent-list__row";
const PORTRAIT = /^https:\/\/[\w.-]+\/darkmatter\/nap\/[\w/-]+\.(?:png|webp)$/;

export async function dismissSchemeNotice(ui, tab, signal) {
  const notice = tab.playwright.getByRole("heading", { name: "方案更新提示", exact: true });
  if (!(await ui.call(signal, () => notice.isVisible()))) return false;
  const acknowledge = tab.playwright.getByRole("button", { name: "知道了", exact: true });
  if (await ui.call(signal, () => acknowledge.isVisible())) {
    try { await ui.click(tab, acknowledge, signal, { snapshot: false }); }
    catch (error) {
      // The known notice may finish closing between the visibility check and
      // click. Only that observed disappearance is recoverable here.
      if (await ui.call(signal, () => acknowledge.isVisible())) throw error;
    }
  }
  await ui.wait(signal, () => notice.isVisible(), visible => !visible, { timeoutMs: 5000 });
  return true;
}

export function createZzzCollector(ui) {
  const portraits = new Map();
  return createPageLanes(ui, (panel, primary) => createZzzPageSource(panel, { portraits, ownsCache: primary }), {
    count: pageLaneCounts.zzz, size: pagePanelLimits.zzz, batchLimit: pageBatchLimits.zzz,
  });
}

export function createZzzPageSource(ui, { portraits = new Map(), ownsCache = true } = {}) {
  let roster = null, epoch = null;
  let identityContext = null;
  const measure = (name, signal, action) => ui.measure(name, signal, action);
  async function click(tab, locator, signal) {
    await dismissSchemeNotice(ui, tab, signal);
    try { return await measure("zzz.click", signal, () => ui.click(tab, locator, signal, { snapshot: false, hitTest: true })); }
    catch (error) {
      if (!(await dismissSchemeNotice(ui, tab, signal))) throw error;
      return measure("zzz.click", signal, () => ui.click(tab, locator, signal, { snapshot: false }));
    }
  }
  async function openPanel(tab, locator, ready, signal) {
    const observedReady = async () => {
      await dismissSchemeNotice(ui, tab, signal);
      return ready();
    };
    if (await ui.call(signal, ready)) return;
    await click(tab, locator, signal);
    try { await ui.wait(signal, observedReady, Boolean, { timeoutMs: 5000 }); }
    catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      await dismissSchemeNotice(ui, tab, signal);
      if (!(await ui.call(signal, ready))) await click(tab, locator, signal);
      await ui.wait(signal, observedReady, Boolean);
    }
  }
  const headerName = tab => readDom(tab.playwright, () =>
    Array.from(document.querySelectorAll("div.relative.z-2")).find(e => e.parentElement.classList.contains("mr-4"))?.textContent?.trim() ?? "");
  async function identity(tab, signal) {
    await dismissSchemeNotice(ui, tab, signal);
    return ui.identity(tab, signal, async () => {
      await ui.authenticatedControl(tab, ".account-center-icon", signal);
      await openPanel(tab, tab.playwright.locator(".account-center-icon"),
        () => tab.playwright.getByText("切换角色", { exact: true }).isVisible(), signal);
      await openPanel(tab, tab.playwright.getByText("切换角色", { exact: true }),
        () => tab.playwright.locator(".game-role-list").isVisible(), signal);
    });
  }
  async function selector(tab, signal, scan = true) {
    await dismissSchemeNotice(ui, tab, signal);
    const isOpen = () => tab.playwright.getByText("选择代理人", { exact: true }).isVisible();
    await openPanel(tab, tab.playwright.locator("svg.more-icon"), isOpen, signal);
    if (!scan) return;
    return measure("zzz.roster", signal, () => ui.wait(signal, () => readDom(tab.playwright, () =>
      Array.from(document.querySelectorAll(".agent-list__row .gt-card")).map(e => ({
        name: e.querySelector(".gt-card__info-outside")?.textContent?.trim(), text: e.innerText?.trim(),
      }))), rows => rows.length > 0 && rows.every(r => r.name && /^(?:Lv\.[1-9][0-9]*|-)\s/.test(r.text ?? "")), { stable: true }));
  }
  async function read({ source, params, signal, generation, recheck = false, peerRoster = false }) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    let tab = await ui.page(PAGE, signal);
    if (source === "page:identity") {
      roster = null; epoch = null;
      if (Object.keys(params).length) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
      // Reset transient selector/dialog overlays left by a previous interrupted
      // collection. Reloading this tab retains the SAME browser login session.
      if (recheck || identityContext?.tab !== tab || identityContext.generation !== generation) {
        if (ownsCache) portraits.clear();
        tab = await measure("zzz.reload", signal, () => ui.navigate(tab, PAGE, signal, { reload: true }));
      }
      const role = await measure("zzz.identity", signal, () => identity(tab, signal));
      identityContext = { tab, generation };
      return ui.record("zzz", await ui.call(signal, () => tab.url()), "role-selector", role, generation);
    }
    const fields = source === "page:detail" ? "names,region,uid" : "region,uid";
    if (!sourceNames.includes(source) || Object.keys(params).sort().join(",") !== fields ||
      !/^[1-9][0-9]{0,31}$/.test(params.uid) || typeof params.region !== "string") throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    if (source === "page:roster") {
      roster = null; epoch = null;
      if (!peerRoster) tab = await measure("zzz.reload", signal, () => ui.navigate(tab, PAGE, signal, { reload: true }));
      const role = await measure("zzz.identity", signal, () => identity(tab, signal));
      ui.assertIdentity(role, params);
      identityContext = { tab, generation };
      const cards = await selector(tab, signal);
      roster = cards.filter(r => /^Lv\./.test(r.text)).map(r => ({ name: r.name, level: r.text.match(/^Lv\.[0-9]+/)[0] }));
      if (portraits.size) {
        const sequence = await ui.call(signal, () => readDom(tab.playwright, selector =>
          [...document.querySelectorAll(selector + " .agent-item .agent-avatar img")]
            .map(image => image.getAttribute("src")?.split("?")[0]), TOOLBAR));
        const rank = new Map(sequence.map((portrait, index) => [portrait, index]));
        const position = row => rank.get(portraits.get(row.name)?.portrait) ?? Infinity;
        roster.sort((a, b) => position(a) - position(b));
      }
      epoch = { uid: params.uid, region: params.region, generation, tab };
      const url = await ui.call(signal, () => tab.url());
      const result = ui.record("zzz", url, "owned-selector", { rows: roster, excluded_unowned: cards.length - roster.length }, generation);
      return peerRoster ? { result, identity: ui.record("zzz", url, "role-selector", role, generation) } : result;
    }
    const { names } = params;
    if (!roster || epoch?.generation !== generation || epoch.tab !== tab || epoch.uid !== params.uid || epoch.region !== params.region ||
      !Array.isArray(names) || names.length < 1 || names.length > pagePanelLimits.zzz || new Set(names).size !== names.length ||
      names.some(name => !roster.some(row => row.name === name))) {
      throw sourceFailure("SOURCE_DATA_INVALID");
    }
    const details = [];
    for (const name of names) details.push(await readDetail(tab, name, signal));
    return ui.record("zzz", await ui.call(signal, () => tab.url()), "current-agent-sections", { details }, generation);
  }
  async function selectInGrid(tab, name, signal) {
    const previousHeader = await ui.call(signal, () => headerName(tab));
    await measure("zzz.open-selector", signal, () => selector(tab, signal, false));
    const card = tab.playwright.locator(".agent-list__row .gt-card").filter({ has: tab.playwright.getByText(name, { exact: true }) });
    const before = await ui.wait(signal, () => readDom(card, e => {
      const rect = e.getBoundingClientRect();
      return { visible: rect.width > 0 && rect.height > 0 && getComputedStyle(e).visibility === "visible",
        label: e.innerText?.trim(), active: Boolean(e.querySelector(".gt-card__content.active")) };
    }), value => value.visible);
    if (!/^Lv\.[1-9][0-9]*\s/.test(before.label)) throw sourceFailure("SOURCE_DATA_INVALID");
    const targetWasActive = before.active;
    const selectorOpen = () => tab.playwright.getByText("选择代理人", { exact: true }).isVisible();
    const caption = card.getByText(name, { exact: true });
    const selection = () => readDom(tab.playwright, target => {
      const visible = e => e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0;
      const rows = Array.from(document.querySelectorAll(".agent-list__row")).filter(visible);
      const card = rows.flatMap(row => Array.from(row.querySelectorAll(".gt-card")))
        .find(e => e.querySelector(".gt-card__info-outside")?.textContent?.trim() === target);
      const label = card?.querySelector(".gt-card__info-outside");
      const box = label?.getBoundingClientRect();
      const x = box && Math.round(box.x + box.width / 2), y = box && Math.round(box.y + box.height / 2);
      const rendered = box?.width > 0 && box.height > 0;
      const list = card?.closest(".agent-list")?.getBoundingClientRect();
      const clipped = list && (x < list.left || x >= list.right || y < list.top || y >= list.bottom);
      const offscreen = rendered && (clipped || x < 0 || x >= innerWidth || y < 0 || y >= innerHeight);
      const ready = rendered && !offscreen && card.contains(document.elementFromPoint(x, y));
      const title = offscreen ? card.closest(".gt-dialog__main")?.querySelector(".gt-dialog__title") : null;
      const titleBox = title?.getBoundingClientRect();
      const dialogReady = title?.textContent?.trim() === "选择代理人" && titleBox.width > 0 && titleBox.height > 0 &&
        title.contains(document.elementFromPoint(Math.round(titleBox.x + titleBox.width / 2), Math.round(titleBox.y + titleBox.height / 2)));
      const loading = !Array.from(document.querySelectorAll("p,div")).some(e => !e.children.length &&
        e.textContent?.trim() === "当前技能等级" && visible(e));
      return { open: rows.length > 0, loading, dialogReady, point: ready ? [x, y] : null };
    }, name);
    // The official title can be visible while the opening animation still
    // blocks input. Offscreen cards can be scrolled into view by the locator.
    try {
      await measure("zzz.caption-ready", signal, () => ui.wait(signal, selection,
        value => value.open && (value.dialogReady || value.point), { timeoutMs: 500, maxPollMs: 35 }));
    } catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED" || signal.aborted) throw error;
    }
    await measure("zzz.select-caption", signal, () => click(tab, caption, signal));
    await dismissSchemeNotice(ui, tab, signal);
    // An inactive card can become active while the selector stays open. The
    // selector closing and this acknowledged selection are both useful signals.
    let transition = false;
    let closed = false, lastPoint, stationarySince;
    try {
      const state = await ui.wait(signal, selection, value => {
        transition ||= value.loading;
        if (!value.open) return true;
        const point = !value.loading && value.point?.join(",");
        if (!point || point !== lastPoint) stationarySince = performance.now();
        lastPoint = point;
        return point && performance.now() - stationarySince >= 150;
      }, { timeoutMs: 750, maxPollMs: 50 });
      closed = !state.open;
    } catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
    }
    if (!closed && await ui.call(signal, selectorOpen)) {
      const state = await ui.call(signal, selection);
      try {
        if (state.open && !state.loading && state.point) {
          await measure("zzz.retry-caption", signal, () => ui.click(tab, caption, signal, { snapshot: false }));
        }
      }
      catch (error) {
        if (signal.aborted || (error.code && error.code !== "SOURCE_REQUEST_NOT_OBSERVED") ||
            await ui.call(signal, selectorOpen)) throw error;
      }
      await ui.wait(signal, selectorOpen, open => !open, { timeoutMs: 3000 });
    }
    return value => value.name !== previousHeader || targetWasActive || transition;
  }
  async function selectInToolbar(tab, known, signal) {
    if (typeof tab.ax?.click !== "function") return false;
    const reader = () => readDom(tab.playwright, ({ toolbar, grid, portrait }) => {
      const wrap = document.querySelector(toolbar);
      if (!wrap || [...document.querySelectorAll(grid)].some(e => e.getClientRects().length)) return null;
      const matches = [...wrap.querySelectorAll(".agent-item")].filter(item =>
        item.querySelector(".agent-avatar img")?.getAttribute("src")?.split("?")[0] === portrait);
      if (matches.length !== 1) return null;
      const [item] = matches;
      const rect = item.getBoundingClientRect();
      const hit = [Math.round(rect.left + rect.width / 2), Math.round(rect.top + rect.height / 2)];
      return { active: Boolean(item.querySelector(".active-border")),
        hit: item.contains(document.elementFromPoint(...hit)) ? hit : null };
    }, { toolbar: TOOLBAR, grid: GRID, portrait: known.portrait });
    const rendered = await ui.call(signal, reader);
    if (!rendered) return false;
    if (rendered.active) return true;
    try {
      if (rendered.hit) await ui.call(signal, () => tab.ax.click(rendered.hit));
      else {
        const image = tab.playwright.locator(`img[src^="${known.portrait}"]`);
        const item = tab.playwright.locator(TOOLBAR + " .agent-item").filter({ has: image });
        await ui.call(signal, () => item.click({ timeoutMs: 550 }));
      }
    } catch (error) {
      if (!missedPageAction(error)) throw error;
    }
    try {
      await ui.wait(signal, reader, value => value?.active, { timeoutMs: 750, maxPollMs: 50 });
      return true;
    } catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      return false;
    }
  }
  async function readDetail(tab, name, signal) {
    const known = portraits.get(name);
    const uniqueLabel = known && ![...portraits].some(([other, entry]) => other !== name && entry.label === known.label);
    const direct = uniqueLabel && await measure("zzz.toolbar-select", signal, () => selectInToolbar(tab, known, signal));
    const selected = direct ? value => value.portrait === known.portrait && value.name === known.label : await selectInGrid(tab, name, signal);
    const detail = await measure("zzz.details", signal, () => ui.wait(signal, () => readDom(tab.playwright, toolbar => {
      const headings = new Map();
      for (const e of document.querySelectorAll("p,div")) {
        if (e.children.length) continue;
        const text = e.textContent?.trim();
        if (!["当前音擎", "当前技能等级", "当前装备驱动盘"].includes(text) || headings.has(text)) continue;
        const rect = e.getBoundingClientRect();
        if (rect.width && rect.height) headings.set(text, e);
        if (headings.size === 3) break;
      }
      const name = Array.from(document.querySelectorAll("div.relative.z-2")).find(e => e.parentElement.classList.contains("mr-4"))?.textContent?.trim();
      const weapon = headings.get("当前音擎"), skills = headings.get("当前技能等级"), discs = headings.get("当前装备驱动盘");
      const emptyWeapon = Array.from(document.querySelectorAll(".point-bg-hoc")).some(e =>
        e.previousElementSibling?.textContent?.trim() === "音擎" &&
        e.querySelector('.point-bg-container > .pb-12 > [data-invalid="true"]')?.textContent?.trim() === "EMPTY");
      let discText = discs?.closest(".equip-effect")?.innerText;
      if (!discText && discs) {
        for (let p = discs; p; p = p.parentElement) {
          if (p.innerText?.includes("尚未装备驱动盘")) { discText = p.innerText.split("驱动盘推荐")[0].trim(); break; }
        }
      }
      const active = [...document.querySelectorAll(toolbar + " .agent-item")].filter(item => item.querySelector(".active-border"));
      const portrait = active.length === 1 ? active[0].querySelector(".agent-avatar img")?.getAttribute("src")?.split("?")[0] : null;
      return { name, portrait, current_weapon: weapon?.parentElement.innerText ?? (emptyWeapon ? "EMPTY" : null),
        current_skills: skills?.parentElement.parentElement.innerText, current_discs: discText,
        preview: document.body.innerText.includes("未拥有该代理人，正在预览方案"),
        selector_open: Array.from(document.querySelectorAll(".agent-list__row")).some(e =>
          e.getBoundingClientRect().width > 0 && e.getBoundingClientRect().height > 0) };
    }, TOOLBAR), value => value.name && selected(value) && !value.preview && !value.selector_open &&
      value.current_weapon && value.current_skills && value.current_discs, { stable: true, stableMs: 100, maxPollMs: 50 }));
    // Learn the quick selector's visible portrait only after the named card and
    // its current detail are verified, within this tab and login generation.
    if (!direct && PORTRAIT.test(detail.portrait ?? "") &&
        ![...portraits].some(([other, entry]) => other !== name && entry.portrait === detail.portrait)) {
      portraits.set(name, { portrait: detail.portrait, label: detail.name });
    }
    return { name, display_name: detail.name, current_weapon: detail.current_weapon,
      current_skills: detail.current_skills, current_discs: detail.current_discs };
  }
  async function readWithRecovery(query) {
    try { return await read(query); }
    catch (error) {
      if (error.code && error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      const tab = await ui.page(PAGE, query.signal);
      if (!(await ui.call(query.signal, () => tab.playwright.getByText("出错了，请重试", { exact: true }).isVisible()))) throw error;
      await measure("zzz.official-retry", query.signal, () => ui.click(tab, tab.playwright.getByText("重试", { exact: true }), query.signal));
      await ui.wait(query.signal, () => tab.playwright.locator(".account-center-icon").count(), n => n === 1);
      if (query.source !== "page:identity") ui.assertIdentity(await identity(tab, query.signal), query.params);
      return read(query); // One explicit official retry; never recurse or relogin.
    }
  }
  return Object.freeze({ url: PAGE, read: readWithRecovery,
    preparePeerRoster: query => readWithRecovery({ ...query, peerRoster: true }),
    available: async ({ signal }) => await ui.available(PAGE, signal) ? [...sourceNames] : [] });
}
