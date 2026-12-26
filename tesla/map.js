// A small slippy map for the Tesla page. It starts as a still picture the page
// scrolls over; setInteractive(true) (full screen) adds drag, pinch, double-tap,
// wheel, arrow keys and pins to tap. Tiles come through this site (/api/tesla/tile/…), drawn on
// a canvas with the routes driven; chargers, Home and the car are ordinary buttons on top. Loaded by tesla.js.
// setTrip shows one journey instead: its route as a solid line, from a dot to a pin.
const TILE = 256;
const TILES_VERSION = 2; // raise when the tiles' source changes: browsers keep them for a week
const MIN_ZOOM = 3;
const MAX_ZOOM = 17;
const MAX_TILE = 16; // Esri has nothing closer: past this its tiles only say "not yet available"
const NAMES = "-labels"; // place and road names, clear tiles laid over the map
const KEEP = 400; // tiles kept in memory
const GLIDE = 0.32; // seconds for a flick to fade to about a third
const BUTTONS = 34; // extra room on the right, so no marker ends up under the buttons
// Every drive is see-through, so roads driven often build up to a bold line. Each
// is a wide faint pass, a narrower one and the line itself: the edges only show
// once they add up, which is what makes a busy road thicker.
const INK = { light: "176, 125, 16", dark: "232, 185, 64" };
const PASSES = [
  { wide: 3.1, light: 0.05, dark: 0.05 },
  { wide: 1.9, light: 0.1, dark: 0.1 },
  { wide: 1, light: 0.24, dark: 0.26 },
];
// One journey by itself: a solid line, edged so it stands clear of the roads under it.
const TRIP_EDGE = { light: "rgba(255, 255, 255, .95)", dark: "rgba(14, 14, 15, .85)" };
const TRIP_LINE = { line: 4.5, edge: 8.5 };
const TRIP_ZOOM = 15.5; // the closest a short hop is fitted, inside what the tiles cover
// A road trip stands out after one drive: it is drawn as if driven this many times.
const LONG_MILES = 40;
const LONG_DRIVES = 4;
const WORLD_MILES = 24901; // around the equator
const PATH_ZOOM = 12; // routes are kept in px at this zoom, then scaled
const PIN = 13; // a Supercharger pin's radius
const CAR = "/tesla/model-y-top.webp?v=1"; // from straight above, nose up
const CAR_ZOOM = 16; // how close "Go to car" comes in: the street it is on
const CAR_LENGTH = { far: 46, near: 68, from: 9, to: 16 }; // px, at those zooms and beyond
const BOLT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.6 2.6 5.4 13.7h5.5L10 21.4l8.6-11.6h-5.7z"/></svg>';
// Two grown-ups and a child: family charge there.
const FAMILY = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6.6" cy="6.4" r="2.9"/><circle cx="17.4" cy="6.4" r="2.9"/><circle cx="12" cy="12.4" r="2.3"/><path d="M1.8 17.6v-2.4a4.8 4.8 0 0 1 7.3-4.1 4.1 4.1 0 0 0 .5 4.5 5.2 5.2 0 0 0-2.5 2zM22.2 17.6v-2.4a4.8 4.8 0 0 0-7.3-4.1 4.1 4.1 0 0 1-.5 4.5 5.2 5.2 0 0 1 2.5 2zM8 21v-.7a4 4 0 0 1 8 0v.7z"/></svg>';
const FINISH = '<svg viewBox="0 0 26 34" aria-hidden="true"><path d="M13 32.5S24 21 24 12.8a11 11 0 0 0-22 0C2 21 13 32.5 13 32.5z"/><circle cx="13" cy="12.8" r="4"/></svg>';
const HOUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11.2 12 4.5l8 6.7V20a1 1 0 0 1-1 1h-4.5v-5.5h-5V21H5a1 1 0 0 1-1-1v-8.8z"/></svg>';

// The map opens on the South East: Dartford and Gravesend down to Brighton and
// Hastings, Reigate and Worthing across to Maidstone.
const HOME = { center: { lat: 51.11, lng: 0.11 }, west: -0.35, east: 0.58, north: 51.45, south: 50.77, zoom: 9.4 };

