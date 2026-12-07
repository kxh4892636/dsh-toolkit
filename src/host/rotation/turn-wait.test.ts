import { describe, expect, it, vi } from "vite-plus/test";
import { createWaitForTurnEnd, type SessionEventSubscriber } from "./turn-wait.js";

type Listener = (session: unknown, event: unknown) => void;

const fakeEventBus = (): {
  subscribe: SessionEventSubscriber;
  listeners: Listener[];
  emit: (session: unknown, event: unknown) => void;
} => {
  const listeners: Listener[] = [];
  const subscribe: SessionEventSubscriber = (listener) => {
    listeners.push(listener);
    return () => {
      const index = listeners.indexOf(listener);
      if (index >= 0) listeners.splice(index, 1);
    };
  };
  return {
    subscribe,
    listeners,
    emit: (session, event) => {
      for (const listener of listeners.slice()) listener(session, event);
    },
  };
};

describe("createWaitForTurnEnd", () => {
  it("resolves on matching session turn/end after afterTurn and unsubscribes", async () => {
    const bus = fakeEventBus();
    const waitForTurnEnd = createWaitForTurnEnd(bus.subscribe);
    const controller = new AbortController();

    const waiting = waitForTurnEnd({
      sessionId: "s1",
      signal: controller.signal,
      afterTurn: 2,
      timeoutMs: 5_000,
    });
    expect(bus.listeners).toHaveLength(1);

    // 忽略其他会话、非 turn/end 事件以及不大于 afterTurn 的旧轮次。
    bus.emit({ id: "s2" }, { type: "turn/end", data: { turn: 3 } });
    bus.emit({ id: "s1" }, { type: "turn/start", data: { turn: 3 } });
    bus.emit({ id: "s1" }, { type: "turn/end", data: { turn: 2 } });
    expect(bus.listeners).toHaveLength(1);

    bus.emit({ id: "s1" }, { type: "turn/end", data: { turn: 3 } });
    await expect(waiting).resolves.toBeUndefined();
    expect(bus.listeners).toHaveLength(0);
  });

  it("rejects on timeout and cleans up the listener", async () => {
    vi.useFakeTimers();
    try {
      const bus = fakeEventBus();
      const waitForTurnEnd = createWaitForTurnEnd(bus.subscribe);
      const waiting = waitForTurnEnd({
        sessionId: "s1",
        signal: new AbortController().signal,
        timeoutMs: 100,
      });
      const handled = waiting.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      const error = await handled;
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain("100 ms");
      expect(bus.listeners).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects immediately when already aborted and on mid-wait abort", async () => {
    const bus = fakeEventBus();
    const waitForTurnEnd = createWaitForTurnEnd(bus.subscribe);

    const preAborted = new AbortController();
    preAborted.abort(new Error("already stopped"));
    await expect(
      waitForTurnEnd({ sessionId: "s1", signal: preAborted.signal, timeoutMs: 5_000 }),
    ).rejects.toThrow("already stopped");
    expect(bus.listeners).toHaveLength(0);

    const midAbort = new AbortController();
    const waiting = waitForTurnEnd({
      sessionId: "s1",
      signal: midAbort.signal,
      timeoutMs: 5_000,
    });
    midAbort.abort(new Error("cancelled"));
    await expect(waiting).rejects.toThrow("cancelled");
    expect(bus.listeners).toHaveLength(0);
  });
});
