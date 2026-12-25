import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  createNnfBridge,
  formatNnfResult,
  NnfCliError,
  resolveNnfEntry,
  runNnfProcess,
  type NnfProcessRunner,
  type NnfRunOptions,
} from "./nnf-bridge.js";

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "plan-panel-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const writeScript = async (dir: string, lines: readonly string[]): Promise<string> => {
  const file = join(dir, "fake-nnf.mjs");
  await writeFile(file, lines.join("\n"), "utf8");
  return file;
};

const recordRunner = (
  respond: (args: readonly string[], options: NnfRunOptions) => unknown,
): {
  readonly run: NnfProcessRunner;
  readonly calls: Array<{ args: readonly string[]; options: NnfRunOptions }>;
} => {
  const calls: Array<{ args: readonly string[]; options: NnfRunOptions }> = [];
  return {
    calls,
    run: async (args, options) => {
      calls.push({ args: [...args], options });
      return respond(args, options);
    },
  };
};

describe("命令参数", () => {
  it("bind/bound/status 透传参数与 agent", async () => {
    const { run, calls } = recordRunner((args) => {
      if (args[1] === "bind") {
        return {
          bound: true,
          changed: true,
          action: "bind",
          plan: { id: "p1", name: "plan-a", path: "p", lifecycle: "active" },
          warnings: [],
        };
      }
      if (args[1] === "bound") {
        return {
          bound: true,
          workspace: "/ws",
          plan: { id: "p1", name: "plan-a", path: "p", lifecycle: "active" },
          warnings: [],
        };
      }
      return { planId: "p1", planName: "plan-a", planPath: "p", notes: [], etag: 'W/"1"' };
    });
    const bridge = createNnfBridge({ run });
    await bridge.bindPlan({
      plan: " p1 ",
      sessionId: " s1 ",
      logPath: " /logs/s1.jsonl ",
      workspace: "/ws",
    });
    await bridge.boundPlan({ sessionId: "s1", workspace: "/ws" });
    await bridge.planStatus({ planId: "p1", workspace: "/ws" });
    expect(calls.map((call) => call.args)).toEqual([
      [
        "plan",
        "bind",
        "--plan",
        "p1",
        "--agent",
        "dsh",
        "--session",
        "s1",
        "--log-path",
        "/logs/s1.jsonl",
      ],
      ["plan", "bound", "--agent", "dsh", "--session", "s1"],
      ["plan", "status", "--plan", "p1"],
    ]);
    expect(calls[0]?.options.cwd).toBe("/ws");
    expect(calls[0]?.options.signal).toBeUndefined();
  });

  it("相对 workspace 绝对化为 cwd，不传 --workspace（交给 nnf 向上解析工作区根）", async () => {
    const { run, calls } = recordRunner(() => ({ bound: false, plan: null }));
    const bridge = createNnfBridge({ run });
    await bridge.boundPlan({ sessionId: "s1", workspace: "sub/repo" });
    expect(calls[0]?.args).toEqual(["plan", "bound", "--agent", "dsh", "--session", "s1"]);
    expect(calls[0]?.options.cwd).toBe(resolve("sub/repo"));
  });

  it("显式 cwd 优先于 workspace", async () => {
    const { run, calls } = recordRunner(() => ({ bound: false, plan: null }));
    const bridge = createNnfBridge({ run });
    await bridge.boundPlan({ sessionId: "s1", workspace: "/ignored", cwd: "/real/cwd" });
    expect(calls[0]?.args).toEqual(["plan", "bound", "--agent", "dsh", "--session", "s1"]);
    expect(calls[0]?.options.cwd).toBe("/real/cwd");
  });

  it("agent 可覆盖", async () => {
    const { run, calls } = recordRunner(() => ({ bound: false, plan: null }));
    const bridge = createNnfBridge({ run });
    await bridge.boundPlan({ sessionId: "s1", agent: "codex" });
    expect(calls[0]?.args).toEqual(["plan", "bound", "--agent", "codex", "--session", "s1"]);
  });

  it("缺少必填参数时不调用 nnf", async () => {
    const { run, calls } = recordRunner(() => ({ bound: false, plan: null }));
    const bridge = createNnfBridge({ run });
    await expect(bridge.bindPlan({ plan: " ", sessionId: "s1", logPath: "/l" })).rejects.toThrow(
      "缺少必填参数 plan",
    );
    await expect(bridge.bindPlan({ plan: "p", sessionId: " ", logPath: "/l" })).rejects.toThrow(
      "缺少必填参数 sessionId",
    );
    await expect(bridge.bindPlan({ plan: "p", sessionId: "s", logPath: " " })).rejects.toThrow(
      "缺少必填参数 logPath",
    );
    await expect(bridge.planStatus({ planId: "" })).rejects.toThrow("缺少必填参数 planId");
    expect(calls).toEqual([]);
  });

  it("bind 输出缺少 plan 时抛格式错误", async () => {
    const { run } = recordRunner(() => ({ bound: true }));
    const bridge = createNnfBridge({ run });
    await expect(bridge.bindPlan({ plan: "p", sessionId: "s", logPath: "/l" })).rejects.toThrow(
      "nnf plan bind 输出格式不符",
    );
  });
});

