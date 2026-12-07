import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { NANO_FLOW_PRESET_ID } from "../../contract.js";
import { asRecord } from "../../shared/record.js";

/** Plan 轨迹文件名：与 spec.md 同级。 */
const PLAN_LOG_FILE = "log.jsonl";

/** 工具参数截断上限（字节）。 */
const ARG_LIMIT = 4096;

/** 工具结果截断上限（字节）。 */
const RESULT_LIMIT = 4096;

/** 单轮 assistant 文本上限（字节）。 */
const ASSISTANT_LIMIT = 8192;

/** 单轮 user 文本上限（字节）；防止超长输入或粘贴撑爆轨迹日志。 */
export const USER_LIMIT = 8192;

/** 会话里的一条工具调用摘要。 */
interface CompactTool {
  readonly name: string;
  readonly args: string;
  readonly ok: boolean;
  readonly result: string;
  readonly truncated: { readonly args: boolean; readonly result: boolean };
  readonly resultBytes: number;
}

/** 一轮对话的摘要记录（log.jsonl 的一行）。 */
export interface CompactTurn {
  readonly type: "turn";
  readonly v: 1;
  readonly sessionId: string;
  readonly turn: number;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly user: string;
  readonly assistant: string;
  readonly tools: readonly CompactTool[];
  readonly usage: Record<string, number>;
  readonly seq: readonly [number, number];
}

/** log.jsonl 的会话段头。 */
export interface SessionHeader {
  readonly type: "session";
  readonly v: 1;
  readonly sessionId: string;
  readonly cwd: string;
  readonly planPath: string;
  readonly boundAt: string;
}

/** 截断文本；`bytes` 是原文 UTF-8 字节数。 */
export const truncateText = (
  text: string,
  limit: number,
): { readonly text: string; readonly truncated: boolean; readonly bytes: number } => {
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= limit) return { text, truncated: false, bytes };
  const buffer = Buffer.from(text, "utf8").subarray(0, limit);
  return { text: buffer.toString("utf8").replace(/\uFFFD$/u, ""), truncated: true, bytes };
};

/** 只声明构建记录用到的事件字段（宿主事件按需取用）。 */
export interface SessionEventLike {
  readonly type?: string;
  readonly seq?: number;
  readonly time?: number;
  readonly data?: unknown;
}

interface ContentBlock {
  readonly type?: string;
  readonly text?: string;
  readonly name?: string;
}

interface ToolCallEntry {
  readonly name: string;
  readonly arguments: string;
}

interface ToolResultEntry {
  readonly text: string;
  readonly isError: boolean;
}

interface TurnDraft {
  readonly users: string[];
  readonly assistants: string[];
  readonly calls: Map<string, ToolCallEntry>;
  readonly results: Map<string, ToolResultEntry>;
  usage: Record<string, number>;
  first: number;
  last: number;
  startedAt: number | undefined;
  endedAt: number | undefined;
}

const blocksOf = (content: unknown): readonly ContentBlock[] =>
  Array.isArray(content) ? (content as readonly ContentBlock[]) : [];

/** 取内容块里的全部文本（按块顺序、换行连接）。 */
const textOf = (content: unknown): string =>
  blocksOf(content)
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");

/** 归集一轮里的用户文本、助手文本、工具调用/结果、用量与 seq/时间边界。 */
const collectTurnDraft = (events: readonly SessionEventLike[]): TurnDraft => {
  const draft: TurnDraft = {
    users: [],
    assistants: [],
    calls: new Map(),
    results: new Map(),
    usage: {},
    first: Number.POSITIVE_INFINITY,
    last: -1,
    startedAt: undefined,
    endedAt: undefined,
  };
  for (const event of events) {
    if (typeof event.seq === "number") {
      draft.first = Math.min(draft.first, event.seq);
      draft.last = Math.max(draft.last, event.seq);
    }
    if (event.type === "turn/start") draft.startedAt = event.time;
    if (event.type === "turn/end") draft.endedAt = event.time;
    const data = asRecord(event.data);
    if (event.type === "user/message") {
      const text = textOf(data["content"]);
      if (text !== "") draft.users.push(text);
      continue;
    }
    if (event.type === "assistant/message") {
      const message = asRecord(data["message"]);
      const text = textOf(message["content"]);
      if (text !== "") draft.assistants.push(text);
      const rawUsage = data["usage"];
      if (typeof rawUsage === "object" && rawUsage !== null) {
        draft.usage = Object.fromEntries(
          Object.entries(rawUsage as Record<string, unknown>).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number",
          ),
        );
      }
      continue;
    }
    if (event.type === "tool/call") {
      const callId = typeof data["callId"] === "string" ? data["callId"] : undefined;
      if (callId !== undefined) {
        draft.calls.set(callId, {
          name: typeof data["name"] === "string" ? data["name"] : "unknown",
          arguments: typeof data["arguments"] === "string" ? data["arguments"] : "",
        });
      }
      continue;
    }
    if (event.type === "tool/result") {
      const message = asRecord(data["message"]);
      const source = asRecord(message["source"]);
      const callId =
        typeof source["callId"] === "string"
          ? source["callId"]
          : typeof message["toolCallId"] === "string"
            ? message["toolCallId"]
            : undefined;
      if (callId !== undefined) {
        draft.results.set(callId, {
          text: textOf(message["content"]),
          isError: message["isError"] === true,
        });
      }
    }
  }
  return draft;
};

