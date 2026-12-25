import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, resolve } from "node:path";

import {
  PANEL_STATUSES,
  type NotesSnapshot,
  type PanelNote,
  type PanelNoteStatus,
} from "../contract.js";
import { isRecord } from "../shared/guards.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_DETAIL_CHARS = 500;
const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

export type NnfRunOptions = {
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
};
export type NnfProcessRunner = (
  args: readonly string[],
  options: NnfRunOptions,
) => Promise<unknown>;

export class NnfCliError extends Error {
  override name = "NnfCliError";
  readonly exitCode: number | null;
  readonly hint: string | undefined;
  readonly action: string | undefined;
  readonly payload: unknown;
  constructor(
    message: string,
    init: {
      readonly exitCode?: number | null;
      readonly hint?: string;
      readonly action?: string;
      readonly payload?: unknown;
    } = {},
  ) {
    super(message);
    this.exitCode = init.exitCode ?? null;
    this.hint = init.hint;
    this.action = init.action;
    this.payload = init.payload;
  }
}

const snippet = (text: string): string => {
  const trimmed = text.trim();
  return trimmed.length > MAX_DETAIL_CHARS ? `${trimmed.slice(0, MAX_DETAIL_CHARS)}…` : trimmed;
};

const parseJson = (
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } => {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
};

export const resolveNnfEntry = (explicit?: string): string => {
  for (const candidate of [explicit?.trim(), process.env["NNF_PATH"]?.trim()]) {
    if (!candidate) continue;
    const path = resolve(candidate);
    if (!existsSync(path))
      throw new NnfCliError(`找不到 nnf 入口: ${path}（来自 nnfPath 或 NNF_PATH）`);
    return path;
  }
  try {
    const pkg = createRequire(import.meta.url).resolve("@kxh4892636/nano-flow/package.json");
    const entry = join(dirname(pkg), "dist", "main.mjs");
    if (existsSync(entry)) return entry;
  } catch {
    // 未安装 nano-flow 时走下方统一错误。
  }
  throw new NnfCliError(
    "未找到 nnf CLI：请安装 @kxh4892636/nano-flow，或设置 nnfPath / 环境变量 NNF_PATH 指向 dist/main.mjs",
  );
};

const parseErrorPayload = (text: string): Record<string, unknown> | undefined => {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const whole = parseJson(trimmed);
  if (whole.ok && isRecord(whole.value)) return whole.value;
  const last = trimmed
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== "")
    .at(-1);
  if (last === undefined) return undefined;
  const parsed = parseJson(last);
  return parsed.ok && isRecord(parsed.value) ? parsed.value : undefined;
};

const errorFromStderr = (
  stderr: string,
  code: number | null,
  signal: NodeJS.Signals | null,
  args: readonly string[],
): NnfCliError => {
  const payload = parseErrorPayload(stderr);
  if (payload !== undefined && typeof payload["error"] === "string") {
    const hint =
      typeof payload["hint"] === "string" && payload["hint"].trim() !== ""
        ? payload["hint"]
        : undefined;
    const action = typeof payload["action"] === "string" ? payload["action"] : undefined;
    const message = hint === undefined ? payload["error"] : `${payload["error"]}（${hint}）`;
    return new NnfCliError(message, {
      exitCode: code,
      ...(hint !== undefined && { hint }),
      ...(action !== undefined && { action }),
      payload,
    });
  }
  const base =
    code === null ? `nnf 被信号 ${signal ?? "unknown"} 终止` : `nnf 失败（退出码 ${code}）`;
  const detail = snippet(stderr);
  return new NnfCliError(detail === "" ? `${base}：nnf ${args.join(" ")}` : `${base}：${detail}`, {
    exitCode: code,
  });
};

