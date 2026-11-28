// Public UI operations only; this layer has no game imports or authentication storage.
import { createMetrics } from "./client_metrics.mjs";

export function sourceFailure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function checkSignal(signal) { signal.throwIfAborted(); }

export async function sourceStep(query, action, timeoutMs = 45000) {
  checkSignal(query.signal);
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(sourceFailure("SOURCE_REQUEST_NOT_OBSERVED")), timeoutMs);
  const signal = AbortSignal.any([query.signal, deadline.signal]);
  // Allow an in-flight SDK action to unwind on peer authentication loss before login.
  const hardStop = AbortSignal.any([query.lifetimeSignal ?? query.signal, deadline.signal]);
  let onAbort;
  const cancelled = new Promise((resolve, reject) => {
    onAbort = () => reject(hardStop.reason);
    hardStop.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(() => {
      checkSignal(signal);
      return action({ ...query, signal });
    }), cancelled]);
  } finally {
    clearTimeout(timer);
    hardStop.removeEventListener("abort", onAbort);
  }
}

export const pageSourceNames = Object.freeze(["page:identity", "page:roster", "page:detail"]);
export const pageRoundSource = "page:round";
export const pagePanelLimits = Object.freeze({ genshin: 8, zzz: 8, hsr: 12 });
export const pageLaneCounts = Object.freeze({ genshin: 3, zzz: 3, hsr: 7 });
export const pageBatchLimits = Object.freeze({
  genshin: 96,
  zzz: pagePanelLimits.zzz * pageLaneCounts.zzz,
  hsr: 48,
});

const SELECTOR_DEADLINE = /^(?:Error: )?(?:Timed out after [0-9]+ms (?:waiting for|evaluating) selector |Playwright selector deadline exceeded(?:\r?\n|$))/;

export function missedPageAction(error) {
  if (typeof error.code === "string") return error.code === "SOURCE_REQUEST_NOT_OBSERVED";
  return error.name === "TimeoutError" || SELECTOR_DEADLINE.test(error.message ?? "");
}

// Bound the client's supported DOM scope setup as well as script execution.
// The source deadline still owns cancellation and drains pending UI calls.
export function readDom(target, read, argument) {
  return target.evaluate(read, argument, { timeoutMs: 5000 });
}

function samplePageState({ viewport = false, login = false, expected } = {}) {
  const matches = !expected || location.origin + location.pathname === expected;
  if (!matches) return { matches, loginVisible: false };
  const state = { matches, loginVisible: false };
  if (viewport) {
    state.width = document.documentElement.clientWidth;
    state.height = document.documentElement.clientHeight;
    const notices = document.querySelectorAll('[role="alert"],[role="dialog"],[aria-live],.van-toast,.el-message,.gt-toast');
    for (const notice of notices) {
      if (!notice.getClientRects().length || getComputedStyle(notice).visibility !== "visible") continue;
      const text = notice.innerText ?? "";
      if (/(?:请求|访问|操作)(?:过于|太过|太)?频繁|too many requests/i.test(text)) state.restriction = "RATE_LIMITED";
      else if (/请(?:先)?完成安全验证|触发风控/.test(text)) state.restriction = "RISK_CONTROL";
      if (state.restriction) return state;
    }
  }
  if (login) {
    // Only read rendered text and field presence, never login input values.
    const fields = Array.from(document.querySelectorAll("input"));
    const visible = e => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden";
    state.loginVisible = fields.some(e => visible(e) && /手机号|验证码/.test(e.getAttribute("placeholder") ?? "")) ||
      Array.from(document.querySelectorAll("button,a,div,span,p")).some(e => !e.children.length && visible(e) &&
        ["登录", "去登录", "立即登录", "你还没有登录哦", "登录后可查看已有角色数据",
          "需要先登录才能使用养成指南工具", "通行证登录已失效，请重新登录以切换角色"].includes(e.innerText?.trim()));
  }
  return state;
}

export async function hitPoint(target) {
  try {
    return await target.evaluate(element => {
      const box = element.getBoundingClientRect();
      const x = Math.round(box.x + box.width / 2), y = Math.round(box.y + box.height / 2);
      return box.width && box.height && element.contains(document.elementFromPoint(x, y)) ? [x, y] : null;
    }, undefined, { timeoutMs: 400 });
  } catch (error) {
    if (missedPageAction(error)) return null;
    throw error;
  }
}

