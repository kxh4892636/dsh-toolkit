import type { PresetDefinition } from "@deepseek-ai/dsh-agent-preset-registry";

import { DEFAULT_NANO_FLOW_SETTINGS, NANO_FLOW_PRESET_ID } from "../contract.js";

export { NANO_FLOW_PRESET_ID };

type PresetRow = PresetDefinition["plugins"][number];

const dsh = (id: string, extra?: Partial<PresetRow>, pkg = id): PresetRow => ({
  id,
  name: `@deepseek-ai/dsh-${pkg}`,
  ...extra,
});

const group = (
  id: string,
  isolate: NonNullable<PresetRow["isolate"]>,
  config: readonly PresetRow[],
): PresetRow => ({ id, name: "cordis:group", group: true, isolate, config });

export const nanoFlowEntryUrl = (moduleUrl: string): string =>
  new URL("./index.mjs", moduleUrl).href;

export const createNanoFlowPreset = (
  entryUrl: string,
  thresholdRatio: number = DEFAULT_NANO_FLOW_SETTINGS.subagentThresholdRatio,
): PresetDefinition => {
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
      dsh("progress-updates"),
      dsh("agent-instructions", { config: { maxBytes: 65536 } }),
      dsh("time-context"),
      dsh("tool-registry-ptc"),
      dsh("tool-bash", { disabled: isWin }),
      dsh("tool-pwsh", { disabled: !isWin }),
      dsh("tool-fs"),
      dsh("tool-fs-search", { config: { sampleOverCapGlobResults: false } }),
      dsh("tool-jobs"),
      dsh("skill-filesystem"),
      dsh("tool-skill"),
      dsh("tool-schedule"),
      dsh("command-goal"),
      dsh("tool-goal"),
      // 原生自动压缩与 /compact 均交给 DSH 自带实现；阈值取 Nano Flow 运行时设置。
      group("compaction", { compaction: true, toolResultPruner: true }, [
        dsh("compaction-basic", { config: { thresholdRatio } }),
        dsh("command-compact"),
        dsh(
          "tool-result-pruner",
          { config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
          "compaction-tool-result-pruner",
        ),
      ]),
      { id: "nano-flow", name: entryUrl, config: { nanoFlowOnly: true } },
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
      // 禁用 DSH 自带 ask_user_question：需要用户裁决时用正文编号列表提问。
      dsh("tool-ask-user", { disabled: true }),
      dsh("tool-web", { config: { fetch: true, searchTimeoutMs: 60000 } }),
      dsh("present", undefined, "tool-present"),
    ],
  };
};