export const runNnfProcess = (
  entry: string,
  args: readonly string[],
  options: NnfRunOptions = {},
): Promise<unknown> =>
  new Promise((resolvePromise, rejectPromise) => {
    if (options.signal?.aborted) {
      rejectPromise(new NnfCliError("nnf 调用已取消", { exitCode: null }));
      return;
    }
    const useNode = JS_EXTENSIONS.has(extname(entry).toLowerCase());
    const argv = [...args, "--compact"];
    const command = useNode ? process.execPath : entry;
    const spawnArgs = useNode ? [entry, ...argv] : argv;
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, spawnArgs, {
        ...(options.cwd !== undefined && { cwd: options.cwd }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      rejectPromise(
        new NnfCliError(`无法启动 nnf: ${error instanceof Error ? error.message : String(error)}`, {
          exitCode: null,
        }),
      );
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      settle();
    };
    const fail = (error: Error): void => finish(() => rejectPromise(error));
    const onAbort = (): void => {
      child.kill("SIGKILL");
      fail(new NnfCliError("nnf 调用已取消", { exitCode: null }));
    };
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(
        new NnfCliError(`nnf 子进程超时（${timeoutMs}ms）：nnf ${args.join(" ")}`, {
          exitCode: null,
        }),
      );
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer | string) => stdout.push(Buffer.from(chunk)));
    child.stderr?.on("data", (chunk: Buffer | string) => stderr.push(Buffer.from(chunk)));
    child.on("error", (error) =>
      fail(new NnfCliError(`无法启动 nnf: ${error.message}`, { exitCode: null })),
    );
    child.on("close", (code, signal) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      if (code === 0) {
        const text = out.trim();
        const parsed = text === "" ? { ok: false as const } : parseJson(text);
        if (parsed.ok) {
          finish(() => resolvePromise(parsed.value));
          return;
        }
        fail(
          new NnfCliError(
            text === "" ? "nnf 未输出 JSON" : `nnf 输出不是有效 JSON：${snippet(text)}`,
            { exitCode: 0, payload: out },
          ),
        );
        return;
      }
      fail(errorFromStderr(err, code, signal, args));
    });
  });

export type PlanSummary = {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly lifecycle: string;
};
export type BindResult = {
  readonly bound: true;
  readonly changed: boolean;
  readonly action: string;
  readonly plan: PlanSummary;
  readonly session: { readonly agent: string; readonly sessionId: string };
  readonly log: { readonly path: string; readonly created: boolean };
  readonly warnings: readonly string[];
  readonly [key: string]: unknown;
};
export type BoundPlanResult = {
  readonly bound: boolean;
  readonly workspace?: string;
  readonly plan: PlanSummary | null;
  readonly [key: string]: unknown;
};
type CommonInput = {
  readonly workspace?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
  readonly agent?: string;
};
export type BindPlanInput = CommonInput & {
  readonly plan: string;
  readonly sessionId: string;
  readonly logPath: string;
};
export type BoundPlanInput = CommonInput & { readonly sessionId: string };
export type PlanStatusInput = {
  readonly planId: string;
  readonly workspace?: string;
  readonly cwd?: string;
  readonly signal?: AbortSignal;
};
export type PlanNotesResult =
  | { readonly bound: false }
  | {
      readonly bound: true;
      readonly snapshot: NotesSnapshot;
      readonly etag?: string;
      readonly needsBind?: boolean;
      readonly warnings?: readonly string[];
    };

export interface NnfBridge {
  run(args: readonly string[], options?: NnfRunOptions): Promise<unknown>;
  bindPlan(input: BindPlanInput): Promise<BindResult>;
  boundPlan(input: BoundPlanInput): Promise<BoundPlanResult>;
  planStatus(input: PlanStatusInput): Promise<unknown>;
  readPlanNotes(input: BoundPlanInput): Promise<PlanNotesResult>;
}

const requireText = (label: string, value: string): string => {
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`缺少必填参数 ${label}`);
  return trimmed;
};

// 宿主传入真实 cwd 交给 nnf 向上解析工作区根；不传 --workspace，避免嵌套子仓被误锁。
const resolvedWorkspace = (workspace?: string): string | undefined => {
  const trimmed = workspace?.trim();
  return trimmed ? resolve(trimmed) : undefined;
};

const runOptions = (
  input: { readonly cwd?: string; readonly signal?: AbortSignal },
  workspace?: string,
): NnfRunOptions => {
  const cwd = input.cwd ?? workspace;
  return {
    ...(cwd !== undefined && { cwd }),
    ...(input.signal !== undefined && { signal: input.signal }),
  };
};

