# Browser Visual Review & Refinement

Reference for Step 5: running the built UI in a real browser via `bsk`, comparing against exported Figma PNGs, and converging fixes within 3 rounds.

## 1. Capture Setup

1. Start the local dev/preview server (background job or short-lived server) and verify the exact HTTP URL responds `200`.
2. Start a `bsk` session and navigate to the target URL.
3. **Align viewport to design artboard**:
   - Mobile H5 (`web-h5`): after `bsk sync --json`, run `bsk emulate --session <id> --context <ctx> --observation <obs> --width 375 --height 812 --dpr 2 --mobile --touch`.
   - Desktop Web (`web`): match the Figma artboard width (e.g. `1440x900`).
   - **Remote paired-browser fallback**: when Chrome runs on a paired host that cannot reach an unforwarded `127.0.0.1:<port>`, open a clean host tab, emulate the target viewport, and mount a self-contained HTML/CSS/JS preview bundle directly into the tab for review.
4. Capture screenshots for **every** in-scope page and interactive state using `bsk screenshot --session <id> --context <ctx> --observation <obs> --full-page --out <path>.png` (note: `--full-page` requires `--context` and `--observation`, whereas plain viewport `bsk screenshot` takes only `--session`).
5. Exercise primary interactions (`bsk click`, `bsk fill`, `bsk snapshot`) and confirm the DOM/URL/UI state actually changes—a static screenshot alone does not prove interactivity.

## 2. Side-by-Side Visual Audit

Inspect the exported Figma PNG and the live screenshot together using `read_image`. Audit zone by zone (top to bottom):

| Dimension           | Check                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| Layout & proportion | Section order, widths, heights, padding, gaps, horizontal/vertical alignment, fixed vs scrollable areas |
| Typography          | Font size hierarchy, weight, line-height, tabular numbers, color contrast                               |
| Surface & color     | Background fills, gradients, card radii, hairline borders, shadows, badge tones                         |
| Assets & data viz   | Exported SVGs crisp and sized properly; charts/bars/lines match trend shape and axis labels             |
| Copy & density      | Exact text match, no unintended wrapping, truncation, or overflow                                       |
| Interactive states  | Active/inactive tabs, expanded panels, filter results, banners, hover tooltips                          |

## 3. Blocking Gates (Any Hit = Not Done)

1. Unintended overflow, clipping, or overlap that hides readable content or blocks a required control.
2. Any in-scope PRD/Figma state lacks a fresh screenshot from the final code.
3. Any primary interaction fails to respond or fails to reach the expected target state/view.

## 4. Convergence Loop (Max 3 Rounds)

1. List concrete defects grouped as `Critical` (layout/overlap/missing element/broken interaction) and `Moderate` (spacing/color/typography drift).
2. Apply minimal, targeted fixes for `Critical` and `Moderate` defects—do not rewrite working sections.
3. Reload the running page, re-capture fresh screenshots for affected states, and re-audit.
4. **Stop immediately** when `Critical === 0` and visual alignment is high, or after **Round 3**. If defects remain after Round 3, report them with both Figma and live screenshot paths.
5. Always run `bsk session stop <id>` and terminate temporary preview servers before completing the turn.
