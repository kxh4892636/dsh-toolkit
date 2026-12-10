import fs from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS } from "../../contract.js";
import type { ToolRuntime } from "../runtime.js";
import {
  applyMarks,
  defaultStatePath,
  formatMarkResult,
  formatReport,
  scanDreamInput,
  type DreamScanResult,
} from "./scan.js";
import { createDreamTool } from "./tool.js";

const tempDirs: string[] = [];
const origDshHome = process.env["DSH_HOME"];

const makeTempDir = (prefix = "dsh-dream-test-"): string => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

const writeFile = (root: string, rel: string, text: string): string => {
  const full = join(root, rel);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  return full;
};

const setMtime = (file: string, iso: string): void => {
  const d = new Date(iso);
  fs.utimesSync(file, d, d);
};

const turnLine = (
  sessionId: string,
  seq: readonly [number, number],
  extra: Record<string, unknown> = {},
): string =>
  JSON.stringify({
    type: "turn",
    sessionId,
    seq,
    turn: 1,
    startedAt: "2026-11-10T10:00:00.000Z",
    user: "完成任务",
    assistant: "已完成",
    tools: [{ name: "read" }],
    ...extra,
  });

const makeRuntime = (workspaceDir: string, domainRoot = ".agents/domains"): ToolRuntime => ({
  workspace: (cwd?: string): string => resolve(cwd ?? workspaceDir),
  domainRoot: (): string => domainRoot,
  domainsDir: (cwd?: string): string => join(resolve(cwd ?? workspaceDir), domainRoot),
  limits: () => DEFAULT_NANO_FLOW_SETTINGS,
  rebindSession: async (): Promise<void> => {},
  logger: { warn: (): void => {} },
});

