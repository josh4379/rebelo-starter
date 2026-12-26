// Sends browser errors to /api/log so they are kept in the site's error log.
// Catches uncaught errors, unhandled promise rejections, failed page resources
// (images, scripts, styles) and /api requests that fail or return a 5xx.
// Page code can report a caught error with window.rebeloReportError(error, where).
// Only the page path is sent, never its query string or hash.
(function () {
  "use strict";
  if (window.rebeloReportError) return;
  var ENDPOINT = "/api/log";
  var MAX_PER_PAGE = 20;
  var sent = 0;
  var queue = [];
  var seen = {};
  var timer = null;

  function text(value, length) {
    return String(value == null ? "" : value).slice(0, length);
  }

  // The page's own address can carry a query string or hash (view names,
  // tokens): stacks and locations keep only its path.
  function clean(value) {
    var here = location.href.split("#")[0];
    return String(value || "").split(here).join(location.pathname).split(location.origin).join("");
  }

  function flush() {
    timer = null;
    if (!queue.length) return;
    var body = JSON.stringify({ reports: queue.splice(0, 10) });
    var ok = false;
    try {
      // text/plain keeps sendBeacon simple; the server reads it as JSON.
      ok = navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "text/plain" }));
    } catch (e) { ok = false; }
    if (!ok && window.fetch && nativeFetch) {
      nativeFetch.call(window, ENDPOINT, { method: "POST", body: body, keepalive: true, credentials: "same-origin", headers: { "Content-Type": "text/plain" } }).catch(function () {});
    }
    if (queue.length) schedule();
  }

  function schedule() {
    if (!timer) timer = setTimeout(flush, 1500);
  }

  function report(kind, message, stack, source, level) {
    message = text(message, 300);
    if (!message) return;
    // "Script error." is a cross-origin script (e.g. analytics) hiding its details: nothing to act on.
    if (/^Script error\.?$/i.test(message)) return;
    var key = kind + "|" + message + "|" + (source || "");
    if (seen[key]) { seen[key].count += 1; return; }
    if (sent >= MAX_PER_PAGE) return;
    sent += 1;
    var item = {
      kind: kind,
      level: level || "error",
      message: message,
      stack: text(clean(stack), 1600),
      source: text(clean(source), 200),
      page: location.pathname,
      count: 1,
    };
    seen[key] = item;
    queue.push(item);
    schedule();
  }

  window.rebeloReportError = function (error, where) {
    if (!error || navigator.onLine === false) return;
    var message = error.message || String(error);
    report("caught", (where ? where + ": " : "") + clean(message), error.stack, "", "error");
  };

  window.addEventListener("error", function (event) {
    var target = event.target;
    // Resource load failures arrive on the element, not the window.
    if (target && target !== window && target.tagName) {
      if (navigator.onLine === false) return;
      var url = target.currentSrc || target.src || target.href || "";
      if (/^https?:/i.test(url) && url.indexOf(location.origin) !== 0) return;
      report("resource", "Could not load " + target.tagName.toLowerCase() + " " + text(url.replace(location.origin, "").split(/[?#]/)[0], 160), "", "", "warn");
      return;
    }
    var error = event.error;
    var where = event.filename ? event.filename + ":" + event.lineno + ":" + event.colno : "";
    report("uncaught", event.message || (error && error.message) || "Uncaught error", error && error.stack, where);
  }, true);

  window.addEventListener("unhandledrejection", function (event) {
    var reason = event.reason;
    if (reason && reason.name === "AbortError") return;
    var message = reason && reason.message ? reason.message : text(reason, 300);
    report("unhandled-rejection", message || "Unhandled promise rejection", reason && reason.stack, "");
  });

  // /api calls: network failures and server errors (4xx answers such as
  // "locked" are part of normal use and are not reported).
  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      var method = ((init && init.method) || (input && input.method) || "GET").toUpperCase();
      var path;
      try { path = new URL(url, location.href); } catch (e) { path = null; }
      var watched = path && path.origin === location.origin && path.pathname.indexOf("/api/") === 0 && path.pathname !== ENDPOINT;
      var request = nativeFetch.apply(this, arguments);
      if (!watched) return request;
      var label = method + " " + path.pathname;
      return request.then(function (response) {
        if (response.status >= 500) report("api", "API " + response.status + " " + label, "", "");
        return response;
      }, function (error) {
        if (!(error && error.name === "AbortError") && navigator.onLine !== false) {
          report("api", "API request failed " + label + ": " + (error && error.message), "", "", "warn");
        }
        throw error;
      });
    };
  }

  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "hidden") flush();
  });
})();
