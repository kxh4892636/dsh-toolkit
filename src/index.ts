import type {} from "@deepseek-ai/dsh-session-projection";
import type {} from "@deepseek-ai/dsh-system-prompt";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { SessionPersistence } from "@deepseek-ai/dsh-session-persistence";
import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import z, { type default as Schema } from "@deepseek-ai/schemastery";
import { NANO_FLOW_PRESET_ID, TOOL_IDS } from "./contract.js";
import * as routes from "./host/routes.js";
import * as svc from "./host/services.js";
import * as store from "./host/store.js";
import * as tk from "./host/tools.js";
import { createModelTimeoutTool } from "./host/model-timeout.js";
import { attachPlanLog, type PersistenceLike } from "./nano-flow/planning/plan-log.js";
import * as ps from "./nano-flow/planning/state.js";
import { applyNanoFlow } from "./nano-flow/plugin.js";
import { nanoFlowEntryUrl } from "./nano-flow/preset.js";
import { attachRotation, type RotationSession } from "./nano-flow/rotate.js";
import { attachSchedulingPrompt } from "./nano-flow/scheduling-prompt.js";
import { DEFAULT_EXCLUDED_DIRS, type NestedSkillOptions } from "./nested-skill/provider.js";
import { describeError, isRecord } from "./shared/guards.js";
export { TOOL_IDS };
export const name = "toolkit";
export const inject = ["skills"];
type K =
  | "stateFile"
  | "nanoFlowFile"
  | "schedulingFile"
  | "bindingsFile"
  | "workspace"
  | "domainRoot";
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
  nanoFlowFile: z.string(),
  schedulingFile: z.string(),
  bindingsFile: z.string(),
  workspace: z.string(),
  domainRoot: z.string(),
  nanoFlowOnly: z.boolean(),
});
// 收集宿主存活会话 id（持久化 + 内存活跃）；无法列举或空列表返回 undefined 以免误清表。
const aliveIds = async (ctx: Context, bf: string): Promise<ReadonlySet<string> | undefined> => {
  const p: SessionPersistence | undefined = ctx.get("sessionPersistence");
  if (!p) return undefined;
  let stage = "listing sessions";
  try {
    const alive = new Set<string>((await p.list()).map((s) => s.header.id));
    const ss = ctx.get("sessions");
    stage = "checking live sessions";
    if (ss)
      for (const id of Object.keys(await ps.readBindings(bf)))
        if (!alive.has(id) && ss.get(id as SessionId)) alive.add(id);
    return alive.size > 0 ? alive : undefined;
  } catch (e) {
    ctx.logger.warn(`toolkit: ${stage} for binding cleanup failed: ${describeError(e)}`);
    return undefined;
  }
};
const sub = (c: Context) => (l: (s: never, e: never) => void) =>
  c.on("session/event", l as never, { global: true }) as () => void;
