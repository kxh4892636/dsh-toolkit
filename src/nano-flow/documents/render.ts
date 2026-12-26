import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { isRecord } from "../../shared/guards.js";
import { KEBAB, relativePath, sortByName, type CheckReport, type Issue } from "./rules.js";

export const GENERATED_MARKER = "<!-- 由 nano_flow_check 生成，请勿手改 -->";
// 旧工作区由 nnf 标记。保留原标记和换行，避免仅因换工具或检出格式而重写全部索引。
const PRIOR_MARKER = "<!-- 由 nnf check 生成，请勿手改 -->";
export const managedTable = (prev: string, next: string): string | null => {
  if (!prev.trim()) return next;
  const lines = prev.trim().split(/\r?\n/u).filter(Boolean);
  if (lines.shift() !== next.split("\n", 1)[0]) return null;
  const marker = lines.shift();
  if (marker !== GENERATED_MARKER && marker !== PRIOR_MARKER) return null;
  if (lines.some((line) => !line.startsWith("|") || !line.trimEnd().endsWith("|"))) return null;
  const result = next.replace(GENERATED_MARKER, marker);
  return prev.includes("\r\n") ? result.replaceAll("\n", "\r\n") : result;
};
type Named = { name: string; description: string };
export type NumberedDocInput = Named & { fileName: string; status?: string | undefined };
type NDoc = NumberedDocInput;
export type NoteRowInput = NDoc & {
  status: string;
  reason?: string | undefined;
  nextStep?: string | undefined;
  related: readonly string[];
};
type NRow = NoteRowInput;
export type ContextDocInput = Named & {
  domain: string;
  file: string;
  data: Record<string, unknown>;
};
type CD = ContextDocInput;
type CDs = readonly CD[];
export type DomainRelation = { from: string; to: string; description: string };
type DR = DomainRelation;
export type TrackedRange = { kind: "missing" | "invalid" } | { kind: "found"; start: number };
type SyncOut = { content: string; changed: boolean };