export function createPageBrowser(browser, metrics = createMetrics(), boundTab = null) {
  const retained = new Map();
  const peers = new Set();
  let released = false;
  let viewportLease = false;
  async function call(signal, action) {
    checkSignal(signal);
    try {
      const value = await action();
      checkSignal(signal);
      return value;
    } catch (error) {
      checkSignal(signal);
      if (typeof error.code !== "string" && SELECTOR_DEADLINE.test(error.message ?? "")) {
        throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
      }
      throw error;
    }
  }
  async function navigate(tab, url, signal, { reload = false } = {}) {
    const expected = new URL(url);
    if (expected.protocol !== "https:") throw sourceFailure("SOURCE_DATA_INVALID");
    const transient = value => !/\bERR_(?:CERT_|SSL_)/.test(value) &&
      /\b(?:ERR_DNS_NO_MATCHING_SUPPORTED_ALPN|ERR_NAME_NOT_RESOLVED|ERR_TIMED_OUT|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_CONNECTION_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_INTERNET_DISCONNECTED)\b/.test(value);
    const matches = value => {
      try { const actual = new URL(value); return actual.origin === expected.origin && actual.pathname === expected.pathname; }
      catch { return false; }
    };
    const errorPage = value => {
      if (!value?.startsWith("data:text/html")) return false;
      try { return transient(decodeURIComponent(value)); }
      catch { return false; }
    };
    async function landed() {
      const actual = await call(signal, () => tab.url());
      // Inspect only the fixed code in metadata from OUR navigation, not the
      // error page DOM. Unknown redirects/interstitials are never recovered.
      if (errorPage(actual)) return false;
      if (!matches(actual)) throw sourceFailure("SOURCE_DATA_INVALID");
      let visibleURL;
      try {
        visibleURL = await call(signal, () => readDom(tab.playwright, () => location.href));
      } catch (error) {
        checkSignal(signal);
        // reload() can resolve before a delayed error document replaces the
        // old URL. A blocked DOM scope is not itself proof of a network error.
        const current = (await call(signal, () => browser.tabs.list())).find(t => t.id === tab.id);
        if (current && errorPage(current.url)) return false;
        throw error;
      }
      if (!matches(visibleURL)) throw sourceFailure("SOURCE_DATA_INVALID");
      return true;
    }
    try {
      await metrics.measure("page.navigation", () => call(signal, () => reload ? tab.reload() : tab.goto(url)));
    } catch (error) {
      checkSignal(signal);
      if (/\bERR_(?:CERT_|SSL_)/.test(`${error.code ?? ""} ${error.message ?? ""}`)) throw error;
      if (error.code && !transient(error.code)) throw error;
      if (transient(error.message ?? "") || transient(error.code ?? "")) return retry();
      const current = (await call(signal, () => browser.tabs.list())).find(t => t.id === tab.id);
      if (current && errorPage(current.url)) return retry();
      throw error;
    }
    if (!(await landed())) return retry();
    return tab;
    async function retry() {
      return metrics.measure("page.navigation-retry", async () => {
        if (boundTab) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
        // Some clients cannot operate a data: error document at all. Open the
        // SAME approved HTTPS address in this browser; retain the original tab.
        tab = await call(signal, () => browser.tabs.new());
        await call(signal, () => tab.goto(url));
        if (!(await landed())) throw sourceFailure("CLIENT_REQUEST_FAILED");
        await call(signal, () => tab.markHandoff());
        retained.set(url, tab);
        return tab;
      });
    }
  }
  async function page(url, signal) {
    const step = (name, action) => metrics.measure(name, () => call(signal, action));
    const tabs = await step("page.tabs-list", async () => boundTab
      ? [{ id: boundTab.id, url: await boundTab.url() }]
      : (await browser.tabs.list()).filter(tab => ![...peers].some(peer => peer.tab.id === tab.id)));
    const expected = new URL(url);
    const prior = retained.get(url);
    let found = tabs.find(t => t.id === prior?.id);
    const matches = value => {
      try { const u = new URL(value); return u.origin === expected.origin && u.pathname === expected.pathname; }
      catch { return false; }
    };
    if (found && !matches(found.url)) throw sourceFailure("SOURCE_DATA_INVALID");
    found ??= tabs.filter(t => matches(t.url)).at(-1);
    if (boundTab && !found) throw sourceFailure("SOURCE_DATA_INVALID");
    let tab = await step("page.tab-resolve", () => boundTab ?? (found ?
      (found.id === prior?.id ? prior : browser.tabs.get(found.id)) : browser.tabs.new()));
    if (![tab.playwright?.evaluate, tab.playwright?.domSnapshot, tab.playwright?.locator,
      tab.playwright?.getByText].every(f => typeof f === "function")) {
      if (!found) await call(signal, () => tab.close());
      throw sourceFailure("CLIENT_SOURCE_UNAVAILABLE");
    }
    if (!found) tab = await navigate(tab, url, signal);
    async function readViewport() {
      const state = await step("page.viewport-read", () => readDom(tab.playwright, samplePageState, { viewport: true }));
      if (state.restriction) throw sourceFailure(state.restriction);
      return state;
    }
    let size = await readViewport();
    if (boundTab && (!size.width || !size.height)) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
    if (found && (!size.width || !size.height)) {
      // Retained panel webviews can become unmounted. A new tab in this SAME
      // browser shares its live session; do not copy credentials or close user tabs.
      tab = await call(signal, () => browser.tabs.new());
      tab = await navigate(tab, url, signal);
      await call(signal, () => tab.playwright.domSnapshot());
      size = await readViewport();
    }
    if (!size.width || !size.height) {
      const capabilities = await call(signal, () => browser.capabilities?.list?.() ?? []);
      if (!capabilities.some(c => c.id === "viewport")) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
      const viewport = await call(signal, () => browser.capabilities.get("viewport"));
      // A zero-sized webview cannot receive UI actions. This is a temporary layout
      // repair, never a device-emulation or screenshot-size preference.
      await call(signal, () => viewport.set({ width: 1280, height: 900 }));
      viewportLease = true;
      const repaired = await readViewport();
      if (!repaired.width || !repaired.height) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
    }
    if (!matches(await step("page.url-read", () => tab.url()))) throw sourceFailure("SOURCE_DATA_INVALID");
    if (tab !== prior && !boundTab) await call(signal, () => tab.markHandoff());
    retained.set(url, tab);
    return tab;
  }
  async function available(url, signal) {
    try { await page(url, signal); return true; }
    catch (e) { if (e.code === "CLIENT_SOURCE_UNAVAILABLE") return false; throw e; }
  }
  async function wait(signal, read, accept, { timeoutMs = 18000, stable = false, stableMs = 150, maxPollMs = 150 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let prior, pollMs = 25;
    while (Date.now() < deadline) {
      const value = await call(signal, read);
      if (accept(value)) {
        const encoded = JSON.stringify(value);
        if (!stable || encoded === prior) return value;
        prior = encoded;
      } else prior = undefined;
      // Preserve the evidence window for two identical content samples. UI
      // acknowledgements get a fast first recheck and back off on slow pages.
      const delay = stable && prior !== undefined ? stableMs : pollMs;
      await call(signal, () => new Promise(resolve => setTimeout(resolve, delay)));
      pollMs = Math.min(maxPollMs, pollMs * 2);
    }
    throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
  }
  async function click(tab, locator, signal, { snapshot = true, hitTest = false } = {}) {
    const point = hitTest && typeof tab.ax?.click === "function" && typeof locator.evaluate === "function"
      ? await call(signal, () => hitPoint(locator)) : null;
    try {
      await metrics.measure("page.click", () => call(signal, () =>
        point ? tab.ax.click(point) : locator.click({ timeoutMs: 2500 })));
    } catch (error) {
      checkSignal(signal);
      if (typeof error.code !== "string" && error.name === "TimeoutError") throw sourceFailure("SOURCE_REQUEST_NOT_OBSERVED");
      throw error;
    }
    if (snapshot) return metrics.measure("page.snapshot", () => call(signal, () => tab.playwright.domSnapshot()));
  }
  async function authentication(tab, signal, expectedPage) {
    const state = await call(signal, () =>
      readDom(tab.playwright, samplePageState, { login: true, expected: expectedPage }));
    return state.loginVisible;
  }
  async function verifyPage(tab, url, signal) {
    checkSignal(signal);
    if (released || tab !== retained.get(url)) throw sourceFailure("SOURCE_DATA_INVALID");
    const expected = new URL(url);
    const state = await measure("page.bound-preflight", signal, () => readDom(tab.playwright, samplePageState,
      { viewport: true, login: true, expected: expected.origin + expected.pathname }));
    if (!state.matches) throw sourceFailure("SOURCE_DATA_INVALID");
    if (state.restriction) throw sourceFailure(state.restriction);
    if (!state.width || !state.height) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
    if (state.loginVisible) throw sourceFailure("AUTHENTICATION_REQUIRED");
  }
  async function readSource(plugin, query) {
    try { return await plugin.read(query); }
    catch (error) {
      checkSignal(query.signal);
      // A login overlay can replace a control in the middle of a DOM operation.
      const inspect = error.code === "SOURCE_DATA_INVALID" || missedPageAction(error);
      const tab = retained.get(plugin.url);
      if (inspect && tab) {
        const url = new URL(plugin.url);
        let loginVisible = false;
        try { loginVisible = await authentication(tab, query.signal, url.origin + url.pathname); }
        catch { checkSignal(query.signal); }
        if (loginVisible) throw sourceFailure("AUTHENTICATION_REQUIRED");
      }
      throw error;
    }
  }
  async function authenticatedControl(tab, selector, signal) {
    return wait(signal, async () => {
      if (await authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
      return call(signal, () => tab.playwright.locator(selector).count());
    }, count => count === 1);
  }
  async function identity(tab, signal, open) {
    if (await authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
    try {
      if (!(await call(signal, () => tab.playwright.locator(".game-role-list").isVisible()))) await open();
    }
    catch (error) {
      if (await authentication(tab, signal)) throw sourceFailure("AUTHENTICATION_REQUIRED");
      throw error;
    }
    const roles = await wait(signal, () => readDom(tab.playwright, () =>
      Array.from(document.querySelectorAll(".game-role-list > li")).map(e => ({
        uid: e.querySelector(".role-uid")?.textContent?.trim().replace(/^UID\s*/, ""),
        nickname: e.querySelector(".role-name")?.textContent?.trim(),
        region: e.querySelector(".role-region")?.textContent?.trim(),
      }))), rows => rows.length > 0);
    await click(tab, tab.playwright.locator(".mhy-game-role-message-box-header-close-icon"), signal, { snapshot: false });
    const panelVisible = () => tab.playwright.locator(".game-role-list").isVisible();
    try { await wait(signal, panelVisible, visible => !visible, { timeoutMs: 750 }); }
    catch (error) {
      if (error.code !== "SOURCE_REQUEST_NOT_OBSERVED") throw error;
      if (await call(signal, panelVisible)) {
        await metrics.measure("page.identity-close-repair", () =>
          click(tab, tab.playwright.locator(".mhy-game-role-message-box-header-close-icon"), signal, { snapshot: false }));
      }
      await wait(signal, panelVisible, visible => !visible, { timeoutMs: 3000 });
    }
    if (roles.length !== 1 || roles.some(r => !/^[1-9][0-9]{0,31}$/.test(r.uid ?? "") ||
      !r.nickname || !r.region)) throw sourceFailure("WRONG_ACCOUNT");
    return roles[0];
  }
  function assertIdentity(actual, params) {
    if (actual.uid !== params.uid || actual.region !== params.region) throw sourceFailure("WRONG_ACCOUNT");
  }
  function record(game, url, surface, value, generation) {
    return { json: JSON.stringify(value), origin: { kind: "official-page", game, url },
      evidence: { surface, generation } };
  }
  async function release() {
    released = true;
    await Promise.all([...peers].map(peer => peer.close()));
    if (viewportLease) {
      await (await browser.capabilities.get("viewport")).reset();
      viewportLease = false;
    }
  }
  async function openPeer(url, signal) {
    checkSignal(signal);
    if (boundTab || released) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
    const tab = await browser.tabs.new();
    const ui = createPageBrowser(browser, metrics, tab);
    let closing;
    const peer = { tab, ui, close: () => closing ??= Promise.resolve().then(() => tab.close())
      .finally(() => peers.delete(peer)) };
    peers.add(peer);
    try {
      if (released) throw sourceFailure("CLIENT_PAGE_UNAVAILABLE");
      checkSignal(signal);
      await ui.navigate(tab, url, signal);
      await call(signal, () => tab.markHandoff());
      return peer;
    } catch (error) {
      await peer.close();
      throw error;
    }
  }
  const measure = (operation, signal, action) => metrics.measure(operation, () => call(signal, action));
  return Object.freeze({ page: (url, signal) => measure("page.preflight", signal, () => page(url, signal)),
    available, navigate, call, wait, click, readSource, authentication, verifyPage, authenticatedControl, identity, assertIdentity,
    record, openPeer, release, measure });
}
