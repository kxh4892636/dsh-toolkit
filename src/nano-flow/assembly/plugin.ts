import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { Context } from "@deepseek-ai/cordis";

import { DEFAULT_NANO_FLOW_SETTINGS, type NanoFlowSettings } from "../../contract.js";
import { NANO_FLOW_SERVICE, type ToolkitNanoFlowFacade } from "../../host/nano-flow-facade.js";
import { serviceOf } from "../../host/services.js";
import { describeError } from "../../shared/errors.js";
import { createCheckTool } from "../documents/check.js";
import { createDreamTool } from "../dream/tool.js";
import { createBindTool } from "../planning/bind.js";
import { createCreateTool } from "../planning/create.js";
import {
  assetsSkillsRoot,
  assetsTemplatesRoot,
  locateAssetsRoot,
  readPromptText,
  readUserPromptText,
} from "../session/assets.js";
import { DEFAULT_DOMAIN_ROOT, type Config as NanoFlowConfig } from "../session/config.js";
import { recordMount } from "../session/mount-report.js";
import { hostServices, type HostServices, type PromptContext } from "../session/services.js";
import { createToolRuntime } from "../session/tool-runtime.js";
import { resolveDomainsDirectory, resolveWorkspace } from "../session/workspace.js";
import { createAssetSkillProvider } from "../skills.js";
import { setCompactionBridge } from "./compaction-bridge.js";

/** 固定提示词段的排序位：紧跟 harness identity 与 persona，早于任务内容。 */
const PROMPT_ORDER = 1;

/** 固定提示词段名；同一作用域内唯一。 */
export const PROMPT_SECTION = "nano-flow:system";

/** 每轮用户输入后追加的运行时上下文名。 */
export const USER_CONTEXT_NAME = "nano-flow:input";

/** 每轮用户输入的上下文排序位。 */
export const USER_CONTEXT_ORDER = 1;

interface AgentLike {
  readonly session?: {
    readonly header?: { readonly cwd?: string };
  };
}

/** 压缩引擎的最小形状：轮转只用到 `compactNow`。 */
interface CompactionEngineLike {
  compactNow(agent: unknown, signal: AbortSignal): Promise<unknown>;
}

/**
 * 读取当前上限：来自根插件提供的 `toolkitNanoFlow` 服务（面板设置），
 * 服务缺席或读取失败时回落到默认值，绝不让一次读失败打断工具调用。
 * @param services - 宿主能力。
 * @returns 每次调用都重新读取的设置访问器。
 */
export const createSettingsReader = (services: HostServices): (() => NanoFlowSettings) => {
  return (): NanoFlowSettings => {
    const facade = services.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade | undefined;
    if (facade === undefined || typeof facade.settings !== "function") {
      return DEFAULT_NANO_FLOW_SETTINGS;
    }
    try {
      return facade.settings();
    } catch {
      return DEFAULT_NANO_FLOW_SETTINGS;
    }
  };
};

const workspaceOf = (agent: unknown, config: NanoFlowConfig): string => {
  const candidate = agent as AgentLike | undefined;
  return (
    resolveWorkspace({
      configured: config.workspace,
      sessionCwd: candidate?.session?.header?.cwd,
      fallback: process.cwd(),
    }) ?? process.cwd()
  );
};

const guideFileOf = (workspace: string, domainRoot: string): string =>
  join(resolve(resolveDomainsDirectory(workspace, domainRoot)), "GUIDE.md");

/** 通过宿主提供的 `ToolkitNanoFlowFacade` 写入或切换当前会话的 Plan 绑定。 */
const createRebindCallback = (
  services: HostServices,
): ((sessionId: string, planDirectory: string, workspace: string) => Promise<void>) => {
  return async (sessionId: string, planDirectory: string, workspace: string): Promise<void> => {
    const facade = services.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade | undefined;
    if (facade === undefined || typeof facade.rebindSession !== "function") {
      throw new Error("宿主未提供 Plan 绑定能力");
    }
    await facade.rebindSession(sessionId, planDirectory, workspace);
  };
};

