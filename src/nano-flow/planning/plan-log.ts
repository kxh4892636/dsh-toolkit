import { createReadStream, lstatSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { NANO_FLOW_PRESET_ID } from "../../contract.js";
import { describeError, isRecord } from "../../shared/guards.js";
import { relativePath } from "../documents/rules.js";
import * as S from "../log-schema.js";
import { setBounded } from "../runtime.js";
import { readPlanId } from "../workspace.js";
import { boundPlanId, readBindings, resolvePlanDirectory, type PlanBinding } from "./state.js";

const MAX_SESSIONS = 1024;
const MAX_META = 2048;
const RAW_FORMAT = "dsh-v4";
const BUFFERED = new Set(
  "turn/start,turn/end,user/message,assistant/message,assistant/attempt,tool/call,tool/result,tool/ptc-dispatch-start,tool/ptc-dispatch".split(
    ",",
  ),
);
const COMPACTION_EVENTS = new Set(["compaction/end", "compaction/summary"]);
const SUBAGENT_KINDS = new Set(["subagent-settled", "agent-message"]);
type UsageKey = Exclude<keyof S.LogUsage, "llmCalls">;
const USAGE_KEYS =
  "inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,reasoningTokens,totalTokens,costUsd".split(
    ",",
  ) as readonly UsageKey[];

const RE_NOISE: readonly RegExp[] = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gu,
  /<skill_content\s+name="[^"]+">[\s\S]*?<\/skill_content>/gu,
  /\r?\n?Time sampled while preparing turn[^\r\n]*(?:\r?\n(?:Browser time zone|Elapsed since)[^\r\n]*){0,2}/gu,
];
const RE_SKILL_TAG = /<skill_content\s+name="([^"]+)">/gu;
const RE_UNWRAP = /<\/?system-reminder>|<skill_content\s+name="[^"]+">|<\/skill_content>/gu;
const RE_SLASH_SKILL = /(?:^|\s)\/([a-zA-Z][a-zA-Z0-9_-]*)(?=$|[\s,.;:!?，。；：！？、)）])/gu;
const RE_SUBAGENT_HEAD = /^(?:Background subagent|Agent)\s+([^\s:：]+)/u;

type Rec = Record<string, unknown>;
type Ev = { type?: string; seq?: number; time?: number; data?: unknown };
type RawUser = { text: string; sourceKind: string; sender: string };
type CallEntry = {
  readonly name: string;
  readonly args: string;
  readonly time: number | undefined;
  readonly subCalls: Set<string>;
  readonly skills: Set<string>;
};
type ResultEntry = {
  readonly text: string;
  readonly isError: boolean;
  readonly time: number | undefined;
};
type BuiltRecords = { readonly lines: string[]; readonly keys: readonly string[] };
type EndMeta = { readonly stopReason?: S.LogStopReason; readonly error?: string };
type CandEntry = [number, readonly Ev[]];
type Meta = {
  parentSession?: string | undefined;
  depth?: number | undefined;
  agentName?: string | undefined;
  preset?: string | undefined;
  isSubagent?: boolean | undefined;
  createdAt?: string | number | undefined;
};
export interface PersistenceLike {
  open(
    id: string,
    mode: "read",
  ): Promise<{
    readonly inheritedEventCount?: number;
    read(offset?: number, length?: number): Promise<{ readonly events: readonly Ev[] }>;
    close(): void | Promise<void>;
  }>;
}
type Opts = {
  bindingsFile: string;
  subscribe: (l: (s: unknown, e: unknown) => void) => () => void;
  getPersistence?: () => PersistenceLike | undefined;
  getPreset?: (sid: string) => string | undefined;
  getSessionHeader?: (sid: string) => Rec | undefined;
  logger: { warn(m: string): void };
};
type LogCtx = { opts: Opts; metaMap: Map<string, Meta>; fileLocks: Map<string, Promise<void>> };
type State = {
  sid: string;
  turn?: number | undefined;
  lastTurn?: number;
  buf: Ev[];
  logKey?: string;
  seen: Set<string>;
  hdr?: boolean;
  backfilled?: boolean;
  chain: Promise<void>;
};

