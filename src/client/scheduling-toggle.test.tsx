// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    const first = render(
      <SchedulingToggle sessionId="s1" useProjection={() => C.NANO_FLOW_PRESET_ID} />,
    );
    const cb = screen.getByRole("checkbox", { name: "调度模式" }) as HTMLInputElement;
    expect(cb.type).toBe("checkbox");
    expect(cb.disabled).toBe(true);
    expect(cb.checked).toBe(false);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("api/toolkit/nano-flow");
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe("GET");

    load.resolve(jsonRes({ settings: { ...C.DEFAULT_NANO_FLOW_SETTINGS, schedulingMode: true } }));
    await waitFor(() => expect(cb.checked).toBe(true));
    expect(cb.disabled).toBe(false);
    cb.focus();
    expect(document.activeElement).toBe(cb);

    const save = deferred<Response>();
    fetchMock.mockReturnValueOnce(save.promise);
    fireEvent.click(cb);
    await waitFor(() => expect(cb.disabled).toBe(true));
    const saveCall = fetchMock.mock.calls.at(-1);
    expect(saveCall?.[0]).toBe("api/toolkit/nano-flow");
    expect(saveCall?.[1]?.method).toBe("POST");
    expect(JSON.parse(saveCall?.[1]?.body as string)).toEqual({
      patch: { schedulingMode: false },
    });
    save.resolve(jsonRes({ settings: { ...C.DEFAULT_NANO_FLOW_SETTINGS, schedulingMode: false } }));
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

    fetchMock.mockResolvedValueOnce(
      jsonRes({ settings: { ...C.DEFAULT_NANO_FLOW_SETTINGS, schedulingMode: true } }),
    );
    fireEvent.click(cb);
    await waitFor(() => expect(cb.checked).toBe(true));
    expect(screen.getByRole("status").textContent).toBe("");

    first.unmount();
    fetchMock.mockResolvedValueOnce(
      jsonRes({ settings: { ...C.DEFAULT_NANO_FLOW_SETTINGS, schedulingMode: true } }),
    );
    render(<SchedulingToggle sessionId="s1" useProjection={() => C.NANO_FLOW_PRESET_ID} />);
    const again = (await screen.findByRole("checkbox", { name: "调度模式" })) as HTMLInputElement;
    await waitFor(() => expect(again.checked).toBe(true));
    expect(again.disabled).toBe(false);
  });

  it("读取设置失败时保持默认关闭、显示错误并允许后续操作", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", fetchMock);
    fetchMock.mockResolvedValueOnce(jsonRes({ message: "load failed" }, 500));
    render(<SchedulingToggle sessionId="s1" useProjection={() => C.NANO_FLOW_PRESET_ID} />);
    const cb = (await screen.findByRole("checkbox", { name: "调度模式" })) as HTMLInputElement;
    await waitFor(() => {
      expect(cb.disabled).toBe(false);
    });
    const loadError = screen.getByRole("status");
    expect(loadError.textContent).toBe("操作失败：load failed");
    expect(loadError.getAttribute("aria-live")).toBe("polite");
    expect(cb.checked).toBe(false);
  });
});
