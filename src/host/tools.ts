import type { Context } from "@deepseek-ai/cordis";
import type * as DshSkill from "@deepseek-ai/dsh-skill";
import type { AgentPresetRegistry } from "@deepseek-ai/dsh-agent-preset-registry";
import { NANO_FLOW_PRESET_ID, TOOL_IDS, type ToolkitToolInfo } from "../contract.js";
import { createNanoFlowPreset } from "../nano-flow/preset.js";
import * as Nested from "../nested-skill/provider.js";
import { describeError, isRecord } from "../shared/guards.js";
import { hasMethod, serviceOf } from "./services.js";
import { createSerialQueue, type ToolkitStateStore } from "./store.js";
export const DSH_OFFICE_PROVIDER = "dsh-office";
const KEYS = ["list", "snapshot", "get"] as const;
type Opts = DshSkill.SkillViewOptions;
type Infos = readonly ToolkitToolInfo[];
type Svc = Pick<Context["skills"], (typeof KEYS)[number]>;
export const isDshOfficeSkill = (s: DshSkill.SkillSummary): boolean =>
  s.provider === DSH_OFFICE_PROVIDER;
// list 复用 maskedSnapshot 消除双重过滤；get 先查 snapshot 前置拦截零读盘。
export const installSkillMask = (
  ctx: Context,
  blk: (s: DshSkill.SkillSummary) => boolean,
): (() => void) => {
  const svc = serviceOf<Svc>(ctx, "skills");
  if (!svc || !KEYS.every((k) => hasMethod<Svc>(svc, k)))
    throw new Error("skills service has no list/snapshot/get");
  const saved = KEYS.map((k) => [k, Object.getOwnPropertyDescriptor(svc, k)] as const);
  const [snap0, get0] = [svc.snapshot.bind(svc), svc.get.bind(svc)];
  const snapshot = (o?: Opts) =>
    snap0(o).then((s) => ({ ...s, skills: s.skills.filter((x) => !blk(x)) }));
  const get = async (n: string, o?: Opts) =>
    (await snap0(o).then(
      (s) => s.skills.some((x) => x.name === n && blk(x)),
      () => false,
    ))
      ? undefined
      : get0(n, o).then((s) => (s && !blk(s) ? s : undefined));
  const masked: Record<(typeof KEYS)[number], unknown> = {
    snapshot,
    list: (o?: Opts) => snapshot(o).then((s) => s.skills),
    get,
  };
  Object.assign(svc, masked);
  return () => {
    for (const [key, descriptor] of saved) {
      // Cordis 在读取方法时生成代理，比较底层属性以免覆盖后装的插件。
      if (Object.getOwnPropertyDescriptor(svc, key)?.value !== masked[key]) continue;
      if (descriptor) Object.defineProperty(svc, key, descriptor);
      else Reflect.deleteProperty(svc, key);
    }
  };
};
export class UnknownToolError extends Error {
  override name = "UnknownToolError";
  readonly toolId: string;
  constructor(toolId: string) {
    super(`unknown toolkit tool "${toolId}"`);
    this.toolId = toolId;
  }
}
type Health = Pick<ToolkitToolInfo, "status" | "error">;
export type ToolkitTool = Pick<ToolkitToolInfo, "id" | "title" | "description"> & {
  readonly health?: () => Promise<Health>;
  readonly defaultEnabled: boolean;
  apply(ctx: Context): () => void | Promise<void>;
};
type CtrlOpts = {
  ctx: Context;
  tools: readonly ToolkitTool[];
  store: ToolkitStateStore;
  logger: { warn(m: string): void };
};
// 控制器级单串行队列串行化初始化、开关与卸载，直接读 store 快照不镜像开关状态。
export const createToolkitController = ({ ctx, tools, store, logger }: CtrlOpts) => {
  const applied = new Map<string, () => void | Promise<void>>();
  const errors = new Map<string, string>();
  const run = createSerialQueue();
  let disposed = false;
  const onOf = (d: Record<string, boolean>, t: ToolkitTool) => d[t.id] ?? t.defaultEnabled;
  const list = async (diagnose = false): Promise<Infos> => {
    const d = store.snapshot().tools;
    return Promise.all(
      tools.map(async (tool): Promise<ToolkitToolInfo> => {
        const { id, title, description, defaultEnabled } = tool;
        const enabled = d[id] ?? defaultEnabled;
        const info = { id, title, description, enabled };
        const error = errors.get(id);
        if (error !== undefined) return { ...info, status: "failed", error };
        if (!enabled) return { ...info, status: "disabled" };
        if (!applied.has(id)) return { ...info, status: "starting" };
        if (!tool.health) return { ...info, status: "active" };
        return diagnose ? { ...info, ...(await tool.health()) } : { ...info, status: "starting" };
      }),
    );
  };
  const sync = async (t: ToolkitTool, on: boolean): Promise<void> => {
    errors.delete(t.id);
    const stop = applied.get(t.id);
    if (on === Boolean(stop)) return;
    try {
      if (on) applied.set(t.id, t.apply(ctx));
      else {
        applied.delete(t.id);
        await stop!();
      }
    } catch (e) {
      errors.set(t.id, describeError(e));
      logger.warn(
        `toolkit: tool "${t.id}" failed to ${on ? "apply" : "dispose"}: ${describeError(e)}`,
      );
    }
  };
  return {
    list: (): Promise<Infos> => list(true),
    initialize: (): Promise<Infos> =>
      run(async () => {
        const d = (await store.load()).tools;
        for (const t of tools) if (!disposed) await sync(t, onOf(d, t));
        return list();
      }),
    setEnabled: (id: string, on: boolean): Promise<Infos> =>
      run(async () => {
        const t = tools.find((x) => x.id === id);
        if (!t) throw new UnknownToolError(id);
        if (onOf(store.snapshot().tools, t) !== on) {
          await store.setTool(id, on);
          if (!disposed) await sync(t, on);
        }
        return list(true);
      }),
    dispose: (): Promise<void> => {
      disposed = true;
      return Promise.all(tools.map((t) => sync(t, false))).then(() => undefined);
    },
  };
};
export type ToolkitController = ReturnType<typeof createToolkitController>;
export const createNestedSkillTool = (options: Nested.NestedSkillOptions): ToolkitTool => ({
  id: TOOL_IDS.nestedSkill,
  title: "嵌套 skill 发现",
  defaultEnabled: false,
  description: "在 .agents 树内任意深度发现 SKILL.md，而不限于内建的一层形态。",
  apply: (ctx) => {
    let h: Nested.NestedSkillHandle | undefined;
    const p = ctx.skills.registerProvider(
      (control) => (h = Nested.createNestedSkillProvider({ ...options, ctx, control })).provider,
    );
    const o = ctx.on(
      "fs/observed",
      (t, _o, a) =>
        isRecord(a) &&
        (a["name"] === "edit" || a["name"] === "write" || a["name"] === "apply_patch") &&
        h?.observeHostMutation(t.displayPath),
    );
    return () => {
      o();
      p();
      return h?.dispose();
    };
  },
});
export const createOfficeSkillsTool = (): ToolkitTool => ({
  id: TOOL_IDS.officeSkills,
  title: "移除 dsh 自带 office 技能",
  defaultEnabled: false,
  description:
    "开启后屏蔽宿主内置的 office 技能（provider dsh-office）：目录里不再列出，skill 也加载不到。",
  apply: (ctx) => installSkillMask(ctx, isDshOfficeSkill),
});
type NanoFlowToolOptions = {
  readonly entryUrl: string;
  subagentThresholdRatio?(): number;
  subscribe?(listener: () => void): () => void;
  attach?(ctx: Context): void;
};
type NanoFlowToolState = {
  registry: AgentPresetRegistry | undefined;
  failure: string | undefined;
};
type NanoFlowLifecycle = { stopped: boolean; attached: boolean };

