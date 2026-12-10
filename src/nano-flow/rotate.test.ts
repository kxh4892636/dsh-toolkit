import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, NANO_FLOW_PRESET_ID } from "../contract.js";
import { attachRotation, type RotationSession } from "./rotate.js";

type Listener = (session: unknown, event: unknown) => void;
type EventSnap = { readonly type: string; readonly seq?: number; readonly data?: unknown };

const flushMicrotasks = async (rounds = 8): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

const createHarness = (opts?: {
  rotateAt?: number;
  presetId?: string;
  omitCtrl?: boolean;
  nonFnPrompt?: boolean;
  omitMeter?: boolean;
  omitSubscribe?: boolean;
}) => {
  const listeners = new Set<Listener>();
  const subscribe = (l: Listener): (() => void) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  };
  const emit = (session: unknown, event: unknown): void => {
    for (const l of Array.from(listeners)) l(session, event);
  };

  const warnings: string[] = [];
  const origPrompt = vi.fn(
    async (_req: Record<string, unknown>, _sig: AbortSignal): Promise<{ accepted: boolean }> => ({
      accepted: true,
    }),
  );

  const ctrl = opts?.nonFnPrompt
    ? ({ prompt: "not-a-fn" } as unknown as {
        prompt: (req: Record<string, unknown>, sig: AbortSignal) => Promise<{ accepted: boolean }>;
      })
    : { prompt: origPrompt };

  const pressureFn = vi.fn((_s: RotationSession): Record<string, number | undefined> => ({
    projectedTokens: 600,
    contextWindow: 1000,
  }));
  const meter = { contextPressure: pressureFn };

  const compactNow = vi.fn(async (_agent: unknown, _sig: AbortSignal): Promise<unknown> => ({}));
  const composedPreset = vi.fn((_ctx: unknown): string | undefined => NANO_FLOW_PRESET_ID);
  const serviceFor = vi.fn((_agent: unknown, name: string): unknown =>
    name === "compaction" ? { compactNow } : undefined,
  );
  const agentsMap = new Map<string, unknown>();
  const sessionsMap = new Map<string, RotationSession>();

  const serviceTable: Record<string, unknown> = {
    ...(opts?.omitCtrl ? {} : { sessionController: ctrl }),
    ...(opts?.omitMeter ? {} : { tokenMeter: meter }),
    agents: { get: (id: string) => agentsMap.get(id) },
    agentPresets: { composedPreset, serviceFor },
  };

  const settings = () => ({
    ...DEFAULT_NANO_FLOW_SETTINGS,
    rotateAt: opts?.rotateAt ?? 0.55,
  });

  const detach = attachRotation({
    services: { get: (k: string) => serviceTable[k] },
    logger: { warn: (m: string) => warnings.push(m) },
    settings,
    sessionOf: (id: string) => sessionsMap.get(id),
    ...(opts?.presetId !== undefined ? { presetId: opts.presetId } : {}),
    ...(opts?.omitSubscribe ? {} : { subscribe }),
  });

  return {
    ctrl,
    origPrompt,
    pressureFn,
    compactNow,
    composedPreset,
    serviceFor,
    agentsMap,
    sessionsMap,
    warnings,
    listeners,
    emit,
    detach,
  };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rotate.ts", () => {
  it("returns no-op disposer when required services or subscribe are missing", () => {
    const cases = [
      createHarness({ omitCtrl: true }),
      createHarness({ nonFnPrompt: true }),
      createHarness({ omitMeter: true }),
      createHarness({ omitSubscribe: true }),
    ];
    for (const h of cases) {
      expect(() => h.detach()).not.toThrow();
    }
  });

  it("restores ctrl.prompt on detach only when still owned by wrapped handler", () => {
    const h = createHarness();
    expect(h.ctrl.prompt).not.toBe(h.origPrompt);
    h.detach();
    expect(h.ctrl.prompt).toBe(h.origPrompt);

    // 若外部已替换 ctrl.prompt，卸载不应覆盖外部包装
    const h2 = createHarness();
    const external = vi.fn(async () => ({ accepted: true }));
    h2.ctrl.prompt = external;
    h2.detach();
    expect(h2.ctrl.prompt).toBe(external);
  });

  it("takes O(1) fast path without scanning events for ineligible prompts or below-threshold pressure", async () => {
    const h = createHarness({ rotateAt: 0.55 });
    const snapshotSpy = vi.fn((): readonly EventSnap[] => []);

    const normalSession: RotationSession = {
      id: "s-normal",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: snapshotSpy,
    };
    const subagentSession: RotationSession = {
      id: "s-sub",
      header: { origin: "subagent", agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: snapshotSpy,
    };
    const nestedSession: RotationSession = {
      id: "s-nested",
      header: { delegationDepth: 1, agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: snapshotSpy,
    };
    h.sessionsMap.set("s-normal", normalSession);
    h.sessionsMap.set("s-sub", subagentSession);
    h.sessionsMap.set("s-nested", nestedSession);
    h.agentsMap.set("s-normal", { ctx: {} });

    const ac = new AbortController();

    // 1. 非 queue 模式 / 缺 sessionId / 找不到 session / subagent / delegationDepth > 0
    await h.ctrl.prompt({ mode: "steer", sessionId: "s-normal" }, ac.signal);
    await h.ctrl.prompt({ mode: "queue", sessionId: 123 }, ac.signal);
    await h.ctrl.prompt({ mode: "queue", sessionId: "missing" }, ac.signal);
    await h.ctrl.prompt({ mode: "queue", sessionId: "s-sub" }, ac.signal);
    await h.ctrl.prompt({ mode: "queue", sessionId: "s-nested" }, ac.signal);

    // 2. 压力未超阈值、缺 token 数值或 contextWindow 为 0
    h.pressureFn.mockReturnValueOnce({ projectedTokens: 549, contextWindow: 1000 });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s-normal" }, ac.signal);

    h.pressureFn.mockReturnValueOnce({ contextWindow: 1000 });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s-normal" }, ac.signal);

    h.pressureFn.mockReturnValueOnce({ pressureTokens: 800, contextWindow: 0 });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s-normal" }, ac.signal);

    h.pressureFn.mockReturnValueOnce({ projectedTokens: 10, contextWindow: -1000 });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s-normal" }, ac.signal);

    // 全部走 O(1) 快路径，零事件扫描
    expect(snapshotSpy).not.toHaveBeenCalled();
    expect(h.origPrompt).toHaveBeenCalledTimes(9);
  });

  it("identifies preset via composedPreset or fallback event/header scan and skips invalid states", async () => {
    const h = createHarness();
    const ac = new AbortController();

    // 1. composedPreset 返回其他预设 -> 跳过
    const s1: RotationSession = {
      id: "s1",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => [{ type: "turn/end", seq: 1, data: { turn: 1 } }],
    };
    h.sessionsMap.set("s1", s1);
    h.agentsMap.set("s1", { ctx: { tag: "c1" } });
    h.composedPreset.mockReturnValueOnce("other-preset");
    await h.ctrl.prompt({ mode: "queue", sessionId: "s1" }, ac.signal);
    expect(h.origPrompt).toHaveBeenCalledTimes(1);

    // 2. 轮次未关闭（最后是 turn/start）-> 跳过
    const s2: RotationSession = {
      id: "s2",
      snapshotEvents: () => [
        { type: "turn/start", seq: 1, data: { turn: 1 } },
        { type: "turn/end", seq: 2, data: { turn: 1 } },
        { type: "turn/start", seq: 3, data: { turn: 2 } },
      ],
    };
    h.sessionsMap.set("s2", s2);
    h.agentsMap.set("s2", { ctx: {} });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s2" }, ac.signal);
    expect(h.origPrompt).toHaveBeenCalledTimes(2);

    // 3. agent 为空 -> 跳过
    h.agentsMap.delete("s2");
    h.sessionsMap.set("s2", {
      id: "s2",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => [],
    });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s2" }, ac.signal);
    expect(h.origPrompt).toHaveBeenCalledTimes(3);

    // 4. composedPreset 抛错 -> 回退扫描 agent-preset/selected 事件覆盖 header.agentPreset
    const s3Events: EventSnap[] = [
      { type: "agent-preset/selected", seq: 1, data: { agentPreset: "" } },
      { type: "agent-preset/selected", seq: 2, data: { agentPreset: "non-nano" } },
      { type: "turn/end", seq: 3, data: { turn: 1 } },
    ];
    h.sessionsMap.set("s3", {
      id: "s3",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => s3Events,
    });
    h.agentsMap.set("s3", { ctx: {} });
    h.composedPreset.mockImplementationOnce(() => {
      throw new Error("composedPreset failed");
    });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s3" }, ac.signal);
    expect(h.origPrompt).toHaveBeenCalledTimes(4);

    // 5. serviceFor 缺失 compactNow（或抛错）时 warn 并放行原消息
    h.sessionsMap.set("s4", {
      id: "s4",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => {
        throw new Error("snapshot boom");
      },
    });
    h.agentsMap.set("s4", { noCtx: true });
    h.serviceFor.mockImplementationOnce(() => {
      throw new Error("no compaction");
    });
    await h.ctrl.prompt({ mode: "queue", sessionId: "s4" }, ac.signal);
    expect(h.origPrompt).toHaveBeenCalledTimes(5);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain("this preset exposes no compaction service");
  });

  it("executes 4-step detached rotation, blocks concurrent re-entry, and requires new assistant output before next rotation", async () => {
    const h = createHarness({ rotateAt: 0.55 });
    const events: EventSnap[] = [
      { type: "agent-preset/selected", seq: 1, data: { agentPreset: NANO_FLOW_PRESET_ID } },
      { type: "turn/start", seq: 2, data: { turn: 1 } },
      { type: "assistant/message", seq: 3 },
      { type: "turn/end", seq: 4, data: { turn: 1 } },
    ];
    const session: RotationSession = {
      id: "s-rot",
      snapshotEvents: () => events,
    };
    const agent = { id: "agent-rot" };
    h.sessionsMap.set("s-rot", session);
    h.agentsMap.set("s-rot", agent);
    // 测试 pressureTokens 回退与恰好等于阈值的边界（550 === 1000 * 0.55）
    h.pressureFn.mockReturnValue({ pressureTokens: 550, contextWindow: 1000 });
    h.composedPreset.mockReturnValue(undefined);

    const steps: string[] = [];
    h.origPrompt.mockImplementation(async (req, sig) => {
      const content = req["content"] as Array<{ text?: string }> | undefined;
      const text = content?.[0]?.text ?? "";
      steps.push("prompt:" + text.slice(0, 8) + ":aborted=" + String(sig.aborted));
      return { accepted: true };
    });
    h.compactNow.mockImplementation(async (_ag, sig) => {
      steps.push("compact:aborted=" + String(sig.aborted));
      return {};
    });

    const callerAc = new AbortController();
    const origReq = {
      mode: "queue",
      sessionId: "s-rot",
      requestId: "req-user-1",
      content: [{ type: "text", text: "USER_ORIGINAL" }],
    };

    // 触发轮转：同步返回 accepted: true
    const firstRes = await h.ctrl.prompt(origReq, callerAc.signal);
    expect(firstRes).toEqual({ accepted: true });
    // 即使调用方立即 abort，后台脱手轮转仍继续
    callerAc.abort(new Error("caller disconnected"));

    await flushMicrotasks();
    // 步骤 1 已发出写盘轮（新 requestId）
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    const preReq = h.origPrompt.mock.calls[0]![0];
    expect(preReq["requestId"]).not.toBe("req-user-1");

    // 轮转期间到达的同会话 queue 消息入 FIFO 队列，不插队穿透
    const concurrentReq = {
      mode: "queue",
      sessionId: "s-rot",
      content: [{ type: "text", text: "CONCURRENT" }],
    };
    const concurrentRes = await h.ctrl.prompt(concurrentReq, new AbortController().signal);
    expect(concurrentRes).toEqual({ accepted: true });
    expect(h.origPrompt).toHaveBeenCalledTimes(1);

    // 噪音事件（其他会话、非 turn/end、旧 turn <= 1）不会提前放行步骤 1
    h.emit({ id: "other" }, { type: "turn/end", data: { turn: 2 } });
    h.emit({ id: "s-rot" }, { type: "assistant/message", data: { turn: 2 } });
    h.emit({ id: "s-rot" }, { type: "turn/end", data: { turn: 1 } });
    await flushMicrotasks();
    expect(h.compactNow).not.toHaveBeenCalled();

    // 推送步骤 1 的 turn/end(turn=2) -> 进入步骤 2 compactNow -> 步骤 3 恢复轮
    events.push({ type: "turn/end", seq: 5, data: { turn: 2 } });
    h.emit({ id: "s-rot" }, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    expect(h.compactNow).toHaveBeenCalledTimes(1);
    expect(h.origPrompt).toHaveBeenCalledTimes(2);

    // 推送步骤 3 的 turn/end（无 numeric turn 也可收尾）-> 依次放行原消息与排队消息
    events.push({ type: "turn/end", seq: 6, data: {} });
    h.emit({ id: "s-rot" }, { type: "turn/end", data: {} });
    await flushMicrotasks();

    expect(h.origPrompt).toHaveBeenCalledTimes(4);
    expect(h.origPrompt.mock.calls[2]![0]).toBe(origReq);
    expect(h.origPrompt.mock.calls[3]![0]).toBe(concurrentReq);
    expect(steps).toEqual([
      "prompt:（轮转前检查点）:aborted=false",
      "compact:aborted=false",
      "prompt:（轮转后恢复）读:aborted=false",
      "prompt:USER_ORI:aborted=false",
      "prompt:CONCURRE:aborted=false",
    ]);
    expect(h.warnings).toEqual([]);

    // 轮转后无新 assistant/message（seq <= 6）-> 跳过，直接穿透 origPrompt
    await h.ctrl.prompt(
      { mode: "queue", sessionId: "s-rot", content: [{ type: "text", text: "NO_NEW_OUTPUT" }] },
      new AbortController().signal,
    );
    expect(h.origPrompt).toHaveBeenCalledTimes(5);
    expect(h.compactNow).toHaveBeenCalledTimes(1);

    // 出现 seq > 6 的新 assistant/message 后 -> 允许再次轮转
    events.push({ type: "assistant/message", seq: 7 });
    const res2 = await h.ctrl.prompt(
      { mode: "queue", sessionId: "s-rot", content: [{ type: "text", text: "SECOND_ROT" }] },
      new AbortController().signal,
    );
    expect(res2).toEqual({ accepted: true });
    await flushMicrotasks();
    // 收尾第二次轮转，避免残留未决 timer
    h.emit({ id: "s-rot" }, { type: "turn/end", data: { turn: 10 } });
    await flushMicrotasks();
    h.emit({ id: "s-rot" }, { type: "turn/end", data: { turn: 11 } });
    await flushMicrotasks();
    expect(h.compactNow).toHaveBeenCalledTimes(2);
    expect(h.listeners.size).toBe(0);
  });

  it("warns and still releases original message when pre-compact, compaction, post-compact, or release fails", async () => {
    const h = createHarness();
    const session: RotationSession = {
      id: "s-err",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => [{ type: "turn/end", seq: 1, data: { turn: 1 } }],
    };
    h.sessionsMap.set("s-err", session);
    h.agentsMap.set("s-err", { ctx: {} });

    // 场景 A：pre-compact 返回 accepted: false -> 跳过 compactNow，post-compact 抛错 -> 仍放行原消息
    const reqA = {
      mode: "queue",
      sessionId: "s-err",
      content: [{ type: "text", text: "MSG_A" }],
    };
    h.origPrompt
      .mockResolvedValueOnce({ accepted: false }) // pre-compact
      .mockRejectedValueOnce(new Error("post boom")) // post-compact
      .mockResolvedValueOnce({ accepted: true }); // release orig

    await h.ctrl.prompt(reqA, new AbortController().signal);
    await flushMicrotasks(12);

    expect(h.compactNow).not.toHaveBeenCalled();
    expect(h.origPrompt).toHaveBeenCalledTimes(3);
    expect(h.origPrompt.mock.calls[2]![0]).toBe(reqA);
    expect(
      h.warnings.some((w) => w.includes("pre-compact turn failed: turn was not accepted")),
    ).toBe(true);
    expect(h.warnings.some((w) => w.includes("post-compact turn failed: post boom"))).toBe(true);

    // 场景 B：compactNow 抛带 code 的错误 & 放行原消息也抛错 -> 均仅 warn 不冒泡
    const h2 = createHarness();
    h2.sessionsMap.set("s-err2", {
      id: "s-err2",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => [{ type: "turn/end", seq: 2, data: { turn: 1 } }],
    });
    h2.agentsMap.set("s-err2", { ctx: {} });
    const codedErr = Object.assign(new Error("ctx too small"), { code: "E_COMPACT" });
    h2.compactNow.mockRejectedValueOnce(codedErr);
    h2.origPrompt
      .mockResolvedValueOnce({ accepted: true }) // pre
      .mockResolvedValueOnce({ accepted: true }) // post
      .mockRejectedValueOnce(new Error("release boom")); // release

    await h2.ctrl.prompt(
      { mode: "queue", sessionId: "s-err2", content: [{ type: "text", text: "MSG_B" }] },
      new AbortController().signal,
    );
    await flushMicrotasks();
    h2.emit({ id: "s-err2" }, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    h2.emit({ id: "s-err2" }, { type: "turn/end", data: { turn: 3 } });
    await flushMicrotasks(12);

    expect(
      h2.warnings.some((w) => w.includes("rotation compaction failed (E_COMPACT): ctx too small")),
    ).toBe(true);
    expect(h2.warnings.some((w) => w.includes("rotation release failed: release boom"))).toBe(true);

    // 场景 C：compactNow 抛无 code 的普通错误（覆盖无 code 分支）
    const h3 = createHarness();
    h3.sessionsMap.set("s-err3", {
      id: "s-err3",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => [{ type: "turn/end", seq: 1, data: { turn: 1 } }],
    });
    h3.agentsMap.set("s-err3", { ctx: {} });
    h3.compactNow.mockRejectedValueOnce("plain-failure");
    await h3.ctrl.prompt(
      { mode: "queue", sessionId: "s-err3", content: [{ type: "text", text: "MSG_C" }] },
      new AbortController().signal,
    );
    await flushMicrotasks();
    h3.emit({ id: "s-err3" }, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    h3.emit({ id: "s-err3" }, { type: "turn/end", data: { turn: 3 } });
    await flushMicrotasks(12);
    expect(h3.warnings.some((w) => w.includes("rotation compaction failed: plain-failure"))).toBe(
      true,
    );
  });

  it("times out waiting for turn/end after 10 minutes, warns, and still releases original message", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    h.sessionsMap.set("s-timeout", {
      id: "s-timeout",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => [{ type: "turn/end", seq: 1, data: { turn: 1 } }],
    });
    h.agentsMap.set("s-timeout", { ctx: {} });

    const req = {
      mode: "queue",
      sessionId: "s-timeout",
      content: [{ type: "text", text: "MSG_TIMEOUT" }],
    };
    await h.ctrl.prompt(req, new AbortController().signal);

    // 推进 10 分钟令 pre-compact 超时
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    // 再推进 10 分钟令 post-compact 超时
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);

    expect(h.compactNow).not.toHaveBeenCalled();
    expect(h.warnings.filter((w) => w.includes("no turn/end within 600000 ms"))).toHaveLength(2);
    // 原消息依然被放行
    expect(h.origPrompt).toHaveBeenCalledTimes(3);
    expect(h.origPrompt.mock.calls[2]![0]).toBe(req);
  });

  it("drains multiple queue messages arriving during rotation and release in strict FIFO order", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    h.sessionsMap.set("s-fifo", {
      id: "s-fifo",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => events,
    });
    h.agentsMap.set("s-fifo", { ctx: {} });

    const released: string[] = [];
    let releaseFirstGate: (() => void) | undefined;
    h.origPrompt.mockImplementation(async (req) => {
      const text = (
        (req["content"] as Array<{ text?: string }> | undefined)?.[0]?.text ?? ""
      ).slice(0, 6);
      released.push(text);
      if (text === "MSG_0") {
        await new Promise<void>((r) => {
          releaseFirstGate = r;
        });
      }
      return { accepted: true };
    });

    const send = (text: string) =>
      h.ctrl.prompt(
        { mode: "queue", sessionId: "s-fifo", content: [{ type: "text", text }] },
        new AbortController().signal,
      );

    expect(await send("MSG_0")).toEqual({ accepted: true });
    expect(await send("MSG_1")).toEqual({ accepted: true });
    expect(await send("MSG_2")).toEqual({ accepted: true });
    await flushMicrotasks();
    expect(released).toEqual(["（轮转前检查"]);

    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit({ id: "s-fifo" }, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 3, data: { turn: 3 } });
    h.emit({ id: "s-fifo" }, { type: "turn/end", data: { turn: 3 } });
    await flushMicrotasks();

    // 正在异步放行 MSG_0 时又来一条 MSG_3 -> 仍进入 FIFO 尾而不漏放
    expect(released).toEqual(["（轮转前检查", "（轮转后恢复", "MSG_0"]);
    expect(await send("MSG_3")).toEqual({ accepted: true });
    releaseFirstGate?.();
    await flushMicrotasks(12);

    expect(released).toEqual(["（轮转前检查", "（轮转后恢复", "MSG_0", "MSG_1", "MSG_2", "MSG_3"]);
  });
});
