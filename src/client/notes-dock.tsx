import React, { useEffect, useState, type ReactElement, type ReactNode } from "react";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives/client";
import * as C from "../contract.js";
import { fetchNotesSnapshot } from "./api.js";
type Status = C.PanelNoteStatus;
type Snap = C.NotesSnapshot | null | undefined;
const MS = C.NANO_FLOW_NOTES_REFRESH_MS;
const ORDER: readonly Status[] = ["in_progress", "blocked", "pending"];
const LABEL: Record<Status, string> = { in_progress: "进行中", blocked: "阻塞", pending: "待处理" };
const EMPTY = (
  <li className="dshtk-notes-empty" data-testid="nano-flow-notes-empty">
    全部完成
  </li>
);
export interface NotesDockProps {
  readonly sessionId: string;
  readonly useProjection: (key: "agentPreset") => unknown;
}
const tipOf = (n: C.PanelNote): string =>
  [n.description.trim(), n.reason && "原因：" + n.reason, n.nextStep && "下一步：" + n.nextStep]
    .filter(Boolean)
    .join("\n");
const countLabel = (notes: readonly C.PanelNote[]): string => {
  const c: Record<Status, number> = { in_progress: 0, blocked: 0, pending: 0 };
  for (const n of notes) c[n.status] = (c[n.status] ?? 0) + 1;
  return ORDER.filter((s) => c[s] > 0)
    .map((s) => `${c[s]} ${LABEL[s]}`)
    .join(" · ");
};
const useNotes = (sid: string, preset: unknown): Snap => {
  const [snap, setSnap] = useState<Snap>(undefined);
  useEffect(() => {
    setSnap(undefined);
    if (preset !== C.NANO_FLOW_PRESET_ID) return;
    const doc = typeof document === "undefined" ? undefined : document;
    let dead = false,
      retries = 0,
      etag = "",
      lastFp = "";
    let timer: ReturnType<typeof setTimeout> | undefined, active: AbortController | undefined;
    const next = (ms: number): void => {
      clearTimeout(timer);
      if (!dead && !doc?.hidden) timer = setTimeout(poll, ms);
    };
    const poll = (): void => {
      clearTimeout(timer);
      if (dead) return;
      active?.abort();
      const ctrl = (active = new AbortController());
      void fetchNotesSnapshot(sid, { ...(etag ? { etag } : {}), signal: ctrl.signal }).then(
        (res) => {
          if (dead || ctrl.signal.aborted) return;
          if (res.notModified) return next(MS);
          etag = res.etag ?? "";
          const fp = JSON.stringify(res.snapshot);
          if (fp !== lastFp) setSnap(((lastFp = fp), res.snapshot));
          next(res.snapshot === null && retries < 3 ? ((retries += 1), 1_000) : MS);
        },
        () => !dead && !ctrl.signal.aborted && next(MS),
      );
    };
    const onVis = (): void => (doc?.hidden ? clearTimeout(timer) : poll());
    doc?.addEventListener("visibilitychange", onVis);
    if (!doc?.hidden) poll();
    return () => (
      (dead = true),
      clearTimeout(timer),
      active?.abort(),
      doc?.removeEventListener("visibilitychange", onVis)
    );
  }, [preset, sid]);
  return snap;
};
// 渲染错误边界：面板内部异常时静默降级，不拖垮会话插槽。
class NotesErrorBoundary extends React.Component<{ children?: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError = (): { failed: boolean } => ({ failed: true });
  override render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}
const NotesPanelView: React.FC<NotesDockProps> = (props: NotesDockProps): ReactElement | null => {
  const { sessionId: sid, useProjection } = props;
  const [collapsed, setCollapsed] = useState(false);
  const preset = useProjection("agentPreset");
  const snap = useNotes(sid, preset);
  if (preset !== C.NANO_FLOW_PRESET_ID || !snap) return null;
  const planTitle = snap.planTitle?.trim() || snap.planName;
  const renderNote = (n: C.PanelNote): ReactElement => {
    const tip = { label: tipOf(n), side: "top" as const, delayMs: 200, portal: true };
    const row = (
      <span className="dshtk-notes-row">
        <span className="dshtk-notes-status">{LABEL[n.status]}</span>
        <span className="dshtk-notes-content">{n.name}</span>
      </span>
    );
    return (
      <li key={n.name} className="dshtk-notes-item" data-status={n.status}>
        <Tooltip {...tip}>{row}</Tooltip>
      </li>
    );
  };
  return (
    <section className="dshtk-notes" data-testid="nano-flow-notes-panel" aria-label={planTitle}>
      <div className="dshtk-notes-body">
        <button
          type="button"
          className="dshtk-notes-header"
          aria-expanded={!collapsed}
          onClick={() => setCollapsed((v) => !v)}
        >
          <span className="dshtk-notes-title" title={planTitle}>
            {planTitle}
          </span>
          <span className="dshtk-notes-progress">{countLabel(snap.notes) || "全部完成"}</span>
          <span className="dshtk-notes-toggle">{collapsed ? "展开" : "收起"}</span>
        </button>
        {!collapsed && (
          <ul className="dshtk-notes-list">
            {snap.notes.length ? snap.notes.map(renderNote) : EMPTY}
          </ul>
        )}
      </div>
    </section>
  );
};
export const NotesDock: React.FC<NotesDockProps> = (props: NotesDockProps): ReactElement | null =>
  props.sessionId ? (
    <NotesErrorBoundary key={props.sessionId}>
      <NotesPanelView {...props} />
    </NotesErrorBoundary>
  ) : null;
