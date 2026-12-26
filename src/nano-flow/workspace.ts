import { lstatSync, readdirSync, readFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "yaml";

import { isRecord } from "../shared/guards.js";

export const NANO_FLOW_DOMAIN_ROOT = ".agents/skills";
export const lifecycles = ["active", "reference", "backup"] as const;
export type Lifecycle = (typeof lifecycles)[number];
export type PlanRef = {
  readonly id: string;
  readonly name: string;
  readonly lifecycle: Lifecycle;
  readonly dir: string;
};

const stat = (file: string): Stats | undefined => lstatSync(file, { throwIfNoEntry: false });
const directories = (dir: string): string[] =>
  stat(dir)?.isDirectory()
    ? readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];

// 仅检查工作区下的目录段，防止符号链接、junction 和 Windows 设备名绕过边界。
const childDir = (parent: string, name: string): string => {
  if (
    !name ||
    name.trim() !== name ||
    /[<>:"/\\|?*\p{Cc}]|\.$/u.test(name) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(name)
  )
    throw new Error(`非法目录名: ${name}`);
  const dir = join(parent, name);
  const entry = stat(dir);
  if (entry && !entry.isDirectory()) throw new Error(`拒绝使用链接或非目录: ${dir}`);
  return dir;
};

const domainSlugs = (skills: string): string[] =>
  directories(skills)
    .filter(
      (name) =>
        /^domain-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) &&
        stat(join(skills, name, "CONTEXT.md"))?.isFile(),
    )
    .map((name) => name.slice("domain-".length));

export const workspaceRoot = (cwd = process.cwd()): string => {
  const base = resolve(cwd);
  let layout: string | undefined;
  for (let dir = base; ; dir = dirname(dir)) {
    const agents = childDir(dir, ".agents");
    const marker = stat(join(agents, "nano-flow.json"));
    if (marker) {
      if (!marker.isFile()) throw new Error(`工作区标记不是普通文件: ${agents}`);
      return dir;
    }
    if (
      !layout &&
      (stat(join(agents, "plans"))?.isDirectory() || domainSlugs(join(agents, "skills")).length)
    )
      layout = dir;
    // 隔离测试夹具，避免在容器仓的临时目录中命中上层真实工作区。
    if (
      dir === dirname(dir) ||
      (process.env["VITEST"] && (basename(dir) === ".temp" || dir === tmpdir()))
    )
      return layout ?? base;
  }
};

export const domainRoot = (cwd?: string, root = NANO_FLOW_DOMAIN_ROOT): string =>
  root.split(/[\\/]/u).reduce(childDir, workspaceRoot(cwd));
export const normalizeDomain = (value: string): string => {
  const slug = value.replace(/^domain-/u, "");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(slug)) throw new Error("domain 必须是 kebab-case");
  return slug;
};
export const domainDir = (cwd: string, domain: string, root?: string): string =>
  childDir(domainRoot(cwd, root), `domain-${normalizeDomain(domain)}`);
export const listDomains = (cwd: string, root?: string): string[] =>
  domainSlugs(domainRoot(cwd, root));

export const plansRoot = (cwd?: string): string =>
  childDir(join(workspaceRoot(cwd), ".agents"), "plans");
export const planDir = (cwd: string, lifecycle: Lifecycle, name: string): string => {
  if (!lifecycles.includes(lifecycle)) throw new Error(`非法 lifecycle: ${lifecycle}`);
  return childDir(childDir(plansRoot(cwd), lifecycle), name);
};
export const isPlanId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(value);

// 面板会轮询，按原文复用 YAML 解析结果。每次仍重读文件，目录迁移和重复 UUID 立即生效。
const ids = new Map<string, string>();
export const readPlanId = (specPath: string): string => {
  if (!stat(specPath)?.isFile()) throw new Error(`Plan 规格不是普通文件: ${specPath}`);
  const match = /^\uFEFF?---\r?\n([\s\S]*?)^---(?:\r?\n|$)/mu.exec(readFileSync(specPath, "utf8"));
  const header = match?.index === 0 ? match[1] : "";
  if (!header) return "";
  const cached = ids.get(header);
  if (cached !== undefined) return cached;
  let parsed: unknown;
  try {
    parsed = parse(header);
  } catch {
    return "";
  }
  const id = isRecord(parsed) ? parsed["id"] : undefined;
  if (typeof id !== "string") return "";
  if (!isPlanId(id)) return id;
  const value = id.toLowerCase();
  if (header.length <= 8192) {
    if (ids.size >= 512) ids.clear();
    ids.set(header, value);
  }
  return value;
};

export const listPlans = (cwd: string): PlanRef[] => {
  const root = plansRoot(cwd);
  const plans: PlanRef[] = [];
  for (const lifecycle of lifecycles) {
    const parent = childDir(root, lifecycle);
    for (const name of directories(parent)) {
      const dir = childDir(parent, name);
      const spec = join(dir, "spec.md");
      if (stat(spec)?.isFile()) plans.push({ dir, name, lifecycle, id: readPlanId(spec) });
    }
  }
  return plans;
};

export const resolvePlan = (cwd: string, ref: string, lifecycle?: Lifecycle): PlanRef =>
  resolvePlanRef(listPlans(cwd), ref, lifecycle);

export const resolvePlanRef = (
  plans: readonly PlanRef[],
  ref: string,
  lifecycle?: Lifecycle,
): PlanRef => {
  const needle = ref.trim();
  const byId = isPlanId(needle);
  // 绑定始终按 UUID 查找，不能把复用旧 UUID 作为目录名的新 Plan 当作原计划。
  if (byId && plans.some((plan) => plan.name === needle && plan.id !== needle.toLowerCase()))
    throw new Error(`Plan 目录名与 UUID 冲突: ${needle}`);
  const matches = plans.filter(
    (plan) =>
      (!lifecycle || lifecycle === plan.lifecycle) &&
      (byId ? plan.id === needle.toLowerCase() : plan.name === needle),
  );
  const [plan] = matches;
  if (!plan) throw new Error(`未找到 Plan: ${ref}`);
  if (!isPlanId(plan.id)) throw new Error(`Plan 缺少有效的 UUID: ${plan.dir}`);
  const duplicates = plans.filter((item) => item.id === plan.id);
  if (duplicates.length > 1) throw new Error(`Plan UUID 重复: ${plan.id}`);
  if (matches.length > 1)
    throw new Error(
      `Plan 重名，请使用 UUID: ${matches.map((item) => `${item.lifecycle}/${item.name} (${item.id})`).join(", ")}`,
    );
  return plan;
};

export const dreamBlock = (text: string): string => {
  const markers = [...text.matchAll(/^\uFEFF?[ \t]*<!-- DREAM (START|END) -->[ \t]*$/gmu)];
  const [start, end] = markers;
  if (!start) return "";
  if (markers.length !== 2 || start[1] !== "START" || end?.[1] !== "END")
    throw new Error("AGENTS.md 中的 DREAM 块重复或不完整");
  return text.slice(start.index + start[0].length, end.index).trim();
};
