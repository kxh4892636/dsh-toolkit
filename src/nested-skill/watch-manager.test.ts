import { join, resolve } from "node:path";
import type { ChokidarOptions, FSWatcher } from "chokidar";
import { describe, expect, it, vi } from "vite-plus/test";
import { flushTurns } from "./test-support.js";
import { NestedWatchManager, type WatchOptions } from "./watch-manager.js";

interface StubWatcher {
  readonly closed: ReturnType<typeof vi.fn>;
  on(event: string, handler: (...args: unknown[]) => void): StubWatcher;
  once(event: string, handler: (...args: unknown[]) => void): StubWatcher;
  off(event: string, handler: (...args: unknown[]) => void): StubWatcher;
  close(): Promise<void>;
  emit(event: string, ...args: unknown[]): void;
}

const createStubWatcher = (): StubWatcher => {
  const handlers = new Map<string, ((...args: unknown[]) => void)[]>();
  const closed = vi.fn(async () => {});
  const remember = (event: string, handler: (...args: unknown[]) => void): void => {
    handlers.set(event, [...(handlers.get(event) ?? []), handler]);
  };
  const stub: StubWatcher = {
    closed,
    on(event, handler) {
      remember(event, handler);
      return stub;
    },
    once(event, handler) {
      remember(event, handler);
      return stub;
    },
    off(event, handler) {
      handlers.set(
        event,
        (handlers.get(event) ?? []).filter((candidate) => candidate !== handler),
      );
      return stub;
    },
    close: closed,
    emit(event, ...args) {
      for (const handler of (handlers.get(event) ?? []).slice()) handler(...args);
    },
  };
  return stub;
};

const OPTIONS: WatchOptions = {
  watch: true,
  watchUsePolling: false,
  watchPollIntervalMs: 100,
  watchStabilityThresholdMs: 200,
};

describe("NestedWatchManager", () => {
  it("disables followSymlinks and manages watched roots lifecycle", async () => {
    const rootA = resolve("/watch-a");
    const rootB = resolve("/watch-b");
    const seenOptions: ChokidarOptions[] = [];
    const watchers = new Map<string, StubWatcher>();
    const invalidate = vi.fn();
    const manager = new NestedWatchManager(
      { warn: vi.fn() },
      invalidate,
      OPTIONS,
      (path, options) => {
        seenOptions.push(options);
        const stub = createStubWatcher();
        watchers.set(path, stub);
        queueMicrotask(() => stub.emit("ready"));
        return stub as unknown as FSWatcher;
      },
    );

    await manager.observeRoots([{ path: rootA }]);
    expect(seenOptions).toHaveLength(1);
    expect(seenOptions[0]?.followSymlinks).toBe(false);

    // 多个文件系统事件在同一微任务轮次里合并成一次失效。
    watchers.get(rootA)?.emit("add", join(rootA, "x", "SKILL.md"));
    watchers.get(rootA)?.emit("change", join(rootA, "x", "SKILL.md"));
    await flushTurns();
    expect(invalidate).toHaveBeenCalledTimes(1);

    // 替换扫描根：关闭旧根 watcher，打开新根 watcher。
    await manager.observeRoots([{ path: rootB }]);
    expect(watchers.get(rootA)?.closed).toHaveBeenCalledOnce();
    expect(watchers.has(rootB)).toBe(true);

    // 只对当前扫描根内的宿主变更触发失效。
    manager.observeHostMutation(join(rootB, "sub", "SKILL.md"));
    await flushTurns();
    expect(invalidate).toHaveBeenCalledTimes(2);

    manager.observeHostMutation(join(rootA, "sub", "SKILL.md"));
    await flushTurns();
    expect(invalidate).toHaveBeenCalledTimes(2);

    await manager.dispose();
    expect(watchers.get(rootB)?.closed).toHaveBeenCalledOnce();

    // 关闭后的迟到事件不触发失效。
    manager.observeHostMutation(join(rootB, "sub", "SKILL.md"));
    await flushTurns();
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("rejects observeRoots and warns when a watcher emits an error", async () => {
    const warn = vi.fn();
    const root = resolve("/watch-fail");
    const manager = new NestedWatchManager({ warn }, vi.fn(), OPTIONS, () => {
      const stub = createStubWatcher();
      queueMicrotask(() => stub.emit("error", new Error("EMFILE")));
      return stub as unknown as FSWatcher;
    });

    let attempt = 0;
    let failedStub: StubWatcher | undefined;
    const retryManager = new NestedWatchManager({ warn }, vi.fn(), OPTIONS, () => {
      attempt += 1;
      const stub = createStubWatcher();
      if (attempt === 1) {
        failedStub = stub;
        queueMicrotask(() => stub.emit("error", new Error("EMFILE")));
      } else {
        queueMicrotask(() => stub.emit("ready"));
      }
      return stub as unknown as FSWatcher;
    });

    await expect(manager.observeRoots([{ path: root }])).rejects.toThrow("EMFILE");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EMFILE"));
    await manager.dispose();

    await expect(retryManager.observeRoots([{ path: root }])).rejects.toThrow("EMFILE");
    expect(failedStub?.closed).toHaveBeenCalledOnce();
    await expect(retryManager.observeRoots([{ path: root }])).resolves.toBeUndefined();
    expect(attempt).toBe(2);
    await retryManager.dispose();
  });
});
