import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";

import { serviceOf } from "../host/services.js";
import { describeError, isRecord } from "../shared/guards.js";
import { createCheckTool } from "./documents/check.js";
import { createDreamTool } from "./dream/tool.js";
import { createBindTool, createCreateTool } from "./planning/tools.js";
import {
  createToolRuntime,
  NANO_FLOW_DOMAIN_ROOT,
  readPromptAsset,
  resolveAssetsRoot,
  resolveDomainsDir,
  setBounded,
  skillsDirAsset,
  type NanoFlowConfig,
  type ToolDefinition,
} from "./runtime.js";
import { createAssetSkillProvider } from "./skills.js";

export const PROMPT_SECTION = "nano-flow:system";
export const USER_CONTEXT_NAME = "nano-flow:input";
export const USER_CONTEXT_ORDER = 1;

type PromptEntry = {
  name: string;
  order: number;
  text: (c: { agent?: unknown }) => string;
  interpolate: false;
};
type WorkingDir = { ensure(agent: unknown, signal?: AbortSignal): Promise<string> };
type PluginConfig = NanoFlowConfig & { readonly workspace?: string };

const sessionOf = (agent: unknown): Record<string, unknown> | undefined =>
  isRecord(agent) && isRecord(agent["session"]) ? agent["session"] : undefined;
const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const sessionCwdOf = (agent: unknown): string | undefined => {
  const s = sessionOf(agent);
  return s && isRecord(s["header"]) ? nonEmpty(s["header"]["cwd"]) : undefined;
};

const MAX_GUIDE_CACHE = 1024;

const makePromptText = (
  fixed: string,
  domainRoot: string,
  ws?: string,
): ((c: { agent?: unknown }) => string) => {
  const cache = new Map<string, { mtimeMs: number; size: number; text: string }>();
  return ({ agent }): string => {
    const guidePath = join(resolveDomainsDir(ws || sessionCwdOf(agent), domainRoot), "GUIDE.md");
    try {
      const { mtimeMs, size } = statSync(guidePath);
      const hit = cache.get(guidePath);
      if (hit && hit.mtimeMs === mtimeMs && hit.size === size) return hit.text;
      const guide = readFileSync(guidePath, "utf8").trim();
      const text = guide ? `${fixed}\n\n${guide}` : fixed;
      setBounded(cache, guidePath, { mtimeMs, size, text }, MAX_GUIDE_CACHE);
      return text;
    } catch {
      cache.delete(guidePath);
      return fixed;
    }
  };
};

const toHostTool = (
  def: ToolDefinition,
  wd: WorkingDir | undefined,
  ws: string | undefined,
  warn: (m: string) => void,
) => ({
  name: def.name,
  description: def.description,
  parameters: def.parameters,
  output: {
    schema: { type: "string" },
    render: (_a: unknown, v: unknown) => [{ type: "text", text: String(v) }],
  },
  execute: async (
    args: unknown,
    exec: { signal: AbortSignal; agent?: unknown },
  ): Promise<string> => {
    let cwd = ws || undefined;
    if (!cwd && exec.agent !== undefined && wd) {
      try {
        cwd = (await wd.ensure(exec.agent, exec.signal)) || undefined;
      } catch (err) {
        warn(`nano-flow: 读取会话工作目录失败，回落到进程目录: ${describeError(err)}`);
      }
    }
    cwd ??= sessionCwdOf(exec.agent);
    const sessionId = nonEmpty(sessionOf(exec.agent)?.["id"]);
    return def.execute(args, { ...(cwd && { cwd }), ...(sessionId && { sessionId }) });
  },
});

const mountNanoFlow = (target: Context, host: Context, cfg: PluginConfig): void => {
  const tools = serviceOf<{ register(def: unknown): () => void }>(target, "tools");
  const sp = serviceOf<{
    section(e: PromptEntry): () => void;
    context?(e: PromptEntry): () => void;
  }>(target, "systemPrompt");
  if (!tools || !sp) return;
  const wd = serviceOf<WorkingDir>(target, "workingDirectory");
  const assets = resolveAssetsRoot(import.meta.url);
  const fixed = readPromptAsset(assets, "system.md").trim();
  const userPrompt = readPromptAsset(assets, "user.md").trim();
  const runtime = createToolRuntime(
    { get: (k: string): unknown => target.get(k as never), logger: target.logger },
    cfg,
  );
  const turns = new WeakMap<object, number>();
  const promptText = makePromptText(fixed, cfg.domainRoot ?? NANO_FLOW_DOMAIN_ROOT, cfg.workspace);
  const userText = ({ agent }: { agent?: unknown }): string => {
    const t = isRecord(agent) ? turns.get(agent) : undefined;
    return t === undefined ? userPrompt : `${userPrompt}\n\n<!-- nano-flow turn ${t} -->`;
  };
  const onPreStep = async (raw: unknown, next: unknown): Promise<unknown> => {
    const res = typeof next === "function" ? await (next as () => Promise<unknown>)() : undefined;
    if (
      isRecord(raw) &&
      raw["step"] === 1 &&
      typeof raw["turn"] === "number" &&
      isRecord(raw["agent"])
    ) {
      turns.set(raw["agent"], raw["turn"]);
    }
    return res;
  };
  const warn = (m: string): void => target.logger.warn(m);
  const defs = [createCreateTool, createBindTool, createCheckTool, createDreamTool].map((f) =>
    f(runtime),
  );
  const emitter = target as unknown as {
    on(e: string, h: (a: unknown, b: unknown) => unknown): () => void;
  };
  const disposers: Array<() => void> = [
    sp.section({ name: PROMPT_SECTION, order: 1, text: promptText, interpolate: false }),
    ...defs.map((d) => tools.register(toHostTool(d, wd, cfg.workspace, warn))),
    host.skills.registerProvider(() => createAssetSkillProvider(skillsDirAsset(assets))),
    emitter.on("agent/pre-step", onPreStep),
  ];
  if (sp.context)
    disposers.push(
      sp.context({
        name: USER_CONTEXT_NAME,
        order: USER_CONTEXT_ORDER,
        text: userText,
        interpolate: false,
      }),
    );
  host.effect(() => () => disposers.forEach((d) => d()), "nano-flow runtime");
};

export const applyNanoFlow = (ctx: Context, cfg: PluginConfig): void => {
  ctx.inject(["tools", "systemPrompt"], (c: Context) => mountNanoFlow(c, ctx, cfg));
};