const noop = (): void => {};
const rec = (v: unknown): Rec => (isRecord(v) ? v : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const makeState = (sid: string): State => ({
  sid,
  buf: [],
  seen: new Set(),
  chain: Promise.resolve(),
});
const safeWarn = (logger: { warn(m: string): void }, m: string): void => {
  try {
    logger.warn(`nano-flow: plan log ${m}`);
  } catch {}
};
const toIso = (v: unknown): string | undefined => {
  const ms = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
};
const parseJsonRec = (raw: string): Rec | undefined => {
  try {
    const p: unknown = JSON.parse(raw);
    return isRecord(p) ? p : undefined;
  } catch {
    return undefined;
  }
};
const stripNoise = (text: string): string =>
  RE_NOISE.reduce((acc: string, re: RegExp): string => acc.replace(re, ""), text).trim();

const textOf = (c: unknown, reasoning = false): string => {
  if (!Array.isArray(c)) return "";
  const out: string[] = [];
  for (const b of c) {
    if (!isRecord(b)) continue;
    const ok = reasoning
      ? b["type"] === "reasoning" || b["type"] === "thinking"
      : b["type"] === "text";
    const t = ok ? str(b["text"]) || (reasoning ? str(b["thinking"]) : "") : "";
    if (t) out.push(t);
  }
  return out.join("\n");
};

const attachmentsOf = (c: unknown): S.LogAttachment[] => {
  if (!Array.isArray(c)) return [];
  const out: S.LogAttachment[] = [];
  for (const b of c) {
    if (!isRecord(b) || !["image", "file", "audio"].includes(str(b["type"]))) continue;
    const a = rec(b["attachment"]);
    const name = str(a["name"] ?? b["name"]);
    const mime = str(a["mediaType"] ?? a["mime"] ?? b["mediaType"] ?? b["mime"]);
    const ref = str(
      a["attachmentId"] ?? a["path"] ?? a["url"] ?? b["ref"] ?? b["path"] ?? b["url"],
    );
    out.push({
      kind: b["type"] as S.LogAttachment["kind"],
      ...(name && { name }),
      ...(mime && { mime }),
      ...(ref && { ref }),
    });
  }
  return out;
};

const parseUserInput = (
  msgs: readonly RawUser[],
  attachments: readonly S.LogAttachment[],
  toolSkills: readonly string[],
): S.LogTurnRecord["input"] => {
  const [rawParts, cleanParts, kinds]: [string[], string[], string[]] = [[], [], []];
  for (const m of msgs) {
    if (m.text) rawParts.push(m.text);
    const c = stripNoise(m.text);
    if (c) cleanParts.push(c);
    kinds.push(m.sourceKind);
  }
  const [rawText, cleaned] = [rawParts.join("\n\n"), cleanParts.join("\n\n")];
  const sub = msgs.find((m: RawUser): boolean => SUBAGENT_KINDS.has(m.sourceKind));
  const subMatch = RE_SUBAGENT_HEAD.exec(rawText.trimStart()) ?? RE_SUBAGENT_HEAD.exec(cleaned);
  let source: S.LogInputSource = S.LOG_INPUT_SOURCE.human;
  let subagent: S.LogTurnRecord["input"]["subagent"];
  if (kinds.includes("schedule")) source = S.LOG_INPUT_SOURCE.schedule;
  else if (sub || (!kinds.includes("user") && subMatch)) {
    source = S.LOG_INPUT_SOURCE.subagent;
    if (subMatch?.[1] || sub?.sender)
      subagent = {
        ...(subMatch?.[1] && { name: subMatch[1] }),
        ...(sub?.sender && { sessionId: sub.sender }),
      };
  } else if (kinds.length > 0 && kinds.every((k: string): boolean => k !== "" && k !== "user"))
    source = kinds.includes("hook") ? S.LOG_INPUT_SOURCE.hook : S.LOG_INPUT_SOURCE.system;
  let text = cleaned;
  if (source === S.LOG_INPUT_SOURCE.human && !text && rawText.trim()) {
    source = S.LOG_INPUT_SOURCE.system;
    text = rawText.replace(RE_UNWRAP, "").trim() || rawText.trim();
  }
  const skillSet = new Set<string>();
  for (const m of rawText.matchAll(RE_SKILL_TAG)) if (m[1]) skillSet.add(m[1]);
  for (const m of text.matchAll(RE_SLASH_SKILL)) if (m[1]) skillSet.add(m[1]);
  for (const s of toolSkills) if (s) skillSet.add(s);
  return {
    source,
    text,
    ...(skillSet.size > 0 && { skills: [...skillSet] }),
    ...(attachments.length > 0 && { attachments }),
    ...(subagent && { subagent }),
  };
};

const buildToolItems = (
  calls: ReadonlyMap<string, CallEntry>,
  results: ReadonlyMap<string, ResultEntry>,
): { readonly tools: S.LogToolItem[]; readonly toolSkills: string[] } => {
  const [tools, toolSkills]: [S.LogToolItem[], string[]] = [[], []];
  for (const [callId, call] of calls.entries()) {
    const res = results.get(callId);
    toolSkills.push(...call.skills);
    if (call.name === "skill") {
      const s = str(parseJsonRec(call.args)?.["name"]).trim();
      if (s) toolSkills.push(s);
    }
    const hasT = call.time !== undefined && res?.time !== undefined;
    tools.push({
      callId,
      name: call.name,
      args: call.args,
      ok: res !== undefined && !res.isError,
      result: res?.text ?? "",
      ...(hasT && { durationMs: Math.max(0, res.time! - call.time!) }),
      ...(call.subCalls.size > 0 && { subCalls: [...call.subCalls] }),
    });
  }
  return { tools, toolSkills };
};

const usageOf = (data: Rec): unknown => {
  const stream = data["stream"];
  if (data["usage"] || !Array.isArray(stream)) return data["usage"];
  const last = stream.findLast(
    (r: unknown): boolean => rec(r)["type"] === "chunk" && rec(rec(r)["chunk"])["type"] === "usage",
  );
  return rec(rec(last)["chunk"])["usage"];
};

const accumulateUsage = (acc: Partial<Record<UsageKey, number>>, raw: unknown): boolean => {
  if (!isRecord(raw)) return false;
  let hit = false;
  for (const k of USAGE_KEYS)
    if (typeof raw[k] === "number" && Number.isFinite(raw[k])) {
      acc[k] = (acc[k] ?? 0) + raw[k];
      hit = true;
    }
  return hit;
};

const parseTurnEnd = (data: Rec): EndMeta => {
  const raw = data["reason"];
  const kind = typeof raw === "string" ? raw : str(rec(raw)["kind"]);
  if (kind === "completed") return { stopReason: S.LOG_STOP_REASON.endTurn };
  if (kind === "max-tokens") return { stopReason: S.LOG_STOP_REASON.maxTokens };
  if (kind === "aborted" || kind === "interrupted")
    return { stopReason: S.LOG_STOP_REASON.aborted };
  if (kind !== "error") return {};
  const errRaw = isRecord(raw) ? (raw["error"] ?? data["error"]) : data["error"];
  const errMsg = str(errRaw) || str(rec(errRaw)["message"]) || str(rec(errRaw)["code"]);
  return { stopReason: S.LOG_STOP_REASON.error, ...(errMsg && { error: errMsg }) };
};

const buildTurnRecord = (sid: string, turn: number, evs: readonly Ev[]): S.LogTurnRecord | null => {
  const [userMsgs, attachments]: [RawUser[], S.LogAttachment[]] = [[], []];
  const [assistants, reasonings]: [string[], string[]] = [[], []];
  const [calls, results] = [new Map<string, CallEntry>(), new Map<string, ResultEntry>()];
  const usageAcc: Partial<Record<UsageKey, number>> = {};
  let [llmCalls, first, last] = [0, Infinity, -1];
  let model: S.LogTurnRecord["model"];
  let endMeta: EndMeta = {};
  let [startedAt, endedAt]: [number | undefined, number | undefined] = [undefined, undefined];
  for (const e of evs) {
    if (typeof e.seq === "number") [first, last] = [Math.min(first, e.seq), Math.max(last, e.seq)];
    const d = rec(e.data);
    if (e.type === "turn/start") startedAt = e.time;
    else if (e.type === "turn/end") [endedAt, endMeta] = [e.time, parseTurnEnd(d)];
    else if (e.type === "user/message") {
      const src = rec(d["source"]);
      userMsgs.push({
        text: textOf(d["content"]),
        sourceKind: str(src["kind"]),
        sender: str(src["senderSessionId"]),
      });
      attachments.push(...attachmentsOf(d["content"]));
    } else if (e.type === "assistant/message" || e.type === "assistant/attempt") {
      if (accumulateUsage(usageAcc, usageOf(d))) llmCalls += 1;
      if (e.type === "assistant/attempt") continue;
      const m = rec(d["message"]);
      const [t, r] = [textOf(m["content"]), textOf(m["content"], true)];
      if (t) assistants.push(t);
      if (r) reasonings.push(r);
      const [provider, id] = [str(rec(m["source"])["provider"]), str(rec(m["source"])["model"])];
      if (provider || id) model = { ...(provider && { provider }), ...(id && { id }) };
    } else if (e.type === "tool/call" && typeof d["callId"] === "string") {
      const [name, args] = [str(d["name"]) || "unknown", str(d["arguments"])];
      calls.set(d["callId"], { name, args, time: e.time, subCalls: new Set(), skills: new Set() });
    } else if (e.type === "tool/ptc-dispatch-start" || e.type === "tool/ptc-dispatch") {
      const call = calls.get(str(d["rootCallId"]));
      const name = str(d["name"]);
      if (!call || !name) continue;
      call.subCalls.add(name);
      const skill = name === "skill" && str(rec(d["arguments"])["name"]).trim();
      if (skill) call.skills.add(skill);
    } else if (e.type === "tool/result") {
      const m = rec(d["message"]);
      const [cid, text] = [str(m["toolCallId"]), textOf(m["content"])];
      if (cid) results.set(cid, { text, isError: m["isError"] === true, time: e.time });
    }
  }
  const hasInput =
    userMsgs.some((m: RawUser): boolean => m.text.length > 0) || attachments.length > 0;
  if (!hasInput && !assistants.length && !reasonings.length && !calls.size) return null;
  const { tools, toolSkills } = buildToolItems(calls, results);
  const startMs = startedAt ?? evs.find((e: Ev): boolean => typeof e.time === "number")?.time ?? 0;
  const endMs = endedAt ?? evs.at(-1)?.time ?? startMs;
  const reasoning = reasonings.join("\n\n");
  const usage: S.LogUsage | undefined = llmCalls > 0 ? { ...usageAcc, llmCalls } : undefined;
  return {
    v: S.LOG_VERSION,
    type: S.LOG_RECORD_TYPE.turn,
    id: `${sid}:t${turn}`,
    sessionId: sid,
    turn,
    startedAt: new Date(startMs).toISOString(),
    endedAt: new Date(endMs).toISOString(),
    durationMs: Math.max(0, endMs - startMs),
    ...(model && { model }),
    input: parseUserInput(userMsgs, attachments, toolSkills),
    output: {
      text: assistants.join("\n\n"),
      ...(reasoning && { reasoning }),
      ...(endMeta.stopReason && { stopReason: endMeta.stopReason }),
      ...(endMeta.error && { error: endMeta.error }),
    },
    tools,
    ...(usage && { usage }),
    rawRef: { format: RAW_FORMAT, range: [Number.isFinite(first) ? first : 0, Math.max(last, 0)] },
  };
};

const buildSessionRecord = (
  sid: string,
  cwd: string,
  planDir: string,
  boundAt: string,
  m?: Meta,
): S.LogSessionRecord => {
  const parent: S.LogSessionParent | undefined = m?.parentSession
    ? {
        sessionId: m.parentSession,
        ...(m.depth && m.depth > 0 && { depth: m.depth }),
        ...(m.agentName && { agentName: m.agentName }),
      }
    : undefined;
  const ts = toIso(m?.createdAt) || (parent ? "" : boundAt) || new Date().toISOString();
  return {
    v: S.LOG_VERSION,
    type: S.LOG_RECORD_TYPE.session,
    id: `sess:${sid}`,
    sessionId: sid,
    ts,
    agent: { harness: "dsh", ...(m?.preset && { preset: m.preset }) },
    workspace: { cwd, planPath: relativePath(cwd, planDir) },
    ...(parent && { parent }),
  };
};

const buildCompactionEvent = (sid: string, ev: Ev, afterTurn?: number): S.LogEventRecord => {
  const d = rec(ev.data);
  const turn = typeof d["turn"] === "number" ? d["turn"] : afterTurn;
  const summary = (typeof d["summary"] === "string" ? d["summary"] : textOf(d["summary"])).trim();
  const error = ev.type === "compaction/end" ? str(d["error"]).trim() : "";
  const seq = typeof ev.seq === "number" ? ev.seq : undefined;
  return {
    v: S.LOG_VERSION,
    type: S.LOG_RECORD_TYPE.event,
    id: `${sid}:evt:compaction:${str(d["compactionId"]) || (ev.seq ?? ev.time ?? 0)}`,
    sessionId: sid,
    ts: new Date(ev.time ?? Date.now()).toISOString(),
    ...(turn !== undefined && { afterTurn: turn }),
    kind: S.LOG_EVENT_KIND.compaction,
    ...(summary && { summary }),
    ...(error && { details: { error } }),
    ...(seq !== undefined && { rawRef: { format: RAW_FORMAT, range: [seq, seq] } }),
  };
};

const groupByTurn = (events: readonly Ev[]): Map<number, Ev[]> => {
  const turns = new Map<number, Ev[]>();
  let cur: number | undefined;
  const sorted = events
    .filter((e: Ev): boolean => Boolean(e.type && BUFFERED.has(e.type)))
    .sort((a: Ev, b: Ev): number => (a.seq ?? 0) - (b.seq ?? 0));
  for (const e of sorted) {
    const raw = rec(e.data)["turn"];
    const own = typeof raw === "number" ? raw : undefined;
    if (e.type === "turn/start" && own !== undefined) cur = own;
    const t = own ?? cur;
    if (t !== undefined) {
      let list = turns.get(t);
      if (!list) turns.set(t, (list = []));
      list.push(e);
    }
    if (e.type === "turn/end") cur = undefined;
  }
  return turns;
};

const checkLogFile = (file: string): void => {
  const s = lstatSync(file, { throwIfNoEntry: false });
  if (s && (!s.isFile() || s.nlink > 1)) throw new Error(`拒绝读写链接或非普通日志文件：${file}`);
};

const scanLog = async (file: string): Promise<[Set<string>, Set<string>]> => {
  checkLogFile(file);
  const [seen, headers] = [new Set<string>(), new Set<string>()];
  const stream = createReadStream(file, { encoding: "utf8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      const p = line.trim() ? parseJsonRec(line) : undefined;
      if (!p || p["v"] !== S.LOG_VERSION || typeof p["sessionId"] !== "string") continue;
      if (typeof p["id"] === "string") seen.add(p["id"]);
      if (p["type"] === S.LOG_RECORD_TYPE.session) headers.add(p["sessionId"]);
      else if (p["type"] === S.LOG_RECORD_TYPE.turn && typeof p["turn"] === "number")
        seen.add(`${p["sessionId"]}#${p["turn"]}`);
    }
    return [seen, headers];
  } catch (err: unknown) {
    if (isRecord(err) && err["code"] === "ENOENT") return [seen, headers];
    throw err;
  } finally {
    rl.close();
    stream.destroy();
  }
};

const withFileLock = <T>(
  locks: Map<string, Promise<void>>,
  file: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const run = (locks.get(file) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(noop, noop);
  locks.set(file, tail);
  void tail.finally((): void => {
    if (locks.get(file) === tail) locks.delete(file);
  });
  return run;
};

const updateMeta = (ctx: LogCtx, sid: string, h: Rec, e?: Ev): Meta => {
  const p = ctx.metaMap.get(sid);
  const selected = e?.type === "agent-preset/selected" && str(rec(e.data)["agentPreset"]);
  const label = e?.type === "subagent/descriptor" && str(rec(e.data)["label"]);
  const parentSession = h["origin"] === "subagent" ? str(h["parentSession"]) : p?.parentSession;
  const depth = typeof h["delegationDepth"] === "number" ? h["delegationDepth"] : p?.depth;
  const preset = selected || (p?.preset ?? ctx.opts.getPreset?.(sid) ?? str(h["agentPreset"]));
  const isSubagent = h["origin"] === "subagent" || p?.isSubagent;
  const c = h["createdAt"];
  const createdAt = typeof c === "number" || typeof c === "string" ? c : p?.createdAt;
  const agentName = label || p?.agentName;
  const next: Meta = { parentSession, depth, agentName, preset, isSubagent, createdAt };
  setBounded(ctx.metaMap, sid, next, MAX_META);
  return next;
};

const resolveBinding = async (sid: string, ctx: LogCtx): Promise<PlanBinding | undefined> => {
  const bindings = await readBindings(ctx.opts.bindingsFile);
  const visited = new Set<string>();
  for (let cur: string | undefined = sid; cur && !visited.has(cur);) {
    visited.add(cur);
    const binding = bindings[cur];
    if (binding) {
      boundPlanId(binding);
      return binding;
    }
    const h: Rec | undefined = ctx.opts.getSessionHeader?.(cur);
    cur =
      ctx.metaMap.get(cur)?.parentSession ||
      (h?.["origin"] === "subagent" ? str(h["parentSession"]) : undefined);
  }
  return undefined;
};

const appendRecords = async (
  st: State,
  b: PlanBinding,
  build: () => BuiltRecords,
  ctx: LogCtx,
): Promise<boolean> => {
  const cwd = b.cwd;
  const planDir = resolvePlanDirectory(b);
  const logFile = join(planDir, "log.jsonl");
  const logKey = `${b.planId}:${logFile}`;
  if (st.logKey !== logKey) {
    const [seen, headers] = await scanLog(logFile);
    Object.assign(st, { logKey, seen, hdr: headers.has(st.sid) });
  }
  const { lines, keys } = build();
  if (!lines.length) return true;
  if (!st.hdr) {
    const hostHdr = ctx.opts.getSessionHeader?.(st.sid);
    const meta = hostHdr ? updateMeta(ctx, st.sid, hostHdr) : ctx.metaMap.get(st.sid);
    lines.unshift(JSON.stringify(buildSessionRecord(st.sid, cwd, planDir, b.boundAt, meta)));
  }
  const write = (): Promise<void> => {
    // 扫描日志与等待同文件写锁期间，旧目录可能已被另一份 Plan 复用。
    if (readPlanId(join(planDir, "spec.md")) !== b.planId?.toLowerCase())
      throw new Error(`Plan UUID 已变化，跳过日志写入：${planDir}`);
    checkLogFile(logFile);
    return appendFile(logFile, `${lines.join("\n")}\n`, "utf8");
  };
  await withFileLock(ctx.fileLocks, logFile, write);
  st.hdr = true;
  for (const k of keys) st.seen.add(k);
  return true;
};

const flushTurn = async (
  st: State,
  turn: number,
  buf: readonly Ev[],
  ctx: LogCtx,
): Promise<void> => {
  const binding = await resolveBinding(st.sid, ctx);
  if (!binding) return;
  const cands = new Map<number, readonly Ev[]>([[turn, buf]]);
  const p = !st.backfilled ? ctx.opts.getPersistence?.() : undefined;
  if (p) {
    const h = await p.open(st.sid, "read");
    const evs = await h
      .read(h.inheritedEventCount ?? 0)
      .then((r: { readonly events: readonly Ev[] }): readonly Ev[] => r.events)
      .finally((): Promise<void> => Promise.resolve(h.close()).catch(noop));
    const boundMs = Date.parse(binding.boundAt);
    for (const [bt, be] of groupByTurn(evs)) {
      const end = be.find((e: Ev): boolean => e.type === "turn/end");
      if (!end || (bt === turn && be.length <= buf.length)) continue;
      if (!Number.isFinite(boundMs) || typeof end.time !== "number" || end.time >= boundMs)
        cands.set(bt, be);
    }
  }
  const build = (): BuiltRecords => {
    const [lines, keys]: [string[], string[]] = [[], []];
    const entries = [...cands.entries()].sort((a: CandEntry, b: CandEntry): number => a[0] - b[0]);
    for (const [t, events] of entries) {
      const [turnId, turnKey] = [`${st.sid}:t${t}`, `${st.sid}#${t}`];
      if (st.seen.has(turnId) || st.seen.has(turnKey)) continue;
      const r = buildTurnRecord(st.sid, t, events);
      if (!r) continue;
      lines.push(JSON.stringify(r));
      keys.push(turnId, turnKey);
    }
    return { lines, keys };
  };
  if (await appendRecords(st, binding, build, ctx)) st.backfilled = true;
};

const flushCompaction = async (st: State, e: Ev, ctx: LogCtx, after?: number): Promise<void> => {
  const binding = await resolveBinding(st.sid, ctx);
  if (!binding) return;
  const r = buildCompactionEvent(st.sid, e, after);
  const build = (): BuiltRecords =>
    st.seen.has(r.id) ? { lines: [], keys: [] } : { lines: [JSON.stringify(r)], keys: [r.id] };
  await appendRecords(st, binding, build, ctx);
};

// 订阅 session/event：缓冲轮次事件并记录子代理谱系与 compaction，按 v2 schema 落盘。
export const attachPlanLog = (options: Opts): (() => Promise<void>) => {
  const sessions = new Map<string, State>();
  const ctx: LogCtx = { opts: options, metaMap: new Map(), fileLocks: new Map() };
  const ensureState = (sid: string): State => {
    const st = sessions.get(sid) ?? makeState(sid);
    if (!sessions.has(sid) || sessions.size >= MAX_SESSIONS)
      setBounded(sessions, sid, st, MAX_SESSIONS);
    return st;
  };
  const enqueue = (st: State, label: string, fn: () => Promise<void>): void => {
    st.chain = st.chain
      .then(fn)
      .catch((err: unknown): void =>
        safeWarn(options.logger, `${label} failed for ${st.sid}: ${describeError(err)}`),
      );
  };
  const unsub = options.subscribe((rawSession: unknown, rawEvent: unknown): void => {
    if (!isRecord(rawSession) || !isRecord(rawEvent)) return;
    const [sid, e] = [str(rawSession["id"]), rawEvent as Ev];
    if (!sid || !e.type) return;
    const h = rec(rawSession["header"]);
    const meta = updateMeta(ctx, sid, h, e);
    if (!meta.isSubagent && meta.preset && meta.preset !== NANO_FLOW_PRESET_ID) return;
    if (COMPACTION_EVENTS.has(e.type)) {
      const st = ensureState(sid);
      const after = st.turn ?? st.lastTurn;
      return enqueue(st, "flush event", (): Promise<void> => flushCompaction(st, e, ctx, after));
    }
    if (!BUFFERED.has(e.type)) return;
    const st = ensureState(sid);
    const own = rec(e.data)["turn"];
    if (e.type === "turn/start") {
      if (st.buf.length > 0) st.buf = [];
      st.turn = typeof own === "number" ? own : undefined;
    }
    st.buf.push(e);
    if (e.type !== "turn/end") return;
    const [turn, turnEvents] = [typeof own === "number" ? own : (st.turn ?? 0), st.buf];
    [st.buf, st.turn, st.lastTurn] = [[], undefined, turn];
    enqueue(st, "flush", (): Promise<void> => flushTurn(st, turn, turnEvents, ctx));
  });
  return async (): Promise<void> => {
    unsub();
    for (const st of sessions.values()) await st.chain.catch(noop);
    for (const lock of ctx.fileLocks.values()) await lock.catch(noop);
    for (const m of [sessions, ctx.metaMap, ctx.fileLocks]) m.clear();
  };
};
