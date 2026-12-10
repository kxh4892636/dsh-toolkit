import { existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { isRecord } from "../../shared/guards.js";
import {
  NUMBERED_NAME,
  PLAN_LIFECYCLES,
  PLAN_NAME,
  nameProblem,
  relativePath,
  yamlEscape,
  type PlanLifecycle,
} from "../documents/rules.js";
import {
  optionalString as opt,
  requiredString as req,
  type ToolCallContext,
  type ToolDefinition,
  type ToolRuntime,
} from "../runtime.js";

const KINDS = ["domain", "plan", "note"] as const;
const GEN = "<!-- 由 nano_flow_check 生成，请勿手改 -->";
const DIRS = { questions: "Questions", adr: "ADR", workflows: "Workflows" };
const indexMd = (t: string): string => `# ${t}\n\n${GEN}\n`;
const docMd = (name: string, desc: string, meta: string, extra = ""): string =>
  `---\nname: "${yamlEscape(name)}"\ndescription: "${yamlEscape(desc)}"\n${meta}\n---\n\n# ${name}\n\n{根据工作内容, 自由发挥的正文}\n${extra}`;
const CONTEXT_MAP_MD = `---\nname: Context Map\ndescription: 领域索引与关系。\n---\n\n# Context Map\n\n${GEN}\n\n## Contexts\n\n## Relationships\n`;

type PlanRef = { domain: string; lifecycle: PlanLifecycle; name: string; directory: string };
type PlanFilter = { domain?: string; lifecycle?: PlanLifecycle; plan?: string };
type Rec = Record<string, unknown>;

const isLc = (v: string): v is PlanLifecycle => (PLAN_LIFECYCLES as readonly string[]).includes(v);
const planRefOf = (p: PlanRef): string => `${p.domain}/${p.lifecycle}/${p.name}`;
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
const checkLc = (v?: string): PlanLifecycle | undefined => {
  if (v !== undefined && !isLc(v))
    throw new Error(`lifecycle 必须是 ${PLAN_LIFECYCLES.join(" | ")}`);
  return v;
};
const inside = (root: string, target: string): string => {
  const res = resolve(target);
  const rel = relativePath(resolve(root), res);
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel))
    throw new Error(`路径越界: ${target}`);
  return res;
};
const sortedDirs = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b, "zh-CN"));

// 按 domain / lifecycle / plan 短路直达目录，避免无谓全递归。
export const listPlans = async (dir: string, f: PlanFilter = {}): Promise<PlanRef[]> => {
  if (f.domain !== undefined && nameProblem("domain", f.domain) !== null) return [];
  if (f.plan !== undefined && nameProblem("plan", f.plan) !== null) return [];
  if (f.lifecycle !== undefined && !isLc(f.lifecycle)) return [];
  const plans: PlanRef[] = [];
  for (const domain of f.domain !== undefined ? [f.domain] : await sortedDirs(dir)) {
    const pDir = inside(dir, join(dir, domain, "plans"));
    const lcs = f.lifecycle
      ? [f.lifecycle]
      : f.plan
        ? PLAN_LIFECYCLES
        : (await sortedDirs(pDir)).filter(isLc);
    for (const lifecycle of lcs) {
      const lcDir = inside(pDir, join(pDir, lifecycle));
      for (const name of f.plan !== undefined ? [f.plan] : await sortedDirs(lcDir)) {
        const directory = inside(lcDir, join(lcDir, name));
        if (existsSync(join(directory, "spec.md")))
          plans.push({ domain, lifecycle, name, directory });
      }
    }
  }
  return plans;
};

const pickPlan = async (
  dir: string,
  f: PlanFilter,
  empty: string,
  multi: (ms: PlanRef[]) => string,
): Promise<PlanRef> => {
  const ms = await listPlans(dir, f);
  if (!ms[0]) throw new Error(empty);
  if (ms.length > 1) throw new Error(multi(ms));
  return ms[0];
};

