# The Rebelo design guide

A visitor should be able to recognise the page, read its most important fact and find the next action at a glance. Give the first screen one clear subject. Let the crest, light serif type and touches of gold carry the identity. Keep the surrounding controls quiet.

## Choose the layout by the question

| What the visitor wants to know | Start with | First screen | Next interaction |
| --- | --- | --- | --- |
| Where should I go? | [Hub](app/index.html) | Date, greeting and a preview of each destination | Tap anywhere on a card to enter |
| What changed? | [Financials](investments/index.html) | Current value, signed change, trend and period | Scrub the chart or open a breakdown |
| What’s happening now? | [Tesla](tesla/index.html) | The object, its current state and the most useful reading | Open a fact for history or expand Controls to act |

Use these principles across the site. Private pages share Fraunces, Inter and the app shell. Public pages keep the Cormorant Garamond and Poppins pairing, header, footer and colour variables in [styles.css](styles.css). Carry over the hierarchy, spacing and restraint without importing the dashboard navigation.

## Three patterns worth repeating

### Hub · Preview the destination

Use a single link for the whole card. Put the name at top left, a small gold arrow opposite, one recognisable visual in the middle and the headline reading at the bottom. Align the units and secondary readings on the same baseline. Leave enough space for short status text to wrap.

- A trend gets a sparkline. A physical object gets a clean cutout. Both occupy the same visual space so the cards read as a set.
- Let the preview tell the visitor something useful even when figures are hidden. Financials always shows `£••••••` on the Hub and retains its sparkline.
- Keep actions inside the destination. A card with its own switches or nested links would make the tap ambiguous.

### Financials · Give the number context

Set the main figure directly on the page. Pair it with a signed change and a clear time period. Place the period selector against the chart it changes. Follow with a short strip of comparable facts, then grouped rows for individual holdings or events.

- Draw the main series with a 1.8px gold line and a wash fading from 20% to transparent. Use a fine dashed line for a reference series. Keep grid lines lighter than either series.
- Give the main chart 190px on phones and 320px on desktop. A chart inside a sheet uses 150px or 180px. While scrubbing, show the selected date and value, enlarge the point and clear competing labels.
- Align each row as **identity · flexible name · right-aligned value**. Let the name yield space first. Keep the sign, amount and unit together. Use a hairline between rows.
- Show the result of a related group once. The linked-trade row, for example, shows sold → bought and the outcome. Expanding it reveals the transactions behind that result.

### Tesla · Show state before controls

Give the object room to stand alone. Pair it with one dominant reading and a few useful facts. Keep everyday status visible when Controls is collapsed. A fact opens its history. A command uses an explicit button or switch.

- Reserve the image area before loading. The car’s still image matches the live model’s camera, lighting, scale and position. Retain the still if rendering fails. In Graphite, a soft light behind a dark object keeps its edges visible.
- Keep readings in context. Place tyre pressures beside their wheels and the charge limit on the battery track. Move a progress label outside the fill when it would no longer fit.
- Reserve enough width for the longest state, such as “Asleep” or “Awake”. Pair a coloured dot with words. Keep the last confirmed state distinguishable from a pending command.
- Preserve vertical page scrolling over charts, maps and models. A sideways drag can turn the car. Offer full screen when the interaction needs both axes.

## Type and colour

Use the variables in [investments.css](investments/investments.css) for private pages. The values below are a visual reference. Change shared tokens at their source.

| Role | Face and weight | Size and detail |
| --- | --- | --- |
| Greeting or object name | Fraunces 300 | 2.3rem phone, 3rem desktop, line height 1.1, tracking −0.03em |
| Primary figure | Fraunces 300 | clamp(2.6rem, 12vw, 3.6rem), 4.4rem desktop, line height 1 |
| Destination name | Fraunces 400 | 1.5rem phone, 1.75rem desktop |
| Sheet title | Fraunces 400 | 1.35rem |
| Panel title | Inter 600 | 1rem, tracking −0.01em |
| Context above a heading | Inter 600 | 0.7rem, uppercase, tracking 0.14em |
| Labels, controls and inputs | Inter 400–600 | Sentence case, inputs at least 16px |

Use optical size 144 for large Fraunces headings. Use lining, tabular numerals for changing figures. Reduce the size and emphasis of fractional digits or units when the whole number carries the meaning. Keep precision available in the detail view.

