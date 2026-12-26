import { describe, expect, it } from "vite-plus/test";

import { createNnfBridge, type NnfProcessRunner, type NnfRunOptions } from "./nnf-bridge.js";
import { createPlanBindTool } from "./plan-bind-tool.js";

const bindResult = {
  bound: true,
  changed: true,
  action: "bind",
  plan: { id: "p1", name: "plan-a", path: ".agents/plans/active/plan-a", lifecycle: "active" },
  session: { agent: "dsh", sessionId: "s1" },
  log: { path: "/ws/.agents/plans/active/plan-a/log.md", created: true },
  warnings: [],
};

const makeBridge = (response: unknown = bindResult) => {
  const calls: Array<{ args: readonly string[]; options: NnfRunOptions }> = [];
  const run: NnfProcessRunner = async (args, options) => {
    calls.push({ args: [...args], options });
    return response;
  };
  return { bridge: createNnfBridge({ run }), calls };
};

describe("plan_bind 工具", () => {
  it("暴露 plan 参数并透传宿主会话信息", async () => {
    const { bridge, calls } = makeBridge();
    const tool = createPlanBindTool({ bridge });
    expect(tool.name).toBe("plan_bind");
    expect(tool.parameters).toMatchObject({
      required: ["plan"],
      properties: { plan: { type: "string" } },
    });
    expect(Object.keys(tool.parameters["properties"] as Record<string, unknown>)).toEqual(["plan"]);
    const controller = new AbortController();
    const text = await tool.execute(
      { plan: " plan-a " },
      { sessionId: "s1", logPath: "/logs/s1.jsonl", workspace: "/ws", signal: controller.signal },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual([
      "plan",
      "bind",
      "--plan",
      "plan-a",
      "--agent",
      "dsh",
      "--session",
      "s1",
      "--log-path",
      "/logs/s1.jsonl",
    ]);
    expect(calls[0]?.options.cwd).toBe("/ws");
    expect(calls[0]?.options.signal).toBe(controller.signal);
    expect(text).toContain("已绑定 Plan: plan-a（id: p1）");
    expect(text).toContain("NOTE 面板已联动显示该 Plan 的未完成 Note");
  });

  it("noop 时说明已绑定并附带警告", async () => {
    const { bridge } = makeBridge({
      ...bindResult,
      action: "noop",
      changed: false,
      warnings: ["日志索引未写入"],
    });
    const tool = createPlanBindTool({ bridge });
    const text = await tool.execute(
      { plan: "plan-a" },
      { sessionId: "s1", logPath: "/logs/s1.jsonl", workspace: "/ws" },
    );
    expect(text).toContain("当前会话已绑定 Plan: plan-a（id: p1）");
    expect(text).toContain("警告: 日志索引未写入");
  });

  it("缺少 plan 或会话信息时不调用 nnf", async () => {
    const { bridge, calls } = makeBridge();
    const tool = createPlanBindTool({ bridge });
    await expect(
      tool.execute({}, { sessionId: "s1", logPath: "/l", workspace: "/ws" }),
    ).rejects.toThrow("缺少必填参数 plan");
    await expect(
      tool.execute({ plan: 1 }, { sessionId: "s1", logPath: "/l", workspace: "/ws" }),
    ).rejects.toThrow("缺少必填参数 plan");
    await expect(
      tool.execute({ plan: "p" }, { sessionId: " ", logPath: "/l", workspace: "/ws" }),
    ).rejects.toThrow("无法确定当前会话 id");
    await expect(
      tool.execute({ plan: "p" }, { sessionId: "s1", logPath: " ", workspace: "/ws" }),
    ).rejects.toThrow("缺少当前会话的原生日志路径");
    await expect(
      tool.execute({ plan: "p" }, { sessionId: "s1", logPath: "/l", workspace: " " }),
    ).rejects.toThrow("无法确定当前会话工作区");
    expect(calls).toEqual([]);
  });

  it("nnf 失败时向上抛出可读错误", async () => {
    const bridge = createNnfBridge({
      run: async () => {
        throw new Error("Plan not found: p");
      },
    });
    const tool = createPlanBindTool({ bridge });
    await expect(
      tool.execute({ plan: "p" }, { sessionId: "s1", logPath: "/l", workspace: "/ws" }),
    ).rejects.toThrow("Plan not found: p");
  });
});
