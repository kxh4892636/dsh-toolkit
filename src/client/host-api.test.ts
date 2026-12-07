import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_NANO_FLOW_SETTINGS, type ToolkitToolInfo } from "../contract.js";
import {
  describeHostError,
  fetchNanoFlowNotes,
  fetchNanoFlowSettings,
  fetchToolkitState,
  HostApiError,
  saveNanoFlowSettings,
  setToolEnabled,
} from "./host-api.js";
import { jsonResponse } from "./test-support.js";

const tool = (id: string, enabled: boolean): ToolkitToolInfo => ({
  id,
  title: id,
  description: `${id} tool`,
  enabled,
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("host api", () => {
  it("reads the catalog from a document-relative route", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ tools: [tool("nested-skill", true)] }));
    vi.stubGlobal("fetch", fetchMock);
    const tools = await fetchToolkitState();
    expect(tools).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledWith("api/toolkit/state", expect.anything());
  });

  it("posts a toggle as JSON", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ tools: [tool("nano-flow", false)] }));
    vi.stubGlobal("fetch", fetchMock);
    const tools = await setToolEnabled("nano-flow", false);
    expect(tools[0]?.enabled).toBe(false);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"id":"nano-flow","enabled":false}');
  });

  it("reads and saves nano-flow settings", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ settings: DEFAULT_NANO_FLOW_SETTINGS }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchNanoFlowSettings()).resolves.toEqual(DEFAULT_NANO_FLOW_SETTINGS);
    expect(fetchMock).toHaveBeenCalledWith("api/toolkit/nano-flow", expect.anything());

    const updated = { ...DEFAULT_NANO_FLOW_SETTINGS, rotateAt: 0.7 };
    const saveMock = vi.fn(async () => jsonResponse({ settings: updated }));
    vi.stubGlobal("fetch", saveMock);
    await expect(saveNanoFlowSettings({ rotateAt: 0.7 })).resolves.toEqual(updated);
    const [target, init] = saveMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(target).toBe("api/toolkit/nano-flow");
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"patch":{"rotateAt":0.7}}');
  });

  it("rejects malformed nano-flow settings payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ settings: null })),
    );
    await expect(fetchNanoFlowSettings()).rejects.toMatchObject({ code: "invalid-response" });

    const { rotateAt: _omitted, ...incomplete } = DEFAULT_NANO_FLOW_SETTINGS;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ settings: incomplete })),
    );
    await expect(saveNanoFlowSettings({ rotateAt: 0.6 })).rejects.toMatchObject({
      code: "invalid-response",
    });
  });

  it("reads the nano-flow notes snapshot with an encoded session id", async () => {
    const snapshot = {
      planName: "2026-11-08-演示",
      planPath: ".agents/domains/dsh/plans/active/2026-11-08-演示",
      notes: [
        { name: "001-第一个", status: "pending", description: "概述" },
        {
          name: "002-阻塞",
          status: "blocked",
          description: "卡住的概述",
          reason: "等待用户验收",
          nextStep: "重启后确认",
        },
      ],
    };
    const fetchMock = vi.fn(async () => jsonResponse({ snapshot }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(fetchNanoFlowNotes("session a/b")).resolves.toEqual(snapshot);
    const [target] = fetchMock.mock.calls[0] as unknown as [string];
    expect(target).toBe("api/toolkit/nano-flow/notes?sessionId=session%20a%2Fb");
  });

  it("treats explicit null notes snapshot as empty and rejects malformed payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ snapshot: null })),
    );
    await expect(fetchNanoFlowNotes("s1")).resolves.toBeNull();

    for (const badBody of [
      {},
      "oops",
      { snapshot: "not-an-object" },
      { snapshot: [] },
      {
        snapshot: {
          planName: "p",
          planPath: "p",
          notes: [{ name: "n", status: "unknown", description: "d" }],
        },
      },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => jsonResponse(badBody)),
      );
      await expect(fetchNanoFlowNotes("s1")).rejects.toMatchObject({ code: "invalid-response" });
    }
  });

  it("drops a non-string reason or next step instead of failing the snapshot", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({
          snapshot: {
            planName: "p",
            planPath: "p",
            notes: [{ name: "n", status: "blocked", description: "d", reason: 42, nextStep: null }],
          },
        }),
      ),
    );
    await expect(fetchNanoFlowNotes("s1")).resolves.toEqual({
      planName: "p",
      planPath: "p",
      notes: [{ name: "n", status: "blocked", description: "d" }],
    });
  });

  it("surfaces host error bodies and formats readable messages", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: "unknown-tool", message: "nope" }, 400)),
    );
    await expect(setToolEnabled("nope", true)).rejects.toMatchObject({
      code: "unknown-tool",
      status: 400,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("boom", { status: 502 })),
    );
    await expect(fetchToolkitState()).rejects.toBeInstanceOf(HostApiError);
    expect(describeHostError(new HostApiError("bad", "炸了", 500))).toBe("操作失败：炸了");
    expect(describeHostError("network down")).toBe("操作失败：network down");
  });

  it("rejects payloads that do not match the catalog shape", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ tools: "nope" })),
    );
    await expect(fetchToolkitState()).rejects.toMatchObject({ code: "invalid-response" });
  });
});
