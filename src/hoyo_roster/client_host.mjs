// Browser ownership stays in the AI client's JavaScript runtime.
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { pageBatchLimits, pageRoundSource, pageSourceNames } from "./client_page.mjs";

const PAGE_GAMES = ["genshin", "zzz", "hsr"];
const LOGIN_PAGES = Object.freeze({
  genshin: "https://act.mihoyo.com/ys/event/calculator/index.html#/character",
  zzz: "https://act.mihoyo.com/zzz/gt/character-builder-h/index.html#/",
  hsr: "https://act.mihoyo.com/sr/event/cultivation-tool/index.html",
});
const SOURCES = Object.freeze({
  genshin: new Set(pageSourceNames),
  hsr: new Set([...pageSourceNames, pageRoundSource]),
  zzz: new Set(pageSourceNames),
});
// Share the lease across version-addressed runtime imports in the same client.
const BROWSER_TASKS = globalThis[Symbol.for("hoyo-roster.browser-tasks")] ??= new WeakSet();
const MAX_FRAME = 16 * 1024 * 1024;
const FAILURES = new Set(["AUTHENTICATION_REQUIRED", "LOGIN_CANCELLED", "LOGIN_TIMEOUT",
  "CLIENT_BROWSER_REQUIRED", "CLIENT_BROWSER_UNAVAILABLE", "CLIENT_SOURCE_UNAVAILABLE",
  "SOURCE_ADAPTER_MISSING",
  "SOURCE_DATA_INVALID", "SOURCE_REQUEST_NOT_OBSERVED",
  "CLIENT_PAGE_UNAVAILABLE", "CLIENT_PROTOCOL_ERROR", "CLIENT_REQUEST_FAILED",
  "RATE_LIMITED", "RISK_CONTROL", "WRONG_ACCOUNT"]);

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

