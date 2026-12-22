import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  type PathLike,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS } from "../../contract.js";
import { NANO_FLOW_DOMAIN_ROOT, type ToolRuntime } from "../runtime.js";
import {
  BINDINGS_FILE,
  defaultBindingsFile,
  readBindings,
  readNotesSnapshot,
  replaceBinding,
  resolvePlanDirectory,
  type PlanBinding,
} from "./state.js";
import { createBindTool, createCreateTool, listPlans } from "./tools.js";

const tempDirs: string[] = [];
const restoreModes: Array<{ file: string; mode: number }> = [];

const makeTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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
    const ws = join(dir, "ws");
    const p1 = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-计划一");
    const p2 = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-02-计划二");

    await replaceBinding(file, "dead-1", p1, ws);
    await replaceBinding(file, "alive-1", p1, ws, new Set());

    const before = await readBindings(file);
    expect(Object.keys(before).sort()).toEqual(["alive-1", "dead-1"]);
    expect(before["alive-1"]?.planPath).toBe(".agents/domains/d/plans/active/2026-12-01-计划一");

    const after = await replaceBinding(file, "alive-2", p2, ws, new Set(["alive-1"]));
    expect(Object.keys(after).sort()).toEqual(["alive-1", "alive-2"]);
    expect(after["dead-1"]).toBeUndefined();
    expect(after["alive-2"]?.cwd).toBe(ws);

    const disk = JSON.parse(readFileSync(file, "utf8")) as Record<string, PlanBinding>;
    expect(Object.keys(disk).sort()).toEqual(["alive-1", "alive-2"]);
  });

  it("resolvePlanDirectory handles absolute path, existing bound cwd, and workspace fallback", (): void => {
    const absBinding: PlanBinding = {
      planPath: "/abs/plan/dir",
      cwd: "/bound/ws",
      boundAt: "2026-12-01T00:00:00.000Z",
    };
    expect(resolvePlanDirectory(absBinding, "/other/ws")).toBe("/abs/plan/dir");

    const relBinding: PlanBinding = {
      planPath: ".agents/domains/d/plans/active/2026-12-01-一",
      cwd: "/bound/ws",
      boundAt: "2026-12-01T00:00:00.000Z",
    };
    expect(
      resolvePlanDirectory(
        relBinding,
        "/fallback/ws",
        (p: PathLike): boolean => p === join("/bound/ws", relBinding.planPath),
      ),
    ).toBe(join("/bound/ws", relBinding.planPath));
    expect(resolvePlanDirectory(relBinding, "/fallback/ws", (): boolean => false)).toBe(
      join("/fallback/ws", relBinding.planPath),
    );
    expect(
      resolvePlanDirectory({ ...relBinding, cwd: "" }, "/fallback/ws", (): boolean => true),
    ).toBe(join("/fallback/ws", relBinding.planPath));
  });

  it("readNotesSnapshot parses frontmatter, ignores completed/non-note entries, and surfaces bad files as blocked", async (): Promise<void> => {
    const ws = makeTempDir("nf-state-notes-");
    const planDir = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-快照");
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
    expect(snap!.snapshot.planPath).toBe(".agents/domains/d/plans/active/2026-12-01-快照");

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
    const planDir = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-缓存");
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

describe("planning/tools.ts", (): void => {
  const makeRuntime = (
    ws: string,
    rebindSpy: ToolRuntime["rebindSession"] = vi.fn(async (): Promise<void> => {}),
  ): ToolRuntime => ({
    workspace: (cwd?: string): string => cwd ?? ws,
    domainRoot: (): string => NANO_FLOW_DOMAIN_ROOT,
    domainsDir: (cwd?: string): string => join(cwd ?? ws, NANO_FLOW_DOMAIN_ROOT),
    limits: (): typeof DEFAULT_NANO_FLOW_SETTINGS => DEFAULT_NANO_FLOW_SETTINGS,
    rebindSession: rebindSpy,
    logger: { warn: (): void => {} },
  });

  it("listPlans short-circuits by domain, lifecycle, and plan, skipping directories without spec.md", async (): Promise<void> => {
    const ws = makeTempDir("nf-tools-list-");
    const domains = join(ws, NANO_FLOW_DOMAIN_ROOT);
    expect(await listPlans(domains)).toEqual([]);

    const mkPlan = (domain: string, lc: string, name: string, withSpec = true): void => {
      const p = join(domains, domain, "plans", lc, name);
      mkdirSync(p, { recursive: true });
      if (withSpec) writeFileSync(join(p, "spec.md"), "# spec\n", "utf8");
    };

    mkPlan("alpha", "active", "2026-12-01-共有");
    mkPlan("alpha", "reference", "2026-12-01-共有");
    mkPlan("alpha", "active", "2026-12-02-缺规格", false);
    mkPlan("alpha", "custom-ignored", "2026-12-03-忽略");
    mkPlan("beta", "archived", "2026-12-01-共有");

    expect(
      (await listPlans(domains)).map(
        (p: { domain: string; lifecycle: string; name: string }): string =>
          `${p.domain}/${p.lifecycle}/${p.name}`,
      ),
    ).toEqual([
      "alpha/active/2026-12-01-共有",
      "alpha/reference/2026-12-01-共有",
      "beta/archived/2026-12-01-共有",
    ]);
    expect((await listPlans(domains, { domain: "alpha" })).length).toBe(2);
    expect((await listPlans(domains, { lifecycle: "archived" })).length).toBe(1);
    expect((await listPlans(domains, { plan: "2026-12-01-共有" })).length).toBe(3);
    expect(
      (await listPlans(domains, { domain: "alpha", lifecycle: "active", plan: "2026-12-01-共有" }))
        .length,
    ).toBe(1);
  });

  it("nano_flow_create scaffolds domain and plan, validates args, and preserves GUIDE.md", async (): Promise<void> => {
    const ws = makeTempDir("nf-tools-create-dp-");
    const domains = join(ws, NANO_FLOW_DOMAIN_ROOT);
    const tool = createCreateTool(makeRuntime(ws));

    await expect(tool.execute("not-obj")).rejects.toThrow("工具参数必须是对象");
    await expect(tool.execute({ kind: "unknown", domain: "d" })).rejects.toThrow(
      "kind 必须是 domain | plan | note",
    );
    await expect(tool.execute({ domain: "BadDomain" })).rejects.toThrow("domain 必须是 kebab-case");
    await expect(tool.execute({ domain: "../escape" })).rejects.toThrow("domain 必须是 kebab-case");

    const dOut1 = await tool.execute({
      domain: "shop",
      name: "电商域",
      description: "订单与商品",
    });
    expect(dOut1).toContain("已创建/检查 domain: shop");
    expect(dOut1).toContain("新建:");
    expect(readFileSync(join(domains, "shop", "CONTEXT.md"), "utf8")).toContain("电商域");
    expect(readFileSync(join(domains, "GUIDE.md"), "utf8")).toBe("");
    expect(existsSync(join(domains, "CONTEXT-MAP.md"))).toBe(true);

    writeFileSync(join(domains, "GUIDE.md"), "# 已有快照，不可覆盖\n", "utf8");
    expect(await tool.execute({ kind: "domain", domain: "shop" })).toContain("已存在:");
    expect(readFileSync(join(domains, "GUIDE.md"), "utf8")).toBe("# 已有快照，不可覆盖\n");

    await expect(
      tool.execute({ kind: "plan", domain: "shop", name: "2026-02-30-非法日期" }),
    ).rejects.toThrow("Plan name 必须是 YYYY-MM-DD-中文工作名");
    await expect(
      tool.execute({ kind: "plan", domain: "shop", name: "2026-12-01-english-only" }),
    ).rejects.toThrow("Plan name 必须是 YYYY-MM-DD-中文工作名");
    await expect(
      tool.execute({ kind: "plan", domain: "shop", name: "2026-12-01-/../../越界" }),
    ).rejects.toThrow("Plan name 必须是 YYYY-MM-DD-中文工作名");
    await expect(
      tool.execute({ kind: "plan", domain: "shop", name: "2026-12-01-../越界" }),
    ).rejects.toThrow("Plan name 必须是 YYYY-MM-DD-中文工作名");
    await expect(
      tool.execute({
        kind: "plan",
        domain: "shop",
        name: "2026-12-01-支付改造",
        lifecycle: "invalid",
      }),
    ).rejects.toThrow("lifecycle 必须是 active | reference | archived");

    const pOut = await tool.execute({
      kind: "plan",
      domain: "pay",
      name: "2026-12-01-支付改造",
      description: "核心支付改造",
    });
    expect(pOut).toContain("已创建 Plan: pay/active/2026-12-01-支付改造");
    expect(pOut).toContain("顺带创建:");
    expect(
      existsSync(join(domains, "pay", "plans", "active", "2026-12-01-支付改造", "spec.md")),
    ).toBe(true);
    await expect(
      tool.execute({ kind: "plan", domain: "pay", name: "2026-12-01-支付改造" }),
    ).rejects.toThrow("Plan 已存在");
  });

  it("nano_flow_create scaffolds note with smallest gap numbering, validation, and disambiguation", async (): Promise<void> => {
    const ws = makeTempDir("nf-tools-create-note-");
    const tool = createCreateTool(makeRuntime(ws));
    await tool.execute({ domain: "shop" });
    await tool.execute({ kind: "plan", domain: "pay", name: "2026-12-01-支付改造" });

    await expect(tool.execute({ kind: "note", domain: "shop", title: "无计划" })).rejects.toThrow(
      "当前域没有 active 的 Plan",
    );
    await expect(
      tool.execute({ kind: "note", domain: "pay", plan: "2026-12-99-不存在", title: "x" }),
    ).rejects.toThrow("找不到 Plan 2026-12-99-不存在");
    await expect(tool.execute({ kind: "note", domain: "pay" })).rejects.toThrow(
      "name 或 title 至少提供一个",
    );
    await expect(tool.execute({ kind: "note", domain: "pay", name: "bad-name" })).rejects.toThrow(
      "note name 不合法",
    );
    await expect(
      tool.execute({ kind: "note", domain: "pay", name: "001-/../../越界" }),
    ).rejects.toThrow("路径分隔符");

    expect(await tool.execute({ kind: "note", domain: "pay", title: "首条交付.md" })).toContain(
      "001-首条交付.md",
    );
    expect(
      await tool.execute({
        kind: "note",
        domain: "pay",
        name: "003-第三条",
        description: "显式三号",
      }),
    ).toContain("003-第三条.md");
    expect(await tool.execute({ kind: "note", domain: "pay", title: "补缺二号" })).toContain(
      "002-补缺二号.md",
    );
    await expect(tool.execute({ kind: "note", domain: "pay", name: "003-第三条" })).rejects.toThrow(
      "note 已存在",
    );

    await tool.execute({ kind: "plan", domain: "pay", name: "2026-12-02-清结算" });
    await expect(tool.execute({ kind: "note", domain: "pay", title: "歧义" })).rejects.toThrow(
      "找到多个 Plan",
    );
    expect(
      await tool.execute({
        kind: "note",
        domain: "pay",
        plan: "2026-12-02-清结算",
        title: "唯一目标",
      }),
    ).toContain("2026-12-02-清结算/001-唯一目标.md");
  });

  it("nano_flow_bind matches uniquely and reports not-found or ambiguity", async (): Promise<void> => {
    const ws = makeTempDir("nf-tools-bind-");
    const rebindSpy = vi.fn(async (): Promise<void> => {});
    const rt = makeRuntime(ws, rebindSpy);
    const createTool = createCreateTool(rt);
    const bindTool = createBindTool(rt);

    await createTool.execute({ kind: "plan", domain: "d1", name: "2026-12-01-同名计划" });
    await createTool.execute({ kind: "plan", domain: "d2", name: "2026-12-01-同名计划" });
    await createTool.execute({
      kind: "plan",
      domain: "d1",
      name: "2026-12-02-唯一计划",
      lifecycle: "reference",
    });

    await expect(bindTool.execute(null, { sessionId: "s1" })).rejects.toThrow("工具参数必须是对象");
    await expect(bindTool.execute({ plan: "2026-12-02-唯一计划" })).rejects.toThrow(
      "无法确定当前会话",
    );
    await expect(
      bindTool.execute(
        { plan: "2026-12-09-不存在", domain: "d1", lifecycle: "active" },
        { sessionId: "s1" },
      ),
    ).rejects.toThrow("找不到 Plan: 2026-12-09-不存在（domain=d1）（lifecycle=active）");
    await expect(
      bindTool.execute({ plan: "2026-12-01-同名计划" }, { sessionId: "s1" }),
    ).rejects.toThrow("找到多个同名 Plan，请补 domain 或 lifecycle");

    const out1 = await bindTool.execute({ plan: "2026-12-02-唯一计划" }, { sessionId: "s1" });
    expect(out1).toContain("已绑定 Plan: d1/reference/2026-12-02-唯一计划");
    expect(rebindSpy).toHaveBeenLastCalledWith(
      "s1",
      join(ws, NANO_FLOW_DOMAIN_ROOT, "d1", "plans", "reference", "2026-12-02-唯一计划"),
      ws,
    );

    const out2 = await bindTool.execute(
      { plan: "2026-12-01-同名计划", domain: "d2", lifecycle: "active" },
      { sessionId: "s1" },
    );
    expect(out2).toContain("已绑定 Plan: d2/active/2026-12-01-同名计划");
  });

  it("blocks ../ path traversal in listPlans, nano_flow_bind, and nano_flow_create(kind=note)", async (): Promise<void> => {
    const root = makeTempDir("nf-tools-traversal-");
    const ws = join(root, "ws");
    const domains = join(ws, NANO_FLOW_DOMAIN_ROOT);
    const outsidePlan = join(root, "outside");
    const outsideDomainPlan = join(root, "outside-domain", "plans", "active", "2026-12-01-越界");
    mkdirSync(outsidePlan, { recursive: true });
    mkdirSync(outsideDomainPlan, { recursive: true });
    writeFileSync(join(outsidePlan, "spec.md"), "# outside\n", "utf8");
    writeFileSync(join(outsideDomainPlan, "spec.md"), "# outside domain\n", "utf8");

    const rebindSpy = vi.fn(async (): Promise<void> => {});
    const rt = makeRuntime(ws, rebindSpy);
    const createTool = createCreateTool(rt);
    const bindTool = createBindTool(rt);
    await createTool.execute({ kind: "plan", domain: "safe", name: "2026-12-01-合法计划" });

    expect(await listPlans(domains, { domain: "../../../outside-domain" })).toEqual([]);
    expect(await listPlans(domains, { domain: "safe", plan: "../../../../../../outside" })).toEqual(
      [],
    );

    await expect(
      bindTool.execute(
        { plan: "../../../../../../outside", domain: "safe", lifecycle: "active" },
        { sessionId: "s1" },
      ),
    ).rejects.toThrow("找不到 Plan");
    await expect(
      bindTool.execute(
        { plan: "2026-12-01-越界", domain: "../../../outside-domain" },
        { sessionId: "s1" },
      ),
    ).rejects.toThrow("找不到 Plan");
    expect(rebindSpy).not.toHaveBeenCalled();

    await expect(
      createTool.execute({
        kind: "note",
        domain: "safe",
        lifecycle: "active",
        plan: "../../../../../../outside",
        title: "越界笔记",
      }),
    ).rejects.toThrow("找不到 Plan");
    expect(existsSync(join(outsidePlan, "001-越界笔记.md"))).toBe(false);
  });
});
