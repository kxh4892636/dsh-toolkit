import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createCheckTool } from "../documents/check.js";
import { createCreateTool } from "../planning/create.js";
import { createTempDirs, makeToolExec, makeToolRuntime } from "../session/test-support.js";

const dirs = createTempDirs("nano-flow-tools-");

afterEach(async () => {
  await dirs.cleanup();
});

const createTools = (
  workspace: string,
  rebind?: (sessionId: string, planDirectory: string, root: string) => Promise<void>,
) => {
  const runtime = makeToolRuntime(workspace, rebind);
  return { create: createCreateTool(runtime), check: createCheckTool(runtime) };
};

describe("nano_flow_create", () => {
  it("rejects invalid kinds and domain names", async () => {
    const { create } = createTools(await dirs.make());
    await expect(create.execute({ kind: "nope", domain: "demo" }, makeToolExec())).rejects.toThrow(
      /kind/u,
    );
    await expect(
      create.execute({ kind: "domain", domain: "Demo" }, makeToolExec()),
    ).rejects.toThrow(/kebab-case/u);
  });

  it("rejects an invalid or existing plan", async () => {
    const workspace = await dirs.make();
    const { create } = createTools(workspace);
    await expect(
      create.execute({ kind: "plan", domain: "demo", name: "not-a-plan" }, makeToolExec()),
    ).rejects.toThrow(/YYYY-MM-DD/u);
    await create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-示例" }, makeToolExec());
    await expect(
      create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-示例" }, makeToolExec()),
    ).rejects.toThrow(/已存在/u);
  });

  it("rejects a note without a name or title, and an existing note", async () => {
    const workspace = await dirs.make();
    const { create } = createTools(workspace);
    await create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-示例" }, makeToolExec());
    await expect(create.execute({ kind: "note", domain: "demo" }, makeToolExec())).rejects.toThrow(
      /name 或 title/u,
    );
    await create.execute(
      { kind: "note", domain: "demo", name: "001-甲", description: "甲。" },
      makeToolExec(),
    );
    await expect(
      create.execute({ kind: "note", domain: "demo", name: "001-甲" }, makeToolExec()),
    ).rejects.toThrow(/已存在/u);
  });

  it("escapes double quotes and backslashes in YAML frontmatter so check passes", async () => {
    const workspace = await dirs.make();
    const { create, check } = createTools(workspace);
    await create.execute(
      {
        kind: "domain",
        domain: "demo",
        name: '演示 "引用" \\ 域',
        description: '含 "双引号" 与 \\ 反斜杠。',
      },
      makeToolExec(),
    );
    await create.execute(
      {
        kind: "plan",
        domain: "demo",
        name: "2026-11-08-引号测试",
        description: '规格含 "双引号" 与 \\ 路径。',
      },
      makeToolExec(),
    );
    await create.execute(
      {
        kind: "note",
        domain: "demo",
        title: "引号校验",
        description: '说明含 "双引号"、C:\\work\n与换行\t制表符。',
      },
      makeToolExec(),
    );
    const result = String(await check.execute({}, makeToolExec()));
    expect(result).toContain("领域文档校验通过");
    expect(result).not.toContain("已自动修复");
  });

  it("ignores empty shell plan directories without spec.md when creating a note", async () => {
    const workspace = await dirs.make();
    const { create } = createTools(workspace);
    await create.execute({ kind: "domain", domain: "demo" }, makeToolExec());
    await mkdir(
      join(workspace, ".agents", "domains", "demo", "plans", "active", "2026-11-08-空壳"),
      { recursive: true },
    );
    await expect(
      create.execute(
        { kind: "note", domain: "demo", plan: "2026-11-08-空壳", title: "测试" },
        makeToolExec(),
      ),
    ).rejects.toThrow(/找不到 Plan/u);
    await expect(
      create.execute({ kind: "note", domain: "demo", title: "测试" }, makeToolExec()),
    ).rejects.toThrow(/没有 active 的 Plan/u);
  });

  it("is idempotent for domain files and supports plan lifecycle and auto-numbered notes", async () => {
    const workspace = await dirs.make();
    const { create } = createTools(workspace);
    const first = String(await create.execute({ kind: "domain", domain: "demo" }, makeToolExec()));
    expect(first).toContain("新建");
    const second = String(await create.execute({ kind: "domain", domain: "demo" }, makeToolExec()));
    expect(second).toContain("已存在");

    const plan = String(
      await create.execute(
        { kind: "plan", domain: "demo", name: "2026-11-08-归档示例", lifecycle: "reference" },
        makeToolExec(),
      ),
    );
    expect(plan).toContain("reference");
    await expect(
      create.execute(
        { kind: "plan", domain: "demo", name: "2026-11-08-坏生命周期", lifecycle: "nope" },
        makeToolExec(),
      ),
    ).rejects.toThrow(/lifecycle/u);

    const firstNote = String(
      await create.execute(
        {
          kind: "note",
          domain: "demo",
          plan: "2026-11-08-归档示例",
          lifecycle: "reference",
          title: "甲",
          description: "甲。",
        },
        makeToolExec(),
      ),
    );
    expect(firstNote).toContain("001-甲.md");
    const secondNote = String(
      await create.execute(
        {
          kind: "note",
          domain: "demo",
          plan: "2026-11-08-归档示例",
          lifecycle: "reference",
          title: "乙",
          description: "乙。",
        },
        makeToolExec(),
      ),
    );
    expect(secondNote).toContain("002-乙.md");
  });
});

describe("nano_flow_check", () => {
  it("reports an unknown domain or plan", async () => {
    const workspace = await dirs.make();
    const { create, check } = createTools(workspace);
    await create.execute({ kind: "domain", domain: "demo" }, makeToolExec());
    const domain = String(await check.execute({ domain: "nope" }, makeToolExec()));
    expect(domain).toContain("domain 不存在");
    const plan = String(await check.execute({ plan: "2026-11-08-不存在" }, makeToolExec()));
    expect(plan).toContain("Plan 不存在");
  });

  it("does not write a Plan binding itself", async () => {
    const workspace = await dirs.make();
    const calls: [string, string, string][] = [];
    const { create, check } = createTools(workspace, async (sessionId, planDirectory, root) => {
      calls.push([sessionId, planDirectory, root]);
    });
    await create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-甲" }, makeToolExec());
    await create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-乙" }, makeToolExec());
    await create.execute(
      { kind: "plan", domain: "demo", name: "2026-11-08-丙", lifecycle: "reference" },
      makeToolExec(),
    );

    await check.execute({}, makeToolExec("session-a"));
    await check.execute({ plan: "2026-11-08-丙" }, makeToolExec("session-b"));
    expect(calls).toEqual([]);
  });

  it("downgrades legacy documents to warnings in non-strict mode", async () => {
    const workspace = await dirs.make();
    const { check } = createTools(workspace);
    await mkdir(join(workspace, ".agents", "domains", "legacy", "questions"), { recursive: true });
    await writeFile(
      join(workspace, ".agents", "domains", "legacy", "CONTEXT.md"),
      "# 旧域\n\n没有 YAML 头。\n",
      "utf8",
    );
    const strict = String(await check.execute({}, makeToolExec()));
    expect(strict).toContain("校验失败");
    const loose = String(await check.execute({ strict: false }, makeToolExec()));
    expect(loose).toContain("校验通过");
    expect(loose).toContain("警告");
  });
});
