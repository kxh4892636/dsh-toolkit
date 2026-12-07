import { join } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { createTempDirs, makeToolExec, makeToolRuntime } from "../session/test-support.js";
import { createBindTool } from "./bind.js";
import { createCreateTool } from "./create.js";

const dirs = createTempDirs("nano-flow-bind-");

afterEach(async () => {
  await dirs.cleanup();
});

const makeHarness = async () => {
  const workspace = await dirs.make();
  const calls: [string, string, string][] = [];
  const runtime = makeToolRuntime(workspace, async (sessionId, planDirectory, root) => {
    calls.push([sessionId, planDirectory, root]);
  });
  return {
    workspace,
    calls,
    create: createCreateTool(runtime),
    bind: createBindTool(runtime),
  };
};

const planDirectory = (
  workspace: string,
  lifecycle: string,
  name: string,
  domain = "demo",
): string => join(workspace, ".agents", "domains", domain, "plans", lifecycle, name);

describe("nano_flow_bind", () => {
  it("binds and switches the same session across plans and lifecycles", async () => {
    const { workspace, calls, create, bind } = await makeHarness();
    await create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-甲" }, makeToolExec());
    await create.execute(
      { kind: "plan", domain: "demo", name: "2026-11-08-乙", lifecycle: "reference" },
      makeToolExec(),
    );

    const first = String(await bind.execute({ plan: "2026-11-08-甲" }, makeToolExec("session-x")));
    expect(first).toContain("demo/active/2026-11-08-甲");
    const second = String(await bind.execute({ plan: "2026-11-08-乙" }, makeToolExec("session-x")));
    expect(second).toContain("demo/reference/2026-11-08-乙");

    expect(calls).toEqual([
      ["session-x", planDirectory(workspace, "active", "2026-11-08-甲"), workspace],
      ["session-x", planDirectory(workspace, "reference", "2026-11-08-乙"), workspace],
    ]);
  });

  it("uses domain to disambiguate plans with the same directory name", async () => {
    const { workspace, calls, create, bind } = await makeHarness();
    await create.execute(
      { kind: "plan", domain: "alpha", name: "2026-11-08-同名" },
      makeToolExec(),
    );
    await create.execute({ kind: "plan", domain: "beta", name: "2026-11-08-同名" }, makeToolExec());

    await expect(bind.execute({ plan: "2026-11-08-同名" }, makeToolExec("s"))).rejects.toThrow(
      /多个同名 Plan/u,
    );
    const text = String(
      await bind.execute({ plan: "2026-11-08-同名", domain: "beta" }, makeToolExec("s")),
    );
    expect(text).toContain("beta/active/2026-11-08-同名");
    expect(calls).toEqual([
      ["s", planDirectory(workspace, "active", "2026-11-08-同名", "beta"), workspace],
    ]);
  });

  it("rejects unknown plans, invalid lifecycles and missing sessions", async () => {
    const { create, bind } = await makeHarness();
    await create.execute({ kind: "plan", domain: "demo", name: "2026-11-08-甲" }, makeToolExec());

    await expect(bind.execute({ plan: "2026-11-08-不存在" }, makeToolExec("s"))).rejects.toThrow(
      /找不到 Plan/u,
    );
    await expect(
      bind.execute({ plan: "2026-11-08-甲", lifecycle: "nope" }, makeToolExec("s")),
    ).rejects.toThrow(/lifecycle/u);
    await expect(bind.execute({ plan: "2026-11-08-甲" }, makeToolExec())).rejects.toThrow(
      /无法确定当前会话/u,
    );
  });
});
