import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition as HostTool, ToolRunContext } from "@deepseek-ai/dsh-tools";
import type {} from "@deepseek-ai/dsh-working-directory";

import {
  serviceOf,
  PLAN_SESSION_SERVICE,
  type ToolkitPlanSessionFacade,
} from "../host/services.js";
import { createNnfBridge, createPlanBindTool } from "../plan-panel/index.js";

export type NanoFlowPresetConfig = {
  readonly nanoFlowOnly?: boolean;
  readonly nnfPath?: string;
  readonly workspace?: string;
};

export const applyNanoFlow = (ctx: Context, cfg: NanoFlowPresetConfig = {}): void => {
  ctx.inject(["tools", "workingDirectory"], (c) => {
    const bridge = createNnfBridge({ ...(cfg.nnfPath && { nnfPath: cfg.nnfPath }) });
    const bind = createPlanBindTool({ bridge });
    const tool: HostTool = {
      name: bind.name,
      description: bind.description,
      parameters: bind.parameters as HostTool["parameters"],
      output: {
        schema: { type: "string" },
        render: (_args: unknown, value: unknown): { type: "text"; text: string }[] => [
          { type: "text", text: String(value) },
        ],
      },
      execute: async (args: unknown, { agent, signal }: ToolRunContext): Promise<string> => {
        if (!cfg.workspace && agent && c.workingDirectory.host(agent.session))
          throw new Error("Plan 绑定仅支持本地工作目录");
        const cwd = cfg.workspace || (agent && (await c.workingDirectory.ensure(agent, signal)));
        if (!cwd) throw new Error("无法确定当前会话工作目录");
        const sessionId = agent?.session.id;
        if (!sessionId) throw new Error("无法确定当前会话 id，不能绑定 Plan");
        const host = serviceOf<ToolkitPlanSessionFacade>(c, PLAN_SESSION_SERVICE);
        if (!host) throw new Error("当前会话未挂载宿主会话服务，无法读取原生日志路径");
        const logPath = await host.sessionLogPath(sessionId);
        if (!logPath) throw new Error("无法定位当前会话的原生日志路径，不能绑定 Plan");
        return bind.execute(args, {
          sessionId,
          logPath,
          workspace: cwd,
          ...(signal && { signal }),
        });
      },
    };
    c.effect(() => c.tools.register(tool), "toolkit: plan bind tool");
  });
};
