import {
  NANO_FLOW_SETTING_KEYS,
  PANEL_STATUSES,
  TOOLKIT_NANO_FLOW_NOTES_PATH,
  TOOLKIT_NANO_FLOW_PATH,
  TOOLKIT_STATE_PATH,
  type NanoFlowNotesResponse,
  type NanoFlowSettings,
  type NanoFlowSettingsRequest,
  type PanelNote,
  type PanelNoteStatus,
  type ToolkitStateRequest,
  type ToolkitToolInfo,
} from "../contract.js";
import { isRecord } from "../shared/record.js";

/** 宿主路由按文档相对地址挂载，绝对路径要被去掉（同 `api/file` 的用法）。 */
const relative = (path: string): string => path.replace(/^\/+/u, "");

/** 一次宿主调用失败：带 `error` 码与可展示文案。 */
export class HostApiError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "HostApiError";
    this.code = code;
    this.status = status;
  }
}

/** 将宿主调用异常格式化为界面可读文案。 */
export const describeHostError = (reason: unknown): string => {
  const message =
    reason instanceof HostApiError || reason instanceof Error ? reason.message : String(reason);
  return `操作失败：${message}`;
};

/** 一次宿主调用的入参；`body` 以 JSON 发送，缺省即 GET。 */
interface SendOptions {
  readonly method?: "GET" | "POST";
  readonly signal?: AbortSignal;
  readonly body?: unknown;
}

/** 读取工具目录与开关。 */
export const fetchToolkitState = async (
  signal?: AbortSignal,
): Promise<readonly ToolkitToolInfo[]> => {
  const response = await send(relative(TOOLKIT_STATE_PATH), optionalSignal(signal));
  const tools = parseState(await readJson(response));
  if (tools === undefined) throw new HostApiError("invalid-response", "unexpected state payload");
  return tools;
};

/** 写入一个工具的开关，返回新目录。 */
export const setToolEnabled = async (
  id: string,
  enabled: boolean,
  signal?: AbortSignal,
): Promise<readonly ToolkitToolInfo[]> => {
  const payload: ToolkitStateRequest = { id, enabled };
  const response = await send(relative(TOOLKIT_STATE_PATH), {
    ...optionalSignal(signal),
    method: "POST",
    body: payload,
  });
  const tools = parseState(await readJson(response));
  if (tools === undefined) throw new HostApiError("invalid-response", "unexpected state payload");
  return tools;
};

/** 读取 Nano Flow 上限设置。 */
export const fetchNanoFlowSettings = async (signal?: AbortSignal): Promise<NanoFlowSettings> => {
  const response = await send(relative(TOOLKIT_NANO_FLOW_PATH), optionalSignal(signal));
  return parseSettings(await readJson(response));
};

/** 保存 Nano Flow 上限设置，返回保存后的完整设置。 */
export const saveNanoFlowSettings = async (
  patch: Partial<NanoFlowSettings>,
  signal?: AbortSignal,
): Promise<NanoFlowSettings> => {
  const payload: NanoFlowSettingsRequest = { patch };
  const response = await send(relative(TOOLKIT_NANO_FLOW_PATH), {
    ...optionalSignal(signal),
    method: "POST",
    body: payload,
  });
  return parseSettings(await readJson(response));
};

/** 探测某会话的未完成 note 快照；无绑定 Plan 或无未完成 note 时为 `null`。 */
export const fetchNanoFlowNotes = async (
  sessionId: string,
  signal?: AbortSignal,
): Promise<NanoFlowNotesResponse["snapshot"]> => {
  const query = `?sessionId=${encodeURIComponent(sessionId)}`;
  const response = await send(
    `${relative(TOOLKIT_NANO_FLOW_NOTES_PATH)}${query}`,
    optionalSignal(signal),
  );
  return parseNotesSnapshot(await readJson(response));
};

/** `exactOptionalPropertyTypes` 下不能把 undefined 显式塞进可选属性。 */
const optionalSignal = (signal: AbortSignal | undefined): { signal?: AbortSignal } => {
  return signal === undefined ? {} : { signal };
};

