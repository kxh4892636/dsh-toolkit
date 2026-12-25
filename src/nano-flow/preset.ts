import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PresetDefinition } from "@deepseek-ai/dsh-agent-preset-registry";

import { NANO_FLOW_PRESET_ID } from "../contract.js";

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

// PTC 的 customSkillDirs 用宿主 baseUrl 解析随包技能；这里从宿主入口目录解析同一路径。
export const resolveAgentPresetSkillsDir = (): string | undefined => {
  const bases: string[] = [];
  for (const value of [process.argv[1], import.meta.url]) {
    if (!value) continue;
    const path = value.startsWith("file:") ? fileURLToPath(value) : value;
    try {
      bases.push(realpathSync(path));
    } catch {
      bases.push(path);
    }
  }
  for (const base of bases) {
    try {
      const pkg = createRequire(base).resolve("@deepseek-ai/dsh-agent-preset/package.json");
      const dir = join(dirname(pkg), "skills");
      if (existsSync(dir)) return dir;
    } catch {
      // 继续尝试下一个解析基址。
    }
  }
  return undefined;
};

export type NanoFlowPresetOptions = {
  readonly nnfPath?: string;
  readonly workspace?: string;
  readonly agentPresetSkillsDir?: string;
};

export const createNanoFlowPreset = (
  entryUrl: string,
  options: NanoFlowPresetOptions = {},
): PresetDefinition => {
  const isWin = process.platform === "win32";
  const skillsDir = options.agentPresetSkillsDir ?? resolveAgentPresetSkillsDir();
  const entryConfig = {
    nanoFlowOnly: true,
    ...(options.nnfPath && { nnfPath: options.nnfPath }),
    ...(options.workspace && { workspace: options.workspace }),
  };
  return {
    id: NANO_FLOW_PRESET_ID,
    name: "Nano Flow",
    description: "在 PTC 预设基础上去掉部分工具，并额外提供 Plan 绑定与 NOTE 面板。",
    order: 2,
    plugins: [
      dsh("persona", {
        config: { prefix: "You are a coding agent powered by the {{model}} model." },
      }),
      dsh("agent-instructions", { config: { maxBytes: 65536 } }),
      dsh("time-context"),
      dsh("tool-bash", { disabled: isWin }),
      dsh("tool-pwsh", { disabled: !isWin }),
      dsh("tool-fs"),
      dsh("tool-fs-search", { config: { sampleOverCapGlobResults: false } }),
      dsh("tool-jobs"),
      dsh("tool-schedule"),
      dsh("skill-filesystem", {
        ...(skillsDir && { config: { customSkillDirs: [skillsDir] } }),
      }),
      dsh("tool-skill"),
      dsh("command-goal"),
      dsh("tool-goal"),
      group("compaction", { compaction: true, toolResultPruner: true }, [
        dsh("compaction-basic", { config: { auto: true } }),
        dsh("command-compact"),
        dsh(
          "tool-result-pruner",
          { config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
          "compaction-tool-result-pruner",
        ),
      ]),
      group("delegation", { workflowEngine: true }, [
        dsh("tool-subagent-control", { config: { interrupt: false } }),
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
      dsh("tool-web", { config: { fetch: true, searchTimeoutMs: 60000 } }),
      { id: "nano-flow", name: entryUrl, config: entryConfig },
      dsh("tool-registry-ptc"),
      dsh("present", undefined, "tool-present"),
    ],
  };
};
