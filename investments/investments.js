(() => {
  "use strict";

  const API = "/api/investments";
  const LEDGER_PREVIEW = 8;
  const ACTIVITY_PAGE = 60;
  const LIVE_REFRESH_MS = 2 * 60 * 1000;
  // The reveal token is kept in localStorage so closing and reopening the page or home-screen
  // app does not ask again: it stays until the dashboard is locked from settings.
  const REVEAL_STORE = "rebeloInvestmentsReveal";
  // Appearance: the choice in settings is the saved default (light, dark, or none
  // to follow the system).
  const DEFAULT_THEME_STORE = "rebeloInvestmentsThemeDefault";
  // The Overview's figures as last shown, small enough to read and draw before the first
  // paint (see saveOverview). One of the SAVED_VIEWS in app/session.js: every lock clears it.
  const OVERVIEW_STORE = "rebeloFinancialsOverview";
  // Set once this device has used or added a passkey, so the lock screen can ask for it straight away.
  const PASSKEY_DEVICE_STORE = "rebeloInvestmentsPasskeyDevice";
  // Single-account view ("main").
  const ACCOUNT_LABELS = { main: "Account" };
  // Long-term holdings, unless the `long_term_tickers` setting lists others.
  const LONG_TERM_TICKERS = "TSLA";
  const screenAccount = () => "main";
  const THEME_COLORS = { light: "#fafafa", dark: "#121212" };
  const POSITION_LOGOS = { TSLA: "/investments/tsla-logo.png?v=1", SPCX: "/investments/spcx-logo.png?v=1", VUAG: "/investments/vuag-logo.svg?v=1" };
  const CASH_ICON = "£";
  const CRYPTO_NAMES = { BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana", USDC: "USD Coin", USDT: "Tether" };
  const CURRENCY_SYMBOLS = { USD: "$", GBP: "£", EUR: "€" };
  const SCREENS = { overview: "Financials", holdings: "Holdings", cash: "Cash", activity: "Activity" };
  const RANGE_LABELS = { "1M": "past month", "3M": "past 3 months", YTD: "this year", "1Y": "past year", "5Y": "past 5 years", ALL: "all time" };

  const state = {
    revealToken: "",
    screen: "overview",
    range: "ALL",
    benchView: "current",
    filter: "all",
    showAll: false,
    allMonths: false,
    activityFilter: "all",
    activityLimit: ACTIVITY_PAGE,
    sheetTicker: null,
    interestMonth: null,
    detailKey: null,
    openSwitches: new Set(),
    portfolio: null,
    market: null,

    live: {},
    history: null,
    historyLoading: false,
    overrides: new Map(),
    sync: {},
    syncTimers: {},
    liveTimer: 0,
    passkeys: 0,
    usePassword: false,
    lockForm: "",
    offline: false, // the last refresh never got an answer
    savedOnly: false, // showing the saved Overview, with no data behind it yet
    savingLink: false,
  };
  state.account = screenAccount(state.screen);

  // The screen and its tabs live in the URL hash (e.g. #activity?view=you&show=linked),
  // so a reload or a shared link opens the same place. Only values that differ
  // from the screen's defaults are written; moving to another screen still
  // starts on that screen's default view.
  const URL_VIEWS = { main: "main" };
  const URL_PARAMS = {
    range: { key: "range", screens: ["overview", "holdings"], fallback: "ALL", values: Object.keys(RANGE_LABELS) },
    benchView: { key: "bench", screens: ["overview"], fallback: "current", values: ["current", "all"] },
    filter: { key: "type", screens: ["holdings"], fallback: "all", values: ["all", "stocks", "crypto"] },
    activityFilter: { key: "show", screens: ["activity"], fallback: "all", values: ["all", "trades", "linked", "money", "income"] },
  };
  const DEFAULTS = { range: state.range, benchView: state.benchView, filter: state.filter, activityFilter: state.activityFilter };

  function readUrl() {
    const [name, query = ""] = location.hash.slice(1).split("?");
    const params = new URLSearchParams(query);
    state.screen = SCREENS[name] ? name : "overview";
    const view = Object.keys(URL_VIEWS).find((id) => URL_VIEWS[id] === params.get("view"));
    const disallowed = (state.screen === "holdings" && view === "all") || (state.screen !== "holdings" && view === "longterm");
    state.account = (view && !disallowed) ? view : screenAccount(state.screen);
    for (const [field, { key, values }] of Object.entries(URL_PARAMS)) {
      const value = params.get(key);
      const match = value && values.find((item) => item.toLowerCase() === value.toLowerCase());
      state[field] = match || DEFAULTS[field];
    }
  }

  function urlHash() {
    const params = new URLSearchParams();
    if (state.account !== screenAccount(state.screen)) params.set("view", URL_VIEWS[state.account] || state.account);
    for (const [field, { key, screens, fallback }] of Object.entries(URL_PARAMS)) {
      if (screens.includes(state.screen) && state[field] !== fallback) params.set(key, state[field].toLowerCase());
    }
    const query = params.toString();
    if (state.screen === "overview" && !query) return "";
    return `#${state.screen}${query ? `?${query}` : ""}`;
  }

  function writeUrl() {
    const hash = urlHash();
    if (hash !== location.hash) history.replaceState(null, "", `${location.pathname}${location.search}${hash}`);
  }

  readUrl();
  const passkeySupported = Boolean(window.PublicKeyCredential && navigator.credentials?.create);
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

  const $ = (id) => document.getElementById(id);
  const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
  const quantity = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 2 });
  const priceFormat = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat("en-GB", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const monthYear = new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" });
  const monthShort = new Intl.DateTimeFormat("en-GB", { month: "narrow", timeZone: "UTC" });
  const monthLong = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const timeOnly = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
  const dayTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const dayFormat = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });
  const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const pennies = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const dailyMoney = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: 3, maximumFractionDigits: 3 });
  const rateFormat = new Intl.NumberFormat("en-GB", { style: "percent", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const compactMoney = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", notation: "compact", maximumFractionDigits: 1 });

  const sign = (value) => value > 0.004 ? "+" : value < -0.004 ? "−" : "";
  const signedMoney = (value) => Number.isFinite(value) ? `${sign(value)}${money.format(Math.abs(value))}` : "—";
  const signedPennies = (value) => Number.isFinite(value) ? `${sign(value)}${pennies.format(Math.abs(value))}` : "—";
  const signedPercent = (value) => Number.isFinite(value) ? `${sign(value)}${percent.format(Math.abs(value))}` : "—";
  const tone = (value) => !Number.isFinite(value) ? "" : value > 0.004 ? "positive" : value < -0.004 ? "negative" : "";
  const escapeHtml = (value) => String(value ?? "").replace(/[&<>'"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" })[character]);
  const when = (time) => {
    const date = new Date(time);
    return date.toDateString() === new Date().toDateString() ? `today ${timeOnly.format(date)}` : dayTime.format(date);
  };
  const isoDay = (time) => new Date(time).toISOString().slice(0, 10);
  const addMonths = (date, months) => {
    const d = new Date(`${date}T12:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + months);
    return isoDay(d);
  };

  function setTone(element, value) {
    element.classList.remove("positive", "negative");
    const className = tone(value);
    if (className) element.classList.add(className);
  }

  function localPrice(value, currency) {
    if (!Number.isFinite(value)) return "—";
    if (currency === "GBX") return `${priceFormat.format(value)}p`;
    return `${CURRENCY_SYMBOLS[currency] || ""}${priceFormat.format(value)}`;
  }

  // Hide figures -----------------------------------------------------------------

  // Every amount and share count on the page is wrapped in <money-mask>, which
  // investments.css blurs while figures are hidden. It is done as text is added,
  // before it is painted, so no figure can be missed by whatever draws it. Own
  // element names, so no style for a span or strong picks them up.
  const FIGURES = /[+−-]?[£$€]\d[\d,]*(?:\.\d+)?(?:bn|tn|[kmbKMBT](?![a-z]))?|\d[\d,]*(?:\.\d+)?p\b|\d[\d,]*(?:\.\d+)?(?= shares?\b| × | at [£$€\d—]| vs \d)|(?<= vs )\d[\d,]*(?:\.\d+)?/g;
  function maskText(node) {
    const text = node.data;
    if (!/\d/.test(text) || !node.parentElement || node.parentElement.closest("money-mask, svg, script, style, textarea")) return;
    const found = [...text.matchAll(FIGURES)];
    if (!found.length) return;
    const mask = (value) => {
      const element = document.createElement("money-mask");
      element.textContent = value;
      return element;
    };
    if (found[0][0] === text) return node.replaceWith(mask(text));
    // One wrapper round the lot, so text in a flex row stays one item.
    const line = document.createElement("money-text");
    let at = 0;
    for (const { 0: value, index } of found) {
      line.append(text.slice(at, index), mask(value));
      at = index + value.length;
    }
    line.append(text.slice(at));
    node.replaceWith(line);
  }
  function maskIn(node) {
    if (node.nodeType === Node.TEXT_NODE) return maskText(node);
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const texts = [];
    while (walker.nextNode()) texts.push(walker.currentNode);
    texts.forEach(maskText);
  }
  new MutationObserver((changes) => changes.forEach((change) => {
    if (change.type === "characterData") maskText(change.target);
    else change.addedNodes.forEach(maskIn);
  })).observe(document.body, { subtree: true, childList: true, characterData: true });

  // £48,210 with the pence set smaller.
  function moneyHtml(value) {
    if (!Number.isFinite(value)) return "—";
    const text = pennies.format(value);
    const dot = text.lastIndexOf(".");
    return `<money-mask>${escapeHtml(text.slice(0, dot))}<span class="minor">${escapeHtml(text.slice(dot))}</span></money-mask>`;
  }

  // Counts a big figure up or down to its new value.
  function setMoney(element, value) {
    // Already counting up to this figure: a redraw meanwhile leaves it to finish.
    if (element.animation && element.dataset.value === String(value)) return;
    const from = element.dataset.value === undefined ? null : Number(element.dataset.value);
    element.dataset.value = Number.isFinite(value) ? String(value) : "";
    cancelAnimationFrame(element.animation || 0);
    element.animation = 0;
    if (!Number.isFinite(value) || !Number.isFinite(from) || from === value || reducedMotion.matches) {
      element.innerHTML = moneyHtml(value);
      return;
    }
    const start = performance.now();
    const step = (now) => {
      const progress = Math.min(1, (now - start) / 650);
      const eased = 1 - Math.pow(1 - progress, 3);
      element.innerHTML = moneyHtml(from + (value - from) * eased);
      element.animation = progress < 1 ? requestAnimationFrame(step) : 0;
    };
    element.animation = requestAnimationFrame(step);
  }

  // A request that gives up after `ms`, so a dropped connection never leaves the page
  // waiting. `read` takes the answer's body, which can stall as well.
  async function timedFetch(url, options, ms, read = (response) => response) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await read(await fetch(url, { ...options, credentials: "same-origin", signal: controller.signal }));
    } finally {
      clearTimeout(timer);
    }
  }
  // An unreadable body is an empty answer, but one cut off part-way is a lost connection.
  const readJson = (response) => response.json().catch((error) => {
    if (error?.name === "SyntaxError") return {};
    throw error;
  });

  // Errors from the site carry a status; without one, a failed fetch never got an answer.
  const isNetworkError = (error) => Boolean(error) && !error.status && (["AbortError", "TimeoutError", "NetworkError"].includes(error.name) || (error.name === "TypeError" && /fetch|load failed|network|connection/i.test(error.message || "")));
  const isUnreachable = (error) => isNetworkError(error) || error?.status >= 500;
  const friendlyError = (error, fallback) => (isNetworkError(error) ? "Connection lost. Try again." : error?.message || fallback);

  async function api(path = "", { timeoutMs = 15000, ...options } = {}) {
    const headers = new Headers(options.headers || {});
    if (state.revealToken) headers.set("X-Investments-Reveal", state.revealToken);
    if (options.body) headers.set("Content-Type", "application/json");
    const [response, payload] = await timedFetch(`${API}${path}`, { ...options, headers }, timeoutMs, async (answer) => [answer, await readJson(answer)]);
    if (!response.ok) {
      const error = new Error(payload.error || "Request failed.");
      error.status = response.status;
      throw error;
    }
    return payload;
  }

  // Passkeys -----------------------------------------------------------------

  const fromBase64Url = (value) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
  const toBase64Url = (buffer) => {
    let binary = "";
    for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte);
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const credentialList = (items = []) => items.map((item) => ({ ...item, id: fromBase64Url(item.id) }));

  function passkeyErrorText(error) {
    if (error?.name === "NotAllowedError") return "Passkey was cancelled or timed out.";
    if (error?.name === "InvalidStateError") return "This device already has a passkey for the dashboard.";
    return friendlyError(error, "Passkey failed.");
  }

  async function addPasskey() {
    const message = $("passkey-message");
    message.textContent = "";
    $("passkey-add").disabled = true;
    try {
      const options = await api("/passkey/register-options", { method: "POST" });
      const credential = await navigator.credentials.create({
        publicKey: {
          ...options,
          challenge: fromBase64Url(options.challenge),
          user: { ...options.user, id: fromBase64Url(options.user.id) },
          excludeCredentials: credentialList(options.excludeCredentials),
        },
      });
      const response = credential.response;
      const result = await api("/passkey/register", {
        method: "POST",
        body: JSON.stringify({
          id: toBase64Url(credential.rawId),
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(response.getAuthenticatorData()),
          publicKey: toBase64Url(response.getPublicKey()),
          publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
          transports: response.getTransports?.() || [],
        }),
      });
      state.passkeys = result.passkeys;
      rememberPasskeyDevice();
      message.textContent = "Passkey added. Next time, unlock with Face ID or Touch ID.";
    } catch (error) {
      message.textContent = passkeyErrorText(error);
    }
    $("passkey-add").disabled = false;
    renderPasskeys();
  }

  async function removePasskeys() {
    try {
      state.passkeys = (await api("/passkey", { method: "DELETE" })).passkeys;
      $("passkey-message").textContent = "Passkeys removed. Unlock with your password from now on.";
    } catch (error) {
      $("passkey-message").textContent = friendlyError(error, "Those passkeys couldn’t be removed.");
    }
    renderPasskeys();
  }

  // `auto` is the attempt made on page load. Safari may refuse Face ID without a tap,
  // so an automatic attempt fails silently and leaves the unlock button in place.
  async function unlockWithPasskey(auto = false) {
    $("passkey-error").textContent = "";
    $("passkey-button").disabled = true;
    try {
      const options = await api("/passkey/login-options", { method: "POST" });
      const credential = await navigator.credentials.get({
        publicKey: { ...options, challenge: fromBase64Url(options.challenge), allowCredentials: credentialList(options.allowCredentials) },
      });
      const response = credential.response;
      const result = await api("/passkey/login", {
        method: "POST",
        body: JSON.stringify({
          id: toBase64Url(credential.rawId),
          clientDataJSON: toBase64Url(response.clientDataJSON),
          authenticatorData: toBase64Url(response.authenticatorData),
          signature: toBase64Url(response.signature),
        }),
      });
      rememberPasskeyDevice();
      await finishReveal(result.token);
    } catch (error) {
      if (error.status === 401) showLock("access");
      else if (error.status === 429) $("passkey-error").textContent = error.message;
      else if (!auto || error.status || isNetworkError(error)) $("passkey-error").textContent = passkeyErrorText(error);
    }
    $("passkey-button").disabled = false;
  }

  function rememberPasskeyDevice() {
    try {
      localStorage.setItem(PASSKEY_DEVICE_STORE, "1");
    } catch {
      // Storage blocked: the lock screen just waits for a tap.
    }
  }

  function renderPasskeys() {
    $("passkey-row").hidden = !passkeySupported;
    $("passkey-status").textContent = state.passkeys
      ? `${state.passkeys} added`
      : "None added";
    $("passkey-remove").hidden = !state.passkeys;
    $("passkey-add").textContent = state.passkeys ? "Add" : "Add passkey";
  }

  // Reveal persistence -------------------------------------------------------

  function storeReveal() {
    try {
      localStorage.setItem(REVEAL_STORE, JSON.stringify({ token: state.revealToken, at: Date.now() }));
    } catch {
      // Private mode or blocked storage: the page simply asks again after a refresh.
    }
  }

  function storedReveal() {
    try {
      const saved = JSON.parse(localStorage.getItem(REVEAL_STORE) || "null");
      if (saved?.token) return saved.token;
    } catch {
      // Ignore unreadable storage.
    }
    clearReveal();
    return "";
  }

  function clearReveal() {
    try {
      localStorage.removeItem(REVEAL_STORE);
    } catch {
      // Nothing stored.
    }
  }

  // Theme --------------------------------------------------------------------


  // iOS colours the home-screen app's status bar from theme-color, but often
  // ignores a changed value, so swap in fresh tags: one fixed colour for a
  // chosen theme, or a light/dark pair that follows the system.
  function setStatusBar(theme) {
    document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.remove());
    const tags = theme ? [[THEME_COLORS[theme], ""]] : [[THEME_COLORS.light, "(prefers-color-scheme: light)"], [THEME_COLORS.dark, "(prefers-color-scheme: dark)"]];
    for (const [color, media] of tags) {
      const meta = document.createElement("meta");
      meta.name = "theme-color";
      meta.content = color;
      if (media) meta.media = media;
      document.head.append(meta);
    }
  }

  const readTheme = (key) => {
    try {
      const theme = localStorage.getItem(key);
      return theme === "light" || theme === "dark" ? theme : null;
    } catch {
      return null;
    }
  };
  const writeTheme = (key, theme) => {
    try {
      if (theme) localStorage.setItem(key, theme);
      else localStorage.removeItem(key);
    } catch {
      // Storage blocked: the choice still applies until the page reloads.
    }
  };
  const defaultTheme = () => readTheme(DEFAULT_THEME_STORE);

  // Applies the saved default, or follows the system.
  function applyTheme() {
    const theme = defaultTheme();
    if (theme) document.documentElement.dataset.theme = theme;
    else delete document.documentElement.dataset.theme;
    setStatusBar(theme);
    document.querySelectorAll("[data-theme-choice]").forEach((button) => {
      button.setAttribute("aria-pressed", String(button.dataset.themeChoice === (defaultTheme() || "system")));
    });
    // Chart colours come from CSS, but redraw so nothing is left half-styled.
    if (state.portfolio) requestAnimationFrame(render);
  }

  // The saved default from settings.
  function setDefaultTheme(theme) {
    writeTheme(DEFAULT_THEME_STORE, theme);
    applyTheme();
  }

  // Accounts ---------------------------------------------------------------

  const configuredAccounts = () => (state.portfolio?.accounts || [{ id: "main", configured: true }]).filter((item) => item.configured).map((item) => item.id);

  function accountLabel(id) {
    return state.portfolio?.settings?.[`account_label_${id}`] || ACCOUNT_LABELS[id] || id;
  }

  // Single-user starter: only the primary account is shown.
  const hasSpouse = () => false;

  const view = () => "main";
  const inView = (id, which = view()) => which === "all" || which === "longterm" || which === id;
  const bothAccounts = () => view() === "all" || view() === "longterm";
  const longTermTickers = () => new Set(String(state.portfolio?.settings?.long_term_tickers || LONG_TERM_TICKERS).toUpperCase().split(",").map((t) => t.trim()).filter(Boolean));

  // The long-term view holds only the long-term shares. Each trade is paired with
  // money paid in (a buy) or taken out (a sale), so the view has no cash of its
  // own and "paid in" is the money put into those shares. The paired rows are
  // marked synthetic and left out of Activity.
  function longTermTransactions(transactions) {
    const keep = longTermTickers();
    return transactions.filter((row) => keep.has(String(row.ticker || "").toUpperCase())).flatMap((row) => {
      const kind = String(row.action || "").trim().toLowerCase();
      const total = Number(row.total) || 0;
      const money = (action, amount) => ({ id: `lt:${row.id}`, account: row.account, time_utc: row.time_utc, action, total: amount, synthetic: true });
      if (/\bbuy$/.test(kind)) return [money("Deposit", total), row];
      if (/\bsell$/.test(kind) || kind.startsWith("dividend")) return [row, money("Withdrawal", -total)];
      return [row];
    });
  }

  function pieTickers() {
    return {};
  }

  // Live Trading 212 data for the view, adding the accounts together for "Both".
  function liveFor(which = view()) {
    const expected = configuredAccounts().filter((id) => inView(id, which));
    let parts = Object.entries(state.live).filter(([id, live]) => inView(id, which) && live?.positions).map(([, live]) => live);
    if (!parts.length) return null;
    if (which === "longterm") {
      const keep = longTermTickers();
      // No live cash: the long-term view has none.
      parts = parts.map((live) => ({ ...live, positions: live.positions.filter((item) => keep.has(item.ticker)), summary: null }));
    }
    if (parts.length === 1 && expected.length === 1) return parts[0];
    const positions = new Map();
    for (const item of parts.flatMap((live) => live.positions)) {
      const known = positions.get(item.ticker);
      if (!known) { positions.set(item.ticker, { ...item }); continue; }
      known.quantity += item.quantity;
      known.valueGbp = known.valueGbp == null || item.valueGbp == null ? null : known.valueGbp + item.valueGbp;
      known.costGbp = known.costGbp == null || item.costGbp == null ? null : known.costGbp + item.costGbp;
    }
    const summaries = parts.map((live) => live.summary).filter(Boolean);
    return {
      configured: true,
      fetchedAt: parts.map((live) => live.fetchedAt).sort()[0],
      positions: [...positions.values()],
      // Live cash only when every account in the view reported it; otherwise the history's cash is used.
      summary: summaries.length === expected.length ? { currency: "GBP", cash: summaries.reduce((sum, item) => sum + (item.cash || 0), 0) } : null,
    };
  }

  // One draw needs the same models several times over (the view's, and each account's own),
  // so they are kept until the data, the account or the minute changes. What-if prices
  // aren't kept.
  const models = new Map();
  let modelInputs = [];
  function buildModel(which = view(), overrides = state.overrides, { longTermOnly = false } = {}) {
    const key = `${which}${longTermOnly && which !== "longterm" ? ":longterm" : ""}`;
    const build = () => Object.assign(newModel(which, overrides, longTermOnly), { viewKey: key });
    if (overrides.size) return build();
    const inputs = [state.portfolio, state.live, state.market, Math.floor(Date.now() / 60000)];
    if (inputs.some((input, index) => input !== modelInputs[index])) models.clear();
    modelInputs = inputs;
    if (!models.has(key)) models.set(key, build());
    return models.get(key);
  }

  function newModel(which, overrides, longTermOnly) {
    const portfolio = state.portfolio || {};
    const live = liveFor(which);
    const filtered = (portfolio.transactions || []).filter((row) => inView(row.account || "main", which));
    const useLongTerm = which === "longterm" || longTermOnly;
    return window.RebeloPortfolio.build({
      transactions: useLongTerm ? longTermTransactions(filtered) : filtered,
      imports: (portfolio.imports || []).filter((row) => inView(row.account || "main", which)),
      settings: portfolio.settings || {},
      crypto: which === "spouse" || useLongTerm ? {} : portfolio.crypto || {},
      market: state.market,
      live,
      overrides,
      pieTickers: pieTickers(),
    });
  }

  function liveCash(model, which = view()) {
    const live = liveFor(which);
    return Number.isFinite(live?.summary?.cash) ? live.summary.cash : model.cash;
  }

  const accountLabels = () => null;

  function renderAccounts() {
    const switcher = $("account-switch");
    if (switcher) switcher.hidden = true;
    $("screen-title").hidden = false;
  }

  // Each view's daily value, rebuilt only when the transactions or price history change.
  const valueHistories = new Map();
  let valueHistoryStamp = "";
  function accountHistory(model) {
    if (!state.history) return null;
    const stamp = `${state.portfolio.transactions.length}:${state.history.generatedAt}`;
    if (valueHistoryStamp !== stamp) valueHistories.clear();
    valueHistoryStamp = stamp;
    if (!valueHistories.has(model.viewKey)) valueHistories.set(model.viewKey, window.RebeloPortfolio.valueHistory(model.rows, state.history));
    const base = valueHistories.get(model.viewKey);
    // Today's point is replaced with the live value when drawn.
    return base.dates.length ? base : null;
  }

  // Change on the day for a holding, from the last close before today.
  function dayChange(p) {
    const symbol = state.market?.symbols?.[p.ticker];
    const series = (state.market?.series || []).find((item) => item.symbol === symbol);
    if (p.priceSource === "simulated" || !series?.points?.length || !Number.isFinite(p.price) || !Number.isFinite(p.marketValue) || !p.price) return null;
    const today = isoDay(Date.now());
    const before = series.points.filter((point) => point.date < today);
    const previous = p.priceSource === "market" ? series.points.at(-2) : before.at(-1);
    if (!previous || !Number.isFinite(previous.price)) return null;
    const ratio = previous.price / p.price;
    if (ratio < 0.5 || ratio > 2) return null;
    return { value: p.marketValue * (1 - ratio), pct: 1 / ratio - 1 };
  }

  function logoHtml(p) {
    const logo = POSITION_LOGOS[p.ticker];
    return logo
      ? `<img class="logo" src="${logo}" alt="" decoding="sync">`
      : `<span class="logo" aria-hidden="true">${escapeHtml(p.ticker.slice(0, 4))}</span>`;
  }

  // Charts -----------------------------------------------------------------

  // Keep receiving a finger's moves after it slides off the element.
  function capture(element, event) {
    try {
      element.setPointerCapture(event.pointerId);
    } catch {
      // The pointer has already gone; nothing to capture.
    }
  }

  // Draws a line chart into `element`. `paid` is an optional dashed line.
  // `onScrub(index | null)` is called as a finger or pointer moves along it.
  function drawChart(element, { dates, values, paid = null }, { onScrub = null, axis = (value) => compactMoney.format(value), valueLabel = null } = {}) {
    element.classList.remove("is-loading");
    const width = element.clientWidth;
    const height = element.clientHeight;
    if (!width || !height || values.length < 2) {
      element.replaceChildren();
      return;
    }
    // Keep about one point per 2px.
    const step = Math.max(1, Math.ceil(values.length / Math.max(60, width / 2)));
    const indexes = [];
    for (let i = 0; i < values.length; i += step) indexes.push(i);
    if (indexes.at(-1) !== values.length - 1) indexes.push(values.length - 1);
    const all = [...indexes.map((i) => values[i]), ...(paid ? indexes.map((i) => paid[i]) : [])].filter(Number.isFinite);
    let min = Math.min(...all);
    let max = Math.max(...all);
    if (max - min < 1) { max += 1; min -= 1; }
    const pad = (max - min) * 0.08;
    min -= pad;
    max += pad;
    const top = 14;
    const bottom = 6;
    const x = (i) => (i / (values.length - 1)) * width;
    const y = (v) => top + (1 - (v - min) / (max - min)) * (height - top - bottom);
    const path = (series) => indexes.map((i, n) => `${n ? "L" : "M"}${x(i).toFixed(1)} ${y(series[i]).toFixed(1)}`).join("");
    const line = path(values);
    const last = values.length - 1;
    const gradient = `fade-${element.id || "sheet"}`;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    // A redraw carries on the line's shine from where it was, rather than from the start.
    const shine = element.querySelector("svg")?.getCurrentTime() || 0;
    element.innerHTML = `
      <svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
        <line class="grid" x1="0" x2="${width}" y1="${y(max - pad).toFixed(1)}" y2="${y(max - pad).toFixed(1)}"/>
        <line class="grid" x1="0" x2="${width}" y1="${y(min + pad).toFixed(1)}" y2="${y(min + pad).toFixed(1)}"/>
        <defs><linearGradient id="${gradient}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="stop-top"/><stop offset="1" class="stop-bottom"/></linearGradient>
          <linearGradient id="${gradient}-foil" gradientUnits="userSpaceOnUse" x1="${-width}" x2="${width}" y1="0" y2="0">
            <stop offset="0" class="foil-1"/><stop offset=".22" class="foil-2"/><stop offset=".42" class="foil-3"/><stop offset=".5" class="foil-4"/><stop offset=".58" class="foil-3"/><stop offset=".8" class="foil-5"/><stop offset="1" class="foil-2"/>
            ${reduceMotion ? "" : `<animate attributeName="x1" values="${-width};0;${-width}" dur="10s" repeatCount="indefinite"/><animate attributeName="x2" values="${width};${2 * width};${width}" dur="10s" repeatCount="indefinite"/>`}
          </linearGradient></defs>
        <path class="area" fill="url(#${gradient})" d="${line}L${width} ${height}L0 ${height}Z"/>
        ${paid ? `<path class="paid" d="${path(paid)}"/>` : ""}
        <path class="line" d="${line}"/>
        <line class="cursor" x1="0" x2="0" y1="0" y2="${height}" visibility="hidden"/>
        <circle class="dot" r="4" cx="${x(last).toFixed(1)}" cy="${y(values[last]).toFixed(1)}"/>
      </svg>
      <span class="chart-axis"></span>
      <span class="chart-axis"></span>
      <span class="chart-label" hidden></span>`;
    if (shine) element.querySelector("svg").setCurrentTime(shine);
    element.style.setProperty("--foil-line", `url(#${gradient}-foil)`);
    const [highLabel, lowLabel] = element.querySelectorAll(".chart-axis");
    highLabel.style.top = `${Math.max(0, y(max - pad) - 16)}px`;
    highLabel.textContent = axis(max - pad);
    lowLabel.style.top = `${y(min + pad) + 2}px`;
    lowLabel.textContent = axis(min + pad);
    if (!onScrub) return;
    const cursor = element.querySelector(".cursor");
    const dot = element.querySelector(".dot");
    const label = element.querySelector(".chart-label");
    // Scrubbing: a finger or mouse anywhere on the chart shows that day. On touch
    // it starts the moment the finger lands; a vertical swipe still scrolls the
    // page (touch-action: pan-y), which cancels the scrub. Moves are drawn once
    // per frame, and only when the day under the finger changes.
    let active = null;
    let shown = -1;
    let frame = 0;
    let pendingX = 0;
    const show = () => {
      frame = 0;
      const box = element.getBoundingClientRect();
      const i = Math.max(0, Math.min(last, Math.round(((pendingX - box.left) / box.width) * last)));
      if (i === shown) return;
      shown = i;
      const px = x(i).toFixed(1);
      cursor.setAttribute("x1", px);
      cursor.setAttribute("x2", px);
      cursor.setAttribute("visibility", "visible");
      dot.setAttribute("cx", px);
      dot.setAttribute("cy", y(values[i]).toFixed(1));
      label.hidden = false;
      const day = dayMonth.format(new Date(`${dates[i]}T12:00:00Z`)) + (dates[i].slice(0, 4) === dates[last].slice(0, 4) ? "" : ` ${dates[i].slice(0, 4)}`);
      label.textContent = valueLabel ? `${valueLabel(values[i])} · ${day}` : day;
      label.style.left = `${Math.min(Math.max(0, x(i) - label.offsetWidth / 2), width - label.offsetWidth)}px`;
      onScrub(i);
    };
    const move = (event) => {
      pendingX = event.clientX;
      if (!frame) frame = requestAnimationFrame(show);
    };
    const end = (event) => {
      if (active == null || (event && event.pointerId !== active)) return;
      active = null;
      shown = -1;
      cancelAnimationFrame(frame);
      frame = 0;
      element.classList.remove("is-scrubbing");
      cursor.setAttribute("visibility", "hidden");
      dot.setAttribute("cx", x(last).toFixed(1));
      dot.setAttribute("cy", y(values[last]).toFixed(1));
      label.hidden = true;
      onScrub(null);
    };
    element.onpointerdown = (event) => {
      if (event.pointerType === "mouse" && event.button !== 0) return;
      active = event.pointerId;
      element.classList.add("is-scrubbing");
      if (event.pointerType !== "mouse") capture(element, event);
      move(event);
    };
    element.onpointermove = (event) => {
      if (event.pointerType === "mouse" && active == null) {
        // Plain hover with a mouse or trackpad.
        active = event.pointerId;
        element.classList.add("is-scrubbing");
      }
      if (event.pointerId === active) move(event);
    };
    element.onpointerup = (event) => { if (event.pointerType !== "mouse") end(event); };
    element.onpointercancel = end;
    element.onpointerleave = (event) => { if (event.pointerType === "mouse") end(event); };
    // Stop iOS from treating a held finger as a text selection or link preview.
    element.oncontextmenu = (event) => event.preventDefault();
  }

  function rangeStart(dates, range) {
    const end = dates.at(-1);
    if (range === "1M") return addMonths(end, -1);
    if (range === "3M") return addMonths(end, -3);
    if (range === "YTD") return `${end.slice(0, 4)}-01-01`;
    if (range === "1Y") return addMonths(end, -12);
    if (range === "5Y") return addMonths(end, -60);
    return dates[0];
  }

  // Rendering --------------------------------------------------------------

  function render() {
    writeUrl();
    document.querySelectorAll("[data-filter]").forEach((item) => item.setAttribute("aria-pressed", String(item.dataset.filter === state.filter)));
    document.querySelectorAll("[data-range]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.range === state.range)));
    if (!state.portfolio) return;
    const model = buildModel(view(), state.overrides, { longTermOnly: state.screen === "holdings" });
    document.body.dataset.screen = state.screen;
    renderAccounts();
    // Only the screen being looked at: moving to another one draws that.
    ({ overview: renderOverview, holdings: renderHoldings, cash: renderCash, activity: renderActivity })[state.screen](model);
    renderLiveStatus(liveStatus(model));
    renderHealth();
    renderSheet(model);
    renderAnnual(model);
    renderInterestMonth(model);
    renderPots();
    renderDetail(model);
  }

  function showScreen(screen) {
    if (!SCREENS[screen]) return;
    const changed = state.screen !== screen;
    state.screen = screen;
    if (changed) {
      state.account = screenAccount(screen);
      $("app").classList.add("has-moved");
    }
    paintScreen();
    if (changed) window.scrollTo({ top: 0 });
    // Moving between screens fetches fresh Trading 212 prices and cash if the last
    // copy is over 30 seconds old (the server caches /live for 30s anyway).
    if (changed && !state.refreshing && Date.now() - (state.liveLoadedAt || 0) > 30 * 1000) refreshLive();
  }

  function paintScreen() {
    const screen = state.screen;
    document.querySelectorAll(".screen").forEach((section) => { section.hidden = section.dataset.screen !== screen; });
    document.querySelectorAll(".nav-items [data-go]").forEach((button) => button.setAttribute("aria-selected", String(button.dataset.go === screen)));
    $("screen-title").textContent = SCREENS[screen];
    render();
  }

  // A value chart with ranges and scrubbing, used by Overview (shares and cash
  // against money paid in) and Holdings (shares against money put into them).
  // While a finger is on the chart, the big figure and change line follow it.
  function renderValueChart({ screen, chartEl, valueEl, changeEl, series, current, flowLabel, fallback }) {
    if (series) {
      const values = [...series.values];
      values[values.length - 1] = current;
      const from = rangeStart(series.dates, state.range);
      const result = window.RebeloPortfolio.periodReturn({ dates: series.dates, values, paidIn: series.flows }, from);
      const sliced = { dates: series.dates.slice(result.start), values: values.slice(result.start), paid: series.flows.slice(result.start) };
      const summary = `${signedMoney(result.gain)}${Number.isFinite(result.pct) ? ` (${signedPercent(result.pct)})` : ""}`;
      const showSummary = () => {
        changeEl.innerHTML = `${escapeHtml(summary)} <span class="quiet">${escapeHtml(RANGE_LABELS[state.range])}</span>`;
        setTone(changeEl, result.gain);
      };
      if (state.screen === screen && !chartEl.dataset.scrubbing) {
        drawChart(chartEl, sliced, {
          onScrub: (i) => {
            if (i == null) {
              delete chartEl.dataset.scrubbing;
              valueEl.innerHTML = moneyHtml(Number(valueEl.dataset.value));
              showSummary();
              return;
            }
            chartEl.dataset.scrubbing = "1";
            valueEl.innerHTML = moneyHtml(sliced.values[i]);
            const gain = sliced.values[i] - sliced.values[0] - (sliced.paid[i] - sliced.paid[0]);
            changeEl.innerHTML = `${escapeHtml(signedMoney(gain))} <span class="quiet">since ${escapeHtml(dayMonth.format(new Date(`${sliced.dates[0]}T12:00:00Z`)))} · ${escapeHtml(flowLabel)} ${escapeHtml(money.format(sliced.paid[i]))}</span>`;
            setTone(changeEl, gain);
          },
        });
      }
      if (!chartEl.dataset.scrubbing) showSummary();
    } else {
      chartEl.classList.toggle("is-loading", state.historyLoading);
      if (!state.historyLoading) chartEl.replaceChildren();
      fallback();
    }
    if (!chartEl.dataset.scrubbing) setMoney(valueEl, current);
  }

  // What the Overview needs besides the model. Both are saved for the next opening
  // (saveOverview), so anything else drawn here has to be saved there too.
  // On Both, the savings pot typed in on the Cash screen counts as well. It's added
  // to every point of the chart, so it shows as money held, not as a gain.
  const overviewParts = (model, which = view()) => ({
    history: accountHistory(model),
    cash: liveCash(model, which),
    savings: savingsPot(),
    showCash: which !== "longterm",
  });

  function renderOverview(model, { history, cash, savings, showCash } = overviewParts(model)) {
    const extra = savings?.balance || 0;
    renderValueChart({
      screen: "overview",
      chartEl: $("perf-chart"),
      valueEl: $("overview-value"),
      changeEl: $("overview-change"),
      series: history && { dates: history.dates, values: extra ? history.values.map((value) => value + extra) : history.values, flows: history.paidIn, estimated: history.estimated },
      current: model.holdingsValue + cash + extra,
      flowLabel: "paid in",
      fallback: () => {
        const view = model.views.current;
        $("overview-change").innerHTML = `${escapeHtml(signedMoney(view.gain))} (${escapeHtml(signedPercent(view.returnPct))}) <span class="quiet">unrealised</span>`;
        setTone($("overview-change"), view.gain);
      },
    });

    const all = model.views.all;
    $("stat-made").textContent = signedMoney(all.gain);
    setTone($("stat-made"), all.gain);
    $("stat-annual").textContent = signedPercent(all.annualised);
    $("stat-paid").textContent = money.format(model.netDeposits);

    const open = [...model.open].sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0));
    const rate = model.cashDetail.currentRate;
    const cashDaily = (Number.isFinite(rate) ? cash * model.cashDetail.dailyRate : 0) + (savings?.daily || 0);
    const cashRate = !savings && Number.isFinite(rate) ? `${rateFormat.format(rate)} AER` : "";
    $("overview-holdings").replaceChildren(
      ...open.map((p) => holdingRow(p, model)),
      ...(!showCash ? [] : [rowButton(`
        <span class="logo is-cash" aria-hidden="true">${CASH_ICON}</span>
        <div class="row-name"><strong>Cash</strong>${cashRate ? `<span>${escapeHtml(cashRate)}</span>` : ""}</div>
        <div class="row-value"><strong>${escapeHtml(money.format(cash + extra))}</strong><span>${cashDaily > 0 ? `+${escapeHtml(dailyMoney.format(cashDaily))} a day` : ""}</span></div>`,
      () => showScreen("cash"))]),
    );

    renderBenchmark(model);
    renderBreakdown(model);
  }

  function rowButton(html, onClick) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "row";
    row.innerHTML = html;
    row.addEventListener("click", onClick);
    return row;
  }

  function holdingRow(p, model, detail = "shares") {
    const day = dayChange(p);
    const share = model.holdingsValue ? (p.marketValue || 0) / model.holdingsValue : 0;
    const sub = detail === "shares"
      ? `${quantity.format(p.shares)} shares`
      : `${quantity.format(p.shares)} × ${localPrice(p.price, p.priceCurrency)} · ${percent.format(share)}`;
    const row = rowButton(`
      ${logoHtml(p)}
      <div class="row-name"><strong>${escapeHtml(p.name)}</strong><span>${escapeHtml(sub)}</span></div>
      <div class="row-value"><strong>${escapeHtml(Number.isFinite(p.marketValue) ? money.format(p.marketValue) : "—")}</strong><span class="${tone(p.unrealised)}">${escapeHtml(signedPercent(p.unrealisedPct))}</span>${detail !== "shares" && day ? `<span class="quiet">${escapeHtml(signedPercent(day.pct))} today</span>` : ""}</div>`,
    () => openHolding(p.ticker));
    if (state.overrides.has(p.ticker)) row.classList.add("is-simulated");
    return row;
  }

  function renderHoldings(model) {
    const open = [...model.open].sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0));
    const view = model.views.current;
    const today = open.reduce((sum, p) => {
      const day = dayChange(p);
      return day ? { value: sum.value + day.value, known: true } : sum;
    }, { value: 0, known: false });
    const history = accountHistory(model);
    renderValueChart({
      screen: "holdings",
      chartEl: $("holdings-chart"),
      valueEl: $("holdings-value"),
      changeEl: $("holdings-change"),
      series: history && { dates: history.dates, values: history.holdings, flows: history.invested, estimated: history.estimated },
      current: model.holdingsValue,
      flowLabel: "put in",
      fallback: () => {
        $("holdings-change").innerHTML = `${escapeHtml(signedMoney(view.gain))} (${escapeHtml(signedPercent(view.returnPct))}) <span class="quiet">unrealised</span>`;
        setTone($("holdings-change"), view.gain);
      },
    });
    $("h-unrealised").textContent = `${signedMoney(view.gain)}`;
    setTone($("h-unrealised"), view.gain);
    $("h-today").textContent = today.known ? signedMoney(today.value) : "—";
    setTone($("h-today"), today.known ? today.value : 0);
    $("h-cost").textContent = money.format(view.capital);

    $("positions-empty").hidden = Boolean(open.length);
    $("reset-simulation").hidden = !state.overrides.size;
    const allocation = $("allocation");
    allocation.hidden = open.length < 2;
    $("allocation-legend").hidden = open.length < 2;
    if (open.length > 1) {
      allocation.replaceChildren(...open.map((p, index) => {
        const part = document.createElement("span");
        part.style.flexBasis = `${(p.marketValue || 0) / (model.holdingsValue || 1) * 100}%`;
        part.className = `seg-${index % 5}`;
        return part;
      }));
      $("allocation-legend").replaceChildren(...open.map((p, index) => {
        const item = document.createElement("li");
        item.innerHTML = `<i class="seg-${index % 5}"></i>${escapeHtml(p.ticker)} ${escapeHtml(percent.format((p.marketValue || 0) / (model.holdingsValue || 1)))}`;
        return item;
      }));
    }
    $("positions").replaceChildren(...open.map((p) => holdingRow(p, model, "price")));
    renderLedger(model);
  }

  function renderVintages(tsla) {
    const perShare = tsla.marketValue / tsla.shares;
    const years = new Map();
    for (const lot of tsla.lots) {
      const year = new Date(lot.time).getUTCFullYear();
      const item = years.get(year) || { year, shares: 0, cost: 0 };
      item.shares += lot.shares;
      item.cost += lot.amount;
      years.set(year, item);
    }
    const vintages = [...years.values()].filter((item) => item.cost > 0.5).sort((a, b) => a.year - b.year).map((item) => {
      const value = item.shares * perShare;
      return { ...item, value, pct: (value - item.cost) / item.cost };
    });
    const max = Math.max(...vintages.map((item) => Math.abs(item.pct)), 0.01);
    const wrap = document.createElement("div");
    wrap.className = "vintages";
    wrap.replaceChildren(...vintages.map((item) => {
      const row = document.createElement("div");
      row.className = "vintage";
      row.innerHTML = `
        <span class="vintage-year">${item.year}</span>
        <div class="track"><div class="fill${item.pct < 0 ? " is-loss" : ""}"></div></div>
        <span class="vintage-pct ${tone(item.pct)}">${escapeHtml(signedPercent(item.pct))}</span>
        <span class="vintage-detail">${escapeHtml(money.format(item.cost))} → ${escapeHtml(money.format(item.value))}</span>`;
      row.querySelector(".fill").style.width = `${Math.max(2, Math.abs(item.pct) / max * 100)}%`;
      return row;
    }));
    return wrap;
  }

  function lineItems(items, total) {
    const max = Math.max(...items.map((item) => Math.abs(item.value)), 1);
    const rows = items.map((item) => {
      const li = document.createElement("li");
      li.innerHTML = `
        <div class="line-text"><strong>${escapeHtml(item.label)}</strong>${item.detail ? `<span>${escapeHtml(item.detail)}</span>` : ""}</div>
        <strong class="line-value ${tone(item.value)}">${escapeHtml(signedMoney(item.value))}</strong>
        <div class="track"><div class="fill${item.value < 0 ? " is-loss" : item.muted ? " is-muted" : ""}"></div></div>`;
      li.querySelector(".fill").style.width = `${Math.max(1, Math.abs(item.value) / max * 100)}%`;
      return li;
    });
    const li = document.createElement("li");
    li.className = "is-total";
    li.innerHTML = `<div class="line-text"><strong>${escapeHtml(total.label)}</strong></div><strong class="line-value ${total.tone ? tone(total.value) : ""}">${escapeHtml(total.text)}</strong>`;
    return [...rows, li];
  }

  function renderBreakdown(model) {
    const b = model.breakdown;
    const income = b.interest + b.adjustments + b.untickeredDividends;
    const incomeDetail = [
      Math.abs(b.interest) >= 0.5 ? `${signedMoney(b.interest)} interest` : "",
      Math.abs(b.adjustments) >= 0.5 ? `${signedMoney(b.adjustments)} Trading 212 adjustment` : "",
    ].filter(Boolean).join(" · ");
    // Each source keeps its own colour (mix-1…4) whatever its rank.
    const items = [
      { key: "held", label: "Shares you still hold", value: b.unrealised },
      { key: "crypto", label: "Crypto you’ve sold", value: b.crypto },
      { key: "sold", label: "Shares you’ve sold", value: b.stockRealised + b.dividends },
      { key: "cash", label: "Cash and adjustments", detail: incomeDetail, value: income },
    ].filter((item) => Math.abs(item.value) >= 0.5).sort((x, y) => y.value - x.value);
    const gross = items.reduce((sum, item) => sum + Math.max(0, item.value), 0);

    $("breakdown-total").textContent = signedMoney(model.totalGain);
    $("breakdown-total").className = `mix-total ${tone(model.totalGain)}`;

    const panel = $("breakdown").closest(".mix");
    const focus = (key) => {
      if (key) panel.dataset.focus = key; else delete panel.dataset.focus;
      panel.querySelectorAll("[data-key]").forEach((el) => el.classList.toggle("is-focus", el.dataset.key === key));
    };
    const hover = (el, key) => {
      el.addEventListener("pointerenter", () => focus(key));
      el.addEventListener("pointerleave", () => focus(null));
    };

    const segments = items.filter((item) => item.value > 0).map((item) => {
      const seg = document.createElement("span");
      seg.className = `mix-seg is-${item.key}`;
      seg.dataset.key = item.key;
      // No amount here: a tooltip can't be blurred when figures are hidden.
      seg.title = `${item.label}: ${percent.format(item.value / gross)}`;
      seg.style.flexGrow = String(item.value);
      hover(seg, item.key);
      return seg;
    });
    $("breakdown-bar").replaceChildren(...segments);
    $("breakdown-bar").hidden = !segments.length;

    $("breakdown").replaceChildren(...items.map((item) => {
      const li = document.createElement("li");
      li.dataset.key = item.key;
      const share = item.value > 0 && gross > 0 ? percent.format(item.value / gross) : "";
      li.innerHTML = `
        <i class="key is-${item.key}${item.value < 0 ? " is-hollow" : ""}" aria-hidden="true"></i>
        <div class="mix-text"><strong>${escapeHtml(item.label)}</strong>${item.detail ? `<span>${escapeHtml(item.detail)}</span>` : ""}</div>
        <div class="mix-num"><strong class="${tone(item.value)}">${escapeHtml(signedMoney(item.value))}</strong>${share ? `<span>${escapeHtml(share)}</span>` : ""}</div>`;
      hover(li, item.key);
      return li;
    }));
  }

  function renderBenchmark(model) {
    const view = model.views[state.benchView];
    const actual = view.gain;
    const benchmark = view.benchmarkGain;
    document.querySelectorAll("[data-bench]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.bench === state.benchView)));
    $("actual-gain").textContent = signedMoney(actual);
    $("actual-gain").className = `bench-value ${tone(actual)}`;
    $("actual-rate").textContent = Number.isFinite(view.annualised) ? `${signedPercent(view.annualised)} a year` : "—";
    $("benchmark-gain").textContent = Number.isFinite(benchmark) ? signedMoney(benchmark) : "—";
    $("benchmark-gain").className = `bench-value ${tone(benchmark)}`;
    $("benchmark-rate").textContent = Number.isFinite(view.benchmarkAnnualised) ? `${signedPercent(view.benchmarkAnnualised)} a year` : "—";
    const max = Math.max(Math.abs(actual) || 0, Math.abs(benchmark) || 0, 1);
    for (const [id, value] of [["actual-bar", actual], ["benchmark-bar", benchmark]]) {
      $(id).style.width = `${Number.isFinite(value) ? Math.max(2, Math.abs(value) / max * 100) : 0}%`;
      $(id).classList.toggle("is-loss", value < 0);
    }
    const gapEl = $("benchmark-gap");
    const verdict = $("benchmark-verdict");
    if (!Number.isFinite(benchmark)) {
      gapEl.textContent = "—";
      gapEl.className = "bench-gap";
      verdict.textContent = "S&P 500 prices are unavailable right now.";
      return;
    }
    const gap = actual - benchmark;
    const pts = Number.isFinite(view.annualised) && Number.isFinite(view.benchmarkAnnualised) ? view.annualised - view.benchmarkAnnualised : null;
    gapEl.innerHTML = `${escapeHtml(money.format(Math.abs(gap)))}<span class="bench-word">${gap >= 0 ? "ahead" : "behind"}</span>`;
    gapEl.className = "bench-gap";
    verdict.textContent = pts == null ? "" : `${sign(pts)}${(Math.abs(pts) * 100).toFixed(1)} points a year`;
  }

  // Small "Live · 12:06" line under each headline value.
  function liveStatus(model, which = view()) {
    const live = liveFor(which);
    return {
      fetchedAt: live?.fetchedAt || null,
      prices: Boolean(live?.fetchedAt) && model.open.some((p) => p.priceSource === "trading212"),
      cash: Boolean(live?.fetchedAt) && Number.isFinite(live.summary?.cash),
      close: (state.market?.series || []).map((item) => item.points?.at(-1)?.date).filter(Boolean).sort().at(-1) || null,
    };
  }

  function renderLiveStatus({ fetchedAt, prices, cash, close }) {
    const time = new Date(fetchedAt);
    const offline = outOfTouch();
    // The Offline pill says it; here is only how old the figures are.
    window.rebeloOffline?.setOffline(state.offline);
    let text = "";
    if (offline === "Offline") text = fetchedAt ? `Updated ${time.toDateString() === new Date().toDateString() ? timeOnly.format(time) : dayTime.format(time)}` : "";
    else if (offline) text = fetchedAt ? `${offline} · ${time.toDateString() === new Date().toDateString() ? timeOnly.format(time) : dayTime.format(time)}` : offline;
    else if (prices) text = time.toDateString() === new Date().toDateString() ? `Live · ${timeOnly.format(time)}` : `Updated ${dayTime.format(time)}`;
    else if (close) text = `Close ${dayMonth.format(new Date(`${close}T12:00:00Z`))}`;
    document.querySelectorAll("[data-live-status]").forEach((el) => {
      const shown = el.id === "cash-live" && !offline ? (cash ? `Live · ${timeOnly.format(time)}` : "") : text;
      el.textContent = shown;
      el.hidden = !shown;
      el.classList.toggle("is-live", shown.startsWith("Live"));
    });
    $("refresh-button").hidden = !offline || offline === "Offline";
  }

  function renderCash(model) {
    const c = model.cashDetail;
    const balance = liveCash(model);
    // "Both" adds the savings pot typed in by hand; the other views are Trading 212 only.
    const savings = savingsPot();
    setMoney($("cash-value"), balance + (savings?.balance || 0));
    const rate = $("cash-rate");
    rate.hidden = !Number.isFinite(c.currentRate) && !savings?.rate;
    if (!rate.hidden) {
      // With savings, each account's interest is added up, as the pots sheet does.
      const daily = savings
        ? configuredAccounts().filter((id) => id === "main" || hasSpouse()).reduce((sum, id) => sum + accountPot(id).daily, savings.daily)
        : (Number.isFinite(c.dailyRate) ? balance * c.dailyRate : 0);
      rate.textContent = savings
        ? `${dailyMoney.format(daily)} a day in interest`
        : `${rateFormat.format(c.currentRate)} AER · ${dailyMoney.format(daily)} a day`;
    }
    $("cash-all").textContent = pennies.format(c.interestTotal);
    $("cash-tax-year").textContent = pennies.format(c.interestTaxYear);
    $("cash-30").textContent = pennies.format(c.interestLast30);

    const months = [...c.monthly].reverse();
    $("interest-empty").hidden = Boolean(months.length);
    const recent = months.slice(0, 12).reverse();
    const maxInterest = Math.max(...recent.map((item) => item.interest), 0.01);
    const bars = $("interest-chart");
    const caption = $("interest-caption");
    bars.hidden = !recent.length;
    const describe = (item) => [
      monthLong.format(new Date(`${item.month}-15T12:00:00Z`)),
      pennies.format(item.interest),
      Number.isFinite(item.rate) ? `${rateFormat.format(item.rate)} AER` : "",
    ].filter(Boolean).join(" · ");
    bars.replaceChildren(...recent.map((item) => {
      const bar = document.createElement("div");
      bar.innerHTML = `<b>${item.interest >= 0.5 ? escapeHtml(money.format(item.interest)) : ""}</b><i></i><span>${escapeHtml(monthShort.format(new Date(`${item.month}-15T12:00:00Z`)))}</span>`;
      bar.style.setProperty("--h", String(item.interest / maxInterest));
      return bar;
    }));
    caption.textContent = "";
    // Touch or hover a bar to read that month; drag across to move between months.
    let barActive = null;
    const pick = (event) => {
      const box = bars.getBoundingClientRect();
      const index = Math.max(0, Math.min(recent.length - 1, Math.floor((event.clientX - box.left) / box.width * recent.length)));
      bars.classList.add("is-scrubbing");
      [...bars.children].forEach((bar, i) => bar.classList.toggle("is-active", i === index));
      caption.textContent = describe(recent[index]);
    };
    const release = (event) => {
      if (barActive == null || event.pointerId !== barActive) return;
      barActive = null;
      bars.classList.remove("is-scrubbing");
      [...bars.children].forEach((bar) => bar.classList.remove("is-active"));
      caption.textContent = "";
    };
    bars.onpointerdown = (event) => {
      barActive = event.pointerId;
      if (event.pointerType !== "mouse") capture(bars, event);
      pick(event);
    };
    bars.onpointermove = (event) => {
      if (event.pointerType === "mouse" && barActive == null) barActive = event.pointerId;
      if (event.pointerId === barActive) pick(event);
    };
    bars.onpointerup = (event) => { if (event.pointerType !== "mouse") release(event); };
    bars.onpointercancel = release;
    bars.onpointerleave = (event) => { if (event.pointerType === "mouse") release(event); };
    const visible = state.allMonths ? months : months.slice(0, 6);
    $("interest-months").replaceChildren(...visible.map((item) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "row";
      row.addEventListener("click", () => openInterestMonth(item.month));
      const detail = [
        Number.isFinite(item.rate) ? `${rateFormat.format(item.rate)} AER` : "",
        item.averageBalance >= 0.5 ? `on about ${money.format(item.averageBalance)}` : "",
      ].filter(Boolean).join(" · ");
      row.innerHTML = `
        <div class="row-name"><strong>${escapeHtml(monthLong.format(new Date(`${item.month}-15T12:00:00Z`)))}</strong><span>${escapeHtml(detail)}</span></div>
        <div class="row-value"><strong>${escapeHtml(pennies.format(item.interest))}</strong><span>${item.days} ${item.days === 1 ? "day" : "days"}</span></div>`;
      return row;
    }));
    const toggle = $("toggle-months");
    toggle.hidden = months.length <= 6;
    toggle.textContent = state.allMonths ? "Show fewer" : `Show all ${months.length} months`;
    toggle.setAttribute("aria-expanded", String(state.allMonths));

    const invested = model.rows.reduce((total, row) => total + (row.kind === "buy" ? row.total : row.kind === "sell" ? -row.total : 0), 0);
    const dividends = model.rows.reduce((total, row) => total + (row.kind === "dividend" ? row.total : 0), 0);
    const items = [
      { label: "Paid in", value: model.deposits, muted: true },
      { label: "Taken out", value: model.withdrawals },
      { label: "Put into shares", value: -invested },
      { label: "Interest", detail: c.firstInterest ? `Since ${monthYear.format(new Date(c.firstInterest))}` : "", value: c.interestTotal },
      { label: "Dividends and adjustments", value: dividends + model.breakdown.adjustments },
    ].filter((item) => Math.abs(item.value) >= 0.005);
    $("cash-breakdown").replaceChildren(...lineItems(items, { label: "Cash now", text: pennies.format(balance) }));
  }

  function ledgerItems(model) {
    const crypto = model.crypto.items.map((item) => ({ ...item, name: CRYPTO_NAMES[item.symbol] || item.symbol }));
    const all = [...model.positions, ...crypto].filter((item) => item.invested > 0 || Math.abs(item.total) > 0.004);
    return all
      .filter((item) => state.filter === "all" || (state.filter === "crypto") === Boolean(item.isCrypto))
      .sort((a, b) => ((b.open ? b.marketValue : 0) || 0) - ((a.open ? a.marketValue : 0) || 0) || Math.abs(b.total) - Math.abs(a.total));
  }

  function renderLedger(model) {
    const items = ledgerItems(model);
    const visible = state.showAll ? items : items.slice(0, LEDGER_PREVIEW);
    $("ledger").replaceChildren(...visible.map((item) => {
      const row = document.createElement("div");
      row.className = "ledger-row";
      row.setAttribute("role", "listitem");
      const status = item.isCrypto ? "Crypto · sold" : item.open ? "Holding" : "Sold";
      const since = item.firstBuy ? monthYear.format(new Date(item.firstBuy)) : "";
      const gap = Number.isFinite(item.benchmarkTotal) && item.ticker !== "VUAG" ? item.total - item.benchmarkTotal : null;
      row.innerHTML = `
        <div class="ledger-name"><strong>${escapeHtml(item.name)}</strong><span>${escapeHtml(status)}${since ? ` · from ${escapeHtml(since)}` : ""}</span></div>
        <div class="ledger-cell" data-label="Value"><strong>${escapeHtml(item.open && Number.isFinite(item.marketValue) ? money.format(item.marketValue) : "—")}</strong><span>${escapeHtml(item.invested ? `${money.format(item.invested)} in` : "")}</span></div>
        <div class="ledger-cell" data-label="Profit"><strong class="${tone(item.total)}">${escapeHtml(signedMoney(item.total))}</strong><span>${escapeHtml(signedPercent(item.returnPct))}</span></div>
        <div class="ledger-cell" data-label="Vs S&amp;P">${item.ticker === "VUAG" ? "<span>Benchmark</span>" : `<strong class="${tone(gap)}">${escapeHtml(signedMoney(gap))}</strong>`}</div>`;
      return row;
    }));
    const toggle = $("toggle-investments");
    toggle.hidden = items.length <= LEDGER_PREVIEW;
    toggle.textContent = state.showAll ? "Show fewer" : `Show all ${items.length}`;
    toggle.setAttribute("aria-expanded", String(state.showAll));
  }

  // Activity ---------------------------------------------------------------

  const GLYPHS = {
    buy: '<path d="M12 5v14M5 12h14"/>',
    sell: '<path d="M5 12h14"/>',
    in: '<path d="M17 7L7 17M7 9v8h8"/>',
    out: '<path d="M7 17L17 7M9 7h8v8"/>',
    interest: '<path d="M19 5L5 19"/><circle cx="7" cy="7" r="2.2"/><circle cx="17" cy="17" r="2.2"/>',
    dividend: '<circle cx="12" cy="12" r="8"/><path d="M12 8v8M9.5 10.5h4a1.5 1.5 0 0 1 0 3h-3a1.5 1.5 0 0 0 0 3h4"/>',
    other: '<circle cx="12" cy="12" r="1.5"/><circle cx="6" cy="12" r="1.5"/><circle cx="18" cy="12" r="1.5"/>',
    link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  };

  // Linked trades --------------------------------------------------------------
  // A switch links sales to the buys they paid for (one sale can be spread over
  // several buys), and shows how it has done: the buys at today's prices against
  // the shares sold had they been kept. Saved through `/links`; see tradeLinks
  // in portfolio.js.

  const tradeLinks = (model) => window.RebeloPortfolio.tradeLinks(model.rows, model.settings || state.portfolio?.settings || {});

  function linkFor(model, key) {
    return tradeLinks(model).find((link) => link.keys.includes(key)) || null;
  }

  // Today's GBP price per share: the holding's own valuation while it is held,
  // otherwise the latest market close.
  function priceNow(model) {
    const P = window.RebeloPortfolio;
    return (ticker) => {
      const p = model.positions.find((item) => item.ticker === ticker);
      if (p?.open && p.shares && Number.isFinite(p.marketValue)) return p.marketValue / p.shares;
      const symbol = state.market?.symbols?.[ticker];
      if (!symbol) return null;
      const series = (state.market?.series || []).find((item) => item.symbol === symbol);
      const price = P.lastPrice(state.market, symbol);
      const currency = String(series?.currency || "").replace(/^GBp$/, "GBX").toUpperCase();
      const fx = P.gbpPerUnit(currency, state.market);
      return Number.isFinite(price) && fx != null ? price * fx : null;
    };
  }

  const tradeName = (row, model) => model.positions.find((p) => p.ticker === row.ticker)?.name || row.name || row.ticker;
  const sideName = (rows, model) => [...new Set(rows.map((row) => tradeName(row, model)))].join(" + ");

  async function saveLink(keys, unlink = false) {
    if (state.savingLink) return;
    state.savingLink = true;
    state.linkError = "";
    disableLinks();
    try {
      const result = await api("/links", { method: "POST", body: JSON.stringify({ keys, unlink }) });
      const settings = { ...(state.portfolio.settings || {}) };
      for (const [key, value] of Object.entries(result.settings || {})) {
        if (value == null) delete settings[key];
        else settings[key] = value;
      }
      state.portfolio = { ...state.portfolio, settings };
      state.savingLink = false;
      state.linking = false;
      if (!unlink) refreshMarket();
      render();
      saveSnapshot();
    } catch (error) {
      reportCaught(error, "Dashboard");
      state.savingLink = false;
      if (error.status === 401 || error.status === 403) return lock();
      state.linkError = friendlyError(error, "That link couldn’t be saved.");
      render();
    }
  }
  // Also after a redraw of the sheet while a link is being saved.
  function disableLinks() {
    document.querySelectorAll("[data-unlink], [data-start-link], [data-link-to]").forEach((button) => { button.disabled = true; });
  }

  function activityItems(model) {
    const filter = state.activityFilter;
    const items = [];
    const interestMonths = new Map();
    // Linked: only trades that are part of a switch.
    const linked = filter === "linked" ? new Set(tradeLinks(model).flatMap((link) => link.keys)) : null;
    for (const row of model.rows) {
      if (row.synthetic) continue;
      if (linked) {
        if (linked.has(activityKey(row))) items.push(row);
        continue;
      }
      if (row.kind === "interest") {
        if (filter !== "all" && filter !== "income") continue;
        const key = isoDay(row.time).slice(0, 7);
        const month = interestMonths.get(key) || { kind: "interest-month", month: key, time: row.time, total: 0, count: 0 };
        month.total += row.total;
        month.count += 1;
        month.time = Math.max(month.time, row.time);
        interestMonths.set(key, month);
        continue;
      }
      const group = row.kind === "buy" || row.kind === "sell" ? "trades"
        : row.kind === "deposit" || row.kind === "withdrawal" ? "money"
          : "income";
      if (filter !== "all" && filter !== group) continue;
      items.push(row);
    }
    return [...items, ...interestMonths.values()].sort((a, b) => b.time - a.time);
  }

  const activityKey = (item) => `${item.account || "main"}|${item.id}`;

  function describeActivity(item, model) {
    const names = new Map(model.positions.map((p) => [p.ticker, p.name]));
    let glyph = "other";
    let title = item.action || "Activity";
    let detail = timeOnly.format(new Date(item.time));
    let amount = item.total;
    let incoming = false;
    if (item.kind === "interest-month") {
      glyph = "interest";
      incoming = true;
      title = `Interest · ${monthYear.format(new Date(`${item.month}-15T12:00:00Z`))}`;
      detail = `${item.count} daily payment${item.count === 1 ? "" : "s"}`;
    } else if (item.kind === "buy" || item.kind === "sell") {
      glyph = item.kind;
      const name = names.get(item.ticker) || item.name || item.ticker;
      title = `${item.kind === "buy" ? "Bought" : "Sold"} ${name}`;
      detail = `${quantity.format(item.shares)} at ${localPrice(item.price, item.currency)} · ${timeOnly.format(new Date(item.time))}`;
      amount = item.kind === "buy" ? -item.total : item.total;
      incoming = item.kind === "sell";
    } else if (item.pie) {
      glyph = item.kind === "deposit" ? "in" : "out";
      incoming = item.kind === "deposit";
      title = `${item.action} · ${item.pie}`;
    } else if (item.kind === "deposit") {
      glyph = "in";
      incoming = true;
      title = "Deposit";
    } else if (item.kind === "withdrawal") {
      glyph = "out";
      title = "Withdrawal";
    } else if (item.kind === "dividend") {
      glyph = "dividend";
      incoming = true;
      title = `Dividend${item.ticker ? ` · ${names.get(item.ticker) || item.ticker}` : ""}`;
    } else if (item.kind === "adjustment") {
      title = "Trading 212 adjustment";
    }
    if (bothAccounts() && item.account) detail += ` · ${accountLabel(item.account)}`;
    return { glyph, title, detail, amount, incoming };
  }

  function glyphHtml(d) {
    return `<span class="glyph${d.incoming ? " is-in" : ""}" aria-hidden="true"><svg viewBox="0 0 24 24">${GLYPHS[d.glyph]}</svg></span>`;
  }

  function activityRow(item, model) {
    const d = describeActivity(item, model);
    return rowButton(`
      ${glyphHtml(d)}
      <div class="row-name"><strong>${escapeHtml(d.title)}</strong><span>${escapeHtml(d.detail)}</span></div>
      <div class="row-value"><strong class="${d.amount > 0.004 ? "positive" : ""}">${escapeHtml(signedPennies(d.amount))}</strong></div>`,
    () => (item.kind === "interest-month" ? openInterestMonth(item.month) : openDetail(activityKey(item))));
  }

  // A switch's trades are shown together, followed by how the switch has done.
  // Trades of the switch made on other days stay on their own days; the summary
  // sits with the earliest of its trades shown on this day.
  function dayRows(dayItems, model, links) {
    const placed = new Set();
    const out = [];
    for (const item of dayItems) {
      const key = activityKey(item);
      if (placed.has(key)) continue;
      const link = links.get(key);
      const members = link ? dayItems.filter((other) => link.keys.includes(activityKey(other))) : [item];
      members.forEach((member) => placed.add(activityKey(member)));
      out.push(link ? switchCard(link, members, model) : activityRow(item, model));
    }
    return out;
  }

  // One switch as a headline: what was switched into what and how it has done,
  // with the sales and buys behind it folded away underneath.
  function switchCard(link, members, model) {
    const r = window.RebeloPortfolio.switchResult(link, priceNow(model));
    const sold = sideName(link.sells, model);
    const bought = sideName(link.buys, model);
    const open = state.openSwitches.has(link.key);
    const card = document.createElement("div");
    card.className = `switch-card${open ? " is-open" : ""}`;
    const head = document.createElement("button");
    head.type = "button";
    head.className = "switch-head";
    head.setAttribute("aria-expanded", String(open));
    const logos = (rows) => logoHtml({ ticker: rows[0].ticker });
    const proceeds = link.sells.reduce((total, row) => total + row.total, 0);
    head.innerHTML = `
      <span class="switch-logos" aria-hidden="true">${logos(link.sells)}${logos(link.buys)}</span>
      <div class="row-name"><strong>${escapeHtml(`${sold} → ${bought}`)}</strong><span>${escapeHtml(`${money.format(proceeds)} switched`)}<span class="switch-vs-inline"> · vs keeping ${escapeHtml(sold)}</span></span></div>
      <div class="switch-result">${r
        ? `<strong class="${tone(r.gain)}">${escapeHtml(signedMoney(r.gain))}</strong><span class="switch-pct ${tone(r.gain)}">${escapeHtml(signedPercent(r.pct))}</span>`
        : `<strong class="quiet">—</strong><span class="switch-vs">Prices loading</span>`}</div>
      <svg class="switch-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>`;
    head.addEventListener("click", () => {
      if (state.openSwitches.has(link.key)) state.openSwitches.delete(link.key);
      else state.openSwitches.add(link.key);
      render();
    });
    const inner = document.createElement("div");
    inner.className = "switch-trades";
    inner.hidden = !open;
    const ordered = [...members].sort((a, b) => (a.kind === b.kind ? a.time - b.time : a.kind === "sell" ? -1 : 1));
    inner.replaceChildren(...ordered.map((member) => activityRow(member, model)));
    if (r) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "more-button";
      more.textContent = "Switch details";
      more.addEventListener("click", () => openDetail(activityKey(link.buys[0])));
      inner.append(more);
    }
    card.replaceChildren(head, inner);
    return card;
  }

  function renderActivity(model) {
    const items = activityItems(model);
    const links = new Map(tradeLinks(model).flatMap((link) => link.keys.map((key) => [key, link])));
    const switches = new Set(links.values()).size;
    $("activity-count").textContent = state.activityFilter === "linked"
      ? `${switches} switch${switches === 1 ? "" : "es"}`
      : `${model.rows.filter((row) => !row.synthetic).length.toLocaleString("en-GB")} transactions`;
    document.querySelectorAll("[data-activity]").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.activity === state.activityFilter)));
    const visible = items.slice(0, state.activityLimit);
    const today = isoDay(Date.now());
    const yesterday = isoDay(Date.now() - 86400000);
    const days = new Map();
    for (const item of visible) {
      const day = isoDay(item.time);
      if (!days.has(day)) days.set(day, []);
      days.get(day).push(item);
    }
    $("activity").replaceChildren(...[...days.entries()].map(([day, dayItems]) => {
      const section = document.createElement("section");
      section.className = "day";
      const heading = document.createElement("h3");
      heading.textContent = day === today ? "Today" : day === yesterday ? "Yesterday" : weekday.format(new Date(`${day}T12:00:00Z`)) + (day.slice(0, 4) === today.slice(0, 4) ? "" : ` ${day.slice(0, 4)}`);
      const rows = document.createElement("div");
      rows.className = "rows";
      rows.replaceChildren(...dayRows(dayItems, model, links));
      section.replaceChildren(heading, rows);
      return section;
    }));
    $("more-activity").hidden = items.length <= state.activityLimit;
  }

  // Settings: the Trading 212 connection -------------------------------------

  function renderHealth() {
    const ids = configuredAccounts().filter((id) => id === "main" || hasSpouse() || state.live[id]);
    const busy = ids.some((id) => ["pending", "requesting"].includes(state.sync[id]?.status));
    const failed = ids.some((id) => state.sync[id]?.status === "failed" || state.sync[id]?.lastError);
    const offline = outOfTouch();
    const unreachable = ids.some((id) => state.live[id]?.configured && state.live[id].error);
    const lastSync = ids.map((id) => state.sync[id]?.lastSyncAt).filter(Boolean).sort()[0];
    let summary = lastSync ? `Last synced ${when(lastSync)}` : "Connected";
    if (!ids.length) summary = "Not connected";
    else if (offline) summary = offline;
    else if (busy) summary = "Syncing…";
    else if (failed) summary = "Sync failed";
    else if (unreachable) summary = "Can’t reach Trading 212";
    $("health-dot").className = `health-dot ${busy ? "is-busy" : ""}`;
    $("health-summary").textContent = summary;
    $("health-badge").className = `status-badge ${busy && !offline ? "is-busy" : !ids.length || offline || failed || unreachable ? "is-warn" : "is-ok"}`;
    const button = $("sync-button");
    button.hidden = !ids.length;
    button.disabled = busy || !state.portfolio;
    button.classList.toggle("is-spinning", busy);
  }

  // Errors caught by the page (not API answers, which the reporter already sees).
  function reportCaught(error, where) {
    if (error && !error.status && window.rebeloReportError) window.rebeloReportError(error, where);
  }

  // Sheets -------------------------------------------------------------------

  let openSheetEl = null;
  let sheetOpener = null;

  // The page behind is inert while a sheet is open, so the keyboard and screen
  // readers stay in it; closing puts focus back on what opened it.
  function openSheet(sheet) {
    if (!openSheetEl) sheetOpener = document.activeElement;
    if (openSheetEl && openSheetEl !== sheet) openSheetEl.hidden = true;
    openSheetEl = sheet;
    sheet.classList.remove("is-closing");
    sheet.style.transform = "";
    sheet.hidden = false;
    $("scrim").hidden = false;
    lockPage();
    $("app").inert = true;
    sheet.focus({ preventScroll: true });
  }

  // iOS still scrolls the page under overflow: hidden, which drags fixed sheets
  // up under the status bar, so pin the page in place while a sheet is open.
  let lockedScroll = null;
  function lockPage() {
    if (lockedScroll != null) return;
    lockedScroll = window.scrollY;
    document.body.classList.add("has-sheet");
    Object.assign(document.body.style, { position: "fixed", top: `-${lockedScroll}px`, left: "0", right: "0" });
  }
  function unlockPage() {
    if (lockedScroll == null) return;
    const y = lockedScroll;
    lockedScroll = null;
    document.body.classList.remove("has-sheet");
    Object.assign(document.body.style, { position: "", top: "", left: "", right: "" });
    window.scrollTo(0, y);
  }

  function closeSheet() {
    const sheet = openSheetEl;
    if (!sheet) return;
    openSheetEl = null;
    state.sheetTicker = null;
    sheet.classList.add("is-closing");
    sheet.style.transform = "";
    $("scrim").hidden = true;
    clearTimeout(state.simulateTimer);
    unlockPage();
    $("app").inert = false;
    if (sheetOpener?.isConnected) sheetOpener.focus({ preventScroll: true });
    sheetOpener = null;
    setTimeout(() => {
      if (openSheetEl === sheet) return; // opened again meanwhile
      sheet.hidden = true;
      sheet.classList.remove("is-closing");
    }, reducedMotion.matches ? 0 : 220);
  }

  function openHolding(ticker) {
    state.sheetTicker = ticker;
    openSheet($("holding-sheet"));
    render();
  }

  function priceHistory(ticker, p) {
    const series = (state.history?.series || []).find((item) => (item.tickers || []).includes(ticker));
    if (!series?.dates?.length) return null;
    const from = addMonths(isoDay(Date.now()), -12);
    const start = Math.max(0, series.dates.findIndex((date) => date >= from));
    const dates = series.dates.slice(start);
    const values = series.prices.slice(start);
    if (Number.isFinite(p.price) && p.priceSource !== "simulated") {
      const today = isoDay(Date.now());
      if (dates.at(-1) === today) values[values.length - 1] = p.price;
      else { dates.push(today); values.push(p.price); }
    }
    return { dates, values };
  }

  function renderSheet(model) {
    const ticker = state.sheetTicker;
    if (!ticker || $("holding-sheet").hidden) return;
    const p = model.open.find((item) => item.ticker === ticker);
    if (!p) return closeSheet();
    const body = $("sheet-body");
    const focused = document.activeElement && body.contains(document.activeElement) ? document.activeElement : null;
    const focusKey = focused?.dataset.step ? `[data-step="${focused.dataset.step}"]` : focused?.tagName === "INPUT" ? "input" : null;
    const simulated = state.overrides.has(ticker);
    const day = dayChange(p);
    const share = model.holdingsValue ? (p.marketValue || 0) / model.holdingsValue : 0;
    const gap = Number.isFinite(p.benchmarkTotal) ? p.total - p.benchmarkTotal : null;

    $("sheet-ident").innerHTML = `${logoHtml(p)}<div><strong id="sheet-title">${escapeHtml(p.name)}</strong><span>${escapeHtml(p.ticker)} · ${escapeHtml(quantity.format(p.shares))} shares</span></div>`;
    body.innerHTML = `
      <p class="big-value" data-sheet-value></p>
      <p class="change ${tone(p.unrealised)}">${escapeHtml(signedMoney(p.unrealised))} (${escapeHtml(signedPercent(p.unrealisedPct))}) <span class="quiet">unrealised${simulated ? " · simulated price" : ""}</span></p>
      <div class="chart" data-sheet-chart></div>
      <dl class="facts">
        <div><dt>Price</dt><dd>${escapeHtml(localPrice(p.price, p.priceCurrency))}</dd></div>
        <div><dt>Today</dt><dd class="${day ? tone(day.value) : ""}">${day ? `${escapeHtml(signedMoney(day.value))} · ${escapeHtml(signedPercent(day.pct))}` : "—"}</dd></div>
        <div><dt>Average cost</dt><dd>${escapeHtml(localPrice(p.averagePrice, p.currency))}</dd></div>
        <div><dt>Cost</dt><dd>${escapeHtml(money.format(p.continuityCost))}</dd></div>
        <div><dt>Share of holdings</dt><dd>${escapeHtml(percent.format(share))}</dd></div>
        <div><dt>Vs the S&amp;P 500</dt><dd class="${tone(gap)}">${escapeHtml(signedMoney(gap))}</dd></div>
      </dl>
      <div data-sheet-vintages></div>
      <h3 class="sheet-section">What if</h3>
      <div class="simulate">
        <label for="simulate-price">If ${escapeHtml(p.ticker)} were</label>
        <div class="simulate-row">
          <div class="price-input">
            <button type="button" data-step="-10" aria-label="Lower price by 10">−</button>
            <input id="simulate-price" type="text" inputmode="decimal" autocomplete="off" value="${(Number.isFinite(p.price) ? p.price : 0).toFixed(2)}">
            <button type="button" data-step="10" aria-label="Raise price by 10">+</button>
          </div>
          ${simulated ? `<button type="button" class="link-button" data-reset>Back to live price</button>` : ""}
        </div>
        ${simulated ? `<p class="simulate-result">Worth ${escapeHtml(money.format(p.marketValue))}, ${escapeHtml(signedMoney(p.unrealised))} on what you paid.</p>` : ""}
      </div>`;
    body.querySelector("[data-sheet-value]").innerHTML = moneyHtml(p.marketValue);

    if (p.ticker === "TSLA" && Number.isFinite(p.marketValue)) {
      const heading = document.createElement("h3");
      heading.className = "sheet-section";
      heading.textContent = "By year bought";
      body.querySelector("[data-sheet-vintages]").replaceChildren(heading, renderVintages(p));
    }

    const chart = body.querySelector("[data-sheet-chart]");
    const prices = priceHistory(ticker, p);
    if (prices && prices.values.length > 1) {
      requestAnimationFrame(() => drawChart(chart, prices, {
        axis: (value) => localPrice(value, p.priceCurrency).replace(/\.\d+/, ""),
        valueLabel: (value) => localPrice(value, p.priceCurrency),
        // The label on the chart is the whole readout; this only turns scrubbing on.
        onScrub: () => {},
      }));
    } else {
      chart.classList.toggle("is-loading", state.historyLoading);
      chart.hidden = !state.historyLoading;
    }

    const input = body.querySelector("input");
    const commit = (next, focusSelector) => {
      clearTimeout(state.simulateTimer);
      if (Number.isFinite(next) && next >= 0) state.overrides.set(ticker, next);
      render();
      if (focusSelector) body.querySelector(focusSelector)?.focus({ preventScroll: true });
    };
    input.addEventListener("focus", () => requestAnimationFrame(() => input.select()));
    input.addEventListener("change", () => commit(Number(input.value.replace(/[^0-9.]/g, ""))));
    input.addEventListener("keydown", (event) => { if (event.key === "Enter") input.blur(); });
    // Each tap moves the price straight away; the holding is worked out again once
    // tapping pauses, so quick taps never land on buttons that are being rebuilt.
    body.querySelectorAll("[data-step]").forEach((button) => button.addEventListener("click", () => {
      input.value = Math.max(0, (Number(input.value) || 0) + Number(button.dataset.step)).toFixed(2);
      clearTimeout(state.simulateTimer);
      state.simulateTimer = setTimeout(() => commit(Number(input.value), `[data-step="${button.dataset.step}"]`), 300);
    }));
    body.querySelector("[data-reset]")?.addEventListener("click", () => {
      state.overrides.delete(ticker);
      render();
    });
    if (focusKey && focusKey !== "input") body.querySelector(focusKey)?.focus({ preventScroll: true });
  }

  // One transaction -----------------------------------------------------------

  function openDetail(key) {
    state.sheetTicker = null;
    state.linking = false;
    state.linkError = "";
    state.detailKey = key;
    openSheet($("detail-sheet"));
    render();
  }

  function fact(label, value, className = "") {
    // Share counts are bare numbers, so they are marked by hand.
    const text = label === "Shares" ? `<money-mask>${escapeHtml(value)}</money-mask>` : escapeHtml(value);
    return `<div><dt>${escapeHtml(label)}</dt><dd class="${className}">${text}</dd></div>`;
  }

  // A buy's result is the price move since, on the shares it bought, at today's
  // price. A sale's is what it fetched less the average cost of the shares sold,
  // the same pooled cost the rest of the dashboard uses.
  function tradeResult(row, p) {
    if (row.kind === "sell") {
      if (!Number.isFinite(row.saleGain)) return { note: "There’s no record of buying these shares, so the result on this sale can’t be worked out." };
      return { gain: row.saleGain, pct: row.saleCost > 0 ? row.saleGain / row.saleCost : null, label: "on this sale" };
    }
    if (!p?.open || !Number.isFinite(p.marketValue) || !p.shares) {
      return { note: p && !p.open ? `You’ve since sold all your ${p.name || p.ticker}.` : "Today’s price isn’t available." };
    }
    const worth = row.shares * p.marketValue / p.shares;
    const gain = worth - row.total;
    return { gain, worth, pct: row.total > 0 ? gain / row.total : null, label: p.priceSource === "simulated" ? "since you bought, at your simulated price" : "since you bought, at today’s price" };
  }

  // The switch a trade belongs to, or a way to link it to one.
  function linkSection(row, model) {
    const key = activityKey(row);
    const link = linkFor(model, key);
    if (link) {
      const r = window.RebeloPortfolio.switchResult(link, priceNow(model));
      const sold = sideName(link.sells, model);
      const bought = sideName(link.buys, model);
      const count = (rows, word) => `${rows.length} ${word}${rows.length === 1 ? "" : "s"}`;
      const facts = r ? [
        fact(`${bought} since`, `${signedPennies(r.boughtNow - r.cost)} (${signedPercent(r.boughtPct)})`, tone(r.boughtPct)),
        fact(`${sold} since`, `${signedPennies(r.soldNow - r.proceeds)} (${signedPercent(r.soldPct)})`, tone(r.soldPct)),
        fact(`${bought} now`, pennies.format(r.boughtNow)),
        fact(`${sold} if kept`, pennies.format(r.soldNow)),
      ] : [];
      return `
        <div class="switch">
          <p class="eyebrow">Linked switch · ${escapeHtml(sold)} → ${escapeHtml(bought)}</p>
          ${r
            ? `<p class="change ${tone(r.gain)}">${escapeHtml(signedPennies(r.gain))} (${escapeHtml(signedPercent(r.pct))}) <span class="quiet">${escapeHtml(`vs keeping ${sold}`)}</span></p>`
            : `<p class="change quiet">Today’s prices aren’t in yet.</p>`}
          ${facts.length ? `<dl class="facts">${facts.join("")}</dl>` : ""}
          ${linkPicker(row, model, link)}
          ${state.linkError && !state.linking ? `<p class="fine negative">${escapeHtml(state.linkError)}</p>` : ""}
          <button class="link-button" type="button" data-unlink>Unlink these trades</button>
        </div>`;
    }
    return linkPicker(row, model, null);
  }

  // Trades that can join this trade's switch (or start one with it).
  function linkPicker(row, model, link) {
    // The long-term view holds only long-term tickers, so links are made elsewhere.
    if (view() === "longterm") return "";
    const used = new Set(tradeLinks(model).flatMap((item) => item.keys));
    const candidates = model.rows.filter((other) => !other.synthetic
      && (other.kind === "buy" || other.kind === "sell") && (link || other.kind !== row.kind)
      && (other.account || "main") === (row.account || "main")
      && Math.abs(other.time - row.time) <= 7 * 86400000
      && !used.has(activityKey(other)))
      .sort((a, b) => Math.abs(a.time - row.time) - Math.abs(b.time - row.time))
      .slice(0, 6);
    const label = link ? "Add a trade to this switch" : `Link to a ${row.kind === "buy" ? "sale" : "buy"}`;
    const wrap = (html) => (link ? `<div class="link-picker">${html}</div>` : `<div class="switch">${html}</div>`);
    if (!state.linking) {
      return candidates.length ? wrap(`<button class="link-button" type="button" data-start-link>${escapeHtml(label)}</button>`) : "";
    }
    const items = candidates.map((other) => {
      const d = describeActivity(other, model);
      return `<button class="row" type="button" data-link-to="${escapeHtml(activityKey(other))}">
        ${glyphHtml(d)}
        <div class="row-name"><strong>${escapeHtml(d.title)}</strong><span>${escapeHtml(`${dayMonth.format(new Date(other.time))} · ${d.detail}`)}</span></div>
        <div class="row-value"><strong class="${d.amount > 0.004 ? "positive" : ""}">${escapeHtml(signedPennies(d.amount))}</strong></div>
      </button>`;
    }).join("");
    return wrap(`
        <p class="eyebrow">${escapeHtml(label)}</p>
        ${state.linkError ? `<p class="fine negative">${escapeHtml(state.linkError)}</p>` : ""}
        <div class="rows">${items}</div>`);
  }

  function renderDetail(model) {
    const key = state.detailKey;
    if (!key || $("detail-sheet").hidden) return;
    const row = model.rows.find((item) => activityKey(item) === key);
    if (!row) return closeSheet();
    const d = describeActivity(row, model);
    const when = `${dayFormat.format(new Date(row.time))} · ${timeOnly.format(new Date(row.time))}`;
    const facts = [];
    if (bothAccounts() && row.account) facts.push(fact("Account", accountLabel(row.account)));
    const body = $("detail-body");
    const ident = $("detail-ident");
    const trade = row.kind === "buy" || row.kind === "sell";
    const p = row.ticker ? model.positions.find((item) => item.ticker === row.ticker) : null;
    let result = "";
    let after = "";

    if (trade) {
      ident.innerHTML = `${logoHtml({ ticker: row.ticker })}<div><strong id="detail-title">${escapeHtml(d.title)}</strong><span>${escapeHtml(`${row.ticker} · ${when}`)}</span></div>`;
      const r = tradeResult(row, p);
      result = r.note
        ? `<p class="change quiet">${escapeHtml(r.note)}</p>`
        : `<p class="change ${tone(r.gain)}">${escapeHtml(signedMoney(r.gain))}${Number.isFinite(r.pct) ? ` (${escapeHtml(signedPercent(r.pct))})` : ""} <span class="quiet">${escapeHtml(r.label)}</span></p>`;
      facts.push(
        fact("Shares", quantity.format(row.shares)),
        fact("Price", localPrice(row.price, row.currency)),
        fact(row.kind === "buy" ? "Cost" : "Received", pennies.format(row.total)),
      );
      if (row.fee) facts.push(fact("Currency fee", pennies.format(row.fee)));
      if (row.kind === "buy" && Number.isFinite(r.worth)) {
        facts.push(fact("Price now", localPrice(p.price, p.priceCurrency)), fact("Worth now", pennies.format(r.worth)));
      }
      if (row.kind === "sell" && Number.isFinite(row.saleCost)) {
        facts.push(fact("Average cost", pennies.format(row.saleCost)), fact("Result", signedPennies(row.saleGain), tone(row.saleGain)));
        if (Number.isFinite(row.result)) facts.push(fact("Trading 212’s result", signedPennies(row.result)));
      }
      if (p && !p.open) facts.push(fact(`All of ${p.name || p.ticker}`, signedMoney(p.realisedNet + p.dividends), tone(p.realisedNet + p.dividends)));
      after += linkSection(row, model);
      if (p?.open) after += `<button class="more-button" type="button" data-open-holding>See ${escapeHtml(p.name || p.ticker)}</button>`;
    } else {
      ident.innerHTML = `${glyphHtml(d)}<div><strong id="detail-title">${escapeHtml(d.title)}</strong><span>${escapeHtml(when)}</span></div>`;
      if (row.action && row.action !== d.title) facts.push(fact("Type", row.action));
      if (row.kind === "dividend" && p) facts.push(fact("Holding", `${p.name || p.ticker} · ${p.ticker}`));
      if (row.pie) facts.push(fact("Pie holding", row.pie));
      if (row.fee) facts.push(fact("Currency fee", pennies.format(row.fee)));
    }

    body.innerHTML = `
      <p class="big-value is-small" data-detail-value></p>
      ${result}
      ${facts.length ? `<dl class="facts">${facts.join("")}</dl>` : ""}
      ${after}`;
    const value = body.querySelector("[data-detail-value]");
    value.innerHTML = `${d.amount > 0.004 ? "+" : d.amount < -0.004 ? "−" : ""}${moneyHtml(Math.abs(d.amount))}`;
    body.querySelector("[data-open-holding]")?.addEventListener("click", () => openHolding(row.ticker));
    if (state.savingLink) disableLinks();
    const link = linkFor(model, key);
    body.querySelector("[data-unlink]")?.addEventListener("click", () => link && saveLink(link.keys, true));
    body.querySelector("[data-start-link]")?.addEventListener("click", () => { state.linking = true; state.linkError = ""; render(); });
    body.querySelectorAll("[data-link-to]").forEach((button) => button.addEventListener("click", () => saveLink([...(link ? link.keys : [key]), button.dataset.linkTo])));
  }

  // Cash pots -----------------------------------------------------------------
  // Tapping the cash balance shows each pot: the ISA (main Trading 212 account)
  // and a savings account whose balance and rate are typed in
  // (settings savings_balance / savings_rate, saved through `/savings`).

  const dailyFromAer = (aer) => Math.pow(1 + aer, 1 / 365) - 1;

  function savingsPot() {
    const settings = state.portfolio?.settings || {};
    const balance = Number(settings.savings_balance);
    if (settings.savings_balance == null || !Number.isFinite(balance)) return null;
    const rate = Number(settings.savings_rate) || 0;
    return { balance, rate, daily: balance * dailyFromAer(rate), updatedAt: settings.savings_updated_at || "" };
  }

  function accountPot(id) {
    const live = state.live[id];
    const model = buildModel(id);
    const balance = Number.isFinite(live?.summary?.cash) ? live.summary.cash : model.cash;
    const c = model.cashDetail;
    return { balance, rate: c.currentRate, daily: Number.isFinite(c.dailyRate) ? balance * c.dailyRate : 0 };
  }

  function openPots() {
    state.sheetTicker = null;
    const pot = savingsPot();
    // Filled once on opening, so a live refresh doesn't wipe what's being typed.
    $("savings-balance").value = pot ? String(pot.balance) : "";
    $("savings-rate").value = pot ? String(Math.round(pot.rate * 1000000) / 10000) : "";
    $("savings-message").textContent = "";
    openSheet($("pots-sheet"));
    render();
  }

  function renderPots() {
    if ($("pots-sheet").hidden) return;
    const pots = [{ label: "My ISA", ...accountPot("main") }];
    if (hasSpouse()) pots.push({ label: accountLabel("spouse"), ...accountPot("spouse") });
    const savings = savingsPot();
    pots.push(savings ? { label: "Savings account", ...savings } : { label: "Savings account", empty: true, balance: 0 });
    const total = pots.reduce((sum, pot) => sum + pot.balance, 0);
    const daily = pots.reduce((sum, pot) => sum + (pot.daily || 0), 0);
    setMoney($("pots-total"), total);
    $("pots-daily").textContent = daily > 0 ? `About ${dailyMoney.format(daily)} a day in interest` : "";
    const max = Math.max(...pots.map((pot) => pot.balance), 1);
    $("pots-list").replaceChildren(...pots.map((pot) => {
      const li = document.createElement("li");
      const detail = pot.empty ? ""
        : [
          Number.isFinite(pot.rate) && pot.rate > 0 ? `${rateFormat.format(pot.rate)} AER` : "",
          pot.daily > 0 ? `+${dailyMoney.format(pot.daily)} a day` : "",
          pot.updatedAt ? `Updated ${dayMonth.format(new Date(pot.updatedAt))}` : "",
        ].filter(Boolean).join(" · ");
      li.innerHTML = `
        <div class="line-text"><strong>${escapeHtml(pot.label)}</strong>${detail ? `<span>${escapeHtml(detail)}</span>` : ""}</div>
        <strong class="line-value">${pot.empty ? "—" : escapeHtml(pennies.format(pot.balance))}</strong>
        <div class="track"><div class="fill"></div></div>`;
      li.querySelector(".fill").style.width = `${Math.max(1, pot.balance / max * 100)}%`;
      return li;
    }));
  }

  async function saveSavings(event) {
    event.preventDefault();
    const message = $("savings-message");
    const clean = (value) => String(value || "").replace(/[£,%\s]/g, "");
    const balanceText = clean($("savings-balance").value);
    const rateText = clean($("savings-rate").value);
    const balance = Number(balanceText);
    const rate = Number(rateText || 0);
    if (balanceText && (!Number.isFinite(balance) || balance < 0)) { message.textContent = "Enter the balance as a number, like 12500."; return; }
    if (!Number.isFinite(rate) || rate < 0 || rate > 25) { message.textContent = "Enter the rate as a percentage, like 4.5."; return; }
    const button = $("savings-save");
    button.disabled = true;
    message.textContent = "";
    try {
      const result = await api("/savings", { method: "POST", body: JSON.stringify(balanceText ? { balance, rate: rate / 100 } : { balance: null }) });
      const settings = { ...(state.portfolio.settings || {}) };
      for (const [key, value] of Object.entries(result.settings || {})) {
        if (value == null) delete settings[key];
        else settings[key] = value;
      }
      state.portfolio = { ...state.portfolio, settings };
      message.textContent = balanceText ? "Saved." : "Savings account cleared.";
      render();
      saveSnapshot();
    } catch (error) {
      reportCaught(error, "Dashboard");
      if (error.status === 401 || error.status === 403) return lock();
      message.textContent = friendlyError(error, "That couldn’t be saved.");
    } finally {
      button.disabled = false;
    }
  }

  // Interest for one month ---------------------------------------------------

  function openInterestMonth(month) {
    state.sheetTicker = null;
    state.interestMonth = month;
    openSheet($("interest-sheet"));
    render();
  }

  function renderInterestMonth(model) {
    const month = state.interestMonth;
    if (!month || $("interest-sheet").hidden) return;
    const label = monthLong.format(new Date(`${month}-15T12:00:00Z`));
    $("interest-sheet-title").textContent = `Interest · ${label}`;
    const payments = model.rows
      .filter((row) => row.kind === "interest" && isoDay(row.time).slice(0, 7) === month)
      .sort((a, b) => b.time - a.time);
    const body = $("interest-body");
    if (!payments.length) {
      body.innerHTML = `<p class="empty">No interest in ${escapeHtml(label)}${bothAccounts() ? "" : ` for ${escapeHtml(accountLabel(view()))}`}.</p>`;
      return;
    }
    const total = payments.reduce((sum, row) => sum + row.total, 0);
    const days = new Set(payments.map((row) => isoDay(row.time))).size;
    const summary = model.cashDetail.monthly.find((item) => item.month === month);
    const best = Math.max(...payments.map((row) => row.total), 0.01);
    body.innerHTML = `
      <p class="big-value is-small" data-interest-total></p>
      <p class="change quiet">${days} ${days === 1 ? "day" : "days"} · about ${escapeHtml(pennies.format(total / days))} a day</p>
      <dl class="facts">
        <div><dt>Rate</dt><dd>${summary && Number.isFinite(summary.rate) ? `${escapeHtml(rateFormat.format(summary.rate))} AER` : "—"}</dd></div>
        <div><dt>Average balance</dt><dd>${summary && summary.averageBalance >= 0.5 ? escapeHtml(money.format(summary.averageBalance)) : "—"}</dd></div>
      </dl>
      <h3 class="sheet-section">Every payment</h3>
      <ul class="lines interest-days"></ul>`;
    body.querySelector("[data-interest-total]").innerHTML = moneyHtml(total);
    body.querySelector(".interest-days").replaceChildren(...payments.map((row) => {
      const li = document.createElement("li");
      const detail = [timeOnly.format(new Date(row.time)), bothAccounts() && row.account ? accountLabel(row.account) : ""].filter(Boolean).join(" · ");
      li.innerHTML = `
        <div class="line-text"><strong>${escapeHtml(weekday.format(new Date(row.time)))}</strong><span>${escapeHtml(detail)}</span></div>
        <strong class="line-value positive">${escapeHtml(signedPennies(row.total))}</strong>
        <div class="track"><div class="fill"></div></div>`;
      li.querySelector(".fill").style.width = `${Math.max(2, Math.max(0, row.total) / best * 100)}%`;
      return li;
    }));
  }

  // Per year vs the S&P 500 ------------------------------------------------

  function openAnnual() {
    state.sheetTicker = null;
    openSheet($("annual-sheet"));
    render();
  }

  function versusHtml(rows) {
    return `<div class="versus">${rows.map((row) => `
      <div class="versus-row">
        <div class="versus-label"><span>${escapeHtml(row.label)}</span><strong>${escapeHtml(row.text)}</strong></div>
        <div class="track"><div class="fill ${row.fill}" data-width="${row.value}"></div></div>
      </div>`).join("")}</div>`;
  }

  function sizeBars(container) {
    const fills = [...container.querySelectorAll("[data-width]")];
    const max = Math.max(...fills.map((fill) => Math.abs(Number(fill.dataset.width)) || 0), 0.001);
    for (const fill of fills) {
      const value = Number(fill.dataset.width);
      fill.style.width = `${Number.isFinite(value) ? Math.max(1, Math.abs(value) / max * 100) : 0}%`;
      if (value < 0) fill.classList.add("is-loss");
    }
  }

  // Each open holding: money-weighted return a year, against the same pounds in
  // the S&P 500. Holdings under a year old show the plain return instead, since
  // a few weeks scaled up to a year gives silly numbers.
  function holdingAnnual(p, model) {
    const flows = p.flows || [];
    if (!flows.length) return null;
    const start = Math.min(...flows.map((flow) => flow.time));
    const years = (Date.now() - start) / (365.25 * 86400000);
    const paid = -flows.reduce((sum, flow) => sum + Math.min(0, flow.amount), 0);
    const isBenchmark = p.ticker === (state.portfolio?.settings?.benchmark_ticker || "VUAG");
    const hasBenchmark = !isBenchmark && Number.isFinite(p.benchmarkTotal) && model.benchmarkNow;
    if (years >= 1) {
      return {
        start, annual: true,
        you: window.RebeloPortfolio.xirr(flows),
        sp: hasBenchmark ? window.RebeloPortfolio.xirr(p.benchmarkFlows) : null,
        isBenchmark,
      };
    }
    return {
      start, annual: false,
      you: paid > 0 ? p.flowTotal / paid : null,
      sp: hasBenchmark && paid > 0 ? p.benchmarkTotal / paid : null,
      isBenchmark,
    };
  }

  function renderAnnual(model) {
    if ($("annual-sheet").hidden) return;
    const all = model.views.all;
    const current = model.views.current;
    const body = $("annual-body");
    const gapPoints = Number.isFinite(all.annualised) && Number.isFinite(all.benchmarkAnnualised) ? all.annualised - all.benchmarkAnnualised : null;
    const since = model.coverage ? monthYear.format(new Date(`${model.coverage.start}T12:00:00Z`)) : "you started";
    const points = (value) => `${(Math.abs(value) * 100).toFixed(1)} points`;

    const grow = (rate) => Number.isFinite(rate) && rate > -1 ? 10000 * (1 + rate) ** 10 : null;

    const holdings = [...model.open]
      .sort((a, b) => (b.marketValue || 0) - (a.marketValue || 0))
      .map((p) => ({ p, r: holdingAnnual(p, model) }))
      .filter((item) => item.r);

    body.innerHTML = `
      <p class="big-value">${escapeHtml(signedPercent(all.annualised))}${Number.isFinite(all.annualised) ? `<span class="annual-unit"> a year</span>` : ""}</p>
      <p class="change">${!Number.isFinite(all.benchmarkAnnualised)
        ? `<span class="quiet">S&amp;P 500 prices are unavailable right now.</span>`
        : `S&amp;P 500 ${escapeHtml(signedPercent(all.benchmarkAnnualised))} a year${gapPoints == null ? "" : ` · <strong class="${tone(gapPoints)}">${escapeHtml(points(gapPoints))} ${gapPoints >= 0 ? "ahead" : "behind"}</strong>`}`}</p>

      <h3 class="sheet-section">Everything since ${escapeHtml(since)}</h3>
      ${versusHtml([
        { label: "You", text: `${signedPercent(all.annualised)} a year · ${signedMoney(all.gain)}`, value: all.annualised, fill: "" },
        { label: "S&P 500", text: Number.isFinite(all.benchmarkGain) ? `${signedPercent(all.benchmarkAnnualised)} a year · ${signedMoney(all.benchmarkGain)}` : "—", value: all.benchmarkAnnualised, fill: "is-muted" },
      ])}

      <h3 class="sheet-section">Shares you hold now</h3>
      ${versusHtml([
        { label: "You", text: `${signedPercent(current.annualised)} a year · ${signedMoney(current.gain)}`, value: current.annualised, fill: "" },
        { label: "S&P 500", text: Number.isFinite(current.benchmarkGain) ? `${signedPercent(current.benchmarkAnnualised)} a year · ${signedMoney(current.benchmarkGain)}` : "—", value: current.benchmarkAnnualised, fill: "is-muted" },
      ])}

      <h3 class="sheet-section">£10,000 for 10 years</h3>
      <dl class="facts annual-growth">
        <div><dt>At your rate</dt><dd>${grow(all.annualised) == null ? "—" : escapeHtml(money.format(grow(all.annualised)))}</dd></div>
        <div><dt>At the S&amp;P 500’s</dt><dd>${grow(all.benchmarkAnnualised) == null ? "—" : escapeHtml(money.format(grow(all.benchmarkAnnualised)))}</dd></div>
      </dl>

      ${holdings.length ? `<h3 class="sheet-section">By holding</h3><ul class="lines annual-holdings"></ul>` : ""}`;

    const list = body.querySelector(".annual-holdings");
    if (list) list.replaceChildren(...holdings.map(({ p, r }) => {
      const li = document.createElement("li");
      const suffix = r.annual ? " a year" : "";
      const held = r.annual ? `Since ${monthYear.format(new Date(r.start))}` : `Since ${monthYear.format(new Date(r.start))} · so far`;
      const spText = r.isBenchmark ? "This is the S&P 500" : Number.isFinite(r.sp) ? `S&P 500 ${signedPercent(r.sp)}${suffix}` : "S&P 500 —";
      li.innerHTML = `
        <div class="line-text"><strong>${escapeHtml(p.name)}</strong><span>${escapeHtml(held)}</span></div>
        <strong class="line-value ${tone(r.you)}">${escapeHtml(signedPercent(r.you))}${escapeHtml(suffix)}<span>${escapeHtml(spText)}</span></strong>`;
      return li;
    }));
    sizeBars(body);
  }

  // Swipe a sheet down to close it (phones).
  function enableSheetDrag(sheet) {
    const handle = sheet.querySelector(".sheet-head");
    let startY = null;
    let delta = 0;
    const move = (event) => {
      if (startY == null) return;
      delta = Math.max(0, event.clientY - startY);
      sheet.style.transform = `translateY(${delta}px)`;
    };
    const end = () => {
      if (startY == null) return;
      startY = null;
      sheet.classList.remove("is-dragging");
      if (delta > 90) closeSheet();
      else sheet.style.transform = "";
      delta = 0;
    };
    for (const target of [handle, sheet.querySelector(".sheet-grip")]) {
      target.addEventListener("pointerdown", (event) => {
        if (window.innerWidth >= 960 || event.target.closest("button")) return;
        startY = event.clientY;
        delta = 0;
        sheet.classList.add("is-dragging");
        target.setPointerCapture?.(event.pointerId);
      });
      target.addEventListener("pointermove", move);
      target.addEventListener("pointerup", end);
      target.addEventListener("pointercancel", end);
    }
  }

  // Saved snapshot ---------------------------------------------------------
  // The last data shown is kept on this device (IndexedDB) so unlocking can draw it
  // at once. It is only a first frame: the live requests always run straight after
  // and replace it. Read only once the device session and reveal token check out,
  // and deleted when the device session is gone.

  const SNAPSHOT_DB = "rebeloInvestments";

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

  const readSnapshot = () => snapshotStore("readonly", (store) => store.get("latest"));
  const clearSnapshot = () => snapshotStore("readwrite", (store) => store.clear());

  // Copying everything takes a moment, so it waits until the page has settled after a
  // load, or is written at once if the page is being left first.
  let snapshotTimer = 0;
  function saveSnapshot() {
    clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(writeSnapshot, 1500);
  }
  const flushSnapshot = () => { if (snapshotTimer) writeSnapshot(); };

  function writeSnapshot() {
    clearTimeout(snapshotTimer);
    snapshotTimer = 0;
    if (!state.portfolio || !state.revealToken) return;
    const { portfolio, live, market, history } = state;
    const summary = glance();
    saveOverview();
    snapshotStore("readwrite", (store) => {
      store.put({ portfolio, live, market, history, savedAt: Date.now() }, "latest");
      return store.put(summary, "glance");
    });
  }

  // The Overview's opening view. The full snapshot takes the phone a while to open and work
  // through after the app has been closed; this is a few figures and the chart's daily values.
  const DAY_MS = 86400000;
  function saveOverview() {
    try {
      // Locked in another tab: nothing more is kept.
      if (!localStorage.getItem(REVEAL_STORE)) return;
      const which = hasSpouse() ? "all" : "main";
      const model = buildModel(which, new Map());
      const { history, ...parts } = overviewParts(model, which);
      if (!history) return;
      const pence = (values) => values.map((value) => Math.round(value * 100) / 100);
      localStorage.setItem(OVERVIEW_STORE, JSON.stringify({
        model: {
          open: model.open.map(({ ticker, name, shares, marketValue, unrealised, unrealisedPct }) => ({ ticker, name, shares, marketValue, unrealised, unrealisedPct })),
          views: model.views,
          breakdown: model.breakdown,
          totalGain: model.totalGain,
          netDeposits: model.netDeposits,
          holdingsValue: model.holdingsValue,
          cashDetail: { currentRate: model.cashDetail.currentRate, dailyRate: model.cashDetail.dailyRate },
        },
        // One value a day, so the first date is enough.
        parts: { ...parts, history: { start: history.dates[0], values: pence(history.values), paidIn: pence(history.paidIn) } },
        labels: accountLabels(),
        status: liveStatus(model, which),
      }));
    } catch {
      // Storage full or blocked: the next opening waits for the snapshot instead.
    }
  }

  // Draws that copy. False when there is none, or the page is opening somewhere else.
  function drawSavedOverview() {
    if (state.screen !== "overview" || state.account !== screenAccount("overview")) return false;
    try {
      const saved = JSON.parse(localStorage.getItem(OVERVIEW_STORE) || "null");
      if (!saved) return false;
      const { start, values, paidIn } = saved.parts.history;
      const first = Date.parse(`${start}T12:00:00Z`);
      showDashboard();
      renderAccounts(saved.labels);
      renderOverview(saved.model, { ...saved.parts, history: { dates: values.map((_, index) => isoDay(first + index * DAY_MS)), values, paidIn } });
      renderLiveStatus(saved.status);
      // Nothing to tap until the data behind it is here.
      $("app").inert = true;
      return true;
    } catch (error) {
      reportCaught(error, "Dashboard");
      return false;
    }
  }

  // Once the browser has painted what was just drawn (it may never, in the background).
  const painted = () => new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve));
    setTimeout(resolve, 300);
  });

  // The few figures the hub (/app/) shows on its Financials card: the Overview's
  // value on its opening view, today's change in the shares, and a year of the
  // value as about 60 points. What-if prices are left out.
  function glance() {
    const which = hasSpouse() ? "all" : "main";
    const model = buildModel(which, new Map());
    const cash = liveFor(which)?.summary?.cash;
    const extra = savingsPot()?.balance || 0;
    const value = model.holdingsValue + (Number.isFinite(cash) ? cash : model.cash) + extra;
    const changes = model.open.map(dayChange).filter(Boolean);
    // Always build the full all-time history for the Hub's Financials sparkline when history is loaded.
    const daily = accountHistory(model);
    if (daily?.values?.length) {
      const all = daily.values;
      const step = Math.max(1, Math.floor(all.length / 80));
      state.glanceSpark = all.filter((_, index) => (all.length - 1 - index) % step === 0).map((item) => item + extra);
      try {
        const spark = [...state.glanceSpark.slice(0, -1), value];
        const low = Math.min(...spark);
        const span = Math.max(...spark) - low || 1;
        localStorage.setItem("rebeloHubFinancials", JSON.stringify(spark.map((v) => Math.round(((v - low) / span) * 1000) / 1000)));
      } catch {}
    }
    return {
      value,
      today: changes.length ? changes.reduce((sum, item) => sum + item.value, 0) : null,
      spark: state.glanceSpark ? [...state.glanceSpark.slice(0, -1), value] : null,
      savedAt: Date.now(),
    };
  }

  // Data loading -----------------------------------------------------------

  // One /live request per account at a time: overlapping loads (a resumed app
  // firing its timer and its visibility refresh together) share it, as Trading 212
  // allows only one account summary per 5 seconds.
  const liveRequests = {};
  const fetchLive = (id) => liveRequests[id] ||= api(`/live?account=${id}`, { timeoutMs: 30000 }).catch((error) => {
    if (error.status === 401 || error.status === 403) throw error;
    return { configured: true, error: friendlyError(error), unreachable: isUnreachable(error), offline: isNetworkError(error) };
  }).finally(() => { delete liveRequests[id]; });

  async function loadLive(ids = configuredAccounts()) {
    const results = await Promise.all(ids.map(fetchLive));
    // An account that couldn't be reached keeps its last figures, marked as such.
    state.live = Object.fromEntries(ids.map((id, index) => {
      const { unreachable, offline, ...result } = results[index];
      return [id, unreachable && state.live[id]?.positions ? { ...state.live[id], error: result.error } : result];
    }));
    state.offline = results.length > 0 && results.every((result) => result.offline);
    if (!state.offline) state.liveLoadedAt = Date.now();
  }

  // Open holdings, plus anything in a linked switch so its result can be priced.
  const openHoldings = () => {
    const model = buildModel("all");
    const entries = model.open.map((p) => `${p.ticker}:${p.currency}`);
    for (const link of tradeLinks(model)) {
      for (const row of [...link.sells, ...link.buys]) {
        const entry = `${row.ticker}:${row.currency}`;
        if (!entries.includes(entry) && !model.open.some((p) => p.ticker === row.ticker)) entries.push(entry);
      }
    }
    return entries.join(",");
  };
  async function refreshMarket() {
    state.market = await fetchMarket(openHoldings());
    render();
    saveSnapshot();
  }
  const fetchMarket = (holdings) => api(`/market?holdings=${encodeURIComponent(holdings)}`, { timeoutMs: 30000 }).catch(() => state.market);

  // With data already on screen (saved or from an earlier load), the stored history,
  // Trading 212 and market prices are asked for at once. On a first load the holdings
  // come from the stored history, so prices wait for it; Trading 212 is asked about every
  // account, and one that isn't connected just answers so.
  async function loadPortfolio() {
    const earlyHoldings = state.portfolio ? openHoldings() : null;
    const earlyMarket = earlyHoldings == null ? null : fetchMarket(earlyHoldings);
    let marketHere = false;
    earlyMarket?.then(() => { marketHere = true; });
    const live = loadLive(state.portfolio ? undefined : ["main"]);
    live.catch(() => {}); // Dealt with below, unless the history fails first.
    state.portfolio = await api("", { timeoutMs: 30000 });
    await live;
    if (configuredAccounts().some((id) => !state.live[id])) await loadLive();
    // Prices already in are drawn together with the rest, just below.
    if (state.market && !marketHere) render();
    const holdings = openHoldings();
    state.market = await (earlyMarket && holdings === earlyHoldings ? earlyMarket : fetchMarket(holdings));
    render();
    saveSnapshot();
  }

  // Adds newly fetched closes to the ones already held.
  function mergeHistory(base, result) {
    const series = new Map((base?.series || []).map((item) => [item.symbol, item]));
    for (const item of result.series || []) {
      const old = series.get(item.symbol);
      if (!old) {
        series.set(item.symbol, item);
        continue;
      }
      const prices = new Map(old.dates.map((date, index) => [date, old.prices[index]]));
      item.dates.forEach((date, index) => prices.set(date, item.prices[index]));
      const dates = [...prices.keys()].sort();
      series.set(item.symbol, { ...item, dates, prices: dates.map((date) => prices.get(date)) });
    }
    return { ...result, series: [...series.values()] };
  }

  // Daily prices for every ticker ever held. The server fetches a few new ones per
  // request, so ask again while some are still pending (only the first load).
  async function loadHistory() {
    const model = buildModel("all");
    const today = isoDay(Date.now());
    const tickers = new Map();
    for (const row of model.rows) {
      if ((row.kind !== "buy" && row.kind !== "sell") || !row.ticker) continue;
      const item = tickers.get(row.ticker) || { ticker: row.ticker, currency: row.currency, first: row.time, last: row.time };
      item.last = Math.max(item.last, row.time);
      item.first = Math.min(item.first, row.time);
      if (!item.currency) item.currency = row.currency;
      tickers.set(row.ticker, item);
    }
    const open = new Set(model.open.map((p) => p.ticker));
    const symbolsThrough = (end) => [...tickers.values()].map((item) => [
      item.ticker,
      item.currency || "USD",
      isoDay(item.first - 4 * 86400000),
      open.has(item.ticker) ? end : isoDay(item.last + 4 * 86400000),
    ].join(":")).join(",");
    // Open holdings roll forward daily without changing the cached series identity.
    const symbols = symbolsThrough(today);
    const symbolsKey = symbolsThrough("open");
    // Closes already held for the same tickers are kept; only the last week is asked for again.
    // Reconcile older price corrections at least weekly on active devices.
    const cached = state.history;
    const base = cached?.symbolsKey === symbolsKey && !cached.pending && cached.generatedAt &&
      Date.now() - Date.parse(cached.fullAt) < 7 * DAY_MS ? cached : null;
    const since = base ? isoDay(Date.parse(base.generatedAt) - 7 * 86400000) : "";
    state.historyLoading = !state.history;
    if (state.historyLoading) render();
    try {
      let merged = base;
      for (let attempt = 0; attempt < 8; attempt += 1) {
        const result = await api(`/history?symbols=${encodeURIComponent(symbols)}${since ? `&since=${since}` : ""}`, { timeoutMs: 45000 });
        if (!state.revealToken) return;
        merged = since ? mergeHistory(merged, result) : result;
        state.history = { ...merged, symbolsKey, fullAt: base?.fullAt || result.generatedAt, pending: result.pending, generatedAt: result.generatedAt };
        if (!result.pending) break;
        render();
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      saveSnapshot();
    } catch (error) {
      reportCaught(error, "Dashboard");
      if (error.status === 401 || error.status === 403) return lock();
    }
    state.historyLoading = false;
    render();
  }

  // What to say when the figures on screen are out of touch with the site, or "".
  const outOfTouch = () => (navigator.onLine === false || state.offline ? "Offline" : state.savedOnly ? "Not updated" : "");

  async function refreshLive() {
    if (!state.revealToken || document.hidden) return;
    try {
      await loadLive();
      render();
      saveSnapshot();
    } catch (error) {
      reportCaught(error, "Dashboard");
      if (error.status === 401 || error.status === 403) lock();
    }
  }

  // Syncs every connected account (or just `only`), each on its own timer.
  async function runSync(force = false, only = null) {
    if (!state.revealToken) return;
    const ids = only ? [only] : configuredAccounts();
    await Promise.all(ids.map(async (id) => {
      clearTimeout(state.syncTimers[id]);
      state.sync[id] = { ...(state.sync[id] || {}), status: "requesting" };
      render();
      try {
        const result = await api("/sync", { method: "POST", body: JSON.stringify({ force, account: id }), timeoutMs: 60000 });
        state.sync[id] = result.configured === false ? null : result;
        if (result.status === "pending") state.syncTimers[id] = setTimeout(() => runSync(false, id), Math.max(5, result.retryAfter || 60) * 1000);
        // Reload when this sync imported anything, or when a sync finished after the
        // history on screen was loaded (the server's timer often finishes it first,
        // and then this check only hears "current").
        const loadedAt = state.portfolio?.generatedAt || "";
        if (result.inserted > 0 || result.status === "imported" || (result.lastSyncAt && result.lastSyncAt > loadedAt)) await reloadPortfolio();
      } catch (error) {
        reportCaught(error, "Dashboard");
        if (error.status === 401 || error.status === 403) return lock();
        state.sync[id] = { ...(state.sync[id] || {}), status: "failed", error: friendlyError(error) };
      }
    }));
    render();
  }

  // Two accounts finishing together share one reload.
  let portfolioReload = null;
  const reloadPortfolio = () => portfolioReload ||= loadPortfolio().finally(() => { portfolioReload = null; });

  const syncPending = () => Object.entries(state.sync).filter(([, sync]) => sync?.status === "pending" || sync?.status === "requesting").map(([id]) => id);

  // Access -----------------------------------------------------------------

  function showDashboard() {
    $("lock-screen").hidden = true;
    $("app").hidden = false;
    $("app").inert = false;
    showScreen(state.screen);
    delete document.documentElement.dataset.unlocked;
  }

  // Forms: "passkey" (no device session: sign in with a passkey, or set up with the access key),
  // "access" (access key, the setup and recovery path) and "reveal" (signed-in device, locked).
  // `keepViews`: the page couldn't be opened, but the device is still unlocked.
  function showLock(form, { keepViews = false } = {}) {
    if (!keepViews) clearViews();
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
    $("lock-title").textContent = form === "reveal" ? "Welcome back" : "Financials access";
    $("reveal-password").value = "";
    $("reveal-error").textContent = "";
  }

  // What the other private pages last showed is only kept while unlocked (SAVED_VIEWS
  // in app/session.js).
  function clearViews() {
    try {
      for (const key of ["rebeloHubFinancials", "rebeloHubTesla", "rebeloTeslaCache", OVERVIEW_STORE]) localStorage.removeItem(key);
    } catch {
      // Storage blocked: nothing was kept.
    }
  }

  function lock() {
    Object.values(state.syncTimers).forEach(clearTimeout);
    clearInterval(state.liveTimer);
    clearReveal();
    Object.assign(state, { revealToken: "", offline: false, savedOnly: false, savingLink: false, portfolio: null, live: {}, sync: {}, syncTimers: {}, history: null, market: null, showAll: false, sheetTicker: null });
    state.overrides.clear();
    clearTimeout(snapshotTimer);
    snapshotTimer = 0;
    readOnly(false);
    models.clear();
    modelInputs = [];
    valueHistories.clear();
    valueHistoryStamp = "";
    for (const id of ["positions", "ledger", "overview-holdings", "activity", "perf-chart", "sheet-body"]) $(id).replaceChildren();
    for (const id of ["overview-value", "holdings-value", "cash-value"]) delete $(id).dataset.value;
    window.rebeloOffline?.setOffline(false);
    showLock("reveal");
  }

  async function openDashboard() {
    const token = state.revealToken;
    // First what was on screen last time, then the full data behind it.
    let drawn = state.savedOnly || (!state.portfolio && drawSavedOverview());
    if (drawn) await painted();
    const saved = state.portfolio ? null : await readSnapshot();
    if (state.revealToken !== token) return; // locked meanwhile
    if (saved?.portfolio) {
      Object.assign(state, { portfolio: saved.portfolio, live: saved.live || {}, market: saved.market || null, history: saved.history || null });
    } else {
      // Only the saved Overview to show meanwhile: it can be read, and left.
      if (drawn) readOnly(true);
      try {
        await loadPortfolio();
      } catch (error) {
        if (state.revealToken !== token) return;
        if (!isUnreachable(error)) throw error;
        if (!drawn) {
          // Opened on another screen: the Overview is the only one with a saved copy.
          Object.assign(state, { screen: "overview", account: screenAccount("overview") });
          drawn = drawSavedOverview();
          if (!drawn) throw error;
          readOnly(true);
        }
        reportCaught(error, "Dashboard");
        state.savedOnly = true;
        state.offline = isNetworkError(error);
        renderLiveStatus(savedStatus());
        renderHealth();
        return;
      }
      if (state.revealToken !== token) return;
    }
    state.savedOnly = false;
    readOnly(false);
    showDashboard();
    renderPasskeys();
    if (saved?.portfolio) refreshInBackground();
    else loadHistory();
    // History sync with Trading 212 only starts from the Sync button, never on load.
    clearInterval(state.liveTimer);
    state.liveTimer = setInterval(refreshLive, LIVE_REFRESH_MS);
  }

  // With only the saved Overview on screen, the controls that need the data behind it wait.
  function readOnly(on) {
    if (on) $("app").inert = false;
    document.querySelectorAll("[data-go], [data-account], [data-range], [data-bench], #annual-button, #overview-holdings button").forEach((button) => { button.disabled = on; });
  }
  function savedStatus() {
    try {
      return JSON.parse(localStorage.getItem(OVERVIEW_STORE) || "null")?.status || {};
    } catch {
      return {};
    }
  }

  // Tries again for whatever the page is missing: by hand, or once the connection is back.
  async function refreshAll() {
    if (state.savedOnly) return openSaved();
    if (state.portfolio && !state.refreshing) return refreshInBackground();
  }

  // After drawing the saved snapshot: fetch everything live, as a normal load does.
  async function refreshInBackground() {
    state.refreshing = true;
    loadHistory();
    try {
      await loadPortfolio();
    } catch (error) {
      reportCaught(error, "Dashboard");
      if (error.status === 401 || error.status === 403) lock();
      else if (isNetworkError(error)) {
        state.offline = true;
        render();
      }
    }
    state.refreshing = false;
    const again = openAgain && !opening;
    if (again) openAgain = false;
    if (again && state.offline) reconnect();
  }

  async function unlock(key) {
    $("access-error").textContent = "";
    try {
      const [response, payload] = await timedFetch(`${API}/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ key: key.trim() }),
      }, 12000, async (answer) => [answer, await readJson(answer)]);
      if (!response.ok) {
        $("access-error").textContent = response.status === 401 ? "That access key is not valid." : payload.error || "Could not create a secure session.";
        return;
      }
      $("access-key").value = "";
      const status = await timedFetch(`${API}/session`, {}, 12000, readJson).catch(() => ({}));
      state.passkeys = Number(status.passkeys || 0);
      showLock("reveal");
    } catch (error) {
      $("access-error").textContent = friendlyError(error, "Could not create a secure session.");
    }
  }

  async function finishReveal(token) {
    state.revealToken = token;
    state.usePassword = false;
    storeReveal();
    applyTheme();
    $("reveal-password").value = "";
    $("reveal-password").blur();
    await openSaved();
    window.scrollTo(0, 0);
  }

  async function reveal(password) {
    $("reveal-error").textContent = "";
    try {
      const result = await api("/reveal", { method: "POST", body: JSON.stringify({ password }) });
      await finishReveal(result.token);
    } catch (error) {
      if (isNetworkError(error)) {
        $("reveal-error").textContent = friendlyError(error);
        return;
      }
      lock();
      if (error.status === 401) showLock("access");
      else if (error.status === 403) $("reveal-error").textContent = "That reveal password is not valid.";
      else $("reveal-error").textContent = friendlyError(error, "Couldn’t unlock. Try again.");
    }
  }

  // Asks for the passkey straight away whenever the lock screen offers one: on
  // opening, after an idle lock and on coming back to the app. Only one request
  // runs at a time; if iOS wants a tap first, the button is still there.
  let passkeyAsking = false;
  let autoPasskeyTried = false;
  function autoPasskey() {
    if (autoPasskeyTried || $("passkey-unlock").hidden || $("lock-screen").hidden || !passkeySupported) return;
    if (document.hidden) {
      document.addEventListener("visibilitychange", autoPasskey, { once: true });
      return;
    }
    if (passkeyAsking) return;
    autoPasskeyTried = true;
    passkeyAsking = true;
    unlockWithPasskey(true).finally(() => { passkeyAsking = false; });
  }

  // An unlocked device opens at once, on the saved snapshot; the session is checked
  // meanwhile, and the page locks if it has gone (as app/session.js does).
  async function resume() {
    const token = storedReveal();
    state.revealToken = token;
    applyTheme();
    if (token) openSaved();
    const session = await timedFetch(`${API}/session`, {}, 8000, async (answer) => ({ ok: answer.ok, status: answer.status, body: await readJson(answer) })).catch(() => null);
    // Locked and unlocked again while waiting: that answer was for the old unlock.
    if (state.revealToken && state.revealToken !== token) return;
    if (!session?.ok) {
      const refused = session?.status === 401 || session?.status === 403;
      // No connection, or the site is having trouble: keep showing what was saved.
      if (!refused && (state.revealToken || (token && storedReveal()))) return;
      if (state.revealToken || token) lock();
      if (refused) clearSnapshot();
      showLock("passkey");
      autoPasskey();
      return;
    }
    state.passkeys = Number(session.body.passkeys || 0);
    if (!state.revealToken) {
      // Still unlocked, but there was nothing to open: the lock screen says why.
      if (token && storedReveal()) return;
      if (!state.usePassword) showLock("reveal");
      // Not just after locking by hand.
      if (!token) autoPasskey();
      return;
    }
    if (localStorage.getItem(REVEAL_STORE)) storeReveal();
    renderPasskeys();
  }

  let opening = ""; // the token of the opening under way
  let openAgain = false; // the connection came back meanwhile
  async function openSaved() {
    const token = state.revealToken;
    if (opening === token) return;
    opening = token;
    $("refresh-button").disabled = true;
    try {
      await openDashboard();
    } catch (error) {
      if (state.revealToken !== token) return;
      reportCaught(error, "Dashboard");
      if (error.status === 401 || error.status === 403) return lock();
      // Couldn't load and nothing saved: ask again, but stay unlocked for next time.
      state.revealToken = "";
      showLock("passkey", { keepViews: true });
      $(state.lockForm === "access" ? "access-error" : "passkey-error").textContent = friendlyError(error, "Couldn’t load. Try again.");
    } finally {
      if (opening === token) {
        opening = "";
        $("refresh-button").disabled = false;
        const again = openAgain;
        openAgain = false;
        if (again) reconnect();
      }
    }
  }

  // The connection is back: pick up whatever was missed.
  async function reconnect() {
    if (document.hidden) return; // coming back to the page does it
    // Requests from before the drop are shared, so let them fail first.
    await Promise.allSettled(Object.values(liveRequests));
    if (opening || state.refreshing) {
      openAgain = true;
      return;
    }
    if (!state.revealToken) {
      if (storedReveal()) resume();
    } else if (state.savedOnly || state.offline) refreshAll();
    else refreshLive();
  }

  // Events -----------------------------------------------------------------

  $("access-form").addEventListener("submit", (event) => {
    event.preventDefault();
    unlock($("access-key").value);
  });

  $("reveal-form").addEventListener("submit", (event) => {
    event.preventDefault();
    reveal($("reveal-password").value);
  });

  document.querySelectorAll("[data-theme-choice]").forEach((button) => button.addEventListener("click", () => {
    setDefaultTheme(button.dataset.themeChoice === "system" ? null : button.dataset.themeChoice);
  }));
  $("passkey-button").addEventListener("click", () => {
    if (passkeyAsking) return;
    passkeyAsking = true;
    unlockWithPasskey().finally(() => { passkeyAsking = false; });
  });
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
  $("passkey-add").addEventListener("click", addPasskey);
  $("passkey-remove").addEventListener("click", removePasskeys);
  $("settings-button").addEventListener("click", () => {
    $("passkey-message").textContent = "";
    openSheet($("settings-sheet"));
  });
  $("annual-button").addEventListener("click", openAnnual);
  $("cash-pots-button").addEventListener("click", openPots);
  $("savings-form").addEventListener("submit", saveSavings);
  $("lock-button").addEventListener("click", lock);
  $("scrim").addEventListener("click", closeSheet);
  document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", closeSheet));
  document.querySelectorAll(".sheet").forEach(enableSheetDrag);
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && openSheetEl) closeSheet(); });

  // A link pasted into the open tab (or a hash edited by hand) moves the page there.
  window.addEventListener("hashchange", () => {
    if (location.hash === urlHash() || state.savedOnly) return;
    const before = state.screen;
    readUrl();
    state.activityLimit = ACTIVITY_PAGE;
    state.showAll = false;
    closeSheet();
    paintScreen();
    if (state.screen !== before) window.scrollTo({ top: 0 });
  });

  document.querySelectorAll("[data-go]").forEach((button) => button.addEventListener("click", () => showScreen(button.dataset.go)));

  document.querySelectorAll("[data-account]").forEach((button) => button.addEventListener("click", () => {
    state.account = button.dataset.account;
    if (state.sheetTicker) closeSheet();
    render();
  }));

  document.querySelectorAll("[data-range]").forEach((button) => button.addEventListener("click", () => {
    state.range = button.dataset.range;
    render();
  }));

  document.querySelectorAll("[data-bench]").forEach((button) => button.addEventListener("click", () => {
    state.benchView = button.dataset.bench;
    render();
  }));

  document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
    state.filter = button.dataset.filter;
    state.showAll = false;
    render();
  }));

  document.querySelectorAll("[data-activity]").forEach((button) => button.addEventListener("click", () => {
    state.activityFilter = button.dataset.activity;
    state.activityLimit = ACTIVITY_PAGE;
    render();
  }));
  $("more-activity").addEventListener("click", () => {
    state.activityLimit += ACTIVITY_PAGE;
    render();
  });

  $("toggle-months").addEventListener("click", () => {
    state.allMonths = !state.allMonths;
    render();
  });

  $("toggle-investments").addEventListener("click", () => {
    state.showAll = !state.showAll;
    render();
  });

  $("reset-simulation").addEventListener("click", () => {
    state.overrides.clear();
    render();
  });

  $("sync-button").addEventListener("click", () => runSync(true));
  // On a narrow phone the button goes under the label.
  $("refresh-button").parentElement.style.flexWrap = "wrap";
  $("refresh-button").addEventListener("click", async () => {
    $("refresh-button").disabled = true;
    await refreshAll();
    $("refresh-button").disabled = false;
  });

  let resizeTimer = 0;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(render, 150);
  });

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

  // Home-screen apps resume the old page from memory, so check for a newer deploy on return.
  // Compares every ?v= number in the page (scripts, styles, icons, manifest) with the
  // live copy's. `force` skips the wait between checks.
  const assetVersions = (html) => [...new Set(html.match(/[\w.-]+\.\w+\?v=\d+/g) || [])].sort().join(" ");
  const loadedAssets = assetVersions(document.documentElement.outerHTML);
  let lastVersionCheck = 0;
  async function reloadIfUpdated(force = false) {
    if (!loadedAssets || navigator.onLine === false || (!force && Date.now() - lastVersionCheck < 30000)) return;
    lastVersionCheck = Date.now();
    // An offline copy from sw.js says nothing about what is live.
    const html = await timedFetch(location.pathname, { cache: "no-store" }, 6000, (r) => (r.ok && r.headers.get("X-SW-Cache") !== "1" ? r.text() : "")).catch(() => "");
    const live = assetVersions(html);
    if (!live || live === loadedAssets) return;
    try {
      const key = "rebeloReloadVersion";
      if (sessionStorage.getItem(key) === live) return;
      sessionStorage.setItem(key, live);
    } catch {}
    window.location.reload();
  }
  // Checked on pageshow (bfcache) and visibilitychange (resume), not on cold load.

  // Home-screen apps keep the page in memory for days, so after a while away the
  // stored history is reloaded too (a sync may have finished elsewhere meanwhile).
  const RESUME_RELOAD_MS = 2 * 60 * 1000;
  let hiddenAt = 0;
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      hiddenAt = Date.now();
      flushSnapshot();
      return;
    }
    reloadIfUpdated();
    if (!state.revealToken) return storedReveal() ? resume() : autoPasskey();
    if (state.savedOnly) return refreshAll();
    // Timers pause while the app is in the background, so pick up a sync that finished meanwhile.
    syncPending().forEach((id) => runSync(false, id));
    if (((hiddenAt && Date.now() - hiddenAt > RESUME_RELOAD_MS) || state.offline) && state.portfolio && !state.refreshing) refreshInBackground();
    else refreshLive();
  });

  window.addEventListener("online", () => {
    lockIfLockedElsewhere();
    reloadIfUpdated();
    reconnect();
  });
  window.addEventListener("offline", render);
  window.rebeloOffline?.onRetry(refreshAll);

  // The unlock is shared with the hub and Tesla pages, so locking one of them locks
  // this page too, even when the browser brings it back from memory.
  const lockIfLockedElsewhere = () => { if (state.revealToken && !localStorage.getItem(REVEAL_STORE)) lock(); };
  window.addEventListener("pageshow", (event) => {
    // Safari brings back a whole kept page, old scripts and all.
    document.querySelectorAll(".is-leaving").forEach((el) => el.classList.remove("is-leaving"));
    if (!event.persisted) return;
    reloadIfUpdated(true);
    lockIfLockedElsewhere();
    // The appearance may have been changed on another page meanwhile.
    applyTheme();
  });
  window.addEventListener("storage", (event) => { if (event.key === REVEAL_STORE || event.key === null) lockIfLockedElsewhere(); });

  // iOS Safari ignores user-scalable=no, so block pinch and double-tap zoom directly.
  for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (event) => event.preventDefault(), { passive: false });
  let lastTouchEnd = 0;
  document.addEventListener("touchend", (event) => {
    const now = Date.now();
    // Buttons are left alone (touch-action: manipulation already stops zoom on them),
    // so quick repeated taps, like on the price steppers, all register.
    if (now - lastTouchEnd < 300 && !event.target.closest("input, button")) event.preventDefault();
    lastTouchEnd = now;
  }, { passive: false });

  localStorage.removeItem("rebeloInvestmentsKey");
  resume();
})();
