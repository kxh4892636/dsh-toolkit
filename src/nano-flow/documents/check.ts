import { assetsCheckScript } from "../session/assets.js";
import { formatText } from "./check-domain.mjs";
import { runCheck } from "./check-runner.js";
import {
  asArguments,
  optionalBoolean,
  optionalString,
  textBlocks,
  type ToolRuntime,
} from "../session/tool-runtime.js";
import type { ToolDefinitionLike } from "../session/services.js";

const executeCheck = async (
  runtime: ToolRuntime,
  args: Record<string, unknown>,
  exec: { signal: AbortSignal; agent?: unknown },
): Promise<string> => {
  const workspace = await runtime.workspace(exec);
  const domain = optionalString(args, "domain");
  const plan = optionalString(args, "plan");
  const strict = optionalBoolean(args, "strict");
  const result = await runCheck({
    script: assetsCheckScript(runtime.assetsRoot),
    workspace,
    domainsPath: runtime.domainRoot,
    limits: runtime.limits(),
    ...(domain === undefined ? {} : { domain }),
    ...(plan === undefined ? {} : { plan }),
    ...(strict === undefined ? {} : { strict }),
  });
  // 校验不写绑定；绑定只由 nano_flow_bind 负责。
  return formatText(result);
};

/**
 * 构造 `nano_flow_check`：校验领域文档并自动生成/更新全部索引。
 * @param runtime - 共享运行期依赖。
 * @returns 工具定义。
 */
export const createCheckTool = (runtime: ToolRuntime): ToolDefinitionLike => ({
  name: "nano_flow_check",
  description:
    "校验 Nano Flow 的领域文档（YAML 头、三位数字 name、篇幅、status/reason/related_noted、Plan 状态派生、active Plan 的 note 数量上限），自动修复可确定的问题（spec 状态派生、name 对齐文件名、非 blocked 的 reason、多行头字段折成单行、缺 questions 目录），并自动创建/更新 CONTEXT-MAP.md、questions/adr/workflows 的 index.md、notes_index.md 与 spec 的 ## 追踪 Note。domain 过滤只校验该域且不重写 CONTEXT-MAP；plan 过滤只校验该 Plan。本工具不写 Plan 绑定。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      domain: { type: "string", description: "只校验指定域，省略表示全工作区" },
      plan: { type: "string", description: "只校验指定 Plan 目录名" },
      strict: {
        type: "boolean",
        description: "缺省 true；false 时把旧格式文档记为警告并跳过",
      },
    },
    required: [],
  },
  output: { schema: { type: "string" }, render: (_args, value) => textBlocks(value) },
  async execute(raw, exec) {
    return executeCheck(runtime, asArguments(raw), exec);
  },
});
