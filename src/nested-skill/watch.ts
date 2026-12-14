import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import chokidar, { type ChokidarOptions, type FSWatcher } from "chokidar";
import { describeError } from "../shared/guards.js";
export type WatchFactory = (path: string, options: ChokidarOptions) => FSWatcher;
export type WatchOptions = Partial<
  Record<"watch" | "watchUsePolling", boolean> &
    Record<"watchPollIntervalMs" | "watchStabilityThresholdMs", number>
> & { excluded?: ReadonlySet<string> };
type Logger = { warn(m: string): void };
const RETRY_COOLDOWN_MS = 30_000;
const WATCH_EVENTS = ["add", "change", "unlink", "addDir", "unlinkDir"] as const;
const sameRoots = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size === b.size && [...a].every((r) => b.has(r));
const shouldRetry = (failedAt: number | undefined, changed: boolean, now: number): boolean =>
  failedAt === undefined || changed || now - failedAt >= RETRY_COOLDOWN_MS;
const touchLru = (watches: Map<string, FSWatcher>, root: string, cur: FSWatcher): void => {
  watches.delete(root);
  watches.set(root, cur);
};
const inside = (r: string, abs: string): boolean => {
  const rel = relative(r, abs);
  return !rel || (rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel));
};
const mkOpts = (root: string, o: WatchOptions): ChokidarOptions => {
  const poll = o.watchPollIntervalMs ?? 100;
  const ignored = (t: string) =>
    relative(root, t)
      .split(/[/\\]/u)
      .some((s) => s !== "" && (s[0] === "." || !!o.excluded?.has(s)));
  return {
    ignoreInitial: true,
    persistent: true,
    followSymlinks: false,
    ignored,
    usePolling: o.watchUsePolling ?? false,
    interval: poll,
    awaitWriteFinish: {
      stabilityThreshold: o.watchStabilityThresholdMs ?? 200,
      pollInterval: poll,
    },
  };
};
const observeChanges = (
  watches: ReadonlyMap<string, FSWatcher>,
  root: string,
  w: FSWatcher,
  failed: Map<string, number>,
  queue: () => void,
): void => {
  for (const ev of WATCH_EVENTS)
    w.on(ev, (p: string): void => {
      if (watches.get(root) === w && (ev.endsWith("Dir") || basename(p) === "SKILL.md")) queue();
    });
  w.once("ready", (): void => {
    if (watches.get(root) !== w) return;
    failed.delete(root);
    // ignoreInitial 会吞掉首次扫描到监听就绪之间的变更。
    queue();
  });
};
// 有界 LRU（上限 8 根）递归 watcher，后台非阻塞启动。
export const createWatchManager = (
  logger: Logger,
  invalidate: () => void,
  opts: WatchOptions,
  make: WatchFactory = chokidar.watch,
) => {
  const [watches, active, failed] = [
    new Map<string, FSWatcher>(),
    new Set<string>(),
    new Map<string, number>(),
  ];
  let queued = false,
    closing = false;
  const queue = (): void => {
    if (!closing && !queued) {
      queued = true;
      queueMicrotask(() => ((queued = false), !closing && invalidate()));
    }
  };
  const closeOne = async (r: string): Promise<void> => {
    const w = watches.get(r);
    watches.delete(r);
    await w?.close();
  };
  const drop = (r: string): void => void closeOne(r).catch(() => {});
  const start = (root: string): boolean => {
    const fail = (e: unknown): false => (
      logger.warn(`nested-skill: watcher for ${root} failed: ${describeError(e)}`),
      !closing && failed.set(root, Date.now()),
      false
    );
    let w: FSWatcher;
    try {
      w = make(root, mkOpts(root, opts));
    } catch (e) {
      return fail(e);
    }
    watches.set(root, w);
    observeChanges(watches, root, w, failed, queue);
    w.on("error", (e: unknown) => {
      if (closing || watches.get(root) !== w) return;
      fail(e);
      drop(root);
      queue();
    });
    return true;
  };
  return {
    observeRoots: (roots: readonly { path: string }[]): boolean => {
      if (closing) return true;
      const wanted = new Set(roots.map((r) => resolve(r.path)));
      const [changed, now] = [!sameRoots(wanted, active), Date.now()];
      // 禁用磁盘监听时，上一目录离开活动集合后无法再收到宿主编辑。
      if (opts.watch === false && changed && active.size > 0) queue();
      active.clear();
      let ok = true;
      for (const r of wanted) {
        active.add(r);
        const failedAt = failed.get(r);
        if (failedAt !== undefined) ok = false;
        if (!(opts.watch ?? true)) continue;
        const cur = watches.get(r);
        if (cur) touchLru(watches, r, cur);
        else if (shouldRetry(failedAt, changed, now) && !start(r)) ok = false;
      }
      for (const r of failed.keys()) if (!wanted.has(r)) failed.delete(r);
      for (const r of watches.keys()) {
        if (watches.size <= 8) break;
        if (!wanted.has(r)) {
          drop(r);
          queue();
        }
      }
      return ok;
    },
    observeHostMutation: (p: string): void => {
      if (closing || basename(p) !== "SKILL.md") return;
      const abs = resolve(p);
      for (const r of new Set([...active, ...watches.keys()]))
        if (inside(r, abs)) {
          if (failed.has(r)) failed.set(r, -Infinity);
          return queue();
        }
    },
    dispose: async (): Promise<void> => (
      (closing = true),
      await Promise.allSettled([...watches.keys()].map(closeOne)),
      active.clear(),
      failed.clear()
    ),
  };
};
