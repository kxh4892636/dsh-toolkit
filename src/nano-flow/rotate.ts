import { getPropertyDescriptor } from "@deepseek-ai/cordis";
import { randomUUID } from "node:crypto";

import { NANO_FLOW_PRESET_ID, type NanoFlowSettings } from "../contract.js";
import { hasMethod, serviceOf } from "../host/services.js";
import { describeError, isRecord } from "../shared/guards.js";

const PRE_PROMPT =
  "（轮转前检查点）上下文已达轮转阈值，即将执行轮转。若有进行中任务请先暂停，立即把当前进度、关键上下文与下一步更新到当前 Plan 的 `spec.md` 与 note，然后结束本轮；轮转压缩完成后会自动恢复并继续执行。";
const POST_PROMPT =
  "/kxh-flow\n（轮转后恢复）轮转已结束。读取 `spec.md` 与 `notes_index.md`，执行 `nano_flow_check`；若轮转前有未完成的进行中任务，请继续执行。";
const TURN_WAIT_MS = 10 * 60 * 1000;
const ABORTED_TURN_REASONS = new Set(["aborted", "error", "blocked"]);

type Rec = Record<string, unknown>;
type EventSnap = { readonly type: string; readonly seq?: number; readonly data?: unknown };
export interface RotationSession {
  readonly id: string;
  readonly header?: {
    readonly cwd?: string;
    readonly origin?: string;
    readonly delegationDepth?: number;
    readonly agentPreset?: string;
  };
  readonly inheritedEventCount?: number;
  snapshotEvents?(fromSeq?: number): readonly EventSnap[];
}
type PromptFn = (req: Rec, sig: AbortSignal) => Promise<{ accepted: boolean }>;
type Sub = (listener: (session: unknown, event: unknown) => void) => () => void;
type WaitFn = (sid: string, sig: AbortSignal, ms: number, after?: number) => Promise<void>;
type Compaction = { compactNow(agent: unknown, signal: AbortSignal): Promise<unknown> };
type Pressure = {
  pressureTokens?: number;
  projectedTokens?: number;
  contextWindow?: number;
};
type PressureFeed = {
  getProjections(
    session: RotationSession,
    keys: string[],
  ): { values: { contextPressure?: Pressure } };
  onChanged(
    listener: (session: RotationSession, key: string, value: unknown, seq: number) => void,
  ): () => void;
};

const tryOr = <T>(fn: () => T): T | undefined => {
  try {
    return fn();
  } catch {
    return undefined;
  }
};

const createWaitForTurnEnd =
  (subscribe: Sub): WaitFn =>
  (sid, sig, ms, after): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let done = false;
      let unsub: () => void = () => {};
      const finish = (err?: unknown): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sig.removeEventListener("abort", onAbort);
        unsub();
        if (err === undefined) resolve();
        else reject(err);
      };
      const onAbort = (): void => finish(sig.reason ?? new Error("rotation wait aborted"));
      const timer = setTimeout(() => finish(new Error(`no turn/end within ${ms} ms`)), ms);
      unsub = subscribe((s, e) => {
        if (!isRecord(s) || s["id"] !== sid || !isRecord(e) || e["type"] !== "turn/end") return;
        const turn = isRecord(e["data"]) ? e["data"]["turn"] : undefined;
        if (after !== undefined && typeof turn === "number" && turn <= after) return;
        const reason =
          isRecord(e["data"]) && isRecord(e["data"]["reason"])
            ? e["data"]["reason"]["kind"]
            : undefined;
        if (typeof reason === "string" && ABORTED_TURN_REASONS.has(reason)) {
          finish(new Error(`turn ended with ${reason}`));
          return;
        }
        finish();
      });
      if (sig.aborted) onAbort();
      else sig.addEventListener("abort", onAbort, { once: true });
    });

