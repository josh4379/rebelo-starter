// Cloudflare Worker entry for the personal hub, Financials, Tesla, and Family Tree.
// Static files are served from the repo root (see .assetsignore for what is
// kept private). /api/investments/*, /api/tesla/*, and /api/family-tree* go to
// their API handlers, /api/log takes error reports from the browser, and a
// one-minute timer finishes a Trading 212 sync or polls Tesla updates. Errors
// are kept in the D1 error log (functions/error-log.js) as well as logs.
import { onRequest, finishPendingSync } from "./functions/api/investments/[[path]].js";
import { onTeslaRequest, checkTeslaUpdates } from "./functions/api/tesla.js";
import { onFamilyTreeRequest } from "./functions/api/family-tree.js";
import { logError, handleBrowserReport } from "./functions/error-log.js";

export default {
  async fetch(request, env, ctx) {
    const waitUntil = (promise) => ctx.waitUntil(promise);
    const url = new URL(request.url);
    const { pathname } = url;
    try {
      if (pathname === "/") {
        return Response.redirect(`${url.origin}/app/`, 302);
      }
      if (pathname === "/financials" || pathname === "/financials/") {
        return Response.redirect(`${url.origin}/investments/`, 302);
      }
      if (pathname === "/api/log") return await handleBrowserReport(request, env, waitUntil);
      if (pathname === "/api/investments" || pathname.startsWith("/api/investments/")) {
        return await onRequest({ request, env, waitUntil });
      }
      if (pathname === "/api/tesla" || pathname.startsWith("/api/tesla/")) {
        return await onTeslaRequest({ request, env, waitUntil });
      }
      if (pathname === "/api/family-tree" || pathname.startsWith("/api/family-tree/")) {
        return await onFamilyTreeRequest({ request, env, waitUntil });
      }
      // Both sides use the same page. Keep the selected side in the browser URL.
      if (pathname === "/family-tree/mother/" || pathname === "/family-tree/mother") {
        url.pathname = "/family-tree/";
        const page = new Request(url, request);
        // The HTML differs from the base asset, including for non-JS link crawlers.
        for (const h of ["if-none-match", "if-modified-since", "range"]) page.headers.delete(h);
        const asset = await env.ASSETS.fetch(page);
        if (!asset.ok) return asset;
        const headers = new Headers(asset.headers);
        for (const h of ["etag", "last-modified", "content-length", "content-encoding"]) headers.delete(h);
        if (request.method === "HEAD") return new Response(null, { headers });
        const canonical = `${url.origin}/family-tree/mother/`;
        const description = "Explore the Pennick, Wright, Wilson and Hutchinson branches of the family tree.";
        // Keep the title, social cards, fallback text and JSON-LD in sync.
        const template = await asset.text();
        const baseDescription = template.match(/<meta name="description" content="([^"]+)"/)?.[1];
        const html = (baseDescription ? template.replaceAll(baseDescription, description) : template)
          .replaceAll("The Rebelo Family Tree", "Pennick Family Tree")
          .replace('property="og:site_name" content="The Rebelo"', 'property="og:site_name" content="Pennick Family"')
          .replace("https://your-domain.com/family-tree/pennick-share.png?v=1", `${url.origin}/family-tree/pennick-share.png?v=1`)
          .replaceAll("https://your-domain.com/family-tree/", canonical);
        return new Response(html, { headers });
      }
      const response = await env.ASSETS.fetch(request);
      if (response.status >= 500) {
        logError(env, waitUntil, { source: "site", message: `Static asset failed with ${response.status}`, path: pathname });
      }
      return response;
    } catch (error) {
      logError(env, waitUntil, { source: "worker", message: `Request failed: ${error?.message || error}`, error, path: `${request.method} ${pathname}` });
      return new Response("Something went wrong. Please try again.", { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(finishPendingSync(env)
      .then((results) => {
        // Status only: no credentials, account IDs or export links are logged.
        if (!results) return;
        const byAccount = results.status ? { main: results } : results;
        for (const [account, result] of Object.entries(byAccount)) {
          console.log("Scheduled sync", account, result.status, result.error || result.backfilling || "");
        }
      })
      .catch((error) => logError(env, null, { source: "cron", message: `Scheduled sync failed: ${error?.message || error}`, error })));

    ctx.waitUntil(checkTeslaUpdates(env)
      .then((result) => {
        if (!result || result.skipped) return;
        console.log("Scheduled Tesla check", result.status, result.notified ? "notified" : "", result.error || "");
      })
      .catch((error) => logError(env, null, { source: "cron", message: `Scheduled Tesla check failed: ${error?.message || error}`, error })));
  },
};
