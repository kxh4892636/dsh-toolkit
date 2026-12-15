import { open, readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { FileSystem, FsTarget } from "@deepseek-ai/dsh-fs";
import { resolveAgentsHome } from "@deepseek-ai/dsh-home-paths";
import type * as DshSkill from "@deepseek-ai/dsh-skill";
import { isRecord } from "../shared/guards.js";
import { parseSkillMeta, parseSkillText, type ParsedSkillMeta } from "./parse.js";
import * as Watch from "./watch.js";
const MISSING = new Set(["ENOENT", "ENOTDIR", "FS_NOT_FOUND", "FS_NOT_DIRECTORY"]);
const META_CACHE_MAX = 2048;
const RANKS = { "project-agents": 201, custom: 301, "user-agents": 501 } as const;
type Source = keyof typeof RANKS;
type Stat = { mtimeMs: number; size: number };
type Head = Stat & { text: string; truncated: boolean };
type Entry = Partial<Stat> & {
  name: string;
  path: string;
  kind: "file" | "directory";
  target?: FsTarget;
};
type MetaCache = Map<string, Stat & { meta: ParsedSkillMeta | undefined }>;
export interface HostFs {
  listDir(path: string, target?: FsTarget, signal?: AbortSignal): Promise<Entry[]>;
  readText(path: string, target?: FsTarget, signal?: AbortSignal): Promise<string | undefined>;
  exists(path: string, signal?: AbortSignal): Promise<boolean>;
  statFile?(path: string): Promise<Stat | undefined>;
  readHead?(path: string, maxBytes: number): Promise<Head | undefined>;
}
export const DEFAULT_EXCLUDED_DIRS = "node_modules .git dist build coverage out .turbo".split(" ");
export type NestedSkillOptions = Omit<Watch.WatchOptions, "excluded"> &
  Partial<{
    includeUserRoots: boolean;
    agentsHome: string;
    excludedDirs: string[];
    extraRoots: string[];
  }>;
const ignoreMissing = async <T>(fn: () => Promise<T>, fb: T): Promise<T> => {
  try {
    return await fn();
  } catch (e) {
    if (isRecord(e) && typeof e["code"] === "string" && MISSING.has(e["code"])) return fb;
    throw e;
  }
};
const statOf = (p: string): Promise<Stat | undefined> =>
  ignoreMissing(
    () => stat(p).then((s) => (s.isFile() ? { mtimeMs: s.mtimeMs, size: s.size } : undefined)),
    undefined,
  );
export const nodeHostFs: HostFs = {
  listDir: (dir) =>
    ignoreMissing(async () => {
      const out: Entry[] = [];
      await Promise.all(
        (await readdir(dir, { withFileTypes: true })).map(async (d) => {
          const path = join(dir, d.name);
          if (d.isDirectory() || d.isFile())
            out.push({ name: d.name, path, kind: d.isDirectory() ? "directory" : "file" });
          else if (d.isSymbolicLink()) {
            const s = await statOf(path);
            if (s) out.push({ name: d.name, path, kind: "file", ...s });
          }
        }),
      );
      return out;
    }, []),
  readText: (p, _target, signal) =>
    ignoreMissing(() => readFile(p, { encoding: "utf8", signal }), undefined),
  exists: (p) => ignoreMissing(() => stat(p).then(() => true), false),
  statFile: statOf,
  readHead: (p, max) =>
    ignoreMissing(async () => {
      const h = await open(p, "r");
      try {
        const s = await h.stat();
        if (!s.isFile()) return undefined;
        const buf = Buffer.allocUnsafe(Math.min(s.size, max));
        const { bytesRead: n } = await h.read(buf, 0, buf.length, 0);
        const { mtimeMs, size } = s;
        return { text: buf.toString("utf8", 0, n), truncated: size > n, mtimeMs, size };
      } finally {
        await h.close().catch(() => {});
      }
    }, undefined),
};
export const fsServiceHostFs = (fs: FileSystem): HostFs => ({
  listDir: (dir, target, signal) =>
    ignoreMissing(async () => {
      const out: Entry[] = [];
      for (const { name, type, target: t, size } of await fs.listDir(
        target ?? (await fs.resolve(dir, signal && { signal })),
        signal,
      ))
        if (type === "file" || type === "directory")
          out.push({
            name,
            path: t.displayPath,
            kind: type,
            target: t,
            ...(size === undefined ? {} : { size }),
          });
      return out;
    }, []),
  readText: (p, target, signal) =>
    ignoreMissing(async () => {
      const r = target ?? (await fs.resolve(p, signal && { signal }));
      return !target && (await fs.stat(r, signal))?.type !== "file"
        ? undefined
        : fs.readText(r, signal);
    }, undefined),
  exists: (p, signal) =>
    ignoreMissing(async () => {
      const target = await fs.resolve(p, signal && { signal });
      return (await fs.stat(target, signal)) !== undefined;
    }, false),
});
const runBounded = async <T, R>(items: readonly T[], fn: (x: T) => Promise<R>): Promise<R[]> => {
  const out: R[] = [];
  let i = 0;
  const worker = async () => {
    for (let k = i++; k < items.length; k = i++) out[k] = await fn(items[k]!);
  };
  await Promise.all(Array.from({ length: Math.min(16, items.length) }, worker));
  return out;
};
const readMeta = async (
  fs: HostFs,
  cache: MetaCache,
  f: Entry,
  signal: AbortSignal,
): Promise<ParsedSkillMeta | undefined> => {
  signal.throwIfAborted();
  if (!fs.readHead || !fs.statFile)
    return parseSkillMeta((await fs.readText(f.path, f.target, signal)) ?? "");
  const st = f.mtimeMs !== undefined && f.size !== undefined ? f : await fs.statFile(f.path);
  signal.throwIfAborted();
  if (!st) return void cache.delete(f.path);
  const hit = cache.get(f.path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    cache.delete(f.path);
    cache.set(f.path, hit);
    return hit.meta;
  }
  const head = await fs.readHead(f.path, 4096);
  signal.throwIfAborted();
  if (!head) return void cache.delete(f.path);
  const meta =
    parseSkillMeta(head.text) ??
    (head.truncated && head.text.startsWith("---")
      ? parseSkillMeta((await fs.readText(f.path, f.target, signal)) ?? "")
      : undefined);
  signal.throwIfAborted();
  cache.delete(f.path);
  cache.set(f.path, { mtimeMs: head.mtimeMs, size: head.size, meta });
  while (cache.size > META_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return meta;
};
const mk = (source: string, dir: string, path: string) => ({
  provider: "nested-agents",
  source,
  resourceBase: { kind: "directory" as const, path: dir },
  path,
});
type Root = { path: string; source: Source };
const discoverRoot = async (
  fs: HostFs,
  cache: MetaCache,
  ex: ReadonlySet<string>,
  r: Root,
  signal: AbortSignal,
): Promise<DshSkill.SkillCandidate[]> => {
  const found: (Entry & { dir: string })[] = [];
  type Node = { path: string; depth: number; inSkills: boolean; target?: FsTarget };
  for (let lvl: Node[] = [{ path: r.path, depth: 0, inSkills: false }]; lvl.length > 0;) {
    const next: Node[] = [];
    const listed = await runBounded(lvl, (d) => {
      signal.throwIfAborted();
      return fs.listDir(d.path, d.target, signal);
    });
    signal.throwIfAborted();
    lvl.forEach((cur, i) => {
      for (const e of listed[i] ?? []) {
        if (e.kind === "directory") {
          if (e.name[0] !== "." && !ex.has(e.name))
            next.push({
              path: e.path,
              depth: cur.depth + 1,
              inSkills: cur.depth === 0 ? e.name === "skills" : cur.inSkills,
              ...(e.target ? { target: e.target } : {}),
            });
        } else if (e.name === "SKILL.md" && !(cur.inSkills && cur.depth === 2))
          found.push({ ...e, dir: cur.path });
      }
    });
    lvl = next;
  }
  const metas = await runBounded(found, (f) => readMeta(fs, cache, f, signal));
  signal.throwIfAborted();
  return found.flatMap(({ path, dir, target }, i) => {
    const m = metas[i];
    if (!m) return [];
    const locator = target ? { path, directory: dir, target } : { path, directory: dir };
    return [{ ...m, ...mk(r.source, dir, path), rank: RANKS[r.source], locator }];
  });
};
const gitRoot = async (cwd: string, fs: HostFs, signal: AbortSignal): Promise<string> => {
  for (let c = cwd; ; c = dirname(c)) {
    const exists = await fs.exists(join(c, ".git"), signal);
    signal.throwIfAborted();
    if (exists) return c;
    if (dirname(c) === c) return cwd;
  }
};
type POpts = NestedSkillOptions & {
  ctx: Context;
  control: DshSkill.SkillProviderControl;
  adapter?: HostFs;
  watchFactory?: Watch.WatchFactory;
};
export const createNestedSkillProvider = (opts: POpts) => {
  const { ctx, control, watchFactory } = opts;
  const ex = new Set(opts.excludedDirs ?? DEFAULT_EXCLUDED_DIRS);
  const service = ctx.get("fs");
  const fs = opts.adapter ?? (service ? fsServiceHostFs(service) : nodeHostFs);
  let cache: MetaCache = new Map();
  const lifetime = new AbortController();
  const lookupSignal = (options: DshSkill.SkillLookupOptions): AbortSignal => {
    const signal = options.signal
      ? AbortSignal.any([lifetime.signal, options.signal])
      : lifetime.signal;
    signal.throwIfAborted();
    return signal;
  };
  const watcher = Watch.createWatchManager(
    ctx.logger,
    () => {
      // 旧扫描可能仍在读取，切换 Map 防止其回填已失效的元数据。
      cache = new Map();
      control.invalidate();
    },
    { ...opts, excluded: ex },
    watchFactory,
  );
  let disposal: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    lifetime.abort(control.signal.reason);
    return (disposal ??= watcher.dispose());
  };
  if (control.signal.aborted) void dispose();
  else control.signal.addEventListener("abort", () => void dispose(), { once: true });
  const provider: DshSkill.SkillProvider = {
    name: "nested-agents",
    list: async (o) => {
      const signal = lookupSignal(o);
      // 本地文件系统无法解析执行主机上的工作目录。
      if (o.host !== undefined) return [];
      const roots: Root[] = [];
      if (o.cwd !== undefined)
        roots.push({
          path: join(await gitRoot(resolve(o.cwd), fs, signal), ".agents"),
          source: "project-agents",
        });
      if (opts.includeUserRoots ?? true)
        roots.push({ path: resolveAgentsHome(opts.agentsHome), source: "user-agents" });
      for (const r of opts.extraRoots ?? []) roots.push({ path: resolve(r), source: "custom" });
      const complete = watcher.observeRoots(roots);
      const all = (await Promise.all(roots.map((r) => discoverRoot(fs, cache, ex, r, signal))))
        .flat()
        .sort((a, b) => (a.path ?? "").localeCompare(b.path ?? ""));
      signal.throwIfAborted();
      return complete ? all : { candidates: all, complete };
    },
    get: async (c, o) => {
      const signal = lookupSignal(o);
      if (o.host !== undefined) return undefined;
      const loc = c.locator as { path: string; directory: string; target?: FsTarget };
      const raw = await fs.readText(loc.path, loc.target, signal);
      signal.throwIfAborted();
      const p = raw ? parseSkillText(raw) : undefined;
      return p && { ...p, ...mk(c.source, loc.directory, loc.path) };
    },
  };
  return { provider, observeHostMutation: watcher.observeHostMutation, dispose };
};
export type NestedSkillHandle = ReturnType<typeof createNestedSkillProvider>;
