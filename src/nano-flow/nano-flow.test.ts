import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition as HostTool, ToolRunContext } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { PLAN_SESSION_SERVICE, type ToolkitPlanSessionFacade } from "../host/services.js";
import { applyNanoFlow, type NanoFlowPresetConfig } from "./plugin.js";
import { createNanoFlowPreset, nanoFlowEntryUrl, resolveAgentPresetSkillsDir } from "./preset.js";

const tempDirs: string[] = [];
const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

const pluginIds = (preset: ReturnType<typeof createNanoFlowPreset>): string[] =>
  preset.plugins.flatMap((row): string[] =>
    row.group && Array.isArray(row.config)
      ? (row.config as { id: string }[]).map((child) => child.id)
      : [row.id ?? ""],
  );

describe("nano-flow preset", () => {
  it("继承 PTC 默认组成，只裁掉旧缺席工具并启用自动压缩", () => {
    const preset = createNanoFlowPreset("file:///tmp/index.mjs", {
      nnfPath: "/opt/nnf.mjs",
      workspace: "/ws",
      agentPresetSkillsDir: "/dsh/agent-preset/skills",
    });
    expect(preset.id).toBe("nano-flow");
    expect(preset.name).toBe("Nano Flow");
    expect(preset.order).toBe(2);
    const ids = pluginIds(preset);
    for (const kept of [
      "persona",
      "agent-instructions",
      "time-context",
      "tool-bash",
      "tool-pwsh",
      "tool-fs",
      "tool-fs-search",
      "tool-jobs",
      "tool-schedule",
      "skill-filesystem",
      "tool-skill",
      "command-goal",
      "tool-goal",
      "compaction-basic",
      "command-compact",
      "tool-result-pruner",
      "tool-subagent-control",
      "tool-subagent",
      "tool-subagent-fork",
      "tool-web",
      "tool-registry-ptc",
      "present",
      "nano-flow",
    ])
      expect(ids).toContain(kept);
    for (const trimmed of [
      "tool-ask-user",
      "planning",
      "plan-mode",
      "tool-todo",
      "tool-document",
      "tool-plugin-manager",
      "tool-plugin-market",
      "workflow-ptc",
      "tool-workflow",
    ])
      expect(ids).not.toContain(trimmed);
    const persona = preset.plugins.find((r) => r.id === "persona");
    expect(persona?.config).toEqual({
      prefix: "You are a coding agent powered by the {{model}} model.",
    });
    const compaction = preset.plugins.find((r) => r.id === "compaction");
    expect(compaction?.isolate).toEqual({ compaction: true, toolResultPruner: true });
    const children =
      compaction && Array.isArray(compaction.config)
        ? (compaction.config as { id: string; name?: string; config?: unknown }[])
        : [];
    const basic = children.find((r) => r.id === "compaction-basic");
    expect(basic?.config).toEqual({ auto: true });
    const pruner = children.find((r) => r.id === "tool-result-pruner");
    expect(pruner?.name).toBe("@deepseek-ai/dsh-compaction-tool-result-pruner");
    const skills = preset.plugins.find((r) => r.id === "skill-filesystem");
    expect(skills?.config).toEqual({ customSkillDirs: ["/dsh/agent-preset/skills"] });
    const entry = preset.plugins.find((r) => r.id === "nano-flow");
    expect(entry?.name).toBe("file:///tmp/index.mjs");
    expect(entry?.config).toEqual({
      nanoFlowOnly: true,
      nnfPath: "/opt/nnf.mjs",
      workspace: "/ws",
    });
    expect(nanoFlowEntryUrl("file:///pkg/dist/index.mjs")).toBe("file:///pkg/dist/index.mjs");
  });

  it("缺少 agent-preset 技能目录时不写 customSkillDirs", () => {
    const preset = createNanoFlowPreset("file:///tmp/index.mjs", { agentPresetSkillsDir: "" });
    const skills = preset.plugins.find((r) => r.id === "skill-filesystem");
    expect(skills?.config).toBeUndefined();
  });

  it("从宿主入口（含 .bin 链接路径）解析 customSkillDirs", async () => {
    const root = await makeTempDir("dsh-tk-skills-");
    const pkgDir = join(root, "node_modules", "@deepseek-ai", "dsh-agent-preset");
    await mkdir(join(pkgDir, "skills"), { recursive: true });
    await writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh-agent-preset" }),
      "utf8",
    );
    const saved = process.argv[1];
    process.argv[1] = join(root, "node_modules", ".bin", "dsh");
    try {
      expect(resolveAgentPresetSkillsDir()).toBe(join(pkgDir, "skills"));
    } finally {
      if (saved !== undefined) process.argv[1] = saved;
    }
  });

  it("全局 bin 符号链接入口经 realpath 解析 customSkillDirs", async () => {
    const root = await makeTempDir("dsh-tk-skills-link-");
    const install = join(root, "install");
    const pkgDir = join(install, "node_modules", "@deepseek-ai", "dsh-agent-preset");
    const binDir = join(install, "node_modules", "@deepseek-ai", "dsh", "lib");
    await mkdir(join(pkgDir, "skills"), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(
      join(pkgDir, "package.json"),
      JSON.stringify({ name: "@deepseek-ai/dsh-agent-preset" }),
      "utf8",
    );
    const target = join(binDir, "bin.js");
    await writeFile(target, "", "utf8");
    const globalBin = join(root, "global-bin");
    await mkdir(globalBin, { recursive: true });
    const link = join(globalBin, "dsh");
    try {
      await symlink(target, link, "file");
    } catch {
      return;
    }
    const saved = process.argv[1];
    process.argv[1] = link;
    try {
      expect(resolveAgentPresetSkillsDir()).toBe(join(pkgDir, "skills"));
    } finally {
      if (saved !== undefined) process.argv[1] = saved;
    }
  });
});

