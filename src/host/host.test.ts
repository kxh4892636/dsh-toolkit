import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context } from "@deepseek-ai/cordis";
import * as DshSkill from "@deepseek-ai/dsh-skill";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";
import { describeError, isRecord } from "../shared/guards.js";
import { registerToolkitRoutes, type NotesResult, type ToolkitRouteRegistry } from "./routes.js";
import { hasMethod, NANO_FLOW_SERVICE, serviceOf } from "./services.js";
import {
  createNanoFlowSettingsStore,
  createSessionSchedulingStore,
  createSerialQueue,
  createToolkitStateStore,
  InvalidNanoFlowSettingsError,
  nodeTextFileIo,
  type TextFileIo,
} from "./store.js";
import {
  createNanoFlowTool,
  createNestedSkillTool,
  createOfficeSkillsTool,
  createToolkitController,
  DSH_OFFICE_PROVIDER,
  installSkillMask,
  isDshOfficeSkill,
  UnknownToolError,
  type ToolkitTool,
} from "./tools.js";

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const memoryIo = (
  initial?: string,
): TextFileIo & { text: string | undefined; writes: string[] } => {
  const box = {
    text: initial,
    writes: [] as string[],
    read: async () => box.text,
    write: async (next: string) => {
      box.text = next;
      box.writes.push(next);
    },
  };
  return box;
};

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const nanoFlowThreshold = (definition: unknown): unknown => {
  const preset = definition as { plugins: { id?: string; config?: unknown }[] };
  const rows = preset.plugins.find((p) => p.id === "compaction")?.config as
    | { id?: string; config?: { thresholdRatio?: number } }[]
    | undefined;
  return rows?.find((row) => row.id === "compaction-basic")?.config?.thresholdRatio;
};

const makeSkillSummary = (overrides: Partial<DshSkill.SkillSummary> = {}): DshSkill.SkillSummary =>
  ({
    name: "sample-skill",
    description: "sample",
    provider: "custom",
    source: "project",
    invocation: { modelInvocable: true, userInvocable: true },
    ...overrides,
  }) as DshSkill.SkillSummary;

const makeSkillDef = (
  overrides: Partial<DshSkill.SkillDefinition> = {},
): DshSkill.SkillDefinition =>
  ({
    ...makeSkillSummary(overrides),
    content: "body",
    ...overrides,
  }) as DshSkill.SkillDefinition;

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("shared/guards", () => {
  it("isRecord 仅对非 null、非数组对象返回 true", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord("str")).toBe(false);
    expect(isRecord(42)).toBe(false);
    expect(isRecord(true)).toBe(false);
  });

  it("describeError 优先提取 Error.message，其余值转为字符串", () => {
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(describeError(new TypeError("bad type"))).toBe("bad type");
    expect(describeError("raw failure")).toBe("raw failure");
    expect(describeError(404)).toBe("404");
    expect(describeError(null)).toBe("null");
    expect(describeError(undefined)).toBe("undefined");
  });
});

describe("host/services", () => {
  it("NANO_FLOW_SERVICE 常量与 serviceOf / hasMethod 边界行为正确", () => {
    expect(NANO_FLOW_SERVICE).toBe("toolkitNanoFlow");

    const okCtx = {
      get: (k: string) => (k === "a" ? { run: () => 1 } : k === "n" ? null : undefined),
    };
    expect(serviceOf<{ run(): number }>(okCtx, "a")?.run()).toBe(1);
    expect(serviceOf(okCtx, "n")).toBeUndefined();
    expect(serviceOf(okCtx, "missing")).toBeUndefined();

    const throwingCtx = {
      get: () => {
        throw new Error("unavailable");
      },
    };
    expect(serviceOf(throwingCtx, "any")).toBeUndefined();

    expect(hasMethod<{ ping(): void }>({ ping: () => {} }, "ping")).toBe(true);
    expect(hasMethod({ ping: 123 }, "ping")).toBe(false);
    expect(hasMethod({}, "ping")).toBe(false);
    expect(hasMethod(null, "ping")).toBe(false);
    expect(hasMethod([], "ping")).toBe(false);
    expect(hasMethod("text", "ping")).toBe(false);
  });
});