const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
// Web Mercator, with the world as 0–1 each way.
const project = ({ lat, lng }) => {
  const sine = clamp(Math.sin((lat * Math.PI) / 180), -0.9999, 0.9999);
  return { x: lng / 360 + 0.5, y: 0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI) };
};
const isPlace = (item) => Number.isFinite(item?.lat) && Number.isFinite(item?.lng) && Math.abs(item.lat) <= 85 && Math.abs(item.lng) <= 180;

const isDark = () => {
  const chosen = document.documentElement.dataset.theme;
  return chosen ? chosen === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
};

const element = (tag, className, text = "") => {
  const item = document.createElement(tag);
  item.className = className;
  item.textContent = text;
  return item;
};

// `onView(showsAll)` hears when the fit button's next tap changes. `describeCharger(charger)` and `describeCar(car)` give a popup's two lines.
export function createMap(box, { describeCharger, describeCar, onView } = {}) {
  const describers = { charger: describeCharger, car: describeCar };
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const canvas = element("canvas", "map-tiles");
  const markers = element("div", "map-markers");
  markers.inert = true;
  const popup = element("div", "map-popup");
  popup.setAttribute("role", "status");
  popup.hidden = true;
  const context = canvas.getContext("2d");
  box.prepend(canvas, markers, popup);

  const tiles = new Map();
  let theme = isDark() ? "dark" : "light";
  let width = 0;
  let height = 0;
  let ratio = 1;
  let center = { x: 0.5, y: 0.34 };
  let zoom = 5;
  let goal = null; // { zoom, center } being eased to
  let flight = null; // the straight run in to the car: { zoom, by, from, seconds, time }
  let speed = { x: 0, y: 0 }; // px a second
  let frame = 0;
  let last = 0;
  let everything = false; // "Show everything" was pressed: fit every route and pin, not the home region
  let showsAll = null; // everything is in view, and hasn't been moved since
  let touched = false; // stop fitting by itself once someone has moved it
  let routes = []; // { points, box, paths }: points in px at PATH_ZOOM from `origin`
  let origin = { x: 0, y: 0 };
  let chargers = [];
  let car = null;
  let trip = null; // { start, end } while one journey is shown, each in world units or null
  // One picture for good: a new one each time the markers are redrawn could flicker.
  const carImage = new Image();
  carImage.alt = "";
  carImage.width = 320;
  carImage.height = 640;
  carImage.draggable = false;
  carImage.src = CAR;
  let shown = []; // { kind, item, button, at, radius, shift }: shift is px off the spot
  let shownFor = "";
  let renewed = false; // the markers are being redrawn for new data, not a new zoom
  let chosen = null;
  let pinned = false; // tapped open, rather than hovered
  let ended = false;

  const scale = () => TILE * 2 ** zoom;
  const toScreen = (at) => ({ x: (at.x - center.x) * scale() + width / 2, y: (at.y - center.y) * scale() + height / 2 });
  const toWorld = (x, y) => ({ x: center.x + (x - width / 2) / scale(), y: center.y + (y - height / 2) / scale() });
  const hold = () => {
    zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    const half = Math.min(0.5, height / 2 / scale());
    center = { x: ((center.x % 1) + 1) % 1, y: clamp(center.y, half, 1 - half) };
  };

  // Tiles --------------------------------------------------------------------

  function tile(layer, z, x, y, fetchIt) {
    const key = `${theme}${layer}/${z}/${x}/${y}`;
    let entry = tiles.get(key);
    if (entry?.failedAt && Date.now() - entry.failedAt > 15000) entry = null;
    if (!entry && fetchIt) {
      const image = new Image();
      entry = { image, ready: false, failedAt: 0 };
      image.decoding = "async";
      image.onload = () => { entry.ready = true; wake(); };
      image.onerror = () => { entry.failedAt = Date.now(); };
      image.src = `/api/tesla/tile/${key}.png?v=${TILES_VERSION}`;
    }
    if (!entry) return null;
    // Most recently used last, so the oldest go first.
    tiles.delete(key);
    tiles.set(key, entry);
    return entry.ready ? entry.image : null;
  }

  // One layer of tiles from level `z`: the map itself, or the names over it.
  function drawLayer(layer, z) {
    const count = 2 ** z;
    const size = scale() / count;
    const left = center.x * count - width / 2 / size;
    const top = center.y * count - height / 2 / size;
    for (let row = Math.max(0, Math.floor(top)); row < Math.min(count, top + height / size); row += 1) {
      for (let column = Math.floor(left); column < left + width / size; column += 1) {
        const x = ((column % count) + count) % count;
        // Whole device pixels, or thin seams show between tiles.
        const x0 = Math.round((column - left) * size * ratio);
        const y0 = Math.round((row - top) * size * ratio);
        const w = Math.round((column + 1 - left) * size * ratio) - x0;
        const h = Math.round((row + 1 - top) * size * ratio) - y0;
        const image = tile(layer, z, x, row, true);
        if (image) {
          context.drawImage(image, x0, y0, w, h);
          continue;
        }
        // Until it arrives: part of a wider tile, then any closer ones.
        let filled = false;
        for (let up = 1; up <= 5 && z - up >= 0; up += 1) {
          const parent = tile(layer, z - up, x >> up, row >> up, false);
          if (!parent) continue;
          const part = parent.naturalWidth / 2 ** up;
          context.drawImage(parent, (x % 2 ** up) * part, (row % 2 ** up) * part, part, part, x0, y0, w, h);
          filled = true;
          break;
        }
        // Names are see-through, so a second set would show double.
        if (filled && layer === NAMES) continue;
        for (let child = 0; child < 4 && z < MAX_TILE; child += 1) {
          const dx = child % 2;
          const dy = child >> 1;
          const closer = tile(layer, z + 1, x * 2 + dx, row * 2 + dy, false);
          if (closer) context.drawImage(closer, x0 + (dx * w) / 2, y0 + (dy * h) / 2, w / 2, h / 2);
        }
      }
    }
  }

  // Routes -------------------------------------------------------------------

  function milesOf(line) {
    let miles = 0;
    let from = line[0];
    for (const at of line) {
      // The world is stretched away from the equator by 1 / cos(latitude).
      const step = (Math.hypot(at.x - from.x, at.y - from.y) * WORLD_MILES) / Math.cosh((0.5 - at.y) * 2 * Math.PI);
      if (step < 0.02) continue; // GPS wandering while stopped
      miles += step;
      from = at;
    }
    return miles;
  }

  const PATH_SCALE = TILE * 2 ** PATH_ZOOM;
  function readRoutes(list) {
    const lines = (Array.isArray(list) ? list : [])
      .map((line) => (Array.isArray(line) ? line : []).map((point) => ({ lat: point?.[0], lng: point?.[1] })).filter(isPlace).map(project))
      .filter((line) => line.length > 1);
    if (lines.length) [[origin]] = lines;
    routes = lines.map((line) => {
      const area = { west: 1, east: 0, north: 1, south: 0 };
      for (const at of line) {
        area.west = Math.min(area.west, at.x);
        area.east = Math.max(area.east, at.x);
        area.north = Math.min(area.north, at.y);
        area.south = Math.max(area.south, at.y);
      }
      return { area, drives: milesOf(line) > LONG_MILES ? LONG_DRIVES : 1, points: line.map((at) => [(at.x - origin.x) * PATH_SCALE, (at.y - origin.y) * PATH_SCALE]), paths: new Map() };
    });
  }

  // The route's line for this zoom, without the points too close together to see.
  function pathOf(route, level) {
    let path = route.paths.get(level);
    if (path) return path;
    path = new Path2D();
    const near = 0.7 / 2 ** (level - PATH_ZOOM);
    const { points } = route;
    let [x, y] = points[0];
    path.moveTo(x, y);
    points.forEach((point, index) => {
      if (!index || (index < points.length - 1 && Math.hypot(point[0] - x, point[1] - y) < near)) return;
      [x, y] = point;
      path.lineTo(x, y);
    });
    route.paths.set(level, path);
    return path;
  }

  function drawRoutes() {
    if (!routes.length) return;
    const at = toScreen(origin);
    const size = 2 ** (zoom - PATH_ZOOM);
    const line = clamp(2.2 * 1.24 ** (zoom - 10), 1.5, 9); // about as wide as the road
    const edge = (line * PASSES[0].wide) / scale();
    const nw = toWorld(0, 0);
    const se = toWorld(width, height);
    const level = Math.ceil(zoom);
    const inView = routes.filter(({ area }) => area.east > nw.x - edge && area.west < se.x + edge && area.south > nw.y - edge && area.north < se.y + edge);
    context.setTransform(size * ratio, 0, 0, size * ratio, at.x * ratio, at.y * ratio);
    context.lineCap = "round";
    context.lineJoin = "round";
    if (trip) {
      for (const [wide, colour] of [[TRIP_LINE.edge, TRIP_EDGE[theme]], [TRIP_LINE.line, `rgb(${INK[theme]})`]]) {
        context.lineWidth = wide / size;
        context.strokeStyle = colour;
        for (const route of inView) context.stroke(pathOf(route, level));
      }
      context.setTransform(1, 0, 0, 1, 0, 0);
      return;
    }
    for (const pass of PASSES) {
      context.lineWidth = (line * pass.wide) / size;
      for (const route of inView) {
        context.strokeStyle = `rgba(${INK[theme]}, ${1 - (1 - pass[theme]) ** route.drives})`;
        context.stroke(pathOf(route, level));
      }
    }
    context.setTransform(1, 0, 0, 1, 0, 0);
  }

  function drawTiles() {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.clearRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = "high";
    // The tiles are plain 256px ones, so a sharp screen gets the next level at half size.
    drawLayer("", clamp(Math.round(zoom) + (ratio > 1.4 ? 1 : 0), MIN_ZOOM, MAX_TILE));
    drawRoutes(); // under the names, so they can still be read
    // Not so for the names: at half size they'd be too small to read.
    drawLayer(NAMES, clamp(Math.round(zoom + 0.15), MIN_ZOOM, MAX_TILE));
    for (const key of tiles.keys()) {
      if (tiles.size <= KEEP) break;
      tiles.delete(key);
    }
  }

  // Markers ------------------------------------------------------------------

  // Joins chargers that would overlap at this zoom, busiest first.
  function group(list, gap) {
    const size = TILE * 2 ** (Math.round(zoom * 2) / 2);
    const groups = [];
    for (const place of list) {
      const near = groups.find((item) => item.kind === place.kind && Math.hypot(item.at.x - place.at.x, item.at.y - place.at.y) * size < gap);
      if (!near) groups.push({ ...place, places: 1 });
      else {
        const visits = near.visits + place.visits;
        near.at = { x: (near.at.x * near.visits + place.at.x * place.visits) / visits, y: (near.at.y * near.visits + place.at.y * place.visits) / visits };
        near.visits = visits;
        near.places += 1;
        near.totalKwh = (Number(near.totalKwh) || 0) + (Number(place.totalKwh) || 0);
        near.peakKw = Math.max(Number(near.peakKw) || 0, Number(place.peakKw) || 0);
        near.totalCost = (Number(near.totalCost) || 0) + (Number(place.totalCost) || 0);
        if (!near.currency && place.currency) near.currency = place.currency;
        if (String(place.lastVisitedAt || "") > String(near.lastVisitedAt || "")) near.lastVisitedAt = place.lastVisitedAt;
      }
    }
    return groups;
  }

  function buildMarkers() {
    const key = String(Math.round(zoom * 2));
    if (shownFor === key) return;
    shownFor = key;
    // New data can arrive with a popup open: keep it on the same spot.
    const open = renewed && chosen ? { kind: chosen.kind, at: chosen.at, pinned } : null;
    renewed = false;
    choose(null);
    shown = [];
    if (car) {
      const button = element("button", "map-car");
      button.type = "button";
      button.setAttribute("aria-label", describeCar(car).filter(Boolean).join(", "));
      const { far, near, from, to } = CAR_LENGTH;
      const length = Math.round(far + (near - far) * clamp((zoom - from) / (to - from), 0, 1));
      button.style.setProperty("--car", `${length}px`);
      carImage.style.transform = Number.isFinite(car.heading) ? `rotate(${car.heading}deg)` : "";
      button.append(carImage);
      shown.push({ kind: "car", item: car, button, at: car.at, radius: length / 2 });
    }
    // The car is often at a charger or at home: that pin then sits on the car's
    // edge, so both can be read and tapped.
    const around = [...shown];
    for (const item of group(chargers, PIN * 2 + 2)) {
      const size = scale();
      const away = (marker) => Math.hypot(item.at.x - marker.at.x, item.at.y - marker.at.y) * size;
      const beside = around.find((marker) => away(marker) < marker.radius + PIN);
      const pinKind = item.kind === "home" ? "home" : item.kind === "ac" ? "ac" : "supercharger";
      const button = element("button", `map-charger${pinKind !== "supercharger" ? ` is-${pinKind}` : ""}`);
      button.type = "button";
      button.innerHTML = pinKind === "home" ? HOUSE : pinKind === "ac" ? FAMILY : BOLT;
      button.setAttribute("aria-label", [...describeCharger(item)].filter(Boolean).join(", "));
      const marker = { kind: "charger", item, button, at: item.at, radius: PIN };
      if (beside) {
        const far = away(beside) > 6;
        // On the very spot: next to the car's doors, not over its nose.
        const side = beside.kind === "car" && Number.isFinite(beside.item.heading) ? (beside.item.heading * Math.PI) / 180 : 0;
        const angle = far ? Math.atan2(item.at.y - beside.at.y, item.at.x - beside.at.x) : beside.kind === "car" ? side : -Math.PI / 4;
        const reach = Math.max(beside.radius, 16) + PIN / 2;
        marker.at = beside.at;
        marker.shift = { x: Math.cos(angle) * reach, y: Math.sin(angle) * reach };
      }
      shown.push(marker);
    }
    for (const marker of shown) {
      const { button } = marker;
      button.addEventListener("pointerenter", (event) => { if (event.pointerType === "mouse" && !pinned) choose(marker); });
      button.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse" && !pinned) choose(null); });
      button.addEventListener("focus", () => { if (button.matches(":focus-visible")) choose(marker, true); });
      button.addEventListener("click", () => {
        const closing = pinned && chosen === marker;
        choose(closing ? null : marker, !closing);
      });
    }
    // A journey's ends only mark the spot, so they are not buttons. The pin stands
    // on its point, which leaves the dot in view when both are the same place.
    if (trip?.start) shown.push({ kind: "stop", button: element("span", "map-stop"), at: trip.start, radius: 8 });
    if (trip?.end) {
      const pin = element("span", "map-stop is-end");
      pin.innerHTML = FINISH;
      shown.push({ kind: "stop", button: pin, at: trip.end, radius: 17, shift: { x: 0, y: -16 } });
    }
    markers.replaceChildren(...shown.map((marker) => marker.button));
    const again = open && shown.find((marker) => marker.kind === open.kind && (marker.kind === "car" || (marker.at.x === open.at.x && marker.at.y === open.at.y)));
    if (again) choose(again, open.pinned);
  }

  function choose(marker, pin = false) {
    chosen?.button.classList.remove("is-chosen");
    chosen = marker;
    pinned = Boolean(marker) && pin;
    popup.hidden = !marker;
    if (!marker) return;
    marker.button.classList.add("is-chosen");
    const [title, detail] = describers[marker.kind](marker.item);
    popup.replaceChildren(element("strong", "", title), element("span", "", detail || ""));
    placePopup();
  }

  const spotOf = ({ at, shift }) => {
    const spot = toScreen(at);
    return shift ? { x: spot.x + shift.x, y: spot.y + shift.y } : spot;
  };

  function placePopup() {
    if (!chosen) return;
    const at = spotOf(chosen);
    const half = popup.offsetWidth / 2 + 8;
    const above = at.y - chosen.radius - popup.offsetHeight - 10;
    const x = clamp(at.x, half, Math.max(half, width - half)) - popup.offsetWidth / 2;
    const y = above > 6 ? above : at.y + chosen.radius + 10;
    popup.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    popup.style.visibility = at.x < 0 || at.y < 0 || at.x > width || at.y > height ? "hidden" : "";
  }

  function draw() {
    if (!width) return;
    if (showsAll !== (everything && !touched)) {
      showsAll = everything && !touched;
      onView?.(showsAll);
    }
    hold();
    drawTiles();
    buildMarkers();
    for (const marker of shown) {
      const { button } = marker;
      const spot = spotOf(marker);
      const off = spot.x < -60 || spot.y < -60 || spot.x > width + 60 || spot.y > height + 60;
      button.style.display = off ? "none" : "";
      button.style.transform = `translate(${spot.x.toFixed(1)}px, ${spot.y.toFixed(1)}px) translate(-50%, -50%)`;
    }
    placePopup();
  }

  // Movement -----------------------------------------------------------------

  function tick(now) {
    frame = 0;
    if (ended) return;
    const seconds = Math.min((now - (last || now - 16)) / 1000, 0.05);
    last = now;
    let more = false;
    if (flight) {
      flight.time = Math.min(flight.time + seconds, flight.seconds);
      const part = flight.time / flight.seconds;
      const eased = part * part * (3 - 2 * part);
      zoom = flight.zoom + flight.by * eased;
      // Eased as px on the screen: easing the zoom and the centre apart would
      // throw the car off the screen before bringing it back.
      const left = 1 - eased;
      center = { x: car.at.x - (flight.from.x * left) / scale(), y: car.at.y - (flight.from.y * left) / scale() };
      if (part < 1) more = true;
      else flight = null;
    } else if (goal) {
      const part = 1 - Math.exp(-seconds * 11);
      const before = goal.anchor && toWorld(goal.anchor.x, goal.anchor.y);
      zoom += (goal.zoom - zoom) * part;
      if (before) {
        // Keep the point under the finger where it is.
        const after = toWorld(goal.anchor.x, goal.anchor.y);
        center = { x: center.x + before.x - after.x, y: center.y + before.y - after.y };
      } else {
        center = { x: center.x + (goal.center.x - center.x) * part, y: center.y + (goal.center.y - center.y) * part };
      }
      const left = goal.anchor ? 0 : Math.hypot(goal.center.x - center.x, goal.center.y - center.y) * scale();
      if (Math.abs(goal.zoom - zoom) < 0.002 && left < 0.3) {
        zoom = goal.zoom;
        goal = null;
      } else more = true;
    } else if (!pointers.size && Math.hypot(speed.x, speed.y) > 8) {
      const fade = Math.exp(-seconds / GLIDE);
      center = { x: center.x - (speed.x * GLIDE * (1 - fade)) / scale(), y: center.y - (speed.y * GLIDE * (1 - fade)) / scale() };
      speed = { x: speed.x * fade, y: speed.y * fade };
      more = true;
    }
    draw();
    if (more) wake();
    else last = 0;
  }
  function wake() {
    if (!frame && !ended) frame = requestAnimationFrame(tick);
  }

  function go(next) {
    speed = { x: 0, y: 0 };
    flight = null;
    goal = { ...next, zoom: clamp(next.zoom ?? zoom, MIN_ZOOM, MAX_ZOOM) };
    if (calm.matches) {
      const before = goal.anchor && toWorld(goal.anchor.x, goal.anchor.y);
      zoom = goal.zoom;
      if (before) {
        const after = toWorld(goal.anchor.x, goal.anchor.y);
        center = { x: center.x + before.x - after.x, y: center.y + before.y - after.y };
      } else center = goal.center;
      goal = null;
    }
    wake();
  }
  // Straight to the car: it only ever moves nearer the middle while the map closes in.
  function flyToCar() {
    const to = Math.max(zoom, CAR_ZOOM);
    if (calm.matches) return go({ zoom: to, center: car.at });
    speed = { x: 0, y: 0 };
    goal = null;
    const away = { x: car.at.x - center.x, y: car.at.y - center.y };
    away.x -= Math.round(away.x); // the short way round the world
    const distance = Math.hypot(away.x, away.y) * scale();
    // From far off, start a few screens away: any further only streaks past, asking for tiles all the way.
    const near = Math.min(1, (Math.hypot(width, height) * 3) / Math.max(distance, 1)) * scale();
    flight = { zoom, by: to - zoom, from: { x: away.x * near, y: away.y * near }, seconds: Math.min(0.45 + (to - zoom) * 0.05, 0.8), time: 0 };
    last = 0;
    wake();
  }
  const zoomBy = (step, anchor = { x: width / 2, y: height / 2 }) => {
    touched = true;
    go({ zoom: Math.round((goal?.zoom ?? zoom) + step), anchor });
  };

  // The home region, closer in on a bigger map but always with all of it in view.
  function home() {
    const closest = Math.log2((width - 2 * Math.min(44, width / 6)) / ((HOME.east - HOME.west) / 360) / TILE);
    const tallest = Math.log2((height - 56) / (project({ lat: HOME.south, lng: 0 }).y - project({ lat: HOME.north, lng: 0 }).y) / TILE);
    return { zoom: Math.min(HOME.zoom, closest, tallest), center: project(HOME.center) };
  }
  // Every route and pin in view, no closer than a neighbourhood.
  function fitted() {
    if (!width) return null;
    const points = [...chargers, ...(car ? [car] : [])].map((item) => item.at);
    for (const { area } of routes) points.push({ x: area.west, y: area.north }, { x: area.east, y: area.south });
    if (trip) points.push(...[trip.start, trip.end].filter(Boolean));
    if (!(everything || trip) || !points.length) return home();
    const xs = points.map((at) => at.x);
    const ys = points.map((at) => at.y);
    const [west, east, north, south] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    // A single spot says little up close: keep the region around it.
    if (!trip && Math.hypot(east - west, south - north) < 1e-5) {
      const view = home();
      const inside = Math.abs(west - view.center.x) * TILE * 2 ** view.zoom < width / 2 - 20 && Math.abs(north - view.center.y) * TILE * 2 ** view.zoom < height / 2 - 20;
      return inside ? view : { ...view, center: { x: west, y: north } };
    }
    const pad = Math.min(56, width / 6, height / 6);
    const closest = Math.log2(Math.min((width - pad * 2 - BUTTONS) / Math.max(east - west, 1e-9), (height - pad * 2) / Math.max(south - north, 1e-9)) / TILE);
    const level = clamp(closest, MIN_ZOOM, trip ? TRIP_ZOOM : 14.5);
    return { zoom: level, center: { x: (west + east) / 2 + BUTTONS / 2 / (TILE * 2 ** level), y: (north + south) / 2 } };
  }
  function fit(smooth) {
    const view = fitted();
    if (!view) return;
    touched = false;
    if (smooth) return go(view);
    goal = null;
    flight = null;
    ({ zoom, center } = view);
    wake();
  }

  // Fingers and mouse ---------------------------------------------------------

  const pointers = new Map();
  let start = null;
  let moved = false;
  let lastTap = null;
  const local = (event) => {
    const area = box.getBoundingClientRect();
    return { x: event.clientX - area.left, y: event.clientY - area.top };
  };
  const middle = () => {
    const [a, b = a] = [...pointers.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, spread: Math.hypot(a.x - b.x, a.y - b.y) };
  };
  // Captured only once it is a real drag, so a tap on a place still counts.
  const take = () => {
    moved = true;
    touched = true;
    box.classList.add("is-held");
    for (const id of pointers.keys()) if (box.isConnected) try { box.setPointerCapture(id); } catch { /* already lifted */ }
  };

  function down(event) {
    if (event.target.closest(".map-buttons") || (event.pointerType === "mouse" && event.button !== 0) || pointers.size > 1) return;
    pointers.set(event.pointerId, local(event));
    goal = null;
    flight = null;
    speed = { x: 0, y: 0 };
    if (pointers.size === 1) {
      moved = false;
      start = local(event);
    } else take();
  }
  function move(event) {
    if (!pointers.has(event.pointerId)) return;
    const before = middle();
    const at = local(event);
    if (!moved) {
      if (Math.hypot(at.x - start.x, at.y - start.y) < 6) return;
      take();
    }
    pointers.set(event.pointerId, { ...at });
    const after = middle();
    const under = toWorld(before.x, before.y);
    if (pointers.size === 2 && before.spread > 10 && after.spread > 10) zoom = clamp(zoom + Math.log2(after.spread / before.spread), MIN_ZOOM, MAX_ZOOM);
    center = { x: under.x - (after.x - width / 2) / scale(), y: under.y - (after.y - height / 2) / scale() };
    const now = event.timeStamp;
    if (pointers.size === 1 && move.at && now > move.at) {
      const seconds = (now - move.at) / 1000;
      const blend = 1 - Math.exp(-seconds * 25);
      speed = { x: speed.x + ((after.x - before.x) / seconds - speed.x) * blend, y: speed.y + ((after.y - before.y) / seconds - speed.y) * blend };
    }
    move.at = now;
    wake();
  }
  function up(event) {
    if (!pointers.delete(event.pointerId)) return;
    // Held still before letting go, or one finger of a pinch lifted: no glide.
    if (pointers.size || calm.matches || event.type === "pointercancel" || event.timeStamp - (move.at || 0) > 80) speed = { x: 0, y: 0 };
    move.at = 0;
    if (pointers.size) return;
    box.classList.remove("is-held");
    if (!moved && event.type === "pointerup" && !event.target.closest(".map-charger, .map-car")) {
      const at = local(event);
      if (lastTap && event.timeStamp - lastTap.time < 320 && Math.hypot(at.x - lastTap.x, at.y - lastTap.y) < 30) {
        lastTap = null;
        zoomBy(1, at);
      } else {
        lastTap = { ...at, time: event.timeStamp };
        choose(null);
      }
    }
    last = 0;
    wake();
  }
  // The wheel or a two-finger scroll zooms about the pointer, eased; the page stays
  // put. A trackpad pinch arrives with ctrlKey and follows the fingers directly.
  function wheel(event) {
    event.preventDefault();
    touched = true;
    if (!event.ctrlKey) {
      const step = clamp(event.deltaY * (event.deltaMode ? 33 : 1), -120, 120) * 0.0045;
      if (step) go({ zoom: (goal?.zoom ?? zoom) - step, anchor: local(event) });
      return;
    }
    goal = null;
    flight = null;
    const at = local(event);
    const under = toWorld(at.x, at.y);
    zoom = clamp(zoom - clamp(event.deltaY * (event.deltaMode ? 16 : 1), -60, 60) * 0.012, MIN_ZOOM, MAX_ZOOM);
    center = { x: under.x - (at.x - width / 2) / scale(), y: under.y - (at.y - height / 2) / scale() };
    wake();
  }
  function key(event) {
    if (event.target !== box || event.ctrlKey || event.metaKey || event.altKey) return;
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[event.key];
    if (step) {
      const from = goal?.center || center;
      touched = true;
      go({ center: { x: from.x + (step[0] * 90) / scale(), y: from.y + (step[1] * 90) / scale() } });
    } else if (event.key === "+" || event.key === "=") zoomBy(1);
    else if (event.key === "-") zoomBy(-1);
    else return;
    event.preventDefault();
  }

  const listeners = [["pointerdown", down], ["pointermove", move], ["pointerup", up], ["pointercancel", up], ["wheel", wheel, { passive: false }], ["keydown", key]];
  let interactive = false;
  // Off, nothing listens, so a swipe or the wheel over the map scrolls the page.
  function setInteractive(on) {
    if (on === interactive) return;
    interactive = on;
    for (const [name, action, options] of listeners) {
      if (on) box.addEventListener(name, action, options);
      else box.removeEventListener(name, action, options);
    }
    markers.inert = !on;
    if (on) box.tabIndex = 0;
    else box.removeAttribute("tabindex");
    pointers.clear();
    lastTap = null;
    move.at = 0;
    speed = { x: 0, y: 0 };
    box.classList.remove("is-held");
    choose(null);
    // Both ways start from the home region; the new size fits it again.
    everything = false;
    fit(false);
  }

  function restyle() {
    const next = isDark() ? "dark" : "light";
    if (next === theme) return;
    theme = next;
    wake();
  }
  const themes = new MutationObserver(restyle);
  themes.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  scheme.addEventListener("change", restyle);

  // Back online: tiles that failed are asked for again at once.
  function refill() {
    for (const [key, entry] of tiles) if (entry.failedAt) tiles.delete(key);
    wake();
  }
  window.addEventListener("online", refill);

  const sizes = new ResizeObserver(() => {
    const first = !width;
    width = box.clientWidth;
    height = box.clientHeight;
    if (!width || !height) return;
    ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    if (first || !touched) fit(false);
    draw();
  });
  sizes.observe(box);

  return {
    setInteractive,
    // Everything, or back to the home region if that is what shows.
    fit: () => { everything = !(everything && !touched); fit(true); },
    // Comes in on the car, never further out than the map already is.
    goToCar() {
      if (!car) return;
      choose(null);
      touched = true;
      flyToCar();
    },
    // One journey: [lat, lng] points, and where it started and ended ({ lat, lng }).
    setTrip({ route, start: from, end: to }) {
      const first = !trip;
      readRoutes([route]);
      trip = { start: isPlace(from) ? project(from) : null, end: isPlace(to) ? project(to) : null };
      shownFor = "";
      if (!touched) fit(!first);
      wake();
    },
    setData({ current, routes: driven, superchargers }) {
      car = isPlace(current) ? { ...current, at: project(current) } : null;
      if (!car) flight = null;
      readRoutes(driven);
      chargers = (superchargers || []).filter(isPlace).map((item) => ({ ...item, visits: Math.max(0, Number(item.visits) || 0), at: project(item) })).sort((a, b) => b.visits - a.visits);
      shownFor = "";
      renewed = true;
      if (!touched) fit(false);
      wake();
    },
    remove() {
      ended = true;
      cancelAnimationFrame(frame);
      sizes.disconnect();
      themes.disconnect();
      scheme.removeEventListener("change", restyle);
      window.removeEventListener("online", refill);
      setInteractive(false);
      tiles.clear();
      canvas.remove();
      markers.remove();
      popup.remove();
    },
  };
}