// 单遍扫描：同时求当前/事件覆盖后的 preset、最大 turn 与已结束最大 turn。
const scanEvents = (
  s: RotationSession,
): {
  preset: string | undefined;
  lastTurn: number | undefined;
  lastTurnEnd: number | undefined;
} => {
  let lastTurn: number | undefined;
  let lastTurnEnd: number | undefined;
  let preset = s.header?.agentPreset;
  for (const e of tryOr(() => s.snapshotEvents?.(s.inheritedEventCount)) ?? []) {
    if (
      e.type === "agent-preset/selected" &&
      isRecord(e.data) &&
      typeof e.data["agentPreset"] === "string" &&
      e.data["agentPreset"]
    ) {
      preset = e.data["agentPreset"];
    } else if (e.type === "turn/start" || e.type === "turn/end") {
      const t = isRecord(e.data) ? e.data["turn"] : undefined;
      if (typeof t === "number") {
        lastTurn = Math.max(lastTurn ?? -Infinity, t);
        if (e.type === "turn/end") lastTurnEnd = Math.max(lastTurnEnd ?? -Infinity, t);
      }
    }
  }
  return { preset, lastTurn, lastTurnEnd };
};

const interruptible = async <T>(
  task: Promise<T>,
  signal: AbortSignal,
  idle = false,
): Promise<T> => {
  let cleanup!: () => void;
  const result = new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    const timer = idle
      ? setTimeout(() => reject(new Error("agent idle timeout")), TURN_WAIT_MS)
      : undefined;
    cleanup = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    task.then(resolve, reject);
  });
  try {
    return await result;
  } finally {
    cleanup();
  }
};

type Delivery = {
  readonly req: Rec;
  readonly orig: PromptFn;
  readonly signal: AbortSignal;
  readonly resolve: (value: { accepted: boolean }) => void;
  readonly reject: (reason: unknown) => void;
  readonly onAbort: () => void;
};
type PromptMode = "queue" | "steer";
type Services = { get(k: string): unknown };
type RotationTarget = { readonly agent: unknown; readonly comp: Compaction };
type ResolvedTarget = RotationTarget | "missing-compaction" | undefined;

const isRunning = (agent: unknown): boolean => isRecord(agent) && agent["status"] === "running";

const hasQueuedTurns = (agent: unknown): boolean =>
  isRecord(agent) &&
  isRecord(agent["inbox"]) &&
  Array.isArray(agent["inbox"]["nextTurn"]) &&
  agent["inbox"]["nextTurn"].length > 0;

const purgePendingRequest = (agent: unknown, requestId: string): void => {
  if (!isRecord(agent) || !isRecord(agent["inbox"])) return;
  const inbox = agent["inbox"];
  if (
    !hasMethod<{ remove(id: string): boolean; nextStep?: unknown; nextTurn?: unknown }>(
      inbox,
      "remove",
    )
  )
    return;
  for (const key of ["nextStep", "nextTurn"] as const) {
    const list = inbox[key];
    if (!Array.isArray(list)) continue;
    for (const msg of list) {
      if (
        isRecord(msg) &&
        typeof msg["id"] === "string" &&
        isRecord(msg["source"]) &&
        msg["source"]["rpcId"] === requestId
      ) {
        const id = msg["id"];
        tryOr(() => inbox.remove(id));
      }
    }
  }
};

const buildPromptReq = (sessionId: string, text: string, mode: PromptMode): Rec => ({
  requestId: randomUUID(),
  sessionId,
  mode,
  content: [{ type: "text", text }],
});

const releaseDelivery = async (item: Delivery, warn: (m: string) => void): Promise<void> => {
  item.signal.removeEventListener("abort", item.onAbort);
  if (item.signal.aborted) {
    item.reject(item.signal.reason ?? new Error("prompt aborted"));
    return;
  }
  try {
    item.resolve(await item.orig(item.req, item.signal));
  } catch (err) {
    warn(`nano-flow: rotation release failed: ${describeError(err)}`);
    item.reject(err);
  }
};

