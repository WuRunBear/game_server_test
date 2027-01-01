# Client accessibility & mobile polish

The three single-file browser dashboards (`clients/town/index.html`,
`clients/web/index.html`, `clients/observer/index.html`) are vanilla
JS/CSS/Canvas with no build step, no external assets and no added dependencies.
This page documents the shared accessibility, keyboard, contrast, motion and
mobile/touch behavior added in backlog item 4.3.

## Semantics & ARIA

- **Document/language**: all pages keep `lang="zh-CN"`, a descriptive `<title>`,
  `<meta name="viewport" content="width=device-width, initial-scale=1,
  viewport-fit=cover">`, one `<h1>` (visible on the observer, visually hidden on
  town/survival alongside the visible brand), and `header` / `main` / `aside`
  landmarks. A skip link (`跳到主要内容`) is the first tab stop and targets
  `#main` / `#main-content`.
- **Controls**: all interactive controls are native `<button>`, `<input>`,
  `<select>`, `<summary>` or `<a>` elements with accessible names. Icon-only
  controls carry `aria-label` + `title`. Forms use associated `<label>`s or
  `aria-label`s. Decorative marks (brand diamond, status dots, swatches,
  sparklines, legend canvases) are `aria-hidden="true"`.
- **State attributes**: town filter chips and follow/legend buttons use
  `aria-pressed`; the legend button also has `aria-expanded` +
  `aria-controls`. Observer space tabs use `role="tablist"`/`role="tab"` with
  `aria-selected`, roving `tabindex` and `aria-controls="map-wrap"`; filters are
  labelled checkboxes; series toggles/play/live use `aria-pressed`; the shortcut
  help button uses `aria-expanded` + `aria-controls`. Survival action buttons
  expose `aria-keyshortcuts`, progress bars expose `role="progressbar"` with
  `aria-valuenow`/`aria-valuetext`, and slots/place toggle use `aria-pressed`.
- **Canvases**: map/game canvases are focusable (`tabindex="0"`,
  `role="application"`, `aria-roledescription="交互式地图"`) with labels and
  shared visually-hidden textual summaries (`#map-summary`, `#game-summary`)
  wired via `aria-describedby`; observer charts are focusable `role="img"`
  canvases described by `#chart-summary` (current sample + series values). Plot
  hover tooltips remain `role="tooltip"`.
- **Island-life task panel**: `#life-task-panel` is a non-modal sidebar section
  (hidden until replicated `LifeTasks` data contains tasks/goals) with
  `aria-labelledby`; goal cards show text requirements/`metCount/totalCount`
  (plus a `目标已达成` badge), and task cards expose a `role="progressbar"` bar
  with `aria-label`, `aria-valuemin`/`aria-valuemax`/`aria-valuenow` and
  `aria-valuetext` plus a numeric `progress/target` label. Assignee/status and
  settlement labels are text (never color-only); task completion log lines use
  the new `.log-success` style while keeping the `任务` text label. No new
  interactive controls or focus traps are added.
- **Live regions**: polite `role="status"`/`aria-live` regions announce
  selection changes and cancellations (town), placement/death transitions
  (survival), and manual sample steps / play-pause (observer, throttled and not
  announced every playback tick). Logs remain `role="log"`; the observer status
  banner and live-follow status are `role="status"`. The town roster count is
  polite-live; high-frequency HUD/detail values are intentionally not live.

## Keyboard

| Client | Keys |
| --- | --- |
| Town | `Tab`/`Shift+Tab` through toolbar, filters, legend, sidebar, roster, chat; `Enter`/`Space` activate buttons/summaries/filters; filter chips toggle `aria-pressed`; `Enter` on a roster row selects (live announcement), `Esc` clears selection; `Esc` closes the legend first; `WASD`/arrows move the visitor when not typing; `Enter` in connection fields connects when disconnected; chat `Enter` sends. |
| Survival | `Tab` order includes skip link → map canvas → log → chat → connection → panels; action shortcuts `E F R Y G T H X` and `Q` (quests) / `B` (factions) work when focus is not in an input/select/textarea; `Space`/`Enter` activate slots/recipes/quest/faction/placement buttons; `Esc` cancels placement/planting; chat `Enter` sends. Keyboard focus is restored when inventory/chest/trade/crafting/quest/faction lists rebuild. |
| Observer | `Space` play/pause (works on buttons, body and timeline range); `←`/`→` previous/next sample; `Home`/`End` first/last sample; timeline range uses native arrows/Home/End and `Space`; space tabs use `←`/`→`/`Home`/`End`; map canvas (`+`/`-`/`0`) zooms/resets after `Tab`bing to it; `?` toggles the shortcut help panel, `Esc` closes help → status banner → tooltips (restoring focus to the help button when closing help); chart canvases accept sample arrows while focused; checkboxes/toggles activate with `Space`. |