export function createClientHost(browser, { readSource = null, sourceNames = null, pageRoundReader = false,
  checkSources = null } = {}) {
  if (![browser?.tabs?.list, browser?.tabs?.get, browser?.tabs?.new].every(v => typeof v === "function")) {
    throw failure("CLIENT_BROWSER_REQUIRED");
  }
  if (readSource !== null && typeof readSource !== "function") {
    throw failure("SOURCE_ADAPTER_MISSING");
  }
  if (typeof pageRoundReader !== "boolean" || (pageRoundReader && readSource === null)) throw failure("CLIENT_PROTOCOL_ERROR");
  if (checkSources !== null && typeof checkSources !== "function") throw failure("CLIENT_PROTOCOL_ERROR");
  // Copy capability declarations so a later caller mutation cannot widen access.
  const supported = Object.fromEntries(Object.entries(SOURCES).map(([game, names]) => [game, new Set(
    readSource === null ? [] : sourceNames === null ? [...names].filter(name => pageRoundReader || name !== pageRoundSource) : [],
  )]));
  if (sourceNames !== null) {
    if (readSource === null || typeof sourceNames !== "object" || Array.isArray(sourceNames)) {
      throw failure("CLIENT_PROTOCOL_ERROR");
    }
    for (const [game, names] of Object.entries(sourceNames)) {
      if (!Object.hasOwn(SOURCES, game) || !Array.isArray(names) || new Set(names).size !== names.length ||
          names.some(name => !SOURCES[game].has(name) || (name === pageRoundSource && !pageRoundReader))) throw failure("CLIENT_PROTOCOL_ERROR");
      supported[game] = new Set(names);
    }
  }
  const session = randomBytes(16).toString("hex");
  const generations = Object.fromEntries(PAGE_GAMES.map(game => [game, 0]));
  const lifetime = new AbortController();
  let loginPage = null;
  let openingLogin = false;
  let attached = false;
  let pending = null;
  let sequence = 0;
  let active = 0;
  let concurrentGames = false;
  let laneLimit = 1;
  const activeGames = new Set();
  let exclusive = false;
  let started = false;
  let questionReady = null;
  let stopTask = null;

  function abort(code) {
    if (!lifetime.signal.aborted) lifetime.abort(failure(code));
    if (pending) {
      const current = pending;
      pending = null;
      current.reject(lifetime.signal.reason);
    }
    loginPage = null;
  }

  // Cancellation settles callers even if an SDK call or source adapter never settles.
  // Late results are consumed by the race and cannot reach the worker.
  async function invoke(action) {
    lifetime.signal.throwIfAborted();
    let onAbort;
    const cancelled = new Promise((resolve, reject) => {
      onAbort = () => reject(lifetime.signal.reason);
      lifetime.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([Promise.resolve().then(() => {
        lifetime.signal.throwIfAborted();
        return action();
      }), cancelled]);
    } finally { lifetime.signal.removeEventListener("abort", onAbort); }
  }

  async function retainPage(page) {
    let tabs;
    try { tabs = await invoke(() => browser.tabs.list()); }
    catch (error) {
      if (lifetime.signal.aborted) throw error;
      throw failure("CLIENT_PAGE_UNAVAILABLE");
    }
    if (!tabs.some(t => t.id === page.id)) throw failure("CLIENT_PAGE_UNAVAILABLE");
    try { await invoke(() => page.markHandoff()); }
    catch (error) {
      if (lifetime.signal.aborted) throw error;
      throw failure("CLIENT_PAGE_UNAVAILABLE");
    }
  }

  async function checkPendingPage() {
    if (!pending) return;
    const current = pending;
    try { await retainPage(current.page); }
    catch (error) {
      if (pending === current) {
        pending = null;
        loginPage = null;
        current.reject(error);
      }
    }
  }

  async function dispatch(method, params) {
    if (method === "session.attach") {
      if (attached || Object.keys(params).length) throw failure("CLIENT_PROTOCOL_ERROR");
      attached = true;
      return { browser: "client-built-in", source_reader: readSource !== null,
        ...(pageRoundReader ? { page_round_reader: true } : {}) };
    }
    if (!attached) throw failure("CLIENT_PROTOCOL_ERROR");
    if (method === "source.check") {
      if (Object.keys(params).sort().join(",") !== "game,sources" || !Object.hasOwn(SOURCES, params.game) ||
          !Array.isArray(params.sources) || !params.sources.length ||
          new Set(params.sources).size !== params.sources.length ||
          params.sources.some(name => !SOURCES[params.game].has(name))) {
        throw failure("CLIENT_PROTOCOL_ERROR");
      }
      if (readSource === null) throw failure("SOURCE_ADAPTER_MISSING");
      let available = [...supported[params.game]];
      if (checkSources !== null) {
        available = await invoke(() => checkSources({ browser, signal: lifetime.signal,
          game: params.game, sources: params.sources, generation: generations[params.game] }));
        if (!Array.isArray(available) || new Set(available).size !== available.length ||
            available.some(name => !supported[params.game].has(name))) throw failure("CLIENT_PROTOCOL_ERROR");
      }
      return { available: params.sources.filter(name => available.includes(name)) };
    }
    if (method === "login.open") {
      const targeted = typeof params.game === "string" && Object.hasOwn(LOGIN_PAGES, params.game);
      if ((!targeted && params.url !== LOGIN_PAGES.genshin) || Object.keys(params).length !== 1 || loginPage || openingLogin) {
        throw failure("CLIENT_PROTOCOL_ERROR");
      }
      openingLogin = true;
      try {
        const game = targeted ? params.game : null;
        const url = new URL(LOGIN_PAGES[game ?? "genshin"]);
        const tabs = await invoke(() => browser.tabs.list());
        const found = tabs.find(t => {
          try {
            const u = new URL(t.url);
            return u.origin === url.origin && u.pathname === url.pathname;
          } catch { return false; }
        });
        const page = await invoke(() => found ? browser.tabs.get(found.id) : browser.tabs.new());
        if (!found) await invoke(() => page.goto(url.href));
        await invoke(() => page.markHandoff());
        const capabilities = await invoke(() => browser.capabilities?.list?.() ?? []);
        if (capabilities.some(c => c.id === "visibility")) {
          const visibility = await invoke(() => browser.capabilities.get("visibility"));
          await invoke(() => visibility.set(true));
        }
        loginPage = { page, game, attempt: randomBytes(16).toString("hex") };
        return { page: loginPage.attempt };
      } finally {
        openingLogin = false;
      }
    }
    if (method === "login.confirm") {
      if (!loginPage || loginPage.attempt !== params.page || pending ||
          typeof params.question !== "string" || Object.keys(params).sort().join(",") !== "page,question") {
        throw failure("CLIENT_PROTOCOL_ERROR");
      }
      await retainPage(loginPage.page);
      lifetime.signal.throwIfAborted();
      return await new Promise((resolve, reject) => {
        pending = { ...loginPage, question: params.question, resolve, reject };
        questionReady?.();
      });
    }
    if (method === "source.read") {
      if (!Object.hasOwn(SOURCES, params.game) || !SOURCES[params.game].has(params.source) ||
          !params.params || typeof params.params !== "object" || Array.isArray(params.params) ||
          Object.keys(params).some(key => !["game", "source", "params", "generation", "recheck"].includes(key))) {
        throw failure("CLIENT_PROTOCOL_ERROR");
      }
      if (readSource === null) throw failure("SOURCE_ADAPTER_MISSING");
      if (!supported[params.game].has(params.source)) throw failure("CLIENT_SOURCE_UNAVAILABLE");
      const generation = generations[params.game];
      if (Object.hasOwn(params, "generation")) {
        if (!Number.isSafeInteger(params.generation) || params.generation < 0 || params.generation > generation) {
          throw failure("CLIENT_PROTOCOL_ERROR");
        }
        if (params.generation < generation) throw failure("AUTHENTICATION_REQUIRED");
      }
      const recheck = Object.hasOwn(params, "recheck");
      if (recheck && (params.source !== "page:identity" || params.recheck !== true ||
          params.generation !== generation)) throw failure("CLIENT_PROTOCOL_ERROR");
      const signal = lifetime.signal;
      signal.throwIfAborted();
      const result = await invoke(() => readSource({ browser, signal, lifetimeSignal: signal,
        game: params.game, source: params.source, params: params.params, generation, recheck,
        parallelPages: concurrentGames }));
      signal.throwIfAborted();
      if (!result || typeof result.json !== "string" ||
          !Object.hasOwn(result, "evidence") || !Object.hasOwn(result, "origin") || Object.keys(result).length !== 3) {
        throw failure("CLIENT_PROTOCOL_ERROR");
      }
      return result;
    }
    throw failure("CLIENT_PROTOCOL_ERROR");
  }

  const host = {
    async exchange(message) {
      const lane = !concurrentGames ? null : message?.method === "login.confirm" ? loginPage?.game :
        ["source.read", "source.check", "login.open"].includes(message?.method) ? message?.params?.game : null;
      const valid = message && message.version === 1 && Number.isSafeInteger(message.id) &&
        message.id === sequence + 1 && typeof message.method === "string" &&
        message.params && typeof message.params === "object" && !Array.isArray(message.params) &&
        Object.keys(message).sort().join(",") === "id,method,params,session,version" &&
        (message.method === "session.attach" ? message.session === null : message.session === session);
      if (!valid || lifetime.signal.aborted || (active &&
          (!lane || exclusive || activeGames.has(lane) || active >= laneLimit))) {
        return { version: 1, id: message?.id ?? 0, session, result: null, error: "CLIENT_PROTOCOL_ERROR" };
      }
      active++;
      if (lane) activeGames.add(lane); else exclusive = true;
      sequence = message.id;
      try {
        const result = await dispatch(message.method, message.params);
        return { version: 1, id: message.id, session, result, error: null };
      } catch (error) {
        return { version: 1, id: message.id, session, result: null,
          error: FAILURES.has(error?.code) ? error.code : "CLIENT_REQUEST_FAILED" };
      } finally { active--; if (lane) activeGames.delete(lane); else exclusive = false; }
    },

    pendingQuestion() {
      return pending ? { attempt: pending.attempt, question: pending.question,
        ...(pending.game ? { game: pending.game } : {}),
        options: ["已完成登录", "尚未完成", "取消"] } : null;
    },

    async answerLogin(answer, attempt) {
      if (!pending || pending.attempt !== attempt || !["completed", "waiting", "cancel"].includes(answer)) {
        throw failure("CLIENT_PROTOCOL_ERROR");
      }
      const current = pending;
      if (answer === "cancel") {
        pending = null;
        loginPage = null;
        current.resolve(answer);
        return;
      }
      await checkPendingPage();
      if (pending !== current) return;
      pending = null;
      if (answer !== "waiting") loginPage = null;
      if (answer === "completed") {
        for (const game of current.game ? [current.game] : PAGE_GAMES) generations[game]++;
      }
      current.resolve(answer);
    },

    cancel() {
      if (stopTask) stopTask("LOGIN_CANCELLED");
      else abort("LOGIN_CANCELLED");
    },

    startTask(options = {}) {
      if (started || attached || active || lifetime.signal.aborted) throw failure("CLIENT_PROTOCOL_ERROR");
      let python, cwd, game, operation, args, crossGameIntervalMs;
      try {
        if (!options || typeof options !== "object" || Array.isArray(options) ||
            Object.keys(options).some(k => !["python", "cwd", "game", "operation", "storageRoot", "runtimeRoot", "uid", "parallelGames", "collectionRun", "onCharacters", "crossGameIntervalMs"].includes(k))) {
          throw failure("CLIENT_PROTOCOL_ERROR");
        }
        ({ python, cwd, game = "all", operation = "sync" } = options);
        const validString = v => typeof v === "string" && v.length > 0 && !v.includes("\0");
        if (!validString(python) || !validString(cwd) || !isAbsolute(cwd) ||
            !["all", ...PAGE_GAMES].includes(game) || !["sync", "discover", "login"].includes(operation)) {
          throw failure("CLIENT_PROTOCOL_ERROR");
        }
        if (options.onCharacters !== undefined && (typeof options.onCharacters !== "function" || operation !== "sync")) throw failure("CLIENT_PROTOCOL_ERROR");
        args = ["-m", "hoyo_roster", "--client-stdio", "--game", game, "--operation", operation];
        if (options.onCharacters) args.push("--stream-characters");
        if (options.collectionRun !== undefined && (game !== "all" || operation !== "sync" || options.uid !== undefined)) throw failure("CLIENT_PROTOCOL_ERROR");
        if (options.parallelGames !== undefined && typeof options.parallelGames !== "boolean") throw failure("CLIENT_PROTOCOL_ERROR");
        concurrentGames = options.parallelGames !== false && game === "all" && operation !== "login";
        const staggerPages = concurrentGames && operation === "sync";
        crossGameIntervalMs = options.crossGameIntervalMs;
        if (crossGameIntervalMs === undefined) crossGameIntervalMs = staggerPages ? 1000 : 2000;
        if (![1000, 1500, 2000].includes(crossGameIntervalMs) ||
            (crossGameIntervalMs < 2000 && !staggerPages)) throw failure("CLIENT_PROTOCOL_ERROR");
        if (staggerPages) args.push("--cross-game-interval-ms", String(crossGameIntervalMs));
        args.push(concurrentGames ? "--parallel-games" : "--no-parallel-games");
        for (const [option, value] of [
          ["--storage-root", options.storageRoot], ["--runtime-root", options.runtimeRoot], ["--uid", options.uid],
          ["--collection-run", options.collectionRun],
        ]) {
          if (value !== undefined) {
            if (!validString(value) || (option !== "--uid" && !isAbsolute(value))) throw failure("CLIENT_PROTOCOL_ERROR");
            args.push(option, value);
          }
        }
      } catch { throw failure("CLIENT_PROTOCOL_ERROR"); }
      if (BROWSER_TASKS.has(browser)) throw failure("USER_WORKSPACE_BUSY");
      BROWSER_TASKS.add(browser);
      let child;
      try { child = spawn(python, args, { cwd, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] }); }
      catch {
        BROWSER_TASKS.delete(browser);
        throw failure("CLIENT_REQUEST_FAILED");
      }
      started = true;
      const events = [];
      const games = operation === "login" ? [] : game === "all" ? PAGE_GAMES : [game];
      laneLimit = concurrentGames ? games.length : 1;
      const gameStates = Object.fromEntries(games.map(g => [g, "PENDING"]));
      let observer = options.onCharacters;
      const provisional = new Set();
      function notifyCharacters(game, state, records = []) {
        if (!observer) return;
        if (state === "RESET" || state === "COMMITTED") {
          if (!provisional.delete(game)) return;
        } else provisional.add(game);
        const disable = () => {
          if (observer) events.push("CHARACTER_OBSERVER=FAILED");
          observer = undefined;
        };
        try {
          const result = observer({ game, state, records });
          if (result?.then) result.catch(disable);
        } catch { disable(); }
      }
      const requests = [];
      let exitCode = null;
      let errorCode = null;
      let endedCode = null;
      let streamEnded = false;
      let incoming = Buffer.alloc(0);
      const inFlight = new Set();
      let loginFlight = null;
      let lastSourceStart = -Infinity, lastPageGame = null;
      let pumping = false;
      let killTimer = null;
      let queueWake = null;
      function wakeQueue() { const wake = queueWake; queueWake = null; wake?.(); }
      async function waitForRequest(waitMs) {
        if (!waitMs || requests.length || exitCode !== null || errorCode) return;
        await new Promise(resolve => {
          const finish = () => { clearTimeout(timer); if (queueWake === finish) queueWake = null; resolve(); };
          const timer = setTimeout(finish, waitMs);
          queueWake = finish;
        });
      }
      function stop(code) {
        if (exitCode !== null || errorCode) return;
        errorCode = code;
        wakeQueue();
        events.push("ERROR_CODE=" + code);
        abort(code);
        requests.length = 0;
        incoming = Buffer.alloc(0);
        child.stdin.destroy();
        child.kill();
        killTimer = setTimeout(() => child.kill("SIGKILL"), 1000);
        killTimer.unref();
      }
      stopTask = stop;
      child.stderr.on("data", () => {}); // Never expose raw errors or request material.
      child.on("error", () => stop("CLIENT_REQUEST_FAILED"));
      function onLine(line) {
        if (streamEnded) { stop("CLIENT_PROTOCOL_ERROR"); return; }
        let message;
        try { message = JSON.parse(line); } catch { stop("CLIENT_PROTOCOL_ERROR"); return; }
        if (message?.event === "characters") {
          if (!options.onCharacters || Object.keys(message).sort().join(",") !== "event,game,records,state" ||
              !Object.hasOwn(gameStates, message.game) ||
              gameStates[message.game] !== "COLLECTING" || !["PREVIEW", "MATCHED", "RESET"].includes(message.state) ||
              !Array.isArray(message.records) || (message.state === "RESET" ? message.records.length !== 0 :
                message.records.length < 1 || message.records.length > pageBatchLimits[message.game])) {
            stop("CLIENT_PROTOCOL_ERROR"); return;
          }
          notifyCharacters(message.game, message.state, message.records);
        } else if (message?.event === "report" && Object.keys(message).sort().join(",") === "event,line" && typeof message.line === "string") {
          const state = /^GAME_STATE=(genshin|zzz|hsr):(CHECKING_IDENTITY|COLLECTING|WAITING_LOGIN|COMPLETED|VERIFIED|FAILED|CANCELLED)$/.exec(message.line);
          if (state && Object.hasOwn(gameStates, state[1])) {
            gameStates[state[1]] = state[2];
            if (state[2] !== "COLLECTING") notifyCharacters(state[1], state[2] === "COMPLETED" ? "COMMITTED" : "RESET");
            wakeQueue();
          }
          if (events.length < 2048) events.push(message.line);
        } else if (message?.event === "end" && Object.keys(message).sort().join(",") === "code,event" &&
                   Number.isInteger(message.code) && message.code >= 0 && message.code <= 255) {
          if (requests.length || active) {
            // A failed worker can exit while its cancelled human confirmation is still pending.
            const onlyConfirmation = message.code !== 0 && (!active || (active === 1 && loginFlight)) &&
              requests.every(({ message: request }) => request.method === "login.confirm");
            if (!onlyConfirmation) { stop("CLIENT_PROTOCOL_ERROR"); return; }
            requests.length = 0;
            abort("CLIENT_BROWSER_UNAVAILABLE");
          }
          endedCode = message.code;
          streamEnded = true;
          child.stdin.end();
        } else {
          if (message?.event || requests.length + active >= laneLimit) { stop("CLIENT_PROTOCOL_ERROR"); return; }
          requests.push({ message, queued: performance.now() });
          wakeQueue();
        }
      }
      child.stdout.on("data", chunk => {
        if (errorCode || exitCode !== null) return;
        // Bound incomplete frames too, before readline could accumulate unbounded data.
        let offset = 0;
        while (offset < chunk.length && !errorCode) {
          const end = chunk.indexOf(10, offset);
          const limit = end === -1 ? chunk.length : end + 1;
          const part = chunk.subarray(offset, limit);
          if (incoming.length + part.length > MAX_FRAME) { stop("CLIENT_PROTOCOL_ERROR"); break; }
          incoming = incoming.length ? Buffer.concat([incoming, part]) : part;
          if (end !== -1) {
            const raw = incoming;
            incoming = Buffer.alloc(0);
            let line;
            try { line = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
            catch { stop("CLIENT_PROTOCOL_ERROR"); break; }
            onLine(line);
          }
          offset = limit;
        }
      });
      child.stdin.on("error", () => stop("CLIENT_PROTOCOL_ERROR"));
      const completion = new Promise(resolve => child.on("close", code => {
        clearTimeout(killTimer);
        if (!errorCode && (incoming.length || endedCode === null || endedCode !== code)) {
          errorCode = "CLIENT_PROTOCOL_ERROR";
          events.push("ERROR_CODE=" + errorCode);
        }
        // Process lifetime owns the lease. Never wait for an arbitrary source callback here.
        abort(errorCode ?? "CLIENT_BROWSER_UNAVAILABLE");
        requests.length = 0;
        exitCode = errorCode ? 1 : code;
        wakeQueue();
        BROWSER_TASKS.delete(browser);
        for (const g of games) {
          notifyCharacters(g, "RESET");
          if (["PENDING", "CHECKING_IDENTITY", "COLLECTING", "WAITING_LOGIN"].includes(gameStates[g])) {
            gameStates[g] = errorCode === "LOGIN_CANCELLED" ? "CANCELLED" : "INTERRUPTED";
          }
        }
        resolve({ code: exitCode, errorCode, crossGameIntervalMs, gameStates: { ...gameStates }, events: [...events] });
      }));
      const canAdvanceWhileWaiting = () => Boolean(pending && concurrentGames &&
        Object.values(gameStates).some(state => ["PENDING", "CHECKING_IDENTITY", "COLLECTING"].includes(state)));
      const status = () => ({ done: exitCode !== null, code: exitCode, errorCode,
        question: host.pendingQuestion(), pendingRequests: requests.length,
        canAdvanceWhileWaiting: canAdvanceWhileWaiting(), gameStates: { ...gameStates }, parallelGames: concurrentGames,
        inFlight: inFlight.size, events: [...events] });
      return {
        status,
        async pump({ waitMs = 250, maxRequests = 16, launchBudgetMs = 0, onProgress } = {}) {
          if (pumping || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 1000 ||
              !Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 64 ||
              (onProgress !== undefined && (typeof onProgress !== "function" || launchBudgetMs <= 0)) ||
              !Number.isFinite(launchBudgetMs) || launchBudgetMs < 0 || launchBudgetMs > (onProgress ? 180000 : 10000)) {
            throw failure("CLIENT_PROTOCOL_ERROR");
          }
          pumping = true;
          try {
            // SDK liveness checks only run inside this explicit active tool call.
            await checkPendingPage();
            const initialQuestion = pending;
            const shouldYieldForLogin = () => pending && (pending !== initialQuestion || !canAdvanceWhileWaiting());
            const deadline = performance.now() + launchBudgetMs;
            let nextProgress = performance.now() + 10000;
            let handled = 0;
            const ready = new Promise(resolve => { questionReady = resolve; });
            while (true) {
              if (shouldYieldForLogin() || exitCode !== null || lifetime.signal.aborted) break;
              if (launchBudgetMs && performance.now() >= deadline) break;
              if (handled >= maxRequests || (onProgress && performance.now() >= nextProgress)) {
                if (!onProgress) break;
                // In-flight readers still belong to this awaited foreground call.
                await onProgress(status());
                nextProgress = performance.now() + 10000;
                handled = 0;
                continue;
              }
              if (inFlight.size >= laneLimit) {
                await Promise.race([...inFlight, ready]);
                continue;
              }
              if (!requests.length) {
                if (!inFlight.size) {
                  await waitForRequest(waitMs);
                  if (!requests.length && !launchBudgetMs) break;
                } else await Promise.race([...inFlight, waitForRequest(waitMs), ready]);
                if (!requests.length) {
                  if (launchBudgetMs) continue;
                  if (inFlight.size) continue;
                  break;
                }
              }
              if (shouldYieldForLogin() || exitCode !== null || lifetime.signal.aborted ||
                  (launchBudgetMs && performance.now() >= deadline)) break;
              const next = requests[0]?.message;
              const throttled = concurrentGames && next?.method === "source.read";
              const pageGame = next?.method === "source.read" && !next.params?.recheck &&
                (pageSourceNames.includes(next.params?.source) || next.params?.source === pageRoundSource) &&
                PAGE_GAMES.includes(next.params?.game) ? next.params.game : null;
              // Two cross-game gaps are always at least 2 s. Consecutive reads
              // of one game or either side of an identity recheck use the full 2 s.
              const interval = lastPageGame && pageGame && lastPageGame !== pageGame ? crossGameIntervalMs : 2000;
              const nextSourceStart = lastSourceStart + interval;
              if (throttled && nextSourceStart > performance.now()) {
                // Consume the remaining foreground budget when this read belongs
                // to the next window. Returning early would make the runner spin.
                const wakeAt = launchBudgetMs ? Math.min(nextSourceStart, deadline) : nextSourceStart;
                while (!lifetime.signal.aborted && !shouldYieldForLogin() && wakeAt > performance.now()) {
                  await new Promise(resolve => setTimeout(resolve, Math.max(1, Math.min(100, wakeAt - performance.now()))));
                }
                if (lifetime.signal.aborted || shouldYieldForLogin() || (launchBudgetMs && performance.now() >= deadline)) break;
              }
              const { message, queued } = requests.shift();
              handled++;
              const began = performance.now(), queueWait = began - queued;
              if (throttled) { lastSourceStart = began; lastPageGame = pageGame; }
              const current = (async () => {
                const reply = await host.exchange(message);
                if (lifetime.signal.aborted) return;
                const encoded = JSON.stringify(reply) + "\n";
                if (Buffer.byteLength(encoded, "utf8") > MAX_FRAME) { stop("CLIENT_PROTOCOL_ERROR"); return; }
                if (child.stdin.writable) child.stdin.write(encoded);
                if (concurrentGames && ["WRONG_ACCOUNT", "RATE_LIMITED", "RISK_CONTROL", "CLIENT_PROTOCOL_ERROR"].includes(reply.error)) {
                  stop(reply.error);
                }
                events.push("CLIENT_TIMING=" + JSON.stringify({ request: message.id, method: message.method,
                  ...(message.params.game ? { game: message.params.game } : {}), phase: "exchange",
                  ...(pageGame && crossGameIntervalMs < 2000 ? { pageRead: true } : {}),
                  started: began, queue_wait_ms: queueWait, duration_ms: performance.now() - began }));
              })().catch(() => stop("CLIENT_PROTOCOL_ERROR")).finally(() => {
                inFlight.delete(current);
                if (loginFlight === current) loginFlight = null;
                wakeQueue();
              });
              inFlight.add(current);
              if (message.method === "login.confirm") loginFlight = current;
            }
            // Only the human confirmation can remain pending between foreground calls.
            if (inFlight.size && !pending) await Promise.race([Promise.all([...inFlight]), ready]);
            if (pending) await Promise.all([...inFlight].filter(request => request !== loginFlight));
            // Yield to process-close I/O after cancellation; callers may keep pumping.
            if (lifetime.signal.aborted && exitCode === null) await completion;
            return status();
          } catch (error) {
            // An observation callback can fail while browser work is still active.
            if (inFlight.size) {
              stop("CLIENT_REQUEST_FAILED");
              await Promise.all([...inFlight]);
            }
            throw error;
          } finally { questionReady = null; pumping = false; }
        },
        completion,
        cancel: () => stop("LOGIN_CANCELLED"),
      };
    },
  };
  return host;
}
