// The public archive is maintained in code. Never read or write device sessions or D1.
import { json } from "./investments/[[path]].js";
import { STARTER_TREE, MATERNAL_TREE } from "./family-tree-seed.js";

const CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=86400";
const PAYLOAD = JSON.stringify({ tree: STARTER_TREE, maternalTree: MATERNAL_TREE, editable: false });

// Fast deterministic 64-bit FNV-1a-style double hash for a static content ETag (computed once per isolate).
function computeEtag(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x85ebca6b);
  }
  return `"${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}"`;
}

const ETAG = computeEtag(PAYLOAD);

function matchesEtag(header, etag) {
  if (!header) return false;
  if (header.trim() === "*") return true;
  return header.split(",").some((tag) => tag.trim().replace(/^W\//, "") === etag);
}

const SECURITY_HEADERS = {
  "X-Robots-Tag": "noindex, nofollow, noarchive, nosnippet",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
};

export function onFamilyTreeRequest({ request }) {
  if (new URL(request.url).pathname.replace(/\/+$/, "") !== "/api/family-tree") {
    return json({ error: "Not found." }, 404);
  }
  if (request.method !== "GET") {
    return json({ error: "Read-only archive." }, 405, { Allow: "GET" });
  }
  const headers = {
    ...SECURITY_HEADERS,
    "Cache-Control": CACHE_CONTROL,
    ETag: ETAG,
  };
  if (matchesEtag(request.headers.get("If-None-Match"), ETAG)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(PAYLOAD, {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}