const send = async (target: string, options: SendOptions): Promise<Response> => {
  const init: RequestInit = { method: options.method ?? "GET" };
  if (options.signal !== undefined) init.signal = options.signal;
  if (options.body !== undefined) {
    init.body = JSON.stringify(options.body);
    init.headers = { "content-type": "application/json" };
  }
  const response = await fetch(target, init);
  if (response.ok) return response;
  throw await toHostError(response);
};

const toHostError = async (response: Response): Promise<HostApiError> => {
  const body = await readJson(response);
  if (isRecord(body) && typeof body["error"] === "string") {
    const message = typeof body["message"] === "string" ? body["message"] : body["error"];
    return new HostApiError(body["error"], message, response.status);
  }
  return new HostApiError("http", `request failed with ${response.status}`, response.status);
};

const readJson = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
};

const parseSettings = (body: unknown): NanoFlowSettings => {
  if (!isRecord(body) || !isRecord(body["settings"])) {
    throw new HostApiError("invalid-response", "unexpected nano-flow settings payload");
  }
  const raw = body["settings"];
  const parsed: Partial<Record<keyof NanoFlowSettings, number>> = {};
  for (const key of NANO_FLOW_SETTING_KEYS) {
    const value = raw[key];
    if (typeof value !== "number") {
      throw new HostApiError("invalid-response", `nano-flow settings missing ${key}`);
    }
    parsed[key] = value;
  }
  return parsed as NanoFlowSettings;
};

const isPanelNoteStatus = (value: unknown): value is PanelNoteStatus =>
  typeof value === "string" && (PANEL_STATUSES as readonly string[]).includes(value);

/** 外部响应逐层判空；显式区分合法 `snapshot: null` 与缺键/非对象损坏响应。 */
const parseNotesSnapshot = (body: unknown): NanoFlowNotesResponse["snapshot"] => {
  if (!isRecord(body) || !Object.hasOwn(body, "snapshot")) {
    throw new HostApiError("invalid-response", "unexpected notes payload");
  }
  const snapshot = body["snapshot"];
  if (snapshot === null) return null;
  if (!isRecord(snapshot)) {
    throw new HostApiError("invalid-response", "unexpected notes payload");
  }
  if (
    typeof snapshot["planName"] !== "string" ||
    typeof snapshot["planPath"] !== "string" ||
    !Array.isArray(snapshot["notes"])
  ) {
    throw new HostApiError("invalid-response", "unexpected notes payload");
  }
  const notes: PanelNote[] = [];
  for (const item of snapshot["notes"]) {
    if (!isRecord(item)) {
      throw new HostApiError("invalid-response", "unexpected notes payload");
    }
    const status = item["status"];
    if (
      typeof item["name"] !== "string" ||
      typeof item["description"] !== "string" ||
      !isPanelNoteStatus(status)
    ) {
      throw new HostApiError("invalid-response", "unexpected notes payload");
    }
    // 两个新字段都是可选的：宿主老版本不带，类型不对时按缺省处理，不因此整包失败。
    const reason = typeof item["reason"] === "string" ? item["reason"] : undefined;
    const nextStep = typeof item["nextStep"] === "string" ? item["nextStep"] : undefined;
    notes.push({
      name: item["name"],
      status,
      description: item["description"],
      ...(reason === undefined ? {} : { reason }),
      ...(nextStep === undefined ? {} : { nextStep }),
    });
  }
  return { planName: snapshot["planName"], planPath: snapshot["planPath"], notes };
};

const parseState = (body: unknown): readonly ToolkitToolInfo[] | undefined => {
  if (!isRecord(body)) return undefined;
  const tools = body["tools"];
  if (!Array.isArray(tools)) return undefined;
  return tools.filter(isToolInfo);
};

const isToolInfo = (value: unknown): value is ToolkitToolInfo => {
  if (!isRecord(value)) return false;
  return (
    typeof value["id"] === "string" &&
    typeof value["title"] === "string" &&
    typeof value["description"] === "string" &&
    typeof value["enabled"] === "boolean"
  );
};