/** 把归集好的工具调用与结果配对并截断为 `CompactTool[]`。 */
const buildCompactTools = (
  calls: ReadonlyMap<string, ToolCallEntry>,
  results: ReadonlyMap<string, ToolResultEntry>,
): readonly CompactTool[] => {
  const tools: CompactTool[] = [];
  for (const [callId, call] of calls) {
    const result = results.get(callId);
    const args = truncateText(call.arguments, ARG_LIMIT);
    const output = truncateText(result?.text ?? "", RESULT_LIMIT);
    tools.push({
      name: call.name,
      args: args.text,
      ok: result === undefined ? false : !result.isError,
      result: output.text,
      truncated: { args: args.truncated, result: output.truncated },
      resultBytes: output.bytes,
    });
  }
  return tools;
};

/**
 * 把一轮里的事件压成一条 compact 记录。
 * @param options - 会话 id、轮次号与该轮事件。
 * @returns 记录；没有可识别内容时返回 `null`。
 */
export const buildTurnRecord = (options: {
  readonly sessionId: string;
  readonly turn: number;
  readonly events: readonly SessionEventLike[];
}): CompactTurn | null => {
  const { sessionId, turn, events } = options;
  const draft = collectTurnDraft(events);
  if (draft.users.length === 0 && draft.assistants.length === 0 && draft.calls.size === 0) {
    return null;
  }
  const assistant = truncateText(draft.assistants.join("\n\n"), ASSISTANT_LIMIT);
  const user = truncateText(draft.users.join("\n\n"), USER_LIMIT);
  const startMs = draft.startedAt ?? (Number.isFinite(draft.first) ? events[0]?.time : undefined);
  const endMs = draft.endedAt ?? events[events.length - 1]?.time;
  return {
    type: "turn",
    v: 1,
    sessionId,
    turn,
    startedAt: new Date(startMs ?? 0).toISOString(),
    endedAt: new Date(endMs ?? startMs ?? 0).toISOString(),
    user: user.text,
    assistant: assistant.text,
    tools: buildCompactTools(draft.calls, draft.results),
    usage: draft.usage,
    seq: [Number.isFinite(draft.first) ? draft.first : 0, Math.max(draft.last, 0)],
  };
};

/**
 * 把事件按轮分组。
 *
 * 事件大多带 `data.turn`，但 `user/message` 不带；这类事件按 seq 落在哪个
 * `turn/start` → `turn/end` 窗口内归属。
 * @param events - 一段已提交事件。
 * @param startTurn - 该段事件之前仍在进行的轮号（分段读取时用于归属无 `turn` 的事件）。
 * @returns turn → 事件列表。
 */
export const groupByTurn = (
  events: readonly SessionEventLike[],
  startTurn?: number,
): Map<number, SessionEventLike[]> => {
  const ordered = [...events].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0));
  const turns = new Map<number, SessionEventLike[]>();
  let current: number | undefined = startTurn;
  for (const event of ordered) {
    const explicit = asRecord(event.data)["turn"];
    const own = typeof explicit === "number" ? explicit : undefined;
    if (event.type === "turn/start" && own !== undefined) current = own;
    const turn = own ?? current;
    if (turn !== undefined) {
      const list = turns.get(turn);
      if (list === undefined) turns.set(turn, [event]);
      else list.push(event);
    }
    if (event.type === "turn/end" && own !== undefined) current = undefined;
  }
  return turns;
};

/** 判断一段事件里是否出现过 nano-flow 预设选择。 */
export const isNanoFlowPreset = (events: readonly SessionEventLike[]): boolean => {
  for (const event of events) {
    if (event.type !== "agent-preset/selected") continue;
    if (asRecord(event.data)["agentPreset"] === NANO_FLOW_PRESET_ID) return true;
  }
  return false;
};

/** 追加写入一行 JSON。 */
export const appendJsonLine = async (file: string, value: unknown): Promise<void> => {
  await mkdir(dirname(file), { recursive: true });
  await appendFile(file, `${JSON.stringify(value)}\n`, "utf8");
};

/** 定位 Plan 目录下的 log.jsonl。 */
export const planLogPath = (planDirectory: string): string => join(planDirectory, PLAN_LOG_FILE);
