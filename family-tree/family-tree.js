// The Rebelo family tree: fan chart and pedigree, artifacts, timeline, places,
// summary, search and downloads. Each side has its own read-only archive.
(() => {
  "use strict";

  const API = "/api/family-tree";
  let archives;
  const VIEWS = ["tree", "artifacts", "timeline", "places", "summary"];
  const $ = (id) => document.getElementById(id);
  const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");
  const phone = matchMedia("(max-width: 760px)");
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  const S = {
    tree: null, side: "father", motherOnly: false, view: "tree",
    chart: "fan", gens: 0, pedigreeGens: null, focus: null, wanted: null, selected: null,
    artifacts: "gallery", galleryZoom: 1, indexQuery: "",
    timeline: "stories", timelineZoom: 1,
    period: "", place: null, tab: "story",
  };
  let byId = new Map();
  let artById = new Map();
  let childrenOf = new Map();

  /* ---------- Text and HTML ---------- */

  const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);
  class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
  // Every value dropped into html`` is escaped unless it is itself html``.
  const part = (v) => v instanceof Raw ? v.s : Array.isArray(v) ? v.map(part).join("") : v === false || v == null ? "" : escapeHtml(v);
  const html = (strings, ...values) => new Raw(strings.reduce((out, s, i) => out + part(values[i - 1]) + s));
  const put = (el, markup) => { el.innerHTML = part(markup); return el; };
  const icon = (name, extra = "") => html`<svg class="i ${extra}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  const plural = (n, one, many = one + "s") => `${n.toLocaleString("en-GB")} ${n === 1 ? one : many}`;
  const fold = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  // Pictures come from this site or are embedded; anything else is dropped.
  const safeImg = (url) => typeof url === "string" && (/^\/(?!\/)/.test(url) || /^data:image\/(png|jpeg|webp|gif);base64,/.test(url)) ? url : "";


  /* ---------- People and dates ---------- */

  const fullName = (p) => [p.firstName, p.lastName].filter(Boolean).join(" ").trim() || "Unnamed";
  const shortName = (p) => p.firstName || p.lastName || "Unnamed";
  const initials = (p) => {
    const last = String(p.lastName || "").trim().split(/\s+/).pop();
    return ((p.firstName || "")[0] || "") + (last?.[0] || "") || "?";
  };
  const isPerson = (id) => byId.has(id);
  const yearOf = (date) => { const m = String(date ?? "").match(/(?:^|\D)(\d{3,4})(?!\d)/); return m ? Number(m[1]) : null; };
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const dateKey = (date) => {
    const text = fold(date);
    const m = text.match(/(\d{1,2})?\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*/);
    return (yearOf(date) || 0) * 10000 + (m ? (MONTHS.indexOf(m[2]) + 1) * 100 + Number(m[1] || 0) : 0);
  };
  function lifespan(p) {
    const b = p.birthDate, d = p.deathDate;
    const y = (v) => String(v).replace(/^\d{1,2}\s+[A-Za-z]+\s+(?=\d)/, "");
    const keep = (s) => s.replace(/(c\.|Born|Died|before|after) /g, "$1\u00a0");
    if (b && d) return keep( `${y(b)} – ${y(d)}`);
    if (b) return keep(`Born ${y(b)}`);
    return d ? keep(`Died ${y(d)}`) : "";
  }
  const birthName = (p) => p.maidenName && fold(p.maidenName) !== fold(p.lastName) ? `née ${p.maidenName}` : "";
  const spouses = (p) => (p.spouseIds || []).map((id) => byId.get(id)).filter(Boolean);
  const parents = (p) => [byId.get(p.fatherId), byId.get(p.motherId)].filter(Boolean);
  const kids = (p) => childrenOf.get(p.id) || [];
  function siblings(p) {
    const out = new Set();
    for (const parent of parents(p)) for (const k of kids(parent)) if (k !== p) out.add(k);
    return [...out];
  }

  // Life events, with a birth or death added from the person's own dates when
  // no event records it.
  function lifeEvents(p) {
    const list = (p.events || []).map((e) => ({ ...e }));
    const has = (type) => list.some((e) => fold(e.type) === type);
    if (!has("birth") && (p.birthDate || p.birthPlace)) list.push({ id: `${p.id}-birth`, type: "Birth", title: "Born", date: p.birthDate, place: p.birthPlace });
    if (!has("death") && (p.deathDate || p.deathPlace)) list.push({ id: `${p.id}-death`, type: "Death", title: "Died", date: p.deathDate, place: p.deathPlace });
    return list.sort((a, b) => eventKey(a) - eventKey(b));
  }
  // An event only has a year on the timeline when its date gives one.
  const eventYear = (e) => yearOf(e.date);
  const eventKey = (e) => dateKey(e.date) || (fold(e.type) === "birth" ? -1 : (Number(e.year) || 9999) * 10000);

  function indexTree() {
    const t = S.tree;
    for (const key of ["people", "artifacts", "stories", "places", "chapters"]) if (!Array.isArray(t[key])) t[key] = [];
    byId = new Map(t.people.map((p) => [p.id, p]));
    artById = new Map(t.artifacts.map((a) => [a.id, a]));
    childrenOf = new Map();
    for (const p of t.people) {
      for (const parent of new Set([p.fatherId, p.motherId])) {
        if (!isPerson(parent)) continue;
        if (!childrenOf.has(parent)) childrenOf.set(parent, []);
        childrenOf.get(parent).push(p);
      }
    }
    if (!isPerson(t.rootId)) t.rootId = t.people[0].id;
    places = buildPlaces();
    map.pinScale = null;
  }

  function artifactsOf(p) {
    const fromEvents = new Set((p.events || []).flatMap((e) => e.artifactIds || []));
    return S.tree.artifacts.filter((a) => (a.personIds || []).includes(p.id) || fromEvents.has(a.id));
  }

  /* ---------- Relationships ---------- */

  // Distance up to every ancestor, and which parent the shortest line leaves by.
  function ancestry(id) {
    const seen = new Map([[id, { d: 0, side: "" }]]);
    let level = [id];
    for (let d = 1; level.length; d++) {
      const next = [];
      for (const at of level) {
        const p = byId.get(at);
        for (const [parent, side] of [[p.fatherId, "Paternal"], [p.motherId, "Maternal"]]) {
          if (!isPerson(parent) || seen.has(parent)) continue;
          seen.set(parent, { d, side: seen.get(at).side || side });
          next.push(parent);
        }
      }
      level = next;
    }
    return seen;
  }
  const ordinal = (n) => n + (n % 100 > 10 && n % 100 < 14 ? "th" : ["th", "st", "nd", "rd"][n % 10] || "th");
  const greats = (n) => n <= 0 ? "" : n === 1 ? "great-" : `${ordinal(n)} great-`;
  const capital = (s) => s ? s[0].toUpperCase() + s.slice(1) : s;
  const byGender = (p, m, f, x) => p.gender === "M" ? m : p.gender === "F" ? f : x;

  function bloodRelation(p, up) {
    const mine = ancestry(p.id);
    let best = null;
    for (const [id, { d }] of mine) {
      const r = up.get(id);
      if (r && (!best || r.d + d < best.r + best.p)) best = { r: r.d, p: d, side: r.side };
    }
    if (!best) return "";
    const { r, p: down, side } = best;
    if (!r && !down) return "Root of the tree";
    if (!down) {
      if (r === 1) return byGender(p, "Father", "Mother", "Parent");
      return `${side} ${greats(r - 2)}${byGender(p, "grandfather", "grandmother", "grandparent")}`;
    }
    if (!r) return capital(down === 1 ? byGender(p, "son", "daughter", "child") : greats(down - 2) + byGender(p, "grandson", "granddaughter", "grandchild"));
    if (r === 1 && down === 1) {
      const root = byId.get(S.tree.rootId);
      const half = root.fatherId && root.motherId && p.fatherId && p.motherId && (root.fatherId !== p.fatherId || root.motherId !== p.motherId);
      return (half ? "Half-" : "") + (half ? byGender(p, "brother", "sister", "sibling") : byGender(p, "Brother", "Sister", "Sibling"));
    }
    if (r === 1) return capital((down > 2 ? greats(down - 2) : "") + byGender(p, "nephew", "niece", "nephew or niece"));
    if (down === 1) return `${side} ${greats(r - 2)}${byGender(p, "uncle", "aunt", "aunt or uncle")}`;
    const degree = Math.min(r, down) - 1, removed = Math.abs(r - down);
    return `${ordinal(degree)} cousin${removed ? ` ${removed === 1 ? "once" : removed === 2 ? "twice" : removed + " times"} removed` : ""}`;
  }
  const relationCache = new Map();
  function relation(p) {
    if (relationCache.has(p.id)) return relationCache.get(p.id);
    if (!relationCache.up) relationCache.up = ancestry(S.tree.rootId);
    let out = bloodRelation(p, relationCache.up);
    if (!out) {
      for (const s of spouses(p)) {
        const theirs = bloodRelation(s, relationCache.up);
        if (!theirs) continue;
        const word = byGender(p, "Husband", "Wife", "Spouse");
        out = s.id === S.tree.rootId ? word : `${word} of ${shortName(s)}`;
        break;
      }
    }
    relationCache.set(p.id, out);
    return out;
  }
  // Lines of descent from the root up to a person (at most `max`).
  function pathsToRoot(id, max = 100) {
    const above = new Set();
    const mark = [id];
    while (mark.length) { const at = mark.pop(); if (above.has(at)) continue; above.add(at); for (const k of childrenOf.get(at) || []) mark.push(k.id); }
    const out = [];
    const walk = (at, trail) => {
      if (out.length >= max || !above.has(at) || trail.includes(at)) return;
      const line = [...trail, at];
      if (at === id) { out.push(line); return; }
      const p = byId.get(at);
      if (p.fatherId) walk(p.fatherId, line);
      if (p.motherId && p.motherId !== p.fatherId) walk(p.motherId, line);
    };
    walk(S.tree.rootId, []);
    return out;
  }

  /* ---------- Pan and zoom ---------- */

  // Drag, wheel, trackpad and pinch over one element. x/y are the screen
  // position of the content's origin, k its scale.
  class PanZoom {
    constructor(el, { min = .1, max = 8, onChange, settle }) {
      Object.assign(this, { el, min, max, onChange, settle, x: 0, y: 0, k: 1, moved: false, pointers: new Map(), raf: 0 });
      el.addEventListener("pointerdown", (e) => this.down(e));
      el.addEventListener("pointermove", (e) => this.move(e));
      for (const type of ["pointerup", "pointercancel"]) el.addEventListener(type, (e) => this.up(e));
      el.addEventListener("click", (e) => { if (this.moved) { e.stopPropagation(); e.preventDefault(); } }, true);
      el.addEventListener("wheel", (e) => {
        e.preventDefault();
        const step = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
        const [px, py] = this.local(e);
        this.zoomAt(px, py, this.k * Math.exp(-clamp(step, -120, 120) * (e.ctrlKey ? .011 : .0022)));
      }, { passive: false });
      // Desktop Safari reports a trackpad pinch as gesture events.
      let from = 1;
      el.addEventListener("gesturestart", (e) => { e.preventDefault(); from = this.k; });
      el.addEventListener("gesturechange", (e) => {
        e.preventDefault();
        if (!this.pointers.size) this.zoomAt(...this.local(e), from * e.scale);
      });
    }
    local(e) { const r = this.el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
    stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
    // Keep input precise, but paint only the latest position once per display frame.
    queuePaint() {
      if (!this.paint) this.paint = requestAnimationFrame(() => this.apply());
    }
    apply() {
      cancelAnimationFrame(this.paint);
      this.paint = 0;
      this.settle?.(this);
      this.onChange(this);
    }
    set(x, y, k) { this.stop(); this.x = x; this.y = y; this.k = clamp(k, this.min, this.max); this.apply(); }
    zoomAt(px, py, k) {
      this.stop();
      k = clamp(k, this.min, this.max);
      const f = k / this.k;
      this.x = px - (px - this.x) * f; this.y = py - (py - this.y) * f; this.k = k;
      this.queuePaint();
    }
    down(e) {
      if (e.button) return;
      this.stop();
      if (!this.pointers.size) { this.moved = false; this.speed = null; }
      this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY });
      if (this.pointers.size === 2) {
        this.bounds = this.el.getBoundingClientRect();
        this.speed = null;
      }
    }
    move(e) {
      const p = this.pointers.get(e.pointerId);
      if (!p) return;
      const dx = e.clientX - p.x, dy = e.clientY - p.y;
      if (!this.moved) {
        if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < 6 && this.pointers.size < 2) return;
        this.moved = true;
        this.el.classList.add("is-dragging");
        // Captured only now, so a plain tap still reaches the thing under it.
        for (const id of this.pointers.keys()) { try { this.el.setPointerCapture(id); } catch { /* already lifted */ } }
      }
      if (this.pointers.size === 1) {
        p.x = e.clientX; p.y = e.clientY;
        this.x += dx; this.y += dy;
        const now = e.timeStamp, dt = Math.max(1, now - (this.speed?.t ?? now - 16));
        const mix = (a, b) => a * .6 + b * .4;
        this.speed = { t: now, vx: mix(this.speed?.vx ?? 0, dx / dt), vy: mix(this.speed?.vy ?? 0, dy / dt) };
        this.queuePaint();
      } else {
        // Measure before moving either finger so the first pinch delta isn't lost.
        if (this.pointers.size === 2) {
          const [a, b] = this.pointers.values();
          const distance = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
          p.x = e.clientX; p.y = e.clientY;
          const cx = (a.x + b.x) / 2 - this.bounds.left, cy = (a.y + b.y) / 2 - this.bounds.top;
          this.x += dx / 2; this.y += dy / 2;
          this.zoomAt(cx, cy, this.k * Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)) / distance);
        } else {
          p.x = e.clientX; p.y = e.clientY;
        }
      }
    }
    up(e) {
      if (!this.pointers.delete(e.pointerId)) return;
      if (this.pointers.size) return;
      this.el.classList.remove("is-dragging");
      const s = this.speed;
      if (e.type === "pointerup" && this.moved && s && e.timeStamp - s.t < 60 && Math.hypot(s.vx, s.vy) > .25 && !reduceMotion.matches) {
        this.glide({ x: this.x + s.vx * 170, y: this.y + s.vy * 170, k: this.k }, 480);
      }
    }
    glide(to, ms = 620) {
      this.stop();
      to = { ...to, k: clamp(to.k, this.min, this.max) };
      if (reduceMotion.matches || document.hidden) { this.set(to.x, to.y, to.k); return; }
      const from = { x: this.x, y: this.y, k: this.k }, t0 = performance.now();
      const zooming = Math.abs(Math.log(to.k / from.k)) > .01;
      const step = (now) => {
        const t = clamp((now - t0) / ms, 0, 1), e = 1 - Math.pow(1 - t, 3);
        const k = zooming ? from.k * Math.pow(to.k / from.k, e) : to.k;
        const u = zooming ? (k - from.k) / (to.k - from.k) : e;
        this.x = from.x + (to.x - from.x) * u; this.y = from.y + (to.y - from.y) * u; this.k = k;
        this.apply();
        this.raf = t < 1 ? requestAnimationFrame(step) : 0;
      };
      this.raf = requestAnimationFrame(step);
    }
    step(f) {
      const c = this.centre?.() || { x: this.el.clientWidth / 2, y: this.el.clientHeight / 2 };
      const k = clamp(this.k * f, this.min, this.max), r = k / this.k;
      this.glide({ x: c.x - (c.x - this.x) * r, y: c.y - (c.y - this.y) * r, k }, 260);
    }
  }

  /* ---------- Chart ---------- */

  const SVG = "http://www.w3.org/2000/svg";
  const HUB = 82;
  const SPREAD = 105 * Math.PI / 180; // the fan reaches this far either side of up
  const MAX_GEN = 20;
  const chart = { nodes: [], kin: [], bounds: null, view: null, labels: [], byPerson: new Map() };
  const measurer = document.createElement("canvas").getContext("2d");
  function textWidth(text, size, font = "serif") {
    measurer.font = font === "serif" ? `600 ${size}px "Cormorant Garamond", Georgia, serif` : `400 ${size}px Inter, system-ui, sans-serif`;
    return measurer.measureText(text).width;
  }
  // Shrinks text to fit, then shortens it.
  function fitText(text, size, room, font, least = size * .62) {
    let w = textWidth(text, size, font);
    if (w > room) { size = Math.max(least, size * room / w); w = textWidth(text, size, font); }
    if (w > room) { while (text.length > 1 && textWidth(text + "…", size, font) > room) text = text.slice(0, -1).trimEnd(); text += "…"; }
    return { text, size: Math.round(size * 100) / 100 };
  }
  const el = (name, attrs = {}, parent) => {
    const node = document.createElementNS(SVG, name);
    for (const k in attrs) if (attrs[k] != null) node.setAttribute(k, attrs[k]);
    parent?.appendChild(node);
    return node;
  };
  const quadrant = (g, i) => g < 2 ? (i ? 2 : 0) : Math.floor(i / 2 ** (g - 2));

  // Everyone in the chart by position: generation g, slot i (father 2i, mother
  // 2i + 1). A missing parent leaves an open slot.
  // Generations asked for, 0 for all of them. A pedigree opens on the nearest
  // few, or its cards would stand too far apart to follow.
  const wantedGens = () => S.chart === "fan" ? S.gens : S.pedigreeGens ?? (phone.matches ? 4 : 5);
  function chartNodes() {
    const limit = wantedGens() || MAX_GEN;
    // Generation by generation, so a very large tree is cut short evenly. An
    // ancestor on several lines appears once for each of them.
    const nodes = [{ p: byId.get(S.focus || S.tree.rootId), g: 0, i: 0, child: null, role: null, below: null }];
    const inLine = (n, id) => { for (let at = n; at; at = at.below) if (at.p.id === id) return true; return false; };
    // The pedigree draws a repeated ancestor's own line once, where it is nearest.
    const drawn = new Set();
    for (let at = 0; at < nodes.length && nodes.length < 6000; at++) {
      const n = nodes[at];
      if (n.p && S.chart === "pedigree") { if (drawn.has(n.p.id)) { n.again = true; continue; } drawn.add(n.p.id); }
      if (!n.p) continue;
      if (n.g + 1 >= limit) { n.more = parents(n.p).length > 0; continue; }
      for (const [side, role] of [[0, "fatherId"], [1, "motherId"]]) {
        const parent = byId.get(n.p[role]), next = { g: n.g + 1, i: n.i * 2 + side, child: n.p, role, below: n };
        if (parent && !inLine(n, parent.id)) nodes.push({ ...next, p: parent });
      }
    }
    // Someone asked for by name is always in, however far out they sit.
    if (S.wanted && !S.focus && !nodes.some((n) => n.p?.id === S.wanted)) {
      let below = nodes[0];
      for (const id of pathsToRoot(S.wanted, 1)[0]?.slice(1) || []) {
        const side = below.p.fatherId === id ? 0 : 1, g = below.g + 1, i = below.i * 2 + side;
        let n = nodes.find((m) => m.p && m.g === g && m.i === i);
        if (!n) nodes.push(n = { p: byId.get(id), g, i, child: below.p, role: side ? "motherId" : "fatherId", below });
        below = n;
      }
    }
    return nodes;
  }
  function fullDepth() { let d = 1; const seen = ancestry(S.focus || S.tree.rootId); for (const { d: at } of seen.values()) d = Math.max(d, at + 1); return Math.min(d, MAX_GEN); }
  const depthOf = (nodes) => nodes.reduce((d, n) => n.p ? Math.max(d, n.g + 1) : d, 1);

  const polar = (r, a) => [r * Math.sin(a), -r * Math.cos(a)];
  const f1 = (n) => Math.round(n * 100) / 100;
  const f4 = (n) => Math.round(n * 10000) / 10000;
  function sector(r0, r1, a0, a1) {
    const big = a1 - a0 > Math.PI ? 1 : 0;
    const [ax, ay] = polar(r1, a0), [bx, by] = polar(r1, a1), [cx, cy] = polar(r0, a1), [dx, dy] = polar(r0, a0);
    return `M${f4(ax)} ${f4(ay)}A${f4(r1)} ${f4(r1)} 0 ${big} 1 ${f4(bx)} ${f4(by)}L${f4(cx)} ${f4(cy)}A${f4(r0)} ${f4(r0)} 0 ${big} 0 ${f4(dx)} ${f4(dy)}Z`;
  }
  const arc = (r, a0, a1) => { const [x0, y0] = polar(r, a0), [x1, y1] = polar(r, a1); return `M${f1(x0)} ${f1(y0)}A${f1(r)} ${f1(r)} 0 ${a1 - a0 > Math.PI ? 1 : 0} 1 ${f1(x1)} ${f1(y1)}`; };

  // Only highlight a milestone explicitly recorded against a named source.
  const milestone = (p) => p.sources?.find((s) => s.title && s.detail && s.milestone)?.milestone;
  function nodeGroup(n, parent) {
    const label = [fullName(n.p), n.label, lifespan(n.p)].filter(Boolean).join(", ");
    const g = el("g", { class: `node${n.again ? " again" : ""}`, role: "button", tabindex: "0", "aria-label": label }, parent);
    const highlight = milestone(n.p);
    if (highlight) {
      g.classList.add("milestone");
      g.setAttribute("aria-label", label + ", " + highlight);
    }
    g.dataset.person = n.p.id;
    if (!chart.byPerson.has(n.p.id)) chart.byPerson.set(n.p.id, []);
    chart.byPerson.get(n.p.id).push(n);
    n.el = g;
    return g;
  }
  function portrait(parent, p, cx, cy, r) {
    const src = safeImg(p.avatarUrl);
    if (!src) return false;
    const id = `clip-${chart.clip++}`;
    el("circle", { cx, cy, r }, el("clipPath", { id }, chart.defs));
    el("image", { href: src, x: f1(cx - r), y: f1(cy - r), width: r * 2, height: r * 2, preserveAspectRatio: "xMidYMid slice", "clip-path": `url(#${id})` }, parent);
    return true;
  }

  // The centre person's own household, drawn on the open side of the chart: each
  // spouse with the children they share, then any children with no spouse here.
  function household(p) {
    const born = (k) => dateKey(k.birthDate) || 1e9;
    const rest = new Set([...kids(p)].filter((k) => k !== p).sort((a, b) => born(a) - born(b)));
    const child = (k) => { rest.delete(k); return { p: k, kids: [], label: byGender(k, "son", "daughter", "child") }; };
    const mates = [...new Set(spouses(p))].filter((m) => m !== p)
      .map((m) => ({ p: m, mate: true, label: byGender(m, "husband", "wife", "spouse"), kids: [...rest].filter((k) => k.fatherId === m.id || k.motherId === m.id).map(child) }));
    return [...mates, ...[...rest].map(child)];
  }
  const kinLines = (p) => [[p.firstName || "Unnamed", "serif", ""], [p.firstName ? p.lastName : "", "serif", "surname"], [lifespan(p) || birthName(p), "sans", "small"]].filter((l) => l[0]);
  // Two linked rings where a marriage line crosses.
  function rings(parent, x, y, s = 1) {
    const g = el("g", { class: "rings" }, parent);
    el("circle", { cx: f1(x), cy: f1(y), r: f1(11 * s), class: "gap" }, g);
    for (const side of [-1, 1]) el("circle", { cx: f1(x + side * 3.6 * s), cy: f1(y), r: f1(5.6 * s) }, g);
    return g;
  }

  // Beneath the hub: a couple's marriage hangs on the centre line, the spouse to
  // one side of it (under the ancestors, where there is room) and the children
  // below. Without that single marriage, everyone hangs straight from the hub.
  const householdScale = (root) => root.id === S.tree.rootId ? .85 : 1;
  function drawFanKin(world, root, reach, side) {
    const tops = chart.kin = household(root.p);
    if (!tops.length) return null;
    // A deep fan leaves a wide wedge open here, so its portraits can be larger.
    const s = clamp(reach / 1150, 1, 1.5) * householdScale(root.p), cell = 138 * s, R = 42 * s;
    const links = el("g", {}, world), cards = el("g", {}, world);
    const box = { x0: 0, x1: 0, y0: 0, y1: 0 };
    const portraitAt = (n, x, y) => {
      const lines = kinLines(n.p), sizes = { "": 21 * s, surname: 16.5 * s, small: 11 * s };
      const foot = y + R + 5 * s + lines.reduce((h, l) => h + sizes[l[2]] * 1.12, 2 * s);
      n.centre = [x, (y - R + foot) / 2]; n.foot = foot;
      const g = nodeGroup(n, cards), w = cell - 10 * s;
      el("rect", { x: f1(x - w / 2), y: f1(y), width: f1(w), height: f1(foot - y + 6 * s), rx: f1(16 * s), class: "hit" }, g);
      el("circle", { cx: f1(x), cy: f1(y), r: f1(R), class: "frame" }, g);
      if (!portrait(g, n.p, f1(x), f1(y), f1(R - 4 * s))) {
        el("circle", { cx: f1(x), cy: f1(y), r: f1(R - 4 * s), class: "mono" }, g);
        el("text", { x: f1(x), y: f1(y + R * .23), "text-anchor": "middle", "font-size": f1(R * .72), class: "mono-text" }, g).textContent = initials(n.p);
      }
      const names = el("g", {}, g);
      let ty = y + R + 2 * s;
      for (const [str, font, cls] of lines) {
        const t = fitText(str, sizes[cls], w, font);
        ty += sizes[cls] * 1.12 + (cls === "small" ? 2 * s : 0);
        el("text", { x: f1(x), y: f1(ty), "text-anchor": "middle", "font-size": t.size, class: cls }, names).textContent = t.text;
      }
      chart.labels.push({ el: names, size: 21 * s });
      box.x0 = Math.min(box.x0, x - w / 2); box.x1 = Math.max(box.x1, x + w / 2); box.y1 = Math.max(box.y1, foot + 8 * s);
    };
    // Down from one point, across to each place, and down again.
    const drop = (from, y0, x, y1, bar) => el("path", { d: from === x ? `M${f1(x)} ${f1(y0)}V${f1(y1)}` : `M${f1(from)} ${f1(y0)}V${f1(bar)}H${f1(x)}V${f1(y1)}`, class: "link" }, links);
    const wide = (n) => Math.max(1, n.kids.length) * cell;
    const edge = HUB - 7;
    if (tops.length === 1 && tops[0].kids.length) {
      const [n] = tops, y = edge + 48 * s;
      n.link = el("path", { d: `M0 ${f1(edge)}V${f1(y)}H${f1(side * (cell - R))}`, class: "link" }, links);
      portraitAt(n, side * cell, y);
      // A lone child fits beside the spouse; more of them need the row below.
      const row = n.kids.length > 1 ? n.foot + 34 * s : y + 38 * s;
      n.kids.forEach((k, i) => {
        const kx = (i - (n.kids.length - 1) / 2) * cell;
        k.link = drop(0, y, kx, row, row - 13 * s);
        portraitAt(k, kx, row + R);
      });
      n.rings = rings(links, 0, y, s);
      return box;
    }
    const gap = 44 * s, top = edge + gap + (tops.length > 1 ? 14 * s : 0);
    let x = -tops.reduce((w, n) => w + wide(n), 0) / 2;
    for (const n of tops) {
      n.x = x + wide(n) / 2; x += wide(n);
      n.link = drop(0, edge, n.x, top, edge + 14 * s);
      portraitAt(n, n.x, top + R);
      if (n.mate) n.rings = rings(links, n.x, top - gap / 2, s);
    }
    const row = Math.max(...tops.map((n) => n.foot)) + 34 * s;
    for (const n of tops) n.kids.forEach((k, i) => {
      const kx = n.x + (i - (n.kids.length - 1) / 2) * cell;
      k.link = drop(n.x, n.foot + 8 * s, kx, row, row - 13 * s);
      portraitAt(k, kx, row + R);
    });
    return box;
  }

  function drawFan(world, nodes) {
    const last = Math.max(...nodes.map((n) => n.g), S.gens ? S.gens - 1 : 0);
    const inner = [0], outer = [HUB];
    for (let g = 1; g <= last; g++) {
      const people = nodes.filter((n) => n.g === g && n.p);
      // Reserve room for the portrait above the curved name and dates.
      const hasPortrait = g <= 3 && people.some((n) => safeImg(n.p.avatarUrl));
      const wide = !people.length ? 48 : hasPortrait ? 156 : g === 1 ? 92 : g === 2 ? 112 : g === 3 ? 108 : 132;
      inner[g] = outer[g - 1]; outer[g] = outer[g - 1] + wide;
    }
    const segs = el("g", {}, world), text = el("g", {}, world);
    const span = (g, i) => { const w = 2 * SPREAD / 2 ** g; return [-SPREAD + i * w, -SPREAD + (i + 1) * w]; };

    chart.labels = [];
    for (const n of nodes) {
      const { p, g, i } = n;
      if (!g) continue;
      const [a0, end] = span(g, i), r0 = inner[g], r1 = outer[g], rm = (r0 + r1) / 2;
      const peers = n.peers || [];
      const a1 = end - Math.min(.78, peers.length * .32), am = (a0 + a1) / 2;
      peers.forEach((peer, j) => {
        const step = (end - a1) / peers.length, start = a1 + j * step, angle = start + step / 2;
        peer.centre = polar(rm + 10, angle);
        const group = nodeGroup(peer, segs);
        el("path", { d: sector(r0 + 20, r1, start, start + step), class: `seg q${quadrant(g, i)}`, "fill-opacity": .75 }, group);
        const name = fitText(shortName(peer.p), Math.min(17, step * r0 * .75), r1 - r0 - 32, "serif");
        const [x, y] = peer.centre;
        const label = el("text", { transform: `translate(${x} ${y}) rotate(${angle * 180 / Math.PI - 90})`, y: name.size * .3, "text-anchor": "middle", "font-size": name.size }, group);
        label.textContent = name.text;
        chart.labels.push({ el: label, size: name.size });
      });
      n.centre = polar(rm, am);
      n.reach = r1 - r0 + (a1 - a0) * r1;
      const box = nodeGroup(n, segs);
      el("path", { d: sector(r0, r1, a0, a1), class: `seg q${quadrant(g, i)}`, "fill-opacity": p ? f1(Math.max(.34, 1 - (g - 1) * .1)) : null }, box);
      const thick = (a1 - a0) * rm;
      // A seam of fixed width would swallow a slice thinner than itself.
      if (thick < 24) { box.firstChild.style.vectorEffect = "none"; box.firstChild.style.strokeWidth = f4(thick * .06); }
      const lab = el("g", {}, box);
      let least = 99;
      if (g <= 3) {
        // Curved along the ring, first name outermost.
        const lines = [[p.firstName || "Unnamed", g === 1 ? 25 : g === 2 ? 22 : 19, "serif", ""], [p.firstName ? p.lastName : "", g === 1 ? 16 : 14.5, "serif", "surname"], [g > 1 ? lifespan(p) : "", 10, "sans", "small"]].filter((l) => l[0]);
        const heights = lines.map((l) => l[1] * 1.08), total = heights.reduce((a, b) => a + b, 0);
        let r = rm + total / 2;
        if (safeImg(p.avatarUrl)) {
          const pr = 31;
          const [cx, cy] = polar(r1 - pr - 12, am);
          if (r1 - r0 > pr * 2 + total + 14) { portrait(lab, p, f1(cx), f1(cy), pr); r = r1 - pr * 2 - 17; }
        }
        lines.forEach(([str, size, font, cls], n2) => {
          r -= heights[n2];
          const base = r + heights[n2] * .24;
          const t = fitText(str, size, (a1 - a0) * base * .9, font);
          const id = `arc-${g}-${i}-${n2}`;
          el("path", { id, d: arc(base, a0, a1) }, chart.defs);
          const node = el("text", { class: cls, "font-size": t.size, "text-anchor": "middle" }, lab);
          el("textPath", { href: `#${id}`, startOffset: "50%" }, node).textContent = t.text;
          least = Math.min(least, font === "serif" ? t.size : 99);
        });
      } else {
        // Reading outwards along the radius, never upside down.
        // Set at 16 and scaled down, as browsers round very small type.
        const size = Math.min(16, thick * .52), scale = size / 16;
        const [x, y] = n.centre, deg = am * 180 / Math.PI + (am < 0 ? 90 : -90);
        const dates = thick > 34 ? lifespan(p) : "";
        const t = fitText(fullName(p), 16, (r1 - r0 - 14) / scale, "serif", 11);
        const holder = el("g", { transform: `translate(${f4(x)} ${f4(y)}) rotate(${f4(deg)}) scale(${scale.toFixed(6)})` }, lab);
        el("text", { "text-anchor": "middle", y: f1(dates ? -1 : t.size * .3), "font-size": t.size }, holder).textContent = t.text;
        if (dates) el("text", { "text-anchor": "middle", y: f1(t.size * .85), "font-size": f1(t.size * .66), class: "small" }, holder).textContent = dates;
        least = t.size * scale;
      }
      chart.labels.push({ el: lab, size: least });
    }

    const root = nodes[0];
    root.centre = [0, 0];
    const hub = nodeGroup(root, text);
    el("circle", { r: HUB - 7, class: "hub seg" }, hub);
    if (!portrait(hub, root.p, 0, -24, 28)) {
      el("circle", { cy: -24, r: 28, class: "mono" }, hub);
      el("text", { y: -16.5, "text-anchor": "middle", "font-size": 22, class: "mono-text" }, hub).textContent = initials(root.p);
    }
    const first = fitText(root.p.firstName || "Unnamed", 19, 122, "serif");
    el("text", { y: 24, "text-anchor": "middle", "font-size": first.size }, hub).textContent = first.text;
    const surname = fitText(root.p.lastName || "", 15, 104, "serif");
    el("text", { y: 41, "text-anchor": "middle", "font-size": surname.size, class: "surname" }, hub).textContent = surname.text;

    let x0 = -HUB, x1 = HUB, y0 = -HUB, y1 = HUB;
    for (const n of nodes) {
      if (!n.g) continue;
      const [a0, a1] = span(n.g, n.i), r = outer[n.g];
      for (const a of [a0, a1, ...[-Math.PI / 2, 0, Math.PI / 2].map((turn) => clamp(turn, a0, a1))]) { const [x, y] = polar(r, a); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    }
    const kin = drawFanKin(world, root, outer[last], nodes.some((n) => n.role === "motherId" && n.g === 1) || nodes.length === 1 ? 1 : -1);
    if (kin) { x0 = Math.min(x0, kin.x0); x1 = Math.max(x1, kin.x1); y1 = Math.max(y1, kin.y1); }
    return { x0, y0, x1, y1 };
  }

  function drawPedigree(world, nodes) {
    // Ancestors climb the page on a phone and run to the right on a wide screen.
    const tall = stageBox().w < 700;
    const W = tall ? 118 : 214, H = tall ? 104 : 66, gapMain = tall ? 46 : 70, gapCross = tall ? 12 : 16;
    const main = (tall ? H : W) + gapMain, cross = (tall ? W : H) + gapCross;
    const key = (g, i) => `${g}:${i}`, at = new Map(nodes.map((n) => [key(n.g, n.i), n]));
    const links = el("g", {}, world), cards = el("g", {}, world);
    let cursor = 0;
    const place = (n) => {
      const up = [at.get(key(n.g + 1, n.i * 2)), at.get(key(n.g + 1, n.i * 2 + 1))].filter(Boolean);
      const from = cursor;
      up.forEach(place);
      if (up.length) {
        n.c = (up[0].c + up[up.length - 1].c) / 2;
        cursor = Math.max(cursor, from + cross);
      } else { n.c = cursor + cross / 2; cursor += cross; }
    };
    place(nodes[0]);
    const xy = (n) => tall ? [n.c, -n.g * main] : [n.g * main, n.c];
    let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    chart.labels = [];
    for (const n of nodes) {
      const [x, y] = xy(n);
      if (n.g) {
        const child = at.get(key(n.g - 1, Math.floor(n.i / 2))), [px, py] = xy(child);
        const d = tall
          ? `M${f1(px)} ${f1(py - H / 2)}V${f1(py - H / 2 - gapMain / 2)}H${f1(x)}V${f1(y + H / 2)}`
          : `M${f1(px + W / 2)} ${f1(py)}H${f1(px + W / 2 + gapMain / 2)}V${f1(y)}H${f1(x - W / 2)}`;
        n.link = el("path", { d, class: "link" }, links);
      }
      card(n, x, y);
      n.peers?.forEach((peer, j) => {
        // Keep the two sibling groups outside the space between the parents.
        const offset = (n.i ? -1 : 1) * (j + 1) * cross;
        // Join siblings on the grandparents’ side of the card. Only the
        // parent’s card connects down to the root.
        if (nodes.some(parent => parent.below === n) && parents(n.p).every(parent => parents(peer.p).includes(parent))) {
          const d = tall
            ? `M${x - offset} ${y - H / 2}v${-gapMain / 2}h${offset}`
            : `M${x + W / 2} ${y - offset}h${gapMain / 2}v${offset}`;
          el("path", { d, class: "link" }, links);
        }
        card(peer, tall ? x - offset : x, tall ? y : y - offset);
      });
    }
    // Spouses stand beside the first card in its own generation, and children one
    // generation the other way, joined to the marriage they come from.
    const kin = chart.kin = household(nodes[0].p), root = nodes[0].c;
    const kinScale = householdScale(nodes[0].p);
    const halfMain = (tall ? H : W) / 2, halfCross = (tall ? W : H) / 2, ringGap = 42;
    const point = (m, c) => tall ? [c, -m] : [m, c], path = (...pts) => "M" + pts.map((p) => point(...p).map(f1).join(" ")).join("L");
    const groups = [{ from: root, m: -halfMain, kids: kin.filter((n) => !n.mate) }];
    kin.filter((n) => n.mate).forEach((n, i) => {
      const side = i % 2 ? -1 : 1, c = root + side * (Math.floor(i / 2) + 1) * (2 * halfCross + ringGap), near = c - side * halfCross;
      n.link = el("path", { d: path([0, near - side * ringGap], [0, near]), class: "link" }, links);
      n.union = near - side * ringGap / 2;
      groups.push({ from: n.union, m: 0, kids: n.kids });
      card(n, ...point(0, c - side * halfCross * (1 - kinScale)), kinScale);
    });
    const born = groups.filter((g) => g.kids.length).sort((a, b) => a.from - b.from), count = born.reduce((n, g) => n + g.kids.length, 0);
    let c = (born.length === 1 ? born[0].from : root) - (count - 1) / 2 * cross;
    born.forEach((g, i) => g.kids.forEach((k) => {
      const bar = -halfMain - gapMain / 2 + (i - (born.length - 1) / 2) * 8;
      k.link = el("path", { d: path([g.m, g.from], [bar, g.from], [bar, c], [halfMain - main, c]), class: "link" }, links);
      card(k, ...point(-main + halfMain * (1 - kinScale), c), kinScale);
      c += cross;
    }));
    for (const n of kin) if (n.mate) n.rings = rings(links, ...point(0, n.union));

    function card(n, cx, cy, scale = 1) {
      n.centre = [cx, cy];
      n.reach = W * scale;
      const w = W * scale, h = H * scale;
      x0 = Math.min(x0, cx - w / 2); x1 = Math.max(x1, cx + w / 2); y0 = Math.min(y0, cy - h / 2); y1 = Math.max(y1, cy + h / 2);
      const box = nodeGroup(n, cards);
      if (scale !== 1) box.setAttribute("transform", `translate(${cx * (1 - scale)} ${cy * (1 - scale)}) scale(${scale})`);
      el("rect", { x: f1(cx - W / 2), y: f1(cy - H / 2), width: W, height: H, rx: 16, class: "card" }, box);
      if (n.more) el("text", { x: f1(tall ? cx + W / 2 - 15 : cx + W / 2 - 12), y: f1(tall ? cy - H / 2 + 20 : cy + 5), "text-anchor": "middle", "font-size": 16, class: "plus" }, box).textContent = tall ? "↑" : "›";
      const r = tall ? 17 : 22, ax = tall ? cx : cx - W / 2 + 33, ay = tall ? cy - H / 2 + 27 : cy;
      if (!portrait(box, n.p, f1(ax), f1(ay), r)) {
        el("circle", { cx: f1(ax), cy: f1(ay), r, class: n.g ? `q${quadrant(n.g, n.i)}` : "mono", "fill-opacity": .75 }, box);
        el("text", { x: f1(ax), y: f1(ay + r * .27), "text-anchor": "middle", "font-size": r * .82, class: "mono-text" }, box).textContent = initials(n.p);
      }
      const tx = tall ? cx : cx - W / 2 + 66, anchor = tall ? "middle" : "start", room = tall ? W - 16 : W - 78, dates = lifespan(n.p) || (n.g == null ? birthName(n.p) : "");
      const lines = [[n.p.firstName || "Unnamed", 17.5, "serif", ""], [n.p.firstName ? n.p.lastName : "", 14.5, "serif", "surname"], [dates, 10.5, "sans", "small"]].filter((l) => l[0]);
      let ty = tall ? cy - H / 2 + 62 : cy - (lines.length - 1) * 8 + 4;
      for (const [str, size, font, cls] of lines) {
        const t = fitText(str, size, room, font);
        el("text", { x: f1(tx), y: f1(ty), "text-anchor": anchor, "font-size": t.size, class: cls }, box).textContent = t.text;
        ty += tall ? 16 : 16.5;
      }
    }
    return { x0, y0, x1, y1 };
  }

  function drawChart() {
    const world = $("chart-world");
    world.textContent = "";
    chart.clip = 0; chart.byPerson = new Map();
    chart.defs = el("defs", {}, world);
    chart.nodes = chartNodes();
    // Direct ancestry stays in chart.nodes. Siblings share the parent’s level
    // without acquiring a descent edge to the root or changing generation counts.
    chart.tree = S.tree;
    for (const n of chart.nodes) {
      if (n.g === 1 && n.below.p.id === S.tree.rootId) {
        n.peers = siblings(n.p).map(p => ({ p, label: relation(p) }));
      }
    }
    chart.depth = depthOf(chart.nodes);
    chart.bounds = S.chart === "fan" ? drawFan(world, chart.nodes) : drawPedigree(world, chart.nodes);
    // Deep generations are thin slices: allow zooming in until their names can be read.
    chart.view.max = clamp(15 / chart.labels.reduce((least, l) => Math.min(least, l.size), 15), 8, 600);
    markChart();
    showLabels(true);
    chart.baseScale = 0;
    clearTimeout(chart.redraw);
  }
  // The person open in the drawer, and the line that joins them to the centre.
  function markChart() {
    const on = S.selected, line = new Set();
    for (const n of on ? chart.byPerson.get(on) || [] : []) for (let g = n.g, i = n.i; g >= 0; g--, i >>= 1) line.add(`${g}:${i}`);
    for (const n of chart.nodes) {
      const inLine = line.has(`${n.g}:${n.i}`);
      n.el?.classList.toggle("is-on", !!n.p && n.p.id === on);
      n.el?.classList.toggle("is-path", inLine);
      n.link?.classList.toggle("is-path", inLine);
      for (const peer of n.peers || []) peer.el.classList.toggle("is-on", peer.p.id === on);
    }
    let through = false;
    const mark = (n) => {
      const mine = n.p.id === on, below = n.kids.map(mark).includes(true);
      n.el.classList.toggle("is-on", mine);
      n.el.classList.toggle("is-path", mine || below);
      n.link.classList.toggle("is-path", mine || below);
      n.rings?.classList.toggle("is-path", mine || below);
      return mine || below;
    };
    for (const n of chart.kin) through = mark(n) || through;
    if (through) chart.nodes[0].el.classList.add("is-path");
    // Raised, so its outline isn't covered by the segments beside it.
    for (const n of chart.byPerson.get(on) || []) if (n.g) n.el.parentNode.appendChild(n.el);
  }
  let labelScale = 0;
  // On a very large tree only what is on screen is drawn.
  function cull(v) {
    if (chart.nodes.length < 500) return;
    const W = innerWidth, H = innerHeight;
    for (const n of chart.nodes) {
      if (!n.el || !n.g) continue;
      const r = n.reach * v.k, x = n.centre[0] * v.k + v.x, y = n.centre[1] * v.k + v.y;
      const off = x + r < 0 || x - r > W || y + r < 0 || y - r > H;
      if (off !== n.off) { n.off = off; n.el.style.display = off ? "none" : ""; }
    }
  }
  function showLabels(force) {
    const k = chart.view?.k || 1;
    if (!force && Math.abs(Math.log(k / labelScale)) < .05) return;
    labelScale = k;
    for (const l of chart.labels) {
      const hidden = l.size * k < 3.6;
      if (l.hidden !== hidden) { l.hidden = hidden; l.el.style.display = hidden ? "none" : ""; }
    }
  }

  // The part of the window not covered by the floating buttons or the drawer.
  function stageBox(padding = 0) {
    const w = innerWidth, h = innerHeight;
    const top = phone.matches ? 72 : 84, bottom = phone.matches ? 124 : 86;
    const right = !$("drawer").hidden && !phone.matches ? 464 : 0;
    const side = phone.matches ? 12 : 28;
    return { x: side + padding, y: top + padding, w: Math.max(120, w - right - side * 2 - padding * 2), h: Math.max(120, h - top - bottom - padding * 2) };
  }
  function fitChart(animate = true) {
    const b = chart.bounds, s = stageBox();
    let k = Math.min(s.w / (b.x1 - b.x0), s.h / (b.y1 - b.y0), 1.25);
    // A pedigree is a page to move around, not a picture: keep its cards readable.
    if (S.chart === "pedigree") k = Math.max(k, phone.matches ? .62 : .5);
    chart.view.min = Math.min(k * .7, .5);
    const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
    let x = s.x + s.w / 2 - cx * k, y = s.y + s.h / 2 - cy * k;
    if (S.chart === "pedigree") {
      const [rx, ry] = chart.nodes[0].centre;
      if ((b.x1 - b.x0) * k > s.w) x = b.x1 - b.x0 > 0 && phone.matches ? s.x + s.w / 2 - rx * k : s.x - b.x0 * k;
      if ((b.y1 - b.y0) * k > s.h) y = phone.matches ? s.y + s.h - b.y1 * k : s.y + s.h / 2 - ry * k;
    }
    chart.view[animate ? "glide" : "set"](...(animate ? [{ x, y, k }] : [x, y, k]));
  }
  function centreOn(id) {
    let n = chart.byPerson.get(id)?.[0];
    if (!n && !S.focus && pathsToRoot(id, 1).length) { S.wanted = id; if (S.chart === "fan") S.gens = 0; drawChart(); renderTools(); n = chart.byPerson.get(id)?.[0]; }
    if (!n) { S.focus = id === S.tree.rootId ? null : id; S.gens = 0; drawChart(); renderTools(); n = chart.nodes[0]; }
    if (n === chart.nodes[0]) { fitChart(); return; }
    const s = stageBox(), label = chart.labels.find((l) => n.el.contains(l.el));
    const wanted = S.chart === "fan" ? clamp(17 / (label?.size || 17), .9, chart.view.max) : 1;
    const k = Math.max(wanted, Math.min(chart.view.k, wanted * 1.6));
    chart.view.glide({ x: s.x + s.w / 2 - n.centre[0] * k, y: s.y + s.h / 2 - n.centre[1] * k, k }, 760);
  }

  function setupChart() {
    const surface = $("view-tree"), world = $("chart-world"), tip = $("tooltip");
    function paintChart(v) {
      chart.baseScale = v.k; chart.baseX = v.x; chart.baseY = v.y;
      $("chart").style.transform = "";
      world.setAttribute("transform", `translate(${f1(v.x)} ${f1(v.y)}) scale(${v.k.toFixed(5)})`);
      showLabels();
    }
    chart.view = new PanZoom(surface, {
      min: .1, max: 14,
      settle: (v) => {
        const b = chart.bounds, s = stageBox();
        if (!b) return;
        // Some of the chart always stays in sight.
        const keep = (at, lo, hi, a, size) => clamp(at, a + size * .35 - hi * v.k, a + size * .65 - lo * v.k);
        v.x = keep(v.x, b.x0, b.x1, s.x, s.w); v.y = keep(v.y, b.y0, b.y1, s.y, s.h);
      },
      onChange: (v) => {
        // Move the rendered SVG between scale changes. Rebase periodically and
        // after input stops, so text and non-scaling strokes stay sharp.
        const layer = $("chart"), ratio = v.k / chart.baseScale;
        clearTimeout(chart.redraw);
        if (!chart.baseScale || ratio > 2 || ratio < .5) {
          paintChart(v);
        } else {
          layer.style.transform = `translate(${v.x - chart.baseX * ratio}px, ${v.y - chart.baseY * ratio}px) scale(${ratio})`;
          chart.redraw = setTimeout(() => paintChart(v), 100);
        }
        cull(v);
        if (S.view === "tree") showZoom(v.k);
        if (!tip.hidden) tip.hidden = true;
      },
    });
    chart.view.centre = () => { const s = stageBox(); return { x: s.x + s.w / 2, y: s.y + s.h / 2 }; };
    const activate = (node) => {
      if (node.dataset.person) openPerson(node.dataset.person);
    };
    surface.addEventListener("click", (e) => { const node = e.target.closest(".node"); if (node) activate(node); else if ($("drawer").hidden && S.selected) { S.selected = null; markChart(); } });
    surface.addEventListener("keydown", (e) => {
      const node = e.target.closest?.(".node");
      if (node && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); activate(node); }
    });
    surface.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse" || e.buttons) { if (!tip.hidden) tip.hidden = true; return; }
      const node = e.target.closest?.(".node");
      tip.hidden = !node;
      if (!node) return;
      const p = byId.get(node.dataset.person);
      tip.textContent = p ? [fullName(p), lifespan(p), milestone(p)].filter(Boolean).join(" · ") : node.getAttribute("aria-label");
      const w = tip.offsetWidth;
      tip.style.transform = `translate(${clamp(e.clientX - w / 2, 8, innerWidth - w - 8)}px, ${Math.max(8, e.clientY - 46)}px)`;
    });
    surface.addEventListener("pointerleave", () => { tip.hidden = true; });
  }

  /* ---------- Shared pieces ---------- */

  const avatar = (p, size = "") => {
    const src = safeImg(p.avatarUrl);
    return html`<span class="avatar ${size}" aria-hidden="true">${src ? html`<img src="${src}" alt="">` : initials(p)}</span>`;
  };
  const personChip = (p) => html`<button type="button" class="chip" data-person="${p.id}">${avatar(p)}${fullName(p)}</button>`;
  const personRow = (p, detail = relation(p)) => html`<button type="button" class="person-row" data-person="${p.id}">${avatar(p)}<span><b>${fullName(p)}</b><small>${[detail, lifespan(p)].filter(Boolean).join(" · ")}</small></span>${icon("right")}</button>`;
  const docLinks = (ids) => (ids || []).map((id) => artById.get(id)).filter(Boolean)
    .map((a) => html`<button type="button" class="doc-link" data-artifact="${a.id}">${icon("doc")}<span>${a.title}</span></button>`);
  const thumbSrc = (a) => safeImg(a.thumbUrl) || safeImg(a.imageUrl);
  const thumbRow = (list) => html`<div class="thumbs">${list.map((a) => html`<button type="button" data-artifact="${a.id}" aria-label="${a.title}"><img src="${thumbSrc(a)}" alt="" loading="lazy" draggable="false"></button>`)}</div>`;

  let toastTimer;
  function toast(message) {
    const t = $("toast");
    t.textContent = message;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3600);
  }

  let menuEl = null, menuAnchor = null;
  function closeMenu(refocus) {
    if (!menuEl) return;
    menuEl.remove(); menuEl = null;
    menuAnchor.setAttribute("aria-expanded", "false");
    if (refocus) menuAnchor.focus();
  }
  function openMenu(anchor, items) {
    const again = menuEl && menuAnchor === anchor;
    closeMenu();
    if (again) return;
    menuAnchor = anchor;
    menuEl = document.createElement("div");
    menuEl.className = "menu";
    menuEl.setAttribute("role", "menu");
    put(menuEl, items.filter(Boolean).map((it, i) => it === "-" ? html`<hr>`
      : it.status ? html`<p class="status">${icon("check")}${it.status}</p>`
      : it.href ? html`<a role="menuitem" href="${it.href}">${it.icon ? icon(it.icon) : ""}${it.label}</a>`
      : html`<button type="button" role="${"on" in it ? "menuitemradio" : "menuitem"}" ${"on" in it ? html`aria-checked="${String(!!it.on)}"` : ""} data-n="${i}">${it.icon ? icon(it.icon) : ""}${it.label}${it.on ? icon("check", "tick") : ""}</button>`));
    const list = items.filter(Boolean);
    menuEl.addEventListener("click", (e) => {
      const b = e.target.closest("[data-n]");
      if (!b) return;
      closeMenu(true);
      list[Number(b.dataset.n)].run();
    });
    document.body.append(menuEl);
    const a = anchor.getBoundingClientRect(), m = menuEl.getBoundingClientRect();
    menuEl.style.left = `${clamp(a.left + a.width / 2 > innerWidth / 2 ? a.right - m.width : a.left, 12, innerWidth - m.width - 12)}px`;
    if (a.top > innerHeight / 2) menuEl.style.bottom = `${innerHeight - a.top + 8}px`; else menuEl.style.top = `${a.bottom + 8}px`;
    anchor.setAttribute("aria-expanded", "true");
    menuEl.querySelector("[role^=menuitem]")?.focus({ preventScroll: true });
  }

  /* ---------- Drawer ---------- */

  let drawerReturn = null;
  function showDrawer(markup, label) {
    const d = $("drawer");
    if (d.hidden) drawerReturn = document.activeElement;
    put(d, markup);
    d.setAttribute("aria-label", label);
    d.classList.remove("is-scrolled");
    d.classList.toggle("is-place", !!S.place);
    d.style.transform = "";
    const wasHidden = d.hidden;
    d.hidden = false; $("scrim").hidden = false;
    document.body.classList.add("has-drawer");
    const body = d.querySelector(".drawer-body");
    body.addEventListener("scroll", () => d.classList.toggle("is-scrolled", body.scrollTop > 70), { passive: true });
    if (wasHidden) d.focus({ preventScroll: true });
  }
  function closeDrawer() {
    const d = $("drawer");
    if (d.hidden) return;
    d.hidden = true; $("scrim").hidden = true;
    document.body.classList.remove("has-drawer");
    S.selected = null; S.place = null;
    markChart(); drawPins(true);
    writeHash();
    if (drawerReturn?.isConnected) drawerReturn.focus({ preventScroll: true });
  }
  // On a phone the sheet can be pulled down by its top edge.
  function setupSheet() {
    const d = $("drawer");
    let from = null;
    d.addEventListener("pointerdown", (e) => { if (phone.matches && e.target.closest(".drawer-bar") && !e.target.closest("button")) { from = e.clientY; d.setPointerCapture(e.pointerId); } });
    d.addEventListener("pointermove", (e) => { if (from !== null) d.style.transform = `translateY(${Math.max(0, e.clientY - from)}px)`; });
    const end = (e) => {
      if (from === null) return;
      const by = e.clientY - from;
      from = null;
      d.style.transform = "";
      if (e.type === "pointerup" && by > 90) closeDrawer();
    };
    d.addEventListener("pointerup", end);
    d.addEventListener("pointercancel", end);
  }

  function openPerson(id, tab = "story") {
    const p = byId.get(id);
    if (!p) return;
    S.selected = id; S.place = null; S.tab = tab;
    const highlight = milestone(p);
    showDrawer(html`
      <div class="drawer-bar">
        <span class="mini">${avatar(p)}<span>${fullName(p)}</span></span>
        <button type="button" class="icon-btn" data-act="person-menu" aria-label="More" aria-haspopup="menu" aria-expanded="false">${icon("more")}</button>
        <button type="button" class="icon-btn" data-act="close-drawer" aria-label="Close">${icon("close")}</button>
      </div>
      <div class="drawer-body">
        <div class="person-head">${avatar(p, "lg")}<div><h2>${fullName(p)}</h2><p>${[relation(p), birthName(p), lifespan(p)].filter(Boolean).join(" · ")}</p></div></div>
        ${highlight ? html`<p class="milestone-note"><span aria-hidden="true">★</span> ${highlight}</p>` : ""}
        <div class="split">
          <button type="button" class="btn primary" data-act="show-in-tree">${icon("fan")}Show in tree</button>
        </div>
        <div class="tabs" role="tablist">${["story", "family", "sources", "notes"].map((t) => html`<button type="button" role="tab" id="tab-${t}" aria-controls="person-panel" data-ptab="${t}" aria-selected="${String(t === tab)}" tabindex="${t === tab ? 0 : -1}">${capital(t)}</button>`)}</div>
        <div id="person-panel" role="tabpanel" aria-labelledby="tab-${tab}">${personPanel(p, tab)}</div>
      </div>`, fullName(p));
    markChart(); drawPins(true);
    writeHash();
  }
  function setPersonTab(tab) {
    S.tab = tab;
    const p = byId.get(S.selected);
    put($("person-panel"), personPanel(p, tab)).setAttribute("aria-labelledby", `tab-${tab}`);
    for (const b of $("drawer").querySelectorAll("[data-ptab]")) { const on = b.dataset.ptab === tab; b.setAttribute("aria-selected", String(on)); b.tabIndex = on ? 0 : -1; }
  }
  function personPanel(p, tab) {
    if (tab === "family") {
      const group = (label, list) => list.length ? html`<p class="group-label">${label}</p><ul class="rows">${list.map((q) => html`<li>${personRow(q)}</li>`)}</ul>` : "";
      const any = parents(p).length + spouses(p).length + kids(p).length;
      return html`${group("Parents", parents(p))}${group(spouses(p).length > 1 ? "Spouses" : "Spouse", spouses(p))}${group("Children", kids(p))}${group("Siblings", siblings(p))}${any ? "" : html`<p class="empty">No family linked yet</p>`}`;
    }
    if (tab === "sources") {
      return p.sources?.length ? html`<ul class="rows">${p.sources.map((s) => html`<li class="source"><b>${s.title}</b><p class="prose">${s.detail}</p></li>`)}</ul>` : html`<p class="empty">No sources yet</p>`;
    }
    if (tab === "notes") return p.notes ? html`<p class="prose parsed">${p.notes}</p>` : html`<p class="empty">No notes yet</p>`;
    const arts = artifactsOf(p), events = lifeEvents(p), root = byId.get(S.tree.rootId);
    const paths = p.id === root.id ? [] : pathsToRoot(p.id);
    return html`
      ${paths.length ? html`<button type="button" class="path-toggle" data-act="path" aria-expanded="false">${icon("path")}${paths.length > 1 ? `${paths.length > 99 ? "99+" : paths.length} family paths` : "Family path"} to ${shortName(root)}${icon("right")}</button>
        <div class="path-list" hidden>${paths.sort((a, b) => a.length - b.length).slice(0, 8).map((line) => html`<div class="chips">${line.map((id, n) => html`${n ? icon("right") : ""}${personChip(byId.get(id))}`)}</div>`)}</div>` : ""}
      ${p.bio ? html`<p class="prose">${p.bio}</p>` : ""}
      ${""}
      ${arts.length ? html`<div class="section-head"><h3>Artifacts</h3><span>${plural(arts.length, "image")}</span></div>${thumbRow(arts)}` : ""}
      ${events.length ? html`<div class="section-head"><h3>Life events</h3></div>` : ""}
      <ol class="events">${events.map((e) => html`<li><p class="when">${[e.date, e.place].filter((v, n, all) => v && all.indexOf(v) === n).join(" · ")}</p><h4>${e.title || e.type}</h4>${e.description ? html`<p class="prose">${e.description}</p>` : ""}${docLinks(e.artifactIds)}</li>`)}</ol>`;
  }

  /* ---------- Artifacts ---------- */

  function renderArtifacts() {
    const v = $("view-artifacts"), list = S.tree.artifacts;
    if (!list.length) { put(v, html`<p class="empty">No artifacts yet</p>`); return; }
    if (S.artifacts === "gallery") {
      put(v, html`<div class="gallery">${list.map((a) => html`<button type="button" class="piece" data-artifact="${a.id}"><span class="sheet"><img src="${thumbSrc(a)}" alt="" loading="lazy" draggable="false"></span><b>${a.title}</b><small>${a.date}</small></button>`)}</div>`);
      sizeGallery();
      return;
    }
    put(v, html`<div class="index"><label class="field-search">${icon("search")}<input type="search" id="index-query" placeholder="Search artifacts" aria-label="Search artifacts" autocomplete="off" value="${S.indexQuery}"></label><ul class="rows" id="index-rows"></ul></div>`);
    $("index-query").addEventListener("input", (e) => { S.indexQuery = e.target.value; indexRows(); });
    indexRows();
  }
  function indexRows() {
    const words = fold(S.indexQuery).split(/\s+/).filter(Boolean);
    const list = S.tree.artifacts.filter((a) => {
      const text = fold([a.title, a.date, a.source, a.summary, a.place, a.parsedText, ...(a.personIds || []).map((id) => byId.get(id)).filter(Boolean).map(fullName)].join(" "));
      return words.every((w) => text.includes(w));
    });
    put($("index-rows"), list.length ? list.map((a) => html`<li><button type="button" class="index-row" data-artifact="${a.id}"><span class="thumb"><img src="${thumbSrc(a)}" alt="" loading="lazy"></span><span><b>${a.title}</b><small>${a.source}</small></span><time>${a.date}</time></button></li>`) : html`<li><p class="empty">Nothing matches</p></li>`);
  }
  function sizeGallery() {
    const g = $("view-artifacts").querySelector(".gallery");
    g?.style.setProperty("--tile", `${Math.round((phone.matches ? 138 : 240) * S.galleryZoom)}px`);
  }

  /* ---------- Lightbox ---------- */

  const lb = { i: 0, info: true, parsed: false, callout: -1, view: null, w: 1, h: 1 };
  function openArtifact(id) {
    const i = S.tree.artifacts.findIndex((a) => a.id === id);
    if (i < 0) return;
    const box = $("lightbox");
    lb.i = i; lb.info = true; lb.parsed = false; lb.callout = -1;
    if (!box.open) box.showModal();
    drawLightbox();
    writeHash();
  }
  function drawLightbox() {
    const list = S.tree.artifacts, a = list[lb.i], box = $("lightbox");
    const pad = (n) => String(n).padStart(Math.max(2, String(list.length).length), "0");
    box.classList.toggle("has-info", lb.info);
    put(box, html`
      <div class="lb-bar"><p>${pad(lb.i + 1)} / ${pad(list.length)}</p>
        <button type="button" class="icon-btn" data-lb="info" aria-label="Details" aria-pressed="${String(lb.info)}">${icon("info")}</button>
        <button type="button" class="icon-btn" data-lb="close" aria-label="Close">${icon("close")}</button></div>
      <div class="lb-stage" id="lb-stage"><div class="lb-sheet" id="lb-sheet"><img src="${safeImg(a.imageUrl) || thumbSrc(a)}" alt="${a.title}" draggable="false"></div>
        ${list.length > 1 ? html`<button type="button" class="lb-nav prev" data-lb="prev" aria-label="Previous artifact">${icon("left")}</button><button type="button" class="lb-nav next" data-lb="next" aria-label="Next artifact">${icon("right")}</button>` : ""}</div>
      <div class="lb-foot"><div><b>${a.title}</b></div>
        <div class="pill zoom"><button type="button" data-lb="out" aria-label="Zoom out">${icon("minus")}</button><output id="lb-zoom">100%</output><button type="button" data-lb="in" aria-label="Zoom in">${icon("plus")}</button></div></div>
      ${lb.info ? html`<aside class="lb-info" id="lb-info" aria-label="Artifact details"></aside>` : ""}`);
    drawInfo();
    const stage = $("lb-stage"), sheet = $("lb-sheet"), img = sheet.querySelector("img");
    lb.view = new PanZoom(stage, {
      min: 1, max: 9,
      settle: (v) => {
        const w = lb.w * v.k, h = lb.h * v.k, W = stage.clientWidth, H = stage.clientHeight;
        v.x = w <= W ? (W - w) / 2 : clamp(v.x, W * .5 - w, W * .5);
        v.y = h <= H ? (H - h) / 2 : clamp(v.y, H * .5 - h, H * .5);
      },
      onChange: (v) => {
        sheet.style.transform = `translate(${f1(v.x)}px, ${f1(v.y)}px) scale(${v.k.toFixed(4)})`;
        const mark = sheet.querySelector(".lb-mark");
        if (mark) mark.style.transform = `scale(${1 / v.k})`;
        showZoom(v.k, $("lb-zoom"));
      },
    });
    const ready = () => { if (img.isConnected) fitSheet(); };
    if (img.complete && img.naturalWidth) ready(); else img.addEventListener("load", ready, { once: true });
    stage.addEventListener("dblclick", (e) => {
      if (e.target.closest("button")) return;
      const [px, py] = lb.view.local(e), v = lb.view, k = v.k > 1.4 ? 1 : 2.6, f = k / v.k;
      v.glide({ x: px - (px - v.x) * f, y: py - (py - v.y) * f, k }, 360);
    });
    for (const n of [1, -1]) { const near = list[(lb.i + n + list.length) % list.length]; if (safeImg(near.imageUrl)) new Image().src = near.imageUrl; }
  }
  function fitSheet() {
    const stage = $("lb-stage"), sheet = $("lb-sheet"), img = sheet?.querySelector("img");
    if (!img?.naturalWidth) return;
    const gutter = phone.matches ? 16 : 76;
    const s = Math.min((stage.clientWidth - gutter * 2) / img.naturalWidth, (stage.clientHeight - 24) / img.naturalHeight, 1.6);
    lb.w = img.naturalWidth * s; lb.h = img.naturalHeight * s;
    sheet.style.width = `${lb.w}px`; sheet.style.height = `${lb.h}px`;
    lb.view.set(0, 0, 1);
    if (lb.callout >= 0) showCallout(lb.callout);
  }
  function drawInfo() {
    const info = $("lb-info"), a = S.tree.artifacts[lb.i];
    if (!info) return;
    if (lb.parsed) {
      put(info, html`<button type="button" class="text-btn" data-lb="parsed">${icon("left")}Back to artifact</button><h2>Parsed text</h2><p class="prose parsed">${a.parsedText}</p>`);
      info.scrollTop = 0;
      return;
    }
    const people = (a.personIds || []).map((id) => byId.get(id)).filter(Boolean), place = findPlace(a.place);
    put(info, html`<p class="when">${a.date}</p><h2>${a.title}</h2><p class="prose">${a.summary}</p>
      ${a.callouts?.length ? html`<div class="callouts">${a.callouts.map((c, n) => html`<button type="button" data-callout="${n}" aria-pressed="${String(n === lb.callout)}">${icon("target")}<span>${c.label}<small>${c.note}</small></span></button>`)}</div>` : ""}
      ${a.parsedText ? html`<section><span class="when">Parsed text</span><p class="prose clip">${a.parsedText}</p><button type="button" class="text-btn" data-lb="parsed">Show full text${icon("right")}</button></section>` : ""}
      ${a.source ? html`<section><span class="when">Source</span><p class="prose">${a.source}</p></section>` : ""}
      ${a.place ? html`<section><span class="when">Place</span>${place ? html`<button type="button" class="text-btn" data-lb-place="${place.id}">${icon("pin")}${a.place}</button>` : html`<p class="prose">${a.place}</p>`}</section>` : ""}
      ${people.length ? html`<section><h3>Linked people</h3><ul>${people.map((p) => html`<li>${personRow(p)}</li>`)}</ul></section>` : ""}`);
  }
  function showCallout(n) {
    const c = S.tree.artifacts[lb.i].callouts?.[n], stage = $("lb-stage"), sheet = $("lb-sheet");
    if (!c) return;
    lb.callout = n;
    for (const b of $("lightbox").querySelectorAll("[data-callout]")) b.setAttribute("aria-pressed", String(Number(b.dataset.callout) === n));
    const cx = clamp(Number(c.x) || 0, 0, 100) / 100 * lb.w, cy = clamp(Number(c.y) || 0, 0, 100) / 100 * lb.h, k = clamp(Number(c.zoom) || 2, 1, 9);
    sheet.querySelector(".lb-mark")?.remove();
    const mark = document.createElement("span");
    mark.className = "lb-mark";
    mark.style.left = `${cx}px`; mark.style.top = `${cy}px`;
    mark.style.transform = `scale(${1 / lb.view.k})`;
    mark.addEventListener("animationend", () => mark.remove());
    sheet.append(mark);
    lb.view.glide({ x: stage.clientWidth / 2 - cx * k, y: stage.clientHeight / 2 - cy * k, k }, 800);
  }
  function stepArtifact(by) {
    const n = S.tree.artifacts.length;
    lb.i = (lb.i + by + n) % n; lb.parsed = false; lb.callout = -1;
    drawLightbox();
    writeHash();
    $("lightbox").querySelector(`[data-lb="${by > 0 ? "next" : "prev"}"]`)?.focus();
  }
  function setupLightbox() {
    const box = $("lightbox");
    box.addEventListener("click", (e) => {
      const call = e.target.closest("[data-callout]"), at = e.target.closest("[data-lb]"), where = e.target.closest("[data-lb-place]"), who = e.target.closest("[data-person]");
      if (call) { showCallout(Number(call.dataset.callout)); return; }
      if (who) { box.close(); openPerson(who.dataset.person); return; }
      if (where) { box.close(); setView("places", false, sideFor("places", where.dataset.lbPlace)); openPlace(where.dataset.lbPlace, true); return; }
      switch (at?.dataset.lb) {
        case "close": box.close(); break;
        case "prev": stepArtifact(-1); break;
        case "next": stepArtifact(1); break;
        case "in": lb.view.step(1.5); break;
        case "out": lb.view.step(1 / 1.5); break;
        case "parsed": lb.parsed = !lb.parsed; drawInfo(); $("lb-info").querySelector("[data-lb]")?.focus({ preventScroll: true }); break;
        case "info": lb.info = !lb.info; lb.callout = -1; drawLightbox(); box.querySelector('[data-lb="info"]').focus(); break;
      }
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "ArrowRight") stepArtifact(1);
      else if (e.key === "ArrowLeft") stepArtifact(-1);
      else if (e.key === "+" || e.key === "=") lb.view.step(1.5);
      else if (e.key === "-") lb.view.step(1 / 1.5);
    });
    box.addEventListener("close", () => { lb.view?.stop(); box.textContent = ""; writeHash(); });
  }

  /* ---------- Timeline ---------- */

  function storyPeople(story) {
    const people = (story.personIds || []).map((id) => byId.get(id)).filter(Boolean);
    const extra = people.slice(2);
    if (!extra.length) return people.map(personChip);
    return html`${people.slice(0, 2).map(personChip)}
      <button type="button" class="chip story-more" aria-expanded="false" aria-controls="more-${story.id}">
        <span>+${extra.length} more</span><span>Show less</span>
      </button>
      <span class="story-extra" id="more-${story.id}" hidden>${extra.map(personChip)}</span>`;
  }

  function renderTimeline() {
    const v = $("view-timeline");
    v.style.setProperty("--tl", S.timelineZoom);
    if (S.timeline === "stories") {
      const list = [...S.tree.stories].sort((a, b) => (a.year || 0) - (b.year || 0));
      put(v, html`<div class="stories">${list.length ? "" : html`<p class="empty">No stories yet</p>`}${list.map((s) => {
        const a = artById.get(s.artifactId);
        return html`<article class="story" id="story-${s.id}"><p class="year">${s.yearLabel || s.year}</p>
          ${a ? html`<button type="button" class="shot" data-artifact="${a.id}" aria-label="${a.title}"><img src="${thumbSrc(a)}" alt="" loading="lazy"></button>` : html`<span class="shot none"></span>`}
          <div><h2>${s.title}</h2><p class="prose">${s.body}</p><div class="chips">${storyPeople(s)}</div></div></article>`;
      })}</div>`);
      return;
    }
    const years = new Map(), seen = new Set();
    for (const p of S.tree.people) for (const e of lifeEvents(p)) {
      // A shared record can appear on both spouses’ profiles.
      if (e.id && seen.has(e.id)) continue;
      if (e.id) seen.add(e.id);
      const y = eventYear(e) ?? "Undated";
      if (!years.has(y)) years.set(y, []);
      years.get(y).push({ p, e });
    }
    const order = [...years.keys()].sort((a, b) => (a === "Undated" ? 1e6 : a) - (b === "Undated" ? 1e6 : b));
    put(v, html`<div class="all-events">${order.length ? "" : html`<p class="empty">No events yet</p>`}${order.map((y) => html`<section class="year-block"><h2>${y}</h2><ul>${years.get(y).sort((a, b) => dateKey(a.e.date) - dateKey(b.e.date)).map(({ p, e }) => html`<li><button type="button" class="event-row" data-person="${p.id}">${avatar(p)}<span><b>${e.title || e.type}</b><small>${[fullName(p), y === "Undated" ? "" : e.date, e.place].filter(Boolean).join(" · ")}</small></span></button></li>`)}</ul></section>`)}</div>`);
  }

  /* ---------- Places ---------- */

  let places = [];
  // Towns a newly added person is likely to name, so they reach the map
  // without anyone typing coordinates.
  const GAZETTEER = {
    "ponta do sol|Madeira, Portugal": [32.6796, -17.1], "porto moniz|Madeira, Portugal": [32.8668, -17.1667], "ribeira brava|Madeira, Portugal": [32.6722, -17.0639],
    "camara de lobos|Madeira, Portugal": [32.65, -16.9767], "santana|Madeira, Portugal": [32.8053, -16.8817], "machico|Madeira, Portugal": [32.7167, -16.7667], "santa cruz|Madeira, Portugal": [32.6897, -16.7936],
    "sao vicente|Madeira, Portugal": [32.8, -17.0417], "porto santo|Madeira, Portugal": [33.0667, -16.35],
    "porto|Portugal": [41.1496, -8.611], "braga|Portugal": [41.5454, -8.4265], "coimbra|Portugal": [40.2056, -8.4196], "guimaraes|Portugal": [41.4444, -8.2962],
    "johannesburg|South Africa": [-26.2041, 28.0473], "cape town|South Africa": [-33.9249, 18.4241], "durban|South Africa": [-29.8587, 31.0218], "port elizabeth|South Africa": [-33.9608, 25.6022], "bloemfontein|South Africa": [-29.0852, 26.1596], "benoni|South Africa": [-26.1885, 28.3208], "germiston|South Africa": [-26.2178, 28.1672],
    "london|England, United Kingdom": [51.5074, -.1278], "birmingham|England, United Kingdom": [52.4862, -1.8904], "manchester|England, United Kingdom": [53.4808, -2.2426], "liverpool|England, United Kingdom": [53.4084, -2.9916], "leeds|England, United Kingdom": [53.8008, -1.5491], "bristol|England, United Kingdom": [51.4545, -2.5879], "plymouth|England, United Kingdom": [50.3755, -4.1427], "exeter|England, United Kingdom": [50.7184, -3.5339], "truro|Cornwall, United Kingdom": [50.2632, -5.051], "falmouth|Cornwall, United Kingdom": [50.1526, -5.0663], "penzance|Cornwall, United Kingdom": [50.1188, -5.5376], "southampton|England, United Kingdom": [50.9097, -1.4044], "portsmouth|England, United Kingdom": [50.8198, -1.088], "brighton|England, United Kingdom": [50.8225, -.1372], "norwich|England, United Kingdom": [52.6309, 1.2974], "newcastle upon tyne|England, United Kingdom": [54.9783, -1.6178], "devon|South West England, United Kingdom": [50.7156, -3.5309], "guildford|Surrey, United Kingdom": [51.2362, -.5704], "reading|Berkshire, United Kingdom": [51.4543, -.9781], "oxford|England, United Kingdom": [51.752, -1.2577], "cambridge|England, United Kingdom": [52.2053, .1218],
    "cardiff|Wales, United Kingdom": [51.4816, -3.1791], "edinburgh|Scotland, United Kingdom": [55.9533, -3.1883], "glasgow|Scotland, United Kingdom": [55.8642, -4.2518], "belfast|Northern Ireland": [54.5973, -5.9301], "dublin|Ireland": [53.3498, -6.2603],
    "jersey|Channel Islands": [49.2144, -2.1313], "paris|France": [48.8566, 2.3522], "madrid|Spain": [40.4168, -3.7038], "caracas|Venezuela": [10.4806, -66.9036], "rio de janeiro|Brazil": [-22.9068, -43.1729], "sao paulo|Brazil": [-23.5505, -46.6333], "luanda|Angola": [-8.839, 13.2894], "maputo|Mozambique": [-25.9692, 32.5732], "harare|Zimbabwe": [-17.8252, 31.0335], "sydney|Australia": [-33.8688, 151.2093], "melbourne|Australia": [-37.8136, 144.9631], "toronto|Canada": [43.6532, -79.3832], "new york|United States": [40.7128, -74.006], "boston|United States": [42.3601, -71.0589],
  };
  const gazetteer = new Map(Object.entries(GAZETTEER).map(([k, [lat, lng]]) => { const [name, region] = k.split("|"); return [name, { name, region, lat, lng }]; }));
  const parts = (text) => fold(text).split(",").map((s) => s.trim()).filter(Boolean);
  // The most exact mapped place a written place names: "Pretoria, South Africa".
  function matchPlace(list, text) {
    const words = parts(text);
    for (const w of words) { const hit = list.find((pl) => parts(pl.name)[0] === w); if (hit) return hit; }
    return null;
  }
  const findPlace = (text) => matchPlace(places, text);

  function buildPlaces() {
    const list = S.tree.places.filter((p) => Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))).map((p) => ({ ...p, lat: Number(p.lat), lng: Number(p.lng), people: new Map(), stories: [], artifacts: [] }));
    const put1 = (text) => {
      if (!text) return null;
      const words = parts(text);
      let hit = list.find((pl) => parts(pl.name)[0] === words[0]);
      const g = !hit && gazetteer.get(words[0]);
      if (g) { hit = { id: `pl-auto-${words[0].replace(/\W+/g, "-")}`, name: String(text).split(",")[0].trim(), region: g.region, lat: g.lat, lng: g.lng, auto: true, people: new Map(), stories: [], artifacts: [] }; list.push(hit); }
      return hit || matchPlace(list, text);
    };
    const add = (pl, id, record) => { if (!isPerson(id)) return; if (!pl.people.has(id)) pl.people.set(id, []); if (record) pl.people.get(id).push(record); };
    for (const p of S.tree.people) for (const e of lifeEvents(p)) { const pl = put1(e.place); if (pl) add(pl, p.id, e); }
    for (const s of S.tree.stories) { const pl = put1(s.place); if (pl) { pl.stories.push(s); for (const id of s.personIds || []) add(pl, id); } }
    for (const a of S.tree.artifacts) { const pl = put1(a.place); if (pl) { pl.artifacts.push(a); for (const id of a.personIds || []) add(pl, id); } }
    return list;
  }
  const PERIODS = [["", "All years"], ["0-1499", "Before 1500"], ["1500-1899", "1500–1899"], ["1900-1949", "1900–1949"], ["1950-1999", "1950–1999"], ["2000-9999", "2000 to now"]];
  const inPeriod = (y) => { if (!S.period) return true; const [a, b] = S.period.split("-").map(Number); return y != null && y >= a && y <= b; };
  // What a place holds within the chosen years.
  function placeRecords(pl) {
    if (!S.period) return { people: pl.people, stories: pl.stories, artifacts: pl.artifacts };
    const people = new Map(), stories = pl.stories.filter((s) => inPeriod(s.year));
    for (const [id, events] of pl.people) { const kept = events.filter((e) => inPeriod(eventYear(e))); if (kept.length) people.set(id, kept); }
    for (const s of stories) for (const id of s.personIds || []) if (isPerson(id) && !people.has(id)) people.set(id, []);
    return { people, stories, artifacts: pl.artifacts.filter((a) => inPeriod(yearOf(a.date))) };
  }

  const map = { view: null, rings: [], borders: [], ready: false, pins: "", fitted: false };
  const mercX = (lng) => lng / 360 + .5;
  const mercY = (lat) => { const s = Math.sin(clamp(lat, -84, 84) * Math.PI / 180); return .5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); };
  function decodeLine(text, scale) {
    const pts = [];
    let i = 0, x = 0, y = 0;
    const next = () => { let r = 0, shift = 0, b; do { b = text.charCodeAt(i++) - 63; r |= (b & 31) << shift; shift += 5; } while (b >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
    while (i < text.length) { x += next(); y += next(); pts.push(mercX(x / scale), mercY(y / scale)); }
    let x0 = 9, y0 = 9, x1 = -9, y1 = -9;
    for (let n = 0; n < pts.length; n += 2) { x0 = Math.min(x0, pts[n]); x1 = Math.max(x1, pts[n]); y0 = Math.min(y0, pts[n + 1]); y1 = Math.max(y1, pts[n + 1]); }
    return { pts: new Float64Array(pts), x0, y0, x1, y1 };
  }
  const SEAS = [["North Atlantic", 38, -40, 0], ["South Atlantic", -22, -12, 0], ["Indian Ocean", -20, 75, 0], ["Pacific Ocean", 5, -140, 0], ["Celtic Sea", 50.4, -8.6, 7000], ["English Channel", 50, -2.4, 9000]];
  const LANDS = [["Portugal", 39.6, -8.1, 2600], ["Spain", 40.3, -3.2, 2600], ["France", 46.6, 2.6, 2600], ["South Africa", -31.6, 21.6, 1500], ["United Kingdom", 53.4, -1.5, 5200], ["Ireland", 53.3, -8, 3000], ["Madeira", 32.79, -17.03, 22000], ["Angola", -12.3, 17.6, 1700], ["Mozambique", -17.5, 36.2, 3000], ["Namibia", -21.6, 17.2, 3600], ["Botswana", -22.2, 24, 3600], ["Zimbabwe", -19, 29.8, 2400], ["Morocco", 31.8, -6.2, 2900], ["Brazil", -10, -52, 700], ["Germany", 51, 10.2, 2000], ["Italy", 42.9, 12.4, 2200], ["Algeria", 28, 2.6, 1200], ["Africa", 6, 21, -1500], ["Europe", 50, 16, -1500]];

  // One request for JSON that gives up after 15 seconds, however far it got.
  async function fetchJson(url, options, problem) {
    const request = new AbortController(), timer = setTimeout(() => request.abort(), 15000);
    try {
      const res = await fetch(url, { ...options, signal: request.signal });
      if (!res.ok) throw Object.assign(new Error(problem), { status: res.status });
      return await res.json();
    } finally { clearTimeout(timer); }
  }

  // Only Places needs the coastline data and the regional detail. Each is asked for
  // again on the next visit, or once back online, if it didn't arrive.
  let landState = "", landMisses = 0, detailState = "";
  function loadLand() {
    if (landState) return;
    landState = "loading";
    // A browser can remember a script that failed to load, so a retry asks afresh.
    const file = "/family-tree/world-land.js?v=1";
    import(landMisses ? `${file}&retry=${landMisses}` : file).then(() => {
      const data = window.REBELO_WORLD_LAND;
      map.rings = [...data.land.map((t) => decodeLine(t, 100)), ...data.fine.map((t) => decodeLine(t, 1000))];
      map.borders = [...data.borders.map((t) => decodeLine(t, 100)), ...data.fineBorders.map((t) => decodeLine(t, 1000))];
      landState = "ready";
      drawMap();
    }).catch((error) => { landState = ""; landMisses += 1; window.rebeloReportError?.(error, "family-tree"); });
  }
  function loadDetail() {
    if (detailState) return;
    detailState = "loading";
    // Natural Earth 1:10m public-domain regional extracts, delta encoded in 1/10000 degrees.
    fetchJson("/family-tree/regions.json?v=1", {}, "Regional map unavailable").then((data) => {
      for (const key of ["urban", "regions", "roads", "rivers", "lakes"]) {
        data[key] = data[key].map((line) => decodeLine(line, 10000));
      }
      map.detail = data;
      detailState = "ready";
      drawMap();
    }).catch((error) => { detailState = ""; window.rebeloReportError?.(error, "family-tree"); });
  }

  function setupMap() {
    loadLand(); loadDetail();
    if (map.view) return;
    map.view = new PanZoom($("view-places"), {
      min: 320, max: 2 ** 18,
      settle: (v) => {
        const s = stageBox();
        v.x = clamp(v.x, s.x + s.w / 2 - v.k, s.x + s.w / 2);
        v.y = clamp(v.y, s.y + s.h / 2 - v.k * .82, s.y + s.h / 2 - v.k * .12);
      },
      onChange: (v) => { if (S.view === "places") { drawPins(); drawMap(true); showZoom(v.k / 1024); } },
    });
    map.view.centre = chart.view.centre;
    $("view-places").addEventListener("dblclick", (e) => {
      if (e.target.closest(".pin")) return;
      const v = map.view, [px, py] = v.local(e), k = Math.min(v.k * 2.2, v.max), f = k / v.k;
      v.glide({ x: px - (px - v.x) * f, y: py - (py - v.y) * f, k }, 380);
    });
  }
  function drawMap(moving = false) {
    clearTimeout(map.redraw);
    if (S.view !== "places") return;
    const canvas = $("map"), view = map.view, base = map.raster;
    // Reuse a padded bitmap during small moves, then redraw sharp at rest.
    if (moving && base) {
      const f = view.k / base.k, x = view.x - base.x * f, y = view.y - base.y * f;
      if (f < 1.35 && x <= 0 && y <= 0 && x + base.w * f >= innerWidth && y + base.h * f >= innerHeight) {
        canvas.style.transform = `translate(${x}px, ${y}px) scale(${f})`;
        map.redraw = setTimeout(() => drawMap(), 110);
        return;
      }
    }
    const dx = Math.ceil(innerWidth * .2), dy = Math.ceil(innerHeight * .2);
    const W = innerWidth + 2 * dx, H = innerHeight + 2 * dy, dpr = Math.min(devicePixelRatio || 1, 2);
    const v = map.raster = { x: view.x + dx, y: view.y + dy, k: view.k, w: W, h: H };
    canvas.style.transform = `translate(${-dx}px, ${-dy}px)`;
    if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      canvas.style.width = W + "px"; canvas.style.height = H + "px";
    }
    const c = canvas.getContext("2d"), css = map.colours ||= Object.fromEntries(["water", "paper", "coast", "border", "sea-text", "muted", "urban", "road", "river"].map((n) => [n, getComputedStyle(document.documentElement).getPropertyValue(`--${n}`).trim()]));
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.fillStyle = css.water; c.fillRect(0, 0, W, H);
    const trace = (list, close) => {
      c.beginPath();
      for (const r of list) {
        if (r.x1 * v.k + v.x < -4 || r.x0 * v.k + v.x > W + 4 || r.y1 * v.k + v.y < -4 || r.y0 * v.k + v.y > H + 4) continue;
        if (close && (r.x1 - r.x0) * v.k < .8 && (r.y1 - r.y0) * v.k < .8) continue;
        const p = r.pts;
        let lx = p[0] * v.k + v.x, ly = p[1] * v.k + v.y;
        c.moveTo(lx, ly);
        for (let n = 2; n < p.length; n += 2) {
          const x = p[n] * v.k + v.x, y = p[n + 1] * v.k + v.y;
          if (Math.abs(x - lx) + Math.abs(y - ly) < .9 && n < p.length - 2) continue;
          c.lineTo(x, y); lx = x; ly = y;
        }
        if (close) c.closePath();
      }
    };
    c.lineJoin = "round";
    trace(map.rings, true);
    c.fillStyle = css.paper; c.fill("evenodd");
    c.strokeStyle = css.coast; c.lineWidth = .8; c.stroke();
    trace(map.borders, false);
    c.strokeStyle = css.border; c.lineWidth = 1; c.stroke();
    const detail = map.detail;
    if (detail && v.k >= 5000) {
      trace(detail.regions, false); c.strokeStyle = css.border; c.lineWidth = .8; c.stroke();
      if (v.k >= 12000) {
        trace(detail.urban, true); c.fillStyle = css.urban; c.fill("evenodd");
        trace(detail.lakes, true); c.fillStyle = css.river; c.fill();
        trace(detail.rivers, false); c.strokeStyle = css.river; c.lineWidth = 1.2; c.stroke();
        if (v.k >= 20000) {
          trace(detail.roads, false);
          c.strokeStyle = css.paper; c.lineWidth = 3; c.stroke();
          c.strokeStyle = css.road; c.lineWidth = 1.2; c.stroke();
        }
      }
    }
    c.textAlign = "center"; c.textBaseline = "middle";
    const label = ([name, lat, lng, from], sea) => {
      if (from > 0 ? v.k < from : from < 0 ? v.k > -from : false) return;
      const x = mercX(lng) * v.k + v.x, y = mercY(lat) * v.k + v.y;
      if (x < -80 || x > W + 80 || y < 0 || y > H) return;
      c.font = sea ? 'italic 500 16px "Cormorant Garamond", Georgia, serif' : "500 10px Inter, system-ui, sans-serif";
      if ("letterSpacing" in c) c.letterSpacing = sea ? ".6px" : "1.6px";
      c.fillStyle = sea ? css["sea-text"] : css.muted; c.globalAlpha = sea ? 1 : .62;
      c.fillText(sea ? name : name.toUpperCase(), x, y);
      c.globalAlpha = 1;
    };
    for (const s of SEAS) label(s, true);
    for (const l of LANDS) if (v.k < 20000 || l[0] === "Madeira") label(l, false);
    if (detail && v.k >= 12000) {
      const taken = (map.pinList || []).map((pin) => [pin.x + v.x, pin.y + v.y + 9, 12 + clusterName(pin).length * 3.5, 37]);
      c.font = "500 12px Inter, system-ui, sans-serif";
      if ("letterSpacing" in c) c.letterSpacing = "0px";
      c.strokeStyle = css.paper; c.lineWidth = 3; c.fillStyle = css.muted;
      for (const [name, lat, lng] of detail.towns) {
        const x = mercX(lng) * v.k + v.x, y = mercY(lat) * v.k + v.y;
        if (x < -80 || x > W + 80 || y < 0 || y > H) continue;
        const half = c.measureText(name).width / 2 + 8;
        if (taken.some(([a, b, w, h]) => Math.abs(a - x) < w + half && Math.abs(b - y) < h + 12)) continue;
        taken.push([x, y, half, 12]);
        c.strokeText(name, x, y); c.fillText(name, x, y);
      }
    }
  }

  const visiblePlaces = () => places.map((pl) => ({ pl, rec: placeRecords(pl) })).filter(({ pl, rec }) => rec.people.size || rec.stories.length || rec.artifacts.length || (!S.period && !pl.auto));
  // Places closer than a finger's width share a pin until the map is zoomed in.
  function clusters() {
    const v = map.view, out = [];
    const list = visiblePlaces().map(({ pl, rec }) => ({ pl, n: rec.people.size, ids: [...rec.people.keys()], x: mercX(pl.lng) * v.k, y: mercY(pl.lat) * v.k })).sort((a, b) => b.n - a.n || a.pl.id.localeCompare(b.pl.id));
    for (const it of list) {
      const near = out.find((c) => { const dx = Math.abs(c.x - it.x), dy = Math.abs(c.y - it.y); return Math.hypot(dx, dy) < 49 || (dx < 60 && dy < 30); });
      if (near) { near.items.push(it); it.ids.forEach((id) => near.ids.add(id)); } else out.push({ x: it.x, y: it.y, items: [it], ids: new Set(it.ids) });
    }
    return out;
  }
  function clusterName(c) {
    const [first] = c.items;
    if (c.items.length === 1) return first.pl.name;
    const region = c.items.every((i) => i.pl.region === first.pl.region) && String(first.pl.region || "").split(",")[0].trim();
    if (region) return region;
    const land = (pl) => parts(pl.region).pop();
    return land(first.pl) && c.items.every((i) => land(i.pl) === land(first.pl)) ? String(first.pl.region).split(",").pop().trim() : `${first.pl.name} +${c.items.length - 1}`;
  }
  function drawPins(force) {
    if (S.view !== "places" || !map.view) return;
    const v = map.view, box = $("pins");
    // Pan shifts every pin equally. Only a scale or data change can regroup them.
    if (!force && map.pinScale === v.k) {
      box.style.transform = `translate(${f1(v.x - map.pinX)}px, ${f1(v.y - map.pinY)}px)`;
      return;
    }
    map.pinScale = v.k; map.pinX = v.x; map.pinY = v.y;
    box.style.transform = "";
    const list = map.pinList = clusters(), key = list.map((c) => c.items.map((i) => i.pl.id).join("+")).join("|") + S.period;
    if (force || key !== map.pins) {
      map.pins = key;
      put(box, list.map((c) => {
        const n = c.ids.size, on = c.items.some((i) => i.pl.id === S.place);
        return html`<button type="button" class="pin ${n > 4 ? "big" : n ? "" : "dot"} ${on ? "is-on" : ""}" data-place="${c.items.map((i) => i.pl.id).join(" ")}" aria-label="${clusterName(c)}, ${c.items.length > 1 ? plural(c.items.length, "place") : plural(n, "person", "people")}"><i>${n || ""}</i><span>${clusterName(c)}</span></button>`;
      }));
    }
    [...box.children].forEach((b, n) => { b.style.transform = `translate(${f1(list[n].x + v.x)}px, ${f1(list[n].y + v.y)}px)`; });
  }
  function fitMap(ids, animate = true) {
    const list = ids ? places.filter((p) => ids.includes(p.id)) : visiblePlaces().map((i) => i.pl);
    const xs = (list.length ? list : [{ lng: -20 }, { lng: 40 }]).map((p) => mercX(p.lng)), ys = (list.length ? list : [{ lat: -35 }, { lat: 55 }]).map((p) => mercY(p.lat));
    const s = stageBox(phone.matches ? 34 : 60), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const k = clamp(Math.min(s.w / (x1 - x0 || 1e-9), s.h / (y1 - y0 || 1e-9)), 320, ids ? 130000 : 60000);
    const to = { x: s.x + s.w / 2 - (x0 + x1) / 2 * k, y: s.y + s.h / 2 - (y0 + y1) / 2 * k, k };
    if (animate) map.view.glide(to, 800); else map.view.set(to.x, to.y, to.k);
  }
  function showPlaceOnMap(pl) {
    const s = stageBox(), v = map.view;
    // Close enough in that the place stands on its own pin.
    const gaps = visiblePlaces().filter((i) => i.pl !== pl).map((i) => Math.hypot(mercX(i.pl.lng) - mercX(pl.lng), mercY(i.pl.lat) - mercY(pl.lat)));
    const k = clamp(Math.max(v.k, 86 / Math.min(...gaps, 1)), v.min, 160000);
    const cy = phone.matches ? innerHeight * .2 + 24 : s.y + s.h / 2;
    v.glide({ x: s.x + s.w / 2 - mercX(pl.lng) * k, y: cy - mercY(pl.lat) * k, k }, 800);
  }
  const kmBetween = (a, b) => { const r = Math.PI / 180, h = Math.sin((b.lat - a.lat) * r / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin((b.lng - a.lng) * r / 2) ** 2; return 12742 * Math.asin(Math.sqrt(h)); };
  const nearPlaces = (pl) => visiblePlaces().map((i) => i.pl).filter((q) => q !== pl && kmBetween(pl, q) < 120).sort((a, b) => kmBetween(pl, a) - kmBetween(pl, b)).slice(0, 12);

  function openPlace(id, move) {
    const pl = places.find((p) => p.id === id);
    if (!pl) return;
    S.place = id; S.selected = null;
    const rec = placeRecords(pl), near = nearPlaces(pl);
    const span = pl.yearSpan || (() => { const ys = [...rec.people.values()].flat().map(eventYear).filter(Boolean).sort((a, b) => a - b); return !ys.length ? "" : ys[0] === ys[ys.length - 1] ? String(ys[0]) : `${ys[0]} – ${ys[ys.length - 1]}`; })();
    showDrawer(html`
      <div class="drawer-bar">
        ${near.length ? html`<button type="button" class="nearby" data-act="nearby" aria-haspopup="menu" aria-expanded="false">${plural(near.length, "nearby place")}${icon("chevron")}</button>` : html`<span class="mini"><span>${pl.name}</span></span>`}
        <button type="button" class="icon-btn" data-act="close-drawer" aria-label="Close">${icon("close")}</button>
      </div>
      <div class="drawer-body">
        <div class="place-head"><h2>${pl.name}</h2><p>${[pl.region, span].filter(Boolean).join(" · ")}</p></div>
        ${rec.artifacts.length ? thumbRow(rec.artifacts) : ""}
        <div class="section-head"><h3>People &amp; events</h3></div>
        <label class="field-search">${icon("search")}<input type="search" id="place-query" placeholder="Filter by name, year or event" aria-label="Filter by name, year or event" autocomplete="off"></label>
        <ul class="place-people" id="place-people"></ul>
      </div>`, pl.name);
    const rows = () => {
      const q = fold($("place-query").value).trim(), hit = (...t) => !q || fold(t.join(" ")).includes(q);
      const people = [...rec.people].map(([pid, list]) => ({ p: byId.get(pid), list })).map(({ p, list }) => {
        const own = hit(fullName(p), p.maidenName, relation(p));
        return { p, own, list: own ? list : list.filter((e) => hit(e.date, e.title, e.type, e.description, e.place)) };
      }).filter((r) => r.own || r.list.length).sort((a, b) => b.list.length - a.list.length);
      const stories = rec.stories.filter((s) => hit(s.title, s.yearLabel, s.body));
      put($("place-people"), html`${people.map(({ p, list }) => html`<li>${personRow(p)}${list.map((e) => html`<button type="button" class="record" data-person="${p.id}">${[e.date, e.title || e.type].filter(Boolean).join(" · ")}<small>${e.place}</small></button>`)}</li>`)}
        ${stories.length ? html`<li><p class="group-label">Stories</p>${stories.map((s) => html`<button type="button" class="person-row" data-story="${s.id}"><span><b>${s.title}</b><small>${s.yearLabel || s.year}</small></span>${icon("right")}</button>`)}</li>` : ""}
        ${people.length || stories.length ? "" : html`<li><p class="empty">Nothing matches</p></li>`}`);
    };
    rows();
    $("place-query").addEventListener("input", rows);
    drawPins(true); markChart();
    if (move) showPlaceOnMap(pl);
    writeHash();
  }

  /* ---------- Summary ---------- */

  // Each person's name becomes a link the first time a chapter mentions them.
  function linkNames(paragraphs) {
    const names = new Map();
    for (const p of S.tree.people) {
      const maiden = p.maidenName ? `${p.firstName} ${p.maidenName}` : "";
      for (const n of [fullName(p), maiden]) if (n.includes(" ") && !names.has(n)) names.set(n, p.id);
    }
    const all = [...names.keys()].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    if (!all.length) return paragraphs.map((t) => html`<p>${t}</p>`);
    const re = new RegExp(`(?<![\\p{L}])(${all.join("|")})(?![\\p{L}])`, "gu"), used = new Set();
    return paragraphs.map((text) => html`<p>${String(text).split(re).map((bit, n) => {
      const id = n % 2 && names.get(bit);
      if (!id || used.has(id)) return bit;
      used.add(id);
      return html`<button type="button" class="name-link" data-person="${id}">${bit}</button>`;
    })}</p>`);
  }
  let chapterWatch;
  function renderSummary() {
    const v = $("view-summary"), list = S.tree.chapters;
    put(v, html`<div class="book"><h1>${S.tree.title || "The Rebelo Family"}</h1>${list.map((ch) => {
      const a = artById.get(ch.artifactId);
      return html`<hr class="rule"><article class="chapter" id="chapter-${ch.id}"><p class="eyebrow">${ch.label}</p><h2>${ch.title}</h2>${linkNames(ch.paragraphs || [])}
        ${a ? html`<figure><button type="button" data-artifact="${a.id}" aria-label="${a.title}"><img src="${safeImg(a.imageUrl)}" alt="${a.title}"></button></figure>` : ""}</article>`;
    })}</div>${list.length > 1 ? html`<nav class="ticks" aria-label="Chapters">${list.map((ch) => html`<button type="button" data-chapter="${ch.id}" aria-label="${ch.title}"></button>`)}</nav>` : ""}`);
    chapterWatch = () => {
      const arts = [...v.querySelectorAll(".chapter")];
      let at = 0;
      arts.forEach((c, n) => { if (c.getBoundingClientRect().top < innerHeight * .45) at = n; });
      if (v.scrollTop + v.clientHeight > v.scrollHeight - 40) at = arts.length - 1;
      v.querySelectorAll(".ticks button").forEach((b, n) => { if (n === at) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current"); });
    };
    chapterWatch();
  }

  /* ---------- Views and floating tools ---------- */

  function showZoom(k, out = $("zoom-value")) {
    const value = `${Math.round(k * 100)}%`;
    if (out && out.textContent !== value) out.textContent = value;
  }
  const zoomPill = () => html`<div class="pill zoom" role="group" aria-label="Zoom"><button type="button" data-tool="out" aria-label="Zoom out">${icon("minus")}</button><output id="zoom-value">100%</output><button type="button" data-tool="in" aria-label="Zoom in">${icon("plus")}</button></div>`;
  const fitPill = () => html`<button type="button" class="pill round" data-tool="fit" aria-label="Fit to screen">${icon("fit")}</button>`;
  const menuPill = (tool, name, label, extra = "") => html`<button type="button" class="pill" data-tool="${tool}" aria-haspopup="menu" aria-expanded="false">${icon(name)}<span class="${label === "" ? "long" : ""}">${label}${extra ? html`<span class="long"> ${extra}</span>` : ""}</span>${icon("chevron")}</button>`;
  function renderTools() {
    const box = $("tools"), view = S.view;
    const empty = view === "artifacts" && !S.tree.artifacts.length;
    if (empty) box.textContent = "";
    else if (view === "tree") {
      const n = S.chart === "fan" ? S.gens || chart.depth : Math.min(wantedGens() || MAX_GEN, chart.depth);
      put(box, html`${menuPill("gens", "layers", n, n === 1 ? "generation" : "generations")}${menuPill("chart", S.chart === "fan" ? "fan" : "pedigree", "", S.chart === "fan" ? "Fan chart" : "Pedigree")}${zoomPill()}${fitPill()}`);
      box.querySelector('[data-tool="gens"]').setAttribute("aria-label", plural(n, "generation"));
      box.querySelector('[data-tool="chart"]').setAttribute("aria-label", S.chart === "fan" ? "Fan chart" : "Pedigree");
      showZoom(chart.view.k);
    } else if (view === "places") {
      put(box, html`${menuPill("years", "calendar", PERIODS.find((p) => p[0] === S.period)[1])}${zoomPill()}${fitPill()}`);
      if (map.view) showZoom(map.view.k / 1024);
    } else if (view === "summary") put(box, menuPill("download", "download", "Download"));
    else if (view === "artifacts" && S.artifacts === "index") box.textContent = "";
    else { put(box, html`${zoomPill()}${fitPill()}`); showZoom(view === "artifacts" ? S.galleryZoom : S.timelineZoom); }

    const sw = $("switcher"), options = view === "artifacts" ? [["gallery", "Gallery"], ["index", "Index"]] : view === "timeline" ? [["stories", "Stories"], ["events", "All events"]] : null;
    sw.hidden = empty || !options;
    if (options) put(sw, options.map(([v, l]) => html`<button type="button" data-switch="${v}" aria-pressed="${String(S[view] === v)}">${l}</button>`));
    for (const b of $("tabs").children) {
      if (b.dataset.tab === view) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    }
  }
  function renderView() {
    if (S.view === "artifacts") renderArtifacts();
    else if (S.view === "timeline") renderTimeline();
    else if (S.view === "summary") renderSummary();
    else if (S.view === "places") {
      setupMap(); map.colours = null;
      if (!map.fitted) { map.fitted = true; fitMap(null, false); } else { drawMap(); drawPins(true); }
    }
    renderTools();
  }
  function setView(view, keepDrawer, side = S.side) {
    if (!VIEWS.includes(view)) view = "tree";
    if (!keepDrawer) closeDrawer();
    closeMenu();
    $("tooltip").hidden = true;
    const changed = S.view !== view;
    S.view = view;
    selectArchive(view, side);
    document.body.dataset.view = view;
    for (const v of VIEWS) $(`view-${v}`).hidden = v !== view;
    if (view === "tree" && (chart.tree !== S.tree || chart.needsFit)) {
      chart.needsFit = false;
      drawChart();
      fitChart(false);
    }
    renderView();
    if (changed && $(`view-${view}`).classList.contains("view-scroll")) $(`view-${view}`).scrollTop = 0;
    const tab = $("tabs").querySelector(`[data-tab="${view}"]`), bar = $("tabs");
    bar.scrollLeft = tab.offsetLeft - (bar.clientWidth - tab.offsetWidth) / 2;
    writeHash();
  }
  function showStory(id) {
    S.timeline = "stories";
    setView("timeline", false, sideFor("stories", id));
    const node = document.getElementById(`story-${id}`);
    if (!node) return;
    node.scrollIntoView({ block: "center", behavior: reduceMotion.matches ? "auto" : "smooth" });
    node.classList.add("is-found");
    setTimeout(() => node.classList.remove("is-found"), 2600);
  }
  function showInTree(id) {
    const person = S.selected;
    if (phone.matches) closeDrawer();
    if (S.view !== "tree") setView("tree", true);
    S.selected = person || id;
    centreOn(id);
    markChart();
  }

  // The open view and item live in the address, so a reload or a shared link
  // comes back to the same place.
  let hashing = false;
  function writeHash() {
    if (!S.tree || hashing) return;
    const item = $("lightbox").open ? `artifact/${S.tree.artifacts[lb.i].id}` : S.place ? `place/${S.place}` : S.selected && !$("drawer").hidden ? `person/${S.selected}` : "";
    const path = S.tree === archives.mother ? "/family-tree/mother/" : "/family-tree/";
    const next = S.view === "tree" && !item ? "" : `#${S.view}${item ? "/" + item : ""}`;
    if (location.pathname !== path || location.hash !== next) history.replaceState(null, "", path + location.search + next);
  }
  function readHash() {
    const parts = location.hash.slice(1).split("/");
    const legacyMother = parts[0] === "mother";
    const maternal = legacyMother || /^\/family-tree\/mother\/?$/.test(location.pathname);
    const [view, kind, id] = parts.slice(legacyMother ? 1 : 0).map(decodeURIComponent);
    hashing = true;
    try {
      if ($("lightbox").open) $("lightbox").close();
      S.motherOnly = maternal && !!archives.mother;
      setView(view || "tree", false, S.motherOnly ? "mother" : "father");
      if (kind === "person") openPerson(id);
      if (kind === "place" && S.view === "places") openPlace(id, true);
      if (kind === "artifact") openArtifact(id);
    } finally { hashing = false; }
    writeHash();
  }

  /* ---------- Search ---------- */

  let results = [], resultAt = 0;
  function openSearch() {
    if (!S.tree) return;
    const box = $("search");
    if (box.open) return;
    closeMenu();
    put(box, html`<div class="search-top"><label class="field-search">${icon("search")}<input type="search" id="search-query" placeholder="Search the archive" aria-label="Search the archive" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="go"></label><button type="button" class="icon-btn" data-close aria-label="Close">${icon("close")}</button></div><div class="results" id="results"></div>`);
    box.showModal();
    const input = $("search-query");
    input.addEventListener("input", runSearch);
    input.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (results.length) markResult((resultAt + (e.key === "ArrowDown" ? 1 : -1) + results.length) % results.length); }
      // Escape would otherwise only empty the field in some browsers.
      if (e.key === "Escape") { e.preventDefault(); box.close(); }
      if (e.key === "Enter") { e.preventDefault(); pickResult(resultAt); }
    });
    runSearch();
    input.focus();
  }
  function runSearch() {
    const words = fold($("search-query").value).split(/\s+/).filter(Boolean);
    // Titles that start with the words come first, then other titles, then text.
    const score = (title, text) => {
      const t = fold(title), all = `${t} ${fold(text)}`;
      if (!words.every((w) => all.includes(w))) return 0;
      if (!words.length) return 1;
      return words.reduce((n, w) => n + (t.startsWith(w) ? 4 : new RegExp(`(^|[^\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "u").test(t) ? 3 : t.includes(w) ? 2 : 1), 0);
    };
    const pick = (list, title, text, max) => list.map((v) => ({ v, n: score(title(v), text(v)) })).filter((r) => r.n).sort((a, b) => b.n - a.n).slice(0, max).map((r) => r.v);
    const max = words.length ? 12 : 8;
    const groups = [
      ["People", pick(S.tree.people, (p) => [fullName(p), p.maidenName].filter(Boolean).join(" "), (p) => [p.birthDate, p.birthPlace, p.deathDate, p.deathPlace, relation(p), p.bio, ...(p.events || []).map((e) => `${e.title} ${e.date} ${e.place}`)].join(" "), max)
        .map((p) => ({ kind: "person", id: p.id, title: fullName(p), detail: [relation(p), lifespan(p)].filter(Boolean).join(" · "), art: avatar(p) }))],
      ["Places", pick(places, (p) => p.name, (p) => `${p.region} ${p.yearSpan || ""}`, words.length ? 8 : 0).map((p) => ({ kind: "place", id: p.id, title: p.name, detail: p.region, art: html`<span class="avatar">${icon("pin")}</span>` }))],
      ["Artifacts", pick(S.tree.artifacts, (a) => a.title, (a) => [a.date, a.source, a.summary, a.parsedText, a.place].join(" "), words.length ? 8 : 0).map((a) => ({ kind: "artifact", id: a.id, title: a.title, detail: a.date, art: html`<img class="thumb" src="${thumbSrc(a)}" alt="">` }))],
      ["Stories", pick(S.tree.stories, (s) => s.title, (s) => `${s.yearLabel} ${s.body} ${s.place}`, words.length ? 8 : 0).map((s) => ({ kind: "story", id: s.id, title: s.title, detail: s.yearLabel || s.year, art: html`<span class="avatar">${icon("doc")}</span>` }))],
    ].filter((g) => g[1].length);
    results = groups.flatMap((g) => g[1]);
    let n = 0;
    put($("results"), groups.length ? groups.map(([name, list]) => html`<h3>${name}</h3>${list.map((r) => html`<button type="button" class="result" data-result="${n++}" tabindex="-1">${r.art}<span><b>${r.title}</b><small>${r.detail}</small></span></button>`)}`) : html`<p class="empty">Nothing found</p>`);
    $("results").scrollTop = 0;
    markResult(0);
  }
  function markResult(n) {
    resultAt = n;
    $("results").querySelectorAll(".result").forEach((b, i) => { b.classList.toggle("is-active", i === n); if (i === n && n) b.scrollIntoView({ block: "nearest" }); });
  }
  function pickResult(n) {
    const r = results[n];
    if (!r) return;
    $("search").close();
    if ($("lightbox").open) $("lightbox").close();
    if (r.kind === "person") { openPerson(r.id); if (S.view === "tree" && !phone.matches) centreOn(r.id); }
    if (r.kind === "place") { setView("places", false, sideFor("places", r.id)); openPlace(r.id, true); }
    if (r.kind === "artifact") openArtifact(r.id);
    if (r.kind === "story") showStory(r.id);
  }

  /* ---------- Read-only archives ---------- */

  // Join only the client-side view. The shared household keeps a single
  // profile per person and the original archives remain independently usable.
  function combinedTree(father, mother) {
    if (!mother || mother.rootId !== father.rootId) return father;
    const root = mother.people.find(p => p.id === mother.rootId);
    if (!root?.motherId) return father;
    const tree = { ...father };
    for (const key of ["people", "artifacts", "stories", "places", "chapters"]) {
      const records = new Map((father[key] || []).map(item => [item.id, item]));
      for (const item of mother[key] || []) if (!records.has(item.id)) records.set(item.id, item);
      tree[key] = [...records.values()];
    }
    tree.people = tree.people.map(p => p.id === tree.rootId ? { ...p, motherId: root.motherId } : p);
    return tree;
  }

  // A search from the combined tree may lead into either side's records.
  function sideFor(key, id) {
    if (S.tree !== archives.combined) return S.side;
    const has = side => archives[side]?.[key]?.some(item => item.id === id);
    if (has(S.side)) return S.side;
    return has("mother") ? "mother" : "father";
  }

  function selectArchive(view, side) {
    const tree = view === "tree" && !S.motherOnly ? archives.combined : archives[side];
    $("sides").hidden = view === "tree" || !archives.mother;
    if (side === S.side && tree === S.tree) return;
    document.title = tree === archives.mother ? "Pennick Family Tree" : "The Rebelo Family Tree";
    document.querySelector("h1").textContent = document.title;
    chart.view.stop();
    map.view?.stop();
    if (side !== S.side) Object.assign(S, { period: "", indexQuery: "" });
    Object.assign(S, { side, tree, place: null });
    // Keep the chart position on a round trip through a side-specific tab.
    // Only reset its focus when switching to a different tree.
    if (view === "tree" && chart.tree && chart.tree !== tree) {
      Object.assign(S, { focus: null, wanted: null, gens: 0, pedigreeGens: null });
    }
    relationCache.clear(); relationCache.up = null;
    map.pinScale = null; map.pins = ""; map.fitted = false;
    indexTree();
    if (S.selected && !isPerson(S.selected)) S.selected = null;
    for (const button of $("sides").children) button.setAttribute("aria-pressed", String(button.dataset.side === side));
    $("view-" + view).scrollTop = 0;
  }

  /* ---------- Downloads ---------- */

  function toGedDate(date) {
    const up = (s) => s.trim().replace(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/gi, (m) => m.slice(0, 3).toUpperCase());
    const plain = /^(?:(?:\d{1,2} )?[A-Z]{3} )?\d{3,4}$/, v = up(String(date || ""));
    if (!v) return "";
    if (plain.test(v)) return v;
    let m;
    if ((m = v.match(/^(?:c\.?|ca\.?|circa|about|abt)\s*(.+)$/i)) && plain.test(m[1])) return `ABT ${m[1]}`;
    if ((m = v.match(/^(?:before|bef)\s+(.+)$/i)) && plain.test(m[1])) return `BEF ${m[1]}`;
    if ((m = v.match(/^(?:after|aft)\s+(.+)$/i)) && plain.test(m[1])) return `AFT ${m[1]}`;
    if ((m = v.match(/^(.+?)\s*[–-]\s*(.+)$/)) && plain.test(m[1]) && plain.test(m[2])) return `BET ${m[1]} AND ${m[2]}`;
    return `(${String(date).trim().replace(/[()]/g, "")})`;
  }
  function toGedcom(t) {
    const out = [];
    const line = (level, tag, value = "", xref = "") => {
      const head = xref ? `${level} ${xref} ${tag}` : `${level} ${tag}`;
      String(value ?? "").replace(/@/g, "@@").split(/\r?\n/).forEach((text, n) => {
        const bits = [];
        const chars = [...text];
        // Split mid-word: readers may drop a space at the start or end of a line.
        while (chars.length > 180) { let at = 180; while (at > 100 && (chars[at] === " " || chars[at - 1] === " " || chars[at] === "@" || chars[at - 1] === "@")) at--; bits.push(chars.splice(0, at).join("")); }
        bits.push(chars.join(""));
        bits.forEach((bit, j) => out.push(j ? `${level + 1} CONC ${bit}` : n ? `${level + 1} CONT${bit ? ` ${bit}` : ""}` : bit ? `${head} ${bit}` : head));
      });
    };
    const link = (level, tag, ref) => out.push(`${level} ${tag} ${ref}`);
    const ids = new Map(t.people.map((p, n) => [p.id, `@I${n + 1}@`])), known = new Map(t.people.map((p) => [p.id, p]));
    // One family for each pair of parents, and for each couple.
    const fams = new Map();
    const fam = (a, b) => {
      let [h, w] = [a, b];
      if (h && w && (known.get(h)?.gender === "F" && known.get(w)?.gender !== "F")) [h, w] = [w, h];
      const key = [h || "", w || ""].sort().join("|");
      if (!fams.has(key)) fams.set(key, { ref: `@F${fams.size + 1}@`, h, w, kids: [] });
      return fams.get(key);
    };
    for (const p of t.people) {
      const f = ids.has(p.fatherId) ? p.fatherId : null, m = ids.has(p.motherId) ? p.motherId : null;
      if (f || m) fam(f, m).kids.push(p.id);
      for (const s of p.spouseIds || []) if (ids.has(s) && (p.gender !== "F" || known.get(s).gender === "F" || !known.get(s).spouseIds?.includes(p.id))) fam(p.id, s);
    }
    const now = new Date();
    line(0, "HEAD"); line(1, "SOUR", location.hostname || "family-tree"); line(2, "NAME", "The Rebelo Family Tree"); line(1, "DATE", `${now.getDate()} ${MONTHS[now.getMonth()].toUpperCase()} ${now.getFullYear()}`);
    line(1, "SUBM"); out[out.length - 1] = "1 SUBM @S1@"; line(1, "GEDC"); line(2, "VERS", "5.5.1"); line(2, "FORM", "LINEAGE-LINKED"); line(1, "CHAR", "UTF-8");
    out.push("0 @S1@ SUBM"); line(1, "NAME", "The Rebelo Family");
    const TAGS = { Birth: "BIRT", Death: "DEAT", Baptism: "BAPM", Burial: "BURI", Residence: "RESI", Immigration: "IMMI" };
    const slash = (s) => String(s || "").replace(/\//g, "-");
    for (const p of t.people) {
      out.push(`0 ${ids.get(p.id)} INDI`);
      line(1, "NAME", `${slash(p.firstName)} /${slash(p.lastName)}/`.trim());
      if (p.maidenName) { line(2, "TYPE", "married"); line(1, "NAME", `${slash(p.firstName)} /${slash(p.maidenName)}/`.trim()); line(2, "TYPE", "maiden"); }
      if (p.gender) line(1, "SEX", /^[MF]$/.test(p.gender) ? p.gender : "U");
      const events = p.events || [], birth = events.find((e) => e.type === "Birth"), death = events.find((e) => e.type === "Death");
      const facts = (e, date, place) => { if (date) line(2, "DATE", toGedDate(date)); if (place) line(2, "PLAC", place); if (e?.description) line(2, "NOTE", e.description); };
      if (p.birthDate || p.birthPlace || birth) { line(1, "BIRT"); facts(birth, p.birthDate || birth?.date, p.birthPlace || birth?.place); }
      if (p.deathDate || p.deathPlace || death || p.living === false) { line(1, "DEAT", p.deathDate || p.deathPlace || death ? "" : "Y"); facts(death, p.deathDate || death?.date, p.deathPlace || death?.place); }
      for (const e of events) {
        if (e === birth || e === death) continue;
        const tag = TAGS[e.type];
        if (tag && tag !== "IMMI" && tag !== "BIRT" && tag !== "DEAT") line(1, tag);
        else { line(1, "EVEN", e.title || e.type); line(2, "TYPE", e.type || "Event"); }
        facts(e, e.date, e.place);
      }
      for (const s of p.sources || []) { line(1, "SOUR", s.title); if (s.detail) for (const [n, text] of [[2, s.detail]]) line(n, "PAGE", text.replace(/\s*\n\s*/g, " ")); }
      if (p.bio) line(1, "NOTE", p.bio);
      if (p.notes) line(1, "NOTE", p.notes);
      line(1, "REFN", p.id);
      for (const f of fams.values()) { if (f.h === p.id || f.w === p.id) link(1, "FAMS", f.ref); if (f.kids.includes(p.id)) link(1, "FAMC", f.ref); }
    }
    for (const f of fams.values()) {
      out.push(`0 ${f.ref} FAM`);
      if (f.h) link(1, "HUSB", ids.get(f.h));
      if (f.w) link(1, "WIFE", ids.get(f.w));
      for (const k of f.kids) link(1, "CHIL", ids.get(k));
    }
    out.push("0 TRLR");
    return out.join("\r\n") + "\r\n";
  }
  function download(name, text, type) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type }));
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 20000);
  }
  const exportJson = () => download("rebelo-family-tree.json", JSON.stringify(S.tree, null, 2), "application/json");
  const exportGedcom = () => download("rebelo-family-tree.ged", toGedcom(S.tree), "text/plain;charset=utf-8");

  /* ---------- Wiring ---------- */

  const setGens = (n) => { S[S.chart === "fan" ? "gens" : "pedigreeGens"] = n; S.wanted = null; drawChart(); renderTools(); fitChart(); };
  const setChart = (kind) => { S.chart = kind; drawChart(); renderTools(); fitChart(); };
  const setFocus = (id) => { S.focus = id === S.tree.rootId ? null : id; S.gens = 0; if (S.view !== "tree") setView("tree", true); drawChart(); renderTools(); fitChart(); };
  function useTool(tool, button) {
    const grow = tool === "in" ? 1 : -1;
    if (tool === "in" || tool === "out") {
      if (S.view === "tree") chart.view.step(grow > 0 ? 1.35 : 1 / 1.35);
      if (S.view === "places") map.view.step(grow > 0 ? 1.8 : 1 / 1.8);
      if (S.view === "artifacts") { S.galleryZoom = clamp(Math.round((S.galleryZoom + grow * .2) * 10) / 10, .6, 2.4); sizeGallery(); showZoom(S.galleryZoom); }
      if (S.view === "timeline") { S.timelineZoom = clamp(Math.round((S.timelineZoom + grow * .1) * 10) / 10, .8, 1.5); $("view-timeline").style.setProperty("--tl", S.timelineZoom); showZoom(S.timelineZoom); }
    }
    if (tool === "fit") {
      if (S.view === "tree") fitChart();
      if (S.view === "places") fitMap();
      if (S.view === "artifacts") { S.galleryZoom = 1; sizeGallery(); showZoom(1); }
      if (S.view === "timeline") { S.timelineZoom = 1; $("view-timeline").style.setProperty("--tl", 1); showZoom(1); }
    }
    if (tool === "gens") {
      const most = fullDepth();
      openMenu(button, [{ label: "All generations", on: !wantedGens(), run: () => setGens(0) }, "-", ...Array.from({ length: most - 1 }, (_, n) => n + 2).map((n) => ({ label: plural(n, "generation"), on: wantedGens() === n, run: () => setGens(n) }))]);
    }
    if (tool === "chart") openMenu(button, [
      { label: "Fan chart", icon: "fan", on: S.chart === "fan", run: () => setChart("fan") },
      { label: "Pedigree", icon: "pedigree", on: S.chart === "pedigree", run: () => setChart("pedigree") },
      S.focus && "-", S.focus && { label: `Centre on ${shortName(byId.get(S.tree.rootId))}`, icon: "target", run: () => setFocus(S.tree.rootId) },
    ]);
    if (tool === "years") openMenu(button, PERIODS.map(([v, label]) => ({ label, on: S.period === v, run: () => { S.period = v; drawPins(true); renderTools(); if (S.place) openPlace(S.place); if (visiblePlaces().length) fitMap(); else toast("Nothing recorded in those years"); } })));
    if (tool === "download") openMenu(button, [{ label: "Print or save PDF", icon: "print", run: () => window.print() }, { label: "JSON", icon: "doc", run: exportJson }, { label: "GEDCOM", icon: "pedigree", run: exportGedcom }]);
  }
  function drawerAct(act, button) {
    const p = byId.get(S.selected);
    if (act === "close-drawer") closeDrawer();
    if (act === "show-in-tree") showInTree(S.selected);
    if (act === "path") { const open = button.getAttribute("aria-expanded") !== "true"; button.setAttribute("aria-expanded", String(open)); button.nextElementSibling.hidden = !open; }
    if (act === "nearby") openMenu(button, nearPlaces(places.find((q) => q.id === S.place)).map((q) => ({ label: q.name, icon: "pin", run: () => openPlace(q.id, true) })));
    if (act === "person-menu") openMenu(button, [
      { label: "Centre the chart here", icon: "target", run: () => { setFocus(p.id); if (phone.matches) closeDrawer(); } },
    ]);
  }

  document.addEventListener("click", (e) => {
    if (menuEl && !menuEl.contains(e.target) && !menuAnchor.contains(e.target)) closeMenu();
    const box = e.target.closest("dialog");
    if (e.target.closest("[data-close]") && box) { box.close(); return; }
    if (box) return;
    const hit = (attr) => e.target.closest(`[${attr}]`)?.getAttribute(attr);
    if (e.target.closest("#view-tree")) return;
    const more = e.target.closest(".story-more");
    if (more) {
      const extra = $(more.getAttribute("aria-controls"));
      extra.hidden = !extra.hidden;
      more.setAttribute("aria-expanded", String(!extra.hidden));
    }
    else if (hit("data-artifact")) openArtifact(hit("data-artifact"));
    else if (hit("data-person")) openPerson(hit("data-person"));
    else if (hit("data-story")) showStory(hit("data-story"));
    else if (hit("data-ptab")) setPersonTab(hit("data-ptab"));
    else if (hit("data-act")) drawerAct(hit("data-act"), e.target.closest("[data-act]"));
    else if (!S.tree) return;
    else if (hit("data-side")) {
      if (hit("data-side") === "father") S.motherOnly = false;
      setView(S.view, false, hit("data-side"));
    }
    else if (hit("data-tab")) setView(hit("data-tab"));
    else if (hit("data-tool")) useTool(hit("data-tool"), e.target.closest("[data-tool]"));
    else if (hit("data-switch")) { S[S.view] = hit("data-switch"); renderView(); $(`view-${S.view}`).scrollTop = 0; }
    else if (hit("data-chapter")) document.getElementById(`chapter-${hit("data-chapter")}`)?.scrollIntoView({ behavior: reduceMotion.matches ? "auto" : "smooth" });
    else if (hit("data-place")) {
      const ids = hit("data-place").split(" ");
      if (ids.length === 1) { openPlace(ids[0]); const pl = places.find((p) => p.id === ids[0]); if (phone.matches) showPlaceOnMap(pl); else { const x = mercX(pl.lng) * map.view.k + map.view.x; if (x > innerWidth - 500) showPlaceOnMap(pl); } }
      else fitMap(ids);
    }
  });
  $("search").addEventListener("pointerdown", (e) => {
    if (e.target !== $("search")) return;
    const r = e.target.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) e.target.close();
  });
  $("search").addEventListener("click", (e) => { const r = e.target.closest("[data-result]"); if (r) pickResult(Number(r.dataset.result)); });
  $("scrim").addEventListener("click", closeDrawer);
  $("open-search").addEventListener("click", openSearch);
  $("brand").addEventListener("click", (e) => {
    openMenu(e.currentTarget, [
      { label: "Hub", icon: "left", href: "/app/" },
      { label: "Family tree", icon: "pedigree", href: "/family-tree/" },
      archives?.mother && { label: "Mother’s tree", icon: "pedigree", href: "/family-tree/mother/" },
      S.tree && "-",
      S.tree && { label: "Export JSON", icon: "doc", run: exportJson },
      S.tree && { label: "Export GEDCOM", icon: "pedigree", run: exportGedcom },
    ]);
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); openSearch(); return; }
    if (menuEl) {
      const items = [...menuEl.querySelectorAll("[role^=menuitem]")], at = items.indexOf(document.activeElement);
      if (e.key === "Escape") { e.preventDefault(); closeMenu(true); }
      if (e.key === "Tab") closeMenu();
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus(); }
      return;
    }
    if (document.querySelector("dialog[open]")) return;
    if (e.key === "Escape") closeDrawer();
    const tab = e.target.closest?.("[data-ptab]");
    if (tab && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      const all = [...tab.parentNode.children], next = all[(all.indexOf(tab) + (e.key === "ArrowRight" ? 1 : -1) + all.length) % all.length];
      setPersonTab(next.dataset.ptab); next.focus();
    }
  });
  $("view-summary").addEventListener("scroll", () => chapterWatch?.(), { passive: true });
  addEventListener("beforeprint", () => { if (S.tree) renderSummary(); });
  addEventListener("hashchange", () => { if (S.tree) readHash(); });
  let lastSize = `${innerWidth}x${innerHeight}`, resizing;
  addEventListener("resize", () => {
    clearTimeout(resizing);
    resizing = setTimeout(() => {
      const size = `${innerWidth}x${innerHeight}`, wider = size.split("x")[0] !== lastSize.split("x")[0];
      if (!S.tree || size === lastSize) return;
      lastSize = size;
      if (wider) {
        if (S.view === "tree") {
          if (S.chart === "pedigree") drawChart();
          fitChart(false);
        } else chart.needsFit = true;
        if (S.view === "artifacts") sizeGallery();
      }
      if (S.view === "places") { if (wider && !S.place) fitMap(null, false); else { drawMap(); drawPins(); } } else if (wider) map.fitted = false;
      if ($("lightbox").open) fitSheet();
    }, 120);
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => { map.colours = null; if (map.view) drawMap(); });

  let starting = false, startAgain = false; // startAgain: the connection came back meanwhile
  async function start() {
    if (starting) return;
    starting = true; startAgain = false;
    const note = $("load-state");
    let answered = false;
    note.hidden = false; note.textContent = "Opening the archive…";
    try {
      // The same request as the preload in index.html, so its answer is used rather than asked for twice.
      const data = await fetchJson(API, { credentials: "same-origin" }, "The archive could not be reached.");
      answered = true;
      if (!Array.isArray(data.tree?.people) || !data.tree.people.length) throw new Error("The archive could not be read.");
      // Labels are measured to fit, so the lettering has to be here first.
      await Promise.race([Promise.all([document.fonts.load('600 20px "Cormorant Garamond"'), document.fonts.load('italic 500 20px "Cormorant Garamond"'), document.fonts.load("400 12px Inter")]), new Promise((done) => setTimeout(done, 2500))]).catch(() => {});
      archives = { father: data.tree, mother: data.maternalTree };
      archives.combined = combinedTree(archives.father, archives.mother);
      note.hidden = true;
      window.rebeloOffline?.setOffline(false, { onRetry: null });
      readHash();
    } catch (error) {
      note.textContent = error.status ? error.message : "The archive could not be reached.";
      if (!error.status) window.rebeloReportError?.(error, "family-tree");
      // No connection: the Offline pill has the button.
      if (window.rebeloOffline && (navigator.onLine === false || !answered && ["TypeError", "AbortError"].includes(error.name))) {
        window.rebeloOffline.setOffline(true, { onRetry: start });
        return;
      }
      window.rebeloOffline?.setOffline(false);
      const again = document.createElement("button");
      again.type = "button"; again.className = "btn"; again.textContent = "Try again";
      again.addEventListener("click", start, { once: true });
      note.append(" ", again);
    } finally {
      starting = false;
      if (startAgain && !S.tree) start();
    }
  }
  addEventListener("online", () => {
    if (starting) startAgain = true;
    else if (!S.tree) start();
    if (S.view === "places" && map.view) setupMap();
  });

  $("search-key").textContent = isMac ? "⌘K" : "Ctrl K";
  setupChart(); setupSheet(); setupLightbox();
  start();
})();
