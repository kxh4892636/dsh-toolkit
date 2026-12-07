import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS } from "../../contract.js";
import { disableMountReport } from "../session/mount-report.js";
import type { HostServices, PromptContext, PromptContextEntry } from "../session/services.js";
import { createTempDirs } from "../session/test-support.js";
import { clearCompactionBridge, getCompactionBridge } from "./compaction-bridge.js";
import {
  applyCompactionBridge,
  applyNanoFlow,
  createSettingsReader,
  PROMPT_SECTION,
  USER_CONTEXT_NAME,
  USER_CONTEXT_ORDER,
} from "./plugin.js";

disableMountReport();

const dirs = createTempDirs("nano-flow-plugin-");

afterEach(async () => {
  await dirs.cleanup();
});

interface Harness {
  readonly ctx: Context;
  readonly sections: { name: string; order: number; text: unknown }[];
  readonly contexts: PromptContextEntry[];
  readonly listeners: ((...args: unknown[]) => Promise<unknown>)[];
  readonly tools: string[];
  readonly providers: string[];
}

const makeHarness = (options: { withContext?: boolean } = {}): Harness => {
  const sections: { name: string; order: number; text: unknown }[] = [];
  const contexts: PromptContextEntry[] = [];
  const listeners: ((...args: unknown[]) => Promise<unknown>)[] = [];
  const tools: string[] = [];
  const providers: string[] = [];
  const ctx = {
    tools: {
      register: (definition: { name: string }) => {
        tools.push(definition.name);
        return () => {};
      },
    },
    systemPrompt: {
      section: (section: { name: string; order: number; text: unknown }) => {
        sections.push(section);
        return () => {};
      },
      ...(options.withContext === false
        ? {}
        : {
            context: (entry: PromptContextEntry) => {
              contexts.push(entry);
              return () => {};
            },
          }),
    },
    skills: {
      registerProvider: (create: (control: object) => { name: string }) => {
        const provider = create({ signal: new AbortController().signal, invalidate: () => {} });
        providers.push(provider.name);
        return () => {};
      },
    },
    logger: { warn: () => {} },
    get: () => undefined,
    on: (event: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      if (event === "agent/pre-step") listeners.push(handler);
      return () => {};
    },
    effect: (factory: () => () => void) => {
      factory();
    },
    inject: (_deps: string[], callback: (child: unknown) => void) => {
      callback(ctx);
    },
  } as unknown as Context;
  return { ctx, sections, contexts, listeners, tools, providers };
};

const sectionText = (harness: Harness): ((context: PromptContext) => string) => {
  const section = harness.sections[0];
  if (section === undefined) throw new Error("section not registered");
  return section.text as (context: PromptContext) => string;
};

const contextText = (harness: Harness): ((context: PromptContext) => string) => {
  const context = harness.contexts[0];
  if (context === undefined) throw new Error("context not registered");
  return context.text as (context: PromptContext) => string;
};

describe("createSettingsReader", () => {
  it("falls back to defaults when the facade is missing or throws", () => {
    expect(createSettingsReader({ get: () => undefined } as unknown as HostServices)()).toBe(
      DEFAULT_NANO_FLOW_SETTINGS,
    );
    const throwing = {
      get: () => ({
        settings: () => {
          throw new Error("boom");
        },
      }),
    } as unknown as HostServices;
    expect(createSettingsReader(throwing)()).toBe(DEFAULT_NANO_FLOW_SETTINGS);
  });

  it("reads the current settings from the toolkit service", () => {
    const facade = {
      get: () => ({ settings: () => ({ ...DEFAULT_NANO_FLOW_SETTINGS, noteMaxBytes: 1 }) }),
    } as unknown as HostServices;
    expect(createSettingsReader(facade)().noteMaxBytes).toBe(1);
  });
});

interface BridgeHarness {
  readonly ctx: Context;
  readonly deps: string[][];
  readonly disposers: (() => void)[];
  readonly tools: string[];
}

/** 只挂压缩引擎的假上下文：`compaction` 在这个作用域里可见。 */
const makeBridgeHarness = (engine: unknown): BridgeHarness => {
  const deps: string[][] = [];
  const disposers: (() => void)[] = [];
  const tools: string[] = [];
  const ctx = {
    get: (name: string) => (name === "compaction" ? engine : undefined),
    inject: (names: string[], callback: (child: unknown) => void) => {
      deps.push(names);
      callback(ctx);
    },
    effect: (factory: () => () => void) => {
      disposers.push(factory());
    },
    logger: { warn: () => {} },
    tools: {
      register: (definition: { name: string }) => {
        tools.push(definition.name);
        return () => {};
      },
    },
    systemPrompt: {
      section: () => () => {},
      context: () => () => {},
    },
    skills: { registerProvider: () => () => {} },
    on: () => () => {},
  } as unknown as Context;
  return { ctx, deps, disposers, tools };
};

