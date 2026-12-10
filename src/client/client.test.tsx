// @vitest-environment happy-dom
import React from "react";

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";
import {
  describeHostError,
  fetchNanoFlowSettings,
  fetchNotesSnapshot,
  fetchToolkitState,
  setToolEnabled,
  updateNanoFlowSettings,
} from "./api.js";
import {
  apply as applyClient,
  inject as clientInject,
  ToolkitPanelIcon,
  type ClientContext,
  type ClientSlotOptions,
} from "./index.js";
import { NotesDock } from "./notes-dock.js";
import { ensureToolkitStyles } from "./styles.js";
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

const setDocHidden = (hidden: boolean): void => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
};

const sampleTools = (nanoFlowEnabled = false): C.ToolkitToolInfo[] => [
  {
    id: C.TOOL_IDS.nestedSkill,
    title: "嵌套 skill 发现",
    description: "nested desc",
    enabled: false,
  },
  {
    id: C.TOOL_IDS.officeSkills,
    title: "移除 office 技能",
    description: "office desc",
    enabled: true,
  },
  {
    id: C.TOOL_IDS.nanoFlow,
    title: "Nano Flow 预设",
    description: "nf desc",
    enabled: nanoFlowEnabled,
  },
];

beforeEach(() => {
  setDocHidden(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("client/index", () => {
  it("导出 inject=['slots']、注册全部 3 个插槽并正确渲染 ToolkitPanelIcon", () => {
    expect(clientInject).toEqual(["slots"]);

    const injected: Array<{ key: string; options: ClientSlotOptions; component: unknown }> = [];
    const ctx: ClientContext = {
      slots: {
        inject: (_key, contribute) => {
          contribute();
        },
        register: (options, component) => {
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
      options: { name: "conversation.input.dock", id: "nano-flow-notes", order: 5 },
      component: NotesDock,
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

describe("client/styles", () => {
  it("ensureToolkitStyles 仅注入单次样式表，并识别已存在的样式标签", async () => {
    document.head
      .querySelectorAll('style[data-plugin-css="@kxh4892636/dsh-toolkit/toolkit.css"]')
      .forEach((el) => el.remove());

    vi.resetModules();
    const mod1 = await import("./styles.js");
    mod1.ensureToolkitStyles();
    mod1.ensureToolkitStyles();
    expect(
      document.head.querySelectorAll(
        'style[data-plugin-css="@kxh4892636/dsh-toolkit/toolkit.css"]',
      ),
    ).toHaveLength(1);

    // 重新加载模块且 head 中已有 style 标签时，不再重复追加
    vi.resetModules();
    const mod2 = await import("./styles.js");
    mod2.ensureToolkitStyles();
    expect(
      document.head.querySelectorAll(
        'style[data-plugin-css="@kxh4892636/dsh-toolkit/toolkit.css"]',
      ),
    ).toHaveLength(1);

    ensureToolkitStyles();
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

  it("NanoFlowSettingsForm: 10 项参数 KB 换算、单字段复位、整组默认、非法拦截、保存与错误", async () => {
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
    // 共 10 个输入字段
    expect(screen.getAllByRole("textbox")).toHaveLength(10);

    // 单字段复位：将 spec.md 改为 50 后点击其恢复默认按钮 -> 回到 34
    fireEvent.change(specInput, { target: { value: "50" } });
    expect(specInput.value).toBe("50");
    fireEvent.click(screen.getByTitle("恢复默认：spec.md"));
    expect(specInput.value).toBe("34");

    // 整组恢复默认：rotateAt 也回到 0.55
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(rotateInput.value).toBe("0.55");

    // 非法输入拦截：非数字与空串均在前端拦截，不发 POST
    fireEvent.change(specInput, { target: { value: "not-a-num" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText("spec.md 必须是数字")).toBeTruthy();
    expect(saveCalls).toBe(0);

    fireEvent.change(specInput, { target: { value: "   " } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(screen.getByText("spec.md 必须是数字")).toBeTruthy();
    expect(saveCalls).toBe(0);

    // 合法保存：验证 KB * 1024 取整与 rotateAt 浮点透传，并验证保存中状态
    fireEvent.change(specInput, { target: { value: "2.5" } });
    fireEvent.change(rotateInput, { target: { value: "0.7" } });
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

describe("client/notes-dock", () => {
  it("非 nano-flow / 缺参数隐藏、useSession 回退、Tooltip、空态、展开收起与 ErrorBoundary 兜底", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // 缺 useProjection / 缺 sessionId 与 useSession / useSession 返回空串均隐藏
    const r0 = render(<NotesDock />);
    expect(r0.container.innerHTML).toBe("");
    r0.unmount();

    const r1 = render(<NotesDock useProjection={() => C.NANO_FLOW_PRESET_ID} />);
    expect(r1.container.innerHTML).toBe("");
    r1.unmount();

    const r2 = render(
      <NotesDock
        useProjection={() => C.NANO_FLOW_PRESET_ID}
        useSession={(sel) => sel({ sessionId: "" })}
      />,
    );
    expect(r2.container.innerHTML).toBe("");
    r2.unmount();

    // 非 nano-flow 预设隐藏且不发起任何请求
    const r3 = render(<NotesDock sessionId="s1" useProjection={() => "default"} />);
    expect(r3.container.innerHTML).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
    r3.unmount();

    // 使用 useSession 回退获取 sessionId 并渲染多状态 note + Tooltip
    const snap: C.NotesSnapshot = {
      planName: "2026-12-10-计划",
      planPath: "p",
      notes: [
        {
          name: "001-进行中任务",
          status: "in_progress",
          description: "描述一",
          nextStep: "跑单测",
        },
        {
          name: "002-阻塞任务",
          status: "blocked",
          description: "描述二",
          reason: "等待接口",
          nextStep: "联调",
        },
        { name: "003-待办任务", status: "pending", description: "描述三" },
      ],
    };
    fetchMock.mockResolvedValueOnce(jsonRes({ snapshot: snap }, 200, { etag: 'W/"v1"' }));

    const r4 = render(
      <NotesDock
        useProjection={() => C.NANO_FLOW_PRESET_ID}
        useSession={(sel) => sel({ sessionId: "sess-from-hook" })}
      />,
    );

    const panel = await screen.findByTestId("nano-flow-notes-panel");
    expect(panel).toBeTruthy();
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "api/toolkit/nano-flow/notes?sessionId=sess-from-hook",
    );
    expect(screen.getByText("1 进行中 · 1 阻塞 · 1 待处理")).toBeTruthy();
    expect(screen.getByText("001-进行中任务")).toBeTruthy();
    const titles = [...panel.querySelectorAll("[title]")].map((el) => el.getAttribute("title"));
    expect(titles).toEqual([
      "描述一\n下一步：跑单测",
      "描述二\n原因：等待接口\n下一步：联调",
      "描述三",
    ]);

    // 展开与收起
    const toggleBtn = screen.getByRole("button", { name: /Note/ });
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("收起")).toBeTruthy();
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("展开")).toBeTruthy();
    expect(screen.queryByText("001-进行中任务")).toBeNull();
    fireEvent.click(toggleBtn);
    expect(screen.getByText("001-进行中任务")).toBeTruthy();
    r4.unmount();

    // 空 notes 列表展示“全部完成”
    fetchMock.mockResolvedValueOnce(
      jsonRes({ snapshot: { planName: "p", planPath: "p", notes: [] } }),
    );
    const r5 = render(
      <NotesDock sessionId="s-empty" useProjection={() => C.NANO_FLOW_PRESET_ID} />,
    );
    expect(await screen.findByTestId("nano-flow-notes-empty")).toBeTruthy();
    r5.unmount();

    // ErrorBoundary 捕获内部渲染异常并静默降级为 null
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rErr = render(
      <NotesDock
        sessionId="s-crash"
        useProjection={() => {
          throw new Error("projection crashed");
        }}
      />,
    );
    expect(rErr.container.innerHTML).toBe("");
    rErr.unmount();
    errSpy.mockRestore();
  });

  it("轮询 1s 重试 3 次退避 5s、304 与相同指纹跳过重渲染、fetch 异常恢复与 visibilitychange 暂停/切回刷新", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    // 1. snapshot=null 时按 1s 重试 3 次，第 4 次起退避到 5s；随后返回数据、304、同指纹、网络失败
    const snap: C.NotesSnapshot = {
      planName: "p",
      planPath: "p",
      notes: [{ name: "001-a", status: "pending", description: "d" }],
    };
    const responses: Array<() => Promise<Response>> = [
      () => Promise.resolve(jsonRes({ snapshot: null })), // call 1 -> retry 1 (1s)
      () => Promise.resolve(jsonRes({ snapshot: null })), // call 2 -> retry 2 (1s)
      () => Promise.resolve(jsonRes({ snapshot: null })), // call 3 -> retry 3 (1s)
      () => Promise.resolve(jsonRes({ snapshot: null })), // call 4 -> backoff (5s)
      () => Promise.resolve(jsonRes({ snapshot: snap }, 200, { etag: 'W/"e1"' })), // call 5 -> renders + 5s
      () => Promise.resolve(new Response(null, { status: 304 })), // call 6 -> 304 + 5s
      () => Promise.resolve(jsonRes({ snapshot: snap }, 200, { etag: 'W/"e2"' })), // call 7 -> same fp, no re-render + 5s
      () => Promise.reject(new Error("net err")), // call 8 -> error + 5s
      () => Promise.resolve(new Response(null, { status: 304 })), // call 9 -> after visibility resume
    ];
    fetchMock.mockImplementation(() => {
      const next = responses.shift();
      return next ? next() : Promise.resolve(new Response(null, { status: 304 }));
    });

    let renderCount = 0;
    const useProj = () => {
      renderCount += 1;
      return C.NANO_FLOW_PRESET_ID;
    };

    const { unmount } = render(<NotesDock sessionId="s-poll" useProjection={useProj} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 3 次 1s 重试
    for (const expectedCalls of [2, 3, 4]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(expectedCalls);
    }

    // 第 4 次已达 3 次上限，1s 后不应触发，5s 后才触发第 5 次
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(screen.getByTestId("nano-flow-notes-panel")).toBeTruthy();
    const rendersAfterData = renderCount;

    // 5s 后第 6 次请求携带 If-None-Match 并收到 304，不触发重渲染
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(6);
    expect(
      (fetchMock.mock.calls[5]?.[1]?.headers as Record<string, string>)?.["if-none-match"],
    ).toBe('W/"e1"');
    expect(renderCount).toBe(rendersAfterData);

    // 5s 后第 7 次返回 200 但 snapshot JSON 指纹完全一致 -> 跳过 setSnap，不触发重渲染！
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(renderCount).toBe(rendersAfterData);

    // 5s 后第 8 次抛错，依然按 5s 续排轮询；先验证切后台暂停
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(8);

    // 切后台 -> 清掉 timer，过 20s 也不请求
    setDocHidden(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(20_000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(8);

    // 切回前台 -> 立即发起一次轮询
    setDocHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(9);
    unmount();

    // 2. 挂载时即处于 hidden 状态，不发起初始请求，直到切回可见
    fetchMock.mockClear();
    setDocHidden(true);
    render(<NotesDock sessionId="s-hidden" useProjection={() => C.NANO_FLOW_PRESET_ID} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(fetchMock).not.toHaveBeenCalled();

    setDocHidden(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
