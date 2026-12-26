## Migrating Your Existing Site Into This Design

Instructions for Grok. Move the whole Highlands trip app into this project. Keep all its content and behaviour, and rebuild its interface from this project's components.

**Model routing:** Use **Claude Opus 5.6** for all frontend/UI migration, markup, CSS, and visual polish; use **Gemini Neon** for data export/import, backend APIs, database storage, auth, and tests (see `README.md`).

Read `DESIGN.md` first. Class names below come from the shared stylesheets (`investments/investments.css`, `app/app.css`, `tesla/tesla.css`). Do not create a second design system.

The old site already uses Fraunces, off-white and gold, so it can look finished when it isn't. **Do not paste its CSS or HTML templates across.** Port its data and calculations, then write new markup.

### 1. Protect the data first

1. **Keep the old site running as a backup while building alongside it, and switch over once the new site is verified.**
2. **Never commit private data.** Stay and ferry records, day alerts, stop notes, to-dos, warning text and saved plans contain names, addresses, phone numbers, booking references, PINs, entry details, a number plate and travel dates. Some of it is hard-coded inside functions, not just in the data files.
3. **Never serve that data as static files.** Files in the site root may be public even when the page has a lock screen. Store it in the database and return it only from an API that checks the session. Commit synthetic examples for tests.
4. **Opening the old site can write to it.** A fresh browser sends its built-in plan to `POST /api/trip` with `migrate: true`. Block all non-GET requests when testing, or work from saved copies.
5. **Export before building:**
   - `GET /api/trip`, `/api/todos`, `/api/ratings`, and `/api/photo` for each photo listed in the ratings response
   - the source data: `SEED`, `STAYS`, `STAY_BY_DAY`, `FERRY`, `SHOT_PACK`, `GOOG`, `EATS`, `HRS`, `HOL`, `BACKUP`, `T0`, `LAST`, `META`, `MEALS`, `START`, `SHOTAT`, `WALK`, `CRED`, `LAND`
   - on **each phone**, the `bigmike-*` keys in `localStorage` and the `stay-photos` cache. These do not follow the app to a new domain.
6. **Merge food by `id`; do not simply take the server copy.** When inspected, the server held 30 places and the source held 41. The old app uploads food edits but never reads them back, so each phone may differ. Ask the owner about conflicting edits.
7. Copy no passwords, tokens or keys from the old site. Set new secrets in the hosting dashboard.

### 2. Inventory: nothing here may be lost

Expected counts at inspection. Recount from the export, because edits may have changed them.

| Content | Count |
| --- | --- |
| Days | 8 |
| Stops, including repeated start and stay stops | 61 |
| Accommodation records | 5 |
| Ferry booking | 1 |
| Food places | 41: 6 own picks, 21 backups, 8 others, 6 supermarkets |
| Shots | 360: Intro 9, then Days 1–8: 47, 57, 56, 47, 33, 44, 39, 28 |
| Nearby sights | 26 |
| Chargers | 17 |
| Preset to-dos | 18 |
| Bundled photos | 27 places and 1 car cutout |

**Today**
- Greeting and one-paragraph briefing that changes before, during and after the trip
- To-dos: due and overdue states, notes, call/open/rate actions, tick, add, remove, show all, sync between phones
- Warning summary that opens the relevant day
- Trip assistant: suggested questions, chat, links to a day or map, adding and completing to-dos, offline and unavailable states
- Cody: updates with type, time and day; mark read; free-text message; three quick requests; sending status

**Itinerary**
- Day picker with a "today" marker, swipe between days, next day, set as today, automatic day change
- Date, day number, title, distance, driving time, deadline or check-in, tonight's stay, charge forecast
- Weather per place, forecast time, Open-Meteo credit, packing and safety advice
- Full stay record: unit, address, booking, check-in/out, entry, host, parking, EV charging, notes, payment, cancellation, missing details, and editing
- Full ferry record, including sailing, check-in deadline, ticket, vehicle, boarding and changes
- Calculated checks for weather, daylight, ferry, charge, meals and opening hours, with their links and phone numbers
- What's open: listed open, ring first, shut
- Timeline: times, drives, ferry, stops, charging, meals, photos, notes, food at stops, directions, done state, late and optional states
- Add, edit, delete and reorder stops; edit a day, including its start time
- Shot progress, quick add and custom shots for the day

