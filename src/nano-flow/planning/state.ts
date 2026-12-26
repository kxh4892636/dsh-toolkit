import { createHash } from "node:crypto";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { parse as parseYaml } from "yaml";

import { PANEL_STATUSES, type NotesSnapshot, type PanelNote } from "../../contract.js";
import { nodeTextFileIo } from "../../host/store.js";
import { isRecord } from "../../shared/guards.js";
import { parseFrontmatter, relativePath } from "../documents/rules.js";
import { setBounded } from "../runtime.js";
import { isPlanId, resolvePlan, workspaceRoot } from "../workspace.js";

export const BINDINGS_FILE = "nano-flow-plan-bindings.json";
const NOTE_FILE = /^\d{3}-.+\.md$/u;
const FIX = "，请运行 nano_flow_check 修复";
const MAX_BINDINGS_CACHE = 128;
const MAX_NOTES_CACHE = 2048;

export type PlanBinding = {
  readonly planId?: string; // 旧绑定只有路径，显式重绑时才写入 UUID。
  readonly planPath: string;
  readonly cwd: string;
  readonly boundAt: string;
};
export type PlanBindingsTable = Record<string, PlanBinding>;
type Stat = { mtimeMs: number; size: number };
type Cached<T> = Stat & { readonly value: T };

const bindingsCache = new Map<string, Cached<PlanBindingsTable>>();
const notesCache = new Map<string, Cached<PanelNote | null>>();

export const defaultBindingsFile = (home?: string): string =>
  join(home ?? resolveDshHome(), "toolkit", BINDINGS_FILE);
const trimStr = (v: unknown): string | undefined =>
  typeof v === "string" ? v.trim() || undefined : undefined;
const hitOf = <T>(m: Map<string, Cached<T>>, k: string, s: Stat): Cached<T> | undefined => {
  const e = m.get(k);
  return e?.mtimeMs === s.mtimeMs && e.size === s.size ? e : undefined;
};

export const readBindings = async (file: string): Promise<PlanBindingsTable> => {
  try {
    const s = await stat(file);
    const hit = hitOf(bindingsCache, file, s);
    if (hit) return { ...hit.value };
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(await readFile(file, "utf8"));
    } catch {}
    const value = isRecord(parsed) ? (parsed as PlanBindingsTable) : {};
    setBounded(
      bindingsCache,
      file,
      { mtimeMs: s.mtimeMs, size: s.size, value },
      MAX_BINDINGS_CACHE,
    );
    return { ...value };
  } catch {
    bindingsCache.delete(file);
    return {};
  }
};

// 单事务读写：可选按 aliveIds 清理死会话并写入新绑定。
export const replaceBinding = async (
  file: string,
  sid: string,
  expectedPlanId: string,
  ws: string,
  aliveIds?: ReadonlySet<string>,
): Promise<PlanBindingsTable> => {
  // 只读查询可降级为空表；写入必须重读，损坏或不可读时保留原件。
  const io = nodeTextFileIo(file);
  const raw = await io.read();
  const current: unknown = raw === undefined ? {} : JSON.parse(raw);
  if (!isRecord(current)) throw new Error("绑定表格式无效，已取消写入");
  const next: PlanBindingsTable = Object.fromEntries(
    Object.entries(current as PlanBindingsTable).filter(
      ([id]) => !aliveIds?.size || aliveIds.has(id),
    ),
  );
  const cwd = workspaceRoot(ws);
  // 排队期间目录可能已改名或被复用，写入前按最初选中的 UUID 重查。
  if (!isPlanId(expectedPlanId)) throw new Error("绑定的 Plan UUID 无效");
  const { id: planId, dir: planDir } = resolvePlan(cwd, expectedPlanId);
  next[sid] = {
    planId,
    planPath: relativePath(cwd, planDir),
    cwd,
    boundAt: new Date().toISOString(),
  };
  await io.write(`${JSON.stringify(next, null, 2)}\n`);
  await stat(file)
    .then((s) =>
      setBounded(
        bindingsCache,
        file,
        { mtimeMs: s.mtimeMs, size: s.size, value: { ...next } },
        MAX_BINDINGS_CACHE,
      ),
    )
    .catch(() => bindingsCache.delete(file));
  return next;
};

export const boundPlanId = (b: PlanBinding): string => {
  if (!isPlanId(b.planId) || !b.cwd || !isAbsolute(b.cwd))
    throw new Error("绑定缺少有效的 Plan UUID 或工作区，请使用 nano_flow_bind 重新绑定");
  return b.planId;
};

