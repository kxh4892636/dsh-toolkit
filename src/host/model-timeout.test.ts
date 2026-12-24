import type { Context } from "@deepseek-ai/cordis";
import { describe, expect, it, vi } from "vite-plus/test";

import { TOOL_IDS } from "../contract.js";
import {
  captureModelTimeoutRestore,
  createModelTimeoutTool,
  findModelTimeoutTargets,
  restoreModelIdleTimeout,
  syncModelIdleTimeout,
  type HostSettings,
  type HostSettingsDescriptor,
  type SettingsPathOp,
} from "./model-timeout.js";
import { createToolkitController } from "./tools.js";

const descriptors: HostSettingsDescriptor[] = [
  {
    ns: "llm-pi-ai",
    revision: 3,
    value: {
      providers: {
        magpie: { streamIdleTimeoutMs: 600000 },
        other: { streamIdleTimeoutMs: 300000 },
      },
    },
    user: { providers: { magpie: { streamIdleTimeoutMs: 600000 } } },
  },
  { ns: "llm-deepseek", revision: 7, value: { streamIdleTimeoutMs: 300000 } },
  { ns: "unrelated", revision: 1, value: { foo: 1 } },
];

const makeSettings = (
  impl?: (ns: string, ops: readonly SettingsPathOp[], revision?: number) => Promise<void>,
) => {
  const calls: { ns: string; ops: readonly SettingsPathOp[]; revision: number | undefined }[] = [];
  const describeMock = vi.fn(() => descriptors);
  const mutateMock = vi.fn(
    async (ns: string, ops: readonly SettingsPathOp[], revision?: number) => {
      calls.push({ ns, ops, revision });
      await impl?.(ns, ops, revision);
    },
  );
  const settings: HostSettings = { describe: describeMock, mutate: mutateMock };
  return { settings, calls, describe: describeMock, mutate: mutateMock };
};