type RotationDeps = {
  readonly signal: AbortSignal;
  readonly pending: Map<string, Delivery[]>;
  readonly latched: WeakSet<RotationSession>;
  readonly warned: WeakSet<RotationSession>;
  readonly prompt: PromptFn;
  readonly isHigh: (s: RotationSession) => boolean;
  readonly wait: WaitFn;
  readonly warn: (m: string) => void;
};

const waitIdle = async (agent: unknown, deps: RotationDeps): Promise<boolean> => {
  if (!hasMethod<{ whenIdle(): Promise<void> }>(agent, "whenIdle")) return true;
  try {
    await interruptible(agent.whenIdle(), deps.signal, true);
    return true;
  } catch (err) {
    if (!deps.signal.aborted) {
      deps.warn(`nano-flow: rotation idle wait failed: ${describeError(err)}`);
    }
    return false;
  }
};

const admitPrompt = async (req: Rec, stage: string, deps: RotationDeps): Promise<boolean> => {
  if (deps.signal.aborted) return false;
  try {
    const res = await interruptible(deps.prompt(req, deps.signal), deps.signal);
    if (res.accepted === false) throw new Error("turn was not accepted");
    return true;
  } catch (err) {
    if (!deps.signal.aborted) {
      deps.warn(`nano-flow: rotation ${stage} turn failed: ${describeError(err)}`);
    }
    return false;
  }
};

const injectPreTurn = async (
  s: RotationSession,
  agent: unknown,
  mode: PromptMode,
  deps: RotationDeps,
): Promise<boolean> => {
  const { signal, wait, warn } = deps;
  if (signal.aborted) return false;
  const req = buildPromptReq(s.id, PRE_PROMPT, mode);
  const requestId = req["requestId"] as string;
  const { lastTurn, lastTurnEnd } = scanEvents(s);
  const watch = (after: number | undefined): { gate: AbortController; settled: Promise<void> } => {
    const gate = new AbortController();
    const settled = wait(s.id, AbortSignal.any([signal, gate.signal]), TURN_WAIT_MS, after);
    settled.catch(() => {});
    return { gate, settled };
  };
  let active = watch(mode === "steer" ? lastTurnEnd : lastTurn);
  if (!(await admitPrompt(req, "pre-compact", deps))) {
    active.gate.abort();
    return false;
  }
  // steer 落盘前若原 turn 已结束，steer 会开启新 turn，须改等新 turn 结束。
  if (mode === "steer") {
    const afterAdmitEnd = scanEvents(s).lastTurnEnd;
    if (afterAdmitEnd !== lastTurnEnd) {
      active.gate.abort();
      active = watch(afterAdmitEnd);
    }
  }
  try {
    await active.settled;
    return true;
  } catch (err) {
    active.gate.abort();
    purgePendingRequest(agent, requestId);
    if (!signal.aborted) {
      warn(`nano-flow: rotation pre-compact turn failed: ${describeError(err)}`);
    }
    return false;
  }
};

const runRotation = async (
  s: RotationSession,
  agent: unknown,
  comp: Compaction,
  deps: RotationDeps,
  onRecheck: (session: RotationSession) => void,
): Promise<void> => {
  const { pending, latched, warned, isHigh, warn, signal } = deps;
  let lowered = false;
  try {
    const steerNow = isRunning(agent) && !hasQueuedTurns(agent);
    if (!steerNow && !(await waitIdle(agent, deps))) return;
    if (!(await injectPreTurn(s, agent, steerNow ? "steer" : "queue", deps))) return;
    if (signal.aborted) return;
    if (!(await waitIdle(agent, deps))) return;
    if (signal.aborted) return;
    try {
      await interruptible(comp.compactNow(agent, signal), signal);
      lowered = !isHigh(s);
    } catch (err) {
      if (signal.aborted) return;
      const c =
        isRecord(err) && typeof err["code"] === "string" && err["code"] ? ` (${err["code"]})` : "";
      warn(`nano-flow: rotation compaction failed${c}: ${describeError(err)}`);
    }
    await admitPrompt(buildPromptReq(s.id, POST_PROMPT, "queue"), "post-compact", deps);
  } finally {
    const queue = pending.get(s.id);
    while (queue && queue.length > 0) await releaseDelivery(queue.shift()!, warn);
    pending.delete(s.id);
    if (!lowered && isHigh(s)) {
      latched.add(s);
    } else {
      latched.delete(s);
      warned.delete(s);
      if (lowered && !signal.aborted && isHigh(s)) onRecheck(s);
    }
  }
};

