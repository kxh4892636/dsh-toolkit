import { spawnSync } from "node:child_process";
import fs, { type Dirent } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { describeError } from "../../shared/guards.js";
import * as render from "./render.js";
import * as rules from "./rules.js";

type OptBase = { domainsPath?: string; domain?: string; plan?: string; strict?: boolean };
export type CheckOptions = OptBase & {
  limits?: Partial<rules.CheckLimits> | Record<string, number>;
};
type Kind = rules.DocKind;
type SSet = Set<string>;
type Issues = rules.Issue[];
type Lim = rules.CheckLimits;
type W = rules.WorkspaceWriter;
type Cache = { mtimeMs: number; size: number; parsed: rules.ParsedDoc; raw: string };
type Loaded = ReturnType<typeof rules.planFieldFixes> & { orig: string };
type Note = render.NoteRowInput & { doc: Loaded; file: string; related: string[] };
type CtxBase = { root: string; dRoot: string; limits: Lim; writer: W; strict: boolean };
type CtxLists = { errors: Issues; warnings: Issues; fixed: Issues; updated: string[] };
type Ctx = CtxBase & CtxLists & { dirty: SSet | null | undefined };

const docCache = new Map<string, Cache>();
const strOf = (v: unknown): string => (typeof v === "string" ? v : "");
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const add = (xs: Issues, root: string, f: string, rule: string, message: string): void =>
  void xs.push({ path: rules.relativePath(root, f), rule, message });
