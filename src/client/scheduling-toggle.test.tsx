// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import * as C from "../contract.js";
import { SchedulingToggle } from "./scheduling-toggle.js";

const jsonRes = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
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

const panel = (sid: string) => (
  <SchedulingToggle sessionId={sid} useProjection={() => C.NANO_FLOW_PRESET_ID} />
);
const checkbox = (): HTMLInputElement =>
  screen.getByRole("checkbox", { name: "调度模式" }) as HTMLInputElement;
const schedulingUrl = (sid: string): string =>
  "api/toolkit/nano-flow/scheduling?sessionId=" + encodeURIComponent(sid);
const requestUrl = (input: Parameters<typeof fetch>[0]): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("client/scheduling-toggle", () => {
  it("非 nano-flow 或空会话隐藏且不请求设置", () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const empty = render(
      <SchedulingToggle sessionId="" useProjection={() => C.NANO_FLOW_PRESET_ID} />,
    );
    expect(empty.container.innerHTML).toBe("");
    empty.unmount();

    const other = render(<SchedulingToggle sessionId="s1" useProjection={() => "standard"} />);
    expect(other.container.innerHTML).toBe("");
    other.unmount();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("读取持久化状态、点击保存时禁用、保存后刷新重新读取与失败保留旧值", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);

    const load = deferred<Response>();
    fetchMock.mockReturnValueOnce(load.promise);
    const first = render(panel("s1"));
    const cb = checkbox();
    expect(cb.type).toBe("checkbox");
    expect(cb.disabled).toBe(true);
    expect(cb.checked).toBe(false);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(schedulingUrl("s1"));
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("GET");

    load.resolve(jsonRes({ schedulingMode: true }));
    await waitFor(() => expect(cb.checked).toBe(true));
    expect(cb.disabled).toBe(false);
    cb.focus();
    expect(document.activeElement).toBe(cb);

    const save = deferred<Response>();
    fetchMock.mockReturnValueOnce(save.promise);
    fireEvent.click(cb);
    await waitFor(() => expect(cb.disabled).toBe(true));
    const saveCall = fetchMock.mock.calls.at(-1);
    expect(saveCall?.[0]).toBe(schedulingUrl("s1"));
    expect(saveCall?.[1]?.method).toBe("POST");
    expect(JSON.parse(saveCall?.[1]?.body as string)).toEqual({
      sessionId: "s1",
      schedulingMode: false,
    });
    save.resolve(jsonRes({ schedulingMode: false }));
    await waitFor(() => expect(cb.checked).toBe(false));
    expect(cb.disabled).toBe(false);

    fetchMock.mockResolvedValueOnce(jsonRes({ message: "save failed" }, 500));
    fireEvent.click(cb);
    await waitFor(() => {
      expect(cb.disabled).toBe(false);
    });
    const saveError = screen.getByRole("status");
    expect(saveError.textContent).toBe("操作失败：save failed");
    expect(saveError.getAttribute("aria-live")).toBe("polite");
    expect(cb.checked).toBe(false);

    fetchMock.mockResolvedValueOnce(jsonRes({ schedulingMode: true }));
    fireEvent.click(cb);
    await waitFor(() => expect(cb.checked).toBe(true));
    expect(screen.getByRole("status").textContent).toBe("");

    first.unmount();
    fetchMock.mockResolvedValueOnce(jsonRes({ schedulingMode: true }));
    render(panel("s1"));
    const again = checkbox();
    await waitFor(() => expect(again.checked).toBe(true));
    expect(again.disabled).toBe(false);
  });

  it("读取设置失败时保持默认关闭、显示错误并允许后续操作", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(jsonRes({ message: "load failed" }, 500));
    render(panel("s1"));
    const cb = checkbox();
    await waitFor(() => expect(cb.disabled).toBe(false));
    const loadError = screen.getByRole("status");
    expect(loadError.textContent).toBe("操作失败：load failed");
    expect(loadError.getAttribute("aria-live")).toBe("polite");
    expect(cb.checked).toBe(false);
  });

  it("A/B 独立加载保存，切换回 A 恢复自己的选中态", async () => {
    const modes = new Map<string, boolean>([
      ["a", true],
      ["b", false],
    ]);
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const sid = new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId")!;
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as C.NanoFlowSchedulingRequest;
        modes.set(body.sessionId, body.schedulingMode);
        return jsonRes({ schedulingMode: body.schedulingMode });
      }
      return jsonRes({ schedulingMode: modes.get(sid) === true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(panel("a"));
    await waitFor(() => expect(checkbox().checked).toBe(true));
    view.rerender(panel("b"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);

    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().checked).toBe(true));
    expect(modes.get("a")).toBe(true);
    expect(modes.get("b")).toBe(true);

    view.rerender(panel("a"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(true);
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().checked).toBe(false));
    expect(modes.get("a")).toBe(false);
    expect(modes.get("b")).toBe(true);

    view.rerender(panel("b"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(true);
    view.rerender(panel("new"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
    expect(
      fetchMock.mock.calls.map(([input]) =>
        new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId"),
      ),
    ).toEqual(["a", "b", "b", "a", "a", "b", "new"]);
  });

  it("切换会话时忽略迟到的 A 读取响应并中止 A 请求", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    const loadA = deferred<Response>();
    const loadB = deferred<Response>();
    fetchMock.mockReturnValueOnce(loadA.promise).mockReturnValueOnce(loadB.promise);

    const view = render(panel("a"));
    expect(checkbox().disabled).toBe(true);
    expect(checkbox().checked).toBe(false);
    const signalA = fetchMock.mock.calls[0]?.[1]?.signal as AbortSignal;
    view.rerender(panel("b"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(signalA.aborted).toBe(true);
    expect(fetchMock.mock.calls[1]?.[0]).toBe(schedulingUrl("b"));
    expect(checkbox().disabled).toBe(true);
    expect(checkbox().checked).toBe(false);

    await act(async () => {
      loadA.resolve(jsonRes({ schedulingMode: true }));
      await loadA.promise;
    });
    expect(checkbox().disabled).toBe(true);
    expect(checkbox().checked).toBe(false);

    loadB.resolve(jsonRes({ schedulingMode: false }));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
  });

  it("切换会话不中止 A 的保存，迟到的 A 响应不改写 B，切回 A 读取已落盘值", async () => {
    const modes = new Map<string, boolean>([
      ["a", true],
      ["b", false],
    ]);
    const saveA = deferred<Response>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const sid = new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId")!;
      if (init?.method === "POST") {
        expect(sid).toBe("a");
        return saveA.promise;
      }
      return jsonRes({ schedulingMode: modes.get(sid) === true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(panel("a"));
    await waitFor(() => expect(checkbox().checked).toBe(true));
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().disabled).toBe(true));
    const saveCall = fetchMock.mock.calls.find((call) => call[1]?.method === "POST");
    expect(saveCall?.[1]?.signal).toBeUndefined();

    view.rerender(panel("b"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(saveCall?.[1]?.signal).toBeUndefined();
    expect(checkbox().checked).toBe(false);
    modes.set("a", false);
    await act(async () => {
      saveA.resolve(jsonRes({ schedulingMode: false }));
      await saveA.promise;
    });
    expect(checkbox().disabled).toBe(false);
    expect(checkbox().checked).toBe(false);
    expect(modes.get("b")).toBe(false);

    view.rerender(panel("a"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
  });

  it("A→B→A：切回等待 A 的在途保存，不读旧值且不阻塞 B", async () => {
    const modes = new Map<string, boolean>([
      ["a", true],
      ["b", false],
    ]);
    const pendingA = deferred<void>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const sid = new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId")!;
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as C.NanoFlowSchedulingRequest;
        if (sid === "a") {
          await pendingA.promise;
          modes.set(body.sessionId, body.schedulingMode);
          return jsonRes({ schedulingMode: body.schedulingMode });
        }
        modes.set(body.sessionId, body.schedulingMode);
        return jsonRes({ schedulingMode: body.schedulingMode });
      }
      return jsonRes({ schedulingMode: modes.get(sid) === true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const aGets = () =>
      fetchMock.mock.calls.filter(
        ([input, init]) => requestUrl(input) === schedulingUrl("a") && init?.method === "GET",
      );

    const view = render(panel("a"));
    await waitFor(() => expect(checkbox().checked).toBe(true));
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().disabled).toBe(true));
    expect(modes.get("a")).toBe(true);

    view.rerender(panel("b"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().checked).toBe(true));
    expect(modes.get("b")).toBe(true);

    view.rerender(panel("a"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(checkbox().disabled).toBe(true);
    expect(aGets()).toHaveLength(1);

    await act(async () => {
      pendingA.resolve();
      await pendingA.promise;
    });
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
    expect(modes.get("a")).toBe(false);
    expect(modes.get("b")).toBe(true);
    expect(aGets()).toHaveLength(2);
  });

  it("A 保存挂起时真实卸载重挂载仍等待同一保存，完成后清理", async () => {
    const modes = new Map<string, boolean>([["a", true]]);
    const pendingA = deferred<void>();
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const sid = new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId")!;
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as C.NanoFlowSchedulingRequest;
        await pendingA.promise;
        modes.set(body.sessionId, body.schedulingMode);
        return jsonRes({ schedulingMode: body.schedulingMode });
      }
      return jsonRes({ schedulingMode: modes.get(sid) === true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const aGets = () =>
      fetchMock.mock.calls.filter(
        ([input, init]) => requestUrl(input) === schedulingUrl("a") && init?.method === "GET",
      );

    const first = render(panel("a"));
    await waitFor(() => expect(checkbox().checked).toBe(true));
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().disabled).toBe(true));
    first.unmount();

    const second = render(panel("a"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(checkbox().disabled).toBe(true);
    expect(aGets()).toHaveLength(1);
    expect(modes.get("a")).toBe(true);

    await act(async () => {
      pendingA.resolve();
      await pendingA.promise;
    });
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
    second.unmount();

    render(panel("a"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
    expect(aGets()).toHaveLength(3);
  });

  it("A 保存挂起后卸载重挂载，失败回读旧值并可重试，在途项已清理", async () => {
    const modes = new Map<string, boolean>([["a", true]]);
    const firstAttempt = deferred<void>();
    let posts = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const sid = new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId")!;
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as C.NanoFlowSchedulingRequest;
        posts += 1;
        if (posts === 1) {
          await firstAttempt.promise;
          return jsonRes({ message: "save failed" }, 500);
        }
        modes.set(body.sessionId, body.schedulingMode);
        return jsonRes({ schedulingMode: body.schedulingMode });
      }
      return jsonRes({ schedulingMode: modes.get(sid) === true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(panel("a"));
    await waitFor(() => expect(checkbox().checked).toBe(true));
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().disabled).toBe(true));
    first.unmount();

    const second = render(panel("a"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(checkbox().disabled).toBe(true);
    await act(async () => {
      firstAttempt.resolve();
      await firstAttempt.promise;
    });
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("操作失败：save failed");
    expect(modes.get("a")).toBe(true);

    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().checked).toBe(false));
    expect(checkbox().disabled).toBe(false);
    expect(posts).toBe(2);
    expect(modes.get("a")).toBe(false);
    expect(screen.getByRole("status").textContent).toBe("");
    second.unmount();

    render(panel("a"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
  });

  it("A 保存离场后失败不阻塞 B，切回 A 回读旧值并可重试", async () => {
    const modes = new Map<string, boolean>([
      ["a", true],
      ["b", false],
    ]);
    const pendingA = deferred<void>();
    let posts = 0;
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const sid = new URL(requestUrl(input), "http://localhost").searchParams.get("sessionId")!;
      if (init?.method === "POST") {
        const body = JSON.parse(init.body as string) as C.NanoFlowSchedulingRequest;
        posts += 1;
        if (posts === 1) {
          await pendingA.promise;
          return jsonRes({ message: "save while away failed" }, 500);
        }
        modes.set(body.sessionId, body.schedulingMode);
        return jsonRes({ schedulingMode: body.schedulingMode });
      }
      return jsonRes({ schedulingMode: modes.get(sid) === true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const view = render(panel("a"));
    await waitFor(() => expect(checkbox().checked).toBe(true));
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().disabled).toBe(true));
    view.rerender(panel("b"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(false);
    await act(async () => {
      pendingA.resolve();
      await pendingA.promise;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(checkbox().disabled).toBe(false);
    expect(checkbox().checked).toBe(false);
    expect(modes.get("a")).toBe(true);

    view.rerender(panel("a"));
    await waitFor(() => expect(checkbox().disabled).toBe(false));
    expect(checkbox().checked).toBe(true);
    expect(screen.getByRole("status").textContent).toBe("");
    fireEvent.click(checkbox());
    await waitFor(() => expect(checkbox().checked).toBe(false));
    expect(checkbox().disabled).toBe(false);
    expect(posts).toBe(2);
    expect(modes.get("a")).toBe(false);
    expect(modes.get("b")).toBe(false);
  });
});
