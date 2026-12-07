import { vi } from "vite-plus/test";
import {
  DEFAULT_NANO_FLOW_SETTINGS,
  type NanoFlowSettings,
  type ToolkitStateRequest,
  type ToolkitToolInfo,
} from "../contract.js";

/** 构造 JSON Response，供客户端单测复用。 */
export const jsonResponse = (body: unknown, status = 200): Response => {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
};

export interface MockToolkitFetchOptions {
  readonly tools?: readonly ToolkitToolInfo[];
  readonly settings?: NanoFlowSettings;
  readonly onGetState?: () => Promise<Response> | Response;
  readonly onPostState?: (request: ToolkitStateRequest) => Promise<Response> | Response;
  readonly onGetSettings?: () => Promise<Response> | Response;
  readonly onPostSettings?: (body: unknown) => Promise<Response> | Response;
}

export interface MockToolkitFetchResult {
  readonly fetchMock: ReturnType<typeof vi.fn>;
  readonly statePosts: ToolkitStateRequest[];
  readonly settingsPosts: unknown[];
}

const defaultCatalog = (): readonly ToolkitToolInfo[] => [
  { id: "nested-skill", title: "嵌套 skill 发现", description: "desc", enabled: true },
  { id: "nano-flow", title: "Nano Flow 预设", description: "desc", enabled: false },
];

/** 统一拦截 toolkit 面板的 state 与 nano-flow 设置路由，并记录 POST 载荷。 */
export const mockToolkitFetch = (options: MockToolkitFetchOptions = {}): MockToolkitFetchResult => {
  let tools: readonly ToolkitToolInfo[] = options.tools ?? defaultCatalog();
  const settings: NanoFlowSettings = options.settings ?? DEFAULT_NANO_FLOW_SETTINGS;
  const statePosts: ToolkitStateRequest[] = [];
  const settingsPosts: unknown[] = [];

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const isPost = init?.method === "POST";
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    if (url.includes("nano-flow")) {
      if (isPost) {
        const body: unknown = JSON.parse(rawBody);
        settingsPosts.push(body);
        if (options.onPostSettings !== undefined) return options.onPostSettings(body);
        return jsonResponse({ settings });
      }
      if (options.onGetSettings !== undefined) return options.onGetSettings();
      return jsonResponse({ settings });
    }
    if (isPost) {
      const request = JSON.parse(rawBody) as ToolkitStateRequest;
      statePosts.push(request);
      if (options.onPostState !== undefined) return options.onPostState(request);
      tools = tools.map((tool) =>
        tool.id === request.id ? { ...tool, enabled: request.enabled } : tool,
      );
      return jsonResponse({ tools });
    }
    if (options.onGetState !== undefined) return options.onGetState();
    return jsonResponse({ tools });
  });

  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, statePosts, settingsPosts };
};