const err = (c: Ctx, f: string, r: string, m: string): void => add(c.errors, c.root, f, r, m);
const warn = (c: Ctx, f: string, r: string, m: string): void => add(c.warnings, c.root, f, r, m);
const fix = (c: Ctx, f: string, r: string, m: string): void => add(c.fixed, c.root, f, r, m);
export const clearDocCache = (): void => docCache.clear();
const readEntries = (dir: string, c: Ctx): Dirent[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return (err(c, dir, "read", `枚举失败: ${describeError(e)}`), []);
  }
};
const save = (c: Ctx, f: string, txt: string, isGen = false): rules.WriteOutcome => {
  const out = c.writer.write(f, txt);
  if (out === "written") {
    docCache.delete(resolve(f));
    if (isGen) c.updated.push(rules.relativePath(c.root, resolve(f)));
  }
  return out;
};
export const collectDirtyPaths = (rootDir: string, domainsRel: string): SSet | null => {
  const git = (args: readonly string[], maxBuffer = 8 * 1024 * 1024): string | null => {
    const opts = { encoding: "utf8" as const, timeout: 2000, maxBuffer };
    const r = spawnSync("git", ["-C", rootDir, ...args], opts);
    return !r.error && r.status === 0 && typeof r.stdout === "string" ? r.stdout : null;
  };
  const top = git(["rev-parse", "--show-toplevel"], 1024 * 1024)?.trim() ?? "";
  const out = top ? git(["status", "--porcelain", "-z", "-uno", "--", domainsRel || "."]) : null;
  if (out === null) return null;
  const [dirty, toks] = [new Set<string>(), out.split("\0")];
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (!t || t.length < 4) continue;
    const st = t.slice(0, 2);
    if (/[RC]/u.test(st)) i += 1;
    if (st[0] !== "?" && st[0] !== "A" && /[MR]/.test(st))
      dirty.add(rules.relativePath(rootDir, resolve(top, t.slice(3))));
  }
  return dirty;
};
const readDoc = (c: Ctx, f: string, k: Kind, name?: string, defer = false): Loaded | null => {
  const fail = (r: string, m: string): void => err(c, f, r, m);
  if (!fs.existsSync(f)) return (fail("missing", "文件不存在"), null);
  const key = resolve(f);
  let cached: Cache;
  try {
    const { mtimeMs, size } = fs.statSync(key);
    const hit = docCache.get(key);
    if (hit?.mtimeMs === mtimeMs && hit.size === size) cached = hit;
    else {
      const raw = fs.readFileSync(key, "utf8");
      cached = { mtimeMs, size, parsed: rules.parseFrontmatter(raw), raw };
      if (docCache.size >= 4096) docCache.clear();
      docCache.set(key, cached);
    }
  } catch (e) {
    return (fail("read", `读取失败: ${describeError(e)}`), null);
  }
  const p = cached.parsed;
  if (p.kind !== "ok") {
    const msg = p.kind === "missing" ? "缺少 YAML 头（--- ... ---）" : `YAML 头无效: ${p.detail}`;
    return ((c.strict ? err : warn)(c, f, "header", msg), null);
  }
  const plan = rules.planFieldFixes(k, cached.raw, p, name);
  let doc = { content: cached.raw, data: { ...p.data }, body: p.body, renamedFrom: "" };
  let fixes: readonly rules.PlannedFix[] = [];
  if (plan.fixes.length && (defer || save(c, f, plan.content) === "written")) {
    doc = plan;
    if (defer) fixes = plan.fixes;
    else for (const fx of plan.fixes) fix(c, key, fx.rule, fx.message);
  }
  if (!rules.validateDocHeaders(k, doc.data, c.limits, fail)) return null;
  if (k !== "spec" && k !== "note") render.checkRelatedSection(c.root, f, doc.body, c.errors);
  const limit = c.limits[rules.SIZE_LIMIT_KEY[k]];
  const size = doc.content === cached.raw ? cached.size : Buffer.byteLength(doc.content, "utf8");
  if (size > limit) fail("size", `${size} 字节，超过 ${limit}${rules.SIZE_ADVICE[k]}`);
  return { ...doc, orig: cached.raw, fixes };
};
const readNamed = (c: Ctx, f: string, k: Kind, b: string, s: SSet, wf = false): Loaded | null => {
  const doc = readDoc(c, f, k, b);
  if (!doc) return null;
  const act = strOf(doc.data["name"]);
  if (act !== b)
    err(c, f, "name", `name 必须与${wf ? "目录/文件名" : "文件名"}一致：期望 ${b}，实际 ${act}`);
  if (s.has(act)) err(c, f, "name", `name 重复 ${act}`);
  return (s.add(act), doc);
};
const scanPlanNotes = (c: Ctx, dir: string): Note[] => {
  const [names, notes]: [SSet, Note[]] = [new Set(), []];
  for (const e of readEntries(dir, c)) {
    const f = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== "artifacts") err(c, f, "layout", "Plan 内只允许 artifacts 子目录");
    } else if (e.name === "spec.md" || e.name === "notes_index.md") continue;
    else if (e.name === "story.md") warn(c, f, "legacy", "story.md 已并入 spec.md，可删除");
    else if (e.name.startsWith("spec-"))
      err(c, f, "name", "spec 不拆分；把细节移到 note 或领域文档，并在 spec.md 留下指针");
    else if (!e.name.endsWith(".md")) continue;
    else if (!/^\d{3}-.+\.md$/u.test(e.name))
      err(c, f, "name", "note 文件名必须是 NNN-中文标题.md");
    else {
      const doc = readNamed(c, f, "note", e.name.slice(0, -3), names);
      if (!doc) continue;
      const {
        name: rN,
        description: rD,
        status: rS,
        reason: rR,
        next_step: rX,
        related_noted: rL,
      } = doc.data;
      const related = Array.isArray(rL) ? rL.filter((i): i is string => typeof i === "string") : [];
      const [name, description, status] = [strOf(rN), strOf(rD), strOf(rS)];
      const [reason, nextStep, fileName] = [optStr(rR), optStr(rX), e.name];
      const row = { name, description, status, reason, nextStep, related, fileName };
      notes.push({ ...row, file: f, doc });
    }
  }
  return notes.sort(rules.sortByName);
};
const validateRelated = (c: Ctx, notes: readonly Note[]): void => {
  const renames = new Map<string, string>();
  for (const n of notes) if (n.doc.renamedFrom) renames.set(n.doc.renamedFrom, n.name);
  if (renames.size) {
    const sum = [...renames].map(([f, t]) => `${f} → ${t}`).join("、");
    for (const n of notes) {
      const mapped = n.related.map((i) => renames.get(i) ?? i);
      if (mapped.every((i, idx) => i === n.related[idx])) continue;
      const rep = rules.propagateRenames(n.doc.content, renames);
      if (rep.changed && save(c, n.file, rep.content) === "written") {
        fix(c, resolve(n.file), "related", `related_noted 随改名更新：${sum}`);
        [n.doc.content, n.related, n.doc.data["related_noted"]] = [rep.content, mapped, mapped];
      }
    }
  }
  const set = new Set(notes.map((n) => n.name));
  for (const n of notes)
    for (const rel of n.related)
      if (rel === n.name) err(c, n.file, "related", "related_noted 不能引用自身");
      else if (!set.has(rel)) err(c, n.file, "related", `related_noted 引用了不存在的 note ${rel}`);
};
// 合并 spec 字段修复、状态派生与 ## 追踪 Note 更新，最多写盘一次。
const syncSpec = (c: Ctx, spec: Loaded, f: string, notes: readonly Note[]): void => {
  const cur = spec.data["status"];
  const all = (s: string): boolean => notes.every((n) => n.status === s);
  const exp = all("pending") ? "pending" : all("completed") ? "completed" : "in_progress";
  const stErr = `spec 状态应为 ${exp}，实际为 ${typeof cur === "string" ? cur : (JSON.stringify(cur) ?? "undefined")}`;
  let [next, derived] = [spec.content, false];
  const fixes = [...spec.fixes];
  if (cur !== exp) {
    const ok = typeof cur === "string" && (rules.SPEC_STATUSES as readonly string[]).includes(cur);
    const rw = ok ? rules.setFrontmatterScalar(next, "status", exp) : null;
    if (rw !== null) {
      [next, derived] = [rw, true];
      fixes.push({ rule: "status", message: `spec 状态按 note 派生改为 ${exp}` });
    } else err(c, f, "status", stErr);
  }
  const tr = render.syncTrackedSection(next, notes, c.root, f, c.errors);
  if (tr.content === spec.orig) return;
  const out = save(c, f, tr.content, tr.changed);
  if (out === "written") {
    if (derived) spec.data["status"] = exp;
    for (const fx of fixes) fix(c, resolve(f), fx.rule, fx.message);
  } else if (out === "rejected" && derived) err(c, f, "status", stErr);
};
const isCand = (n: Note): boolean =>
  n.status === "pending" &&
  !n.description.startsWith("占位") &&
  Buffer.byteLength(n.doc.body.trim()) > 120;
