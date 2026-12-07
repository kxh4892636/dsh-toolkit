import {
  Component,
  createElement,
  useState,
  type ComponentType,
  type FC,
  type ReactElement,
  type ReactNode,
} from "react";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import { NANO_FLOW_PRESET_ID, type PanelNote, type PanelNoteStatus } from "../../contract.js";
import { ensureToolkitStyles } from "../stylesheet.js";
import { useNotesSnapshot } from "./use-notes-snapshot.js";

/** `conversation.input.dock` 会话插槽的标准 props（只声明本组件用到的）。 */
interface NotesDockProps {
  /** 当前会话 id；标准 session 插槽会传入。 */
  readonly sessionId?: string;
  /** 预设投影读取函数；标准 session 插槽会传入。 */
  readonly useProjection?: (key: string) => unknown;
  /** 会话快照选择器；`sessionId` 缺席时用它兜底取 id。 */
  readonly useSession?: <S>(selector: (snapshot: NotesSessionSnapshot) => S) => S;
}

/** 只声明本组件用到的会话快照字段。 */
interface NotesSessionSnapshot {
  readonly sessionId: string;
}

/** 状态中文名：行首直接展示，不再使用图标。 */
const STATUS_LABEL: Record<PanelNoteStatus, string> = {
  in_progress: "进行中",
  blocked: "阻塞",
  pending: "待处理",
};

const STATUS_ORDER: readonly PanelNoteStatus[] = ["in_progress", "blocked", "pending"];

/** 宿主 primitives 的导出在插件 bundle 里可能拿到 undefined；只有可真渲染时才复用。 */
const isRenderable = (value: unknown): boolean =>
  typeof value === "function" ||
  (typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly $$typeof?: unknown }).$$typeof !== "undefined");

/**
 * 悬浮提示的多行文本：描述在最前，有原因与下一步时各占一行。
 *
 * 宿主 `Tooltip` 的气泡是 `white-space: pre-line`，`\n` 会渲染成换行；
 * 原生 `title` 兜底同样按行显示。
 * @param note - 面板条目。
 * @returns 以换行分隔的标签。
 */
const tooltipLabel = (note: PanelNote): string => {
  const lines = [note.description.trim()].filter((line) => line !== "");
  if (note.reason !== undefined) lines.push(`原因：${note.reason}`);
  if (note.nextStep !== undefined) lines.push(`下一步：${note.nextStep}`);
  return lines.join("\n");
};

interface NotesTooltipProps {
  readonly note: PanelNote;
  readonly children?: ReactNode;
}

/**
 * 悬浮提示：宿主 `Tooltip` 的深色气泡（`--dsw-alias-tooltip-bg` + 白字），
 * 锚点由调用方给的整行元素承担；宿主没导出时退回原生 `title`。
 */
const NotesTooltip: FC<NotesTooltipProps> = isRenderable(Tooltip)
  ? (props: NotesTooltipProps): ReactElement => {
      const { note, children } = props;
      return createElement(
        Tooltip,
        { label: tooltipLabel(note), side: "top", delayMs: 200, portal: true },
        children,
      );
    }
  : (props: NotesTooltipProps): ReactElement => {
      const { note, children } = props;
      return createElement("span", { title: tooltipLabel(note) }, children);
    };

/** 渲染错误边界：面板内部异常时降级为不渲染，不拖垮整个插槽。 */
interface BoundaryProps {
  readonly children?: ReactNode;
}

let boundaryClass: ComponentType<BoundaryProps> | undefined;

/**
 * 惰性构造错误边界类（模块顶层直接 `class extends Component` 会在加载期拿到未就绪的 React）。
 * @returns 可复用的错误边界组件类。
 */
const getBoundaryClass = (): ComponentType<BoundaryProps> => {
  if (boundaryClass !== undefined) return boundaryClass;
  boundaryClass = class NotesBoundary extends Component<BoundaryProps, { failed: boolean }> {
    constructor(props: BoundaryProps) {
      super(props);
      this.state = { failed: false };
    }

    static getDerivedStateFromError(): { failed: boolean } {
      return { failed: true };
    }

    override render(): ReactNode {
      return this.state.failed ? null : this.props.children;
    }
  };
  return boundaryClass;
};

