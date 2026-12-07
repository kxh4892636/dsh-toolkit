import { isRecord } from "../shared/record.js";
import { createSerialQueue, type TextFileIo } from "./storage/text-file-io.js";

/** 状态文件格式版本；读取到其它版本只保留可识别字段。 */
const TOOLKIT_STATE_VERSION = 1;

/** 状态文件内容：逐工具开关。 */
interface ToolkitStateDoc {
  version: number;
  tools: Record<string, boolean>;
}

/** 空状态：没有任何开关记录。 */
export const emptyToolkitState = (): ToolkitStateDoc => ({
  version: TOOLKIT_STATE_VERSION,
  tools: {},
});

/**
 * 解析状态文件文本；损坏或缺失一律回落空状态，不让配置问题阻断插件加载。
 * @param text - 文件内容；缺失时为 undefined。
 * @returns 只含已知字段值的状态文档。
 */
export const parseToolkitState = (text: string | undefined): ToolkitStateDoc => {
  if (text === undefined || text.trim() === "") return emptyToolkitState();
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return emptyToolkitState();
  }
  if (!isRecord(raw)) return emptyToolkitState();
  return {
    version: TOOLKIT_STATE_VERSION,
    tools: parseTools(raw["tools"]),
  };
};

/** 序列化状态；带换行以便人工查看。 */
export const serializeToolkitState = (doc: ToolkitStateDoc): string => {
  return `${JSON.stringify(
    {
      version: TOOLKIT_STATE_VERSION,
      tools: doc.tools,
    },
    null,
    2,
  )}\n`;
};

const parseTools = (value: unknown): Record<string, boolean> => {
  if (!isRecord(value)) return {};
  const tools: Record<string, boolean> = {};
  for (const [id, enabled] of Object.entries(value)) {
    if (typeof enabled === "boolean") tools[id] = enabled;
  }
  return tools;
};

/** 串行化的状态读写：并发开关请求不会互相覆盖。 */
export class ToolkitStateStore {
  private doc: ToolkitStateDoc = emptyToolkitState();
  private readonly enqueue = createSerialQueue();
  private readonly io: TextFileIo;

  constructor(io: TextFileIo) {
    this.io = io;
  }

  /** 读取磁盘状态到内存；读取失败时保留空状态。 */
  async load(): Promise<ToolkitStateDoc> {
    await this.enqueue(async () => {
      this.doc = parseToolkitState(await this.io.read());
    });
    return this.snapshot();
  }

  /** 当前内存状态（只读副本）。 */
  snapshot(): ToolkitStateDoc {
    return {
      version: this.doc.version,
      tools: { ...this.doc.tools },
    };
  }

  /** 写入一个工具的开关并落盘。 */
  async setTool(id: string, enabled: boolean): Promise<ToolkitStateDoc> {
    await this.enqueue(async () => {
      const next: ToolkitStateDoc = { ...this.doc, tools: { ...this.doc.tools, [id]: enabled } };
      await this.io.write(serializeToolkitState(next));
      this.doc = next;
    });
    return this.snapshot();
  }
}