describe("readPlanNotes", () => {
  it("未绑定返回 bound:false 且不查 status", async () => {
    const { run, calls } = recordRunner(() => ({
      bound: false,
      workspace: "/ws",
      plan: null,
      warnings: [],
    }));
    const bridge = createNnfBridge({ run });
    await expect(bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" })).resolves.toEqual({
      bound: false,
    });
    expect(calls.map((call) => call.args[1])).toEqual(["bound"]);
  });

  it("已绑定按 bound.plan.id 查 status 并映射快照", async () => {
    const { run, calls } = recordRunner((args) => {
      if (args[1] === "bound") {
        return {
          bound: true,
          workspace: "/ws",
          plan: {
            id: "p1",
            name: "plan-a",
            path: ".agents/plans/active/plan-a",
            lifecycle: "active",
          },
          warnings: [],
        };
      }
      return {
        planId: "p1",
        planName: "plan-a",
        planTitle: "计划 A",
        planPath: ".agents/plans/active/plan-a",
        notes: [
          { name: "001-任务", status: "in_progress", description: "做事", nextStep: "继续" },
          {
            name: "002-阻塞",
            status: "blocked",
            description: "卡住",
            reason: "等确认",
            nextStep: "问人",
          },
        ],
        etag: 'W/"abc"',
      };
    });
    const bridge = createNnfBridge({ run });
    const result = await bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" });
    expect(result).toEqual({
      bound: true,
      etag: 'W/"abc"',
      snapshot: {
        planName: "plan-a",
        planTitle: "计划 A",
        planPath: ".agents/plans/active/plan-a",
        notes: [
          { name: "001-任务", status: "in_progress", description: "做事", nextStep: "继续" },
          {
            name: "002-阻塞",
            status: "blocked",
            description: "卡住",
            reason: "等确认",
            nextStep: "问人",
          },
        ],
      },
    });
    expect(calls[1]?.args).toEqual(["plan", "status", "--plan", "p1"]);
    expect(calls[1]?.options.cwd).toBe("/ws");
  });

  it("status 缺少 etag 时省略 etag 字段", async () => {
    const { run } = recordRunner((args) => {
      if (args[1] === "bound") {
        return {
          bound: true,
          workspace: "/ws",
          plan: { id: "p1", name: "plan-a", path: "p", lifecycle: "active" },
          warnings: [],
        };
      }
      return { planId: "p1", planName: "plan-a", planPath: "p", notes: [] };
    });
    const bridge = createNnfBridge({ run });
    const result = await bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" });
    expect(result).toEqual({
      bound: true,
      snapshot: { planName: "plan-a", planPath: "p", notes: [] },
    });
  });

  it("status 输出损坏时抛错而不是当作未绑定", async () => {
    const { run } = recordRunner((args) => {
      if (args[1] === "bound") {
        return {
          bound: true,
          workspace: "/ws",
          plan: { id: "p1", name: "plan-a", path: "p", lifecycle: "active" },
          warnings: [],
        };
      }
      return {
        planId: "p1",
        planName: "plan-a",
        planPath: "p",
        notes: [{ name: "001-x", status: "weird", description: "" }],
      };
    });
    const bridge = createNnfBridge({ run });
    await expect(bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" })).rejects.toThrow(
      "status 无效",
    );
  });

  it("bound 缺少 plan.id 时抛错", async () => {
    const { run } = recordRunner(() => ({ bound: true, plan: { name: "plan-a" } }));
    const bridge = createNnfBridge({ run });
    await expect(bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" })).rejects.toThrow(
      "缺少 plan.id",
    );
  });

  it("旧绑定恢复透传 needsBind 与 warnings", async () => {
    const { run } = recordRunner((args) => {
      if (args[1] === "bound") {
        return {
          bound: true,
          source: "legacy",
          needsBind: true,
          workspace: "/ws",
          plan: { id: "p1", name: "plan-a", path: "p", lifecycle: "active" },
          binding: null,
          warnings: ["旧绑定仅恢复关联，请补 nnf plan bind"],
        };
      }
      return { planId: "p1", planName: "plan-a", planPath: "p", notes: [] };
    });
    const bridge = createNnfBridge({ run });
    const result = await bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" });
    expect(result).toEqual({
      bound: true,
      snapshot: { planName: "plan-a", planPath: "p", notes: [] },
      needsBind: true,
      warnings: ["旧绑定仅恢复关联，请补 nnf plan bind"],
    });
  });

  it("调用失败时向上抛 NnfCliError", async () => {
    const bridge = createNnfBridge({
      run: async () => {
        throw new NnfCliError("nnf 失败（退出码 1）", { exitCode: 1 });
      },
    });
    await expect(
      bridge.readPlanNotes({ sessionId: "s1", workspace: "/ws" }),
    ).rejects.toBeInstanceOf(NnfCliError);
  });
});

