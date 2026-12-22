import * as C from "../contract.js";
import { describeError, isRecord } from "../shared/guards.js";
import { InvalidNanoFlowSettingsError } from "./store.js";
import { UnknownToolError, type ToolkitController } from "./tools.js";
export type NotesResult = { readonly snapshot: C.NotesSnapshot; readonly etag: string };
type RouteSpec = {
  path: string;
  methods: readonly string[];
  requestBody: "buffered" | "streaming";
  fetch: (r: Request) => Promise<Response>;
};
export type ToolkitRouteRegistry = { readonly fetch: { register(r: RouteSpec): () => void } };
export interface ToolkitRoutesOptions {
  readonly controller: ToolkitController;
  readonly connection: ToolkitRouteRegistry;
  readonly nanoFlow: {
    readonly get: () => C.NanoFlowSettings;
    readonly update: (patch: unknown) => Promise<C.NanoFlowSettings>;
  };
  readonly scheduling: {
    readonly get: (sessionId: string) => boolean;
    readonly update: (sessionId: string, schedulingMode: boolean) => Promise<boolean>;
  };
  readonly notes: {
    readonly of: (sessionId: string) => Promise<NotesResult | null> | NotesResult | null;
  };
  readonly logger: { warn(message: string): void };
}
const JSON_HDR = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
const json = <T>(body: T, status = 200, extra?: Readonly<Record<string, string>>): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...JSON_HDR, ...extra } });
const fail = (status: number, error: string, message: string): Response =>
  json<C.ToolkitErrorBody>({ error, message }, status);
const readJson = (req: Request): Promise<unknown> =>
  req
    .text()
    .then((t) => (t.trim() ? (JSON.parse(t) as unknown) : undefined))
    .catch(() => undefined);
const matchesEtag = (hdr: string | null, etag: string): boolean => {
  if (!hdr?.trim()) return false;
  const norm = (t: string) => t.trim().replace(/^[Ww]\//u, "");
  const target = norm(etag);
  return hdr.split(",").some((p) => p.trim() === "*" || norm(p) === target);
};
// 注册工具目录、Nano Flow 设置、会话调度模式与 note 面板路由。
export const registerToolkitRoutes = (o: ToolkitRoutesOptions): (() => void) => {
  const reg = (path: string, methods: string[], fetch: RouteSpec["fetch"]) =>
    o.connection.fetch.register({ path, methods, requestBody: "buffered", fetch });
  const err500 = (log: string, msg: string): Response => (
    o.logger.warn(log),
    fail(500, "internal", msg)
  );
  const noCache = { "cache-control": "no-cache" };
  const stops = [
    reg(C.TOOLKIT_STATE_PATH, ["GET", "POST"], async (req) => {
      if (req.method === "GET")
        return json<C.ToolkitStateResponse>({ tools: await o.controller.list() });
      const raw = await readJson(req);
      if (raw === undefined) return fail(400, "invalid-body", "request body is not JSON");
      const [id, on] = isRecord(raw) ? [raw["id"], raw["enabled"]] : [undefined, undefined];
      if (typeof id !== "string" || !id || typeof on !== "boolean")
        return fail(400, "invalid-body", 'expected {"id": string, "enabled": boolean}');
      try {
        return json<C.ToolkitStateResponse>({ tools: await o.controller.setEnabled(id, on) });
      } catch (e) {
        return e instanceof UnknownToolError
          ? fail(400, "unknown-tool", e.message)
          : err500(
              `toolkit: toggling "${id}" failed: ${describeError(e)}`,
              "the tool could not be toggled",
            );
      }
    }),
    reg(C.TOOLKIT_NANO_FLOW_PATH, ["GET", "POST"], async (req) => {
      if (req.method === "GET")
        return json<C.NanoFlowSettingsResponse>({ settings: o.nanoFlow.get() });
      const raw = await readJson(req);
      if (raw === undefined) return fail(400, "invalid-body", "request body is not JSON");
      const patch = isRecord(raw) ? raw["patch"] : undefined;
      if (patch === undefined) return fail(400, "invalid-body", 'expected {"patch": {...}}');
      try {
        return json<C.NanoFlowSettingsResponse>({ settings: await o.nanoFlow.update(patch) });
      } catch (e) {
        return e instanceof InvalidNanoFlowSettingsError
          ? fail(400, "invalid-settings", e.message)
          : err500(
              `toolkit: updating nano-flow settings failed: ${describeError(e)}`,
              "the nano-flow settings could not be saved",
            );
      }
    }),
    reg(C.TOOLKIT_NANO_FLOW_SCHEDULING_PATH, ["GET", "POST"], async (req) => {
      if (req.method === "GET") {
        const sid = new URL(req.url).searchParams.get("sessionId");
        if (!sid) return fail(400, "invalid-body", "missing sessionId query parameter");
        return json<C.NanoFlowSchedulingResponse>({ schedulingMode: o.scheduling.get(sid) });
      }
      const raw = await readJson(req);
      if (raw === undefined) return fail(400, "invalid-body", "request body is not JSON");
      const [sid, mode] = isRecord(raw)
        ? [raw["sessionId"], raw["schedulingMode"]]
        : [undefined, undefined];
      if (typeof sid !== "string" || !sid || typeof mode !== "boolean")
        return fail(
          400,
          "invalid-body",
          'expected {"sessionId": string, "schedulingMode": boolean}',
        );
      try {
        return json<C.NanoFlowSchedulingResponse>({
          schedulingMode: await o.scheduling.update(sid, mode),
        });
      } catch (e) {
        return err500(
          `toolkit: updating scheduling mode for "${sid}" failed: ${describeError(e)}`,
          "the scheduling mode could not be saved",
        );
      }
    }),
    reg(C.TOOLKIT_NANO_FLOW_NOTES_PATH, ["GET"], async (req) => {
      const sid = new URL(req.url).searchParams.get("sessionId");
      if (!sid) return fail(400, "invalid-body", "missing sessionId query parameter");
      try {
        const res = await o.notes.of(sid);
        if (!res) return json<C.NanoFlowNotesResponse>({ snapshot: null }, 200, noCache);
        const h = { etag: res.etag, ...noCache };
        return matchesEtag(req.headers.get("if-none-match"), res.etag)
          ? new Response(null, { status: 304, headers: h })
          : json<C.NanoFlowNotesResponse>({ snapshot: res.snapshot }, 200, h);
      } catch (e) {
        return err500(
          `toolkit: notes snapshot for "${sid}" failed: ${describeError(e)}`,
          "the notes snapshot could not be read",
        );
      }
    }),
  ];
  return () => stops.forEach((s) => s());
};
