import { isRecord } from "../../shared/guards.js";
import { optionalBoolean, requiredString } from "../runtime.js";
import type { ToolCallContext, ToolDefinition, ToolRuntime } from "../runtime.js";
import { formatText } from "./render.js";
import { checkWorkspace } from "./validate.js";

export const createCheckTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_check",
  description:
    "校验领域入口、文档与独立 Plan 的 UUID、头字段、篇幅、关联和状态。自动修复确定性问题并更新分区索引、notes_index.md 与追踪 Note。不传参数时全量检查，包括 AGENTS.md 的 DREAM 块。domain 和 plan 可分别或同时指定。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      domain: { type: "string", description: "领域 slug，如 dsh" },
      plan: { type: "string", description: "Plan 的 UUID 或目录名" },
      strict: { type: "boolean", description: "缺省 true；false 时把旧格式文档记为警告并跳过" },
    },
    required: [],
  },
  execute: (args: unknown, ctx?: ToolCallContext): string => {
    const domain = isRecord(args) && "domain" in args ? requiredString(args, "domain") : undefined;
    const plan = isRecord(args) && "plan" in args ? requiredString(args, "plan") : undefined;
    const strict = optionalBoolean(args, "strict");
    return formatText(
      checkWorkspace(runtime.workspace(ctx?.cwd), {
        domainsPath: runtime.domainRoot(),
        limits: runtime.limits(),
        ...(domain === undefined ? {} : { domain }),
        ...(plan === undefined ? {} : { plan }),
        ...(strict === undefined ? {} : { strict }),
      }),
    );
  },
});
