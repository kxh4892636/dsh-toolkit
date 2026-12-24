// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";
import {
  describeHostError,
  fetchNanoFlowSettings,
  fetchSchedulingMode,
  fetchNotesSnapshot,
  fetchToolkitState,
  setToolEnabled,
  updateNanoFlowSettings,
  updateSchedulingMode,
} from "./api.js";
import {
  apply as applyClient,
  inject as clientInject,
  ToolkitPanelIcon,
  type ClientContext,
} from "./index.js";
import { NotesDock } from "./notes-dock.js";
import { SchedulingToggle } from "./scheduling-toggle.js";
import { NanoFlowSettingsForm, ToolkitPanel } from "./toolkit-panel.js";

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

const sampleTools = (nanoFlowEnabled = false): C.ToolkitToolInfo[] => [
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
    id: C.TOOL_IDS.nanoFlow,
    title: "Nano Flow 预设",
    description: "nf desc",
    enabled: nanoFlowEnabled,
    status: nanoFlowEnabled ? "active" : "disabled",
  },
];

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("client/index", () => {
  it("导出 inject=['slots']、注册全部 4 个插槽并正确渲染 ToolkitPanelIcon", () => {
    expect(clientInject).toEqual(["slots"]);

    const injected: Array<{ key: string; options: unknown; component: unknown }> = [];
    const ctx: ClientContext = {
      slots: {
        inject: (_key, contribute) => {
          contribute();
          return () => {};
        },
        register: (options: { name: string }, component: unknown): (() => void) => {
          injected.push({ key: options.name, options, component });
          return () => {};
        },
      },
    };
    applyClient(ctx);

    expect(injected).toHaveLength(4);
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
      options: { name: "conversation.input.dock", id: "nano-flow-notes", order: 5 },
      component: NotesDock,
    });
    expect(injected[3]).toEqual({
      key: "conversation.input.right",
      options: { name: "conversation.input.right", id: "nano-flow-scheduling", order: 10 },
      component: SchedulingToggle,
    });

    const { container, rerender } = render(<ToolkitPanelIcon />);
    const svg1 = container.querySelector("svg");
    expect(svg1?.getAttribute("width")).toBe("16");
    expect(svg1?.getAttribute("height")).toBe("16");
    expect(svg1?.getAttribute("aria-hidden")).toBe("true");

    rerender(<ToolkitPanelIcon size={24} active />);
    expect(container.querySelector("svg")?.getAttribute("width")).toBe("24");
  });
});

