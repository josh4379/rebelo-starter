import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { onFamilyTreeRequest } from "../functions/api/family-tree.js";

const call = (method, path = "", headers = {}) => onFamilyTreeRequest({
  request: new Request("https://example.com/api/family-tree" + path, { method, headers }),
});
const response = call("GET");
assert.equal(response.status, 200);
assert.equal(response.headers.get("Cache-Control"), "public, max-age=3600, stale-while-revalidate=86400");
const etag = response.headers.get("ETag");
assert.ok(etag && /^"[0-9a-f]{16}"$/.test(etag), `Expected strong ETag, got ${etag}`);

const notModified = call("GET", "", { "If-None-Match": etag });
assert.equal(notModified.status, 304);
assert.equal(notModified.headers.get("ETag"), etag);
assert.equal(notModified.headers.get("Cache-Control"), "public, max-age=3600, stale-while-revalidate=86400");
assert.equal(await notModified.text(), "");

const weakNotModified = call("GET", "", { "If-None-Match": `W/${etag}` });
assert.equal(weakNotModified.status, 304);

const staleTag = call("GET", "", { "If-None-Match": '"0000000000000000"' });
assert.equal(staleTag.status, 200);

const { tree, maternalTree, editable } = await response.json();
assert.equal(editable, false);
assert.equal(call("PUT").status, 405);
assert.equal(call("POST", "/reset").status, 404);

for (const [branch, parent, other] of [[tree, "fatherId", "motherId"], [maternalTree, "motherId", "fatherId"]]) {
  const people = new Map(branch.people.map(p => [p.id, p]));
  assert.equal(people.size, branch.people.length);
  const root = people.get(branch.rootId);
  assert.ok(people.has(root[parent]) && !root[other]);
  const artifacts = new Set(branch.artifacts.map(a => a.id));
  for (const p of people.values()) {
    for (const id of [p.fatherId, p.motherId, ...p.spouseIds || []]) if (id) assert.ok(people.has(id), id);
    for (const e of p.events || []) for (const id of e.artifactIds || []) assert.ok(artifacts.has(id), id);
  }
  for (const row of [...branch.stories, ...branch.chapters, ...branch.artifacts]) {
    if (row.artifactId) assert.ok(artifacts.has(row.artifactId), row.artifactId);
    for (const id of row.personIds || []) assert.ok(people.has(id), id);
  }
}

const { default: worker } = await import("../worker.js");
const env = { ASSETS: { fetch(request) {
  assert.equal(new URL(request.url).pathname, "/family-tree/");
  return new Response(readFileSync(new URL("../family-tree/index.html", import.meta.url), "utf8"), {
    headers: { "Content-Type": "text/html", "ETag": "base-page" },
  });
} } };
for (const suffix of ["mother", "mother/"]) {
  const page = await worker.fetch(new Request("https://example.com/family-tree/" + suffix), env, {});
  assert.equal(page.status, 200);
  assert.equal(page.headers.has("etag"), false);
  const html = await page.text();
  assert.ok(html.includes('property="og:title" content="Pennick Family Tree"'));
  assert.ok(html.includes('rel="canonical" href="https://example.com/family-tree/mother/"'));
  assert.ok(html.includes('property="og:image" content="https://example.com/family-tree/pennick-share.png?v=1"'));
  const schema = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.equal(schema.url, "https://example.com/family-tree/mother/");
  assert.equal(schema.name, "Pennick Family Tree");
  assert.ok(!html.includes("Rebelo"));
}
