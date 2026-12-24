import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import * as C from "../contract.js";
import { describeError, isRecord } from "../shared/guards.js";
type NF = C.NanoFlowSettings;
export type TextFileIo = {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
};
export type ToolkitStateDoc = { version: number; tools: Record<string, boolean> };
export class InvalidNanoFlowSettingsError extends Error {
  override name = "InvalidNanoFlowSettingsError";
}
const isMissing = (e: unknown): boolean => isRecord(e) && e["code"] === "ENOENT";
// 原子写文本：惰性 mkdir + 临时文件 rename，避免并发半截写。
export const nodeTextFileIo = (path: string): TextFileIo => {
  let ready = false;
  const ensure = () => mkdir(dirname(path), { recursive: true });
  return {
    read: () =>
      readFile(path, "utf8").catch((e: unknown) => (isMissing(e) ? undefined : Promise.reject(e))),
    write: async (text) => {
      const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      const put = () => writeFile(tmp, text, "utf8").then(() => rename(tmp, path));
      try {
        if (!ready) await ensure().then(() => (ready = true));
        await put().catch((e: unknown) => (isMissing(e) ? ensure().then(put) : Promise.reject(e)));
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
    },
  };
};
// 串行异步队列：单次失败不阻塞后续任务。
export const createSerialQueue = (): (<T>(op: () => Promise<T>) => Promise<T>) => {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(op: () => Promise<T>): Promise<T> => {
    const next = chain.then(op, op);
    chain = next.catch(() => {});
    return next;
  };
};
// 泛型单队列文件 store。
const createFileStore = <T>(io: TextFileIo, init: T, clone: (v: T) => T = (v) => v) => {
  let cur = init;
  const run = createSerialQueue();
  return {
    get: (): T => clone(cur),
    exec: (fn: (v: T) => Promise<T>): Promise<T> => run(async () => clone((cur = await fn(cur)))),
    save: (fn: (v: T) => T, wrap: (v: T) => unknown = (v) => v): Promise<T> =>
      run(async () => {
        const next = fn(cur);
        await io.write(JSON.stringify(wrap(next), null, 2) + "\n");
        return clone((cur = next));
      }),
  };
};
export const createToolkitStateStore = (io: TextFileIo) => {
  const s = createFileStore<ToolkitStateDoc>(io, { version: 1, tools: {} }, (d) => ({
    version: d.version,
    tools: { ...d.tools },
  }));
  return {
    snapshot: s.get,
    load: (): Promise<ToolkitStateDoc> =>
      s.exec(async () => {
        const tools: Record<string, boolean> = {};
        try {
          const r: unknown = JSON.parse((await io.read()) || "{}");
          if (isRecord(r) && isRecord(r["tools"]))
            for (const [k, v] of Object.entries(r["tools"]))
              if (typeof v === "boolean") tools[k] = v;
        } catch {}
        return { version: 1, tools };
      }),
    setTool: (id: string, on: boolean): Promise<ToolkitStateDoc> =>
      s.save((c) => ({ version: 1, tools: { ...c.tools, [id]: on } })),
  };
};
export type ToolkitStateStore = ReturnType<typeof createToolkitStateStore>;
const parseSettings = (raw: unknown, base: NF): NF => {
  if (!isRecord(raw)) throw new InvalidNanoFlowSettingsError("设置必须是对象");
  const out: Record<string, unknown> = { ...base };
  for (const k of C.NANO_FLOW_SETTING_KEYS) {
    const v = raw[k];
    if (v === undefined) continue;
    const ratio = k === "rotateAt" || k === "subagentThresholdRatio";
    const min = k === "subagentThresholdRatio" ? C.SUBAGENT_RETAIN_RATIO : 0;
    if (
      typeof v !== "number" ||
      (ratio ? !Number.isFinite(v) || v <= min || v > 1 : !Number.isInteger(v) || v <= 0)
    )
      throw new InvalidNanoFlowSettingsError(
        `${ratio ? `${k} 必须落在 (${min}, 1]` : `${k} 必须是正整数`}，实际为 ${typeof v === "number" ? v : (JSON.stringify(v) ?? typeof v)}`,
      );
    if (k === "modelIdleTimeoutSec" && v > C.MAX_MODEL_IDLE_TIMEOUT_SEC)
      throw new InvalidNanoFlowSettingsError(
        `modelIdleTimeoutSec 不能超过 ${C.MAX_MODEL_IDLE_TIMEOUT_SEC}，实际为 ${v}`,
      );
    out[k] = v;
  }
  return out as unknown as NF;
};
export const createNanoFlowSettingsStore = (io: TextFileIo, logger: { warn(m: string): void }) => {
  const s = createFileStore<NF>(io, C.DEFAULT_NANO_FLOW_SETTINGS);
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of Array.from(listeners)) listener();
  };
  return {
    current: s.get,
    load: (): Promise<NF> =>
      s.exec(async (cur) => {
        let stage = "读取设置失败";
        try {
          const text = await io.read();
          if (!text?.trim()) return cur;
          stage = "设置无效";
          const r: unknown = JSON.parse(text);
          return parseSettings(isRecord(r) && r["version"] === 1 ? r : {}, cur);
        } catch (e) {
          return (logger.warn(`nano-flow: ${stage}，使用默认值: ${describeError(e)}`), cur);
        }
      }),
    update: (p: unknown): Promise<NF> =>
      s
        .save(
          (c) => parseSettings(p, c),
          (v) => ({ version: 1, ...v }),
        )
        .then((v) => {
          notify();
          return v;
        }),
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};
export type NanoFlowSettingsStore = ReturnType<typeof createNanoFlowSettingsStore>;

type SchedulingModes = ReadonlyMap<string, boolean>;

export const createSessionSchedulingStore = (io: TextFileIo, logger: { warn(m: string): void }) => {
  const s = createFileStore<SchedulingModes>(io, new Map(), (m) => new Map(m));
  return {
    enabled: (sessionId: string): boolean => s.get().get(sessionId) ?? true,
    load: (): Promise<SchedulingModes> =>
      s.exec(async (cur) => {
        let stage = "读取调度模式失败";
        try {
          const text = await io.read();
          if (!text?.trim()) return cur;
          stage = "调度模式无效";
          const raw: unknown = JSON.parse(text);
          const sessions = isRecord(raw) ? raw["sessions"] : undefined;
          if (!isRecord(raw) || raw["version"] !== 1 || !isRecord(sessions))
            throw new Error("调度模式必须是 version 1 对象");
          const next = new Map<string, boolean>();
          for (const [id, on] of Object.entries(sessions)) {
            if (id && typeof on === "boolean") next.set(id, on);
          }
          return next;
        } catch (e) {
          return (logger.warn(`nano-flow: ${stage}，使用默认值: ${describeError(e)}`), cur);
        }
      }),
    set: (sessionId: string, schedulingMode: boolean): Promise<boolean> =>
      s
        .save(
          (cur) => {
            const next = new Map(cur);
            next.set(sessionId, schedulingMode);
            return next;
          },
          (v) => ({ version: 1, sessions: Object.fromEntries(v) }),
        )
        .then(() => schedulingMode),
  };
};

export type SessionSchedulingStore = ReturnType<typeof createSessionSchedulingStore>;
