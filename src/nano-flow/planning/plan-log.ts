import { existsSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";

import { NANO_FLOW_PRESET_ID } from "../../contract.js";
import { describeError, isRecord } from "../../shared/guards.js";
import { setBounded } from "../runtime.js";
import { readBindings, resolvePlanDirectory, type PlanBinding } from "./state.js";

const TOOL_LIMIT = 4096;
const MSG_LIMIT = 8192;
const MAX_SESSIONS = 1024;
const MAX_PRESETS = 2048;
const BUFFERED = new Set(
  "turn/start,turn/end,user/message,assistant/message,tool/call,tool/result".split(","),
);

type Ev = { type?: string; seq?: number; time?: number; data?: unknown };
export interface PersistenceLike {
  open(
    id: string,
    mode: "read",
  ): Promise<{
    read(offset?: number, length?: number): Promise<{ readonly events: readonly Ev[] }>;
    close(): void | Promise<void>;
  }>;
}
type Opts = {
  bindingsFile: string;
  subscribe: (l: (s: unknown, e: unknown) => void) => () => void;
  getPersistence?: () => PersistenceLike | undefined;
  logger: { warn(m: string): void };
};

const makeState = (sid: string, ws: string) => ({
  sid,
  ws,
  turn: undefined as number | undefined,
  buf: [] as Ev[],
  binding: undefined as PlanBinding | undefined,
  seen: new Set<string>(),
  hdr: false,
  backfilled: false,
  warned: false,
  chain: Promise.resolve(),
});
type State = ReturnType<typeof makeState>;

const rec = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const safeWarn = (logger: { warn(m: string): void }, m: string): void => {
  try {
    logger.warn(`nano-flow: plan log ${m}`);
  } catch {}
};

const clip = (text: string, limit: number) => {
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes <= limit
    ? { text, truncated: false, bytes }
    : {
        text: Buffer.from(text, "utf8")
          .subarray(0, limit)
          .toString("utf8")
          .replace(/\uFFFD$/u, ""),
        truncated: true,
        bytes,
      };
};

const textOf = (c: unknown): string =>
  Array.isArray(c)
    ? c
        .flatMap((b) =>
          isRecord(b) && b["type"] === "text" && typeof b["text"] === "string" ? [b["text"]] : [],
        )
        .join("\n")
    : "";

const buildTurnRecord = (sessionId: string, turn: number, events: readonly Ev[]) => {
  const users: string[] = [];
  const assistants: string[] = [];
  const calls = new Map<string, [string, string]>();
  const results = new Map<string, [string, boolean]>();
  let usage: Record<string, number> = {};
  let first = Infinity;
  let last = -1;
  let startedAt: number | undefined;
  let endedAt: number | undefined;
  for (const e of events) {
    if (typeof e.seq === "number") {
      first = Math.min(first, e.seq);
      last = Math.max(last, e.seq);
    }
    const d = rec(e.data);
    if (e.type === "turn/start") startedAt = e.time;
    else if (e.type === "turn/end") endedAt = e.time;
    else if (e.type === "user/message") {
      const t = textOf(d["content"]);
      if (t) users.push(t);
    } else if (e.type === "assistant/message") {
      const t = textOf(rec(d["message"])["content"]);
      if (t) assistants.push(t);
      if (isRecord(d["usage"])) {
        usage = {};
        for (const [k, v] of Object.entries(d["usage"])) if (typeof v === "number") usage[k] = v;
      }
    } else if (e.type === "tool/call" && typeof d["callId"] === "string")
      calls.set(d["callId"], [str(d["name"]) || "unknown", str(d["arguments"])]);
    else if (e.type === "tool/result") {
      const m = rec(d["message"]);
      const cid = str(rec(m["source"])["callId"]) || str(m["toolCallId"]);
      if (cid) results.set(cid, [textOf(m["content"]), m["isError"] === true]);
    }
  }
  if (!users.length && !assistants.length && !calls.size) return null;
  const startMs = startedAt ?? (Number.isFinite(first) ? events[0]?.time : undefined);
  const endMs = endedAt ?? events.at(-1)?.time;
  const tools = [...calls.entries()].map(([id, [name, rawArgs]]) => {
    const res = results.get(id);
    const a = clip(rawArgs, TOOL_LIMIT);
    const o = clip(res?.[0] ?? "", TOOL_LIMIT);
    return {
      name,
      args: a.text,
      ok: res !== undefined && !res[1],
      result: o.text,
      truncated: { args: a.truncated, result: o.truncated },
      resultBytes: o.bytes,
    };
  });
  return {
    type: "turn",
    v: 1,
    sessionId,
    turn,
    startedAt: new Date(startMs ?? 0).toISOString(),
    endedAt: new Date(endMs ?? startMs ?? 0).toISOString(),
    user: clip(users.join("\n\n"), MSG_LIMIT).text,
    assistant: clip(assistants.join("\n\n"), MSG_LIMIT).text,
    tools,
    usage,
    seq: [Number.isFinite(first) ? first : 0, Math.max(last, 0)],
  };
};

const groupByTurn = (events: readonly Ev[]): Map<number, Ev[]> => {
  const turns = new Map<number, Ev[]>();
  let cur: number | undefined;
  for (const e of [...events].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
    const raw = rec(e.data)["turn"];
    const own = typeof raw === "number" ? raw : undefined;
    if (e.type === "turn/start" && own !== undefined) cur = own;
    const t = own ?? cur;
    if (t !== undefined) {
      const list = turns.get(t) ?? [];
      list.push(e);
      turns.set(t, list);
    }
    if (e.type === "turn/end" && own !== undefined) cur = undefined;
  }
  return turns;
};

const scanLog = async (file: string): Promise<[Set<string>, Set<string>]> => {
  const seen = new Set<string>();
  const headers = new Set<string>();
  for (const line of (await readFile(file, "utf8").catch(() => "")).split("\n")) {
    try {
      const p: unknown = line.trim() ? JSON.parse(line) : null;
      if (!isRecord(p) || typeof p["sessionId"] !== "string") continue;
      if (p["type"] === "session") headers.add(p["sessionId"]);
      else if (p["type"] === "turn" && typeof p["turn"] === "number")
        seen.add(`${p["sessionId"]}#${p["turn"]}`);
    } catch {}
  }
  return [seen, headers];
};

const flushTurn = async (
  st: State,
  turn: number,
  turnEvents: readonly Ev[],
  opts: Opts,
): Promise<void> => {
  const binding = (await readBindings(opts.bindingsFile))[st.sid];
  if (!binding) return void (st.backfilled = true);
  const planDir = resolvePlanDirectory(binding, st.ws);
  const logFile = join(planDir, "log.jsonl");
  const needBackfill = !st.backfilled && !st.binding;
  const bindingChanged =
    !st.binding || st.binding.cwd !== binding.cwd || st.binding.planPath !== binding.planPath;
  const cands = new Map<number, readonly Ev[]>([[turn, turnEvents]]);
  const p = needBackfill ? opts.getPersistence?.() : undefined;
  if (p) {
    const h = await p.open(st.sid, "read");
    const evs = await h
      .read(0)
      .then((r) => r.events)
      .finally(() => Promise.resolve(h.close()).catch(() => {}));
    const boundMs = Date.parse(binding.boundAt);
    for (const [bt, be] of groupByTurn(evs)) {
      const end = be.find((e) => e.type === "turn/end");
      if (
        end &&
        (!Number.isFinite(boundMs) || typeof end.time !== "number" || end.time >= boundMs) &&
        (bt !== turn || be.length > turnEvents.length)
      )
        cands.set(bt, be);
    }
  }
  if (bindingChanged) {
    const [seen, headers] = await scanLog(logFile);
    Object.assign(st, { binding, seen, hdr: headers.has(st.sid), warned: false });
  }
  st.backfilled = true;
  if (!existsSync(planDir)) {
    if (!st.warned) safeWarn(opts.logger, `plan directory missing, skip logging: ${planDir}`);
    st.warned = true;
    return;
  }
  const lines: string[] = [];
  const keys: string[] = [];
  for (const [t, events] of [...cands.entries()].sort((a, b) => a[0] - b[0])) {
    const key = `${st.sid}#${t}`;
    if (st.seen.has(key)) continue;
    const r = buildTurnRecord(st.sid, t, events);
    if (r) {
      lines.push(JSON.stringify(r));
      keys.push(key);
    }
  }
  if (!lines.length) return;
  if (!st.hdr) {
    const { sid: sessionId, ws: cwd } = st;
    const { planPath, boundAt } = binding;
    lines.unshift(JSON.stringify({ type: "session", v: 1, sessionId, cwd, planPath, boundAt }));
  }
  await appendFile(logFile, `${lines.join("\n")}\n`, "utf8");
  st.hdr = true;
  for (const k of keys) st.seen.add(k);
};

// 订阅 session/event：内存缓冲 6 类事件，仅 turn/end 合并落盘；重启首次已绑定单次回填。
export const attachPlanLog = (options: Opts): (() => Promise<void>) => {
  const sessions = new Map<string, State>();
  const presets = new Map<string, boolean>();
  const unsub = options.subscribe((rawSession, rawEvent) => {
    if (!isRecord(rawSession) || !isRecord(rawEvent)) return;
    const sid = str(rawSession["id"]);
    const e = rawEvent as Ev;
    if (!sid || !e.type) return;
    if (e.type === "agent-preset/selected") {
      setBounded(presets, sid, rec(e.data)["agentPreset"] === NANO_FLOW_PRESET_ID, MAX_PRESETS);
      return;
    }
    const h = rec(rawSession["header"]);
    if (
      h["origin"] === "subagent" ||
      Number(h["delegationDepth"]) > 0 ||
      presets.get(sid) === false ||
      !BUFFERED.has(e.type)
    )
      return;
    const cwd = str(h["cwd"]);
    if (!cwd) return;
    let st = sessions.get(sid);
    if (!st) setBounded(sessions, sid, (st = makeState(sid, cwd)), MAX_SESSIONS);
    else if (sessions.size >= MAX_SESSIONS) setBounded(sessions, sid, st, MAX_SESSIONS);
    const own = rec(e.data)["turn"];
    if (e.type === "turn/start") {
      if (st.buf.length > 0) st.buf = [];
      st.turn = typeof own === "number" ? own : undefined;
    }
    st.buf.push(e);
    if (e.type !== "turn/end") return;
    const turn = typeof own === "number" ? own : (st.turn ?? 0);
    const turnEvents = st.buf;
    st.buf = [];
    st.turn = undefined;
    st.chain = st.chain
      .then(() => flushTurn(st, turn, turnEvents, options))
      .catch((err: unknown) =>
        safeWarn(options.logger, `flush failed for ${st.sid}: ${describeError(err)}`),
      );
  });
  return async (): Promise<void> => {
    unsub();
    for (const st of sessions.values()) await st.chain.catch(() => {});
    sessions.clear();
    presets.clear();
  };
};
