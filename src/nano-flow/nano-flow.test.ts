import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import type { Context } from "@deepseek-ai/cordis";
import type { SkillCandidate, SkillProvider } from "@deepseek-ai/dsh-skill";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, NANO_FLOW_PRESET_ID } from "../contract.js";
import { NANO_FLOW_SERVICE, type ToolkitNanoFlowFacade } from "../host/services.js";
import { applyNanoFlow, PROMPT_SECTION, USER_CONTEXT_NAME, USER_CONTEXT_ORDER } from "./plugin.js";
import { createNanoFlowPreset, nanoFlowEntryUrl } from "./preset.js";
import {
  createToolRuntime,
  NANO_FLOW_DOMAIN_ROOT,
  optionalBoolean,
  optionalString,
  readPromptAsset,
  requiredString,
  resolveAssetsRoot,
  resolveDomainsDir,
  resolveWorkspace,
  setBounded,
  skillsDirAsset,
} from "./runtime.js";
import { createAssetSkillProvider } from "./skills.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime.ts", () => {
  it("resolves workspace, domainsDir, skillsDirAsset, and reads prompt assets", () => {
    expect(resolveWorkspace()).toBe(resolve(process.cwd()));
    expect(resolveWorkspace("./sub")).toBe(resolve("./sub"));
    expect(resolveDomainsDir("/ws")).toBe(join(resolve("/ws"), NANO_FLOW_DOMAIN_ROOT));
    expect(resolveDomainsDir("/ws", "custom/domains")).toBe(join(resolve("/ws"), "custom/domains"));

    const realAssets = resolveAssetsRoot();
    expect(skillsDirAsset(realAssets)).toBe(join(realAssets, "skills"));
    const sysPrompt = readPromptAsset(realAssets, "system.md");
    expect(sysPrompt).toContain("# Nano Flow");
    expect(sysPrompt).toContain("按领域功能垂直划分子目录");
    expect(sysPrompt).toContain("不按 `reference/`、`scripts/` 做水平分层");
    expect(readPromptAsset(realAssets, "user.md")).toContain("处理用户输入时");
  });

  it("resolveAssetsRoot walks up to locate prompts/ and skills/ or falls back", () => {
    // 1. 直接目录匹配（祖先目录同时含 prompts 和 skills）
    const root1 = makeTempDir("nf-assets-direct-");
    mkdirSync(join(root1, "prompts"));
    mkdirSync(join(root1, "skills"));
    const nested = join(root1, "a", "b", "c");
    mkdirSync(nested, { recursive: true });
    expect(resolveAssetsRoot(pathToFileURL(join(nested, "mod.js")).href)).toBe(root1);

    // 2. 子目录 nano-flow 匹配（兼容 dist/ 布局）
    const root2 = makeTempDir("nf-assets-dist-");
    const nf = join(root2, "nano-flow");
    mkdirSync(join(nf, "prompts"), { recursive: true });
    mkdirSync(join(nf, "skills"), { recursive: true });
    expect(resolveAssetsRoot(pathToFileURL(join(root2, "index.mjs")).href)).toBe(nf);

    // 3. 缺 skills 或超出 6 层时回落到起始文件目录
    const root3 = makeTempDir("nf-assets-miss-");
    mkdirSync(join(root3, "prompts"));
    const deep = join(root3, "1", "2", "3", "4", "5", "6", "7");
    mkdirSync(deep, { recursive: true });
    const deepUrl = pathToFileURL(join(deep, "mod.js")).href;
    expect(resolveAssetsRoot(deepUrl)).toBe(deep);

    // 4. 接近文件系统根目录时命中 parent === dir 提前退出
    const rootFileUrl = pathToFileURL(join(resolve("/"), "mod.js")).href;
    expect(resolveAssetsRoot(rootFileUrl)).toBe(dirname(resolve("/", "mod.js")));
  });

  it("createToolRuntime exposes config, host limits, rebindSession, and logger fallback", async () => {
    const customSettings = { ...DEFAULT_NANO_FLOW_SETTINGS, planMaxNotes: 42 };
    const rebindSpy = vi.fn(async () => {});
    const warnSpy = vi.fn();
    const facade: ToolkitNanoFlowFacade = {
      settings: () => customSettings,
      rebindSession: rebindSpy,
    };

    const rt = createToolRuntime(
      {
        get: (key) => (key === NANO_FLOW_SERVICE ? facade : undefined),
        logger: { warn: warnSpy },
      },
      { domainRoot: "my/domains" },
    );
    expect(rt.domainRoot()).toBe("my/domains");
    expect(rt.workspace("/tmp/ws")).toBe(resolve("/tmp/ws"));
    expect(rt.domainsDir("/tmp/ws")).toBe(join(resolve("/tmp/ws"), "my/domains"));
    expect(rt.limits()).toEqual(customSettings);
    await rt.rebindSession("s1", "/tmp/ws/plan", "/tmp/ws");
    expect(rebindSpy).toHaveBeenCalledWith("s1", "/tmp/ws/plan", "/tmp/ws");
    rt.logger.warn("hello");
    expect(warnSpy).toHaveBeenCalledWith("hello");

    // 宿主服务缺失或 get 抛错时回落默认配置且 rebindSession 抛错
    const rtFallback = createToolRuntime({
      get: () => {
        throw new Error("no service");
      },
    });
    expect(rtFallback.domainRoot()).toBe(NANO_FLOW_DOMAIN_ROOT);
    expect(rtFallback.limits()).toEqual(DEFAULT_NANO_FLOW_SETTINGS);
    expect(() => rtFallback.logger.warn("noop")).not.toThrow();
    await expect(rtFallback.rebindSession("s1", "/p", "/w")).rejects.toThrow(
      "未挂载 toolkitNanoFlow 宿主服务",
    );
  });

  it("validates optionalString, requiredString, and optionalBoolean", () => {
    expect(optionalString(null, "a")).toBeUndefined();
    expect(optionalString({}, "a")).toBeUndefined();
    expect(optionalString({ a: "   " }, "a")).toBeUndefined();
    expect(optionalString({ a: "  ok  " }, "a")).toBe("ok");
    expect(() => optionalString({ a: 123 }, "a")).toThrow("参数 a 必须是字符串");

    expect(requiredString({ k: " val " }, "k")).toBe("val");
    expect(() => requiredString({}, "k")).toThrow("缺少必填参数 k");
    expect(() => requiredString({ k: "  " }, "k")).toThrow("缺少必填参数 k");
    expect(() => requiredString({ k: true }, "k")).toThrow("参数 k 必须是字符串");

    expect(optionalBoolean("not-obj", "flag")).toBeUndefined();
    expect(optionalBoolean({}, "flag")).toBeUndefined();
    expect(optionalBoolean({ flag: true }, "flag")).toBe(true);
    expect(optionalBoolean({ flag: false }, "flag")).toBe(false);
    expect(() => optionalBoolean({ flag: "true" }, "flag")).toThrow("参数 flag 必须是布尔值");

    const m = new Map<string, number>();
    setBounded(m, "a", 1, 2);
    setBounded(m, "b", 2, 2);
    setBounded(m, "a", 10, 2); // 刷新 a 顺序，最旧变为 b
    setBounded(m, "c", 3, 2);
    expect([...m.entries()]).toEqual([
      ["a", 10],
      ["c", 3],
    ]);
  });
});