const warnPresetUnregister = (ctx: Context, e: unknown): void => {
  ctx.logger.warn(`toolkit: nano-flow preset unregister failed: ${describeError(e)}`);
};

const failPreset = (ctx: Context, state: NanoFlowToolState, phase: string, e: unknown): void => {
  state.failure = describeError(e);
  ctx.logger.warn(`toolkit: nano-flow preset ${phase} failed: ${state.failure}`);
};

const releasePreset = (ctx: Context, release: (() => Promise<void>) | undefined): Promise<void> => {
  if (release === undefined) return Promise.resolve();
  try {
    return release().catch((e: unknown) => warnPresetUnregister(ctx, e));
  } catch (e) {
    warnPresetUnregister(ctx, e);
    return Promise.resolve();
  }
};

const installNanoFlowPreset = async (
  ctx: Context,
  c: Context,
  options: NanoFlowToolOptions,
  state: NanoFlowToolState,
  life: NanoFlowLifecycle,
): Promise<void> => {
  state.failure = undefined;
  let active = true;
  const reg = c.agentPresets;
  const run = createSerialQueue();
  let current: { threshold: number | undefined; pending: Promise<() => Promise<void>> } | undefined;
  let cleanup: Promise<void> = Promise.resolve();
  const replace = (): Promise<boolean> =>
    run(async () => {
      if (!active || life.stopped) return false;
      const threshold = options.subagentThresholdRatio?.();
      if (current !== undefined && current.threshold === threshold) return true;
      const previous = current;
      current = undefined;
      let release: (() => Promise<void>) | undefined;
      if (previous !== undefined) release = await previous.pending.catch(() => undefined);
      if (!active || life.stopped) {
        await releasePreset(ctx, release);
        return false;
      }
      if (release !== undefined) {
        let released: Promise<void>;
        try {
          // unregister 在首次 await 前同步移除定义；同回合继续 register 可避免预设空窗。
          released = release();
        } catch (e) {
          released = Promise.reject(e);
        }
        cleanup = Promise.allSettled([cleanup, released]).then(([, result]) => {
          if (result.status === "rejected") warnPresetUnregister(ctx, result.reason);
        });
      }
      let pending: Promise<() => Promise<void>>;
      try {
        pending = reg.register(createNanoFlowPreset(options.entryUrl, threshold));
      } catch (e) {
        failPreset(ctx, state, "registration", e);
        return false;
      }
      const next = { threshold, pending };
      current = next;
      try {
        await next.pending;
        if (!active || life.stopped) return false;
      } catch (e) {
        if (current === next) current = undefined;
        if (!active || life.stopped) return false;
        failPreset(ctx, state, "registration", e);
        return false;
      }
      state.registry = reg;
      state.failure = undefined;
      if (!life.attached) {
        try {
          options.attach?.(c);
          life.attached = true;
        } catch (e) {
          failPreset(ctx, state, "attach", e);
        }
      }
      return true;
    });
  const unsubscribe = options.subscribe?.(() => void replace());
  if (unsubscribe) c.effect(() => unsubscribe, "toolkit: nano-flow settings");
  c.effect(
    () => async () => {
      active = false;
      state.registry = undefined;
      await run(async () => {
        const pending = current;
        current = undefined;
        const release = await pending?.pending.catch(() => undefined);
        await releasePreset(ctx, release);
        await cleanup.catch(() => undefined);
      });
    },
    "toolkit: nano-flow preset",
  );

  const started = await replace();
  if (!started || !active || life.stopped) return;
  void replace();
};

