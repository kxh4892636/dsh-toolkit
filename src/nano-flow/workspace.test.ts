import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { resolveDomainsDir, resolveWorkspace } from "./runtime.js";
import {
  domainDir,
  dreamBlock,
  listDomains,
  listPlans,
  planDir,
  plansRoot,
  resolvePlan,
  workspaceRoot,
  type Lifecycle,
} from "./workspace.js";

const first = "11111111-1111-4111-8111-aaaaaaaaaaaa";
const second = "22222222-2222-4222-8222-bbbbbbbbbbbb";
let root: string;
const put = (file: string, text: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
};
const marker = (dir: string): void => put(join(dir, ".agents/nano-flow.json"), "{}");
const addPlan = (lifecycle: Lifecycle, name: string, id: string): string => {
  const dir = join(root, ".agents/plans", lifecycle, name);
  put(join(dir, "spec.md"), `\uFEFF---\r\nid: "${id}"\r\n---\r\n`);
  return dir;
};

beforeEach(() => {
  const temp = resolve(".temp");
  mkdirSync(temp, { recursive: true });
  root = mkdtempSync(join(temp, "toolkit-workspace-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("Nano Flow workspace", () => {
  it("prefers the closest marker over nested layouts and repository boundaries", () => {
    const project = join(root, "repos/project");
    const cwd = join(project, "src/tools");
    mkdirSync(cwd, { recursive: true });
    expect(workspaceRoot(cwd)).toBe(cwd);
    mkdirSync(join(project, ".agents/plans"), { recursive: true });
    expect(workspaceRoot(cwd)).toBe(project);
    marker(root);
    expect(resolveWorkspace(cwd)).toBe(root);
    expect(resolveDomainsDir(cwd)).toBe(join(root, ".agents/skills"));
    expect(plansRoot(cwd)).toBe(join(root, ".agents/plans"));
    marker(project);
    expect(workspaceRoot(cwd)).toBe(project);
  });

  it("recognizes domain contexts without treating ordinary skills as domains", () => {
    const cwd = join(root, "repo");
    put(join(root, ".agents/skills/domain-manual/SKILL.md"), "manual");
    put(join(root, ".agents/skills/other/CONTEXT.md"), "other");
    expect(workspaceRoot(cwd)).toBe(cwd);
    put(join(root, ".agents/skills/domain-dsh/CONTEXT.md"), "dsh");
    expect(workspaceRoot(cwd)).toBe(root);
    expect(listDomains(cwd)).toEqual(["dsh"]);
    expect(domainDir(cwd, "domain-dsh")).toBe(domainDir(cwd, "dsh"));
    expect(domainDir(cwd, "dsh", "custom/skills")).toBe(join(root, "custom/skills/domain-dsh"));
  });

  it("uses stable UUIDs on moves and rechecks headers even after a same-size edit", () => {
    marker(root);
    const source = addPlan("active", "初始", first.toUpperCase());
    const cwd = join(root, "repos/nested");
    expect(resolvePlan(cwd, first)).toEqual({
      dir: source,
      name: "初始",
      id: first,
      lifecycle: "active",
    });
    const dest = planDir(root, "reference", "新名称");
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(source, dest);
    expect(resolvePlan(cwd, first.toUpperCase()).dir).toBe(dest);
    addPlan("reference", "新名称", second);
    expect(() => resolvePlan(cwd, first)).toThrow("未找到");
    expect(resolvePlan(cwd, "新名称").id).toBe(second);
  });

  it("requires unique names in scope and globally unique IDs even with a lifecycle filter", () => {
    addPlan("active", "同名", first);
    addPlan("backup", "同名", second);
    expect(() => resolvePlan(root, "同名")).toThrow("重名");
    expect(resolvePlan(root, "同名", "backup").id).toBe(second);
    expect(resolvePlan(root, first).lifecycle).toBe("active");
    addPlan("reference", "另一个", first.toUpperCase());
    expect(() => resolvePlan(root, first)).toThrow("重复");
    expect(() => resolvePlan(root, "同名", "active")).toThrow("重复");
  });

  it("refuses a directory name masquerading as another plan UUID", () => {
    addPlan("active", "原计划", first);
    addPlan("reference", first, second);
    expect(() => resolvePlan(root, first)).toThrow("冲突");
    expect(resolvePlan(root, second).lifecycle).toBe("reference");
  });

  it("keeps malformed specs visible to check but never resolves them for writing", () => {
    addPlan("active", "invalid", "not-uuid");
    const active = join(root, ".agents/plans/active");
    put(join(active, "duplicate/spec.md"), "---\nid: " + first + "\nid: " + second + "\n---");
    put(join(active, "broken/spec.md"), "---\nid: [bad\n---");
    put(join(active, "empty/spec.md"), `---\n---\nid: ${first}\n---`);
    put(join(active, "missing/spec.md"), `# body\n---\nid: ${first}\n---`);
    mkdirSync(join(active, "incomplete"));
    const plans = listPlans(root);
    expect(plans.map(({ id }) => id)).toEqual(["", "", "", "not-uuid", ""]);
    for (const plan of plans) expect(() => resolvePlan(root, plan.name)).toThrow("UUID");
  });

  it("rejects traversal, absolute paths, reserved device names and linked directories", () => {
    marker(root);
    for (const name of ["", ".", "..", "..\\escape", "a/b", "C:drive", "NUL.txt", "x."])
      expect(() => planDir(root, "active", name)).toThrow();
    expect(() => domainDir(root, "../escape")).toThrow();
    expect(() => domainDir(root, "x", "../other")).toThrow();
    const target = addPlan("active", "正常", first);
    const link = join(dirname(target), "链接");
    symlinkSync(target, link, "junction");
    expect(listPlans(root).map(({ name }) => name)).toEqual(["正常"]);
    expect(() => planDir(root, "active", "链接")).toThrow("链接");
    symlinkSync(dirname(target), join(plansRoot(root), "backup"), "junction");
    expect(() => listPlans(root)).toThrow("链接");
  });

  it("extracts exactly one complete workspace DREAM block", () => {
    const start = "<!-- DREAM START -->";
    const end = "<!-- DREAM END -->";
    const text = `rules\r\n${start}\r\n  guide  \r\n${end}\r\nmore`;
    expect(dreamBlock(text)).toBe("guide");
    expect(dreamBlock("\uFEFF" + text.slice(text.indexOf(start)))).toBe("guide");
    expect(dreamBlock("rules")).toBe("");
    for (const invalid of [start, end, `${end}\n${start}`, `${text}\n${text}`])
      expect(() => dreamBlock(invalid)).toThrow("DREAM");
  });
});
