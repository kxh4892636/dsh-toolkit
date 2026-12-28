import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "./contract.js";
import type { ToolkitRouteRegistry } from "./host/routes.js";
import { NANO_FLOW_SERVICE, type ToolkitNanoFlowFacade } from "./host/services.js";
import { apply, Config, inject, name, TOOL_IDS } from "./index.js";
import { readBindings } from "./nano-flow/planning/state.js";
import { USER_CONTEXT_NAME } from "./nano-flow/plugin.js";
import { readPlanId } from "./nano-flow/workspace.js";
import { ORCHESTRATION_CONTEXT_NAME } from "./nano-flow/scheduling-prompt.js";
import { DEFAULT_EXCLUDED_DIRS } from "./nested-skill/provider.js";

const tempDirs: string[] = [];
const savedDshHome = process.env["DSH_HOME"];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const makePlan = async (ws: string, name: string, title = name): Promise<string> => {
  const dir = join(ws, ".agents", "plans", "active", name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(ws, ".agents", "nano-flow.json"), "{}");
  await writeFile(join(dir, "spec.md"), `---\nid: ${randomUUID()}\nname: ${title}\n---\n`);
  return dir;
};

type RouteHandler = (req: Request) => Promise<Response>;

interface HarnessOptions {
  services?: Record<string, unknown>;
  provideImpl?: (key: string, value: unknown) => unknown;
  omitProvide?: boolean;
}

const createMockContext = (opts: HarnessOptions = {}) => {
  const services: Record<string, unknown> = { ...opts.services };
  const warnings: string[] = [];
  const effects: Array<{ label: string; dispose: () => void }> = [];
  const injectedDeps: string[][] = [];
  const eventListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const provided = new Map<string, unknown>();

  const routes = new Map<string, RouteHandler>();
  const routeUnregs: ReturnType<typeof vi.fn>[] = [];
  const defaultConnection: ToolkitRouteRegistry = {
    fetch: {
      register: (spec) => {
        routes.set(spec.path, spec.fetch);
        const stop = vi.fn();
        routeUnregs.push(stop);
        return stop;
      },
    },
  };
  if (!("connection" in services)) services["connection"] = defaultConnection;

  const registerPreset = vi.fn(async () => vi.fn());
  const ctxObj: Record<string, unknown> = {
    logger: { warn: (m: string) => warnings.push(m) },
    get: (k: string) => services[k],
    agentPresets: {
      register: registerPreset,
      list: async () => [{ id: C.NANO_FLOW_PRESET_ID }],
    },
    effect: (fn: () => (() => void) | void, label = "") => {
      const dispose = fn();
      effects.push({ label, dispose: typeof dispose === "function" ? dispose : () => {} });
    },
    inject: (deps: string[], cb: (c: Context) => void) => {
      injectedDeps.push([...deps]);
      cb(ctxObj as unknown as Context);
      return { dispose: async () => {} };
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = eventListeners.get(event) ?? [];
      list.push(listener);
      eventListeners.set(event, list);
      return () => {
        const cur = eventListeners.get(event);
        if (cur) {
          const idx = cur.indexOf(listener);
          if (idx >= 0) cur.splice(idx, 1);
        }
      };
    },
    skills: {
      registerProvider: vi.fn(() => vi.fn()),
    },
  };

  if (!opts.omitProvide) {
    ctxObj["provide"] =
      opts.provideImpl ??
      ((k: string, v: unknown) => {
        provided.set(k, v);
        return () => provided.delete(k);
      });
  }

  const callRoute = (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost");
    const handler = routes.get(url.pathname);
    if (!handler) throw new Error("missing route: " + url.pathname);
    return handler(new Request(url, init));
  };

  const disposeAll = () => {
    for (const e of [...effects].reverse()) e.dispose();
  };

  return {
    ctx: ctxObj as unknown as Context,
    registerPreset,
    services,
    warnings,
    effects,
    injectedDeps,
    eventListeners,
    provided,
    routes,
    routeUnregs,
    callRoute,
    disposeAll,
  };
};

