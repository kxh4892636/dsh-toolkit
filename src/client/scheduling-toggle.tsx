import React, { useEffect, useState, type ReactElement } from "react";
import { Checkbox } from "@deepseek-ai/dsh-client-ui-primitives/client";
import * as C from "../contract.js";
import * as api from "./api.js";

export interface SchedulingToggleProps {
  readonly sessionId: string;
  readonly useProjection: (key: "agentPreset") => unknown;
}
type ToggleState = {
  sessionId: string;
  checked: boolean;
  ready: boolean;
  saving: boolean;
  error: string;
};
const INITIAL: ToggleState = {
  sessionId: "",
  checked: false,
  ready: false,
  saving: false,
  error: "",
};
type SaveOutcome =
  | { readonly ok: true; readonly checked: boolean }
  | { readonly ok: false; readonly error: unknown };
// POST 可能已写入宿主，不能随组件离开而中止；同一会话的读回等待它落定。
const pendingSaves = new Map<string, Promise<SaveOutcome>>();
const saveSchedulingMode = (sessionId: string, next: boolean): Promise<SaveOutcome> => {
  const pending = api
    .updateSchedulingMode(sessionId, next)
    .then<SaveOutcome, SaveOutcome>(
      (checked) => ({ ok: true, checked }),
      (error: unknown) => ({ ok: false, error }),
    )
    .finally(() => {
      if (pendingSaves.get(sessionId) === pending) pendingSaves.delete(sessionId);
    });
  pendingSaves.set(sessionId, pending);
  return pending;
};

export const SchedulingToggle: React.FC<SchedulingToggleProps> = (
  props: SchedulingToggleProps,
): ReactElement | null => {
  const { sessionId, useProjection } = props;
  const active = Boolean(sessionId) && useProjection("agentPreset") === C.NANO_FLOW_PRESET_ID;
  const [st, setSt] = useState<ToggleState>(INITIAL);
  const apply = (sid: string, patch: Partial<ToggleState>): void => {
    setSt((p) => (p.sessionId === sid ? { ...p, ...patch } : p));
  };
  useEffect(() => {
    const pending = pendingSaves.get(sessionId);
    setSt({ ...INITIAL, sessionId, saving: active && pending !== undefined });
    if (!active) return;
    const ctrl = new AbortController();
    const read = async (): Promise<void> => {
      const result = pending && (await pending);
      if (ctrl.signal.aborted) return;
      const checked = await api.fetchSchedulingMode(sessionId, ctrl.signal);
      if (ctrl.signal.aborted) return;
      apply(sessionId, {
        checked,
        ready: true,
        saving: false,
        error: result && !result.ok ? api.describeHostError(result.error) : "",
      });
    };
    void read().catch((reason: unknown) => {
      if (!ctrl.signal.aborted)
        apply(sessionId, {
          ready: true,
          saving: false,
          error: api.describeHostError(reason),
        });
    });
    return () => ctrl.abort();
  }, [active, sessionId]);
  if (!active) return null;
  const view = st.sessionId === sessionId ? st : INITIAL;
  const toggle = (next: boolean): void => {
    if (!view.ready || view.saving) return;
    apply(sessionId, { saving: true, error: "" });
    void saveSchedulingMode(sessionId, next).then((result) => {
      apply(
        sessionId,
        result.ok
          ? { checked: result.checked, saving: false, error: "" }
          : { saving: false, error: api.describeHostError(result.error) },
      );
    });
  };
  return (
    <span className="dshtk-scheduling">
      <Checkbox
        label="调度模式"
        checked={view.checked}
        disabled={!view.ready || view.saving}
        onChange={toggle}
      />
      <span
        className="dshtk-scheduling-error"
        role="status"
        aria-live="polite"
        title={view.error || undefined}
      >
        {view.error}
      </span>
    </span>
  );
};
