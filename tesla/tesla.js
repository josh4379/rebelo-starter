// The Tesla page: draws GET /api/tesla/vehicle. The only
// things it can do to the car are wake it, manage a software update and set the
// climate, each only when tapped.
(() => {
  "use strict";

  const { $, escapeHtml, reportCaught, start, lock, openSheet, closeSheet, readView, saveView, isOpen } = window.RebeloSession;

  // Every request settles, even when the connection drops part-way through an answer,
  // so no switch or queue is ever left waiting. A command can wake the car first, which
  // takes the site up to half a minute.
  const ASK_MS = 15 * 1000;
  const LOAD_MS = 20 * 1000; // the site may ask Tesla first
  const REFRESH_MS = 30 * 1000;
  const COMMAND_MS = 45 * 1000;
  function api(path, { timeoutMs = ASK_MS, ...options } = {}) {
    let timer = 0;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error("The request timed out."), { name: "AbortError", isTimeout: true })), timeoutMs + 500);
    });
    return Promise.race([window.RebeloSession.api(path, { ...options, timeoutMs }), late]).finally(() => clearTimeout(timer));
  }
  const NO_SITE = "Couldn't reach the site. Check your connection and try again.";
  const friendlyError = (error, fallback = NO_SITE) => (window.RebeloSession.friendlyError ? window.RebeloSession.friendlyError(error, fallback) : error?.status ? error.message : fallback);
  const timedOut = (error) => Boolean(error?.isTimeout) || ["AbortError", "TimeoutError"].includes(error?.name);
  const isNetworkError = (error) => navigator.onLine === false || Boolean(window.RebeloSession.isNetworkError?.(error));
  // A command that got no answer may still have reached the car.
  const commandError = (error) => (timedOut(error) ? "No answer yet. Check the car before trying again." : friendlyError(error));

  // A browser can remember a file that failed to load, so the next try asks for it afresh.
  const misses = {};
  async function loadCode(file) {
    try {
      return await import(misses[file] ? `${file}&retry=${misses[file]}` : file);
    } catch (error) {
      misses[file] = (misses[file] || 0) + 1;
      throw error;
    }
  }

  const UPDATE_LABELS = {
    available: "Available",
    downloading: "Downloading",
    downloading_wifi_wait: "Waiting for Wi-Fi",
    scheduled: "Scheduled",
    installing: "Installing",
  };
  const CHARGE_LABELS = {
    Charging: "Charging",
    Starting: "Starting to charge",
    Complete: "Charge complete",
    Stopped: "Plugged in, not charging",
    NoPower: "Plugged in, no power",
  };
  // Codes sent back by the Tesla sign-in. Anything else gets the general message:
  // text from the address bar is never shown.
  const CONNECT_ERRORS = {
    access_denied: "Tesla sign-in was cancelled, so nothing was connected.",
    login_required: "Tesla needs you to sign in again. Please try once more.",
    invalid_state: "That sign-in link had expired. Please connect again.",
    not_configured: "The Tesla keys haven't been added to the site yet.",
  };
  const CONNECT_FAILED = "Tesla sign-in didn't finish. Please connect again.";
  // A car that is asked for data too often never falls asleep, so the page only
  // checks again by itself while something is moving.
  const ACTIVE_REFRESH_MS = 5 * 60 * 1000;
  const UPDATE_REFRESH_MS = 60 * 1000;
  const RESUME_REFRESH_MS = 60 * 1000;

  const WAKE_POLL_MS = 3000;
  const WAKE_LIMIT_MS = 30 * 1000;

  const state = { data: null, photo: "", loadedAt: 0, loading: false, timer: 0, waking: 0, commanding: false, disconnectArmed: 0 };

  const whole = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
  const gbp = new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP", minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const AC_RATE_GBP_PER_KWH = 0.33; // Default home AC charging rate (GBP/kWh)
  const oneDecimal = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 1 });
  const clock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" });
  const dayClock = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const dayYear = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" });

  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  const show = (value, format) => (isNumber(value) ? format(value) : "—");
  const yesNo = (value, yes, no) => (value === true ? yes : value === false ? no : "—");
  const validDate = (value) => value && !Number.isNaN(Date.parse(value));
  const isToday = (value) => new Date(value).toDateString() === new Date().toDateString();
  const when = (value) => (isToday(value) ? `today at ${clock.format(new Date(value))}` : dayClock.format(new Date(value)));
  // "PearlWhite" → "Pearl White", "Pinwheel18" → "Pinwheel 18"
  const words = (value) => String(value || "").replace(/([a-z])([A-Z0-9])/g, "$1 $2").trim();
  const duration = (minutes) => {
    const total = Math.max(1, Math.round(minutes));
    const hours = Math.floor(total / 60);
    return hours ? `${hours} hr${total % 60 ? ` ${total % 60} min` : ""}` : `${total} min`;
  };

  // `tone`: "good", "alert" or none.
  const line = (label, value, tone = "", note = "") => `<li><div class="line-text"><strong>${escapeHtml(label)}</strong>${note ? `<span>${escapeHtml(note)}</span>` : ""}</div><span class="line-value${tone ? ` is-${tone}` : ""}">${escapeHtml(value)}</span></li>`;
  // Redraws a part only if it has changed, so a quiet update never flickers.
  const painted = new Map();
  function paint(id, markup) {
    if (painted.get(id) === markup && $(id).childNodes.length) return;
    painted.set(id, markup);
    $(id).innerHTML = markup;
  }
  const fact = (label, value) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`;
  // A fact that opens a sheet (one of `SHEETS`).
  const factLink = (label, value, sheet) => `<div class="fact-link"><dt>${escapeHtml(label)}</dt><dd><button type="button" data-open-sheet="${sheet}" aria-haspopup="dialog">${escapeHtml(value)}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button></dd></div>`;
  const aboutMiles = (value) => `~${whole.format(value)} mi`;

  // Notices ------------------------------------------------------------------

  let noticeTimer = 0;
  function notify(text, { tone = "", action = null, onAction = null, sticky = false } = {}) {
    clearTimeout(noticeTimer);
    $("notice").className = `notice${tone ? ` is-${tone}` : ""}`;
    $("notice-text").textContent = text;
    $("notice-action").hidden = !action;
    $("notice-action").textContent = action || "";
    $("notice-action").onclick = onAction;
    $("notice").dataset.from = "";
    $("notice").hidden = false;
    if (!sticky) noticeTimer = setTimeout(hideNotice, 7000);
  }
  function hideNotice() {
    clearTimeout(noticeTimer);
    $("notice").hidden = true;
  }

  // The sign-in with Tesla comes back to #connected or #error=…; Telegram links to #notes.
  let landing = null;
  let openNotesOnLoad = false;
  function readLanding() {
    const hash = location.hash.slice(1);
    if (hash === "connected") landing = { text: "Your Tesla is connected.", tone: "good" };
    else if (hash === "notes") openNotesOnLoad = true;
    else if (hash.startsWith("error=")) {
      const code = new URLSearchParams(hash).get("error") || "";
      landing = { text: Object.hasOwn(CONNECT_ERRORS, code) ? CONNECT_ERRORS[code] : CONNECT_FAILED, tone: "bad", sticky: true };
    } else return;
    history.replaceState(null, "", location.pathname);
  }

  // Picture ------------------------------------------------------------------

  // Tells the browser's cache one car's pictures from another's, without
  // putting the VIN in an address.
  const pictureKey = (vehicle) => {
    if (vehicle.pictureKey) return vehicle.pictureKey; // the saved copy has no VIN
    let hash = 0;
    for (const character of `${vehicle.vin}|${vehicle.exteriorColor}|${vehicle.wheelType}`) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    return hash.toString(36);
  };

  let photoSettled = false; // The picture is up, or couldn't be loaded.
  function hidePhoto() {
    hideModel();
    state.photo = "";
    photoSettled = false;
    $("car-photo").hidden = true;
    $("car-photo").removeAttribute("src");
    $("stage").classList.remove("has-photo", "is-expected");
  }

  // Bump `v` when the server starts asking Tesla for a different picture: browsers
  // keep these for a day. For a white Model Y, show the 3D car's own first frame (one
  // for each theme's lighting) while WebGL starts, so the car takes over unseen.
  const FIRST_FRAMES = { light: "/tesla/model-y-front-light.webp?v=1", dark: "/tesla/model-y-front-dark.webp?v=1" };
  function firstFrame() {
    const chosen = document.documentElement.dataset.theme;
    return FIRST_FRAMES[(chosen ? chosen === "dark" : matchMedia("(prefers-color-scheme: dark)").matches) ? "dark" : "light"];
  }
  // How far back the camera in car3d.js stands on a stage this shape: the frame was taken
  // on one 623 by 331, and is drawn at the size the car will have on this one.
  const cameraDistance = (aspect) => Math.max(2.6 / (0.19438 * aspect), 1.16 / 0.19438) + 0.75;
  const FRAME_ASPECT = 623 / 331;
  function sizePhoto() {
    const photo = $("car-photo");
    const { clientWidth: width, clientHeight: height } = $("stage");
    if (!photo.classList.contains("is-own")) return photo.style.removeProperty("--frame");
    if (width && height) photo.style.setProperty("--frame", `${((height * cameraDistance(FRAME_ASPECT)) / cameraDistance(width / height)).toFixed(1)}px`);
  }
  new ResizeObserver(sizePhoto).observe($("stage"));
  const isWhiteModelY = (vehicle) => vehicle.modelCode === "my" && (!vehicle.exteriorColor || /white/i.test(vehicle.exteriorColor));
  function renderPhoto(vehicle) {
    const own = isWhiteModelY(vehicle);
    if (!own && !vehicle.hasImage) return hidePhoto();
    // Already up: a change of theme only matters to the 3D car, which sees to itself.
    if (own && Object.values(FIRST_FRAMES).includes(state.photo)) return;
    const source = own ? firstFrame() : `/api/tesla/image?view=front&v=2&car=${pictureKey(vehicle)}`;
    if (state.photo === source) return;
    hidePhoto();
    state.photo = source;
    const photo = $("car-photo");
    photo.classList.toggle("is-own", own);
    photo.decoding = own ? "sync" : "async";
    sizePhoto();
    // Shown only once loaded; if it fails, the drawing comes back.
    $("stage").classList.add("is-expected");
    const settled = () => {
      photoSettled = true;
      if (state.data?.vehicle) renderModel(state.data.vehicle);
    };
    photo.onload = () => {
      photo.hidden = false;
      $("stage").classList.add("has-photo");
      settled();
    };
    photo.onerror = () => {
      $("stage").classList.remove("is-expected");
      settled();
    };
    photo.alt = [words(vehicle.exteriorColor), vehicle.model || "Tesla"].filter(Boolean).join(" ");
    photo.src = source;
  }

  // The turning 3D car. It is a white Model Y, so any other car keeps its picture,
  // as does this one until the model is ready or if the browser can't draw it.
  let model = null; // { remove } once showing
  let modelRun = 0; // changes to cancel a load under way
  let modelState = ""; // "", "loading", "shown" or "failed"
  function hideModel() {
    modelRun += 1;
    model?.remove();
    model = null;
    if (modelState !== "failed") modelState = "";
    $("stage").classList.remove("has-model");
  }
  // It is a 2.8 MB download, so it comes last: after the live details and the picture,
  // once the browser is idle. The picture stays on a very slow or data-saving connection.
  let modelQueued = false;
  const whenIdle = (action) => (window.requestIdleCallback ? requestIdleCallback(action, { timeout: 600 }) : setTimeout(action, 600));
  const savesData = () => Boolean(navigator.connection?.saveData) || ["slow-2g", "2g"].includes(navigator.connection?.effectiveType);
  const modelDue = () => Boolean(isOpen() && !modelState && photoSettled && state.data?.vehicle && !state.data.cached && isWhiteModelY(state.data.vehicle) && !savesData());
  function renderModel(vehicle) {
    if (!isWhiteModelY(vehicle)) {
      if (modelState === "loading" || modelState === "shown") hideModel();
      return;
    }
    if (modelQueued || !modelDue()) return;
    modelQueued = true;
    whenIdle(() => {
      modelQueued = false;
      if (modelDue()) loadModel(state.data.vehicle);
    });
  }
  async function loadModel(vehicle) {
    modelState = "loading";
    const run = ++modelRun;
    const lost = () => {
      model = null;
      modelState = "failed";
      $("stage").classList.remove("has-model", "is-expected");
    };
    try {
      const { showCar } = await loadCode("/tesla/car3d.js?v=6");
      if (run !== modelRun) return;
      const shown = await showCar($("stage"), { label: [words(vehicle.exteriorColor), "Model Y"].filter(Boolean).join(" "), onLost: lost });
      if (run !== modelRun) return shown.remove();
      model = shown;
      modelState = "shown";
      $("stage").classList.add("has-model");
    } catch {
      // No WebGL, or the download failed: the picture is still there.
      if (run === modelRun) lost();
    }
  }

  // Drawing ------------------------------------------------------------------

  function setDot(element, text, tone) {
    element.textContent = text;
    element.className = `dot${tone ? ` is-${tone}` : ""}`;
  }

  function renderHero(vehicle, data) {
    $("car-name").textContent = "Tesla";
    const model = [vehicle.model, vehicle.trim].filter(Boolean).join(" ");
    $("car-spec").textContent = [model, words(vehicle.exteriorColor)].filter(Boolean).join(" · ") || "\u00a0";
    const charging = vehicle.charge?.chargingState === "Charging" && !data.stale;
    if (charging) setDot($("car-state"), "Charging", "charging");
    else if (vehicle.state === "online") setDot($("car-state"), vehicle.drive?.shiftState && vehicle.drive.shiftState !== "P" ? "Driving" : "Awake", "online");
    else setDot($("car-state"), data.asleep || vehicle.state === "asleep" ? "Asleep" : "Offline", "");
    renderPhoto(vehicle);
    renderModel(vehicle);
  }

  function renderBattery(charge = {}) {
    const level = isNumber(charge.batteryLevel) ? Math.min(100, Math.max(0, charge.batteryLevel)) : null;
    const limit = isNumber(charge.chargeLimitSoc) ? Math.min(100, Math.max(0, charge.chargeLimitSoc)) : null;
    const charging = charge.chargingState === "Charging";
    paint("battery-level", level == null ? "—" : `${Math.round(level)}<span class="minor">%</span>`);
    $("battery-fill").style.width = `${level || 0}%`;
    $("battery-fill").className = charging ? "is-charging" : level != null && level <= 15 ? "is-low" : "";
    $("battery-limit").hidden = limit == null;
    $("battery-limit").style.left = `${limit || 0}%`;
    $("battery-limit-label").textContent = limit == null ? "" : `Charge limit ${Math.round(limit)}%`;
    $("battery-bar").setAttribute("aria-label", level == null ? "Battery level unknown" : `Battery at ${Math.round(level)}%${limit == null ? "" : `, charge limit ${Math.round(limit)}%`}`);
    // The usual state between charges goes without saying.
    $("charge-state").hidden = charge.chargingState === "Disconnected";
    setDot($("charge-state"), charge.chargingState === "Disconnected" ? "" : CHARGE_LABELS[charge.chargingState] || (charge.chargingState ? words(charge.chargingState) : "Unknown"), charging ? "charging" : charge.chargingState === "Complete" ? "online" : "");
    const cold = isNumber(charge.coldLockedPct) && charge.coldLockedPct > 0;
    $("battery-cold").hidden = !cold;
    $("battery-cold").textContent = cold ? `${whole.format(charge.coldLockedPct)}% cold-locked` : "";

    const energy = show(charge.chargeEnergyAddedKwh, (value) => `+${oneDecimal.format(value)} kWh`);
    const miles = isNumber(charge.chargeMilesAddedRated) && energy !== "—" ? ` (+${whole.format(charge.chargeMilesAddedRated)} mi)` : "";
    const { avgDaysBetweenCharges: days, chargesLast4Weeks: recent, lastCharge } = state.data?.chargingStats || {};
    const lastEnergy = isNumber(lastCharge?.energyKwh) && lastCharge.energyKwh > 0
      ? `+${oneDecimal.format(lastCharge.energyKwh)} kWh`
      : energy;
    const lastCost = lastCharge && isNumber(lastCharge.cost)
      ? (lastCharge.cost === 0 ? " (Free)" : ` (${gbp.format(lastCharge.cost)})`)
      : (isNumber(charge.chargeEnergyAddedKwh) && charge.chargeEnergyAddedKwh > 0
        ? ` (${gbp.format(charge.chargeEnergyAddedKwh * AC_RATE_GBP_PER_KWH)})`
        : "");
    const full = factLink("Est. 100% range", show(charge.fullRangeMiles, aboutMiles), "range");
    const every = isNumber(days) ? oneDecimal.format(days) : "";
    const between = factLink("Charge frequency", every ? `Every ${every} ${every === "1" ? "day" : "days"}` : recent === 1 ? "1 in 4 wks" : "—", "between");
    // Always an even number, so the grid has no empty cell.
    paint("battery-facts", (charging
      ? [
        fact("Time remaining", show(charge.minutesToFull, (value) => (value > 0 ? duration(value) : "Almost done"))),
        fact("Power", show(charge.chargerPowerKw, (value) => `${oneDecimal.format(value)} kW`)),
        fact("Rate", show(charge.chargeRateMph, (value) => `${whole.format(value)} mph`)),
        fact("Added so far", `${energy}${miles}`),
        between,
        full,
      ]
      : [factLink("Last charge", `${lastEnergy}${lastCost}`, "charges"), between, full, fact("Preconditioning", scheduledPrecondition(charge))]
    ).join(""));
  }

  // Ignore saved percentages from before the switch to Tesla’s reset counters.
  function renderFsd() {
    const { percent, fsdMiles, manualMiles } = state.data?.fsd?.period === "sinceReset" ? state.data.fsd : {};
    const share = isNumber(percent) ? `${oneDecimal.format(percent)}%` : "0%";
    const distance = (value) => show(value, (miles) => `${oneDecimal.format(miles)} mi`);
    $("fsd-percent").textContent = $("fsd-share").textContent = share;
    $("fsd-miles").textContent = distance(fsdMiles);
    $("fsd-manual").textContent = distance(manualMiles);
    $("fsd-sw").textContent = state.data?.vehicle?.stateInfo?.carVersion || "—";
  }

  // The battery's charts: days between charges, range at 100% and every charge ----

  const scrubEvents = ["onpointerdown", "onpointermove", "onpointerup", "onpointercancel", "onpointerleave"];
  function clearChart(chart, tip) {
    for (const name of scrubEvents) chart[name] = null;
    chart.classList.remove("is-scrubbing");
    chart.removeAttribute("aria-label");
    chart.replaceChildren();
    tip.hidden = true;
    tip.replaceChildren();
  }
  // Touch or hover to read a chart; `pick` gets the distance from its left edge.
  function scrub(chart, pick, rest) {
    const move = (event) => pick(event.clientX - chart.getBoundingClientRect().left);
    chart.onpointerdown = (event) => {
      if (event.pointerType !== "mouse") chart.setPointerCapture(event.pointerId);
      move(event);
    };
    chart.onpointermove = move;
    chart.onpointerup = (event) => { if (event.pointerType !== "mouse") rest(); };
    chart.onpointercancel = chart.onpointerleave = rest;
  }
  // The floating pill, centred over what is being read but always inside the card.
  function showTip(chart, tip, at, markup) {
    tip.hidden = false;
    tip.innerHTML = markup;
    tip.style.left = "0"; // so its place never limits its width
    const edge = tip.offsetWidth / 2 + 10;
    tip.style.left = `${Math.max(edge, Math.min(tip.parentElement.clientWidth - edge, chart.offsetLeft + at)).toFixed(1)}px`;
  }

  // The last 12 months of a trend. The one under way only counts its days so far.
  function trendMonths(trend) {
    const now = new Date().toISOString();
    return (Array.isArray(trend) ? trend : []).filter((item) => /^\d{4}-\d{2}$/.test(item?.month)).slice(-12).map((item) => {
      const [year, month] = item.month.split("-").map(Number);
      const current = item.month === now.slice(0, 7);
      return {
        item,
        label: item.label || monthShort.format(monthDate(item.month)),
        name: `${monthLong.format(monthDate(item.month))}${current ? " so far" : ""}`,
        current,
        days: current ? Number(now.slice(8, 10)) : new Date(Date.UTC(year, month, 0)).getUTCDate(),
      };
    });
  }

  // A line over `months`, each with a `value` or null. `scale` runs from `low` to `high`.
  function drawLine(chart, tip, { months, scale: { low, high, step }, left, format, none, label }) {
    const width = chart.clientWidth;
    if (!width) return;
    const points = months.map((item, index) => ({ ...item, index })).filter((item) => item.value != null);
    chart.setAttribute("aria-label", `${label}: ${months.map((item) => `${item.name} ${item.value == null ? none.toLowerCase() : format(item.value)}`).join(", ")}`);
    const height = 210;
    const box = { left, right: 10, top: 14, bottom: 26 };
    const x = (index) => box.left + (index / (months.length - 1)) * (width - box.left - box.right);
    const y = (value) => box.top + (1 - (value - low) / (high - low)) * (height - box.top - box.bottom);
    const spot = (item) => `${x(item.index).toFixed(1)} ${y(item.value).toFixed(1)}`;
    // Months next to each other join up; an empty month is bridged by dashes.
    let line = "";
    let bridge = "";
    let area = "";
    let run = [];
    const endRun = () => {
      if (run.length > 1) area += `M${x(run[0].index).toFixed(1)} ${y(low)}L${run.map(spot).join("L")}L${x(run.at(-1).index).toFixed(1)} ${y(low)}Z`;
      run = [];
    };
    points.forEach((item, at) => {
      const before = points[at - 1];
      if (before && item.index - before.index > 1) {
        bridge += `M${spot(before)}L${spot(item)}`;
        endRun();
      }
      line += `${run.length ? "L" : "M"}${spot(item)}`;
      run.push(item);
    });
    endRun();
    const ticks = Array.from({ length: Math.round((high - low) / step) + 1 }, (_, index) => low + index * step);
    const every = width < 420 ? 2 : 1;
    const fill = `${chart.id}-fill`;
    chart.innerHTML = `<svg viewBox="0 0 ${width} ${height}" aria-hidden="true">
      <defs><linearGradient id="${fill}" x1="0" x2="0" y1="0" y2="1"><stop class="spark-top" offset="0"/><stop class="spark-bottom" offset="1"/></linearGradient></defs>
      ${ticks.map((value) => `<path class="trend-grid" d="M${box.left} ${y(value).toFixed(1)}H${width - box.right}"/><text x="${box.left - 8}" y="${(y(value) + 3.5).toFixed(1)}" text-anchor="end">${value}</text>`).join("")}
      ${months.map((item, index) => ((months.length - 1 - index) % every ? "" : `<text x="${x(index).toFixed(1)}" y="${height - 6}" text-anchor="${index === months.length - 1 ? "end" : "middle"}"${index === months.length - 1 ? ` dx="${box.right}"` : ""}>${escapeHtml(item.label)}</text>`)).join("")}
      <path class="trend-area" fill="url(#${fill})" d="${area}"/>
      <path class="trend-bridge" d="${bridge}"/><path class="trend-line" d="${line}"/>
      <path class="trend-cursor" d="M0 ${box.top}V${y(low)}" visibility="hidden"/>
      ${points.map((item) => `<circle class="trend-dot${item.current ? " is-current" : ""}" data-month="${item.index}" cx="${x(item.index).toFixed(1)}" cy="${y(item.value).toFixed(1)}" r="4"/>`).join("")}
    </svg>`;
    const cursor = chart.querySelector(".trend-cursor");
    const dots = [...chart.querySelectorAll(".trend-dot")];
    const mark = (index) => {
      cursor.setAttribute("visibility", index < 0 ? "hidden" : "visible");
      if (index >= 0) cursor.setAttribute("transform", `translate(${x(index).toFixed(1)} 0)`);
      dots.forEach((dot) => dot.classList.toggle("is-active", Number(dot.dataset.month) === index));
    };
    scrub(chart, (at) => {
      const index = Math.max(0, Math.min(months.length - 1, Math.round(((at - box.left) / (width - box.left - box.right)) * (months.length - 1))));
      const item = months[index];
      mark(index);
      showTip(chart, tip, x(index), `<strong>${escapeHtml(item.value == null ? none : format(item.value))}</strong> · ${escapeHtml(item.label)}`);
    }, () => { mark(-1); tip.hidden = true; });
  }

  const daysText = (value) => { const text = oneDecimal.format(value); return `${text} ${text === "1" ? "day" : "days"}`; };

  // What each sheet last drew: when nothing has changed, whatever is being read is left alone.
  const drawn = new Map();
  function changed(name, ...parts) {
    const key = JSON.stringify(parts);
    if (drawn.get(name) === key) return false;
    drawn.set(name, key);
    return true;
  }

  function renderTrend() {
    const chart = $("charge-trend-chart");
    const tip = $("charge-trend-tip");
    const { avgDaysBetweenCharges: recent, chargesLast4Weeks: count = 0, trend } = state.data?.chargingStats || {};
    const months = trendMonths(trend).map(({ item, ...month }) => ({ ...month, charges: Math.max(0, Number(item.charges) || 0), value: isNumber(item.avgDays) && item.avgDays > 0 ? item.avgDays : null }));
    const values = months.map((item) => item.value).filter((value) => value != null);
    // A line needs two months. Shown before it is measured: a hidden chart has no width.
    $("charge-trend-card").hidden = values.length < 2;
    if (!changed("between", months, recent, count, chart.clientWidth)) return;
    // Days over charges, from the first month with one, so a quiet month still counts.
    const known = months.slice(Math.max(0, months.findIndex((item) => item.charges)));
    const total = known.reduce((sum, item) => sum + item.charges, 0);
    const average = total > 1 ? known.reduce((sum, item) => sum + item.days, 0) / total : null;
    paint("charge-trend-summary", tile("Last 4 weeks", show(recent, daysText), { note: count ? plural(count, "charge") : "" })
      + tile("Last 12 months", show(average, daysText), { note: total ? plural(total, "charge") : "" }));
    clearChart(chart, tip);
    if (values.length < 2) return;
    const most = Math.max(...values);
    const step = [1, 2, 5, 10, 20].find((size) => most / size <= 4) || 50;
    drawLine(chart, tip, { months, scale: { low: 0, high: Math.ceil(most / step) * step, step }, left: 24, format: daysText, none: "No charges", label: "Average days between charges" });
  }

  function renderRange() {
    const chart = $("range-trend-chart");
    const tip = $("range-trend-tip");
    const { current, avg12m, trend } = state.data?.rangeStats || {};
    // The saved copy has no `current` (see PRIVATE), so it falls back to the car's own figure.
    const now = isNumber(current) ? current : state.data?.vehicle?.charge?.fullRangeMiles;
    const months = trendMonths(trend).map(({ item, ...month }) => ({ ...month, value: isNumber(item.avgMiles) && item.avgMiles > 0 ? item.avgMiles : null }));
    const values = months.map((item) => item.value).filter((value) => value != null);
    $("range-trend-card").hidden = values.length < 2;
    if (!changed("range", months, now, avg12m, chart.clientWidth)) return;
    paint("range-trend-summary", tile("Current", show(now, aboutMiles)) + tile("12-month avg", show(avg12m, aboutMiles)));
    clearChart(chart, tip);
    if (values.length < 2) return;
    // Ranges differ by a few miles, so the scale is close around them, not from zero.
    const around = (step) => ({ low: Math.floor((Math.min(...values) - 1) / step) * step, high: Math.ceil((Math.max(...values) + 1) / step) * step, step });
    const scale = [5, 10, 20, 50].map(around).find(({ low, high, step }) => (high - low) / step <= 4) || around(100);
    drawLine(chart, tip, { months, scale, left: 32, format: (value) => `${whole.format(value)} mi`, none: "No data", label: "Estimated range at 100%" });
  }

  // Every charge, by day, month or year ---

  const dayMonth = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short" });
  const shortMonth = new Intl.DateTimeFormat("en-GB", { month: "short" });
  let chargesBy = "";

  function chargeList() {
    const { charges } = state.data?.chargingStats || {};
    return (Array.isArray(charges) ? charges : []).filter((item) => validDate(item?.startedAt)).map((item) => ({
      at: new Date(item.startedAt),
      energy: isNumber(item.energyKwh) && item.energyKwh > 0 ? item.energyKwh : null,
      cost: isNumber(item.cost) ? item.cost : null,
      currency: /^[A-Z]{3}$/.test(item.currency) ? item.currency : "GBP",
    }));
  }
  // Costs are added up in the currency each was paid in.
  function addUp(charges) {
    const energies = charges.filter((item) => item.energy != null);
    const costs = new Map();
    for (const { cost, currency } of charges) if (cost != null) costs.set(currency, (costs.get(currency) || 0) + cost);
    return { count: charges.length, energy: energies.length ? energies.reduce((sum, item) => sum + item.energy, 0) : null, costs: [...costs] };
  }
  const kwhText = (value) => `+${(value < 100 ? oneDecimal : whole).format(value)} kWh`;
  function costText(costs) {
    const paid = costs.filter(([, amount]) => amount > 0).sort(([one], [other]) => (other === "GBP") - (one === "GBP"));
    if (!paid.length) return costs.length ? "Free" : "";
    return paid.map(([currency, amount]) => new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amount)).join(" + ");
  }

  // One bar for each day, month or year of the range, oldest first, gaps included.
  function chargeBars(charges, by) {
    const now = new Date();
    const [year, month, day] = [now.getFullYear(), now.getMonth(), now.getDate()];
    const first = charges.reduce((least, item) => (item.at < least ? item.at : least), now);
    const span = (year - first.getFullYear()) * 12 + month - first.getMonth() + 1;
    let unit = "month";
    let count = 12;
    if (by === "week" || by === "month") [unit, count] = ["day", by === "week" ? 7 : 30];
    else if (by === "all") [unit, count] = span <= 18 ? ["month", span] : ["year", year - first.getFullYear() + 1];
    const keyOf = {
      day: (date) => `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`,
      month: (date) => `${date.getFullYear()}-${date.getMonth()}`,
      year: (date) => String(date.getFullYear()),
    }[unit];
    const groups = new Map();
    for (const item of charges) groups.set(keyOf(item.at), [...(groups.get(keyOf(item.at)) || []), item]);
    return Array.from({ length: count }, (_, index) => {
      const back = count - 1 - index;
      const date = unit === "day" ? new Date(year, month, day - back) : unit === "month" ? new Date(year, month - back, 1) : new Date(year - back, 0, 1);
      // Crowded bars are only named here and there: weekly, or every other month.
      const named = count <= 12 || (unit === "day" ? back % 7 === 3 : back % 2 === 0);
      const label = unit === "year" ? keyOf(date) : unit === "month" ? shortMonth.format(date) : (by === "week" ? weekday : dayMonth).format(date);
      const name = unit === "year" ? label : unit === "day" ? dayMonth.format(date) : `${shortMonth.format(date)}${count > 12 ? ` ’${String(date.getFullYear()).slice(-2)}` : ""}`;
      return { label: named ? label : "", name, charges: groups.get(keyOf(date)) || [] };
    }).map((bar) => ({ ...bar, ...addUp(bar.charges) }));
  }

  function renderCharges() {
    const chart = $("charges-chart");
    const tip = $("charges-tip");
    const charges = chargeList();
    if (!chargesBy) chargesBy = chargeBars(charges, "year").some((bar) => bar.count) ? "year" : "all";
    const by = chargesBy;
    const bars = chargeBars(charges, by);
    $("charges-ranges").hidden = $("charges-card").hidden = !charges.length;
    document.querySelectorAll("#charges-ranges button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.by === by)));
    if (!changed("charges", by, bars)) return;
    const total = addUp(bars.flatMap((bar) => bar.charges));
    paint("charges-summary", tile("Total added", total.energy != null ? kwhText(total.energy) : total.count ? "—" : "0 kWh", { note: plural(total.count, "charge") })
      + tile("Total cost", costText(total.costs) || (total.count ? "—" : gbp.format(0))));
    clearChart(chart, tip);
    if (!charges.length) return;
    // Keep foreign charges in the totals and tooltip, never count them as pounds.
    const pounds = (bar) => bar.costs.find(([currency]) => currency === "GBP")?.[1] ?? 0;
    const most = Math.max(1, ...bars.map(pounds));
    const describe = (bar) => [costText(bar.costs), bar.energy != null ? kwhText(bar.energy) : "", bar.count ? plural(bar.count, "charge") : "No charges"].filter(Boolean);
    chart.setAttribute("aria-label", `Charging cost in GBP: ${bars.map((bar) => `${bar.name} ${describe(bar).join(", ")}`).join("; ")}`);
    const crowded = bars.length > 12;
    chart.classList.toggle("is-crowded", crowded);
    chart.replaceChildren(...bars.map((item) => {
      const bar = document.createElement("div");
      const amount = Math.max(0, pounds(item));
      const label = crowded || !amount ? "" : amount < 0.5 ? "<£1" : "£" + whole.format(amount);
      bar.innerHTML = `<b>${escapeHtml(label)}</b><i></i><span>${escapeHtml(item.label) || "&nbsp;"}</span>`;
      bar.style.setProperty("--h", String(amount / most));
      return bar;
    }));
    // A long pill on a small phone breaks between its parts, never inside one.
    const solid = (text) => escapeHtml(text).replace(/ /g, "&nbsp;");
    const mark = (index) => {
      chart.classList.toggle("is-scrubbing", index >= 0);
      [...chart.children].forEach((bar, at) => bar.classList.toggle("is-active", at === index));
    };
    scrub(chart, (at) => {
      const index = Math.max(0, Math.min(bars.length - 1, Math.floor((at / chart.clientWidth) * bars.length)));
      const [lead, ...rest] = describe(bars[index]);
      mark(index);
      showTip(chart, tip, ((index + 0.5) / bars.length) * chart.clientWidth, [solid(bars[index].name), `<strong>${solid(lead)}</strong>`, ...rest.map(solid)].join("&nbsp;· "));
    }, () => { mark(-1); tip.hidden = true; });
  }
  document.querySelectorAll("#charges-ranges button").forEach((button) => button.addEventListener("click", () => { chargesBy = button.dataset.by; renderCharges(); }));

  const SHEETS = {
    between: { id: "charge-trend", render: renderTrend },
    range: { id: "range-trend", render: renderRange },
    charges: { id: "charges", render: renderCharges },
  };
  function renderOpenSheet() {
    for (const { id, render: draw } of Object.values(SHEETS)) if (!$(`${id}-sheet`).hidden) draw();
  }
  function clearSheets() {
    drawn.clear();
    chargesBy = "";
    for (const { id } of Object.values(SHEETS)) {
      clearChart($(`${id}-chart`), $(`${id}-tip`));
      $(`${id}-summary`).replaceChildren();
    }
  }
  $("battery-facts").addEventListener("click", (event) => {
    const sheet = SHEETS[event.target.closest("[data-open-sheet]")?.dataset.openSheet];
    if (!sheet) return;
    openSheet($(`${sheet.id}-sheet`));
    drawn.clear();
    chargesBy = "";
    sheet.render();
  });
  addEventListener("resize", renderOpenSheet);

  // "Off", or the time the car should be ready by: "07:30 · Weekdays". Minutes are the
  // car's own clock; the timestamp, used without them, is shown in UK time.
  const PRECONDITION_DAYS = { weekdays: "Weekdays", all_week: "Every day" };
  function scheduledPrecondition({ preconditioningEnabled, scheduledDepartureTime, scheduledDepartureTimeMinutes, preconditioningTimes }) {
    if (!preconditioningEnabled) return "Off";
    const minutes = scheduledDepartureTimeMinutes;
    const two = (value) => String(value).padStart(2, "0");
    const time = isNumber(minutes) && minutes >= 0 && minutes < 1440
      ? `${two(Math.floor(minutes / 60))}:${two(Math.floor(minutes % 60))}`
      : isNumber(scheduledDepartureTime) && scheduledDepartureTime > 0 ? ukClock.format(new Date(scheduledDepartureTime * 1000)) : "On";
    const days = Object.hasOwn(PRECONDITION_DAYS, preconditioningTimes ?? "") ? PRECONDITION_DAYS[preconditioningTimes] : "";
    return [time, days].filter(Boolean).join(" · ");
  }

  const icon = (paths) => `<svg viewBox="0 0 24 24" aria-hidden="true">${paths}</svg>`;
  const tile = (label, value, { paths = "", tone = "", note = "" } = {}) => `<div class="tile${tone ? ` is-${tone}` : ""}">${paths ? icon(paths) : ""}<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}${note ? ` <small>${escapeHtml(note)}</small>` : ""}</dd></div>`;

  // Each temperature's tile is tinted by how it feels, with its place on a −10° to 40° scale.
  function renderClimate(climate = {}) {
    const degrees = (value) => `${whole.format(value).replace("-", "−")}°`;
    const feel = (value) => (!isNumber(value) ? "" : value < 12 ? "cold" : value >= 21 ? "warm" : "mild");
    const target = show(climate.driverTempSettingC, (value) => `${oneDecimal.format(value)}°C`);
    const temps = [["Inside", climate.insideTempC, target], ["Outside", climate.outsideTempC, ""]];
    paint("temps", temps.map(([label, value, sub]) => `<div class="temp is-${feel(value) || "unknown"}"><span>${label}</span><strong>${show(value, degrees)}</strong><span class="temp-target">${sub ? `Target <b>${sub}</b>` : ""}</span><i class="temp-scale" aria-hidden="true"><b></b></i></div>`).join(""));
    [...$("temps").querySelectorAll(".temp-scale b")].forEach((mark, index) => {
      const value = temps[index][1];
      mark.hidden = !isNumber(value);
      if (isNumber(value)) mark.style.left = `${Math.max(0, Math.min(100, (value + 10) * 2))}%`;
    });
    renderClimateControls(climate);
  }

  // `want` is a target tapped in but not yet confirmed by the car; it is what shows.
  const TEMP = { low: 15, high: 28, step: 0.5, usual: 21, wait: 450 };
  const climateControl = { power: null, want: null, sending: 0, timer: 0, answers: 0, queue: Promise.resolve() };
  // A saved copy has no VIN to send a command to, and may be out of date.
  const canControl = () => Boolean(state.data?.vehicle && !state.data.cached);
  const climateBusy = () => climateControl.power != null || climateControl.want != null || climateControl.sending > 0;
  const targetTemp = () => climateControl.want ?? state.data?.vehicle?.climate?.driverTempSettingC;
  const targetFormat = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

  function renderClimateControls({ isClimateOn } = {}) {
    const { power, want } = climateControl;
    const target = targetTemp();
    const toggle = $("climate-toggle");
    $("climate-card").classList.toggle("is-on", isClimateOn === true);
    toggle.disabled = power != null || !canControl();
    toggle.classList.toggle("is-waking", power != null);
    toggle.setAttribute("aria-checked", String(isClimateOn === true));
    $("climate-label").textContent = power != null ? `Turning ${power ? "on" : "off"}…` : yesNo(isClimateOn, "On", "Off");
    paint("target-temp", show(target, (value) => `${targetFormat.format(value)}<small>°C</small>`));
    $("target-note").textContent = want != null ? "Setting…" : "Target";
    // Not `disabled`, which would drop the keyboard's place on reaching an end.
    $("temp-down").setAttribute("aria-disabled", String(power != null || (isNumber(target) && target <= TEMP.low)));
    $("temp-up").setAttribute("aria-disabled", String(power != null || (isNumber(target) && target >= TEMP.high)));
  }

  const LOCK = '<rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M12 14.5v2"/>';
  const OPENINGS = [
    ["Doors", "doorsOpen", '<path d="M5 20V11l5.5-7H19v16zM5 11.5h14M14.5 15H16"/>'],
    ["Windows", "windowsOpen", '<path d="M4 17.5V13l6-7.5h10v12zM13 5.5v12"/>'],
    ["Frunk", "frunkOpen", '<path d="M3 17h18v-3.5l-4-2.5H8.5L3 13.5zM8.5 11L17 5.5"/><path d="M7 17v2M17 17v2"/>'],
    ["Boot", "trunkOpen", '<path d="M4 19V9.5L8 5h8l4 4.5V19zM4 12.5h16M10 16h4"/>'],
  ];
  // What the car has been asked for and hasn't confirmed: true, false or null.
  const securityControl = { lock: null, sentry: null, confirmUnlock: false, confirmTimer: 0, saves: 0 };
  const sentrySchedule = () => (state.data?.sentrySchedule?.enabled ? state.data.sentrySchedule : null);
  function clearUnlockConfirm() {
    clearTimeout(securityControl.confirmTimer);
    securityControl.confirmTimer = 0;
    securityControl.confirmUnlock = false;
  }
  function renderSecurity(info = {}) {
    const open = OPENINGS.filter(([, key]) => info[key] === true).map(([label]) => label);
    const known = OPENINGS.every(([, key]) => typeof info[key] === "boolean");
    const tone = info.locked === true ? "good" : info.locked === false ? "alert" : "";
    const { lock: locking, sentry, confirmUnlock } = securityControl;
    const confirming = confirmUnlock && info.locked === true && locking == null;
    const detail = confirming ? "Tap again to unlock" : open.length ? `${open.join(", ")} open` : known ? "Everything closed" : "";
    $("lock-state").className = `lock-state${tone ? ` is-${tone}` : ""}${locking != null ? " is-sending" : ""}`;
    $("lock-state").disabled = locking != null || !canControl();
    paint("lock-state", `<span class="lock-badge">${icon(LOCK + (info.locked === false ? '<path d="M8 10.5V7.5a4 4 0 0 1 7.7-1.5"/>' : '<path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>'))}</span>`
      + `<span class="lock-text"><strong>${locking != null ? (locking ? "Locking…" : "Unlocking…") : yesNo(info.locked, "Locked", "Unlocked")}</strong> <span${open.length && !confirming ? ' class="is-alert"' : ""}>${escapeHtml(detail)}</span></span>`
      + (locking == null && state.data?.vehicle ? ` <span class="lock-action">${confirming ? "Confirm" : info.locked === true ? "Unlock" : "Lock"}</span>` : ""));
    const toggle = $("sentry-toggle");
    toggle.disabled = sentry != null || !canControl();
    toggle.classList.toggle("is-waking", sentry != null);
    toggle.setAttribute("aria-checked", String(info.sentryMode === true));
    const plan = sentrySchedule();
    $("sentry-plan").hidden = !plan;
    $("sentry-plan-text").textContent = plan ? `Sentry ${plan.start}–${plan.end} · ${plan.repeat === "daily" ? "Daily" : "Once"}` : "";
    $("sentry-label").textContent = sentry != null ? `Turning ${sentry ? "on" : "off"}…` : "Sentry";
    paint("openings", OPENINGS.map(([label, key, paths]) => tile(label, yesNo(info[key], "Open", "Closed"), { paths, tone: info[key] ? "alert" : "" })).join(""));
  }

  const TYRES = [["fl", "Front left"], ["fr", "Front right"], ["rl", "Rear left"], ["rr", "Rear right"]];
  const LOW_PSI = 36;
  const VERY_LOW_PSI = 30;
  function renderTyres(info = {}) {
    paint("odometer", isNumber(info.odometerMiles) ? `${escapeHtml(whole.format(info.odometerMiles))} <span class="unit">miles</span>` : "—");
    const tpms = info.tpms || {};
    const known = TYRES.map(([id]) => tpms[id]).filter(isNumber);
    const highest = Math.max(...known);
    // As shown, so a tyre marked low never reads as 36.
    const psi = (id) => Math.round(tpms[id]);
    const under = TYRES.filter(([id]) => isNumber(tpms[id]) && psi(id) < LOW_PSI);
    // Or well below the car's own fullest tyre: a slow puncture shows up here first.
    const uneven = TYRES.filter(([id]) => isNumber(tpms[id]) && psi(id) >= LOW_PSI && highest - tpms[id] >= 4);
    const tone = (id) => (!isNumber(tpms[id]) ? "unknown" : psi(id) < VERY_LOW_PSI ? "bad" : under.concat(uneven).some(([item]) => item === id) ? "low" : "good");
    // A render of model-y.glb from straight above, nose up.
    paint("tyres", '<img class="tyre-car" src="/tesla/model-y-top.webp?v=1" alt="" width="320" height="640" decoding="async">'
      + TYRES.map(([id, label]) => `<p class="tyre is-${id} is-${tone(id)}"><strong>${isNumber(tpms[id]) ? psi(id) : "—"}</strong><span>${label}${["low", "bad"].includes(tone(id)) ? " · Low" : ""}</span></p>`).join(""));
    $("tyres-unit").hidden = !known.length;
  }

  function activeUpdate(vehicle) {
    const update = vehicle?.stateInfo?.softwareUpdate;
    return update && Object.hasOwn(UPDATE_LABELS, update.status) ? update : null;
  }

  // Installs are planned in UK time, whatever the phone is set to: "02:00 (24 Dec)".
  const ukClock = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  const ukDay = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Europe/London" });

  // What the banner and the software card say about an update. `percent` fills the
  // bar while something is moving. A downloaded update that comes without a figure
  // counts as 100%; a lower figure from the car is shown as it is.
  function isInstalling(update) {
    if (!update) return false;
    if (update.status === "installing") return true;
    if (update.status === "scheduled") {
      if (isNumber(update.installPerc) && update.installPerc > 0) return true;
      if (isNumber(update.scheduledTimeMs) && update.scheduledTimeMs > 0 && update.scheduledTimeMs <= Date.now()) return true;
    }
    return false;
  }

  function describeUpdate(update) {
    const percentOf = (value) => (isNumber(value) ? Math.min(100, Math.max(0, Math.round(value))) : null);
    const downloaded = percentOf(update.downloadPerc);
    const installed = percentOf(update.installPerc);
    const planned = isNumber(update.scheduledTimeMs) && update.scheduledTimeMs > 0 ? new Date(update.scheduledTimeMs) : null;
    const label = UPDATE_LABELS[update.status];
    if (isInstalling(update)) {
      return { label: "Installing", percent: installed ?? 0 };
    }
    switch (update.status) {
      case "downloading":
      case "downloading_wifi_wait":
        return { label, percent: downloaded };
      case "scheduled":
        return { label, percent: downloaded ?? 100, when: planned ? `Scheduled for ${ukClock.format(planned)} (${ukDay.format(planned)})` : "" };
      default:
        return { label, percent: downloaded ?? 100 };
    }
  }

  function renderUpdate(vehicle) {
    const update = activeUpdate(vehicle);
    $("update-banner").hidden = !update;
    if (!update) return;
    const { label, percent, when: planned = "" } = describeUpdate(update);
    const installing = isInstalling(update);
    $("update-title").textContent = update.version ? `Version ${update.version}` : "New version";
    $("update-status").textContent = label;
    // Full once downloaded; while downloading or installing, the figure rides inside the bar.
    const track = $("update-track");
    const showPercent = percent != null && (installing || percent < 100);
    track.className = `update-track${percent == null ? " is-waiting" : !showPercent ? " is-full" : percent < 16 ? " is-early" : ""}`;
    track.style.setProperty("--done", `${percent ?? 100}%`);
    track.setAttribute("aria-label", installing ? "Installed" : "Downloaded");
    if (percent == null) track.removeAttribute("aria-valuenow");
    else track.setAttribute("aria-valuenow", String(percent));
    $("update-percent").textContent = showPercent ? `${percent}%` : "";
    $("update-note").textContent = planned;
    $("update-note").hidden = !planned;
    renderControls(update);
  }

  const isCharging = (charge) => charge?.chargingState === "Charging" || charge?.chargingState === "Starting";
  // An older saved copy may be of a charge that has long finished.
  const CHARGE_COPY_MS = 30 * 60 * 1000;

  function renderCharging({ charge = {}, updatedAt }, data) {
    const old = data.cached && !(Date.now() - Date.parse(updatedAt) < CHARGE_COPY_MS);
    const shown = isCharging(charge) && !data.stale && !data.asleep && !old;
    $("charge-banner").hidden = !shown;
    if (!shown) return;
    const percentOf = (value) => (isNumber(value) ? Math.min(100, Math.max(0, Math.round(value))) : null);
    const level = percentOf(charge.batteryLevel);
    const limit = percentOf(charge.chargeLimitSoc);
    const power = charge.chargingState === "Charging" && charge.chargerPowerKw > 0 ? charge.chargerPowerKw : null;
    const ahead = limit != null && (level == null || limit > level);
    $("charge-kicker").textContent = charge.fastChargerPresent || charge.chargerPowerKw >= 50 ? "Supercharging" : "Charging";
    $("charge-title").textContent = level == null ? "Battery" : `${level}%${ahead ? ` → ${limit}%` : ""}`;
    $("charge-power").textContent = power == null ? "Starting" : `${oneDecimal.format(power)} kW`;
    const track = $("charge-track");
    track.className = `update-track${level == null ? " is-waiting" : level < 16 ? " is-early" : ""}`;
    track.style.setProperty("--done", `${level ?? 100}%`);
    if (level == null) track.removeAttribute("aria-valuenow");
    else track.setAttribute("aria-valuenow", String(level));
    $("charge-percent").textContent = level == null ? "" : `${level}%`;
    $("charge-limit").hidden = !(ahead && level != null && limit < 100);
    $("charge-limit").style.left = `${limit ?? 0}%`;
    const minutes = isNumber(charge.minutesToFull) ? Math.round(charge.minutesToFull) : null;
    const left = minutes > 0
      ? `${[minutes >= 60 && `${Math.floor(minutes / 60)}h`, minutes % 60 && `${minutes % 60}m`].filter(Boolean).join(" ")} left`
      : minutes === 0 && power != null ? "Almost done" : ""; // before the power arrives, 0 only means not worked out yet
    const note = [
      left,
      charge.chargeEnergyAddedKwh > 0 && `+${oneDecimal.format(charge.chargeEnergyAddedKwh)} kWh`,
      charge.chargeRateMph > 0 && `${whole.format(charge.chargeRateMph)} mph`,
    ].filter(Boolean).join(" · ");
    $("charge-note").textContent = note;
    $("charge-note").hidden = !note;
  }

  // The release notes always; install and schedule once the site has a key to send them with.
  function renderControls(update) {
    const installing = isInstalling(update);
    const scheduled = update.status === "scheduled" && !installing;
    const show = Boolean(state.data?.configured?.virtualKey) && (scheduled || update.status === "available");
    $("update-controls").hidden = false;
    $("install-button").hidden = $("schedule-button").hidden = !show;
    if (!show) return showPanel(null);
    $("schedule-button").textContent = scheduled ? "Reschedule" : "Schedule";
    const time = isNumber(update.expectedDurationSec) && update.expectedDurationSec > 0 ? `about ${duration(update.expectedDurationSec / 60)}` : "a while";
    $("install-question").textContent = `Install now? The car can't be driven for ${time}, and it can't be stopped once it starts.`;
  }

  // Opens one of the two panels under the buttons, or neither.
  function showPanel(name) {
    for (const item of ["install", "schedule"]) {
      $(`${item}-panel`).hidden = item !== name;
      $(`${item}-button`).setAttribute("aria-expanded", String(item === name));
    }
  }

  // Release notes ----------------------------------------------------------------

  const releaseNotes = { key: "", data: null, run: 0, entry: null }; // entry: a past update, or null for the one waiting
  const make = (tag, className, text = "") => {
    const item = document.createElement(tag);
    item.className = className;
    item.textContent = text;
    return item;
  };

  const ukDateTime = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Europe/London" });
  // When an update went on, or was found if that is all that's known (or it's still waiting).
  function historyDate(entry) {
    const installed = [entry.installedAt, entry.detectedAt, entry.timestamp].find(validDate);
    const at = installed || (validDate(entry.notifiedAt) ? entry.notifiedAt : null);
    if (!at) return "";
    const waiting = activeUpdate(state.data?.vehicle)?.version === entry.version;
    return `${installed && !waiting ? "Installed" : "Found"} ${ukDateTime.format(new Date(at))}`;
  }

  function openNotes(entry = null) {
    releaseNotes.entry = entry;
    openSheet($("notes-sheet"));
    $("notes-body").scrollTop = 0;
    loadNotes();
  }

  async function loadNotes() {
    const { vehicle } = state.data || {};
    const { entry } = releaseNotes;
    const version = entry ? entry.version : activeUpdate(vehicle)?.version || "";
    const key = `${vehicle?.vin}|${version}|${entry ? historyDate(entry) : ""}`;
    const title = (shown) => [shown && `Version ${shown}`, entry && historyDate(entry)].filter(Boolean).join("\n");
    if (releaseNotes.data && releaseNotes.key === key) return;
    clearNotes();
    const { run } = releaseNotes;
    $("notes-version").textContent = title(version);
    const waiting = make("div", "note-card is-loading");
    waiting.setAttribute("role", "status");
    waiting.setAttribute("aria-label", "Loading the release notes");
    const lines = make("div", "note-text");
    lines.append(make("i", ""), make("i", ""), make("i", ""));
    waiting.append(make("div", "note-image"), lines);
    $("notes-body").replaceChildren(waiting);
    try {
      const data = await api(`/api/tesla/release-notes${entry ? `?version=${encodeURIComponent(version)}` : ""}`, { timeoutMs: REFRESH_MS });
      if (!Object.keys(data).length) throw new TypeError("Load failed");
      if (run !== releaseNotes.run || !isOpen()) return;
      const notes = (Array.isArray(data.notes) ? data.notes : []).filter((note) => note?.title || note?.description);
      // Never another version's notes under this one's name.
      const other = data.version || version;
      if (entry && !version.startsWith(other) && !other.startsWith(version)) notes.length = 0;
      if (!entry) $("notes-version").textContent = title(data.stagedVersion || data.version || version);
      if (!notes.length) return showNotesMessage(entry ? "Tesla hasn't shared notes for this version." : "Tesla hasn't shared notes for this version yet.");
      $("notes-body").replaceChildren(...notes.map(noteCard));
      Object.assign(releaseNotes, { key, data });
    } catch (error) {
      if (run !== releaseNotes.run || !isOpen()) return;
      reportCaught(error, "Tesla release notes");
      const retry = make("button", "button", "Try again");
      retry.type = "button";
      retry.addEventListener("click", loadNotes);
      showNotesMessage("The release notes couldn't be loaded.", retry);
    }
  }

  function noteCard(note) {
    const card = make("article", "note-card");
    // Only this site's own copy of Tesla's pictures.
    if (typeof note.imageUrl === "string" && note.imageUrl.startsWith("/api/tesla/release-note-image?")) {
      const image = make("img", "note-image");
      image.alt = "";
      image.decoding = "async";
      image.addEventListener("error", () => image.remove());
      image.src = note.imageUrl;
      card.append(image);
    }
    const text = make("div", "note-text");
    if (note.title) text.append(make("h3", "", note.title));
    if (note.subtitle) text.append(make("p", "note-subtitle", note.subtitle));
    if (note.description) text.append(make("p", "note-description", note.description));
    card.append(text);
    return card;
  }

  function showNotesMessage(text, ...more) {
    const box = make("div", "notes-message");
    box.append(make("p", "", text), ...more);
    $("notes-body").replaceChildren(box);
  }

  function clearNotes() {
    releaseNotes.run += 1;
    releaseNotes.data = null;
    $("notes-body").replaceChildren();
    $("notes-version").textContent = "";
  }

  function updateSummary(update) {
    const { label, percent } = describeUpdate(update);
    return label.toLowerCase().replace("wi-fi", "Wi-Fi") + (percent == null || percent >= 100 ? "" : ` ${percent}%`);
  }

  function renderSoftware(vehicle, data) {
    const update = activeUpdate(vehicle);
    $("software-version").textContent = vehicle?.stateInfo?.carVersion || "—";
    $("software-status").textContent = update
      ? `${update.version || "A new version"}: ${updateSummary(update)}`
      : vehicle?.stateInfo?.carVersion ? "No update waiting" : "Version unknown";
    const history = Array.isArray(data.updateHistory) ? data.updateHistory : [];
    paint("update-history", history.length
      ? history.map((item, index) => {
        const text = `<span class="line-text"><strong>${escapeHtml(item.version || "Unknown version")}</strong><span>${escapeHtml(historyDate(item))}</span></span>`;
        return item.version
          ? `<li><button class="history-row" type="button" data-index="${index}" aria-haspopup="dialog">${text}<svg class="chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button></li>`
          : `<li>${text}</li>`;
      }).join("")
      : `<li class="history-empty">No updates yet</li>`);
  }

  function renderSetup(data) {
    const { tesla, telegram } = data.configured || {};
    const step = (done, title, detail) => `<li class="${done ? "is-done" : ""}"><span class="step-mark" aria-hidden="true"><svg viewBox="0 0 24 24">${done ? '<path d="M6 12.5l4 4 8-9"/>' : '<circle cx="12" cy="12" r="2.5"/>'}</svg></span><div><strong>${title}</strong>${detail ? `<span>${detail}</span>` : ""}</div></li>`;
    $("setup-steps").innerHTML = [
      step(tesla, "Tesla developer keys", tesla
        ? ""
        : `Create an app at developer.tesla.com with the return address <code>${escapeHtml(location.origin)}/api/tesla/callback</code>, then add <code>TESLA_CLIENT_ID</code> and <code>TESLA_CLIENT_SECRET</code> as Worker secrets.`),
      step(false, "Your Tesla account", ""),
      step(telegram, "Telegram alerts", telegram
        ? ""
        : "Optional. Add <code>TELEGRAM_BOT_TOKEN</code> and <code>TELEGRAM_CHAT_ID</code> as Worker secrets to be told about updates."),
    ].join("");
    $("connect-button").hidden = !tesla;
  }

  function renderSettings(data) {
    const { vehicle, telegram = {} } = data;
    const vehicles = Array.isArray(data.vehicles) ? data.vehicles : [];
    $("connection-badge").className = `status-badge ${data.connected ? (data.error ? "is-warn" : "is-ok") : ""}`;
    $("connection-title").textContent = data.connected ? (data.error ? "Tesla needs attention" : "Tesla connected") : "Tesla not connected";
    $("connection-detail").textContent = data.error || (data.connected || data.configured?.tesla ? "" : "Developer keys haven't been added");
    $("telegram-badge").className = `status-badge ${telegram.configured ? "is-ok" : ""}`;
    $("telegram-title").textContent = telegram.configured ? "Telegram alerts" : "Telegram not configured";
    document.querySelectorAll("[data-telegram-test]").forEach((button) => { button.hidden = !telegram.configured; });
    $("disconnect-button").hidden = !data.connected;
    $("key-section").hidden = !data.connected;
    $("vehicle-section").hidden = vehicles.length < 2;
    $("vehicle-list").replaceChildren(...vehicles.map((item) => {
      const button = document.createElement("button");
      const current = item.vin === vehicle?.vin;
      button.type = "button";
      button.className = "setting-row is-action car-choice";
      button.setAttribute("aria-pressed", String(current));
      // The last digits tell two cars with the same name apart.
      button.innerHTML = `<span class="setting-text"><strong>${escapeHtml(item.displayName || "Tesla")}</strong><span>VIN ending ${escapeHtml(String(item.vin).slice(-6))}</span></span><svg class="car-tick" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12.5l4 4 8-9"/></svg>`;
      button.addEventListener("click", () => { if (!current) selectVehicle(item); });
      return button;
    }));
  }

  function renderWake() {
    const toggle = $("wake-toggle");
    const awake = state.data?.vehicle?.state === "online";
    const waking = Boolean(state.waking);
    toggle.hidden = !state.data?.connected;
    toggle.disabled = waking || Boolean(state.data?.cached);
    toggle.classList.toggle("is-waking", waking);
    toggle.classList.toggle("is-loading", state.loading && !waking);
    toggle.setAttribute("aria-checked", String(awake && !waking));
    toggle.setAttribute("aria-label", waking ? "Waking the car" : "Car awake");
    $("wake-label").textContent = waking ? "Waking…" : awake ? "Awake" : "Asleep";
  }

  function render() {
    const { data } = state;
    if (!data) return;
    const { vehicle } = data;
    // A saved copy may be out of date, so keep vehicle controls disabled until live data arrives,
    // while leaving the 3D car and page scrolling/map interactive immediately.
    const staleCopy = Boolean(data.cached);
    $("car").inert = false;
    $("car").classList.toggle("is-cached", staleCopy);
    for (const id of ["temp-down", "temp-up", "sentry-plan", "install-button", "schedule-button"]) $(id).disabled = staleCopy || (state.commanding && /-button$/.test(id));
    if (!data.cached) saveCopy();
    renderSettings(data);
    renderWake();
    $("setup").hidden = data.connected;
    $("car").hidden = !data.connected;
    if (!data.connected) return renderSetup(data);
    // Connected, but the car has been asleep since: every card shows a dash.
    const car = vehicle || { displayName: data.vehicles?.[0]?.displayName, state: "asleep" };
    renderUpdate(car);
    renderCharging(car, data);
    renderHero(car, data);
    renderBattery(car.charge);
    renderFsd();
    renderOpenSheet();
    renderClimate(car.climate);
    renderSecurity(car.stateInfo);
    renderTyres(car.stateInfo);
    renderSoftware(vehicle, data);
  }

  // Saved copy ---------------------------------------------------------------

  // What the page last showed, drawn at once on the next visit until the live answer
  // is in. It leaves out the VIN and everywhere the car has been, so only the base tiles draw until trips arrive.
  const COPY = "rebeloTeslaCache";
  const PRIVATE = new Set(["vin", "vehicles", "current", "hotspots", "routes", "superchargers", "lat", "lng", "route", "startLat", "startLng", "endLat", "endLng", "startPlace", "endPlace", "heading", "speedMph"]);
  const countRoutes = (data) => data.routeCount ?? (data.routes || []).filter((line) => line?.length > 1).length;
  // Superchargers only: not home, nor family with a plug.
  const countChargers = (data) => (data.superchargers || []).filter((place) => !["home", "ac"].includes(place.kind)).length;
  function saveCopy() {
    const { data } = state;
    if (!isOpen() || !data) return;
    if (!data.connected || !data.vehicle) return saveView(COPY, null);
    const copy = {
      // Not where it has charged.
      data: { ...data, error: null, cached: true, chargingStats: data.chargingStats && { ...data.chargingStats, lastCharge: data.chargingStats.lastCharge && { ...data.chargingStats.lastCharge, name: undefined }, charges: data.chargingStats.charges?.map((item) => ({ ...item, name: undefined })) }, vehicle: { ...data.vehicle, pictureKey: pictureKey(data.vehicle) } },
      trips: trips.data && { ...trips.data, cached: true, routeCount: countRoutes(trips.data), chargers: trips.data.chargers ?? countChargers(trips.data), recentDrives: (trips.data.recentDrives || []).slice(0, 20) },
    };
    saveView(COPY, JSON.parse(JSON.stringify(copy, (key, value) => (PRIVATE.has(key) ? undefined : value))));
  }

  function showCopy() {
    const copy = state.data ? null : readView(COPY);
    if (!copy?.data?.vehicle) return;
    try {
      state.data = copy.data;
      render();
      if (copy.trips) {
        trips.data = copy.trips;
        renderTrips();
      }
    } catch (error) {
      // An older copy this version can't draw: wait for the live one.
      reportCaught(error, "Tesla copy");
      state.data = null;
      trips.data = null;
      saveView(COPY, null);
    }
  }

  // Loading ------------------------------------------------------------------

  let backOnline = false; // the connection came back during a load
  let unreached = false; // the last load got no answer: the Offline pill says so
  function setUnreached(on) {
    unreached = on;
    window.rebeloOffline?.setOffline(on);
  }
  async function load({ refresh = false, tripsStarted = false } = {}) {
    if (state.loading) return;
    state.loading = true;
    let failed = false;
    let answered = false;
    renderWake();
    const { answers } = climateControl;
    const { saves } = securityControl;
    try {
      const data = await api(`/api/tesla/vehicle${refresh ? "?refresh=1" : ""}`, { timeoutMs: refresh ? REFRESH_MS : LOAD_MS });
      if (!isOpen()) return;
      checkAnswer(data);
      answered = true;
      setUnreached(false);
      // The climate was changed meanwhile: that answer is newer than this one.
      const held = state.data?.vehicle;
      if (answers !== climateControl.answers && held && data.vehicle?.vin === held.vin) {
        data.vehicle.climate = held.climate;
        const { locked, sentryMode } = held.stateInfo || {};
        data.vehicle.stateInfo = { ...data.vehicle.stateInfo, locked, sentryMode };
      }
      if (saves !== securityControl.saves) data.sentrySchedule = state.data?.sentrySchedule;
      state.data = data;
      state.loadedAt = Date.now();
      render();
      if (!data.connected) clearTrips();
      else if (!tripsStarted) loadTrips();
      if (data.error) {
        const reconnect = /reconnect/i.test(data.error);
        notify(data.error, { tone: "bad", sticky: true, action: reconnect ? "Reconnect" : null, onAction: reconnect ? connect : null });
        $("notice").dataset.from = "load";
      } else if ($("notice").dataset.from === "load") {
        hideNotice();
      }
    } catch (error) {
      reportCaught(error, "Tesla");
      if (!isOpen()) return;
      failed = true;
      if (!state.data) $("car").hidden = true;
      const offline = !answered && isNetworkError(error);
      setUnreached(offline);
      if (!offline) notify(friendlyError(error), { tone: "bad", sticky: true, action: "Try again", onAction: () => load({ refresh }) });
      else if (!state.data) notify("Your car hasn’t been saved on this device yet.", { sticky: true });
      else if ($("notice").dataset.from === "load") hideNotice();
      if (!offline || !state.data) $("notice").dataset.from = "load";
    } finally {
      state.loading = false;
      renderWake();
      schedule();
      const again = backOnline && failed;
      backOnline = false;
      if (again) reconnect();
    }
  }
  // An answer cut off part-way reads as an empty one, which is not "not connected".
  function checkAnswer(data) {
    if (typeof data?.connected !== "boolean") throw new TypeError("Load failed");
  }

  // The connection is back, or Retry on the Offline pill: load whatever is still missing.
  function reconnect() {
    if (!isOpen()) return;
    let loads = null;
    if (state.loading) backOnline = true;
    else if (unreached || !state.data || state.data.cached || (!$("notice").hidden && $("notice").dataset.from === "load")) {
      const tripsStarted = Boolean(state.data?.connected);
      loads = Promise.all([tripsStarted && loadTrips(), load({ tripsStarted })]);
    } else if (trips.failed) loads = loadTrips();
    if (journeyOpen() && !$("journey-retry").hidden) loadJourney();
    if (modelState === "failed") {
      modelState = "";
      if (state.data?.vehicle) renderModel(state.data.vehicle);
    }
    return loads;
  }
  window.addEventListener("online", reconnect);
  window.rebeloOffline?.onRetry(reconnect);

  // Live updates --------------------------------------------------------------------

  // While the page is on screen, new details the car sends in are picked up from
  // the site's own copy. /status only ever reads that copy; /vehicle asks Tesla once
  // the copy is 5 minutes old, so it is only read here just after it has changed.
  const LIVE_MS = 15 * 1000;
  const LIVE_SLOWEST_MS = 5 * 60 * 1000;
  const LIVE_FRESH_MS = 4 * 60 * 1000;
  const live = { timer: 0, run: 0, wait: LIVE_MS };
  function stopLive() {
    clearTimeout(live.timer);
    live.run += 1;
  }
  function startLive() {
    stopLive();
    const { run } = live;
    live.wait = LIVE_MS;
    const next = () => {
      live.timer = setTimeout(async () => {
        if (document.hidden || !isOpen()) return; // onResume starts it again
        await readLive(() => run === live.run && isOpen());
        if (run === live.run) next();
      }, live.wait);
    };
    next();
  }
  async function readLive(current) {
    const held = state.data;
    const idle = () => current() && state.data === held && !state.loading && !state.waking && !state.commanding && !climateBusy();
    if (!held?.connected || !idle()) return;
    if (held.cached) return void load(); // the first load failed
    try {
      const status = await api("/api/tesla/status");
      checkAnswer(status);
      const { connected, vehicle } = status;
      live.wait = LIVE_MS;
      if (unreached && idle()) return void load(); // back in touch
      // Another car, or signed out of Tesla, on another device: start afresh.
      if (!idle()) return;
      if (!connected || (vehicle && held.vehicle && vehicle.vin !== held.vehicle.vin)) return void load();
      if (!vehicle) return;
      const age = Date.now() - Date.parse(vehicle.updatedAt);
      if (vehicle.updatedAt !== held.vehicle?.updatedAt && age < LIVE_FRESH_MS) {
        const data = await api("/api/tesla/vehicle");
        if (!idle()) return;
        checkAnswer(data);
        state.data = data;
        state.loadedAt = Date.now();
        render();
        schedule();
        if (!data.error && $("notice").dataset.from === "load") hideNotice();
        if (data.connected) loadTrips();
        else clearTrips();
      } else if (held.vehicle && vehicle.state !== held.vehicle.state) {
        // Fallen asleep or woken, with nothing else new yet.
        state.data = { ...held, asleep: vehicle.state !== "online", vehicle: { ...held.vehicle, state: vehicle.state } };
        render();
        schedule();
      }
    } catch {
      // Quietly try again, less often each time.
      live.wait = Math.min(live.wait * 2, LIVE_SLOWEST_MS);
    }
  }

  function schedule() {
    clearTimeout(state.timer);
    const vehicle = state.data?.vehicle;
    const update = vehicle?.stateInfo?.softwareUpdate;
    const startingSoon = update?.status === "scheduled" && isNumber(update.scheduledTimeMs) && update.scheduledTimeMs - Date.now() <= 3 * 60 * 1000;
    const updating = isInstalling(update) || update?.status === "downloading" || startingSoon;
    if (updating && isOpen()) {
      state.timer = setTimeout(() => { if (!document.hidden) load({ refresh: true }); }, UPDATE_REFRESH_MS);
      return;
    }
    const moving = vehicle?.state === "online" && isCharging(vehicle.charge);
    if (moving && isOpen()) state.timer = setTimeout(() => { if (!document.hidden) load(); }, ACTIVE_REFRESH_MS);
  }

  // Map, mileage and journeys -----------------------------------------------------

  const MAP_WAITING = "No routes yet";
  const JOURNEYS_SHOWN = 6;
  const monthShort = new Intl.DateTimeFormat("en-GB", { month: "short", timeZone: "UTC" });
  const monthLong = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
  const journeyDay = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const monthDate = (month) => new Date(`${month}-15T12:00:00Z`);
  const plural = (count, one, many = `${one}s`) => `${whole.format(count)} ${count === 1 ? one : many}`;
  const loadMapCode = () => loadCode("/tesla/map.js?v=16");
  const trips = { data: null, run: 0, map: null, mapLoading: false, watcher: null, by: "month", all: false, failed: false };

  // The map, journeys and mileage are apart on the page, but they come and go together.
  function showTrips(on) {
    for (const id of ["map-panel", "journeys-panel", "trips"]) $(id).hidden = !on;
  }

  async function loadTrips() {
    const run = ++trips.run;
    try {
      const data = await api("/api/tesla/trips", { timeoutMs: REFRESH_MS });
      if (run !== trips.run || !isOpen()) return;
      if (!Object.keys(data).length) throw new TypeError("Load failed");
      trips.failed = false;
      // Nothing new: leave the map, and any bar being read, alone.
      if ((trips.map || trips.watcher) && JSON.stringify(data) === JSON.stringify(trips.data)) return;
      trips.data = data;
      renderTrips();
      saveCopy();
    } catch (error) {
      if (run !== trips.run || !isOpen()) return;
      trips.failed = true;
      reportCaught(error, "Tesla trips");
      // Keep what is already drawn; only a first load has nothing to show.
      if (trips.data && !trips.data.cached) return;
      showTrips(true);
      showMapMessage("Your trips couldn't be loaded.", "Try again", loadTrips);
    }
  }

  function clearTrips() {
    trips.run += 1;
    trips.data = null;
    trips.all = false;
    trips.failed = false;
    if (journeyOpen()) closeSheet();
    clearJourney();
    setMapFull(false);
    stopWatchingMap();
    trips.map?.remove();
    trips.map = null;
    showTrips(false);
    $("map").hidden = true;
    for (const id of ["ownership", "mileage-facts", "mileage-bars", "journeys"]) $(id).replaceChildren();
    for (const id of ["map-count", "mileage-caption"]) $(id).textContent = "";
    $("mileage-bars").removeAttribute("aria-label");
  }

  function showMapMessage(text, label, action) {
    stopWatchingMap();
    $("map").hidden = true;
    $("map-empty").hidden = false;
    $("map-message").textContent = text;
    $("map-action").hidden = !label;
    $("map-action").textContent = label || "";
    $("map-action").onclick = action || null;
  }

  function renderTrips() {
    const { data } = trips;
    showTrips(true);
    renderMap(data);
    renderMileage(data);
    renderBars();
    renderJourneys(data);
  }

  // The map's code and tiles wait until its panel is within reach of the screen.
  const MAP_REACH = 300;
  function mapInReach() {
    const panel = $("map-panel");
    if (!window.IntersectionObserver || panel.classList.contains("is-fullscreen")) return true;
    const { top, bottom } = panel.getBoundingClientRect();
    return bottom > -MAP_REACH && top < window.innerHeight + MAP_REACH;
  }
  function stopWatchingMap() {
    trips.watcher?.disconnect();
    trips.watcher = null;
  }
  function watchMap() {
    if (trips.watcher) return;
    const watcher = new IntersectionObserver((entries) => {
      if (trips.watcher !== watcher || !entries.some((entry) => entry.isIntersecting)) return;
      renderMap(trips.data, true);
    }, { rootMargin: `${MAP_REACH}px` });
    trips.watcher = watcher;
    watcher.observe($("map-panel"));
  }

  async function renderMap(data, inReach = Boolean(trips.map) || mapInReach()) {
    const routes = countRoutes(data);
    const chargers = data.chargers ?? countChargers(data);
    // On a phone the pin and number stand for the word.
    paint("map-count", (routes ? `<span>${plural(routes, "route")}</span> ` : "")
      + (chargers ? `<span class="charger-count"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.6 2.6 5.4 13.7h5.5L10 21.4l8.6-11.6h-5.7z"/></svg>${whole.format(chargers)}<span class="charger-word"> ${chargers === 1 ? "Supercharger" : "Superchargers"}</span></span>` : ""));
    // The saved summary has no coordinates. Mount the regional map anyway
    // and reuse its canvas and cached tiles when the private overlays arrive.
    if (!data.cached && !data.current && !routes && !chargers) return showMapMessage(MAP_WAITING, "Reconnect Tesla", connect);
    $("map-empty").hidden = true;
    $("map").hidden = false;
    if (!trips.map) {
      if (trips.mapLoading) return;
      if (!inReach) return watchMap();
      stopWatchingMap();
      trips.mapLoading = true;
      try {
        const { createMap } = await loadMapCode();
        // Locked, disconnected or switched car while the file was loading.
        if (!trips.data || $("map").hidden) return;
        const formatCost = (amount, currency = "GBP") => {
          try { return new Intl.NumberFormat("en-GB", { style: "currency", currency }).format(amount); }
          catch { return `£${amount.toFixed(2)}`; }
        };
        trips.map = createMap($("map"), {
          onView: (showsAll) => $("map-fit").setAttribute("aria-label", showsAll ? "Default view" : "Show everything"),
          describeCharger: (charger) => {
            if (charger.kind === "home") return [charger.name || "Home", "Home AC"];
            const rate = isNumber(charger.rateGbp) && charger.rateGbp > 0 ? `${Math.round(charger.rateGbp * 100)}p/kWh` : "";
            const parts = [
              charger.visits > 0 && plural(charger.visits, "visit"),
              charger.totalCost > 0 && formatCost(charger.totalCost, charger.currency),
              charger.totalKwh > 0 && `${whole.format(charger.totalKwh)} kWh`,
              charger.peakKw > 0 && `${whole.format(charger.peakKw)} kW peak`,
              rate,
            ].filter(Boolean);
            return [
              charger.places > 1 ? plural(charger.places, "charger") : charger.name || "Tesla Supercharger",
              parts.join(" · ") || "Charging location",
            ];
          },
          describeCar: (car) => ["Tesla", validDate(car.updatedAt) ? `Here ${when(car.updatedAt)}` : "Last known position"],
        });
        trips.map.setInteractive($("map-panel").classList.contains("is-fullscreen"));
      } catch (error) {
        trips.failed = true;
        reportCaught(error, "Tesla map");
        if (trips.data) showMapMessage("The map couldn't be loaded.", "Try again", () => renderMap(trips.data));
        return;
      } finally {
        trips.mapLoading = false;
      }
    }
    $("map-car").hidden = !isNumber(trips.data.current?.lat);
    trips.map.setData(trips.data);
  }

  function renderMileage({ summary = {}, monthlyMileage = [], ownership }) {
    const { totalDrives = 0, avgDriveMiles, longestDriveMiles, thisYearMiles } = summary;
    // The first month on record, so a part year isn't taken for a whole one.
    const first = monthlyMileage.map((item) => item.month).sort()[0];
    const partYear = first?.startsWith(`${new Date().getUTCFullYear()}-`) && !first.endsWith("-01");
    const distance = (value) => (totalDrives ? show(value, (miles) => `${oneDecimal.format(miles)} mi`) : "—");
    const owned = isNumber(ownership?.milesSincePurchase);
    const headline = (label, value, unit, note) => `<div><dt>${escapeHtml(label)}</dt><dd><strong>${escapeHtml(value)}</strong> <span class="unit">${escapeHtml(unit)}</span><small>${escapeHtml(note)}</small></dd></div>`;
    $("ownership").hidden = !owned;
    paint("ownership", owned
      ? headline("Miles since purchase", whole.format(ownership.milesSincePurchase), "mi", validDate(ownership.purchaseDate) ? `since ${dayYear.format(new Date(ownership.purchaseDate))}` : "")
        + (isNumber(ownership.avgMilesPerYear) ? headline("Avg / year", `~${whole.format(ownership.avgMilesPerYear)}`, "mi/yr", "at this pace") : "")
      : "");
    paint("mileage-facts", [
      tile("This year", monthlyMileage.length ? show(thisYearMiles, (value) => `${whole.format(value)} mi`) : "—", { paths: '<rect x="4" y="5.5" width="16" height="14.5" rx="2.5"/><path d="M4 10h16M8.5 3.5v4M15.5 3.5v4"/>', note: partYear ? `since ${monthShort.format(monthDate(first))}` : "" }),
      tile("Total drives", whole.format(totalDrives), { paths: '<circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="2"/><path d="M3.8 10.5c5-2 11.4-2 16.4 0M12 14v6.5"/>' }),
      tile("Avg trip", distance(avgDriveMiles), { paths: '<path d="M4 12h16M7.5 8.5L4 12l3.5 3.5M16.5 8.5L20 12l-3.5 3.5"/>' }),
      tile("Longest trip", distance(longestDriveMiles), { paths: '<path d="M6 21V4M6 5h11.5l-2.5 3.7 2.5 3.8H6"/>' }),
    ].join(""));
  }

  // The last 12 months or every year, oldest first, with the gaps filled in.
  function mileageSeries() {
    const { monthlyMileage = [], yearlyMileage = [] } = trips.data;
    const now = new Date();
    if (trips.by === "year") {
      const years = new Map(yearlyMileage.map((item) => [Number(item.year), item]));
      const from = Math.min(now.getUTCFullYear(), ...years.keys());
      return Array.from({ length: now.getUTCFullYear() - from + 1 }, (_, index) => from + index).slice(-10)
        .map((year) => ({ label: String(year), name: String(year), miles: 0, drives: 0, ...years.get(year) }));
    }
    const months = new Map(monthlyMileage.map((item) => [item.month, item]));
    const all = Array.from({ length: 12 }, (_, index) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11 + index, 15)).toISOString().slice(0, 7));
    const from = all.findIndex((month) => months.has(month));
    return (from < 0 ? [] : all.slice(from)).map((month) => ({ label: monthShort.format(monthDate(month)), name: monthLong.format(monthDate(month)), miles: 0, drives: 0, ...months.get(month) }));
  }

  function renderBars() {
    const bars = $("mileage-bars");
    const caption = $("mileage-caption");
    const series = mileageSeries();
    const some = series.some((item) => item.miles > 0);
    document.querySelectorAll("#mileage-ranges button").forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.by === trips.by)));
    $("mileage-ranges").hidden = !some;
    bars.hidden = !some;
    caption.textContent = "";
    if (!some) return bars.replaceChildren();
    const describe = (item) => [item.name, `${oneDecimal.format(item.miles)} mi`, item.drives ? plural(item.drives, "drive") : ""].filter(Boolean).join(" · ");
    const most = Math.max(...series.map((item) => item.miles));
    bars.setAttribute("aria-label", `Miles by ${trips.by}: ${series.map((item) => `${item.name} ${whole.format(item.miles)}`).join(", ")}`);
    bars.replaceChildren(...series.map((item) => {
      const bar = document.createElement("div");
      bar.innerHTML = `<b>${item.miles >= 0.5 ? escapeHtml(whole.format(item.miles)) : ""}</b><i></i><span>${escapeHtml(item.label)}</span>`;
      bar.style.setProperty("--h", String(item.miles / most));
      return bar;
    }));
    // Touch or hover a bar to read it; drag across to move along.
    const pick = (event) => {
      const area = bars.getBoundingClientRect();
      const index = Math.max(0, Math.min(series.length - 1, Math.floor(((event.clientX - area.left) / area.width) * series.length)));
      bars.classList.add("is-scrubbing");
      [...bars.children].forEach((bar, at) => bar.classList.toggle("is-active", at === index));
      caption.textContent = describe(series[index]);
    };
    const release = () => {
      bars.classList.remove("is-scrubbing");
      [...bars.children].forEach((bar) => bar.classList.remove("is-active"));
      caption.textContent = "";
    };
    bars.onpointerdown = (event) => {
      if (event.pointerType !== "mouse") bars.setPointerCapture(event.pointerId);
      pick(event);
    };
    bars.onpointermove = pick;
    bars.onpointerup = (event) => { if (event.pointerType !== "mouse") release(); };
    bars.onpointercancel = release;
    bars.onpointerleave = release;
  }

  function renderJourneys({ recentDrives = [] }) {
    const visible = trips.all ? recentDrives : recentDrives.slice(0, JOURNEYS_SHOWN);
    paint("journeys", visible.map((drive) => {
      const minutes = (Date.parse(drive.endedAt) - Date.parse(drive.startedAt)) / 60000;
      const label = validDate(drive.startedAt) ? journeyDay.format(new Date(drive.startedAt)) : "Journey";
      const battery = isNumber(drive.batteryUsed) ? `${whole.format(drive.batteryUsed)}% battery` : "";
      const text = `<span class="line-text"><strong>${escapeHtml(label)}</strong>${minutes > 0 ? `<span>${escapeHtml(duration(minutes))}</span>` : ""}</span><span class="line-value">${escapeHtml(show(drive.distanceMiles, milesText))}${battery ? `<span class="journey-battery">${escapeHtml(battery)}</span>` : ""}</span>`;
      return drive.id == null
        ? `<li>${text}</li>`
        : `<li><button class="history-row" type="button" data-journey="${escapeHtml(drive.id)}" aria-haspopup="dialog">${text}<svg class="chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg></button></li>`;
    }).join("") || '<li><span class="history-empty">No journeys yet</span></li>');
    $("journeys-more").hidden = recentDrives.length <= JOURNEYS_SHOWN;
    $("journeys-more").textContent = trips.all ? "Show fewer" : `Show all ${recentDrives.length}`;
  }

  // One journey ----------------------------------------------------------------

  const journeyDate = new Intl.DateTimeFormat("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const odometerText = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const milesText = (miles) => `${oneDecimal.format(miles)} mi`;
  // `data` is the row's summary until the journey itself arrives. Each load has its
  // own number, so an answer for a journey since closed is dropped.
  const journey = { data: null, run: 0, map: null };
  const journeyOpen = () => !$("journey-sheet").hidden && !$("journey-sheet").classList.contains("is-closing");

  function openJourney(drive) {
    clearJourney();
    journey.data = drive;
    openSheet($("journey-sheet"));
    $("journey-body").scrollTop = 0;
    loadJourney();
  }

  async function loadJourney() {
    const run = ++journey.run;
    journeyMessage("");
    renderJourney(true);
    drawJourneyMap(run);
    try {
      const detail = await api(`/api/tesla/trips/${encodeURIComponent(journey.data.id)}`);
      if (run !== journey.run || !isOpen()) return;
      if (!Object.keys(detail).length) throw new TypeError("Load failed");
      // Anything the answer leaves empty keeps the row's own figure.
      journey.data = { ...journey.data, ...Object.fromEntries(Object.entries(detail).filter(([, value]) => value != null)) };
      renderJourney(false);
      if (!(journey.data.route?.length > 1)) journeyMessage("No route recorded");
      drawJourneyMap(run);
    } catch (error) {
      if (run !== journey.run || !isOpen()) return;
      reportCaught(error, "Tesla journey");
      renderJourney(false);
      journeyMessage("The route couldn't be loaded.", true);
    }
  }

  function renderJourney(loading) {
    const { data } = journey;
    const started = validDate(data.startedAt) ? new Date(data.startedAt) : null;
    const ended = validDate(data.endedAt) ? new Date(data.endedAt) : null;
    const minutes = isNumber(data.durationMinutes) ? data.durationMinutes : started && ended ? (ended - started) / 60000 : null;
    const dateText = (date) => (date.getFullYear() === new Date().getFullYear() ? journeyDate.format(date) : `${journeyDate.format(date)} ${date.getFullYear()}`);
    const percent = (value) => `${whole.format(value).replace("-", "−")}%`;
    // Still to come: a dash holds its place. Not known once loaded: left out.
    const speed = (value) => (isNumber(value) ? `${whole.format(value)} mph` : loading ? "—" : "");
    const both = (from, to, format) => (isNumber(from) && isNumber(to) ? `${format(from)} → ${format(to)}` : "");
    const hasPlace = isNumber(data.startLat) || isNumber(data.endLat) || data.route?.length > 1;
    $("journey-title").textContent = started ? dateText(started) : "Journey";
    $("journey-body").setAttribute("aria-busy", String(loading));
    $("journey-map").classList.toggle("is-loading", loading);
    $("journey-map").hidden = !loading && !hasPlace;
    if ($("journey-map").hidden) setJourneyMapLarge(false);
    $("journey-summary").innerHTML = [
      ["Distance", show(data.distanceMiles, milesText)],
      ["Duration", minutes > 0 ? duration(minutes) : "—"],
      ["Battery used", isNumber(data.batteryUsed) ? percent(data.batteryUsed) : ""],
      ["Avg speed", speed(data.avgSpeedMph)],
    ].filter(([, value]) => value).map(([label, value]) => tile(label, value)).join("");
    const rows = (items) => items.filter(([, value]) => value).map(([label, value, place, unit = ""]) => `<div class="modal-row"><div class="setting-text"><strong>${escapeHtml(label)}</strong>${place ? `<span>${escapeHtml(place)}</span>` : ""}</div><span class="line-value">${escapeHtml(value + unit)}</span></div>`).join("");
    // Journeys from before self-driving was recorded for each one have a single dash.
    const selfDriving = isNumber(data.fsdMiles);
    $("journey-details").innerHTML = rows([
      ["Started", started ? clock.format(started) : "—", data.startPlace],
      // Past midnight, the day it ended too.
      ["Ended", ended ? `${started && started.toDateString() !== ended.toDateString() ? `${journeyDate.format(ended)}, ` : ""}${clock.format(ended)}` : "—", data.endPlace],
      ["Battery", both(data.startBattery, data.endBattery, percent)],
      ["Top speed", speed(data.maxSpeedMph)],
      ["Odometer", both(data.startOdometer, data.endOdometer, (value) => odometerText.format(value)), "", " mi"],
      ["Self-driving", selfDriving ? "" : "—"],
    ]);
    $("journey-fsd").hidden = !selfDriving;
    $("journey-fsd").innerHTML = selfDriving ? rows([
      ["Self-driving share", show(data.fsdPercent, (value) => `${oneDecimal.format(value)}%`)],
      ["Self-driving miles", milesText(data.fsdMiles)],
      ["Manual miles", show(data.manualMiles, milesText)],
    ]) : "";
  }

  async function drawJourneyMap(run) {
    try {
      const { createMap } = await loadMapCode();
      if (run !== journey.run || !journey.data || $("journey-map").hidden) return;
      journey.map ??= createMap($("journey-map"));
      const { route, startLat, startLng, endLat, endLng } = journey.data;
      const [first, last] = route?.length > 1 ? [route[0], route.at(-1)] : [[], []];
      journey.map.setTrip({ route, start: { lat: startLat ?? first[0], lng: startLng ?? first[1] }, end: { lat: endLat ?? last[0], lng: endLng ?? last[1] } });
    } catch (error) {
      if (run !== journey.run) return;
      reportCaught(error, "Tesla journey map");
      setJourneyMapLarge(false);
      $("journey-map").hidden = true;
      journeyMessage("The map couldn't be loaded.", true);
    }
  }

  function journeyMessage(text, retry = false) {
    $("journey-message").textContent = text;
    $("journey-retry").hidden = !retry;
    $("journey-status").hidden = !text;
  }

  // Small, the sheet scrolls over it; large, it can be dragged and zoomed.
  function setJourneyMapLarge(on) {
    $("journey-sheet").classList.toggle("is-map", on);
    $("journey-expand").setAttribute("aria-pressed", String(on));
    journey.map?.setInteractive(on);
  }

  function clearJourney() {
    journey.run += 1;
    journey.data = null;
    setJourneyMapLarge(false);
    journey.map?.remove();
    journey.map = null;
    journeyMessage("");
    for (const id of ["journey-summary", "journey-details", "journey-fsd"]) $(id).replaceChildren();
    $("journey-fsd").hidden = true;
    $("journey-title").textContent = "Journey";
  }

  $("journeys").addEventListener("click", (event) => {
    const row = event.target.closest("[data-journey]");
    const drive = row && trips.data?.recentDrives?.find((item) => String(item.id) === row.dataset.journey);
    if (!drive) return;
    row.focus({ preventScroll: true }); // Safari doesn't on a tap, and closing returns here
    openJourney(drive);
  });
  $("journey-retry").addEventListener("click", () => {
    $("journey-sheet").focus({ preventScroll: true });
    loadJourney();
  });
  $("journey-expand").addEventListener("click", () => setJourneyMapLarge(!$("journey-sheet").classList.contains("is-map")));
  $("journey-fit").addEventListener("click", () => journey.map?.fit());
  // Escape makes a large map small again before it closes the sheet.
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !journeyOpen() || !$("journey-sheet").classList.contains("is-map")) return;
    event.stopImmediatePropagation();
    setJourneyMapLarge(false);
    $("journey-expand").focus({ preventScroll: true });
  }, true);
  // However it was closed, nothing of the journey stays behind it.
  new MutationObserver(() => { if ($("journey-sheet").hidden && journey.data) clearJourney(); }).observe($("journey-sheet"), { attributes: true, attributeFilter: ["hidden"] });

  $("map-fit").addEventListener("click", () => trips.map?.fit());
  $("map-car").addEventListener("click", () => trips.map?.goToCar());
  $("journeys-more").addEventListener("click", () => { trips.all = !trips.all; renderJourneys(trips.data); });
  document.querySelectorAll("#mileage-ranges button").forEach((button) => button.addEventListener("click", () => { trips.by = button.dataset.by; renderBars(); }));

  // Awake / Asleep -----------------------------------------------------------

  // Each wake has its own number; locking, disconnecting or switching car clears
  // it, so an old wake can't draw over what replaced it.
  let wakeCount = 0;
  function stopWaking() {
    state.waking = 0;
    renderWake();
  }

  async function wake() {
    if (state.waking || state.loading || !state.data?.connected || state.data.cached) return;
    if (state.data.vehicle?.state === "online") {
      notify("Your car is awake. It goes to sleep by itself when idle.");
      return load({ refresh: true });
    }
    const id = ++wakeCount;
    const current = () => state.waking === id && isOpen();
    // The wake answer has no connection details, so it's laid over what is held.
    const take = (answer) => {
      state.data = { ...state.data, ...answer, cached: Boolean(state.data.cached && !answer.vehicle), vehicle: answer.vehicle || state.data.vehicle };
      state.loadedAt = Date.now();
    };
    const awake = () => state.data.vehicle?.state === "online";
    let problem = "";
    state.waking = id;
    clearTimeout(state.timer);
    hideNotice();
    climateFeedback("");
    renderWake();
    try {
      const { vehicles, vehicle, telegram, updateHistory } = await api("/api/tesla/wake", { method: "POST", timeoutMs: REFRESH_MS });
      if (!current()) return;
      take({
        vehicles: vehicles || state.data.vehicles,
        vehicle,
        telegram: telegram || state.data.telegram,
        updateHistory: updateHistory || state.data.updateHistory,
        ...(vehicle?.state === "online" ? { asleep: false, stale: false, error: null } : {}),
      });
      const deadline = Date.now() + WAKE_LIMIT_MS;
      while (!awake() && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, WAKE_POLL_MS));
        if (!current()) return;
        // One missed answer doesn't end the wait.
        const data = await api("/api/tesla/vehicle?refresh=1").catch(() => null);
        if (!current()) return;
        if (typeof data?.connected !== "boolean") continue;
        take(data);
        if (!data.connected || /reconnect/i.test(data.error || "")) {
          problem = data.error || "Tesla is no longer connected.";
          break;
        }
      }
      if (!problem && !awake()) problem = "Your car didn't wake in time. It may be out of signal.";
    } catch (error) {
      reportCaught(error, "Tesla");
      if (!current()) return;
      if (isNetworkError(error) && !timedOut(error)) setUnreached(true);
      else problem = friendlyError(error);
    }
    state.waking = 0;
    render();
    schedule();
    // Waking reads where the car is now: move it on the map too.
    if (awake()) loadTrips();
    if (!problem) return;
    const reconnect = /reconnect/i.test(problem);
    notify(problem, { tone: "bad", sticky: true, action: reconnect ? "Reconnect" : state.data.connected ? "Try again" : null, onAction: reconnect ? connect : wake });
  }

  // Climate and security controls ----------------------------------------------------------

  const controlFeedback = (card) => (text) => {
    $(`${card}-feedback`).textContent = text;
    $(`${card}-feedback`).hidden = !text;
    $(`${card}-pair`).hidden = !/\bkey\b|\bpair/i.test(text);
  };
  const climateFeedback = controlFeedback("climate");
  const securityFeedback = controlFeedback("security");

  function resetControls() {
    clearTimeout(climateControl.timer);
    Object.assign(climateControl, { power: null, want: null, timer: 0 });
    Object.assign(securityControl, { lock: null, sentry: null });
    clearUnlockConfirm();
    climateFeedback("");
    securityFeedback("");
  }

  const redrawClimate = () => renderClimateControls(state.data?.vehicle?.climate);

  // One at a time, in the order tapped. `change` is what the car was asked for (in
  // that `part` of its details), used if the answer comes without the car's details.
  // `done` runs before the redraw; `say` shows a problem in the card.
  function sendControl(path, body, part, change, done, say) {
    const vin = state.data.vehicle.vin;
    const same = () => isOpen() && state.data?.vehicle?.vin === vin;
    climateControl.sending += 1;
    climateControl.queue = climateControl.queue.then(async () => {
      let problem = null;
      try {
        if (!same()) return;
        // `auth`: a 403 here can be the car refusing the key, which must not lock the app.
        const { vehicle } = await api(path, { method: "POST", auth: true, keepalive: true, timeoutMs: COMMAND_MS, body: JSON.stringify(body) });
        if (!same()) return;
        const held = state.data.vehicle;
        climateControl.answers += 1;
        state.data = { ...state.data, vehicle: vehicle?.vin === vin ? vehicle : { ...held, [part]: { ...held[part], ...change } } };
        if (state.data.vehicle.state === "online") Object.assign(state.data, { asleep: false, stale: false });
      } catch (error) {
        problem = error;
        reportCaught(error, "Tesla");
        if (error.status === 401) return lock();
      } finally {
        climateControl.sending -= 1;
        if (same()) {
          done(problem);
          if (problem) say(commandError(problem));
          render();
          schedule();
        }
      }
      // If it was the unlock that ran out, this finds out and locks. With no answer, it
      // finds out what the car did.
      if ((problem?.status === 403 || timedOut(problem)) && same()) load();
    }).catch((error) => reportCaught(error, "Tesla")); // One that fails never stops the next.
  }

  function togglePower() {
    if (climateControl.power != null || !state.data?.vehicle) return;
    const on = state.data.vehicle.climate?.isClimateOn !== true;
    // A target still waiting to be sent goes first, so it isn't lost.
    sendTarget();
    climateFeedback("");
    climateControl.power = on;
    redrawClimate();
    sendControl("/api/tesla/climate/power", { on }, "climate", { isClimateOn: on }, () => { climateControl.power = null; }, climateFeedback);
  }

  function nudgeTarget(direction) {
    if (climateControl.power != null || !state.data?.vehicle) return;
    const from = targetTemp();
    // To the next half degree, whatever the car was set to.
    const next = !isNumber(from) ? TEMP.usual
      : direction > 0 ? (Math.floor(from / TEMP.step) + 1) * TEMP.step
        : (Math.ceil(from / TEMP.step) - 1) * TEMP.step;
    const want = Math.max(TEMP.low, Math.min(TEMP.high, next));
    if (want === from) return;
    climateFeedback("");
    climateControl.want = want;
    redrawClimate();
    clearTimeout(climateControl.timer);
    climateControl.timer = setTimeout(sendTarget, TEMP.wait);
  }

  function sendTarget() {
    if (!climateControl.timer) return;
    clearTimeout(climateControl.timer);
    climateControl.timer = 0;
    const tempC = climateControl.want;
    // Tapped there and back again: nothing to send, unless an earlier one is on its way.
    if (!climateControl.sending && tempC === state.data?.vehicle?.climate?.driverTempSettingC) {
      climateControl.want = null;
      return redrawClimate();
    }
    sendControl("/api/tesla/climate/temp", { tempC }, "climate", { driverTempSettingC: tempC }, () => {
      // Tapped again since: keep showing that, as it is sent next.
      if (climateControl.want === tempC && !climateControl.timer) climateControl.want = null;
    }, climateFeedback);
  }

  function sendSecurity(name, path, body, change, want) {
    if (securityControl[name] != null || !state.data?.vehicle) return;
    securityFeedback("");
    securityControl[name] = want;
    renderSecurity(state.data.vehicle.stateInfo);
    sendControl(path, body, "stateInfo", change, () => { securityControl[name] = null; }, securityFeedback);
  }
  const setSentry = (on) => sendSecurity("sentry", "/api/tesla/security/sentry", { on }, { sentryMode: on }, on);
  // Off is one tap; on asks whether now or on a schedule.
  function toggleSentry() {
    if (state.data?.vehicle?.stateInfo?.sentryMode === true) setSentry(false);
    else openSentry();
  }

  const sentryRepeat = () => $("sentry-repeat").querySelector('[aria-pressed="true"]').dataset.repeat;
  function sentryMessage(text) {
    $("sentry-message").textContent = text;
    $("sentry-message").hidden = !text;
  }
  function drawSentryForm(repeat = sentryRepeat()) {
    for (const button of $("sentry-repeat").children) button.setAttribute("aria-pressed", String(button.dataset.repeat === repeat));
  }
  function openSentry() {
    if (!state.data?.vehicle) return;
    const plan = sentrySchedule();
    $("sentry-start").value = plan?.start || "22:00";
    $("sentry-end").value = plan?.end || "07:00";
    $("sentry-now").hidden = state.data.vehicle.stateInfo?.sentryMode === true || securityControl.sentry != null;
    $("sentry-clear").hidden = !plan;
    drawSentryForm(plan?.repeat === "daily" ? "daily" : "once");
    sentryMessage("");
    openSheet($("sentry-sheet"));
  }

  async function saveSentry(body, button, working) {
    const buttons = [$("sentry-save"), $("sentry-clear")];
    if (buttons.some((item) => item.disabled)) return;
    const label = button.textContent;
    buttons.forEach((item) => { item.disabled = true; });
    button.textContent = working;
    sentryMessage("");
    try {
      const answer = await api("/api/tesla/security/sentry-schedule", { method: "POST", auth: true, body: JSON.stringify(body) });
      if (!isOpen() || !state.data) return;
      securityControl.saves += 1;
      state.data = { ...state.data, sentrySchedule: answer.sentrySchedule === undefined ? (body.enabled ? body : null) : answer.sentrySchedule };
      render();
      if (!$("sentry-sheet").hidden) closeSheet();
    } catch (error) {
      reportCaught(error, "Tesla");
      if (error.status === 401) return lock();
      if (!isOpen()) return;
      sentryMessage(friendlyError(error));
      // If it was the unlock that ran out, this finds out and locks.
      if (error.status === 403) load();
    } finally {
      buttons.forEach((item) => { item.disabled = false; });
      button.textContent = label;
    }
  }
  // With the lock's state unknown, a tap locks. Unlocking asks for a second tap within 4s.
  function toggleLock() {
    if (securityControl.lock != null || !state.data?.vehicle) return;
    const locked = state.data?.vehicle?.stateInfo?.locked !== true;
    if (!locked && !securityControl.confirmUnlock) {
      clearUnlockConfirm();
      securityControl.confirmUnlock = true;
      renderSecurity(state.data.vehicle.stateInfo);
      securityControl.confirmTimer = setTimeout(() => {
        clearUnlockConfirm();
        if (state.data?.vehicle) renderSecurity(state.data.vehicle.stateInfo);
      }, 4000);
      return;
    }
    clearUnlockConfirm();
    sendSecurity("lock", "/api/tesla/security/lock", { locked }, { locked }, locked);
  }

  $("climate-toggle").addEventListener("click", togglePower);
  $("sentry-toggle").addEventListener("click", toggleSentry);
  $("sentry-plan").addEventListener("click", openSentry);
  $("sentry-now").addEventListener("click", () => { closeSheet(); setSentry(true); });
  $("sentry-repeat").addEventListener("click", (event) => {
    const button = event.target.closest("[data-repeat]");
    if (button) drawSentryForm(button.dataset.repeat);
  });
  for (const id of ["sentry-start", "sentry-end"]) $(id).addEventListener("input", () => sentryMessage(""));
  $("sentry-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const [start, end] = [$("sentry-start").value, $("sentry-end").value];
    if (!start || !end) return;
    if (start === end) return sentryMessage("Choose a different time to turn off.");
    saveSentry({ enabled: true, start, end, repeat: sentryRepeat() }, $("sentry-save"), "Saving…");
  });
  $("sentry-clear").addEventListener("click", () => saveSentry({ enabled: false }, $("sentry-clear"), "Clearing…"));
  $("lock-state").addEventListener("click", toggleLock);
  $("temp-down").addEventListener("click", () => nudgeTarget(-1));
  $("temp-up").addEventListener("click", () => nudgeTarget(1));
  // Leaving the page straight after a tap still sends it.
  document.addEventListener("visibilitychange", () => { if (document.hidden) sendTarget(); });

  // Software update controls ------------------------------------------------

  let feedbackTimer = 0;
  function feedback(text, tone = "") {
    clearTimeout(feedbackTimer);
    $("update-feedback").textContent = text;
    $("update-feedback").className = `update-feedback${tone ? ` is-${tone}` : ""}`;
    $("update-feedback").hidden = !text;
    $("update-pair").hidden = !(tone === "bad" && /\bkey\b|\bpair/i.test(text));
    if (tone === "good") feedbackTimer = setTimeout(() => feedback(""), 20000);
  }

  // Seconds from now until the clock in the UK next reads "HH:MM".
  function secondsUntil(time) {
    const now = Date.now();
    const minutes = (text) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3, 5));
    const gap = (from) => minutes(time) - minutes(ukClock.format(new Date(from)));
    const minute = 60 * 1000;
    let target = Math.floor(now / minute) * minute + ((gap(now) + 1440) % 1440 || 1440) * minute;
    // The clocks may change in between: put the hour right.
    const drift = ((gap(target) + 2160) % 1440) - 720;
    target += drift * minute;
    return Math.ceil((target - now) / 1000); // rounded up, so it never reads a minute early
  }

  async function command(path, body, working, done) {
    if (state.commanding) return;
    const buttons = document.querySelectorAll("#update-controls button:not(#notes-button), #update-controls input");
    const vin = state.data?.vehicle?.vin;
    const same = () => isOpen() && state.data?.vehicle?.vin === vin;
    state.commanding = true;
    buttons.forEach((button) => { button.disabled = true; });
    feedback(working);
    try {
      // `auth`: a 403 here can be the car refusing the key, which must not lock the app.
      await api(path, { method: "POST", auth: true, timeoutMs: COMMAND_MS, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!same()) return;
      showPanel(null);
      feedback(done, "good");
      const before = state.data.vehicle.stateInfo?.softwareUpdate;
      const key = (update) => `${update?.status}|${update?.scheduledTimeMs}`;
      await load({ refresh: true });
      // The car can take a few seconds to report the change.
      if (same() && key(state.data.vehicle.stateInfo?.softwareUpdate) === key(before)) {
        await new Promise((resolve) => setTimeout(resolve, 5000));
        if (same()) await load({ refresh: true });
      }
    } catch (error) {
      reportCaught(error, "Tesla");
      if (error.status === 401) return lock();
      if (!same()) return;
      feedback(commandError(error), "bad");
      // If it was the unlock that ran out, this finds out and locks.
      if (error.status === 403 || timedOut(error)) load();
    } finally {
      state.commanding = false;
      buttons.forEach((button) => { button.disabled = false; });
    }
  }

  const install = () => command("/api/tesla/software/schedule", { offsetSec: 0 }, "Asking the car to install…", "Sent. The car will start installing shortly.");
  function scheduleUpdate(offsetSec) {
    const time = new Date(Date.now() + offsetSec * 1000);
    command("/api/tesla/software/schedule", { offsetSec }, "Scheduling…", `Install set for ${ukClock.format(time)} (${ukDay.format(time)}).`);
  }

  $("install-button").addEventListener("click", () => showPanel($("install-panel").hidden ? "install" : null));
  $("schedule-button").addEventListener("click", () => showPanel($("schedule-panel").hidden ? "schedule" : null));
  $("install-dismiss").addEventListener("click", () => { showPanel(null); $("install-button").focus(); });
  $("install-confirm").addEventListener("click", install);
  $("notes-button").addEventListener("click", () => openNotes());
  $("update-history").addEventListener("click", (event) => {
    const row = event.target.closest("[data-index]");
    const entry = row && state.data?.updateHistory?.[row.dataset.index];
    if (entry) openNotes(entry);
  });
  document.querySelectorAll("[data-schedule]").forEach((button) => button.addEventListener("click", () => {
    const value = button.dataset.schedule;
    scheduleUpdate(value.includes(":") ? secondsUntil(value) : Number(value));
  }));
  $("schedule-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if ($("schedule-time").value) scheduleUpdate(secondsUntil($("schedule-time").value));
  });

  // Actions ------------------------------------------------------------------

  async function connect() {
    $("connect-error").textContent = "";
    $("connect-button").disabled = true;
    try {
      const { url } = await api("/api/tesla/auth/start", { method: "POST" });
      const target = new URL(url);
      if (target.protocol !== "https:" || !target.hostname.endsWith(".tesla.com")) throw new Error("The Tesla sign-in address wasn't recognised.");
      location.assign(target.href);
    } catch (error) {
      reportCaught(error, "Tesla");
      if (!isOpen()) return;
      if (state.data?.connected) notify(friendlyError(error), { tone: "bad", sticky: true });
      else $("connect-error").textContent = friendlyError(error);
    }
    $("connect-button").disabled = false;
  }

  async function testTelegram() {
    const buttons = document.querySelectorAll("[data-telegram-test]");
    const results = document.querySelectorAll("[data-telegram-result]");
    const say = (text) => results.forEach((item) => { item.textContent = text; });
    buttons.forEach((button) => { button.disabled = true; });
    say("Sending…");
    try {
      await api("/api/tesla/test-telegram", { method: "POST" });
      say("Sent. Check Telegram for the message.");
    } catch (error) {
      say(friendlyError(error));
    }
    buttons.forEach((button) => { button.disabled = false; });
  }

  async function selectVehicle(item) {
    const name = item.displayName || "That car";
    document.querySelectorAll(".car-choice").forEach((button) => { button.disabled = true; });
    $("vehicle-message").textContent = `Switching to ${name}…`;
    try {
      stopWaking();
      const { vehicle } = await api("/api/tesla/select-vehicle", { method: "POST", body: JSON.stringify({ vin: item.vin }), timeoutMs: REFRESH_MS });
      hidePhoto();
      clearTrips();
      loadTrips();
      feedback("");
      resetControls();
      showPanel(null);
      // A sleeping car has nothing to show yet; never leave the other car's details up under its name.
      state.data = { ...state.data, vehicle: vehicle?.vin === item.vin ? vehicle : { vin: item.vin, displayName: item.displayName, state: item.state }, stale: false, asleep: item.state !== "online", error: null };
      $("vehicle-message").textContent = "";
      render();
      schedule();
      closeSheet();
    } catch (error) {
      if (!isOpen()) return;
      $("vehicle-message").textContent = friendlyError(error);
      document.querySelectorAll(".car-choice").forEach((button) => { button.disabled = false; });
    }
  }

  // Two taps: the first asks, the second disconnects.
  async function disconnect() {
    const detail = $("disconnect-detail");
    if (Date.now() - state.disconnectArmed > 5000) {
      state.disconnectArmed = Date.now();
      detail.textContent = "Tap again to disconnect.";
      setTimeout(() => { if (Date.now() - state.disconnectArmed >= 5000) detail.textContent = ""; }, 5100);
      return;
    }
    state.disconnectArmed = 0;
    $("disconnect-button").disabled = true;
    try {
      stopWaking();
      await api("/api/tesla/disconnect", { method: "POST" });
      detail.textContent = "";
      hidePhoto();
      closeSheet();
      resetControls();
      showControls(false);
      state.data = null;
      await load();
      notify("Tesla disconnected.");
    } catch (error) {
      detail.textContent = friendlyError(error);
    }
    $("disconnect-button").disabled = false;
  }

  $("wake-toggle").addEventListener("click", wake);
  $("settings-button").addEventListener("click", () => openSheet($("settings-sheet")));
  function showControls(on) {
    $("controls-drawer").hidden = !on;
    $("controls-toggle").setAttribute("aria-expanded", String(on));
  }
  $("controls-toggle").addEventListener("click", () => showControls($("controls-drawer").hidden));
  // The map in the page is a still preview, so scrolling over it scrolls the page.
  // Its button opens it full screen, where it can be moved; × or Escape closes.
  function setMapFull(on) {
    const panel = $("map-panel");
    if (panel.classList.contains("is-fullscreen") === on) return;
    panel.classList.toggle("is-fullscreen", on);
    // Everything behind it is out of reach of the keyboard and screen readers.
    for (const item of [...$("car").children, ...$("car").parentElement.children]) if (item !== panel && item !== $("car")) item.inert = on;
    if (on) {
      panel.setAttribute("role", "dialog");
      panel.setAttribute("aria-modal", "true");
    } else {
      panel.removeAttribute("role");
      panel.removeAttribute("aria-modal");
    }
    document.body.style.overflow = on ? "hidden" : "";
    trips.map?.setInteractive(on);
    if (on && trips.watcher) renderMap(trips.data, true);
    if (isOpen()) $(on ? "map" : "map-expand").focus({ preventScroll: true });
    requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
  }
  $("map-expand").addEventListener("click", () => setMapFull(true));
  $("map-close").addEventListener("click", () => setMapFull(false));
  document.addEventListener("keydown", (event) => { if (event.key === "Escape") setMapFull(false); });
  $("fsd-button").addEventListener("click", () => {
    renderFsd();
    openSheet($("fsd-sheet"));
  });
  $("connect-button").addEventListener("click", connect);
  $("disconnect-button").addEventListener("click", disconnect);
  $("notice-close").addEventListener("click", hideNotice);
  document.querySelectorAll("[data-telegram-test]").forEach((button) => button.addEventListener("click", testTelegram));

  readLanding();
  start({
    async onOpen() {
      showCopy();
      // Returning visits can start both reads immediately. A first connection
      // needs /vehicle to establish the selected car first.
      const tripsStarted = Boolean(state.data?.connected);
      if (tripsStarted) loadTrips();
      await load({ tripsStarted });
      if (isOpen()) startLive();
      if (landing && isOpen()) {
        const { text, ...options } = landing;
        landing = null;
        notify(text, options);
      }
      if (openNotesOnLoad && isOpen() && state.data?.connected) {
        openNotesOnLoad = false;
        openNotes();
      }
    },
    onResume() {
      if (!state.waking && Date.now() - state.loadedAt > RESUME_REFRESH_MS) load();
      startLive();
    },
    onLock() {
      clearTimeout(state.timer);
      setUnreached(false);
      stopLive();
      painted.clear();
      state.data = null;
      resetControls();
      showControls(false);
      $("climate-card").classList.remove("is-on");
      stopWaking();
      feedback("");
      showPanel(null);
      hidePhoto();
      clearTrips();
      clearNotes();
      hideNotice();
      $("car").hidden = true;
      $("setup").hidden = true;
      for (const id of ["battery-facts", "temps", "target-temp", "lock-state", "openings", "tyres", "update-history", "vehicle-list"]) $(id).replaceChildren();
      for (const id of ["car-name", "car-spec", "battery-level", "odometer", "software-version", "fsd-percent", "fsd-share", "fsd-miles", "fsd-manual", "fsd-sw"]) $(id).textContent = "—";
      clearSheets();
    },
  });
})();
