---
name: browser-figma-d2c
description: Parse Figma designs directly in the logged-in browser via bsk (no Dev Mode or Figma API token needed) and convert them to UI code. Use when the user lacks Figma Dev access or asks to inspect Figma nodes in browser, convert a Figma URL (with optional PRD) into UI code or an operable prototype, or run browser visual review against exported Figma artboards.
---

# Browser Figma D2C

Extract design specs, lossless artboard PNGs, and native SVG assets straight from Figma's logged-in web client via `bsk`—requiring neither Dev Mode nor a Figma REST API token—then implement faithful UI code and verify it in a real browser.

Before running any extraction command, load `browser-skill` (or verify `bsk status` shows a connected browser) and inspect the helper script contract with `node <skill-dir>/scripts/figma-browser.mjs --help`.

## Route by Intent

| User Request                         | Execute Steps                                   | Stop Condition                                                            |
| ------------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------------- |
| Inspect / parse Figma only           | Step 1 (input) → Step 2                         | Node tree, CSS/paint specs, exported PNG/SVG saved and reported           |
| One-shot Figma URL → UI code         | Step 1 → Step 2 → Step 4 → Step 5 (if runnable) | Static checks clean; visual review converged (or static-only noted)       |
| PRD + Figma → operable UI prototype  | Step 1 → Step 2 → Step 3 → Step 4 → Step 5      | All in-scope pages/states rendered, verified in browser, handoff complete |
| Visual review of existing running UI | Export Figma PNG (Step 2) → Step 5              | Visual diff report produced; fixes applied only when requested            |

## Workflow

### Step 1 — Survey Project & Inputs

1. Inspect the target repository (or requested scratch output directory) to determine platform (`web` vs `web-h5` vs native), framework, styling system, existing components, and design tokens.
   - Classify as `web-h5` when mobile viewport/px-to-rem/vant/antd-mobile/375px mobile frames apply; otherwise `web` (or native platform per repo files).
2. When a PRD or requirement doc is supplied, read the full text before touching Figma. Record target pages, interactive states, copy rules, and any explicit scope exclusions.
3. **Done when**: platform, target code directory, existing component/token inventory, and (if any) PRD scope summary are recorded.

### Step 2 — Extract Figma via Browser

Run `scripts/figma-browser.mjs` in a single persistent `bsk` session. Always pair `open` with `close` (including error paths). For protocol details, virtual-scroll quirks, or manual `bsk` fallback, read [references/browser-extraction.md](references/browser-extraction.md).

1. `open --url "<figma-url>"` — capture `sessionId`, verify `copyExportRestricted` is `false`, inspect `pagesList` and top-level layers.
2. `tree --session <id> --guid <target-guid> --depth 1` — expand the delivery section/frame to obtain exact child artboard GUIDs and node URLs.
3. For each in-scope artboard:
   - `export --session <id> --guid <artboard-guid> --format png --scale 2x --out <dir>/<slug>.png` — lossless visual ground truth.
   - `inspect --session <id> --guid <artboard-guid>` — capture artboard dimensions, `generatedCSS`, and full `paints` palette (colors, gradients, variable refs).
   - `inspect-children --session <id> --guid <artboard-guid> --depth 2 --max-nodes 30 --out <dir>/<slug>.spec.json` — extract key container layout, typography, `generatedCSS`, and exact text content.
   - For non-trivial icons/illustrations identified in the tree, `export --format svg --out <assets>/<icon>.svg`.
4. Run `comments --session <id>` when designer annotations may clarify edge cases or overrides.
5. `close --session <id>` immediately once extraction finishes.
6. **Done when**: every in-scope artboard has a local PNG read via `read_image`, a saved spec JSON (CSS + paints + typography), real exported SVGs for needed vector icons, and the `bsk` session is closed.

### Step 3 — PRD & Multi-State Mapping (PRD / Multi-Page Only)

Read [references/prd-prototype.md](references/prd-prototype.md) before mapping.

1. Build the page & state matrix ("what is seen → what can be acted on → what changes after action") and map each state to its exact Figma artboard GUID + exported PNG.
2. Mark conflicts between PRD, Figma artboards, and Figma comments explicitly using the evidence priority order; surface missing designs instead of inventing layouts.
3. Define stable mock scenarios (shared IDs across views) and list explicit business integration replacement points.
4. **Done when**: every in-scope page/state has a confirmed Figma mapping (or explicit gap), interaction transitions, and mock data plan.

### Step 4 — Implement Visual-Fidelity UI

Read [references/visual-fidelity.md](references/visual-fidelity.md) **before writing any UI code**.

1. Pass the pre-coding gate: both exported PNG and extracted spec JSON are read, element counts (text blocks, icons, interactive controls, sections) are tallied, and repo components/tokens are surveyed.
2. Follow the source priority ladder: existing repo components/tokens > accepted PRD/design decisions > extracted `generatedCSS` / `paints` / layout numbers > PNG visual measurement (marked `TODO(design)`).
3. Render exported SVG/PNG assets directly—preserve all copy verbatim and wire real local state for every in-scope interaction (tabs, filters, expand/collapse, modals, navigation).
4. Run static checks (typecheck / lint / build) for the target project and fix all errors.
5. **Done when**: all in-scope pages/states compile with zero static errors and pass the element-count self-check.

### Step 5 — Browser Visual Review & Refinement

Read [references/visual-review.md](references/visual-review.md) before starting review.

1. Start the local dev/preview server and open the running app via `bsk` (for `web-h5`, run `bsk emulate` matching the artboard width, e.g. 375px).
2. Capture full-page/section screenshots for every in-scope state and exercise primary interactions (tab switches, filters, dialogs, detail navigation) to confirm real DOM updates.
3. Inspect each running screenshot side-by-side against the Step 2 exported Figma PNG via `read_image`. Log concrete defects (layout, spacing, typography, color, radius, border, truncation, missing state).
4. Apply targeted fixes, reload, and re-capture. **Cap refinement at 3 rounds**; stop early when zero critical visual/functional defects remain. Always `bsk session stop` on exit.
5. **Done when**: all in-scope states have final-code screenshots with zero blocking defects (or round 3 ends with remaining deltas and screenshots explicitly reported).

## Guardrails

- **Read-only scene inspection**: read only Figma's scene/UI state (`mirror.appModel`, `mirror.selectionProperties`, `mirror.selectionPaints`, Layers/Properties/Comments DOM). Never read cookies, `localStorage`, `sessionStorage`, or auth headers.
- **Zero-leak browser lifecycle**: always close the `bsk` session when extraction or review finishes, including on failure.
- **No fabricated design facts**: every color, font size, radius, and copy string comes from extracted specs, exported PNGs, or PRD; mark unavoidable visual estimates with `TODO(design)`.
- **No silent degradation**: if Figma restricts copy/export (`copyExportRestricted: true`), report the restriction and fall back to canvas-focused screenshots + Properties panel text instead of guessing.
