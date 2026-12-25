import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-session-projection";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { SessionPersistence } from "@deepseek-ai/dsh-session-persistence";
import type { ToolDefinition as HostTool } from "@deepseek-ai/dsh-tools";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import z, { type default as Schema } from "@deepseek-ai/schemastery";
import { attachCompactionPolicy } from "./compaction/policy.js";
import { createCompactionTool } from "./compaction/tool.js";
import { NANO_FLOW_PRESET_ID, TOOL_IDS } from "./contract.js";
import * as routes from "./host/routes.js";
import * as svc from "./host/services.js";
import * as store from "./host/store.js";
import * as tk from "./host/tools.js";
import { createModelTimeoutTool } from "./host/model-timeout.js";
import { applyNanoFlow } from "./nano-flow/plugin.js";
import { createNanoFlowPreset, nanoFlowEntryUrl } from "./nano-flow/preset.js";
import { createNnfBridge, type NnfBridge } from "./plan-panel/index.js";
import { DEFAULT_EXCLUDED_DIRS, type NestedSkillOptions } from "./nested-skill/provider.js";
import { describeError, isRecord } from "./shared/guards.js";
export { TOOL_IDS };
export const name = "toolkit";
export const inject = ["skills"];
type K = "stateFile" | "settingsFile" | "workspace" | "nnfPath";
export type Config = NestedSkillOptions & Partial<Record<K, string>> & { nanoFlowOnly?: boolean };
export const Config: Schema<Config> = z.object({
  watch: z.boolean().default(true),
  watchUsePolling: z.boolean().default(false),
  watchPollIntervalMs: z.number().default(100),
  watchStabilityThresholdMs: z.number().default(200),
  includeUserRoots: z.boolean().default(true),
  agentsHome: z.string(),
  excludedDirs: z.array(z.string()).default(DEFAULT_EXCLUDED_DIRS),
  extraRoots: z.array(z.string()).default([]),
  stateFile: z.string(),
  settingsFile: z.string(),
  workspace: z.string(),
  nnfPath: z.string(),
  nanoFlowOnly: z.boolean(),
});

type SessionLike = { readonly header?: Record<string, unknown> };
type NotesResult = {
  readonly snapshot: import("./contract.js").NotesSnapshot;
  readonly etag: string;
};
const weakEtag = (snapshot: unknown): string =>
  `W/"${createHash("sha1").update(JSON.stringify(snapshot)).digest("base64url")}"`;

const presetOf = (ctx: Context, session: SessionLike): string | undefined => {
  try {
    const projections = ctx.get("sessionProjections") as
      | { getProjections?: (s: unknown, keys: string[]) => { values?: Record<string, unknown> } }
      | undefined;
    const value = projections?.getProjections?.(session, ["agentPreset"])?.values?.["agentPreset"];
    if (typeof value === "string") return value;
  } catch {}
  return isRecord(session.header) && typeof session.header["agentPreset"] === "string"
    ? session.header["agentPreset"]
    : undefined;
};

const toHostTool = (def: {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(args: unknown): Promise<string> | string;
}): HostTool => ({
  name: def.name,
  description: def.description,
  parameters: def.parameters as HostTool["parameters"],
  output: {
    schema: { type: "string" },
    render: (_args: unknown, value: unknown): { type: "text"; text: string }[] => [
      { type: "text", text: String(value) },
    ],
  },
  execute: async (args: unknown): Promise<string> => def.execute(args),
});