Existing typing guards are preserved (shortcuts do not fire while typing in
inputs, textareas, selects or contenteditable elements).

All interactive components have visible `:focus-visible` rings (2–3 px light
blue/amber, high contrast on dark panels and map canvases), including skip
links, buttons, filter/roster/slot rows, summaries, inputs, selects and
focusable canvases. No keyboard traps are introduced; non-modal disclosure
panels (legend, help) close on `Esc`.

## Contrast, color independence & media preferences

- Critical text was audited against WCAG AA (4.5:1 normal text; 3:1 large/UI):
  muted secondary text tokens were brightened (`#6f83a6`/`#64748b`/`#5f7192`/
  `#5d6f8f` → `#93a7c7`/`#8ea0bd`/`#8a9bb8`), HUD separators were raised, the
  key-hint overlay got a darker backdrop and lighter text, primary/danger button
  gradients/text were adjusted for ≥4.5:1 in hover states, and interactive
  control borders were raised to `#5570a6` (~3.1–3.8:1 against panel/input
  backgrounds). `prefers-contrast: more` further strengthens borders, text,
  focus outlines and selected states.
- Status is never conveyed by color alone: town/survival slots and roster rows
  add a `✓` plus `aria-pressed`; observer tabs add underline + `aria-selected`
  and series toggles add a strike-through/`aria-pressed`; mood/status badges,
  tags and bars always carry text/values; disabled/locked panels use text tags.
- `prefers-reduced-motion: reduce` disables/shortens all CSS animations and
  transitions, disables pulsing indicators, freezes town map pulse/rain
  animations and snaps follow-camera movement (survival weather already had a
  reduced-motion path); observer playback remains user-controlled. No flashing
  content is introduced.

## Mobile & touch

- Layouts reflow without horizontal overflow at 320, 390 and 768 CSS px widths
  (stacked layouts at narrow widths, wrapping toolbars/HUD chips, responsive
  side panels, chart canvases resized to container width). Observer keeps the
  timeline/tabs/map usable on narrow screens and wraps toolbar groups.
- Primary controls (buttons, filter chips, tabs, inputs/selects, roster/slot/
  recipe/trade rows, summaries, icon buttons, close buttons, touch slider) meet
  ≥44×44 CSS px targets under `max-width` / `(pointer: coarse)` rules.
- `viewport-fit=cover` plus `env(safe-area-inset-*)` padding on topbars,
  layouts, sidebars and toolbars keeps content clear of notches/home bars;
  inputs use 16px font on mobile to avoid iOS zoom. Map canvases use
  `touch-action: none` (town/observer) or `manipulation` (survival);
  observer chart canvases use `pan-y` so vertical page scrolling still works.
- Town collapses connection settings by default on narrow screens while keeping
  the Connect button visible.
- Survival (`clients/web/index.html`) orders the island-life
  `#life-task-panel` immediately after `#stats-panel` (`.sidebar` order 2) on
  narrow layouts, with wrapping requirement chips (`overflow-wrap: anywhere`,
  max-width 100%) and card text that stays inside the panel; the task list
  scrolls vertically within its own bounded box. It also adds a touch deck
  below the map on `max-width: 920px` / `(pointer: coarse)`: a pointer-capture analog joystick
  (`touch-action: none`, 18% deadzone, throttled `move` updates ≈20 Hz, reset to
  `{0,0}` on release/blur/visibility change) and eight ≥44 px quick-action
  buttons (`采集/攻击/喝水/钓鱼/搜刮/添柴/重生点/拆除`, same commands as the
  keyboard shortcuts). The duplicate sidebar action grid and keyboard hint are
  hidden on touch layouts; the topbar HUD scrolls horizontally in one row;
  connection settings move above the map and collapse to a status line after
  joining (tap `展开` to edit/disconnect); the needs bars move above the log;
  the map shrinks to `clamp(250px, 43dvh, 460px)`; placement/scatter banners are
  tappable to cancel on touch; tapping the map shows an entity tooltip; short
  landscape screens use a single-row 8-button deck to keep map + controls in
  viewport. Desktop layout/keyboard controls are unchanged.

