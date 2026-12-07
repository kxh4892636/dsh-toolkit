import { createElement, useCallback, useEffect, useState, type FC, type ReactElement } from "react";
import {
  Button,
  IconChevronDownOutlineRegular,
  Switch,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { TOOL_IDS, type ToolkitToolInfo } from "../../contract.js";
import { describeHostError, fetchToolkitState, setToolEnabled } from "../host-api.js";
import { ensureToolkitStyles } from "../stylesheet.js";
import { NanoFlowSettingsForm } from "./settings-form.js";

const withPending = (
  current: ReadonlySet<string>,
  id: string,
  busy: boolean,
): ReadonlySet<string> => {
  const next = new Set(current);
  if (busy) next.add(id);
  else next.delete(id);
  return next;
};

interface ToolRowProps {
  readonly tool: ToolkitToolInfo;
  readonly busy: boolean;
  readonly onToggle: (enabled: boolean) => void;
  readonly settingsOpen?: boolean;
  readonly onToggleSettings?: () => void;
}

const ToolRow: FC<ToolRowProps> = (props: ToolRowProps): ReactElement => {
  const { tool, busy, onToggle, settingsOpen = false, onToggleSettings } = props;
  const showSettings = onToggleSettings !== undefined && tool.enabled;
  return createElement(
    "li",
    { className: "dshtk-row-card" },
    createElement(
      "div",
      { className: "dshtk-row-head" },
      createElement(
        "span",
        { className: "dshtk-row-identity" },
        createElement("span", { className: "dshtk-row-name" }, tool.title),
        createElement("code", { className: "dshtk-row-tag" }, tool.id),
      ),
      createElement(
        "span",
        { className: "dshtk-row-actions" },
        showSettings
          ? createElement(
              Tooltip,
              { label: "Nano Flow 设置", side: "top", portal: true },
              createElement(
                Button,
                {
                  variant: "ghost",
                  size: "sm",
                  "aria-label": "Nano Flow 设置",
                  "aria-expanded": settingsOpen,
                  onClick: onToggleSettings,
                },
                createElement(IconChevronDownOutlineRegular, { size: 14 }),
              ),
            )
          : null,
        createElement(Switch, {
          checked: tool.enabled,
          label: tool.title,
          disabled: busy,
          onChange: onToggle,
        }),
      ),
    ),
    createElement("p", { className: "dshtk-row-hint" }, tool.description),
    showSettings && settingsOpen
      ? createElement(
          "div",
          { className: "dshtk-settings-popover", role: "group", "aria-label": "Nano Flow 上限" },
          createElement(NanoFlowSettingsForm),
        )
      : null,
  );
};

/**
 * 侧边栏 `toolkit` 主面板：工具开关 + Nano Flow 上限设置。
 *
 * 结构与样式都按宿主设置页的 section/rowCard 来（见 stylesheet.ts），开关直接用
 * 宿主 `ui-primitives` 的 `Switch`。设置保存到宿主，nano-flow 插件下一次调用即生效。
 */
export const ToolkitPanel: FC = (): ReactElement => {
  const [tools, setTools] = useState<readonly ToolkitToolInfo[]>([]);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [settingsOpen, setSettingsOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    fetchToolkitState(controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setTools(next);
        setError(undefined);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(describeHostError(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return (): void => {
      controller.abort();
    };
  }, []);

  const toggle = useCallback((tool: ToolkitToolInfo, enabled: boolean): void => {
    if (tool.id === TOOL_IDS.nanoFlow && !enabled) setSettingsOpen(false);
    setPending((current) => withPending(current, tool.id, true));
    setToolEnabled(tool.id, enabled)
      .then((next) => {
        setTools(next);
        setError(undefined);
      })
      .catch((reason: unknown) => {
        setError(describeHostError(reason));
      })
      .finally(() => {
        setPending((current) => withPending(current, tool.id, false));
      });
  }, []);

  const toggleSettings = useCallback((): void => {
    setSettingsOpen((current) => !current);
  }, []);

  ensureToolkitStyles();
  return createElement(
    "div",
    { className: "dshtk-panel" },
    createElement(
      "div",
      { className: "dshtk-section" },
      createElement("h1", { className: "dshtk-title" }, "toolkit"),
      createElement(
        "p",
        { className: "dshtk-intro" },
        "工作区自研的工具集合。每个工具可以单独开关，开关状态保存在宿主侧，刷新与重启后保持。",
      ),
      error === undefined ? null : createElement("p", { className: "dshtk-notice" }, error),
      loading
        ? createElement("p", { className: "dshtk-row-hint" }, "正在读取工具状态…")
        : createElement(
            "ul",
            { className: "dshtk-rows" },
            ...tools.map((tool) =>
              createElement(ToolRow, {
                key: tool.id,
                tool,
                busy: pending.has(tool.id),
                onToggle: (enabled: boolean): void => {
                  toggle(tool, enabled);
                },
                ...(tool.id === TOOL_IDS.nanoFlow
                  ? { settingsOpen, onToggleSettings: toggleSettings }
                  : {}),
              }),
            ),
          ),
    ),
  );
};
