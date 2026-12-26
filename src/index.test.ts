import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition as HostTool } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "./contract.js";
import type { ToolkitRouteRegistry } from "./host/routes.js";
import { PLAN_SESSION_SERVICE, type ToolkitPlanSessionFacade } from "./host/services.js";
import { apply, Config, inject, name, TOOL_IDS } from "./index.js";
import { DEFAULT_EXCLUDED_DIRS } from "./nested-skill/provider.js";

const tempDirs: string[] = [];
const savedDshHome = process.env["DSH_HOME"];
const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(async () => {
  if (savedDshHome === undefined) delete process.env["DSH_HOME"];
  else process.env["DSH_HOME"] = savedDshHome;
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

type RouteHandler = (req: Request) => Promise<Response>;
type HarnessOptions = {
  services?: Record<string, unknown>;
  provideImpl?: (key: string, value: unknown) => unknown;
  omitProvide?: boolean;
};
const createMockContext = (opts: HarnessOptions = {}) => {
  const services: Record<string, unknown> = { ...opts.services };
  const warnings: string[] = [];
  const effects: Array<{ label: string; dispose: () => void }> = [];
  const injectedDeps: string[][] = [];
  const eventListeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const provided = new Map<string, unknown>();
  const registeredTools: HostTool[] = [];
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
  if (!("tools" in services))
    services["tools"] = {
      register: (tool: HostTool) => {
        registeredTools.push(tool);
        return vi.fn();
      },
    };
  const registerPreset = vi.fn(async () => vi.fn());
  const ctxObj: Record<string, unknown> = {
    logger: { warn: (m: string) => warnings.push(m) },
    get: (k: string) => services[k],
    agentPresets: { register: registerPreset, list: async () => [{ id: C.NANO_FLOW_PRESET_ID }] },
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
        const idx = cur?.indexOf(listener) ?? -1;
        if (idx >= 0) cur!.splice(idx, 1);
      };
    },
    skills: {
      list: vi.fn(async () => []),
      snapshot: vi.fn(async () => ({ skills: [] })),
      get: vi.fn(async () => undefined),
      registerProvider: vi.fn(() => vi.fn()),
    },
    reflect: { store: {} as Record<symbol, unknown> },
  };
  Object.defineProperty(ctxObj, "tools", { configurable: true, get: () => services["tools"] });
  Object.defineProperty(ctxObj, "workingDirectory", {
    configurable: true,
    get: () => services["workingDirectory"],
  });
  if (services["reflect"] !== undefined) ctxObj["reflect"] = services["reflect"];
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
    registeredTools,
    routes,
    routeUnregs,
    callRoute,
    disposeAll,
  };
};

const writeFakeNnf = async (dir: string): Promise<string> => {
  const file = join(dir, "fake-nnf.mjs");
  await writeFile(
    file,
    [
      "const argv = process.argv.slice(2);",
      'if (argv[0] === "plan" && argv[1] === "bound") {',
      '  process.stdout.write(JSON.stringify({ bound: true, plan: { id: "p1", name: "2026-12-25-测试", path: ".agents/plans/active/2026-12-25-测试", lifecycle: "active" } }));',
      '} else if (argv[0] === "plan" && argv[1] === "status") {',
      '  process.stdout.write(JSON.stringify({ planId: "p1", planName: "2026-12-25-测试", planTitle: "标题", planPath: ".agents/plans/active/2026-12-25-测试", notes: [{ name: "001-任务", status: "in_progress", description: "d" }], etag: "W/\\"cli-1\\"" }));',
      "} else {",
      "  process.stdout.write(JSON.stringify({ ok: true }));",
      "}",
    ].join("\n"),
    "utf8",
  );
  return file;
};

