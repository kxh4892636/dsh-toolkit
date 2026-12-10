import React, { type ReactElement } from "react";
import { PANEL_ID, PANEL_LABEL } from "../contract.js";
import { NotesDock } from "./notes-dock.js";
import { ToolkitPanel } from "./toolkit-panel.js";
export type ClientSlotOptions = {
  readonly name: string;
  readonly id?: string;
  readonly key?: string;
  readonly order?: number;
  readonly label?: string | (() => string);
};
export type ClientContext = {
  readonly slots: {
    inject(key: string, contribute: () => (() => void) | void): (() => void) | void;
    register(options: ClientSlotOptions, component: (props: never) => unknown): () => void;
  };
};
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
const SLOTS: [ClientSlotOptions, (props: never) => unknown][] = [
  [{ name: "sidebar.panellist", id: PANEL_ID, order: 30, label: PANEL_LABEL }, ToolkitPanelIcon],
  [{ name: "main", key: PANEL_ID }, ToolkitPanel],
  [{ name: "conversation.input.dock", id: "nano-flow-notes", order: 5 }, NotesDock],
];
export const apply = (ctx: ClientContext): void =>
  SLOTS.forEach(([o, c]) => ctx.slots.inject(o.name, () => ctx.slots.register(o, c)));
