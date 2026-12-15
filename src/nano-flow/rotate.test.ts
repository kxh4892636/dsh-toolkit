import { Context, getTraceable, symbols } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, NANO_FLOW_PRESET_ID } from "../contract.js";
import { attachRotation } from "./rotate.js";
import {
  createHarness,
  flushMicrotasks,
  makeSession,
  readyAgent,
  textOf,
  type EventSnap,
} from "./rotate.test-support.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("rotate.ts pressure trigger", () => {
  it("returns no-op disposer when required services, prompt, or projection feed are missing", () => {
    const cases = [
      createHarness({ omitCtrl: true }),
      createHarness({ nonFnPrompt: true }),
      createHarness({ omitMeter: true }),
      createHarness({ omitSubscribe: true }),
      createHarness({ omitProjections: true }),
      createHarness({ omitOnChanged: true }),
    ];
    for (const h of cases) expect(() => h.detach()).not.toThrow();
  });

  it("restores ctrl.prompt and unsubscribes feeds on detach only while still owning the prompt", () => {
    const h = createHarness();
    expect(h.ctrl.prompt).not.toBe(h.origPrompt);
    expect(h.settingsChangeCount()).toBe(1);
    h.detach();
    expect(h.ctrl.prompt).toBe(h.origPrompt);
    expect(h.changeCount()).toBe(0);
    expect(h.settingsChangeCount()).toBe(0);
    expect(h.subscriptions.size).toBe(0);

    const h2 = createHarness();
    const external = vi.fn(async () => ({ accepted: true }));
    h2.ctrl.prompt = external;
    h2.detach();
    expect(h2.ctrl.prompt).toBe(external);
    expect(h2.changeCount()).toBe(0);
    expect(h2.settingsChangeCount()).toBe(0);
  });

  it.each([true, false])("restores Cordis prompt ownership (own=%s)", (own: boolean): void => {
    const prompt = vi.fn();
    const raw = { [symbols.tracker]: {}, ...(own ? { prompt } : {}) };
    if (!own) Object.setPrototypeOf(raw, { prompt });
    const proxy = getTraceable(new Context(), raw);
    expect(proxy.prompt).not.toBe(proxy.prompt);
    const before = Object.getOwnPropertyDescriptor(raw, "prompt");
    const stop = attachRotation({
      services: {
        get: (k: string): unknown =>
          k === "sessionController"
            ? proxy
            : k === "sessionProjections"
              ? {
                  getProjections: () => ({ values: {} }),
                  onChanged: () => () => {},
                }
              : {},
      },
      logger: { warn: vi.fn() },
      settings: () => DEFAULT_NANO_FLOW_SETTINGS,
      sessionOf: () => undefined,
      subscribe: () => vi.fn(),
    });
    expect(raw.prompt).not.toBe(prompt);
    stop();
    expect(Object.getOwnPropertyDescriptor(raw, "prompt")).toEqual(before);
    expect(raw.prompt).toBe(prompt);
  });

  it("does not rotate when pressure is below threshold, missing, or has no valid context window", async () => {
    const h = createHarness({ pressure: undefined });
    const session = makeSession("s-low", []);
    h.sessionsMap.set("s-low", session);
    h.agentsMap.set("s-low", readyAgent());

    h.emitPressure(session, { projectedTokens: 549, pressureTokens: 900, contextWindow: 1000 });
    h.getProjections.mockReturnValueOnce({ values: {} });
    h.pressureFn.mockReturnValueOnce({ pressureTokens: 550, contextWindow: 0 });
    h.emitPressure(session);
    h.pressureFn.mockReturnValueOnce({ pressureTokens: 550, contextWindow: -1 });
    h.emitPressure(session);
    h.getProjections.mockReturnValueOnce({ values: {} });
    h.pressureFn.mockReturnValueOnce({});
    h.emitPressure(session);
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();
  });

  it("triggers on pressure updates without a prompt and honors projectedTokens priority and meter fallback", async () => {
    const h = createHarness({ rotateAt: 0.55 });
    const session = makeSession("s-edge", [{ type: "turn/end", seq: 1, data: { turn: 1 } }]);
    h.sessionsMap.set("s-edge", session);
    h.agentsMap.set("s-edge", readyAgent());
    h.getProjections.mockReturnValue({ values: {} });
    h.pressureFn.mockReturnValue({ pressureTokens: 550, contextWindow: 1000 });

    h.emitPressure(session);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    const pre = h.origPrompt.mock.calls[0]![0];
    expect(pre["mode"]).toBe("queue");
    expect(pre["sessionId"]).toBe("s-edge");
    expect(textOf(pre)).toContain("（轮转前检查点）");
    expect(textOf(pre)).toContain("即将执行轮转");
    expect(h.origPrompt.mock.contexts[0]).toBe(h.ctrl);
    h.detach();
    await flushMicrotasks();
    expect(h.subscriptions.size).toBe(0);
  });

  it("keeps queue-triggered requests untouched until a pressure change arms rotation", async () => {
    const h = createHarness();
    const session = makeSession("s-idle", []);
    h.sessionsMap.set("s-idle", session);
    const req = { mode: "queue", sessionId: "s-idle", content: [{ type: "text", text: "PLAIN" }] };
    expect(await h.ctrl.prompt(req, new AbortController().signal)).toEqual({ accepted: true });
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(h.origPrompt.mock.calls[0]![0]).toBe(req);
  });

  it("identifies preset via composedPreset or event fallback and skips invalid targets", async () => {
    const h = createHarness({ pressure: { projectedTokens: 600, contextWindow: 1000 } });
    const other = makeSession("s-other", []);
    h.sessionsMap.set("s-other", other);
    h.agentsMap.set("s-other", readyAgent());
    h.composedPreset.mockReturnValueOnce("other-preset");
    h.emitPressure(other);
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();

    const eventPreset = makeSession("s-event", [
      { type: "agent-preset/selected", seq: 1, data: { agentPreset: "" } },
      { type: "agent-preset/selected", seq: 2, data: { agentPreset: NANO_FLOW_PRESET_ID } },
    ]);
    h.sessionsMap.set("s-event", eventPreset);
    h.agentsMap.set("s-event", { ctx: { tag: "fallback" } });
    h.composedPreset.mockImplementationOnce(() => {
      throw new Error("composed failed");
    });
    h.emitPressure(eventPreset);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    h.detach();
    await flushMicrotasks();

    const h2 = createHarness({ pressure: { projectedTokens: 600, contextWindow: 1000 } });
    const broken = {
      id: "s-broken",
      header: { agentPreset: NANO_FLOW_PRESET_ID },
      snapshotEvents: () => {
        throw new Error("snapshot boom");
      },
    };
    h2.sessionsMap.set("s-broken", broken);
    h2.agentsMap.set("s-broken", { noCtx: true });
    h2.serviceFor.mockImplementationOnce(() => {
      throw new Error("no compaction");
    });
    h2.emitPressure(broken);
    await flushMicrotasks();
    expect(h2.origPrompt).not.toHaveBeenCalled();
    expect(h2.warnings).toHaveLength(1);
    expect(h2.warnings[0]).toContain("this preset exposes no compaction service");
  });

  it("ignores subagent and nested delegation sessions", async () => {
    const h = createHarness();
    const sub = makeSession("s-sub", [], { origin: "subagent" });
    const nested = makeSession("s-nested", [], { delegationDepth: 1 });
    h.sessionsMap.set("s-sub", sub);
    h.sessionsMap.set("s-nested", nested);
    h.agentsMap.set("s-sub", readyAgent());
    h.agentsMap.set("s-nested", readyAgent());
    h.emitPressure(sub);
    h.emitPressure(nested);
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();
  });

  it("scans live sessions already above threshold when attaching", async () => {
    const h = createHarness({
      beforeAttach: ({ agentsMap, sessionsMap }) => {
        sessionsMap.set("s-live", makeSession("s-live", []));
        agentsMap.set("s-live", readyAgent());
      },
    });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(textOf(h.origPrompt.mock.calls[0]![0])).toContain("（轮转前检查点）");
  });

  it("rechecks live sessions when rotateAt is lowered", async () => {
    const h = createHarness({
      rotateAt: 0.8,
      pressure: { projectedTokens: 600, contextWindow: 1000 },
    });
    const session = makeSession("s-recheck", []);
    h.sessionsMap.set("s-recheck", session);
    h.agentsMap.set("s-recheck", readyAgent());
    h.emitPressure(session);
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();
    h.changeRotateAt(0.5);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(textOf(h.origPrompt.mock.calls[0]![0])).toContain("（轮转前检查点）");
    h.detach();
    await flushMicrotasks();
  });

  it("does not burn the latch when the agent is missing or compaction recovers while pressure stays high", async () => {
    const h = createHarness({ pressure: { projectedTokens: 600, contextWindow: 1000 } });
    const session = makeSession("s-recover", []);
    h.sessionsMap.set("s-recover", session);
    h.emitPressure(session);
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();

    h.agentsMap.set("s-recover", readyAgent());
    h.serviceFor.mockReturnValue(undefined);
    h.emitPressure(session);
    h.emitPressure(session);
    await flushMicrotasks();
    expect(h.origPrompt).not.toHaveBeenCalled();
    expect(h.warnings).toHaveLength(1);

    h.serviceFor.mockImplementation((_agent: unknown, name: string): unknown =>
      name === "compaction" ? { compactNow: h.compactNow } : undefined,
    );
    h.emitPressure(session);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(textOf(h.origPrompt.mock.calls[0]![0])).toContain("（轮转前检查点）");
    h.detach();
    await flushMicrotasks();
  });

  it("latches after rotation while pressure stays high and unlocks only after a low reading", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const session = makeSession("s-latch", events);
    h.sessionsMap.set("s-latch", session);
    h.agentsMap.set("s-latch", readyAgent());

    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    h.emitPressure(session, { projectedTokens: 100, contextWindow: 1000 });
    h.storePressure(session, { projectedTokens: 600, contextWindow: 1000 });
    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    expect(h.compactNow).toHaveBeenCalledTimes(1);
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    expect(textOf(h.origPrompt.mock.calls[1]![0])).toContain("轮转已结束");
    expect(textOf(h.origPrompt.mock.calls[1]![0])).toContain("继续执行");

    h.emitPressure(session, { projectedTokens: 700, contextWindow: 1000 });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    h.emitPressure(session, { projectedTokens: 549, contextWindow: 1000 });
    h.emitPressure(session, { projectedTokens: 550, contextWindow: 1000 });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(3);
    h.detach();
    await flushMicrotasks();
  });

  it("clears the latch at rotation end when current pressure is below threshold", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const session = makeSession("s-rearm", events);
    h.sessionsMap.set("s-rearm", session);
    h.agentsMap.set("s-rearm", readyAgent());
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    h.emitPressure(session, { projectedTokens: 100, contextWindow: 1000 });
    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(session, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(3);
    h.detach();
    await flushMicrotasks();
  });

  it("keeps a finished high-pressure session latched when other sessions cross threshold later", async () => {
    const h = createHarness();
    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const a = makeSession("s-a", events);
    const b = makeSession("s-b", []);
    const c = makeSession("s-c", []);
    for (const s of [a, b, c]) {
      h.sessionsMap.set(s.id, s);
      h.agentsMap.set(s.id, readyAgent());
    }
    h.agentsMap.set("s-b", { ctx: {}, whenIdle: () => new Promise<void>(() => {}) });
    h.agentsMap.set("s-c", { ctx: {}, whenIdle: () => new Promise<void>(() => {}) });
    h.emitPressure(a);
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(a, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    h.emitPressure(b);
    h.emitPressure(c);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    h.emitPressure(a);
    await flushMicrotasks();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    h.detach();
    await flushMicrotasks();
  });

  it.each([
    ["coded", Object.assign(new Error("ctx too small"), { code: "E_COMPACT" }), "(E_COMPACT)"],
    ["plain", "plain-failure", ""],
  ])(
    "warns on %s compaction failure and release failure without leaking pending state",
    async (_label, failure, code) => {
      const h = createHarness();
      const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
      const session = makeSession("s-compact-fail", events);
      h.sessionsMap.set("s-compact-fail", session);
      h.agentsMap.set("s-compact-fail", readyAgent());
      const held = {
        mode: "queue",
        sessionId: "s-compact-fail",
        content: [{ type: "text", text: "HELD" }],
      };
      h.origPrompt.mockImplementation(async (req) => {
        if (textOf(req) === "HELD") throw new Error("release boom");
        return { accepted: true };
      });
      h.compactNow.mockRejectedValueOnce(failure);
      h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
      await flushMicrotasks();
      expect(h.origPrompt).toHaveBeenCalledTimes(1);
      const heldResult = h.ctrl.prompt(held, new AbortController().signal);
      heldResult.catch(() => {});
      await flushMicrotasks();
      events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
      h.emit(session, { type: "turn/end", data: { turn: 2 } });
      await expect(heldResult).rejects.toThrow("release boom");
      expect(h.origPrompt).toHaveBeenCalledTimes(3);
      expect(
        h.warnings.some((w) => w.includes(`rotation compaction failed${code ? " " + code : ""}: `)),
      ).toBe(true);
      expect(h.warnings.some((w) => w.includes("rotation release failed: release boom"))).toBe(
        true,
      );
    },
  );

  it("times out waiting for an idle agent, warns, and releases held prompts", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const session = makeSession("s-idle-timeout", []);
    h.sessionsMap.set("s-idle-timeout", session);
    h.agentsMap.set("s-idle-timeout", { ctx: {}, whenIdle: () => new Promise<void>(() => {}) });
    const held = {
      mode: "queue",
      sessionId: "s-idle-timeout",
      content: [{ type: "text", text: "H" }],
    };
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    const heldResult = h.ctrl.prompt(held, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await expect(heldResult).resolves.toEqual({ accepted: true });
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(h.origPrompt.mock.calls[0]![0]).toBe(held);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain("rotation idle wait failed: agent idle timeout");
  });

  it("times out pre-compact turn wait after 10 minutes without posting recovery and finishes cleanup", async () => {
    vi.useFakeTimers();
    const h = createHarness();
    const session = makeSession("s-timeout", [{ type: "turn/end", seq: 1, data: { turn: 1 } }]);
    h.sessionsMap.set("s-timeout", session);
    h.agentsMap.set("s-timeout", readyAgent());
    h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    await flushMicrotasks(16);
    expect(h.compactNow).not.toHaveBeenCalled();
    expect(h.origPrompt).toHaveBeenCalledTimes(1);
    expect(h.warnings.filter((w) => w.includes("no turn/end within 600000 ms"))).toHaveLength(1);
    expect(h.subscriptions.size).toBe(0);
  });

  it("warns and aborts cleanly when pre or post prompt admission is rejected", async () => {
    const h = createHarness();
    const sPre = makeSession("s-pre-deny", []);
    h.sessionsMap.set("s-pre-deny", sPre);
    h.agentsMap.set("s-pre-deny", readyAgent());
    h.origPrompt.mockResolvedValueOnce({ accepted: false });
    h.emitPressure(sPre, { projectedTokens: 600, contextWindow: 1000 });
    const heldPre = {
      mode: "queue",
      sessionId: "s-pre-deny",
      content: [{ type: "text", text: "HP" }],
    };
    const pPre = h.ctrl.prompt(heldPre, new AbortController().signal);
    await flushMicrotasks();
    await expect(pPre).resolves.toEqual({ accepted: true });
    expect(h.compactNow).not.toHaveBeenCalled();
    expect(h.origPrompt).toHaveBeenCalledTimes(2);
    expect(h.origPrompt.mock.calls[1]![0]).toBe(heldPre);
    expect(h.subscriptions.size).toBe(0);
    expect(
      h.warnings.some((w) => w.includes("rotation pre-compact turn failed: turn was not accepted")),
    ).toBe(true);

    const events: EventSnap[] = [{ type: "turn/end", seq: 1, data: { turn: 1 } }];
    const sPost = makeSession("s-post-deny", events);
    h.sessionsMap.set("s-post-deny", sPost);
    h.agentsMap.set("s-post-deny", readyAgent());
    h.origPrompt
      .mockResolvedValueOnce({ accepted: true })
      .mockResolvedValueOnce({ accepted: false });
    h.emitPressure(sPost, { projectedTokens: 600, contextWindow: 1000 });
    const heldPost = {
      mode: "queue",
      sessionId: "s-post-deny",
      content: [{ type: "text", text: "HQ" }],
    };
    const pPost = h.ctrl.prompt(heldPost, new AbortController().signal);
    await flushMicrotasks();
    events.push({ type: "turn/end", seq: 2, data: { turn: 2 } });
    h.emit(sPost, { type: "turn/end", data: { turn: 2 } });
    await flushMicrotasks();
    await expect(pPost).resolves.toEqual({ accepted: true });
    expect(h.compactNow).toHaveBeenCalledTimes(1);
    expect(
      h.warnings.some((w) =>
        w.includes("rotation post-compact turn failed: turn was not accepted"),
      ),
    ).toBe(true);
  });

  it.each(["aborted", "error", "blocked"] as const)(
    "aborts rotation and purges unconsumed pre-compact message when turn/end reason is %s",
    async (kind) => {
      const h = createHarness();
      const events: EventSnap[] = [{ type: "turn/start", seq: 1, data: { turn: 1 } }];
      const session = makeSession(`s-${kind}`, events);
      h.sessionsMap.set(session.id, session);
      const removed: string[] = [];
      const nextStep: Array<Record<string, unknown>> = [
        { id: "user-msg", source: { kind: "user", rpcId: "user-rpc" } },
      ];
      const inbox = {
        nextStep,
        nextTurn: [] as Array<Record<string, unknown>>,
        remove: vi.fn((id: string): boolean => {
          removed.push(id);
          return true;
        }),
      };
      h.agentsMap.set(session.id, {
        ctx: {},
        status: "running",
        inbox,
        whenIdle: vi.fn(async (): Promise<void> => {}),
      });
      h.origPrompt.mockImplementationOnce(async (req) => {
        nextStep.push({ id: "pre-msg", source: { kind: "user", rpcId: req["requestId"] } });
        return { accepted: true };
      });
      h.emitPressure(session, { projectedTokens: 600, contextWindow: 1000 });
      await flushMicrotasks();
      events.push({ type: "turn/end", seq: 2, data: { turn: 1, reason: { kind } } });
      h.emit(session, { type: "turn/end", data: { turn: 1, reason: { kind } } });
      await flushMicrotasks();
      expect(h.compactNow).not.toHaveBeenCalled();
      expect(h.origPrompt).toHaveBeenCalledTimes(1);
      expect(removed).toEqual(["pre-msg"]);
      expect(h.warnings.some((w) => w.includes(`turn ended with ${kind}`))).toBe(true);
    },
  );
});
