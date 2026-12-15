import { EventEmitter } from "node:events";
import { join, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { FsTarget } from "@deepseek-ai/dsh-fs";
import type { SkillCandidate } from "@deepseek-ai/dsh-skill";
import type { FSWatcher } from "chokidar";
import { expect, it, vi } from "vite-plus/test";
import { createNestedSkillProvider, type HostFs } from "./provider.js";

import { createWatchManager } from "./watch.js";

const root = resolve("repo");
const cwd = join(root, "sub");
const agents = join(root, ".agents");
const path = join(agents, "SKILL.md");
const skill = (desc: string): string => `---\nname: local\ndescription: ${desc}\n---\nbody`;
const context = (fs?: unknown): Context =>
  ({ get: () => fs, logger: { warn: vi.fn() } }) as unknown as Context;

it("按 stat 确认祖先 .git 文件，传递信号，远程工作目录不访问本机", async (): Promise<void> => {
  const target = { displayPath: path };
  const fs = {
    resolve: vi.fn(async (displayPath: string) => ({ displayPath })),
    stat: vi.fn(async (t: FsTarget) =>
      t.displayPath === join(root, ".git") ? { type: "file" } : undefined,
    ),
    listDir: vi.fn(async () => [{ name: "SKILL.md", type: "file", target }]),
    readText: vi.fn(async (): Promise<string> => skill("v1")),
  };
  const control = { signal: new AbortController().signal, invalidate: vi.fn() };
  const handle = createNestedSkillProvider({
    ctx: context(fs),
    control,
    includeUserRoots: false,
    watch: false,
  });
  const { provider } = handle;
  const remote = { host: "other", cwd };
  expect(await provider.list(remote)).toEqual([]);
  expect(fs.resolve).not.toHaveBeenCalled();
  const [candidate] = (await provider.list({ cwd })) as SkillCandidate[];
  expect(candidate?.resourceBase).toEqual({ kind: "directory", path: agents });
  const signal = expect.any(AbortSignal);
  expect(fs.resolve).toHaveBeenCalledWith(join(cwd, ".git"), { signal });
  expect(fs.stat).toHaveBeenCalledWith({ displayPath: join(root, ".git") }, signal);
  expect(fs.listDir).toHaveBeenCalledWith({ displayPath: agents }, signal);
  expect(fs.readText).toHaveBeenCalledWith(target, signal);
  expect(await provider.get(candidate!, remote)).toBeUndefined();
  const stopped = AbortSignal.abort(new Error("stopped"));
  await expect(provider.get(candidate!, { signal: stopped })).rejects.toThrow("stopped");
  await expect(provider.list({ cwd, signal: stopped })).rejects.toThrow("stopped");
  expect(fs.readText).toHaveBeenCalledTimes(1);
  expect(fs.listDir).toHaveBeenCalledTimes(1);
  await handle.dispose();
});

it("扫描中取消不进入下一层，注销同时取消正在读取的正文", async (): Promise<void> => {
  const registration = new AbortController();
  const caller = new AbortController();
  const adapter: HostFs = {
    exists: async () => true,
    listDir: async (_dir, _target, signal) => {
      if (!caller.signal.aborted) {
        caller.abort(new Error("cancel scan"));
        expect(signal?.aborted).toBe(true);
        return [{ name: "sub", path: cwd, kind: "directory" }];
      }
      return [{ name: "SKILL.md", path, kind: "file" }];
    },
    readText: async (_file, _target, signal) => {
      if (loading) {
        registration.abort(new Error("unregistered"));
        expect(signal?.aborted).toBe(true);
      }
      return skill("v1");
    },
  };
  let loading = false;
  const list = vi.spyOn(adapter, "listDir");
  const handle = createNestedSkillProvider({
    ctx: context(),
    adapter,
    includeUserRoots: false,
    watch: false,
    control: { signal: registration.signal, invalidate: vi.fn() },
  });
  const { provider } = handle;
  await expect(provider.list({ cwd, signal: caller.signal })).rejects.toThrow("cancel scan");
  expect(list).toHaveBeenCalledTimes(1);
  const [candidate] = (await provider.list({ cwd })) as SkillCandidate[];
  loading = true;
  await expect(provider.get(candidate!, {})).rejects.toThrow("unregistered");
  await expect(provider.list({ cwd })).rejects.toThrow("unregistered");
  expect(list).toHaveBeenCalledTimes(2);
  await handle.dispose();
});

it("监听就绪、宿主编辑与文件变更均淘汰同时间同大小元数据", async (): Promise<void> => {
  let version = 1;
  const stat = { size: 50, mtimeMs: 1 };
  const adapter: HostFs = {
    exists: async () => true,
    listDir: async () => [{ name: "SKILL.md", path, kind: "file" }],
    statFile: async () => stat,
    readHead: async () => ({ ...stat, text: skill(`v${version}`), truncated: false }),
    readText: async () => skill(`v${version}`),
  };
  const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
  const invalidate = vi.fn();
  const handle = createNestedSkillProvider({
    ctx: context(),
    adapter,
    includeUserRoots: false,
    extraRoots: [agents],
    control: { signal: new AbortController().signal, invalidate },
    watchFactory: () => watcher as unknown as FSWatcher,
  });
  const description = async (): Promise<string> =>
    ((await handle.provider.list({})) as SkillCandidate[])[0]!.description;
  expect(await description()).toBe("v1");
  version++;
  watcher.emit("ready");
  await Promise.resolve();
  expect(await description()).toBe("v2");
  version++;
  handle.observeHostMutation(path);
  await Promise.resolve();
  expect(await description()).toBe("v3");
  version++;
  watcher.emit("change", path);
  await Promise.resolve();
  expect(await description()).toBe("v4");
  expect(invalidate).toHaveBeenCalledTimes(3);
  await handle.dispose();
});

it("切换目录后仍响应保留根的宿主编辑，淘汰时失效且忽略迟到事件", async (): Promise<void> => {
  const invalidate = vi.fn();
  const watchers = new Map<string, EventEmitter>();
  const manager = createWatchManager({ warn: vi.fn() }, invalidate, {}, (dir) => {
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    watchers.set(dir, watcher);
    return watcher as unknown as FSWatcher;
  });
  manager.observeRoots([{ path: agents }]);
  for (let i = 1; i < 8; i++) manager.observeRoots([{ path: resolve(`r${i}`) }]);
  manager.observeHostMutation(path);
  await Promise.resolve();
  expect(invalidate).toHaveBeenCalledTimes(1);
  manager.observeRoots([{ path: resolve("r8") }]);
  await Promise.resolve();
  expect(invalidate).toHaveBeenCalledTimes(2);
  watchers.get(agents)!.emit("change", path);
  await Promise.resolve();
  expect(invalidate).toHaveBeenCalledTimes(2);
  await manager.dispose();
});

it("禁用磁盘监听时切换工作目录会淘汰旧目录缓存", async (): Promise<void> => {
  const invalidate = vi.fn();
  const manager = createWatchManager({ warn: vi.fn() }, invalidate, { watch: false });
  manager.observeRoots([{ path: agents }]);
  manager.observeRoots([{ path: agents }]);
  await Promise.resolve();
  expect(invalidate).not.toHaveBeenCalled();
  manager.observeRoots([{ path: resolve("other") }]);
  await Promise.resolve();
  expect(invalidate).toHaveBeenCalledTimes(1);
  await manager.dispose();
});
