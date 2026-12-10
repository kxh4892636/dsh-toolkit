import fs, { type Dirent, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { isRecord } from "../../shared/guards.js";

const LIFECYCLES = ["active", "reference"] as const;
const DOC_KINDS = ["questions", "adr", "workflows"] as const;
const HEAD_BUF = Buffer.allocUnsafe(512);
const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---/u;
type S = string | null;
type N = number | null;
type NumMap = Record<string, number>;
type Strs = readonly string[];
type Seq = readonly [number, number] | null;
export type DreamSkipped = { malformed: number; unknown: number; invalidTurn: number };
type Sk = DreamSkipped;
export type DreamMark = { planPath: string; sessionId: string; seq: number };
type HintPos = { size: number; mtimeMs: number; offset: number };
export type DreamLogHint = HintPos & { maxSeqBySession: NumMap; skipped: Sk };
export type DreamState = {
  version: number;
  plans: Record<string, { sessions: Record<string, { lastSeq: number; updatedAt?: string }> }>;
  logHints?: Record<string, DreamLogHint>;
};
export type DreamMarkResult = DreamState;
export type DreamScanOptions = { rootDir?: string; domainsPath?: string; statePath?: string };
type Turn = { turn: N; seq: Seq; startedAt: string; user: string; assistant: string; tools: Strs };
type Sess = { sessionId: string; lastSeq: number; latestSeq: number; turns: readonly Turn[] };
type PlanIn = { planPath: string; sessions: readonly Sess[]; skipped: Sk };
type LC = (typeof LIFECYCLES)[number];
type PlanBase = { planPath: string; lifecycle: LC; specStatus: S; latestModified: S; logBytes: N };
type StoredPlan = PlanBase & { notesCompleted: number; notesTotal: number };
type Kind = (typeof DOC_KINDS)[number];
type DocSec = { kind: Kind; count: number; maxNumber: N; hasIndex: boolean };
type DocBase = { domain: string; contextBytes: N; contextModified: S; sections: readonly DocSec[] };
type DocInv = DocBase & { guideModified: S; latestPlanModified: S; stale: boolean };
type ScanBase = { rootDir: string; statePath: string; state: DreamState; docs: DocInv[] };
export type DreamScanResult = ScanBase & {
  domains: { domain: string; plans: PlanIn[] }[];
  inventory: { domain: string; plans: StoredPlan[] }[];
  warnings: { planPath: string; skipped: Sk }[];
};
type Res = DreamScanResult;

const pendingHints = new Map<string, Map<string, DreamLogHint>>();
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const hasNums = (o: Record<string, unknown>, ks: Strs): boolean => ks.every((k) => isNum(o[k]));
const statOf = (f: string): Stats | undefined => fs.statSync(f, { throwIfNoEntry: false });
const day = (iso: S): string => (iso ? iso.slice(0, 10) : "无");
const kb = (b: N): string => (b === null ? "无" : `${Math.round(b / 1024)} KB`);
const pad = (n: N): string => (n === null ? "—" : String(n).padStart(3, "0"));
const slash = (p: string): string => p.replaceAll("\\", "/");
const tName = (t: unknown): Strs =>
  isRecord(t) && typeof t["name"] === "string" ? [t["name"]] : [];
const lastSeq = (st: DreamState, p: string, s: string): number =>
  Number(st.plans[p]?.sessions?.[s]?.lastSeq) || 0;
export const defaultStatePath = (): string =>
  join(resolveDshHome(), "toolkit", "nano-flow-dream.json");
const safe = <T>(fn: () => T, fb: T): T => {
  try {
    return fn();
  } catch {
    return fb;
  }
};
const entries = (d: string): Dirent[] => safe(() => fs.readdirSync(d, { withFileTypes: true }), []);
const dirs = (d: string): string[] =>
  entries(d)
    .flatMap((e) => (e.isDirectory() ? [e.name] : []))
    .sort();
const parseObj = (s: string): Record<string, unknown> | null =>
  safe(() => {
    const r: unknown = JSON.parse(s);
    return isRecord(r) ? r : null;
  }, null);
const oneLine = (v: unknown): string => {
  const s = /^(string|number|boolean)$/.test(typeof v) ? String(v) : "";
  return s
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replace(/^(.{80}).+$/, "$1…");
};
const readUtf8 = (file: string, off: number, len: number, buf?: Buffer): S => {
  if (len <= 0) return "";
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const t = buf ?? Buffer.allocUnsafe(len);
    let n = 0;
    for (let r = 1; n < len && r > 0; n += r)
      r = Math.max(0, fs.readSync(fd, t, n, len - n, off + n));
    return t.toString("utf8", 0, n);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
};
// 复用 512B 缓冲仅读头部提取 status，超长 frontmatter 时回落整文件。
const statusOf = (file: string): S => {
  const pick = (h: string): S =>
    h.match(/^status:[ \t]*([^\r\n]+?)[ \t\r]*$/mu)?.[1]?.replace(/^(['"])(.*)\1$/, "$2") || null;
  const text = readUtf8(file, 0, 512, HEAD_BUF);
  if (!text) return null;
  const head = FM_RE.exec(text);
  if (head) return pick(head[1] ?? "");
  if (Buffer.byteLength(text, "utf8") < 512 || !/^---\r?\n/u.test(text)) return null;
  return safe(() => pick(FM_RE.exec(fs.readFileSync(file, "utf8"))?.[1] ?? ""), null);
};
const readState = (file: string): DreamState => {
  const raw = safe(() => parseObj(fs.readFileSync(file, "utf8")), null);
  if (!raw || raw["version"] !== 2) return { version: 2, plans: {} };
  const plans = isRecord(raw["plans"]) ? (raw["plans"] as DreamState["plans"]) : {};
  const logHints: Record<string, DreamLogHint> = {};
  const isHint = (v: unknown): v is DreamLogHint =>
    isRecord(v) &&
    hasNums(v, ["size", "mtimeMs", "offset"]) &&
    isRecord(v["maxSeqBySession"]) &&
    isRecord(v["skipped"]) &&
    hasNums(v["skipped"], ["malformed", "unknown", "invalidTurn"]);
  if (isRecord(raw["logHints"]))
    for (const [p, v] of Object.entries(raw["logHints"])) if (isHint(v)) logHints[p] = v;
  return Object.keys(logHints).length ? { version: 2, plans, logHints } : { version: 2, plans };
};
// 扫 Plan log：利用 logHints 实现零读盘跳过与增量切片读。
const scanLog = (st: DreamState, key: string, p: string, file: string, stf: Stats): PlanIn => {
  if (!pendingHints.has(key) && pendingHints.size >= 64) pendingHints.clear();
  const bucket = pendingHints.get(key) ?? pendingHints.set(key, new Map()).get(key)!;
  const hint = st.logHints?.[p];
  const okSeq = ([s, q]: [string, number]): boolean => isNum(q) && q <= lastSeq(st, p, s);
  const cov = !!hint && Object.entries(hint.maxSeqBySession).every(okSeq);
  if (cov && stf.size === hint.offset && stf.mtimeMs === hint.mtimeMs)
    return (bucket.set(p, hint), { planPath: p, sessions: [], skipped: { ...hint.skipped } });
  const inc = cov && stf.size > hint.offset;
  const off = inc ? hint.offset : 0;
  const skipped: Sk = inc ? { ...hint.skipped } : { malformed: 0, unknown: 0, invalidTurn: 0 };
  const maxSeq: NumMap = inc ? { ...hint.maxSeqBySession } : {};
  const raw = readUtf8(file, off, stf.size - off);
  if (raw === null) return (bucket.delete(p), { planPath: p, sessions: [], skipped });
  const bySess = new Map<string, { sessionId: string; lastSeq: number; turns: Turn[] }>();
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    const rec = parseObj(line);
    if (!rec) skipped.malformed += 1;
    else if (rec["type"] !== "turn") skipped.unknown += rec["type"] === "session" ? 0 : 1;
    else {
      const { seq: s, sessionId: sid } = rec;
      const seq: Seq =
        Array.isArray(s) && s.length === 2 && isNum(s[0]) && isNum(s[1]) ? [s[0], s[1]] : null;
      if (typeof sid !== "string" || !sid || !seq) skipped.invalidTurn += 1;
      else {
        maxSeq[sid] = Math.max(maxSeq[sid] ?? 0, seq[1]);
        const e = bySess.get(sid) ?? { sessionId: sid, lastSeq: lastSeq(st, p, sid), turns: [] };
        if (seq[1] > e.lastSeq) {
          const tools = (Array.isArray(rec["tools"]) ? rec["tools"] : [])
            .flatMap(tName)
            .slice(0, 8);
          const turn = isNum(rec["turn"]) ? rec["turn"] : null;
          const startedAt = typeof rec["startedAt"] === "string" ? rec["startedAt"] : "";
          const [user, assistant] = [oneLine(rec["user"]), oneLine(rec["assistant"])];
          e.turns.push({ turn, seq, startedAt, user, assistant, tools });
        }
        bySess.set(sid, e);
      }
    }
  }
  const { size, mtimeMs } = stf;
  bucket.set(p, { size, mtimeMs, offset: size, maxSeqBySession: maxSeq, skipped: { ...skipped } });
  const sessions: Sess[] = [...bySess.values()].map((e) => ({
    ...e,
    latestSeq: e.turns.reduce((m, t) => Math.max(m, t.seq?.[1] ?? 0), e.lastSeq),
  }));
  sessions.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  return { planPath: p, sessions, skipped };
};
const scanDomain = (res: Res, dRoot: string, dom: string, key: string, gd: S): void => {
  const [plans, stored]: [PlanIn[], StoredPlan[]] = [[], []];
  let latest: S = null;
  for (const lc of LIFECYCLES)
    for (const name of dirs(join(dRoot, dom, "plans", lc))) {
      const planDir = join(dRoot, dom, "plans", lc, name);
      const planPath = slash(relative(res.rootDir, planDir));
      const meta = { specStatus: null as S, notesCompleted: 0, notesTotal: 0 };
      const tail = { latestModified: null as S, logBytes: null as N };
      const sp: StoredPlan = { planPath, lifecycle: lc, ...meta, ...tail };
      let logStat: Stats | undefined;
      for (const e of entries(planDir)) {
        if (!e.isFile()) continue;
        const full = join(planDir, e.name);
        const st = statOf(full);
        if (st) {
          const iso = st.mtime.toISOString();
          if (!sp.latestModified || iso > sp.latestModified) sp.latestModified = iso;
          if (e.name === "log.jsonl") [logStat, sp.logBytes] = [st, st.size];
        }
        if (e.name === "spec.md") sp.specStatus = statusOf(full);
        else if (/^\d{3}-.*\.md$/u.test(e.name))
          [sp.notesTotal, sp.notesCompleted] = [
            sp.notesTotal + 1,
            sp.notesCompleted + (statusOf(full) === "completed" ? 1 : 0),
          ];
      }
      stored.push(sp);
      if (sp.latestModified && (!latest || sp.latestModified > latest)) latest = sp.latestModified;
      if (!logStat) continue;
      const scanned = scanLog(res.state, key, planPath, join(planDir, "log.jsonl"), logStat);
      const sk = scanned.skipped;
      if (sk.malformed + sk.unknown + sk.invalidTurn) res.warnings.push({ planPath, skipped: sk });
      if (scanned.sessions.some((s) => s.turns.length > 0)) plans.push(scanned);
    }
  if (plans.length) res.domains.push({ domain: dom, plans });
  if (stored.length) res.inventory.push({ domain: dom, plans: stored });
  const dir = join(dRoot, dom);
  const ctx = statOf(join(dir, "CONTEXT.md"));
  const [contextBytes, contextModified] = [ctx?.size ?? null, ctx?.mtime.toISOString() ?? null];
  const sec = (kind: Kind): DocSec => {
    const sub = join(dir, kind);
    const num = (e: Dirent): number[] =>
      /^\d{3}-/u.test(e.name) && (e.isDirectory() || e.name.endsWith(".md"))
        ? [+e.name.slice(0, 3)]
        : [];
    const ns = entries(sub).flatMap(num);
    const [count, hasIndex] = [ns.length, fs.existsSync(join(sub, "index.md"))];
    return { kind, count, maxNumber: count ? Math.max(...ns) : null, hasIndex };
  };
  const docMeta = { domain: dom, contextBytes, contextModified, sections: DOC_KINDS.map(sec) };
  const stale = !!latest && (!contextModified || day(contextModified) < day(latest));
  res.docs.push({ ...docMeta, guideModified: gd, latestPlanModified: latest, stale });
};
export const scanDreamInput = (opts: DreamScanOptions = {}): Res => {
  const [rootDir, dp] = [opts.rootDir ?? process.cwd(), opts.domainsPath ?? ".agents/domains"];
  const statePath = opts.statePath?.trim() || defaultStatePath();
  const dRoot = isAbsolute(dp) ? dp : resolve(rootDir, dp);
  const base = { rootDir, statePath, state: readState(statePath) };
  const res: Res = { ...base, domains: [], inventory: [], docs: [], warnings: [] };
  const gd = statOf(join(dRoot, "GUIDE.md"))?.mtime.toISOString() ?? null;
  for (const dom of dirs(dRoot)) scanDomain(res, dRoot, dom, resolve(statePath), gd);
  return res;
};
export const applyMarks = (statePath: string, marks: readonly DreamMark[]): DreamMarkResult => {
  const st = readState(statePath);
  const [now, plans, logHints] = [new Date().toISOString(), { ...st.plans }, { ...st.logHints }];
  const bucket = pendingHints.get(resolve(statePath));
  for (const m of marks) {
    const p = slash(m.planPath);
    const seq = Math.max(lastSeq({ version: 2, plans }, p, m.sessionId), m.seq);
    const prev = plans[p]?.sessions;
    plans[p] = { sessions: { ...prev, [m.sessionId]: { lastSeq: seq, updatedAt: now } } };
    if (bucket?.has(p)) logHints[p] = bucket.get(p)!;
  }
  const next: DreamState = Object.keys(logHints).length
    ? { version: 2, plans, logHints }
    : { version: 2, plans };
  fs.mkdirSync(dirname(statePath), { recursive: true });
  const tmp = `${statePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, statePath);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return next;
};
export const formatReport = (r: Res): string => {
  let out = `# dream 输入\n\n- 工作区：${r.rootDir}\n- 游标：${r.statePath}${Object.keys(r.state.plans).length ? "" : "（不存在、为空或旧 v1，本次按全量处理）"}`;
  if (!r.domains.length) out += "\n\n- 新证据：无（本轮按存量 Plan 与领域文档盘点维护）";
  const fmtT = (t: Turn): string =>
    `\n  - turn ${t.turn ?? "?"}（${t.seq ? `${t.seq[0]}..${t.seq[1]}` : "无 seq"}）：${t.user}${t.tools.length ? `；工具 ${t.tools.join("/")}` : ""}`;
  for (const g of r.domains) {
    out += `\n\n## 新证据：${g.domain}（${g.plans.length} 个 Plan）`;
    for (const p of g.plans) {
      out += `\n\n#### ${p.planPath}`;
      for (const s of p.sessions)
        if (s.turns.length)
          out += `\n- ${s.sessionId}：游标 lastSeq ${s.lastSeq}；新增 ${s.turns.length} 个 turn，seq 上界 ${s.latestSeq}${s.turns.slice(0, 30).map(fmtT).join("")}${s.turns.length > 30 ? `\n  - 其余 ${s.turns.length - 30} 个 turn 未列出，按需读 log.jsonl` : ""}`;
    }
  }
  if (r.warnings.length)
    out += `\n\n## 需要留意（有记录被跳过）${r.warnings.map((w) => `\n- ${w.planPath}：坏行 ${w.skipped.malformed}、非 turn 记录 ${w.skipped.unknown}、无效 turn ${w.skipped.invalidTurn}`).join("")}\n  可能不是 dsh 轨迹（例如 pi 的 run 记录）或格式已变；这些记录不会被处理。`;
  out += "\n\n## 存量 Plan（active + reference，全部）";
  for (const g of r.inventory)
    out += `\n\n### ${g.domain}（${g.plans.length} 个）${g.plans.map((p) => `\n- ${p.planPath}｜${p.lifecycle}｜spec ${p.specStatus ?? "—"}｜note ${p.notesCompleted}/${p.notesTotal}｜最近改动 ${day(p.latestModified)}｜log ${kb(p.logBytes)}`).join("")}`;
  out += "\n\n## 领域文档盘点";
  for (const d of r.docs) {
    const secs = d.sections.map((s) => `${s.kind} ${s.count}（≤${pad(s.maxNumber)}）`).join("/");
    out += `\n\n### ${d.domain}\n- CONTEXT ${kb(d.contextBytes)}（${day(d.contextModified)}）；${secs}；index ${d.sections.filter((s) => s.hasIndex).length}/${d.sections.length}；GUIDE ${d.guideModified ? "有" : "无"}\n${d.stale ? `- 域文档可能落后：是（最新 Plan ${day(d.latestPlanModified)} > CONTEXT ${day(d.contextModified)}）` : "- 域文档可能落后：否"}`;
  }
  return `${out}\n\n处理完、nano_flow_check 通过、git commit 成功后推进游标（只推进成功的 Plan + 会话）：\n  nano_flow_dream 的 mark 动作`;
};
export const formatMarkResult = (p: string, ms: readonly DreamMark[], st: DreamState): string =>
  `已推进游标：${p}${ms.map((m) => `\n- ${slash(m.planPath)}#${m.sessionId} → ${lastSeq(st, slash(m.planPath), m.sessionId)}`).join("")}`;
