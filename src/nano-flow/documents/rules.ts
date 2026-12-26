import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { DEFAULT_NANO_FLOW_SETTINGS, type NanoFlowSettings } from "../../contract.js";
import { describeError, isRecord } from "../../shared/guards.js";

import { isPlanId } from "../workspace.js";
export { lifecycles as PLAN_LIFECYCLES, type Lifecycle as PlanLifecycle } from "../workspace.js";
const DOC_KINDS = ["context", "question", "adr", "workflow", "spec", "note"] as const;
export type DocKind = (typeof DOC_KINDS)[number] | "skill";
const NOTE_STATUSES = ["pending", "in_progress", "blocked", "completed"] as const;
export const SPEC_STATUSES = ["pending", "in_progress", "completed"] as const;
const ADR_STATUSES = ["proposed", "accepted", "deprecated", "superseded"] as const;
const NAME_MAX_CHARS = 89;
const REASON_MAX_CHARS = 233;
const NEXT_STEP_MAX_CHARS = 233;
export const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PLAN_NAME = /^(\d{4}-\d{2}-\d{2})-(.+)$/u;
export const NUMBERED_NAME = /^(\d{3})-(.+)$/u;
const HAN = /\p{Script=Han}/u;
const B = ["name", "description", "metadata"] as const;
const HEADER_KEYS: Readonly<Record<DocKind, readonly string[]>> = {
  skill: B,
  context: [...B, "relations"],
  question: B,
  adr: [...B, "status"],
  workflow: B,
  spec: ["id", ...B, "status"],
  note: [...B, "status", "reason", "related_noted", "next_step"],
};
export const SIZE_LIMIT_KEY = Object.fromEntries(
  DOC_KINDS.map((k) => [k, `${k}MaxBytes`]),
) as Readonly<Record<(typeof DOC_KINDS)[number], keyof CheckLimits>>;
export const SIZE_ADVICE: Readonly<Record<(typeof DOC_KINDS)[number], string>> = {
  note: "；单条 note 放不下时拆成多个独立 note（各自新的 NNN 编号）",
  question: "；单个 question 放不下时拆成多个独立 question 文件（各自新的 NNN 编号）",
  adr: "；单个 ADR 放不下时拆成多个独立 ADR 文件（各自新的 NNN 编号）",
  spec: "；请把细节下沉到 note 或领域文档，并在 spec.md 留指针",
  context: "；CONTEXT 上限足够大，请压缩，不拆分",
  workflow:
    "；workflow 放不下时按领域功能垂直划分子目录，把细节下沉到对应功能目录（不按 reference/scripts 水平分层），入口只留步骤",
};
type Rec = Record<string, unknown>;
type Fail = (r: string, m: string) => void;
export type Issue = { path: string; rule: string; message: string };
type Issues = readonly Issue[];
export type CheckLimits = Omit<
  NanoFlowSettings,
  "rotateAt" | "subagentThresholdRatio" | "modelIdleTimeoutSec"
>;
type ReportBase = { ok: boolean; errors: Issues; warnings: Issues; fixed: Issues };
export type CheckReport = ReportBase & { updated: readonly string[] };
export type ParsedDoc =
  | { kind: "missing" }
  | { kind: "invalid"; detail: string }
  | { kind: "ok"; data: Rec; body: string };
export type WriteOutcome = "written" | "unchanged" | "rejected";
export type WorkspaceWriter = { write(file: string, content: string): WriteOutcome };
export type PlannedFix = { rule: string; message: string };
type OkDoc = Extract<ParsedDoc, { kind: "ok" }>;
type PF = readonly PlannedFix[];
type FixPlan = Omit<OkDoc, "kind"> & { content: string; renamedFrom: string; fixes: PF };
type RenOut = { content: string; changed: boolean };