describe("client/api", () => {
  it("覆盖全部请求、304、ETag、非标准 payload 与错误消息格式", async () => {
    expect(describeHostError(new Error("boom"))).toBe("操作失败：boom");
    expect(describeHostError("plain")).toBe("操作失败：plain");

    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // fetchToolkitState 正常 + 异常 payload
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

    // setToolEnabled POST
    fetchMock.mockResolvedValueOnce(jsonRes({ tools }));
    await setToolEnabled("nested-skill", true);
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/state", {
      method: "POST",
      body: JSON.stringify({ id: "nested-skill", enabled: true }),
      headers: { "content-type": "application/json" },
    });

    // fetchNanoFlowSettings & updateNanoFlowSettings
    fetchMock.mockResolvedValueOnce(jsonRes({ settings: C.DEFAULT_NANO_FLOW_SETTINGS }));
    expect(await fetchNanoFlowSettings()).toEqual(C.DEFAULT_NANO_FLOW_SETTINGS);

    fetchMock.mockResolvedValueOnce(jsonRes({ settings: null }));
    await expect(fetchNanoFlowSettings()).rejects.toThrow("unexpected nano-flow settings payload");

    fetchMock.mockResolvedValueOnce(jsonRes({ settings: C.DEFAULT_NANO_FLOW_SETTINGS }));
    await updateNanoFlowSettings({ rotateAt: 0.6 });
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/nano-flow", {
      method: "POST",
      body: JSON.stringify({ patch: { rotateAt: 0.6 } }),
      headers: { "content-type": "application/json" },
    });

    // 会话调度模式：按 sessionId 编码读取/写入，响应必须是布尔值
    fetchMock.mockResolvedValueOnce(jsonRes({ schedulingMode: true }));
    expect(await fetchSchedulingMode("s/1")).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/nano-flow/scheduling?sessionId=s%2F1", {
      method: "GET",
    });
    const modeSignal = new AbortController().signal;
    fetchMock.mockResolvedValueOnce(jsonRes({ schedulingMode: false }));
    expect(await updateSchedulingMode("s/1", true, modeSignal)).toBe(false);
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/nano-flow/scheduling?sessionId=s%2F1", {
      method: "POST",
      body: JSON.stringify({ sessionId: "s/1", schedulingMode: true }),
      headers: { "content-type": "application/json" },
      signal: modeSignal,
    });
    for (const payload of [{ schedulingMode: "true" }, {}, null]) {
      fetchMock.mockResolvedValueOnce(jsonRes(payload));
      await expect(fetchSchedulingMode("s1")).rejects.toThrow("unexpected scheduling mode payload");
    }

    // fetchNotesSnapshot: 正常带 ETag、snapshot: null 无 ETag、304、非法 payload
    const snap: C.NotesSnapshot = { planName: "p1", planPath: "a/p1", notes: [] };
    fetchMock.mockResolvedValueOnce(jsonRes({ snapshot: snap }, 200, { etag: 'W/"1"' }));
    expect(await fetchNotesSnapshot("s/1", { etag: 'W/"0"' })).toEqual({
      notModified: false,
      snapshot: snap,
      etag: 'W/"1"',
    });
    expect(fetchMock).toHaveBeenLastCalledWith("api/toolkit/nano-flow/notes?sessionId=s%2F1", {
      method: "GET",
      headers: { "if-none-match": 'W/"0"' },
    });

    fetchMock.mockResolvedValueOnce(jsonRes({ snapshot: null }));
    const nullRes = await fetchNotesSnapshot("s2");
    expect(nullRes).toEqual({ notModified: false, snapshot: null });
    expect("etag" in nullRes).toBe(false);

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304 }));
    expect(await fetchNotesSnapshot("s2", { etag: 'W/"1"' })).toEqual({ notModified: true });

    fetchMock.mockResolvedValueOnce(jsonRes({}));
    await expect(fetchNotesSnapshot("s2")).rejects.toThrow("unexpected notes payload");

    // 错误响应优先级：message > error > status
    fetchMock.mockResolvedValueOnce(jsonRes({ error: "e", message: "detailed msg" }, 400));
    await expect(fetchToolkitState()).rejects.toThrow("detailed msg");

    fetchMock.mockResolvedValueOnce(jsonRes({ error: "only-code" }, 400));
    await expect(fetchToolkitState()).rejects.toThrow("only-code");

    fetchMock.mockResolvedValueOnce(new Response("gateway down", { status: 502 }));
    await expect(fetchToolkitState()).rejects.toThrow("request failed with 502");
  });
});

