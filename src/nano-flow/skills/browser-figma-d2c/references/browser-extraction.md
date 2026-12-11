# Browser Figma Extraction Protocol

Reference for Step 2: how `scripts/figma-browser.mjs` reads Figma without Dev Mode or API tokens, known View-mode constraints, and manual `bsk` recovery.

## Why It Works Without Dev Mode

Figma's web client loads the full document scene into WebAssembly and mirrors selection metadata into the page's UI store even in View-only mode (`"You can only view and comment on this file."`):

- **Pages**: `window.store.getState().mirror.appModel.pagesList` lists every page `{ name, nodeId }`.
- **Layer tree + GUIDs**: Left sidebar rows (`[role="row"][aria-level]`) expose exact `guid` and `layerName` on their React Fiber `memoizedProps`. Expanding `[data-testid="layers-panel-expand-caret"]` reveals children at any depth.
- **Exact CSS & layout**: Selecting a node populates `mirror.selectionProperties.generatedCSS` (Figma's native CSS declarations), `selectionBounds`, `cornerRadius`, `stackMode` / `stackSpacing` / `stackPadding*`, `fontSize` / `fontName` / `lineHeight` / `letterSpacing`, and `textContent`.
- **Full palette & gradients**: `mirror.selectionPaints` returns all solid colors, linear/radial gradient stops, opacities, variable aliases, and `uniqueNodeIds` for the selected subtree.
- **Lossless PNG & SVG export**: When `_fullscreen_.isCopyExportRestricted()` is `false`, the Properties tab's Export section exports `PNG` (`1x/2x/3x`), `JPEG`, `SVG`, and `PDF` directly via Figma WASM. Intercepting `URL.createObjectURL` + `HTMLAnchorElement.prototype.click` captures the generated `Blob` in-page and streams it back in 24KB base64 chunks—working cleanly even when the browser runs on a paired remote host (where `bsk download` cannot access the remote OS download directory).

## Recommended Extraction Sequence

Run `node <skill-dir>/scripts/figma-browser.mjs --help` for exact flags.

1. **Open once, reuse `--session`**:
   - `open --url "<url>"` opens the Figma file, waits for `mirror.appModel.isInitialized`, switches to the `Properties` tab, and installs the Blob export hook.
   - Reuse `--session <id>` across all `tree`, `inspect`, `inspect-children`, `export`, and `comments` calls to avoid reloading Figma's heavy WASM bundle.
2. **Navigate to target section before expanding**:
   - Large Figma pages contain dozens of exploration frames alongside the final delivery section (e.g. `终稿`). Inspect `topLayers` from `open`, locate the delivery section GUID, then run `tree --guid <section-guid> --depth 1`.
3. **Export visual ground truth first**:
   - Export each target artboard at `--format png --scale 2x` (or `3x` for dense mobile UI). Read the PNG with `read_image` to identify sections and icons worth deeper inspection.
4. **Extract targeted child specs & vector icons**:
   - Run `inspect-children --guid <artboard-guid> --depth 2 --max-nodes 30 --out <path>.json` to gather container Auto Layout, typography, CSS, and copy.
   - For icons/logos that appear in the tree, run `export --guid <icon-guid> --format svg --out <assets>/<name>.svg`.
5. **Always close**: run `close --session <id>` in a `finally` block or immediately after finishing.

## Known View-Mode Quirks & Workarounds

- **Virtualized Layers panel**: Figma only mounts visible layer rows in DOM. `figma-browser.mjs` sweeps the sidebar scroll container to find off-screen GUIDs. If a deeply nested node is still not mounted, expand its parent first with `tree --guid <parent-guid> --depth 1`.
- **Direct `?node-id=` navigation on nested nodes**: Opening a fresh URL pointing to a child inside a collapsed section selects the node on canvas, while the Left sidebar remains collapsed. Prefer expanding from the section root in the same session so child selection is instant (DOM click) instead of a full reload.
- **`bsk` v0.6 context & observation rules**: `bsk sync --json` returns `ctx` and `observation_id`. Guarded actions (`click`, `fill`, `press`, `evaluate --unverified`) require `--context <ctx>`; navigation on an existing tab, `bsk emulate`, and `bsk screenshot --full-page` require both `--context <ctx>` and `--observation <observation_id>`; plain viewport `bsk screenshot` takes only `--session <id>`.
- **Large canvas triage**: after `tree --depth 1` on a delivery section, batch-`inspect` child frames to classify Desktop (`1440px`) vs Mobile (`375px`) and rows (by `bounds.y`) before exporting PNGs, avoiding unnecessary draft exports.
- **Right-panel scrolling**: Export controls sit at the bottom of the Properties sidebar; always scroll them into view and blur numeric scale inputs before clicking `Export ...`.
- **Large artboards**: Exporting an entire multi-screen section as a single PNG/SVG can exceed memory or produce huge files. Always export individual artboard frames (e.g. 375px or 1440px wide), never the outer Section.

## Fallback When Export Is Restricted

If `copyExportRestricted` is `true` or the Export button is disabled:

1. Select the target artboard via `inspect --guid <guid>`.
2. Focus the canvas, press `Shift+2` (Zoom to selection) and click `Minimize UI` (`Cmd+\` / `Ctrl+\`) to hide sidebars.
3. Capture with `bsk screenshot --session <id> --out <path>.png` (do not pass `--context`).
4. Rely on `inspect` / `inspect-children` (`generatedCSS`, `selectionPaints`, `propertiesPanelText`) for exact values, and note the export restriction in delivery output.