afterEach(() => {
  vi.restoreAllMocks();
  if (origDshHome === undefined) delete process.env["DSH_HOME"];
  else process.env["DSH_HOME"] = origDshHome;
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("scan.ts", () => {
  it("defaultStatePath 遵循 DSH_HOME 路径", () => {
    const home = makeTempDir("dsh-home-");
    process.env["DSH_HOME"] = home;
    expect(defaultStatePath()).toBe(join(home, "toolkit", "nano-flow-dream.json"));
  });

  it("v2 游标读写与损坏、非对象、旧 v1 及坏 logHints 回落", () => {
    const root = makeTempDir();
    const statePath = join(root, "state/dream.json");
    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-游标测试";
    writeFile(root, `${planRel}/log.jsonl`, `${turnLine("s1", [1, 5])}\n`);

    // 游标不存在 -> 空 v2
    const rMissing = scanDreamInput({ rootDir: root, statePath });
    expect(rMissing.state).toEqual({ version: 2, plans: {} });

    // 损坏 JSON -> 空 v2
    writeFile(root, "state/dream.json", "{not-valid-json");
    expect(scanDreamInput({ rootDir: root, statePath }).state).toEqual({ version: 2, plans: {} });

    // 非对象 JSON -> 空 v2
    writeFile(root, "state/dream.json", "[]");
    expect(scanDreamInput({ rootDir: root, statePath }).state).toEqual({ version: 2, plans: {} });

    // 旧 v1 游标 -> 回落空 v2
    writeFile(
      root,
      "state/dream.json",
      JSON.stringify({ version: 1, plans: { [planRel]: { sessions: { s1: { lastSeq: 5 } } } } }),
    );
    const rV1 = scanDreamInput({ rootDir: root, statePath });
    expect(rV1.state).toEqual({ version: 2, plans: {} });
    expect(rV1.domains[0]?.plans[0]?.sessions[0]?.turns).toHaveLength(1);

    // 合法 v2，plans 非对象且 logHints 混合合法与非法项
    writeFile(
      root,
      "state/dream.json",
      JSON.stringify({
        version: 2,
        plans: "bad-plans",
        logHints: {
          good: {
            size: 10,
            mtimeMs: 100,
            offset: 10,
            maxSeqBySession: { s1: 5 },
            skipped: { malformed: 0, unknown: 0, invalidTurn: 0 },
          },
          badSize: {
            size: "10",
            mtimeMs: 100,
            offset: 10,
            maxSeqBySession: {},
            skipped: { malformed: 0, unknown: 0, invalidTurn: 0 },
          },
          badSkipped: {
            size: 10,
            mtimeMs: 100,
            offset: 10,
            maxSeqBySession: {},
            skipped: { malformed: 0 },
          },
          notObj: null,
        },
      }),
    );
    const rMixed = scanDreamInput({ rootDir: root, statePath });
    expect(rMixed.state.plans).toEqual({});
    expect(Object.keys(rMixed.state.logHints ?? {})).toEqual(["good"]);
  });

  it("logHints 0 字节跳过、openSync/readSync 增量切片、截断回退与未覆盖会话重读", () => {
    const root = makeTempDir();
    const statePath = join(root, "cursor/nano-flow-dream.json");
    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-增量读";
    const logFile = writeFile(
      root,
      `${planRel}/log.jsonl`,
      `${turnLine("s1", [1, 10])}\n{bad-json}\n`,
    );

    // 1. 首次全量扫描 + 推进游标（写入 logHints）
    const first = scanDreamInput({ rootDir: root, statePath });
    expect(first.domains[0]?.plans[0]?.sessions[0]?.turns).toHaveLength(1);
    expect(first.warnings[0]?.skipped).toEqual({ malformed: 1, unknown: 0, invalidTurn: 0 });

    const marked = applyMarks(statePath, [{ planPath: planRel, sessionId: "s1", seq: 10 }]);
    const savedHint = marked.logHints?.[planRel];
    expect(savedHint).toBeDefined();
    expect(savedHint?.offset).toBe(fs.statSync(logFile).size);

    // 2. 文件未变更：命中 logHints 0 字节跳过，不打开 log.jsonl，且保留 skipped 警告
    const openSpy = vi.spyOn(fs, "openSync");
    const skippedRes = scanDreamInput({ rootDir: root, statePath });
    const logOpens = openSpy.mock.calls.filter((c) => resolve(String(c[0])) === resolve(logFile));
    expect(logOpens).toHaveLength(0);
    expect(skippedRes.domains).toEqual([]);
    expect(skippedRes.warnings[0]?.skipped).toEqual({ malformed: 1, unknown: 0, invalidTurn: 0 });
    openSpy.mockRestore();

    // 3. 文件追加新行：从 hint.offset 增量切片读（readSync 传入 prevSize 偏移与增量字节数）
    const prevSize = fs.statSync(logFile).size;
    const appended = `${turnLine("s1", [11, 20], { turn: 2, user: "追加轮次" })}\n{"type":"run"}\n`;
    fs.appendFileSync(logFile, appended, "utf8");
    const addedBytes = Buffer.byteLength(appended, "utf8");

    const readSyncSpy = vi.spyOn(fs, "readSync");
    const incRes = scanDreamInput({ rootDir: root, statePath });
    const incCalls = readSyncSpy.mock.calls.filter((c) => {
      const args: readonly unknown[] = c;
      return args[4] === prevSize && args[3] === addedBytes;
    });
    expect(incCalls.length).toBeGreaterThanOrEqual(1);
    expect(incRes.domains[0]?.plans[0]?.sessions[0]?.turns).toHaveLength(1);
    expect(incRes.domains[0]?.plans[0]?.sessions[0]?.turns[0]?.user).toBe("追加轮次");
    expect(incRes.warnings[0]?.skipped).toEqual({ malformed: 1, unknown: 1, invalidTurn: 0 });
    readSyncSpy.mockRestore();

    applyMarks(statePath, [{ planPath: planRel, sessionId: "s1", seq: 20 }]);

    // 4. 文件截断/重写变短（size < hint.offset）：回退从 offset=0 重读并重置 skipped
    const shortContent = `${turnLine("s1", [21, 25], { turn: 3, user: "截断后" })}\n`;
    fs.writeFileSync(logFile, shortContent, "utf8");
    const truncRes = scanDreamInput({ rootDir: root, statePath });
    expect(truncRes.domains[0]?.plans[0]?.sessions[0]?.turns[0]?.user).toBe("截断后");
    expect(truncRes.warnings).toEqual([]);

    // 5. 同大小但 mtime 变化：不走 0 字节跳过，从 offset=0 重读
    applyMarks(statePath, [{ planPath: planRel, sessionId: "s1", seq: 25 }]);
    const sameSizeContent = `${turnLine("s1", [26, 30], { turn: 4, user: "同大小" })}\n`;
    expect(Buffer.byteLength(sameSizeContent)).toBe(Buffer.byteLength(shortContent));
    fs.writeFileSync(logFile, sameSizeContent, "utf8");
    setMtime(logFile, "2026-12-01T00:00:00.000Z");
    const mtimeRes = scanDreamInput({ rootDir: root, statePath });
    expect(mtimeRes.domains[0]?.plans[0]?.sessions[0]?.turns[0]?.user).toBe("同大小");

    // 6. 未覆盖会话（仅 mark s1，未 mark s2）：cov 为 false，重读并报出 s2
    const twoSess = `${turnLine("s1", [31, 35])}\n${turnLine("s2", [1, 5], { user: "未标记会话" })}\n`;
    fs.writeFileSync(logFile, twoSess, "utf8");
    scanDreamInput({ rootDir: root, statePath });
    applyMarks(statePath, [{ planPath: planRel, sessionId: "s1", seq: 35 }]);
    const uncovRes = scanDreamInput({ rootDir: root, statePath });
    expect(uncovRes.domains[0]?.plans[0]?.sessions.map((s) => s.sessionId)).toEqual(["s1", "s2"]);
    expect(uncovRes.domains[0]?.plans[0]?.sessions[1]?.turns[0]?.user).toBe("未标记会话");
  });

  it("坏行、session 行、未知类型、无效 turn 与字段裁剪统计", () => {
    const root = makeTempDir();
    const statePath = join(root, "state.json");
    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-日志清洗";
    const longUser = `${"用户长文本内容测试".repeat(12)}\n多行`;
    const tenTools = Array.from({ length: 10 }, (_, i) => ({ name: `tool_${i}` }));
    const lines = [
      "",
      "   ",
      "not-json",
      "123",
      JSON.stringify({ type: "session", id: "s1" }),
      JSON.stringify({ type: "run", detail: "pi" }),
      JSON.stringify({ type: "turn", sessionId: "", seq: [1, 2] }),
      JSON.stringify({ type: "turn", sessionId: "s1", seq: [1] }),
      JSON.stringify({ type: "turn", sessionId: "s1", seq: ["bad", 2] }),
      turnLine("s-b", [1, 3], {
        turn: "not-num",
        startedAt: 999,
        user: longUser,
        assistant: 42,
        tools: [{ name: "ok" }, { bad: 1 }, "str", ...tenTools],
      }),
      turnLine("s-a", [1, 2], {
        user: true,
        assistant: { nested: 1 },
        tools: "not-array",
      }),
    ];
    writeFile(root, `${planRel}/log.jsonl`, `${lines.join("\n")}\n`);

    const res = scanDreamInput({ rootDir: root, statePath });
    expect(res.warnings).toEqual([
      { planPath: planRel, skipped: { malformed: 2, unknown: 1, invalidTurn: 3 } },
    ]);

    const sessions = res.domains[0]?.plans[0]?.sessions ?? [];
    expect(sessions.map((s) => s.sessionId)).toEqual(["s-a", "s-b"]);

    const turnA = sessions[0]?.turns[0];
    expect(turnA?.user).toBe("true");
    expect(turnA?.assistant).toBe("");
    expect(turnA?.tools).toEqual([]);

    const turnB = sessions[1]?.turns[0];
    expect(turnB?.turn).toBeNull();
    expect(turnB?.startedAt).toBe("");
    expect(turnB?.user.endsWith("…")).toBe(true);
    expect(turnB?.user.length).toBe(81);
    expect(turnB?.assistant).toBe("42");
    expect(turnB?.tools).toHaveLength(8);
    expect(turnB?.tools[0]).toBe("ok");
  });

  it("512B 读头提取 status 与超 512B frontmatter 回落整文件", () => {
    const root = makeTempDir();
    const statePath = join(root, "state.json");
    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-头解析";

    const longPad = "a".repeat(520);
    const specFile = writeFile(
      root,
      `${planRel}/spec.md`,
      `---\nname: 长头\ndescription: ${longPad}\nstatus: "in_progress"\n---\n正文\n`,
    );
    writeFile(
      root,
      `${planRel}/001-正常完成.md`,
      "---\nname: 001-正常完成\nstatus: 'completed'\n---\n",
    );
    writeFile(
      root,
      `${planRel}/002-前缀完成.md`,
      `---\nname: 002-前缀完成\nstatus: completed\ndescription: ${longPad}\n---\n`,
    );
    const noFmFile = writeFile(root, `${planRel}/003-无头长文.md`, "x".repeat(600));
    writeFile(root, `${planRel}/004-空文件.md`, "");
    writeFile(root, `${planRel}/005-无状态.md`, "---\nname: 005-无状态\n---\n");

    const readSpy = vi.spyOn(fs, "readFileSync");
    const res = scanDreamInput({ rootDir: root, statePath });
    const sp = res.inventory[0]?.plans[0];
    expect(sp?.specStatus).toBe("in_progress");
    expect(sp?.notesTotal).toBe(5);
    expect(sp?.notesCompleted).toBe(2);

    const readTargets = readSpy.mock.calls.map((c) => resolve(String(c[0])));
    expect(readTargets).toContain(resolve(specFile));
    expect(readTargets).not.toContain(resolve(noFmFile));
  });

  it("statusOf 在 512B 处截断 status: in_progress 时回落整文件且不误取未闭合正文", () => {
    const root = makeTempDir();
    const statePath = join(root, "state.json");
    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-边界截断";

    // 精确构造前 512B 恰好停在 "status: in_" 处
    const prefix = "---\nname: t\ndescription: ";
    const statusHead = "\nstatus: in_";
    const padLen = 512 - Buffer.byteLength(prefix, "utf8") - Buffer.byteLength(statusHead, "utf8");
    const specContent = `${prefix}${"a".repeat(padLen)}${statusHead}progress\n---\n正文\n`;
    expect(Buffer.byteLength(specContent.slice(0, 512), "utf8")).toBe(512);
    expect(specContent.slice(0, 512).endsWith("status: in_")).toBe(true);
    writeFile(root, `${planRel}/spec.md`, specContent);

    // 以 --- 开头超 512B 但无闭合 ---，正文含 status: completed，不应误判为 completed
    writeFile(
      root,
      `${planRel}/001-未闭合头.md`,
      `---\nname: 001-未闭合头\ndescription: ${"b".repeat(520)}\nstatus: completed\n`,
    );

    const res = scanDreamInput({ rootDir: root, statePath });
    const sp = res.inventory[0]?.plans[0];
    expect(sp?.specStatus).toBe("in_progress");
    expect(sp?.notesTotal).toBe(1);
    expect(sp?.notesCompleted).toBe(0);
  });

  it("readUtf8 失败时不向 pendingHints 写入假 offset，恢复后可重扫新 turn", () => {
    const root = makeTempDir();
    const statePath = join(root, "state.json");
    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-读失败恢复";
    const logFile = writeFile(root, `${planRel}/log.jsonl`, `${turnLine("s1", [1, 10])}\n`);

    scanDreamInput({ rootDir: root, statePath });
    applyMarks(statePath, [{ planPath: planRel, sessionId: "s1", seq: 10 }]);
    const size1 = fs.statSync(logFile).size;

    // 追加新 turn 后模拟本次读 log.jsonl 失败
    fs.appendFileSync(
      logFile,
      `${turnLine("s1", [11, 20], { turn: 2, user: "不能丢" })}\n`,
      "utf8",
    );
    const realOpen = fs.openSync;
    const openSpy = vi.spyOn(fs, "openSync").mockImplementation((p, flags, mode) => {
      if (resolve(String(p)) === resolve(logFile)) throw new Error("EACCES");
      return realOpen(p, flags, mode);
    });

    const failedRes = scanDreamInput({ rootDir: root, statePath });
    expect(failedRes.domains).toEqual([]);
    const afterMark = applyMarks(statePath, [{ planPath: planRel, sessionId: "s1", seq: 10 }]);
    expect(afterMark.logHints?.[planRel]?.offset).toBe(size1);
    openSpy.mockRestore();

    // 恢复可读后应完整扫出新增 turn
    const recovered = scanDreamInput({ rootDir: root, statePath });
    expect(recovered.domains[0]?.plans[0]?.sessions[0]?.turns[0]?.user).toBe("不能丢");
  });

  it("存量 Plan（active+reference，跳过 archived）与领域文档盘点及 stale 判定", () => {
    const root = makeTempDir();
    const statePath = join(root, "state.json");
    const dRoot = join(root, ".agents/domains");

    writeFile(root, ".agents/domains/GUIDE.md", "# guide\n");

    const alphaCtx = writeFile(root, ".agents/domains/alpha/CONTEXT.md", "context".repeat(10));
    setMtime(alphaCtx, "2026-11-01T00:00:00.000Z");
    writeFile(root, ".agents/domains/alpha/questions/index.md", "");
    writeFile(root, ".agents/domains/alpha/questions/001-问甲.md", "");
    writeFile(root, ".agents/domains/alpha/questions/003-问丙.md", "");
    writeFile(root, ".agents/domains/alpha/workflows/index.md", "");
    fs.mkdirSync(join(dRoot, "alpha/workflows/002-部署"), { recursive: true });
    writeFile(root, ".agents/domains/alpha/adr/001-决策.md", "");

    const activeSpec = writeFile(
      root,
      ".agents/domains/alpha/plans/active/2026-11-10-进行中/spec.md",
      "---\nstatus: in_progress\n---\n",
    );
    setMtime(activeSpec, "2026-11-10T08:00:00.000Z");
    fs.mkdirSync(join(dRoot, "alpha/plans/active/2026-11-10-进行中/artifacts"), {
      recursive: true,
    });
    const refSpec = writeFile(
      root,
      ".agents/domains/alpha/plans/reference/2026-11-05-参考/spec.md",
      "---\nstatus: completed\n---\n",
    );
    setMtime(refSpec, "2026-11-05T08:00:00.000Z");
    writeFile(
      root,
      ".agents/domains/alpha/plans/archived/2026-11-12-归档/spec.md",
      "---\nstatus: completed\n---\n",
    );

    const betaCtx = writeFile(root, ".agents/domains/beta/CONTEXT.md", "fresh");
    const betaSpec = writeFile(
      root,
      ".agents/domains/beta/plans/active/2026-11-10-最新/spec.md",
      "---\nstatus: pending\n---\n",
    );
    setMtime(betaSpec, "2026-11-10T06:00:00.000Z");
    setMtime(betaCtx, "2026-11-10T12:00:00.000Z");

    writeFile(
      root,
      ".agents/domains/gamma/plans/active/2026-11-09-缺上下文/spec.md",
      "---\nstatus: pending\n---\n",
    );

    fs.mkdirSync(join(dRoot, "idle"), { recursive: true });

    const res = scanDreamInput({ rootDir: root, domainsPath: dRoot, statePath });

    const alphaInv = res.inventory.find((g) => g.domain === "alpha");
    expect(alphaInv?.plans.map((p) => p.lifecycle)).toEqual(["active", "reference"]);

    const docOf = (dom: string) => res.docs.find((d) => d.domain === dom);
    expect(docOf("alpha")?.stale).toBe(true);
    expect(docOf("alpha")?.guideModified).not.toBeNull();
    expect(docOf("alpha")?.sections).toEqual([
      { kind: "questions", count: 2, maxNumber: 3, hasIndex: true },
      { kind: "adr", count: 1, maxNumber: 1, hasIndex: false },
      { kind: "workflows", count: 1, maxNumber: 2, hasIndex: true },
    ]);
    expect(docOf("beta")?.stale).toBe(false);
    expect(docOf("gamma")?.stale).toBe(true);
    expect(docOf("gamma")?.contextBytes).toBeNull();
    expect(docOf("idle")?.stale).toBe(false);
  });

  it("applyMarks 单调递增、路径归一化、保留旧记录与原子写失败清理 tmp", () => {
    const root = makeTempDir();
    const statePath = join(root, "nested/dir/dream.json");

    const st1 = applyMarks(statePath, [
      { planPath: ".agents\\domains\\dsh\\plans\\active\\2026-11-10-甲", sessionId: "s1", seq: 20 },
      { planPath: ".agents/domains/dsh/plans/active/2026-11-10-乙", sessionId: "s2", seq: 5 },
    ]);
    const pA = ".agents/domains/dsh/plans/active/2026-11-10-甲";
    const pB = ".agents/domains/dsh/plans/active/2026-11-10-乙";
    expect(st1.plans[pA]?.sessions["s1"]?.lastSeq).toBe(20);
    expect(st1.plans[pB]?.sessions["s2"]?.lastSeq).toBe(5);

    const st2 = applyMarks(statePath, [
      { planPath: pA, sessionId: "s1", seq: 10 },
      { planPath: pA, sessionId: "s3", seq: 7 },
    ]);
    expect(st2.plans[pA]?.sessions["s1"]?.lastSeq).toBe(20);
    expect(st2.plans[pA]?.sessions["s3"]?.lastSeq).toBe(7);
    expect(st2.plans[pB]?.sessions["s2"]?.lastSeq).toBe(5);

    const st3 = applyMarks(statePath, [{ planPath: pA, sessionId: "s1", seq: 35 }]);
    expect(st3.plans[pA]?.sessions["s1"]?.lastSeq).toBe(35);
    expect(fs.existsSync(`${statePath}.${process.pid}.tmp`)).toBe(false);

    const dirTarget = join(root, "is-a-dir");
    fs.mkdirSync(dirTarget);
    expect(() => applyMarks(dirTarget, [{ planPath: pA, sessionId: "s1", seq: 40 }])).toThrow();
    expect(fs.existsSync(`${dirTarget}.${process.pid}.tmp`)).toBe(false);
  });

  it("formatReport 与 formatMarkResult 覆盖全部展示分支（含 >30 turn 截断）", () => {
    const emptyRes: DreamScanResult = {
      rootDir: "/ws",
      statePath: "/state.json",
      state: { version: 2, plans: {} },
      domains: [],
      inventory: [
        {
          domain: "dsh",
          plans: [
            {
              planPath: ".agents/domains/dsh/plans/active/2026-11-10-空",
              lifecycle: "active",
              specStatus: null,
              notesCompleted: 0,
              notesTotal: 0,
              latestModified: null,
              logBytes: null,
            },
          ],
        },
      ],
      docs: [
        {
          domain: "dsh",
          contextBytes: null,
          contextModified: null,
          sections: [
            { kind: "questions", count: 0, maxNumber: null, hasIndex: false },
            { kind: "adr", count: 0, maxNumber: null, hasIndex: false },
            { kind: "workflows", count: 0, maxNumber: null, hasIndex: false },
          ],
          guideModified: null,
          latestPlanModified: null,
          stale: false,
        },
      ],
      warnings: [],
    };
    const emptyTxt = formatReport(emptyRes);
    expect(emptyTxt).toContain("（不存在、为空或旧 v1，本次按全量处理）");
    expect(emptyTxt).toContain("新证据：无");
    expect(emptyTxt).toContain("spec —｜note 0/0｜最近改动 无｜log 无");
    expect(emptyTxt).toContain("CONTEXT 无（无）");
    expect(emptyTxt).toContain("questions 0（≤—）");
    expect(emptyTxt).toContain("GUIDE 无");
    expect(emptyTxt).toContain("域文档可能落后：否");
    expect(emptyTxt).not.toContain("node <本脚本>");

    const turns = Array.from({ length: 32 }, (_, i) => ({
      turn: i === 0 ? null : i + 1,
      seq: i === 0 ? null : ([i * 2 + 1, i * 2 + 2] as const),
      startedAt: "2026-11-10T00:00:00.000Z",
      user: `问题 ${i + 1}`,
      assistant: "回答",
      tools: i === 1 ? ["read", "edit"] : [],
    }));
    const fullRes: DreamScanResult = {
      rootDir: "/ws",
      statePath: "/state.json",
      state: { version: 2, plans: { p1: { sessions: { s1: { lastSeq: 1 } } } } },
      domains: [
        {
          domain: "dsh",
          plans: [
            {
              planPath: "p1",
              sessions: [
                { sessionId: "s0", lastSeq: 5, latestSeq: 5, turns: [] },
                { sessionId: "s1", lastSeq: 1, latestSeq: 64, turns },
              ],
              skipped: { malformed: 1, unknown: 2, invalidTurn: 3 },
            },
          ],
        },
      ],
      inventory: [
        {
          domain: "dsh",
          plans: [
            {
              planPath: "p1",
              lifecycle: "active",
              specStatus: "in_progress",
              notesCompleted: 2,
              notesTotal: 5,
              latestModified: "2026-11-12T00:00:00.000Z",
              logBytes: 4096,
            },
          ],
        },
      ],
      docs: [
        {
          domain: "dsh",
          contextBytes: 2048,
          contextModified: "2026-11-01T00:00:00.000Z",
          sections: [
            { kind: "questions", count: 3, maxNumber: 5, hasIndex: true },
            { kind: "adr", count: 1, maxNumber: 1, hasIndex: true },
            { kind: "workflows", count: 0, maxNumber: null, hasIndex: false },
          ],
          guideModified: "2026-11-10T00:00:00.000Z",
          latestPlanModified: "2026-11-12T00:00:00.000Z",
          stale: true,
        },
      ],
      warnings: [{ planPath: "p1", skipped: { malformed: 1, unknown: 2, invalidTurn: 3 } }],
    };
    const fullTxt = formatReport(fullRes);
    expect(fullTxt).not.toContain("不存在、为空或旧 v1");
    expect(fullTxt).toContain("## 新证据：dsh（1 个 Plan）");
    expect(fullTxt).toContain("turn ?（无 seq）：问题 1");
    expect(fullTxt).toContain("；工具 read/edit");
    expect(fullTxt).toContain("其余 2 个 turn 未列出，按需读 log.jsonl");
    expect(fullTxt).toContain("坏行 1、非 turn 记录 2、无效 turn 3");
    expect(fullTxt).toContain("log 4 KB");
    expect(fullTxt).toContain("GUIDE 有");
    expect(fullTxt).toContain("域文档可能落后：是（最新 Plan 2026-11-12 > CONTEXT 2026-11-01）");

    const markTxt = formatMarkResult(
      "/state.json",
      [{ planPath: "a\\b", sessionId: "s1", seq: 10 }],
      { version: 2, plans: { "a/b": { sessions: { s1: { lastSeq: 25 } } } } },
    );
    expect(markTxt).toBe("已推进游标：/state.json\n- a/b#s1 → 25");
  });
});

describe("tool.ts", () => {
  it("createDreamTool 覆盖全部参数校验与 scan / mark 执行路径", () => {
    const root = makeTempDir();
    const home = makeTempDir("dsh-tool-home-");
    process.env["DSH_HOME"] = home;

    const planRel = ".agents/domains/dsh/plans/active/2026-11-10-工具测试";
    writeFile(root, ".agents/domains/dsh/CONTEXT.md", "上下文");
    writeFile(root, `${planRel}/spec.md`, "---\nstatus: in_progress\n---\n");
    writeFile(
      root,
      `${planRel}/log.jsonl`,
      `${turnLine("sess-1", [1, 12], { user: "执行测试" })}\n`,
    );

    const tool = createDreamTool(makeRuntime(root));
    expect(tool.name).toBe("nano_flow_dream");
    expect(tool.parameters["required"]).toEqual(["action"]);

    expect(() => tool.execute(undefined)).toThrow("缺少必填参数 action");
    expect(() => tool.execute({ action: "  " })).toThrow("缺少必填参数 action");
    expect(() => tool.execute({ action: 123 })).toThrow("参数 action 必须是字符串");
    expect(() => tool.execute({ action: "reset" })).toThrow("action 必须是 scan | mark");
    expect(() => tool.execute({ action: "scan", statePath: 123 })).toThrow(
      "参数 statePath 必须是字符串",
    );

    const statePath = join(root, "dream-cursor.json");
    expect(() => tool.execute({ action: "mark", statePath })).toThrow("mark 需要 marks 数组");
    expect(() => tool.execute({ action: "mark", statePath, marks: "bad" })).toThrow(
      "mark 需要 marks 数组",
    );
    expect(() => tool.execute({ action: "mark", statePath, marks: [] })).toThrow(
      "mark 至少传一条 marks",
    );
    expect(() => tool.execute({ action: "mark", statePath, marks: ["bad"] })).toThrow(
      "marks 的每一项必须是对象",
    );
    expect(() =>
      tool.execute({
        action: "mark",
        statePath,
        marks: [{ planPath: " ", sessionId: "s1", seq: 1 }],
      }),
    ).toThrow("marks[].planPath 必填");
    expect(() =>
      tool.execute({
        action: "mark",
        statePath,
        marks: [{ planPath: planRel, sessionId: "", seq: 1 }],
      }),
    ).toThrow("marks[].sessionId 必填");
    expect(() =>
      tool.execute({
        action: "mark",
        statePath,
        marks: [{ planPath: planRel, sessionId: "s1", seq: -1 }],
      }),
    ).toThrow("marks[].seq 必须是非负数字");
    expect(() =>
      tool.execute({
        action: "mark",
        statePath,
        marks: [{ planPath: planRel, sessionId: "s1", seq: Number.NaN }],
      }),
    ).toThrow("marks[].seq 必须是非负数字");
    expect(() =>
      tool.execute({
        action: "mark",
        statePath,
        marks: [{ planPath: planRel, sessionId: "s1", seq: "12" }],
      }),
    ).toThrow("marks[].seq 必须是非负数字");

    const defaultScan = tool.execute({ action: "scan" }, { cwd: root });
    expect(defaultScan).toContain(join(home, "toolkit", "nano-flow-dream.json"));
    expect(defaultScan).toContain("执行测试");

    const scan1 = tool.execute({ action: "scan", statePath }, { cwd: root });
    expect(scan1).toContain("## 新证据：dsh（1 个 Plan）");
    expect(scan1).toContain("sess-1：游标 lastSeq 0；新增 1 个 turn，seq 上界 12");

    const markOut = tool.execute(
      {
        action: "mark",
        statePath,
        marks: [{ planPath: `  ${planRel}  `, sessionId: "  sess-1  ", seq: 12 }],
      },
      { cwd: root },
    );
    expect(markOut).toBe(`已推进游标：${statePath}\n- ${planRel}#sess-1 → 12`);

    const savedState = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
      plans: Record<string, { sessions: Record<string, { lastSeq: number }> }>;
    };
    expect(savedState.plans[planRel]?.sessions["sess-1"]?.lastSeq).toBe(12);

    const scan2 = tool.execute({ action: "scan", statePath }, { cwd: root });
    expect(scan2).toContain("新证据：无");
  });
});
