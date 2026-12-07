import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_NANO_FLOW_SETTINGS } from "../../contract.js";
import { locateAssetsRoot } from "./assets.js";
import { DEFAULT_DOMAIN_ROOT } from "./config.js";
import type { HostServices, ToolExecContext } from "./services.js";
import { createToolRuntime, type ToolRuntime } from "./tool-runtime.js";

/** 创建临时目录池：用例结束后在 `afterEach` 调 `cleanup()` 统一清理。 */
export const createTempDirs = (
  prefix: string,
): { make: () => Promise<string>; cleanup: () => Promise<void> } => {
  const dirs: string[] = [];
  return {
    make: async (): Promise<string> => {
      const directory = await mkdtemp(join(tmpdir(), prefix));
      dirs.push(directory);
      return directory;
    },
    cleanup: async (): Promise<void> => {
      await Promise.all(
        dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
      );
    },
  };
};

/** 最小空宿主服务桩，供单测复用。 */
export const fakeHostServices = (): HostServices => ({
  tools: { register: () => () => {} },
  systemPrompt: { section: () => () => {}, context: () => () => {} },
  logger: { warn: () => {} },
  get: () => undefined,
  on: () => () => {},
});

/** 构造工具执行上下文；传入 `sessionId` 时附带最小 agent.session 形状。 */
export const makeToolExec = (sessionId?: string): ToolExecContext => ({
  signal: new AbortController().signal,
  ...(sessionId === undefined ? {} : { agent: { session: { id: sessionId } } }),
});

/** 构造指向指定工作区的工具运行期。 */
export const makeToolRuntime = (
  workspace: string,
  rebind?: (sessionId: string, planDirectory: string, root: string) => Promise<void>,
): ToolRuntime =>
  createToolRuntime({
    services: fakeHostServices(),
    config: { workspace },
    settings: () => DEFAULT_NANO_FLOW_SETTINGS,
    assetsRoot: locateAssetsRoot(),
    domainRoot: DEFAULT_DOMAIN_ROOT,
    ...(rebind === undefined ? {} : { rebind }),
  });
