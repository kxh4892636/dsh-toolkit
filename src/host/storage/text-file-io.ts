import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { isRecord } from "../../shared/record.js";

/** 文本状态文件的最小 I/O 边界；测试注入内存实现，生产用 node fs。 */
export interface TextFileIo {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
}

const isMissing = (error: unknown): boolean => isRecord(error) && error["code"] === "ENOENT";

/**
 * node fs 实现：写入先落独立临时文件再原子 rename，避免半截文件与并发写冲突。
 * @param path - 目标文件路径。
 * @returns 读写同一文件的 I/O 边界。
 */
export const nodeTextFileIo = (path: string): TextFileIo => ({
  read: async (): Promise<string | undefined> => {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
  },
  write: async (text: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(temporary, text, "utf8");
      await rename(temporary, path);
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  },
});

/** 串行化异步队列：后到的操作排在前一个之后，单次失败不阻塞后续任务。 */
export const createSerialQueue = (): (<T>(operation: () => Promise<T>) => Promise<T>) => {
  let chain: Promise<unknown> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const next = chain.then(operation, operation);
    chain = next.catch(() => {});
    return next;
  };
};