describe("host/model-timeout", () => {
  it("发现根级与 providers 下的 streamIdleTimeoutMs 目标，保留用户原值", () => {
    expect(findModelTimeoutTargets(descriptors)).toEqual([
      {
        ns: "llm-pi-ai",
        path: ["providers", "magpie", "streamIdleTimeoutMs"],
        current: 600000,
        revision: 3,
        userValue: 600000,
      },
      {
        ns: "llm-pi-ai",
        path: ["providers", "other", "streamIdleTimeoutMs"],
        current: 300000,
        revision: 3,
      },
      { ns: "llm-deepseek", path: ["streamIdleTimeoutMs"], current: 300000, revision: 7 },
    ]);
  });

  it("默认 60 秒写入 60000ms，自定义秒数生效，关闭时恢复已有值或 unset", async () => {
    const { settings, calls } = makeSettings();
    const restore = captureModelTimeoutRestore(settings);
    await syncModelIdleTimeout(settings, 60);
    expect(calls).toEqual([
      {
        ns: "llm-pi-ai",
        revision: 3,
        ops: [
          { op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 60000 },
          { op: "set", path: ["providers", "other", "streamIdleTimeoutMs"], value: 60000 },
        ],
      },
      {
        ns: "llm-deepseek",
        revision: 7,
        ops: [{ op: "set", path: ["streamIdleTimeoutMs"], value: 60000 }],
      },
    ]);

    await syncModelIdleTimeout(settings, 90);
    expect(calls.at(-1)?.ops).toEqual([{ op: "set", path: ["streamIdleTimeoutMs"], value: 90000 }]);

    await restoreModelIdleTimeout(settings, restore);
    expect(calls.slice(-2)).toEqual([
      {
        ns: "llm-pi-ai",
        revision: 3,
        ops: [
          { op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 600000 },
          { op: "unset", path: ["providers", "other", "streamIdleTimeoutMs"] },
        ],
      },
      {
        ns: "llm-deepseek",
        revision: 7,
        ops: [{ op: "unset", path: ["streamIdleTimeoutMs"] }],
      },
    ]);
  });

  it("已等于目标值时跳过写入；非法秒数拒绝", async () => {
    const already: HostSettingsDescriptor[] = [
      { ns: "llm-deepseek", revision: 1, value: { streamIdleTimeoutMs: 60000 } },
    ];
    const mutate = vi.fn(async () => {});
    const same: HostSettings = { describe: () => already, mutate };
    await syncModelIdleTimeout(same, 60);
    expect(mutate).not.toHaveBeenCalled();
    await expect(syncModelIdleTimeout(same, 0)).rejects.toThrow("正整数秒");
    await expect(syncModelIdleTimeout(same, 1.5)).rejects.toThrow("正整数秒");
    await expect(syncModelIdleTimeout(same, 2_147_484)).rejects.toThrow("最大值");
  });

  it("revision 冲突时重新 describe 并重试一次；非冲突直接抛出", async () => {
    let revision = 0;
    const conflictCalls: (number | undefined)[] = [];
    const describe = vi.fn(() => [
      { ns: "llm-deepseek", revision: revision++, value: { streamIdleTimeoutMs: 300000 } },
    ]);
    const mutate = vi.fn(async (_ns: string, _ops: readonly SettingsPathOp[], rev?: number) => {
      conflictCalls.push(rev);
      if (rev === 0) throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" });
    });
    const settings: HostSettings = { describe, mutate };
    await syncModelIdleTimeout(settings, 60);
    expect(describe).toHaveBeenCalledTimes(2);
    expect(conflictCalls).toEqual([0, 1]);

    const failing = makeSettings(async () => {
      throw new Error("denied");
    });
    await expect(syncModelIdleTimeout(failing.settings, 60)).rejects.toThrow("denied");
    expect(failing.describe).toHaveBeenCalledTimes(1);
    expect(failing.calls).toHaveLength(1);
  });

  it("工具缺失 settings 时 health failed 且 apply 抛出；启用时同步并在配置变化/关闭时恢复", async () => {
    const missingCtx = { get: () => undefined, logger: { warn: vi.fn() } } as unknown as Context;
    const missing = createModelTimeoutTool({ seconds: () => 60, subscribe: () => () => {} });
    expect(missing.id).toBe(TOOL_IDS.modelTimeout);
    expect(missing.defaultEnabled).toBe(false);
    expect(() => missing.apply(missingCtx)).toThrow("settings");
    expect(await missing.health?.()).toEqual({
      status: "failed",
      error: "宿主未提供 settings 服务，无法配置模型无数据超时",
    });

    let seconds = 60;
    const listeners = new Set<() => void>();
    const { settings, calls } = makeSettings();
    const tool = createModelTimeoutTool({
      seconds: () => seconds,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const ctx = {
      get: (key: string) => (key === "settings" ? settings : undefined),
      logger: { warn: vi.fn() },
      on: () => () => {},
    } as unknown as Context;
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(await tool.health?.()).toEqual({ status: "active" });

    seconds = 90;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[2]?.ops[0]).toEqual({
      op: "set",
      path: ["providers", "magpie", "streamIdleTimeoutMs"],
      value: 90000,
    });

    await stop();
    expect(calls).toHaveLength(6);
    expect(calls[4]?.ops[0]).toEqual({
      op: "set",
      path: ["providers", "magpie", "streamIdleTimeoutMs"],
      value: 600000,
    });
    await stop();
    expect(calls).toHaveLength(6);
    expect(listeners.size).toBe(0);
  });

  it("控制器把缺失 settings 报告为 failed，冲突导致的异步失败也进入 health failed", async () => {
    const makeStore = () => {
      let doc = { version: 1, tools: {} as Record<string, boolean> };
      return {
        snapshot: () => doc,
        load: async () => doc,
        setTool: async (id: string, on: boolean) => {
          doc = { version: 1, tools: { ...doc.tools, [id]: on } };
          return doc;
        },
      };
    };
    const logger = { warn: vi.fn() };
    const missingTool = createModelTimeoutTool({ seconds: () => 60, subscribe: () => () => {} });
    const missingCtx = { get: () => undefined, logger } as unknown as Context;
    const missingCtrl = createToolkitController({
      ctx: missingCtx,
      tools: [missingTool],
      store: makeStore(),
      logger,
    });
    const missingState = await missingCtrl.setEnabled(TOOL_IDS.modelTimeout, true);
    expect(missingState[0]).toMatchObject({
      id: TOOL_IDS.modelTimeout,
      status: "failed",
      error: "宿主未提供 settings 服务，无法配置模型无数据超时",
    });

    const { settings } = makeSettings(async () => {
      throw Object.assign(new Error("conflict"), { code: "SETTINGS_CONFLICT" });
    });
    const conflictTool = createModelTimeoutTool({ seconds: () => 60, subscribe: () => () => {} });
    const conflictCtx = {
      get: (key: string) => (key === "settings" ? settings : undefined),
      logger,
      on: () => () => {},
    } as unknown as Context;
    const conflictCtrl = createToolkitController({
      ctx: conflictCtx,
      tools: [conflictTool],
      store: makeStore(),
      logger,
    });
    await conflictCtrl.setEnabled(TOOL_IDS.modelTimeout, true);
    await vi.waitFor(async () => {
      expect((await conflictCtrl.list())[0]).toMatchObject({ status: "failed", error: "conflict" });
    });
    await conflictCtrl.dispose();
    await missingCtrl.dispose();
  });

  it("启用后新增的 provider 会在宿主设置变化时同步，并在关闭时恢复原值", async () => {
    let current: HostSettingsDescriptor[] = [
      { ns: "llm-deepseek", revision: 1, value: { streamIdleTimeoutMs: 300000 } },
    ];
    const calls: { ns: string; ops: readonly SettingsPathOp[]; revision: number | undefined }[] =
      [];
    const settings: HostSettings = {
      describe: () => current,
      mutate: async (ns, ops, revision) => {
        calls.push({ ns, ops, revision });
      },
    };
    const listeners: (() => void)[] = [];
    let offCalled = false;
    const ctx = {
      get: (key: string) => (key === "settings" ? settings : undefined),
      logger: { warn: vi.fn() },
      on: (event: string, listener: () => void) => {
        expect(event).toBe("settings/document-updated");
        listeners.push(listener);
        return () => {
          offCalled = true;
        };
      },
    } as unknown as Context;
    const tool = createModelTimeoutTool({ seconds: () => 60, subscribe: () => () => {} });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    current = [
      ...current,
      {
        ns: "llm-pi-ai",
        revision: 2,
        value: { providers: { magpie: { streamIdleTimeoutMs: 600000 } } },
        user: { providers: { magpie: { streamIdleTimeoutMs: 600000 } } },
      },
    ];
    listeners[0]?.();
    await vi.waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2]).toEqual({
      ns: "llm-pi-ai",
      revision: 2,
      ops: [{ op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 60000 }],
    });

    await stop();
    expect(offCalled).toBe(true);
    expect(calls.slice(3)).toEqual([
      {
        ns: "llm-deepseek",
        revision: 1,
        ops: [{ op: "unset", path: ["streamIdleTimeoutMs"] }],
      },
      {
        ns: "llm-pi-ai",
        revision: 2,
        ops: [{ op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 600000 }],
      },
    ]);
  });

  it("恢复失败向上抛出并保留原值，重新启用后关闭仍可恢复", async () => {
    let failRestore = false;
    const { settings, calls } = makeSettings(async () => {
      if (failRestore) throw new Error("restore denied");
    });
    const ctx = {
      get: (key: string) => (key === "settings" ? settings : undefined),
      logger: { warn: vi.fn() },
      on: () => () => {},
    } as unknown as Context;
    const tool = createModelTimeoutTool({ seconds: () => 60, subscribe: () => () => {} });
    const stop1 = tool.apply(ctx);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    failRestore = true;
    await expect(stop1()).rejects.toThrow("restore denied");
    failRestore = false;
    const stop2 = tool.apply(ctx);
    await vi.waitFor(() => expect(calls).toHaveLength(5));
    await stop2();
    expect(calls.slice(5)).toEqual([
      {
        ns: "llm-pi-ai",
        revision: 3,
        ops: [
          { op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 600000 },
          { op: "unset", path: ["providers", "other", "streamIdleTimeoutMs"] },
        ],
      },
      {
        ns: "llm-deepseek",
        revision: 7,
        ops: [{ op: "unset", path: ["streamIdleTimeoutMs"] }],
      },
    ]);
  });
});
