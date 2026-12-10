import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { checkWorkspace } from "./check-domain.mjs";
import { createTempRoots, noteMd, setupDomain, specMd, writeDoc } from "./test-support.js";

const { makeRoot, cleanup } = createTempRoots();

afterEach(cleanup);

const questionDoc = (body: string): string =>
  [
    "---",
    "name: '001-相关问题'",
    "description: '相关问题。'",
    "---",
    "",
    "# 001-相关问题",
    "",
    body,
  ].join("\n");

const adrDoc = (name: string, description = "决策。"): string =>
  [
    "---",
    `name: '${name}'`,
    `description: '${description}'`,
    "status: accepted",
    "---",
    "",
    `# ${name}`,
    "",
  ].join("\n");

describe("checkWorkspace", () => {
  it("generates CONTEXT-MAP from context headers and relations", async () => {
    const root = await makeRoot();
    await setupDomain(
      root,
      "ordering",
      "订单",
      "relations:\n  - to: billing\n    description: 订单完成后通知账单。",
    );
    await setupDomain(root, "billing", "账单");
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    const map = await readFile(join(root, ".agents", "domains", "CONTEXT-MAP.md"), "utf8");
    expect(map).toContain("[订单](./ordering/CONTEXT.md)");
    expect(map).toContain("**订单 → 账单**：订单完成后通知账单。");
    expect(existsSync(join(root, "CONTEXT-MAP.md"))).toBe(false);
  });

  it("does not overwrite CONTEXT-MAP when only one domain is checked", async () => {
    const root = await makeRoot();
    await setupDomain(root, "ordering", "订单");
    await setupDomain(root, "billing", "账单");
    expect(checkWorkspace(root).ok).toBe(true);
    const before = await readFile(join(root, ".agents", "domains", "CONTEXT-MAP.md"), "utf8");
    expect(checkWorkspace(root, { domain: "ordering" }).ok).toBe(true);
    const after = await readFile(join(root, ".agents", "domains", "CONTEXT-MAP.md"), "utf8");
    expect(after).toBe(before);
  });

  it("orders tracked notes by blocked, in_progress, pending and keeps all notes in notes_index", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = ".agents/domains/demo/plans/active/2026-11-08-示例";
    await writeDoc(root, `${plan}/spec.md`, specMd("示例", "in_progress"));
    await writeDoc(root, `${plan}/001-甲.md`, noteMd("001-甲", "pending"));
    await writeDoc(root, `${plan}/002-乙.md`, noteMd("002-乙", "blocked"));
    await writeDoc(root, `${plan}/003-丙.md`, noteMd("003-丙", "completed"));
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    const spec = await readFile(join(root, plan, "spec.md"), "utf8");
    expect(spec.indexOf("002-乙")).toBeLessThan(spec.indexOf("001-甲"));
    expect(spec).not.toContain("003-丙");
    const index = await readFile(join(root, plan, "notes_index.md"), "utf8");
    expect(index).toContain("001-甲");
    expect(index).toContain("003-丙");
  });

  it("keeps every incomplete note in the tracked table without a row limit", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = ".agents/domains/demo/plans/active/2026-11-08-多-note";
    await writeDoc(root, `${plan}/spec.md`, specMd("多 note"));
    for (let index = 1; index <= 25; index += 1) {
      const id = String(index).padStart(3, "0");
      await writeDoc(
        root,
        `${plan}/${id}-任务${index}.md`,
        noteMd(`${id}-任务${index}`, "pending", { description: `任务 ${index}。` }),
      );
    }
    const result = checkWorkspace(root);
    expect(result.ok).toBe(true);
    const spec = await readFile(join(root, plan, "spec.md"), "utf8");
    expect(spec).toContain("025-任务25");
    expect(spec).not.toContain("其余");
  });

  it("rejects an active plan above the note count limit", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const addPlan = async (lifecycle: string, name: string, count: number): Promise<string> => {
      const plan = `.agents/domains/demo/plans/${lifecycle}/${name}`;
      await writeDoc(root, `${plan}/spec.md`, specMd(name));
      for (let index = 1; index <= count; index += 1) {
        const id = String(index).padStart(3, "0");
        await writeDoc(
          root,
          `${plan}/${id}-任务${index}.md`,
          noteMd(`${id}-任务${index}`, "pending", { description: `任务 ${index}。` }),
        );
      }
      return plan;
    };

    const active = await addPlan("active", "2026-11-30-超限", 90);
    const over = checkWorkspace(root);
    expect(over.ok).toBe(false);
    expect(
      over.errors.some(
        (issue) =>
          issue.path === active &&
          issue.message.includes("90") &&
          issue.message.includes("89") &&
          issue.message.includes("compress-notes") &&
          issue.message.includes("保鲜"),
      ),
    ).toBe(true);

    expect(checkWorkspace(root, { limits: { planMaxNotes: 90 } }).ok).toBe(true);
    await rm(join(root, active, "090-任务90.md"));
    expect(checkWorkspace(root).ok).toBe(true);

    const reference = await addPlan("reference", "2026-11-30-历史", 90);
    const relaxed = checkWorkspace(root);
    expect(relaxed.ok).toBe(true);
    expect(relaxed.errors.some((issue) => issue.path === reference)).toBe(false);
  });

  it("does not cap the number of ADRs", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    for (let index = 1; index <= 60; index += 1) {
      const id = String(index).padStart(3, "0");
      await writeDoc(
        root,
        `.agents/domains/demo/adr/${id}-决策${index}.md`,
        adrDoc(`${id}-决策${index}`, `决策 ${index}。`),
      );
    }
    expect(checkWorkspace(root).ok).toBe(true);
  });

  it("allows an artifacts subdirectory inside a plan and rejects other subdirectories", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = ".agents/domains/demo/plans/active/2026-12-10-产物目录";
    await writeDoc(root, `${plan}/spec.md`, specMd("产物目录"));
    await writeDoc(root, `${plan}/001-任务.md`, noteMd("001-任务", "pending"));
    await writeDoc(root, `${plan}/artifacts/draft.md`, "# 无 YAML 头的引用产物\n");
    await writeDoc(root, `${plan}/artifacts/sub/data.json`, '{"ok":true}\n');

    const ok = checkWorkspace(root);
    expect(ok.ok).toBe(true);
    const index = await readFile(join(root, plan, "notes_index.md"), "utf8");
    expect(index).toContain("001-任务");
    expect(index).not.toContain("draft");

    await writeDoc(root, `${plan}/other/file.txt`, "unexpected\n");
    const rejected = checkWorkspace(root);
    expect(rejected.ok).toBe(false);
    expect(
      rejected.errors.some(
        (issue) =>
          issue.path === `${plan}/other` &&
          issue.rule === "layout" &&
          issue.message.includes("artifacts"),
      ),
    ).toBe(true);
  });

  it("rejects spec-N.md split files and expects details to be linked from spec.md", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = ".agents/domains/demo/plans/active/2026-11-08-指针-spec";
    await writeDoc(
      root,
      `${plan}/spec.md`,
      specMd("指针 spec", "pending", { body: "细节见 [note 001](001-细节.md)。" }),
    );
    await writeDoc(root, `${plan}/spec-1.md`, "不该存在的 spec 分片。\n");
    const result = checkWorkspace(root);
    expect(result.ok).toBe(false);
    expect(result.errors.some((issue) => issue.message.includes("spec 不拆分"))).toBe(true);
  });

  it("tells the model to split an oversized note into multiple notes", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const plan = ".agents/domains/demo/plans/active/2026-11-08-大-note";
    await writeDoc(root, `${plan}/spec.md`, specMd("大 note"));
    await writeDoc(
      root,
      `${plan}/001-大-note.md`,
      noteMd("001-大-note", "pending", { description: "大 note。", body: "x".repeat(14000) }),
    );
    const result = checkWorkspace(root);
    expect(result.ok).toBe(false);
    expect(result.errors.some((issue) => issue.message.includes("拆成多个独立 note"))).toBe(true);
  });

  it("validates related links including markdown anchors at the end of a page", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    await writeDoc(root, ".agents/domains/demo/adr/001-决策.md", adrDoc("001-决策"));
    await writeDoc(
      root,
      ".agents/domains/demo/questions/001-相关问题.md",
      questionDoc(
        "## 相关\n- [001-决策](../adr/001-决策.md) — 同一决策\n- [背景](../adr/001-决策.md#背景) — 带锚点引用\n",
      ),
    );
    expect(checkWorkspace(root).ok).toBe(true);

    await writeDoc(
      root,
      ".agents/domains/demo/questions/001-相关问题.md",
      questionDoc("## 相关\n- [非md](../adr/001-决策.txt#背景) — 非法后缀\n"),
    );
    const badSuffix = checkWorkspace(root);
    expect(badSuffix.ok).toBe(false);
    expect(badSuffix.errors.some((issue) => issue.message.includes("只允许 .md"))).toBe(true);
  });

  it("rejects dead related links, missing reasons, and trailing sections", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    await writeDoc(
      root,
      ".agents/domains/demo/questions/001-相关问题.md",
      questionDoc("## 相关\n- [缺失](../adr/009-缺失.md) — 不存在\n"),
    );
    const dead = checkWorkspace(root);
    expect(dead.ok).toBe(false);
    expect(dead.errors.some((issue) => issue.message.includes("相关链接目标不存在"))).toBe(true);

    await writeDoc(
      root,
      ".agents/domains/demo/questions/001-相关问题.md",
      questionDoc("## 相关\n- [缺失](../adr/009-缺失.md)\n"),
    );
    const noReason = checkWorkspace(root);
    expect(noReason.ok).toBe(false);
    expect(noReason.errors.some((issue) => issue.message.includes("必须是「- ["))).toBe(true);

    await writeDoc(
      root,
      ".agents/domains/demo/questions/001-相关问题.md",
      questionDoc("## 相关\n- [缺失](../adr/009-缺失.md) — 不存在\n\n## 其他\n"),
    );
    const trailing = checkWorkspace(root);
    expect(trailing.ok).toBe(false);
    expect(trailing.errors.some((issue) => issue.message.includes("必须是最后一个章节"))).toBe(
      true,
    );
  });

  it("enforces the GUIDE budget from limits", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    await writeDoc(root, ".agents/domains/GUIDE.md", "x".repeat(21 * 1024));
    expect(checkWorkspace(root).ok).toBe(true);

    await writeDoc(root, ".agents/domains/GUIDE.md", "x".repeat(21 * 1024 + 1));
    const over = checkWorkspace(root);
    expect(over.ok).toBe(false);
    expect(over.errors.some((issue) => issue.message.includes("GUIDE.md"))).toBe(true);

    expect(checkWorkspace(root, { limits: { guideMaxBytes: 22 * 1024 } }).ok).toBe(true);
  });

  it("suggests sinking workflow details into the sibling reference docs", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    await writeDoc(
      root,
      ".agents/domains/demo/workflows/001-中文工作流/001-中文工作流.md",
      [
        "---",
        "name: '001-中文工作流'",
        "description: '演示。'",
        "---",
        "",
        "x".repeat(34 * 1024 + 1),
        "",
      ].join("\n"),
    );
    const over = checkWorkspace(root);
    expect(over.ok).toBe(false);
    expect(over.errors.some((issue) => issue.message.includes("reference"))).toBe(true);
  });

  it("keeps Chinese file names readable in generated index links", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const doc = (name: string, extra: string[] = []): string =>
      [
        "---",
        `name: '${name}'`,
        `description: '${name}。'`,
        ...extra,
        "---",
        "",
        `# ${name}`,
        "",
      ].join("\n");
    await writeDoc(root, ".agents/domains/demo/questions/001-中文问题.md", doc("001-中文问题"));
    await writeDoc(
      root,
      ".agents/domains/demo/adr/001-中文决策.md",
      doc("001-中文决策", ["status: accepted"]),
    );
    await writeDoc(
      root,
      ".agents/domains/demo/workflows/001-中文工作流/001-中文工作流.md",
      doc("001-中文工作流"),
    );
    expect(checkWorkspace(root).ok).toBe(true);
    const questions = await readFile(join(root, ".agents/domains/demo/questions/index.md"), "utf8");
    expect(questions).toContain("[001-中文问题](001-中文问题.md)");
    expect(questions).not.toContain("%E4");
    const adrs = await readFile(join(root, ".agents/domains/demo/adr/index.md"), "utf8");
    expect(adrs).toContain("[001-中文决策](001-中文决策.md)");
    const workflows = await readFile(join(root, ".agents/domains/demo/workflows/index.md"), "utf8");
    expect(workflows).toContain("[001-中文工作流](001-中文工作流/001-中文工作流.md)");
  });

  it("escapes only ASCII-unsafe characters in generated links", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    await writeDoc(
      root,
      ".agents/domains/demo/questions/001-中文 问题.md",
      [
        "---",
        "name: '001-中文 问题'",
        "description: '带空格的问题。'",
        "---",
        "",
        "# 带空格",
        "",
      ].join("\n"),
    );
    const plan = ".agents/domains/demo/plans/active/2026-11-08-示例";
    await writeDoc(root, `${plan}/spec.md`, specMd("示例"));
    await writeDoc(
      root,
      `${plan}/001-中文 标题.md`,
      noteMd("001-中文 标题", "pending", { description: "带空格的标题。" }),
    );
    expect(checkWorkspace(root).ok).toBe(true);
    const questions = await readFile(join(root, ".agents/domains/demo/questions/index.md"), "utf8");
    expect(questions).toContain("(001-中文%20问题.md)");
    const notes = await readFile(join(root, plan, "notes_index.md"), "utf8");
    expect(notes).toContain("(001-中文%20标题.md)");
  });

  it("reports legacy documents and auto-aligns mismatched names", async () => {
    const root = await makeRoot();
    await setupDomain(root, "demo", "演示");
    const questions = ".agents/domains/demo/questions";
    await writeDoc(
      root,
      `${questions}/001-同名.md`,
      ["---", "name: '001-同名'", "description: '一。'", "---", "", "# 一", ""].join("\n"),
    );
    await writeDoc(
      root,
      `${questions}/002-同名.md`,
      ["---", "name: '001-同名'", "description: '二。'", "---", "", "# 二", ""].join("\n"),
    );
    await writeDoc(root, `${questions}/003-旧格式.md`, "# 旧格式\n\n没有 YAML 头。\n");
    const strict = checkWorkspace(root);
    expect(strict.ok).toBe(false);
    // 名字与文件名不一致会被自动对齐，重复因此消失。
    expect(strict.fixed.some((issue) => issue.message.includes("name 对齐文件名"))).toBe(true);
    expect(strict.errors.some((issue) => issue.message.includes("缺少 YAML 头"))).toBe(true);

    const loose = checkWorkspace(root, { strict: false });
    expect(loose.warnings.some((issue) => issue.message.includes("缺少 YAML 头"))).toBe(true);
  });
});