describe("skills.ts", () => {
  const writeSkill = (root: string, dir: string, body: string): string => {
    const p = join(root, dir);
    mkdirSync(p, { recursive: true });
    const file = join(p, "SKILL.md");
    writeFileSync(file, body, "utf8");
    return file;
  };

  it("loads valid skills concurrently, ignores invalid entries, and permanently caches in memory", async () => {
    const skillsDir = makeTempDir("nf-skills-");
    const betaFile = writeSkill(
      skillsDir,
      "beta-skill",
      [
        "---",
        "name: beta-skill",
        "description: Beta description",
        "whenToUse: When testing beta",
        "metadata:",
        "  owner: qa",
        "---",
        "Beta body content",
      ].join("\n"),
    );
    writeSkill(
      skillsDir,
      "alpha-skill",
      ["---", "name: alpha-skill", "description: Alpha description", "---", "Alpha body"].join(
        "\n",
      ),
    );
    // 非目录文件、缺 SKILL.md 的目录、非法 frontmatter 的目录都应被忽略
    writeFileSync(join(skillsDir, "README.md"), "not a dir", "utf8");
    mkdirSync(join(skillsDir, "empty-dir"));
    writeSkill(skillsDir, "broken-skill", "no frontmatter here");

    const provider = createAssetSkillProvider(skillsDir);
    expect(provider.name).toBe("nano-flow-assets");

    // 并发首读共享同一加载 Promise
    const [rawA, rawB] = await Promise.all([provider.list({}), provider.list({})]);
    expect(rawA).toBe(rawB);
    expect(Array.isArray(rawA)).toBe(true);
    const listA = Array.isArray(rawA) ? (rawA as readonly SkillCandidate[]) : [];
    expect(listA.map((c) => c.name)).toEqual(["alpha-skill", "beta-skill"]);

    const beta = listA[1]!;
    expect(beta).toMatchObject({
      name: "beta-skill",
      description: "Beta description",
      whenToUse: "When testing beta",
      metadata: { owner: "qa" },
      source: "bundled",
      provider: "nano-flow-assets",
      rank: 200,
      resourceBase: { kind: "directory", path: join(skillsDir, "beta-skill") },
      locator: { file: betaFile },
    });

    // 修改并删除磁盘文件后，内存缓存仍永久命中（包括新建同路径 provider）
    writeFileSync(betaFile, "---\nname: beta-skill\ndescription: Changed\n---\nChanged", "utf8");
    rmSync(skillsDir, { recursive: true, force: true });

    const provider2 = createAssetSkillProvider(skillsDir);
    const cachedList = await provider2.list({});
    expect(cachedList).toBe(listA);

    const def = await provider2.get(beta, {});
    expect(def).toBeDefined();
    expect(def?.content).toBe("Beta body content");
    expect("rank" in (def ?? {})).toBe(false);
    expect("locator" in (def ?? {})).toBe(false);
  });

  it("does not permanently cache empty or failed directory scans and retries once populated", async () => {
    const missingDir = join(makeTempDir("nf-skills-retry-"), "later");
    const provider = createAssetSkillProvider(missingDir);
    // 首次目录不存在 -> 返回 [] 且不缓存
    expect(await provider.list({})).toEqual([]);
    // 创建空目录 -> 仍返回 [] 且不缓存
    mkdirSync(missingDir, { recursive: true });
    expect(await provider.list({})).toEqual([]);
    // 补入合法 skill -> 下次自然重试并加载成功
    writeSkill(
      missingDir,
      "recovered",
      ["---", "name: recovered", "description: Recovered skill", "---", "Recovered body"].join(
        "\n",
      ),
    );
    const list = await provider.list({});
    expect(Array.isArray(list) ? list.map((c) => c.name) : []).toEqual(["recovered"]);
  });

  it("handles missing directory, get misses, invalid locators, and aborted signals", async () => {
    const missingDir = join(makeTempDir("nf-skills-missing-"), "nope");
    const missingProvider = createAssetSkillProvider(missingDir);
    expect(await missingProvider.list({})).toEqual([]);

    const skillsDir = makeTempDir("nf-skills-abort-");
    writeSkill(
      skillsDir,
      "gamma",
      ["---", "name: gamma", "description: Gamma desc", "---", "Gamma body"].join("\n"),
    );
    const provider = createAssetSkillProvider(skillsDir);

    // 预先中止的 signal
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await provider.list({ signal: preAborted.signal })).toEqual([]);

    // 并发加载进行中触发 abort：list 返回 []
    const inFlightListAc = new AbortController();
    const listPending = provider.list({ signal: inFlightListAc.signal });
    inFlightListAc.abort();
    expect(await listPending).toEqual([]);

    const rawCandidates = await provider.list({});
    expect(Array.isArray(rawCandidates)).toBe(true);
    const candidates = Array.isArray(rawCandidates)
      ? (rawCandidates as readonly SkillCandidate[])
      : [];
    expect(candidates).toHaveLength(1);
    const gamma = candidates[0]!;

    // get 信号已中止
    expect(await provider.get(gamma, { signal: preAborted.signal })).toBeUndefined();

    // get locator 非法或缺失
    const badLocator: SkillCandidate = { ...gamma, locator: { file: 123 } };
    expect(await provider.get(badLocator, {})).toBeUndefined();
    const noLocator: SkillCandidate = { ...gamma, locator: undefined };
    expect(await provider.get(noLocator, {})).toBeUndefined();

    // get 缓存未命中
    const unknownFile: SkillCandidate = { ...gamma, locator: { file: "/does/not/exist/SKILL.md" } };
    expect(await provider.get(unknownFile, {})).toBeUndefined();

    // get 在 await catalog() 期间中止
    const inFlightGetDir = makeTempDir("nf-skills-get-abort-");
    const deltaFile = writeSkill(
      inFlightGetDir,
      "delta",
      ["---", "name: delta", "description: Delta desc", "---", "Delta body"].join("\n"),
    );
    const providerDelta = createAssetSkillProvider(inFlightGetDir);
    const getAc = new AbortController();
    const fakeCandidate: SkillCandidate = {
      ...gamma,
      name: "delta",
      path: deltaFile,
      locator: { file: deltaFile },
    };
    const getPending = providerDelta.get(fakeCandidate, { signal: getAc.signal });
    getAc.abort();
    expect(await getPending).toBeUndefined();
  });
});

