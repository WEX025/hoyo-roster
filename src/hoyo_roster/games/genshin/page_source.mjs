import { missedPageAction, pageBatchLimits, pageLaneCounts, pagePanelLimits, pageSourceNames, readDom, sourceFailure } from "../../client_page.mjs";
import { createPageLanes } from "../../page_lanes.mjs";

export const PAGE = "https://act.mihoyo.com/ys/event/calculator/index.html#/character";
export const sourceNames = pageSourceNames;
const UNSUPPORTED = "完成特定任务可达成奇偶突破、升级条件，养成计算器中暂不支持奇偶相关的计算";

export function createGenshinCollector(ui) {
  return createPageLanes(ui, createGenshinPageSource, {
    count: pageLaneCounts.genshin, size: pagePanelLimits.genshin, batchLimit: pageBatchLimits.genshin,
    deferBatchPeers: true,
  });
}

export function createGenshinPageSource(ui) {
  let prepared = null;
  let identityContext = null;
  const measure = (name, signal, action) => ui.measure(name, signal, action);
  async function identity(tab, signal) {
    const role = await ui.identity(tab, signal, async () => {
      await ui.wait(signal, async () => {
        if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
        return await ui.call(signal, () => tab.playwright.locator(".user-wrapper .switch").count()) === 1 ||
          await ui.call(signal, () => tab.playwright.getByText("已拥有", { exact: true }).isVisible());
      }, Boolean);
      // An anonymous calculator shows the public catalog without an account
      // header. Its owned tab reveals the official login prompt, never a roster.
      if (!(await ui.call(signal, () => tab.playwright.locator(".user-wrapper .switch").count()))) {
        await ui.click(tab, tab.playwright.getByText("已拥有", { exact: true }), signal);
      }
      await ui.authenticatedControl(tab, ".user-wrapper .switch", signal);
      await ui.click(tab, tab.playwright.locator(".user-wrapper .switch"), signal);
    });
    const nickname = await ui.call(signal, () => tab.playwright.locator(".user-wrapper .nickname").innerText({ timeoutMs: 1500 }));
    if (nickname.trim() !== role.nickname) throw sourceFailure("WRONG_ACCOUNT");
    return role;
  }
  async function openOwned(tab, signal) {
    const ownedTab = tab.playwright.getByText("已拥有", { exact: true });
    await ui.wait(signal, async () => {
      if (await ownedTab.isVisible()) return true;
      if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
      return false;
    }, Boolean, { timeoutMs: 4500 });
    const active = () => readDom(ownedTab, e => e.parentElement.classList.contains("active"));
    if (!(await ui.call(signal, active))) {
      await ui.click(tab, ownedTab, signal, { snapshot: false, hitTest: true });
      try { await ui.wait(signal, active, Boolean, { timeoutMs: 750 }); }
      catch (error) {
        if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
        if (!(await ui.call(signal, active))) await ui.click(tab, ownedTab, signal, { snapshot: false });
        await ui.wait(signal, active, Boolean, { timeoutMs: 2500 });
      }
    }
  }
  async function owned(tab, signal, params, { repair = true, fresh = false } = {}) {
    if (new URL(await ui.call(signal, () => tab.url())).hash !== "#/character") {
      tab = await ui.navigate(tab, PAGE, signal);
    }
    if (!fresh) tab = await measure("genshin.reload", signal, () => ui.navigate(tab, PAGE, signal, { reload: true }));
    const role = await measure("genshin.identity", signal, () => identity(tab, signal));
    ui.assertIdentity(role, params);
    await openOwned(tab, signal);
    try {
      const rows = await measure("genshin.roster", signal, () => ui.wait(signal, () => readDom(tab.playwright, () =>
        Array.from(document.querySelectorAll(".character-item")).map(e => ({
          name: e.querySelector("p.gt-mobile-caption-c2-3")?.textContent?.trim(),
          level: e.querySelector(".gt-avatar-name p")?.textContent?.trim(),
        }))), rows => rows.length > 0 && rows.every(r => r.name && /^Lv\.[1-9][0-9]*$/.test(r.level ?? "")),
      { stable: true, timeoutMs: repair ? 1800 : 4500 }));
      return { rows, role, tab };
    } catch (error) {
      if (!repair || error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      if (await ui.authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
      if (await ui.page(PAGE, signal) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
      return owned(tab, signal, params, { repair: false });
    }
  }
  async function read({ source, params, signal, generation, recheck = false, parallelPages = false, peerRoster = false }) {
    if (!params || typeof params !== "object" || Array.isArray(params)) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    let tab = await ui.page(PAGE, signal);
    if (source === "page:identity") {
      prepared = null;
      if (Object.keys(params).length) throw sourceFailure("CLIENT_PROTOCOL_ERROR");
      // Another game tab may have completed shared login while this SPA still
      // renders its anonymous catalog. Re-read the official page in this session.
      if (recheck || identityContext?.tab !== tab || identityContext.generation !== generation) {
        tab = await measure("genshin.reload", signal, () => ui.navigate(tab, PAGE, signal, { reload: true }));
      }
      const role = await measure("genshin.identity", signal, () => identity(tab, signal));
      identityContext = { tab, generation };
      return ui.record("genshin", await ui.call(signal, () => tab.url()), "role-selector", role, generation);
    }
    const fields = source === "page:detail" ? "names,region,uid" : "region,uid";
    if (!sourceNames.includes(source) || Object.keys(params).sort().join(",") !== fields ||
      !/^[1-9][0-9]{0,31}$/.test(params.uid) || typeof params.region !== "string") throw sourceFailure("CLIENT_PROTOCOL_ERROR");
    if (source === "page:roster") {
      prepared = null;
      const { rows, role, tab: selectedTab } = await owned(tab, signal, params, { fresh: peerRoster });
      tab = selectedTab;
      identityContext = { tab, generation };
      prepared = { rows, role, tab, generation, editing: false };
      const url = await ui.call(signal, () => tab.url());
      const result = ui.record("genshin", url, "owned-selector", { rows }, generation);
      return peerRoster ? { result, identity: ui.record("genshin", url, "role-selector", role, generation) } : result;
    }
    if (!prepared || prepared.tab !== tab || prepared.generation !== generation) throw sourceFailure("SOURCE_DATA_INVALID");
    ui.assertIdentity(prepared.role, params);
    const rows = prepared.rows;
    if (!Array.isArray(params.names) || !params.names.length || params.names.length > pagePanelLimits.genshin ||
      new Set(params.names).size !== params.names.length || params.names.some(n => !rows.some(r => r.name === n))) {
      throw sourceFailure("SOURCE_DATA_INVALID");
    }
    if (prepared.editing) {
      const current = new URL(await ui.call(signal, () => tab.url()));
      if (current.hash !== "#/character/edit") throw sourceFailure("SOURCE_DATA_INVALID");
      await measure("genshin.return-selector", signal, async () => {
        if (parallelPages) {
          // A fresh selector avoids deselecting the entire previous batch or
          // clicking on the editor's closing view after a browser Back action.
          if (await ui.navigate(tab, PAGE, signal) !== tab ||
              await ui.navigate(tab, PAGE, signal, { reload: true }) !== tab) throw sourceFailure("SOURCE_DATA_INVALID");
          await openOwned(tab, signal);
          const present = names => params.names.every(name => names.includes(name));
          try {
            await ui.wait(signal, () => readDom(tab.playwright, () =>
              [...document.querySelectorAll(".character-item p.gt-mobile-caption-c2-3")].map(e => e.textContent?.trim())),
            present, { timeoutMs: 1300, maxPollMs: 70 });
          } catch (error) {
            if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
            const fresh = await owned(tab, signal, params);
            if (fresh.tab !== tab || !present(fresh.rows.map(row => row.name))) throw sourceFailure("SOURCE_DATA_INVALID");
          }
          return;
        }
        await ui.call(signal, () => tab.back());
        // back() may resolve before a Windows webview commits its SPA route;
        // the old selector can already be visible beneath the editor transition.
        await ui.wait(signal, async () => {
          const returned = new URL(await ui.call(signal, () => tab.url()));
          return returned.hash === "#/character" &&
            await ui.call(signal, () => tab.playwright.getByText("已拥有", { exact: true }).isVisible());
        }, Boolean, { timeoutMs: 2500 });
      });
      prepared.editing = false;
    }
    const nickname = await ui.call(signal, () => tab.playwright.locator(".user-wrapper .nickname").innerText({ timeoutMs: 1500 }));
    if (nickname.trim() !== prepared.role.nickname) throw sourceFailure("WRONG_ACCOUNT");
    const selectedNames = async () => ui.call(signal, () => readDom(tab.playwright, () =>
      Array.from(document.querySelectorAll(".character-item")).filter(e => e.querySelector(".gt-avatar-selected"))
        .map(e => e.querySelector("p.gt-mobile-caption-c2-3")?.textContent?.trim())));
    let selected = await selectedNames();
    async function visibleLabel(card, name) {
      const label = card.getByText(name, { exact: true });
      const covered = () => readDom(tab.playwright, requested => {
        const labels = [...document.querySelectorAll(".character-item p.gt-mobile-caption-c2-3")].filter(e =>
          e.textContent?.trim() === requested && e.getClientRects().length && getComputedStyle(e).visibility === "visible");
        if (labels.length !== 1) return null;
        const [e] = labels;
        const r = e.getBoundingClientRect();
        const x = Math.round(r.x + r.width / 2), y = Math.round(r.y + r.height / 2);
        const hit = document.elementFromPoint(x, y);
        return { point: e.contains(hit) ? [x, y] : null, hover: Boolean(hit?.closest(".character-popper")),
          blocked: Boolean(hit?.closest('[role="dialog"],[aria-modal="true"],.gt-dialog,.gt-modal') &&
            !e.closest(".character-item").contains(hit)) };
      }, name);
      let state;
      try {
        state = await measure("genshin.wait-label", signal, () => ui.wait(signal, covered, Boolean, { timeoutMs: 1500 }));
      } catch (error) {
        if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
        throw sourceFailure("SOURCE_DATA_INVALID");
      }
      if (state.hover) {
        // Only the observed official character hover is dismissed. No generic
        // dialog handling or forced clicks through unknown overlays.
        const heading = tab.playwright.getByText("选择角色", { exact: true });
        await measure("genshin.dismiss-hover", signal, () => ui.click(tab, heading, signal, { snapshot: false, hitTest: true }));
        try { state = await ui.wait(signal, covered, value => value && !value.hover, { timeoutMs: 250 }); }
        catch (error) {
          if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
          if ((await ui.call(signal, covered))?.hover) {
            await ui.call(signal, () => heading.click({ timeoutMs: 400 }));
          }
          state = await ui.wait(signal, covered, value => value && !value.hover, { timeoutMs: 1500 });
        }
      }
      if (state.blocked) {
        // A returned selector may already be visible while its old modal is
        // finishing a closing transition. Wait for real hit-test readiness;
        // never dismiss an unknown dialog or click through an overlay.
        try {
          state = await measure("genshin.wait-overlay", signal, () =>
            ui.wait(signal, covered, value => value && !value.blocked && !value.hover, { timeoutMs: 1500 }));
        } catch (error) {
          if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
          throw sourceFailure("SOURCE_DATA_INVALID");
        }
      }
      return { label, point: state.point };
    }
    async function selectLabel(name, operation) {
      const card = tab.playwright.locator(".character-item").filter({ has: tab.playwright.getByText(name, { exact: true }) });
      const { label, point } = await visibleLabel(card, name);
      // Selection reorders the cards. A completed click is not evidence that
      // the rendered selection marker has updated yet (especially on Windows).
      // A long actionability window lets the official hover card appear over
      // the next label. Keep the click short; verify rendered state separately.
      const fast = point && typeof tab.ax?.click === "function";
      const selection = () => readDom(card, element => Boolean(element.querySelector(".gt-avatar-selected")));
      const wanted = operation === "genshin.select";
      const locatorClick = () => label.click({ timeoutMs: 250 });
      async function dispatch(action) {
        try { await measure(operation, signal, () => ui.call(signal, action)); }
        catch (error) {
          // Locator timeouts can arrive after the UI action was applied.
          if (!missedPageAction(error)) throw error;
        }
      }
      await dispatch(fast ? () => tab.ax.click(point) : locatorClick);
      const settle = timeoutMs => measure("genshin.wait-selection", signal, () => ui.wait(signal,
        selection, selected => selected === wanted, { timeoutMs, maxPollMs: 50 }));
      try {
        await settle(fast ? 275 : 1500);
      } catch (error) {
        if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
        if (fast && await ui.call(signal, selection) !== wanted) {
          await dispatch(locatorClick);
          try { await settle(1500); }
          catch (retry) { if (retry.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw retry; }
        }
      }
    }
    const unavailable = [];
    async function selectRequested(name) {
      if (!name.includes("奇偶")) return selectLabel(name, "genshin.select");
      const card = tab.playwright.locator(".character-item").filter({ has: tab.playwright.getByText(name, { exact: true }) });
      const { label } = await visibleLabel(card, name);
      const notice = tab.playwright.getByText(UNSUPPORTED, { exact: true });
      await measure("genshin.special-select", signal, () => ui.click(tab, label, signal, { snapshot: false, hitTest: true }));
      try {
        const result = await ui.wait(signal, async () => {
          if (await notice.isVisible()) return "unsupported";
          if (await readDom(card, element => Boolean(element.querySelector(".gt-avatar-selected")))) return "selected";
          return null;
        }, Boolean, { timeoutMs: 1000, maxPollMs: 50 });
        if (result === "unsupported") unavailable.push({ name, status: result, reason: UNSUPPORTED });
      } catch (error) {
        if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      }
    }
    for (const name of selected.filter(n => !params.names.includes(n))) {
      await selectLabel(name, "genshin.deselect");
    }
    for (const name of params.names.filter(n => !selected.includes(n))) {
      await selectRequested(name);
    }
    selected = await selectedNames();
    // Reconcile an observed missed click once, using the name label as the hit
    // target. Never toggle a card again without first reading its selected state.
    let repaired = false;
    for (const name of new Set([...selected, ...params.names])) {
      if (!unavailable.some(u => u.name === name) && selected.includes(name) !== params.names.includes(name)) {
        repaired = true;
        if (params.names.includes(name)) await selectRequested(name);
        else await selectLabel(name, "genshin.deselect");
      }
    }
    if (repaired) selected = await selectedNames();
    const expected = params.names.filter(n => !unavailable.some(u => u.name === n));
    try {
      selected = await measure("genshin.verify-selection", signal, () => ui.wait(signal, selectedNames,
        names => names.length === expected.length && names.every(n => expected.includes(n)), { timeoutMs: 1500, stable: true, stableMs: 85 }));
    } catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      throw sourceFailure("SOURCE_DATA_INVALID");
    }
    if (!expected.length) return ui.record("genshin", await ui.call(signal, () => tab.url()), "character-selection-and-editor", { details: unavailable }, generation);
    await measure("genshin.confirm", signal, () => ui.click(tab, tab.playwright.getByRole("button", { name: "确认", exact: true }), signal, { snapshot: false }));
    prepared.editing = true;
    const details = await measure("genshin.details", signal, () => ui.wait(signal, () => readDom(tab.playwright, () =>
      Array.from(document.querySelectorAll(".characters-list > .container")).map(e => {
        const pair = root => Array.from(root?.querySelectorAll("input") ?? []).map(i => i.value);
        const avatar = e.querySelector(".avatar-section"), weapon = e.querySelector(".weapon-section");
        return { name: avatar?.innerText?.split("\n").map(t => t.trim()).filter(Boolean)[0],
          synced: e.querySelector(".sync-weapon-tip")?.textContent?.trim() === "已同步拥有角色的信息",
          levels: pair(avatar), skills: Array.from(e.querySelectorAll(".skill-wrapper")).map(s => ({
            labels: s.innerText.split("\n").map(t => t.trim()).filter(Boolean), levels: pair(s),
          })), weapon: { name: weapon?.innerText?.trim(), levels: pair(weapon) } };
      })), values => values.length === expected.length && values.every(v => v.synced && expected.includes(v.name)), { stable: true, stableMs: 85 }));
    return ui.record("genshin", await ui.call(signal, () => tab.url()), "character-selection-and-editor", { details: [...details, ...unavailable] }, generation);
  }
  const readChecked = async query => {
    try { return await read(query); }
    catch (error) { prepared = null; identityContext = null; throw error; }
  };
  return Object.freeze({ url: PAGE, read: readChecked,
    preparePeerRoster: query => readChecked({ ...query, peerRoster: true }),
    available: async ({ signal }) => await ui.available(PAGE, signal) ? [...sourceNames] : [] });
}
