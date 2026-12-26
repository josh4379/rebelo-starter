// The hub: one card per part of the private app. Financials shows the
// figures it last had, saved on this device; Tesla asks the server for the latest copy.
(() => {
  "use strict";

  const { $, api, reportCaught, start, readGlance, readView, saveView, isOpen, isNetworkError } = window.RebeloSession;
  const ACTIVE_UPDATE = ["available", "downloading", "downloading_wifi_wait", "scheduled", "installing"];

  const money = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", maximumFractionDigits: 0 });
  const miles = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
  const longDate = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
  const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  const when = (time) => {
    const date = new Date(time);
    return date.toDateString() === new Date().toDateString() ? clock.format(date) : dayMonth.format(date);
  };

  // Text with an optional tone class, e.g. a green gain or a gold pill.
  // Skip DOM replacement when nothing changed so an in-progress iOS tap on a hub card is never cancelled.
  function bits(target, items) {
    const clean = items.filter((item) => item?.text);
    const sig = clean.map((i) => `${i.className || ""}:${i.text}`).join("|");
    if (target.dataset.sig === sig && target.childNodes.length === clean.length) return;
    target.dataset.sig = sig;
    target.replaceChildren(...clean.map(({ text, className }) => {
      const span = document.createElement("span");
      span.textContent = text;
      if (className) span.className = className;
      return span;
    }));
  }

  // A card's headline, with an optional small unit. Like bits(), it leaves an unchanged one alone.
  function setFigure(target, text, unit = "") {
    const sig = `${text}|${unit}`;
    if (target.dataset.sig === sig) return;
    target.dataset.sig = sig;
    target.replaceChildren(text);
    if (!unit) return;
    const small = document.createElement("span");
    small.className = text ? "hub-unit" : "hub-unit is-alone";
    small.textContent = unit;
    target.append(...(text ? [" "] : []), small);
  }

  function renderIntro() {
    const now = new Date();
    const hour = now.getHours();
    $("hub-date").textContent = longDate.format(now);
    $("hub-greeting").textContent = hour < 5 ? "Good night" : hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  }

  // Financials ---------------------------------------------------------------

  const emptyVisuals = { "fin-visual": $("fin-visual").innerHTML };

  // A plain line of the values, or the card's own drawing without them.
  function drawSpark(id, values) {
    if (!Array.isArray(values) || values.length < 2 || !values.every(isNumber)) {
      if ($(id).dataset.drawn == null) return;
      $(id).innerHTML = emptyVisuals[id];
      delete $(id).dataset.drawn;
      return;
    }
    if ($(id).dataset.drawn === String(values)) return;
    $(id).dataset.drawn = String(values);
    const low = Math.min(...values);
    const span = Math.max(...values) - low || 1;
    const points = values.map((value, index) => `${((index / (values.length - 1)) * 320).toFixed(1)} ${(110 - ((value - low) / span) * 98).toFixed(1)}`);
    $(id).innerHTML = `<svg class="hub-art" viewBox="0 0 320 120" preserveAspectRatio="none">
      <defs><linearGradient id="${id}-fill" x1="0" y1="0" x2="0" y2="1"><stop class="spark-top" offset="0"/><stop class="spark-bottom" offset="1"/></linearGradient></defs>
      <path class="art-area" fill="url(#${id}-fill)" d="M${points.join("L")}L320 120L0 120Z"/>
      <path class="art-line" vector-effect="non-scaling-stroke" d="M${points.join("L")}"/></svg>`;
  }

  // The line's shape alone, 0 to 1, with no amounts: read at once, where Financials'
  // own copy takes a moment.
  const FINANCIALS_VIEW = "rebeloHubFinancials";
  function shapeOf(values) {
    if (!Array.isArray(values) || !values.every(isNumber)) return [];
    const low = Math.min(...values);
    const span = Math.max(...values) - low || 1;
    return values.map((value) => Math.round(((value - low) / span) * 1000) / 1000);
  }

  function drawFinancials(shape) {
    drawSpark("fin-visual", shape);
    // Figures on the hub are always masked regardless of the privacy toggle: only the line's shape shows.
    setFigure($("fin-value"), "£••••••");
    $("fin-value").classList.add("is-masked");
    $("fin-meta").replaceChildren();
  }

  async function renderFinancials() {
    const saved = readView(FINANCIALS_VIEW);
    if (Array.isArray(saved)) drawFinancials(saved);
    const glance = await readGlance();
    if (!isOpen()) return;
    if (!isNumber(glance?.value)) {
      saveView(FINANCIALS_VIEW, null);
      clearFinancials();
      return;
    }
    const shape = shapeOf(glance.spark);
    drawFinancials(shape);
    saveView(FINANCIALS_VIEW, shape);
  }

  function clearFinancials() {
    drawSpark("fin-visual", null);
    setFigure($("fin-value"), "Open dashboard");
    $("fin-value").classList.remove("is-masked");
    $("fin-meta").replaceChildren();
  }

  // Tesla --------------------------------------------------------------------

  let teslaDrawn = false;
  function clearTesla() {
    teslaDrawn = false;
    $("tesla-name").textContent = "Tesla";
    setFigure($("tesla-figure"), "\u00a0");
    $("tesla-fsd").hidden = true;
    $("tesla-battery").hidden = true;
    $("tesla-meta").replaceChildren();
    $("tesla-visual").querySelector("img")?.remove();
    $("tesla-visual").classList.remove("has-photo");
  }

  // A white Model Y gets our own picture, rendered from the 3D car on the Tesla page
  // (black wheel covers); any other car gets Tesla's.
  const OWN_PICTURE = "/app/tessie-thumb.webp?v=3";
  const TESLA_PICTURE = "/api/tesla/image?view=front&v=2";
  function carPicture(vehicle) {
    if (vehicle.modelCode === "my" && (!vehicle.exteriorColor || /white/i.test(vehicle.exteriorColor))) return OWN_PICTURE;
    return vehicle.hasImage ? TESLA_PICTURE : "";
  }

  // `instant`: it was here last time, so it takes the drawing's place with no fade.
  // `wanted`: the picture this one stands in for, so a redraw keeps the stand-in.
  function showCarPhoto(source, fallback = "", instant = false, wanted = source) {
    const visual = $("tesla-visual");
    const current = visual.querySelector("img");
    if (current && current.dataset.wanted === wanted) return;
    current?.remove();
    visual.classList.toggle("is-instant", instant);
    visual.classList.toggle("has-photo", instant && Boolean(source));
    if (!source) return;
    const image = new Image();
    image.alt = "";
    image.decoding = instant ? "sync" : "async";
    image.dataset.wanted = wanted;
    image.classList.toggle("is-own", source === OWN_PICTURE);
    image.addEventListener("load", () => visual.classList.add("has-photo"));
    image.addEventListener("error", () => {
      if (!image.isConnected) return;
      image.remove();
      visual.classList.remove("has-photo");
      if (fallback) showCarPhoto(fallback, "", false, wanted);
    });
    image.src = source;
    visual.append(image);
  }

  function carState(vehicle) {
    if (vehicle.chargingState === "Charging" || vehicle.chargingState === "Starting") return { text: "Charging", className: "dot is-charging" };
    if (vehicle.state === "online") return { text: "Awake", className: "dot is-online" };
    if (vehicle.state === "asleep" || vehicle.state === "offline") return { text: "Asleep", className: "dot" };
    return { text: "Last known", className: "dot" };
  }

  function renderTesla(status, saved = false) {
    const vehicle = status.connected ? status.vehicle : null;
    if (!vehicle) {
      clearTesla();
      $("tesla-sub").textContent = status.connected ? "Connected" : "Not connected yet";
      setFigure($("tesla-figure"), status.connected ? "Open to load your car" : "Connect your Tesla");
      teslaDrawn = true;
      return;
    }
    teslaDrawn = true;
    const name = "Tesla";
    $("tesla-name").textContent = name;
    $("tesla-sub").textContent = vehicle.model && vehicle.model !== name ? vehicle.model : "Battery, software & security";
    const picture = carPicture(vehicle);
    showCarPhoto(picture, picture === OWN_PICTURE && vehicle.hasImage ? TESLA_PICTURE : "", saved);

    const level = isNumber(vehicle.batteryLevel) ? Math.min(100, Math.max(0, vehicle.batteryLevel)) : null;
    setFigure($("tesla-figure"), level == null ? "" : `${Math.round(level)}%`, level == null ? "Battery unknown" : "Battery");
    $("tesla-battery").hidden = level == null;
    $("tesla-level").style.width = `${level || 0}%`;
    $("tesla-level").classList.toggle("is-low", level != null && level <= 15);
    const fsdPct = status.fsd?.period === "sinceReset" && isNumber(status.fsd.percent) ? status.fsd.percent : null;
    $("tesla-fsd").hidden = false;
    $("tesla-fsd-pct").textContent = fsdPct === null ? "0%" : `${fsdPct}%`;
    bits($("tesla-meta"), [
      carState(vehicle),
      (vehicle.updateAvailable || ACTIVE_UPDATE.includes(vehicle.softwareUpdate?.status)) && { text: "Update available", className: "update-pill" },
    ]);
  }

  // Only what the card shows.
  const TESLA_VIEW = "rebeloHubTesla";
  function saveTesla({ connected, vehicle, fsd }) {
    if (!connected || !vehicle) return saveView(TESLA_VIEW, null);
    const { model, modelCode, exteriorColor, hasImage, batteryLevel, rangeMiles, chargingState, state, updateAvailable, softwareUpdate } = vehicle;
    saveView(TESLA_VIEW, { connected, fsd: fsd ? { period: fsd.period, percent: fsd.percent } : null, vehicle: { model, modelCode, exteriorColor, hasImage, batteryLevel, rangeMiles, chargingState, state, updateAvailable, softwareUpdate: { status: softwareUpdate?.status } } });
  }

  async function loadTesla() {
    if (!teslaDrawn) {
      const saved = readView(TESLA_VIEW);
      if (saved?.vehicle) renderTesla(saved, true);
    }
    try {
      const status = await api("/api/tesla/status");
      if (!isOpen()) return;
      // An answer cut off part-way reads as an empty one, which is not "not connected".
      if (typeof status.connected !== "boolean") throw new TypeError("Load failed");
      teslaFailed = false;
      window.rebeloOffline?.setOffline(false);
      renderTesla(status);
      saveTesla(status);
    } catch (error) {
      teslaFailed = true;
      reportCaught(error, "Hub");
      if (!isOpen()) return;
      window.rebeloOffline?.setOffline(isNetworkError(error));
      // Keep the last good card; only a first load has nothing to show.
      if (teslaDrawn) return;
      $("tesla-sub").textContent = "Couldn't reach your car";
      setFigure($("tesla-figure"), "Open to try again");
    }
  }

  // The connection is back: ask for the car again, once any request that is failing has.
  let teslaFailed = false;
  window.addEventListener("online", async () => {
    await teslaRequest;
    if (!teslaFailed || !isOpen()) return;
    load();
  });
  window.rebeloOffline?.onRetry(() => (isOpen() ? load() : null));

  let teslaRequest;
  function load() {
    renderIntro();
    renderFinancials();
    if (!teslaRequest) {
      const request = loadTesla().finally(() => {
        if (teslaRequest === request) teslaRequest = null;
      });
      teslaRequest = request;
    }
    return teslaRequest;
  }

  // Mark hub card taps so sub-pages can use instant history.back() (meta referrer is no-referrer),
  // and remember scroll position so returning never jumps to the top.
  document.querySelectorAll("#home-cards a.hub-card").forEach((card) => {
    card.addEventListener("click", (event) => {
      // Opened in a new tab: this one stays where it is.
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      try {
        sessionStorage.setItem("rebeloHubNav", "1");
        sessionStorage.setItem("rebeloHubScroll", String(Math.round(window.scrollY)));
      } catch {}
    });
  });

  function restoreHubScroll() {
    try {
      const y = Number(sessionStorage.getItem("rebeloHubScroll"));
      if (Number.isFinite(y) && y > 0) {
        sessionStorage.removeItem("rebeloHubScroll");
        window.scrollTo(0, y);
      }
    } catch {}
  }

  // A kept page comes back where it was; the saved place must not move a later, fresh load.
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    try { sessionStorage.removeItem("rebeloHubScroll"); } catch {}
  });

  start({
    onOpen() {
      const p = load();
      restoreHubScroll();
      return p;
    },
    onResume: load,
    onLock() {
      teslaRequest = null;
      window.rebeloOffline?.setOffline(false);
      clearTesla();
      $("tesla-sub").textContent = "Checking your car…";
      clearFinancials();
    },
  });
})();
