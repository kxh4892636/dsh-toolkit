import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { formatText } from "./check-domain.mjs";
import { runCheck } from "./check-runner.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const makeRoot = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "nano-flow-runner-"));
  roots.push(root);
  return root;
};

const script = async (root: string, name: string, body: string): Promise<string> => {
  const file = join(root, name);
  await writeFile(file, body, "utf8");
  return file;
};

describe("runCheck", () => {
  it("parses warnings, fixed entries, and updated files", async () => {
    const root = await makeRoot();
    const file = await script(
      root,
      "good.mjs",
      `console.log(JSON.stringify({ ok: true, errors: [], warnings: [{ path: "a", rule: "r", message: "m" }], fixed: [{ path: "b", rule: "name", message: "aligned" }], updated: ["x"] }))`,
    );
    const result = await runCheck({
      script: file,
      workspace: root,
      domainsPath: ".agents/domains",
      limits: {},
    });
    expect(result.ok).toBe(true);
    expect(result.warnings).toHaveLength(1);
    expect(result.fixed).toEqual([{ path: "b", rule: "name", message: "aligned" }]);
    expect(result.updated).toEqual(["x"]);
  });

  it("accepts valid JSON even when the script exits with code 1", async () => {
    const root = await makeRoot();
    const file = await script(
      root,
      "fail.mjs",
      `console.log(JSON.stringify({ ok: false, errors: [{ path: "a.md", rule: "header", message: "缺少 name" }], warnings: [], fixed: [], updated: [] })); process.exitCode = 1;`,
    );
    const result = await runCheck({
      script: file,
      workspace: root,
      domainsPath: ".agents/domains",
      limits: {},
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([{ path: "a.md", rule: "header", message: "缺少 name" }]);
  });

  it("forwards domain, plan, strict, limits, and ELECTRON_RUN_AS_NODE", async () => {
    const root = await makeRoot();
    const file = await script(
      root,
      "echo.mjs",
      `console.log(JSON.stringify({ ok: true, errors: [], warnings: [], fixed: [], updated: [...process.argv.slice(2), "ELECTRON=" + process.env.ELECTRON_RUN_AS_NODE] }))`,
    );
    const result = await runCheck({
      script: file,
      workspace: root,
      domainsPath: "custom/domains",
      limits: { planMaxNotes: 10 },
      domain: "demo",
      plan: "2026-01-01-示例",
      strict: false,
    });
    expect(result.ok).toBe(true);
    expect(result.updated).toEqual([
      root,
      "--domains",
      "custom/domains",
      "--json",
      "--limits",
      JSON.stringify({ planMaxNotes: 10 }),
      "--domain",
      "demo",
      "--plan",
      "2026-01-01-示例",
      "--no-strict",
      "ELECTRON=1",
    ]);
  });

  it("rejects a script without output", async () => {
    const root = await makeRoot();
    const file = await script(root, "empty.mjs", "");
    await expect(
      runCheck({ script: file, workspace: root, domainsPath: ".agents/domains", limits: {} }),
    ).rejects.toThrow(/没有输出/u);
  });

  it("rejects output that is not JSON", async () => {
    const root = await makeRoot();
    const file = await script(root, "bad.mjs", `console.log("not json")`);
    await expect(
      runCheck({ script: file, workspace: root, domainsPath: ".agents/domains", limits: {} }),
    ).rejects.toThrow(/无法解析/u);
  });

  it("formats check results with shared formatText", () => {
    const text = formatText({
      ok: false,
      errors: [{ path: "a", rule: "r", message: "m" }],
      warnings: [{ path: "w", rule: "p", message: "warn" }],
      fixed: [{ path: "f", rule: "n", message: "fixed" }],
      updated: ["idx.md"],
    });
    expect(text).toContain("领域文档校验失败，共 1 项：");
    expect(text).toContain("a: [r] m");
    expect(text).toContain("警告 1 项：");
    expect(text).toContain("已自动修复 1 项：");
    expect(text).toContain("- idx.md");
  });
});