**Map**
- Leaflet map, OpenStreetMap tiles, OSRM roads, dashed ferry leg, whole-day view
- Numbered stops, nearby sights, selection linked to the stop list, directions, add a sight to the day
- Required map and routing credits

**Food**
- Filter by day, favourites, nearest, top rated, supermarkets; grouped by area
- Own pick, backup and visited labels
- Rating, review count, distance, price, dishes, review summary, hours, day clashes, notes, phone, maps
- Add, edit, delete, favourite, mark visited

**Film**
- Overall and per-day progress, jump to a day, sections and section notes
- Shot number, title, shot directions, lines to say, notes, type, gear, capture point, filmed state
- Quick add, edit, delete, reorder

**Tesla**
- Car name, model and image; connect, live, charging, asleep, saved and failed states; check now
- Battery, winter range, range at 100%, distance left, forecast on arrival, first charge
- Charging plan, suggested stop to fix a shortfall, low-coverage advice, all route chargers with power, distance, status, note and directions
- Planning inputs: active day, battery, winter efficiency, miles driven

**Stay ratings**
- Two people, one score each out of 10, optional one-liner, one photo per stay
- Other person's score hidden until yours is in; average, ranking and ties
- Full-screen landscape score for the camera, screen kept awake, save or share a 1920 × 1080 image

**Everywhere**
- Offline app, saved forecast and battery, home-screen install, photo credits and licences, reset with ratings kept
- Nearby-stop prompt: photo, reason, duration, filming tip, accept, skip, decide later

### 3. Remove / De-Slop

**Broken styling**
- [ ] **Pink capsule behind the car.** `.cr` styles both the car image and the red "urgent" badge. Remove it and use separate component names.
- [ ] **Status pills stretched across the stay card.** Size them to their text.
- [ ] Other reused names, including `.ck`, `.tm`, `.th` and `.row`. Our `.row` is a three-column grid; the old one is a flex box.
- [ ] CSS overrides stacked on earlier rules, the missing `--glass` value and the 80-plus fixed colours.

**Decoration**
- [ ] Gold gradient fill, gradient border and outer halo on the charge card
- [ ] Gradient "Send", "Ask" and "Rate" buttons competing on ordinary screens
- [ ] The gold bar on the charge card, which looks like progress but measures nothing
- [ ] Cream advice boxes, tinted warning cards and coloured icon discs on every timeline stop
- [ ] Map scrapbook styling: tilted photos, stamps, dashed postcard edges, ruled paper and beige gradient
- [ ] Heavy black photo bands on the ranking page
- [ ] Shadows on ordinary panels, and the mixed 14, 16, 26 and 28px corners

**Structure**
- [ ] A separate card for every restaurant. On a phone this made Food about 8,600px tall.
- [ ] A full-width "Open in Maps" button on every restaurant. Move it to the detail sheet.
- [ ] The itinerary starting below stay, ferry, weather, advice, checks and rating cards. An expanded Day 3 reached about 6,100px.
- [ ] The same ferry deadline, charge or closure warning appearing in several places on one screen
- [ ] The large Cody form above the day's briefing
- [ ] Two similar message boxes on Today
- [ ] Up to four rows of controls above the itinerary
- [ ] Inline accordions that push the list around
- [ ] The 520px phone column on desktop

**Words**
- [ ] Empty-state explanations, such as where Cody's notes will appear
- [ ] Helper text such as "tap to edit", rating instructions and "until then it shows the area"
- [ ] Subtitles that repeat the title or explain a visible control
- [ ] "Simulate Nearby Stop" and "Reset the prototype" as everyday actions

There is no emoji to remove. Keep it that way, and use the shared outline icons, including for rating stars.

**Do not delete useful facts to make a screen look clean.** Closures, safety warnings, missing booking details, sync failures and credits must remain. Show a short version in context and the full version in a sheet.

### 4. New structure

**Hub:** one **Trips** destination card (`/trips/`) that opens into the trips list and active Highlands road trip.
- Title **Trips** at top left, gold arrow opposite, one clean route line in the middle.
- Bottom: active trip name and next stop / time (or days until departure). Use battery as the secondary reading.
- The whole card is one link, with no buttons inside.
- Show no address, booking detail or exact location on the Hub.

