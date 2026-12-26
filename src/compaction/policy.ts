import { isRecord } from "../shared/guards.js";

export type CompactionPolicy = {
  readonly thresholdRatio: number;
  readonly retainRatio: number;
};
export type CompactionPolicyPatch = Partial<CompactionPolicy>;
export const DEFAULT_COMPACTION_POLICY: CompactionPolicy = {
  thresholdRatio: 0.8,
  retainRatio: 0.16,
};
export type CompactionSetResult = {
  readonly policy: CompactionPolicy;
  readonly applied: CompactionPolicyPatch;
  readonly updatedEngines: number;
};
export type CompactionController = {
  current(): CompactionPolicy;
  set(patch: CompactionPolicyPatch): Promise<CompactionSetResult>;
  dispose(): void;
};

type Rec = Record<string, unknown>;
type Engine = Rec & { config?: unknown };
type Impl = { readonly name?: unknown; readonly value?: unknown };
type Overrides = { thresholdRatio?: number; retainRatio?: number };
export type CompactionContext = {
  readonly reflect?: { readonly store?: Record<symbol, Impl> };
  on?(
    name: "internal/service",
    listener: (name: string, value: unknown) => void,
    options?: { readonly global?: boolean },
  ): unknown;
};

const assertRatio = (name: string, value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1)
    throw new Error(`${name} 必须是 (0, 1] 内的数字，实际为 ${String(value)}`);
  return value;
};

export const parseCompactionPatch = (args: unknown): CompactionPolicyPatch => {
  if (!isRecord(args)) throw new Error("工具参数必须是对象");
  const patch: { thresholdRatio?: number; retainRatio?: number } = {};
  if (args["thresholdRatio"] !== undefined)
    patch.thresholdRatio = assertRatio("thresholdRatio", args["thresholdRatio"]);
  if (args["retainRatio"] !== undefined)
    patch.retainRatio = assertRatio("retainRatio", args["retainRatio"]);
  if (patch.thresholdRatio === undefined && patch.retainRatio === undefined)
    throw new Error("至少提供 thresholdRatio 或 retainRatio 之一");
  return patch;
};

const configOf = (engine: Engine): Rec => (isRecord(engine.config) ? engine.config : {});

const thresholdOf = (engine: Engine): number | undefined => {
  const value = configOf(engine)["thresholdRatio"];
  return typeof value === "number" ? value : undefined;
};

const retainRatioOf = (engine: Engine): number | undefined => {
  const value = configOf(engine)["retainRatio"];
  return typeof value === "number" ? value : undefined;
};

const numberAt = (record: Rec, key: string): number | undefined => {
  const value = record[key];
  return typeof value === "number" ? value : undefined;
};

type Pair = { readonly threshold: number; readonly retain: number | undefined };

const effectivePairs = (engine: Engine, overrides: Overrides): Pair[] => {
  const config = configOf(engine);
  const threshold =
    overrides.thresholdRatio ??
    numberAt(config, "thresholdRatio") ??
    DEFAULT_COMPACTION_POLICY.thresholdRatio;
  const retain = overrides.retainRatio ?? numberAt(config, "retainRatio");
  const pairs: Pair[] = [{ threshold, retain }];
  const policies = Array.isArray(config["modelPolicies"]) ? config["modelPolicies"] : [];
  for (const entry of policies) {
    if (!isRecord(entry)) continue;
    const modelThreshold =
      overrides.thresholdRatio ?? numberAt(entry, "thresholdRatio") ?? threshold;
    const modelRetain =
      overrides.retainRatio !== undefined
        ? overrides.retainRatio
        : entry["retainTokens"] !== undefined
          ? undefined
          : (numberAt(entry, "retainRatio") ?? retain);
    pairs.push({ threshold: modelThreshold, retain: modelRetain });
  }
  return pairs;
};

const isValidPair = (pair: Pair): boolean =>
  pair.retain === undefined || pair.retain < pair.threshold;

const rewritePolicy = (policy: Rec, overrides: Overrides): Rec => {
  const result: Rec = { ...policy };
  if (overrides.thresholdRatio !== undefined) result["thresholdRatio"] = overrides.thresholdRatio;
  if (overrides.retainRatio !== undefined) {
    result["retainRatio"] = overrides.retainRatio;
    delete result["retainTokens"];
  }
  if (Array.isArray(policy["modelPolicies"])) {
    result["modelPolicies"] = policy["modelPolicies"].map((entry) => {
      if (!isRecord(entry)) return entry;
      const model: Rec = { ...entry };
      if (overrides.thresholdRatio !== undefined)
        model["thresholdRatio"] = overrides.thresholdRatio;
      if (overrides.retainRatio !== undefined) {
        model["retainRatio"] = overrides.retainRatio;
        delete model["retainTokens"];
      }
      return model;
    });
  }
  return result;
};

