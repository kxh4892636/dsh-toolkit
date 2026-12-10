import { optionalBoolean, optionalString } from "../runtime.js";
import type { ToolCallContext, ToolDefinition, ToolRuntime } from "../runtime.js";
import { formatText } from "./render.js";
import { checkWorkspace } from "./validate.js";

export const createCheckTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_check",
  description:
    "校验 Nano Flow 的领域文档（YAML 头、三位数字 name、篇幅、status/reason/related_noted、Plan 状态派生、active Plan 的 note 数量上限），自动修复可确定的问题（spec 状态派生、name 对齐文件名、非 blocked 的 reason、多行头字段折成单行、缺 questions 目录），并自动创建/更新 CONTEXT-MAP.md、questions/adr/workflows 的 index.md、notes_index.md 与 spec 的 ## 追踪 Note。domain 过滤只校验该域且不重写 CONTEXT-MAP；plan 过滤只校验该 Plan。本工具不写 Plan 绑定。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      domain: { type: "string", description: "只校验指定域，省略表示全工作区" },
      plan: { type: "string", description: "只校验指定 Plan 目录名" },
      strict: { type: "boolean", description: "缺省 true；false 时把旧格式文档记为警告并跳过" },
    },
    required: [],
  },
  execute: (args: unknown, ctx?: ToolCallContext): string => {
    const domain = optionalString(args, "domain");
    const plan = optionalString(args, "plan");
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