**Trips & Trip page (`/trips/`):** landing on the active Highlands trip (with a clean switcher/list for future trips), with four views: **Today · Plan · Food · Film**.
- Phone: one floating frosted-glass pill, built from the `.hub-tabs` treatment with four equal columns. Remove the old bar. Leave room for the safe area and last row.
- From 960px: use the shared sidebar and hide the pill.
- Tesla becomes its own page, opened from the battery reading. This starter already has `/tesla/`, so add the trip forecast there.
- Stay ratings open from Plan. Photo credits, planning inputs, identity and reset go in Settings.
- Keep view, day and Plan/Map mode in the URL so Back and reload work.

### 5. Component mapping

| Old component | Build it as |
| --- | --- |
| Login | Shared `.lock` screen and session flow |
| Page header | Shared `.topbar`, with the arrow and crest linking home |
| Day title | `.eyebrow` date, then Fraunces 300 title directly on the page |
| Day picker | One `.chips` row; mark today with a small gold dot and an accessible label |
| Plan / Map and food sorting | `.segmented` |
| Briefing | Greeting and one short next-action sentence, directly on the page |
| To-dos | One `.panel` with `.rows`; checkbox, task and due date, one action. Notes in a sheet |
| Cody and trip assistant | Two compact rows on Today, each opening its own sheet. Keep the services separate |
| Day at a glance | `.stats` strip: Drive, Deadline, Arrival charge |
| Weather | One row per place; advice and forecast time in a sheet |
| Things to check | One panel, urgent first, three rows, then "Show all". Each opens its facts and actions |
| Stay and ferry | One row each in a "Bookings" panel; full record in a sheet |
| Timeline | One panel: time · stop and one status line · small photo or chevron. Put drives between rows in muted text |
| Stop details | Detail sheet: photo, facts, notes, food, shots, directions, edit |
| Restaurants | One panel per area. Row: name and rating/distance · price or clash. Everything else in a sheet |
| Shots | One panel per day with section labels. Tick on the left; tap the title for its script sheet |
| Battery | Tesla pattern: car directly on the page, one large percentage, forecast marker on the track, then `.facts` |
| Charging plan and chargers | One panel each, with hairline rows |
| Stay ranking | Ranked rows: position · photo and name · average |
| Rating form | Detail sheet with ten equal score buttons |
| Edit forms and nearby stop | Detail sheet |
| Settings, credits, reset | Shared centred `.modal`; reset needs confirmation |
| Offline state | Shared `.offline-pill` |

Keep the full-screen score as the one deliberate exception. It is made for filming, so it can use a full-bleed photo and very large Fraunces type.

**Plan order**
1. Date and title
2. Three-fact strip
3. Urgent checks, only if there are any
4. Timeline
5. Bookings
6. Weather
7. Shot progress
8. Next day

On a phone, the first timeline stop should appear on the first screen of an ordinary day.

**Map**
- Give the map the main area, with a plain stop list below on phones or beside it on desktop.
- Use small numbered pins, one selected gold pin, a solid gold road and a dashed ferry line.
- Selecting a pin highlights its row. Selecting a row moves the map. Details open in the sheet.
- Keep vertical page scrolling working over the map, and offer full screen for free panning.
- Keep map credits visible in both themes.

**Desktop**
- Limit content to about 1120px.
- Plan: timeline on the left; bookings, weather and checks on the right.
- Food and Film: list on the page and a 520px sheet on the right.
- Tesla: car and battery at 1.35 to 1 with a 36px gap.

### 6. Exact styling rules

