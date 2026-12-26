import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import { isRecord } from "../../shared/guards.js";
import { renderNotesIndex, renderTracked } from "../documents/render.js";
import {
  NUMBERED_NAME,
  PLAN_NAME,
  collapseToSingleLine,
  nameProblem,
  parseFrontmatter,
  relativePath,
  yamlEscape,
} from "../documents/rules.js";
import {
  optionalString as opt,
  requiredString as req,
  type ToolCallContext,
  type ToolDefinition,
  type ToolRuntime,
} from "../runtime.js";
import { domainDir, lifecycles, planDir, resolvePlan, type Lifecycle } from "../workspace.js";

const KINDS = ["domain", "plan", "note"] as const;
const DIRS = ["adr", "questions", "workflows"];
const docMd = (name: string, desc: string, meta: string, body: string, id?: string): string =>
  `---\n${id ? `id: ${id}\n` : ""}name: "${yamlEscape(name)}"\ndescription: "${yamlEscape(desc)}"\n${meta}\n---\n\n# ${name}\n\n${body}\n`;
const PLACEHOLDER = "{根据工作内容, 自由发挥的正文}";

type Rec = Record<string, unknown>;

const isLc = (v: string): v is Lifecycle => (lifecycles as readonly string[]).includes(v);
const list = (h: string, xs: string[]): string =>
  xs.length ? `\n${h}\n${xs.map((f) => `- ${f}`).join("\n")}` : "";
const sp = (description: string, vals?: readonly string[]): Rec =>
  vals ? { type: "string", enum: [...vals], description } : { type: "string", description };
const params = (required: string[], properties: Rec): Rec => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const checkLc = (v?: string): Lifecycle | undefined => {
  if (v !== undefined && !isLc(v)) throw new Error(`lifecycle 必须是 ${lifecycles.join(" | ")}`);
  return v;
};

const domainSkill = (slug: string, name: string, desc: string): string =>
  [
    "---",
    `name: "domain-${slug}"`,
    `description: "${yamlEscape(desc)}"`,
    "---",
    "",
    `# ${name}`,
    "",
    "## 触发",
    "",
    `处理 ${name} 相关问题、做本领域取舍，或维护本领域文档时加载本技能。`,
    "",
    "## 判断",
    "",
    "先读 [CONTEXT.md](CONTEXT.md) 对齐术语与边界。跨域共享约定放 common，不在本域复制。架构取舍写 `adr/`，复发问题写 `questions/`，可复用步骤写 `workflows/`。",
    "",
    "## 导航",
    "",
    "- [CONTEXT.md](CONTEXT.md) — 术语、边界与跨域关系",
    "- [adr/](adr/) — 架构决策",
    "- [questions/](questions/) — 复发问题",
    "- [workflows/](workflows/) — 操作步骤",
    "",
  ].join("\n");

const scaffoldDomain = async (ws: string, args: Rec, root: string): Promise<string> => {
  const dir = domainDir(ws, req(args, "domain"), root);
  const slug = basename(dir).slice("domain-".length);
  const context = join(dir, "CONTEXT.md");
  const skill = join(dir, "SKILL.md");
  const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
  const existing = stat(dir);
  if (existing && (!existing.isDirectory() || !stat(context)?.isFile()))
    throw new Error(`已存在同名 skill 且不是领域目录: ${relativePath(ws, dir)}`);
  const entry = stat(skill);
  if (entry && !entry.isFile()) throw new Error(`领域入口不是普通文件: ${relativePath(ws, skill)}`);
  const dirs = DIRS.map((d) => join(dir, d));
  for (const d of dirs) {
    const target = stat(d);
    if (target && !target.isDirectory())
      throw new Error(`领域分区不是目录: ${relativePath(ws, d)}`);
  }
  const parsed = existing && parseFrontmatter(await readFile(context, "utf8"));
  const meta = parsed?.kind === "ok" ? parsed.data : {};
  const name = collapseToSingleLine(opt(args, "name") ?? opt(meta, "name") ?? slug);
  const description = opt(args, "description") ?? opt(meta, "description");
  const desc = description && collapseToSingleLine(description);
  const created: string[] = [];
  const skipped: string[] = [];
  const put = async (file: string, content: string): Promise<void> => {
    const rel = relativePath(ws, file);
    if (stat(file)) return void skipped.push(rel);
    await writeFile(file, content, { flag: "wx" });
    created.push(rel);
  };
  await mkdir(dir, { recursive: true });
  const summary = desc ?? `${name} 的职责与术语，待补。`;
  await put(context, docMd(name, summary, "relations: []", summary));
  await put(
    skill,
    domainSkill(
      slug,
      name,
      desc ?? `${name} 领域指引：处理 ${name} 相关问题或维护领域文档时使用。`,
    ),
  );
  for (const d of dirs) await mkdir(d, { recursive: true });
  return `已创建/检查 domain: ${slug}\n目录: ${relativePath(ws, dir)}${list("新建:", created)}${list("已存在:", skipped)}\n下一步: 运行 nano_flow_check 生成索引。`;
};

