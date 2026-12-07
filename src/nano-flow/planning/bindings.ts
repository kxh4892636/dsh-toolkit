import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { nodeTextFileIo } from "../../host/storage/text-file-io.js";
import { isRecord } from "../../shared/record.js";

/** 绑定表文件名。 */
export const BINDINGS_FILE = "nano-flow-plan-bindings.json";

/** 一条绑定。 */
export interface PlanBinding {
  readonly planPath: string;
  readonly cwd: string;
  readonly boundAt: string;
}

/** 绑定表：sessionId → 绑定。 */
export type BindingTable = Record<string, PlanBinding>;

/** 判断一个绝对路径是不是可用的 Plan 目录（测试可注入）。 */
export type DirectoryExists = (directory: string) => boolean;

/**
 * 解析绑定指向的 Plan 目录。
 *
 * 绝对 `planPath` 直接用；相对路径优先绑定时的 `cwd`（换机器或迁移后可能已不存在），
 * 该目录不在了再退回当前工作区。
 * @param binding - 绑定条目。
 * @param workspace - 当前工作区根。
 * @param exists - 目录存在性判断。
 * @returns Plan 目录的绝对路径（不保证存在）。
 */
export const resolvePlanDirectory = (
  binding: PlanBinding,
  workspace: string,
  exists: DirectoryExists = existsSync,
): string => {
  if (isAbsolute(binding.planPath)) return binding.planPath;
  const bound = binding.cwd === "" ? undefined : join(binding.cwd, binding.planPath);
  if (bound !== undefined && exists(bound)) return bound;
  return join(workspace, binding.planPath);
};

/**
 * 删掉绑定表里宿主已不存在的会话。
 * @param table - 当前绑定表。
 * @param alive - 仍然存在的会话 id。
 * @returns 只含存活会话的新表。
 */
export const pruneBindings = (table: BindingTable, alive: ReadonlySet<string>): BindingTable =>
  Object.fromEntries(Object.entries(table).filter(([sessionId]) => alive.has(sessionId)));

/** 解析绑定表文本；损坏或形状不对时返回空表。 */
const parseBindings = (raw: string): BindingTable => {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isRecord(parsed) ? (parsed as BindingTable) : {};
  } catch {
    return {};
  }
};

/** 读取绑定表；文件缺失或损坏时返回空表。 */
export const readBindings = async (file: string): Promise<BindingTable> => {
  try {
    return parseBindings(await readFile(file, "utf8"));
  } catch {
    return {};
  }
};

/** 同步读取绑定表；文件缺失或损坏时返回空表（宿主路由是同步返回快照的）。 */
export const readBindingsSync = (file: string): BindingTable => {
  try {
    return parseBindings(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
};

/** 原子写回绑定表（先写临时文件再 rename，避免并发同步读取读到半截 JSON）。 */
export const writeBindings = async (file: string, table: BindingTable): Promise<void> => {
  await nodeTextFileIo(file).write(`${JSON.stringify(table, null, 2)}\n`);
};