type PluginHarness = {
  ctx: Context;
  tools: HostTool[];
  injectedDeps: string[][];
  disposers: Array<() => void>;
  facade: ToolkitPlanSessionFacade;
  workingDirectory: { host: (s: unknown) => unknown; ensure: () => Promise<string> };
};
const makeHarness = (
  opts: {
    logPath?: string | undefined;
    workspace?: string;
    remote?: boolean;
  } = {},
): PluginHarness => {
  const tools: HostTool[] = [];
  const disposers: Array<() => void> = [];
  const injectedDeps: string[][] = [];
  const facade: ToolkitPlanSessionFacade = {
    sessionLogPath: async () => opts.logPath,
  };
  const workingDirectory = {
    host: () => (opts.remote ? { id: "remote" } : undefined),
    ensure: async () => opts.workspace ?? "/ws",
  };
  const ctx = {
    inject: (deps: string[], cb: (c: Context) => void) => {
      injectedDeps.push([...deps]);
      cb(ctx as unknown as Context);
      return { dispose: async () => {} };
    },
    get: (key: string) => (key === PLAN_SESSION_SERVICE ? facade : undefined),
    tools: {
      register: (tool: HostTool) => {
        tools.push(tool);
        return vi.fn();
      },
    },
    workingDirectory,
    effect: (fn: () => (() => void) | void) => {
      const dispose = fn();
      if (typeof dispose === "function") disposers.push(dispose);
    },
  };
  return {
    ctx: ctx as unknown as Context,
    tools,
    injectedDeps,
    disposers,
    facade,
    workingDirectory,
  };
};

