import { Context, getTraceable } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createHarness,
  flushMicrotasks,
  makeSession,
  promptLabel,
  readyAgent,
  textOf,
  type EventSnap,
} from "./rotate.test-support.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rotate.ts queue serialization", () => {
  it("arms during a running turn, waits for idle, then runs pre -> compact -> post before releasing held prompts", async () => {
    const h = createHarness();
    const events: EventSnap[] = [
      { type: "turn/start", seq: 1, data: { turn: 1 } },
      { type: "assistant/message", seq: 2 },
    ];
    const session = makeSession("s-rot", events);
    h.sessionsMap.set("s-rot", session);
    let releaseIdle!: () => void;
    const idle = new Promise<void>((resolve): void => {
      releaseIdle = resolve;
    });
    const whenIdle = vi.fn(() => idle);
    h.agentsMap.set("s-rot", { ctx: {}, whenIdle });
    const order: string[] = [];
    h.origPrompt.mockImplementation(async (req, sig) => {
      order.push(promptLabel(req) + ":aborted=" + String(sig.aborted));
      return { accepted: true };
    });

    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();
    expect(whenIdle).toHaveBeenCalledTimes(1);

    const callerA = { tag: "caller-a" };
    const heldA = {
      mode: "queue",
      sessionId: "s-rot",
      requestId: "held-a",
      content: [{ type: "text", text: "USER_A" }],
    };
    const heldB = {
      mode: "queue",
      sessionId: "s-rot",
      requestId: "held-b",
      content: [{ type: "text", text: "USER_B" }],
    };
    let aState = "pending";
    const promiseA = h.ctrl.prompt.call(callerA, heldA, new AbortController().signal);
    promiseA.then(
      () => (aState = "accepted"),
      () => (aState = "rejected"),
    );
    const promiseB = h.ctrl.prompt(heldB, new AbortController().signal);
    await flushMicrotasks();
    expect(aState).toBe("pending");
    expect(h.origPrompt).not.toHaveBeenCalled();

    releaseIdle();
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    const preReq = h.origPrompt.mock.calls[0]![0];
    expect(preReq["requestId"]).not.toBe("held-a");
    expect(textOf(preReq)).toContain("（轮转前检查点）");

    h.emit({ id: "other" }, { type: "turn/end", data: { turn: 9 } });
    h.emit({ id: "s-rot" }, { type: "turn/end", data: { turn: 1 } });
    await flushMicrotasks();
    expect(h.compactNow).not.toHaveBeenCalled();
    events.push({ type: "turn/end", seq: 3, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    expect(h.compactNow).toHaveBeenCalledTimes(1);
    expect(whenIdle).toHaveBeenCalledTimes(2);
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    expect(textOf(h.origPrompt.mock.calls[1]![0])).toContain("（轮转后恢复）");

    events.push({ type: "turn/end", seq: 4, data: { turn: 3 } });
    h.emit(session, { type: "turn/end", data: { turn: 3 } });
    await expect(promiseA).resolves.toEqual({ accepted: true });
    await expect(promiseB).resolves.toEqual({ accepted: true });
    expect(aState).toBe("accepted");
    expect(h.origPrompt).toHaveBeenCalledTimes(4);
    expect(h.origPrompt.mock.calls[2]![0]).toBe(heldA);
    expect(h.origPrompt.mock.calls[3]![0]).toBe(heldB);
    expect(h.origPrompt.mock.contexts[0]).toBe(h.ctrl);
    expect(h.origPrompt.mock.contexts[1]).toBe(h.ctrl);
    expect(h.origPrompt.mock.contexts[2]).toBe(callerA);
    expect(order).toEqual([
      "PRE:aborted=false",
      "POST:aborted=false",
      "USER_A:aborted=false",
      "USER_B:aborted=false",
    ]);
    expect(h.warnings).toEqual([]);
  });

  it("lets steer bypass the hold while an automatic rotation is waiting for idle", async () => {
    const h = createHarness();
    const session = makeSession("s-steer", []);
    h.sessionsMap.set("s-steer", session);
    let releaseIdle!: () => void;
    const idle = new Promise<void>((resolve): void => {
      releaseIdle = resolve;
    });
    h.agentsMap.set("s-steer", { ctx: {}, whenIdle: vi.fn(() => idle) });
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    const steer = { mode: "steer", sessionId: "s-steer", content: [{ type: "text", text: "NOW" }] };
    await expect(h.ctrl.prompt(steer, new AbortController().signal)).resolves.toEqual({
      accepted: true,
    });
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(h.origPrompt.mock.calls[0]![0]).toBe(steer);
    releaseIdle();
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    expect(textOf(h.origPrompt.mock.calls[1]![0])).toContain("（轮转前检查点）");
    h.detach();
    await flushMicrotasks();
  });

  it("drains user prompts in FIFO order and captures requests arriving while release is in flight", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const session = makeSession("s-fifo", events);
    h.sessionsMap.set("s-fifo", session);
    h.agentsMap.set("s-fifo", readyAgent());
    const released: string[] = [];
    let releaseFirstGate: (() => void) | undefined;
    h.origPrompt.mockImplementation(async (req) => {
      const text = textOf(req);
      released.push(
        text.startsWith("（轮转前") ? "PRE" : text.startsWith("（轮转后") ? "POST" : text,
      );
      if (text.startsWith("MSG_0")) {
        await new Promise<void>((resolve) => {
          releaseFirstGate = resolve;
        });
      }
      return { accepted: true };
    });
    const send = (text: string) =>
      h.ctrl.prompt(
        { mode: "queue", sessionId: "s-fifo", content: [{ type: "text", text }] },
        new AbortController().signal,
      );
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    const p0 = send("MSG_0");
    const p1 = send("MSG_1");
    const p2 = send("MSG_2");
    await flushMicrotasks();
    expect(released).toEqual(["PRE"]);

    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 3, data: { turn: 3 } });
    h.emit(session, { type: "turn/end", data: { turn: 3 } });
    await flushMicrotasks();
    expect(released).toEqual(["PRE", "POST", "MSG_0"]);
    const p3 = send("MSG_3");
    await flushMicrotasks();
    expect(released).toEqual(["PRE", "POST", "MSG_0"]);
    releaseFirstGate?.();
    for (const result of await Promise.all([p0, p1, p2, p3]))
      expect(result).toEqual({ accepted: true });
    expect(released).toEqual(["PRE", "POST", "MSG_0", "MSG_1", "MSG_2", "MSG_3"]);
  });

  it("settles a held request with the host rejection instead of returning accepted early", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const session = makeSession("s-reject", events);
    h.sessionsMap.set("s-reject", session);
    h.agentsMap.set("s-reject", readyAgent());
    h.origPrompt.mockImplementation(async (req) => {
      if (textOf(req) === "BAD") throw new Error("session/agent-busy: bad attachment");
      return { accepted: true };
    });
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    const bad = { mode: "queue", sessionId: "s-reject", content: [{ type: "text", text: "BAD" }] };
    let outcome = "pending";
    const heldResult = h.ctrl.prompt(bad, new AbortController().signal);
    heldResult.then(
      () => (outcome = "accepted"),
      () => (outcome = "rejected"),
    );
    await flushMicrotasks();
    expect(outcome).toBe("pending");
    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 3, data: { turn: 3 } });
    h.emit(session, { type: "turn/end", data: { turn: 3 } });
    await expect(heldResult).rejects.toThrow("session/agent-busy: bad attachment");
    expect(outcome).toBe("rejected");
    expect(h.warnings.some((w) => w.includes("rotation release failed"))).toBe(true);
    expect(h.origPrompt).toHaveBeenCalledTimes(3);
  });

  it("rejects already-aborted and waiting cancelled requests without ever delivering them", async () => {
    const h = createHarness();
    const events: EventSnap[] = [];
    const session = makeSession("s-abort", events);
    h.sessionsMap.set("s-abort", session);
    let releaseIdle!: () => void;
    const idle = new Promise<void>((resolve): void => {
      releaseIdle = resolve;
    });
    h.agentsMap.set("s-abort", { ctx: {}, whenIdle: vi.fn(() => idle) });
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();

    const reasonBefore = new Error("already cancelled");
    const acBefore = new AbortController();
    acBefore.abort(reasonBefore);
    const beforeReq = {
      mode: "queue",
      sessionId: "s-abort",
      content: [{ type: "text", text: "ABORTED_BEFORE" }],
    };
    await expect(h.ctrl.prompt(beforeReq, acBefore.signal)).rejects.toBe(reasonBefore);

    const reasonDuring = new Error("cancelled while waiting");
    const acDuring = new AbortController();
    const duringReq = {
      mode: "queue",
      sessionId: "s-abort",
      content: [{ type: "text", text: "ABORTED_DURING" }],
    };
    let state = "pending";
    const duringResult = h.ctrl.prompt(duringReq, acDuring.signal);
    duringResult.then(
      () => (state = "accepted"),
      () => (state = "rejected"),
    );
    await flushMicrotasks();
    expect(state).toBe("pending");
    acDuring.abort(reasonDuring);
    await expect(duringResult).rejects.toBe(reasonDuring);
    expect(state).toBe("rejected");
    expect(h.origPrompt).not.toHaveBeenCalled();

    releaseIdle();
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    events.push({ type: "turn/end", seq: 1, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 2, data: { turn: 3 } });
    h.emit(session, { type: "turn/end", data: { turn: 3 } });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    expect(h.origPrompt.mock.calls.map(([req]) => textOf(req))).toEqual([
      expect.stringContaining("（轮转前检查点）"),
      expect.stringContaining("（轮转后恢复）"),
    ]);
    expect(h.warnings).toEqual([]);
  });

  it("aborts cleanup on detach, unsubscribes, and releases held prompts with their caller signal", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const session = makeSession("s-detach", events);
    h.sessionsMap.set("s-detach", session);
    h.agentsMap.set("s-detach", readyAgent());
    const ac = new AbortController();
    const held = {
      mode: "queue",
      sessionId: "s-detach",
      content: [{ type: "text", text: "HELD_DETACH" }],
    };
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    const result = h.ctrl.prompt(held, ac.signal);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    h.detach();
    h.detach();
    await expect(result).resolves.toEqual({ accepted: true });
    expect(h.subscriptions.size).toBe(0);
    expect(h.changeCount()).toBe(0);
    expect(h.settingsChangeCount()).toBe(0);
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    expect(h.origPrompt.mock.calls[1]![0]).toBe(held);
    expect(h.origPrompt.mock.calls[1]![1]).toBe(ac.signal);
    expect(h.warnings).toEqual([]);
  });

  it("preserves each traceable caller invocation identity across the wait", async () => {
    const h = createHarness({ proxy: true });
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const session = makeSession("s-identity", events);
    h.sessionsMap.set("s-identity", session);
    h.agentsMap.set("s-identity", readyAgent());
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    const callerA = getTraceable(new Context().extend({ invocation: "req-A" }), h.ctrl);
    const callerB = getTraceable(new Context().extend({ invocation: "req-B" }), h.ctrl);
    const reqA = { mode: "queue", sessionId: "s-identity", content: [{ type: "text", text: "A" }] };
    const reqB = { mode: "queue", sessionId: "s-identity", content: [{ type: "text", text: "B" }] };
    const pA = callerA.prompt(reqA, new AbortController().signal);
    const pB = callerB.prompt(reqB, new AbortController().signal);
    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 3, data: { turn: 3 } });
    h.emit(session, { type: "turn/end", data: { turn: 3 } });
    await expect(pA).resolves.toEqual({ accepted: true });
    await expect(pB).resolves.toEqual({ accepted: true });
    expect(h.origPrompt.mock.contexts[2]).toMatchObject({ ctx: { invocation: "req-A" } });
    expect(h.origPrompt.mock.contexts[3]).toMatchObject({ ctx: { invocation: "req-B" } });
    expect(h.origPrompt.mock.calls[2]![0]).toBe(reqA);
    expect(h.origPrompt.mock.calls[3]![0]).toBe(reqB);
  });
});
