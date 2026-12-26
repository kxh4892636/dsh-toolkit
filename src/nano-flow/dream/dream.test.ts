import fs from "node:fs";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS } from "../../contract.js";
import type { LogEventKind, LogInputSource, LogSessionParent } from "../log-schema.js";
import type { ToolRuntime } from "../runtime.js";
import * as dream from "./scan.js";
import { createDreamTool } from "./tool.js";

type Res = dream.DreamScanResult;
type MarkRes = dream.DreamMarkResult;
type StoredPlan = Res["inventory"][number];
type Sess = Res["plans"][number]["sessions"][number];
type Turn = Sess["turns"][number];
type ExecRet = string | Promise<string>;
type Rec = Record<string, unknown>;
type TurnOpts = { source?: LogInputSource; user?: string; assistant?: string; tools?: unknown };
type PlanFx = {
  root: string;
  statePath: string;
  planRel: string;
  scan: () => Res;
  mark: (sid: string, turn: number) => MarkRes;
  writeLog: (...lines: string[]) => string;
};

const id = "f603ad8b-9d67-40a8-bbad-416861b5eb84";
const otherId = "dc3d690d-9c55-4788-9847-867d8d016b95";
const spec = (planId = id): string => `---\nid: ${planId}\nstatus: in_progress\n---\n`;
const OK_SK = { malformed: 0, unknown: 0, invalidTurn: 0 };
const tempDirs: string[] = [];
const origDshHome = process.env["DSH_HOME"];
const j = (v: unknown): string => JSON.stringify(v);
const sessOf = (r: Res): readonly Sess[] => r.plans[0]?.sessions ?? [];
const lastT = (st: MarkRes, p: string, s: string): number | undefined =>
  st.plans[p]?.sessions[s]?.lastTurn;
const hintObj = (o: Rec = {}): Rec => ({
  size: 10,
  mtimeMs: 100,
  offset: 10,
  maxTurnBySession: {},
  skipped: OK_SK,
  ...o,
});
const hasAll = (txt: unknown, items: readonly string[]): void => {
  for (const s of items) expect(txt).toContain(s);
};
const makeTempDir = (prefix = "dsh-dream-test-"): string => {
  const tmp = resolve(".temp");
  fs.mkdirSync(tmp, { recursive: true });
  const dir = fs.mkdtempSync(join(tmp, prefix));
  writeFile(dir, ".agents/nano-flow.json", "{}");
  tempDirs.push(dir);
  return dir;
};
const writeFile = (root: string, rel: string, text: string, iso?: string): string => {
  const full = join(root, rel);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  if (iso) fs.utimesSync(full, new Date(iso), new Date(iso));
  return full;
};
const makePlan = (name: string, stateRel = "state.json"): PlanFx => {
  const root = makeTempDir();
  const statePath = join(root, stateRel);
  const planRel = `.agents/plans/active/${name}`;
  writeFile(root, `${planRel}/spec.md`, spec());
  return {
    root,
    statePath,
    planRel,
    scan: (): Res => dream.scanDreamInput({ rootDir: root, statePath }),
    mark: (sid: string, turn: number): MarkRes =>
      dream.applyMarks(statePath, [{ planPath: id, sessionId: sid, turn }]),
    writeLog: (...lines: string[]): string =>
      writeFile(root, `${planRel}/log.jsonl`, `${lines.join("\n")}\n`),
  };
};
const sessionLine = (sessionId: string, parent?: LogSessionParent): string =>
  j({
    v: 2,
    id: `sess-${sessionId}`,
    type: "session",
    sessionId,
    ts: "2026-11-10T09:59:00.000Z",
    agent: { harness: "dsh", preset: "nano-flow" },
    ...(parent ? { parent } : {}),
  });
const eventLine = (sessionId: string, kind: LogEventKind = "compaction", afterTurn = 1): string =>
  j({
    v: 2,
    id: `e-${sessionId}-${afterTurn}`,
    type: "event",
    sessionId,
    afterTurn,
    kind,
    summary: "ok",
  });
const turnLine = (sessionId: string, turn: number, o: TurnOpts = {}): string =>
  j({
    v: 2,
    id: `t-${sessionId}-${turn}`,
    type: "turn",
    sessionId,
    turn,
    startedAt: "2026-11-10T10:00:00.000Z",
    input: { source: o.source ?? "human", text: o.user ?? "完成任务" },
    output: { text: o.assistant ?? "已完成" },
    tools: o.tools ?? [{ name: "read", args: "{}", ok: true, result: "ok" }],
  });