| Private token | Light | Graphite | Use |
| --- | --- | --- | --- |
| `--bg` | `#fafafa` | `#121212` | Page and sheet canvas |
| `--surface` | `#ffffff` | `#1b1b1c` | Cards and panels |
| `--surface-2` | `#f4f4f5` | `#242426` | Inset controls |
| `--ink` | `#15181d` | `#ededeb` | Names, values and actions |
| `--ink-soft` | `#4a4f57` | `#c3c3c0` | Secondary text |
| `--muted` | `#6c7078` | `#8d8d89` | Units and timestamps |
| `--line` | `#ececee` | White at 7% | Dividers and panel edges |
| `--gold` | `#a87400` | `#d2a94e` | Selected icons, chart lines and progress |
| `--gold-strong` | `#8a5d00` | `#ddb862` | Gold text on pale or tinted surfaces |
| `--pos` / `--neg` | `#2f7a55` / `#b0473f` | `#6ccb98` / `#ee8a82` | Signed results and meaningful status |

Use flat gold for persistent selection. Reserve the existing foil treatment for a primary action, an available update or active progress. When several elements compete for attention, keep the most actionable one prominent. Use signs, labels or shapes alongside status colours. Check small text against its actual background in both themes.

## Layout and surfaces

Start at 320px. Use an 18px page inset or the device safe area, whichever is larger. Use 4–8px between related labels, 12px within rows and 14px between phone panels. Align headings, content and row edges to the same inset.

| Surface | Shape and spacing | When to use it |
| --- | --- | --- |
| Destination card | 24px radius, 18px × 20px padding, soft shadow | A whole destination, as on the Hub |
| Panel | 20px radius, 1px line, 16–18px inset on phones | A group of facts or rows |
| Button | 12px radius, at least 40px high | A named action |
| Segmented control | 11px radius, 3px inner padding, raised selected segment | Mutually exclusive views of the same data |
| Detail sheet | 24px top corners on phones, 520px right panel on desktop | Inspect one item without losing list position |
| Centred modal | 28px radius, up to 520px wide, at least 12px side clearance | Settings or a self-contained task such as reading release notes |

Let a panel hold several related rows. Use spacing and dividers inside it. Reserve elevation for destinations and overlays. Keep modal headings concise and the close control visible while the body scrolls. Omit helper subtitles, explanatory footnotes and instructions beneath ordinary controls.

### When more width is available

- **Below 720px** — Stack content in reading order. The crest occupies the left edge, the title or account switch sits centrally and actions sit right. On the Hub the crest is an image. Elsewhere the arrow and crest form one link home.
- **From 720px** — The Hub uses two columns with an 18px gap. An odd final card spans both. Keep the phone reading order intact.
- **From 960px** — The Hub uses three columns. Financials moves its four bottom tabs into a sidebar. Tesla pairs the car and battery in a 1.35 to 1 split with a 36px gap. Keep the main content around 1120px wide on large displays.
- **At tight widths** — Remove redundant words first. Test a narrow desktop column as well as a narrow phone. Keep values, units, current selection and the way back visible.

## Interaction and continuity

- Use links for destinations and buttons for actions. Make the whole row or fact the target. Aim for 44px touch areas around compact controls. Use rounded, 1.6px outline icons with accessible names for icon-only buttons.
- A Hub card lifts 2px on hover and compresses to 98.5% on touch. Keep short responses near 180ms and larger transitions near 280–300ms. Respect reduced motion. Use the shared haptic handling in [theme.js](investments/theme.js) to avoid double feedback.
- Apply appearance and privacy before first paint. Keep a saved view inert until it is safe to interact. Refresh in place and clear private views on lock. Never let an amount flash unmasked during navigation.
- Distinguish zero, unknown and stale data. Use a dash for an unavailable reading, a timestamp for a previous reading and a short actionable message for a failure. Keep unaffected content usable.
- Preserve the selected account, range and scroll position when returning from detail. Give sheets and modals a visible close button, keyboard dismissal and focus return to the opener.

## Before shipping

1. Can someone identify the subject, current state and next action without reading instructions?
2. Check 320px, a typical phone, 720px, 960px and a wide desktop. Try a long name, a negative value and a full progress bar.
3. Check light, Graphite and system appearance, hidden figures, slow loading, missing images and a failed refresh.
4. Test keyboard focus, touch targets, vertical scrolling over interactive media, reduced motion and safe areas in the home-screen app.
5. Reuse [shared components](investments/investments.css), [Hub and shell styles](app/app.css) and [Tesla patterns](tesla/tesla.css). Follow [the project checklist](AGENTS.md) for tests, asset versions and release.
