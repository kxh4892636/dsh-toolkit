import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import type { Context } from "@deepseek-ai/cordis";
import type { FileSystem, FsTarget } from "@deepseek-ai/dsh-fs";
import type * as DshSkill from "@deepseek-ai/dsh-skill";
import type { ChokidarOptions, FSWatcher } from "chokidar";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { parseSkillMeta, parseSkillText } from "./parse.js";
import {
  createNestedSkillProvider,
  DEFAULT_EXCLUDED_DIRS,
  fsServiceHostFs,
  nodeHostFs,
  type HostFs,
} from "./provider.js";
import { createWatchManager, type WatchFactory } from "./watch.js";

const tempDirs: string[] = [];

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const skillMd = (name: string, desc = "skill desc", body = "# Body\nhello") =>
  "---\nname: " + name + "\ndescription: " + desc + "\n---\n" + body + "\n";

class FakeWatcher extends EventEmitter {
  readonly close = vi.fn(async () => {});
}

const flushMicrotasks = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("nested-skill/parse", () => {
  it("快速路径解析简单 frontmatter、注释、空行、引号、CRLF 与 whenToUse", () => {
    const raw = [
      "---",
      "# comment line",
      "",
      'name: "my-skill-1"',
      "description: 'fast path description'",
      "whenToUse: always when testing",
      "disable-model-invocation: true",
      "user-invocable: false",
      "---",
      "  # Content line  ",
      "",
    ].join("\r\n");

    const meta = parseSkillMeta(raw);
    expect(meta).toEqual({
      name: "my-skill-1",
      description: "fast path description",
      whenToUse: "always when testing",
      invocation: { modelInvocable: false, userInvocable: false },
    });
    expect("content" in meta!).toBe(false);

    const parsed = parseSkillText(raw);
    expect(parsed).toEqual({
      ...meta,
      content: "# Content line",
    });
  });

  it("块标量 > / |、嵌套 metadata、转义引号、行内注释与流集合回落 yaml.parse", () => {
    const folded = [
      "---",
      "name: folded-skill",
      "description: >",
      "  line one",
      "  line two",
      "metadata:",
      "  owner: team-a",
      "  tags: [a, b]",
      "---",
      "body text",
    ].join("\n");

    const parsed = parseSkillText(folded);
    expect(parsed).toEqual({
      name: "folded-skill",
      description: "line one line two\n",
      invocation: { modelInvocable: true, userInvocable: true },
      metadata: { owner: "team-a", tags: ["a", "b"] },
      content: "body text",
    });

    // 转义引号、行内注释、流集合均触发回落且解析正确
    const escaped = [
      "---",
      'name: "escaped-skill"',
      'description: "has \\"quotes\\" inside" # trailing comment',
      "metadata: { k: 1 }",
      "---",
      "ok",
    ].join("\n");
    expect(parseSkillMeta(escaped)).toEqual({
      name: "escaped-skill",
      description: 'has "quotes" inside',
      invocation: { modelInvocable: true, userInvocable: true },
      metadata: { k: 1 },
    });

    // metadata 非对象时不挂载 metadata 字段
    const listMeta = [
      "---",
      "name: list-meta",
      "description: desc",
      "metadata: [1, 2]",
      "---",
      "body",
    ].join("\n");
    expect(parseSkillMeta(listMeta)?.metadata).toBeUndefined();
  });

  it("支持布尔变体（yes/on/1/no/off/0）并拒绝非法布尔值", () => {
    for (const [val, expected] of [
      ["true", true],
      ["yes", true],
      ["ON", true],
      ["1", true],
      ["false", false],
      ["no", false],
      ["Off", false],
      ["0", false],
    ] as const) {
      const m = parseSkillMeta(
        "---\nname: bool-test\ndescription: d\ndisable-model-invocation: " +
          val +
          "\nuser-invocable: " +
          val +
          "\n---\n",
      );
      expect(m?.invocation).toEqual({ modelInvocable: !expected, userInvocable: expected });
    }

    // YAML 数值 1 / 0 通过回落解析为 number 类型布尔
    const numBool = [
      "---",
      "name: num-bool",
      "description: >",
      "  desc",
      "disable-model-invocation: 1",
      "user-invocable: 0",
      "---",
    ].join("\n");
    expect(parseSkillMeta(numBool)?.invocation).toEqual({
      modelInvocable: false,
      userInvocable: false,
    });

    // 非法布尔字符串或非标量类型返回 undefined
    expect(
      parseSkillMeta("---\nname: bad-bool\ndescription: d\nuser-invocable: maybe\n---\n"),
    ).toBeUndefined();
    expect(
      parseSkillMeta("---\nname: bad-bool\ndescription: d\nuser-invocable: [true]\n---\n"),
    ).toBeUndefined();
  });

  it("拒绝缺少/未闭合 frontmatter、非法 YAML、非法 name 与 legacy 键", () => {
    expect(parseSkillMeta("no frontmatter")).toBeUndefined();
    expect(parseSkillMeta("---\nname: a\ndescription: b\n")).toBeUndefined();
    expect(parseSkillMeta("---\n---\n")).toBeUndefined();
    expect(parseSkillMeta("---\n- just-array\n---\n")).toBeUndefined();
    expect(parseSkillMeta("---\nname: [broken\n---\n")).toBeUndefined();
    expect(parseSkillMeta("---\nno-colon-line\n---\n")).toBeUndefined();
    expect(parseSkillMeta("---\nname: only-name\n---\n")).toBeUndefined();
    expect(parseSkillMeta("---\ndescription: only-desc\n---\n")).toBeUndefined();

    // 非法 SKILL_NAME
    for (const badName of ["UpperCase", "has_underscore", "-leading", "trailing-", "a--b"]) {
      expect(parseSkillMeta("---\nname: " + badName + "\ndescription: d\n---\n")).toBeUndefined();
    }

    // 拒绝 3 个 legacy 键
    for (const legacy of ["disableModelInvocation", "modelInvocable", "userInvocable"]) {
      expect(
        parseSkillMeta("---\nname: ok-name\ndescription: d\n" + legacy + ": true\n---\n"),
      ).toBeUndefined();
    }

    // 回归：yaml.parse 直接解析，拒绝 null / ~、非法 YAML / 重复键，正确反转义单引号 ''
    expect(parseSkillMeta("---\nname: null-desc\ndescription: null\n---\n")).toBeUndefined();
    expect(parseSkillMeta("---\nname: tilde-desc\ndescription: ~\n---\n")).toBeUndefined();
    expect(
      parseSkillMeta("---\nname: dup-key\nname: dup-key\ndescription: d\n---\n"),
    ).toBeUndefined();
    expect(
      parseSkillMeta('---\nname: bad-yaml\ndescription: "unterminated\n---\n'),
    ).toBeUndefined();
    expect(
      parseSkillMeta("---\nname: single-quote\ndescription: 'don''t panic'\n---\n")?.description,
    ).toBe("don't panic");
  });
});

