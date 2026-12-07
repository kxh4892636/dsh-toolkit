import { existsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS } from "../../contract.js";
import { createCheckTool } from "../documents/check.js";
import { createCreateTool } from "../planning/create.js";
import {
  assetsCheckScript,
  assetsSkillsRoot,
  assetsTemplatesRoot,
  locateAssetsRoot,
  readPromptText,
  readUserPromptText,
} from "../session/assets.js";
import { createTempDirs, makeToolExec, makeToolRuntime } from "../session/test-support.js";
import { createAssetSkillProvider } from "../skills.js";

const dirs = createTempDirs("nano-flow-runtime-");

afterEach(async () => {
  await dirs.cleanup();
});

const createTools = (workspace: string) => {
  const runtime = makeToolRuntime(workspace);
  return {
    create: createCreateTool(runtime),
    check: createCheckTool(runtime),
  };
};

describe("assets", () => {
  it("locates prompts, templates, check script and all 13 bundled skills", async () => {
    const assetsRoot = locateAssetsRoot();
    expect(readPromptText(assetsRoot)).toContain("# 领域文档");
    expect(readUserPromptText(assetsRoot)).toContain("Keep it simple, stupid");
    const templatesRoot = assetsTemplatesRoot(assetsRoot);
    expect((await stat(join(templatesRoot, "spec.md"))).isFile()).toBe(true);
    expect((await stat(join(templatesRoot, "guide.md"))).isFile()).toBe(true);
    expect((await stat(assetsCheckScript(assetsRoot))).isFile()).toBe(true);

    const skillsRoot = assetsSkillsRoot(assetsRoot);
    const provider = createAssetSkillProvider(skillsRoot);
    const listed = await provider.list({ signal: new AbortController().signal });
    const candidates = Array.isArray(listed) ? listed : [];
    const names = candidates
      .map((candidate) => candidate.name)
      .sort((left, right) => left.localeCompare(right));
    expect(names).toEqual([
      "code-implement",
      "code-spec",
      "compress-notes",
      "diagram-design",
      "dream",
      "hallmark",
      "learning",
      "ponytail",
      "ponytail-audit",
      "ponytail-review",
      "pretty-doc",
      "show-me",
      "writing-for-agents",
    ]);

    const invocable = (name: string): boolean | undefined =>
      candidates.find((candidate) => candidate.name === name)?.invocation.modelInvocable;
    expect(invocable("compress-notes")).toBe(true);
    expect(invocable("diagram-design")).toBe(true);
    expect(invocable("dream")).toBe(false);
    expect(invocable("pretty-doc")).toBe(false);
    expect(invocable("code-implement")).toBe(false);
    expect(invocable("show-me")).toBe(false);
    expect(invocable("ponytail-audit")).toBe(false);

    const dream = await readFile(join(skillsRoot, "dream", "SKILL.md"), "utf8");
    expect(dream).toContain("nano_flow_dream");
    expect(dream).toContain(".agents/skills/domain-{domain}/SKILL.md");
    expect(dream).toContain("读取 {domain} 的领域文档");
    const prettyDoc = await readFile(join(skillsRoot, "pretty-doc", "SKILL.md"), "utf8");
    expect(prettyDoc).toContain("diagram-design");
  });
});

describe("settings", () => {
  it("keeps the defaults aligned with the contract", () => {
    expect(DEFAULT_NANO_FLOW_SETTINGS).toMatchObject({
      specMaxBytes: 34816,
      noteMaxBytes: 13312,
      noteDescriptionMaxChars: 144,
      planMaxNotes: 89,
      contextMaxBytes: 91136,
      questionMaxBytes: 13312,
      adrMaxBytes: 8192,
      workflowMaxBytes: 34816,
      guideMaxBytes: 34816,
      rotateAt: 0.55,
    });
  });

  it("keeps the script fallback limits aligned with the contract", async () => {
    const { DEFAULT_LIMITS } = await import("../documents/lib/base.mjs");
    const limits: Record<string, number> = { ...DEFAULT_NANO_FLOW_SETTINGS };
    delete limits["rotateAt"];
    expect(DEFAULT_LIMITS).toEqual(limits);
  });
});

describe("tools", () => {
  it("creates a domain, plan and note, then check passes and generates indices", async () => {
    const workspace = await dirs.make();
    const tools = createTools(workspace);

    const domain = String(
      await tools.create.execute(
        { kind: "domain", domain: "demo", name: "Demo 域", description: "演示域。" },
        makeToolExec(),
      ),
    );
    expect(domain).toContain("已创建/检查 domain: demo");
    // GUIDE.md 正文只由 dream 维护：建 domain 只落空模板，不写内容。
    const guide = join(workspace, ".agents", "domains", "GUIDE.md");
    expect((await stat(guide)).isFile()).toBe(true);
    expect(await readFile(guide, "utf8")).toBe("");
    expect((await stat(join(workspace, ".agents", "domains", "CONTEXT-MAP.md"))).isFile()).toBe(
      true,
    );
    expect(existsSync(join(workspace, "CONTEXT-MAP.md"))).toBe(false);

    const plan = String(
      await tools.create.execute(
        { kind: "plan", domain: "demo", name: "2026-11-08-支持取消" },
        makeToolExec(),
      ),
    );
    expect(plan).toContain("已创建 Plan");

    const note = String(
      await tools.create.execute(
        {
          kind: "note",
          domain: "demo",
          title: "取消订单",
          description: "客户可以取消未发货订单。",
        },
        makeToolExec(),
      ),
    );
    expect(note).toContain("001-取消订单.md");

    const check = String(await tools.check.execute({}, makeToolExec()));
    expect(check).toContain("领域文档校验通过");
    expect(check).toContain("已更新索引");

    const planDir = join(
      workspace,
      ".agents",
      "domains",
      "demo",
      "plans",
      "active",
      "2026-11-08-支持取消",
    );
    const spec = await readFile(join(planDir, "spec.md"), "utf8");
    expect(spec).toContain("## 追踪 Note");
    expect(spec).toContain("001-取消订单");
    const index = await readFile(join(planDir, "notes_index.md"), "utf8");
    expect(index).toContain("001-取消订单");
    const map = await readFile(join(workspace, ".agents", "domains", "CONTEXT-MAP.md"), "utf8");
    expect(map).toContain("Demo 域");
  });

  it("reports header and status errors without crashing", async () => {
    const workspace = await dirs.make();
    const tools = createTools(workspace);
    await tools.create.execute({ kind: "domain", domain: "demo" }, makeToolExec());
    await tools.create.execute(
      { kind: "plan", domain: "demo", name: "2026-11-08-坏例子" },
      makeToolExec(),
    );
    const noteFile = join(
      workspace,
      ".agents",
      "domains",
      "demo",
      "plans",
      "active",
      "2026-11-08-坏例子",
      "001-坏例子.md",
    );
    await writeFile(
      noteFile,
      [
        "---",
        "name: '001-坏例子'",
        "description: '坏例子。'",
        "status: blocked",
        "reason:",
        "related_noted: [999-不存在]",
        "next_step: '等'",
        "---",
        "",
        "# 001-坏例子",
        "",
      ].join("\n"),
      "utf8",
    );
    const result = String(await tools.check.execute({}, makeToolExec()));
    expect(result).toContain("校验失败");
    expect(result).toContain("缺少 reason");
    expect(result).toContain("related_noted 引用了不存在的 note");
  });
});