export const resolvePlanDirectory = (b: PlanBinding): string => {
  const planId = boundPlanId(b);
  if (workspaceRoot(b.cwd) !== b.cwd)
    throw new Error("绑定工作区已变化，请使用 nano_flow_bind 重新绑定");
  return resolvePlan(b.cwd, planId).dir;
};

const readHead = async (file: string): Promise<string | null> => {
  const h = await open(file, "r").catch(() => undefined);
  if (!h) return null;
  const buf = Buffer.allocUnsafe(4096);
  return h
    .read(buf, 0, 4096, 0)
    .then(({ bytesRead }) => buf.subarray(0, bytesRead).toString("utf8"))
    .catch(() => null)
    .finally(() => h.close().catch(() => {}));
};

const parseNoteHead = (fileName: string, head: string | null): PanelNote | null => {
  let name = fileName.replace(/\.md$/u, "");
  let description = "";
  const bad = (reason: string): PanelNote => ({ name, status: "blocked", description, reason });
  if (head === null) return bad("无法读取文件头");
  const norm = head.replaceAll("\r\n", "\n");
  const end = norm.startsWith("---\n") ? norm.indexOf("\n---", 4) : -2;
  if (end < 0) return bad(`${end === -2 ? "缺少 frontmatter" : "frontmatter 未闭合"}${FIX}`);
  let data: unknown;
  try {
    data = parseYaml(norm.slice(4, end));
  } catch {
    return bad(`frontmatter YAML 解析失败${FIX}`);
  }
  if (!isRecord(data)) return bad(`frontmatter 必须是对象${FIX}`);
  if (trimStr(data["name"])) name = data["name"] as string;
  if (typeof data["description"] === "string") description = data["description"];
  const st = data["status"];
  if (st === "completed") return null;
  if (typeof st !== "string" || !(PANEL_STATUSES as readonly string[]).includes(st))
    return bad(`status 无效${FIX}`);
  const reason = trimStr(data["reason"]);
  const nextStep = trimStr(data["next_step"]);
  return {
    name,
    status: st as PanelNote["status"],
    description,
    ...(reason && { reason }),
    ...(nextStep && { nextStep }),
  };
};

// 每次读取完整 spec，note 按 (mtimeMs, size) 缓存，仅变更时读前 4KB。
export const readNotesSnapshot = async (
  planDir: string,
  ws: string,
  expectedPlanId?: string,
): Promise<{ readonly snapshot: NotesSnapshot; readonly etag: string } | null> => {
  const [rawNames, specText] = await Promise.all([
    readdir(planDir).catch(() => null),
    readFile(join(planDir, "spec.md"), "utf8").catch(() => ""),
  ]);
  if (!rawNames) return null;
  const spec = parseFrontmatter(specText);
  const id = spec.kind === "ok" ? spec.data["id"] : undefined;
  const planId = isPlanId(id) ? id.toLowerCase() : "";
  if (expectedPlanId && planId !== expectedPlanId.toLowerCase()) return null;
  const planTitle = spec.kind === "ok" ? trimStr(spec.data["name"]) : undefined;
  const items = (
    await Promise.all(
      rawNames
        .filter((n) => NOTE_FILE.test(n))
        .sort((a, b) => a.localeCompare(b))
        .map(async (name) => {
          const p = join(planDir, name);
          const s = await lstat(p).catch(() => null);
          if (!s?.isFile() || s.nlink > 1) return null;
          const cacheKey = `${planId}:${p}`;
          const hit = hitOf(notesCache, cacheKey, s);
          let note: PanelNote | null;
          if (hit) {
            note = hit.value;
          } else {
            const head = await readHead(p);
            note = parseNoteHead(name, head);
            if (head !== null)
              setBounded(
                notesCache,
                cacheKey,
                { mtimeMs: s.mtimeMs, size: s.size, value: note },
                MAX_NOTES_CACHE,
              );
            else notesCache.delete(cacheKey);
          }
          return { name, mtimeMs: s.mtimeMs, size: s.size, note };
        }),
    )
  ).filter((x) => x !== null);
  const planPath = relativePath(ws, planDir);
  const planName = planPath.split("/").at(-1) ?? planPath;
  const fp = items.map((f) => `${f.name}:${f.mtimeMs}:${f.size}`).join("|");
  const key = JSON.stringify([planId, planPath, planTitle, fp]);
  const etag = `W/"${createHash("sha1").update(key).digest("base64url")}"`;
  const notes = items.map((f) => f.note).filter((n): n is PanelNote => n !== null);
  return { snapshot: { planName, ...(planTitle && { planTitle }), planPath, notes }, etag };
};

export const readBoundNotesSnapshot = (
  binding: PlanBinding,
): ReturnType<typeof readNotesSnapshot> =>
  readNotesSnapshot(resolvePlanDirectory(binding), binding.cwd, binding.planId);