const scaffoldDomain = async (
  dir: string,
  ws: string,
  domain: string,
  name?: string,
  desc?: string,
) => {
  const domainPath = inside(dir, join(dir, domain));
  const created: string[] = [];
  const skipped: string[] = [];
  const put = async (file: string, content: string): Promise<void> => {
    const rel = relativePath(ws, file);
    if (existsSync(file)) return void skipped.push(rel);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content, { encoding: "utf8", flag: "wx" });
    created.push(rel);
  };
  await put(
    join(domainPath, "CONTEXT.md"),
    docMd(name ?? domain, desc ?? `${domain} 域的职责与术语，待补。`, "relations: []"),
  );
  for (const [f, h] of Object.entries(DIRS)) await put(join(domainPath, f, "index.md"), indexMd(h));
  for (const lc of PLAN_LIFECYCLES) await mkdir(join(domainPath, "plans", lc), { recursive: true });
  // GUIDE.md 正文只由 dream 维护；缺失时只落空模板，绝不覆盖。
  await put(join(dir, "GUIDE.md"), "");
  await put(join(dir, "CONTEXT-MAP.md"), CONTEXT_MAP_MD);
  return { created, skipped, domainPath };
};

const createPlan = async (dir: string, ws: string, domain: string, args: Rec): Promise<string> => {
  const name = req(args, "name");
  if (nameProblem("plan", name) !== null)
    throw new Error(`Plan name 必须是 YYYY-MM-DD-中文工作名: ${name}`);
  const lc = checkLc(opt(args, "lifecycle")) ?? "active";
  const sc = await scaffoldDomain(dir, ws, domain);
  const base = join(dir, domain, "plans", lc);
  const planDir = inside(base, join(base, name));
  if (existsSync(planDir)) throw new Error(`Plan 已存在: ${relativePath(ws, planDir)}`);
  await mkdir(planDir, { recursive: true });
  const title = (PLAN_NAME.exec(name)?.[2] ?? "").trim();
  const extra = `\n## 追踪 Note\n\n${GEN}\n\n| Name | Description | Status | Reason | Next Step | Related Note |\n| ---- | ----------- | ------ | ------ | --------- | ------------ |\n`;
  await writeFile(
    join(planDir, "spec.md"),
    docMd(title, opt(args, "description") ?? `${title} 的规格与进度。`, "status: pending", extra),
    "utf8",
  );
  await writeFile(join(planDir, "notes_index.md"), indexMd("Notes Index"), "utf8");
  return `已创建 Plan: ${domain}/${lc}/${name}\n目录: ${relativePath(ws, planDir)}${list("顺带创建:", sc.created)}\n下一步: 写 spec.md，再用 kind=note 建 note，最后运行 nano_flow_check。`;
};

const createNote = async (dir: string, ws: string, domain: string, args: Rec): Promise<string> => {
  const lc = checkLc(opt(args, "lifecycle"));
  const planName = opt(args, "plan");
  await scaffoldDomain(dir, ws, domain);
  const effLc = lc ?? (planName === undefined ? "active" : undefined);
  const plan = await pickPlan(
    dir,
    { domain, ...(effLc && { lifecycle: effLc }), ...(planName && { plan: planName }) },
    planName ? `找不到 Plan ${planName}` : "当前域没有 active 的 Plan；先创建 Plan 或显式传 plan",
    (ms) => `找到多个 Plan，请显式传 lifecycle 或 plan：${ms.map((p) => p.directory).join("、")}`,
  );
  let name = opt(args, "name");
  const title = opt(args, "title");
  if (!name && title) {
    const used = new Set<number>();
    for (const e of await readdir(plan.directory, { withFileTypes: true })) {
      const m = e.isFile() ? NUMBERED_NAME.exec(e.name.replace(/\.md$/u, "")) : null;
      if (m) used.add(Number(m[1]));
    }
    let n = 1;
    while (used.has(n)) n += 1;
    name = `${String(n).padStart(3, "0")}-${title.replace(/\.md$/u, "").trim()}`;
  }
  if (!name) throw new Error("name 或 title 至少提供一个");
  const issue = nameProblem("numbered", name);
  if (issue !== null) throw new Error(`note name 不合法: ${issue}`);
  const file = inside(plan.directory, join(plan.directory, `${name}.md`));
  if (existsSync(file)) throw new Error(`note 已存在: ${relativePath(ws, file)}`);
  const meta = `status: pending\nreason:\nrelated_noted: []\nnext_step: "${yamlEscape("读取 spec 与 notes_index，确认第一项可推进工作")}"`;
  await writeFile(file, docMd(name, opt(args, "description") ?? "待补。", meta), {
    encoding: "utf8",
    flag: "wx",
  });
  return `已创建 note: ${relativePath(ws, file)}\nPlan: ${relativePath(ws, plan.directory)}\n下一步: 补齐 note 的交付、验收与下一步，然后运行 nano_flow_check。`;
};

