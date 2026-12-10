import { randomUUID } from "node:crypto";

import { NANO_FLOW_PRESET_ID, type NanoFlowSettings } from "../contract.js";
import { hasMethod, serviceOf } from "../host/services.js";
import { describeError, isRecord } from "../shared/guards.js";
import { setBounded } from "./runtime.js";

const PRE_PROMPT = "（轮转前检查点）更新当前 Plan 的 `spec.md` 与 note，然后结束这一轮。";
const POST_PROMPT =
  "（轮转后恢复）读取 `spec.md` 与 `notes_index.md`，然后执行 `nano_flow_check`。";
const TURN_WAIT_MS = 10 * 60 * 1000;
const MAX_ROTATED_AT = 2048;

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
  snapshotEvents?(): readonly EventSnap[];
}
type PromptFn = (req: Rec, sig: AbortSignal) => Promise<{ accepted: boolean }>;
type Sub = (listener: (session: unknown, event: unknown) => void) => () => void;
type WaitFn = (sid: string, sig: AbortSignal, ms: number, after?: number) => Promise<void>;
type Compaction = { compactNow(agent: unknown, signal: AbortSignal): Promise<unknown> };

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
        if (after === undefined || typeof turn !== "number" || turn > after) finish();
      });
      if (sig.aborted) onAbort();
      else sig.addEventListener("abort", onAbort, { once: true });
    });

// 单遍扫描：同时求 preset、turnClosed、advancedSince、最大 turn 与最大 seq。
const scanEvents = (s: RotationSession, anchor?: number) => {
  let open = false;
  let advanced = anchor === undefined;
  let lastTurn: number | undefined;
  let maxSeq: number | undefined;
  let preset = s.header?.agentPreset;
  for (const e of tryOr(() => s.snapshotEvents?.()) ?? []) {
    if (typeof e.seq === "number") maxSeq = Math.max(maxSeq ?? -Infinity, e.seq);
    if (
      e.type === "agent-preset/selected" &&
      isRecord(e.data) &&
      typeof e.data["agentPreset"] === "string" &&
      e.data["agentPreset"]
    ) {
      preset = e.data["agentPreset"];
    } else if (e.type === "turn/start" || e.type === "turn/end") {
      open = e.type === "turn/start";
      const t = isRecord(e.data) ? e.data["turn"] : undefined;
      if (typeof t === "number") lastTurn = Math.max(lastTurn ?? -Infinity, t);
    } else if (
      !advanced &&
      e.type === "assistant/message" &&
      typeof e.seq === "number" &&
      e.seq > (anchor ?? Infinity)
    )
      advanced = true;
  }
  return { preset, closed: !open, advanced, lastTurn, maxSeq };
};

type RotationDeps = {
  readonly pending: Map<string, Rec[]>;
  readonly rotatedAt: Map<string, number>;
  readonly orig: PromptFn;
  readonly wait: WaitFn;
  readonly warn: (m: string) => void;
};

const runRotation = async (
  s: RotationSession,
  req: Rec,
  agent: unknown,
  comp: Compaction,
  deps: RotationDeps,
): Promise<void> => {
  const { pending, rotatedAt, orig, wait, warn } = deps;
  const detached = new AbortController().signal;
  const inject = async (text: string, stage: string): Promise<boolean> => {
    const gate = new AbortController();
    const settled = wait(
      s.id,
      AbortSignal.any([detached, gate.signal]),
      TURN_WAIT_MS,
      scanEvents(s).lastTurn,
    );
    settled.catch(() => {});
    try {
      const res = await orig(
        { ...req, requestId: randomUUID(), content: [{ type: "text", text }] },
        detached,
      );
      if (res.accepted === false) throw new Error("turn was not accepted");
      await settled;
      return true;
    } catch (err) {
      gate.abort();
      warn(`nano-flow: rotation ${stage} turn failed: ${describeError(err)}`);
      return false;
    }
  };
  const release = async (item: Rec): Promise<void> => {
    try {
      await orig(item, detached);
    } catch (err) {
      warn(`nano-flow: rotation release failed: ${describeError(err)}`);
    }
  };
  try {
    if (await inject(PRE_PROMPT, "pre-compact")) {
      await comp.compactNow(agent, detached).catch((err: unknown) => {
        const c =
          isRecord(err) && typeof err["code"] === "string" && err["code"]
            ? ` (${err["code"]})`
            : "";
        warn(`nano-flow: rotation compaction failed${c}: ${describeError(err)}`);
      });
    }
    await inject(POST_PROMPT, "post-compact");
  } finally {
    await release(req);
    const queue = pending.get(s.id);
    while (queue && queue.length > 0) await release(queue.shift()!);
    pending.delete(s.id);
    const { maxSeq } = scanEvents(s);
    if (maxSeq !== undefined) setBounded(rotatedAt, s.id, maxSeq, MAX_ROTATED_AT);
  }
};