describe("nested-skill/provider", () => {
  it("nodeHostFs 支持文件软链并跳过悬空软链", async ({ skip }) => {
    const root = await makeTempDir("dsh-ns-link-");
    const sub = join(root, "sub");
    await mkdir(sub);
    const realFile = join(root, "real.md");
    await writeFile(realFile, "short");
    try {
      await symlink(realFile, join(sub, "file-link.md"));
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM")
        skip("Windows 当前账户没有创建文件软链的权限");
      throw error;
    }
    await symlink(join(root, "does-not-exist"), join(sub, "broken-link"));
    const entries = await nodeHostFs.listDir(sub);
    expect(entries.map((e) => [e.name, e.kind])).toEqual([["file-link.md", "file"]]);
    expect(entries[0]?.size).toBe(5);
    expect(typeof entries[0]?.mtimeMs).toBe("number");
  });

  it("nodeHostFs 支持目录/文件、跳过目录软链，readHead 区分截断", async () => {
    const root = await makeTempDir("dsh-ns-fs-");
    const sub = join(root, "sub");
    const targetDir = join(root, "ext-dir");
    await mkdir(sub);
    await mkdir(targetDir);

    const realFile = join(root, "real.md");
    await writeFile(realFile, "short", "utf8");
    const largeFile = join(root, "large.md");
    await writeFile(largeFile, "x".repeat(5000), "utf8");

    await symlink(targetDir, join(sub, "dir-link"), "junction");
    expect(await nodeHostFs.listDir(sub)).toEqual([]);

    // 缺失目录返回空数组，缺失文件 readText / statFile / readHead 返回 undefined
    expect(await nodeHostFs.listDir(join(root, "missing"))).toEqual([]);
    expect(await nodeHostFs.readText(join(root, "missing"))).toBeUndefined();
    expect(await nodeHostFs.exists(realFile)).toBe(true);
    expect(await nodeHostFs.exists(join(root, "missing"))).toBe(false);
    expect(await nodeHostFs.statFile!(sub)).toBeUndefined();
    expect(await nodeHostFs.statFile!(realFile)).toMatchObject({ size: 5 });

    // readHead：小文件不截断、大文件截断、目录返回 undefined
    const hSmall = await nodeHostFs.readHead!(realFile, 100);
    expect(hSmall).toMatchObject({ text: "short", truncated: false, size: 5 });
    const hLarge = await nodeHostFs.readHead!(largeFile, 128);
    expect(hLarge).toMatchObject({ truncated: true, size: 5000 });
    expect(hLarge!.text.length).toBe(128);
    expect(await nodeHostFs.readHead!(sub, 100)).toBeUndefined();
  });

  it("fsServiceHostFs 适配宿主 FileSystem 服务并正确处理缺失与非缺失异常", async () => {
    const fileTarget = { displayPath: "/ws/SKILL.md" } as FsTarget;
    const dirTarget = { displayPath: "/ws/sub" } as FsTarget;

    const mockFs = {
      resolve: vi.fn(async (p: string) => {
        if (p === "/missing") {
          const err = Object.assign(new Error("not found"), { code: "FS_NOT_FOUND" });
          throw err;
        }
        if (p === "/perm") {
          const err = Object.assign(new Error("denied"), { code: "EACCES" });
          throw err;
        }
        return p === "/ws/SKILL.md" ? fileTarget : dirTarget;
      }),
      listDir: vi.fn(async () => [
        { name: "SKILL.md", type: "file", target: fileTarget, size: 42 },
        { name: "sub", type: "directory", target: dirTarget },
        { name: "link", type: "symlink", target: dirTarget },
      ]),
      stat: vi.fn(async (t: FsTarget) => ({
        type: t === fileTarget ? "file" : "directory",
      })),
      readText: vi.fn(async () => "hello"),
    } as unknown as FileSystem;

    const adapter = fsServiceHostFs(mockFs);
    const listed = await adapter.listDir("/ws");
    expect(listed).toEqual([
      { name: "SKILL.md", path: "/ws/SKILL.md", kind: "file", target: fileTarget, size: 42 },
      { name: "sub", path: "/ws/sub", kind: "directory", target: dirTarget },
    ]);

    expect(await adapter.readText("/ws/SKILL.md")).toBe("hello");
    expect(await adapter.readText("/ws/SKILL.md", fileTarget)).toBe("hello");
    expect(await adapter.readText("/ws/sub")).toBeUndefined();
    expect(await adapter.exists("/ws")).toBe(true);
    expect(await adapter.exists("/missing")).toBe(false);
    await expect(adapter.exists("/perm")).rejects.toThrow("denied");
  });

  it("createNestedSkillProvider: 根发现 rank、排除隐藏与 excludedDirs、跳过一层 skills/<name>、目录软链、文件链接与 get", async () => {
    const base = await makeTempDir("dsh-ns-prov-");
    const repo = join(base, "repo");
    const cwd = join(repo, "packages", "app");
    const projAgents = join(repo, ".agents");
    const userHome = join(base, "user-agents");
    const customRoot = join(base, "custom-root");
    const extTarget = join(base, "ext-skill");

    await mkdir(join(repo, ".git"), { recursive: true });
    await mkdir(cwd, { recursive: true });
    await mkdir(join(projAgents, "skills", "builtin-one"), { recursive: true });
    await mkdir(join(projAgents, "skills", "group", "deep"), { recursive: true });
    await mkdir(join(projAgents, "domains", "dsh"), { recursive: true });
    await mkdir(join(projAgents, ".hidden-dir"), { recursive: true });
    await mkdir(join(projAgents, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(projAgents, "custom-excluded"), { recursive: true });
    await mkdir(userHome, { recursive: true });
    await mkdir(customRoot, { recursive: true });
    await mkdir(extTarget, { recursive: true });

    // project-agents:
    // - 应被跳过的一层内建 skills/builtin-one/SKILL.md
    await writeFile(join(projAgents, "skills", "builtin-one", "SKILL.md"), skillMd("skip-builtin"));
    // - depth 0, depth 1 (skills/SKILL.md), depth 3 (skills/group/deep/SKILL.md), 非 skills 二层 (domains/dsh/SKILL.md) 均应发现
    await writeFile(join(projAgents, "SKILL.md"), skillMd("proj-root", "root desc", "root body"));
    await writeFile(join(projAgents, "skills", "SKILL.md"), skillMd("proj-skills-l1"));
    await writeFile(join(projAgents, "skills", "group", "deep", "SKILL.md"), skillMd("proj-deep"));
    await writeFile(join(projAgents, "domains", "dsh", "SKILL.md"), skillMd("proj-domain"));
    // - 隐藏目录、默认 excludedDirs、自定义 excludedDirs 均应排除
    await writeFile(join(projAgents, ".hidden-dir", "SKILL.md"), skillMd("skip-hidden"));
    await writeFile(join(projAgents, "node_modules", "pkg", "SKILL.md"), skillMd("skip-nm"));
    await writeFile(join(projAgents, "custom-excluded", "SKILL.md"), skillMd("skip-custom-ex"));
    // - 无效 SKILL.md 静默跳过
    await writeFile(join(projAgents, "domains", "SKILL.md"), "not valid skill");

    // Windows 用无需管理员权限的文件硬链接与目录联接。
    const linkedSkillFile = join(extTarget, "real-skill.md");
    await writeFile(linkedSkillFile, skillMd("linked-file-skill", "symlinked", "symlink body"));
    await writeFile(join(extTarget, "SKILL.md"), skillMd("skip-dir-symlink"));
    await mkdir(join(projAgents, "linked-holder"), { recursive: true });
    const linkFile = process.platform === "win32" ? link : symlink;
    await linkFile(linkedSkillFile, join(projAgents, "linked-holder", "SKILL.md"));
    await symlink(extTarget, join(projAgents, "dir-symlink"), "junction");

    // user-agents (rank 501) & custom (rank 301)
    await writeFile(join(userHome, "SKILL.md"), skillMd("user-skill"));
    await writeFile(join(customRoot, "SKILL.md"), skillMd("custom-skill"));

    const ac = new AbortController();
    const ctx = { get: () => undefined, logger: { warn: vi.fn() } } as unknown as Context;
    const handle = createNestedSkillProvider({
      ctx,
      control: { invalidate: vi.fn(), signal: ac.signal },
      watch: false,
      includeUserRoots: true,
      agentsHome: userHome,
      extraRoots: [customRoot],
      excludedDirs: [...DEFAULT_EXCLUDED_DIRS, "custom-excluded"],
    });

    const res = await handle.provider.list({ cwd });
    expect(Array.isArray(res)).toBe(true);
    const list = res as DshSkill.SkillCandidate[];
    const byName = new Map(list.map((c) => [c.name, c]));

    expect([...byName.keys()].sort()).toEqual([
      "custom-skill",
      "linked-file-skill",
      "proj-deep",
      "proj-domain",
      "proj-root",
      "proj-skills-l1",
      "user-skill",
    ]);
    expect(byName.get("proj-root")?.rank).toBe(201);
    expect(byName.get("proj-root")?.source).toBe("project-agents");
    expect(byName.get("custom-skill")?.rank).toBe(301);
    expect(byName.get("custom-skill")?.source).toBe("custom");
    expect(byName.get("user-skill")?.rank).toBe(501);
    expect(byName.get("user-skill")?.source).toBe("user-agents");

    // 按 path 字典序稳定排序
    const paths = list.map((c) => c.path ?? "");
    expect(paths).toEqual([...paths].sort((a, b) => a.localeCompare(b)));

    // provider.get 读取完整正文；signal 已中止时抛错
    const loaded = await handle.provider.get(byName.get("linked-file-skill")!, {});
    expect(loaded?.content).toBe("symlink body");
    expect(loaded?.provider).toBe("nested-agents");

    const aborted = new AbortController();
    aborted.abort(new Error("cancelled"));
    await expect(
      handle.provider.get(byName.get("proj-root")!, { signal: aborted.signal }),
    ).rejects.toThrow("cancelled");

    // 触发 control.signal abort 自动幂等 dispose
    ac.abort();
    await handle.dispose();
  });

  it("文件级 (mtimeMs, size) 缓存、超 4KB frontmatter 回退全读、自定义 HostFs 与 watch 失败标记 complete=false", async () => {
    let mtime = 1000;
    let size = 100;
    let text = skillMd("cached-skill", "v1");
    let statMissing = false;

    const longFull = "---\nname: long-fm\ndescription: " + "a".repeat(4500) + "\n---\nbody";
    const readHead = vi.fn(async (p: string, max: number) => {
      if (p.endsWith("vanish/SKILL.md")) return undefined;
      if (p.endsWith("long/SKILL.md")) {
        return { text: longFull.slice(0, max), truncated: true, mtimeMs: 1, size: longFull.length };
      }
      if (p.endsWith("nonfm/SKILL.md")) {
        return { text: "x".repeat(max), truncated: true, mtimeMs: 1, size: 5000 };
      }
      return { text, truncated: false, mtimeMs: mtime, size };
    });
    const readText = vi.fn(async (p: string) => {
      if (p.endsWith("long/SKILL.md")) return longFull;
      return text;
    });
    const statFile = vi.fn(async (p: string) => {
      if (statMissing && p.endsWith("cached/SKILL.md")) return undefined;
      if (p.endsWith("long/SKILL.md")) return { mtimeMs: 1, size: longFull.length };
      if (p.endsWith("nonfm/SKILL.md")) return { mtimeMs: 1, size: 5000 };
      return { mtimeMs: mtime, size };
    });

    const adapter: HostFs = {
      listDir: async (dir) => {
        if (dir === resolve("/fake-root")) {
          return [
            { name: "cached", path: "/fake-root/cached", kind: "directory" },
            { name: "long", path: "/fake-root/long", kind: "directory" },
            { name: "nonfm", path: "/fake-root/nonfm", kind: "directory" },
            { name: "vanish", path: "/fake-root/vanish", kind: "directory" },
          ];
        }
        return [{ name: "SKILL.md", path: dir + "/SKILL.md", kind: "file" }];
      },
      readText,
      exists: async () => false,
      statFile,
      readHead,
    };

    const failWatchFactory: WatchFactory = () => {
      throw new Error("watch init boom");
    };
    const ctx = { get: () => undefined, logger: { warn: vi.fn() } } as unknown as Context;
    const handle = createNestedSkillProvider({
      ctx,
      control: { invalidate: vi.fn(), signal: new AbortController().signal },
      watch: true,
      includeUserRoots: false,
      extraRoots: ["/fake-root"],
      adapter,
      watchFactory: failWatchFactory,
    });

    // 首次 list：watch 失败返回 { candidates, complete: false }
    // long/SKILL.md 命中 truncated && startsWith("---") 回退 readText；nonfm 不回退 readText
    const first = (await handle.provider.list({})) as {
      candidates: DshSkill.SkillCandidate[];
      complete: boolean;
    };
    expect(first.complete).toBe(false);
    expect(first.candidates.map((c) => c.name).sort()).toEqual(["cached-skill", "long-fm"]);
    expect(readHead).toHaveBeenCalledTimes(4);
    expect(readText).toHaveBeenCalledTimes(1);
    expect(readText).toHaveBeenCalledWith(
      "/fake-root/long/SKILL.md",
      undefined,
      expect.any(AbortSignal),
    );

    // 二次 list：mtimeMs 与 size 未变，cached/long/nonfm 命中缓存不再调 readHead（仅 vanish 未缓存再调 1 次）
    readHead.mockClear();
    readText.mockClear();
    await handle.provider.list({});
    expect(readHead).toHaveBeenCalledTimes(1);
    expect(readHead).toHaveBeenCalledWith("/fake-root/vanish/SKILL.md", 4096);
    expect(readText).not.toHaveBeenCalled();

    // 变更 mtimeMs -> 缓存失效，重新读取并更新 description
    mtime = 2000;
    text = skillMd("cached-skill", "v2");
    const third = (await handle.provider.list({})) as {
      candidates: DshSkill.SkillCandidate[];
      complete: boolean;
    };
    expect(third.candidates.find((c) => c.name === "cached-skill")?.description).toBe("v2");

    // statFile 返回 undefined 时淘汰缓存且不包含该技能
    statMissing = true;
    const fourth = (await handle.provider.list({})) as {
      candidates: DshSkill.SkillCandidate[];
      complete: boolean;
    };
    expect(fourth.candidates.find((c) => c.name === "cached-skill")).toBeUndefined();

    // 无 readHead / statFile 的自定义 HostFs 适配器直接走 readText；且 ctx.get("fs") 存在时自动走 fsServiceHostFs
    const minimalAdapter: HostFs = {
      listDir: async (dir) =>
        dir === resolve("/min") ? [{ name: "SKILL.md", path: "/min/SKILL.md", kind: "file" }] : [],
      readText: async () => skillMd("min-skill", "min"),
      exists: async () => false,
    };
    const minHandle = createNestedSkillProvider({
      ctx,
      control: { invalidate: vi.fn(), signal: new AbortController().signal },
      watch: false,
      includeUserRoots: false,
      extraRoots: ["/min"],
      adapter: minimalAdapter,
    });
    const minList = (await minHandle.provider.list({})) as DshSkill.SkillCandidate[];
    expect(minList.map((c) => c.name)).toEqual(["min-skill"]);

    // ctx.get("fs") 带 resolve 时走 fsServiceHostFs，且无 .git 时 gitRoot 回落到 cwd
    const fsTarget = { displayPath: "/no-git/.agents/SKILL.md" } as FsTarget;
    const ctxWithFs = {
      get: (k: string) =>
        k === "fs"
          ? {
              resolve: async (p: string) => {
                if (p.endsWith(".git"))
                  throw Object.assign(new Error("missing"), { code: "FS_NOT_FOUND" });
                return { displayPath: p } as FsTarget;
              },
              listDir: async (t: FsTarget) =>
                t.displayPath === resolve("/no-git", ".agents")
                  ? [{ name: "SKILL.md", type: "file", target: fsTarget }]
                  : [],
              stat: async () => ({ type: "file" }),
              readText: async () => skillMd("fs-svc-skill"),
            }
          : undefined,
      logger: { warn: vi.fn() },
    } as unknown as Context;
    const fsHandle = createNestedSkillProvider({
      ctx: ctxWithFs,
      control: { invalidate: vi.fn(), signal: new AbortController().signal },
      watch: false,
      includeUserRoots: false,
    });
    const fsList = (await fsHandle.provider.list({ cwd: "/no-git" })) as DshSkill.SkillCandidate[];
    expect(fsList.map((c) => c.name)).toEqual(["fs-svc-skill"]);

    // 缓存容量上限（2048）：超过上限后淘汰最旧条目，再次访问旧条目会重新触发 readHead
    let capHeadCalls = 0;
    const capEntries = Array.from({ length: 2050 }, (_, i) => ({
      name: "SKILL.md",
      path: `/cap/s${i}/SKILL.md`,
      kind: "file" as const,
      mtimeMs: 1,
      size: 20,
    }));
    const capAdapter: HostFs = {
      listDir: async (dir) =>
        dir === resolve("/cap")
          ? capEntries.map((_, i) => ({
              name: "s" + i,
              path: `/cap/s${i}`,
              kind: "directory" as const,
            }))
          : capEntries.filter((e) => e.path.startsWith(dir + "/")),
      readText: async () => skillMd("cap-skill", "d"),
      exists: async () => false,
      statFile: async () => ({ mtimeMs: 1, size: 20 }),
      readHead: async (p) => {
        capHeadCalls++;
        return {
          text: skillMd("cap-" + p.split("/")[2], "d"),
          truncated: false,
          mtimeMs: 1,
          size: 20,
        };
      },
    };
    const capHandle = createNestedSkillProvider({
      ctx,
      control: { invalidate: vi.fn(), signal: new AbortController().signal },
      watch: false,
      includeUserRoots: false,
      extraRoots: ["/cap"],
      adapter: capAdapter,
    });
    await capHandle.provider.list({});
    expect(capHeadCalls).toBe(2050);
    await capHandle.provider.list({});
    // 若无淘汰则二次 list 命中全部缓存（capHeadCalls 仍为 2050）；有 2048 上限时最旧条目被淘汰会重读
    expect(capHeadCalls).toBeGreaterThan(2050);

    await capHandle.dispose();
    await handle.dispose();
    await minHandle.dispose();
    await fsHandle.dispose();
  });
});

describe("nested-skill/watch", () => {
  it("ignored 剪枝、事件过滤与微任务合并、observeHostMutation 过滤", async () => {
    const warnings: string[] = [];
    const invalidate = vi.fn();
    const created: Array<{ root: string; opts: ChokidarOptions; watcher: FakeWatcher }> = [];
    const factory: WatchFactory = (root, opts) => {
      const watcher = new FakeWatcher();
      created.push({ root, opts, watcher });
      return watcher as unknown as FSWatcher;
    };

    const mgr = createWatchManager(
      { warn: (m) => warnings.push(m) },
      invalidate,
      {
        watch: true,
        watchUsePolling: true,
        watchPollIntervalMs: 50,
        watchStabilityThresholdMs: 120,
        excluded: new Set(["node_modules", "dist"]),
      },
      factory,
    );

    const root = resolve("/workspace/.agents");
    expect(mgr.observeRoots([{ path: root }])).toBe(true);
    expect(created).toHaveLength(1);

    const { opts, watcher } = created[0]!;
    expect(opts.usePolling).toBe(true);
    expect(opts.interval).toBe(50);
    expect(opts.awaitWriteFinish).toEqual({ stabilityThreshold: 120, pollInterval: 50 });

    // ignored 剪枝：隐藏段与 excluded 段忽略，正常路径与根路径本身不忽略
    const ignored = opts.ignored as (t: string) => boolean;
    expect(ignored(root)).toBe(false);
    expect(ignored(join(root, "sub", "SKILL.md"))).toBe(false);
    expect(ignored(join(root, ".git", "HEAD"))).toBe(true);
    expect(ignored(join(root, "sub", ".hidden", "SKILL.md"))).toBe(true);
    expect(ignored(join(root, "node_modules", "pkg", "SKILL.md"))).toBe(true);
    expect(ignored(join(root, "dist", "SKILL.md"))).toBe(true);

    // 非 SKILL.md 文件事件不触发 invalidate
    watcher.emit("add", join(root, "README.md"));
    watcher.emit("change", join(root, "notes.txt"));
    watcher.emit("unlink", join(root, "other.md"));
    await flushMicrotasks();
    expect(invalidate).not.toHaveBeenCalled();

    // SKILL.md 变更与目录增删触发 invalidate，且同 tick 多次事件合并为一次
    watcher.emit("add", join(root, "SKILL.md"));
    watcher.emit("change", join(root, "a", "SKILL.md"));
    watcher.emit("addDir", join(root, "b"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(1);

    watcher.emit("unlink", join(root, "SKILL.md"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(2);

    watcher.emit("unlinkDir", join(root, "b"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(3);

    // observeHostMutation：仅 active 根内的 SKILL.md 触发
    mgr.observeHostMutation(join(root, "README.md"));
    mgr.observeHostMutation(resolve("/outside/SKILL.md"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(3);

    mgr.observeHostMutation(join(root, "nested", "SKILL.md"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(4);

    // dispose 后抑制队列中的微任务与后续所有调用
    mgr.observeHostMutation(join(root, "SKILL.md"));
    await mgr.dispose();
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(4);
    expect(watcher.close).toHaveBeenCalledTimes(1);
    expect(mgr.observeRoots([{ path: root }])).toBe(true);
    mgr.observeHostMutation(join(root, "SKILL.md"));
    await flushMicrotasks();
    expect(invalidate).toHaveBeenCalledTimes(4);
  });

  it("8 根有界 LRU 淘汰最久未用非活跃根，且保留热根", async () => {
    const watchers = new Map<string, FakeWatcher>();
    const factory: WatchFactory = (root) => {
      const w = new FakeWatcher();
      watchers.set(root, w);
      return w as unknown as FSWatcher;
    };
    const mgr = createWatchManager({ warn: vi.fn() }, vi.fn(), { watch: true }, factory);

    const roots = Array.from({ length: 10 }, (_, i) => resolve("/r" + i));
    // 依次接入 r0..r7（满 8 根，均不淘汰）
    for (let i = 0; i < 8; i++) mgr.observeRoots([{ path: roots[i]! }]);
    expect(watchers.size).toBe(8);
    for (const w of watchers.values()) expect(w.close).not.toHaveBeenCalled();

    // 重新访问 r0 刷新其 LRU 位置
    mgr.observeRoots([{ path: roots[0]! }]);
    // 再接入 r8 -> 超出 8 根，应淘汰最久未用的 r1 而保留 r0
    mgr.observeRoots([{ path: roots[8]! }]);
    expect(watchers.get(roots[1]!)?.close).toHaveBeenCalledTimes(1);
    expect(watchers.get(roots[0]!)?.close).not.toHaveBeenCalled();

    await mgr.dispose();
  });

  it("watcher 启动异常、运行时 error 与冷却后 ready 恢复对 complete 标记的影响", async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const invalidate = vi.fn();
      let failSync = true;
      const watchers: FakeWatcher[] = [];
      const factory: WatchFactory = () => {
        if (failSync) throw new Error("enosys");
        const w = new FakeWatcher();
        watchers.push(w);
        return w as unknown as FSWatcher;
      };

      const mgr = createWatchManager({ warn: (m) => warnings.push(m) }, invalidate, {}, factory);
      const root = resolve("/watch-err");

      // 首次同步失败 -> complete=false，记录 failed 并进入冷却期
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      expect(warnings.at(-1)).toContain("enosys");

      // 冷却期内同根再次 observeRoots 不重启，仍返回 complete=false
      failSync = false;
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      expect(watchers).toHaveLength(0);

      // 冷却到期后重启，未 ready 前仍返回 complete=false，ready 后恢复 true
      vi.advanceTimersByTime(30_000);
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      expect(watchers).toHaveLength(1);
      watchers[0]!.emit("ready");
      expect(mgr.observeRoots([{ path: root }])).toBe(true);

      // 运行时 error -> 告警、关闭该 watcher、排队 invalidate；冷却期内不重建，显式宿主编辑触发重建
      watchers[0]!.emit("error", new Error("emfile"));
      await flushMicrotasks();
      expect(warnings.at(-1)).toContain("emfile");
      expect(watchers[0]!.close).toHaveBeenCalledTimes(1);
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      expect(watchers).toHaveLength(1);

      mgr.observeHostMutation(join(root, "SKILL.md"));
      await flushMicrotasks();
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      expect(watchers).toHaveLength(2);

      await mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("watcher 持续异步 error 在 invalidate -> observeRoots 闭环中不死循环且保持 complete=false", async () => {
    vi.useFakeTimers();
    try {
      const warnings: string[] = [];
      const root = resolve("/watch-enospc");
      const otherRoot = resolve("/watch-other");
      let starts = 0;
      const factory: WatchFactory = () => {
        starts++;
        const w = new FakeWatcher();
        queueMicrotask(() => w.emit("error", new Error("ENOSPC")));
        return w as unknown as FSWatcher;
      };

      const completeLog: boolean[] = [];
      const mgr = createWatchManager(
        { warn: (m) => warnings.push(m) },
        () => {
          completeLog.push(mgr.observeRoots([{ path: root }]));
        },
        {},
        factory,
      );

      expect(mgr.observeRoots([{ path: root }])).toBe(true);
      for (let i = 0; i < 6; i++) await flushMicrotasks();

      // 异步 error 触发一次 invalidate -> observeRoots，冷却期内绝不再次 start，且返回 complete=false
      expect(starts).toBe(1);
      expect(warnings).toHaveLength(1);
      expect(completeLog).toEqual([false]);
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      expect(starts).toBe(1);

      // 冷却到期后仅允许重试一次，若再次异步 error 继续进入冷却不死循环
      vi.advanceTimersByTime(30_000);
      expect(mgr.observeRoots([{ path: root }])).toBe(false);
      for (let i = 0; i < 6; i++) await flushMicrotasks();
      expect(starts).toBe(2);
      expect(completeLog).toEqual([false, false]);

      // 根集合变更时允许重试
      expect(mgr.observeRoots([{ path: root }, { path: otherRoot }])).toBe(false);
      expect(starts).toBe(4);

      await mgr.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
