import type { Context } from "@deepseek-ai/cordis";
import type * as DshSkill from "@deepseek-ai/dsh-skill";
import { TOOL_IDS, type ToolkitToolInfo } from "../contract.js";
import { createNanoFlowPreset, type PresetDefinitionLike } from "../nano-flow/preset.js";
import * as Nested from "../nested-skill/provider.js";
import { describeError, isRecord } from "../shared/guards.js";
import { hasMethod, serviceOf } from "./services.js";
import { createSerialQueue, type ToolkitStateStore } from "./store.js";
export const DSH_OFFICE_PROVIDER = "dsh-office";
const KEYS = ["list", "snapshot", "get"] as const;
type Opts = DshSkill.SkillViewOptions;
type Infos = readonly ToolkitToolInfo[];
type Unreg = () => Promise<void>;
type Svc = {
  list(o?: Opts): Promise<DshSkill.SkillSummary[]>;
  snapshot(o?: Opts): Promise<DshSkill.SkillCatalogSnapshot>;
  get(n: string, o?: Opts): Promise<DshSkill.SkillDefinition | undefined>;
};
export const isDshOfficeSkill = (s: DshSkill.SkillSummary): boolean =>
  s.provider === DSH_OFFICE_PROVIDER ||
  (s.source === "bundled" && (s.name === "office" || s.name.startsWith("office-")));
// list 复用 maskedSnapshot 消除双重过滤；get 先查 snapshot 前置拦截零读盘。
export const installSkillMask = (
  ctx: Context,
  blk: (s: DshSkill.SkillSummary) => boolean,
): (() => void) => {
  const svc = serviceOf<Svc>(ctx, "skills");
  if (!svc || !KEYS.every((k) => hasMethod<Svc>(svc, k)))
    return (
      ctx.logger.warn("toolkit: skills service has no list/snapshot/get; skills cannot be masked"),
      () => {}
    );
  const t = svc as unknown as Record<(typeof KEYS)[number], unknown>;
  const saved = KEYS.map((k) => [k, t[k], Object.hasOwn(t, k)] as const);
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
  Object.assign(t, masked);
  return () =>
    saved.forEach(
      ([k, p, own]) => t[k] === masked[k] && (own ? (t[k] = p) : Reflect.deleteProperty(t, k)),
    );
};
export class UnknownToolError extends Error {
  override name = "UnknownToolError";
  readonly toolId: string;
  constructor(toolId: string) {
    super(`unknown toolkit tool "${toolId}"`);
    this.toolId = toolId;
  }
}
export type ToolkitTool = Omit<ToolkitToolInfo, "enabled"> & {
  readonly defaultEnabled: boolean;
  apply(ctx: Context): () => void;
};
type CtrlOpts = {
  ctx: Context;
  tools: readonly ToolkitTool[];
  store: ToolkitStateStore;
  logger: { warn(m: string): void };
};
// 控制器级单串行队列串行化初始化、开关与卸载，直接读 store 快照不镜像开关状态。
export const createToolkitController = ({ ctx, tools, store, logger }: CtrlOpts) => {
  const applied = new Map<string, () => void>();
  const run = createSerialQueue();
  let disposed = false;
  const onOf = (d: Record<string, boolean>, t: ToolkitTool) => d[t.id] ?? t.defaultEnabled;
  const list = (): Infos => {
    const d = store.snapshot().tools;
    return tools.map(({ id, title, description, defaultEnabled }) => ({
      id,
      title,
      description,
      enabled: d[id] ?? defaultEnabled,
    }));
  };
  const sync = (t: ToolkitTool, on: boolean): void => {
    const stop = applied.get(t.id);
    if (on === Boolean(stop)) return;
    try {
      if (on) applied.set(t.id, t.apply(ctx));
      else {
        applied.delete(t.id);
        stop!();
      }
    } catch (e) {
      logger.warn(
        `toolkit: tool "${t.id}" failed to ${on ? "apply" : "dispose"}: ${describeError(e)}`,
      );
    }
  };
  const applyAll = (d: Record<string, boolean>, sub = tools): Infos => {
    if (!disposed) for (const t of sub) sync(t, onOf(d, t));
    return list();
  };
  return {
    list,
    initialize: (): Promise<Infos> => run(async () => applyAll((await store.load()).tools)),
    setEnabled: (id: string, on: boolean): Promise<Infos> =>
      run(async () => {
        const t = tools.find((x) => x.id === id);
        if (!t) throw new UnknownToolError(id);
        return onOf(store.snapshot().tools, t) === on
          ? list()
          : applyAll((await store.setTool(id, on)).tools, [t]);
      }),
    dispose: (): Promise<void> => {
      disposed = true;
      tools.forEach((t) => sync(t, false));
      return run(async () => {
        tools.forEach((t) => sync(t, false));
      });
    },
  };
};
export type ToolkitController = ReturnType<typeof createToolkitController>;
const quiet = (p?: Promise<unknown>): void => void p?.catch(() => {});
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
        (a["name"] === "edit" || a["name"] === "write") &&
        h?.observeHostMutation(t.displayPath),
    );
    return () => (o(), p(), quiet(h?.dispose()));
  },
});
export const createOfficeSkillsTool = (): ToolkitTool => ({
  id: TOOL_IDS.officeSkills,
  title: "移除 dsh 自带 office 技能",
  defaultEnabled: false,
  description:
    "开启后屏蔽宿主内置的 office / office-* 技能（provider dsh-office）：目录里不再列出，skill 也加载不到。",
  apply: (ctx) => installSkillMask(ctx, isDshOfficeSkill),
});
type Disp = { dispose?: Unreg };
type Reg = { register(d: PresetDefinitionLike): Promise<Unreg> };
export const createNanoFlowTool = (options: { readonly entryUrl: string }): ToolkitTool => ({
  id: TOOL_IDS.nanoFlow,
  title: "Nano Flow 预设",
  defaultEnabled: false,
  description:
    "在会话的预设选择器里增加 Nano Flow：固定提示词、nano_flow_create / nano_flow_bind / nano_flow_check / nano_flow_dream 工具与随包 skill。关闭即从预设列表移除。",
  apply: (ctx) => {
    const def = createNanoFlowPreset(options.entryUrl);
    let disposed = false,
      unreg: Unreg | undefined;
    const onReg = (s: Unreg) => (disposed ? quiet(s()) : void (unreg = s));
    const onErr = (e: unknown) =>
      ctx.logger.warn(`toolkit: nano-flow preset registration failed: ${describeError(e)}`);
    const inj = ctx.inject(["agentPresets"], (c: Context) => {
      const reg = serviceOf<Reg>(c, "agentPresets");
      if (hasMethod<Reg>(reg, "register")) void reg.register(def).then(onReg, onErr);
    });
    return () => (
      (disposed = true),
      quiet((inj as unknown as Disp)?.dispose?.()),
      quiet(unreg?.())
    );
  },
});
