import { isRecord } from "../shared/guards.js";
import { formatNnfResult, type BindResult, type NnfBridge } from "./nnf-bridge.js";

export type PlanBindContext = {
  readonly sessionId: string;
  readonly logPath: string;
  readonly workspace: string;
  readonly signal?: AbortSignal;
};
export type PlanBindTool = {
  readonly name: "plan_bind";
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(args: unknown, ctx: PlanBindContext): Promise<string>;
};
export type CreatePlanBindToolOptions = { readonly bridge: NnfBridge };

const requiredString = (args: unknown, key: string): string => {
  if (!isRecord(args)) throw new Error("工具参数必须是对象");
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`缺少必填参数 ${key}`);
  return value.trim();
};

const formatBindResult = (result: BindResult): string => {
  if (
    isRecord(result) &&
    typeof result["message"] === "string" &&
    result["message"].trim() !== ""
  ) {
    return formatNnfResult(result);
  }
  const plan = result.plan;
  const label = plan.id.trim() === "" ? plan.name : `${plan.name}（id: ${plan.id}）`;
  const lines = [
    result.action === "noop" ? `当前会话已绑定 Plan: ${label}` : `已绑定 Plan: ${label}`,
    "同一会话只保留一个绑定，再次调用本工具即切换。",
    "NOTE 面板已联动显示该 Plan 的未完成 Note。",
  ];
  if (Array.isArray(result.warnings)) {
    for (const warning of result.warnings) {
      if (typeof warning === "string" && warning.trim() !== "") lines.push(`警告: ${warning}`);
    }
  }
  return lines.join("\n");
};

export const createPlanBindTool = ({ bridge }: CreatePlanBindToolOptions): PlanBindTool => ({
  name: "plan_bind",
  description:
    "把当前会话绑定到指定 Plan（稳定 id 或目录名），并让 NOTE 面板立即显示该 Plan 的未完成 Note。同一会话只保留一个绑定，再次调用即切换；会话 id 与原生日志路径由宿主自动提供。",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["plan"],
    properties: {
      plan: { type: "string", description: "Plan 的稳定 id 或目录名" },
    },
  },
  execute: async (args: unknown, ctx: PlanBindContext): Promise<string> => {
    const plan = requiredString(args, "plan");
    const sessionId = ctx.sessionId.trim();
    const logPath = ctx.logPath.trim();
    const workspace = ctx.workspace.trim();
    if (sessionId === "") throw new Error("无法确定当前会话 id，不能绑定 Plan");
    if (logPath === "") throw new Error("缺少当前会话的原生日志路径，不能绑定 Plan");
    if (workspace === "") throw new Error("无法确定当前会话工作区，不能绑定 Plan");
    const result = await bridge.bindPlan({
      plan,
      sessionId,
      logPath,
      workspace,
      agent: "dsh",
      ...(ctx.signal !== undefined && { signal: ctx.signal }),
    });
    return formatBindResult(result);
  },
});
