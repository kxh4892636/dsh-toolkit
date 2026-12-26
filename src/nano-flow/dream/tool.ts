import { resolve } from "node:path";
import { isRecord } from "../../shared/guards.js";
import { optionalString, requiredString } from "../runtime.js";
import type { ToolCallContext, ToolDefinition, ToolRuntime } from "../runtime.js";
import { listPlans, resolvePlanRef, workspaceRoot } from "../workspace.js";
import * as dream from "./scan.js";

const p = (type: string, description: string): Record<string, unknown> => ({ type, description });
const readMarks = (args: unknown, root: string): dream.DreamMark[] => {
  const raw = isRecord(args) ? args["marks"] : undefined;
  if (!Array.isArray(raw) || !raw.length)
    throw new Error(Array.isArray(raw) ? "mark 至少传一条 marks" : "mark 需要 marks 数组");
  const plans = listPlans(root);
  return raw.map((item: unknown): dream.DreamMark => {
    if (!isRecord(item)) throw new Error("marks 的每一项必须是对象");
    const { planPath, sessionId, turn } = item;
    if (typeof planPath !== "string" || !planPath.trim()) throw new Error("marks[].planPath 必填");
    if (typeof sessionId !== "string" || !sessionId.trim())
      throw new Error("marks[].sessionId 必填");
    if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 0)
      throw new Error("marks[].turn 必须是非负整数");
    const ref = planPath.trim().replaceAll("\\", "/");
    const match = /^\.agents\/plans\/(active|reference|backup)\/([^/]+)$/u.exec(ref);
    const [, lifecycle, name] = match ?? [];
    const plan =
      name && (lifecycle === "active" || lifecycle === "reference" || lifecycle === "backup")
        ? resolvePlanRef(plans, name, lifecycle)
        : resolvePlanRef(plans, ref);
    return { planPath: plan.id, sessionId: sessionId.trim(), turn };
  });
};

export const createDreamTool = (runtime: ToolRuntime): ToolDefinition => ({
  name: "nano_flow_dream",
  description:
    "dream 会话专用：action=scan 按「Plan + 会话」turn 游标扫纯 v2 log.jsonl，列出游标之后的新 turn（不要自己扫日志）；action=mark 在 nano_flow_check 与 git commit 成功后按 turn 上界推进游标，只前进不后退。",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      action: { type: "string", enum: ["scan", "mark"], description: "scan 或 mark" },
      marks: {
        type: "array",
        description: "mark 时要推进的游标；scan 忽略",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            planPath: p("string", "scan 列出的 Plan UUID（推荐）、唯一目录名或工作区相对目录"),
            sessionId: p("string", "会话 id"),
            turn: p("integer", "该会话已处理到的 turn 上界"),
          },
          required: ["planPath", "sessionId", "turn"],
        },
      },
      statePath: p(
        "string",
        "可选：游标文件路径，缺省用 $DSH_HOME/toolkit/nano-flow-dream.json（未设 DSH_HOME 时回落到 ~/.dsh）",
      ),
    },
    required: ["action"],
  },
  execute: (args: unknown, ctx?: ToolCallContext): string => {
    const action = requiredString(args, "action");
    if (action !== "scan" && action !== "mark") throw new Error("action 必须是 scan | mark");
    const rootDir = workspaceRoot(runtime.workspace(ctx?.cwd));
    const statePath = resolve(
      rootDir,
      optionalString(args, "statePath") ?? dream.defaultStatePath(),
    );
    if (action === "scan") {
      const domainsPath = runtime.domainRoot();
      return dream.formatReport(dream.scanDreamInput({ rootDir, domainsPath, statePath }));
    }
    const marks = readMarks(args, rootDir);
    return dream.formatMarkResult(statePath, marks, dream.applyMarks(statePath, marks));
  },
});