describe("host/store", () => {
  it("nodeTextFileIo 支持缺文件读 undefined、原子写、删目录后 ENOENT 重建目录与失败清理临时文件", async () => {
    const root = await makeTempDir("dsh-tk-io-");
    const subDir = join(root, "nested", "dir");
    const file = join(subDir, "state.json");
    const io = nodeTextFileIo(file);

    expect(await io.read()).toBeUndefined();

    await io.write('{"v":1}\n');
    expect(await io.read()).toBe('{"v":1}\n');
    expect(await readdir(subDir)).toEqual(["state.json"]);

    // ready 已置 true 后删除父目录，再次写入命中 ENOENT 应重建目录并成功落盘
    await rm(subDir, { recursive: true, force: true });
    await io.write('{"v":2}\n');
    expect(await readFile(file, "utf8")).toBe('{"v":2}\n');
    expect(await readdir(subDir)).toEqual(["state.json"]);

    // 读目录触发 EISDIR（非 ENOENT）应原样 reject
    const dirIo = nodeTextFileIo(subDir);
    await expect(dirIo.read()).rejects.toThrow();

    // 目标路径本身是目录时 rename 失败，应清理 .tmp 并 reject
    const collisionDir = join(root, "target-is-dir");
    await mkdir(collisionDir);
    const badIo = nodeTextFileIo(collisionDir);
    await expect(badIo.write("nope")).rejects.toThrow();
    const leftovers = (await readdir(root)).filter((f) => f.includes(".tmp"));
    expect(leftovers).toEqual([]);
  });

  it("createSerialQueue 严格串行且单次失败不阻塞后续任务", async () => {
    const run = createSerialQueue();
    const order: string[] = [];
    const gate = deferred<void>();

    const p1 = run(async () => {
      order.push("start-1");
      await gate.promise;
      order.push("end-1");
      return 1;
    });
    const p2 = run(async () => {
      order.push("fail-2");
      throw new Error("task-2-failed");
    });
    const p3 = run(async () => {
      order.push("run-3");
      return 3;
    });

    gate.resolve();
    expect(await p1).toBe(1);
    await expect(p2).rejects.toThrow("task-2-failed");
    expect(await p3).toBe(3);
    expect(order).toEqual(["start-1", "end-1", "fail-2", "run-3"]);
  });

  it("createToolkitStateStore 负责快照隔离、非法字段过滤、损坏回落与并发串行写入", async () => {
    const io = memoryIo(
      JSON.stringify({
        version: 99,
        tools: { a: true, b: false, badStr: "yes", badNum: 1, badNull: null },
      }),
    );
    const store = createToolkitStateStore(io);

    const snap0 = store.snapshot();
    expect(snap0).toEqual({ version: 1, tools: {} });
    snap0.tools["mutated"] = true;
    expect(store.snapshot().tools).toEqual({});

    const loaded = await store.load();
    expect(loaded).toEqual({ version: 1, tools: { a: true, b: false } });

    // 并发 setTool 串行执行且不互相覆盖
    const [r1, r2] = await Promise.all([store.setTool("c", true), store.setTool("d", false)]);
    expect(r1.tools).toEqual({ a: true, b: false, c: true });
    expect(r2.tools).toEqual({ a: true, b: false, c: true, d: false });
    expect(store.snapshot().tools).toEqual({ a: true, b: false, c: true, d: false });

    // 损坏 JSON 与非对象结构均安全回落空 tools
    io.text = "{not-json";
    expect(await store.load()).toEqual({ version: 1, tools: {} });

    io.text = JSON.stringify({ version: 1, tools: "not-an-object" });
    expect(await store.load()).toEqual({ version: 1, tools: {} });

    io.text = undefined;
    expect(await store.load()).toEqual({ version: 1, tools: {} });
  });

  it("createNanoFlowSettingsStore 全参数边界校验、非法值报错与损坏文件回落默认值", async () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) };
    const io = memoryIo();
    const store = createNanoFlowSettingsStore(io, logger);

    expect(store.current()).toEqual(C.DEFAULT_NANO_FLOW_SETTINGS);
    expect("schedulingMode" in store.current()).toBe(false);

    // 缺文件或空白文件保持默认值且不告警
    expect(await store.load()).toEqual(C.DEFAULT_NANO_FLOW_SETTINGS);
    io.text = "   \n ";
    expect(await store.load()).toEqual(C.DEFAULT_NANO_FLOW_SETTINGS);
    expect(warnings).toEqual([]);

    // version !== 1 时按空补丁回落当前值且不抛错
    io.text = JSON.stringify({ version: 2, specMaxBytes: 1024 });
    expect(await store.load()).toEqual(C.DEFAULT_NANO_FLOW_SETTINGS);

    // 合法 version 1 合并生效
    io.text = JSON.stringify({
      version: 1,
      specMaxBytes: 4096,
    });
    const loaded = await store.load();
    expect(loaded.specMaxBytes).toBe(4096);
    expect(loaded.noteMaxBytes).toBe(C.DEFAULT_NANO_FLOW_SETTINGS.noteMaxBytes);
    expect(loaded.subagentThresholdRatio).toBe(0.4);

    // 损坏 JSON 回落当前值并告警
    io.text = "{bad";
    const afterBadJson = await store.load();
    expect(afterBadJson).toEqual(loaded);
    expect(warnings.at(-1)).toContain("设置无效");

    // 合法 JSON 但包含非法字段值回落当前值并告警
    io.text = JSON.stringify({ version: 1, specMaxBytes: 1.5 });
    expect(await store.load()).toEqual(loaded);
    expect(warnings.at(-1)).toContain("specMaxBytes 必须是正整数");

    // 旧版全局 schedulingMode 被忽略，不会载入全局设置
    io.text = JSON.stringify({ version: 1, schedulingMode: true });
    const legacy = await createNanoFlowSettingsStore(io, logger).load();
    expect("schedulingMode" in legacy).toBe(false);

    // io.read 抛出错误时按“读取设置失败”告警并保持当前值
    const failReadIo: TextFileIo = {
      read: async () => {
        throw new Error("disk error");
      },
      write: async () => {},
    };
    const failWarnings: string[] = [];
    const failStore = createNanoFlowSettingsStore(failReadIo, {
      warn: (m) => failWarnings.push(m),
    });
    expect(await failStore.load()).toEqual(C.DEFAULT_NANO_FLOW_SETTINGS);
    expect(failWarnings[0]).toContain("读取设置失败");
    expect(failWarnings[0]).toContain("disk error");

    // update：非法顶层类型报错
    for (const bad of [null, [], "str", 123]) {
      await expect(store.update(bad)).rejects.toThrow(InvalidNanoFlowSettingsError);
    }

    // update：正整数键校验（含 0 / 负 / 小数 / string / symbol），阈值单独按比例校验
    expect(C.NANO_FLOW_SETTING_KEYS).not.toContain("schedulingMode");
    const intKeys = C.NANO_FLOW_SETTING_KEYS.filter((k) => k !== "subagentThresholdRatio");
    expect(intKeys).toHaveLength(10);
    for (const k of intKeys) {
      await expect(store.update({ [k]: 0 })).rejects.toThrow(InvalidNanoFlowSettingsError);
      await expect(store.update({ [k]: -5 })).rejects.toThrow(InvalidNanoFlowSettingsError);
      await expect(store.update({ [k]: 1.5 })).rejects.toThrow(InvalidNanoFlowSettingsError);
      await expect(store.update({ [k]: "10" })).rejects.toThrow(InvalidNanoFlowSettingsError);
    }
    // 覆盖 JSON.stringify(v) 为 undefined 时回落 typeof v 的分支
    await expect(store.update({ specMaxBytes: Symbol("x") })).rejects.toThrow("实际为 symbol");
    await expect(
      store.update({ modelIdleTimeoutSec: C.MAX_MODEL_IDLE_TIMEOUT_SEC + 1 }),
    ).rejects.toThrow(InvalidNanoFlowSettingsError);
    for (const bad of [0, -0.1, 1.01, Number.NaN, Number.POSITIVE_INFINITY, "0.5"]) {
      await expect(store.update({ subagentThresholdRatio: bad })).rejects.toThrow(
        "subagentThresholdRatio 必须落在 (0, 1]",
      );
    }

    // update：全部 11 项合法写入并带 version: 1 落盘，undefined 键保留旧值
    const fullPatch: C.NanoFlowSettings = {
      specMaxBytes: 1000,
      noteMaxBytes: 2000,
      noteDescriptionMaxChars: 80,
      planMaxNotes: 50,
      contextMaxBytes: 3000,
      questionMaxBytes: 4000,
      adrMaxBytes: 5000,
      workflowMaxBytes: 6000,
      guideMaxBytes: 7000,
      subagentThresholdRatio: 1,
      modelIdleTimeoutSec: 60,
    };
    const updated = await store.update({ ...fullPatch, ignoredExtra: 999 });
    expect(updated).toEqual(fullPatch);
    expect(JSON.parse(io.text!)).toEqual({ version: 1, ...fullPatch });

    const notified: number[] = [];
    const stop = store.subscribe(() => notified.push(store.current().noteMaxBytes));
    const partial = await store.update({ specMaxBytes: undefined, noteMaxBytes: 1234 });
    expect(partial.specMaxBytes).toBe(1000);
    expect(partial.noteMaxBytes).toBe(1234);
    expect(notified).toEqual([1234]);
    await expect(store.update({ noteMaxBytes: 99.5 })).rejects.toThrow(
      InvalidNanoFlowSettingsError,
    );
    expect(notified).toEqual([1234]);
    stop();
    await store.update({ noteMaxBytes: 2345 });
    expect(notified).toEqual([1234]);

    const err = new InvalidNanoFlowSettingsError("bad");
    expect(err.name).toBe("InvalidNanoFlowSettingsError");
  });

  it("createSessionSchedulingStore 缺省开启、按会话隔离、串行持久化、过滤无效数据并保留写失败旧值", async () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) };
    const io = memoryIo();
    const store = createSessionSchedulingStore(io, logger);

    await store.load();
    expect(store.enabled("a")).toBe(true);
    expect(store.enabled("b")).toBe(true);

    const [a, b] = await Promise.all([store.set("a", true), store.set("b", true)]);
    expect([a, b]).toEqual([true, true]);
    expect(store.enabled("a")).toBe(true);
    expect(store.enabled("b")).toBe(true);
    expect(store.enabled("new-session")).toBe(true);
    expect(JSON.parse(io.text!)).toEqual({ version: 1, sessions: { a: true, b: true } });

    const reloaded = createSessionSchedulingStore(memoryIo(io.text), logger);
    await reloaded.load();
    expect(reloaded.enabled("a")).toBe(true);
    expect(reloaded.enabled("b")).toBe(true);
    expect(reloaded.enabled("new-session")).toBe(true);

    expect(await store.set("a", false)).toBe(false);
    expect(store.enabled("a")).toBe(false);
    expect(store.enabled("b")).toBe(true);
    expect(JSON.parse(io.text!)).toEqual({ version: 1, sessions: { a: false, b: true } });

    for (const raw of ["{bad", "[]", JSON.stringify({ version: 2, sessions: { a: true } })]) {
      const warn: string[] = [];
      const bad = createSessionSchedulingStore(memoryIo(raw), {
        warn: (m: string) => warn.push(m),
      });
      await bad.load();
      expect(bad.enabled("a")).toBe(true);
      expect(warn.at(-1)).toContain("调度模式");
    }
    const filtered = createSessionSchedulingStore(
      memoryIo(
        JSON.stringify({
          version: 1,
          sessions: { good: true, off: false, str: "true", num: 1, "": true },
        }),
      ),
      logger,
    );
    await filtered.load();
    expect(filtered.enabled("good")).toBe(true);
    expect(filtered.enabled("off")).toBe(false);
    for (const id of ["str", "num", ""]) expect(filtered.enabled(id)).toBe(true);

    let failWrite = true;
    let text = io.text;
    const failingIo: TextFileIo = {
      read: async () => text,
      write: async (next) => {
        if (failWrite) throw new Error("disk full");
        text = next;
      },
    };
    const stable = createSessionSchedulingStore(failingIo, logger);
    await stable.load();
    await expect(stable.set("c", false)).rejects.toThrow("disk full");
    expect(stable.enabled("c")).toBe(true);
    expect(stable.enabled("b")).toBe(true);
    expect(stable.enabled("a")).toBe(false);
    failWrite = false;
    expect(await stable.set("c", false)).toBe(false);
    expect(stable.enabled("c")).toBe(false);
  });
});

