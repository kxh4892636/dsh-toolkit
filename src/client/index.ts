import { PANEL_ID, PANEL_LABEL } from "../contract.js";
import type { ClientContext } from "./contract.js";
import { NotesDock } from "./notes/notes-dock.js";
import { ToolkitPanelIcon } from "./panel/panel-icon.js";
import { ToolkitPanel } from "./panel/panel.js";

/** 客户端半只硬依赖 slot 服务。 */
export const inject = ["slots"];

/**
 * 客户端插件体：注册侧边栏入口、toolkit 面板与输入框上方的 Note 面板。
 * @param ctx - 客户端根上下文。
 */
export const apply = (ctx: ClientContext): void => {
  ctx.slots.inject("sidebar.panellist", () =>
    ctx.slots.register(
      { name: "sidebar.panellist", id: PANEL_ID, order: 30, label: PANEL_LABEL },
      ToolkitPanelIcon,
    ),
  );
  ctx.slots.inject("main", () => ctx.slots.register({ name: "main", key: PANEL_ID }, ToolkitPanel));
  ctx.slots.inject("conversation.input.dock", () =>
    ctx.slots.register(
      {
        name: "conversation.input.dock",
        id: "nano-flow-notes",
        order: 5,
      },
      NotesDock,
    ),
  );
};
