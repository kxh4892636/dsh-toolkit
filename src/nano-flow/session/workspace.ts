import { isAbsolute, join, relative } from "node:path";

/**
 * 解析当前工作区根目录。
 *
 * 三处调用点（预设挂载、工具执行、Note 面板）原先各自实现一遍「配置优先、其次会话 cwd」，
 * 语义漂移过一次（面板没退回进程目录）；统一到这里。
 * @param options - 配置覆盖、会话 cwd 与兜底值。
 * @returns 工作区根；三者都缺时返回 undefined。
 */
export const resolveWorkspace = (options: {
  readonly configured?: string | undefined;
  readonly sessionCwd?: string | undefined;
  readonly fallback?: string | undefined;
}): string | undefined => {
  if (options.configured !== undefined && options.configured !== "") return options.configured;
  if (options.sessionCwd !== undefined && options.sessionCwd !== "") return options.sessionCwd;
  return options.fallback;
};

/** 解析领域根路径（相对路径基于工作区根拼接，绝对路径原样返回）。 */
export const resolveDomainsDirectory = (workspace: string, domainRoot: string): string =>
  isAbsolute(domainRoot) ? domainRoot : join(workspace, domainRoot);

/** 计算相对工作区根的正斜杠路径。 */
export const toPosixRelative = (workspace: string, target: string): string =>
  relative(workspace, target).replaceAll("\\", "/");