export const createCreateTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_create",
  description:
    "创建 Nano Flow 的目录与模板文件：kind=domain 建 CONTEXT/questions/adr/workflows 与 GUIDE 空模板；kind=plan 建 spec 与 notes_index；kind=note 建一条 note。只补缺失文件，不覆盖已有内容；GUIDE 正文只由 dream 维护。",
  parameters: params(["domain"], {
    kind: sp("domain | plan | note，缺省 domain", KINDS),
    domain: sp("kebab-case 域名，例如 dsh"),
    name: sp(
      "domain 的显示名；plan 的 YYYY-MM-DD-中文工作名；note 的 NNN-中文标题（省略时用 title 自动编号）",
    ),
    title: sp("note 省略 name 时用于自动编号的中文标题"),
    description: sp("文档 description"),
    lifecycle: sp("plan 的生命周期，缺省 active", PLAN_LIFECYCLES),
    plan: sp("kind=note 时要写入的 Plan 目录名"),
  }),
  execute: async (raw: unknown, ctx?: ToolCallContext): Promise<string> => {
    if (!isRecord(raw)) throw new Error("工具参数必须是对象");
    const kind = opt(raw, "kind") ?? "domain";
    if (!(KINDS as readonly string[]).includes(kind))
      throw new Error(`kind 必须是 ${KINDS.join(" | ")}`);
    const domain = req(raw, "domain");
    if (nameProblem("domain", domain) !== null)
      throw new Error(`domain 必须是 kebab-case: ${domain}`);
    const ws = runtime.workspace(ctx?.cwd);
    const dir = runtime.domainsDir(ctx?.cwd);
    if (kind === "plan") return createPlan(dir, ws, domain, raw);
    if (kind === "note") return createNote(dir, ws, domain, raw);
    const res = await scaffoldDomain(dir, ws, domain, opt(raw, "name"), opt(raw, "description"));
    return `已创建/检查 domain: ${domain}\n目录: ${relativePath(ws, res.domainPath)}${list("新建:", res.created)}${list("已存在:", res.skipped)}\n下一步: 运行 nano_flow_check 生成索引。`;
  },
});

export const createBindTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_bind",
  description:
    "把本会话绑定到指定 Plan（同一会话只保留一个绑定，再次调用即切换）。绑定决定 Note 看板与 log.jsonl 的目标；不修改 Plan 内容与 note 状态。",
  parameters: params(["plan"], {
    plan: sp("Plan 目录名，例如 2026-11-09-示例"),
    domain: sp("限定业务域；同名 Plan 跨域时必填"),
    lifecycle: sp("限定生命周期；省略时跨 active/reference/archived 查找", PLAN_LIFECYCLES),
  }),
  execute: async (raw: unknown, ctx?: ToolCallContext): Promise<string> => {
    if (!isRecord(raw)) throw new Error("工具参数必须是对象");
    if (!ctx?.sessionId) throw new Error("无法确定当前会话，不能绑定 Plan");
    const planName = req(raw, "plan");
    const domain = opt(raw, "domain");
    const lc = checkLc(opt(raw, "lifecycle"));
    const plan = await pickPlan(
      runtime.domainsDir(ctx.cwd),
      { plan: planName, ...(domain && { domain }), ...(lc && { lifecycle: lc }) },
      `找不到 Plan: ${planName}${domain ? `（domain=${domain}）` : ""}${lc ? `（lifecycle=${lc}）` : ""}`,
      (ms) => `找到多个同名 Plan，请补 domain 或 lifecycle：${ms.map(planRefOf).join("、")}`,
    );
    await runtime.rebindSession(ctx.sessionId, plan.directory, runtime.workspace(ctx.cwd));
    return `已绑定 Plan: ${planRefOf(plan)}\n同一会话只保留一个绑定；再次调用本工具即切换。\nNote 看板立即跟随；本轮结束后的轨迹与后续轮次写入新 Plan 的 log.jsonl。`;
  },
});
