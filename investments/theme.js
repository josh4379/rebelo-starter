// Loaded in <head> without defer so the theme, and whether figures are hidden, are
// set before the first paint.
// The saved default from settings applies; without one, the system's theme does.
// Keep the key in step with investments.js and app/session.js.
// The public family tree loads this file only for the Offline pill at the end.
(() => {
  if (location.pathname.startsWith("/family-tree")) return;
  // Older iOS shells may open a saved section in a fresh web view.
  // sessionStorage survives navigation within the app but ends with that view.
  const native = window.rebeloNative?.isNative || window.Capacitor?.isNativePlatform?.();
  if (window.top === window && (native || navigator.standalone || matchMedia("(display-mode: standalone)").matches)) {
    const home = "/app/";
    const atHome = () => location.pathname === home && !location.hash && !location.search;
    try {
      const fresh = !sessionStorage.getItem("rebeloHubStarted");
      sessionStorage.setItem("rebeloHubStarted", "1");
      if (fresh && !atHome()) {
        location.replace(home);
        return;
      }
    } catch { /* Storage unavailable: keep normal navigation working. */ }

    let hiddenAt;
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      const expired = hiddenAt != null && Date.now() - hiddenAt >= 10 * 60 * 1000;
      hiddenAt = null;
      if (expired && !atHome()) location.replace(home);
    });
  }

  // Native iOS haptics when running inside the Capacitor app; harmless no-op in browsers.
  // The installed app drops Capacitor's scripts from later pages once a Face ID switch is
  // changed, so without them ask its native side directly, in Capacitor's message format.
  const nativeHaptics = () => {
    const plugin = window.Capacitor?.Plugins?.Haptics;
    if (plugin) return plugin;
    const bridge = window.webkit?.messageHandlers?.bridge;
    if (!window.rebeloNative?.isNative || !bridge) return null;
    // Native answers every call through this.
    window.Capacitor ||= { fromNative() {} };
    const send = (methodName) => (options = {}) => bridge.postMessage({ type: "message", callbackId: "-1", pluginId: "Haptics", methodName, options });
    return { impact: send("impact"), notification: send("notification"), selectionStart: send("selectionStart"), selectionChanged: send("selectionChanged"), selectionEnd: send("selectionEnd") };
  };
  const haptic = (kind = "light") => {
    const Haptics = nativeHaptics();
    if (!Haptics) return;
    try {
      if (kind === "selection") {
        // selectionChanged does nothing natively until selectionStart has made its generator.
        Haptics.selectionStart?.();
        Haptics.selectionChanged();
      } else if (kind === "success" || kind === "warning" || kind === "error") Haptics.notification({ type: kind.toUpperCase() });
      else Haptics.impact({ style: kind === "heavy" ? "HEAVY" : kind === "medium" ? "MEDIUM" : "LIGHT" });
    } catch {}
  };
  window.rebeloHaptic = haptic;
  document.addEventListener("click", (event) => {
    if (!nativeHaptics()) return;
    const target = event.target?.closest?.("button, a.hub-card, a.topbar-hub, a.nav-brand, a.modal-row, summary");
    if (!target || target.disabled || target.getAttribute("aria-disabled") === "true") return;
    if (target.matches('[role="switch"], .button.is-primary, #lock-state, .temp-step, #refresh-button, #sync-button, [data-offline-retry], [data-lock]')) {
      haptic("medium");
    } else if (target.matches('[role="tab"], .segmented button, .ranges button, .chips button, [data-theme-choice]')) {
      haptic("selection");
    } else {
      haptic("light");
    }
  }, true);

  // Focus rings are for the keyboard: on once Tab or an arrow key is used, off at the next press or tap.
  const root = document.documentElement;
  addEventListener("keydown", (event) => { if (/^(Tab|Arrow)/.test(event.key)) root.dataset.keys = ""; }, true);
  addEventListener("pointerdown", () => { delete root.dataset.keys; }, true);

  // Hide figures: Pages hear a change as a "rebelo-privacy" event; investments.css does the hiding.
  const PRIVACY = "rebeloPrivacyHide";
  const setPrivacy = (hidden) => {
    if (hidden) root.dataset.privacy = "hidden";
    else delete root.dataset.privacy;
    document.querySelectorAll("[data-privacy-toggle]").forEach((button) => button.setAttribute("aria-pressed", String(hidden)));
    document.dispatchEvent(new Event("rebelo-privacy"));
  };
  const readPrivacy = () => {
    try { setPrivacy(localStorage.getItem(PRIVACY) === "1"); } catch { /* Storage blocked: keep this page's own choice. */ }
  };
  readPrivacy();
  document.addEventListener("DOMContentLoaded", readPrivacy);
  // Changed in another tab, or on another page before coming back to this one.
  addEventListener("storage", (event) => { if (event.key === PRIVACY || event.key === null) readPrivacy(); });
  addEventListener("pageshow", (event) => { if (event.persisted) readPrivacy(); });
  document.addEventListener("click", (event) => {
    if (!event.target.closest?.("[data-privacy-toggle]")) return;
    const hidden = root.dataset.privacy !== "hidden";
    try { localStorage.setItem(PRIVACY, hidden ? "1" : ""); } catch { /* Storage blocked: lasts until the page closes. */ }
    setPrivacy(hidden);
  });

  // Native Face ID per-section setting (only shown inside the Capacitor iOS app).
  // Synced with RebeloViewController via window.rebeloNative + webkit messageHandler.
  function syncFaceIdUI() {
    const native = window.rebeloNative;
    document.querySelectorAll("[data-faceid-row]").forEach((row) => {
      const section = row.dataset.faceidRow;
      row.hidden = !native?.isNative;
      const btn = row.querySelector("[data-faceid-toggle]");
      if (btn && native?.faceId) {
        const on = Boolean(native.faceId[section]);
        btn.setAttribute("aria-checked", String(on));
      }
    });
  }
  window.rebeloSyncFaceIdUI = syncFaceIdUI;
  document.addEventListener("DOMContentLoaded", syncFaceIdUI);
  document.addEventListener("click", (event) => {
    const btn = event.target?.closest?.("[data-faceid-toggle]");
    if (!btn) return;
    const section = btn.dataset.faceidToggle;
    const next = btn.getAttribute("aria-checked") !== "true";
    btn.setAttribute("aria-checked", String(next));
    if (window.rebeloNative?.faceId) window.rebeloNative.faceId[section] = next;
    try {
      window.webkit?.messageHandlers?.rebeloNative?.postMessage({ type: "setFaceId", section, enabled: next });
    } catch {}
  });

  // Shared Appearance picker (works on every private page with [data-theme-choice]).
  const DEFAULT_THEME_KEY = "rebeloInvestmentsThemeDefault";
  function syncThemePicker() {
    let saved = "system";
    try {
      const t = localStorage.getItem(DEFAULT_THEME_KEY);
      if (t === "light" || t === "dark") saved = t;
    } catch {}
    document.querySelectorAll("[data-theme-choice]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === saved));
    });
  }
  document.addEventListener("DOMContentLoaded", syncThemePicker);
  document.addEventListener("click", (event) => {
    const button = event.target?.closest?.("[data-theme-choice]");
    if (!button) return;
    const choice = button.dataset.themeChoice;
    try {
      if (choice === "light" || choice === "dark") localStorage.setItem(DEFAULT_THEME_KEY, choice);
      else localStorage.removeItem(DEFAULT_THEME_KEY);
    } catch {}
    if (choice === "light" || choice === "dark") root.dataset.theme = choice;
    else delete root.dataset.theme;
    syncThemePicker();
  });

  // An unlocked device shows the page's frame on the first paint. The page's script
  // takes this off again once it has drawn, or when it shows the lock screen.
  try {
    if (JSON.parse(localStorage.getItem("rebeloInvestmentsReveal") || "null")?.token) root.dataset.unlocked = "1";
  } catch { /* Storage blocked or unreadable: the script decides. */ }

  try {
    // Left over from when tapping the crest switched the theme.
    localStorage.removeItem("rebeloInvestmentsTheme");
    const theme = localStorage.getItem("rebeloInvestmentsThemeDefault");
    if (theme !== "light" && theme !== "dark") return;
    document.documentElement.dataset.theme = theme;
    // One fixed status bar colour for the theme (see setStatusBar in investments.js).
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove());
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = theme === "dark" ? "#121212" : "#fafafa";
    document.head.append(meta);
  } catch {
    // Storage blocked: follow the system setting.
  }
})();

