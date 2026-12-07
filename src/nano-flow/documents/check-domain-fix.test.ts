import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { checkWorkspace } from "./check-domain.mjs";
import {
  contextMd,
  createTempRoots,
  noteMd,
  setupDomain,
  specMd,
  writeDoc,
} from "./test-support.js";

const { makeRoot, cleanup } = createTempRoots();

afterEach(cleanup);

const planDir = (name: string): string => `.agents/domains/${name}/plans/active/2026-01-01-示例`;

describe("自动修复", () => {
  it("按 note 派生 spec 状态", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = planDir("demo");
    await writeDoc(root, `${plan}/spec.md`, specMd("2026-01-01-示例", "in_progress"));
    await writeDoc(
      root,
      `${plan}/001-甲.md`,
      noteMd("001-甲", "completed", {
        includeDefaultFields: false,
        extraHeaders: ["related_noted: []"],
      }),
    );
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    expect(result.fixed.some((issue) => issue.message.includes("spec 状态"))).toBe(true);
    expect(await readFile(join(root, plan, "spec.md"), "utf8")).toContain("status: completed");
  });

  it("name 与文件名不一致时对齐，并联动 related_noted", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = planDir("demo");
    await writeDoc(root, `${plan}/spec.md`, specMd("2026-01-01-示例", "in_progress"));
    await writeDoc(
      root,
      `${plan}/001-甲.md`,
      noteMd("旧名", "pending", {
        includeDefaultFields: false,
        extraHeaders: ["related_noted: []", "next_step: '继续'"],
      }),
    );
    await writeDoc(
      root,
      `${plan}/002-乙.md`,
      noteMd("002-乙", "pending", {
        includeDefaultFields: false,
        extraHeaders: ["related_noted: ['旧名']", "next_step: '继续'"],
      }),
    );
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    expect(result.fixed.some((issue) => issue.message.includes("name 对齐文件名"))).toBe(true);
    expect(result.fixed.some((issue) => issue.rule === "related")).toBe(true);
    expect(await readFile(join(root, plan, "001-甲.md"), "utf8")).toContain("name: '001-甲'");
    const second = await readFile(join(root, plan, "002-乙.md"), "utf8");
    expect(second).toContain("001-甲");
    expect(second).not.toContain("旧名");
  });

  it("非 blocked 的 note 去掉 reason", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = planDir("demo");
    await writeDoc(root, `${plan}/spec.md`, specMd("2026-01-01-示例", "in_progress"));
    await writeDoc(
      root,
      `${plan}/001-甲.md`,
      noteMd("001-甲", "pending", {
        includeDefaultFields: false,
        extraHeaders: ["related_noted: []", "next_step: '继续'", "reason: '旧原因'"],
      }),
    );
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    expect(result.fixed.some((issue) => issue.message.includes("去掉 reason"))).toBe(true);
    expect(await readFile(join(root, plan, "001-甲.md"), "utf8")).not.toContain("reason:");
  });

  it("多行头字段折成单行，重复执行不再产生修复", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = planDir("demo");
    await writeDoc(root, `${plan}/spec.md`, specMd("2026-01-01-示例", "in_progress"));
    await writeDoc(
      root,
      `${plan}/001-甲.md`,
      [
        "---",
        "name: '001-甲'",
        "description: |",
        "  第一行",
        "  第二行",
        "status: pending",
        "related_noted: []",
        "next_step: '继续'",
        "---",
        "",
        "# 001-甲",
        "",
      ].join("\n"),
    );
    const first = checkWorkspace(root);
    expect(first.ok).toBe(true);
    expect(first.fixed.some((issue) => issue.message.includes("description 多行合并为单行"))).toBe(
      true,
    );
    expect(await readFile(join(root, plan, "001-甲.md"), "utf8")).toContain(
      "description: 第一行 第二行",
    );
    expect(checkWorkspace(root).fixed).toHaveLength(0);
  });

  it("多行块标量含冒号与双引号值含反斜杠时折成合法 YAML 且收敛", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = planDir("demo");
    await writeDoc(root, `${plan}/spec.md`, specMd("2026-01-01-示例", "in_progress"));
    await writeDoc(
      root,
      `${plan}/001-甲.md`,
      [
        "---",
        "name: '001-甲'",
        "description: |",
        "  原因: 超时",
        "  处理: 重试",
        "status: pending",
        "related_noted: []",
        'next_step: "检查 C:\\\\work\\n下一步"',
        "---",
        "",
        "# 001-甲",
        "",
      ].join("\n"),
    );
    const first = checkWorkspace(root);
    expect(first.ok).toBe(true);
    expect(first.fixed.length).toBeGreaterThanOrEqual(2);
    const second = checkWorkspace(root);
    expect(second.ok).toBe(true);
    expect(second.fixed).toHaveLength(0);
  });

  it("缺 questions 目录时自动创建", async () => {
    const root = await makeRoot();
    await writeDoc(root, ".agents/domains/demo/CONTEXT.md", contextMd("演示", "演示的职责。"));
    await writeDoc(root, ".agents/domains/demo/adr/index.md", "# ADR\n");
    await writeDoc(root, ".agents/domains/demo/workflows/index.md", "# Workflows\n");
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    expect(result.fixed.some((issue) => issue.message.includes("创建 questions 目录"))).toBe(true);
    expect(existsSync(join(root, ".agents/domains/demo/questions/index.md"))).toBe(true);
  });

  it("blocked 缺 reason 仍只报错", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = planDir("demo");
    await writeDoc(root, `${plan}/spec.md`, specMd("2026-01-01-示例", "in_progress"));
    await writeDoc(
      root,
      `${plan}/001-甲.md`,
      noteMd("001-甲", "blocked", {
        includeDefaultFields: false,
        extraHeaders: ["related_noted: []"],
      }),
    );
    const result = checkWorkspace(root);
    expect(result.ok).toBe(false);
    expect(result.errors.some((issue) => issue.message.includes("reason"))).toBe(true);
  });
});