const ORDER = ["blocked", "in_progress", "pending", "completed"];
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const prio = (s: string): number => ORDER.indexOf(s) + 1 || 99;
// 仅转义会破坏 Markdown 链接的 ASCII 字符，保留中文等非 ASCII 字符可读。
export const linkTarget = (file: string): string =>
  file.replace(/[^!-~]|["%#?()<>[\]\\^`{|}]/g, (c) =>
    c.charCodeAt(0) > 0x7f ? c : `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
export const normalizeCell = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v).replaceAll("|", "\\|").replaceAll(/\s+/gu, " ").trim()
    : "";
const norm = normalizeCell;
const link = (n: string, f: string): string => `[${norm(n)}](${linkTarget(f)})`;
const table = (head: readonly string[], rows: readonly (readonly string[])[], title = ""): string =>
  `${title ? `${title}\n\n` : ""}${GENERATED_MARKER}\n\n| ${head.join(" | ")} |\n| ${head.map(() => "---").join(" | ")} |${rows.map((r) => `\n| ${r.join(" | ")} |`).join("")}`;
const noteRow = (n: NRow, full: boolean): string[] => {
  const rel = n.related.length ? n.related.map(norm).join(", ") : "—";
  const ex = full ? [n.status, n.reason ? norm(n.reason) : "—", norm(n.nextStep ?? "—")] : [];
  return [link(n.name, n.fileName), norm(n.description), ...ex, rel];
};
export const renderTracked = (notes: readonly NRow[]): string => {
  const xs = notes
    .filter((n) => n.status !== "completed")
    .sort((l, r) => prio(l.status) - prio(r.status) || sortByName(l, r));
  return table(
    ["Name", "Description", "Status", "Reason", "Next Step", "Related Note"],
    xs.map((n) => noteRow(n, true)),
  );
};
export const renderNotesIndex = (notes: readonly NRow[]): string => {
  const rows = [...notes].sort(sortByName).map((n) => noteRow(n, false));
  return table(["Name", "Description", "Related Note"], rows, "# Notes Index");
};
export const checkRelatedSection = (root: string, f: string, body: string, err: Issue[]): void => {
  const fail = (message: string): void =>
    void err.push({ path: relativePath(root, f), rule: "related", message });
  const hits = [...body.matchAll(/^## 相关\s*$/gmu)];
  if (!hits[0]) return;
  if (hits.length > 1) fail("只允许一个「## 相关」段");
  const after = body.slice((hits[0].index ?? 0) + hits[0][0].length);
  if (/^#{2,6} /mu.test(after)) fail("「## 相关」必须是最后一个章节");
  const lines = (after.split(/^## /mu)[0] ?? "")
    .split(/\r?\n/u)
    .flatMap((l) => (l.trim() ? [l.trim()] : []));
  if (!lines.length) return fail("「## 相关」不能为空");
  const base = dirname(f);
  for (const line of lines) {
    const m = /^-\s*\[([^\]]+)\]\(([^)\s]+)\)\s+—\s+(.+)$/u.exec(line);
    if (!m) fail(`相关条目必须是「- [标题](相对.md) — 原因」：${line}`);
    else {
      const [target, reason, raw] = [m[2] ?? "", m[3] ?? "", (m[2] ?? "").split("#")[0] ?? ""];
      if (!raw.endsWith(".md")) fail(`相关链接只允许 .md：${target}`);
      let dec = raw;
      try {
        dec = decodeURIComponent(raw);
      } catch {
        /* 非法 % 序列按原文交存在性校验报错 */
      }
      if (!existsSync(resolve(base, dec))) fail(`相关链接目标不存在：${target}`);
      if (!reason.trim()) fail(`相关链接缺少原因：${target}`);
    }
  }
};
export const findTrackedRange = (txt: string, r: string, f: string, e: Issue[]): TrackedRange => {
  const bad = (m: string): TrackedRange => (
    e.push({ path: relativePath(r, f), rule: "spec", message: m }),
    { kind: "invalid" }
  );
  const hits = [...txt.matchAll(/^## 追踪 Note\s*$/gm)];
  if (hits.length > 1) return bad("只允许一个「## 追踪 Note」章节");
  if (!hits[0]) return { kind: "missing" };
  const start = hits[0].index ?? 0;
  return /^#{1,6} /m.test(txt.slice(start + hits[0][0].length))
    ? bad("「## 追踪 Note」必须是最后一个章节")
    : { kind: "found", start };
};
export const syncTrackedSection = (
  t: string,
  ns: readonly NRow[],
  r: string,
  f: string,
  e: Issue[],
): SyncOut => {
  const range = findTrackedRange(t, r, f, e);
  if (range.kind === "invalid") return { content: t, changed: false };
  const tracked = `## 追踪 Note\n\n${renderTracked(ns)}\n`;
  const prior = range.kind === "found" ? t.slice(range.start) : "";
  const body = prior.trim() === "## 追踪 Note" ? tracked : managedTable(prior, tracked);
  if (!body) {
    e.push({ path: relativePath(r, f), rule: "spec", message: "追踪 Note 含手写内容，已保留原文" });
    return { content: t, changed: false };
  }
  const next =
    range.kind === "found" ? `${t.slice(0, range.start)}${body}` : `${t.trimEnd()}\n\n${body}`;
  return { content: next, changed: next !== t };
};
export const validateRelations = (
  r: string,
  s: CDs,
  c: CDs,
  e: Issue[],
  existing?: readonly string[],
): DR[] => {
  const byDom = new Map(c.map((x) => [x.domain, x.name]));
  for (const slug of existing ?? []) if (!byDom.has(slug)) byDom.set(slug, slug);
  const [rels, seen]: [DR[], Set<string>] = [[], new Set()];
  for (const ctx of s) {
    const dec = ctx.data["relations"];
    if (dec === undefined || dec === null) continue;
    const bad = (rule: string, message: string): void =>
      void e.push({ path: relativePath(r, ctx.file), rule, message });
    if (!Array.isArray(dec)) bad("header", "relations 必须是数组");
    else
      for (const rel of dec) {
        if (!isRecord(rel)) bad("relation", "relation 必须是对象");
        else {
          const { to, description: d } = rel;
          if (typeof to !== "string" || !KEBAB.test(to))
            bad("relation", "relation.to 必须是 kebab-case 域名");
          else if (typeof d !== "string" || !d.trim())
            bad("relation", "relation.description 不能为空");
          else if (!byDom.has(to)) bad("relation", `relation.to 指向不存在的域 ${to}`);
          else if (seen.has(`${ctx.domain}->${to}`))
            bad("relation", `关系 ${ctx.domain}->${to} 重复定义`);
          else {
            seen.add(`${ctx.domain}->${to}`);
            rels.push({ from: ctx.name, to: byDom.get(to)!, description: d });
          }
        }
      }
  }
  return rels.sort((l, x) => cmp(l.from, x.from) || cmp(l.to, x.to));
};
const linkIndex = (title: string, xs: readonly NDoc[], st = false): string => {
  const row = (i: NDoc): string[] => [
    link(i.name, i.fileName),
    norm(i.description),
    ...(st ? [i.status ?? "—"] : []),
  ];
  return table(
    st ? ["Name", "Description", "Status"] : ["Name", "Description"],
    xs.map(row),
    title,
  );
};
export const renderQuestionsIndex = (xs: readonly NDoc[]): string => linkIndex("# Questions", xs);
export const renderAdrIndex = (xs: readonly NDoc[]): string => linkIndex("# ADR", xs, true);
export const renderWorkflowsIndex = (xs: readonly NDoc[]): string => linkIndex("# Workflows", xs);
export const formatText = (r: CheckReport): string => {
  const fmt = (xs: readonly Issue[]): string =>
    xs.map((i) => `${i.path}: [${i.rule}] ${i.message}`).join("\n");
  let out = r.ok
    ? "领域文档校验通过。"
    : `领域文档校验失败，共 ${r.errors.length} 项：\n${fmt(r.errors)}`;
  if (r.warnings.length) out += `\n警告 ${r.warnings.length} 项：\n${fmt(r.warnings)}`;
  if (r.fixed.length) out += `\n已自动修复 ${r.fixed.length} 项：\n${fmt(r.fixed)}`;
  if (r.updated.length)
    out += `\n已更新索引 ${r.updated.length} 个：\n${r.updated.map((f) => `- ${f}`).join("\n")}`;
  return out;
};