describe("真实子进程", () => {
  it("用 node 运行 JS 入口并追加 --compact", async () => {
    const dir = await makeTempDir();
    const record = join(dir, "args.json");
    const entry = await writeScript(dir, [
      'import { writeFileSync } from "node:fs";',
      "writeFileSync(" + JSON.stringify(record) + ", JSON.stringify(process.argv.slice(2)));",
      'process.stdout.write(JSON.stringify({ ok: true }) + "\\n");',
    ]);
    const bridge = createNnfBridge({ nnfPath: entry });
    expect(resolveNnfEntry(entry)).toBe(entry);
    await expect(bridge.run(["plan", "list"])).resolves.toEqual({ ok: true });
    await expect(readFile(record, "utf8")).resolves.toBe(
      JSON.stringify(["plan", "list", "--compact"]),
    );
  });

  it("非零退出解析 stderr JSON 为可读错误", async () => {
    const dir = await makeTempDir();
    const entry = await writeScript(dir, [
      'process.stderr.write(JSON.stringify({ success: false, error: "Plan not found: x", hint: "检查 Plan 名称", action: "plan.bind" }) + "\\n");',
      "process.exitCode = 1;",
    ]);
    const bridge = createNnfBridge({ nnfPath: entry });
    await expect(
      bridge.bindPlan({ plan: "x", sessionId: "s1", logPath: "/l", workspace: dir }),
    ).rejects.toMatchObject({
      name: "NnfCliError",
      exitCode: 1,
      hint: "检查 Plan 名称",
      action: "plan.bind",
      message: "Plan not found: x（检查 Plan 名称）",
    });
  });

  it("非 JSON stderr 也给出可读错误", async () => {
    const dir = await makeTempDir();
    const entry = await writeScript(dir, [
      'process.stderr.write("boom\\n");',
      "process.exitCode = 2;",
    ]);
    const bridge = createNnfBridge({ nnfPath: entry });
    await expect(bridge.run(["plan", "list"])).rejects.toThrow("nnf 失败（退出码 2）：boom");
  });

  it("stdout 不是 JSON 时报错", async () => {
    const dir = await makeTempDir();
    const entry = await writeScript(dir, ['process.stdout.write("not json");']);
    const bridge = createNnfBridge({ nnfPath: entry });
    await expect(bridge.run(["plan", "list"])).rejects.toThrow("nnf 输出不是有效 JSON");
  });

  it("超时后终止子进程", async () => {
    const dir = await makeTempDir();
    const entry = await writeScript(dir, ["setInterval(() => {}, 1000);"]);
    const bridge = createNnfBridge({ nnfPath: entry, timeoutMs: 150 });
    await expect(bridge.run(["plan", "list"])).rejects.toThrow("超时（150ms）");
  });

  it("AbortSignal 取消调用", async () => {
    const dir = await makeTempDir();
    const entry = await writeScript(dir, ["setInterval(() => {}, 1000);"]);
    const bridge = createNnfBridge({ nnfPath: entry });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    await expect(bridge.run(["plan", "list"], { signal: controller.signal })).rejects.toThrow(
      "nnf 调用已取消",
    );
  });

  it("已取消的信号不启动子进程", async () => {
    const dir = await makeTempDir();
    const marker = join(dir, "ran.txt");
    const entry = await writeScript(dir, [
      'import { writeFileSync } from "node:fs";',
      "writeFileSync(" + JSON.stringify(marker) + ', "ran");',
      'process.stdout.write("{}");',
    ]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      runNnfProcess(entry, ["plan", "list"], { signal: controller.signal }),
    ).rejects.toThrow("nnf 调用已取消");
    await expect(readFile(marker, "utf8")).rejects.toThrow();
  });

  it("入口不存在时给出配置提示", async () => {
    const dir = await makeTempDir();
    const bridge = createNnfBridge({ nnfPath: join(dir, "missing.mjs") });
    await expect(bridge.run(["plan", "list"])).rejects.toThrow("找不到 nnf 入口");
  });
});

describe("formatNnfResult", () => {
  it("message/hint 与 pretty JSON", () => {
    expect(formatNnfResult("纯文本")).toBe("纯文本");
    expect(formatNnfResult({ message: "完成", hint: "下一步" })).toBe("完成\n下一步");
    expect(formatNnfResult({ a: 1 })).toBe('{\n  "a": 1\n}');
  });
});
