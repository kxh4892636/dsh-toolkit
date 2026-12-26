import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { NANO_FLOW_PRESET_ID } from "../../contract.js";
import { attachPlanLog, type PersistenceLike } from "./plan-log.js";
import { replaceBinding } from "./state.js";

type FsP = typeof import("node:fs/promises");
const hook = vi.hoisted((): { failOnce: boolean; delayMs: number; cur: number; max: number } => ({
  failOnce: false,
  delayMs: 0,
  cur: 0,
  max: 0,
}));
vi.mock("node:fs/promises", async (orig: () => Promise<FsP>): Promise<FsP> => {
  const actual = await orig();
  return {
    ...actual,
    appendFile: async (...args: Parameters<FsP["appendFile"]>): Promise<void> => {
      hook.max = Math.max(hook.max, ++hook.cur);
      try {
        if (hook.delayMs > 0)
          await new Promise<void>((r: () => void): void => void setTimeout(r, hook.delayMs));
        if (hook.failOnce) {
          hook.failOnce = false;
          throw new Error("simulated append failure");
        }
        await actual.appendFile(...args);
      } finally {
        hook.cur -= 1;
      }
    },
  };
});

type Handler = (s: unknown, e: unknown) => void;
type Ev = { type?: string; seq?: number; time?: number; data?: unknown };
type Rec = Record<string, unknown>;
type Handle = Awaited<ReturnType<PersistenceLike["open"]>>;
type Spy = ReturnType<typeof vi.fn>;
type EnvOpts = {
  bind?: string;
  p?: PersistenceLike;
  getPreset?: (sid: string) => string | undefined;
  hdr?: (sid: string) => Rec | undefined;
  warn?: (m: string) => void;
};
type Env = {
  ws: string;
  planDir: string;
  bindingsFile: string;
  logFile: string;
  warnings: string[];
  detach: () => Promise<void>;
  send: (s: unknown, evs: Ev | readonly Ev[]) => void;
};

const tempDirs: string[] = [];
const BOUND_AT = "2026-12-01T10:00:00.000Z";
const BOUND_MS = Date.parse(BOUND_AT);
const ID = "6e35a23f-48ec-4877-810a-ec62ed96483f";
const OTHER = "76a4a8d3-79eb-4e81-bff8-18b58b422369";
const PLAN_PATH = ".agents/plans/active/2026-12-01-轨迹";
const wait = (ms: number): Promise<void> =>
  new Promise<void>((r: () => void): void => void setTimeout(r, ms));
const bindObj = (cwd: string): Rec => ({ planId: ID, planPath: PLAN_PATH, cwd, boundAt: BOUND_AT });
const createEnv = (o: EnvOpts = {}): Env => {
  mkdirSync(".temp", { recursive: true });
  const root = mkdtempSync(join(process.cwd(), ".temp", "nf-planlog-"));
  tempDirs.push(root);
  const [ws, bindingsFile] = [join(root, "ws"), join(root, "bindings.json")];
  const planDir = join(ws, PLAN_PATH);
  mkdirSync(planDir, { recursive: true });
  writeFileSync(join(ws, ".agents", "nano-flow.json"), "{}");
  writeFileSync(join(planDir, "spec.md"), `---\nid: ${ID}\n---\n`);
  if (o.bind) writeFileSync(bindingsFile, JSON.stringify({ [o.bind]: bindObj(ws) }), "utf8");
  const [handlers, warnings]: [Set<Handler>, string[]] = [new Set(), []];
  const detach = attachPlanLog({
    bindingsFile,
    subscribe: (h: Handler): (() => void) => (handlers.add(h), (): void => void handlers.delete(h)),
    ...(o.p && { getPersistence: (): PersistenceLike => o.p! }),
    ...(o.getPreset && { getPreset: o.getPreset }),
    ...(o.hdr && { getSessionHeader: o.hdr }),
    logger: { warn: o.warn ?? ((m: string): void => void warnings.push(m)) },
  });
  const send = (s: unknown, evs: Ev | readonly Ev[]): void => {
    for (const e of Array.isArray(evs) ? evs : [evs]) for (const h of handlers) h(s, e);
  };
  return { ws, planDir, bindingsFile, logFile: join(planDir, "log.jsonl"), warnings, detach, send };
};

const readJsonl = (file: string): Rec[] =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((l: string): boolean => Boolean(l && !l.startsWith("{corrupt")))
    .map((l: string): Rec => JSON.parse(l) as Rec);