/** 构造系统提示词、每轮运行时上下文与 `agent/pre-step` 轮号跟踪回调（按 agent 缓存 GUIDE.md）。 */
const createPromptBuilders = (options: {
  readonly config: NanoFlowConfig;
  readonly domainRoot: string;
  readonly fixedPrompt: string;
  readonly userPrompt: string;
}): {
  readonly promptText: (context: PromptContext) => string;
  readonly userText: (context: PromptContext) => string;
  readonly onPreStep: (...args: unknown[]) => Promise<unknown>;
} => {
  const { config, domainRoot, fixedPrompt, userPrompt } = options;
  const guideCache = new WeakMap<object, string>();
  const turnByAgent = new WeakMap<object, number>();

  const guideOf = (agent: unknown): string => {
    const key = typeof agent === "object" && agent !== null ? agent : undefined;
    if (key !== undefined) {
      const cached = guideCache.get(key);
      if (cached !== undefined) return cached;
    }
    let text = "";
    try {
      text = readFileSync(guideFileOf(workspaceOf(agent, config), domainRoot), "utf8").trim();
    } catch {
      text = "";
    }
    if (key !== undefined) guideCache.set(key, text);
    return text;
  };

  return {
    promptText: (context: PromptContext): string => {
      const guide = guideOf(context.agent).trim();
      return [fixedPrompt, guide].filter((part) => part.trim() !== "").join("\n\n");
    },
    userText: (context: PromptContext): string => {
      const agent = context.agent;
      const turn = typeof agent === "object" && agent !== null ? turnByAgent.get(agent) : undefined;
      if (turn === undefined) return userPrompt;
      return `${userPrompt}\n\n<!-- nano-flow turn ${turn} -->`;
    },
    onPreStep: async (...args: unknown[]): Promise<unknown> => {
      const payload = args[0] as { agent?: unknown; turn?: unknown; step?: unknown } | undefined;
      const next = args[1];
      const result =
        typeof next === "function" ? await (next as () => Promise<unknown>)() : undefined;
      if (
        payload !== undefined &&
        payload.step === 1 &&
        typeof payload.turn === "number" &&
        typeof payload.agent === "object" &&
        payload.agent !== null
      ) {
        turnByAgent.set(payload.agent, payload.turn);
      }
      return result;
    },
  };
};

/**
 * 预设内的 Nano Flow 半：注入固定提示词与 GUIDE 快照、注册工具、追加每轮用户提示、
 * 动态注入随包 skill。
 *
 * 由根插件在 `config.nanoFlowOnly === true` 时调用（即预设行挂载本模块时），
 * 所以提示词、工具与 skill 都注册在该预设的 standing mount 作用域内。
 * @param ctx - 预设作用域上下文（根插件注入提供）。
 * @param config - 插件配置。
 */
export const applyNanoFlow = (ctx: Context, config: NanoFlowConfig): void => {
  recordMount("apply", {
    nanoFlowOnly: config.nanoFlowOnly === true,
    services: serviceSnapshot(ctx),
  });
  ctx.inject(["tools", "systemPrompt"], (child: Context) => {
    mountNanoFlow(child, ctx, config);
  });
};

/**
 * 预设内「只挂压缩桥」的那一行（`config.compactBridgeOnly === true`）。
 *
 * 这一行由预设挂在 `isolate: { compaction: true }` 的 group 里，所以它自己的
 * `ctx.compaction` 解析到真实引擎；把它封成函数放进模块级槽，宿主半的轮转走同一个
 * ES 模块就能拿到（服务过不了 realm，变量可以）。
 *
 * 只做这件事：不注册工具、skill 与提示词，登记完即返回。引擎缺席（group 没挂
 * `compaction-basic`）时只在诊断里留痕，轮转按「没有桥」处理。
 * @param ctx - 预设作用域上下文（引擎在这个 realm 里可见）。
 * @param config - 插件配置；只读 `compactBridgeOnly`。
 */
