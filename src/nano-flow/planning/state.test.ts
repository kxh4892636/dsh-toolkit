import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  BINDINGS_FILE,
  defaultBindingsFile,
  readBindings,
  readBoundNotesSnapshot,
  readNotesSnapshot,
  replaceBinding,
  resolvePlanDirectory,
  type PlanBinding,
} from "./state.js";

const ID = "6e35a23f-48ec-4877-810a-ec62ed96483f";
const OTHER = "76a4a8d3-79eb-4e81-bff8-18b58b422369";
const tempDirs: string[] = [];
const restoreModes: Array<{ file: string; mode: number }> = [];

const makeTempDir = (prefix: string): string => {
  mkdirSync(".temp", { recursive: true });
  const dir = mkdtempSync(join(process.cwd(), ".temp", prefix));
  mkdirSync(join(dir, ".agents"));
  writeFileSync(join(dir, ".agents", "nano-flow.json"), "{}");
  tempDirs.push(dir);
  return dir;
};

afterEach((): void => {
  vi.restoreAllMocks();
  while (restoreModes.length > 0) {
    const item = restoreModes.pop();
    if (item) {
      try {
        chmodSync(item.file, item.mode);
      } catch {}
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("planning/state.ts", (): void => {
  it("computes defaultBindingsFile and caches/invalidates readBindings", async (): Promise<void> => {
    expect(defaultBindingsFile("/custom/home")).toBe(
      join("/custom/home", "toolkit", BINDINGS_FILE),
    );
    expect(defaultBindingsFile()).toContain(join("toolkit", BINDINGS_FILE));

    const dir = makeTempDir("nf-state-bind-");
    const file = join(dir, "bindings.json");

    expect(await readBindings(file)).toEqual({});

    writeFileSync(file, "{bad json", "utf8");
    expect(await readBindings(file)).toEqual({});

    writeFileSync(file, "[1, 2, 3]", "utf8");
    const arrTime = new Date(Date.now() + 2000);
    utimesSync(file, arrTime, arrTime);
    expect(await readBindings(file)).toEqual({});

    const raw1 = JSON.stringify({
      s1: { planPath: "a/plan1", cwd: "/ws", boundAt: "2026-12-01T00:00:00.000Z" },
    });
    writeFileSync(file, raw1, "utf8");
    const t1 = new Date(Date.now() + 4000);
    utimesSync(file, t1, t1);

    const first = await readBindings(file);
    expect(first["s1"]?.planPath).toBe("a/plan1");
    first["s1"] = { planPath: "mutated", cwd: "/x", boundAt: "x" };

    // 同 mtimeMs & 同 size 命中缓存
    const exactT1 = statSync(file).mtime;
    const sameLenRaw = JSON.stringify({
      s1: { planPath: "a/planX", cwd: "/ws", boundAt: "2026-12-01T00:00:00.000Z" },
    });
    expect(sameLenRaw.length).toBe(raw1.length);
    writeFileSync(file, sameLenRaw, "utf8");
    utimesSync(file, exactT1, exactT1);
    expect((await readBindings(file))["s1"]?.planPath).toBe("a/plan1");

    // 推进 mtime 使缓存失效 -> 读出新内容
    const t2 = new Date(exactT1.getTime() + 5000);
    utimesSync(file, t2, t2);
    expect((await readBindings(file))["s1"]?.planPath).toBe("a/planX");

    rmSync(file);
    expect(await readBindings(file)).toEqual({});
  });

  it("replaceBinding writes atomically and prunes dead sessions when aliveIds provided", async (): Promise<void> => {
    const dir = makeTempDir("nf-state-replace-");
    const file = join(dir, "nested", "bindings.json");
    const ws = dir;
    const p1 = join(ws, ".agents", "plans", "active", "2026-12-01-计划一");
    const p2 = join(ws, ".agents", "plans", "active", "2026-12-02-计划二");

    for (const [directory, id] of [
      [p1, ID],
      [p2, OTHER],
    ] as const) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, "spec.md"), `---\nid: ${id}\n---\n`);
    }

    await replaceBinding(file, "dead-1", ID, ws);
    await replaceBinding(file, "alive-1", ID, ws, new Set());

    const before = await readBindings(file);
    expect(Object.keys(before).sort()).toEqual(["alive-1", "dead-1"]);
    expect(before["alive-1"]?.planPath).toBe(".agents/plans/active/2026-12-01-计划一");

    const after = await replaceBinding(file, "alive-2", OTHER, ws, new Set(["alive-1"]));
    expect(Object.keys(after).sort()).toEqual(["alive-1", "alive-2"]);
    expect(after["dead-1"]).toBeUndefined();
    expect(after["alive-2"]?.cwd).toBe(ws);

    const disk = JSON.parse(readFileSync(file, "utf8")) as Record<string, PlanBinding>;
    expect(Object.keys(disk).sort()).toEqual(["alive-1", "alive-2"]);
  });

  it("preserves invalid binding tables when replacing a binding", async () => {
    const ws = makeTempDir("nf-state-corrupt-");
    const file = join(ws, "bindings.json");
    const dir = join(ws, ".agents", "plans", "active", "示例");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "spec.md"), `---\nid: ${ID}\n---\n`);
    for (const raw of ["{bad json", "[]", "null"]) {
      writeFileSync(file, raw);
      expect(await readBindings(file)).toEqual({});
      await expect(replaceBinding(file, "s1", ID, ws)).rejects.toThrow();
      expect(readFileSync(file, "utf8")).toBe(raw);
    }
  });

  it("isolates cached notes and ETags when the same path is rebound", async () => {
    const ws = makeTempDir("nf-state-reuse-");
    const dir = join(ws, ".agents", "plans", "active", "示例");
    mkdirSync(dir, { recursive: true });
    const note = join(dir, "001-示例.md");
    const fixed = new Date(1000000000000);
    const snapshot = (planId: string, name: string) => {
      writeFileSync(join(dir, "spec.md"), `---\nid: ${planId}\n---\n`);
      writeFileSync(note, `---\nname: ${name}\nstatus: pending\n---\n`);
      utimesSync(note, fixed, fixed);
      return readBoundNotesSnapshot({ planId, cwd: ws, planPath: dir, boundAt: "" });
    };
    const first = await snapshot(ID, "甲");
    const second = await snapshot(OTHER, "乙");
    expect(second?.snapshot.notes[0]?.name).toBe("乙");
    expect(second?.etag).not.toBe(first?.etag);
  });

  it("follows UUID across moves and refuses reused paths or ambiguous identities", async (): Promise<void> => {
    const ws = makeTempDir("nf-state-move-");
    const file = join(ws, "bindings.json");
    const nested = join(ws, "repos", "demo");
    const plans = join(ws, ".agents", "plans");
    const original = join(plans, "active", "初始计划");
    const moved = join(plans, "reference", "更名计划");
    mkdirSync(nested, { recursive: true });
    mkdirSync(original, { recursive: true });
    mkdirSync(join(plans, "reference"));
    const spec = join(original, "spec.md");
    writeFileSync(spec, "---\nname: 缺少标识\n---\n");
    await expect(replaceBinding(file, "s1", "初始计划", nested)).rejects.toThrow("UUID");
    expect(existsSync(file)).toBe(false);
    writeFileSync(spec, `---\nid: ${ID}\nname: 原标题\n---\n`);
    await replaceBinding(file, "s1", ID, nested);
    const disk = readFileSync(file, "utf8");
    const binding = (JSON.parse(disk) as Record<string, PlanBinding>)["s1"]!;
    expect(binding).toMatchObject({
      planId: ID,
      cwd: ws,
      planPath: ".agents/plans/active/初始计划",
    });
    const first = await readBoundNotesSnapshot(binding);
    renameSync(original, moved);
    mkdirSync(original);
    writeFileSync(spec, `---\nid: ${OTHER}\nname: 冒名计划\n---\n`);
    const current = await readBoundNotesSnapshot(binding);
    expect(current?.snapshot).toMatchObject({
      planName: "更名计划",
      planTitle: "原标题",
      planPath: ".agents/plans/reference/更名计划",
    });
    expect(current?.etag).not.toBe(first?.etag);
    writeFileSync(spec, `---\nid: ${ID}\n---\n`);
    expect(() => resolvePlanDirectory(binding)).toThrow();
    await expect(replaceBinding(file, "s1", ID, nested)).rejects.toThrow("重复");
    rmSync(moved, { recursive: true });
    writeFileSync(spec, `---\nid: ${OTHER}\n---\n`);
    expect(() => resolvePlanDirectory(binding)).toThrow();
    await expect(replaceBinding(file, "s1", ID, nested)).rejects.toThrow("未找到");
    expect(() => resolvePlanDirectory({ ...binding, planId: "初始计划" })).toThrow("UUID");
    expect(readFileSync(file, "utf8")).toBe(disk);
  });

  it("refuses absolute and relative legacy bindings without probing their paths", () => {
    const ws = makeTempDir("nf-state-legacy-");
    const relative = ".agents/plans/active/已有新内容";
    const dir = join(ws, relative);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "spec.md"), `---\nid: ${OTHER}\n---\n`);
    for (const planPath of [dir, relative]) {
      const binding = { planPath, cwd: ws, boundAt: "2026-12-01" };
      expect(() => readBoundNotesSnapshot(binding)).toThrow("重新绑定");
      expect(() => readBoundNotesSnapshot({ ...binding, planId: ID, cwd: "" })).toThrow("重新绑定");
    }
  });

  it("does not follow a junction or search a parent workspace after root loss", async () => {
    const ws = makeTempDir("nf-state-bound-root-");
    const planPath = ".agents/plans/active/示例";
    const dir = join(ws, planPath);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "spec.md"), `---\nid: ${ID}\n---\n`);
    const target = join(ws, "private.md");
    writeFileSync(target, "---\nstatus: pending\n---\n");
    linkSync(target, join(dir, "001-链接.md"));
    const binding = { cwd: ws, planPath, planId: ID, boundAt: "" };
    expect((await readBoundNotesSnapshot(binding))?.snapshot.notes).toEqual([]);
    const nested = join(ws, "nested");
    mkdirSync(nested);
    expect(() => readBoundNotesSnapshot({ ...binding, cwd: nested })).toThrow("重新绑定");
    const moved = join(ws, "外部");
    renameSync(dir, moved);
    symlinkSync(moved, dir, "junction");
    expect(() => readBoundNotesSnapshot(binding)).toThrow();
    expect(() => readBoundNotesSnapshot({ cwd: ws, planPath, boundAt: "" })).toThrow("重新绑定");
  });

  it("readNotesSnapshot parses frontmatter, ignores completed/non-note entries, and surfaces bad files as blocked", async (): Promise<void> => {
    const ws = makeTempDir("nf-state-notes-");
    const planDir = join(ws, ".agents", "plans", "active", "2026-12-01-快照");
    expect(await readNotesSnapshot(planDir, ws)).toBeNull();
    mkdirSync(planDir, { recursive: true });
    mkdirSync(join(planDir, "099-伪目录.md"));

    const n1Body = `---\r\nname: 001-自定义名\r\ndescription: 描述一\r\nstatus: in_progress\r\nnext_step: 继续实现\r\n---\r\n${"x".repeat(12 * 1024)}`;
    const fixtures: readonly [string, string][] = [
      ["spec.md", "# spec"],
      ["notes_index.md", "# index"],
      ["001-正常进行.md", n1Body],
      ["002-已完成.md", "---\nname: 002-已完成\ndescription: 完成\nstatus: completed\n---\nbody\n"],
      [
        "003-阻塞项.md",
        "---\ndescription: 等待接口\nstatus: blocked\nreason: 外部依赖未就绪\nnext_step: 催促上游\n---\n",
      ],
      ["004-缺头.md", "# 无 frontmatter\n"],
      ["005-未闭合.md", "---\nname: 005-未闭合\nstatus: pending\n"],
      ["006-坏yaml.md", "---\nname: [unclosed\n---\n"],
      ["007-非对象.md", "---\n- item1\n- item2\n---\n"],
      ["008-坏状态.md", "---\nname: 008-坏状态\ndescription: d\nstatus: weird\n---\n"],
    ];
    for (const [name, body] of fixtures) writeFileSync(join(planDir, name), body, "utf8");

    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
    const n9Path = join(planDir, "009-不可读.md");
    writeFileSync(n9Path, "---\nstatus: pending\n---\n", "utf8");
    utimesSync(n9Path, fixedTime, fixedTime);
    const isNonRoot = typeof process.getuid === "function" && process.getuid() !== 0;
    if (isNonRoot) {
      chmodSync(n9Path, 0o000);
      restoreModes.push({ file: n9Path, mode: 0o644 });
    }

    const snap = await readNotesSnapshot(planDir, ws);
    expect(snap).not.toBeNull();
    expect(snap!.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(snap!.snapshot.planName).toBe("2026-12-01-快照");
    expect(snap!.snapshot.planPath).toBe(".agents/plans/active/2026-12-01-快照");

    const notes = snap!.snapshot.notes;
    type NoteItem = (typeof notes)[number];
    const byName = new Map(notes.map((n: NoteItem): [string, NoteItem] => [n.name, n]));
    expect(byName.has("002-已完成")).toBe(false);
    expect(byName.get("001-自定义名")).toEqual({
      name: "001-自定义名",
      status: "in_progress",
      description: "描述一",
      nextStep: "继续实现",
    });
    expect(byName.get("003-阻塞项")).toEqual({
      name: "003-阻塞项",
      status: "blocked",
      description: "等待接口",
      reason: "外部依赖未就绪",
      nextStep: "催促上游",
    });
    expect(byName.get("004-缺头")?.reason).toContain("缺少 frontmatter");
    expect(byName.get("005-未闭合")?.reason).toContain("frontmatter 未闭合");
    expect(byName.get("006-坏yaml")?.reason).toContain("frontmatter YAML 解析失败");
    expect(byName.get("007-非对象")?.reason).toContain("frontmatter 必须是对象");
    expect(byName.get("008-坏状态")?.reason).toContain("status 无效");

    if (isNonRoot) {
      expect(byName.get("009-不可读")?.reason).toBe("无法读取文件头");
      chmodSync(n9Path, 0o644);
      utimesSync(n9Path, fixedTime, fixedTime);
      const rec = await readNotesSnapshot(planDir, ws);
      expect(
        rec!.snapshot.notes.find((n: NoteItem): boolean => n.name === "009-不可读")?.status,
      ).toBe("pending");
    }
  });

  it("readNotesSnapshot tracks the spec title independently of notes and ignores invalid titles", async (): Promise<void> => {
    const ws = makeTempDir("nf-state-title-");
    const planDir = join(ws, "2026-12-01-目录名");
    mkdirSync(planDir);
    writeFileSync(join(planDir, "001-任务.md"), "---\nstatus: pending\n---\n");
    const spec = join(planDir, "spec.md");
    const initial = await readNotesSnapshot(planDir, ws);
    expect(initial!.snapshot).not.toHaveProperty("planTitle");
    expect(initial!.snapshot.notes).toHaveLength(1);

    const longSpec = [
      "---",
      "name: ' 标题一 '",
      "description: 长元数据测试",
      "status: in_progress",
      "metadata:",
      `  detail: ${"x".repeat(4200)}`,
      "---",
      "# 正文",
    ].join("\r\n");
    writeFileSync(spec, longSpec);
    const first = await readNotesSnapshot(planDir, ws);
    expect(first!.snapshot).toEqual({ ...initial!.snapshot, planTitle: "标题一" });
    expect(first!.etag).not.toBe(initial!.etag);
    writeFileSync(spec, longSpec.replace("标题一", "标题二"));
    const second = await readNotesSnapshot(planDir, ws);
    expect(second!.snapshot.planTitle).toBe("标题二");
    expect(second!.etag).not.toBe(first!.etag);

    for (const name of ["[invalid", "123", "'  '"]) {
      writeFileSync(spec, `---\nname: ${name}\n---\n`);
      expect(await readNotesSnapshot(planDir, ws)).toEqual(initial);
    }
  });

  it("readNotesSnapshot caches 4KB head by mtime/size and updates ETag on change", async (): Promise<void> => {
    const ws = makeTempDir("nf-state-cache-");
    const planDir = join(ws, ".agents", "plans", "active", "2026-12-01-缓存");
    mkdirSync(planDir, { recursive: true });
    const fixedTime = new Date(Math.floor(Date.now() / 1000) * 1000);
    const n1Path = join(planDir, "001-正常进行.md");
    const n2Path = join(planDir, "002-已完成.md");
    writeFileSync(
      n1Path,
      "---\nname: 001-自定义名\ndescription: 描述一\nstatus: in_progress\n---\nbody\n",
      "utf8",
    );
    utimesSync(n1Path, fixedTime, fixedTime);
    writeFileSync(
      n2Path,
      "---\nname: 002-已完成\ndescription: 完成\nstatus: completed\n---\nbody\n",
      "utf8",
    );

    const snap1 = await readNotesSnapshot(planDir, ws);
    const snap2 = await readNotesSnapshot(planDir, ws);
    expect(snap2!.etag).toBe(snap1!.etag);

    // 改写 n1 内容但保持相同 size 与 mtime -> 命中单文件缓存
    const origStat = statSync(n1Path);
    const sameSize = readFileSync(n1Path, "utf8").replace("描述一", "描述二");
    expect(Buffer.byteLength(sameSize)).toBe(origStat.size);
    writeFileSync(n1Path, sameSize, "utf8");
    utimesSync(n1Path, fixedTime, fixedTime);
    const snapCached = await readNotesSnapshot(planDir, ws);
    expect(snapCached!.etag).toBe(snap1!.etag);
    expect(snapCached!.snapshot.notes[0]?.description).toBe("描述一");

    // 修改已完成的 n2（size 变化）-> ETag 必须变化
    writeFileSync(
      n2Path,
      "---\nname: 002-已完成\ndescription: 完成并追加\nstatus: completed\n---\nbody\n",
      "utf8",
    );
    const snap3 = await readNotesSnapshot(planDir, ws);
    expect(snap3!.etag).not.toBe(snap1!.etag);
  });
});