const toSnapshot = (
  status: unknown,
  fallback: PlanSummary,
): { snapshot: NotesSnapshot; etag: string } => {
  if (!isRecord(status)) {
    throw new NnfCliError("nnf plan status 输出格式不符：不是对象", {
      exitCode: 0,
      payload: status,
    });
  }
  const rawNotes = status["notes"];
  if (!Array.isArray(rawNotes)) {
    throw new NnfCliError("nnf plan status 输出缺少 notes 数组", { exitCode: 0, payload: status });
  }
  const notes: PanelNote[] = rawNotes.map((raw: unknown, index: number): PanelNote => {
    if (!isRecord(raw)) {
      throw new NnfCliError(`nnf plan status notes[${index}] 不是对象`, {
        exitCode: 0,
        payload: raw,
      });
    }
    const name = raw["name"];
    const noteStatus = raw["status"];
    if (typeof name !== "string" || name.trim() === "") {
      throw new NnfCliError(`nnf plan status notes[${index}] 缺少 name`, {
        exitCode: 0,
        payload: raw,
      });
    }
    if (
      typeof noteStatus !== "string" ||
      !(PANEL_STATUSES as readonly string[]).includes(noteStatus)
    ) {
      throw new NnfCliError(`nnf plan status notes[${index}] status 无效: ${String(noteStatus)}`, {
        exitCode: 0,
        payload: raw,
      });
    }
    const description = typeof raw["description"] === "string" ? raw["description"] : "";
    const reason =
      typeof raw["reason"] === "string" && raw["reason"].trim() !== "" ? raw["reason"] : undefined;
    const nextStep =
      typeof raw["nextStep"] === "string" && raw["nextStep"].trim() !== ""
        ? raw["nextStep"]
        : undefined;
    return {
      name,
      status: noteStatus as PanelNoteStatus,
      description,
      ...(reason !== undefined && { reason }),
      ...(nextStep !== undefined && { nextStep }),
    };
  });
  const planName =
    typeof status["planName"] === "string" && status["planName"].trim() !== ""
      ? status["planName"]
      : fallback.name;
  const planPath = typeof status["planPath"] === "string" ? status["planPath"] : fallback.path;
  const planTitle =
    typeof status["planTitle"] === "string" && status["planTitle"].trim() !== ""
      ? status["planTitle"]
      : undefined;
  const etag = typeof status["etag"] === "string" ? status["etag"] : "";
  return {
    snapshot: {
      planName,
      ...(planTitle !== undefined && { planTitle }),
      planPath,
      notes,
    },
    etag,
  };
};

export const formatNnfResult = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (isRecord(value) && typeof value["message"] === "string" && value["message"].trim() !== "") {
    const hint =
      typeof value["hint"] === "string" && value["hint"].trim() !== "" ? `\n${value["hint"]}` : "";
    return `${value["message"]}${hint}`;
  }
  return JSON.stringify(value, null, 2);
};

type BridgeOptions = {
  readonly nnfPath?: string;
  readonly timeoutMs?: number;
  readonly run?: NnfProcessRunner;
};
type Exec = (args: readonly string[], opts?: NnfRunOptions) => Promise<unknown>;

const createExec = (options: BridgeOptions): Exec => {
  let entry: string | undefined;
  const entryOf = (): string => (entry ??= resolveNnfEntry(options.nnfPath));
  const run: NnfProcessRunner =
    options.run ?? ((args, opts) => runNnfProcess(entryOf(), args, opts));
  return async (args, opts = {}) => {
    const timeoutMs = opts.timeoutMs ?? options.timeoutMs;
    return run(args, {
      ...(opts.cwd !== undefined && { cwd: opts.cwd }),
      ...(opts.signal !== undefined && { signal: opts.signal }),
      ...(timeoutMs !== undefined && { timeoutMs }),
    });
  };
};

