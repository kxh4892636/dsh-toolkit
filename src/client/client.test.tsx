// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";
import {
  describeHostError,
  fetchNotesSnapshot,
  fetchToolkitSettings,
  fetchToolkitState,
  setToolEnabled,
  updateToolkitSettings,
} from "./api.js";
import {
  apply as applyClient,
  inject as clientInject,
  ToolkitPanelIcon,
  type ClientContext,
} from "./index.js";
import { NotesDock } from "./notes-dock.js";
import { ToolkitPanel, ToolkitSettingsForm } from "./toolkit-panel.js";

const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
const sampleTools = (timeoutEnabled = false): C.ToolkitToolInfo[] => [
  {
    id: C.TOOL_IDS.nestedSkill,
    title: "嵌套 skill 发现",
    description: "nested desc",
    enabled: false,
    status: "disabled",
  },
  {
    id: C.TOOL_IDS.officeSkills,
    title: "移除 office 技能",
    description: "office desc",
    enabled: true,
    status: "active",
  },
  {
    id: C.TOOL_IDS.modelTimeout,
    title: "模型响应超时",
    description: "timeout desc",
    enabled: timeoutEnabled,
    status: timeoutEnabled ? "active" : "disabled",
  },
];
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("client/index", () => {
  it("导出 inject=['slots']、注册 3 个插槽并正确渲染 ToolkitPanelIcon", () => {
    expect(clientInject).toEqual(["slots"]);
    const injected: Array<{ key: string; options: unknown; component: unknown }> = [];
    const ctx: ClientContext = {
      slots: {
        inject: (_key, contribute) => {
          contribute();
          return () => {};
        },
        register: (options: { name: string }, component: unknown) => {
          injected.push({ key: options.name, options, component });
          return () => {};
        },
      },
    };
    applyClient(ctx);
    expect(injected).toHaveLength(3);
    expect(injected[0]).toEqual({
      key: "sidebar.panellist",
      options: { name: "sidebar.panellist", id: C.PANEL_ID, order: 30, label: C.PANEL_LABEL },
      component: ToolkitPanelIcon,
    });
    expect(injected[1]).toEqual({
      key: "main",
      options: { name: "main", key: C.PANEL_ID },
      component: ToolkitPanel,
    });
    expect(injected[2]).toEqual({
      key: "conversation.input.dock",
      options: { name: "conversation.input.dock", id: "plan-notes", order: 5 },
      component: NotesDock,
    });
    const { container } = render(<ToolkitPanelIcon size={24} active />);
    expect(container.querySelector("svg")?.getAttribute("width")).toBe("24");
  });
});

describe("client/api", () => {
  it("覆盖全部请求、304、ETag、非标准 payload 与错误消息格式", async () => {
    expect(describeHostError(new Error("boom"))).toBe("操作失败：boom");
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const tools = sampleTools();
    fetchMock.mockResolvedValueOnce(jsonRes({ tools }));
    const ac = new AbortController();
    expect(await fetchToolkitState(ac.signal)).toEqual(tools);
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/state", {
      method: "GET",
      signal: ac.signal,
    });
    fetchMock.mockResolvedValueOnce(jsonRes({ tools: "not-array" }));
    await expect(fetchToolkitState()).rejects.toThrow("unexpected state payload");
    fetchMock.mockResolvedValueOnce(jsonRes({ tools }));
    await setToolEnabled("nested-skill", true);
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/state", {
      method: "POST",
      body: JSON.stringify({ id: "nested-skill", enabled: true }),
      headers: { "content-type": "application/json" },
    });
    fetchMock.mockResolvedValueOnce(jsonRes({ settings: C.DEFAULT_TOOLKIT_SETTINGS }));
    expect(await fetchToolkitSettings()).toEqual(C.DEFAULT_TOOLKIT_SETTINGS);
    fetchMock.mockResolvedValueOnce(jsonRes({ settings: null }));
    await expect(fetchToolkitSettings()).rejects.toThrow("unexpected settings payload");
    fetchMock.mockResolvedValueOnce(jsonRes({ settings: C.DEFAULT_TOOLKIT_SETTINGS }));
    await updateToolkitSettings({ modelIdleTimeoutSec: 90 });
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/settings", {
      method: "POST",
      body: JSON.stringify({ patch: { modelIdleTimeoutSec: 90 } }),
      headers: { "content-type": "application/json" },
    });
    const snap: C.NotesSnapshot = { planName: "p1", planPath: "a/p1", notes: [] };
    fetchMock.mockResolvedValueOnce(jsonRes({ snapshot: snap }, 200, { etag: 'W/"1"' }));
    expect(await fetchNotesSnapshot("s/1", { etag: 'W/"0"' })).toEqual({
      notModified: false,
      snapshot: snap,
      etag: 'W/"1"',
    });
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/plan-notes?sessionId=s%2F1", {
      method: "GET",
      headers: { "if-none-match": 'W/"0"' },
    });
    fetchMock.mockResolvedValueOnce(jsonRes({ snapshot: null }));
    expect(await fetchNotesSnapshot("s2")).toEqual({ notModified: false, snapshot: null });
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
    expect(await fetchNotesSnapshot("s2", { etag: 'W/"1"' })).toEqual({ notModified: true });
    fetchMock.mockResolvedValueOnce(jsonRes({}));
    await expect(fetchNotesSnapshot("s2")).rejects.toThrow("unexpected notes payload");
    fetchMock.mockResolvedValueOnce(jsonRes({ error: "e", message: "detailed msg" }, 400));
    await expect(fetchToolkitState()).rejects.toThrow("detailed msg");
  });
});