// The Offline pill, one for every page. It follows the browser's own offline and online
// events; a page adds what those miss with window.rebeloOffline:
//   setOffline(on, { onRetry })  a request got no answer (true), or got one again (false)
//   onRetry(action)              what Retry does; without one the pill only says "Offline"
// A page that signals true signals false once it hears back: "online" alone isn't an answer.
(() => {
  const root = document.documentElement;
  let unreached = false;
  let retry = null;
  let busy = false;
  let pill = null;
  let button = null;
  let hiding = 0;

  function build() {
    const dock = document.createElement("div");
    dock.className = "offline-dock";
    dock.setAttribute("role", "status");
    pill = document.createElement("div");
    pill.className = "offline-pill";
    pill.hidden = true;
    pill.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4l16 16M8.8 15.6a4.8 4.8 0 0 1 6.4 0M4.6 11.4a11 11 0 0 1 4.2-2.6M13.6 8.2a11 11 0 0 1 5.8 3.2M12 19.2h.01"/></svg><span>Offline</span><button type="button" data-offline-retry>Retry</button>';
    button = pill.querySelector("button");
    button.addEventListener("click", tryAgain);
    dock.append(pill);
    document.body.append(dock);
  }

  function update() {
    if (!document.body) return; // DOMContentLoaded does it
    const on = unreached || navigator.onLine === false;
    if (!on && !pill) return;
    if (!pill) build();
    button.hidden = !retry;
    root.toggleAttribute("data-offline", on);
    if (on === pill.classList.contains("is-on")) return;
    clearTimeout(hiding);
    if (on) {
      pill.hidden = false;
      void pill.offsetWidth; // start the entrance from below
    } else hiding = setTimeout(() => { pill.hidden = true; }, 300);
    pill.classList.toggle("is-on", on);
  }

  async function tryAgain() {
    if (busy || !retry) return;
    busy = true;
    button.setAttribute("aria-disabled", "true");
    pill.classList.add("is-busy");
    // Long enough to be seen when the answer is an instant "still offline".
    const seen = new Promise((resolve) => setTimeout(resolve, 600));
    try { await retry(); } catch (error) { window.rebeloReportError?.(error, "Retry"); }
    await seen;
    busy = false;
    button.removeAttribute("aria-disabled");
    pill.classList.remove("is-busy");
    update();
  }

  window.rebeloOffline = {
    setOffline(on, options = {}) {
      unreached = Boolean(on);
      if ("onRetry" in options) retry = options.onRetry;
      update();
    },
    onRetry(action) {
      retry = action;
      update();
    },
  };
  for (const type of ["offline", "online", "pageshow", "DOMContentLoaded"]) addEventListener(type, update);
})();

// Offline PWA shell: register once loaded, never on /dna.
if ("serviceWorker" in navigator && !location.pathname.startsWith("/dna")) {
  window.addEventListener("load", () => {
    try { navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {}); } catch {}
  }, { once: true });
}