export const applyCompactionBridge = (ctx: Context, config: NanoFlowConfig): void => {
  recordMount("bridge", { requested: config.compactBridgeOnly === true, engine: false });
  ctx.inject(["compaction"], (child: Context) => {
    const engine = serviceOf<CompactionEngineLike>(child, "compaction");
    if (engine === undefined || typeof engine.compactNow !== "function") {
      recordMount("bridge", { requested: true, engine: false });
      return;
    }
    const dispose = setCompactionBridge((agent, signal) => engine.compactNow(agent, signal));
    child.effect(() => dispose, "nano-flow compaction bridge");
    recordMount("bridge", { requested: true, engine: true });
  });
};

/**
 * 注册提示词段、运行时上下文、工具与随包 skill provider；失败时记入诊断并原样抛出。
 * @param target - inject 提供的服务作用域（`tools` / `systemPrompt` 在这里可见）。
 * @param host - 插件自身的作用域上下文（`skills` 在这里可见，disposer 也挂在它上面）。
 * @param config - 插件配置。
 */
const mountNanoFlow = (target: Context, host: Context, config: NanoFlowConfig): void => {
  try {
    const services = hostServices(target);
    const assetsRoot = locateAssetsRoot();
    const fixedPrompt = readPromptText(assetsRoot);
    const userPrompt = readUserPromptText(assetsRoot);
    const domainRoot = config.domainRoot ?? DEFAULT_DOMAIN_ROOT;
    const runtime = createToolRuntime({
      services,
      config,
      settings: createSettingsReader(services),
      assetsRoot,
      domainRoot,
      rebind: createRebindCallback(services),
    });
    const { promptText, userText, onPreStep } = createPromptBuilders({
      config,
      domainRoot,
      fixedPrompt,
      userPrompt,
    });

    const disposers: Array<() => void> = [
      services.systemPrompt.section({
        name: PROMPT_SECTION,
        order: PROMPT_ORDER,
        text: promptText,
        interpolate: false,
      }),
      services.tools.register(createCreateTool(runtime)),
      services.tools.register(createBindTool(runtime)),
      services.tools.register(createCheckTool(runtime)),
      services.tools.register(createDreamTool(runtime)),
      host.skills.registerProvider(() => createAssetSkillProvider(assetsSkillsRoot(assetsRoot))),
    ];
    if (typeof services.systemPrompt.context === "function") {
      disposers.push(
        services.systemPrompt.context({
          name: USER_CONTEXT_NAME,
          order: USER_CONTEXT_ORDER,
          text: userText,
          interpolate: false,
        }),
      );
    }
    disposers.push(services.on("agent/pre-step", onPreStep));
    host.effect(() => {
      return () => {
        for (const dispose of disposers) dispose();
      };
    }, "nano-flow runtime");
    recordMount("ready", {
      promptBytes: Buffer.byteLength(fixedPrompt, "utf8"),
      userPromptBytes: Buffer.byteLength(userPrompt, "utf8"),
      section: PROMPT_SECTION,
      context: USER_CONTEXT_NAME,
      skillsRoot: assetsSkillsRoot(assetsRoot),
      templatesRoot: assetsTemplatesRoot(assetsRoot),
      services: serviceSnapshot(target),
    });
  } catch (error) {
    recordMount("error", {
      message: describeError(error),
      stack: error instanceof Error ? (error.stack ?? null) : null,
    });
    throw error;
  }
};

/** 诊断用：预设半依赖的服务当前是否可见（`ctx.get` 不受 inject 守卫约束）。 */
const serviceSnapshot = (ctx: Context): Record<string, boolean> => {
  const names = ["tools", "systemPrompt", "skills", "workingDirectory", NANO_FLOW_SERVICE];
  return Object.fromEntries(names.map((name) => [name, serviceOf(ctx, name) !== undefined]));
};