const pressureCheck = (
  services: Services,
  projections?: PressureFeed,
): ((s: RotationSession, threshold: number) => boolean) | undefined => {
  const meter = serviceOf<{ contextPressure(s: RotationSession): Pressure }>(
    services,
    "tokenMeter",
  );
  if (!meter) return undefined;
  return (s: RotationSession, threshold: number): boolean => {
    const view = tryOr(
      () => projections?.getProjections(s, ["contextPressure"]).values.contextPressure,
    );
    const p = view ?? tryOr(() => meter.contextPressure(s));
    const used = view?.projectedTokens ?? p?.pressureTokens;
    return (
      used !== undefined &&
      typeof p?.contextWindow === "number" &&
      p.contextWindow > 0 &&
      used >= p.contextWindow * threshold
    );
  };
};

const resolveTarget = (
  services: Services,
  presetId: string,
  s: RotationSession,
): ResolvedTarget => {
  const agent = serviceOf<{ get(id: string): unknown }>(services, "agents")?.get(s.id);
  const presets = serviceOf<{
    composedPreset?(c: unknown): string | undefined;
    serviceFor?(a: unknown, n: string): unknown;
  }>(services, "agentPresets");
  const composed =
    isRecord(agent) && agent["ctx"] !== undefined
      ? tryOr(() => presets?.composedPreset?.(agent["ctx"])) || undefined
      : undefined;
  const preset = composed ?? scanEvents(s).preset;
  if (preset !== presetId || agent == null) return undefined;
  const comp = tryOr(() => presets?.serviceFor?.(agent, "compaction"));
  if (!hasMethod<Compaction>(comp, "compactNow")) return "missing-compaction";
  return { agent, comp };
};

// RPC 的调用身份在接收者上，排队后仍须逐条保留；无轮转时原样透传。
const guardPrompt = (
  original: PromptFn,
  lifetime: AbortSignal,
  pending: Map<string, Delivery[]>,
  sessionOf: (id: string) => RotationSession | undefined,
): PromptFn =>
  new Proxy(original, {
    apply: async (
      target: PromptFn,
      receiver: unknown,
      [req, signal]: Parameters<PromptFn>,
    ): ReturnType<PromptFn> => {
      const orig = target.bind(receiver);
      if (lifetime.aborted || req["mode"] !== "queue" || typeof req["sessionId"] !== "string")
        return orig(req, signal);
      const s = sessionOf(req["sessionId"]);
      const queued = s ? pending.get(s.id) : undefined;
      if (!queued) return orig(req, signal);
      if (signal.aborted) throw signal.reason ?? new Error("prompt aborted");
      return new Promise((resolve, reject) => {
        let item!: Delivery;
        const onAbort = (): void => {
          const index = queued.indexOf(item);
          if (index >= 0) queued.splice(index, 1);
          reject(signal.reason ?? new Error("prompt aborted"));
        };
        item = { req, orig, signal, resolve, reject, onAbort };
        signal.addEventListener("abort", onAbort, { once: true });
        queued.push(item);
      });
    },
  });

