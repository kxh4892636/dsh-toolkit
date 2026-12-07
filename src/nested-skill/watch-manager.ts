import { isAbsolute, relative, resolve, sep } from "node:path";
import chokidar, { type ChokidarOptions, type FSWatcher } from "chokidar";
import { describeError } from "../shared/errors.js";

/** 创建递归 watcher 的工厂；测试可注入以模拟启动失败或检查传参。 */
export type WatchFactory = (path: string, options: ChokidarOptions) => FSWatcher;

export const defaultWatchFactory: WatchFactory = (path, options) => chokidar.watch(path, options);

/** watcher 相关的有效配置子集。 */
export interface WatchOptions {
  readonly watch: boolean;
  readonly watchUsePolling: boolean;
  readonly watchPollIntervalMs: number;
  readonly watchStabilityThresholdMs: number;
}

/** 待监听的扫描根最小形状。 */
export interface WatchedRoot {
  readonly path: string;
}

/** 持有当前根集的有界递归 watcher 与失效逻辑。 */
export class NestedWatchManager {
  private readonly watches = new Map<string, FSWatcher>();
  private readonly readiness = new Map<string, () => void>();
  private readonly roots = new Set<string>();
  private readonly logger: { warn(message: string): void };
  private readonly invalidate: () => void;
  private readonly options: WatchOptions;
  private readonly createWatcher: WatchFactory;
  private invalidationQueued = false;
  private closing = false;

  constructor(
    logger: { warn(message: string): void },
    invalidate: () => void,
    options: WatchOptions,
    createWatcher: WatchFactory = defaultWatchFactory,
  ) {
    this.logger = logger;
    this.invalidate = invalidate;
    this.options = options;
    this.createWatcher = createWatcher;
  }

  async observeRoots(roots: readonly WatchedRoot[]): Promise<void> {
    if (this.closing) return;
    const wanted = new Set(roots.map((root) => resolve(root.path)));
    const removed = [...this.roots].filter((path) => !wanted.has(path));
    const added = this.options.watch ? [...wanted].filter((path) => !this.watches.has(path)) : [];
    this.roots.clear();
    for (const path of wanted) this.roots.add(path);
    for (const path of removed) await this.closeWatch(path);
    for (const path of added) await this.openWatch(path);
  }

  observeHostMutation(path: string): void {
    if (this.closing) return;
    const normalized = resolve(path);
    for (const root of this.roots) {
      if (isWithin(root, normalized)) {
        this.queueInvalidation();
        return;
      }
    }
  }

  async dispose(): Promise<void> {
    this.closing = true;
    const closing: Promise<void>[] = [];
    for (const path of this.watches.keys()) closing.push(this.closeWatch(path));
    await Promise.allSettled(closing);
    this.roots.clear();
  }

  private async openWatch(path: string): Promise<void> {
    if (!this.options.watch || this.watches.has(path)) return;
    const watcher = this.createWatcher(path, {
      ignoreInitial: true,
      persistent: true,
      // 与 boundary.ts 跳过目录软链防环一致，避免软链成环时 watcher 无限递归。
      followSymlinks: false,
      usePolling: this.options.watchUsePolling,
      interval: this.options.watchPollIntervalMs,
      awaitWriteFinish: {
        stabilityThreshold: this.options.watchStabilityThresholdMs,
        pollInterval: this.options.watchPollIntervalMs,
      },
    });
    this.watches.set(path, watcher);
    for (const event of ["add", "addDir", "change", "unlink", "unlinkDir"] as const) {
      watcher.on(event, () => {
        this.queueInvalidation();
      });
    }
    watcher.on("error", (error) => {
      this.logger.warn(`nested-skill: watcher for ${path} failed: ${describeError(error)}`);
      this.queueInvalidation();
    });
    try {
      await this.awaitReady(path, watcher);
    } catch (error) {
      await this.closeWatch(path).catch(() => {});
      throw error;
    }
  }

  /**
   * 等待首次扫描完成；启动期错误让等待失败，关闭中的等待直接结束。
   * @param path - watcher 对应的扫描根。
   * @param watcher - 已登记的 watcher。
   * @returns 首次扫描完成后兑现的 promise。
   */
  private awaitReady(path: string, watcher: FSWatcher): Promise<void> {
    return new Promise((settled, failed) => {
      const finish = (error?: Error): void => {
        this.readiness.delete(path);
        watcher.off("ready", ready);
        watcher.off("error", broken);
        if (error === undefined) settled();
        else failed(error);
      };
      const ready = (): void => {
        finish();
      };
      const broken = (error: unknown): void => {
        finish(error instanceof Error ? error : new Error(String(error)));
      };
      this.readiness.set(path, () => {
        finish();
      });
      watcher.once("ready", ready);
      watcher.on("error", broken);
    });
  }

  private async closeWatch(path: string): Promise<void> {
    this.readiness.get(path)?.();
    this.readiness.delete(path);
    const watcher = this.watches.get(path);
    if (watcher === undefined) return;
    this.watches.delete(path);
    await watcher.close();
  }

  private queueInvalidation(): void {
    if (this.closing || this.invalidationQueued) return;
    this.invalidationQueued = true;
    queueMicrotask(() => {
      this.invalidationQueued = false;
      if (this.closing) return;
      this.invalidate();
    });
  }
}

const isWithin = (root: string, path: string): boolean => {
  const child = relative(root, path);
  if (child === "") return true;
  if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) return false;
  return true;
};
