import type { TextFileIo } from "./text-file-io.js";

/** 内存文本文件桩：供 host 存储、注册表与路由单测复用。 */
export interface MemoryTextFileIo extends TextFileIo {
  text(): string | undefined;
}

export const memoryIo = (initial?: string): MemoryTextFileIo => {
  let text = initial;
  return {
    read: async (): Promise<string | undefined> => text,
    write: async (next: string): Promise<void> => {
      text = next;
    },
    text: (): string | undefined => text,
  };
};
