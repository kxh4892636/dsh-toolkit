// 宿主半与客户端半共享契约（客户端打包直接内联，禁引宿主依赖）。
export type ToolkitToolInfo = {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly status: "disabled" | "starting" | "active" | "failed";
  readonly error?: string;
};
export type ToolkitStateResponse = { readonly tools: readonly ToolkitToolInfo[] };
export type ToolkitStateRequest = { readonly id: string; readonly enabled: boolean };
export type ToolkitErrorBody = { readonly error: string; readonly message: string };
export const TOOLKIT_STATE_PATH = "/api/toolkit/state";
export const TOOLKIT_SETTINGS_PATH = "/api/toolkit/settings";
export const TOOLKIT_PLAN_NOTES_PATH = "/api/toolkit/plan-notes";
export const PLAN_NOTES_REFRESH_MS = 5_000;
export const NANO_FLOW_PRESET_ID = "nano-flow";
export const PANEL_ID = "toolkit";
export const PANEL_LABEL = "toolkit";
export const TOOL_IDS = {
  nestedSkill: "nested-skill",
  officeSkills: "office-skills",
  modelTimeout: "model-timeout",
} as const;
export const MAX_MODEL_IDLE_TIMEOUT_SEC = Math.floor(2_147_483_647 / 1000);
export const DEFAULT_TOOLKIT_SETTINGS = { modelIdleTimeoutSec: 60 };
export type ToolkitSettings = Readonly<typeof DEFAULT_TOOLKIT_SETTINGS>;
export const TOOLKIT_SETTING_KEYS = Object.keys(
  DEFAULT_TOOLKIT_SETTINGS,
) as (keyof ToolkitSettings)[];
export type ToolkitSettingsResponse = { readonly settings: ToolkitSettings };
export type ToolkitSettingsRequest = { readonly patch: Partial<ToolkitSettings> };
export const PANEL_STATUSES = ["pending", "in_progress", "blocked"] as const;
export type PanelNoteStatus = (typeof PANEL_STATUSES)[number];
export type PanelNote = {
  readonly name: string;
  readonly status: PanelNoteStatus;
  readonly description: string;
  readonly reason?: string;
  readonly nextStep?: string;
};
export type NotesSnapshot = {
  readonly planName: string;
  readonly planTitle?: string;
  readonly planPath: string;
  readonly notes: readonly PanelNote[];
};
export type PlanNotesResponse = { readonly snapshot: NotesSnapshot | null };
