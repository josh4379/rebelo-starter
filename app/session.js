// Shared by the hub (/app/) and the Tesla page (/tesla/): the lock screen,
// passkeys, theme, bottom sheets and API calls. It follows the same rules and
// uses the same storage keys as investments/investments.js, so unlocking or
// locking one page does the same for all of them. Keep the two in step.
//
// A page calls RebeloSession.start({ onOpen, onLock, onResume }):
//   onOpen()   the device is signed in and unlocked: load and draw
//   onLock()   forget anything private that is on screen
//   onResume() back from the background, still unlocked
window.RebeloSession = (() => {
  "use strict";

  const AUTH = "/api/investments";
  const REVEAL_STORE = "rebeloInvestmentsReveal";
  const DEFAULT_THEME_STORE = "rebeloInvestmentsThemeDefault";
  const PASSKEY_DEVICE_STORE = "rebeloInvestmentsPasskeyDevice";
  const THEME_COLORS = { light: "#fafafa", dark: "#121212" };
  const SNAPSHOT_DB = "rebeloInvestments";
  // What each page last showed, drawn at once on the next visit. Kept only while
  // unlocked: every lock clears them all, here and in investments.js. Never a token,
  // a VIN or a place.
  const SAVED_VIEWS = ["rebeloHubFinancials", "rebeloHubTesla", "rebeloTeslaCache", "rebeloFinancialsOverview"];

  const $ = (id) => document.getElementById(id);
  const state = { token: "", passkeys: 0, usePassword: false, lockForm: "" };
  let hooks = {};

  const passkeySupported = Boolean(window.PublicKeyCredential && navigator.credentials?.create);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const lockTitle = $("lock-title").textContent;

  const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);

  // Errors caught by the page (not API answers, which the reporter already sees).
  function reportCaught(error, where) {
    if (error && !error.status && window.rebeloReportError) window.rebeloReportError(error, where);
  }

  // Storage ------------------------------------------------------------------

  const store = {
    get(key) { try { return localStorage.getItem(key); } catch { return null; } },
    set(key, value) {
      try {
        if (value == null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      } catch {
        // Storage blocked: the page simply asks again next time.
      }
    },
  };

  function storedToken() {
    try {
      return JSON.parse(store.get(REVEAL_STORE) || "null")?.token || "";
    } catch {
      return "";
    }
  }

  const saveToken = () => store.set(REVEAL_STORE, JSON.stringify({ token: state.token, at: Date.now() }));

  // API ----------------------------------------------------------------------

  function isNetworkError(error) {
    if (!error || error.status) return false;
    if (error.name === "AbortError" || error.isTimeout) return true;
    const message = String(error.message || "");
    return error instanceof TypeError || /failed to fetch|load failed|networkerror|network request failed|offline|timed out|aborted/i.test(message);
  }

  function friendlyError(error, fallback = "Couldn't reach the site. Check your connection and try again.") {
    if (!error) return fallback;
    if (error.status && error.status < 500) return error.message || "Something went wrong. Please try again.";
    if (error.status >= 500) return error.message || "The site is temporarily unavailable. Please try again.";
    if (error.isTimeout || error.name === "AbortError") return "The request timed out. Check your connection and try again.";
    if (isNetworkError(error)) return fallback;
    return error.message || fallback;
  }

  async function fetchWithTimeout(path, options = {}, timeoutMs = 15000, read = null) {
    const { signal: callerSignal, ...rest } = options;
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs) : 0;
    const onCallerAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    try {
      const response = await fetch(path, { ...rest, signal: controller.signal });
      return read ? await read(response) : response;
    } catch (error) {
      if (timedOut) {
        const timeoutError = new Error("The request timed out.");
        timeoutError.name = "AbortError";
        timeoutError.isTimeout = true;
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  }

  // `path` is the full path. A 401 or 403 means the session or unlock has gone,
  // so the page locks, unless the caller deals with it itself (`auth: true`).
  async function api(path, { auth = false, timeoutMs = 15000, ...options } = {}) {
    const headers = new Headers(options.headers || {});
    if (state.token) headers.set("X-Investments-Reveal", state.token);
    if (options.body) headers.set("Content-Type", "application/json");
    const { response, text } = await fetchWithTimeout(
      path,
      { ...options, headers, credentials: "same-origin" },
      timeoutMs,
      async (res) => ({ response: res, text: await res.text() }),
    );
    let payload = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        if (response.ok) throw new TypeError("Incomplete response from server.");
      }
    }
    if (!response.ok) {
      const error = new Error(payload.error || "Something went wrong. Please try again.");
      error.status = response.status;
      if (!auth && (error.status === 401 || error.status === 403)) lock();
      throw error;
    }
    return payload;
  }

  // Theme --------------------------------------------------------------------

  const readTheme = (key) => {
    const theme = store.get(key);
    return theme === "light" || theme === "dark" ? theme : null;
  };
  const defaultTheme = () => readTheme(DEFAULT_THEME_STORE);

  // iOS often ignores a changed theme-color, so swap in fresh tags, but only when the
  // colours differ: swapping identical tags can make the status bar blink.
  function setStatusBar(theme) {
    const current = [...document.querySelectorAll('meta[name="theme-color"]')];
    const tags = theme ? [[THEME_COLORS[theme], ""]] : [[THEME_COLORS.light, "(prefers-color-scheme: light)"], [THEME_COLORS.dark, "(prefers-color-scheme: dark)"]];
    if (current.length === tags.length && current.every((meta, index) => meta.content === tags[index][0] && meta.media === tags[index][1])) return;
    current.forEach((meta) => meta.remove());
    for (const [color, media] of tags) {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = color;
      if (media) meta.media = media;
      document.head.append(meta);
    }
  }

  // The default saved in Financials' settings, or the system's.
  function applyTheme() {
    const theme = defaultTheme();
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    setStatusBar(theme);
  }

  // Sheets -------------------------------------------------------------------

  let openSheetEl = null;
  let lockedScroll = null;

  // iOS still scrolls the page under overflow: hidden, so pin it in place.
  function pinPage() {
    if (lockedScroll != null) return;
    lockedScroll = window.scrollY;
    document.body.classList.add("has-sheet");
    Object.assign(document.body.style, { position: "fixed", top: `-${lockedScroll}px`, left: "0", right: "0" });
  }
  function unpinPage() {
    if (lockedScroll == null) return;
    const y = lockedScroll;
    lockedScroll = null;
    document.body.classList.remove("has-sheet");
    Object.assign(document.body.style, { position: "", top: "", left: "", right: "" });
    window.scrollTo(0, y);
  }

  let sheetOpener = null;
  function openSheet(sheet) {
    openSheetEl = sheet;
    sheetOpener = document.activeElement;
    sheet.classList.remove("is-closing");
    sheet.style.transform = "";
    sheet.hidden = false;
    $("scrim").hidden = false;
    pinPage();
    sheet.focus({ preventScroll: true });
  }

  function closeSheet() {
    const sheet = openSheetEl;
    if (!sheet) return;
    openSheetEl = null;
    sheet.classList.add("is-closing");
    sheet.style.transform = "";
    $("scrim").hidden = true;
    unpinPage();
    sheetOpener?.focus?.({ preventScroll: true });
    setTimeout(() => {
      if (openSheetEl === sheet) return;
      sheet.hidden = true;
      sheet.classList.remove("is-closing");
    }, reducedMotion.matches ? 0 : 220);
  }

  function enableSheetDrag(sheet) {
    let startY = null;
    let delta = 0;
    const end = () => {
      if (startY == null) return;
      startY = null;
      sheet.classList.remove("is-dragging");
      if (delta > 90) closeSheet();
      else sheet.style.transform = "";
      delta = 0;
    };
    for (const target of [sheet.querySelector(".sheet-head"), sheet.querySelector(".sheet-grip")]) {
      target.addEventListener("pointerdown", (event) => {
        if (window.innerWidth >= 960 || event.target.closest("button")) return;
        startY = event.clientY;
        delta = 0;
        sheet.classList.add("is-dragging");
        target.setPointerCapture?.(event.pointerId);
      });
      target.addEventListener("pointermove", (event) => {
        if (startY == null) return;
        delta = Math.max(0, event.clientY - startY);
        sheet.style.transform = `translateY(${delta}px)`;
      });
      target.addEventListener("pointerup", end);
      target.addEventListener("pointercancel", end);
    }
  }

  // Financials' saved copy --------------------------------------------------

  // Financials keeps its last figures in IndexedDB; the hub reads the small
  // "glance" entry, and both entries go when the device session is gone.
  function snapshotStore(mode, action) {
    return new Promise((resolve) => {
      let request;
      try {
        request = indexedDB.open(SNAPSHOT_DB, 1);
      } catch {
        return resolve(null);
      }
      request.onupgradeneeded = () => request.result.createObjectStore("snapshot");
      request.onerror = () => resolve(null);
      request.onsuccess = () => {
        const db = request.result;
        try {
          const transaction = db.transaction("snapshot", mode);
          const result = action(transaction.objectStore("snapshot"));
          transaction.oncomplete = () => { db.close(); resolve(result?.result ?? null); };
          transaction.onerror = transaction.onabort = () => { db.close(); resolve(null); };
        } catch {
          db.close();
          resolve(null);
        }
      };
    });
  }
  const readGlance = () => snapshotStore("readonly", (items) => items.get("glance"));
  // Nothing is saved once locked, here or in another tab.
  function saveView(key, value) {
    if (value == null || (state.token && storedToken())) store.set(key, value == null ? null : JSON.stringify(value));
  }
  function readView(key) {
    try { return JSON.parse(store.get(key) || "null"); } catch { return null; }
  }
  const clearViews = () => SAVED_VIEWS.forEach((key) => store.set(key, null));
  const clearSnapshot = () => snapshotStore("readwrite", (items) => items.clear());

  // Lock screen --------------------------------------------------------------

  // Forms: "passkey" (no device session), "access" (access key, the setup and
  // recovery path) and "reveal" (signed-in device, locked).
  function showLock(form) {
    clearViews();
    delete document.documentElement.dataset.unlocked;
    if (form === "passkey" && !passkeySupported) form = "access";
    state.lockForm = form;
    closeSheet();
    $("app").hidden = true;
    $("lock-screen").hidden = false;
    const offerPasskey = form === "passkey" || (form === "reveal" && passkeySupported && state.passkeys > 0 && !state.usePassword);
    $("access-form").hidden = form !== "access";
    $("passkey-unlock").hidden = !offerPasskey;
    $("reveal-form").hidden = form !== "reveal" || offerPasskey;
    $("use-password").textContent = form === "passkey" ? "Set up with access key" : "Use password instead";
    $("passkey-error").textContent = "";
    $("lock-title").textContent = form === "reveal" ? "Welcome back" : lockTitle;
    $("reveal-password").value = "";
    $("reveal-error").textContent = "";
  }

  // The unlock is shared, so this locks Financials and every other page too.
  function lock() {
    state.token = "";
    store.set(REVEAL_STORE, null);
    clearViews();
    hooks.onLock?.();
    showLock("reveal");
  }

  function showApp() {
    $("lock-screen").hidden = true;
    $("app").hidden = false;
  }

  async function open() {
    showApp();
    applyTheme();
    try {
      const opened = hooks.onOpen?.();
      delete document.documentElement.dataset.unlocked;
      await opened;
    } catch (error) {
      reportCaught(error, "App");
    }
  }

  async function finishReveal(token) {
    state.token = token;
    state.usePassword = false;
    saveToken();
    $("reveal-password").value = "";
    $("reveal-password").blur();
    window.scrollTo(0, 0);
    await open();
  }

  async function unlock(key) {
    $("access-error").textContent = "";
    try {
      await api(`${AUTH}/session`, { method: "POST", body: JSON.stringify({ key: key.trim() }), auth: true });
      $("access-key").value = "";
      const status = await api(`${AUTH}/session`, { auth: true }).catch(() => ({}));
      state.passkeys = Number(status.passkeys || 0);
      showLock("reveal");
    } catch (error) {
      $("access-error").textContent = error.status === 401 ? "That access key is not valid." : friendlyError(error);
    }
  }

  async function reveal(password) {
    $("reveal-error").textContent = "";
    let token;
    try {
      token = (await api(`${AUTH}/reveal`, { method: "POST", body: JSON.stringify({ password }), auth: true })).token;
    } catch (error) {
      if (error.status === 401) return showLock("access");
      $("reveal-password").value = "";
      $("reveal-error").textContent = error.status === 403 ? "That reveal password is not valid." : friendlyError(error);
      return;
    }
    await finishReveal(token);
  }

  // Passkeys -----------------------------------------------------------------

  const fromBase64Url = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  const toBase64Url = (buffer) => {
    let binary = "";
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };

  let passkeyAsking = false;
  let autoPasskeyTried = false;

  // `auto` is the attempt made without a tap. Safari may refuse it, so it fails
  // silently and leaves the unlock button in place.
  async function unlockWithPasskey(auto = false) {
    if (passkeyAsking) return;
    passkeyAsking = true;
    if (auto) autoPasskeyTried = true;
    $("passkey-error").textContent = "";
    $("passkey-button").disabled = true;
    let token = "";
    try {
      const options = await api(`${AUTH}/passkey/login-options`, { method: "POST", auth: true });
      const credential = await navigator.credentials.get({
        publicKey: {
          ...options,
          challenge: fromBase64Url(options.challenge),
          allowCredentials: (options.allowCredentials || []).map((item) => ({ ...item, id: fromBase64Url(item.id) })),
        },
      });
      const { response } = credential;
      const result = await api(`${AUTH}/passkey/login`, {
        method: "POST",
        auth: true,
        body: JSON.stringify({
          id: toBase64Url(credential.rawId),
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(response.authenticatorData),
          signature: toBase64Url(response.signature),
        }),
      });
      store.set(PASSKEY_DEVICE_STORE, "1");
      token = result.token;
    } catch (error) {
      if (error.status === 401) showLock("access");
      else if (error.status) $("passkey-error").textContent = error.message;
      else if (!auto) $("passkey-error").textContent = error.name === "NotAllowedError" ? "Passkey was cancelled or timed out." : friendlyError(error, "Passkey failed.");
    }
    $("passkey-button").disabled = false;
    passkeyAsking = false;
    if (token) {
      autoPasskeyTried = false;
      await finishReveal(token);
    }
  }

  // Asks for the passkey once when the lock screen opens; if dismissed or refused,
  // don't loop on visibilitychange — leave the button ready to tap.
  function autoPasskey() {
    if (autoPasskeyTried || $("passkey-unlock").hidden || $("lock-screen").hidden || !passkeySupported) return;
    if (!document.hidden) unlockWithPasskey(true);
  }

  // An unlocked device opens at once, on what was saved here; the session is checked
  // meanwhile, and the page locks if it has gone. The server checks both on every
  // request, so nothing new is sent to a page whose session has ended.
  async function resume({ initial = true } = {}) {
    const token = initial ? storedToken() : state.token || storedToken();
    state.token = token;
    applyTheme();
    if (token && (initial || $("app").hidden)) open();
    const session = await fetchWithTimeout(`${AUTH}/session`, { credentials: "same-origin" }, 8000).catch(() => null);
    // Locked and unlocked again while waiting: that answer was for the old unlock.
    if (state.token && state.token !== token) return;
    if (!session?.ok) {
      const authRejected = Boolean(session && (session.status === 401 || session.status === 403));
      // Network drop, timeout, or 5xx: keep showing what was saved while unlocked.
      if (!authRejected && state.token) return;
      if (state.token) lock();
      if (authRejected) clearSnapshot();
      showLock("passkey");
      autoPasskey();
      return;
    }
    state.passkeys = Number((await session.json().catch(() => ({}))).passkeys || 0);
    if (!state.token) {
      if (!state.usePassword) showLock("reveal");
      // Not just after locking by hand.
      if (!token) autoPasskey();
      return;
    }
    if (storedToken()) saveToken();
  }

  // Reload when a newer deploy is live: home-screen apps keep pages for days.
  // Compares every ?v= number in the page (scripts, styles, icons, manifest) with the
  // live copy's. `force` skips the wait between checks.
  const assetVersions = (html) => [...new Set(html.match(/[\w.-]+\.\w+\?v=\d+/g) || [])].sort().join(" ");
  const loadedAssets = assetVersions(document.documentElement.outerHTML);
  let lastVersionCheck = 0;
  async function reloadIfUpdated(force = false) {
    if (!loadedAssets || navigator.onLine === false || (!force && Date.now() - lastVersionCheck < 30000)) return;
    lastVersionCheck = Date.now();
    const html = await fetchWithTimeout(
      location.pathname,
      { cache: "no-store", credentials: "same-origin" },
      6000,
      (r) => (r.ok && r.headers.get("X-SW-Cache") !== "1" ? r.text() : ""),
    ).catch(() => "");
    const live = assetVersions(html);
    if (!live || live === loadedAssets) return;
    try {
      const key = "rebeloReloadVersion";
      if (sessionStorage.getItem(key) === live) return;
      sessionStorage.setItem(key, live);
    } catch {}
    location.reload();
  }

  // Another page (or tab) locked while this one was kept in memory.
  function lockIfLockedElsewhere() {
    if (state.token && !storedToken()) lock();
  }

  function start(options) {
    hooks = options;
    $("access-form").addEventListener("submit", (event) => { event.preventDefault(); unlock($("access-key").value); });
    $("reveal-form").addEventListener("submit", (event) => { event.preventDefault(); reveal($("reveal-password").value); });
    $("passkey-button").addEventListener("click", () => unlockWithPasskey());
    $("use-password").addEventListener("click", () => {
      if (state.lockForm === "passkey") {
        showLock("access");
        $("access-key").focus();
        return;
      }
      state.usePassword = true;
      showLock("reveal");
      $("reveal-password").focus();
    });
    document.querySelectorAll("[data-lock]").forEach((button) => button.addEventListener("click", lock));
    // Back to /app/: use instant history.back() when we came from the hub so iOS restores bfcache immediately.
    document.querySelectorAll('a.topbar-hub[href="/app/"], a.nav-brand[href="/app/"]').forEach((link) => {
      link.addEventListener("click", (event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        link.classList.add("is-leaving");
        try {
          const fromHub = sessionStorage.getItem("rebeloHubNav") === "1";
          if (fromHub && history.length > 1) {
            sessionStorage.removeItem("rebeloHubNav");
            event.preventDefault();
            history.back();
          }
        } catch {}
      });
    });
    document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", closeSheet));
    document.querySelectorAll(".sheet").forEach(enableSheetDrag);
    $("scrim")?.addEventListener("click", closeSheet);
    document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeSheet(); });

    window.addEventListener("storage", (event) => { if (event.key === REVEAL_STORE || event.key === null) lockIfLockedElsewhere(); });
    window.addEventListener("pageshow", (event) => {
      // Safari brings back a whole kept page, old scripts and all.
      document.querySelectorAll(".is-leaving").forEach((el) => el.classList.remove("is-leaving"));
      if (!event.persisted) return;
      reloadIfUpdated(true);
      lockIfLockedElsewhere();
      if (state.token) { applyTheme(); hooks.onResume?.(); }
    });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      reloadIfUpdated();
      lockIfLockedElsewhere();
      if (state.token) hooks.onResume?.();
      else autoPasskey();
    });
    window.addEventListener("online", () => {
      reloadIfUpdated();
      lockIfLockedElsewhere();
      const wasOpen = Boolean(state.token && !$("app").hidden);
      resume({ initial: false });
      if (wasOpen) hooks.onResume?.();
    });

    // iOS Safari ignores user-scalable=no, so block pinch zoom directly (double-tap zoom is disabled via touch-action: manipulation).
    for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (event) => event.preventDefault(), { passive: false });

    resume();
  }

  return { $, api, escapeHtml, reportCaught, friendlyError, isNetworkError, start, lock, openSheet, closeSheet, readGlance, readView, saveView, isOpen: () => Boolean(state.token) };
})();
