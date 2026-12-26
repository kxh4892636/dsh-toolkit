import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { Context } from "@deepseek-ai/cordis";
import type { Agent, PreStepDecision } from "@deepseek-ai/dsh-agent";
import type { SkillCandidate, SkillProvider } from "@deepseek-ai/dsh-skill";
import type { AssembleContext, PromptSection } from "@deepseek-ai/dsh-system-prompt";
import type { ToolDefinition as HostTool, ToolRunContext } from "@deepseek-ai/dsh-tools";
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
import { isPlanId, readPlanId } from "./workspace.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const makeWorkspace = (): string => {
  const ws = makeTempDir("nf-workspace-");
  mkdirSync(join(ws, ".agents"));
  writeFileSync(join(ws, ".agents", "nano-flow.json"), "{}");
  return ws;
};

const withDream = (text: string): string =>
  `项目规则\n<!-- DREAM START -->\n${text}\n<!-- DREAM END -->\n其他指令`;

const stripMarkdownFences = (text: string): string => {
  const kept: string[] = [];
  let fence: { char: string; length: number } | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open && !(open[1]!.startsWith("`") && open[2]!.includes("`"))) {
        fence = { char: open[1]![0]!, length: open[1]!.length };
        continue;
      }
      kept.push(line);
      continue;
    }
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
    if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) {
      fence = undefined;
    }
  }
  return kept.join("\n");
};

