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
export const TOOLKIT_NANO_FLOW_PATH = "/api/toolkit/nano-flow";
export const TOOLKIT_NANO_FLOW_SCHEDULING_PATH = "/api/toolkit/nano-flow/scheduling";
export const TOOLKIT_NANO_FLOW_NOTES_PATH = "/api/toolkit/nano-flow/notes";
export const NANO_FLOW_PRESET_ID = "nano-flow";
export const NANO_FLOW_NOTES_REFRESH_MS = 5_000;
export const PANEL_ID = "toolkit";
export const PANEL_LABEL = "toolkit";
export const TOOL_IDS = {
  nestedSkill: "nested-skill",
  officeSkills: "office-skills",
  nanoFlow: "nano-flow",
  modelTimeout: "model-timeout",
} as const;
export const SUBAGENT_RETAIN_RATIO = 0.13;
export const MAX_MODEL_IDLE_TIMEOUT_SEC = Math.floor(2_147_483_647 / 1000);
export const DEFAULT_NANO_FLOW_SETTINGS = {
  specMaxBytes: 34 * 1024,
  noteMaxBytes: 13 * 1024,
  noteDescriptionMaxChars: 144,
  planMaxNotes: 89,
  contextMaxBytes: 89 * 1024,
  questionMaxBytes: 13 * 1024,
  adrMaxBytes: 8 * 1024,
  workflowMaxBytes: 34 * 1024,
  guideMaxBytes: 21 * 1024,
  rotateAt: 0.55,
  subagentThresholdRatio: 0.4,
  modelIdleTimeoutSec: 60,
};
export type NanoFlowSettings = Readonly<typeof DEFAULT_NANO_FLOW_SETTINGS>;
export const NANO_FLOW_SETTING_KEYS = Object.keys(
  DEFAULT_NANO_FLOW_SETTINGS,
) as (keyof NanoFlowSettings)[];
export type NanoFlowSettingsResponse = { readonly settings: NanoFlowSettings };
export type NanoFlowSettingsRequest = { readonly patch: Partial<NanoFlowSettings> };
export type NanoFlowSchedulingResponse = { readonly schedulingMode: boolean };
export type NanoFlowSchedulingRequest = {
  readonly sessionId: string;
  readonly schedulingMode: boolean;
};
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
export type NanoFlowNotesResponse = { readonly snapshot: NotesSnapshot | null };
