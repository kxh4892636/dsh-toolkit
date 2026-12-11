// 跨 harness（DSH / Pi / Claude Code / Codex / Cursor）通用的 Nano Flow Plan 轨迹日志 v2 契约。
export const LOG_VERSION = 2 as const;

export const LOG_RECORD_TYPE = {
  session: "session",
  turn: "turn",
  event: "event",
} as const;
export type LogRecordType = (typeof LOG_RECORD_TYPE)[keyof typeof LOG_RECORD_TYPE];

export const LOG_INPUT_SOURCE = {
  human: "human",
  subagent: "subagent",
  schedule: "schedule",
  hook: "hook",
  system: "system",
} as const;
export type LogInputSource = (typeof LOG_INPUT_SOURCE)[keyof typeof LOG_INPUT_SOURCE];

export const LOG_STOP_REASON = {
  endTurn: "end_turn",
  toolUse: "tool_use",
  maxTokens: "max_tokens",
  aborted: "aborted",
  error: "error",
} as const;
export type LogStopReason = (typeof LOG_STOP_REASON)[keyof typeof LOG_STOP_REASON];

export const LOG_EVENT_KIND = {
  compaction: "compaction",
  branch: "branch",
  rollback: "rollback",
  modelChange: "model_change",
  sessionEnd: "session_end",
  error: "error",
} as const;
export type LogEventKind = (typeof LOG_EVENT_KIND)[keyof typeof LOG_EVENT_KIND];

export interface LogRawRef {
  readonly format?: string;
  readonly path?: string;
  readonly nativeId?: string;
  readonly range?: readonly [number, number];
}

interface LogRecordBase {
  readonly v: typeof LOG_VERSION;
  readonly id: string;
  readonly sessionId: string;
  readonly rawRef?: LogRawRef;
  readonly ext?: Record<string, unknown>;
}

export interface LogSessionParent {
  readonly sessionId: string;
  readonly toolCallId?: string;
  readonly agentName?: string;
  readonly depth?: number;
}

export interface LogSessionRecord extends LogRecordBase {
  readonly type: typeof LOG_RECORD_TYPE.session;
  readonly ts: string;
  readonly agent: {
    readonly harness: string;
    readonly version?: string;
    readonly preset?: string;
  };
  readonly workspace?: {
    readonly cwd?: string;
    readonly planPath?: string;
    readonly gitBranch?: string;
  };
  readonly parent?: LogSessionParent;
}

export interface LogAttachment {
  readonly kind: "image" | "file" | "audio" | "other";
  readonly name?: string;
  readonly mime?: string;
  readonly ref?: string;
}

export interface LogToolItem {
  readonly callId?: string;
  readonly name: string;
  readonly args: string;
  readonly ok: boolean;
  readonly result: string;
  readonly durationMs?: number;
  readonly subCalls?: readonly string[];
}

export interface LogUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly totalTokens?: number;
  readonly costUsd?: number;
  readonly llmCalls?: number;
}

export interface LogTurnRecord extends LogRecordBase {
  readonly type: typeof LOG_RECORD_TYPE.turn;
  readonly turn: number;
  readonly parentId?: string;
  readonly startedAt: string;
  readonly endedAt?: string;
  readonly durationMs?: number;
  readonly model?: {
    readonly provider?: string;
    readonly id?: string;
    readonly reasoningEffort?: string;
  };
  readonly input: {
    readonly source: LogInputSource;
    readonly text: string;
    readonly skills?: readonly string[];
    readonly attachments?: readonly LogAttachment[];
    readonly subagent?: {
      readonly name?: string;
      readonly sessionId?: string;
    };
  };
  readonly output: {
    readonly text: string;
    readonly reasoning?: string;
    readonly stopReason?: LogStopReason;
    readonly error?: string;
  };
  readonly tools: readonly LogToolItem[];
  readonly usage?: LogUsage;
}

export interface LogEventRecord extends LogRecordBase {
  readonly type: typeof LOG_RECORD_TYPE.event;
  readonly ts: string;
  readonly afterTurn?: number;
  readonly kind: LogEventKind;
  readonly summary?: string;
  readonly details?: Record<string, unknown>;
}

export type LogRecord = LogSessionRecord | LogTurnRecord | LogEventRecord;
