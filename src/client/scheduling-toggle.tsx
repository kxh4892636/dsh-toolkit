import React, { useEffect, useRef, useState, type ReactElement } from "react";
import { Checkbox } from "@deepseek-ai/dsh-client-ui-primitives/client";
import * as C from "../contract.js";
import * as api from "./api.js";

export interface SchedulingToggleProps {
  readonly sessionId: string;
  readonly useProjection: (key: "agentPreset") => unknown;
}
type ToggleState = { checked: boolean; ready: boolean; saving: boolean; error: string };
const INITIAL: ToggleState = { checked: false, ready: false, saving: false, error: "" };

export const SchedulingToggle: React.FC<SchedulingToggleProps> = (
  props: SchedulingToggleProps,
): ReactElement | null => {
  const { sessionId, useProjection } = props;
  const active = Boolean(sessionId) && useProjection("agentPreset") === C.NANO_FLOW_PRESET_ID;
  const [st, setSt] = useState<ToggleState>(INITIAL);
  const saveCtrl = useRef<AbortController | undefined>(undefined);
  useEffect(() => {
    saveCtrl.current?.abort();
    setSt(INITIAL);
    if (!active) return;
    const ctrl = new AbortController();
    void api.fetchNanoFlowSettings(ctrl.signal).then(
      (settings) => {
        if (!ctrl.signal.aborted)
          setSt((p) => ({ ...p, checked: settings.schedulingMode === true, ready: true }));
      },
      (reason: unknown) => {
        if (!ctrl.signal.aborted)
          setSt((p) => ({ ...p, ready: true, error: api.describeHostError(reason) }));
      },
    );
    return () => (ctrl.abort(), saveCtrl.current?.abort());
  }, [active, sessionId]);
  if (!active) return null;
  const toggle = (next: boolean): void => {
    if (st.saving) return;
    saveCtrl.current?.abort();
    const ctrl = (saveCtrl.current = new AbortController());
    setSt((p) => ({ ...p, saving: true, error: "" }));
    void api.updateNanoFlowSettings({ schedulingMode: next }, ctrl.signal).then(
      (settings) => {
        if (!ctrl.signal.aborted)
          setSt((p) => ({ ...p, checked: settings.schedulingMode === true, saving: false }));
      },
      (reason: unknown) => {
        if (!ctrl.signal.aborted)
          setSt((p) => ({ ...p, saving: false, error: api.describeHostError(reason) }));
      },
    );
  };
  return (
    <span className="dshtk-scheduling">
      <Checkbox
        label="调度模式"
        checked={st.checked}
        disabled={!st.ready || st.saving}
        onChange={toggle}
      />
      <span
        className="dshtk-scheduling-error"
        role="status"
        aria-live="polite"
        title={st.error || undefined}
      >
        {st.error}
      </span>
    </span>
  );
};