const badTurn = (o: Rec): string => j({ ...(JSON.parse(turnLine("m", 1)) as Rec), ...o });
const makeRuntime = (workspaceDir: string, domainRoot = ".agents/skills"): ToolRuntime => ({
  workspace: (cwd?: string): string => resolve(cwd ?? workspaceDir),
  domainRoot: (): string => domainRoot,
  domainsDir: (cwd?: string): string => join(resolve(cwd ?? workspaceDir), domainRoot),
  limits: (): typeof DEFAULT_NANO_FLOW_SETTINGS => DEFAULT_NANO_FLOW_SETTINGS,
  rebindSession: async (): Promise<void> => {},
  logger: { warn: (): void => {} },
});

afterEach((): void => {
  vi.restoreAllMocks();
  if (origDshHome === undefined) delete process.env["DSH_HOME"];
  else process.env["DSH_HOME"] = origDshHome;
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("scan.ts", (): void => {
  it("defaultStatePath 遵循 DSH_HOME 路径", (): void => {
    const home = makeTempDir("dsh-home-");
    process.env["DSH_HOME"] = home;
    expect(dream.defaultStatePath()).toBe(join(home, "toolkit", "nano-flow-dream.json"));
  });

  it("v3 游标读写与损坏、非对象、旧 v1/v2 自动重置及坏 logHints 回落", (): void => {
    const { root, planRel, scan, writeLog } = makePlan("2026-11-10-游标测试", "state/dream.json");
    writeLog(turnLine("s1", 1));
    for (const raw of [null, "{not-valid-json", "[]"]) {
      if (raw !== null) writeFile(root, "state/dream.json", raw);
      expect(scan().state).toEqual({ version: 3, plans: {} });
    }
    for (const version of [1, 2]) {
      const legacy = j({ version, plans: { [planRel]: { sessions: { s1: { lastSeq: 50 } } } } });
      writeFile(root, "state/dream.json", legacy);
      const resOld = scan();
      expect(resOld.state).toEqual({ version: 3, plans: {} });
      expect(sessOf(resOld)[0]?.turns).toHaveLength(1);
    }
    const sp = { sub1: { sessionId: "m1", agentName: "w" }, bad: { sessionId: "" } };
    const logHints = {
      good: hintObj({ maxTurnBySession: { s1: 1 }, sessionParents: sp }),
      badSize: hintObj({ size: "10" }),
      badSkipped: hintObj({ skipped: { malformed: 0, unknown: "x", invalidTurn: 0 } }),
      oldSeqHint: { size: 10, mtimeMs: 100, offset: 10, maxSeqBySession: {}, skipped: OK_SK },
    };
    writeFile(root, "state/dream.json", j({ version: 3, plans: "bad-plans", logHints }));
    const rMixed = scan();
    expect([rMixed.state.plans, Object.keys(rMixed.state.logHints ?? {})]).toEqual([{}, ["good"]]);
    expect(rMixed.state.logHints?.["good"]?.sessionParents).toEqual({ sub1: sp.sub1 });
  });

  it("logHints 覆盖 0 字节跳过、分块增量读（保留子代理标注）与截断/mtime/未覆盖回退", (): void => {
    const { statePath, scan, mark, writeLog } = makePlan("2026-11-10-增量读", "cursor/d.json");
    const logFile = writeLog(
      sessionLine("s1"),
      sessionLine("sub1", { sessionId: "s1", agentName: "helper" }),
      turnLine("s1", 1),
      "{bad-json}",
    );
    const first = scan();
    expect(sessOf(first)[0]?.turns).toHaveLength(1);
    expect(first.warnings[0]?.skipped).toEqual({ malformed: 1, unknown: 0, invalidTurn: 0 });
    const marked = mark("s1", 1);
    expect(marked.logHints?.[id]?.offset).toBe(fs.statSync(logFile).size);
    expect(marked.logHints?.[id]?.maxTurnBySession).toEqual({ s1: 1 });

    // 未变更：0 字节跳过，不打开 log.jsonl，保留 skipped
    const openSpy = vi.spyOn(fs, "openSync");
    const skippedRes = scan();
    const logOpens = openSpy.mock.calls.filter(
      (c: unknown[]): boolean => resolve(String(c[0])) === resolve(logFile),
    );
    expect([logOpens, skippedRes.plans]).toEqual([[], []]);
    expect(skippedRes.warnings[0]?.skipped).toEqual({ malformed: 1, unknown: 0, invalidTurn: 0 });
    openSpy.mockRestore();

    // 追加新行：从 hint.offset 按 64KB 块增量流式读，保留 sub1 父会话标注
    const prevSize = fs.statSync(logFile).size;
    const more = [
      turnLine("s1", 2, { user: "追加轮次" }),
      turnLine("sub1", 1, { source: "subagent", user: "子任务" }),
      j({ type: "run" }),
    ];
    fs.appendFileSync(logFile, `${more.join("\n")}\n`, "utf8");
    const readSpy = vi.spyOn(fs, "readSync");
    const incRes = scan();
    const hasChunkRead = readSpy.mock.calls.some(
      (c: readonly unknown[]): boolean => c[4] === prevSize && c[3] === 64 * 1024,
    );
    expect(hasChunkRead).toBe(true);
    const incSess = sessOf(incRes);
    expect(incSess.map((s: Sess): string => s.sessionId)).toEqual(["s1", "sub1"]);
    expect(incSess[0]?.turns[0]?.user).toBe("追加轮次");
    expect(incSess[1]?.parent).toEqual({ sessionId: "s1", agentName: "helper" });
    expect(incRes.warnings[0]?.skipped).toEqual({ malformed: 1, unknown: 1, invalidTurn: 0 });
    readSpy.mockRestore();
    dream.applyMarks(statePath, [
      { planPath: id, sessionId: "s1", turn: 2 },
      { planPath: id, sessionId: "sub1", turn: 1 },
    ]);

    // 截断变短：回退重读；同大小改 mtime：重读；未覆盖会话：报出 s2
    const shortContent = `${turnLine("s1", 3, { user: "截断后" })}\n`;
    fs.writeFileSync(logFile, shortContent, "utf8");
    const truncRes = scan();
    expect([sessOf(truncRes)[0]?.turns[0]?.user, truncRes.warnings]).toEqual(["截断后", []]);

    mark("s1", 3);
    const sameSize = `${turnLine("s1", 4, { user: "同大小" })}\n`;
    expect(Buffer.byteLength(sameSize)).toBe(Buffer.byteLength(shortContent));
    writeFile(dirname(logFile), "log.jsonl", sameSize, "2026-12-01T00:00:00.000Z");
    expect(sessOf(scan())[0]?.turns[0]?.user).toBe("同大小");

    writeLog(turnLine("s1", 5), turnLine("s2", 1, { user: "未标记会话" }));
    scan();
    mark("s1", 5);
    const uncov = sessOf(scan());
    expect(uncov.map((s: Sess): string => s.sessionId)).toEqual(["s1", "s2"]);
    expect(uncov[1]?.turns[0]?.user).toBe("未标记会话");
  });

  it("尾部无换行半行时 offset 停在上一个 \n，补齐换行后增量读完整解析且 0 malformed", (): void => {
    const { root, planRel, scan, mark } = makePlan("2026-11-10-半行边界");
    const line1 = `${turnLine("s1", 1, { user: "首轮" })}\n`;
    const full2 = turnLine("s1", 2, { user: "补全后完整解析" });
    const cut = Math.floor(full2.length / 2);
    const logFile = writeFile(root, `${planRel}/log.jsonl`, `${line1}${full2.slice(0, cut)}`);

    const r1 = scan();
    expect(sessOf(r1)[0]?.turns.map((t: Turn): number => t.turn)).toEqual([1]);
    expect(r1.warnings).toEqual([]);
    const off1 = mark("s1", 1).logHints?.[id]?.offset;
    expect(off1).toBe(Buffer.byteLength(line1, "utf8"));
    expect(off1).toBeLessThan(fs.statSync(logFile).size);

    fs.appendFileSync(logFile, `${full2.slice(cut)}\n`, "utf8");
    const r2 = scan();
    expect([r2.warnings, sessOf(r2)[0]?.turns[0]?.user]).toEqual([[], "补全后完整解析"]);
    expect(mark("s1", 2).logHints?.[id]?.offset).toBe(fs.statSync(logFile).size);
  });

  it("状态文件含负 offset 或 offset > size 时 isHint 拒绝并回退全量重读", (): void => {
    const { root, scan, writeLog } = makePlan("2026-11-10-坏偏移");
    const logFile = writeLog(turnLine("s1", 1), turnLine("s1", 2, { user: "全量兜底" }));
    const { size, mtimeMs } = fs.statSync(logFile);
    const bads = [
      { size, offset: -1 },
      { size, offset: size + 1 },
      { size: -5, offset: 0 },
      { size, offset: 1.5 },
    ];
    for (const bad of bads) {
      const hint = hintObj({ ...bad, mtimeMs, maxTurnBySession: { s1: 1 } });
      const plans = { [id]: { sessions: { s1: { lastTurn: 1 } } } };
      writeFile(root, "state.json", j({ version: 3, plans, logHints: { [id]: hint } }));
      const res = scan();
      expect(res.state.logHints).toBeUndefined();
      expect(sessOf(res)[0]?.turns[0]?.user).toBe("全量兜底");
    }
  });

  it("读盘失败时 warnings 显式告警、报告含读取失败且不污染 pendingHints，恢复后可重扫", (): void => {
    const { planRel, scan, mark, writeLog } = makePlan("2026-11-10-读失败恢复");
    const logFile = writeLog(turnLine("s1", 1));
    scan();
    mark("s1", 1);
    const size1 = fs.statSync(logFile).size;
    fs.appendFileSync(logFile, `${turnLine("s1", 2, { user: "不能丢" })}\n`, "utf8");

    const realOpen = fs.openSync;
    const openSpy = vi
      .spyOn(fs, "openSync")
      .mockImplementation((p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null): number => {
        if (resolve(String(p)) === resolve(logFile)) throw new Error("EACCES");
        return realOpen(p, flags, mode);
      });
    const failed = scan();
    expect(failed.plans).toEqual([]);
    expect(failed.warnings).toEqual([{ planPath: planRel, skipped: OK_SK, readError: "EACCES" }]);
    expect(dream.formatReport(failed)).toContain(`- ${planRel}：读取失败（EACCES）`);
    expect(mark("s1", 1).logHints?.[id]?.offset).toBe(size1);
    openSpy.mockRestore();

    const readSpy = vi.spyOn(fs, "readSync").mockImplementation((): number => {
      throw new Error("EIO");
    });
    expect(scan().warnings[0]?.readError).toBe("EIO");
    expect(mark("s1", 1).logHints?.[id]?.offset).toBe(size1);
    readSpy.mockRestore();
    expect(sessOf(scan())[0]?.turns[0]?.user).toBe("不能丢");
  });

  it("纯 v2 校验：event/session 静默跳过、旧 v1 计入 unknown、无效 turn 计入 invalidTurn、子代理独立游标", (): void => {
    const { planRel, scan, mark, writeLog } = makePlan("2026-11-10-日志清洗");
    const tenTools = Array.from({ length: 10 }, (_: unknown, i: number): { name: string } => ({
      name: `tool_${i}`,
    }));
    const badTurns: Rec[] = [
      { sessionId: "" },
      { turn: 0 },
      { turn: 1.5 },
      { input: "bad" },
      { input: { text: 123 } },
      { output: { text: null } },
    ];
    writeLog(
      "\n   \nnot-json\n123",
      sessionLine("main-1"),
      sessionLine("sub-1", { sessionId: "main-1", agentName: "reviewer" }),
      eventLine("main-1", "compaction", 1),
      eventLine("sub-1", "session_end", 1),
      j({ type: "session", id: "legacy-v1" }),
      j({ type: "turn", sessionId: "s1", seq: [1, 2], user: "旧", assistant: "旧" }),
      j({ v: 1, type: "turn", sessionId: "s1", turn: 1 }),
      j({ v: 2, type: "metric", sessionId: "main-1" }),
      ...badTurns.map(badTurn),
      turnLine("main-1", 1, {
        user: `${"用户长文本内容测试".repeat(12)}\n多行`,
        assistant: "  主回复\n换行  ",
        tools: [{ name: "ok" }, { bad: 1 }, "str", ...tenTools],
      }),
      turnLine("main-1", 2, { user: "第二轮", tools: "not-array" }),
      turnLine("sub-1", 1, { source: "subagent", user: "子代理一轮", assistant: "子回复" }),
    );

    const res = scan();
    expect(res.warnings).toEqual([
      { planPath: planRel, skipped: { malformed: 2, unknown: 4, invalidTurn: 6 } },
    ]);
    const [m, sub] = sessOf(res);
    expect([m?.sessionId, sub?.sessionId]).toEqual(["main-1", "sub-1"]);
    expect([
      m?.turns[0]?.user.length,
      m?.turns[0]?.user.endsWith("…"),
      m?.turns[0]?.assistant,
    ]).toEqual([81, true, "主回复 换行"]);
    expect([m?.turns[0]?.tools.length, m?.turns[1]?.tools]).toEqual([8, []]);
    expect([sub?.parent, sub?.turns[0]?.source]).toEqual([
      { sessionId: "main-1", agentName: "reviewer" },
      "subagent",
    ]);

    mark("main-1", 1);
    const after = scan();
    const sAfter = sessOf(after);
    expect(sAfter.map((s: Sess): number[] => s.turns.map((t: Turn): number => t.turn))).toEqual([
      [2],
      [1],
    ]);
    expect(dream.formatReport(after)).toContain("sub-1 [子代理 reviewer←main-1]：游标 lastTurn 0");
  });

  it("512B 读头提取 status、超 512B frontmatter 回落整文件与边界截断保护", (): void => {
    const { root, planRel, scan } = makePlan("2026-11-10-头解析");
    const pad = "a".repeat(520);
    const files: ReadonlyArray<[string, string]> = [
      [
        "spec.md",
        `---\nid: ${id}\nname: 长头\ndescription: ${pad}\nstatus: "in_progress"\n---\n正文\n`,
      ],
      ["001-正常完成.md", "---\nname: 001\nstatus: 'completed'\n---\n"],
      ["002-前缀完成.md", `---\nname: 002\nstatus: completed\ndescription: ${pad}\n---\n`],
      ["003-无头长文.md", "x".repeat(600)],
      ["004-空文件.md", ""],
      ["005-未闭合头.md", `---\nname: 005\ndescription: ${"b".repeat(520)}\nstatus: completed\n`],
    ];
    for (const [f, txt] of files) writeFile(root, `${planRel}/${f}`, txt);

    const readSpy = vi.spyOn(fs, "readFileSync");
    const sp = scan().inventory[0];
    expect([sp?.specStatus, sp?.notesTotal, sp?.notesCompleted]).toEqual(["in_progress", 5, 2]);
    const targets = readSpy.mock.calls.map((c: unknown[]): string => resolve(String(c[0])));
    expect(targets).toContain(resolve(join(root, `${planRel}/spec.md`)));
    expect(targets).not.toContain(resolve(join(root, `${planRel}/003-无头长文.md`)));

    const plan2 = ".agents/plans/active/2026-11-10-边界截断";
    const [prefix, statusHead] = [`---\nid: ${otherId}\nname: t\ndescription: `, "\nstatus: in_"];
    const padLen = 512 - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(statusHead, "utf8");
    const exactSpec = `${prefix}${"a".repeat(padLen)}${statusHead}progress\n---\n正文\n`;
    expect(Buffer.byteLength(exactSpec.slice(0, 512), "utf8")).toBe(512);
    writeFile(root, `${plan2}/spec.md`, exactSpec);
    const inv2 = scan().inventory;
    expect(inv2?.find((p: StoredPlan): boolean => p.planPath === plan2)?.specStatus).toBe(
      "in_progress",
    );
  });

  it("领域只盘点 domain-*，Plan 独立于领域，忽略 backup 和普通技能", (): void => {
    const root = makeTempDir();
    const planA = ".agents/plans/active/计划A";
    const planB = ".agents/plans/reference/计划B";
    writeFile(root, `${planA}/spec.md`, spec());
    writeFile(root, `${planA}/001-完成.md`, "---\nstatus: completed\n---\n");
    writeFile(root, `${planA}/log.jsonl`, `${turnLine("s", 1)}\n`);
    writeFile(root, `${planB}/spec.md`, spec(otherId));
    writeFile(
      root,
      ".agents/plans/backup/冻结/spec.md",
      spec("ac753fc2-b1d1-46f1-b42e-f95fce447de9"),
    );
    writeFile(root, ".agents/plans/backup/冻结/log.jsonl", `${turnLine("b", 1)}\n`);
    writeFile(root, "AGENTS.md", "<!-- DREAM START -->\n经验\n<!-- DREAM END -->");
    writeFile(root, "custom/ordinary/CONTEXT.md", "ordinary");
    for (const f of [
      "CONTEXT.md",
      "questions/001-q.md",
      "questions/003-q.md",
      "questions/index.md",
      "adr/001-a.md",
      "workflows/002-流程/002-流程.md",
      "workflows/index.md",
    ])
      writeFile(root, `custom/domain-alpha/${f}`, "doc");
    const res = dream.scanDreamInput({
      rootDir: root,
      domainsPath: "custom",
      statePath: join(root, "state.json"),
    });
    expect(res.plans.map((p: Res["plans"][number]): string => p.planId)).toEqual([id]);
    expect(res.inventory.map((p: StoredPlan): string => p.planPath)).toEqual([planA, planB]);
    expect(res.docs.map((d: Res["docs"][number]): string => d.domain)).toEqual(["alpha"]);
    expect(res.docs[0]?.sections).toEqual([
      { kind: "questions", count: 2, maxNumber: 3, hasIndex: true },
      { kind: "adr", count: 1, maxNumber: 1, hasIndex: false },
      { kind: "workflows", count: 1, maxNumber: 2, hasIndex: true },
    ]);
    const report = dream.formatReport(res);
    hasAll(report, [
      "工作区 DREAM 块：有",
      "## 新证据（1 个 Plan）",
      id,
      planA,
      planB,
      "note 1/1",
      "index 2/3",
    ]);
    expect(report).not.toMatch(/冻结|GUIDE|ordinary/u);
  });

  it("旧路径游标只对应 v2 会话声明的路径，不混用同名 Plan", (): void => {
    const { root, scan, writeLog, mark } = makePlan("同名");
    const old = ".agents/domains/dsh/plans/active/同名";
    const session = (path: string): string =>
      j({ v: 2, type: "session", sessionId: "s", workspace: { planPath: path } });
    const sessions = { s: { lastTurn: 1 } };
    writeFile(root, "state.json", j({ version: 3, plans: { [old]: { sessions } } }));
    writeLog(session(old), turnLine("s", 1), turnLine("s", 2));
    const other = ".agents/plans/reference/同名";
    writeFile(root, `${other}/spec.md`, spec(otherId));
    writeFile(root, `${other}/log.jsonl`, `${session(other)}\n${turnLine("s", 1)}\n`);
    expect(
      scan().plans.map((p: Res["plans"][number]): number[] | undefined =>
        p.sessions[0]?.turns.map((t: Turn): number => t.turn),
      ),
    ).toEqual([[2], [1]]);
    expect(mark("s", 2).plans[old]?.sessions).toEqual(sessions);
    expect(scan().plans.map((p: Res["plans"][number]): string => p.planId)).toEqual([otherId]);
  });

  it("迁移后只认旧 v2 turn 与 UUID，原生进度与迁移文件不改写", (): void => {
    const { root, scan, writeLog, mark } = makePlan("迁移后");
    const sessions = { s: { lastTurn: 7 } };
    const legacy = {
      entries: [
        { planId: id.toUpperCase(), sessions: { s: { lastTurn: 1 } } },
        { planId: otherId, planName: "迁移后", sessions },
        { planId: null, planName: "迁移后", sessions },
      ],
    };
    const raw = j({ version: 1, plans: { [id]: { sessions } }, legacy });
    const migrated = writeFile(root, ".agents/.local/dream.json", raw);
    writeFile(
      root,
      "state.json",
      j({ version: 3, extra: "keep", plans: { [id]: { extra: "keep", sessions: {} } } }),
    );
    writeLog(turnLine("s", 1), turnLine("s", 2));
    expect(sessOf(scan())[0]?.turns.map((t: Turn): number => t.turn)).toEqual([2]);
    expect(mark("s", 2)).toMatchObject({ extra: "keep", plans: { [id]: { extra: "keep" } } });
    expect(scan().plans).toEqual([]);
    expect(fs.readFileSync(migrated, "utf8")).toBe(raw);
  });

  it("拒绝覆盖不兼容或损坏的私有状态", (): void => {
    const { root, statePath, mark, scan, writeLog } = makePlan("私有状态");
    writeLog(turnLine("s", 1));
    for (const raw of [
      "{bad",
      j({ version: 1, plans: {}, legacy: { entries: [] } }),
      j({ version: 3, plans: null }),
      j({ version: 3, plans: { [id]: { sessions: { s: { lastTurn: "2" } } } } }),
    ]) {
      writeFile(root, "state.json", raw);
      expect(sessOf(scan())[0]?.turns[0]?.turn).toBe(1);
      expect((): MarkRes => mark("s", 1)).toThrow("拒绝覆盖");
      expect(fs.readFileSync(statePath, "utf8")).toBe(raw);
    }
  });

  it("applyMarks 单调递增、路径归一化、保留旧记录与原子写失败清理 tmp", (): void => {
    const root = makeTempDir();
    const statePath = join(root, "nested/dir/dream.json");
    const pA = ".agents/domains/dsh/plans/active/2026-11-10-甲";
    const pB = ".agents/domains/dsh/plans/active/2026-11-10-乙";

    const st1 = dream.applyMarks(statePath, [
      { planPath: ".agents\\domains\\dsh\\plans\\active\\2026-11-10-甲", sessionId: "s1", turn: 5 },
      { planPath: pB, sessionId: "s2", turn: 2 },
    ]);
    expect([st1.version, lastT(st1, pA, "s1"), lastT(st1, pB, "s2")]).toEqual([3, 5, 2]);
    const st2 = dream.applyMarks(statePath, [
      { planPath: pA, sessionId: "s1", turn: 3 },
      { planPath: pA, sessionId: "s3", turn: 4 },
    ]);
    expect([lastT(st2, pA, "s1"), lastT(st2, pA, "s3"), lastT(st2, pB, "s2")]).toEqual([5, 4, 2]);
    const st3 = dream.applyMarks(statePath, [{ planPath: pA, sessionId: "s1", turn: 8 }]);
    expect(lastT(st3, pA, "s1")).toBe(8);
    expect(fs.readdirSync(dirname(statePath))).toEqual(["dream.json"]);
    const failure = vi.spyOn(fs, "renameSync").mockImplementationOnce((): never => {
      throw new Error("rename failed");
    });
    expect((): MarkRes =>
      dream.applyMarks(statePath, [{ planPath: pA, sessionId: "s1", turn: 9 }]),
    ).toThrow("rename failed");
    failure.mockRestore();
    expect(fs.readdirSync(dirname(statePath))).toEqual(["dream.json"]);
    expect(lastT(JSON.parse(fs.readFileSync(statePath, "utf8")) as MarkRes, pA, "s1")).toBe(8);
  });

  it("临时文件同名冲突不覆盖、不清理原件", (): void => {
    const { statePath, mark } = makePlan("临时文件冲突");
    const open = fs.openSync;
    let occupied = "";
    vi.spyOn(fs, "openSync").mockImplementation(
      (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null): number => {
        if (flags === "wx" && !occupied) {
          occupied = String(file);
          fs.writeFileSync(occupied, "原件");
        }
        return open(file, flags, mode);
      },
    );
    expect((): MarkRes => mark("s", 1)).toThrow(/EEXIST/u);
    expect(occupied).not.toBe(`${statePath}.${process.pid}.tmp`);
    expect(fs.readFileSync(occupied, "utf8")).toBe("原件");
    expect(fs.existsSync(statePath)).toBe(false);
  });

  it("跳过硬链接日志和工作区指令，拒绝改写硬链接游标", (): void => {
    const { root, statePath, writeLog, scan, mark } = makePlan("链接");
    fs.linkSync(writeLog(turnLine("s", 1)), join(root, "private.jsonl"));
    const agents = writeFile(root, "private.md", "<!-- DREAM START -->\n经验\n<!-- DREAM END -->");
    fs.linkSync(agents, join(root, "AGENTS.md"));
    const result = scan();
    expect(result.hasDreamBlock).toBe(false);
    expect(result.plans).toEqual([]);
    expect(result.warnings[0]?.readError).toContain("跳过链接");
    fs.linkSync(agents, statePath);
    expect((): MarkRes => mark("s", 1)).toThrow("拒绝读写链接");
    expect(fs.statSync(agents).nlink).toBe(3);
  });

  it("formatReport 空态、>30 turn 截断、子代理标注（无 seq 字样）与 formatMarkResult", (): void => {
    const { root, scan, mark, writeLog } = makePlan("2026-11-12-完整");
    hasAll(dream.formatReport(scan()), [
      "（不存在、为空或旧版本，本次按全量处理）",
      "新证据：无",
      "spec in_progress｜note 0/0",
      "工作区 DREAM 块：无",
    ]);
    writeFile(
      root,
      ".agents/skills/domain-dsh/CONTEXT.md",
      "c".repeat(2048),
      "2026-11-01T00:00:00Z",
    );
    const extra32 = Array.from({ length: 32 }, (_: unknown, i: number): string =>
      turnLine("s1", i + 2, {
        source: i === 0 ? "schedule" : "human",
        user: `问题 ${i + 1}`,
        tools: i === 1 ? [{ name: "read" }, { name: "edit" }] : [],
      }),
    );
    writeLog(
      "{bad",
      j({ type: "run" }),
      badTurn({ sessionId: "s1", turn: 0 }),
      sessionLine("sub-anon", { sessionId: "s1" }),
      turnLine("sub-anon", 1, { source: "subagent", user: "子任务", tools: [] }),
      ...extra32,
    );
    mark("s1", 1);

    const txt = dream.formatReport(scan());
    expect(txt).not.toContain("seq");
    hasAll(txt, [
      "s1：游标 lastTurn 1；新增 32 个 turn，turn 上界 33",
      "turn 2 [schedule]：问题 1",
      "；工具 read/edit",
      "其余 2 个 turn 未列出，按需读 log.jsonl",
      "sub-anon [子代理←s1]：游标 lastTurn 0；新增 1 个 turn，turn 上界 1",
      "坏行 1、非 v2/未知记录 1、无效 turn 1",
      "CONTEXT 2 KB（2026-11-01）",
    ]);
    const st = { version: 3, plans: { "a/b": { sessions: { s1: { lastTurn: 12 } } } } };
    expect(
      dream.formatMarkResult("/state.json", [{ planPath: "a\\b", sessionId: "s1", turn: 10 }], st),
    ).toBe("已推进游标：/state.json\n- a/b#s1 → turn 12");
  });
});

describe("tool.ts", (): void => {
  it("嵌套 cwd、目录改名及生命周期变化后，UUID 增量继续且同名不混用", (): void => {
    const { root, planRel, writeLog, scan, statePath } = makePlan("原名");
    writeLog(turnLine("s", 1));
    const cwd = join(root, "repos", "nested");
    fs.mkdirSync(cwd, { recursive: true });
    const tool = createDreamTool(makeRuntime(root));
    const run = (planPath: string, turn: number): ExecRet =>
      tool.execute(
        { action: "mark", statePath: "state.json", marks: [{ planPath, sessionId: "s", turn }] },
        { cwd },
      );
    hasAll(tool.execute({ action: "scan", statePath: "state.json" }, { cwd }), [
      planRel,
      id,
      statePath,
    ]);
    expect(run("原名", 1)).toContain(`${id}#s → turn 1`);
    const moved = join(root, ".agents/plans/reference/新名");
    fs.mkdirSync(dirname(moved), { recursive: true });
    fs.renameSync(join(root, planRel), moved);
    fs.appendFileSync(join(moved, "log.jsonl"), `${turnLine("s", 2)}\n`);
    expect(sessOf(scan())[0]?.turns.map((t: Turn): number => t.turn)).toEqual([2]);
    writeFile(root, ".agents/plans/active/新名/spec.md", spec(otherId));
    expect((): ExecRet =>
      tool.execute(
        {
          action: "mark",
          statePath,
          marks: [
            { planPath: id, sessionId: "s", turn: 2 },
            { planPath: "新名", sessionId: "s", turn: 2 },
          ],
        },
        { cwd },
      ),
    ).toThrow("重名");
    expect(lastT(scan().state, id, "s")).toBe(1);
    expect(run(id, 2)).toContain(`${id}#s → turn 2`);
    expect(scan().plans).toEqual([]);
    writeFile(root, ".agents/plans/active/新名/spec.md", spec());
    expect((): ExecRet => run(id, 3)).toThrow("重复");
    expect(scan().warnings).toHaveLength(2);
  });

  it("createDreamTool 覆盖全部参数校验与 scan / mark 端到端执行路径", (): void => {
    const { root, statePath, planRel, scan, writeLog } = makePlan("2026-11-10-工具测试", "d.json");
    const home = makeTempDir("dsh-tool-home-");
    process.env["DSH_HOME"] = home;
    writeFile(root, ".agents/skills/domain-dsh/CONTEXT.md", "上下文");
    writeLog(
      sessionLine("sess-1"),
      turnLine("sess-1", 1, { user: "执行测试" }),
      turnLine("sess-1", 2, { user: "第二轮测试" }),
    );

    const tool = createDreamTool(makeRuntime(root));
    expect([tool.name, tool.parameters["required"]]).toEqual(["nano_flow_dream", ["action"]]);
    const badArgs: ReadonlyArray<[unknown, string]> = [
      [undefined, "缺少必填参数 action"],
      [{ action: "  " }, "缺少必填参数 action"],
      [{ action: 123 }, "参数 action 必须是字符串"],
      [{ action: "reset" }, "action 必须是 scan | mark"],
      [{ action: "scan", statePath: 123 }, "参数 statePath 必须是字符串"],
      [{ action: "mark", statePath }, "mark 需要 marks 数组"],
      [{ action: "mark", statePath, marks: "bad" }, "mark 需要 marks 数组"],
      [{ action: "mark", statePath, marks: [] }, "mark 至少传一条 marks"],
      [{ action: "mark", statePath, marks: ["bad"] }, "marks 的每一项必须是对象"],
    ];
    for (const [args, msg] of badArgs) expect((): ExecRet => tool.execute(args)).toThrow(msg);
    const badMarks: ReadonlyArray<[Rec, string]> = [
      [{ planPath: " ", sessionId: "s1", turn: 1 }, "marks[].planPath 必填"],
      [{ planPath: planRel, sessionId: "", turn: 1 }, "marks[].sessionId 必填"],
      ...[-1, 1.5, Number.NaN, "2"].map((t: unknown): [Rec, string] => [
        { planPath: planRel, sessionId: "s1", turn: t },
        "marks[].turn 必须是非负整数",
      ]),
    ];
    for (const [m, msg] of badMarks)
      expect((): ExecRet => tool.execute({ action: "mark", statePath, marks: [m] })).toThrow(msg);

    hasAll(tool.execute({ action: "scan" }, { cwd: root }), [
      join(home, "toolkit", "nano-flow-dream.json"),
      "执行测试",
    ]);
    hasAll(tool.execute({ action: "scan", statePath }, { cwd: root }), [
      "## 新证据（1 个 Plan）",
      "sess-1：游标 lastTurn 0；新增 2 个 turn，turn 上界 2",
    ]);
    const mk = [{ planPath: `  ${planRel}  `, sessionId: "  sess-1  ", turn: 2 }];
    expect(tool.execute({ action: "mark", statePath, marks: mk }, { cwd: root })).toBe(
      `已推进游标：${statePath}\n- ${id}#sess-1 → turn 2`,
    );
    expect((JSON.parse(fs.readFileSync(statePath, "utf8")) as Rec)["version"]).toBe(3);
    expect(lastT(scan().state, id, "sess-1")).toBe(2);
    expect(tool.execute({ action: "scan", statePath }, { cwd: root })).toContain("新证据：无");
  });
});