const readTurns = (file: string): Rec[] =>
  readJsonl(file).filter((l: Rec): boolean => l["v"] === 2 && l["type"] === "turn");
const ev = (type: string, seq: number, time: number | undefined, data: Rec): Ev =>
  time === undefined ? { type, seq, data } : { type, seq, time, data };
const startEv = (s: number, turn: number, t?: number): Ev => ev("turn/start", s, t, { turn });
const userEv = (s: number, text: string, t?: number, kind?: string): Ev =>
  ev("user/message", s, t, {
    ...(kind && {
      source: { kind, ...(kind === "agent-message" && { senderSessionId: "worker" }) },
    }),
    content: [{ type: "text", text }],
  });
const endEv = (s: number, turn?: number, t?: number, reason?: unknown): Ev =>
  ev("turn/end", s, t, {
    ...(turn !== undefined && { turn }),
    ...(reason !== undefined && { reason }),
  });
const turnSeq = (s: number, turn: number, text: string, t: number): Ev[] => [
  startEv(s, turn, t),
  userEv(s + 1, text, t + 10),
  endEv(s + 2, turn, t + 20),
];
const asstEv = (s: number, text: string, t: number, r?: [string, string], usage?: Rec): Ev => {
  const blk = r ? [{ type: r[0], [r[0] === "thinking" ? "thinking" : "text"]: r[1] }] : [];
  const src = { kind: "model", provider: "deepseek", model: "deepseek-reasoner" };
  return ev("assistant/message", s, t, {
    message: { source: src, content: [...blk, { type: "text", text }] },
    ...(usage && { usage }),
  });
};
const callEv = (s: number, callId: string, args: string, t: number, name?: string): Ev =>
  ev("tool/call", s, t, { callId, ...(name && { name }), arguments: args });
const resEv = (s: number, id: string, text: string, t: number, isError = false): Ev =>
  ev("tool/result", s, t, {
    message: { toolCallId: id, content: [{ type: "text", text }], isError },
  });
const sessRow = (sid: string, cwd: string): string =>
  `{"v":2,"type":"session","id":"sess:${sid}","sessionId":"${sid}","ts":"${BOUND_AT}","agent":{"harness":"dsh"},"workspace":${JSON.stringify({ cwd, planPath: PLAN_PATH })}}`;
const mockPersist = (
  evs: readonly Ev[],
  inherited?: number,
  failFirst?: boolean,
): [Spy, Spy, Spy, PersistenceLike] => {
  let n = 0;
  const closeSpy = vi.fn((): void => {});
  const readSpy = vi.fn(async (off = 0): Promise<{ readonly events: readonly Ev[] }> => ({
    events: evs.slice(off),
  }));
  const openSpy = vi.fn(async (): Promise<Handle> => {
    if (failFirst && ++n === 1) throw new Error("transient read fail");
    return {
      ...(inherited !== undefined && { inheritedEventCount: inherited }),
      read: readSpy,
      close: closeSpy,
    };
  });
  return [openSpy, readSpy, closeSpy, { open: openSpy }];
};

