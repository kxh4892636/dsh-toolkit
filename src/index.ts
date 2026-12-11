import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import z, { type default as Schema } from "@deepseek-ai/schemastery";
import { NANO_FLOW_PRESET_ID, TOOL_IDS } from "./contract.js";
import * as routes from "./host/routes.js";
import * as svc from "./host/services.js";
import * as store from "./host/store.js";
import * as tk from "./host/tools.js";
import { attachPlanLog, type PersistenceLike } from "./nano-flow/planning/plan-log.js";
import * as ps from "./nano-flow/planning/state.js";
import { applyNanoFlow } from "./nano-flow/plugin.js";
import { nanoFlowEntryUrl } from "./nano-flow/preset.js";
import { attachRotation, type RotationSession } from "./nano-flow/rotate.js";
import { DEFAULT_EXCLUDED_DIRS, type NestedSkillOptions } from "./nested-skill/provider.js";
import { describeError, isRecord } from "./shared/guards.js";
export { TOOL_IDS };
export const name = "toolkit";
export const inject = ["skills"];
type K = "stateFile" | "nanoFlowFile" | "bindingsFile" | "workspace" | "domainRoot";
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
  bindingsFile: z.string(),
  workspace: z.string(),
  domainRoot: z.string(),
  nanoFlowOnly: z.boolean(),
});
type Sess = svc.HostSessionStore;
type Persist = svc.HostSessionPersistence;
type Prov = { provide?: (k: string, v: unknown) => unknown };
// 收集宿主存活会话 id（持久化 + 内存活跃）；无法列举或空列表返回 undefined 以免误清表。
const aliveIds = async (ctx: Context, bf: string): Promise<ReadonlySet<string> | undefined> => {
  const p = svc.serviceOf<Persist>(ctx, "sessionPersistence");
  if (!svc.hasMethod<Persist>(p, "list")) return undefined;
  let stage = "listing sessions";
  try {
    const alive = new Set((await p.list()).map((s) => s.header.id));
    const ss = svc.serviceOf<Sess>(ctx, "sessions");
    stage = "checking live sessions";
    if (svc.hasMethod<Sess>(ss, "get"))
      for (const id of Object.keys(await ps.readBindings(bf)))
        if (!alive.has(id) && ss.get(id)) alive.add(id);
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
): void => {
  const { logger } = ctx;
  const settings = () => nf.current();
  const notesOf = async (sid: string): Promise<routes.NotesResult | null> => {
    const s = svc.serviceOf<Sess>(ctx, "sessions");
    const ws =
      cfg.workspace || (svc.hasMethod<Sess>(s, "get") ? s.get(sid)?.header?.cwd : undefined);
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
            notes: { of: notesOf },
          }),
        "toolkit: routes",
      );
  });
  ctx.inject(["sessionController"], (c: Context) => {
    const sessionOf = (id: string) =>
      svc.serviceOf<Sess>(c, "sessions")?.get(id) as unknown as RotationSession | undefined;
    c.effect(
      () =>
        attachRotation({
          services: c,
          logger,
          presetId: NANO_FLOW_PRESET_ID,
          settings,
          subscribe: sub(c),
          sessionOf,
        }),
      "toolkit: nano-flow rotation",
    );
  });
  ctx.inject(["sessionPersistence"], (c: Context) => {
    const p = svc.serviceOf<PersistenceLike>(c, "sessionPersistence");
    const getSessionHeader = (sid: string): Record<string, unknown> | undefined => {
      const s = svc.serviceOf<Sess>(c, "sessions");
      const h = svc.hasMethod<Sess>(s, "get") ? s.get(sid)?.header : undefined;
      return isRecord(h) ? h : undefined;
    };
    const stop = attachPlanLog({
      bindingsFile: bf,
      subscribe: sub(c),
      logger,
      getSessionHeader,
      ...(svc.hasMethod<PersistenceLike>(p, "open") ? { getPersistence: () => p } : {}),
    });
    c.effect(() => () => void stop(), "toolkit: plan log");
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
  const stateStore = store.createToolkitStateStore(io(cfg.stateFile, "state.json"));
  const tools = [
    tk.createNestedSkillTool(cfg),
    tk.createOfficeSkillsTool(),
    tk.createNanoFlowTool({ entryUrl: nanoFlowEntryUrl(import.meta.url) }),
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
      const d = (ctx as unknown as Prov).provide?.(svc.NANO_FLOW_SERVICE, facade);
      return typeof d === "function" ? () => void (d as () => unknown)() : () => {};
    } catch (e) {
      return (
        logger.warn(`toolkit: providing ${svc.NANO_FLOW_SERVICE} failed: ${describeError(e)}`),
        () => {}
      );
    }
  };
  ctx.effect(provide, "toolkit: nano-flow service");
  attachHost(ctx, cfg, bf, ctrl, nf);
  ctx.effect(() => () => void ctrl.dispose(), "toolkit: controller");
  void nf
    .load()
    .then(() => ctrl.initialize())
    .catch((e: unknown) => logger.warn(`toolkit: start failed: ${describeError(e)}`));
};
