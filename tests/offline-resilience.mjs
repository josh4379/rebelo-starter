import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const ROOT = path.resolve(import.meta.dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

test("sw.js parses cleanly and enforces privacy exclusions and caching rules", async () => {
  const source = read("sw.js");
  new vm.Script(source, { filename: "sw.js" });

  const listeners = new Map();
  const store = new Map();
  const cacheObj = {
    async match(key) {
      const hit = store.get(typeof key === "string" ? key : key.url);
      return hit ? hit.clone() : undefined;
    },
    async put(key, val) { store.set(typeof key === "string" ? key : key.url, val); },
  };

  let fetchImpl = async () => new Response("<html>fresh</html>", { status: 200, headers: { "Content-Type": "text/html" } });

  const sandbox = {
    URL,
    Headers,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    caches: {
      open: async () => cacheObj,
      keys: async () => ["rebelo-shell-v0", "rebelo-shell-v1"],
      delete: async () => true,
    },
    fetch: (req, init) => fetchImpl(req, init),
    self: null,
  };
  sandbox.self = {
    location: { origin: "https://example.com" },
    skipWaiting: () => {},
    clients: { claim: () => Promise.resolve() },
    addEventListener: (type, fn) => listeners.set(type, fn),
  };

  vm.runInNewContext(source, sandbox);
  const onFetch = listeners.get("fetch");
  assert.equal(typeof onFetch, "function");

  let lastWaitUntil = null;
  const dispatch = (url, { method = "GET", mode = "cors" } = {}) => {
    let promise = null;
    lastWaitUntil = null;
    onFetch({
      request: { url, method, mode },
      respondWith(p) { promise = p; },
      waitUntil(p) { lastWaitUntil = p; },
    });
    return promise;
  };

  // Excluded paths and non-GET requests must never be intercepted.
  for (const url of [
    "https://example.com/api/investments/session",
    "https://example.com/api/tesla/vehicle",
    "https://example.com/.well-known/appspecific/com.tesla.3p.public-key.pem",
    "https://example.com/sw.js",
    "https://other.example/app/",
  ]) {
    assert.equal(dispatch(url, { mode: "navigate" }), null, `expected ${url} not to be intercepted`);
  }
  assert.equal(dispatch("https://example.com/app/", { method: "POST" }), null);

  // HTML navigation: network-first caches response, offline falls back with X-SW-Cache: 1.
  fetchImpl = async () => {
    const res = new Response("<html>app-v1</html>", { status: 200 });
    Object.defineProperty(res, "type", { value: "basic" });
    return res;
  };
  const onlineRes = await dispatch("https://example.com/app/", { mode: "navigate" });
  assert.equal(await onlineRes.text(), "<html>app-v1</html>");
  assert.equal(onlineRes.headers.get("X-SW-Cache"), null);
  assert.ok(lastWaitUntil, "online navigation should trigger background shell refresh");
  await lastWaitUntil;
  assert.ok(store.has("/tesla/"), "background shell refresh should update sibling /tesla/ page");
  assert.ok(store.has("/investments/"), "background shell refresh should update sibling /investments/ page");

  fetchImpl = async () => { throw new TypeError("Failed to fetch"); };
  const offlineRes = await dispatch("https://example.com/app/", { mode: "navigate" });
  assert.equal(await offlineRes.text(), "<html>app-v1</html>");
  assert.equal(offlineRes.headers.get("X-SW-Cache"), "1");

  // Trailing-slash normalization: /app matches the cached /app/ entry offline.
  const offlineNoSlash = await dispatch("https://example.com/app", { mode: "navigate" });
  assert.equal(await offlineNoSlash.text(), "<html>app-v1</html>");
  assert.equal(offlineNoSlash.headers.get("X-SW-Cache"), "1");

  // Versioned static asset: cache-first after initial network fetch.
  let networkCalls = 0;
  fetchImpl = async () => {
    networkCalls += 1;
    const res = new Response("console.log('ok');", { status: 200 });
    Object.defineProperty(res, "type", { value: "basic" });
    return res;
  };
  const firstJs = await dispatch("https://example.com/app/app.js?v=27");
  assert.equal(await firstJs.text(), "console.log('ok');");
  const secondJs = await dispatch("https://example.com/app/app.js?v=27");
  assert.equal(await secondJs.text(), "console.log('ok');");
  assert.equal(networkCalls, 1);

  // Install precaching: caches shell pages + extracted static assets, skips /api and tolerates missing assets.
  store.clear();
  let skipWaitingCalled = false;
  sandbox.self.skipWaiting = () => { skipWaitingCalled = true; };
  fetchImpl = async (target) => {
    const u = String(target);
    if (u === "/app/") {
      const html = '<link rel="stylesheet" href="/app/app.css?v=1"><script src="/app/session.js?v=17"></script><script src="/api/secret.js"></script><img src="/missing.png?v=1">';
      const res = new Response(html, { status: 200 });
      Object.defineProperty(res, "type", { value: "basic" });
      return res;
    }
    if (u.endsWith("/missing.png?v=1")) throw new TypeError("Missing");
    const res = new Response("asset-body", { status: 200 });
    Object.defineProperty(res, "type", { value: "basic" });
    return res;
  };
  let installPromise = null;
  listeners.get("install")({ waitUntil(p) { installPromise = p; } });
  await installPromise;
  assert.equal(skipWaitingCalled, true);
  assert.ok(store.has("/app/"), "install must precache /app/");
  assert.ok(store.has("/investments/"), "install must precache /investments/");
  assert.ok(store.has("https://example.com/app/app.css?v=1"), "install must precache extracted CSS");
  assert.ok(store.has("https://example.com/app/session.js?v=17"), "install must precache extracted JS");
  assert.ok(![...store.keys()].some((k) => k.includes("/api/")), "install must never cache /api/");
});

test("_headers configures /sw.js no-cache and worker-src 'self' on app routes", () => {
  const headers = read("_headers");
  const blocks = new Map();
  let current = null;
  for (const rawLine of headers.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line || line.startsWith("#")) continue;
    if (!line.startsWith(" ")) {
      current = line.trim();
      blocks.set(current, []);
    } else if (current) {
      blocks.get(current).push(line.trim());
    }
  }

  const swBlock = blocks.get("/sw.js") || [];
  assert.ok(swBlock.some((h) => /^Cache-Control:\s*no-cache$/i.test(h)), "/sw.js must have Cache-Control: no-cache");
  assert.ok(swBlock.some((h) => /^X-Content-Type-Options:\s*nosniff$/i.test(h)));

  const requiredWorkerSrc = [
    "/family-tree*",
    "/investments", "/investments/*",
    "/app", "/app/*",
    "/tesla", "/tesla/*",
  ];
  for (const route of requiredWorkerSrc) {
    const csp = (blocks.get(route) || []).find((h) => h.startsWith("Content-Security-Policy:")) || "";
    assert.ok(csp.includes("worker-src 'self'"), `${route} CSP must include worker-src 'self'`);
  }
});

