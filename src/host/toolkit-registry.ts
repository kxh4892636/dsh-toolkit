import type { Context } from "@deepseek-ai/cordis";
import type { ToolkitToolInfo } from "../contract.js";
import { describeError } from "../shared/errors.js";
import { createSerialQueue } from "./storage/text-file-io.js";
import type { ToolkitStateStore } from "./toolkit-state.js";

/** 一个工具：目录信息 + 启停实现；`apply` 返回的 disposer 负责彻底卸载。 */
export interface ToolkitTool {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** 状态文件里没有记录时采用的值。 */
  readonly defaultEnabled: boolean;
  apply(ctx: Context): () => void;
}

/** 注册表所需的宿主能力；只依赖 cordis 上下文与日志，便于测试注入。 */
interface ToolkitRegistryOptions {
  readonly ctx: Context;
  readonly tools: readonly ToolkitTool[];
  readonly store: ToolkitStateStore;
  readonly logger: { warn(message: string): void };
}

/**
 * 工具注册表：把状态文件里的开关施加到工具实现上。
 * 开关变化与初始化都串行执行，避免同一工具被并发 apply/dispose。
 */
export class ToolkitRegistry {
  private readonly options: ToolkitRegistryOptions;
  private readonly toolById: ReadonlyMap<string, ToolkitTool>;
  private readonly applied = new Map<string, () => void>();
  private readonly enabled = new Map<string, boolean>();
  private readonly enqueue = createSerialQueue();

  constructor(options: ToolkitRegistryOptions) {
    this.options = options;
    this.toolById = new Map(options.tools.map((tool) => [tool.id, tool]));
    for (const tool of options.tools) this.enabled.set(tool.id, tool.defaultEnabled);
  }

  /** 读取持久状态并同步全部工具；返回面板需要的目录。 */
  async initialize(): Promise<readonly ToolkitToolInfo[]> {
    await this.enqueue(async () => {
      const doc = await this.options.store.load();
      for (const tool of this.options.tools) {
        const recorded = doc.tools[tool.id];
        this.enabled.set(tool.id, recorded ?? tool.defaultEnabled);
      }
      this.applyAll();
    });
    return this.list();
  }

  /** 面板与路由读取的工具目录，顺序即工具声明顺序。 */
  list(): readonly ToolkitToolInfo[] {
    return this.options.tools.map((tool) => ({
      id: tool.id,
      title: tool.title,
      description: tool.description,
      enabled: this.enabled.get(tool.id) ?? tool.defaultEnabled,
    }));
  }

  /** 某个工具当前是否生效。 */
  isEnabled(id: string): boolean {
    return this.enabled.get(id) ?? false;
  }

  /**
   * 切换一个工具并落盘。
   * @param id - 工具 id；未知 id 抛错，调用方转成 400。
   * @param enabled - 目标状态。
   * @returns 切换后的完整目录。
   */
  async setEnabled(id: string, enabled: boolean): Promise<readonly ToolkitToolInfo[]> {
    const tool = this.toolById.get(id);
    if (tool === undefined) {
      throw new UnknownToolError(id);
    }
    await this.enqueue(async () => {
      if (this.enabled.get(id) === enabled) return;
      await this.options.store.setTool(id, enabled);
      this.enabled.set(id, enabled);
      this.syncOne(tool);
    });
    return this.list();
  }

  /** 卸载全部工具（插件销毁路径）。 */
  async dispose(): Promise<void> {
    await this.enqueue(async () => {
      for (const id of Array.from(this.applied.keys())) this.unapply(id);
    });
  }

  private applyAll(): void {
    for (const tool of this.options.tools) this.syncOne(tool);
  }

  private syncOne(tool: ToolkitTool): void {
    if (this.enabled.get(tool.id) === true) this.apply(tool);
    else this.unapply(tool.id);
  }

  private apply(tool: ToolkitTool): void {
    if (this.applied.has(tool.id)) return;
    try {
      this.applied.set(tool.id, tool.apply(this.options.ctx));
    } catch (error) {
      this.options.logger.warn(
        `toolkit: tool "${tool.id}" failed to apply: ${describeError(error)}`,
      );
    }
  }

  private unapply(id: string): void {
    const dispose = this.applied.get(id);
    if (dispose === undefined) return;
    this.applied.delete(id);
    try {
      dispose();
    } catch (error) {
      this.options.logger.warn(`toolkit: tool "${id}" failed to dispose: ${describeError(error)}`);
    }
  }
}

/** 未知工具 id：路由层据此返回 400。 */
export class UnknownToolError extends Error {
  readonly toolId: string;

  constructor(toolId: string) {
    super(`unknown toolkit tool "${toolId}"`);
    this.name = "UnknownToolError";
    this.toolId = toolId;
  }
}