const {
  modelIdleTimeoutSec: _timeout,
  rotateAt: _omit,
  subagentThresholdRatio: _threshold,
  ...baseLimits
} = DEFAULT_NANO_FLOW_SETTINGS;
export const DEFAULT_CHECK_LIMITS: CheckLimits = baseLimits;
export const normalizeLimits = (raw: unknown): CheckLimits => {
  const out: Record<string, number> = { ...DEFAULT_CHECK_LIMITS };
  if (isRecord(raw))
    for (const k of Object.keys(DEFAULT_CHECK_LIMITS))
      if (typeof raw[k] === "number" && Number.isFinite(raw[k]) && raw[k] > 0) out[k] = raw[k];
  return out as unknown as CheckLimits;
};
export const relativePath = (r: string, t: string): string => relative(r, t).replaceAll("\\", "/");
export const isSingleLine = (v: string): boolean => !/[\r\n]/u.test(v);
export const collapseToSingleLine = (v: unknown): string =>
  String(v).replaceAll(/\s+/gu, " ").trim();
const ESC: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\t": "\\t" };
export const yamlEscape = (v: string): string =>
  v.replace(/\r?\n|[\r\\"\t]/g, (c) => ESC[c] ?? " ");
export const isValidDate = (v: string): boolean => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  return !!m && new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!)).toISOString().slice(0, 10) === v;
};
export const nameProblem = (kind: "domain" | "plan" | "numbered", v: string): string | null => {
  if (kind === "domain") return KEBAB.test(v) ? null : "domain 必须是 kebab-case";
  if (/[\\/]/u.test(v)) return "名称不能包含路径分隔符";
  if (kind === "plan") {
    const m = PLAN_NAME.exec(v);
    if (m && isValidDate(m[1]!) && HAN.test(m[2]!)) return null;
    return "Plan 目录名必须是 YYYY-MM-DD-中文工作名";
  }
  if (!v.trim()) return "缺少 name";
  if (!isSingleLine(v)) return "name 必须是单行";
  if (v.length > NAME_MAX_CHARS) return `name 共 ${v.length} 字，超过 ${NAME_MAX_CHARS}`;
  if (!NUMBERED_NAME.test(v)) return "name 必须是三位数字前缀，例如 001-标题";
  return HAN.test(v) ? null : "名称必须包含中文标题";
};
export const sortByName = (l: { readonly name: string }, r: { readonly name: string }): number => {
  const [lp, rp] = [Number(l.name.slice(0, 3)), Number(r.name.slice(0, 3))];
  if (Number.isFinite(lp) && Number.isFinite(rp) && lp !== rp) return lp - rp;
  return l.name < r.name ? -1 : l.name > r.name ? 1 : 0;
};
const FM_RE = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u;
const NUM_RE =
  /^[+-]?(?:0[xXoO][0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\.\d+|\.(?:inf|nan))$/i;
const UNSAFE_PLAIN = /^[|>[\]{}&*!%@`?,'"]|^[-:](?: |$)| #|: |:$/u;
const scalarFast = (s: string): unknown => {
  if (s === "true" || s === "false") return s === "true";
  if (s === "null" || s === "~") return null;
  if (/^(?:true|false|null)$/i.test(s)) return undefined;
  if (/^'[^']*'$/.test(s) || /^"[^"\\]*"$/.test(s)) return s.slice(1, -1);
  return UNSAFE_PLAIN.test(s) || NUM_RE.test(s) ? undefined : s;
};
// 扁平标量与单层数组快速路径；遇到嵌套、块标量或复杂语法回落 yaml.parse。
const parseYamlFast = (block: string): Rec | undefined => {
  const [out, lines]: [Rec, string[]] = [{}, block.split(/\r?\n/)];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim() || line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*)|())$/.exec(line);
    if (!m || Object.hasOwn(out, m[1]!)) return undefined;
    const [key, raw] = [m[1]!, (m[2] ?? "").trim()];
    let val: unknown = null;
    if (raw.startsWith("[")) {
      const inner = raw.endsWith("]") ? raw.slice(1, -1).trim() : null;
      if (inner === null || /[[\]{}\\]/.test(inner)) return undefined;
      val = inner ? inner.split(",").map((p) => (p.trim() ? scalarFast(p.trim()) : undefined)) : [];
      if ((val as unknown[]).includes(undefined)) return undefined;
    } else if (raw) val = scalarFast(raw);
    else if (/^[ \t]/.test(lines[i + 1] ?? "")) {
      const items: unknown[] = [];
      while (/^[ \t]/.test(lines[i + 1] ?? "")) {
        const im = /^[ \t]+-[ \t]+(.*)$/.exec(lines[++i] ?? "");
        const item = im ? scalarFast(im[1]!.trim()) : undefined;
        if (item === undefined) return undefined;
        items.push(item);
      }
      val = items;
    }
    if (val === undefined) return undefined;
    out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
};
export const parseFrontmatter = (content: string): ParsedDoc => {
  const m = FM_RE.exec(content);
  if (!m) return { kind: "missing" };
  const [block, body] = [m[1] ?? "", content.slice(m[0].length)];
  const fast = parseYamlFast(block);
  if (fast) return { kind: "ok", data: fast, body };
  try {
    const d: unknown = parseYaml(block);
    return isRecord(d)
      ? { kind: "ok", data: d, body }
      : { kind: "invalid", detail: "YAML 头必须是对象" };
  } catch (e) {
    return { kind: "invalid", detail: describeError(e) };
  }
};
const quoteVal = (v: string, q: string): string => {
  const bad = !v || v !== v.trim() || /[:](?: |$)| #|^[-?:,[\]{}#&*!|>'"%@`]/u.test(v);
  const eff = !q && bad ? "'" : q;
  if (!eff) return v;
  return `${eff}${eff === "'" ? v.replaceAll("'", "''") : v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}${eff}`;
};
type FmFn = (lines: string[], i: number, end: number, rest: string) => boolean;
const isCont = (s: string): boolean => !s.trim() || /^[ \t]/u.test(s);
const editFmKey = (txt: string, key: string, fn: FmFn): string | null => {
  const m = FM_RE.exec(txt);
  if (!m) return null;
  const [lines, re] = [(m[1] ?? "").split(/\r?\n/u), new RegExp(`^${key}:[ \\t]*(.*)$`, "u")];
  const i = lines.findIndex((l) => re.test(l));
  let end = i + 1;
  while (i !== -1 && end < lines.length && isCont(lines[end] ?? "")) end += 1;
  const rest = i === -1 ? "" : (re.exec(lines[i] ?? "")?.[1] ?? "").trim();
  return fn(lines, i, end, rest)
    ? `${txt.startsWith("\uFEFF") ? "\uFEFF" : ""}---\n${lines.join("\n")}\n---\n${txt.slice(m[0].length)}`
    : txt;
};
export const setFrontmatterScalar = (txt: string, key: string, val: string): string | null =>
  editFmKey(txt, key, (lines, i, end, rest) => {
    const q = rest[0] === "'" || rest[0] === '"' ? rest[0] : "";
    if (i === -1) lines.push(`${key}: ${quoteVal(val, "'")}`);
    else lines.splice(i, end - i, `${key}: ${quoteVal(val, q)}`);
    return true;
  });
