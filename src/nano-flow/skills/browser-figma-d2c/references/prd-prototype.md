# PRD & Operable Prototype Mapping

Reference for Step 3 when converting a PRD + Figma design into an operable multi-state UI prototype.

## 1. Evidence Priority

Resolve disagreements across materials in this strict order:

1. Latest explicit user/product/design decision;
2. Latest PRD main body;
3. Confirmed final Figma delivery section (e.g. `终稿`);
4. Designer comments in Figma;
5. Draft/exploratory frames or old versions.

Tag each requirement item as `confirmed`, `inferred`, or `missing`. Record conflicts explicitly instead of silently blending contradictory wording.

## 2. Page & State Matrix (8 Axes)

Extract only UI-relevant facts along these axes:

1. **Entry & navigation**: origin view, trigger control, target view/state, back/close behavior.
2. **UI units**: full pages, tabs, cards, banners, tables/lists, filters, modals/drawers, tooltips/hovers.
3. **Visible copy**: titles, badges, formulas, footnotes, helper links, button labels.
4. **State matrix**: only in-scope variants required by the PRD (e.g. preview period vs post-launch, official score vs growth score, expanded vs collapsed, filtered vs empty). Do not invent unrequested Cartesian combinations.
5. **Interactions**: clicks, tab switches, expand/collapse, filters, sorting, hover tips, detail jumps.
6. **Figma node mapping**: exact `guid`, artboard name, exported PNG path, and missing-design notes.
7. **Data boundary**: display fields needed by the UI vs real backend services left out of scope.
8. **Acceptance criteria**: observable layout, state, and interaction checks runnable locally.

## 3. Mock Data & Operable Prototype Rules

- **Mock source order**: confirmed Figma display values → PRD examples → repo fixtures → minimal deterministic synthetic data. Never use `Math.random()` or live `Date.now()` for primary display values.
- **Cross-view consistency**: the same business entity (e.g. shop score, metric value, session ID, customer service agent) shares identical values and IDs across overview cards, detail pages, and lists.
- **Real local state**: every in-scope interaction updates live UI state (tab switching, auto-preview timer if specified, expand/collapse formula details, filter/sort rows, open/close drawers or detail views). Empty `onClick={() => {}}` handlers fail acceptance.
- **Scenario switcher (prototype harness)**: when a PRD defines multiple external lifecycle states (such as `正式分 / 成长分` or `预告期 / 正式上线`), expose a compact, unobtrusive preview switcher bar (or URL query params) so reviewers can toggle and verify every state without polluting the designed viewport.
- **Replacement points**: document where mock data and local navigation stubs live so engineering can swap in real APIs and router targets cleanly.