afterEach((): void => {
  vi.restoreAllMocks();
  Object.assign(hook, { failOnce: false, delayMs: 0, cur: 0, max: 0 });
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("planning/plan-log.ts", (): void => {
  it("follows the bound UUID for turns, subagents and compaction after a move", async (): Promise<void> => {
    const { ws, planDir, bindingsFile, logFile, warnings, detach, send } = createEnv();
    const cwd = join(ws, "repos", "demo");
    mkdirSync(cwd, { recursive: true });
    await replaceBinding(bindingsFile, "main", ID, cwd);
    const main = { id: "main", header: { cwd } };
    send(main, turnSeq(1, 1, "迁移前", BOUND_MS));
    await vi.waitFor(() => expect(readTurns(logFile)).toHaveLength(1));
    const dest = ".agents/plans/backup/改名归档";
    const moved = join(ws, dest);
    mkdirSync(join(ws, ".agents", "plans", "backup"));
    renameSync(planDir, moved);
    mkdirSync(planDir);
    writeFileSync(join(planDir, "spec.md"), `---\nid: ${OTHER}\n---\n`);
    send(main, turnSeq(4, 2, "迁移后", BOUND_MS + 100));
    send(main, ev("compaction/end", 7, BOUND_MS + 200, { compactionId: "cmp" }));
    send(
      { id: "worker", header: { cwd, origin: "subagent", parentSession: "main" } },
      turnSeq(1, 1, "子任务", BOUND_MS + 300),
    );
    await detach();
    expect(warnings).toEqual([]);
    expect(existsSync(logFile)).toBe(false);
    const rows = readJsonl(join(moved, "log.jsonl"));
    expect(rows.map((r: Rec) => String(r["id"])).sort()).toEqual([
      "main:evt:compaction:cmp",
      "main:t1",
      "main:t2",
      "sess:main",
      "sess:worker",
      "worker:t1",
    ]);
    expect(rows.find((r: Rec) => r["id"] === "sess:worker")).toMatchObject({
      parent: { sessionId: "main" },
      workspace: { cwd: ws, planPath: dest },
    });
  });

  it("leaves old path bindings untouched on directory reuse, junctions and workspace switches", async () => {
    const [openSpy, , , p] = mockPersist([]);
    const { ws, planDir, logFile, bindingsFile, detach, send, warnings } = createEnv({ p });
    const junction = join(ws, "linked");
    symlinkSync(planDir, junction, "junction");
    const old = { cwd: ws, planPath: PLAN_PATH, boundAt: BOUND_AT };
    const records = {
      absolute: { ...old, planPath: planDir },
      reused: old,
      linked: { ...old, planPath: "linked" },
      switched: { ...old, cwd: join(ws, "missing") },
    };
    const original = JSON.stringify(records);
    writeFileSync(bindingsFile, original);
    for (const id of Object.keys(records)) {
      send({ id, header: { cwd: ws } }, turnSeq(1, 1, "私有消息", BOUND_MS));
    }
    send(
      { id: "worker", header: { cwd: ws, origin: "subagent", parentSession: "reused" } },
      ev("compaction/end", 7, BOUND_MS + 200, { compactionId: "cmp" }),
    );
    await detach();
    expect(existsSync(logFile)).toBe(false);
    expect(readFileSync(bindingsFile, "utf8")).toBe(original);
    expect(openSpy).not.toHaveBeenCalled();
    expect(warnings.filter((w) => w.includes("nano_flow_bind"))).toHaveLength(5);
  });

  it("does not append to a replacement Plan after the bound UUID disappears", async (): Promise<void> => {
    const { ws, planDir, logFile, warnings, detach, send } = createEnv({ bind: "s1" });
    writeFileSync(join(planDir, "spec.md"), `---\nid: ${OTHER}\n---\n`);
    send({ id: "s1", header: { cwd: ws } }, turnSeq(1, 1, "私有消息", BOUND_MS));
    await detach();
    expect(existsSync(logFile)).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it("rejects hard-linked log files without modifying their target", async () => {
    const { ws, logFile, warnings, detach, send } = createEnv({ bind: "s1" });
    const target = join(ws, "private.txt");
    writeFileSync(target, "untouched");
    linkSync(target, logFile);
    send({ id: "s1", header: { cwd: ws } }, turnSeq(1, 1, "私有消息", BOUND_MS));
    await detach();
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(warnings).toContainEqual(expect.stringContaining("链接"));
  });

  it("rechecks UUID after scanning the log and before appending", async (): Promise<void> => {
    const { ws, planDir, logFile, warnings, detach, send } = createEnv({
      bind: "s1",
      hdr: () => {
        writeFileSync(join(planDir, "spec.md"), `---\nid: ${OTHER}\n---\n`);
        return undefined;
      },
    });
    send({ id: "s1", header: { cwd: ws } }, turnSeq(1, 1, "私有消息", BOUND_MS));
    await detach();
    expect(existsSync(logFile)).toBe(false);
    expect(warnings).toContainEqual(expect.stringContaining("UUID"));
  });

  it("reads the projected preset once on reattach and falls back to binding cwd", async (): Promise<void> => {
    const getPreset = vi.fn((): string => NANO_FLOW_PRESET_ID);
    const { ws, logFile, detach, send } = createEnv({ bind: "s1", getPreset });
    send({ id: "s1", header: { agentPreset: "default" } }, turnSeq(1, 1, "恢复", 100));
    await detach();
    expect(getPreset.mock.calls).toEqual([["s1"]]);
    expect(readJsonl(logFile)).toMatchObject([
      { agent: { preset: NANO_FLOW_PRESET_ID }, workspace: { cwd: ws } },
      { id: "s1:t1" },
    ]);
  });

  it("writes full v2 session/turn without truncation, accumulates usage, and extracts reasoning/model/subCalls", async (): Promise<void> => {
    const { ws, logFile, warnings, detach, send } = createEnv({ bind: "s1" });
    const sess = { id: "s1", header: { cwd: ws, createdAt: 1000, agentPreset: "default" } };
    const [longUser, longArgs, longRes] = ["中".repeat(4500), "参".repeat(2500), "果".repeat(2600)];
    const ptcArgs = JSON.stringify({ code: "if (false) await tools.never({});" });
    const u1 = JSON.parse(
      '{"inputTokens":100,"outputTokens":50,"cacheReadTokens":20,"cacheWriteTokens":10,"reasoningTokens":30,"totalTokens":150,"costUsd":0.01,"ignored":"x"}',
    ) as Rec;
    const u2 = JSON.parse(
      '{"inputTokens":200,"outputTokens":70,"cacheReadTokens":40,"reasoningTokens":10,"totalTokens":270,"costUsd":0.02}',
    ) as Rec;
    send(sess, [
      { type: "assistant/delta", seq: 99, data: { delta: "x" } },
      { type: "agent-preset/selected", data: { agentPreset: NANO_FLOW_PRESET_ID } },
      startEv(10, 1, 1000),
      userEv(11, longUser, 1010),
      asstEv(12, "步骤一", 1100, ["reasoning", "先分析"], u1),
      callEv(13, "c1", ptcArgs, 1200, "run_code"),
      ev("tool/ptc-dispatch-start", 13, 1201, { rootCallId: "c1", name: "read" }),
      ev("tool/ptc-dispatch", 13, 1202, { rootCallId: "c1", name: "read" }),
      ev("tool/ptc-dispatch", 13, 1203, { rootCallId: "c1", name: "my-tool" }),
      resEv(14, "c1", longRes, 1350),
      callEv(15, "c2", longArgs, 1400),
      resEv(16, "c2", "boom", 1450, true),
      callEv(17, "c3", "ls", 1500, "bash"),
      asstEv(18, "步骤二", 1800, ["thinking", "再总结"], u2),
    ]);
    expect(existsSync(logFile)).toBe(false);
    send(sess, endEv(19, undefined, 2500, { kind: "completed" }));
    await detach();

    expect(warnings).toEqual([]);
    const [sRec, t1] = readJsonl(logFile);
    expect([sRec!["id"], sRec!["ts"], sRec!["agent"], sRec!["workspace"]]).toEqual([
      "sess:s1",
      new Date(1000).toISOString(),
      { harness: "dsh", preset: NANO_FLOW_PRESET_ID },
      { cwd: ws, planPath: PLAN_PATH },
    ]);
    expect([t1!["id"], t1!["durationMs"]]).toEqual(["s1:t1", 1500]);
    expect(t1!["model"]).toEqual({ provider: "deepseek", id: "deepseek-reasoner" });
    expect(t1!["rawRef"]).toEqual({ format: "dsh-v4", range: [10, 19] });
    expect((t1!["input"] as Rec)["text"]).toBe(longUser);
    expect(t1!["output"]).toEqual({
      text: "步骤一\n\n步骤二",
      reasoning: "先分析\n\n再总结",
      stopReason: "end_turn",
    });
    const { costUsd, ...rest } = t1!["usage"] as Record<string, number>;
    expect(costUsd).toBeCloseTo(0.03, 6);
    expect(rest).toEqual(
      JSON.parse(
        '{"inputTokens":300,"outputTokens":120,"cacheReadTokens":60,"cacheWriteTokens":10,"reasoningTokens":40,"totalTokens":420,"llmCalls":2}',
      ),
    );
    expect(t1!["tools"]).toEqual([
      {
        callId: "c1",
        name: "run_code",
        args: ptcArgs,
        ok: true,
        result: longRes,
        durationMs: 150,
        subCalls: ["read", "my-tool"],
      },
      { callId: "c2", name: "unknown", args: longArgs, ok: false, result: "boom", durationMs: 50 },
      { callId: "c3", name: "bash", args: "ls", ok: false, result: "" },
    ]);
  });

  it("ignores invalid/non-preset/empty turns, maps stopReason variants, and falls back startMs", async (): Promise<void> => {
    const { ws, bindingsFile, logFile, detach, send } = createEnv({ bind: "s1" });
    await replaceBinding(bindingsFile, "other", ID, ws);
    send(null, {});
    send({ id: "", header: { cwd: ws } }, { type: "turn/end" });
    send({ id: "nocwd", header: {} }, { type: "turn/end" });
    send({ id: "other" }, { type: "agent-preset/selected", data: { agentPreset: "default" } });
    send({ id: "other", header: { cwd: ws } }, [userEv(1, "ignored"), endEv(2, 1)]);
    send({ id: "s1", header: { cwd: ws } }, [
      startEv(10, 1, 2600),
      endEv(11, 1, 2700),
      startEv(12, 2),
      userEv(13, "触发错误", 3000),
      endEv(14, 2, 3100, { kind: "error", error: { message: "rate limited", code: "429" } }),
      userEv(15, "被中断", 3200),
      endEv(16, 3, 3300, "interrupted"),
      userEv(17, "达上限", 3400),
      endEv(18, 4, 3500, { kind: "max-tokens" }),
    ]);
    await detach();

    const turns = readTurns(logFile);
    expect(turns).toHaveLength(3);
    expect(turns[0]).toMatchObject({
      id: "s1:t2",
      startedAt: new Date(3000).toISOString(),
      output: { text: "", stopReason: "error", error: "rate limited" },
    });
    expect("usage" in turns[0]!).toBe(false);
    expect(turns.slice(1).map((t: Rec): unknown => (t["output"] as Rec)["stopReason"])).toEqual([
      "aborted",
      "max_tokens",
    ]);
  });

  it("strips DSH noise without cutting user text and extracts tag/slash/顿号/tool/PTC skills and attachments", async (): Promise<void> => {
    const { ws, logFile, detach, send } = createEnv({ bind: "s1" });
    const body = [
      "<system-reminder>internal note</system-reminder>",
      '<skill_content name="code-spec">rule body</skill_content>',
      "Time sampled while preparing turn 1, step 1: 2026-12-11T10:00:00+08:00",
      "Browser time zone: Asia/Shanghai",
      "Elapsed since the preceding model-visible message: 2s",
      "请用 /ponytail、/code-spec 检查 repos/a/b 和 /etc/hosts",
    ].join("\n");
    const ptc = "await tools.skill({name: dynamic});";
    const img = {
      type: "image",
      attachment: { attachmentId: "att-1", mediaType: "image/png", name: "shot.png" },
    };
    const doc = { type: "file", name: "spec.pdf", mime: "application/pdf", path: "/tmp/spec.pdf" };
    send({ id: "s1", header: { cwd: ws } }, [
      startEv(1, 1, 100),
      ev("user/message", 2, 101, {
        source: { kind: "user" },
        content: [{ type: "text", text: body }, img, doc],
      }),
      callEv(3, "s-call", JSON.stringify({ name: "domain-dsh" }), 102, "skill"),
      callEv(4, "p-call", JSON.stringify({ code: ptc }), 103, "run_code"),
      ...["ptc-one", "ptc-two"].map((name: string, i: number): Ev =>
        ev("tool/ptc-dispatch", 5 + i, 104 + i, {
          rootCallId: "p-call",
          name: "skill",
          arguments: { name },
        }),
      ),
      endEv(7, 1, 110),
    ]);
    await detach();

    expect(readTurns(logFile)[0]!["input"]).toEqual({
      source: "human",
      text: "请用 /ponytail、/code-spec 检查 repos/a/b 和 /etc/hosts",
      skills: ["code-spec", "ponytail", "domain-dsh", "ptc-one", "ptc-two"],
      attachments: [
        { kind: "image", name: "shot.png", mime: "image/png", ref: "att-1" },
        { kind: "file", name: "spec.pdf", mime: "application/pdf", ref: "/tmp/spec.pdf" },
      ],
    });
  });

  it("classifies input.source accurately for schedule, subagent kinds, human paste, hook, and system", async (): Promise<void> => {
    const { ws, logFile, detach, send } = createEnv({ bind: "s1" });
    const s1 = { id: "s1", header: { cwd: ws } };
    const cases: readonly [string, string | undefined][] = [
      ["/dream 定时整理", "schedule"],
      ["Background subagent reviewer finished\nAll good.", "subagent-settled"],
      ["Agent impl-worker sent a message:\nDone.", "agent-message"],
      ["Background subagent reviewer finished — 人类粘贴文本", "user"],
      ["pre-hook check", "hook"],
      ["runtime context refreshed", "runtime-context"],
      ["<system-reminder>仅保留可见提醒</system-reminder>", undefined],
    ];
    cases.forEach(([text, kind]: readonly [string, string | undefined], i: number): void =>
      send(s1, [
        userEv(i * 2 + 1, text, (i + 1) * 100, kind),
        endEv(i * 2 + 2, i + 1, (i + 1) * 100 + 10),
      ]),
    );
    await detach();

    expect(readTurns(logFile).map((l: Rec): unknown => l["input"])).toEqual([
      { source: "schedule", text: "/dream 定时整理", skills: ["dream"] },
      {
        source: "subagent",
        text: "Background subagent reviewer finished\nAll good.",
        subagent: { name: "reviewer" },
      },
      {
        source: "subagent",
        text: "Agent impl-worker sent a message:\nDone.",
        subagent: { name: "impl-worker", sessionId: "worker" },
      },
      { source: "human", text: "Background subagent reviewer finished — 人类粘贴文本" },
      { source: "hook", text: "pre-hook check" },
      { source: "system", text: "runtime context refreshed" },
      { source: "system", text: "仅保留可见提醒" },
    ]);
  });

  it("writes nested subagent sessions with cycle guard and serializes concurrent writes per logFile", async (): Promise<void> => {
    const headers: Record<string, Rec> = {};
    hook.delayMs = 15;
    const { ws, logFile, detach, send } = createEnv({
      bind: "root-1",
      hdr: (sid: string): Rec | undefined => headers[sid],
    });
    const sub = (parentSession: string, delegationDepth: number): Rec => ({
      cwd: ws,
      origin: "subagent",
      parentSession,
      delegationDepth,
    });
    Object.assign(headers, {
      "child-restarted": sub("root-1", 1),
      "loop-a": sub("loop-b", 1),
      "loop-b": sub("loop-a", 2),
    });
    const [child, grand, loop] = [
      { id: "child-1", header: sub("root-1", 1) },
      { id: "grand-1", header: sub("child-restarted", 2) },
      { id: "loop-a", header: headers["loop-a"] },
    ];
    send(child, [
      { type: "agent-preset/selected", data: { agentPreset: "worker-preset" } },
      { type: "subagent/descriptor", seq: 1, data: { label: "impl-worker" } },
      userEv(2, "子任务", 1000),
    ]);
    send(grand, userEv(1, "孙任务", 2000));
    send(loop, userEv(1, "loop", 3000));
    send(child, endEv(3, 1, 1100));
    send(grand, endEv(2, 1, 2100));
    send(loop, endEv(2, 1, 3100));
    await detach();

    expect(hook.max).toBe(1);
    const sessLines = readJsonl(logFile).filter((l: Rec): boolean => l["type"] === "session");
    const c1 = sessLines.find((l: Rec): boolean => l["sessionId"] === "child-1");
    expect(sessLines).toHaveLength(2);
    expect([c1?.["agent"], c1?.["parent"]]).toEqual([
      { harness: "dsh", preset: "worker-preset" },
      { sessionId: "root-1", depth: 1, agentName: "impl-worker" },
    ]);
    expect(sessLines.find((l: Rec): boolean => l["sessionId"] === "grand-1")?.["parent"]).toEqual({
      sessionId: "child-restarted",
      depth: 2,
    });
    expect(
      readTurns(logFile)
        .map((t: Rec): string => String(t["id"]))
        .sort(),
    ).toEqual(["child-1:t1", "grand-1:t1"]);
  });

  it("appends idempotent compaction events including failure error details and ignores unbound sessions", async (): Promise<void> => {
    const oldEvt = `{"v":2,"type":"event","id":"s1:evt:compaction:cmp-old","sessionId":"s1","ts":"${BOUND_AT}","kind":"compaction","afterTurn":0}`;
    const { ws, logFile, detach, send } = createEnv({ bind: "s1" });
    writeFileSync(logFile, `${sessRow("s1", ws)}\n${oldEvt}\n`, "utf8");
    send(
      { id: "unbound", header: { cwd: ws } },
      ev("compaction/end", 1, 1000, { compactionId: "u1", turn: 1 }),
    );
    send({ id: "s1", header: { cwd: ws } }, [
      ev("compaction/end", 5, 1050, { compactionId: "cmp-old", turn: 0 }),
      userEv(10, "第一轮", 1100),
      endEv(11, 1, 1200),
      ev("compaction/summary", 12, 1300, {
        compactionId: "cmp-1",
        summary: [{ type: "text", text: "上下文摘要" }],
      }),
      ev("compaction/end", 13, 1400, { compactionId: "cmp-1", turn: 1 }),
      ev("compaction/end", 20, 2000, {
        compactionId: "cmp-err",
        turn: 2,
        error: "context too small",
      }),
    ]);
    await detach();

    const lines = readJsonl(logFile);
    const evts = lines.filter((l: Rec): boolean => l["type"] === "event");
    expect(lines.filter((l: Rec): boolean => l["type"] === "session")).toHaveLength(1);
    expect(evts).toHaveLength(3);
    expect(evts[1]).toMatchObject({
      id: "s1:evt:compaction:cmp-1",
      afterTurn: 1,
      summary: "上下文摘要",
    });
    expect(evts[1]!["rawRef"]).toEqual({ format: "dsh-v4", range: [12, 12] });
    expect(evts[2]).toMatchObject({
      id: "s1:evt:compaction:cmp-err",
      afterTurn: 2,
      details: { error: "context too small" },
    });
    expect(evts[2]!["rawRef"]).toEqual({ format: "dsh-v4", range: [20, 20] });
  });

  it("backfills completed turns with endedAt >= boundAt once after restart, skips v1 rows, and handles rebind/missing dir", async (): Promise<void> => {
    const [openSpy, , closeSpy, p] = mockPersist([
      ...turnSeq(1, 1, "早于绑定", BOUND_MS - 5000),
      ...turnSeq(4, 2, "已存在轮", BOUND_MS + 100),
      endEv(9, 3, BOUND_MS + 900),
      userEv(8, "回填轮三", BOUND_MS + 800),
      startEv(7, 3, BOUND_MS + 700),
      startEv(10, 4, BOUND_MS + 1000),
      userEv(11, "未关闭", BOUND_MS + 1100),
      startEv(12, 5, BOUND_MS + 2000),
      userEv(13, "当前轮完整版", BOUND_MS + 2100),
      asstEv(14, "当前轮回复", BOUND_MS + 2200),
      endEv(15, 5, BOUND_MS + 2300),
    ]);
    const { ws, bindingsFile, logFile, warnings, detach, send } = createEnv({ p });
    const [planB, missRel] = [
      join(ws, ".agents/plans/active/2026-12-02-计划乙"),
      ".agents/plans/active/2026-12-03-已删",
    ];
    mkdirSync(planB, { recursive: true });
    writeFileSync(join(planB, "spec.md"), `---\nid: ${OTHER}\n---\n`);
    writeFileSync(
      bindingsFile,
      JSON.stringify({
        s1: bindObj(ws),
        sMissing: { planPath: missRel, cwd: ws, boundAt: BOUND_AT },
      }),
      "utf8",
    );
    const t2 = `{"v":2,"type":"turn","id":"s1:t2","sessionId":"s1","turn":2,"startedAt":"${BOUND_AT}","input":{"source":"human","text":"已存在轮"},"output":{"text":""},"tools":[]}`;
    writeFileSync(
      logFile,
      `{"type":"turn","v":1,"sessionId":"s1","turn":3}\n${sessRow("s1", ws)}\n{corrupt line\n${t2}\n`,
      "utf8",
    );

    const s1 = { id: "s1", header: { cwd: ws } };
    send(s1, [
      endEv(15, 5, BOUND_MS + 2300),
      userEv(16, "第六轮", BOUND_MS + 3000),
      endEv(17, 6, BOUND_MS + 3100),
    ]);
    send({ id: "sMissing", header: { cwd: ws } }, [
      ...turnSeq(1, 1, "x", BOUND_MS + 100),
      ...turnSeq(4, 2, "y", BOUND_MS + 300),
    ]);
    await vi.waitFor(() => expect(readTurns(logFile)).toHaveLength(4));
    await replaceBinding(bindingsFile, "s1", OTHER, ws);
    send(s1, [userEv(18, "切到计划乙", BOUND_MS + 4000), endEv(19, 7, BOUND_MS + 4100)]);
    await detach();

    expect(openSpy.mock.calls.filter((c: unknown[]): boolean => c[0] === "s1")).toHaveLength(1);
    expect(closeSpy).toHaveBeenCalled();
    const turnsA = readTurns(logFile);
    expect(turnsA.map((t: Rec): unknown => t["turn"])).toEqual([2, 3, 5, 6]);
    expect((turnsA[1]!["input"] as Rec)["text"]).toBe("回填轮三");
    expect((turnsA[2]!["input"] as Rec)["text"]).toBe("当前轮完整版");
    expect((turnsA[2]!["output"] as Rec)["text"]).toBe("当前轮回复");
    expect(readJsonl(join(planB, "log.jsonl"))).toHaveLength(2);
    expect(warnings.filter((w) => w.includes("重新绑定"))).toHaveLength(2);
  });

  it("reads from inheritedEventCount offset and ignores non-buffered/post-turn events during backfill", async (): Promise<void> => {
    const [, readSpy, , p] = mockPersist(
      [
        ...turnSeq(0, 1, "父会话继承轮", BOUND_MS + 10),
        startEv(3, 2, BOUND_MS + 100),
        { type: "assistant/delta", seq: 4, time: BOUND_MS + 110, data: { delta: "x" } },
        userEv(5, "子会话自有轮", BOUND_MS + 120),
        ev("assistant/attempt", 6, BOUND_MS + 123, {
          stream: [
            { type: "chunk", chunk: { type: "usage", usage: { inputTokens: 7, outputTokens: 3 } } },
          ],
        }),
        endEv(7, 2, BOUND_MS + 130),
        userEv(7, "孤立消息", BOUND_MS + 140),
      ],
      3,
    );
    const { ws, logFile, detach, send } = createEnv({ bind: "child", p });
    send({ id: "child", header: { cwd: ws } }, [
      userEv(8, "当前轮", BOUND_MS + 200),
      endEv(9, 3, BOUND_MS + 210),
    ]);
    await detach();

    expect(readSpy).toHaveBeenCalledWith(3);
    const turns = readTurns(logFile);
    expect(turns[0]!["usage"]).toEqual({ inputTokens: 7, outputTokens: 3, llmCalls: 1 });
    expect(turns.map((t: Rec): unknown => t["turn"])).toEqual([2, 3]);
    expect(turns.map((t: Rec): unknown => (t["input"] as Rec)["text"])).toEqual([
      "子会话自有轮",
      "当前轮",
    ]);
  });

  it("backfills after late binding and retries backfill after appendFile failure", async (): Promise<void> => {
    const [openSpy, , , p] = mockPersist(turnSeq(1, 1, "绑定前历史", BOUND_MS + 10));
    const { ws, bindingsFile, logFile, warnings, detach, send } = createEnv({ p });
    const s1 = { id: "s1", header: { cwd: ws } };
    send(s1, [userEv(1, "未绑定轮", BOUND_MS + 5), endEv(2, 1, BOUND_MS + 6)]);
    await wait(20);
    expect(openSpy).toHaveBeenCalledTimes(0);

    writeFileSync(bindingsFile, JSON.stringify({ s1: bindObj(ws) }), "utf8");
    hook.failOnce = true;
    send(s1, [userEv(4, "写失败轮", BOUND_MS + 100), endEv(5, 2, BOUND_MS + 110)]);
    await vi.waitFor(() =>
      expect(warnings).toContainEqual(expect.stringContaining("simulated append failure")),
    );
    expect(openSpy).toHaveBeenCalledTimes(1);

    send(s1, [
      userEv(6, "恢复轮三", BOUND_MS + 200),
      endEv(7, 3, BOUND_MS + 210),
      userEv(8, "稳态轮四", BOUND_MS + 300),
      endEv(9, 4, BOUND_MS + 310),
    ]);
    await detach();
    expect(openSpy).toHaveBeenCalledTimes(2);
    const turns = readTurns(logFile);
    expect(turns.map((t: Rec): unknown => t["turn"])).toEqual([1, 3, 4]);
    expect((turns[0]!["input"] as Rec)["text"]).toBe("绑定前历史");
  });

  it("swallows throwing logger.warn, drops unclosed turns, and recovers from persistence/scanLog errors", async (): Promise<void> => {
    const [openSpy, , , p] = mockPersist(turnSeq(1, 1, "历史轮一", BOUND_MS + 10), undefined, true);
    const warnSpy = vi.fn((_m: string): void => {
      throw new Error("logger broken");
    });
    const { ws, logFile, detach, send } = createEnv({ bind: "s1", p, warn: warnSpy });
    mkdirSync(logFile);
    const s1 = { id: "s1", header: { cwd: ws } };
    send(s1, [
      ...turnSeq(4, 2, "失败轮二", BOUND_MS + 100),
      startEv(7, 3, BOUND_MS + 200),
      userEv(8, "未闭合脏消息", BOUND_MS + 210),
      ...turnSeq(9, 4, "scan失败轮四", BOUND_MS + 300),
    ]);
    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledTimes(2));
    rmSync(logFile, { recursive: true, force: true });
    send(s1, turnSeq(12, 5, "干净轮五", BOUND_MS + 400));
    await detach();

    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[0]![0]).toContain("transient read fail");
    expect(openSpy).toHaveBeenCalledTimes(3);
    const turns = readTurns(logFile);
    expect(turns.map((t: Rec): unknown => t["turn"])).toEqual([1, 5]);
    expect(turns.map((t: Rec): unknown => (t["input"] as Rec)["text"])).toEqual([
      "历史轮一",
      "干净轮五",
    ]);
  });
});
