import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createToolRuntime } from "../runtime.js";
import { createBindTool, createCreateTool } from "./tools.js";

const tempDirs: string[] = [];
const fixture = () => {
  const base = resolve(".temp");
  mkdirSync(base, { recursive: true });
  const ws = mkdtempSync(join(base, "planning-"));
  tempDirs.push(ws);
  const cwd = join(ws, "packages", "app");
  mkdirSync(cwd, { recursive: true });
  const agents = join(ws, ".agents");
  mkdirSync(agents);
  writeFileSync(join(agents, "nano-flow.json"), "{}");
  const ctx = { cwd, sessionId: "s1" };
  const rebindSession = vi.fn(async (): Promise<void> => {});
  const runtime = { ...createToolRuntime({ get: () => undefined }), rebindSession };
  const creator = createCreateTool(runtime);
  const binder = createBindTool(runtime);
  return {
    ws,
    cwd,
    agents,
    rebindSession,
    create: async (args: unknown): Promise<string> => creator.execute(args, ctx),
    bind: async (args: unknown): Promise<string> => binder.execute(args, ctx),
    binder,
    creator,
  };
};

afterEach((): void => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const name = "2026-12-01-支付改造";
const newPlan = { kind: "plan", name };
const text = (dir: string, file: string): string => readFileSync(join(dir, file), "utf8");
const idOf = (out: string): string => {
  const id = /^id: (.+)$/mu.exec(out)?.[1] ?? "";
  expect(id).toMatch(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u);
  return id;
};

describe("nano_flow_create", (): void => {
  it("creates a domain skill from nested cwd without a map, GUIDE or domain plans", async (): Promise<void> => {
    const { ws, cwd, agents, create } = fixture();
    const dream = "<!-- DREAM START -->\n保留\n<!-- DREAM END -->";
    writeFileSync(join(ws, "AGENTS.md"), dream);
    const out = await create({ domain: "shop", name: "电商域", description: '订单与"商品"\n维护' });
    expect(out).toContain("已创建/检查 domain: shop");
    expect(out).toContain(".agents/skills/domain-shop");
    const dir = join(agents, "skills", "domain-shop");
    expect(readdirSync(dir).sort()).toEqual([
      "CONTEXT.md",
      "SKILL.md",
      "adr",
      "questions",
      "workflows",
    ]);
    expect(text(dir, "CONTEXT.md")).toContain("relations: []");
    expect(text(dir, "SKILL.md")).toContain('name: "domain-shop"');
    expect(text(dir, "SKILL.md")).toContain("# 电商域");
    expect(text(dir, "SKILL.md")).toContain("[CONTEXT.md](CONTEXT.md)");
    expect(text(dir, "SKILL.md")).toContain('订单与\\"商品\\" 维护');
    expect(text(ws, "AGENTS.md")).toBe(dream);
    expect(readdirSync(join(agents, "skills"))).toEqual(["domain-shop"]);
    expect(existsSync(join(agents, "plans"))).toBe(false);
    expect(existsSync(join(cwd, ".agents"))).toBe(false);
    writeFileSync(join(dir, "SKILL.md"), "人工入口");
    expect(await create({ kind: "domain", domain: "domain-shop" })).toContain("已存在:");
    expect(text(dir, "SKILL.md")).toBe("人工入口");
  });

  it("refuses to adopt a handwritten skill and fills a missing entry from existing context", async (): Promise<void> => {
    const { agents, create } = fixture();
    const dir = join(agents, "skills", "domain-shop");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "手写技能");
    await expect(create({ domain: "shop" })).rejects.toThrow("同名 skill");
    expect(readdirSync(dir)).toEqual(["SKILL.md"]);
    expect(text(dir, "SKILL.md")).toBe("手写技能");
    const other = join(agents, "skills", "domain-pay");
    mkdirSync(other);
    const context = "---\nname: 支付\ndescription: 处理支付时使用\n---\n\n原文\n";
    writeFileSync(join(other, "CONTEXT.md"), context);
    await create({ domain: "pay" });
    expect(text(other, "SKILL.md")).toContain("# 支付");
    expect(text(other, "SKILL.md")).toContain("处理支付时使用");
    expect(text(other, "CONTEXT.md")).toBe(context);
  });

  it("rejects invalid arguments before creating any files", async (): Promise<void> => {
    const { agents, create, creator } = fixture();
    expect(creator.parameters).toMatchObject({ required: [], additionalProperties: false });
    await expect(create("not-obj")).rejects.toThrow("工具参数必须是对象");
    await expect(create({ kind: "unknown" })).rejects.toThrow("kind 必须是 domain | plan | note");
    await expect(create({})).rejects.toThrow("domain");
    for (const domain of ["BadDomain", "../escape"])
      await expect(create({ domain })).rejects.toThrow();
    for (const invalid of [
      "2026-02-30-非法日期",
      "2026-12-01-english-only",
      "2026-12-01-/../../越界",
    ])
      await expect(create({ kind: "plan", name: invalid })).rejects.toThrow(
        "Plan name 必须是 YYYY-MM-DD-中文工作名",
      );
    await expect(create({ ...newPlan, lifecycle: "archived" })).rejects.toThrow(
      "active | reference | backup",
    );
    await expect(create({ ...newPlan, domain: "shop" })).rejects.toThrow("domain");
    await expect(create({ ...newPlan, description: 1 })).rejects.toThrow("description");
    expect(readdirSync(agents)).toEqual(["nano-flow.json"]);
  });

  it("creates independent plans with stable IDs and preserves existing files", async (): Promise<void> => {
    const { agents, create, rebindSession } = fixture();
    const out = await create({ ...newPlan, description: "核心支付改造" });
    const id = idOf(out);
    expect(out).toContain(`已创建 Plan: active/${name}`);
    const dir = join(agents, "plans", "active", name);
    const spec = text(dir, "spec.md");
    expect(spec).toContain(`id: ${id}\n`);
    expect(spec).toContain('name: "支付改造"');
    expect(spec).toContain("核心支付改造");
    expect(spec).toContain("## 追踪 Note");
    expect(text(dir, "notes_index.md")).toContain("# Notes Index");
    await expect(create(newPlan)).rejects.toThrow("Plan 已存在");
    expect(text(dir, "spec.md")).toBe(spec);
    expect(existsSync(join(agents, "skills"))).toBe(false);
    expect(rebindSession).not.toHaveBeenCalled();
  });

  it("creates notes by UUID or directory, fills gaps and validates names", async (): Promise<void> => {
    const { create, agents } = fixture();
    const plan = idOf(await create(newPlan));
    const note = { kind: "note", plan };
    await expect(create({ kind: "note", title: "无目标" })).rejects.toThrow("plan");
    await expect(create(note)).rejects.toThrow("name 或 title");
    await expect(create({ ...note, name: "bad-name" })).rejects.toThrow("note name 不合法");
    await expect(create({ ...note, name: "001-/../../越界" })).rejects.toThrow("路径分隔符");
    await expect(create({ ...note, title: "错误:数据流" })).rejects.toThrow("note name 不合法");
    await expect(create({ ...note, plan: "../../outside", title: "越界" })).rejects.toThrow(
      "未找到 Plan",
    );
    await expect(create({ ...note, domain: "shop", title: "旧参数" })).rejects.toThrow("domain");
    expect(await create({ ...note, title: "首条交付.md" })).toContain("001-首条交付.md");
    expect(
      await create({ ...note, plan: name, name: "003-第三条.md", description: "显式三号" }),
    ).toContain("003-第三条.md");
    expect(await create({ ...note, title: "补缺二号" })).toContain("002-补缺二号.md");
    await expect(create({ ...note, name: "003-第三条" })).rejects.toThrow("note 已存在");
    const doc = text(join(agents, "plans", "active", name), "003-第三条.md");
    expect(doc).toContain("显式三号");
    expect(doc).toContain("related_noted: []");
    expect(doc).toContain("status: pending");
  });
});