// O(1) 压力快路径 + 4 步后台脱手轮转。
export const attachRotation = (opts: {
  services: { get(k: string): unknown };
  logger: { warn(m: string): void };
  settings: () => NanoFlowSettings;
  sessionOf: (id: string) => RotationSession | undefined;
  presetId?: string;
  subscribe?: Sub;
}): (() => void) => {
  const { services, logger, settings, sessionOf } = opts;
  const svc = <T>(k: string): T | undefined => serviceOf<T>(services, k);
  const ctrl = svc<{ prompt: PromptFn }>("sessionController");
  const meter = svc<{ contextPressure(s: RotationSession): Record<string, number | undefined> }>(
    "tokenMeter",
  );
  const wait = opts.subscribe ? createWaitForTurnEnd(opts.subscribe) : undefined;
  if (!ctrl || typeof ctrl.prompt !== "function" || !meter || !wait) return () => {};
  const presetId = opts.presetId ?? NANO_FLOW_PRESET_ID;
  const prev = ctrl.prompt;
  const orig = ctrl.prompt.bind(ctrl);
  const pending = new Map<string, Rec[]>();
  const rotatedAt = new Map<string, number>();
  const deps: RotationDeps = { pending, rotatedAt, orig, wait, warn: (m) => logger.warn(m) };

  const wrapped: PromptFn = async (req, signal) => {
    if (req["mode"] !== "queue" || typeof req["sessionId"] !== "string") return orig(req, signal);
    const s = sessionOf(req["sessionId"]);
    const h = s?.header ?? {};
    if (!s || h.origin === "subagent" || (h.delegationDepth ?? 0) > 0) return orig(req, signal);
    const queued = pending.get(s.id);
    if (queued) {
      queued.push(req);
      return { accepted: true };
    }
    const p = meter.contextPressure(s);
    const used = p["projectedTokens"] ?? p["pressureTokens"];
    if (
      used === undefined ||
      !(typeof p["contextWindow"] === "number" && p["contextWindow"] > 0) ||
      used < p["contextWindow"] * settings().rotateAt
    )
      return orig(req, signal);
    const agent = svc<{ get(id: string): unknown }>("agents")?.get(s.id);
    const presets = svc<{
      composedPreset?(c: unknown): string | undefined;
      serviceFor?(a: unknown, n: string): unknown;
    }>("agentPresets");
    const composed =
      isRecord(agent) && agent["ctx"] !== undefined
        ? tryOr(() => presets?.composedPreset?.(agent["ctx"])) || undefined
        : undefined;
    const ev = scanEvents(s, rotatedAt.get(s.id));
    if ((composed ?? ev.preset) !== presetId || agent == null || !ev.closed || !ev.advanced)
      return orig(req, signal);
    const comp = tryOr(() => presets?.serviceFor?.(agent, "compaction"));
    if (!hasMethod<Compaction>(comp, "compactNow")) {
      logger.warn(
        `nano-flow: rotation skipped for "${s.id}": this preset exposes no compaction service`,
      );
      return orig(req, signal);
    }
    pending.set(s.id, []);
    void runRotation(s, req, agent, comp, deps);
    return { accepted: true };
  };

  ctrl.prompt = wrapped;
  return () => {
    if (ctrl.prompt === wrapped) ctrl.prompt = prev;
  };
};
