// @vitest-environment happy-dom
import { describe, expect, it } from "vite-plus/test";
import type { ClientContext, ClientSlotOptions } from "./contract.js";
import { apply, inject } from "./index.js";
import { NotesDock } from "./notes/notes-dock.js";
import { ToolkitPanelIcon } from "./panel/panel-icon.js";
import { ToolkitPanel } from "./panel/panel.js";

interface Registration {
  readonly options: ClientSlotOptions;
  readonly component: unknown;
}

const harness = (): {
  readonly ctx: ClientContext;
  readonly registrations: Registration[];
  readonly injections: string[];
} => {
  const registrations: Registration[] = [];
  const injections: string[] = [];
  const ctx = {
    slots: {
      inject: (key: string, contribute: () => (() => void) | void) => {
        injections.push(key);
        return contribute();
      },
      register: (options: ClientSlotOptions, component: unknown) => {
        registrations.push({ options, component });
        return (): void => {};
      },
    },
  } satisfies ClientContext;
  return { ctx, registrations, injections };
};

describe("client plugin entry", () => {
  it("declares the slots service and registers the sidebar entries", () => {
    const { ctx, registrations, injections } = harness();
    expect(inject).toEqual(["slots"]);
    apply(ctx);
    expect(injections).toEqual(["sidebar.panellist", "main", "conversation.input.dock"]);
    expect(registrations.map((entry) => entry.options.name)).toEqual([
      "sidebar.panellist",
      "main",
      "conversation.input.dock",
    ]);
    expect(registrations[0]).toMatchObject({
      options: { id: "toolkit", order: 30, label: "toolkit" },
      component: ToolkitPanelIcon,
    });
    expect(registrations[1]).toMatchObject({
      options: { key: "toolkit" },
      component: ToolkitPanel,
    });
    expect(registrations[2]).toMatchObject({
      options: { id: "nano-flow-notes", order: 5 },
      component: NotesDock,
    });
  });
});