describe("applyCompactionBridge", () => {
  afterEach(() => {
    clearCompactionBridge();
  });

  it("注入 compaction 服务并把引擎登记成桥，别的都不做", async () => {
    const engine = { compactNow: vi.fn(async () => "compacted") };
    const harness = makeBridgeHarness(engine);
    applyCompactionBridge(harness.ctx, { compactBridgeOnly: true });
    expect(harness.deps).toEqual([["compaction"]]);
    expect(harness.tools).toEqual([]);
    const bridge = getCompactionBridge();
    expect(bridge).toBeTypeOf("function");
    const agent = { id: "session-1" };
    const abort = new AbortController().signal;
    await expect(bridge?.(agent, abort)).resolves.toBe("compacted");
    expect(engine.compactNow).toHaveBeenCalledWith(agent, abort);
  });

  it("卸载时清掉自己登记的桥", () => {
    const harness = makeBridgeHarness({ compactNow: async () => null });
    applyCompactionBridge(harness.ctx, { compactBridgeOnly: true });
    expect(getCompactionBridge()).toBeTypeOf("function");
    for (const dispose of harness.disposers) dispose();
    expect(getCompactionBridge()).toBeUndefined();
  });

  it("group 里没有引擎时不登记，也不抛错", () => {
    const harness = makeBridgeHarness(undefined);
    expect(() => applyCompactionBridge(harness.ctx, { compactBridgeOnly: true })).not.toThrow();
    expect(getCompactionBridge()).toBeUndefined();
  });
});

describe("applyNanoFlow", () => {
  it("mounts four tools, the prompt section, the runtime context and the skill provider", async () => {
    const workspace = await dirs.make();
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    expect(harness.tools).toEqual([
      "nano_flow_create",
      "nano_flow_bind",
      "nano_flow_check",
      "nano_flow_dream",
    ]);
    expect(harness.sections).toHaveLength(1);
    expect(harness.sections[0]).toMatchObject({ name: PROMPT_SECTION, order: 1 });
    expect(harness.contexts).toHaveLength(1);
    expect(harness.contexts[0]).toMatchObject({
      name: USER_CONTEXT_NAME,
      order: USER_CONTEXT_ORDER,
    });
    expect(harness.providers).toEqual(["nano-flow-assets"]);
    expect(harness.listeners).toHaveLength(1);
  });

  it("does not read ctx.agent while mounting", () => {
    const harness = makeHarness();
    Object.defineProperty(harness.ctx, "agent", {
      get: () => {
        throw new Error('cannot get property "agent" without inject');
      },
    });
    expect(() => applyNanoFlow(harness.ctx, { workspace: "/tmp" })).not.toThrow();
  });

  it("does not append note snapshots to the session log", async () => {
    const workspace = await dirs.make();
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    const append = vi.fn();
    const agent = { session: { header: { cwd: workspace }, append } };
    const listener = harness.listeners[0];
    if (listener === undefined) throw new Error("pre-step listener not registered");
    await listener({ agent, turn: 1, step: 1 }, async () => undefined);
    expect(append).not.toHaveBeenCalled();
  });

  it("works on a host without systemPrompt.context", async () => {
    const workspace = await dirs.make();
    const harness = makeHarness({ withContext: false });
    expect(() => applyNanoFlow(harness.ctx, { workspace })).not.toThrow();
    expect(harness.contexts).toEqual([]);
    expect(harness.sections).toHaveLength(1);
  });

  it("concatenates the GUIDE snapshot on first use and caches it per agent", async () => {
    const workspace = await dirs.make();
    await mkdir(join(workspace, ".agents", "domains"), { recursive: true });
    await writeFile(join(workspace, ".agents", "domains", "GUIDE.md"), "项目补充。\n", "utf8");
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    const agent = { session: { header: { cwd: workspace } } };
    const text = sectionText(harness)({ agent });
    expect(text).toContain("项目补充。");
    expect(text.indexOf("# 领域文档")).toBeLessThan(text.indexOf("项目补充。"));
    await writeFile(join(workspace, ".agents", "domains", "GUIDE.md"), "后改内容。\n", "utf8");
    const cached = sectionText(harness)({ agent });
    expect(cached).toContain("项目补充。");
    expect(cached).not.toContain("后改内容。");
  });

  it("omits an empty or missing GUIDE", async () => {
    const workspace = await dirs.make();
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    const text = sectionText(harness)({ agent: { session: { header: { cwd: workspace } } } });
    expect(text).not.toContain("项目补充");
    expect(sectionText(harness)({})).toContain("# 领域文档");
    expect(sectionText(harness)({ agent: "not-an-object" })).toContain("# 领域文档");
  });

  it("falls back to config.workspace when the agent has no session header", async () => {
    const workspace = await dirs.make();
    await mkdir(join(workspace, ".agents", "domains"), { recursive: true });
    await writeFile(join(workspace, ".agents", "domains", "GUIDE.md"), "工作区补充。\n", "utf8");
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    expect(sectionText(harness)({})).toContain("工作区补充。");
  });

  it("adds the user prompt on the first step of every turn", async () => {
    const workspace = await dirs.make();
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    const renderContext = contextText(harness);
    const agent = { session: { header: { cwd: workspace } } };
    expect(renderContext({ agent })).not.toContain("nano-flow turn");
    const listener = harness.listeners[0];
    if (listener === undefined) throw new Error("pre-step listener not registered");

    await listener({ agent, turn: 2, step: 2 }, async () => undefined);
    expect(renderContext({ agent })).not.toContain("nano-flow turn 2");
    await listener({ agent, turn: 2, step: 1 }, async () => undefined);
    expect(renderContext({ agent })).toContain("nano-flow turn 2");
    await listener({ agent, turn: 3, step: 1 }, async () => undefined);
    expect(renderContext({ agent })).toContain("nano-flow turn 3");
    expect(renderContext({})).not.toContain("nano-flow turn");
  });

  it("ignores malformed pre-step payloads", async () => {
    const workspace = await dirs.make();
    const harness = makeHarness();
    applyNanoFlow(harness.ctx, { workspace });
    const listener = harness.listeners[0];
    if (listener === undefined) throw new Error("pre-step listener not registered");
    await expect(listener({}).catch(() => undefined)).resolves.toBeUndefined();
    await expect(listener(undefined, undefined)).resolves.toBeUndefined();
  });
});