const writeFakeNnf = async (dir: string): Promise<string> => {
  const file = join(dir, "fake-nnf.mjs");
  const argvFile = join(dir, "argv.json");
  await writeFile(
    file,
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));`,
      "process.stdout.write(JSON.stringify({",
      '  bound: true, changed: true, action: "bind",',
      '  plan: { id: "p1", name: "2026-12-25-测试", path: ".agents/plans/active/2026-12-25-测试", lifecycle: "active" },',
      '  session: { agent: "dsh", sessionId: "sid-1" },',
      '  log: { path: "/logs/session.v4.jsonl.zstd", created: false }, warnings: [],',
      "}));",
    ].join("\n"),
    "utf8",
  );
  return file;
};

describe("nano-flow preset plugin", () => {
  it("仅在预设作用域注册 plan_bind，宿主注入 sessionId、logPath 与 workspace", async () => {
    const dir = await makeTempDir("dsh-tk-preset-");
    const nnfPath = await writeFakeNnf(dir);
    const ws = await makeTempDir("dsh-tk-preset-ws-");
    const h = makeHarness({ logPath: "/logs/session.v4.jsonl.zstd", workspace: ws });
    applyNanoFlow(h.ctx, { nanoFlowOnly: true, nnfPath });
    expect(h.injectedDeps).toEqual([["tools", "workingDirectory"]]);
    expect(h.tools).toHaveLength(1);
    const tool = h.tools[0]!;
    expect(tool.name).toBe("plan_bind");
    expect(Object.keys(tool.parameters?.["properties"] ?? {})).toEqual(["plan"]);
    const text = await tool.execute({ plan: "2026-12-25-测试" }, {
      agent: { session: { id: "sid-1" } },
      signal: new AbortController().signal,
    } as unknown as ToolRunContext);
    expect(text).toContain("已绑定 Plan");
    expect(text).toContain("NOTE 面板已联动");
    const { argv, cwd } = JSON.parse(await readFile(join(dir, "argv.json"), "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(argv).toEqual([
      "plan",
      "bind",
      "--plan",
      "2026-12-25-测试",
      "--agent",
      "dsh",
      "--session",
      "sid-1",
      "--log-path",
      "/logs/session.v4.jsonl.zstd",
      "--compact",
    ]);
    expect(argv).not.toContain("--workspace");
    expect(cwd).toBe(ws);
  });

  it("缺原生日志路径、远程工作目录或会话 id 时显式报错且不调用 nnf", async () => {
    const dir = await makeTempDir("dsh-tk-preset-err-");
    const nnfPath = await writeFakeNnf(dir);
    const execCtx = {
      agent: { session: { id: "sid-1" } },
      signal: new AbortController().signal,
    } as unknown as ToolRunContext;
    const missingLog = makeHarness({ logPath: undefined });
    applyNanoFlow(missingLog.ctx, { nnfPath });
    await expect(missingLog.tools[0]!.execute({ plan: "p" }, execCtx)).rejects.toThrow(
      "无法定位当前会话的原生日志路径",
    );
    const remote = makeHarness({ logPath: "/l", remote: true });
    applyNanoFlow(remote.ctx, { nnfPath });
    await expect(remote.tools[0]!.execute({ plan: "p" }, execCtx)).rejects.toThrow(
      "Plan 绑定仅支持本地工作目录",
    );
    const noSession = makeHarness({ logPath: "/l", workspace: "/ws" });
    applyNanoFlow(noSession.ctx, { nnfPath, workspace: "/ws" });
    await expect(
      noSession.tools[0]!.execute({ plan: "p" }, {
        signal: new AbortController().signal,
      } as unknown as ToolRunContext),
    ).rejects.toThrow("无法确定当前会话 id");
  });

  it("显式 workspace 配置跳过 workingDirectory 解析", async () => {
    const dir = await makeTempDir("dsh-tk-preset-ws-");
    const nnfPath = await writeFakeNnf(dir);
    const fixed = await makeTempDir("dsh-tk-preset-fixed-");
    const h = makeHarness({ logPath: "/logs/x", remote: true });
    const cfg: NanoFlowPresetConfig = { workspace: fixed, nnfPath };
    applyNanoFlow(h.ctx, cfg);
    const text = await h.tools[0]!.execute({ plan: "p" }, {
      agent: { session: { id: "sid-1" } },
      signal: new AbortController().signal,
    } as unknown as ToolRunContext);
    expect(text).toContain("已绑定 Plan");
    const { argv, cwd } = JSON.parse(await readFile(join(dir, "argv.json"), "utf8")) as {
      argv: string[];
      cwd: string;
    };
    expect(argv).not.toContain("--workspace");
    expect(cwd).toBe(fixed);
  });
});
