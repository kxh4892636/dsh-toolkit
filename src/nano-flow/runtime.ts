import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { ToolDefinition as HostTool } from "@deepseek-ai/dsh-tools";

import { DEFAULT_NANO_FLOW_SETTINGS, type NanoFlowSettings } from "../contract.js";
import { NANO_FLOW_SERVICE, serviceOf, type ToolkitNanoFlowFacade } from "../host/services.js";
import { isRecord } from "../shared/guards.js";

export const NANO_FLOW_DOMAIN_ROOT = ".agents/domains";

export type NanoFlowConfig = {
  readonly domainRoot?: string;
};
export type ToolCallContext = { readonly cwd?: string; readonly sessionId?: string };
export type WarnLogger = { warn(message: string): void };
export interface ToolDefinition extends Pick<HostTool, "name" | "description" | "parameters"> {
  execute(args: unknown, ctx?: ToolCallContext): Promise<string> | string;
}
export interface ToolRuntime {
  workspace(cwd?: string): string;
  domainRoot(): string;
  domainsDir(cwd?: string): string;
  limits(): NanoFlowSettings;
  rebindSession(sessionId: string, planDirectory: string, workspace: string): Promise<void>;
  readonly logger: WarnLogger;
}

export const resolveWorkspace = (cwd?: string): string => resolve(cwd ?? process.cwd());
export const resolveDomainsDir = (cwd?: string, domainRoot = NANO_FLOW_DOMAIN_ROOT): string =>
  join(resolveWorkspace(cwd), domainRoot);
export const readPromptAsset = (
  assetsRoot: string,
  file: "system.md" | "user.md" | "orchestration.md",
): string => readFileSync(join(assetsRoot, "prompts", file), "utf8");
export const skillsDirAsset = (assetsRoot: string): string => join(assetsRoot, "skills");

// 向上定位含 prompts/ 与 skills/ 的资产根目录（兼容 src/ 与 dist/）。
export const resolveAssetsRoot = (fromUrl: string = import.meta.url): string => {
  let dir = dirname(fileURLToPath(fromUrl));
  for (let i = 0; i < 6; i++) {
    for (const cand of [join(dir, "nano-flow"), dir]) {
      if (existsSync(join(cand, "prompts")) && existsSync(join(cand, "skills"))) return cand;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return dirname(fileURLToPath(fromUrl));
};

export const createToolRuntime = (
  services: { get(key: string): unknown; logger?: WarnLogger },
  config: NanoFlowConfig = {},
): ToolRuntime => {
  const root = config.domainRoot ?? NANO_FLOW_DOMAIN_ROOT;
  const hostOf = (): ToolkitNanoFlowFacade | undefined =>
    serviceOf<ToolkitNanoFlowFacade>(services, NANO_FLOW_SERVICE);
  return {
    workspace: resolveWorkspace,
    domainRoot: (): string => root,
    domainsDir: (cwd?: string): string => resolveDomainsDir(cwd, root),
    limits: (): NanoFlowSettings => hostOf()?.settings() ?? DEFAULT_NANO_FLOW_SETTINGS,
    rebindSession: async (sid: string, planDir: string, ws: string): Promise<void> => {
      const host = hostOf();
      if (!host) throw new Error("当前会话未挂载 toolkitNanoFlow 宿主服务，无法写入 Plan 绑定");
      await host.rebindSession(sid, planDir, ws);
    },
    logger: services.logger ?? { warn: (): void => {} },
  };
};

export const optionalString = (args: unknown, key: string): string | undefined => {
  if (!isRecord(args) || args[key] === undefined) return undefined;
  if (typeof args[key] !== "string") throw new Error(`参数 ${key} 必须是字符串`);
  return args[key].trim() || undefined;
};
export const requiredString = (args: unknown, key: string): string => {
  const val = optionalString(args, key);
  if (val === undefined) throw new Error(`缺少必填参数 ${key}`);
  return val;
};
export const optionalBoolean = (args: unknown, key: string): boolean | undefined => {
  if (!isRecord(args) || args[key] === undefined) return undefined;
  if (typeof args[key] !== "boolean") throw new Error(`参数 ${key} 必须是布尔值`);
  return args[key];
};

export const setBounded = <K, V>(map: Map<K, V>, key: K, val: V, max: number): void => {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
};