const createPlan = async (ws: string, args: Rec): Promise<string> => {
  const name = req(args, "name");
  if (nameProblem("plan", name) !== null)
    throw new Error(`Plan name 必须是 YYYY-MM-DD-中文工作名: ${name}`);
  const lc = checkLc(opt(args, "lifecycle")) ?? "active";
  const dir = planDir(ws, lc, name);
  if (lstatSync(dir, { throwIfNoEntry: false }))
    throw new Error(`Plan 已存在: ${relativePath(ws, dir)}`);
  const title = (PLAN_NAME.exec(name)?.[2] ?? "").trim();
  const desc = collapseToSingleLine(opt(args, "description") ?? `${title} 的规格与进度。`);
  const id = randomUUID();
  const body = `${PLACEHOLDER}\n\n## 追踪 Note\n\n${renderTracked([])}`;
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir);
  await writeFile(join(dir, "spec.md"), docMd(title, desc, "status: pending", body, id), {
    flag: "wx",
  });
  await writeFile(join(dir, "notes_index.md"), `${renderNotesIndex([])}\n`, { flag: "wx" });
  return `已创建 Plan: ${lc}/${name}\nid: ${id}\n目录: ${relativePath(ws, dir)}\n下一步: 用 nano_flow_bind 绑定 Plan，填写 spec.md，再用 kind=note 建 note。`;
};

const selectPlan = (ws: string, args: Rec) => {
  if (args["domain"] !== undefined) throw new Error("domain 仅用于创建领域");
  return resolvePlan(ws, req(args, "plan"), checkLc(opt(args, "lifecycle")));
};

const createNote = async (ws: string, args: Rec): Promise<string> => {
  const plan = selectPlan(ws, args);
  let name = opt(args, "name")?.replace(/\.md$/u, "").trim();
  const title = opt(args, "title")?.replace(/\.md$/u, "").trim();
  if (!name && title) {
    const used = new Set<number>();
    for (const e of await readdir(plan.dir, { withFileTypes: true })) {
      const m =
        e.isFile() && e.name.endsWith(".md") ? NUMBERED_NAME.exec(e.name.slice(0, -3)) : null;
      if (m) used.add(Number(m[1]));
    }
    let n = 1;
    while (used.has(n)) n += 1;
    if (n > 999) throw new Error("编号超过 999，无法自动分配");
    name = `${String(n).padStart(3, "0")}-${title}`;
  }
  if (!name) throw new Error("name 或 title 至少提供一个");
  const issue = nameProblem("numbered", name);
  if (issue !== null) throw new Error(`note name 不合法: ${issue}`);
  if (/[<>:"|?*\p{Cc}]/u.test(name)) throw new Error("note name 不合法: 含非法文件名字符");
  const file = join(plan.dir, `${name}.md`);
  if (lstatSync(file, { throwIfNoEntry: false }))
    throw new Error(`note 已存在: ${relativePath(ws, file)}`);
  const meta = `status: pending\nrelated_noted: []\nnext_step: "读取 spec 与 notes_index，确认第一项可推进工作"`;
  const desc = collapseToSingleLine(opt(args, "description") ?? "待补。");
  await writeFile(file, docMd(name, desc, meta, PLACEHOLDER), { flag: "wx" });
  return `已创建 note: ${relativePath(ws, file)}\nPlan: ${relativePath(ws, plan.dir)}\nid: ${plan.id}\n下一步: 补齐 note 的交付、验收与下一步，然后运行 nano_flow_check。`;
};

export const createCreateTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_create",
  description: "创建领域入口、独立 Plan 或 note，保留已有内容。创建 Plan 返回 UUID，需另行绑定。",
  parameters: params([], {
    kind: sp("创建类型，缺省 domain", KINDS),
    domain: sp("仅 domain 必填，kebab-case 域名，例如 dsh"),
    name: sp("领域显示名，Plan 必填的 YYYY-MM-DD-中文工作名，或 note 的 NNN-中文标题"),
    title: sp("note 省略 name 时必填，用于自动编号的中文标题"),
    description: sp("文档 description"),
    lifecycle: sp("创建 Plan 默认 active，创建 note 时可限定查找范围", lifecycles),
    plan: sp("仅 note 必填，Plan UUID 或目录名"),
  }),
  execute: async (raw: unknown, ctx?: ToolCallContext): Promise<string> => {
    if (!isRecord(raw)) throw new Error("工具参数必须是对象");
    const kind = opt(raw, "kind") ?? "domain";
    const ws = runtime.workspace(ctx?.cwd);
    if (kind === "domain") return scaffoldDomain(ws, raw, runtime.domainRoot());
    if (kind === "plan") {
      if (raw["domain"] !== undefined) throw new Error("domain 仅用于创建领域");
      return createPlan(ws, raw);
    }
    if (kind === "note") return createNote(ws, raw);
    throw new Error(`kind 必须是 ${KINDS.join(" | ")}`);
  },
});

export const createBindTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_bind",
  description: "把本会话绑定到一个 Plan，再次调用即切换。Note 看板和后续日志跟随绑定。",
  parameters: params(["plan"], {
    plan: sp("Plan UUID 或目录名，同名时用 UUID"),
    lifecycle: sp("限定生命周期，省略时跨生命周期查找", lifecycles),
  }),
  execute: async (raw: unknown, ctx?: ToolCallContext): Promise<string> => {
    if (!isRecord(raw)) throw new Error("工具参数必须是对象");
    if (!ctx?.sessionId) throw new Error("无法确定当前会话，不能绑定 Plan");
    const ws = runtime.workspace(ctx.cwd);
    const plan = selectPlan(ws, raw);
    await runtime.rebindSession(ctx.sessionId, plan.id, ws);
    return `已绑定 Plan（UUID ${plan.id}）。Note 看板和后续日志将跟随该 Plan。`;
  },
});
