import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import type { SlotRegistry } from "@deepseek-ai/dsh-client-ui-renderer/client";
import React, { type ReactElement } from "react";
import { PANEL_ID, PANEL_LABEL } from "../contract.js";
import { NotesDock } from "./notes-dock.js";
import { SchedulingToggle } from "./scheduling-toggle.js";
import { ToolkitPanel } from "./toolkit-panel.js";

export interface ClientContext {
  readonly slots: Pick<SlotRegistry, "inject" | "register">;
}
export interface PanelIconProps {
  readonly size?: number;
  readonly active?: boolean;
}
export const inject = ["slots"];
const SVG = {
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;
export const ToolkitPanelIcon: React.FC<PanelIconProps> = (props: PanelIconProps): ReactElement => {
  const { size = 16 } = props;
  return (
    <svg width={size} height={size} {...SVG} aria-hidden="true">
      <rect x={2.5} y={5.5} width={11} height={8} rx={1.5} />
      <path d="M6 5.5V4.25a.75.75 0 0 1 .75-.75h2.5a.75.75 0 0 1 .75.75V5.5M2.5 8.5h11" />
    </svg>
  );
};

export const apply = ({ slots }: ClientContext): void => {
  slots.inject("sidebar.panellist", () =>
    slots.register(
      { name: "sidebar.panellist", id: PANEL_ID, order: 30, label: PANEL_LABEL },
      ToolkitPanelIcon,
    ),
  );
  slots.inject("main", () => slots.register({ name: "main", key: PANEL_ID }, ToolkitPanel));
  slots.inject("conversation.input.dock", () =>
    slots.register({ name: "conversation.input.dock", id: "nano-flow-notes", order: 5 }, NotesDock),
  );
  slots.inject("conversation.input.right", () =>
    slots.register(
      { name: "conversation.input.right", id: "nano-flow-scheduling", order: 10 },
      SchedulingToggle,
    ),
  );
};
