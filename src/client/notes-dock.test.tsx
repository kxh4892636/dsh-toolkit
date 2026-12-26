// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";

import { NotesDock } from "./notes-dock.js";
const jsonRes = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const setDocHidden = (hidden: boolean): void => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
};

beforeEach(() => {
  setDocHidden(false);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("client/notes-dock", () => {
  it("非 nano-flow / 空会话隐藏、会话切换、Tooltip、空态、展开收起与 ErrorBoundary 兜底", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const r2 = render(<NotesDock sessionId="" useProjection={() => C.NANO_FLOW_PRESET_ID} />);
    expect(r2.container.innerHTML).toBe("");
    r2.unmount();

    // 非 nano-flow 预设隐藏且不发起任何请求
    const r3 = render(<NotesDock sessionId="s1" useProjection={() => "default"} />);
    expect(r3.container.innerHTML).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
    r3.unmount();

    // 渲染多状态 note + Tooltip
    const snap: C.NotesSnapshot = {
      planTitle: "面板展示计划标题",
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
      <NotesDock useProjection={() => C.NANO_FLOW_PRESET_ID} sessionId="session-1" />,
    );

    const panel = await screen.findByTestId("nano-flow-notes-panel");
    expect(panel).toBeTruthy();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("api/toolkit/nano-flow/notes?sessionId=session-1");
    expect(screen.getByText("1 进行中 · 1 阻塞 · 1 待处理")).toBeTruthy();
    expect(screen.getByText("001-进行中任务")).toBeTruthy();
    const titles = [...panel.querySelectorAll("li [title]")].map((el) => el.getAttribute("title"));
    expect(titles).toEqual([
      "描述一\n下一步：跑单测",
      "描述二\n原因：等待接口\n下一步：联调",
      "描述三",
    ]);

    // 展开与收起
    const toggleBtn = screen.getByRole("button", { name: /^面板展示计划标题/ });
    expect(toggleBtn.textContent).not.toContain("Note");
    expect(screen.getByText("面板展示计划标题").getAttribute("title")).toBe(snap.planTitle);
    expect(toggleBtn.textContent).not.toContain(snap.planName);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("收起")).toBeTruthy();
    fireEvent.click(toggleBtn);
    expect(toggleBtn.getAttribute("aria-expanded")).toBe("false");
    expect(toggleBtn.textContent).toContain(snap.planTitle);
    expect(screen.getByText("展开")).toBeTruthy();
    expect(screen.queryByText("001-进行中任务")).toBeNull();
    fireEvent.click(toggleBtn);
    expect(screen.getByText("001-进行中任务")).toBeTruthy();

    // 切到旧快照时回退到目录名，空 notes 列表展示“全部完成”
    fetchMock.mockResolvedValueOnce(
      jsonRes({ snapshot: { planName: "2026-12-11-旧计划", planPath: "p", notes: [] } }),
    );
    r4.rerender(<NotesDock sessionId="s-empty" useProjection={() => C.NANO_FLOW_PRESET_ID} />);
    expect(await screen.findByTestId("nano-flow-notes-empty")).toBeTruthy();
    expect(screen.getByText("2026-12-11-旧计划")).toBeTruthy();
    expect(screen.queryByText("面板展示计划标题")).toBeNull();
    expect(screen.queryByText("001-进行中任务")).toBeNull();
    r4.unmount();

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
      planTitle: "原标题",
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

    expect(screen.queryByTestId("nano-flow-notes-panel")).toBeNull();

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

    // 同一会话的 Note 不变，改标题和换绑仍应刷新标头
    const header = screen.getByRole("button", { name: /^原标题/ });
    for (const snapshot of [
      { ...snap, planTitle: "修改后标题" },
      { ...snap, planName: "q", planPath: "q", planTitle: "换绑后标题" },
    ]) {
      fetchMock.mockResolvedValueOnce(jsonRes({ snapshot }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(header.textContent).toContain(snapshot.planTitle);
    }
    expect(header.textContent).not.toContain("修改后标题");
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
