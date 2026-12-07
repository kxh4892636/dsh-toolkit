import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createTempDirs } from "../session/test-support.js";
import { isPlanLifecycle, listPlans, planRefOf } from "./plan.js";

const dirs = createTempDirs("nano-flow-plan-");

afterEach(async () => {
  await dirs.cleanup();
});

const writePlan = async (
  root: string,
  domain: string,
  lifecycle: string,
  name: string,
): Promise<string> => {
  const directory = join(root, ".agents", "domains", domain, "plans", lifecycle, name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "spec.md"), "# spec\n", "utf8");
  return directory;
};

describe("isPlanLifecycle", () => {
  it("只认三档生命周期", () => {
    expect(isPlanLifecycle("active")).toBe(true);
    expect(isPlanLifecycle("reference")).toBe(true);
    expect(isPlanLifecycle("archived")).toBe(true);
    expect(isPlanLifecycle("done")).toBe(false);
    expect(isPlanLifecycle("")).toBe(false);
  });
});

describe("planRefOf", () => {
  it("拼出 domain/lifecycle/name", () => {
    const ref = { domain: "dsh", lifecycle: "active" as const, name: "x", directory: "/tmp/x" };
    expect(planRefOf(ref)).toBe("dsh/active/x");
  });
});

describe("listPlans", () => {
  it("按 spec.md 判定 Plan 存在，并跳过非法生命周期目录", async () => {
    const root = await dirs.make();
    const active = await writePlan(root, "dsh", "active", "2026-11-09-a");
    const reference = await writePlan(root, "dsh", "reference", "2026-11-09-b");
    await mkdir(join(root, ".agents", "domains", "dsh", "plans", "active", "empty"), {
      recursive: true,
    });
    await mkdir(join(root, ".agents", "domains", "dsh", "plans", "done", "x"), { recursive: true });
    const plans = await listPlans(root, ".agents/domains");
    expect(plans.map((plan) => plan.directory).sort()).toEqual([active, reference].sort());
  });

  it("领域根不存在时返回空表", async () => {
    const root = await dirs.make();
    await expect(listPlans(root, ".agents/domains")).resolves.toEqual([]);
  });

  it("支持绝对领域根", async () => {
    const root = await dirs.make();
    const plan = await writePlan(root, "etf", "active", "2026-11-09-etf");
    const plans = await listPlans(root, join(root, ".agents", "domains"));
    expect(plans.map((item) => item.directory)).toEqual([plan]);
  });
});
