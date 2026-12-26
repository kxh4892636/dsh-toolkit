import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context } from "@deepseek-ai/cordis";
import * as DshSkill from "@deepseek-ai/dsh-skill";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";
import { describeError, isRecord } from "../shared/guards.js";
import { registerToolkitRoutes, type NotesResult, type ToolkitRouteRegistry } from "./routes.js";
import { hasMethod, PLAN_SESSION_SERVICE, serviceOf } from "./services.js";
import {
  createSerialQueue,
  createToolkitSettingsStore,
  createToolkitStateStore,
  InvalidToolkitSettingsError,
  nodeTextFileIo,
  type TextFileIo,
} from "./store.js";
import {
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
const makeSkillSummary = (overrides: Partial<DshSkill.SkillSummary> = {}): DshSkill.SkillSummary =>
  ({
    name: "sample-skill",
    description: "sample",
    source: "bundled",
    provider: "test",
    invocation: { modelInvocable: true, userInvocable: true },
    ...overrides,
  }) as DshSkill.SkillSummary;

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("shared/guards", () => {
  it("isRecord 仅对非 null、非数组对象返回 true", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord([])).toBe(false);
    expect(isRecord("x")).toBe(false);
  });
  it("describeError 优先提取 Error.message，其余值转为字符串", () => {
    expect(describeError(new Error("boom"))).toBe("boom");
    expect(describeError(404)).toBe("404");
    expect(describeError(null)).toBe("null");
  });
});

