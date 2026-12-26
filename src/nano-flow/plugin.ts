import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { AssembleContext } from "@deepseek-ai/dsh-system-prompt";
import type { ToolDefinition as HostTool, ToolRunContext } from "@deepseek-ai/dsh-tools";
import type { WorkingDirectoryService } from "@deepseek-ai/dsh-working-directory";

import { hasMethod, serviceOf } from "../host/services.js";
import { describeError } from "../shared/guards.js";
import { createCheckTool } from "./documents/check.js";
import { createDreamTool } from "./dream/tool.js";
import { createBindTool, createCreateTool } from "./planning/tools.js";
import {
  createToolRuntime,
  readPromptAsset,
  resolveAssetsRoot,
  setBounded,
  skillsDirAsset,
  type NanoFlowConfig,
  type ToolDefinition,
} from "./runtime.js";
import { createAssetSkillProvider } from "./skills.js";
import { dreamBlock, workspaceRoot } from "./workspace.js";

export const PROMPT_SECTION = "nano-flow:system";
export const USER_CONTEXT_NAME = "nano-flow:input";
export const USER_CONTEXT_ORDER = 1;

type PluginConfig = NanoFlowConfig & { readonly workspace?: string };
type SubagentCompaction = {
  compactIfNeeded(agent: Agent, trigger: "pressure", signal: AbortSignal): Promise<unknown>;
};
type PresetServices = {
  serviceFor(agent: { readonly ctx: Context }, name: "compaction"): unknown;
};

const MAX_DREAM_CACHE = 1024;

const makePromptText = (
  fixed: string,
  wd: WorkingDirectoryService,
  cfg: PluginConfig,
): ((c: AssembleContext) => string) => {
  const cache = new Map<string, { mtimeMs: number; size: number; text: string }>();
  return ({ session }: AssembleContext): string => {
    if (!cfg.workspace && session && wd.host(session)) return fixed;
    const cwd = cfg.workspace || (session && wd.get(session));
    if (!cwd) return fixed;
    let path: string | undefined;
    try {
      path = join(workspaceRoot(cwd), "AGENTS.md");
      const stat = lstatSync(path);
      if (!stat.isFile()) {
        cache.delete(path);
        return fixed;
      }
      const { mtimeMs, size } = stat;
      const hit = cache.get(path);
      if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.text;
      const dream = dreamBlock(readFileSync(path, "utf8"));
      const text = dream ? `${fixed}\n\n${dream}` : fixed;
      setBounded(cache, path, { mtimeMs, size, text }, MAX_DREAM_CACHE);
      return text;
    } catch {
      if (path) cache.delete(path);
      return fixed;
    }
  };
};

const toHostTool = (
  def: ToolDefinition,
  wd: WorkingDirectoryService,
  workspace?: string,
): HostTool => ({
  ...def,
  output: {
    schema: { type: "string" },
    render: (_args: unknown, value: unknown): { type: "text"; text: string }[] => [
      { type: "text", text: String(value) },
    ],
  },
  execute: async (args: unknown, { agent, signal }: ToolRunContext): Promise<string> => {
    if (!workspace && agent && wd.host(agent.session))
      throw new Error("Nano Flow 仅支持本地工作目录");
    const cwd = workspace || (agent && (await wd.ensure(agent, signal)));
    if (!cwd) throw new Error("无法确定当前会话工作目录");
    return def.execute(args, { cwd, ...(agent && { sessionId: agent.session.id }) });
  },
});

const mountNanoFlow = (ctx: Context, cfg: PluginConfig): void => {
  const assets = resolveAssetsRoot(import.meta.url);
  const fixed = readPromptAsset(assets, "system.md").trim();
  const userPrompt = readPromptAsset(assets, "user.md").trim();
  const runtime = createToolRuntime(ctx, cfg);
  ctx.systemPrompt.section({
    name: PROMPT_SECTION,
    order: 1,
    text: makePromptText(fixed, ctx.workingDirectory, cfg),
    interpolate: false,
  });
  ctx.systemPrompt.context({
    name: USER_CONTEXT_NAME,
    order: USER_CONTEXT_ORDER,
    text: ({ session }: AssembleContext): string => {
      const turn = session && ctx.agents.turnBoundaryOf(session).lastTurn;
      return turn ? `${userPrompt}\n\n<!-- nano-flow turn ${turn} -->` : userPrompt;
    },
    interpolate: false,
  });
  for (const create of [createCreateTool, createBindTool, createCheckTool, createDreamTool]) {
    ctx.tools.register(toHostTool(create(runtime), ctx.workingDirectory, cfg.workspace));
  }
  ctx.skills.registerProvider(() => createAssetSkillProvider(skillsDirAsset(assets)));
  ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
    if (signal.aborted) return next();
    const header = agent.session.header;
    if (header.origin !== "subagent" && (header.delegationDepth ?? 0) <= 0) return next();
    try {
      const presets = serviceOf<PresetServices>(ctx, "agentPresets");
      const compaction = hasMethod<PresetServices>(presets, "serviceFor")
        ? presets.serviceFor(agent, "compaction")
        : undefined;
      if (hasMethod<SubagentCompaction>(compaction, "compactIfNeeded")) {
        await compaction.compactIfNeeded(agent, "pressure", signal);
      }
    } catch (error) {
      ctx.logger.warn(
        `nano-flow: subagent step compaction failed: ${describeError(error)}; continuing the turn`,
      );
    }
    return next();
  });
};

export const applyNanoFlow = (ctx: Context, cfg: PluginConfig): void => {
  ctx.inject(["tools", "systemPrompt", "workingDirectory", "agents"], (c: Context) =>
    mountNanoFlow(c, cfg),
  );
};