const findBrokenSkillLinks = (skillsDir: string): { checked: number; broken: string[] } => {
  const markdownFiles: string[] = [];
  const collect = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (entry.name.endsWith(".md")) markdownFiles.push(full);
    }
  };
  for (const entry of readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith("kxh-")) {
      collect(join(skillsDir, entry.name));
    }
  }

  const broken: string[] = [];
  let checked = 0;
  for (const file of markdownFiles) {
    const text = stripMarkdownFences(readFileSync(file, "utf8")).replace(/`[^`\n]*`/g, "");
    for (const match of text.matchAll(/\[[^\]]*\]\(([^)\n]+)\)/g)) {
      let target = match[1]!.trim();
      if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
      target = target.split(/\s+["']/)[0]!;
      if (/^(?:https?:|mailto:|#)/i.test(target)) continue;
      if (/[<>]|\{\{|\$\{|\.\.\./.test(target)) continue;
      const pathPart = decodeURIComponent(target.split(/[?#]/)[0]!);
      if (!pathPart) continue;
      checked++;
      if (!existsSync(resolve(dirname(file), pathPart))) {
        broken.push(`${relative(skillsDir, file)} -> ${target}`);
      }
    }
  }
  return { checked, broken };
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
    const ws = makeWorkspace();
    const nested = join(ws, "src");
    mkdirSync(nested);
    expect(resolveWorkspace(nested)).toBe(ws);
    expect(resolveDomainsDir(nested)).toBe(join(ws, ".agents", "skills"));
    expect(resolveDomainsDir(ws, "custom/domains")).toBe(join(ws, "custom/domains"));

    const realAssets = resolveAssetsRoot();
    expect(skillsDirAsset(realAssets)).toBe(join(realAssets, "skills"));
    const sysPrompt = readPromptAsset(realAssets, "system.md");
    expect(sysPrompt).toContain("# Nano Flow");
    expect(sysPrompt).toContain("按领域功能垂直划分子目录");
    expect(sysPrompt).toContain("不按 `reference/`、`scripts/` 做水平分层");
    expect(sysPrompt).toContain("nano_flow_check");
    expect(sysPrompt).toContain(".agents/skills/domain-<slug>/");
    expect(sysPrompt).toContain(".agents/plans/{active,reference,backup}/");
    const userPrompt = readPromptAsset(realAssets, "user.md");
    expect(userPrompt).toContain("`provider`");
    expect(userPrompt).toContain("`model`");
    expect(userPrompt).toContain("`reasoning_effort`");
    expect(userPrompt).toContain("ISO 24495-1:2023 plain language");
    for (const effort of ["low", "medium", "high", "max"]) {
      expect(userPrompt).toContain(`\`${effort}\``);
    }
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
    const planId = "37968de5-6f2a-4dcd-839f-cabe5e26005c";
    await rt.rebindSession("s1", planId, "/tmp/ws");
    expect(rebindSpy).toHaveBeenCalledWith("s1", planId, "/tmp/ws");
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
    await expect(rtFallback.rebindSession("s1", planId, "/w")).rejects.toThrow(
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

  it.each([
    ["code-spec", true],
    ["compress-notes", true],
    ["dream", true],
    ["kxh-flow", true],
    ["kaizen", true],
    ["learning", true],
    ["pretty-doc", true],
    ["in-your-own-words", false],
    ["ponytail-audit", false],
    ["reframe", false],
    ["sharpen", false],
    ["show-me", false],
  ] as const)(
    "lists and loads bundled skill %s with modelInvocable=%s and user invocation enabled",
    async (name: string, modelInvocable: boolean): Promise<void> => {
      const provider = createAssetSkillProvider(skillsDirAsset(resolveAssetsRoot()));
      const result = await provider.list({});
      const candidates = "candidates" in result ? result.candidates : result;
      const candidate = candidates.find((skill: SkillCandidate): boolean => skill.name === name);
      const invocation = { modelInvocable, userInvocable: true };
      expect(candidate).toMatchObject({ invocation });
      expect(await provider.get(candidate!, {})).toMatchObject({
        name,
        invocation,
        content: expect.stringMatching(/\S/),
      });
    },
  );

  it("kxh-* skill markdown relative links resolve to existing files", () => {
    const { checked, broken } = findBrokenSkillLinks(skillsDirAsset(resolveAssetsRoot()));
    expect(checked).toBeGreaterThan(0);
    expect(broken).toEqual([]);
  });

  it("skips fenced code and third-party links while reporting broken kxh-* body links", () => {
    const skillsDir = makeTempDir("nf-skill-links-fence-");
    const skillDir = join(skillsDir, "kxh-fixture");
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, "NOTE.md"), "# Note\n", "utf8");
    writeFileSync(
      join(skillDir, "SKILL.md"),
      [
        "---",
        "name: kxh-fixture",
        "description: Fixture skill",
        "---",
        "[ok](NOTE.md)",
        "````markdown",
        "```",
        "[fake](missing-inside.md)",
        "```",
        "````",
        "[broken](missing-outside.md)",
      ].join("\n"),
      "utf8",
    );
    const thirdParty = join(skillsDir, "third-party");
    mkdirSync(thirdParty, { recursive: true });
    writeFileSync(join(thirdParty, "SKILL.md"), "[ignored](missing-third-party.md)", "utf8");

    const { checked, broken } = findBrokenSkillLinks(skillsDir);
    expect(checked).toBeGreaterThan(0);
    expect(broken).toEqual([`${join("kxh-fixture", "SKILL.md")} -> missing-outside.md`]);
  });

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

    const all = preset.plugins.flatMap((row) =>
      Array.isArray(row.config) ? ([row, ...row.config] as typeof preset.plugins) : [row],
    );
    const allNames = all.map((p) => p.name);
    const allIds = all.map((p) => p.id);

    // 确认无 compaction-bridge 二次挂载且不暴露 /compact
    expect(allNames.some((n) => n.includes("compaction-bridge"))).toBe(false);
    expect(allIds.some((id) => id?.includes("compaction-bridge"))).toBe(false);
    expect(allNames.some((n) => n.includes("command-compact"))).toBe(false);

    // compaction 隔离组仅含 compaction-basic(auto: false, thresholdRatio: 0.4, retainRatio: 0.13)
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
          config: { auto: false, thresholdRatio: 0.4, retainRatio: 0.13 },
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

    // PTC 注册表与 present / delegation 组
    expect(allNames).toContain("@deepseek-ai/dsh-tool-registry-ptc");
    // goal 命令与模型工具，与 DSH 内置 ptc 预设一致
    expect(preset.plugins.find((p) => p.id === "command-goal")).toEqual({
      id: "command-goal",
      name: "@deepseek-ai/dsh-command-goal",
    });
    expect(preset.plugins.find((p) => p.id === "tool-goal")).toEqual({
      id: "tool-goal",
      name: "@deepseek-ai/dsh-tool-goal",
    });
    expect(preset.plugins.find((p) => p.id === "present")?.name).toBe(
      "@deepseek-ai/dsh-tool-present",
    );
    // 禁用 DSH 自带 ask_user_question
    expect(preset.plugins.find((p) => p.id === "tool-ask-user")?.disabled).toBe(true);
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
  type PromptEntry = PromptSection & { text: (c: AssembleContext) => string };
  const makeMockCtx = (cwd: string) => {
    const registeredTools: HostTool[] = [];
    const sections: PromptEntry[] = [];
    const contexts: PromptEntry[] = [];
    const skillFactories: Array<() => SkillProvider> = [];
    const rebindSession = vi.fn(async () => {});
    const facade: ToolkitNanoFlowFacade = {
      settings: () => DEFAULT_NANO_FLOW_SETTINGS,
      rebindSession,
    };
    const ensure = vi.fn(async () => cwd);
    const turnBoundaryOf = vi.fn(() => ({ lastTurn: 0 }));
    const ctx = {
      get: (key: string) => (key === NANO_FLOW_SERVICE ? facade : undefined),
      tools: { register: (tool: HostTool) => registeredTools.push(tool) },
      systemPrompt: {
        section: (entry: PromptEntry) => sections.push(entry),
        context: (entry: PromptEntry) => contexts.push(entry),
      },
      agents: { turnBoundaryOf },
      workingDirectory: { get: () => cwd, ensure, host: () => undefined },
      skills: { registerProvider: (factory: () => SkillProvider) => skillFactories.push(factory) },
      logger: { warn: vi.fn() },
      on: vi.fn(() => vi.fn()),
      inject: (_deps: readonly string[], cb: (c: Context) => void) => cb(ctx),
    } as unknown as Context;
    return {
      ctx,
      registeredTools,
      sections,
      contexts,
      skillFactories,
      rebindSession,
      ensure,
      turnBoundaryOf,
    };
  };

  const makePreStepHost = (options: { readonly provideAgentPresets?: boolean } = {}) => {
    const ctx = new Context();
    const registeredTools: HostTool[] = [];
    const serviceFor = vi.fn((_agent: unknown, _name: string): unknown => undefined);
    const warn = vi.spyOn(ctx.logger, "warn").mockImplementation(() => {});
    ctx.provide("tools", {
      register: (tool: HostTool) => {
        registeredTools.push(tool);
        return () => {};
      },
    });
    ctx.provide("systemPrompt", { section: () => () => {}, context: () => () => {} });
    ctx.provide("workingDirectory", {
      get: () => "/tmp/nf-pre-step",
      ensure: async () => "/tmp/nf-pre-step",
      host: () => undefined,
    });
    ctx.provide("agents", { turnBoundaryOf: () => ({ lastTurn: 0 }) });
    ctx.provide("skills", { registerProvider: () => () => {} });
    if (options.provideAgentPresets !== false) ctx.provide("agentPresets", { serviceFor });
    return { ctx, registeredTools, serviceFor, warn };
  };

  const mountPreStepPlugin = async (ctx: Context, registeredTools: HostTool[]) => {
    const before = registeredTools.length;
    const host = ctx.plugin((c: Context) => {
      applyNanoFlow(c, {});
    });
    await host;
    await vi.waitFor(() => expect(registeredTools.length).toBe(before + 4));
    return host;
  };

  const makeAgent = (header: { origin?: string; delegationDepth?: number }): Agent =>
    ({ ctx: {} as Context, session: { header } }) as unknown as Agent;

  const emitPreStep = (
    ctx: Context,
    agent: Agent,
    signal: AbortSignal,
    next: () => Promise<PreStepDecision>,
  ): Promise<PreStepDecision> =>
    ctx.waterfall(
      "agent/pre-step",
      {
        agent,
        messages: [],
        turn: 1,
        step: 1,
        signal,
        modelSelection: { provider: "test", model: "test" },
      },
      next,
    );

  it("registers four tools, bundled skills and both prompt entries", () => {
    const ws = makeTempDir("nf-plugin-ws-");
    const mock = makeMockCtx(ws);
    applyNanoFlow(mock.ctx, {});
    expect(mock.registeredTools.map((t) => t.name)).toEqual([
      "nano_flow_create",
      "nano_flow_bind",
      "nano_flow_check",
      "nano_flow_dream",
    ]);
    expect(mock.registeredTools[0]!.parameters).toMatchObject({
      properties: { kind: { enum: ["domain", "plan", "note"] }, plan: { type: "string" } },
    });
    expect(mock.registeredTools[1]!.parameters).toMatchObject({ required: ["plan"] });
    for (const tool of mock.registeredTools) {
      expect(tool.output.schema).toEqual({ type: "string" });
      expect(tool.output.render({}, "结果文本")).toEqual([{ type: "text", text: "结果文本" }]);
    }

    expect(mock.skillFactories).toHaveLength(1);
    expect(mock.skillFactories[0]!().name).toBe("nano-flow-assets");
  });

  it("caches only the root DREAM block by mtime and size in the configured workspace", () => {
    const ws = makeWorkspace();
    const agents = join(ws, "AGENTS.md");
    const mock = makeMockCtx(makeTempDir("nf-other-"));
    applyNanoFlow(mock.ctx, { workspace: ws });
    expect(mock.sections).toHaveLength(1);
    const sec = mock.sections[0]!;
    expect(sec.name).toBe(PROMPT_SECTION);
    expect(sec.order).toBe(1);
    expect(sec.interpolate).toBe(false);

    // AGENTS.md 不存在 -> 仅返回固定提示词
    const fixedOnly = sec.text({});
    expect(fixedOnly).toContain("# Nano Flow");
    expect(fixedOnly).not.toContain("DREAM_V1");

    // 写入空白 AGENTS.md -> 仍返回固定提示词
    writeFileSync(agents, "   \n\t  ", "utf8");
    const blankMtime = statSync(agents).mtimeMs;
    expect(sec.text({})).toBe(fixedOnly);

    // 写入内容并推进 mtimeMs -> 刷新为 fixed + dream
    writeFileSync(agents, withDream("# DREAM_V1\n内容一\n"));
    const t1 = new Date(blankMtime + 2000);
    utimesSync(agents, t1, t1);
    const v1 = sec.text({});
    expect(v1).toBe(fixedOnly + "\n\n# DREAM_V1\n内容一");

    // 改写文件但保持原 mtimeMs 与相同 size -> 命中缓存返回旧文本
    const exactT1 = statSync(agents).mtime;
    writeFileSync(agents, withDream("# DREAM_V1\n内容九\n"));
    utimesSync(agents, exactT1, exactT1);
    expect(sec.text({})).toBe(v1);

    // 保持原 mtimeMs 但改变 size -> 缓存失效，读出新内容
    writeFileSync(agents, withDream("# DREAM_SAME_MTIME_DIFF_SIZE"));
    utimesSync(agents, exactT1, exactT1);
    expect(sec.text({})).toBe(fixedOnly + "\n\n# DREAM_SAME_MTIME_DIFF_SIZE");

    // 删除 AGENTS.md -> 清缓存并回落固定提示词；随后以原 mtime/size 重建新内容不会命中已删旧缓存
    const beforeDelStat = statSync(agents);
    rmSync(agents);
    expect(sec.text({})).toBe(fixedOnly);
    writeFileSync(agents, withDream("# DREAM_RECREATED_SAME_SIZE!"));
    expect(statSync(agents).size).toBe(beforeDelStat.size);
    utimesSync(agents, beforeDelStat.mtime, beforeDelStat.mtime);
    expect(sec.text({})).toBe(fixedOnly + "\n\n# DREAM_RECREATED_SAME_SIZE!");

    // 推进 mtimeMs -> 缓存失效，重新读盘
    const t2 = new Date(exactT1.getTime() + 4000);
    writeFileSync(agents, withDream("# DREAM_V2\n内容二"));
    utimesSync(agents, t2, t2);
    expect(sec.text({})).toBe(fixedOnly + "\n\n# DREAM_V2\n内容二");

    writeFileSync(agents, "<!-- DREAM START -->\n缺失结束标记");
    expect(sec.text({})).toBe(fixedOnly);
    writeFileSync(agents, withDream("重复") + "\n" + withDream("第二块"));
    expect(sec.text({})).toBe(fixedOnly);
    rmSync(agents);
    mkdirSync(agents);
    expect(sec.text({})).toBe(fixedOnly);
  });

  it("uses the current turn projection when assembling the input context", () => {
    const mock = makeMockCtx(makeTempDir("nf-turn-"));
    applyNanoFlow(mock.ctx, {});
    expect(mock.contexts).toHaveLength(1);
    const userCtx = mock.contexts[0]!;
    expect(userCtx.name).toBe(USER_CONTEXT_NAME);
    expect(userCtx.order).toBe(USER_CONTEXT_ORDER);
    expect(userCtx.interpolate).toBe(false);

    const session = { id: "sess-1" } as NonNullable<AssembleContext["session"]>;
    const baseUser = userCtx.text({});
    expect(baseUser).toBe(readPromptAsset(resolveAssetsRoot(), "user.md").trim());
    expect(userCtx.text({ session })).toBe(baseUser);
    mock.turnBoundaryOf.mockReturnValue({ lastTurn: 3 });
    expect(userCtx.text({ session })).toBe(baseUser + "\n\n<!-- nano-flow turn 3 -->");
    expect(mock.turnBoundaryOf).toHaveBeenCalledWith(session);
    mock.turnBoundaryOf.mockReturnValue({ lastTurn: 4 });
    expect(userCtx.text({ session })).toBe(baseUser + "\n\n<!-- nano-flow turn 4 -->");
  });

  it("reads DREAM and runs all four tools from the current nested session directory", async () => {
    const ws = makeWorkspace();
    const original = makeTempDir("nf-plugin-hdr-");
    const nested = join(ws, "src", "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(ws, "AGENTS.md"), withDream("CURRENT_DREAM"));
    const mock = makeMockCtx(nested);
    applyNanoFlow(mock.ctx, {});
    const exec = {
      signal: new AbortController().signal,
      agent: { session: { id: "s-42", header: { cwd: original } } },
    } as ToolRunContext;
    expect(mock.sections[0]!.text({ session: exec.agent!.session })).toContain("CURRENT_DREAM");
    const run = (name: string, args: unknown): Promise<unknown> =>
      mock.registeredTools.find((t) => t.name === "nano_flow_" + name)!.execute(args, exec);
    const domain = "demo";
    const plan = "2026-12-01-测试计划";
    await run("create", { kind: "domain", domain });
    expect(existsSync(join(ws, ".agents", "skills", "domain-demo", "SKILL.md"))).toBe(true);
    await expect(run("create", { kind: "plan", name: plan })).resolves.toContain(
      `已创建 Plan: active/${plan}`,
    );
    expect(mock.ensure).toHaveBeenCalledWith(exec.agent, exec.signal);
    const dir = join(ws, ".agents", "plans", "active", plan);
    const spec = join(dir, "spec.md");
    const id = readPlanId(spec);
    expect(isPlanId(id)).toBe(true);
    await expect(run("bind", { plan: id })).resolves.toContain(`已绑定 Plan（UUID ${id}）`);
    expect(mock.rebindSession).toHaveBeenCalledWith("s-42", id, ws);
    await run("create", { kind: "note", plan: id, title: "第一步" });
    expect(existsSync(join(dir, "001-第一步.md"))).toBe(true);
    await expect(run("check", { domain, plan: id })).resolves.toContain("领域文档校验通过");
    expect(readFileSync(join(dir, "notes_index.md"), "utf8")).toContain("001-第一步");
    const generated = readFileSync(spec, "utf8");
    expect(generated).toContain("001-第一步");
    await expect(
      run("dream", { action: "scan", statePath: join(ws, "state.json") }),
    ).resolves.toContain(ws);

    const edited = generated + "\n此处另有人工验收说明。\n";
    writeFileSync(spec, edited);
    await expect(run("check", { plan: id })).resolves.toContain("追踪 Note 含手写内容");
    expect(readFileSync(spec, "utf8")).toBe(edited);
    expect(mock.ensure).toHaveBeenCalledTimes(7);

    const host = vi
      .spyOn(mock.ctx.workingDirectory, "host")
      .mockReturnValue({ id: "remote", cwd: ws });
    expect(mock.sections[0]!.text({ session: exec.agent!.session })).not.toContain("CURRENT_DREAM");
    for (const tool of mock.registeredTools)
      await expect(tool.execute({}, exec)).rejects.toThrow("仅支持本地");
    expect(mock.ensure).toHaveBeenCalledTimes(7);
    host.mockRestore();
    mock.ensure.mockRejectedValueOnce(new Error("wd boom"));
    await expect(run("create", { domain })).rejects.toThrow("wd boom");
    expect(existsSync(join(original, NANO_FLOW_DOMAIN_ROOT))).toBe(false);
  });

  it("skips main sessions without resolving or invoking compaction and preserves next", async () => {
    const { ctx, registeredTools, serviceFor } = makePreStepHost();
    const host = await mountPreStepPlugin(ctx, registeredTools);
    try {
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      for (const header of [{}, { origin: "side" }, { delegationDepth: 0 }]) {
        await expect(
          emitPreStep(ctx, makeAgent(header), new AbortController().signal, next),
        ).resolves.toBe(decision);
      }
      expect(next).toHaveBeenCalledTimes(3);
      expect(next).toHaveBeenCalledWith();
      expect(serviceFor).not.toHaveBeenCalled();
    } finally {
      await host.dispose();
    }
  });

  it.each([
    ["origin=subagent", { origin: "subagent" }],
    ["delegationDepth=1", { delegationDepth: 1 }],
    ["origin and depth", { origin: "subagent", delegationDepth: 2 }],
  ] as const)("runs pressure compaction for %s before next", async (_label, header) => {
    const { ctx, registeredTools, serviceFor } = makePreStepHost();
    const host = await mountPreStepPlugin(ctx, registeredTools);
    try {
      const agent = makeAgent(header);
      const order: string[] = [];
      const compactIfNeeded = vi.fn(
        async (_agent: Agent, _trigger: string, _signal: AbortSignal): Promise<null> => {
          order.push("compact");
          return null;
        },
      );
      serviceFor.mockReturnValueOnce({ compactIfNeeded });
      const ac = new AbortController();
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => {
        order.push("next");
        return decision;
      });
      await expect(emitPreStep(ctx, agent, ac.signal, next)).resolves.toBe(decision);
      expect(order).toEqual(["compact", "next"]);
      expect(serviceFor).toHaveBeenCalledWith(agent, "compaction");
      expect(compactIfNeeded).toHaveBeenCalledTimes(1);
      expect(compactIfNeeded.mock.calls[0]?.[0]).toBe(agent);
      expect(compactIfNeeded.mock.calls[0]?.[1]).toBe("pressure");
      expect(compactIfNeeded.mock.calls[0]?.[2]).toBe(ac.signal);
      expect(next).toHaveBeenCalledWith();
    } finally {
      await host.dispose();
    }
  });

  it("resolves the compaction service per event from the event agent generation", async () => {
    const { ctx, registeredTools, serviceFor } = makePreStepHost();
    const host = await mountPreStepPlugin(ctx, registeredTools);
    try {
      const firstAgent = makeAgent({ origin: "subagent" });
      const secondAgent = makeAgent({ origin: "subagent", delegationDepth: 1 });
      const firstCompaction = vi.fn(async () => null);
      const secondCompaction = vi.fn(async () => null);
      const replacementCompaction = vi.fn(async () => null);
      serviceFor
        .mockReturnValueOnce({ compactIfNeeded: firstCompaction })
        .mockReturnValueOnce({ compactIfNeeded: secondCompaction })
        .mockReturnValueOnce({ compactIfNeeded: replacementCompaction });
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      const signal = new AbortController().signal;
      await emitPreStep(ctx, firstAgent, signal, next);
      await emitPreStep(ctx, secondAgent, signal, next);
      await emitPreStep(ctx, firstAgent, signal, next);
      expect(serviceFor.mock.calls).toEqual([
        [firstAgent, "compaction"],
        [secondAgent, "compaction"],
        [firstAgent, "compaction"],
      ]);
      expect(firstCompaction).toHaveBeenCalledTimes(1);
      expect(secondCompaction).toHaveBeenCalledTimes(1);
      expect(replacementCompaction).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledTimes(3);
    } finally {
      await host.dispose();
    }
  });

  it("passes aborted signals and missing compaction services through to next", async () => {
    const abortedHost = makePreStepHost();
    const abortedPlugin = await mountPreStepPlugin(abortedHost.ctx, abortedHost.registeredTools);
    try {
      const ac = new AbortController();
      ac.abort(new Error("already aborted"));
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      await expect(
        emitPreStep(abortedHost.ctx, makeAgent({ origin: "subagent" }), ac.signal, next),
      ).resolves.toBe(decision);
      expect(abortedHost.serviceFor).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledTimes(1);
    } finally {
      await abortedPlugin.dispose();
    }

    const missingHost = makePreStepHost({ provideAgentPresets: false });
    const missingPlugin = await mountPreStepPlugin(missingHost.ctx, missingHost.registeredTools);
    try {
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      await expect(
        emitPreStep(
          missingHost.ctx,
          makeAgent({ origin: "subagent" }),
          new AbortController().signal,
          next,
        ),
      ).resolves.toBe(decision);
      expect(next).toHaveBeenCalledTimes(1);
      const failingNext = vi.fn(async (): Promise<PreStepDecision> => {
        throw new Error("next boom");
      });
      await expect(
        emitPreStep(
          missingHost.ctx,
          makeAgent({ origin: "subagent" }),
          new AbortController().signal,
          failingNext,
        ),
      ).rejects.toThrow("next boom");
      expect(failingNext).toHaveBeenCalledTimes(1);
      expect(missingHost.warn).not.toHaveBeenCalled();
    } finally {
      await missingPlugin.dispose();
    }

    const undefinedHost = makePreStepHost();
    const undefinedPlugin = await mountPreStepPlugin(
      undefinedHost.ctx,
      undefinedHost.registeredTools,
    );
    try {
      undefinedHost.serviceFor
        .mockReturnValueOnce(undefined)
        .mockReturnValueOnce({ compactIfNeeded: "not-a-function" });
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      const signal = new AbortController().signal;
      for (let i = 0; i < 2; i += 1) {
        await expect(
          emitPreStep(undefinedHost.ctx, makeAgent({ origin: "subagent" }), signal, next),
        ).resolves.toBe(decision);
      }
      expect(undefinedHost.serviceFor).toHaveBeenCalledTimes(2);
      expect(next).toHaveBeenCalledTimes(2);
      expect(undefinedHost.warn).not.toHaveBeenCalled();
    } finally {
      await undefinedPlugin.dispose();
    }
  });

  it("awaits compactIfNeeded before next for both null and non-null results", async () => {
    const { ctx, registeredTools, serviceFor } = makePreStepHost();
    const host = await mountPreStepPlugin(ctx, registeredTools);
    try {
      const compactIfNeeded = vi.fn(async (): Promise<unknown> => null);
      serviceFor.mockReturnValue({ compactIfNeeded });
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      const agent = makeAgent({ origin: "subagent" });
      const signal = new AbortController().signal;
      let release!: (value: null) => void;
      compactIfNeeded.mockImplementationOnce(
        () =>
          new Promise<null>((resolve) => {
            release = resolve;
          }),
      );
      const pending = emitPreStep(ctx, agent, signal, next);
      expect(compactIfNeeded).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled();
      release(null);
      await expect(pending).resolves.toBe(decision);
      expect(next).toHaveBeenCalledTimes(1);
      expect(compactIfNeeded).toHaveBeenLastCalledWith(agent, "pressure", signal);

      compactIfNeeded.mockResolvedValueOnce({ shadowedSeqs: [] });
      await expect(emitPreStep(ctx, agent, signal, next)).resolves.toBe(decision);
      expect(next).toHaveBeenCalledTimes(2);
    } finally {
      await host.dispose();
    }
  });

  it("warns and still calls next when service resolution or compaction fails", async () => {
    const { ctx, registeredTools, serviceFor, warn } = makePreStepHost();
    const host = await mountPreStepPlugin(ctx, registeredTools);
    try {
      const agent = makeAgent({ origin: "subagent" });
      const ac = new AbortController();
      const decision: PreStepDecision = { kind: "enter", messages: [] };
      const next = vi.fn(async () => decision);
      serviceFor.mockImplementationOnce(() => {
        throw new Error("generation lookup failed");
      });
      await expect(emitPreStep(ctx, agent, ac.signal, next)).resolves.toBe(decision);
      expect(warn.mock.calls.at(-1)?.[0]).toContain("generation lookup failed");
      expect(warn.mock.calls.at(-1)?.[0]).toContain("continuing the turn");

      serviceFor.mockReturnValueOnce({
        compactIfNeeded: vi.fn().mockRejectedValueOnce(new Error("compact boom")),
      });
      await expect(emitPreStep(ctx, agent, ac.signal, next)).resolves.toBe(decision);
      expect(warn.mock.calls.at(-1)?.[0]).toContain("compact boom");

      serviceFor.mockReturnValueOnce({
        compactIfNeeded: vi.fn(async () => {
          ac.abort(new Error("turn aborted"));
          throw new Error("compaction aborted");
        }),
      });
      await expect(emitPreStep(ctx, agent, ac.signal, next)).resolves.toBe(decision);
      expect(warn.mock.calls.at(-1)?.[0]).toContain("compaction aborted");
      expect(next).toHaveBeenCalledTimes(3);
    } finally {
      await host.dispose();
    }
  });

  it("owns the pre-step listener by plugin effect lifecycle without leaks or duplicates", async () => {
    const { ctx, registeredTools, serviceFor } = makePreStepHost();
    const compactIfNeeded = vi.fn(async () => null);
    serviceFor.mockReturnValue({ compactIfNeeded });
    const agent = makeAgent({ origin: "subagent" });
    const decision: PreStepDecision = { kind: "enter", messages: [] };
    const next = vi.fn(async () => decision);
    const signal = new AbortController().signal;

    const first = await mountPreStepPlugin(ctx, registeredTools);
    await emitPreStep(ctx, agent, signal, next);
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    await first.dispose();
    await emitPreStep(ctx, agent, signal, next);
    expect(compactIfNeeded).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(2);

    const second = await mountPreStepPlugin(ctx, registeredTools);
    await emitPreStep(ctx, agent, signal, next);
    expect(compactIfNeeded).toHaveBeenCalledTimes(2);
    await second.dispose();
    await emitPreStep(ctx, agent, signal, next);
    expect(compactIfNeeded).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(4);
  });
});