const createPressureHandler = (
  services: Services,
  presetId: string,
  logger: { warn(m: string): void },
  deps: RotationDeps,
  lifetime: AbortSignal,
): ((session: RotationSession) => void) => {
  const { pending, latched, warned, isHigh, signal } = deps;
  const handle = (session: RotationSession): void => {
    const h = session.header ?? {};
    if (
      lifetime.aborted ||
      signal.aborted ||
      h.origin === "subagent" ||
      (h.delegationDepth ?? 0) > 0
    )
      return;
    if (pending.has(session.id)) return;
    if (!isHigh(session)) {
      latched.delete(session);
      warned.delete(session);
      return;
    }
    if (latched.has(session)) return;
    const target = resolveTarget(services, presetId, session);
    if (target === "missing-compaction") {
      if (!warned.has(session)) {
        warned.add(session);
        logger.warn(
          `nano-flow: rotation skipped for "${session.id}": this preset exposes no compaction service`,
        );
      }
      return;
    }
    if (!target) return;
    latched.add(session);
    warned.delete(session);
    pending.set(session.id, []);
    void runRotation(session, target.agent, target.comp, deps, handle);
  };
  return handle;
};

// 压力投影越线即登记自动轮转；运行中以 steer 介入检查点，压缩后投递恢复续跑，queue 请求在轮转期串行化。
export const attachRotation = (opts: {
  services: Services;
  logger: { warn(m: string): void };
  settings: () => NanoFlowSettings;
  sessionOf: (id: string) => RotationSession | undefined;
  presetId?: string;
  subscribe?: Sub;
  onSettingsChange?: (listener: () => void) => () => void;
}): (() => void) => {
  const { services, logger, settings, sessionOf } = opts;
  const svc = <T>(k: string): T | undefined => serviceOf<T>(services, k);
  const ctrl = svc<{ prompt: PromptFn }>("sessionController");
  const projections = svc<PressureFeed>("sessionProjections");
  const highPressure = pressureCheck(services, projections);
  const wait = opts.subscribe ? createWaitForTurnEnd(opts.subscribe) : undefined;
  if (
    !ctrl ||
    typeof ctrl.prompt !== "function" ||
    !highPressure ||
    !wait ||
    !hasMethod<Pick<PressureFeed, "onChanged">>(projections, "onChanged")
  )
    return () => {};
  const presetId = opts.presetId ?? NANO_FLOW_PRESET_ID;
  const lifetime = new AbortController();
  const prev = Object.getOwnPropertyDescriptor(ctrl, "prompt");
  const original: PromptFn = getPropertyDescriptor(ctrl, "prompt")?.value;
  if (typeof original !== "function") return () => {};
  const pending = new Map<string, Delivery[]>();
  const latched = new WeakSet<RotationSession>();
  const warned = new WeakSet<RotationSession>();
  const isHigh = (s: RotationSession): boolean => highPressure(s, settings().rotateAt);
  const deps: RotationDeps = {
    signal: lifetime.signal,
    pending,
    latched,
    warned,
    prompt: original.bind(ctrl),
    isHigh,
    wait,
    warn: (m) => logger.warn(m),
  };
  const onPressure = createPressureHandler(services, presetId, logger, deps, lifetime.signal);
  const recheck = (): void => {
    const live = svc<{ list?(): RotationSession[] }>("sessions");
    for (const session of tryOr(() => live?.list?.()) ?? []) onPressure(session);
  };
  const wrapped = guardPrompt(original, lifetime.signal, pending, sessionOf);
  ctrl.prompt = wrapped;
  const unwatch = projections.onChanged((session, key) => {
    if (key === "contextPressure") onPressure(session);
  });
  const unwatchSettings = opts.onSettingsChange?.(recheck) ?? (() => {});
  recheck();
  return () => {
    lifetime.abort();
    unwatch();
    unwatchSettings();
    // Cordis 每次读取方法都生成新代理，只有属性描述符能识别原包装。
    if (Object.getOwnPropertyDescriptor(ctrl, "prompt")?.value !== wrapped) return;
    if (prev) Object.defineProperty(ctrl, "prompt", prev);
    else Reflect.deleteProperty(ctrl, "prompt");
  };
};