const attachHost = (
  ctx: Context,
  cfg: Config,
  bf: string,
  ctrl: tk.ToolkitController,
  nf: store.NanoFlowSettingsStore,
  scheduling: store.SessionSchedulingStore,
): void => {
  const { logger } = ctx;
  const settings = () => nf.current();
  const notesOf = async (sid: string): Promise<routes.NotesResult | null> => {
    const session = ctx.get("sessions")?.get(sid as SessionId);
    const wd = ctx.get("workingDirectory");
    if (!cfg.workspace && session && wd?.host(session)) return null;
    const ws = cfg.workspace || (session && (wd?.get(session) ?? session.header.cwd));
    const b = ws ? (await ps.readBindings(bf))[sid] : undefined;
    if (!ws || !b) return null;
    try {
      return await ps.readNotesSnapshot(ps.resolvePlanDirectory(b, ws), ws);
    } catch (e) {
      return (logger.warn(`toolkit: notes snapshot failed: ${describeError(e)}`), null);
    }
  };
  const nanoFlow = { get: settings, update: (p: unknown) => nf.update(p) };
  ctx.inject(["connection"], (c: Context) => {
    const conn = svc.serviceOf<routes.ToolkitRouteRegistry>(c, "connection");
    if (isRecord(conn) && svc.hasMethod(conn["fetch"], "register"))
      c.effect(
        () =>
          routes.registerToolkitRoutes({
            controller: ctrl,
            connection: conn,
            logger,
            nanoFlow,
            scheduling: { get: scheduling.enabled, update: scheduling.set },
            notes: { of: notesOf },
          }),
        "toolkit: routes",
      );
  });
};
const attachSessionTools = (
  ctx: Context,
  bf: string,
  settings: store.NanoFlowSettingsStore["current"],
  onSettingsChange: store.NanoFlowSettingsStore["subscribe"],
): void => {
  const { logger } = ctx;
  ctx.inject(
    ["sessionController", "sessions", "tokenMeter", "sessionProjections"],
    (c: Context) => {
      const sessionOf = (id: string) =>
        c.get("sessions")?.get(id as SessionId) as unknown as RotationSession | undefined;
      c.effect(
        () =>
          attachRotation({
            services: c,
            logger,
            presetId: NANO_FLOW_PRESET_ID,
            settings,
            subscribe: sub(c),
            onSettingsChange,
            sessionOf,
          }),
        "toolkit: nano-flow rotation",
      );
    },
  );
  ctx.inject(["sessionPersistence"], (c: Context) => {
    const p = svc.serviceOf<PersistenceLike>(c, "sessionPersistence");
    const getSessionHeader = (sid: string): Record<string, unknown> | undefined => {
      const h = c.get("sessions")?.get(sid as SessionId)?.header;
      return isRecord(h) ? h : undefined;
    };
    const stop = attachPlanLog({
      bindingsFile: bf,
      subscribe: sub(c),
      logger,
      getSessionHeader,
      getPreset: (id: string): string | undefined => {
        try {
          const session = c.get("sessions")?.get(id as SessionId);
          if (!session) return undefined;
          const value = c.get("sessionProjections")?.getProjections(session, ["agentPreset"])
            .values.agentPreset;
          return typeof value === "string" ? value : undefined;
        } catch (e) {
          logger.warn(`toolkit: reading preset projection failed: ${describeError(e)}`);
          return undefined;
        }
      },
      ...(svc.hasMethod<PersistenceLike>(p, "open") ? { getPersistence: () => p } : {}),
    });
    c.effect(() => () => stop(), "toolkit: plan log");
  });
};
// 2 路分流：nanoFlowOnly 进预设半，否则挂载宿主根插件。
export const apply = (ctx: Context, cfg: Config = {}): void => {
  if (cfg.nanoFlowOnly === true) return applyNanoFlow(ctx, cfg);
  const { logger } = ctx;
  const home = resolveDshHome();
  const io = (v: string | undefined, f: string) =>
    store.nodeTextFileIo(v || join(home, "toolkit", f));
  const bf = cfg.bindingsFile || ps.defaultBindingsFile(home);
  const nf = store.createNanoFlowSettingsStore(io(cfg.nanoFlowFile, "nano-flow.json"), logger);
  const scheduling = store.createSessionSchedulingStore(
    io(cfg.schedulingFile, "nano-flow-scheduling.json"),
    logger,
  );
  attachSchedulingPrompt(ctx, (sessionId) => scheduling.enabled(sessionId));
  const stateStore = store.createToolkitStateStore(io(cfg.stateFile, "state.json"));
  const tools = [
    tk.createNestedSkillTool(cfg),
    tk.createOfficeSkillsTool(),
    tk.createNanoFlowTool({
      entryUrl: nanoFlowEntryUrl(import.meta.url),
      subagentThresholdRatio: () => nf.current().subagentThresholdRatio,
      attach: (c) => attachSessionTools(c, bf, () => nf.current(), nf.subscribe),
    }),
    createModelTimeoutTool({
      seconds: () => nf.current().modelIdleTimeoutSec,
      subscribe: nf.subscribe,
    }),
  ];
  const ctrl = tk.createToolkitController({ ctx, logger, store: stateStore, tools });
  const bindQ = store.createSerialQueue();
  const facade: svc.ToolkitNanoFlowFacade = {
    settings: () => nf.current(),
    rebindSession: (s, d, w) =>
      bindQ(async () => void (await ps.replaceBinding(bf, s, d, w, await aliveIds(ctx, bf)))),
  };
  const provide = () => {
    try {
      return ctx.provide(svc.NANO_FLOW_SERVICE, facade);
    } catch (e) {
      return (
        logger.warn(`toolkit: providing ${svc.NANO_FLOW_SERVICE} failed: ${describeError(e)}`),
        () => {}
      );
    }
  };
  ctx.effect(provide, "toolkit: nano-flow service");
  attachHost(ctx, cfg, bf, ctrl, nf, scheduling);
  ctx.effect(() => ctrl.dispose, "toolkit: controller");
  void Promise.all([nf.load(), scheduling.load()])
    .then(() => ctrl.initialize())
    .catch((e: unknown) => logger.warn(`toolkit: start failed: ${describeError(e)}`));
};