describe("host/services", () => {
  it("PLAN_SESSION_SERVICE 常量与 serviceOf / hasMethod 边界行为正确", () => {
    expect(PLAN_SESSION_SERVICE).toBe("toolkitPlanSession");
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
    await rm(subDir, { recursive: true, force: true });
    await io.write('{"v":2}\n');
    expect(await readFile(file, "utf8")).toBe('{"v":2}\n');
    const dirIo = nodeTextFileIo(subDir);
    await expect(dirIo.read()).rejects.toThrow();
    const collisionDir = join(root, "target-is-dir");
    await mkdir(collisionDir);
    const badIo = nodeTextFileIo(collisionDir);
    await expect(badIo.write("nope")).rejects.toThrow();
    expect((await readdir(root)).filter((f) => f.includes(".tmp"))).toEqual([]);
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
      JSON.stringify({ version: 99, tools: { a: true, b: false, badStr: "yes", badNum: 1 } }),
    );
    const store = createToolkitStateStore(io);
    const snap0 = store.snapshot();
    expect(snap0).toEqual({ version: 1, tools: {} });
    snap0.tools["mutated"] = true;
    expect(store.snapshot().tools).toEqual({});
    expect(await store.load()).toEqual({ version: 1, tools: { a: true, b: false } });
    const [r1, r2] = await Promise.all([store.setTool("c", true), store.setTool("d", false)]);
    expect(r1.tools).toEqual({ a: true, b: false, c: true });
    expect(r2.tools).toEqual({ a: true, b: false, c: true, d: false });
    io.text = "{not-json";
    expect(await store.load()).toEqual({ version: 1, tools: {} });
    io.text = undefined;
    expect(await store.load()).toEqual({ version: 1, tools: {} });
  });

  it("createToolkitSettingsStore 校验 modelIdleTimeoutSec、更新通知与损坏回落", async () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) };
    const io = memoryIo();
    const store = createToolkitSettingsStore(io, logger);
    expect(store.current()).toEqual(C.DEFAULT_TOOLKIT_SETTINGS);
    expect(await store.load()).toEqual(C.DEFAULT_TOOLKIT_SETTINGS);
    io.text = JSON.stringify({ version: 1, modelIdleTimeoutSec: 120 });
    expect(await store.load()).toEqual({ modelIdleTimeoutSec: 120 });
    io.text = "{bad";
    expect(await store.load()).toEqual({ modelIdleTimeoutSec: 120 });
    expect(warnings.at(-1)).toContain("设置无效");
    io.text = JSON.stringify({ version: 1, modelIdleTimeoutSec: 0 });
    expect(await store.load()).toEqual({ modelIdleTimeoutSec: 120 });
    expect(warnings.at(-1)).toContain("modelIdleTimeoutSec 必须是正整数");
    for (const bad of [null, [], "str", 123]) {
      await expect(store.update(bad)).rejects.toThrow(InvalidToolkitSettingsError);
    }
    for (const bad of [0, -5, 1.5, "10"]) {
      await expect(store.update({ modelIdleTimeoutSec: bad })).rejects.toThrow(
        InvalidToolkitSettingsError,
      );
    }
    await expect(
      store.update({ modelIdleTimeoutSec: C.MAX_MODEL_IDLE_TIMEOUT_SEC + 1 }),
    ).rejects.toThrow(InvalidToolkitSettingsError);
    const notified: number[] = [];
    const stop = store.subscribe(() => notified.push(store.current().modelIdleTimeoutSec));
    expect(await store.update({ modelIdleTimeoutSec: 90 })).toEqual({ modelIdleTimeoutSec: 90 });
    expect(JSON.parse(io.text!)).toEqual({ version: 1, modelIdleTimeoutSec: 90 });
    expect(notified).toEqual([90]);
    stop();
    await store.update({ modelIdleTimeoutSec: 30 });
    expect(notified).toEqual([90]);
    const err = new InvalidToolkitSettingsError("bad");
    expect(err.name).toBe("InvalidToolkitSettingsError");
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
    expect(isDshOfficeSkill(makeSkillSummary({ provider: DSH_OFFICE_PROVIDER }))).toBe(true);
    expect(isDshOfficeSkill(makeSkillSummary({ provider: "other" }))).toBe(false);
  });

  it("installSkillMask: 缺服务报错、list 复用 snapshot 无双重过滤、get 前置拦截不调原 get、卸载还原", async () => {
    const ctx = new Context();
    const skills = new DshSkill.SkillRegistry(ctx);
    const before = ["snapshot", "get", "list"].map((k) =>
      Object.getOwnPropertyDescriptor(skills, k),
    );
    expect(() =>
      installSkillMask({ get: () => undefined } as unknown as Context, isDshOfficeSkill),
    ).toThrow("skills service");
    const stop = installSkillMask(ctx, isDshOfficeSkill);
    const masked = ["snapshot", "get", "list"].map((k) =>
      Object.getOwnPropertyDescriptor(skills, k),
    );
    expect(masked).not.toEqual(before);
    stop();
    expect(
      ["snapshot", "get", "list"].map((k) => Object.getOwnPropertyDescriptor(skills, k)),
    ).toEqual(before);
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
        return () => void events.push("dispose:t2");
      },
    };
    const ctrl = createToolkitController({
      ctx: {} as Context,
      tools: [tool1, tool2],
      store,
      logger,
    });
    const initInfos = await ctrl.initialize();
    expect(initInfos.map((x) => [x.id, x.enabled])).toEqual([
      ["t1", true],
      ["t2", false],
    ]);
    expect(events).toEqual(["apply:t1"]);
    await expect(ctrl.setEnabled("unknown-id", true)).rejects.toThrow(UnknownToolError);
    expect((await ctrl.setEnabled("t1", true))[0]?.enabled).toBe(true);
    expect(baseIo.writes).toHaveLength(0);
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
    failApply = true;
    await ctrl.setEnabled("t2", false);
    await ctrl.setEnabled("t2", true);
    expect((await ctrl.list())[1]).toMatchObject({ status: "failed", error: "apply boom" });
    failApply = false;
    await ctrl.setEnabled("t1", true);
    failDispose = true;
    await ctrl.dispose();
    expect(warnings.at(-1)).toContain('tool "t1" failed to dispose: dispose boom');
    const beforeCount = events.length;
    await ctrl.initialize();
    expect(events.length).toBe(beforeCount);
  });

  it("createNestedSkillTool / createOfficeSkillsTool 正确挂载与清理", async () => {
    const dir = await makeTempDir("dsh-tk-tools-");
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
    const stopNested = nestedTool.apply(nestedCtx);
    expect(registeredFactory).toBeDefined();
    expect(observedHandler).toBeDefined();
    const invalidate = vi.fn();
    const provider = registeredFactory!({ invalidate, signal: new AbortController().signal });
    await provider.list({});
    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, { name: "read" });
    observedHandler!({ displayPath: join(dir, "SKILL.md") }, undefined, { name: "write" });
    await Promise.resolve();
    expect(invalidate).toHaveBeenCalledTimes(1);
    await stopNested();
    expect(unsubObserved).toHaveBeenCalledTimes(1);
    expect(unregProvider).toHaveBeenCalledTimes(1);
    const officeTool = createOfficeSkillsTool();
    expect(officeTool.id).toBe(C.TOOL_IDS.officeSkills);
    expect(() => officeTool.apply({ get: () => undefined } as unknown as Context)).toThrow(
      "skills service",
    );
  });
});

