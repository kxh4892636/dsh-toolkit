import * as C from "../contract.js";
import { describeError } from "../shared/guards.js";
type Tools = readonly C.ToolkitToolInfo[];
type Settings = C.NanoFlowSettings;
const {
  TOOLKIT_STATE_PATH: SP,
  TOOLKIT_NANO_FLOW_PATH: NP,
  TOOLKIT_NANO_FLOW_SCHEDULING_PATH: NSP,
  TOOLKIT_NANO_FLOW_NOTES_PATH: NNP,
} = C;
export type FetchNotesOptions = { readonly etag?: string; readonly signal?: AbortSignal };
export type NotesSnapshotResult =
  | { readonly notModified: true }
  | {
      readonly notModified: false;
      readonly snapshot: C.NotesSnapshot | null;
      readonly etag?: string;
    };
export const describeHostError = (reason: unknown): string => "操作失败：" + describeError(reason);
const readJson = <T>(res: Response): Promise<T | undefined> =>
  res.json().catch(() => undefined) as Promise<T | undefined>;
const request = async (
  path: string,
  body?: unknown,
  o: FetchNotesOptions = {},
): Promise<Response> => {
  const h: Record<string, string> = {};
  if (o.etag) h["if-none-match"] = o.etag;
  if (body !== undefined) h["content-type"] = "application/json";
  const init: RequestInit = { method: body === undefined ? "GET" : "POST" };
  if (o.signal) init.signal = o.signal;
  if (body !== undefined) init.body = JSON.stringify(body);
  if (o.etag || body !== undefined) init.headers = h;
  const res = await fetch(path.replace(/^\/+/u, ""), init);
  if (res.ok || res.status === 304) return res;
  const b = await readJson<{ error?: string; message?: string }>(res);
  throw new Error(b?.message ?? b?.error ?? "request failed with " + res.status);
};
const req = async <T>(path: string, body?: unknown, s?: AbortSignal): Promise<T> => {
  const isS = path === SP;
  const v = (
    await readJson<Record<string, unknown>>(await request(path, body, s ? { signal: s } : {}))
  )?.[isS ? "tools" : "settings"];
  if (isS ? !Array.isArray(v) : v == null)
    throw new Error(`unexpected ${isS ? "state" : "nano-flow settings"} payload`);
  return v as T;
};
export const fetchToolkitState = (s?: AbortSignal): Promise<Tools> => req(SP, undefined, s);
export const setToolEnabled = (id: string, enabled: boolean, s?: AbortSignal): Promise<Tools> =>
  req(SP, { id, enabled }, s);
export const fetchNanoFlowSettings = (s?: AbortSignal): Promise<Settings> => req(NP, undefined, s);
export const updateNanoFlowSettings = (
  patch: Partial<Settings>,
  s?: AbortSignal,
): Promise<Settings> => req(NP, { patch }, s);
const schedulingPath = (sid: string): string => NSP + "?sessionId=" + encodeURIComponent(sid);
const readSchedulingMode = async (res: Response): Promise<boolean> => {
  const data = await readJson<{ schedulingMode?: unknown }>(res);
  if (typeof data?.schedulingMode !== "boolean")
    throw new Error("unexpected scheduling mode payload");
  return data.schedulingMode;
};
export const fetchSchedulingMode = async (sid: string, s?: AbortSignal): Promise<boolean> =>
  readSchedulingMode(await request(schedulingPath(sid), undefined, s ? { signal: s } : {}));
export const updateSchedulingMode = async (
  sid: string,
  schedulingMode: boolean,
  s?: AbortSignal,
): Promise<boolean> =>
  readSchedulingMode(
    await request(schedulingPath(sid), { sessionId: sid, schedulingMode }, s ? { signal: s } : {}),
  );
export const fetchNotesSnapshot = async (
  sid: string,
  opts: FetchNotesOptions = {},
): Promise<NotesSnapshotResult> => {
  const res = await request(NNP + "?sessionId=" + encodeURIComponent(sid), undefined, opts);
  if (res.status === 304) return { notModified: true };
  const data = await readJson<{ snapshot?: C.NotesSnapshot | null }>(res);
  if (data?.snapshot === undefined) throw new Error("unexpected notes payload");
  const etag = res.headers.get("etag");
  return { notModified: false, snapshot: data.snapshot, ...(etag ? { etag } : {}) };
};
