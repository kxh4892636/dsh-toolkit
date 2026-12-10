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
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, NANO_FLOW_PRESET_ID } from "../../contract.js";
import { NANO_FLOW_DOMAIN_ROOT, type ToolRuntime } from "../runtime.js";
import { attachPlanLog, type PersistenceLike } from "./plan-log.js";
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

afterEach(() => {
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

describe("planning/state.ts", () => {
  it("computes defaultBindingsFile and caches/invalidates readBindings", async () => {
    expect(defaultBindingsFile("/custom/home")).toBe(
      join("/custom/home", "toolkit", BINDINGS_FILE),
    );
    expect(defaultBindingsFile()).toContain(join("toolkit", BINDINGS_FILE));

    const dir = makeTempDir("nf-state-bind-");
    const file = join(dir, "bindings.json");

    // 缺失文件返回 {}
    expect(await readBindings(file)).toEqual({});

    // 非法 JSON 与非对象 JSON 返回 {}
    writeFileSync(file, "{bad json", "utf8");
    expect(await readBindings(file)).toEqual({});

    writeFileSync(file, "[1, 2, 3]", "utf8");
    const arrTime = new Date(Date.now() + 2000);
    utimesSync(file, arrTime, arrTime);
    expect(await readBindings(file)).toEqual({});

    // 有效绑定表 + 返回浅拷贝不污染缓存
    const raw1 = JSON.stringify({
      s1: { planPath: "a/plan1", cwd: "/ws", boundAt: "2026-12-01T00:00:00.000Z" },
    });
    writeFileSync(file, raw1, "utf8");
    const t1 = new Date(Date.now() + 4000);
    utimesSync(file, t1, t1);

    const first = await readBindings(file);
    expect(first["s1"]?.planPath).toBe("a/plan1");
    first["s1"] = { planPath: "mutated", cwd: "/x", boundAt: "x" };

    // 同 mtimeMs & 同 size 命中缓存（即使改写同长度内容并还原 mtime 仍返回缓存值）
    const exactT1 = statSync(file).mtime;
    const sameLenRaw = JSON.stringify({
      s1: { planPath: "a/planX", cwd: "/ws", boundAt: "2026-12-01T00:00:00.000Z" },
    });
    expect(sameLenRaw.length).toBe(raw1.length);
    writeFileSync(file, sameLenRaw, "utf8");
    utimesSync(file, exactT1, exactT1);
    const cached = await readBindings(file);
    expect(cached["s1"]?.planPath).toBe("a/plan1");

    // 推进 mtime 使缓存失效 -> 读出新内容
    const t2 = new Date(exactT1.getTime() + 5000);
    utimesSync(file, t2, t2);
    const refreshed = await readBindings(file);
    expect(refreshed["s1"]?.planPath).toBe("a/planX");

    // 删除文件后缓存失效并返回 {}
    rmSync(file);
    expect(await readBindings(file)).toEqual({});
  });

  it("replaceBinding writes atomically and prunes dead sessions when aliveIds provided", async () => {
    const dir = makeTempDir("nf-state-replace-");
    const file = join(dir, "nested", "bindings.json");
    const ws = join(dir, "ws");
    const p1 = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-计划一");
    const p2 = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-02-计划二");

    await replaceBinding(file, "dead-1", p1, ws);
    await replaceBinding(file, "alive-1", p1, ws, new Set()); // 空 aliveIds 不清理

    const before = await readBindings(file);
    expect(Object.keys(before).sort()).toEqual(["alive-1", "dead-1"]);
    expect(before["alive-1"]?.planPath).toBe(".agents/domains/d/plans/active/2026-12-01-计划一");

    // 单事务按 aliveIds 清理 dead-1 并写入 alive-2
    const after = await replaceBinding(file, "alive-2", p2, ws, new Set(["alive-1"]));
    expect(Object.keys(after).sort()).toEqual(["alive-1", "alive-2"]);
    expect(after["dead-1"]).toBeUndefined();
    expect(after["alive-2"]?.cwd).toBe(ws);

    // 磁盘持久化一致
    const disk = JSON.parse(readFileSync(file, "utf8")) as Record<string, PlanBinding>;
    expect(Object.keys(disk).sort()).toEqual(["alive-1", "alive-2"]);
  });

  it("resolvePlanDirectory handles absolute path, existing bound cwd, and workspace fallback", () => {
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
        (p) => p === join("/bound/ws", relBinding.planPath),
      ),
    ).toBe(join("/bound/ws", relBinding.planPath));

    expect(resolvePlanDirectory(relBinding, "/fallback/ws", () => false)).toBe(
      join("/fallback/ws", relBinding.planPath),
    );

    expect(resolvePlanDirectory({ ...relBinding, cwd: "" }, "/fallback/ws", () => true)).toBe(
      join("/fallback/ws", relBinding.planPath),
    );
  });

  it("readNotesSnapshot reads 4KB head with cache, computes weak ETag, ignores completed, and surfaces bad files as blocked", async () => {
    const ws = makeTempDir("nf-state-notes-");
    const planDir = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-快照");

    // 目录不存在返回 null
    expect(await readNotesSnapshot(planDir, ws)).toBeNull();
    mkdirSync(planDir, { recursive: true });

    // 非 note 文件和匹配 note 命名格式的目录都应被忽略
    writeFileSync(join(planDir, "spec.md"), "# spec", "utf8");
    writeFileSync(join(planDir, "notes_index.md"), "# index", "utf8");
    mkdirSync(join(planDir, "099-伪目录.md"));

    // 正常 note（含 CRLF、>10KB 大正文验证 4KB 读头）
    const hugeBody = "x".repeat(12 * 1024);
    const n1Path = join(planDir, "001-正常进行.md");
    writeFileSync(
      n1Path,
      [
        "---",
        "name: 001-自定义名",
        "description: 描述一",
        "status: in_progress",
        "next_step: 继续实现",
        "---",
        hugeBody,
      ].join("\r\n"),
      "utf8",
    );
    // 固定整秒 mtime，避免 Linux 纳秒精度在 Date 往返时抖动
    const fixedN1Time = new Date(Math.floor(Date.now() / 1000) * 1000);
    utimesSync(n1Path, fixedN1Time, fixedN1Time);

    // completed note -> 忽略，不出现在 snapshot.notes
    const n2Path = join(planDir, "002-已完成.md");
    writeFileSync(
      n2Path,
      "---\nname: 002-已完成\ndescription: 完成\nstatus: completed\n---\nbody\n",
      "utf8",
    );

    // blocked note（缺 name 时回落文件名）
    writeFileSync(
      join(planDir, "003-阻塞项.md"),
      "---\ndescription: 等待接口\nstatus: blocked\nreason: 外部依赖未就绪\nnext_step: 催促上游\n---\n",
      "utf8",
    );

    // 坏文件集合：缺 frontmatter、未闭合、YAML 错误、非对象 YAML、无效 status
    writeFileSync(join(planDir, "004-缺头.md"), "# 无 frontmatter\n", "utf8");
    writeFileSync(
      join(planDir, "005-未闭合.md"),
      "---\nname: 005-未闭合\nstatus: pending\n",
      "utf8",
    );
    writeFileSync(join(planDir, "006-坏yaml.md"), "---\nname: [unclosed\n---\n", "utf8");
    writeFileSync(join(planDir, "007-非对象.md"), "---\n- item1\n- item2\n---\n", "utf8");
    writeFileSync(
      join(planDir, "008-坏状态.md"),
      "---\nname: 008-坏状态\ndescription: d\nstatus: weird\n---\n",
      "utf8",
    );

    // 不可读文件 -> 无法读取文件头（仅在非 root 环境可测）
    const n9Path = join(planDir, "009-不可读.md");
    writeFileSync(n9Path, "---\nstatus: pending\n---\n", "utf8");
    utimesSync(n9Path, fixedN1Time, fixedN1Time);
    const isNonRoot = typeof process.getuid === "function" && process.getuid() !== 0;
    if (isNonRoot) {
      chmodSync(n9Path, 0o000);
      restoreModes.push({ file: n9Path, mode: 0o644 });
    }

    const snap1 = await readNotesSnapshot(planDir, ws);
    expect(snap1).not.toBeNull();
    expect(snap1!.etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(snap1!.snapshot.planName).toBe("2026-12-01-快照");
    expect(snap1!.snapshot.planPath).toBe(".agents/domains/d/plans/active/2026-12-01-快照");

    const byName = new Map(snap1!.snapshot.notes.map((n) => [n.name, n]));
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
    expect(byName.get("004-缺头")?.status).toBe("blocked");
    expect(byName.get("004-缺头")?.reason).toContain("缺少 frontmatter");
    expect(byName.get("005-未闭合")?.reason).toContain("frontmatter 未闭合");
    expect(byName.get("006-坏yaml")?.reason).toContain("frontmatter YAML 解析失败");
    expect(byName.get("007-非对象")?.reason).toContain("frontmatter 必须是对象");
    expect(byName.get("008-坏状态")?.reason).toContain("status 无效");
    if (isNonRoot) {
      expect(byName.get("009-不可读")?.status).toBe("blocked");
      expect(byName.get("009-不可读")?.reason).toBe("无法读取文件头");
      // 恢复权限且保持完全相同的 mtime/size 后必须重试读头，不能命中脏缓存
      chmodSync(n9Path, 0o644);
      utimesSync(n9Path, fixedN1Time, fixedN1Time);
      const recovered = await readNotesSnapshot(planDir, ws);
      expect(recovered!.snapshot.notes.find((n) => n.name === "009-不可读")?.status).toBe(
        "pending",
      );
    }

    // 重复调用无变更 -> ETag 完全一致且命中单文件缓存
    const snap2 = await readNotesSnapshot(planDir, ws);
    expect(snap2!.etag).toBe(snap1!.etag);

    // 改写 n1 内容但保持相同 size 与 mtime -> 命中单文件缓存（仍返回旧 description）
    const origStat = statSync(n1Path);
    const sameSizeContent = readFileSync(n1Path, "utf8").replace("描述一", "描述二");
    expect(Buffer.byteLength(sameSizeContent)).toBe(origStat.size);
    writeFileSync(n1Path, sameSizeContent, "utf8");
    utimesSync(n1Path, fixedN1Time, fixedN1Time);
    const snapCached = await readNotesSnapshot(planDir, ws);
    expect(snapCached!.etag).toBe(snap1!.etag);
    expect(snapCached!.snapshot.notes.find((n) => n.name === "001-自定义名")?.description).toBe(
      "描述一",
    );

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

describe("planning/tools.ts", () => {
  const makeRuntime = (ws: string, rebindSpy = vi.fn(async () => {})): ToolRuntime => ({
    workspace: (cwd?: string) => cwd ?? ws,
    domainRoot: () => NANO_FLOW_DOMAIN_ROOT,
    domainsDir: (cwd?: string) => join(cwd ?? ws, NANO_FLOW_DOMAIN_ROOT),
    limits: () => DEFAULT_NANO_FLOW_SETTINGS,
    rebindSession: rebindSpy,
    logger: { warn: () => {} },
  });

  it("listPlans short-circuits by domain, lifecycle, and plan, skipping directories without spec.md", async () => {
    const ws = makeTempDir("nf-tools-list-");
    const domains = join(ws, NANO_FLOW_DOMAIN_ROOT);

    expect(await listPlans(domains)).toEqual([]);

    const mkPlan = (domain: string, lc: string, name: string, withSpec = true) => {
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
      (await listPlans(domains)).map((p) => p.domain + "/" + p.lifecycle + "/" + p.name),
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

  it("nano_flow_create scaffolds domain/plan/note, fills smallest gap, prevents traversal and overwrites", async () => {
    const ws = makeTempDir("nf-tools-create-");
    const domains = join(ws, NANO_FLOW_DOMAIN_ROOT);
    const tool = createCreateTool(makeRuntime(ws));

    // 参数校验与越界拦截
    await expect(tool.execute("not-obj")).rejects.toThrow("工具参数必须是对象");
    await expect(tool.execute({ kind: "unknown", domain: "d" })).rejects.toThrow(
      "kind 必须是 domain | plan | note",
    );
    await expect(tool.execute({ domain: "BadDomain" })).rejects.toThrow("domain 必须是 kebab-case");
    await expect(tool.execute({ domain: "../escape" })).rejects.toThrow("domain 必须是 kebab-case");

    // 1. kind=domain（缺省），不覆盖已有文件（尤其是 GUIDE.md）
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
    const dOut2 = await tool.execute({ kind: "domain", domain: "shop" });
    expect(dOut2).toContain("已存在:");
    expect(readFileSync(join(domains, "GUIDE.md"), "utf8")).toBe("# 已有快照，不可覆盖\n");

    // 2. kind=plan 校验非法日期、无中文、越界路径、非法 lifecycle、重名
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

    // 在新域下建 plan 自动补齐 domain 脚手架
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

    // 3. kind=note：自动最小空缺编号、显式 name、防越界、防覆盖、空/多 Plan 报错
    await expect(tool.execute({ kind: "note", domain: "shop", title: "无计划" })).rejects.toThrow(
      "当前域没有 active 的 Plan",
    );
    await expect(
      tool.execute({ kind: "note", domain: "pay", plan: "2026-12-99-不存在", title: "x" }),
    ).rejects.toThrow("找不到 Plan 2026-12-99-不存在");

    // 缺少 name 与 title / 非法 name / 越界 name
    await expect(tool.execute({ kind: "note", domain: "pay" })).rejects.toThrow(
      "name 或 title 至少提供一个",
    );
    await expect(tool.execute({ kind: "note", domain: "pay", name: "bad-name" })).rejects.toThrow(
      "note name 不合法",
    );
    await expect(
      tool.execute({ kind: "note", domain: "pay", name: "001-/../../越界" }),
    ).rejects.toThrow("路径分隔符");

    // 自动编号：先建 001，再手动建 003，下次用 title 自动编号应填补最小空缺 002！
    const n1 = await tool.execute({ kind: "note", domain: "pay", title: "首条交付.md" });
    expect(n1).toContain("001-首条交付.md");

    const n3 = await tool.execute({
      kind: "note",
      domain: "pay",
      name: "003-第三条",
      description: "显式三号",
    });
    expect(n3).toContain("003-第三条.md");

    const n2 = await tool.execute({ kind: "note", domain: "pay", title: "补缺二号" });
    expect(n2).toContain("002-补缺二号.md");

    // 不可覆盖已存在的 note
    await expect(tool.execute({ kind: "note", domain: "pay", name: "003-第三条" })).rejects.toThrow(
      "note 已存在",
    );

    // 同域多个 active Plan 时不传 plan 报歧义，显式传 plan 可定位
    await tool.execute({ kind: "plan", domain: "pay", name: "2026-12-02-清结算" });
    await expect(tool.execute({ kind: "note", domain: "pay", title: "歧义" })).rejects.toThrow(
      "找到多个 Plan",
    );
    const disambig = await tool.execute({
      kind: "note",
      domain: "pay",
      plan: "2026-12-02-清结算",
      title: "唯一目标",
    });
    expect(disambig).toContain("2026-12-02-清结算/001-唯一目标.md");
  });

  it("nano_flow_bind matches uniquely and reports not-found or ambiguity", async () => {
    const ws = makeTempDir("nf-tools-bind-");
    const rebindSpy = vi.fn(async () => {});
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

    // 同名跨域报消歧
    await expect(
      bindTool.execute({ plan: "2026-12-01-同名计划" }, { sessionId: "s1" }),
    ).rejects.toThrow("找到多个同名 Plan，请补 domain 或 lifecycle");

    // 精确匹配（跨 lifecycle 查找）
    const out1 = await bindTool.execute({ plan: "2026-12-02-唯一计划" }, { sessionId: "s1" });
    expect(out1).toContain("已绑定 Plan: d1/reference/2026-12-02-唯一计划");
    expect(rebindSpy).toHaveBeenLastCalledWith(
      "s1",
      join(ws, NANO_FLOW_DOMAIN_ROOT, "d1", "plans", "reference", "2026-12-02-唯一计划"),
      ws,
    );

    // 通过 domain + lifecycle 消歧后绑定成功
    const out2 = await bindTool.execute(
      { plan: "2026-12-01-同名计划", domain: "d2", lifecycle: "active" },
      { sessionId: "s1" },
    );
    expect(out2).toContain("已绑定 Plan: d2/active/2026-12-01-同名计划");
  });

  it("blocks ../ path traversal in listPlans, nano_flow_bind, and nano_flow_create(kind=note)", async () => {
    const root = makeTempDir("nf-tools-traversal-");
    const ws = join(root, "ws");
    const domains = join(ws, NANO_FLOW_DOMAIN_ROOT);
    const outsidePlan = join(root, "outside");
    const outsideDomainPlan = join(root, "outside-domain", "plans", "active", "2026-12-01-越界");
    mkdirSync(outsidePlan, { recursive: true });
    mkdirSync(outsideDomainPlan, { recursive: true });
    writeFileSync(join(outsidePlan, "spec.md"), "# outside\n", "utf8");
    writeFileSync(join(outsideDomainPlan, "spec.md"), "# outside domain\n", "utf8");

    const rebindSpy = vi.fn(async () => {});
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

describe("planning/plan-log.ts", () => {
  type Handler = (session: unknown, event: unknown) => void;
  type Ev = { type?: string; seq?: number; time?: number; data?: unknown };

  const createBus = () => {
    const handlers = new Set<Handler>();
    return {
      subscribe: (h: Handler) => {
        handlers.add(h);
        return () => {
          handlers.delete(h);
        };
      },
      emit: (session: unknown, event: unknown) => {
        for (const h of Array.from(handlers)) h(session, event);
      },
    };
  };

  it("buffers 6 event types in memory, writes once on turn/end, filters subagent/non-nano-flow, and clips UTF-8 at 8KB/4KB", async () => {
    const root = makeTempDir("nf-planlog-main-");
    const ws = join(root, "ws");
    const planDir = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-轨迹");
    mkdirSync(planDir, { recursive: true });
    const bindingsFile = join(root, "bindings.json");
    await replaceBinding(bindingsFile, "s1", planDir, ws);

    const bus = createBus();
    const warnings: string[] = [];
    const detach = attachPlanLog({
      bindingsFile,
      subscribe: bus.subscribe,
      logger: { warn: (m) => warnings.push(m) },
    });

    const logFile = join(planDir, "log.jsonl");

    // 非法输入、subagent、delegationDepth > 0、无 cwd、非 nano-flow 预设均被忽略
    bus.emit(null, {});
    bus.emit({ id: "", header: { cwd: ws } }, { type: "turn/end" });
    bus.emit({ id: "sub", header: { cwd: ws, origin: "subagent" } }, { type: "turn/end" });
    bus.emit({ id: "nest", header: { cwd: ws, delegationDepth: 1 } }, { type: "turn/end" });
    bus.emit({ id: "nocwd", header: {} }, { type: "turn/end" });

    bus.emit({ id: "other" }, { type: "agent-preset/selected", data: { agentPreset: "default" } });
    await replaceBinding(bindingsFile, "other", planDir, ws);
    bus.emit(
      { id: "other", header: { cwd: ws } },
      { type: "user/message", seq: 1, data: { content: [{ type: "text", text: "ignored" }] } },
    );
    bus.emit({ id: "other", header: { cwd: ws } }, { type: "turn/end", seq: 2, data: { turn: 1 } });

    // 正常 nano-flow 会话 s1：缓冲 6 类事件，turn/end 前绝不写盘
    const sess = { id: "s1", header: { cwd: ws } };
    bus.emit(sess, { type: "agent-preset/selected", data: { agentPreset: NANO_FLOW_PRESET_ID } });
    // 非 6 类缓冲事件被忽略
    bus.emit(sess, { type: "assistant/delta", seq: 99, data: { delta: "x" } });

    const longUser = "中".repeat(3000); // 9000 UTF-8 字节 > 8192
    const longArgs = "参".repeat(1500); // 4500 UTF-8 字节 > 4096
    const longResult = "果".repeat(1600); // 4800 UTF-8 字节 > 4096

    bus.emit(sess, { type: "turn/start", seq: 10, time: 1000, data: { turn: 1 } });
    bus.emit(sess, {
      type: "user/message",
      seq: 11,
      time: 1001,
      data: {
        content: [
          { type: "text", text: longUser },
          { type: "image", url: "ignored" },
        ],
      },
    });
    bus.emit(sess, {
      type: "tool/call",
      seq: 12,
      time: 1002,
      data: { callId: "c1", name: "read", arguments: longArgs },
    });
    bus.emit(sess, {
      type: "tool/result",
      seq: 13,
      time: 1003,
      data: {
        message: {
          source: { callId: "c1" },
          content: [{ type: "text", text: longResult }],
          isError: false,
        },
      },
    });
    // 第二个工具调用：缺 name 回落 "unknown"、toolCallId 匹配、isError=true
    bus.emit(sess, {
      type: "tool/call",
      seq: 14,
      time: 1004,
      data: { callId: "c2", arguments: "{}" },
    });
    bus.emit(sess, {
      type: "tool/result",
      seq: 15,
      time: 1005,
      data: {
        message: {
          toolCallId: "c2",
          content: [{ type: "text", text: "boom" }],
          isError: true,
        },
      },
    });
    // 第三个工具调用：无结果 -> ok: false
    bus.emit(sess, {
      type: "tool/call",
      seq: 16,
      time: 1006,
      data: { callId: "c3", name: "bash", arguments: "ls" },
    });
    bus.emit(sess, {
      type: "assistant/message",
      seq: 17,
      time: 1007,
      data: {
        message: { content: [{ type: "text", text: "回复一" }] },
        usage: { inputTokens: 100, outputTokens: 50, ignored: "str" },
      },
    });

    // turn/end 前尚未落盘
    expect(existsSync(logFile)).toBe(false);

    // turn/end 不带 data.turn 时回落到 turn/start 记录的 turn=1
    bus.emit(sess, { type: "turn/end", seq: 18, time: 2000, data: {} });

    // 空 turn（无 user/assistant/tool）不产生记录
    bus.emit(sess, { type: "turn/start", seq: 19, time: 2100, data: { turn: 2 } });
    bus.emit(sess, { type: "turn/end", seq: 20, time: 2200, data: { turn: 2 } });

    // 第二条有效 turn（追加但不重复写 session 头）
    bus.emit(sess, {
      type: "user/message",
      seq: 21,
      time: 3000,
      data: { content: [{ type: "text", text: "第二轮" }] },
    });
    bus.emit(sess, { type: "turn/end", seq: 22, time: 3500, data: { turn: 3 } });

    await detach();

    expect(warnings).toEqual([]);
    const lines = readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(lines).toHaveLength(3); // 1 session + 2 turns (空 turn 2 被跳过)
    expect(lines[0]).toMatchObject({
      type: "session",
      v: 1,
      sessionId: "s1",
      cwd: ws,
    });

    const t1 = lines[1]!;
    expect(t1["type"]).toBe("turn");
    expect(t1["turn"]).toBe(1);
    expect(t1["seq"]).toEqual([10, 18]);
    expect(t1["usage"]).toEqual({ inputTokens: 100, outputTokens: 50 });
    expect(t1["startedAt"]).toBe(new Date(1000).toISOString());
    expect(t1["endedAt"]).toBe(new Date(2000).toISOString());

    // 8KB UTF-8 截断且不出现末尾 U+FFFD 乱码
    const userText = t1["user"] as string;
    expect(Buffer.byteLength(userText, "utf8")).toBeLessThanOrEqual(8192);
    expect(userText.endsWith("\uFFFD")).toBe(false);

    // 4KB UTF-8 截断 + resultBytes 保留原始字节数
    const tools = t1["tools"] as Array<Record<string, unknown>>;
    expect(tools).toHaveLength(3);
    expect(tools[0]).toMatchObject({
      name: "read",
      ok: true,
      truncated: { args: true, result: true },
      resultBytes: Buffer.byteLength(longResult, "utf8"),
    });
    expect(Buffer.byteLength(tools[0]!["args"] as string, "utf8")).toBeLessThanOrEqual(4096);
    expect((tools[0]!["args"] as string).endsWith("\uFFFD")).toBe(false);
    expect(Buffer.byteLength(tools[0]!["result"] as string, "utf8")).toBeLessThanOrEqual(4096);
    expect((tools[0]!["result"] as string).endsWith("\uFFFD")).toBe(false);

    expect(tools[1]).toMatchObject({ name: "unknown", ok: false, result: "boom" });
    expect(tools[2]).toMatchObject({ name: "bash", ok: false, result: "" });

    expect(lines[2]).toMatchObject({
      type: "turn",
      turn: 3,
      user: "第二轮",
      seq: [21, 22],
    });
  });

  it("backfills completed turns with endedAt >= boundAt once after restart, deduplicates, and handles rebind / missing dir / errors", async () => {
    const root = makeTempDir("nf-planlog-backfill-");
    const ws = join(root, "ws");
    const planA = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-计划甲");
    const planB = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-02-计划乙");
    const missingPlan = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-03-已删");
    mkdirSync(planA, { recursive: true });
    mkdirSync(planB, { recursive: true });

    const bindingsFile = join(root, "bindings.json");
    const boundAt = "2026-12-01T10:00:00.000Z";
    const boundMs = Date.parse(boundAt);
    writeFileSync(
      bindingsFile,
      JSON.stringify({
        s1: {
          planPath: ".agents/domains/d/plans/active/2026-12-01-计划甲",
          cwd: ws,
          boundAt,
        },
        sMissing: {
          planPath: ".agents/domains/d/plans/active/2026-12-03-已删",
          cwd: ws,
          boundAt,
        },
      }),
      "utf8",
    );

    // 预置 log.jsonl：含 session 头、已落盘 turn=2、以及一条坏 JSON 行
    writeFileSync(
      join(planA, "log.jsonl"),
      [
        JSON.stringify({ type: "session", v: 1, sessionId: "s1", cwd: ws }),
        "{corrupt line",
        JSON.stringify({ type: "turn", v: 1, sessionId: "s1", turn: 2 }),
        "",
      ].join("\n"),
      "utf8",
    );

    const persistedEvents: Ev[] = [
      // turn 1：早于 boundAt，应被过滤
      { type: "turn/start", seq: 1, time: boundMs - 5000, data: { turn: 1 } },
      {
        type: "user/message",
        seq: 2,
        time: boundMs - 4000,
        data: { content: [{ type: "text", text: "早于绑定" }] },
      },
      { type: "turn/end", seq: 3, time: boundMs - 1000, data: { turn: 1 } },
      // turn 2：已在 log.jsonl 中，应去重跳过
      { type: "turn/start", seq: 4, time: boundMs + 100, data: { turn: 2 } },
      {
        type: "user/message",
        seq: 5,
        time: boundMs + 200,
        data: { content: [{ type: "text", text: "已存在轮" }] },
      },
      { type: "turn/end", seq: 6, time: boundMs + 300, data: { turn: 2 } },
      // turn 3：重启漏写（故意乱序 seq），应被回填；消息无自身 turn 继承 cur
      { type: "turn/end", seq: 9, time: boundMs + 900, data: { turn: 3 } },
      {
        type: "user/message",
        seq: 8,
        time: boundMs + 800,
        data: { content: [{ type: "text", text: "回填轮三" }] },
      },
      { type: "turn/start", seq: 7, time: boundMs + 700, data: { turn: 3 } },
      // turn 4：未结束（无 turn/end），不回填
      { type: "turn/start", seq: 10, time: boundMs + 1000, data: { turn: 4 } },
      {
        type: "user/message",
        seq: 11,
        time: boundMs + 1100,
        data: { content: [{ type: "text", text: "未关闭" }] },
      },
      // turn 5：当前轮，持久化事件比内存缓冲更全 -> 优先采用持久化事件
      { type: "turn/start", seq: 12, time: boundMs + 2000, data: { turn: 5 } },
      {
        type: "user/message",
        seq: 13,
        time: boundMs + 2100,
        data: { content: [{ type: "text", text: "当前轮完整版" }] },
      },
      {
        type: "assistant/message",
        seq: 14,
        time: boundMs + 2200,
        data: { message: { content: [{ type: "text", text: "当前轮回复" }] } },
      },
      { type: "turn/end", seq: 15, time: boundMs + 2300, data: { turn: 5 } },
    ];

    const closeSpy = vi.fn();
    const openSpy = vi.fn(async () => ({
      read: async () => ({ events: persistedEvents }),
      close: closeSpy,
    }));
    const persistence: PersistenceLike = { open: openSpy };

    const bus = createBus();
    const warnings: string[] = [];
    const detach = attachPlanLog({
      bindingsFile,
      subscribe: bus.subscribe,
      getPersistence: () => persistence,
      logger: { warn: (m) => warnings.push(m) },
    });

    const s1 = { id: "s1", header: { cwd: ws } };
    // 重启后首次仅收到当前轮的 turn/end -> 触发单次回填
    bus.emit(s1, { type: "turn/end", seq: 15, time: boundMs + 2300, data: { turn: 5 } });

    // 紧接着第 6 轮：不再重复调用 persistence.open
    bus.emit(s1, {
      type: "user/message",
      seq: 16,
      time: boundMs + 3000,
      data: { content: [{ type: "text", text: "第六轮" }] },
    });
    bus.emit(s1, { type: "turn/end", seq: 17, time: boundMs + 3100, data: { turn: 6 } });

    // 缺失 planDir 仅 warn 一次
    const sMissing = { id: "sMissing", header: { cwd: ws } };
    bus.emit(sMissing, {
      type: "user/message",
      seq: 1,
      time: boundMs + 100,
      data: { content: [{ type: "text", text: "x" }] },
    });
    bus.emit(sMissing, { type: "turn/end", seq: 2, time: boundMs + 200, data: { turn: 1 } });
    bus.emit(sMissing, {
      type: "user/message",
      seq: 3,
      time: boundMs + 300,
      data: { content: [{ type: "text", text: "y" }] },
    });
    bus.emit(sMissing, { type: "turn/end", seq: 4, time: boundMs + 400, data: { turn: 2 } });

    // 未绑定会话跳过写盘
    const sUnbound = { id: "sUnbound", header: { cwd: ws } };
    bus.emit(sUnbound, {
      type: "user/message",
      seq: 1,
      data: { content: [{ type: "text", text: "unbound" }] },
    });
    bus.emit(sUnbound, { type: "turn/end", seq: 2, data: { turn: 1 } });

    // 先等待当前队列完成后，中途切换 s1 绑定到 planB
    await new Promise((r) => setTimeout(r, 30));
    await replaceBinding(bindingsFile, "s1", planB, ws);
    bus.emit(s1, {
      type: "user/message",
      seq: 18,
      time: boundMs + 4000,
      data: { content: [{ type: "text", text: "切到计划乙" }] },
    });
    bus.emit(s1, { type: "turn/end", seq: 19, time: boundMs + 4100, data: { turn: 7 } });

    await detach();

    // 验证单次回填：open 对 s1 仅调用一次
    const s1Opens = openSpy.mock.calls.filter((c) => (c as unknown[])[0] === "s1");
    expect(s1Opens).toHaveLength(1);
    expect(closeSpy).toHaveBeenCalled();

    // planA 日志新增了 turn 3、turn 5（完整版）、turn 6，不重复 session 头也不重复 turn 2
    const planALines = readFileSync(join(planA, "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter((l) => l !== "{corrupt line")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(planALines.filter((l) => l["type"] === "session")).toHaveLength(1);
    const turnsA = planALines.filter((l) => l["type"] === "turn");
    expect(turnsA.map((t) => t["turn"])).toEqual([2, 3, 5, 6]);
    expect(turnsA[1]!["user"]).toBe("回填轮三");
    expect(turnsA[2]!["user"]).toBe("当前轮完整版");
    expect(turnsA[2]!["assistant"]).toBe("当前轮回复");
    expect(turnsA[3]!["user"]).toBe("第六轮");

    // planB 日志写了新 session 头 + turn 7
    const planBLines = readFileSync(join(planB, "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(planBLines).toHaveLength(2);
    expect(planBLines[0]!["type"]).toBe("session");
    expect(planBLines[1]).toMatchObject({ type: "turn", turn: 7, user: "切到计划乙" });

    // missingPlan 目录缺失只 warn 一次
    const missingWarns = warnings.filter((w) => w.includes(missingPlan));
    expect(missingWarns).toHaveLength(1);
  });

  it("catches flush errors and swallows throwing logger.warn safely", async () => {
    const root = makeTempDir("nf-planlog-err-");
    const ws = join(root, "ws");
    const planDir = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-异常");
    mkdirSync(planDir, { recursive: true });
    const bindingsFile = join(root, "bindings.json");
    await replaceBinding(bindingsFile, "sErr", planDir, ws);

    const bus = createBus();
    const warnSpy = vi.fn((_m: string) => {
      throw new Error("logger broken");
    });
    const detach = attachPlanLog({
      bindingsFile,
      subscribe: bus.subscribe,
      getPersistence: () => ({
        open: async () => {
          throw new Error("persistence open failed");
        },
      }),
      logger: { warn: warnSpy },
    });

    bus.emit(
      { id: "sErr", header: { cwd: ws } },
      { type: "user/message", seq: 1, data: { content: [{ type: "text", text: "hi" }] } },
    );
    bus.emit({ id: "sErr", header: { cwd: ws } }, { type: "turn/end", seq: 2, data: { turn: 1 } });

    await detach();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).toContain("persistence open failed");
  });

  it("drops unclosed turn events on next turn/start and retries backfill after transient open error", async () => {
    const root = makeTempDir("nf-planlog-reg-");
    const ws = join(root, "ws");
    const planDir = join(ws, ".agents", "domains", "d", "plans", "active", "2026-12-01-恢复");
    mkdirSync(planDir, { recursive: true });
    const bindingsFile = join(root, "bindings.json");
    const boundAt = "2026-12-01T10:00:00.000Z";
    const boundMs = Date.parse(boundAt);
    writeFileSync(
      bindingsFile,
      JSON.stringify({
        s1: { planPath: ".agents/domains/d/plans/active/2026-12-01-恢复", cwd: ws, boundAt },
      }),
      "utf8",
    );

    const history: Ev[] = [
      { type: "turn/start", seq: 1, time: boundMs + 10, data: { turn: 1 } },
      {
        type: "user/message",
        seq: 2,
        time: boundMs + 20,
        data: { content: [{ type: "text", text: "历史轮一" }] },
      },
      { type: "turn/end", seq: 3, time: boundMs + 30, data: { turn: 1 } },
    ];
    let attempts = 0;
    const openSpy = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient read fail");
      return { read: async () => ({ events: history }), close: () => {} };
    });

    const bus = createBus();
    const warnings: string[] = [];
    const detach = attachPlanLog({
      bindingsFile,
      subscribe: bus.subscribe,
      getPersistence: () => ({ open: openSpy }),
      logger: { warn: (m) => warnings.push(m) },
    });

    const s1 = { id: "s1", header: { cwd: ws } };
    // 1. 首次 turn/end 时回填失败，不得永久跳过回填
    bus.emit(s1, { type: "turn/start", seq: 4, time: boundMs + 100, data: { turn: 2 } });
    bus.emit(s1, {
      type: "user/message",
      seq: 5,
      time: boundMs + 110,
      data: { content: [{ type: "text", text: "失败轮二" }] },
    });
    bus.emit(s1, { type: "turn/end", seq: 6, time: boundMs + 120, data: { turn: 2 } });

    // 2. 未闭合轮次（缺 turn/end）紧接下一轮 turn/start -> 丢弃旧缓冲，不混入轮四
    bus.emit(s1, { type: "turn/start", seq: 7, time: boundMs + 200, data: { turn: 3 } });
    bus.emit(s1, {
      type: "user/message",
      seq: 8,
      time: boundMs + 210,
      data: { content: [{ type: "text", text: "未闭合脏消息" }] },
    });
    bus.emit(s1, { type: "turn/start", seq: 9, time: boundMs + 300, data: { turn: 4 } });
    bus.emit(s1, {
      type: "user/message",
      seq: 10,
      time: boundMs + 310,
      data: { content: [{ type: "text", text: "干净轮四" }] },
    });
    bus.emit(s1, { type: "turn/end", seq: 11, time: boundMs + 320, data: { turn: 4 } });

    // 3. 回填成功后下一轮不再重复 open
    bus.emit(s1, { type: "turn/start", seq: 12, time: boundMs + 400, data: { turn: 5 } });
    bus.emit(s1, {
      type: "user/message",
      seq: 13,
      time: boundMs + 410,
      data: { content: [{ type: "text", text: "轮五" }] },
    });
    bus.emit(s1, { type: "turn/end", seq: 14, time: boundMs + 420, data: { turn: 5 } });

    await detach();

    expect(warnings.some((w) => w.includes("transient read fail"))).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(2);
    const turns = readFileSync(join(planDir, "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((l) => l["type"] === "turn");
    expect(turns.map((t) => t["turn"])).toEqual([1, 4, 5]);
    expect(turns[0]!["user"]).toBe("历史轮一");
    expect(turns[1]!["user"]).toBe("干净轮四");
    expect(turns[2]!["user"]).toBe("轮五");
  });
});
