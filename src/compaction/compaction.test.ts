import type { Context } from "@deepseek-ai/cordis";
import { describe, expect, it } from "vite-plus/test";

import {
  attachCompactionPolicy,
  findCompactionEngines,
  parseCompactionPatch,
  type CompactionContext,
} from "./policy.js";
import { COMPACTION_TOOL_NAME, createCompactionTool } from "./tool.js";

type Rec = Record<string, unknown>;
const makeEngine = (config: Rec): Rec => ({ config });
const makeContext = () => {
  const store: Record<symbol, { name?: unknown; value?: unknown }> = {};
  const listeners = new Map<string, (name: string, value: unknown) => void>();
  const ctx: CompactionContext = {
    reflect: { store },
    on: (name, listener) => {
      listeners.set(name, listener);
      return () => (listeners.delete(name), true);
    },
  };
  const add = (value: unknown, name = "compaction") => {
    const key = Symbol(name);
    store[key] = { name, value };
    return key;
  };
  const emit = (name: string) => listeners.get("internal/service")?.(name, undefined);
  return { ctx, store, add, emit, listeners };
};

const fromContext = (ctx: Context) => attachCompactionPolicy(ctx);

describe("compaction policy", () => {
  it("接受真实 Cordis Context", () => {
    expect(typeof fromContext).toBe("function");
  });

  it("校验两项比例独立且 retainRatio 必须小于 thresholdRatio", () => {
    expect(parseCompactionPatch({ thresholdRatio: 0.6 })).toEqual({ thresholdRatio: 0.6 });
    expect(parseCompactionPatch({ retainRatio: 0.2 })).toEqual({ retainRatio: 0.2 });
    expect(() => parseCompactionPatch({})).toThrow("至少提供");
    expect(() => parseCompactionPatch({ thresholdRatio: 0 })).toThrow("(0, 1]");
    expect(() => parseCompactionPatch({ retainRatio: 1.2 })).toThrow("(0, 1]");
    expect(() => parseCompactionPatch({ retainRatio: "0.2" })).toThrow("(0, 1]");
  });

  it("扫描所有隔离 compaction 服务，忽略非压缩服务与无 config 的服务", () => {
    const { ctx, add } = makeContext();
    const engine = makeEngine({ thresholdRatio: 0.8, retainRatio: 0.16 });
    add(engine);
    add(engine);
    add({ compactNow: () => {} });
    add(makeEngine({ thresholdRatio: 0.8 }), "other");
    expect(findCompactionEngines(ctx)).toEqual([engine]);
  });

  it("只传 thresholdRatio 时保留 retainTokens 与 modelPolicies 的保留设置", async () => {
    const { ctx, add } = makeContext();
    const config = {
      thresholdRatio: 0.7,
      retainTokens: 2048,
      headroomTokens: 65536,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.7, retainTokens: 1024 }],
    };
    const engine = makeEngine(config);
    add(engine);
    const controller = attachCompactionPolicy(ctx);
    expect(controller.current().thresholdRatio).toBe(0.7);
    const result = await controller.set({ thresholdRatio: 0.6 });
    expect(result.applied).toEqual({ thresholdRatio: 0.6 });
    expect(result.updatedEngines).toBe(1);
    expect(engine["config"]).toEqual({
      thresholdRatio: 0.6,
      retainTokens: 2048,
      headroomTokens: 65536,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.6, retainTokens: 1024 }],
    });
    controller.dispose();
    expect(engine["config"]).toBe(config);
  });

  it("多引擎只改显式字段，保留各自阈值与 modelPolicies 阈值", async () => {
    const { ctx, add } = makeContext();
    const a = makeEngine({ thresholdRatio: 0.5, retainRatio: 0.2 });
    const b = makeEngine({
      thresholdRatio: 0.8,
      retainRatio: 0.16,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.7, retainRatio: 0.13 }],
    });
    add(a);
    add(b);
    const controller = attachCompactionPolicy(ctx);
    const result = await controller.set({ retainRatio: 0.1 });
    expect(result.applied).toEqual({ retainRatio: 0.1 });
    expect(result.updatedEngines).toBe(2);
    expect(a["config"]).toEqual({ thresholdRatio: 0.5, retainRatio: 0.1 });
    expect(b["config"]).toEqual({
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.7, retainRatio: 0.1 }],
    });
    await expect(controller.set({ retainRatio: 0.6 })).rejects.toThrow("必须小于");
    expect(a["config"]).toEqual({ thresholdRatio: 0.5, retainRatio: 0.1 });
  });

  it("modelPolicies 的有效阈值与保留比例倒挂时拒绝修改", async () => {
    const { ctx, add } = makeContext();
    const config = {
      thresholdRatio: 0.8,
      retainRatio: 0.16,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.2, retainRatio: 0.1 }],
    };
    const engine = makeEngine(config);
    add(engine);
    const controller = attachCompactionPolicy(ctx);
    await expect(controller.set({ retainRatio: 0.3 })).rejects.toThrow("必须小于");
    expect(engine["config"]).toEqual(config);
    controller.dispose();
  });

  it("顶层 retainTokens 与模型 retainRatio 在阈值下调时倒挂会拒绝", async () => {
    const { ctx, add } = makeContext();
    const config = {
      thresholdRatio: 0.8,
      retainTokens: 2048,
      modelPolicies: [{ provider: "p", model: "m", retainRatio: 0.2 }],
    };
    const engine = makeEngine(config);
    add(engine);
    const controller = attachCompactionPolicy(ctx);
    await expect(controller.set({ thresholdRatio: 0.15 })).rejects.toThrow("必须小于");
    expect(engine["config"]).toEqual(config);
    controller.dispose();
  });

  it("后出现的引擎只应用显式字段，释放时恢复全部引擎", async () => {
    const { ctx, add, emit } = makeContext();
    const firstConfig = { thresholdRatio: 0.8, retainRatio: 0.16 };
    const first = makeEngine(firstConfig);
    add(first);
    const controller = attachCompactionPolicy(ctx);
    await controller.set({ thresholdRatio: 0.6 });
    const laterConfig = {
      thresholdRatio: 0.8,
      retainRatio: 0.3,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.9, retainTokens: 4096 }],
    };
    const later = makeEngine(laterConfig);
    add(later);
    emit("compaction");
    expect(first["config"]).toEqual({ thresholdRatio: 0.6, retainRatio: 0.16 });
    expect(later["config"]).toEqual({
      thresholdRatio: 0.6,
      retainRatio: 0.3,
      modelPolicies: [{ provider: "p", model: "m", thresholdRatio: 0.6, retainTokens: 4096 }],
    });
    const combined = await controller.set({ retainRatio: 0.1 });
    expect(combined.applied).toEqual({ retainRatio: 0.1 });
    expect(combined.policy).toEqual({ thresholdRatio: 0.6, retainRatio: 0.1 });
    controller.dispose();
    expect(first["config"]).toBe(firstConfig);
    expect(later["config"]).toBe(laterConfig);
    await expect(controller.set({ retainRatio: 0.1 })).rejects.toThrow("已释放");
  });

  it("compaction_settings 工具暴露两个独立参数并返回已应用字段", async () => {
    const { ctx, add } = makeContext();
    add(makeEngine({ thresholdRatio: 0.8, retainRatio: 0.16 }));
    const tool = createCompactionTool(attachCompactionPolicy(ctx));
    expect(tool.name).toBe(COMPACTION_TOOL_NAME);
    expect(tool.parameters).toMatchObject({
      type: "object",
      properties: { thresholdRatio: { type: "number" }, retainRatio: { type: "number" } },
    });
    const text = await tool.execute({ retainRatio: 0.12 });
    expect(text).toContain("已设置自动压缩参数：retainRatio=0.12");
    expect(text).toContain("已应用到 1 个压缩引擎");
    expect(text).toContain("未修改宿主配置");
    await expect(tool.execute({})).rejects.toThrow("至少提供");
  });
});
