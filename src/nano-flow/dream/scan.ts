import fs, { type Dirent, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { resolveDshHome } from "@deepseek-ai/dsh-home-paths";
import { isRecord } from "../../shared/guards.js";
import { LOG_RECORD_TYPE, LOG_VERSION } from "../log-schema.js";

const STATE_VERSION = 3 as const;
const LIFECYCLES = ["active", "reference"] as const;
const DOC_KINDS = ["questions", "adr", "workflows"] as const;
const HEAD_BUF = Buffer.allocUnsafe(512);
const CHUNK_BYTES = 64 * 1024;
const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---/u;
type S = string | null;
type N = number | null;
type NumMap = Record<string, number>;
type Strs = readonly string[];
export type DreamSkipped = { malformed: number; unknown: number; invalidTurn: number };
type Sk = DreamSkipped;
export type DreamMark = { planPath: string; sessionId: string; turn: number };
export type DreamSessionParent = { sessionId: string; agentName?: string };
type ParentMap = Record<string, DreamSessionParent>;
type HintPos = { size: number; mtimeMs: number; offset: number };
export type DreamLogHint = HintPos & {
  maxTurnBySession: NumMap;
  skipped: Sk;
  sessionParents?: ParentMap;
};
export type DreamState = {
  version: number;
  plans: Record<string, { sessions: Record<string, { lastTurn: number; updatedAt?: string }> }>;
  logHints?: Record<string, DreamLogHint>;
};
export type DreamMarkResult = DreamState;
export type DreamScanOptions = { rootDir?: string; domainsPath?: string; statePath?: string };
type Turn = {
  turn: number;
  startedAt: string;
  source: string;
  user: string;
  assistant: string;
  tools: Strs;
};
type Sess = {
  sessionId: string;
  lastTurn: number;
  latestTurn: number;
  parent?: DreamSessionParent;
  turns: readonly Turn[];
};
type SessAcc = { sessionId: string; lastTurn: number; turns: Turn[] };
type PlanIn = { planPath: string; sessions: readonly Sess[]; skipped: Sk; readError?: string };
type LC = (typeof LIFECYCLES)[number];
type PlanBase = { planPath: string; lifecycle: LC; specStatus: S; latestModified: S; logBytes: N };
type StoredPlan = PlanBase & { notesCompleted: number; notesTotal: number };
type Kind = (typeof DOC_KINDS)[number];
type DocSec = { kind: Kind; count: number; maxNumber: N; hasIndex: boolean };
type DocBase = { domain: string; contextBytes: N; contextModified: S; sections: readonly DocSec[] };
type DocInv = DocBase & { guideModified: S; latestPlanModified: S; stale: boolean };
type ScanBase = { rootDir: string; statePath: string; state: DreamState; docs: DocInv[] };
export type DreamWarning = { planPath: string; skipped: Sk; readError?: string };
export type DreamScanResult = ScanBase & {
  domains: { domain: string; plans: PlanIn[] }[];
  inventory: { domain: string; plans: StoredPlan[] }[];
  warnings: DreamWarning[];
};
type Res = DreamScanResult;
type StreamResult = { nextOffset: number; error?: string };

const pendingHints = new Map<string, Map<string, DreamLogHint>>();
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNonNegInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;
const hasNums = (o: Record<string, unknown>, ks: Strs): boolean =>
  ks.every((k: string): boolean => isNum(o[k]));
const statOf = (f: string): Stats | undefined => fs.statSync(f, { throwIfNoEntry: false });
const day = (iso: S): string => (iso ? iso.slice(0, 10) : "无");
const kb = (b: N): string => (b === null ? "无" : `${Math.round(b / 1024)} KB`);
const pad = (n: N): string => (n === null ? "—" : String(n).padStart(3, "0"));
const slash = (p: string): string => p.replaceAll("\\", "/");
const tName = (t: unknown): Strs =>
  isRecord(t) && typeof t["name"] === "string" ? [t["name"]] : [];
const lastTurn = (st: DreamState, p: string, s: string): number =>
  Number(st.plans[p]?.sessions?.[s]?.lastTurn) || 0;
export const defaultStatePath = (): string =>
  join(resolveDshHome(), "toolkit", "nano-flow-dream.json");
const safe = <T>(fn: () => T, fb: T): T => {
  try {
    return fn();
  } catch {
    return fb;
  }
};
const entries = (d: string): Dirent[] =>
  safe((): Dirent[] => fs.readdirSync(d, { withFileTypes: true }), []);
const dirs = (d: string): string[] =>
  entries(d)
    .flatMap((e: Dirent): string[] => (e.isDirectory() ? [e.name] : []))
    .sort();
const parseObj = (s: string): Record<string, unknown> | null =>
  safe((): Record<string, unknown> | null => {
    const r: unknown = JSON.parse(s);
    return isRecord(r) ? r : null;
  }, null);
const oneLine = (s: string): string =>
  s
    .replaceAll(/\s+/gu, " ")
    .trim()
    .replace(/^(.{80}).+$/u, "$1…");
const readParent = (v: unknown): DreamSessionParent | null => {
  if (!isRecord(v) || typeof v["sessionId"] !== "string" || !v["sessionId"]) return null;
  const agentName =
    typeof v["agentName"] === "string" && v["agentName"] ? v["agentName"] : undefined;
  return agentName ? { sessionId: v["sessionId"], agentName } : { sessionId: v["sessionId"] };
};
const readParentsMap = (v: unknown): ParentMap => {
  const out: ParentMap = {};
  if (!isRecord(v)) return out;
  for (const [sid, raw] of Object.entries(v)) {
    const parent = readParent(raw);
    if (sid && parent) out[sid] = parent;
  }
  return out;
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
// 按固定块在字节层按 0x0a 切行，仅推进 nextOffset 到最后一个完整 \n 之后，保留末尾半行留待下次读取。
const streamLogLines = (
  file: string,
  startOffset: number,
  onLine: (line: string) => void,
): StreamResult => {
  let fd: number | undefined;
  let nextOffset = startOffset;
  let pos = startOffset;
  const parts: Buffer[] = [];
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  try {
    fd = fs.openSync(file, "r");
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK_BYTES, pos);
      if (n <= 0) break;
      const base = pos;
      pos += n;
      const chunk = buf.subarray(0, n);
      let start = 0;
      for (let nl = chunk.indexOf(0x0a, 0); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
        const slice = chunk.subarray(start, nl);
        const lineBuf = parts.length ? Buffer.concat([...parts, slice]) : slice;
        parts.length = 0;
        const end =
          lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d
            ? lineBuf.length - 1
            : lineBuf.length;
        nextOffset = base + nl + 1;
        start = nl + 1;
        onLine(lineBuf.toString("utf8", 0, end));
      }
      if (start < n) parts.push(Buffer.from(chunk.subarray(start, n)));
    }
    return { nextOffset };
  } catch (err: unknown) {
    return { nextOffset, error: err instanceof Error ? err.message : String(err) };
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
  return safe((): S => pick(FM_RE.exec(fs.readFileSync(file, "utf8"))?.[1] ?? ""), null);
};
const readState = (file: string): DreamState => {
  const raw = safe(
    (): Record<string, unknown> | null => parseObj(fs.readFileSync(file, "utf8")),
    null,
  );
  if (!raw || raw["version"] !== STATE_VERSION) return { version: STATE_VERSION, plans: {} };
  const plans = isRecord(raw["plans"]) ? (raw["plans"] as DreamState["plans"]) : {};
  const logHints: Record<string, DreamLogHint> = {};
  const isHint = (v: unknown): v is DreamLogHint =>
    isRecord(v) &&
    isNonNegInt(v["size"]) &&
    isNum(v["mtimeMs"]) &&
    isNonNegInt(v["offset"]) &&
    v["offset"] <= v["size"] &&
    isRecord(v["maxTurnBySession"]) &&
    isRecord(v["skipped"]) &&
    hasNums(v["skipped"], ["malformed", "unknown", "invalidTurn"]);
  if (isRecord(raw["logHints"]))
    for (const [p, v] of Object.entries(raw["logHints"]))
      if (isHint(v)) {
        const sp = readParentsMap(v["sessionParents"]);
        logHints[p] = {
          size: v.size,
          mtimeMs: v.mtimeMs,
          offset: v.offset,
          maxTurnBySession: v.maxTurnBySession,
          skipped: v.skipped,
          ...(Object.keys(sp).length ? { sessionParents: sp } : {}),
        };
      }
  return Object.keys(logHints).length
    ? { version: STATE_VERSION, plans, logHints }
    : { version: STATE_VERSION, plans };
};
const parseTurn = (rec: Record<string, unknown>): { sessionId: string; turn: Turn } | null => {
  const sid = rec["sessionId"];
  const turn = rec["turn"];
  const input = rec["input"];
  const output = rec["output"];
  if (
    typeof sid !== "string" ||
    !sid ||
    typeof turn !== "number" ||
    !Number.isInteger(turn) ||
    turn < 1 ||
    !isRecord(input) ||
    typeof input["text"] !== "string" ||
    !isRecord(output) ||
    typeof output["text"] !== "string"
  )
    return null;
  const tools = (Array.isArray(rec["tools"]) ? rec["tools"] : []).flatMap(tName).slice(0, 8);
  const startedAt = typeof rec["startedAt"] === "string" ? rec["startedAt"] : "";
  const source = typeof input["source"] === "string" ? input["source"] : "";
  return {
    sessionId: sid,
    turn: {
      turn,
      startedAt,
      source,
      user: oneLine(input["text"]),
      assistant: oneLine(output["text"]),
      tools,
    },
  };
};
type LogAcc = {
  st: DreamState;
  planPath: string;
  skipped: Sk;
  maxTurn: NumMap;
  parents: ParentMap;
  bySess: Map<string, SessAcc>;
};
const ingestLogLine = (acc: LogAcc, line: string): void => {
  if (!line.trim()) return;
  const rec = parseObj(line);
  if (!rec) acc.skipped.malformed += 1;
  else if (rec["v"] !== LOG_VERSION) acc.skipped.unknown += 1;
  else if (rec["type"] === LOG_RECORD_TYPE.session) {
    const sid = rec["sessionId"];
    const parent = readParent(rec["parent"]);
    if (typeof sid === "string" && sid && parent) acc.parents[sid] = parent;
  } else if (rec["type"] === LOG_RECORD_TYPE.event) return;
  else if (rec["type"] !== LOG_RECORD_TYPE.turn) acc.skipped.unknown += 1;
  else {
    const parsed = parseTurn(rec);
    if (!parsed) acc.skipped.invalidTurn += 1;
    else {
      const { sessionId: sid, turn } = parsed;
      acc.maxTurn[sid] = Math.max(acc.maxTurn[sid] ?? 0, turn.turn);
      const e = acc.bySess.get(sid) ?? {
        sessionId: sid,
        lastTurn: lastTurn(acc.st, acc.planPath, sid),
        turns: [],
      };
      if (turn.turn > e.lastTurn) e.turns.push(turn);
      acc.bySess.set(sid, e);
    }
  }
};
// 扫 Plan log（纯 v2）：利用 logHints 实现零读盘跳过与分块增量流式读。
const scanLog = (st: DreamState, key: string, p: string, file: string, stf: Stats): PlanIn => {
  if (!pendingHints.has(key) && pendingHints.size >= 64) pendingHints.clear();
  const bucket = pendingHints.get(key) ?? pendingHints.set(key, new Map()).get(key)!;
  const hint = st.logHints?.[p];
  const okTurn = ([s, t]: [string, number]): boolean => isNum(t) && t <= lastTurn(st, p, s);
  const cov = !!hint && Object.entries(hint.maxTurnBySession).every(okTurn);
  if (cov && stf.size === hint.offset && stf.mtimeMs === hint.mtimeMs)
    return (bucket.set(p, hint), { planPath: p, sessions: [], skipped: { ...hint.skipped } });
  const inc = cov && stf.size > hint.offset;
  const off = inc ? hint.offset : 0;
  const skipped: Sk = inc ? { ...hint.skipped } : { malformed: 0, unknown: 0, invalidTurn: 0 };
  const maxTurn: NumMap = inc ? { ...hint.maxTurnBySession } : {};
  const parents: ParentMap = inc ? readParentsMap(hint.sessionParents) : {};
  const bySess = new Map<string, SessAcc>();
  const acc: LogAcc = { st, planPath: p, skipped, maxTurn, parents, bySess };
  const stream = streamLogLines(file, off, (line: string): void => ingestLogLine(acc, line));
  if (stream.error !== undefined)
    return (bucket.delete(p), { planPath: p, sessions: [], skipped, readError: stream.error });
  bucket.set(p, {
    size: Math.max(stf.size, stream.nextOffset),
    mtimeMs: stf.mtimeMs,
    offset: stream.nextOffset,
    maxTurnBySession: maxTurn,
    skipped: { ...skipped },
    ...(Object.keys(parents).length ? { sessionParents: parents } : {}),
  });
  const sessions: Sess[] = [...bySess.values()].map((e: SessAcc): Sess => {
    const parent = parents[e.sessionId];
    return {
      ...e,
      latestTurn: e.turns.reduce((m: number, t: Turn): number => Math.max(m, t.turn), e.lastTurn),
      ...(parent ? { parent } : {}),
    };
  });
  sessions.sort((a: Sess, b: Sess): number => a.sessionId.localeCompare(b.sessionId));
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
      if (scanned.readError || sk.malformed + sk.unknown + sk.invalidTurn)
        res.warnings.push({
          planPath,
          skipped: sk,
          ...(scanned.readError ? { readError: scanned.readError } : {}),
        });
      if (scanned.sessions.some((s: Sess): boolean => s.turns.length > 0)) plans.push(scanned);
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
    const turn = Math.max(lastTurn({ version: STATE_VERSION, plans }, p, m.sessionId), m.turn);
    const prev = plans[p]?.sessions;
    plans[p] = { sessions: { ...prev, [m.sessionId]: { lastTurn: turn, updatedAt: now } } };
    if (bucket?.has(p)) logHints[p] = bucket.get(p)!;
  }
  const next: DreamState = Object.keys(logHints).length
    ? { version: STATE_VERSION, plans, logHints }
    : { version: STATE_VERSION, plans };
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
const fmtWarning = (w: DreamWarning): string => {
  const parts: string[] = [];
  if (w.readError) parts.push(`读取失败（${w.readError}）`);
  if (w.skipped.malformed + w.skipped.unknown + w.skipped.invalidTurn)
    parts.push(
      `坏行 ${w.skipped.malformed}、非 v2/未知记录 ${w.skipped.unknown}、无效 turn ${w.skipped.invalidTurn}`,
    );
  return `\n- ${w.planPath}：${parts.join("；")}`;
};
export const formatReport = (r: Res): string => {
  let out = `# dream 输入\n\n- 工作区：${r.rootDir}\n- 游标：${r.statePath}${Object.keys(r.state.plans).length ? "" : "（不存在、为空或旧版本，本次按全量处理）"}`;
  if (!r.domains.length) out += "\n\n- 新证据：无（本轮按存量 Plan 与领域文档盘点维护）";
  const fmtParent = (p?: DreamSessionParent): string =>
    p ? ` [子代理${p.agentName ? ` ${p.agentName}` : ""}←${p.sessionId}]` : "";
  const fmtT = (t: Turn): string =>
    `\n  - turn ${t.turn}${t.source && t.source !== "human" ? ` [${t.source}]` : ""}：${t.user}${t.tools.length ? `；工具 ${t.tools.join("/")}` : ""}`;
  for (const g of r.domains) {
    out += `\n\n## 新证据：${g.domain}（${g.plans.length} 个 Plan）`;
    for (const p of g.plans) {
      out += `\n\n#### ${p.planPath}`;
      for (const s of p.sessions)
        if (s.turns.length)
          out += `\n- ${s.sessionId}${fmtParent(s.parent)}：游标 lastTurn ${s.lastTurn}；新增 ${s.turns.length} 个 turn，turn 上界 ${s.latestTurn}${s.turns.slice(0, 30).map(fmtT).join("")}${s.turns.length > 30 ? `\n  - 其余 ${s.turns.length - 30} 个 turn 未列出，按需读 log.jsonl` : ""}`;
    }
  }
  if (r.warnings.length)
    out += `\n\n## 需要留意（有记录被跳过或读取失败）${r.warnings.map(fmtWarning).join("")}\n  仅支持 v2 轨迹记录；旧格式（如 v1 或 pi run）与未知类型会被跳过。`;
  out += "\n\n## 存量 Plan（active + reference，全部）";
  for (const g of r.inventory)
    out += `\n\n### ${g.domain}（${g.plans.length} 个）${g.plans.map((p: StoredPlan): string => `\n- ${p.planPath}｜${p.lifecycle}｜spec ${p.specStatus ?? "—"}｜note ${p.notesCompleted}/${p.notesTotal}｜最近改动 ${day(p.latestModified)}｜log ${kb(p.logBytes)}`).join("")}`;
  out += "\n\n## 领域文档盘点";
  for (const d of r.docs) {
    const secs = d.sections
      .map((s: DocSec): string => `${s.kind} ${s.count}（≤${pad(s.maxNumber)}）`)
      .join("/");
    out += `\n\n### ${d.domain}\n- CONTEXT ${kb(d.contextBytes)}（${day(d.contextModified)}）；${secs}；index ${d.sections.filter((s: DocSec): boolean => s.hasIndex).length}/${d.sections.length}；GUIDE ${d.guideModified ? "有" : "无"}\n${d.stale ? `- 域文档可能落后：是（最新 Plan ${day(d.latestPlanModified)} > CONTEXT ${day(d.contextModified)}）` : "- 域文档可能落后：否"}`;
  }
  return `${out}\n\n处理完、nano_flow_check 通过、git commit 成功后推进游标（只推进成功的 Plan + 会话）：\n  nano_flow_dream 的 mark 动作`;
};
export const formatMarkResult = (p: string, ms: readonly DreamMark[], st: DreamState): string =>
  `已推进游标：${p}${ms.map((m: DreamMark): string => `\n- ${slash(m.planPath)}#${m.sessionId} → turn ${lastTurn(st, slash(m.planPath), m.sessionId)}`).join("")}`;