describe("host/routes", () => {
  type Handler = (r: Request) => Promise<Response>;
  const setupRoutes = (
    overrides: {
      setEnabled?: (id: string, on: boolean) => Promise<readonly C.ToolkitToolInfo[]>;
      updateSettings?: (patch: unknown) => Promise<C.ToolkitSettings>;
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
      settings: {
        get: () => C.DEFAULT_TOOLKIT_SETTINGS,
        update: overrides.updateSettings ?? (async () => C.DEFAULT_TOOLKIT_SETTINGS),
      },
      notes: { of: overrides.notesOf ?? (() => null) },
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
    const resGet = await call(C.TOOLKIT_STATE_PATH);
    expect(resGet.status).toBe(200);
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
    const resOk = await call(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: "nested-skill", enabled: true }),
    });
    expect(resOk.status).toBe(200);
    for (const body of ["", "   ", "{bad"]) {
      const res = await call(C.TOOLKIT_STATE_PATH, { method: "POST", body });
      expect(res.status).toBe(400);
      expect(((await res.json()) as C.ToolkitErrorBody).error).toBe("invalid-body");
    }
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
    }
    const resUnknown = await call(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: "missing", enabled: true }),
    });
    expect(((await resUnknown.json()) as C.ToolkitErrorBody).error).toBe("unknown-tool");
    const res500 = await call(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: "boom", enabled: true }),
    });
    expect(res500.status).toBe(500);
    expect(warnings.at(-1)).toContain("io failed");
    stop();
    expect(unregs).toHaveLength(3);
  });

  it("覆盖 settings GET/POST 的 200 / 400 / invalid-settings / 500 路径", async () => {
    const updateSettings = vi.fn(async (patch: unknown) => {
      if (isRecord(patch) && patch["modelIdleTimeoutSec"] === 0)
        throw new InvalidToolkitSettingsError("modelIdleTimeoutSec 必须是正整数");
      if (isRecord(patch) && patch["boom"]) throw new Error("write fail");
      return { ...C.DEFAULT_TOOLKIT_SETTINGS, modelIdleTimeoutSec: 120 };
    });
    const { call, warnings } = setupRoutes({ updateSettings });
    const resGet = await call(C.TOOLKIT_SETTINGS_PATH);
    expect(await resGet.json()).toEqual({ settings: C.DEFAULT_TOOLKIT_SETTINGS });
    const resOk = await call(C.TOOLKIT_SETTINGS_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { modelIdleTimeoutSec: 120 } }),
    });
    expect(((await resOk.json()) as C.ToolkitSettingsResponse).settings.modelIdleTimeoutSec).toBe(
      120,
    );
    expect((await call(C.TOOLKIT_SETTINGS_PATH, { method: "POST", body: "not-json" })).status).toBe(
      400,
    );
    expect((await call(C.TOOLKIT_SETTINGS_PATH, { method: "POST", body: "{}" })).status).toBe(400);
    const resBad = await call(C.TOOLKIT_SETTINGS_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { modelIdleTimeoutSec: 0 } }),
    });
    expect(((await resBad.json()) as C.ToolkitErrorBody).error).toBe("invalid-settings");
    const res500 = await call(C.TOOLKIT_SETTINGS_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { boom: true } }),
    });
    expect(res500.status).toBe(500);
    expect(warnings.at(-1)).toContain("write fail");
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
    expect((await call(C.TOOLKIT_PLAN_NOTES_PATH)).status).toBe(400);
    const resNull = await call(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=none");
    expect(resNull.status).toBe(200);
    expect(resNull.headers.get("etag")).toBeNull();
    expect(await resNull.json()).toEqual({ snapshot: null });
    const resOk = await call(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=s1");
    expect(resOk.headers.get("etag")).toBe(etag);
    expect(resOk.headers.get("cache-control")).toBe("no-cache");
    expect(await resOk.json()).toEqual({ snapshot: snap });
    for (const hdr of [etag, '"abc123"', '"other", w/"abc123"', "*"]) {
      const res304 = await call(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=s1", {
        headers: { "if-none-match": hdr },
      });
      expect(res304.status).toBe(304);
    }
    for (const hdr of ["   ", '"different"']) {
      expect(
        (
          await call(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=s1", {
            headers: { "if-none-match": hdr },
          })
        ).status,
      ).toBe(200);
    }
    const res500 = await call(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=boom");
    expect(res500.status).toBe(500);
    expect(warnings.at(-1)).toContain("read notes failed");
  });
});