export const createNanoFlowTool = (options: NanoFlowToolOptions): ToolkitTool => {
  const state: NanoFlowToolState = { registry: undefined, failure: undefined };
  return {
    id: TOOL_IDS.nanoFlow,
    title: "Nano Flow 预设",
    defaultEnabled: false,
    description: "启用 Nano Flow 预设、四个 PTC 工具、随包 skill、原生自动压缩与 Plan 轨迹日志。",
    async health(): Promise<Health> {
      if (state.failure) return { status: "failed", error: state.failure };
      if (!state.registry) return { status: "starting" };
      try {
        // list() 可能等待宿主装配完成，只在 HTTP 查询时调用。
        const preset = (await state.registry.list()).find((p) => p.id === NANO_FLOW_PRESET_ID);
        const error = preset ? preset.broken : "Nano Flow 预设未注册";
        return error ? { status: "failed", error } : { status: "active" };
      } catch (e) {
        return { status: "failed", error: describeError(e) };
      }
    },
    apply(ctx) {
      const life: NanoFlowLifecycle = { stopped: false, attached: false };
      state.failure = undefined;
      const scope = ctx.inject(["agentPresets"], (c: Context) =>
        installNanoFlowPreset(ctx, c, options, state, life),
      );
      return async (): Promise<void> => {
        life.stopped = true;
        await scope.dispose();
      };
    },
  };
};