describe("client/toolkit-panel", () => {
  it("加载工具列表、并发乱序防覆盖、失败提示与无 nano-flow 设置入口", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(jsonRes({ message: "host offline" }, 503));
    const { unmount } = render(<ToolkitPanel />);
    expect(screen.getByText("正在读取工具状态…")).toBeTruthy();
    await waitFor(() => expect(screen.getByText("操作失败：host offline")).toBeTruthy());
    unmount();
    const initTools = sampleTools(true);
    const req1 = deferred<Response>();
    const req2 = deferred<Response>();
    let postCount = 0;
    fetchMock.mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "api/toolkit/state" && init?.method === "GET")
        return Promise.resolve(jsonRes({ tools: initTools }));
      if (url === "api/toolkit/state" && init?.method === "POST") {
        postCount += 1;
        if (postCount === 1) return req1.promise;
        if (postCount === 2) return req2.promise;
        return Promise.resolve(jsonRes({ message: "toggle fail" }, 500));
      }
      return Promise.resolve(jsonRes({ settings: C.DEFAULT_TOOLKIT_SETTINGS }));
    });
    render(<ToolkitPanel />);
    const swNested = await screen.findByRole("switch", { name: "嵌套 skill 发现" });
    const swOffice = screen.getByRole("switch", { name: "移除 office 技能" });
    expect(screen.queryByRole("switch", { name: "Nano Flow 预设" })).toBeNull();
    fireEvent.click(swNested);
    fireEvent.click(swOffice);
    const newerTools = initTools.map((t) =>
      t.id === C.TOOL_IDS.nestedSkill
        ? { ...t, enabled: true }
        : t.id === C.TOOL_IDS.officeSkills
          ? { ...t, enabled: false }
          : t,
    );
    req2.resolve(jsonRes({ tools: newerTools }));
    await waitFor(() => expect(swOffice.getAttribute("aria-checked")).toBe("false"));
    req1.resolve(
      jsonRes({
        tools: initTools.map((t) =>
          t.id === C.TOOL_IDS.nestedSkill ? { ...t, enabled: true } : t,
        ),
      }),
    );
    await waitFor(() => expect((swNested as HTMLButtonElement).disabled).toBe(false));
    expect(swOffice.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(swNested);
    await waitFor(() => expect(screen.getByText("操作失败：toggle fail")).toBeTruthy());
    expect(screen.queryByRole("button", { name: "Nano Flow 设置" })).toBeNull();
  });

  it("仅 model-timeout 开启时可打开设置弹层并保存秒数", async () => {
    const tools = sampleTools(true);
    let savedPatch: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock.mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "api/toolkit/state" && init?.method === "GET")
        return Promise.resolve(jsonRes({ tools }));
      if (url === "api/toolkit/settings" && init?.method === "GET")
        return Promise.resolve(jsonRes({ settings: C.DEFAULT_TOOLKIT_SETTINGS }));
      if (url === "api/toolkit/settings" && init?.method === "POST") {
        savedPatch = (
          JSON.parse(typeof init.body === "string" ? init.body : "") as {
            patch: Record<string, unknown>;
          }
        ).patch;
        return Promise.resolve(jsonRes({ settings: { modelIdleTimeoutSec: 120 } }));
      }
      return Promise.resolve(jsonRes({ message: "unexpected" }, 500));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ToolkitPanel />);
    expect(await screen.findByRole("switch", { name: "模型响应超时" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "模型响应超时设置" }));
    const input = (await screen.findByLabelText("模型无数据超时 秒")) as HTMLInputElement;
    expect(input.value).toBe("60");
    fireEvent.change(input, { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(savedPatch?.["modelIdleTimeoutSec"]).toBe(120));
    expect(screen.getByRole("group", { name: "模型响应超时设置" })).toBeTruthy();
  });

  it("设置表单校验非数字与超过最大值", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>().mockResolvedValue(jsonRes({ settings: C.DEFAULT_TOOLKIT_SETTINGS })),
    );
    render(<ToolkitSettingsForm />);
    const input = (await screen.findByLabelText("模型无数据超时 秒")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("模型无数据超时 必须是数字")).toBeTruthy();
    fireEvent.change(input, { target: { value: String(C.MAX_MODEL_IDLE_TIMEOUT_SEC + 1) } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(
      await screen.findByText(`模型无数据超时不能超过 ${C.MAX_MODEL_IDLE_TIMEOUT_SEC}`),
    ).toBeTruthy();
  });
});
