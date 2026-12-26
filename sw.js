// Offline PWA Service Worker for the personal hub, Financials, Tesla, and Family Tree.
// Precaches the app shell and its static assets on install so installed PWAs
// open offline after a single visit, while never intercepting or caching APIs
// or .well-known endpoints.
"use strict";

const CACHE = "rebelo-shell-v3";
const NAV_TIMEOUT_MS = 2500;
const SHELL_REFRESH_MS = 5 * 60 * 1000;
let lastShellRefresh = 0;
let shellRefreshInFlight = null;

const PRECACHE_PAGES = [
  "/app/",
  "/investments/",
  "/tesla/",
  "/family-tree/",
];

const SLASH_PATHS = new Set([
  "/app",
  "/investments",
  "/tesla",
  "/family-tree",
  "/family-tree/mother",
]);

const HTML_PATHS = new Set([
  "/app",
  "/app/",
  "/investments",
  "/investments/",
  "/tesla",
  "/tesla/",
  "/family-tree",
  "/family-tree/",
  "/family-tree/mother",
  "/family-tree/mother/",
]);

const STATIC_EXT = /\.(?:js|css|woff2|webp|png|jpe?g|svg|ico|glb)$/i;
const STATIC_FILES = new Set(["/app/manifest.json", "/family-tree/regions.json"]);

function isExcluded(pathname) {
  return pathname.startsWith("/api/")
    || pathname.startsWith("/.well-known/")
    || pathname === "/sw.js";
}

function isCacheable(response) {
  return Boolean(response && response.ok && response.status === 200 && response.type === "basic");
}

function htmlCacheKey(pathname) {
  return SLASH_PATHS.has(pathname) ? `${pathname}/` : pathname;
}

function extractStaticAssets(html, pageUrl) {
  const found = [];
  const pattern = /(?:href|src)=["']([^"'#]+)["']/gi;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    let url;
    try {
      url = new URL(match[1], pageUrl);
    } catch {
      continue;
    }
    if (url.origin !== self.location.origin) continue;
    if (isExcluded(url.pathname)) continue;
    if (STATIC_EXT.test(url.pathname) || STATIC_FILES.has(url.pathname)) {
      found.push(url.href);
    }
  }
  return found;
}

async function precacheShell(skipPath = "") {
  const cache = await caches.open(CACHE);
  const assets = new Set();
  const skip = skipPath ? htmlCacheKey(skipPath) : "";
  await Promise.allSettled(PRECACHE_PAGES.map(async (page) => {
    if (skip && htmlCacheKey(page) === skip) return;
    const response = await fetch(page, { cache: "no-store", credentials: "same-origin" });
    if (!isCacheable(response)) return;
    const copy = response.clone();
    await cache.put(htmlCacheKey(page), response);
    const html = await copy.text();
    for (const asset of extractStaticAssets(html, new URL(page, self.location.origin))) {
      assets.add(asset);
    }
  }));
  await Promise.allSettled([...assets].map(async (assetUrl) => {
    if (await cache.match(assetUrl)) return;
    const response = await fetch(assetUrl, { credentials: "same-origin" });
    if (isCacheable(response)) await cache.put(assetUrl, response);
  }));
}

function refreshShellInBackground(skipPath) {
  const now = Date.now();
  if (shellRefreshInFlight || now - lastShellRefresh < SHELL_REFRESH_MS) return null;
  lastShellRefresh = now;
  const run = precacheShell(skipPath).catch(() => {}).finally(() => {
    if (shellRefreshInFlight === run) shellRefreshInFlight = null;
  });
  shellRefreshInFlight = run;
  return run;
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheShell().then(() => {
    lastShellRefresh = Date.now();
    return self.skipWaiting();
  }));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function withCacheHeader(response) {
  const headers = new Headers(response.headers);
  headers.set("X-SW-Cache", "1");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function networkFirstHtml(request, pathname, onFresh) {
  const cache = await caches.open(CACHE);
  const key = htmlCacheKey(pathname);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NAV_TIMEOUT_MS);
  try {
    const response = await fetch(request, { signal: controller.signal });
    clearTimeout(timer);
    if (isCacheable(response)) {
      cache.put(key, response.clone()).catch(() => {});
      onFresh?.();
      return response;
    }
    if (response.status >= 500) {
      const cached = await cache.match(key);
      if (cached) return withCacheHeader(cached);
    }
    return response;
  } catch {
    clearTimeout(timer);
    const cached = await cache.match(key);
    if (cached) return withCacheHeader(cached);
    throw new Error("Offline and no cached page available.");
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheable(response)) cache.put(request, response.clone()).catch(() => {});
  return response;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then((response) => {
      if (isCacheable(response)) cache.put(request, response.clone()).catch(() => {});
      return response;
    })
    .catch(() => null);
  if (cached) return cached;
  const fresh = await network;
  if (fresh) return fresh;
  throw new Error("Offline and asset not cached.");
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isExcluded(url.pathname)) return;

  if (request.mode === "navigate" || HTML_PATHS.has(url.pathname)) {
    event.respondWith(networkFirstHtml(request, url.pathname, () => {
      if (request.mode !== "navigate") return;
      const refresh = refreshShellInBackground(url.pathname);
      if (refresh) event.waitUntil?.(refresh);
    }));
    return;
  }

  if (STATIC_EXT.test(url.pathname) || STATIC_FILES.has(url.pathname)) {
    const immutable = url.searchParams.has("v") || url.pathname.includes("/fonts/");
    event.respondWith(immutable ? cacheFirst(request) : staleWhileRevalidate(request));
  }
});
