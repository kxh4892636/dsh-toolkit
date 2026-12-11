# Visual Fidelity Contract

Mandatory rules for Step 4 (writing UI code from browser-extracted Figma specs and exported PNGs).

## 1. Pre-Coding Gate

Verify all three before writing UI code:

1. **Dual ground truth loaded**: both the exported Figma PNG (inspected via `read_image`) and the extracted spec JSON (`generatedCSS`, `paints`, `layout`, `typography`) are read. Never code from PNG alone or from spec JSON alone.
2. **Element tally recorded**: count the artboard's major sections, text blocks, icons/illustrations, and interactive controls from the PNG + layer tree. Re-check counts after coding; mismatches mean unfinished work.
3. **Target repo surveyed**: check `AGENTS.md` / rules, existing UI component directories, design tokens (`tailwind.config.*`, CSS variables, theme files), and existing icon assets. Reuse existing components and tokens before creating new ones.

## 2. Source Priority (Highest Wins)

1. **Existing repo components & conventions**: reuse local components, interaction hooks, and styling carrier (Tailwind / CSS Modules / styled / native). Never mix an alien styling approach into an established repo.
2. **Accepted PRD & designer decisions**: confirmed PRD rules and resolved Figma comments override outdated artboard copy or draft variations.
3. **Extracted design tokens & variables**: when `selectionPaints` or `typography` references a design variable/style matching a repo token, bind the repo token instead of hardcoding raw hex values.
4. **Extracted exact values**: width, height, padding, gap, border-radius, border-width, font-size, font-weight, line-height, hex/rgba colors, and linear-gradient stops come from `generatedCSS`, `layout`, `typography`, and `paints`.
5. **PNG visual measurement (last resort)**: for properties absent from extracted specs, measure visually from the exported PNG and annotate the line with `// TODO(design): visual estimate`.

## 3. Asset & Copy Iron Laws

- **Real SVG/PNG assets**: render icons and illustrations using the SVG/PNG files exported in Step 2 (or existing repo icons when identical). Never invent hand-coded `<path>` data for non-trivial brand/UI icons, and never leave broken placeholders.
- **Simple geometric primitives**: pure dividers, dots, pill badges, arrows/chevrons ≤ 2 strokes, and CSS gradients are rendered with standard CSS/SVG rather than rasterized screenshots.
- **Verbatim copy**: preserve every title, metric label, unit, badge, tooltip, and footnote exactly as designed/specified—never translate, paraphrase, or add/drop punctuation.
- **Section-by-section check**: verify each section's hierarchy, alignment, and density against the exported PNG as you build it rather than deferring all checks to the end.

## 4. Completion Self-Check

Before moving to Step 5:

- Every section, text block, icon, and interactive control from the element tally is present.
- No hardcoded random data or unstable timestamps that break visual comparison.
- All text containers handle long strings cleanly without unintended wrapping, clipping, or overlap.
- Static checks (TypeScript / lint / build) pass with zero errors.
