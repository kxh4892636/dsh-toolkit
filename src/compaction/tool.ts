import { parseCompactionPatch, type CompactionController } from "./policy.js";

export const COMPACTION_TOOL_NAME = "compaction_settings" as const;
export type CompactionTool = {
  readonly name: typeof COMPACTION_TOOL_NAME;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(args: unknown): Promise<string>;
};

export const createCompactionTool = (controller: CompactionController): CompactionTool => ({
  name: COMPACTION_TOOL_NAME,
  description:
    "动态设置所有预设与会话后续自动压缩的触发阈值和保留比例（仅当前 DSH 进程生效，不写宿主配置）。至少传一个参数，省略的参数保持当前值；两项相互独立，retainRatio 必须小于 thresholdRatio。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      thresholdRatio: {
        type: "number",
        description: "自动压缩触发阈值，占上下文窗口比例，范围 (0,1]，默认 0.8",
      },
      retainRatio: {
        type: "number",
        description:
          "压缩后逐字保留的近期上下文比例（基于扣除输出预留后的窗口），范围 (0,1]，默认 0.16，且必须小于 thresholdRatio",
      },
    },
  },
  execute: async (args: unknown): Promise<string> => {
    const result = await controller.set(parseCompactionPatch(args));
    const applied = [
      result.applied.thresholdRatio === undefined
        ? ""
        : `thresholdRatio=${result.applied.thresholdRatio}`,
      result.applied.retainRatio === undefined ? "" : `retainRatio=${result.applied.retainRatio}`,
    ]
      .filter(Boolean)
      .join(",");
    return [
      `已设置自动压缩参数：${applied}`,
      `已应用到 ${result.updatedEngines} 个压缩引擎；仅当前 DSH 进程生效，未修改宿主配置。`,
    ].join("\n");
  },
});
