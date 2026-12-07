import { dirname, join, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { resolveAgentsHome } from "@deepseek-ai/dsh-home-paths";
import type {
  SkillCandidate,
  SkillDefinition,
  SkillLookupOptions,
  SkillProvider,
  SkillProviderControl,
  SkillProviderObservation,
} from "@deepseek-ai/dsh-skill";
import { defaultHostFs, type HostFs } from "./boundary.js";
import { parseSkillText } from "./parse.js";
import {
  defaultWatchFactory,
  NestedWatchManager,
  type WatchFactory,
  type WatchOptions,
} from "./watch-manager.js";

/** 嵌套 skill 的来源标签；与内建 filesystem provider 的来源名一致。 */
export type NestedSkillSource = "project-agents" | "custom" | "user-agents";

/**
 * 同来源一层形态的 rank 加一：同来源内嵌套候选输给内建一层形态，跨来源仍按上游来源序
 * （project-agents 200 / custom 300 / user-agents 500）。
 */
export const NESTED_SKILL_RANKS: Readonly<Record<NestedSkillSource, number>> = {
  "project-agents": 201,
  custom: 301,
  "user-agents": 501,
};

/** 取某个来源的嵌套候选 rank。 */
export const nestedRank = (source: NestedSkillSource): number => NESTED_SKILL_RANKS[source];
/** 出现在 skill 目录中的 provider 标签。 */
export const PROVIDER_NAME = "nested-agents";

/** 扫描时剪除的默认目录名清单。 */
export const DEFAULT_EXCLUDED_DIRS = [
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  "out",
  ".turbo",
];

/** provider、watcher 与 schema 共用的插件有效配置。 */
export interface NestedSkillOptions {
  watch?: boolean;
  watchUsePolling?: boolean;
  watchPollIntervalMs?: number;
  watchStabilityThresholdMs?: number;
  includeUserRoots?: boolean;
  agentsHome?: string;
  excludedDirs?: string[];
  extraRoots?: string[];
}

interface ResolvedOptions extends WatchOptions {
  includeUserRoots: boolean;
  agentsHome: string | undefined;
  excluded: ReadonlySet<string>;
  extraRoots: string[];
}

interface SkillRoot {
  path: string;
  source: NestedSkillSource;
}

interface DiscoveredFile {
  path: string;
  directory: string;
}

const resolveOptions = (options: NestedSkillOptions): ResolvedOptions => {
  return {
    watch: options.watch ?? true,
    watchUsePolling: options.watchUsePolling ?? false,
    watchPollIntervalMs: options.watchPollIntervalMs ?? 100,
    watchStabilityThresholdMs: options.watchStabilityThresholdMs ?? 200,
    includeUserRoots: options.includeUserRoots ?? true,
    agentsHome: options.agentsHome,
    excluded: new Set(options.excludedDirs ?? DEFAULT_EXCLUDED_DIRS),
    extraRoots: options.extraRoots ?? [],
  };
};

/**
 * 在 `.agents` 树内任意深度发现嵌套 SKILL.md 的 skill provider。内建
 * filesystem provider 保留一层形态（`.agents/skills/<name>/SKILL.md`），
 * 本 provider 补充所有更深层的命中。
 */
export class NestedSkillProvider implements SkillProvider {
  readonly name = PROVIDER_NAME;
  private readonly options: ResolvedOptions;
  private readonly adapter: HostFs;
  private readonly watchManager: NestedWatchManager;
  private disposal: Promise<void> | undefined;

  constructor(
    ctx: Context,
    control: SkillProviderControl,
    options: NestedSkillOptions = {},
    adapter?: HostFs,
    watchFactory: WatchFactory = defaultWatchFactory,
  ) {
    this.options = resolveOptions(options);
    this.adapter = adapter ?? defaultHostFs(ctx);
    const invalidate = (): void => control.invalidate();
    this.watchManager = new NestedWatchManager(ctx.logger, invalidate, this.options, watchFactory);
    control.signal.addEventListener(
      "abort",
      () => {
        void this.dispose();
      },
      { once: true },
    );
  }

  /**
   * 为工作区发现嵌套 skill。
   * @param options - 查找选项；`cwd` 选择项目的 `.agents` 根。
   * @returns 按路径排序的候选，使同 provider 同名冲突确定性解决；监听启动失败时
   *   以 `complete: false` 标注本次目录不权威，交给注册表保留上一份结果。
   */
  async list(options: SkillLookupOptions): Promise<SkillCandidate[] | SkillProviderObservation> {
    const roots = await this.roots(options.cwd);
    let complete = true;
    try {
      await this.watchManager.observeRoots(roots);
    } catch (error) {
      // 关闭中的失败属于正常拆除，其余失败只让本次目录失去权威性。
      if (this.disposal !== undefined) throw error;
      complete = false;
    }
    const candidates: SkillCandidate[] = [];
    for (const root of roots) {
      for (const candidate of await this.discover(root)) candidates.push(candidate);
    }
    candidates.sort((left, right) => (left.path ?? "").localeCompare(right.path ?? ""));
    return complete ? candidates : { candidates, complete };
  }

  /**
   * 加载完整的嵌套 skill 正文。
   * @param candidate - 本 provider 返回的胜出候选。
   * @param options - 查找选项；signal 取消文件系统读取。
   * @returns 完整 skill；文件消失或变为无效时为 undefined。
   */
  async get(
    candidate: SkillCandidate,
    options: SkillLookupOptions,
  ): Promise<SkillDefinition | undefined> {
    const locator = candidate.locator as { path: string; directory: string };
    const raw = await this.adapter.readText(locator.path);
    options.signal?.throwIfAborted();
    if (raw === undefined) return undefined;
    const parsed = parseSkillText(raw);
    if (parsed === undefined) return undefined;
    return {
      name: parsed.name,
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      invocation: parsed.invocation,
      source: candidate.source,
      provider: this.name,
      resourceBase: { kind: "directory", path: locator.directory },
      path: locator.path,
      ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
      content: parsed.content,
    };
  }

  /** 扫描根内出现第一方文件系统变更时使目录失效。 */
  observeHostMutation(path: string): void {
    this.watchManager.observeHostMutation(path);
  }

  /** 关闭 watcher 并吞掉迟到的通知。 */
  dispose(): Promise<void> {
    this.disposal ??= this.watchManager.dispose();
    return this.disposal;
  }

  private async roots(cwd: string | undefined): Promise<SkillRoot[]> {
    const roots: SkillRoot[] = [];
    if (cwd !== undefined) {
      const projectRoot = await findProjectRoot(resolve(cwd), this.adapter);
      roots.push({ path: join(projectRoot, ".agents"), source: "project-agents" });
    }
    if (this.options.includeUserRoots) {
      roots.push({ path: resolveAgentsHome(this.options.agentsHome), source: "user-agents" });
    }
    for (const extra of this.options.extraRoots) {
      roots.push({ path: resolve(extra), source: "custom" });
    }
    return roots;
  }

  private async discover(root: SkillRoot): Promise<SkillCandidate[]> {
    const candidates: SkillCandidate[] = [];
    for (const file of await walkSkillFiles(root.path, this.adapter, this.options.excluded)) {
      const raw = await this.adapter.readText(file.path);
      if (raw === undefined) continue;
      const parsed = parseSkillText(raw);
      if (parsed === undefined) continue;
      candidates.push({
        name: parsed.name,
        description: parsed.description,
        ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
        invocation: parsed.invocation,
        provider: this.name,
        source: root.source,
        rank: nestedRank(root.source),
        locator: { path: file.path, directory: file.directory },
        resourceBase: { kind: "directory", path: file.directory },
        path: file.path,
        ...(parsed.metadata !== undefined ? { metadata: parsed.metadata } : {}),
      });
    }
    return candidates;
  }
}

/** 在 `.agents` 树中任意深度遍历嵌套 SKILL.md，剪除隐藏目录与排除清单。 */
export const walkSkillFiles = async (
  root: string,
  fs: HostFs,
  excluded: ReadonlySet<string>,
): Promise<DiscoveredFile[]> => {
  const results: DiscoveredFile[] = [];
  const stack: { path: string; segments: string[] }[] = [{ path: root, segments: [] }];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) continue;
    for (const entry of await fs.listDir(current.path)) {
      const segments = [...current.segments, entry.name];
      if (entry.kind === "directory") {
        if (isSkippedDirectory(entry.name, excluded)) continue;
        stack.push({ path: entry.path, segments });
        continue;
      }
      if (entry.name !== "SKILL.md") continue;
      if (isShippedOneLayerForm(segments)) continue;
      results.push({ path: entry.path, directory: current.path });
    }
  }
  return results;
};

export const isShippedOneLayerForm = (segments: string[]): boolean => {
  return segments.length === 3 && segments[0] === "skills";
};

export const isSkippedDirectory = (name: string, excluded: ReadonlySet<string>): boolean => {
  return name.startsWith(".") || excluded.has(name);
};

/** 从 cwd 上溯到携带 `.git`（目录或 worktree 文件）的项目根。 */
export const findProjectRoot = async (cwd: string, fs: HostFs): Promise<string> => {
  let current = cwd;
  while (true) {
    if (await fs.exists(join(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return cwd;
    current = parent;
  }
};
