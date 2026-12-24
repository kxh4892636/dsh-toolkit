import type { Context } from "@deepseek-ai/cordis";
import { MAX_MODEL_IDLE_TIMEOUT_SEC, TOOL_IDS } from "../contract.js";
import { describeError, isRecord } from "../shared/guards.js";
import { hasMethod, serviceOf } from "./services.js";
import { createSerialQueue } from "./store.js";
import type { ToolkitTool } from "./tools.js";

export type SettingsPathOp =
  | { readonly op: "set"; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: "unset"; readonly path: readonly string[] };

export type HostSettingsDescriptor = {
  readonly ns: string;
  readonly value?: unknown;
  readonly user?: unknown;
  readonly revision: number;
};

export type HostSettings = {
  describe(): readonly HostSettingsDescriptor[];
  mutate(ns: string, ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<void>;
};

export type ModelTimeoutTarget = {
  readonly ns: string;
  readonly path: readonly string[];
  readonly current: number;
  readonly userValue?: number;
  readonly revision: number;
};

export type ModelTimeoutRestore = {
  readonly ns: string;
  readonly path: readonly string[];
  readonly userValue?: number;
};

const readAt = (value: unknown, path: readonly string[]): unknown =>
  path.reduce<unknown>((node, key) => (isRecord(node) ? node[key] : undefined), value);

const readNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

export const findModelTimeoutTargets = (
  descriptors: readonly HostSettingsDescriptor[],
): ModelTimeoutTarget[] => {
  const targets: ModelTimeoutTarget[] = [];
  for (const descriptor of descriptors) {
    const add = (path: readonly string[]): void => {
      const current = readNumber(readAt(descriptor.value, path));
      if (current === undefined) return;
      const userValue = readNumber(readAt(descriptor.user, path));
      targets.push({
        ns: descriptor.ns,
        path,
        current,
        revision: descriptor.revision,
        ...(userValue === undefined ? {} : { userValue }),
      });
    };
    add(["streamIdleTimeoutMs"]);
    const providers = isRecord(descriptor.value) ? descriptor.value["providers"] : undefined;
    if (isRecord(providers)) {
      for (const provider of Object.keys(providers)) {
        add(["providers", provider, "streamIdleTimeoutMs"]);
      }
    }
  }
  return targets;
};

const restoreKey = (ns: string, path: readonly string[]): string =>
  `${ns}\u0000${path.join("\u0000")}`;

export const captureModelTimeoutRestore = (
  settings: HostSettings,
  existing: readonly ModelTimeoutRestore[] = [],
): ModelTimeoutRestore[] => {
  const seen = new Set(existing.map((entry) => restoreKey(entry.ns, entry.path)));
  const added = findModelTimeoutTargets(settings.describe())
    .filter((target) => !seen.has(restoreKey(target.ns, target.path)))
    .map(({ ns, path, userValue }) => ({
      ns,
      path,
      ...(userValue === undefined ? {} : { userValue }),
    }));
  return [...existing, ...added];
};

const validateSeconds = (seconds: number): number => {
  if (!Number.isSafeInteger(seconds) || seconds <= 0)
    throw new Error("模型无数据超时必须是正整数秒");
  if (seconds > MAX_MODEL_IDLE_TIMEOUT_SEC) throw new Error("模型无数据超时超过宿主允许的最大值");
  return seconds * 1000;
};

const isConflict = (error: unknown): boolean =>
  isRecord(error) &&
  (error["code"] === "SETTINGS_CONFLICT" || error["name"] === "SettingsConflictError");

export const syncModelIdleTimeout = async (
  settings: HostSettings,
  seconds: number,
): Promise<void> => {
  const ms = validateSeconds(seconds);
  let attempt = 0;
  while (true) {
    const targets = findModelTimeoutTargets(settings.describe());
    const groups = new Map<string, { revision: number; ops: SettingsPathOp[] }>();
    for (const target of targets) {
      if (target.current === ms) continue;
      const group = groups.get(target.ns) ?? { revision: target.revision, ops: [] };
      group.ops.push({ op: "set", path: target.path, value: ms });
      groups.set(target.ns, group);
    }
    if (groups.size === 0) return;
    try {
      for (const [ns, group] of groups) await settings.mutate(ns, group.ops, group.revision);
      return;
    } catch (error) {
      if (attempt++ === 0 && isConflict(error)) continue;
      throw error;
    }
  }
};

export const restoreModelIdleTimeout = async (
  settings: HostSettings,
  restore: readonly ModelTimeoutRestore[],
): Promise<void> => {
  if (restore.length === 0) return;
  let attempt = 0;
  while (true) {
    const revisions = new Map(settings.describe().map((d) => [d.ns, d.revision]));
    const groups = new Map<string, SettingsPathOp[]>();
    for (const entry of restore) {
      if (!revisions.has(entry.ns)) continue;
      const ops = groups.get(entry.ns) ?? [];
      ops.push(
        entry.userValue === undefined
          ? { op: "unset", path: entry.path }
          : { op: "set", path: entry.path, value: entry.userValue },
      );
      groups.set(entry.ns, ops);
    }
    if (groups.size === 0) return;
    try {
      for (const [ns, ops] of groups) await settings.mutate(ns, ops, revisions.get(ns));
      return;
    } catch (error) {
      if (attempt++ === 0 && isConflict(error)) continue;
      throw error;
    }
  }
};

export const createModelTimeoutTool = (options: {
  readonly seconds: () => number;
  readonly subscribe: (listener: () => void) => () => void;
}): ToolkitTool => {
  let failure: string | undefined;
  let ready = false;
  let restore: ModelTimeoutRestore[] | undefined;
  return {
    id: TOOL_IDS.modelTimeout,
    title: "模型响应超时",
    defaultEnabled: false,
    description: "模型请求连续无数据达到设定秒数时主动中断，并由宿主重试（默认 60 秒）。",
    async health(): Promise<
      | { readonly status: "failed"; readonly error: string }
      | { readonly status: "active" }
      | { readonly status: "starting" }
    > {
      if (failure) return { status: "failed", error: failure };
      return ready ? { status: "active" } : { status: "starting" };
    },
    apply(ctx: Context) {
      failure = undefined;
      ready = false;
      const settings = serviceOf<HostSettings>(ctx, "settings");
      if (
        !settings ||
        !hasMethod<HostSettings>(settings, "describe") ||
        !hasMethod<HostSettings>(settings, "mutate")
      ) {
        failure = "宿主未提供 settings 服务，无法配置模型无数据超时";
        throw new Error(failure);
      }
      let disposed = false;
      const run = createSerialQueue();
      const sync = (): Promise<void> =>
        run(async () => {
          if (disposed) return;
          try {
            const seconds = options.seconds();
            validateSeconds(seconds);
            restore = captureModelTimeoutRestore(settings, restore);
            await syncModelIdleTimeout(settings, seconds);
            failure = undefined;
            ready = true;
          } catch (error) {
            failure = describeError(error);
            ready = false;
            ctx.logger.warn(`toolkit: model timeout sync failed: ${failure}`);
          }
        });
      const stop = options.subscribe(() => void sync());
      const offSettings = ctx.on("settings/document-updated" as never, () => void sync());
      void sync();
      return async (): Promise<void> => {
        if (disposed) return;
        disposed = true;
        ready = false;
        stop();
        offSettings();
        await run(async () => {
          if (restore === undefined) return;
          await restoreModelIdleTimeout(settings, restore);
          restore = undefined;
        });
      };
    },
  };
};