describe("host/tools", () => {
  it("真实技能服务经过 Cordis 代理后仍能撤销 Office 屏蔽", () => {
    const ctx = new Context();
    const skills = new DshSkill.SkillRegistry(ctx);
    const keys = ["snapshot", "get", "list"];
    const descriptors = () => keys.map((key) => Object.getOwnPropertyDescriptor(skills, key));
    const before = descriptors();
    const stop = installSkillMask(ctx, isDshOfficeSkill);
    expect(descriptors()).not.toEqual(before);
    stop();
    expect(descriptors()).toEqual(before);
  });
  it("isDshOfficeSkill 仅屏蔽 dsh-office provider", () => {
    expect(
      isDshOfficeSkill(makeSkillSummary({ provider: DSH_OFFICE_PROVIDER, name: "anything" })),
    ).toBe(true);
    expect(isDshOfficeSkill(makeSkillSummary({ source: "bundled", name: "office" }))).toBe(false);
    expect(isDshOfficeSkill(makeSkillSummary({ source: "bundled", name: "officehelper" }))).toBe(
      false,
    );
    expect(isDshOfficeSkill(makeSkillSummary({ source: "project", name: "office" }))).toBe(false);
    expect(isDshOfficeSkill(makeSkillSummary({ source: "bundled", name: "diagram-design" }))).toBe(
      false,
    );
  });

  it("installSkillMask: 缺服务报错、list 复用 snapshot 无双重过滤、get 前置拦截不调原 get、卸载还原 own 与原型方法", async () => {
    const warn = vi.fn();
    const missingCtx = { get: () => undefined } as unknown as Context;
    expect(() => installSkillMask(missingCtx, isDshOfficeSkill)).toThrow("skills service");

    // 2. own 属性服务：验证 list() 复用 snapshot、get() 前置拦截、snapshot 失败回落与卸载还原
    const officeSkill = makeSkillSummary({ provider: DSH_OFFICE_PROVIDER, name: "office" });
    const normalSkill = makeSkillSummary({ provider: "custom", name: "code-spec" });
    const hiddenOffice = makeSkillDef({ provider: DSH_OFFICE_PROVIDER, name: "sneaky-office" });
    const normalDef = makeSkillDef({ provider: "custom", name: "code-spec" });

    const origList = vi.fn(async () => [officeSkill, normalSkill]);
    const origSnapshot = vi.fn(async () => ({
      skills: [officeSkill, normalSkill],
      revision: 7,
    }));
    const origGet = vi.fn(async (n: string) => {
      if (n === "code-spec") return normalDef;
      if (n === "sneaky-office") return hiddenOffice;
      return undefined;
    });

    const ownSvc = { list: origList, snapshot: origSnapshot, get: origGet };
    const ownCtx = {
      get: (k: string) => (k === "skills" ? ownSvc : undefined),
      logger: { warn },
    } as unknown as Context;

    const uninstallOwn = installSkillMask(ownCtx, isDshOfficeSkill);

    // list() 复用 masked snapshot，原 list() 根本不会被调用，snapshot 只调 1 次
    const listed = await ownSvc.list();
    expect(listed).toEqual([normalSkill]);
    expect(origList).not.toHaveBeenCalled();
    expect(origSnapshot).toHaveBeenCalledTimes(1);

    // snapshot() 返回过滤后的 skills 且保留其它字段
    const snap = await ownSvc.snapshot();
    expect(snap).toEqual({ skills: [normalSkill], revision: 7 });

    // get() 对 snapshot 中被屏蔽的 office 技能前置拦截，完全不调用原 get
    expect(await ownSvc.get("office")).toBeUndefined();
    expect(origGet).not.toHaveBeenCalled();

    // get() 对未屏蔽技能放行
    expect(await ownSvc.get("code-spec")).toEqual(normalDef);
    expect(origGet).toHaveBeenCalledTimes(1);

    // get() 即使 snapshot 中没有，若原 get 返回了被屏蔽技能也会在后置被拦下
    expect(await ownSvc.get("sneaky-office")).toBeUndefined();
    expect(await ownSvc.get("nonexistent")).toBeUndefined();

    // snapshot 异常时 get 回落调用原 get 并依然执行后置过滤
    origSnapshot.mockRejectedValueOnce(new Error("snap broken"));
    expect(await ownSvc.get("code-spec")).toEqual(normalDef);
    origSnapshot.mockRejectedValueOnce(new Error("snap broken"));
    expect(await ownSvc.get("sneaky-office")).toBeUndefined();

    // 若外部后续覆盖了某个方法，卸载时不应覆盖外部新方法
    const externalList = vi.fn(async () => []);
    ownSvc.list = externalList;
    uninstallOwn();
    expect(ownSvc.list).toBe(externalList);
    expect(ownSvc.snapshot).toBe(origSnapshot);
    expect(ownSvc.get).toBe(origGet);

    // 3. 原型方法服务：卸载时删除 own 遮蔽属性，彻底还原原型方法
    class ProtoSkillsService {
      async list() {
        return [officeSkill, normalSkill];
      }
      async snapshot() {
        return { skills: [officeSkill, normalSkill] };
      }
      async get(this: void, n: string) {
        return n === "office" ? makeSkillDef(officeSkill) : normalDef;
      }
    }
    const protoSvc = new ProtoSkillsService();
    const protoCtx = {
      get: (k: string) => (k === "skills" ? protoSvc : undefined),
      logger: { warn },
    } as unknown as Context;

    expect(Object.hasOwn(protoSvc, "get")).toBe(false);
    const uninstallProto = installSkillMask(protoCtx, isDshOfficeSkill);
    expect(Object.hasOwn(protoSvc, "get")).toBe(true);
    expect(await protoSvc.get("office")).toBeUndefined();

    uninstallProto();
    expect(Object.hasOwn(protoSvc, "list")).toBe(false);
    expect(Object.hasOwn(protoSvc, "snapshot")).toBe(false);
    expect(Object.hasOwn(protoSvc, "get")).toBe(false);
    expect(protoSvc.get).toBe(ProtoSkillsService.prototype.get);
  });

  it("createToolkitController 初始化、并发开关串行、未知工具报错、异常容错与 dispose 语义", async () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) };

    const writeGate = deferred<void>();
    let blockFirstWrite = true;
    const baseIo = memoryIo(JSON.stringify({ version: 1, tools: { t1: true } }));
    const slowIo: TextFileIo = {
      read: () => baseIo.read(),
      write: async (text) => {
        if (blockFirstWrite) {
          blockFirstWrite = false;
          await writeGate.promise;
        }
        await baseIo.write(text);
      },
    };
    const store = createToolkitStateStore(slowIo);

    const events: string[] = [];
    let failApply = false;
    let failDispose = false;
    const tool1: ToolkitTool = {
      id: "t1",
      title: "Tool 1",
      description: "desc 1",
      defaultEnabled: false,
      apply: () => {
        events.push("apply:t1");
        return () => {
          events.push("dispose:t1");
          if (failDispose) throw new Error("dispose boom");
        };
      },
    };
    const tool2: ToolkitTool = {
      id: "t2",
      title: "Tool 2",
      description: "desc 2",
      defaultEnabled: false,
      apply: () => {
        if (failApply) throw new Error("apply boom");
        events.push("apply:t2");
        return () => {
          events.push("dispose:t2");
        };
      },
    };

    const ctrl = createToolkitController({
      ctx: {} as Context,
      tools: [tool1, tool2],
      store,
      logger,
    });

    // 初始化：加载持久化状态并仅启用 t1
    const initInfos = await ctrl.initialize();
    expect(initInfos.map((x) => [x.id, x.enabled])).toEqual([
      ["t1", true],
      ["t2", false],
    ]);
    expect(events).toEqual(["apply:t1"]);

    // 未知工具报错
    await expect(ctrl.setEnabled("unknown-id", true)).rejects.toThrow(UnknownToolError);
    const err = new UnknownToolError("x");
    expect(err.name).toBe("UnknownToolError");
    expect(err.toolId).toBe("x");

    // 目标状态与当前一致时直接短路，不触发写盘
    const noopRes = await ctrl.setEnabled("t1", true);
    expect(noopRes[0]?.enabled).toBe(true);
    expect(baseIo.writes).toHaveLength(0);

    // 并发切换：t2 开启与 t1 关闭通过 store 单队列串行，最终两者状态均保留
    const p1 = ctrl.setEnabled("t2", true);
    const p2 = ctrl.setEnabled("t1", false);
    writeGate.resolve();
    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1.map((x) => [x.id, x.enabled])).toEqual([
      ["t1", true],
      ["t2", true],
    ]);
    expect(res2.map((x) => [x.id, x.enabled])).toEqual([
      ["t1", false],
      ["t2", true],
    ]);
    expect(events).toEqual(["apply:t1", "apply:t2", "dispose:t1"]);

    // apply 抛错时记告警不崩溃
    failApply = true;
    await ctrl.setEnabled("t2", false);
    await ctrl.setEnabled("t2", true);
    expect((await ctrl.list())[1]).toMatchObject({ status: "failed", error: "apply boom" });
    expect(warnings.at(-1)).toContain('tool "t2" failed to apply: apply boom');

    // dispose 抛错时记告警不崩溃
    failApply = false;
    await ctrl.setEnabled("t1", true);
    failDispose = true;
    await ctrl.dispose();
    expect(warnings.at(-1)).toContain('tool "t1" failed to dispose: dispose boom');

    // dispose 之后再次 initialize 不应重新 apply
    const beforeCount = events.length;
    await ctrl.initialize();
    expect(events.length).toBe(beforeCount);
  });

  it("createToolkitController 并发 setEnabled(a, true) 与 setEnabled(a, false) 串行化最终状态为 false", async () => {
    const gate = deferred<void>();
    let blockFirst = true;
    const baseIo = memoryIo();
    const slowIo: TextFileIo = {
      read: () => baseIo.read(),
      write: async (text) => {
        if (blockFirst) {
          blockFirst = false;
          await gate.promise;
        }
        await baseIo.write(text);
      },
    };
    const store = createToolkitStateStore(slowIo);
    const events: string[] = [];
    const toolA: ToolkitTool = {
      id: "a",
      title: "Tool A",
      description: "desc a",
      defaultEnabled: false,
      apply: () => {
        events.push("apply:a");
        return () => void events.push("dispose:a");
      },
    };
    const ctrl = createToolkitController({
      ctx: {} as Context,
      tools: [toolA],
      store,
      logger: { warn: vi.fn() },
    });

    await ctrl.initialize();
    const pOn = ctrl.setEnabled("a", true);
    const pOff = ctrl.setEnabled("a", false);
    gate.resolve();
    const [resOn, resOff] = await Promise.all([pOn, pOff]);

    expect(resOn[0]?.enabled).toBe(true);
    expect(resOff[0]?.enabled).toBe(false);
    expect((await ctrl.list())[0]?.enabled).toBe(false);
    expect(store.snapshot().tools["a"]).toBe(false);
    expect(events).toEqual(["apply:a", "dispose:a"]);
    await ctrl.dispose();
  });

  it("createNestedSkillTool / createOfficeSkillsTool / createNanoFlowTool 正确挂载与清理", async () => {
    const dir = await makeTempDir("dsh-tk-tools-");

    // 1. createNestedSkillTool：注册 provider + 订阅 fs/observed 仅响应 edit/write
    let registeredFactory:
      | ((control: DshSkill.SkillProviderControl) => DshSkill.SkillProvider)
      | undefined;
    const unregProvider = vi.fn();
    let observedHandler: ((t: { displayPath: string }, o: unknown, a: unknown) => void) | undefined;
    const unsubObserved = vi.fn();

    const nestedCtx = {
      get: () => undefined,
      logger: { warn: vi.fn() },
      skills: {
        registerProvider: (
          factory: (control: DshSkill.SkillProviderControl) => DshSkill.SkillProvider,
        ) => {
          registeredFactory = factory;
          return unregProvider;
        },
      },
      on: (
        event: string,
        handler: (t: { displayPath: string }, o: unknown, a: unknown) => void,
      ) => {
        if (event === "fs/observed") observedHandler = handler;
        return unsubObserved;
      },
    } as unknown as Context;

    const nestedTool = createNestedSkillTool({
      watch: false,
      includeUserRoots: false,
      extraRoots: [dir],
    });
    expect(nestedTool.id).toBe(C.TOOL_IDS.nestedSkill);
    expect(nestedTool.defaultEnabled).toBe(false);

    const stopNested = nestedTool.apply(nestedCtx);
    expect(registeredFactory).toBeDefined();
    expect(observedHandler).toBeDefined();

    const invalidate = vi.fn();
    const ac = new AbortController();
    const provider = registeredFactory!({ invalidate, signal: ac.signal });
    await provider.list({});

    // 非 edit/write 或非 record 参数不触发 invalidate
    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, { name: "read" });
    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, null);
    await Promise.resolve();
    expect(invalidate).not.toHaveBeenCalled();

    // edit / write SKILL.md 触发 invalidate
    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, { name: "write" });
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(1);

    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, { name: "edit" });
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(2);

    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, { name: "apply_patch" });
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(3);
    await stopNested();
    expect(unsubObserved).toHaveBeenCalledTimes(1);
    expect(unregProvider).toHaveBeenCalledTimes(1);

    // 2. createOfficeSkillsTool
    const officeTool = createOfficeSkillsTool();
    expect(officeTool.id).toBe(C.TOOL_IDS.officeSkills);
    expect(() => officeTool.apply({ get: () => undefined } as unknown as Context)).toThrow(
      "skills service",
    );
  });

  it("预设注册期间关闭时只注销一次且不再启动会话监听", async () => {
    const ctx = new Context();
    const gate = deferred<() => Promise<void>>();
    const register = vi.fn(() => gate.promise);
    ctx.provide("agentPresets", { register });
    const attach = vi.fn();
    const tool = createNanoFlowTool({ entryUrl: "file:///tmp/index.mjs", attach });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    const closing = stop();
    const unregister = vi.fn(async () => {});
    gate.resolve(unregister);
    await closing;
    expect(unregister).toHaveBeenCalledOnce();
    expect(attach).not.toHaveBeenCalled();
  });

  it("真实 Cordis 作用域支持预设诊断、释放和重新挂载", async () => {
    const ctx = new Context();
    const unregister = vi.fn(async () => {});
    const list = vi.fn(async (): Promise<{ id: string; broken?: string }[]> => [
      { id: C.NANO_FLOW_PRESET_ID },
    ]);
    ctx.provide("agentPresets", { register: async () => unregister, list });
    const tool = createNanoFlowTool({ entryUrl: "file:///tmp/index.mjs" });
    const stop = tool.apply(ctx);
    await vi.waitFor(async () => expect(await tool.health?.()).toEqual({ status: "active" }));
    list.mockResolvedValueOnce([{ id: C.NANO_FLOW_PRESET_ID, broken: "missing package" }]);
    expect(await tool.health?.()).toEqual({ status: "failed", error: "missing package" });
    await stop();
    expect(unregister).toHaveBeenCalledTimes(1);
    const again = tool.apply(ctx);
    await vi.waitFor(async () => expect(await tool.health?.()).toEqual({ status: "active" }));
    await again();
    expect(unregister).toHaveBeenCalledTimes(2);
  });

  it("createNanoFlowTool 阈值变化时注销旧预设并按新值重新注册，未变化不重复注册", async () => {
    const ctx = new Context();
    const unregisters = [vi.fn(async () => {}), vi.fn(async () => {})];
    const register = vi.fn(async (_def: unknown) => unregisters[register.mock.calls.length - 1]!);
    ctx.provide("agentPresets", {
      register,
      list: async () => [{ id: C.NANO_FLOW_PRESET_ID }],
    });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    expect(nanoFlowThreshold(register.mock.calls[0]?.[0])).toBe(0.4);

    threshold = 0.52;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    expect(nanoFlowThreshold(register.mock.calls[1]?.[0])).toBe(0.52);
    expect(unregisters[0]).toHaveBeenCalledOnce();

    for (const listener of listeners) listener();
    await Promise.resolve();
    expect(register).toHaveBeenCalledTimes(2);

    await stop();
    expect(unregisters[1]).toHaveBeenCalledOnce();
  });

  it("初始注册完成前保存的阈值不会丢失通知", async () => {
    const ctx = new Context();
    const gates = [deferred<() => Promise<void>>(), deferred<() => Promise<void>>()];
    let calls = 0;
    const register = vi.fn((_def: unknown) => gates[calls++]!.promise);
    ctx.provide("agentPresets", { register, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(listeners.size).toBe(1));
    threshold = 0.52;
    for (const listener of listeners) listener();
    gates[0]!.resolve(vi.fn(async () => {}));
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    expect(nanoFlowThreshold(register.mock.calls[1]?.[0])).toBe(0.52);
    gates[1]!.resolve(vi.fn(async () => {}));
    await stop();
  });

  it("注销未完成时已发起新注册，不留下预设空窗", async () => {
    const ctx = new Context();
    const unregGate = deferred<void>();
    const unregister1 = vi.fn(async () => {
      await unregGate.promise;
    });
    const unregister2 = vi.fn(async () => {});
    let calls = 0;
    const register = vi.fn(async (_def: unknown) => (++calls === 1 ? unregister1 : unregister2));
    ctx.provide("agentPresets", { register, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    threshold = 0.52;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    expect(unregister1).toHaveBeenCalledOnce();
    unregGate.resolve();
    await stop();
    expect(unregister2).toHaveBeenCalledOnce();
  });

  it("重新注册失败后可同值重试，旧注销失败只告警", async () => {
    const ctx = new Context();
    const unregister1 = vi.fn(async () => {
      throw new Error("unregister boom");
    });
    const unregister2 = vi.fn(async () => {});
    let calls = 0;
    const register = vi.fn(async (_def: unknown) => {
      const n = ++calls;
      if (n === 2) throw new Error("register boom");
      return n === 1 ? unregister1 : unregister2;
    });
    ctx.provide("agentPresets", { register, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    const warnings: string[] = [];
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    ctx.logger.warn = (m: string) => warnings.push(m);
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    threshold = 0.52;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () =>
      expect(await tool.health?.()).toEqual({
        status: "failed",
        error: "register boom",
      }),
    );
    expect(warnings.some((m) => m.includes("unregister boom"))).toBe(true);
    // 同值再保存：上次失败没有推进阈值，因此会重试注册成功
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(3));
    await vi.waitFor(async () => expect(await tool.health?.()).toEqual({ status: "active" }));
    await stop();
    expect(unregister2).toHaveBeenCalledOnce();
  });

  it("dispose 后未完成的重新注册会完成注销且不回写 registry", async () => {
    const ctx = new Context();
    const registerGate = deferred<() => Promise<void>>();
    const unregister1 = vi.fn(async () => {});
    const unregister2 = vi.fn(async () => {});
    let calls = 0;
    const register = vi.fn(async (_def: unknown) => {
      calls += 1;
      return calls === 1 ? unregister1 : registerGate.promise;
    });
    ctx.provide("agentPresets", { register, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    threshold = 0.52;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    const closing = stop();
    registerGate.resolve(unregister2);
    await closing;
    expect(unregister2).toHaveBeenCalledOnce();
    expect(await tool.health?.()).toEqual({ status: "starting" });
  });

  it("初始注册失败后保存阈值可恢复，且 attach 恰好执行一次", async () => {
    const ctx = new Context();
    const unregisters = [vi.fn(async () => {}), vi.fn(async () => {})];
    let calls = 0;
    const register = vi.fn(async (_def: unknown) => {
      calls += 1;
      if (calls === 1) throw new Error("initial boom");
      return unregisters[calls - 2]!;
    });
    ctx.provide("agentPresets", { register, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    const attach = vi.fn();
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      attach,
    });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    await vi.waitFor(async () =>
      expect(await tool.health?.()).toEqual({
        status: "failed",
        error: "initial boom",
      }),
    );
    expect(attach).not.toHaveBeenCalled();

    threshold = 0.52;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect(await tool.health?.()).toEqual({ status: "active" }));
    expect(attach).toHaveBeenCalledTimes(1);

    threshold = 0.6;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(3));
    expect(attach).toHaveBeenCalledTimes(1);
    await stop();
    expect(unregisters[1]).toHaveBeenCalledOnce();
  });

  it("attach 首次抛错后在下一次阈值注册时重试，最终只成功挂载一次", async () => {
    const ctx = new Context();
    const unregisters = [vi.fn(async () => {}), vi.fn(async () => {})];
    let calls = 0;
    const register = vi.fn(async (_def: unknown) => {
      calls += 1;
      return unregisters[calls - 1]!;
    });
    ctx.provide("agentPresets", { register, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] });
    let threshold = 0.4;
    const listeners = new Set<() => void>();
    let attempts = 0;
    let mounts = 0;
    const attach = vi.fn(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("attach boom");
      mounts += 1;
    });
    const tool = createNanoFlowTool({
      entryUrl: "file:///tmp/index.mjs",
      subagentThresholdRatio: () => threshold,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      attach,
    });
    const stop = tool.apply(ctx);
    await vi.waitFor(() => expect(register).toHaveBeenCalledOnce());
    await vi.waitFor(async () =>
      expect(await tool.health?.()).toEqual({
        status: "failed",
        error: "attach boom",
      }),
    );
    expect(attach).toHaveBeenCalledTimes(1);
    expect(mounts).toBe(0);

    threshold = 0.52;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(register).toHaveBeenCalledTimes(2));
    await vi.waitFor(async () => expect(await tool.health?.()).toEqual({ status: "active" }));
    expect(attach).toHaveBeenCalledTimes(2);
    expect(mounts).toBe(1);
    await stop();
    expect(unregisters[1]).toHaveBeenCalledOnce();
  });
});