const createBindPlan =
  (exec: Exec) =>
  async (input: BindPlanInput): Promise<BindResult> => {
    const plan = requireText("plan", input.plan);
    const sessionId = requireText("sessionId", input.sessionId);
    const logPath = requireText("logPath", input.logPath);
    const agent = requireText("agent", input.agent ?? "dsh");
    const workspace = resolvedWorkspace(input.workspace);
    const result = await exec(
      [
        "plan",
        "bind",
        "--plan",
        plan,
        "--agent",
        agent,
        "--session",
        sessionId,
        "--log-path",
        logPath,
      ],
      runOptions(input, workspace),
    );
    const parsedPlan = isRecord(result) ? result["plan"] : undefined;
    if (
      !isRecord(result) ||
      result["bound"] !== true ||
      !isRecord(parsedPlan) ||
      typeof parsedPlan["id"] !== "string" ||
      typeof parsedPlan["name"] !== "string"
    ) {
      throw new NnfCliError(`nnf plan bind 输出格式不符：${snippet(JSON.stringify(result))}`, {
        exitCode: 0,
        payload: result,
      });
    }
    return result as BindResult;
  };

const createBoundPlan =
  (exec: Exec) =>
  async (input: BoundPlanInput): Promise<BoundPlanResult> => {
    const sessionId = requireText("sessionId", input.sessionId);
    const agent = requireText("agent", input.agent ?? "dsh");
    const workspace = resolvedWorkspace(input.workspace);
    const result = await exec(
      ["plan", "bound", "--agent", agent, "--session", sessionId],
      runOptions(input, workspace),
    );
    if (!isRecord(result) || typeof result["bound"] !== "boolean") {
      throw new NnfCliError(`nnf plan bound 输出格式不符：${snippet(JSON.stringify(result))}`, {
        exitCode: 0,
        payload: result,
      });
    }
    return result as BoundPlanResult;
  };

const createPlanStatus =
  (exec: Exec) =>
  async (input: PlanStatusInput): Promise<unknown> => {
    const planId = requireText("planId", input.planId);
    const workspace = resolvedWorkspace(input.workspace);
    return exec(["plan", "status", "--plan", planId], runOptions(input, workspace));
  };

const createReadPlanNotes =
  (
    boundPlan: (input: BoundPlanInput) => Promise<BoundPlanResult>,
    planStatus: (input: PlanStatusInput) => Promise<unknown>,
  ) =>
  async (input: BoundPlanInput): Promise<PlanNotesResult> => {
    const bound = await boundPlan(input);
    if (!bound.bound) return { bound: false };
    const plan = bound.plan;
    if (!isRecord(plan) || typeof plan["id"] !== "string" || plan["id"].trim() === "") {
      throw new NnfCliError("nnf plan bound 输出缺少 plan.id", { exitCode: 0, payload: bound });
    }
    const status = await planStatus({
      planId: plan["id"],
      ...(input.workspace !== undefined && { workspace: input.workspace }),
      ...(input.cwd !== undefined && { cwd: input.cwd }),
      ...(input.signal !== undefined && { signal: input.signal }),
    });
    const fallback: PlanSummary = {
      id: plan["id"],
      name: typeof plan["name"] === "string" ? plan["name"] : plan["id"],
      path: typeof plan["path"] === "string" ? plan["path"] : "",
      lifecycle: typeof plan["lifecycle"] === "string" ? plan["lifecycle"] : "",
    };
    const { snapshot, etag } = toSnapshot(status, fallback);
    const warnings = Array.isArray(bound["warnings"])
      ? bound["warnings"].filter(
          (item): item is string => typeof item === "string" && item.trim() !== "",
        )
      : [];
    return {
      bound: true,
      snapshot,
      ...(etag !== "" && { etag }),
      ...(bound["needsBind"] === true && { needsBind: true }),
      ...(warnings.length > 0 && { warnings }),
    };
  };

export const createNnfBridge = (options: BridgeOptions = {}): NnfBridge => {
  const run = createExec(options);
  const bindPlan = createBindPlan(run);
  const boundPlan = createBoundPlan(run);
  const planStatus = createPlanStatus(run);
  return {
    run,
    bindPlan,
    boundPlan,
    planStatus,
    readPlanNotes: createReadPlanNotes(boundPlan, planStatus),
  };
};
