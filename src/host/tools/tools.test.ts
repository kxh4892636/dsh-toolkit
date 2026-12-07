import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { SkillProvider } from "@deepseek-ai/dsh-skill";
import { flushTurns } from "../../nested-skill/test-support.js";
import { createNanoFlowTool } from "./nano-flow.js";
import { createNestedSkillTool } from "./nested-skill.js";
import { createOfficeSkillsTool } from "./office-skills.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("nested-skill tool", () => {
  const toolContext = () => {
    const providerNames: string[] = [];
    const observers: ((...args: unknown[]) => void)[] = [];
    const invalidate = vi.fn();
    let provider: SkillProvider | undefined;
    const ctx = {
      logger: { warn: vi.fn() },
      get: () => undefined,
      skills: {
        registerProvider: (
          create: (control: { signal: AbortSignal; invalidate: () => void }) => SkillProvider,
        ) => {
          const created = create({ signal: new AbortController().signal, invalidate });
          provider = created;
          providerNames.push(created.name);
          return () => {
            providerNames.splice(providerNames.indexOf(created.name), 1);
          };
        },
      },
      on: (event: string, handler: (...args: unknown[]) => void) => {
        if (event === "fs/observed") observers.push(handler);
        return () => {
          const index = observers.indexOf(handler);
          if (index >= 0) observers.splice(index, 1);
        };
      },
    };
    return { ctx, providerNames, observers, invalidate, provider: () => provider };
  };

  it("declares the catalog entry and registers a provider on apply", () => {
    const tool = createNestedSkillTool({ watch: false });
    // 所有工具默认关闭（用户要求）：需要用户在 toolkit 面板里显式打开。
    expect(tool).toMatchObject({ id: "nested-skill", defaultEnabled: false });
    const { ctx, providerNames, observers } = toolContext();
    const dispose = tool.apply(ctx as never);
    expect(providerNames).toEqual(["nested-agents"]);
    expect(observers).toHaveLength(1);
    dispose();
    expect(providerNames).toEqual([]);
    expect(observers).toHaveLength(0);
  });

  it("invalidates only on edit/write observations inside a scanned root", async () => {
    const project = await mkdtemp(join(tmpdir(), "dsh-nested-tool-"));
    try {
      await mkdir(join(project, ".git"), { recursive: true });
      await mkdir(join(project, ".agents"), { recursive: true });
      const tool = createNestedSkillTool({ watch: false, includeUserRoots: false });
      const { ctx, observers, invalidate, provider } = toolContext();
      const dispose = tool.apply(ctx as never);
      await provider()?.list({ cwd: project });

      const handler = observers[0];
      const inside = { displayPath: join(project, ".agents", "a", "SKILL.md") };

      handler?.(inside, undefined, { name: "read" });
      handler?.(inside, undefined, undefined);
      await flushTurns();
      expect(invalidate).not.toHaveBeenCalled();

      handler?.(inside, undefined, { name: "edit" });
      await flushTurns();
      expect(invalidate).toHaveBeenCalledTimes(1);

      handler?.(inside, undefined, { name: "write" });
      await flushTurns();
      expect(invalidate).toHaveBeenCalledTimes(2);
      dispose();
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  });
});

describe("nano-flow tool", () => {
  const presetContext = () => {
    const registered: { id: string; plugins: { name: string }[] }[] = [];
    const stops: (() => Promise<void>)[] = [];
    const ctx = {
      logger: { warn: vi.fn() },
      inject: (_deps: string[], callback: (child: unknown) => void) => {
        callback({
          agentPresets: {
            register: async (definition: { id: string; plugins: { name: string }[] }) => {
              registered.push(definition);
              const stop = async () => {};
              stops.push(stop);
              return stop;
            },
          },
        });
        return { dispose: async () => {} };
      },
    };
    return { ctx, registered, stops };
  };

  it("registers the preset only while applied", async () => {
    const tool = createNanoFlowTool({ entryUrl: "file:///tmp/nano-flow.mjs" });
    expect(tool).toMatchObject({ id: "nano-flow", defaultEnabled: false });
    const { ctx, registered } = presetContext();
    const dispose = tool.apply(ctx as never);
    await Promise.resolve();
    expect(registered).toHaveLength(1);
    expect(registered[0]?.id).toBe("nano-flow");
    expect(registered[0]?.plugins.some((row) => row.name === "file:///tmp/nano-flow.mjs")).toBe(
      true,
    );
    dispose();
  });
});

describe("office-skills tool", () => {
  const skillContext = () => {
    const skills = [
      {
        name: "office-docx",
        description: "word documents",
        invocation: { modelInvocable: true, userInvocable: true },
        source: "bundled",
        provider: "dsh-office",
      },
      {
        name: "code-spec",
        description: "coding rules",
        invocation: { modelInvocable: true, userInvocable: true },
        source: "project-agents",
        provider: "nested-agents",
      },
    ];
    const service = {
      list: async () => [...skills],
      snapshot: async () => ({ skills: [...skills], complete: true }),
      get: async (name: string) => {
        const match = skills.find((skill) => skill.name === name);
        return match === undefined ? undefined : { ...match, content: `${name} body` };
      },
    };
    const ctx = {
      get: (key: string) => (key === "skills" ? service : undefined),
      logger: { warn: vi.fn() },
    };
    return { ctx, service };
  };

  it("masks office skills only while the tool is applied", async () => {
    const tool = createOfficeSkillsTool();
    expect(tool).toMatchObject({ id: "office-skills", defaultEnabled: false });
    const { ctx, service } = skillContext();
    const dispose = tool.apply(ctx as never);
    expect((await service.snapshot()).skills.map((skill) => skill.name)).toEqual(["code-spec"]);
    expect(await service.get("office-docx")).toBeUndefined();
    expect((await service.get("code-spec"))?.content).toBe("code-spec body");
    dispose();
    expect((await service.snapshot()).skills).toHaveLength(2);
    expect(await service.get("office-docx")).toBeDefined();
  });
});