const scanPlan = (c: Ctx, dir: string, name: string, lc: rules.PlanLifecycle): void => {
  const prob = rules.nameProblem("plan", name);
  if (prob) return err(c, dir, "name", prob);
  const specFile = join(dir, "spec.md");
  const spec = readDoc(c, specFile, "spec", undefined, true);
  const notes = scanPlanNotes(c, dir);
  if (lc === "active" && notes.length > c.limits.planMaxNotes) {
    const m = `Plan 有 ${notes.length} 条 note，超过上限 ${c.limits.planMaxNotes}；调用 compress-notes 技能保鲜：合并同一交付单元的 note、删除已被证据覆盖的 note`;
    err(c, dir, "notes", m);
  }
  validateRelated(c, notes);
  // 懒加载 git pacing：仅在 active Plan 存在候选 pending note 时才 spawn git。
  const cands = lc === "active" ? notes.filter(isCand) : [];
  if (cands.length) {
    c.dirty ??= collectDirtyPaths(c.root, rules.relativePath(c.root, c.dRoot));
    const pMsg = "note 仍是 pending，但工作区有未提交改动；第一次改正文前应置 in_progress";
    for (const n of cands)
      if (c.dirty?.has(rules.relativePath(c.root, n.file))) warn(c, n.file, "pacing", pMsg);
  }
  if (spec) syncSpec(c, spec, specFile, notes);
  save(c, join(dir, "notes_index.md"), `${render.renderNotesIndex(notes)}\n`, true);
};
type SecKind = "question" | "adr" | "workflow";
const scanSection = (c: Ctx, dir: string, kind: SecKind): render.NumberedDocInput[] => {
  if (!fs.existsSync(dir))
    return (kind === "question" && err(c, dir, "missing", `缺少 ${kind} 目录`), []);
  const docs: (render.NumberedDocInput & { file: string })[] = [];
  const [names, isWf]: [SSet, boolean] = [new Set(), kind === "workflow"];
  for (const e of readEntries(dir, c)) {
    const tgt = join(dir, e.name);
    if (e.name === "index.md") continue;
    else if (e.name === "INDEX.md") err(c, dir, "index", "索引文件名必须是小写 index.md");
    else if (isWf && !e.isDirectory()) err(c, tgt, "layout", "workflow 必须是目录");
    else if (!isWf && (e.isDirectory() || !e.name.endsWith(".md")))
      err(c, tgt, "layout", e.isDirectory() ? "这里只允许文件" : "只允许 .md");
    else {
      const base = isWf ? e.name : e.name.slice(0, -3);
      const file = isWf ? join(tgt, `${base}.md`) : tgt;
      const doc = readNamed(c, file, kind, base, names, isWf);
      if (!doc) continue;
      const [name, description] = [strOf(doc.data["name"]), strOf(doc.data["description"])];
      const [fileName, status] = [isWf ? `${base}/${base}.md` : e.name, optStr(doc.data["status"])];
      docs.push({ name, description, fileName, status, file });
    }
  }
  docs.sort(rules.sortByName);
  docs.forEach((d, i) => {
    const exp = String(i + 1).padStart(3, "0");
    if (!d.name.startsWith(`${exp}-`)) err(c, d.file, "number", `编号必须从 001 连续，期望 ${exp}`);
  });
  return docs;
};
const SECS = [
  ["questions", "question", render.renderQuestionsIndex],
  ["adr", "adr", render.renderAdrIndex],
  ["workflows", "workflow", render.renderWorkflowsIndex],
] as const;
const scanDomain = (c: Ctx, dom: string): render.ContextDocInput | null | undefined => {
  const prob = rules.nameProblem("domain", dom);
  if (prob) return (err(c, join(c.dRoot, dom), "name", prob), undefined);
  const [dp, ctxFile] = [join(c.dRoot, dom), join(c.dRoot, dom, "CONTEXT.md")];
  const doc = readDoc(c, ctxFile, "context");
  const qDir = join(dp, "questions");
  if (!fs.existsSync(qDir)) {
    try {
      fs.mkdirSync(qDir, { recursive: true });
      fix(c, qDir, "missing", "创建 questions 目录");
    } catch (e) {
      err(c, qDir, "write", `创建目录失败: ${describeError(e)}`);
    }
  }
  for (const [sub, kind, fmt] of SECS) {
    const secDir = join(dp, sub);
    const items = scanSection(c, secDir, kind);
    if (fs.existsSync(secDir)) save(c, join(secDir, "index.md"), `${fmt(items)}\n`, true);
  }
  const pRoot = join(dp, "plans");
  for (const lc of fs.existsSync(pRoot) ? readEntries(pRoot, c) : []) {
    const lp = join(pRoot, lc.name);
    if (!lc.isDirectory()) err(c, lp, "layout", "plans 下只允许生命周期目录");
    else if (!(rules.PLAN_LIFECYCLES as readonly string[]).includes(lc.name))
      err(c, lp, "lifecycle", `生命周期必须是 ${rules.PLAN_LIFECYCLES.join(" | ")}`);
    else
      for (const p of readEntries(lp, c))
        if (!p.isDirectory()) err(c, join(lp, p.name), "layout", "生命周期下只允许 Plan 目录");
        else scanPlan(c, join(lp, p.name), p.name, lc.name as rules.PlanLifecycle);
  }
  if (!doc) return null;
  const [name, description] = [strOf(doc.data["name"]), strOf(doc.data["description"])];
  return { domain: dom, file: ctxFile, name, description, data: doc.data };
};
// 传入 plan 过滤时直接定位目标 Plan，不扫全工作区其他域与文档。
const checkFilteredPlan = (c: Ctx, planName: string, dom?: string): void => {
  if (dom) {
    const prob = rules.nameProblem("domain", dom);
    if (prob) return err(c, c.dRoot, "domain", prob);
    if (!fs.existsSync(join(c.dRoot, dom)))
      return err(c, c.dRoot, "domain", `domain 不存在: ${dom}`);
  }
  const doms = dom
    ? [dom]
    : readEntries(c.dRoot, c).flatMap((e) => (e.isDirectory() ? [e.name] : []));
  let matched = 0;
  for (const d of doms)
    for (const lc of rules.PLAN_LIFECYCLES) {
      const pDir = join(c.dRoot, d, "plans", lc, planName);
      if (fs.statSync(pDir, { throwIfNoEntry: false })?.isDirectory()) {
        matched += 1;
        scanPlan(c, pDir, planName, lc);
      }
    }
  if (!matched) err(c, c.dRoot, "plan", `Plan 不存在: ${planName}`);
};
const checkAllDomains = (c: Ctx, dom?: string): void => {
  const guide = join(c.dRoot, "GUIDE.md");
  if (!fs.existsSync(guide)) save(c, guide, "", true);
  try {
    const size = fs.statSync(guide).size;
    if (size > c.limits.guideMaxBytes) {
      const m = `GUIDE.md ${size} 字节，超过 ${c.limits.guideMaxBytes} 字节。由 dream 移除目录、热点和重复细节，优先保留跨领域判断所需的适用条件、选择依据和验证方法。`;
      err(c, guide, "size", m);
    }
  } catch (e) {
    err(c, guide, "read", `读取失败: ${describeError(e)}`);
  }
  const [ctxs, seen]: [render.ContextDocInput[], SSet] = [[], new Set()];
  let count = 0;
  for (const e of readEntries(c.dRoot, c)) {
    if (!e.isDirectory() || (dom && e.name !== dom)) continue;
    const s = scanDomain(c, e.name);
    if (s !== undefined) count += 1;
    if (s) ctxs.push(s);
  }
  if (dom && !count) err(c, c.dRoot, "domain", `domain 不存在: ${dom}`);
  for (const x of ctxs)
    if (seen.has(x.name)) err(c, x.file, "name", `context name 重复 ${x.name}`);
    else seen.add(x.name);
  if (!dom && c.strict) {
    const map = render.renderContextMap(c.root, c.dRoot, ctxs, c.errors);
    save(c, join(c.dRoot, rules.CONTEXT_MAP_FILE), map, true);
  }
};
export const checkWorkspace = (rootDir: string, opts: CheckOptions = {}): rules.CheckReport => {
  const [root, dp] = [resolve(rootDir), opts.domainsPath ?? rules.DOMAINS_DIR];
  const dRoot = isAbsolute(dp) ? resolve(dp) : resolve(root, dp);
  const base = {
    root,
    dRoot,
    limits: rules.normalizeLimits(opts.limits),
    strict: opts.strict !== false,
  };
  const lists: CtxLists = { errors: [], warnings: [], fixed: [], updated: [] };
  const writer = rules.createWorkspaceWriter(root, (f, m) => err(c, f, "write", m));
  const c: Ctx = { ...base, ...lists, dirty: undefined, writer };
  if (!fs.existsSync(dRoot)) {
    err(c, dRoot, "missing", "领域根不存在；先运行 nano_flow_create");
    return { ok: false, errors: c.errors, warnings: [], fixed: [], updated: [] };
  }
  if (opts.plan) checkFilteredPlan(c, opts.plan, opts.domain);
  else checkAllDomains(c, opts.domain);
  const fixed = [...c.fixed].sort((l, r) => l.path.localeCompare(r.path));
  const updated = [...new Set(c.updated)].sort((l, r) => l.localeCompare(r));
  return { ok: !c.errors.length, errors: c.errors, warnings: c.warnings, fixed, updated };
};