describe("host/routes", () => {
  type Handler = (r: Request) => Promise<Response>;

  const setupRoutes = (
    overrides: {
      setEnabled?: (id: string, on: boolean) => Promise<readonly C.ToolkitToolInfo[]>;
      updateNanoFlow?: (patch: unknown) => Promise<C.NanoFlowSettings>;
      getSchedulingMode?: (sid: string) => boolean;
      updateSchedulingMode?: (sid: string, on: boolean) => Promise<boolean>;
      notesOf?: (sid: string) => Promise<NotesResult | null> | NotesResult | null;
    } = {},
  ) => {
    const table = new Map<string, { methods: readonly string[]; fetch: Handler }>();
    const unregs: ReturnType<typeof vi.fn>[] = [];
    const connection: ToolkitRouteRegistry = {
      fetch: {
        register: (spec) => {
          table.set(spec.path, { methods: spec.methods, fetch: spec.fetch });
          const stop = vi.fn();
          unregs.push(stop);
          return stop;
        },
      },
    };
    const tools: C.ToolkitToolInfo[] = [
      { id: "nested-skill", title: "Nested", description: "d", enabled: false, status: "disabled" },
    ];
    const warnings: string[] = [];
    const controller = {
      list: async () => tools,
      initialize: async () => tools,
      setEnabled:
        overrides.setEnabled ??
        (async (id, on) => tools.map((t) => (t.id === id ? { ...t, enabled: on } : t))),
      dispose: async () => {},
    };
    const stop = registerToolkitRoutes({
      controller,
      connection,
      nanoFlow: {
        get: () => C.DEFAULT_NANO_FLOW_SETTINGS,
        update: overrides.updateNanoFlow ?? (async () => C.DEFAULT_NANO_FLOW_SETTINGS),
      },
      scheduling: {
        get: overrides.getSchedulingMode ?? (() => false),
        update: overrides.updateSchedulingMode ?? (async (_sid, on) => on),
      },
      notes: {
        of: overrides.notesOf ?? (() => null),
      },
      logger: { warn: (m) => warnings.push(m) },
    });
    const call = (path: string, init?: RequestInit) => {
      const url = new URL(path, "http://localhost");
      const entry = table.get(url.pathname);
      if (!entry) throw new Error("route not registered: " + url.pathname);
      return entry.fetch(new Request(url, init));
    };
    return { call, table, unregs, stop, warnings };
  };

  it("覆盖 state GET/POST 的 200 / 400 / unknown-tool / 500 路径", async () => {
    const setEnabled = vi.fn(async (id: string, enabled: boolean) => {
      if (id === "missing") throw new UnknownToolError(id);
      if (id === "boom") throw new Error("io failed");
      return [{ id, title: "Nested", description: "d", enabled, status: "active" as const }];
    });
    const { call, warnings, stop, unregs } = setupRoutes({ setEnabled });

    // GET /api/toolkit/state
    const resGet = await call(C.TOOLKIT_STATE_PATH);
    expect(resGet.status).toBe(200);
    expect(resGet.headers.get("cache-control")).toBe("no-store");
    expect(resGet.headers.get("content-type")).toContain("application/json");
    expect(await resGet.json()).toEqual({
      tools: [
        {
          id: "nested-skill",
          title: "Nested",
          description: "d",
          enabled: false,
          status: "disabled",
        },
      ],
    });

    // POST 正常
    const resOk = await call(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: "nested-skill", enabled: true }),
    });
    expect(resOk.status).toBe(200);
    expect(await resOk.json()).toEqual({
      tools: [
        { id: "nested-skill", title: "Nested", description: "d", enabled: true, status: "active" },
      ],
    });

    // POST 非法 JSON / 空体 -> 400
    for (const body of ["", "   ", "{bad"]) {
      const res = await call(C.TOOLKIT_STATE_PATH, { method: "POST", body });
      expect(res.status).toBe(400);
      expect(((await res.json()) as C.ToolkitErrorBody).error).toBe("invalid-body");
    }

    // POST 结构不合法 -> 400
    for (const payload of [
      null,
      [],
      { id: "", enabled: true },
      { id: "a", enabled: "yes" },
      { enabled: true },
    ]) {
      const res = await call(C.TOOLKIT_STATE_PATH, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as C.ToolkitErrorBody).error).toBe("invalid-body");
    }

    // POST 未知工具 -> 400 unknown-tool
    const resUnknown = await call(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: "missing", enabled: true }),
    });
    expect(resUnknown.status).toBe(400);
    expect(((await resUnknown.json()) as C.ToolkitErrorBody).error).toBe("unknown-tool");

    // POST 内部异常 -> 500 + 告警
    const res500 = await call(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: "boom", enabled: true }),
    });
    expect(res500.status).toBe(500);
    expect(((await res500.json()) as C.ToolkitErrorBody).error).toBe("internal");
    expect(warnings.at(-1)).toContain("io failed");

    stop();
    expect(unregs).toHaveLength(4);
    for (const u of unregs) expect(u).toHaveBeenCalledTimes(1);
  });

  it("覆盖 nano-flow GET/POST 的 200 / 400 / invalid-settings / 500 路径", async () => {
    const updateNanoFlow = vi.fn(async (patch: unknown) => {
      if (isRecord(patch) && patch["specMaxBytes"] === 99)
        throw new InvalidNanoFlowSettingsError("specMaxBytes 必须是正整数");
      if (isRecord(patch) && patch["boom"]) throw new Error("write fail");
      return { ...C.DEFAULT_NANO_FLOW_SETTINGS, specMaxBytes: 1024 };
    });
    const { call, warnings } = setupRoutes({ updateNanoFlow });

    // GET
    const resGet = await call(C.TOOLKIT_NANO_FLOW_PATH);
    expect(resGet.status).toBe(200);
    expect(await resGet.json()).toEqual({ settings: C.DEFAULT_NANO_FLOW_SETTINGS });

    // POST 正常
    const resOk = await call(C.TOOLKIT_NANO_FLOW_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { specMaxBytes: 1024 } }),
    });
    expect(resOk.status).toBe(200);
    expect(((await resOk.json()) as C.NanoFlowSettingsResponse).settings.specMaxBytes).toBe(1024);

    // POST 非法 JSON / 缺 patch -> 400
    expect(
      (await call(C.TOOLKIT_NANO_FLOW_PATH, { method: "POST", body: "not-json" })).status,
    ).toBe(400);
    expect((await call(C.TOOLKIT_NANO_FLOW_PATH, { method: "POST", body: "{}" })).status).toBe(400);
    expect((await call(C.TOOLKIT_NANO_FLOW_PATH, { method: "POST", body: "[]" })).status).toBe(400);

    // POST InvalidNanoFlowSettingsError -> 400 invalid-settings
    const resBad = await call(C.TOOLKIT_NANO_FLOW_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { specMaxBytes: 99 } }),
    });
    expect(resBad.status).toBe(400);
    expect(((await resBad.json()) as C.ToolkitErrorBody).error).toBe("invalid-settings");

    // POST 500
    const res500 = await call(C.TOOLKIT_NANO_FLOW_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { boom: true } }),
    });
    expect(res500.status).toBe(500);
    expect(warnings.at(-1)).toContain("write fail");
  });

  it("覆盖会话调度模式 GET/POST：A/B 隔离、缺 ID 与非法值 400、写失败 500", async () => {
    const modes = new Map<string, boolean>([["a", true]]);
    const updateMode = vi.fn(async (sid: string, on: boolean) => {
      if (sid === "boom") throw new Error("write scheduling failed");
      if (on) modes.set(sid, true);
      else modes.delete(sid);
      return on;
    });
    const { call, warnings, stop } = setupRoutes({
      getSchedulingMode: (sid) => modes.get(sid) === true,
      updateSchedulingMode: updateMode,
    });
    const sidPath = (sid: string): string =>
      C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH + "?sessionId=" + encodeURIComponent(sid);

    const getA = await call(sidPath("a"));
    expect(getA.status).toBe(200);
    expect(getA.headers.get("cache-control")).toBe("no-store");
    expect(await getA.json()).toEqual({ schedulingMode: true });
    expect(await (await call(sidPath("b"))).json()).toEqual({ schedulingMode: false });

    const setB = await call(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, {
      method: "POST",
      body: JSON.stringify({ sessionId: "b", schedulingMode: true }),
    });
    expect(setB.status).toBe(200);
    expect(await setB.json()).toEqual({ schedulingMode: true });
    expect(await (await call(sidPath("a"))).json()).toEqual({ schedulingMode: true });
    expect(await (await call(sidPath("b"))).json()).toEqual({ schedulingMode: true });

    const clearA = await call(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, {
      method: "POST",
      body: JSON.stringify({ sessionId: "a", schedulingMode: false }),
    });
    expect(clearA.status).toBe(200);
    expect(await clearA.json()).toEqual({ schedulingMode: false });
    expect(await (await call(sidPath("a"))).json()).toEqual({ schedulingMode: false });
    expect(await (await call(sidPath("b"))).json()).toEqual({ schedulingMode: true });

    const missingGet = await call(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH);
    expect(missingGet.status).toBe(400);
    expect(((await missingGet.json()) as C.ToolkitErrorBody).error).toBe("invalid-body");
    for (const body of ["not-json", "", "null", "[]", "{}"]) {
      const res = await call(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, { method: "POST", body });
      expect(res.status).toBe(400);
      expect(((await res.json()) as C.ToolkitErrorBody).error).toBe("invalid-body");
    }
    for (const payload of [
      { sessionId: "", schedulingMode: true },
      { sessionId: "a" },
      { sessionId: "a", schedulingMode: "true" },
      { schedulingMode: true },
    ]) {
      const res = await call(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }
    expect(updateMode).toHaveBeenCalledTimes(2);

    const failed = await call(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, {
      method: "POST",
      body: JSON.stringify({ sessionId: "boom", schedulingMode: true }),
    });
    expect(failed.status).toBe(500);
    expect(((await failed.json()) as C.ToolkitErrorBody).error).toBe("internal");
    expect(warnings.at(-1)).toContain("write scheduling failed");
    stop();
  });

  it("覆盖 notes GET：缺 sessionId 400、无绑定 null、正常 ETag、If-None-Match 命中 304 与 500", async () => {
    const snap: C.NotesSnapshot = {
      planName: "2026-12-10-测试",
      planPath: ".agents/plans/active/2026-12-10-测试",
      notes: [{ name: "001-任务", status: "in_progress", description: "desc" }],
    };
    const etag = 'W/"abc123"';
    const { call, warnings } = setupRoutes({
      notesOf: async (sid) => {
        if (sid === "none") return null;
        if (sid === "boom") throw new Error("read notes failed");
        return { snapshot: snap, etag };
      },
    });

    // 缺 sessionId -> 400
    const resMissing = await call(C.TOOLKIT_NANO_FLOW_NOTES_PATH);
    expect(resMissing.status).toBe(400);

    // 无绑定 -> 200 snapshot: null，带 no-cache 且无 etag
    const resNull = await call(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=none");
    expect(resNull.status).toBe(200);
    expect(resNull.headers.get("cache-control")).toBe("no-cache");
    expect(resNull.headers.get("etag")).toBeNull();
    expect(await resNull.json()).toEqual({ snapshot: null });

    // 首次请求 -> 200 带 ETag 与 no-cache
    const resOk = await call(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s1");
    expect(resOk.status).toBe(200);
    expect(resOk.headers.get("etag")).toBe(etag);
    expect(resOk.headers.get("cache-control")).toBe("no-cache");
    expect(await resOk.json()).toEqual({ snapshot: snap });

    // If-None-Match 命中：完全匹配、去弱校验前缀、多值列表、通配符 *
    for (const hdr of [etag, '"abc123"', '"other", w/"abc123"', "*"]) {
      const res304 = await call(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s1", {
        headers: { "if-none-match": hdr },
      });
      expect(res304.status).toBe(304);
      expect(res304.headers.get("etag")).toBe(etag);
      expect(res304.headers.get("cache-control")).toBe("no-cache");
      expect(await res304.text()).toBe("");
    }

    // If-None-Match 空白或不匹配 -> 200
    for (const hdr of ["   ", '"different"']) {
      const res200 = await call(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s1", {
        headers: { "if-none-match": hdr },
      });
      expect(res200.status).toBe(200);
    }

    // notes.of 抛错 -> 500 + 告警
    const res500 = await call(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=boom");
    expect(res500.status).toBe(500);
    expect(warnings.at(-1)).toContain("read notes failed");
  });
});