const isCompactionEngine = (value: unknown): value is Engine => {
  if (!isRecord(value) || !isRecord(value["config"])) return false;
  const config = value["config"];
  if (typeof config["thresholdRatio"] !== "number") return false;
  return typeof config["retainRatio"] === "number" || typeof config["retainTokens"] === "number";
};

export const findCompactionEngines = (ctx: CompactionContext): Engine[] => {
  const store = ctx.reflect?.store;
  if (!store) return [];
  const engines: Engine[] = [];
  const seen = new Set<unknown>();
  for (const key of Object.getOwnPropertySymbols(store)) {
    const impl = store[key];
    if (!impl || impl.name !== "compaction" || seen.has(impl.value)) continue;
    if (!isCompactionEngine(impl.value)) continue;
    seen.add(impl.value);
    engines.push(impl.value);
  }
  return engines;
};

const validateOverrides = (engines: readonly Engine[], overrides: Overrides): void => {
  const pairs = engines.flatMap((engine) => effectivePairs(engine, overrides));
  if (pairs.length === 0) {
    pairs.push({
      threshold: overrides.thresholdRatio ?? DEFAULT_COMPACTION_POLICY.thresholdRatio,
      retain: overrides.retainRatio ?? DEFAULT_COMPACTION_POLICY.retainRatio,
    });
  }
  for (const pair of pairs) {
    if (!isValidPair(pair))
      throw new Error(`retainRatio (${pair.retain}) 必须小于 thresholdRatio (${pair.threshold})`);
  }
};

// 运行时只覆盖显式传入的字段；不写宿主配置，dispose 时恢复原属性。
export const attachCompactionPolicy = (ctx: CompactionContext): CompactionController => {
  const originals = new Map<object, PropertyDescriptor | undefined>();
  let overrides: Overrides = {};
  let disposed = false;
  const restore = (engine: object): void => {
    const descriptor = originals.get(engine);
    if (descriptor) Object.defineProperty(engine, "config", descriptor);
    else Reflect.deleteProperty(engine, "config");
    originals.delete(engine);
  };
  const remember = (engine: object): void => {
    if (originals.has(engine)) return;
    originals.set(engine, Object.getOwnPropertyDescriptor(engine, "config"));
  };
  const applyTo = (engine: Engine, next: Overrides): boolean => {
    if (!isRecord(engine.config)) return false;
    if (!effectivePairs(engine, next).every(isValidPair)) return false;
    remember(engine);
    Object.defineProperty(engine, "config", {
      value: rewritePolicy(engine.config, next),
      configurable: true,
      enumerable: true,
      writable: true,
    });
    return true;
  };
  const sync = (): number => {
    if (disposed) return 0;
    const engines = findCompactionEngines(ctx);
    const active = new Set<object>(engines);
    for (const engine of Array.from(originals.keys())) {
      if (!active.has(engine)) restore(engine);
    }
    if (overrides.thresholdRatio === undefined && overrides.retainRatio === undefined) return 0;
    let updated = 0;
    for (const engine of engines) if (applyTo(engine, overrides)) updated++;
    return updated;
  };
  const current = (): CompactionPolicy => {
    const engine = findCompactionEngines(ctx)[0];
    return {
      thresholdRatio:
        overrides.thresholdRatio ??
        (engine && thresholdOf(engine)) ??
        DEFAULT_COMPACTION_POLICY.thresholdRatio,
      retainRatio:
        overrides.retainRatio ??
        (engine && retainRatioOf(engine)) ??
        DEFAULT_COMPACTION_POLICY.retainRatio,
    };
  };
  const off =
    ctx.on?.(
      "internal/service",
      (name: string) => {
        if (name === "compaction") sync();
      },
      { global: true },
    ) ?? (() => false);
  return {
    current,
    set: async (patch: CompactionPolicyPatch): Promise<CompactionSetResult> => {
      if (disposed) throw new Error("压缩策略控制器已释放");
      const next: Overrides = { ...overrides, ...patch };
      validateOverrides(findCompactionEngines(ctx), next);
      overrides = next;
      return { policy: current(), applied: { ...patch }, updatedEngines: sync() };
    },
    dispose: (): void => {
      if (disposed) return;
      disposed = true;
      if (typeof off === "function") off();
      for (const engine of Array.from(originals.keys())) restore(engine);
      overrides = {};
    },
  };
};
