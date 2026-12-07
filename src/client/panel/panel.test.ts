// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_NANO_FLOW_SETTINGS, type ToolkitToolInfo } from "../../contract.js";
import { jsonResponse, mockToolkitFetch } from "../test-support.js";
import { ToolkitPanel } from "./panel.js";

const catalogTools = (nestedSkill: boolean, nanoFlow = false): readonly ToolkitToolInfo[] => [
  { id: "nested-skill", title: "嵌套 skill 发现", description: "desc", enabled: nestedSkill },
  { id: "nano-flow", title: "Nano Flow 预设", description: "desc", enabled: nanoFlow },
];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ToolkitPanel", () => {
  it("lists every tool with its switch", async () => {
    mockToolkitFetch({ tools: catalogTools(true) });
    render(createElement(ToolkitPanel));
    expect(await screen.findByText("嵌套 skill 发现")).toBeDefined();
    const switches = screen.getAllByRole("switch");
    expect(switches).toHaveLength(2);
    expect(switches[0]?.getAttribute("aria-checked")).toBe("true");
    expect(switches[1]?.getAttribute("aria-checked")).toBe("false");
  });

  it("renders the host settings-section structure with the tool id as a tag", async () => {
    mockToolkitFetch({ tools: catalogTools(true) });
    const { container } = render(createElement(ToolkitPanel));
    await screen.findByText("嵌套 skill 发现");
    expect(container.querySelector(".dshtk-panel .dshtk-section")).not.toBeNull();
    expect(container.querySelector("h1.dshtk-title")?.textContent).toBe("toolkit");
    expect(container.querySelectorAll("li.dshtk-row-card")).toHaveLength(2);
    expect(container.querySelector("code.dshtk-row-tag")?.textContent).toBe("nested-skill");
    expect(container.querySelector(".dshtk-row-actions button[role='switch']")).not.toBeNull();
    const stylesheet = document.querySelector(
      'style[data-plugin-css="@kxh4892636/dsh-toolkit/toolkit.css"]',
    );
    expect(stylesheet?.textContent).toContain(".dshtk-row-card");
    expect(stylesheet?.textContent).toContain("--dsw-alias-settings-card-fill");
  });

  it("toggles a tool through the host route", async () => {
    const { statePosts } = mockToolkitFetch({ tools: catalogTools(true) });
    render(createElement(ToolkitPanel));
    const switches = await screen.findAllByRole("switch");
    fireEvent.click(switches[0] as HTMLElement);
    await waitFor(() => {
      expect(switches[0]?.getAttribute("aria-checked")).toBe("false");
    });
    expect(statePosts).toEqual([{ id: "nested-skill", enabled: false }]);
  });

  it("tracks concurrent toggles per tool id without prematurely re-enabling others", async () => {
    const resolvers = new Map<string, (response: Response) => void>();
    mockToolkitFetch({
      tools: catalogTools(true, false),
      onPostState: (request) =>
        new Promise<Response>((resolve) => {
          resolvers.set(request.id, resolve);
        }),
    });
    render(createElement(ToolkitPanel));
    const switches = (await screen.findAllByRole("switch")) as HTMLButtonElement[];
    fireEvent.click(switches[0] as HTMLElement);
    fireEvent.click(switches[1] as HTMLElement);
    expect(switches[0]?.disabled).toBe(true);
    expect(switches[1]?.disabled).toBe(true);

    resolvers.get("nested-skill")?.(jsonResponse({ tools: catalogTools(false, false) }));
    await waitFor(() => expect(switches[0]?.disabled).toBe(false));
    expect(switches[1]?.disabled).toBe(true);

    resolvers.get("nano-flow")?.(jsonResponse({ tools: catalogTools(false, true) }));
    await waitFor(() => expect(switches[1]?.disabled).toBe(false));
  });

  it("shows the host error and keeps the previous state", async () => {
    mockToolkitFetch({
      tools: catalogTools(true),
      onPostState: () => jsonResponse({ error: "internal", message: "炸了" }, 500),
    });
    render(createElement(ToolkitPanel));
    const switches = await screen.findAllByRole("switch");
    fireEvent.click(switches[0] as HTMLElement);
    expect(await screen.findByText(/操作失败：炸了/u)).toBeDefined();
    expect(switches[0]?.getAttribute("aria-checked")).toBe("true");
  });

  it("reports a catalog that cannot be loaded", async () => {
    mockToolkitFetch({ onGetState: () => jsonResponse({}, 500) });
    render(createElement(ToolkitPanel));
    expect(await screen.findByText(/操作失败/u)).toBeDefined();
  });

  it("shows the settings dropdown only when the Nano Flow switch is on", async () => {
    const { settingsPosts } = mockToolkitFetch({ tools: catalogTools(true, true) });
    render(createElement(ToolkitPanel));
    const toggle = await screen.findByRole("button", { name: "Nano Flow 设置" });
    expect(screen.queryByLabelText("spec.md KB")).toBeNull();
    fireEvent.click(toggle);
    const spec = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    expect(spec.value).toBe(String(DEFAULT_NANO_FLOW_SETTINGS.specMaxBytes / 1024));
    fireEvent.change(spec, { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(settingsPosts).toHaveLength(1));
    expect((settingsPosts[0] as { patch: { specMaxBytes: number } }).patch.specMaxBytes).toBe(2048);
  });

  it("shows an error instead of hanging on loading and retries when reopened", async () => {
    let attempts = 0;
    mockToolkitFetch({
      tools: catalogTools(true, true),
      onGetSettings: () => {
        attempts += 1;
        return attempts === 1
          ? jsonResponse({ error: "io", message: "读盘失败" }, 500)
          : jsonResponse({ settings: DEFAULT_NANO_FLOW_SETTINGS });
      },
    });
    render(createElement(ToolkitPanel));
    const toggle = await screen.findByRole("button", { name: "Nano Flow 设置" });
    fireEvent.click(toggle);
    expect(await screen.findByText(/操作失败：读盘失败/u)).toBeDefined();
    expect(screen.queryByText("正在读取设置…")).toBeNull();

    // 收起再展开会重新拉取，不残留上一次失败状态。
    fireEvent.click(toggle);
    fireEvent.click(toggle);
    const spec = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    expect(spec.value).toBe(String(DEFAULT_NANO_FLOW_SETTINGS.specMaxBytes / 1024));
    expect(attempts).toBe(2);
  });

  it("rejects non-numeric field input without posting to the host", async () => {
    const { settingsPosts } = mockToolkitFetch({ tools: catalogTools(true, true) });
    render(createElement(ToolkitPanel));
    fireEvent.click(await screen.findByRole("button", { name: "Nano Flow 设置" }));
    const spec = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    fireEvent.change(spec, { target: { value: "abc" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("spec.md 必须是数字")).toBeDefined();
    expect(settingsPosts).toHaveLength(0);
  });

  it("shows an error when saving settings fails", async () => {
    mockToolkitFetch({
      tools: catalogTools(true, true),
      onPostSettings: () => jsonResponse({ error: "write", message: "写盘失败" }, 500),
    });
    render(createElement(ToolkitPanel));
    fireEvent.click(await screen.findByRole("button", { name: "Nano Flow 设置" }));
    await screen.findByLabelText("spec.md KB");
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText(/操作失败：写盘失败/u)).toBeDefined();
  });

  it("collapses the settings popover automatically when Nano Flow is switched off", async () => {
    mockToolkitFetch({ tools: catalogTools(true, true) });
    render(createElement(ToolkitPanel));
    fireEvent.click(await screen.findByRole("button", { name: "Nano Flow 设置" }));
    await screen.findByLabelText("spec.md KB");
    const nanoFlowSwitch = screen.getByRole("switch", { name: "Nano Flow 预设" });
    fireEvent.click(nanoFlowSwitch);
    await waitFor(() => {
      expect(screen.queryByLabelText("spec.md KB")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "Nano Flow 设置" })).toBeNull();
  });

  it("keeps the rotation threshold decimal and accepts thousands separators", async () => {
    const { settingsPosts } = mockToolkitFetch({ tools: catalogTools(true, true) });
    render(createElement(ToolkitPanel));
    fireEvent.click(await screen.findByRole("button", { name: "Nano Flow 设置" }));
    const rotate = (await screen.findByLabelText("轮转阈值 比例")) as HTMLInputElement;
    expect(rotate.value).toBe(String(DEFAULT_NANO_FLOW_SETTINGS.rotateAt));
    fireEvent.change(rotate, { target: { value: "0.7" } });
    const spec = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    fireEvent.change(spec, { target: { value: "1,000" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() => expect(settingsPosts).toHaveLength(1));
    const patch = (settingsPosts[0] as { patch: { rotateAt: number; specMaxBytes: number } }).patch;
    expect(patch.rotateAt).toBe(0.7);
    expect(patch.specMaxBytes).toBe(1024000);
  });

  it("restores every field to the defaults without writing the host", async () => {
    const { settingsPosts } = mockToolkitFetch({ tools: catalogTools(true, true) });
    render(createElement(ToolkitPanel));
    fireEvent.click(await screen.findByRole("button", { name: "Nano Flow 设置" }));
    const spec = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    const rotate = (await screen.findByLabelText("轮转阈值 比例")) as HTMLInputElement;
    fireEvent.change(spec, { target: { value: "2" } });
    fireEvent.change(rotate, { target: { value: "0.7" } });
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(spec.value).toBe(String(DEFAULT_NANO_FLOW_SETTINGS.specMaxBytes / 1024));
    expect(rotate.value).toBe(String(DEFAULT_NANO_FLOW_SETTINGS.rotateAt));
    expect((screen.getByLabelText("描述字数 字") as HTMLInputElement).value).toBe(
      String(DEFAULT_NANO_FLOW_SETTINGS.noteDescriptionMaxChars),
    );
    expect((screen.getByLabelText("Plan note 数 条") as HTMLInputElement).value).toBe(
      String(DEFAULT_NANO_FLOW_SETTINGS.planMaxNotes),
    );
    expect(settingsPosts).toHaveLength(0);
  });

  it("restores one field from its in-field icon and keeps the other drafts", async () => {
    const { settingsPosts } = mockToolkitFetch({ tools: catalogTools(true, true) });
    render(createElement(ToolkitPanel));
    fireEvent.click(await screen.findByRole("button", { name: "Nano Flow 设置" }));
    const spec = (await screen.findByLabelText("spec.md KB")) as HTMLInputElement;
    const rotate = (await screen.findByLabelText("轮转阈值 比例")) as HTMLInputElement;
    fireEvent.change(spec, { target: { value: "2" } });
    fireEvent.change(rotate, { target: { value: "0.7" } });
    fireEvent.click(screen.getByRole("button", { name: "恢复默认：spec.md" }));
    expect(spec.value).toBe(String(DEFAULT_NANO_FLOW_SETTINGS.specMaxBytes / 1024));
    expect(rotate.value).toBe("0.7");
    expect(settingsPosts).toHaveLength(0);
  });

  it("hides the settings toggle when Nano Flow is off", async () => {
    mockToolkitFetch({ tools: catalogTools(true, false) });
    render(createElement(ToolkitPanel));
    await screen.findByText("Nano Flow 预设");
    expect(screen.queryByRole("button", { name: "Nano Flow 设置" })).toBeNull();
  });
});