export const removeFrontmatterKey = (txt: string, key: string): string | null =>
  editFmKey(txt, key, (lines, i, end) => (i === -1 ? false : (lines.splice(i, end - i), true)));
const FLOW_TOK = /'(?:''|[^'])*'|"(?:\\.|[^"\\])*"|[^,\r\n\s][^,\r\n]*/gu;
const replaceItem = (raw: string, renames: ReadonlyMap<string, string>): string => {
  const m = /^(['"])([\s\S]*)\1$/u.exec(raw);
  if (m) {
    const [q, body] = [m[1]!, m[2]!];
    const unesc = q === "'" ? body.replaceAll("''", "'") : body.replaceAll(/\\(["\\])/gu, "$1");
    const to = renames.get(unesc);
    return to === undefined ? raw : quoteVal(to, q);
  }
  const to = renames.get(raw);
  return to === undefined ? raw : quoteVal(to, "");
};
// 仅替换 frontmatter 内 related_noted 区域的引用，不误改正文及其他头字段。
export const propagateRenames = (txt: string, renames: ReadonlyMap<string, string>): RenOut => {
  if (!renames.size) return { content: txt, changed: false };
  const next = editFmKey(txt, "related_noted", (lines, i, end) => {
    if (i === -1) return false;
    const seg = lines.slice(i, end).join("\n");
    const flow = /^(related_noted:[ \t\r\n]*\[)([\s\S]*)(\][ \t]*(?:#[^\r\n]*)?)$/u.exec(seg);
    const out = flow
      ? `${flow[1]}${flow[2]!.replace(FLOW_TOK, (tok) => {
          const m = /^(.*?)([ \t]*)$/u.exec(tok)!;
          return `${replaceItem(m[1]!, renames)}${m[2]!}`;
        })}${flow[3]}`
      : seg.replace(
          /^([ \t]*-[ \t]+)(.+?)([ \t]*)$/gmu,
          (_w, pre: string, item: string, post: string) =>
            `${pre}${replaceItem(item, renames)}${post}`,
        );
    return out === seg ? false : (lines.splice(i, end - i, ...out.split("\n")), true);
  });
  return next && next !== txt ? { content: next, changed: true } : { content: txt, changed: false };
};
const NUMBERED = new Set<DocKind>(["adr", "question", "note", "workflow"]);
const STAT: Partial<Record<DocKind, readonly string[]>> = {
  adr: ADR_STATUSES,
  spec: SPEC_STATUSES,
  note: NOTE_STATUSES,
};
// 批量规划确定性字段修复并只重解析一次。
export const planFieldFixes = (kind: DocKind, content: string, p: OkDoc, exp?: string): FixPlan => {
  if (kind === "skill") return { content, data: p.data, body: p.body, renamedFrom: "", fixes: [] };
  const fixes: PlannedFix[] = [];
  let [next, renamedFrom] = [content, ""];
  const d = p.data;
  const apply = (rw: string | null, rule: string, message: string): boolean =>
    rw !== null && rw !== next ? ((next = rw), fixes.push({ rule, message }), true) : false;
  const set = (k: string, v: string, r: string, m: string): boolean =>
    apply(setFrontmatterScalar(next, k, v), r, m);
  const flds =
    kind === "note" ? ["name", "description", "reason", "next_step"] : ["name", "description"];
  for (const f of flds)
    if (typeof d[f] === "string" && !isSingleLine(d[f]))
      set(f, collapseToSingleLine(d[f]), "header", `${f} 多行合并为单行`);
  const { status, reason, name } = d;
  if (kind === "note" && status !== "blocked" && typeof reason === "string" && reason.trim())
    apply(removeFrontmatterKey(next, "reason"), "header", "非 blocked 的 note 去掉 reason");
  if (exp !== undefined && typeof name === "string") {
    const cur = isSingleLine(name) ? name : collapseToSingleLine(name);
    if (cur !== exp && set("name", exp, "name", `name 对齐文件名为 ${exp}（原 ${cur}）`))
      renamedFrom = cur;
  }
  const rep = fixes.length ? parseFrontmatter(next) : null;
  return rep?.kind === "ok"
    ? { content: next, data: rep.data, body: rep.body, renamedFrom, fixes }
    : { content, data: p.data, body: p.body, renamedFrom: "", fixes: [] };
};
// 校验 YAML 头全部字段；返回 false 表示 name 严重缺失/非单行应跳过后续校验。
export const validateDocHeaders = (k: DocKind, d: Rec, lim: CheckLimits, fail: Fail): boolean => {
  const has = (v: unknown): boolean => v !== undefined && v !== null;
  const hdr = (m: string): void => fail("header", m);
  const line = (key: string, max: number, req: boolean): void => {
    const v = d[key];
    if (!has(v) || v === "") return req ? hdr(`缺少 ${key}`) : undefined;
    if (typeof v !== "string") hdr(`${key} 必须是字符串`);
    else if (!isSingleLine(v)) hdr(`${key} 必须是单行`);
    else if (v.length > max) hdr(`${key} 共 ${v.length} 字，超过 ${max}`);
  };
  for (const key of Object.keys(d))
    if (!HEADER_KEYS[k].includes(key)) hdr(`未知头字段 ${key}；自由扩展请放进 metadata`);
  const { name, description: desc, metadata: meta, status, reason, related_noted: rel } = d;
  if (typeof name !== "string" || !name.trim()) return (hdr("缺少 name"), false);
  if (!isSingleLine(name)) return (hdr("name 必须是单行"), false);
  const numProb = NUMBERED.has(k) ? nameProblem("numbered", name) : null;
  if (numProb) fail(numProb === "名称必须包含中文标题" ? "name" : "header", numProb);
  else if (!NUMBERED.has(k) && name.length > NAME_MAX_CHARS)
    hdr(`name 共 ${name.length} 字，超过 ${NAME_MAX_CHARS}`);
  if (typeof desc !== "string" || !desc.trim()) hdr("缺少 description");
  else line("description", lim.noteDescriptionMaxChars, true);
  if (has(meta) && !isRecord(meta)) hdr("metadata 必须是对象");
  if (k === "spec" && !isPlanId(d["id"])) fail("id", "spec.md 的顶层 id 必须是有效 UUID");
  const valid = STAT[k];
  if (
    valid &&
    (k !== "adr" || has(status)) &&
    (typeof status !== "string" || !valid.includes(status))
  )
    hdr(`${k === "adr" ? "ADR" : k} status 必须是 ${valid.join(" | ")}`);
  if (k === "note") {
    if (status === "blocked") line("reason", REASON_MAX_CHARS, true);
    else if (has(reason) && reason !== "") hdr("只有 blocked 的 note 才写 reason");
    line("next_step", NEXT_STEP_MAX_CHARS, status !== "completed");
    if (has(rel) && (!Array.isArray(rel) || rel.some((i) => typeof i !== "string")))
      hdr("related_noted 必须是 name 字符串数组");
  }
  return true;
};
// 带 rootReal 与目录校验缓存的工作区原子写器，防越界与半截写。
export const createWorkspaceWriter = (rootDir: string, onErr: Fail): WorkspaceWriter => {
  const [root, verified] = [resolve(rootDir), new Set<string>()];
  let rootReal: string | null = null;
  const esc = (p: string): boolean => {
    const [r, rp] = [(rootReal ??= fs.realpathSync(root)), fs.realpathSync(p)];
    return rp !== r && !rp.startsWith(`${r}${sep}`);
  };
  return {
    write: (file: string, content: string): WriteOutcome => {
      const rej = (m: string): WriteOutcome => (onErr(file, m), "rejected");
      const full = resolve(file);
      if (!full.startsWith(`${root}${sep}`)) return rej("目标不在工作区内，拒绝写入");
      let tmp = "";
      try {
        const dir = dirname(full);
        if (!verified.has(dir)) {
          let anc = dir;
          while (!fs.lstatSync(anc, { throwIfNoEntry: false })) {
            const parent = dirname(anc);
            if (parent === anc) break;
            anc = parent;
          }
          if (esc(anc)) return rej("目标解析到工作区外，拒绝写入");
          fs.mkdirSync(dir, { recursive: true });
          if (esc(dir)) return rej("目标解析到工作区外，拒绝写入");
          verified.add(dir);
        }
        if (fs.existsSync(full)) {
          if (esc(full)) return rej("目标文件解析到工作区外，拒绝写入");
          if (fs.readFileSync(full, "utf8") === content) return "unchanged";
        }
        const dest = `${full}.${randomUUID()}.tmp`;
        const fd = fs.openSync(dest, "wx");
        tmp = dest;
        try {
          fs.writeFileSync(fd, content, "utf8");
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmp, full);
        return "written";
      } catch (e) {
        if (tmp) fs.rmSync(tmp, { force: true });
        return rej(`写入失败: ${describeError(e)}`);
      }
    },
  };
};