const countLabel = (notes: readonly PanelNote[]): string => {
  const counts: Record<PanelNoteStatus, number> = { in_progress: 0, blocked: 0, pending: 0 };
  for (const note of notes) counts[note.status] = (counts[note.status] ?? 0) + 1;
  return STATUS_ORDER.filter((status) => (counts[status] ?? 0) > 0)
    .map((status) => `${counts[status] ?? 0} ${STATUS_LABEL[status]}`)
    .join(" · ");
};

interface NoteRowProps {
  readonly note: PanelNote;
}

const NoteRow: FC<NoteRowProps> = (props: NoteRowProps): ReactElement => {
  const { note } = props;
  return createElement(
    "li",
    { className: "dshtk-notes-item", "data-status": note.status },
    // 悬浮区是整行：状态名与标题都算「对应项」，只挂在标题上会漏掉大部分行宽。
    createElement(
      NotesTooltip,
      { note },
      createElement(
        "span",
        { className: "dshtk-notes-row" },
        createElement("span", { className: "dshtk-notes-status" }, STATUS_LABEL[note.status]),
        createElement("span", { className: "dshtk-notes-content" }, note.name),
      ),
    ),
  );
};

interface NotesPanelViewProps {
  readonly sessionId: string;
  readonly useProjection: (key: string) => unknown;
}

/** 面板本体：默认展开，可收起；挂载时轮询宿主快照。 */
const NotesPanelView: FC<NotesPanelViewProps> = (
  props: NotesPanelViewProps,
): ReactElement | null => {
  const { sessionId, useProjection } = props;
  ensureToolkitStyles();
  const [collapsed, setCollapsed] = useState(false);
  const preset = useProjection("agentPreset");
  const snapshot = useNotesSnapshot(sessionId, preset);
  if (preset !== NANO_FLOW_PRESET_ID) return null;
  if (snapshot === null || snapshot === undefined) return null;
  // 已绑定 Plan 时面板常驻；未完成列表为空就显示空态，不再整块消失。
  const summary = countLabel(snapshot.notes);
  return createElement(
    "section",
    {
      className: "dshtk-notes",
      "data-testid": "nano-flow-notes-panel",
      "aria-label": "Note",
    },
    createElement(
      "div",
      { className: "dshtk-notes-body" },
      createElement(
        "button",
        {
          type: "button",
          className: "dshtk-notes-header",
          "aria-expanded": !collapsed,
          onClick: (): void => {
            setCollapsed((value) => !value);
          },
        },
        createElement("span", { className: "dshtk-notes-title" }, "Note"),
        createElement(
          "span",
          { className: "dshtk-notes-progress" },
          summary === "" ? "全部完成" : summary,
        ),
        createElement("span", { className: "dshtk-notes-toggle" }, collapsed ? "展开" : "收起"),
      ),
      collapsed
        ? null
        : createElement(
            "ul",
            { className: "dshtk-notes-list" },
            snapshot.notes.length === 0
              ? createElement(
                  "li",
                  { className: "dshtk-notes-empty", "data-testid": "nano-flow-notes-empty" },
                  "全部完成",
                )
              : snapshot.notes.map((note) => createElement(NoteRow, { key: note.name, note })),
          ),
    ),
  );
};

/** 没有 `useSession` prop 时的兜底：不读取任何会话状态。 */
const noSessionHook = <S>(selector: (snapshot: NotesSessionSnapshot) => S): S =>
  selector({ sessionId: "" });

/**
 * 输入框上方的未完成 note 面板：只在 nano-flow 预设会话里轮询宿主快照。
 * @param props - 会话插槽标准 props（`sessionId` / `useProjection` / `useSession`）。
 * @returns 面板或 `null`。
 */
export const NotesDock: FC<NotesDockProps> = (props: NotesDockProps): ReactElement | null => {
  const { sessionId: propSessionId, useProjection, useSession = noSessionHook } = props;
  const derived = useSession((snapshot) => snapshot.sessionId);
  const sessionId = propSessionId ?? derived;
  if (typeof useProjection !== "function") return null;
  if (sessionId === "" || sessionId === undefined) return null;
  return createElement(
    getBoundaryClass(),
    null,
    createElement(NotesPanelView, { key: sessionId, sessionId, useProjection }),
  );
};