describe("client/toolkit-panel", () => {
  it("只在启动中轮询，失败后保留开关选择并展示原因", async () => {
    vi.useFakeTimers();
    const tools = sampleTools(true);
    const nano = tools[2]!;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        jsonRes({ tools: [...tools.slice(0, 2), { ...nano, status: "starting" }] }),
      )
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(
        jsonRes({ tools: [{ ...nano, status: "failed", error: "缺少服务" }] }),
      );
    vi.stubGlobal("fetch", fetchMock);
    render(<ToolkitPanel />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    for (const label of ["已停用", "运行中", "启动中"])
      expect(screen.getByText(label)).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(screen.getByText("操作失败：offline")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.getByText("启动失败 · 缺少服务")).toBeTruthy();
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("切换工具时取消启动诊断，迟到的 GET 不覆盖新选择", async () => {
    vi.useFakeTimers();
    const refresh = deferred<Response>();
    const tools = sampleTools(true).map((tool) => ({ ...tool, status: "starting" }));
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonRes({ tools }))
      .mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(jsonRes({ tools: sampleTools(false) }));
    vi.stubGlobal("fetch", fetchMock);
    render(<ToolkitPanel />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const toggle = screen.getByRole("switch", { name: "Nano Flow 预设" });
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(fetchMock.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      refresh.resolve(jsonRes({ tools }));
    });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(screen.queryByText("启动中")).toBeNull();
  });

  it("加载态、开关切换、并发序号乱序防覆盖、错误提示与关闭 nano-flow 自动收起浮层", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // 1. 加载失败显示错误提示
    fetchMock.mockResolvedValueOnce(jsonRes({ message: "host offline" }, 503));
    const { unmount } = render(<ToolkitPanel />);
    expect(screen.getByText("正在读取工具状态…")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText("操作失败：host offline")).toBeTruthy();
    });
    unmount();

    // 2. 正常加载 + 并发乱序切换：后发先至不被先发后至覆盖
    const initTools = sampleTools(true);
    const req1 = deferred<Response>();
    const req2 = deferred<Response>();
    let postCount = 0;

    fetchMock.mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "api/toolkit/state" && init?.method === "GET") {
        return Promise.resolve(jsonRes({ tools: initTools }));
      }
      if (url === "api/toolkit/state" && init?.method === "POST") {
        postCount += 1;
        if (postCount === 1) return req1.promise;
        if (postCount === 2) return req2.promise;
        if (postCount === 3) return Promise.resolve(jsonRes({ message: "toggle fail" }, 500));
        return Promise.resolve(jsonRes({ tools: sampleTools(false) }));
      }
      return Promise.resolve(jsonRes({ settings: C.DEFAULT_NANO_FLOW_SETTINGS }));
    });

    render(<ToolkitPanel />);
    const swNested = await screen.findByRole("switch", { name: "嵌套 skill 发现" });
    const swOffice = screen.getByRole("switch", { name: "移除 office 技能" });
    const swNano = screen.getByRole("switch", { name: "Nano Flow 预设" });

    // 先触发 nested (seq=1)，再触发 office (seq=2)
    fireEvent.click(swNested);
    expect((swNested as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(swOffice);
    expect((swOffice as HTMLButtonElement).disabled).toBe(true);

    // seq=2 先返回：nested=true, office=false
    const newerTools = initTools.map((t) =>
      t.id === C.TOOL_IDS.nestedSkill
        ? { ...t, enabled: true }
        : t.id === C.TOOL_IDS.officeSkills
          ? { ...t, enabled: false }
          : t,
    );
    req2.resolve(jsonRes({ tools: newerTools }));
    await waitFor(() => {
      expect(swOffice.getAttribute("aria-checked")).toBe("false");
    });

    // seq=1 后返回旧快照：office 仍为 true，但必须被 seq < applied 忽略
    const staleTools = initTools.map((t) =>
      t.id === C.TOOL_IDS.nestedSkill ? { ...t, enabled: true } : t,
    );
    req1.resolve(jsonRes({ tools: staleTools }));
    await waitFor(() => {
      expect((swNested as HTMLButtonElement).disabled).toBe(false);
    });
    expect(swOffice.getAttribute("aria-checked")).toBe("false");

    // 切换失败显示错误
    fireEvent.click(swNested);
    await waitFor(() => {
      expect(screen.getByText("操作失败：toggle fail")).toBeTruthy();
    });

    // 打开 Nano Flow 设置浮层，然后关闭 Nano Flow 开关 -> 浮层自动收起
    const gear = screen.getByRole("button", { name: "Nano Flow 设置" });
    fireEvent.click(gear);
    expect(screen.getByRole("group", { name: "Nano Flow 上限" })).toBeTruthy();

    fireEvent.click(swNano);
    await waitFor(() => {
      expect(screen.queryByRole("group", { name: "Nano Flow 上限" })).toBeNull();
    });
  });

  it("仅 model-timeout 开启时可打开设置弹层、修改并保存秒数", async () => {
    const tools: C.ToolkitToolInfo[] = [
      ...sampleTools(false),
      {
        id: C.TOOL_IDS.modelTimeout,
        title: "模型响应超时",
        description: "timeout desc",
        enabled: true,
        status: "active",
      },
    ];
    let savedPatch: Record<string, unknown> | undefined;
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock.mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "api/toolkit/state" && init?.method === "GET")
        return Promise.resolve(jsonRes({ tools }));
      if (url === "api/toolkit/nano-flow" && init?.method === "GET")
        return Promise.resolve(jsonRes({ settings: C.DEFAULT_NANO_FLOW_SETTINGS }));
      if (url === "api/toolkit/nano-flow" && init?.method === "POST") {
        const body = typeof init.body === "string" ? init.body : "";
        savedPatch = (JSON.parse(body) as { patch: Record<string, unknown> }).patch;
        return Promise.resolve(
          jsonRes({ settings: { ...C.DEFAULT_NANO_FLOW_SETTINGS, modelIdleTimeoutSec: 120 } }),
        );
      }
      return Promise.resolve(jsonRes({ message: "unexpected" }, 500));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ToolkitPanel />);

    expect(await screen.findByRole("switch", { name: "模型响应超时" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Nano Flow 设置" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "模型响应超时设置" }));
    const input = (await screen.findByLabelText("模型无数据超时 秒")) as HTMLInputElement;
    expect(input.value).toBe("60");
    fireEvent.change(input, { target: { value: "120" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(savedPatch?.["modelIdleTimeoutSec"]).toBe(120));
    expect(screen.getByRole("group", { name: "模型响应超时设置" })).toBeTruthy();
  });

  it("两工具同时开启时设置弹层互斥切换，关闭其中一个不影响另一个", async () => {
    let tools: C.ToolkitToolInfo[] = [
      ...sampleTools(true),
      {
        id: C.TOOL_IDS.modelTimeout,
        title: "模型响应超时",
        description: "timeout desc",
        enabled: true,
        status: "active",
      },
    ];
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock.mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url === "api/toolkit/state" && init?.method === "GET")
        return Promise.resolve(jsonRes({ tools }));
      if (url === "api/toolkit/state" && init?.method === "POST") {
        const body = typeof init.body === "string" ? init.body : "";
        const { id, enabled } = JSON.parse(body) as { id: string; enabled: boolean };
        tools = tools.map((t) =>
          t.id === id ? { ...t, enabled, status: enabled ? "active" : "disabled" } : t,
        );
        return Promise.resolve(jsonRes({ tools }));
      }
      if (url === "api/toolkit/nano-flow" && init?.method === "GET")
        return Promise.resolve(jsonRes({ settings: C.DEFAULT_NANO_FLOW_SETTINGS }));
      return Promise.resolve(jsonRes({ message: "unexpected" }, 500));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ToolkitPanel />);

    const nanoGear = await screen.findByRole("button", { name: "Nano Flow 设置" });
    const modelGear = screen.getByRole("button", { name: "模型响应超时设置" });
    const nanoGroup = () => screen.queryByRole("group", { name: "Nano Flow 上限" });
    const modelGroup = () => screen.queryByRole("group", { name: "模型响应超时设置" });

    fireEvent.click(nanoGear);
    expect(nanoGroup()).toBeTruthy();
    expect(modelGroup()).toBeNull();
    fireEvent.click(modelGear);
    expect(modelGroup()).toBeTruthy();
    expect(nanoGroup()).toBeNull();
    fireEvent.click(nanoGear);
    expect(nanoGroup()).toBeTruthy();
    expect(modelGroup()).toBeNull();

    const swModel = screen.getByRole("switch", { name: "模型响应超时" });
    const swNano = screen.getByRole("switch", { name: "Nano Flow 预设" });
    fireEvent.click(swModel);
    await waitFor(() => {
      expect(swModel.getAttribute("aria-checked")).toBe("false");
      expect((swNano as HTMLButtonElement).disabled).toBe(false);
    });
    expect(nanoGroup()).toBeTruthy();
    expect(screen.queryByRole("button", { name: "模型响应超时设置" })).toBeNull();

    fireEvent.click(swNano);
    await waitFor(() => expect(nanoGroup()).toBeNull());
  });

  it("NanoFlowSettingsForm: 11 项参数 KB 换算、单字段复位、整组默认、非法拦截、保存与错误", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // 1. 加载失败提示
    fetchMock.mockResolvedValueOnce(jsonRes({ message: "cannot read" }, 500));
    const { unmount } = render(<NanoFlowSettingsForm />);
    expect(screen.getByText("正在读取设置…")).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByText("操作失败：cannot read")).toBeTruthy();
    });
    unmount();

    // 2. 完整交互流程
    const initial: C.NanoFlowSettings = {
      ...C.DEFAULT_NANO_FLOW_SETTINGS,
      specMaxBytes: 1536, // 1.5 KB
      rotateAt: 0.65,
      subagentThresholdRatio: 0.52,
    };
    const saveGate = deferred<Response>();
    let saveCalls = 0;

    fetchMock.mockImplementation((_input, init) => {
      if (init?.method === "GET") return Promise.resolve(jsonRes({ settings: initial }));
      saveCalls += 1;
      if (saveCalls === 1) return saveGate.promise;
      return Promise.resolve(jsonRes({ message: "rotateAt out of range" }, 400));
    });

    const onClose = vi.fn();
    render(<NanoFlowSettingsForm onClose={onClose} />);

    const specInput = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    const rotateInput = screen.getByLabelText("轮转阈值 比例") as HTMLInputElement;
    expect(specInput.value).toBe("1.5");
    expect(rotateInput.value).toBe("0.65");
    const threshold = screen.getByLabelText("子代理压缩阈值 比例") as HTMLInputElement;
    expect(threshold.value).toBe("0.52");
    const modelTimeout = screen.getByLabelText("模型无数据超时 秒") as HTMLInputElement;
    expect(modelTimeout.value).toBe("60");
    expect(screen.getAllByRole("textbox")).toHaveLength(12);

    // 单字段复位：将 spec.md 改为 50 后点击其恢复默认按钮 -> 回到 34
    fireEvent.change(specInput, { target: { value: "50" } });
    expect(specInput.value).toBe("50");
    fireEvent.click(screen.getByTitle("恢复默认：spec.md"));
    expect(specInput.value).toBe("34");

    // 整组恢复默认：rotateAt 也回到 0.55
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(rotateInput.value).toBe("0.55");
    expect(threshold.value).toBe("0.4");
    fireEvent.change(threshold, { target: { value: "0.13" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText("子代理压缩阈值必须大于 0.13 且不超过 1")).toBeTruthy();
    expect(saveCalls).toBe(0);
    fireEvent.change(threshold, { target: { value: "0.375" } });

    // 非法输入拦截：非数字与空串均在前端拦截，不发 POST
    fireEvent.change(specInput, { target: { value: "not-a-num" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText("spec.md 必须是数字")).toBeTruthy();
    expect(saveCalls).toBe(0);

    fireEvent.change(specInput, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText("spec.md 必须是数字")).toBeTruthy();
    expect(saveCalls).toBe(0);

    fireEvent.change(specInput, { target: { value: "2.5" } });
    fireEvent.change(modelTimeout, {
      target: { value: String(C.MAX_MODEL_IDLE_TIMEOUT_SEC + 1) },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText(`模型无数据超时不能超过 ${C.MAX_MODEL_IDLE_TIMEOUT_SEC}`)).toBeTruthy();
    expect(saveCalls).toBe(0);

    // 合法保存：验证 KB * 1024 取整与 rotateAt 浮点透传，并验证保存中状态
    fireEvent.change(specInput, { target: { value: "2.5" } });
    fireEvent.change(rotateInput, { target: { value: "0.7" } });
    fireEvent.change(modelTimeout, { target: { value: "90" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByRole("button", { name: "保存中…" })).toBeTruthy();
    expect(saveCalls).toBe(1);

    const rawBody = fetchMock.mock.calls.at(-1)?.[1]?.body;
    expect(typeof rawBody).toBe("string");
    const lastBody = JSON.parse(rawBody as string) as {
      patch: C.NanoFlowSettings;
    };
    expect(lastBody.patch.specMaxBytes).toBe(2560);
    expect(lastBody.patch.rotateAt).toBe(0.7);
    expect(lastBody.patch.subagentThresholdRatio).toBe(0.375);
    expect(lastBody.patch.modelIdleTimeoutSec).toBe(90);

    saveGate.resolve(
      jsonRes({ settings: { ...C.DEFAULT_NANO_FLOW_SETTINGS, specMaxBytes: 2560, rotateAt: 0.7 } }),
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "保存" })).toBeTruthy();
      expect(screen.queryByText("spec.md 必须是数字")).toBeNull();
    });

    // 服务端拒绝保存时显示错误提示
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => {
      expect(screen.getByText("操作失败：rotateAt out of range")).toBeTruthy();
    });

    // 取消按钮触发 onClose
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