const attachHost = (
  ctx: Context,
  cfg: Config,
  ctrl: tk.ToolkitController,
  settings: store.ToolkitSettingsStore,
  bridge: NnfBridge,
): void => {
  const { logger } = ctx;
  const notesOf = async (sid: string): Promise<NotesResult | null> => {
    const sessions = ctx.get("sessions") as
      | { get?: (id: SessionId) => SessionLike | undefined }
      | undefined;
    const session = sessions?.get?.(sid as SessionId);
    if (!session || presetOf(ctx, session) !== NANO_FLOW_PRESET_ID) return null;
    const wd = ctx.get("workingDirectory") as
      | { host?: (s: unknown) => unknown; get?: (s: unknown) => string | undefined }
      | undefined;
    if (!cfg.workspace && wd?.host?.(session)) return null;
    const headerCwd =
      isRecord(session.header) && typeof session.header["cwd"] === "string"
        ? session.header["cwd"]
        : undefined;
    const ws = cfg.workspace || wd?.get?.(session) || headerCwd;
    if (!ws) return null;
    const res = await bridge.readPlanNotes({ sessionId: sid, workspace: ws });
    if (!res.bound) return null;
    return { snapshot: res.snapshot, etag: res.etag ?? weakEtag(res.snapshot) };
  };
  const toolkitSettings = { get: settings.current, update: (p: unknown) => settings.update(p) };
  ctx.inject(["connection"], (c: Context) => {
    const conn = svc.serviceOf<routes.ToolkitRouteRegistry>(c, "connection");
    if (isRecord(conn) && svc.hasMethod(conn["fetch"], "register"))
      c.effect(
        () =>
          routes.registerToolkitRoutes({
            controller: ctrl,
            connection: conn,
            logger,
            settings: toolkitSettings,
            notes: { of: notesOf },
          }),
        "toolkit: routes",
      );
  });
};

const registerPreset = (ctx: Context, cfg: Config): void => {
  const { logger } = ctx;
  ctx.inject(["agentPresets"], (c: Context) => {
    const registration = c.agentPresets.register(
      createNanoFlowPreset(nanoFlowEntryUrl(import.meta.url), {
        ...(cfg.nnfPath && { nnfPath: cfg.nnfPath }),
        ...(cfg.workspace && { workspace: cfg.workspace }),
      }),
    );
    c.effect(
      () => async () => {
        const unregister = await registration.catch(() => undefined);
        await unregister?.();
      },
      "toolkit: nano-flow preset",
    );
    void registration.catch((e: unknown) =>
      logger.warn(`toolkit: nano-flow preset registration failed: ${describeError(e)}`),
    );
  });
};

const registerCompaction = (ctx: Context): void => {
  ctx.inject(["tools"], (c: Context) => {
    c.effect(() => {
      const controller = attachCompactionPolicy(c);
      const unregister = c.tools.register(toHostTool(createCompactionTool(controller)));
      return () => {
        unregister();
        controller.dispose();
      };
    }, "toolkit: compaction");
  });
};

// 2 路分流：nanoFlowOnly 进预设半，否则挂载宿主根插件。
export const apply = (ctx: Context, cfg: Config = {}): void => {
  if (cfg.nanoFlowOnly === true) return applyNanoFlow(ctx, cfg);
  const { logger } = ctx;
  const home = resolveDshHome();
  const io = (v: string | undefined, f: string) =>
    store.nodeTextFileIo(v || join(home, "toolkit", f));
  const settings = store.createToolkitSettingsStore(io(cfg.settingsFile, "settings.json"), logger);
  const stateStore = store.createToolkitStateStore(io(cfg.stateFile, "state.json"));
  const tools = [
    tk.createNestedSkillTool(cfg),
    tk.createOfficeSkillsTool(),
    createModelTimeoutTool({
      seconds: () => settings.current().modelIdleTimeoutSec,
      subscribe: settings.subscribe,
    }),
  ];
  const ctrl = tk.createToolkitController({ ctx, logger, store: stateStore, tools });
  const bridge = createNnfBridge({ ...(cfg.nnfPath && { nnfPath: cfg.nnfPath }) });
  const facade: svc.ToolkitPlanSessionFacade = {
    sessionLogPath: async (sessionId) => {
      const p = svc.serviceOf<SessionPersistence>(ctx, "sessionPersistence");
      if (!p || !svc.hasMethod<SessionPersistence>(p, "stat")) return undefined;
      const snap = await p.stat(sessionId as SessionId);
      return snap?.location?.path;
    },
  };
  const provide = () => {
    try {
      return ctx.provide(svc.PLAN_SESSION_SERVICE, facade);
    } catch (e) {
      return (
        logger.warn(`toolkit: providing ${svc.PLAN_SESSION_SERVICE} failed: ${describeError(e)}`),
        () => {}
      );
    }
  };
  ctx.effect(provide, "toolkit: plan session service");
  attachHost(ctx, cfg, ctrl, settings, bridge);
  registerPreset(ctx, cfg);
  registerCompaction(ctx);
  ctx.effect(() => ctrl.dispose, "toolkit: controller");
  void settings
    .load()
    .then(() => ctrl.initialize())
    .catch((e: unknown) => logger.warn(`toolkit: start failed: ${describeError(e)}`));
};