describe("src/index", () => {
  it("导出插件元数据与 Config 默认值", () => {
    expect(name).toBe("toolkit");
    expect(inject).toEqual(["skills"]);
    expect(TOOL_IDS).toEqual(C.TOOL_IDS);
    const parsed = Config({});
    expect(parsed.watch).toBe(true);
    expect(parsed.excludedDirs).toEqual(DEFAULT_EXCLUDED_DIRS);
    expect(parsed.extraRoots).toEqual([]);
    const custom = Config({
      watch: false,
      nanoFlowOnly: true,
      workspace: "/tmp/ws",
      nnfPath: "/tmp/nnf.mjs",
    });
    expect(custom.nanoFlowOnly).toBe(true);
    expect(custom.nnfPath).toBe("/tmp/nnf.mjs");
    expect(() => Config({ watch: "nope" as unknown as boolean })).toThrow();
  });

  it("nanoFlowOnly=true 只挂载预设半并注册 plan_bind", async () => {
    const h = createMockContext();
    Object.assign(h.services, {
      workingDirectory: { host: () => undefined, ensure: async () => "/ws" },
    });
    h.services["tools"] = { register: (tool: HostTool) => (h.registeredTools.push(tool), vi.fn()) };
    apply(h.ctx, { nanoFlowOnly: true, workspace: "/ws" });
    expect(h.injectedDeps).toEqual([["tools", "workingDirectory"]]);
    expect(h.registeredTools.map((t) => t.name)).toEqual(["plan_bind"]);
    expect(h.routes.size).toBe(0);
    expect(h.provided.size).toBe(0);
  });

  it("根插件注册预设、全局压缩工具与路由，提供宿主会话日志路径并联动面板", async () => {
    const root = await makeTempDir("dsh-tk-idx-");
    const nnfPath = await writeFakeNnf(root);
    const ws = join(root, "ws");
    await mkdir(ws, { recursive: true });
    const engine = { config: { thresholdRatio: 0.8, retainRatio: 0.16, auto: true } };
    const store: Record<symbol, unknown> = {
      [Symbol("compaction")]: { name: "compaction", value: engine },
    };
    const sessionPersistence = {
      stat: vi.fn(async (id: string) =>
        id === "sid-nf"
          ? { header: { id }, location: { kind: "jsonl", path: "/logs/session.v4.jsonl.zstd" } }
          : undefined,
      ),
    };
    const sessions = {
      get: vi.fn((id: string) =>
        id === "sid-nf"
          ? { id, header: { cwd: ws, agentPreset: C.NANO_FLOW_PRESET_ID } }
          : id === "sid-other"
            ? { id, header: { cwd: ws, agentPreset: "ptc" } }
            : undefined,
      ),
    };
    const workingDirectory = {
      get: (s: { header: { cwd?: string } }) => s.header.cwd,
      host: () => undefined,
      ensure: async () => ws,
    };
    const sessionProjections = {
      getProjections: (s: { header: { agentPreset?: string } }) => ({
        values: { agentPreset: s.header.agentPreset },
      }),
    };
    const h = createMockContext({
      services: {
        sessions,
        sessionPersistence,
        workingDirectory,
        sessionProjections,
        reflect: { store },
      },
    });
    apply(h.ctx, {
      stateFile: join(root, "state.json"),
      settingsFile: join(root, "settings.json"),
      nnfPath,
      watch: false,
      includeUserRoots: false,
    });
    // 预设无条件注册，entry 配置携带 nnfPath
    expect(h.registerPreset).toHaveBeenCalledWith(
      expect.objectContaining({
        id: C.NANO_FLOW_PRESET_ID,
        plugins: expect.arrayContaining([
          expect.objectContaining({
            id: "nano-flow",
            config: expect.objectContaining({ nanoFlowOnly: true, nnfPath }),
          }),
        ]),
      }),
    );
    // 全局压缩工具注册且能真实改写引擎配置，释放后恢复
    expect(h.registeredTools.map((t) => t.name)).toEqual(["compaction_settings"]);
    const compactionTool = h.registeredTools[0]!;
    const text = await compactionTool.execute(
      { thresholdRatio: 0.6, retainRatio: 0.1 },
      {} as never,
    );
    expect(String(text)).toContain("thresholdRatio=0.6,retainRatio=0.1");
    expect(engine.config).toEqual({ thresholdRatio: 0.6, retainRatio: 0.1, auto: true });
    // facade 使用 sessionPersistence.stat 的 location.path
    const facade = h.provided.get(PLAN_SESSION_SERVICE) as ToolkitPlanSessionFacade;
    expect(await facade.sessionLogPath("sid-nf")).toBe("/logs/session.v4.jsonl.zstd");
    expect(await facade.sessionLogPath("unknown")).toBeUndefined();
    // 路由
    expect([...h.routes.keys()].sort()).toEqual(
      [C.TOOLKIT_STATE_PATH, C.TOOLKIT_SETTINGS_PATH, C.TOOLKIT_PLAN_NOTES_PATH].sort(),
    );
    const settingsGet = await h.callRoute(C.TOOLKIT_SETTINGS_PATH);
    expect(await settingsGet.json()).toEqual({ settings: C.DEFAULT_TOOLKIT_SETTINGS });
    const settingsPost = await h.callRoute(C.TOOLKIT_SETTINGS_PATH, {
      method: "POST",
      body: JSON.stringify({ patch: { modelIdleTimeoutSec: 90 } }),
    });
    expect(
      ((await settingsPost.json()) as C.ToolkitSettingsResponse).settings.modelIdleTimeoutSec,
    ).toBe(90);
    // 面板只对 nano-flow 预设返回快照，带 ETag 与 304
    const res = await h.callRoute(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=sid-nf");
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBe('W/"cli-1"');
    expect((await res.json()).snapshot).toEqual({
      planName: "2026-12-25-测试",
      planTitle: "标题",
      planPath: ".agents/plans/active/2026-12-25-测试",
      notes: [{ name: "001-任务", status: "in_progress", description: "d" }],
    });
    const res304 = await h.callRoute(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=sid-nf", {
      headers: { "if-none-match": 'W/"cli-1"' },
    });
    expect(res304.status).toBe(304);
    expect(
      await (await h.callRoute(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=sid-other")).json(),
    ).toEqual({ snapshot: null });
    expect(
      await (await h.callRoute(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=missing")).json(),
    ).toEqual({ snapshot: null });
    h.disposeAll();
    expect(engine.config).toEqual({ thresholdRatio: 0.8, retainRatio: 0.16, auto: true });
  });

  it("远程工作目录不返回面板；缺失 connection / provide 异常只告警不崩溃", async () => {
    const root = await makeTempDir("dsh-tk-remote-");
    const nnfPath = await writeFakeNnf(root);
    const ws = join(root, "ws");
    await mkdir(ws, { recursive: true });
    const h = createMockContext({
      services: {
        sessions: {
          get: (id: string) =>
            id === "sid-nf"
              ? { id, header: { cwd: ws, agentPreset: C.NANO_FLOW_PRESET_ID } }
              : undefined,
        },
        workingDirectory: { get: () => ws, host: () => ({ id: "remote" }), ensure: async () => ws },
        sessionProjections: {
          getProjections: () => ({ values: { agentPreset: C.NANO_FLOW_PRESET_ID } }),
        },
      },
      provideImpl: () => {
        throw new Error("provide boom");
      },
    });
    apply(h.ctx, {
      stateFile: join(root, "state.json"),
      settingsFile: join(root, "settings.json"),
      nnfPath,
      watch: false,
    });
    expect(
      h.warnings.some((w) => w.includes("providing toolkitPlanSession failed: provide boom")),
    ).toBe(true);
    expect(
      await (await h.callRoute(C.TOOLKIT_PLAN_NOTES_PATH + "?sessionId=sid-nf")).json(),
    ).toEqual({ snapshot: null });
    h.disposeAll();
  });
});