| Element | Before | After |
| --- | --- | --- |
| Colours | Fixed light colours | Shared variables only |
| Headings | Mixed Fraunces sizes and weights | Main title Fraunces 300, 2.3rem phone / 3rem desktop, −0.03em |
| Sheet titles | 22–27px | Fraunces 400, 1.35rem |
| Panel titles | Mixed serif and sans | Inter 600, 1rem |
| Body | System font at 17px | Self-hosted Inter, shared 15px base; inputs at least 16px |
| Figures | Mixed numerals | `lining-nums tabular-nums`, muted smaller units |
| Panels | 26px corners and shadow | 20px corners, 1px `--line`, no shadow, 16–18px inset |
| Lists | Repeated cards | Rows separated by one hairline |
| Buttons | Large pills | 12px corners, at least 40px high, 44px touch area |
| Selection | Black, white and gold variants | Shared selected styles; flat gold for icons and lines |
| Primary action | Several gradients | At most one `.is-primary` in view |
| Status | Tinted cards and discs | Short words with `--pos` or `--neg`; no colour-only meaning |
| Sheets | 28px bottom sheet everywhere | 24px top corners on phones; 520px side panel on desktop |

| Token | Light | Graphite |
| --- | --- | --- |
| `--bg` | `#fafafa` | `#121212` |
| `--surface` | `#ffffff` | `#1b1b1c` |
| `--surface-2` | `#f4f4f5` | `#242426` |
| `--ink` | `#15181d` | `#ededeb` |
| `--ink-soft` | `#4a4f57` | `#c3c3c0` |
| `--muted` | `#6c7078` | `#8d8d89` |
| `--line` | `#ececee` | `rgba(255, 255, 255, .07)` |
| `--gold` | `#a87400` | `#d2a94e` |
| `--gold-strong` | `#8a5d00` | `#ddb862` |
| `--pos` | `#2f7a55` | `#6ccb98` |
| `--neg` | `#b0473f` | `#ee8a82` |

These are for reference. Use the variables and do not redefine them on the trip page.

**Restaurant row: before**

```html
<article class="card fc">
  <button class="fh">Name, rating, distance, price, description</button>
  <a class="btn sm">Open in Maps</a>
</article>
```

**After**

```html
<section class="panel">
  <div class="panel-head"><h2>Example area</h2></div>
  <div class="rows">
    <button class="row" type="button" data-place="example">
      <span class="glyph" aria-hidden="true"><!-- shared food icon --></span>
      <span class="row-name">
        <strong>Example Café</strong>
        <span>4.6 · 4 mi</span>
      </span>
      <span class="row-value"><strong>££</strong></span>
    </button>
  </div>
</section>
```

### 7. Code rules

- Split the old single file into data access, pure trip calculations and interface code. Port the range, timeline, daylight and opening-hours calculations with tests.
- Move private text out of functions such as `checks()`, `T0` and food alerts into the protected data.
- No inline scripts or `style=""` attributes. Use classes, or set dynamic values from JavaScript.
- Escape every stored or remote value before using `innerHTML`.
- The default security policy blocks outside hosts. Send weather and routing requests through the project's API. For map tiles, follow the provider's usage policy and allow only the exact image host needed.
- Keep the assistant, Cody and Tesla credentials on the server. Give the new domain its own Tesla callback address.
- Preserve record IDs, or ticks, ratings and photos will lose their matches.
- Sync each edit by record and time. Do not overwrite the whole plan from one phone. Make food edits sync both ways.
- Cache only the app shell in the service worker. Clear private saved data when the app is locked.
- Follow the project's asset-version rules whenever JS, CSS or images change.

### 8. Build order

1. Export and count the data.
2. Import it into protected storage and test the counts.
3. Port and test the calculations.
4. Build Plan and its sheets.
5. Build Today, Food and Film.
6. Build Tesla, Map and stay ratings.
7. Add the Hub card, offline support and settings.
8. Compare old and new side by side before switching.

### 9. Done means

- [ ] Every inventory item exists in the new app, and all differences in counts are explained.
- [ ] Edits, ticks, ratings and photos sync between two phones and survive going offline.
- [ ] Signed-out requests cannot retrieve any trip data, including by guessing a file address.
- [ ] No private trip data appears in the repository, its history, test files or logs.
- [ ] No old trip CSS, gradients, tilted cards or one-card-per-item lists remain.
- [ ] No helper subtitles were added.
- [ ] Light, Graphite and system themes all work, including the map.
- [ ] Layouts work at 320, 390, 720, 960 and 1280px without sideways page scrolling.
- [ ] Sheets close by button and Escape, return focus, and keep the list position.
- [ ] Loading, asleep, stale, offline, empty and failed states have been checked.
- [ ] Next to the Hub, Financials and Tesla pages, the trip looks like part of the same app.