## Verification

Verified with headless Chrome (Chrome 156) driven over CDP against dedicated
servers on unused ports: town server on `3210` (fresh data dir, AI disabled),
survival server on `3211` (clean fixture snapshot with a test player holding
wood/stone but no hostile animals, so crafting/placement can be exercised
deterministically), static client server on `3212`, and observer server on
`3213` with `examples/traces/evolution-demo.jsonl` and a generated town trace.

- **Result: 36/36 automated checks passed, 0 JS exceptions/console errors** on
  normal flows. Checks covered: landmarks/heading/ARIA/label/canvas assertions;
  skip link + Tab order + computed focus rings; keyboard filter/tab/play/seek/
  zoom/help/escape flows; live-region announcements; town join/17 tiles + 17
  regions/50-resident roster/evolution/chat/WASD/zoom/follow/animal hover+
  selection; survival join/quests/factions/inventory/craft focus persistence/
  slot selection/placement + Esc cancel/chat/Q-B/typing guard/move frames;
  observer both trace formats, play/pause/scrub/chart hover+click/tab arrow
  navigation/map keyboard zoom/help/invalid-trace banner Esc; reduced-motion
  and `prefers-contrast` emulation; mobile overflow + ≥44px touch target probes
  at 390/320/768.
- **Contrast computations** (computed color vs composited ancestor/gradient
  backgrounds, conservative worst stop): town 560 text nodes (694 with legend
  open), survival 317, observer 212 (survival trace) + 240 (help open) + 284
  (town trace) — all failures 0 (thresholds 4.5:1 normal, 3:1 large).
- **Screenshots** saved for review at `/tmp/opencode/a11y-shots/`:
  `town-desktop.png`, `town-focus-skip.png`, `town-focus-filter.png`,
  `town-legend-open.png`, `town-mobile-390.png`,
  `town-mobile-390-panels.png`, `town-mobile-768.png`, `town-mobile-320.png`,
  `survival-desktop.png`, `survival-focus-canvas.png`, `survival-placement.png`,
  `survival-mobile-390.png`, `survival-mobile-390-inventory.png`,
  `survival-mobile-320.png`, `observer-survival-desktop.png`,
  `observer-town-desktop.png`, `observer-help.png`, `observer-narrow-390.png`,
  `observer-narrow-390-charts.png`, `observer-narrow-320.png`,
  `observer-narrow-town-390.png`.
- The invalid-trace URL check intentionally triggers an HTTP 404 and verifies
  the error banner + `Esc` dismissal; its expected network error is isolated
  from the zero-console-error checks. The verification script/CDP harness and
  fixture snapshot are temporary artifacts in `/tmp/opencode/` (not committed).

## Known limitations

- Canvas map interaction is pointer-based for spatial picking: town animal
  selection (residents are keyboard-selectable via the roster), observer map
  entity hover tooltips, and choosing the exact survival placement tile still
  require a pointer/canvas click. Keyboard flows cover entering/cancelling
  placement and all non-spatial controls; textual summaries and live regions
  provide the non-visual equivalents.
- Chart hover tooltips are pointer-oriented; keyboard/screen-reader access to
  the current sample is provided via timeline/arrow controls, the focusable
  chart canvases and the `#chart-summary` description.
- ARIA attributes, focus order and live-region updates were verified
  programmatically in Chrome; no manual screen-reader session (NVDA/VoiceOver)
  was performed.
- Automated verification ran against a temporary fixture server snapshot for
  survival crafting/placement and a copied/generated town trace; real-world
  data differences (auth, legacy servers, very large maps) are handled by the
  existing fallbacks but were not exhaustively re-run under assistive tech.