describe("preset.ts", () => {
  it("computes nanoFlowEntryUrl relative to moduleUrl", () => {
    expect(nanoFlowEntryUrl("file:///opt/pkg/dist/preset.mjs")).toBe(
      "file:///opt/pkg/dist/index.mjs",
    );
  });

  it("builds Nano Flow preset without compaction-bridge or command-compact", () => {
    const entryUrl = "file:///opt/pkg/dist/index.mjs";
    const preset = createNanoFlowPreset(entryUrl);

    expect(preset.id).toBe(NANO_FLOW_PRESET_ID);
    expect(preset.name).toBe("Nano Flow");
    expect(preset.order).toBe(2);

    const flatten = (
      rows: readonly { readonly id: string; readonly name: string; readonly config?: unknown }[],
    ) => {
      const out: Array<{ readonly id: string; readonly name: string; readonly config?: unknown }> =
        [];
      for (const r of rows) {
        out.push(r);
        if (Array.isArray(r.config)) {
          for (const child of r.config) out.push(child);
        }
      }
      return out;
    };

    const all = flatten(preset.plugins);
    const allNames = all.map((p) => p.name);
    const allIds = all.map((p) => p.id);

    // 确认无 compaction-bridge 二次挂载且不暴露 /compact
    expect(allNames.some((n) => n.includes("compaction-bridge"))).toBe(false);
    expect(allIds.some((id) => id.includes("compaction-bridge"))).toBe(false);
    expect(allNames.some((n) => n.includes("command-compact"))).toBe(false);

    // compaction 隔离组仅含 compaction-basic(auto: false)
    const compGroup = preset.plugins.find((p) => p.id === "compaction");
    expect(compGroup).toEqual({
      id: "compaction",
      name: "cordis:group",
      group: true,
      isolate: { compaction: true },
      config: [
        {
          id: "compaction-basic",
          name: "@deepseek-ai/dsh-compaction-basic",
          config: { auto: false },
        },
      ],
    });

    // nano-flow 自身入口配置
    const nfPlugin = preset.plugins.find((p) => p.id === "nano-flow");
    expect(nfPlugin).toEqual({
      id: "nano-flow",
      name: entryUrl,
      config: { nanoFlowOnly: true },
    });

    // PTC 执行器与 present / delegation 组
    expect(allNames).toContain("@deepseek-ai/dsh-tool-executor-ptc");
    expect(preset.plugins.find((p) => p.id === "present")?.name).toBe(
      "@deepseek-ai/dsh-tool-present",
    );
    const delegation = preset.plugins.find((p) => p.id === "delegation");
    expect(delegation?.isolate).toEqual({ workflowEngine: true });
    expect(Array.isArray(delegation?.config)).toBe(true);
  });

  it("toggles tool-bash and tool-pwsh based on process.platform", () => {
    const origDesc = Object.getOwnPropertyDescriptor(process, "platform");
    try {
      Object.defineProperty(process, "platform", { value: "win32", configurable: true });
      const winPreset = createNanoFlowPreset("file:///index.mjs");
      expect(winPreset.plugins.find((p) => p.id === "tool-bash")?.disabled).toBe(true);
      expect(winPreset.plugins.find((p) => p.id === "tool-pwsh")?.disabled).toBe(false);

      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      const linuxPreset = createNanoFlowPreset("file:///index.mjs");
      expect(linuxPreset.plugins.find((p) => p.id === "tool-bash")?.disabled).toBe(false);
      expect(linuxPreset.plugins.find((p) => p.id === "tool-pwsh")?.disabled).toBe(true);
    } finally {
      if (origDesc) Object.defineProperty(process, "platform", origDesc);
    }
  });
});