describe("nano_flow_bind", (): void => {
  it("binds by UUID or lifecycle without sharing notes between same-name plans", async (): Promise<void> => {
    const { create, bind, agents, rebindSession, ws } = fixture();
    const active = idOf(await create(newPlan));
    const backup = idOf(await create({ ...newPlan, lifecycle: "backup" }));
    expect(backup).not.toBe(active);
    await expect(bind({ plan: name })).rejects.toThrow("重名");
    await expect(create({ kind: "note", plan: name, title: "歧义" })).rejects.toThrow("重名");
    expect(rebindSession).not.toHaveBeenCalled();
    expect(await bind({ plan: name, lifecycle: "active" })).toContain(active);
    expect(rebindSession).toHaveBeenLastCalledWith("s1", active, ws);
    const out = await bind({ plan: backup });
    expect(out).not.toContain(`backup/${name}`);
    expect(out).toContain(backup);
    expect(rebindSession).toHaveBeenLastCalledWith("s1", backup, ws);
    await create({ kind: "note", plan: active, title: "活动目标" });
    expect(existsSync(join(agents, "plans", "active", name, "001-活动目标.md"))).toBe(true);
    expect(existsSync(join(agents, "plans", "backup", name, "001-活动目标.md"))).toBe(false);
  });

  it("searches reference by name and rejects invalid requests before invoking the host", async (): Promise<void> => {
    const { create, binder, bind, rebindSession } = fixture();
    const id = idOf(await create({ ...newPlan, lifecycle: "reference" }));
    expect(binder.parameters).toMatchObject({ required: ["plan"], additionalProperties: false });
    await expect(bind(null)).rejects.toThrow("工具参数必须是对象");
    await expect(binder.execute({ plan: name })).rejects.toThrow("无法确定当前会话");
    await expect(bind({ plan: name, domain: "shop" })).rejects.toThrow("domain");
    await expect(bind({ plan: id, lifecycle: "active" })).rejects.toThrow("未找到 Plan");
    await expect(bind({ plan: "../../../outside" })).rejects.toThrow("未找到 Plan");
    expect(rebindSession).not.toHaveBeenCalled();
    expect(await bind({ plan: name })).toContain(id);
  });
});