test("session.js and error-reporter.js parse cleanly and guard offline errors", () => {
  const session = read("app/session.js");
  new vm.Script(session, { filename: "app/session.js" });
  assert.match(session, /friendlyError/);
  assert.match(session, /isNetworkError/);
  assert.match(session, /X-SW-Cache/);
  assert.match(session, /session\.status === 401 \|\| session\.status === 403/);
  assert.match(session, /addEventListener\("online"/);

  const reporter = read("assets/error-reporter.js");
  new vm.Script(reporter, { filename: "assets/error-reporter.js" });
  assert.match(reporter, /rebeloReportError[\s\S]*navigator\.onLine === false/);
});

test("the Offline pill follows the browser and what pages report", async () => {
  const listeners = {};
  const classes = new Set();
  const button = { setAttribute() {}, removeAttribute() {}, addEventListener(type, action) { this[type] = action; } };
  const pill = {
    classList: { add: (name) => classes.add(name), remove: (name) => classes.delete(name), contains: (name) => classes.has(name), toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    querySelector: () => button,
  };
  const made = [{ setAttribute() {}, append() {} }, pill];
  const navigator = { onLine: true };
  const window = {};
  const source = read("investments/theme.js");
  vm.runInNewContext(source, {
    window, navigator, setTimeout: (action) => { action(); return 1; }, clearTimeout() {},
    // The family tree runs only the pill.
    location: { pathname: "/family-tree/" },
    document: { documentElement: { toggleAttribute() {} }, body: { append() {} }, createElement: () => made.shift() },
    addEventListener: (type, action) => { listeners[type] = action; },
  });
  const shown = () => classes.has("is-on");
  const { rebeloOffline } = window;
  assert.equal(made.length, 2, "nothing is built while online");

  navigator.onLine = false;
  listeners.offline();
  assert.ok(shown());
  assert.equal(button.hidden, true, "no Retry without something to retry");
  navigator.onLine = true;
  listeners.online();
  assert.ok(!shown());

  // A dropped request the browser hasn't noticed: only an answer clears it.
  let retries = 0;
  rebeloOffline.setOffline(true, { onRetry: async () => { retries += 1; rebeloOffline.setOffline(false); } });
  listeners.online();
  assert.ok(shown());
  assert.equal(button.hidden, false);
  await button.click();
  assert.equal(retries, 1);
  assert.ok(!shown());
});

test("every page with the Offline pill loads the same theme.js", () => {
  const pages = ["app/index.html", "investments/index.html", "tesla/index.html", "family-tree/index.html"];
  const versions = pages.map((page) => /\/investments\/theme\.js\?v=(\d+)/.exec(read(page))?.[1]);
  assert.ok(versions[0]);
  assert.equal(new Set(versions).size, 1, versions.join(", "));
});