afterEach(async () => {
  if (savedDshHome === undefined) delete process.env["DSH_HOME"];
  else process.env["DSH_HOME"] = savedDshHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("src/index", () => {
  it("导出正确的插件元数据与 Config schema 默认值", () => {
    expect(name).toBe("toolkit");
    expect(inject).toEqual(["skills"]);
    expect(TOOL_IDS).toEqual(C.TOOL_IDS);

    const parsed = Config({});
    expect(parsed.watch).toBe(true);
    expect(parsed.watchUsePolling).toBe(false);
    expect(parsed.watchPollIntervalMs).toBe(100);
    expect(parsed.watchStabilityThresholdMs).toBe(200);
    expect(parsed.includeUserRoots).toBe(true);
    expect(parsed.excludedDirs).toEqual(DEFAULT_EXCLUDED_DIRS);
    expect(parsed.extraRoots).toEqual([]);

    const custom = Config({
      watch: false,
      nanoFlowOnly: true,
      workspace: "/tmp/ws",
      extraRoots: ["/tmp/extra"],
    });
    expect(custom.watch).toBe(false);
    expect(custom.nanoFlowOnly).toBe(true);
    expect(custom.workspace).toBe("/tmp/ws");
    expect(custom.extraRoots).toEqual(["/tmp/extra"]);

    expect(() => Config({ watch: "nope" as unknown as boolean })).toThrow();
  });

  it("nanoFlowOnly=true 仅分流到预设半，不挂载宿主服务与路由", () => {
    const h = createMockContext();
    Object.assign(h.ctx, {
      systemPrompt: { section: vi.fn(), context: vi.fn() },
      tools: { register: vi.fn() },
    });
    apply(h.ctx, { nanoFlowOnly: true });

    expect(h.injectedDeps).toEqual([["tools", "systemPrompt", "workingDirectory", "agents"]]);
    expect(h.provided.size).toBe(0);
    expect(h.routes.size).toBe(0);
  });

  it("根插件完整挂载：服务提供、路由、原生压缩、plan-log、工具启动与清理卸载", async () => {
    const root = await makeTempDir("dsh-tk-idx-");
    const stateFile = join(root, "state.json");
    const nanoFlowFile = join(root, "nano-flow.json");
    const bindingsFile = join(root, "bindings.json");
    await writeFile(
      stateFile,
      JSON.stringify({ version: 1, tools: { [TOOL_IDS.officeSkills]: true } }),
      "utf8",
    );
    await writeFile(
      nanoFlowFile,
      JSON.stringify({
        version: 1,
        specMaxBytes: 16384,
        subagentThresholdRatio: 0.57,
      }),
      "utf8",
    );

    const officeSkill = {
      name: "office",
      provider: "dsh-office",
      source: "bundled",
      description: "d",
      invocation: { modelInvocable: true, userInvocable: true },
    };
    const origGet = vi.fn(async () => ({ ...officeSkill, content: "x" }));
    const skillsSvc = {
      list: vi.fn(async () => [officeSkill]),
      snapshot: vi.fn(async () => ({ skills: [officeSkill] })),
      get: origGet,
    };
    const origPrompt = vi.fn(async (_req: Record<string, unknown>, _signal?: AbortSignal) => ({
      accepted: true,
    }));
    const sessionController = { prompt: origPrompt };
    const projectionUnwatch = vi.fn();
    const sessionProjections = {
      getProjections: vi.fn(() => ({ values: {} })),
      onChanged: vi.fn(() => projectionUnwatch),
    };
    const sessions = {
      get: vi.fn((id: string) => (id === "live-1" ? { id, header: { cwd: root } } : undefined)),
    };
    const sessionPersistence = {
      list: vi.fn(async () => [{ header: { id: "persisted-1" } }]),
      open: vi.fn(async () => ({
        read: async () => ({ events: [] }),
        close: async () => {},
      })),
    };
    const provideDisposer = vi.fn();

    const h = createMockContext({
      services: {
        skills: skillsSvc,
        sessionController,
        sessionProjections,
        sessions,
        sessionPersistence,
      },
      provideImpl: (k, v) => {
        h.provided.set(k, v);
        return provideDisposer;
      },
    });

    apply(h.ctx, {
      stateFile,
      nanoFlowFile,
      schedulingFile: join(root, "nano-flow-scheduling.json"),
      bindingsFile,
      watch: false,
      includeUserRoots: false,
    });

    // 等待异步启动加载 nano-flow 设置并初始化 controller（启用 office-skills）
    await vi.waitFor(() => {
      expect(skillsSvc.get).not.toBe(origGet);
    });

    // facade 已注册且反映加载后的设置
    const facade = h.provided.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade;
    expect(facade).toBeDefined();
    expect(facade.settings().specMaxBytes).toBe(16384);

    // 通过 POST /api/toolkit/nano-flow 更新后 facade.settings() 同步反映
    const postRes = await h.callRoute(C.TOOLKIT_NANO_FLOW_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { specMaxBytes: 32768 } }),
    });
    expect(postRes.status).toBe(200);
    expect(facade.settings().specMaxBytes).toBe(32768);

    expect(h.eventListeners.get("system-prompt/assemble")).toHaveLength(1);

    expect(sessionController.prompt).toBe(origPrompt);
    await h.callRoute(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: TOOL_IDS.nanoFlow, enabled: true }),
    });
    await vi.waitFor(() => expect(h.registerPreset).toHaveBeenCalledOnce());
    expect(h.registerPreset).toHaveBeenCalledWith(
      expect.objectContaining({
        plugins: expect.arrayContaining([
          expect.objectContaining({
            id: "compaction",
            config: [
              expect.objectContaining({
                id: "compaction-basic",
                name: "@deepseek-ai/dsh-compaction-basic",
                config: { thresholdRatio: 0.57 },
              }),
              expect.objectContaining({ id: "command-compact" }),
            ],
          }),
        ]),
      }),
    );

    // 面板保存压缩阈值后注销旧预设并按新阈值重新注册
    const thresholdRes = await h.callRoute(C.TOOLKIT_NANO_FLOW_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { subagentThresholdRatio: 0.52 } }),
    });
    expect(thresholdRes.status).toBe(200);
    expect(facade.settings().subagentThresholdRatio).toBe(0.52);
    await vi.waitFor(() => expect(h.registerPreset).toHaveBeenCalledTimes(2));
    const firstUnregister = await h.registerPreset.mock.results[0]?.value;
    expect(firstUnregister).toHaveBeenCalledOnce();
    expect(h.registerPreset).toHaveBeenLastCalledWith(
      expect.objectContaining({
        plugins: expect.arrayContaining([
          expect.objectContaining({
            id: "compaction",
            config: [
              expect.objectContaining({
                id: "compaction-basic",
                config: { thresholdRatio: 0.52 },
              }),
              expect.objectContaining({ id: "command-compact" }),
            ],
          }),
        ]),
      }),
    );
    // 不再接管压力事件或包装会话 prompt，原生压缩由预设负责
    expect(sessionController.prompt).toBe(origPrompt);
    expect(sessionProjections.onChanged).not.toHaveBeenCalled();

    // 清理卸载：恢复 skills、释放路由与 service
    h.disposeAll();
    expect(provideDisposer).toHaveBeenCalledTimes(1);
    expect(sessionController.prompt).toBe(origPrompt);
    expect(projectionUnwatch).not.toHaveBeenCalled();
    expect(skillsSvc.get).toBe(origGet);
    for (const u of h.routeUnregs) expect(u).toHaveBeenCalledTimes(1);
  });

  it("旧全局 schedulingMode 不污染会话，调度路由按会话写入并接入宿主装配钩子", async () => {
    const root = await makeTempDir("dsh-tk-scheduling-");
    const nanoFlowFile = join(root, "nano-flow.json");
    const schedulingFile = join(root, "nano-flow-scheduling.json");
    await writeFile(
      nanoFlowFile,
      JSON.stringify({ version: 1, specMaxBytes: 16384, schedulingMode: true }),
      "utf8",
    );
    const h = createMockContext();
    apply(h.ctx, {
      stateFile: join(root, "state.json"),
      nanoFlowFile,
      schedulingFile,
      bindingsFile: join(root, "bindings.json"),
      watch: false,
      includeUserRoots: false,
    });
    const facade = h.provided.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade;
    await vi.waitFor(() => expect(facade.settings().specMaxBytes).toBe(16384));
    expect("schedulingMode" in facade.settings()).toBe(false);

    type Assembly = { contexts: { name: string; text: string; interpolate: boolean }[] };
    const listener = h.eventListeners.get("system-prompt/assemble")?.[0] as (
      assembly: Assembly,
      context: { session?: { id: string } },
      next: () => Promise<Assembly>,
    ) => Promise<Assembly>;
    const assembleFor = async (sessionId?: string): Promise<string[]> => {
      const initial: Assembly = {
        contexts: [{ name: USER_CONTEXT_NAME, text: "input", interpolate: false }],
      };
      const result = await listener(
        initial,
        sessionId === undefined ? {} : { session: { id: sessionId } },
        async () => initial,
      );
      return result.contexts.map((entry) => entry.name);
    };

    for (const sid of ["a", "b", "new"]) {
      expect(await assembleFor(sid)).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    }
    expect(await assembleFor()).toEqual([USER_CONTEXT_NAME]);
    const setMode = (sid: string, schedulingMode: boolean) =>
      h.callRoute(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, {
        method: "POST",
        body: JSON.stringify({ sessionId: sid, schedulingMode }),
      });
    const offA = await setMode("a", false);
    expect(offA.status).toBe(200);
    expect(await offA.json()).toEqual({ schedulingMode: false });
    expect(await assembleFor("a")).toEqual([USER_CONTEXT_NAME]);
    expect(await assembleFor("b")).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(await assembleFor("new")).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(await assembleFor()).toEqual([USER_CONTEXT_NAME]);

    expect((await setMode("b", false)).status).toBe(200);
    expect(await assembleFor("a")).toEqual([USER_CONTEXT_NAME]);
    expect(await assembleFor("b")).toEqual([USER_CONTEXT_NAME]);
    expect((await setMode("a", true)).status).toBe(200);
    expect(await assembleFor("a")).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(await assembleFor("b")).toEqual([USER_CONTEXT_NAME]);
    const getB = await h.callRoute(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH + "?sessionId=b");
    expect(await getB.json()).toEqual({ schedulingMode: false });
    const getA = await h.callRoute(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH + "?sessionId=a");
    expect(await getA.json()).toEqual({ schedulingMode: true });
    const getNew = await h.callRoute(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH + "?sessionId=new");
    expect(await getNew.json()).toEqual({ schedulingMode: true });
    expect(JSON.parse(await readFile(schedulingFile, "utf8"))).toEqual({
      version: 1,
      sessions: { a: true, b: false },
    });
    const missing = await h.callRoute(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH);
    expect(missing.status).toBe(400);
    h.disposeAll();
  });

  it("绑定排队时 Plan 迁移且原目录被复用，仍写入选中的 UUID 与现路径", async () => {
    const ws = await makeTempDir("dsh-tk-rebind-move-");
    const bindingsFile = join(ws, "bindings.json");
    const original = await makePlan(ws, "计划甲");
    const selected = readPlanId(join(original, "spec.md"));
    const archive = join(ws, ".agents", "plans", "reference");
    const list = vi.fn(async () => {
      await mkdir(archive);
      await rename(original, join(archive, "已改名"));
      await makePlan(ws, "计划甲");
      return [];
    });
    const h = createMockContext({ services: { sessionPersistence: { list } } });
    apply(h.ctx, {
      stateFile: join(ws, "state.json"),
      nanoFlowFile: join(ws, "nf.json"),
      schedulingFile: join(ws, "scheduling.json"),
      bindingsFile,
      watch: false,
    });
    const facade = h.provided.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade;
    try {
      await facade.rebindSession("s1", selected, ws);
      expect(list).toHaveBeenCalledOnce();
      expect(readPlanId(join(original, "spec.md"))).not.toBe(selected);
      expect((await readBindings(bindingsFile))["s1"]).toMatchObject({
        planId: selected,
        planPath: ".agents/plans/reference/已改名",
      });
    } finally {
      h.disposeAll();
    }
  });

  it("rebindSession 单事务清理死会话并保留持久化与内存活跃会话，异常时安全保底", async () => {
    const root = await makeTempDir("dsh-tk-rebind-");
    const bindingsFile = join(root, "bindings.json");
    await writeFile(
      bindingsFile,
      JSON.stringify({
        "dead-1": { planPath: "p/dead", cwd: root, boundAt: "2026-01-01T00:00:00Z" },
        "persisted-1": { planPath: "p/persisted", cwd: root, boundAt: "2026-01-01T00:00:00Z" },
        "mem-live": { planPath: "p/mem", cwd: root, boundAt: "2026-01-01T00:00:00Z" },
      }),
      "utf8",
    );

    const liveSet = new Set(["mem-live", "s-new-a", "s-new-b"]);
    const sessions = {
      get: vi.fn((id: string) => (liveSet.has(id) ? { header: { cwd: root } } : undefined)),
    };
    const sessionPersistence = {
      list: vi.fn(async () => [{ header: { id: "persisted-1" } }]),
    };

    const h = createMockContext({
      services: { sessions, sessionPersistence },
    });
    apply(h.ctx, {
      stateFile: join(root, "state.json"),
      nanoFlowFile: join(root, "nf.json"),
      schedulingFile: join(root, "scheduling.json"),
      bindingsFile,
      watch: false,
    });
    const facade = h.provided.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade;

    // 并发两次 rebind 串行落盘，清理 dead-1，保留 persisted-1 与 mem-live
    const planA = readPlanId(join(await makePlan(root, "2026-12-10-A"), "spec.md"));
    const planB = readPlanId(join(await makePlan(root, "2026-12-10-B"), "spec.md"));
    await Promise.all([
      facade.rebindSession("s-new-a", planA, root),
      facade.rebindSession("s-new-b", planB, root),
    ]);

    const afterClean = await readBindings(bindingsFile);
    expect(Object.keys(afterClean).sort()).toEqual([
      "mem-live",
      "persisted-1",
      "s-new-a",
      "s-new-b",
    ]);
    expect(afterClean["s-new-a"]?.planPath).toBe(".agents/plans/active/2026-12-10-A");
    expect(afterClean["s-new-b"]?.planPath).toBe(".agents/plans/active/2026-12-10-B");
    expect(afterClean["s-new-a"]?.planId).toEqual(expect.any(String));
    expect(afterClean["s-new-b"]?.planId).not.toBe(afterClean["s-new-a"]?.planId);

    // 持久化列举返回空列表且内存无存活时返回 undefined，不误删已有绑定
    sessionPersistence.list.mockResolvedValueOnce([]);
    sessions.get.mockReturnValue(undefined);
    await facade.rebindSession("s-keep", planA, root);
    const afterEmpty = await readBindings(bindingsFile);
    expect(afterEmpty["persisted-1"]).toBeDefined();
    expect(afterEmpty["s-keep"]).toBeDefined();

    // 持久化 list 抛错时记告警且不误删已有绑定
    sessionPersistence.list.mockRejectedValueOnce(new Error("db down"));
    await facade.rebindSession("s-err-list", planA, root);
    expect(h.warnings.at(-1)).toContain("listing sessions for binding cleanup failed: db down");
    expect((await readBindings(bindingsFile))["s-keep"]).toBeDefined();

    // sessions.get 抛错时记 checking live sessions 告警且不误删已有绑定
    sessionPersistence.list.mockResolvedValueOnce([{ header: { id: "persisted-1" } }]);
    sessions.get.mockImplementationOnce(() => {
      throw new Error("live err");
    });
    await facade.rebindSession("s-err-live", planA, root);
    expect(h.warnings.at(-1)).toContain(
      "checking live sessions for binding cleanup failed: live err",
    );
    expect((await readBindings(bindingsFile))["s-err-live"]).toBeDefined();

    // 无 sessionPersistence 服务时不误删已有绑定
    delete h.services["sessionPersistence"];
    await facade.rebindSession("s-no-persist", planB, root);
    expect((await readBindings(bindingsFile))["s-no-persist"]).toBeDefined();

    h.disposeAll();
  });

  it("notesOf 异步读取快照：支持 cfg.workspace、session.header.cwd、缺绑定/缺目录与异常告警", async () => {
    const ws = await makeTempDir("dsh-tk-notes-");
    const planDir = await makePlan(ws, "2026-12-10-测试");
    await writeFile(
      join(planDir, "001-任务一.md"),
      "---\nname: 001-任务一\ndescription: 第一个任务\nstatus: in_progress\nnext_step: 写测试\n---\n正文\n",
      "utf8",
    );
    await writeFile(
      join(planDir, "002-已完成.md"),
      "---\nname: 002-已完成\ndescription: 已完成\nstatus: completed\n---\n",
      "utf8",
    );

    const bindingsFile = join(ws, "bindings.json");
    const sessions = {
      get: vi.fn((id: string) =>
        id === "s-cwd" || id === "s-bad" ? { header: { cwd: ws } } : undefined,
      ),
    };

    const h = createMockContext({ services: { sessions } });
    apply(h.ctx, {
      stateFile: join(ws, "state.json"),
      nanoFlowFile: join(ws, "nf.json"),
      schedulingFile: join(ws, "scheduling.json"),
      bindingsFile,
      watch: false,
    });
    const facade = h.provided.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade;
    await facade.rebindSession("s-cwd", readPlanId(join(planDir, "spec.md")), ws);

    // 命中 session.header.cwd + 绑定 -> 返回异步快照与 ETag，且过滤 completed
    const res1 = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd");
    expect(res1.status).toBe(200);
    const etag = res1.headers.get("etag");
    expect(etag).toBeTruthy();
    const body1 = (await res1.json()) as C.NanoFlowNotesResponse;
    expect(body1.snapshot?.planName).toBe("2026-12-10-测试");
    expect(body1.snapshot?.notes).toEqual([
      {
        name: "001-任务一",
        status: "in_progress",
        description: "第一个任务",
        nextStep: "写测试",
      },
    ]);

    // If-None-Match 命中 304
    const res304 = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd", {
      headers: { "if-none-match": etag! },
    });
    expect(res304.status).toBe(304);

    const archive = join(ws, ".agents", "plans", "reference");
    await mkdir(archive);
    await rename(planDir, join(archive, "2026-12-10-迁移后"));
    const moved = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd", {
      headers: { "if-none-match": etag! },
    });
    expect(moved.status).toBe(200);
    expect((await moved.json()).snapshot.planPath).toBe(
      ".agents/plans/reference/2026-12-10-迁移后",
    );

    const otherPlan = await makePlan(ws, "2026-12-11-另一个计划", "换绑后的标题");
    await facade.rebindSession("s-cwd", readPlanId(join(otherPlan, "spec.md")), ws);
    const rebound = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd", {
      headers: { "if-none-match": etag! },
    });
    expect(rebound.status).toBe(200);
    expect((await rebound.json()).snapshot).toMatchObject({ planTitle: "换绑后的标题", notes: [] });

    // 未绑定或无 cwd -> snapshot: null
    const resUnbound = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=no-such");
    expect(await resUnbound.json()).toEqual({ snapshot: null });

    // 绑定记录中的非法路径不能触发面板读取
    const rawBindings = JSON.parse(await readFile(bindingsFile, "utf8")) as Record<string, unknown>;
    rawBindings["s-bad"] = { planPath: 123, cwd: ws, boundAt: "2026-01-01T00:00:00Z" };
    await writeFile(bindingsFile, JSON.stringify(rawBindings), "utf8");
    const resBad = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-bad");
    expect(resBad.status).toBe(200);
    expect(await resBad.json()).toEqual({ snapshot: null });
    expect(h.warnings.at(-1)).toContain("notes snapshot failed");

    h.services["sessions"] = { get: () => ({ header: {} }) };
    const nested = join(ws, "src", "app");
    await mkdir(nested, { recursive: true });
    h.services["workingDirectory"] = { get: () => nested, host: () => undefined };
    const current = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd");
    expect((await current.json()).snapshot).toBeTruthy();
    const switched = await makeTempDir("dsh-tk-switched-");
    await makePlan(switched, "2026-12-11-另一个计划", "其他工作区");
    h.services["workingDirectory"] = { get: () => switched, host: () => undefined };
    const stillBound = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd");
    expect((await stillBound.json()).snapshot.planTitle).toBe("换绑后的标题");
    h.services["workingDirectory"] = { host: () => ({ id: "remote", cwd: ws }) };
    const remote = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd");
    expect(await remote.json()).toEqual({ snapshot: null });

    // 缺 sessions 服务 -> snapshot: null
    delete h.services["sessions"];
    const resNoSess = await h.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s-cwd");
    expect(await resNoSess.json()).toEqual({ snapshot: null });

    h.disposeAll();
  });

  it("覆盖默认 DSH_HOME 路径、cfg.workspace 优先、缺失 connection 与 provide 异常容错", async () => {
    const fakeHome = await makeTempDir("dsh-tk-home-");
    process.env["DSH_HOME"] = fakeHome;

    // 1. provide 抛错 + connection 缺失 + 默认路径（cfg 省略）
    const h1 = createMockContext({
      services: { connection: undefined },
      provideImpl: () => {
        throw new Error("provide boom");
      },
    });
    apply(h1.ctx);
    expect(
      h1.warnings.some((w) => w.includes("providing toolkitNanoFlow failed: provide boom")),
    ).toBe(true);
    expect(h1.routes.size).toBe(0);
    h1.disposeAll();

    // 2. ctx 无 provide 方法 + cfg.workspace 覆盖 session.header.cwd
    const ws = await makeTempDir("dsh-tk-ws-");
    const dir = await makePlan(ws, "2026-12-10-ws");
    const bindingsFile = join(ws, "b.json");
    await writeFile(
      bindingsFile,
      JSON.stringify({
        s1: {
          planId: readPlanId(join(dir, "spec.md")),
          planPath: ".agents/plans/active/2026-12-10-ws",
          cwd: ws,
          boundAt: "2026-01-01",
        },
      }),
      "utf8",
    );
    const h2 = createMockContext({
      omitProvide: true,
      services: { sessions: { get: () => undefined } },
    });
    apply(h2.ctx, {
      stateFile: join(ws, "s.json"),
      nanoFlowFile: join(ws, "n.json"),
      schedulingFile: join(ws, "s2.json"),
      bindingsFile,
      workspace: ws,
      watch: false,
    });
    const res = await h2.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s1");
    expect(((await res.json()) as C.NanoFlowNotesResponse).snapshot?.planName).toBe(
      "2026-12-10-ws",
    );
    h2.disposeAll();

    // 3. 设置 cfg.workspace 且不提供 sessions 服务时 notesOf 仍正常返回快照
    const h3 = createMockContext({ services: {} });
    apply(h3.ctx, {
      stateFile: join(ws, "s3.json"),
      nanoFlowFile: join(ws, "n3.json"),
      schedulingFile: join(ws, "s3-scheduling.json"),
      bindingsFile,
      workspace: ws,
      watch: false,
    });
    const res3 = await h3.callRoute(C.TOOLKIT_NANO_FLOW_NOTES_PATH + "?sessionId=s1");
    expect(res3.status).toBe(200);
    expect(((await res3.json()) as C.NanoFlowNotesResponse).snapshot?.planName).toBe(
      "2026-12-10-ws",
    );
    h3.disposeAll();
  });

  it("model-timeout 工具通过宿主 settings 写入/恢复 streamIdleTimeoutMs，缺 settings 报 failed", async () => {
    const root = await makeTempDir("dsh-tk-timeout-");
    const calls: { ns: string; ops: unknown; revision: number | undefined }[] = [];
    const descriptors = [
      {
        ns: "llm-pi-ai",
        revision: 2,
        value: { providers: { magpie: { streamIdleTimeoutMs: 600000 } } },
        user: { providers: { magpie: { streamIdleTimeoutMs: 600000 } } },
      },
      { ns: "llm-deepseek", revision: 4, value: { streamIdleTimeoutMs: 300000 } },
    ];
    const settings = {
      describe: () => descriptors,
      mutate: async (ns: string, ops: unknown, revision?: number) => {
        calls.push({ ns, ops, revision });
      },
    };
    const h = createMockContext({ services: { settings } });
    apply(h.ctx, {
      stateFile: join(root, "state.json"),
      nanoFlowFile: join(root, "nf.json"),
      schedulingFile: join(root, "scheduling.json"),
      bindingsFile: join(root, "bindings.json"),
      watch: false,
      includeUserRoots: false,
    });
    const facade = h.provided.get(NANO_FLOW_SERVICE) as ToolkitNanoFlowFacade;
    await vi.waitFor(() => expect(facade.settings().modelIdleTimeoutSec).toBe(60));

    const enable = await h.callRoute(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: C.TOOL_IDS.modelTimeout, enabled: true }),
    });
    expect(enable.status).toBe(200);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]).toEqual({
      ns: "llm-pi-ai",
      revision: 2,
      ops: [{ op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 60000 }],
    });
    expect(calls[1]).toEqual({
      ns: "llm-deepseek",
      revision: 4,
      ops: [{ op: "set", path: ["streamIdleTimeoutMs"], value: 60000 }],
    });

    const patch = await h.callRoute(C.TOOLKIT_NANO_FLOW_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { modelIdleTimeoutSec: 90 } }),
    });
    expect(patch.status).toBe(200);
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[2]).toEqual({
      ns: "llm-pi-ai",
      revision: 2,
      ops: [{ op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 90000 }],
    });

    const disable = await h.callRoute(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: C.TOOL_IDS.modelTimeout, enabled: false }),
    });
    expect(disable.status).toBe(200);
    await vi.waitFor(() => expect(calls).toHaveLength(6));
    expect(calls[4]).toEqual({
      ns: "llm-pi-ai",
      revision: 2,
      ops: [{ op: "set", path: ["providers", "magpie", "streamIdleTimeoutMs"], value: 600000 }],
    });
    expect(calls[5]).toEqual({
      ns: "llm-deepseek",
      revision: 4,
      ops: [{ op: "unset", path: ["streamIdleTimeoutMs"] }],
    });
    h.disposeAll();

    const missing = createMockContext();
    apply(missing.ctx, {
      stateFile: join(root, "state2.json"),
      nanoFlowFile: join(root, "nf2.json"),
      schedulingFile: join(root, "scheduling2.json"),
      bindingsFile: join(root, "bindings2.json"),
      watch: false,
      includeUserRoots: false,
    });
    const failed = await missing.callRoute(C.TOOLKIT_STATE_PATH, {
      method: "POST",
      body: JSON.stringify({ id: C.TOOL_IDS.modelTimeout, enabled: true }),
    });
    const body = (await failed.json()) as C.ToolkitStateResponse;
    const tool = body.tools.find((item) => item.id === C.TOOL_IDS.modelTimeout);
    expect(tool?.status).toBe("failed");
    expect(tool?.error).toContain("settings");
    missing.disposeAll();
  });
});
