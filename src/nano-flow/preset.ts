import { NANO_FLOW_PRESET_ID } from "../contract.js";

export { NANO_FLOW_PRESET_ID };

interface PresetRow {
  readonly id: string;
  readonly name: string;
  readonly config?: unknown;
  readonly disabled?: boolean;
  readonly group?: boolean;
  readonly isolate?: Readonly<Record<string, boolean>>;
}

export interface PresetDefinitionLike {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly order: number;
  readonly plugins: readonly PresetRow[];
}

const dsh = (id: string, extra?: Partial<PresetRow>, pkg = id): PresetRow => ({
  id,
  name: `@deepseek-ai/dsh-${pkg}`,
  ...extra,
});

const group = (
  id: string,
  isolate: Record<string, boolean>,
  config: readonly PresetRow[],
): PresetRow => ({ id, name: "cordis:group", group: true, isolate, config });

export const nanoFlowEntryUrl = (moduleUrl: string): string =>
  new URL("./index.mjs", moduleUrl).href;

export const createNanoFlowPreset = (entryUrl: string): PresetDefinitionLike => {
  const isWin = process.platform === "win32";
  return {
    id: NANO_FLOW_PRESET_ID,
    name: "Nano Flow",
    description: "以 spec + note 为唯一权威状态的交付流程；工具经 PTC 模式（run_code）呈现。",
    order: 2,
    plugins: [
      dsh("persona", {
        config: {
          prefix: "本会话运行 Nano Flow：以 spec 与 note 为唯一权威状态，按固定提示词推进。",
        },
      }),
      dsh("agent-instructions", { config: { maxBytes: 65536 } }),
      dsh("time-context"),
      dsh("tool-executor-ptc"),
      dsh("tool-bash", { disabled: isWin }),
      dsh("tool-pwsh", { disabled: !isWin }),
      dsh("tool-fs", { config: { applyPatch: false } }),
      dsh("tool-fs-search", { config: { sampleOverCapGlobResults: false } }),
      dsh("tool-jobs"),
      dsh("skill-filesystem"),
      dsh("tool-skill"),
      dsh("tool-schedule"),
      // auto: false 关掉自动压缩；不挂 dsh-command-compact 不暴露 /compact，由轮转经 serviceFor 取用。
      group("compaction", { compaction: true }, [
        dsh("compaction-basic", { config: { auto: false } }),
      ]),
      { id: "nano-flow", name: entryUrl, config: { nanoFlowOnly: true } },
      group("delegation", { workflowEngine: true }, [
        dsh("tool-subagent-control"),
        dsh("tool-subagent", {
          config: {
            provider: "spawn",
            toolName: "subagent",
            modelSelection: true,
            modelDiscovery: true,
          },
        }),
        dsh(
          "tool-subagent-fork",
          { config: { provider: "fork", toolName: "subagent_fork" } },
          "tool-subagent",
        ),
      ]),
      dsh("tool-ask-user"),
      dsh("tool-web", { config: { fetch: true, searchTimeoutMs: 60000 } }),
      dsh("present", undefined, "tool-present"),
    ],
  };
};