describe("plugin.ts", () => {
  type PromptEntry = {
    name: string;
    order: number;
    text: (c: { agent?: unknown }) => string;
    interpolate: false;
  };
  type HostTool = {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    output: {
      schema: { type: string };
      render: (args: unknown, val: unknown) => Array<{ type: string; text: string }>;
    };
    execute: (args: unknown, exec: { signal: AbortSignal; agent?: unknown }) => Promise<string>;
  };

  const makeMockCtx = (opts: {
    withTools?: boolean;
    withPrompt?: boolean;
    withContext?: boolean;
    workingDirectory?: { ensure(agent: unknown, signal?: AbortSignal): Promise<string> };
    facade?: ToolkitNanoFlowFacade;
  }) => {
    const registeredTools: HostTool[] = [];
    const sections: PromptEntry[] = [];
    const contexts: PromptEntry[] = [];
    const skillFactories: Array<() => SkillProvider> = [];
    const listeners = new Map<string, Array<(a: unknown, b: unknown) => unknown>>();
    const effectCleanups: Array<() => void> = [];
    const disposerCalls: string[] = [];
    const warnings: string[] = [];

    const toolsService = {
      register: (def: unknown) => {
        const tool = def as HostTool;
        registeredTools.push(tool);
        return () => disposerCalls.push("tool:" + tool.name);
      },
    };
    const systemPromptService = {
      section: (entry: PromptEntry) => {
        sections.push(entry);
        return () => disposerCalls.push("section:" + entry.name);
      },
      ...(opts.withContext !== false && {
        context: (entry: PromptEntry) => {
          contexts.push(entry);
          return () => disposerCalls.push("context:" + entry.name);
        },
      }),
    };

    const servicesMap: Record<string, unknown> = {
      ...(opts.withTools !== false && { tools: toolsService }),
      ...(opts.withPrompt !== false && { systemPrompt: systemPromptService }),
      ...(opts.workingDirectory && { workingDirectory: opts.workingDirectory }),
      ...(opts.facade && { [NANO_FLOW_SERVICE]: opts.facade }),
    };

    const ctxObj = {
      get: (key: string) => servicesMap[key],
      logger: { warn: (m: string) => warnings.push(m) },
      on: (event: string, handler: (a: unknown, b: unknown) => unknown) => {
        const arr = listeners.get(event) ?? [];
        arr.push(handler);
        listeners.set(event, arr);
        return () => disposerCalls.push("on:" + event);
      },
      skills: {
        registerProvider: (factory: () => SkillProvider) => {
          skillFactories.push(factory);
          return () => disposerCalls.push("skill-provider");
        },
      },
      effect: (fn: () => () => void) => {
        effectCleanups.push(fn());
      },
      inject: (_deps: readonly string[], cb: (c: Context) => void) => {
        cb(ctxObj as unknown as Context);
      },
    };

    return {
      ctx: ctxObj as unknown as Context,
      registeredTools,
      sections,
      contexts,
      skillFactories,
      listeners,
      effectCleanups,
      disposerCalls,
      warnings,
    };
  };

  it("skips mount when tools or systemPrompt service is unavailable", () => {
    const noTools = makeMockCtx({ withTools: false });
    applyNanoFlow(noTools.ctx, {});
    expect(noTools.sections).toHaveLength(0);
    expect(noTools.registeredTools).toHaveLength(0);

    const noPrompt = makeMockCtx({ withPrompt: false });
    applyNanoFlow(noPrompt.ctx, {});
    expect(noPrompt.registeredTools).toHaveLength(0);
  });

  it("registers 4 tools, skill provider, prompt section with mtimeMs cache, turn counter, and disposes cleanly", async () => {
    const ws = makeTempDir("nf-plugin-ws-");
    const domainsDir = join(ws, NANO_FLOW_DOMAIN_ROOT);
    mkdirSync(domainsDir, { recursive: true });
    const guidePath = join(domainsDir, "GUIDE.md");

    const rebindSpy = vi.fn(async () => {});
    const facade: ToolkitNanoFlowFacade = {
      settings: () => DEFAULT_NANO_FLOW_SETTINGS,
      rebindSession: rebindSpy,
    };

    const mock = makeMockCtx({ facade });
    applyNanoFlow(mock.ctx, { workspace: ws });

    // 1. 注册了 4 个工具
    expect(mock.registeredTools.map((t) => t.name)).toEqual([
      "nano_flow_create",
      "nano_flow_bind",
      "nano_flow_check",
      "nano_flow_dream",
    ]);
    for (const tool of mock.registeredTools) {
      expect(tool.output.schema).toEqual({ type: "string" });
      expect(tool.output.render({}, "结果文本")).toEqual([{ type: "text", text: "结果文本" }]);
    }

    // 2. 技能提供者工厂可用
    expect(mock.skillFactories).toHaveLength(1);
    expect(mock.skillFactories[0]!().name).toBe("nano-flow-assets");

    // 3. systemPrompt section 按 mtimeMs 缓存与刷新 GUIDE.md
    expect(mock.sections).toHaveLength(1);
    const sec = mock.sections[0]!;
    expect(sec.name).toBe(PROMPT_SECTION);
    expect(sec.order).toBe(1);
    expect(sec.interpolate).toBe(false);

    // GUIDE.md 不存在 -> 仅返回固定提示词
    const fixedOnly = sec.text({});
    expect(fixedOnly).toContain("# Nano Flow");
    expect(fixedOnly).not.toContain("GUIDE_V1");

    // 写入空白 GUIDE.md -> 仍返回固定提示词
    writeFileSync(guidePath, "   \n\t  ", "utf8");
    const blankMtime = statSync(guidePath).mtimeMs;
    expect(sec.text({})).toBe(fixedOnly);

    // 写入内容并推进 mtimeMs -> 刷新为 fixed + guide
    writeFileSync(guidePath, "# GUIDE_V1\n内容一\n", "utf8");
    const t1 = new Date(blankMtime + 2000);
    utimesSync(guidePath, t1, t1);
    const v1 = sec.text({});
    expect(v1).toBe(fixedOnly + "\n\n# GUIDE_V1\n内容一");

    // 改写文件但保持原 mtimeMs 与相同 size -> 命中缓存返回旧文本
    const exactT1 = statSync(guidePath).mtime;
    writeFileSync(guidePath, "# GUIDE_V1\n内容九\n", "utf8");
    utimesSync(guidePath, exactT1, exactT1);
    expect(sec.text({})).toBe(v1);

    // 保持原 mtimeMs 但改变 size -> 缓存失效，读出新内容
    writeFileSync(guidePath, "# GUIDE_SAME_MTIME_DIFF_SIZE", "utf8");
    utimesSync(guidePath, exactT1, exactT1);
    expect(sec.text({})).toBe(fixedOnly + "\n\n# GUIDE_SAME_MTIME_DIFF_SIZE");

    // 删除 GUIDE.md -> 清缓存并回落固定提示词；随后以原 mtime/size 重建新内容不会命中已删旧缓存
    const beforeDelStat = statSync(guidePath);
    rmSync(guidePath);
    expect(sec.text({})).toBe(fixedOnly);
    writeFileSync(guidePath, "# GUIDE_RECREATED_SAME_SIZE!", "utf8");
    expect(statSync(guidePath).size).toBe(beforeDelStat.size);
    utimesSync(guidePath, beforeDelStat.mtime, beforeDelStat.mtime);
    expect(sec.text({})).toBe(fixedOnly + "\n\n# GUIDE_RECREATED_SAME_SIZE!");

    // 推进 mtimeMs -> 缓存失效，重新读盘
    const t2 = new Date(exactT1.getTime() + 4000);
    writeFileSync(guidePath, "# GUIDE_V2\n内容二", "utf8");
    utimesSync(guidePath, t2, t2);
    expect(sec.text({})).toBe(fixedOnly + "\n\n# GUIDE_V2\n内容二");

    // 4. nano-flow:input 上下文与 agent/pre-step 轮次计数
    expect(mock.contexts).toHaveLength(1);
    const userCtx = mock.contexts[0]!;
    expect(userCtx.name).toBe(USER_CONTEXT_NAME);
    expect(userCtx.order).toBe(USER_CONTEXT_ORDER);
    expect(userCtx.interpolate).toBe(false);

    const agent = { session: { id: "sess-1", header: { cwd: ws } } };
    const baseUser = userCtx.text({ agent });
    expect(baseUser).toContain("处理用户输入时");
    expect(baseUser).not.toContain("<!-- nano-flow turn");
    expect(userCtx.text({ agent: "not-record" })).toBe(baseUser);

    const preStep = mock.listeners.get("agent/pre-step")?.[0];
    expect(preStep).toBeDefined();

    // step=1 更新轮次并透传 next() 返回值
    const nextRes = await preStep!({ step: 1, turn: 3, agent }, async () => "next-ok");
    expect(nextRes).toBe("next-ok");
    expect(userCtx.text({ agent })).toBe(baseUser + "\n\n<!-- nano-flow turn 3 -->");

    // step=2 不覆盖轮次；非函数 next 返回 undefined
    expect(await preStep!({ step: 2, turn: 99, agent }, undefined)).toBeUndefined();
    expect(userCtx.text({ agent })).toBe(baseUser + "\n\n<!-- nano-flow turn 3 -->");

    // 再次 step=1 推进到新轮次
    await preStep!({ step: 1, turn: 4, agent }, async () => undefined);
    expect(userCtx.text({ agent })).toBe(baseUser + "\n\n<!-- nano-flow turn 4 -->");

    // 5. 卸载清理所有 disposers
    expect(mock.effectCleanups).toHaveLength(1);
    mock.effectCleanups[0]!();
    expect(mock.disposerCalls).toEqual(
      expect.arrayContaining([
        "section:" + PROMPT_SECTION,
        "context:" + USER_CONTEXT_NAME,
        "tool:nano_flow_create",
        "tool:nano_flow_bind",
        "tool:nano_flow_check",
        "tool:nano_flow_dream",
        "skill-provider",
        "on:agent/pre-step",
      ]),
    );
  });

  it("resolves tool cwd via workingDirectory.ensure, warns on failure, and supports omitted sp.context", async () => {
    const wsFromWd = makeTempDir("nf-plugin-wd-");
    const wsFromHeader = makeTempDir("nf-plugin-hdr-");
    mkdirSync(join(wsFromHeader, NANO_FLOW_DOMAIN_ROOT), { recursive: true });
    writeFileSync(join(wsFromHeader, NANO_FLOW_DOMAIN_ROOT, "GUIDE.md"), "HEADER_GUIDE", "utf8");

    const rebindSpy = vi.fn(async () => {});
    const facade: ToolkitNanoFlowFacade = {
      settings: () => DEFAULT_NANO_FLOW_SETTINGS,
      rebindSession: rebindSpy,
    };

    const ensureSpy = vi.fn(async () => wsFromWd);
    const mock = makeMockCtx({
      withContext: false,
      workingDirectory: { ensure: ensureSpy },
      facade,
    });
    applyNanoFlow(mock.ctx, {});

    // sp.context 缺失时不注册 user context
    expect(mock.contexts).toHaveLength(0);

    // GUIDE.md 在未传 cfg.workspace 时回落读取 agent.session.header.cwd
    const agentWithHeader = { session: { id: "s-42", header: { cwd: wsFromHeader } } };
    expect(mock.sections[0]!.text({ agent: agentWithHeader })).toContain("HEADER_GUIDE");

    const createTool = mock.registeredTools.find((t) => t.name === "nano_flow_create")!;
    const bindTool = mock.registeredTools.find((t) => t.name === "nano_flow_bind")!;
    const ac = new AbortController();

    // 1. workingDirectory.ensure 成功返回目录
    const createOut = await createTool.execute(
      { kind: "plan", domain: "demo", name: "2026-12-01-测试计划" },
      { signal: ac.signal, agent: agentWithHeader },
    );
    expect(ensureSpy).toHaveBeenCalledWith(agentWithHeader, ac.signal);
    expect(createOut).toContain("已创建 Plan: demo/active/2026-12-01-测试计划");

    // 2. bind 工具收到 wd 返回的目录与 sessionId
    await bindTool.execute(
      { plan: "2026-12-01-测试计划" },
      { signal: ac.signal, agent: agentWithHeader },
    );
    expect(rebindSpy).toHaveBeenCalledWith(
      "s-42",
      join(wsFromWd, NANO_FLOW_DOMAIN_ROOT, "demo", "plans", "active", "2026-12-01-测试计划"),
      wsFromWd,
    );

    // 3. workingDirectory.ensure 抛错时打 warn 并回落到 session.header.cwd
    ensureSpy.mockRejectedValueOnce(new Error("wd boom"));
    const headerCreateOut = await createTool.execute(
      { kind: "domain", domain: "hdr-domain" },
      { signal: ac.signal, agent: agentWithHeader },
    );
    expect(mock.warnings.some((w) => w.includes("wd boom"))).toBe(true);
    expect(headerCreateOut).toContain("已创建/检查 domain: hdr-domain");
    expect(
      statSync(join(wsFromHeader, NANO_FLOW_DOMAIN_ROOT, "hdr-domain", "CONTEXT.md")).isFile(),
    ).toBe(true);
  });
});
