import React, { useEffect, useRef, useState, type ReactElement } from "react";
import * as UI from "@deepseek-ai/dsh-client-ui-primitives/client";
import * as C from "../contract.js";
import * as api from "./api.js";
const { Button: Btn, Input, Switch, Tooltip } = UI;
const Rst = UI.IconRefreshOutlineRegular;
const Chev = UI.IconChevronDownOutlineRegular;
const DEF = C.DEFAULT_NANO_FLOW_SETTINGS;
const KB_FMT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
const INP = { className: "dshtk-input", type: "text", inputMode: "decimal" as const };
const TIP = { label: "Nano Flow 设置", side: "top" as const, portal: true };
const UNIT: Record<string, string> = { KB: "大小/KB", 字: "字数" };
const errOf = api.describeHostError;
type NumericSettingKey = keyof C.NanoFlowSettings;
type Fields = readonly [NumericSettingKey, string, string][];
const NANO_FIELDS: Fields =
  "specMaxBytes:spec.md:KB|noteMaxBytes:单条 note:KB|noteDescriptionMaxChars:描述字数:字|planMaxNotes:Plan note 数:条|contextMaxBytes:CONTEXT.md:KB|questionMaxBytes:单个 question:KB|adrMaxBytes:单个 ADR:KB|workflowMaxBytes:单个 workflow:KB|guideMaxBytes:GUIDE.md:KB|rotateAt:轮转阈值:比例|subagentThresholdRatio:子代理压缩阈值:比例"
    .split("|")
    .map((s) => s.split(":") as [NumericSettingKey, string, string]);
const TIMEOUT_FIELDS: Fields = [["modelIdleTimeoutSec", "模型无数据超时", "秒"]];
type Draft = Partial<Record<NumericSettingKey, string>>;
type PanelSt = {
  tools: readonly C.ToolkitToolInfo[];
  error: string;
  loading: boolean;
  open: string | null;
  pending: ReadonlySet<string>;
};
const fmt = (v: number, u: string): string => (u === "KB" ? KB_FMT.format(v / 1024) : String(v));
const toDraft = (s: C.NanoFlowSettings, fields: Fields): Draft =>
  Object.fromEntries(fields.map(([k, , u]) => [k, fmt(s[k] ?? DEF[k], u)]));
const parsePatch = (
  d: Draft,
  fields: Fields,
): { patch: Partial<C.NanoFlowSettings> } | { error: string } => {
  const patch: Partial<Record<NumericSettingKey, number>> = {};
  for (const [k, label, u] of fields) {
    const value = d[k] ?? "";
    const raw = k === "modelIdleTimeoutSec" ? value.trim() : value.replace(/[, ]/gu, "");
    const n = raw ? Number(raw) : Number.NaN;
    if (!Number.isFinite(n)) return { error: label + " 必须是数字" };
    const sc = u === "KB" ? 1024 : 1;
    if (k === "subagentThresholdRatio" && (n <= C.SUBAGENT_RETAIN_RATIO || n > 1))
      return { error: `${label}必须大于 ${C.SUBAGENT_RETAIN_RATIO} 且不超过 1` };
    if (k === "modelIdleTimeoutSec") {
      if (!/^\d+$/u.test(raw) || n < 1) return { error: `${label}必须是正整数秒` };
      if (n > C.MAX_MODEL_IDLE_TIMEOUT_SEC)
        return { error: `${label}不能超过 ${C.MAX_MODEL_IDLE_TIMEOUT_SEC}` };
    }
    patch[k] = u === "比例" ? n : Math.round(n * sc);
  }
  return { patch };
};
interface SettingsFormProps {
  readonly fields?: Fields;
  readonly onClose?: () => void;
}
export const NanoFlowSettingsForm: React.FC<SettingsFormProps> = (
  props: SettingsFormProps,
): ReactElement => {
  const { fields = NANO_FIELDS, onClose } = props;
  const [st, setSt] = useState({
    status: "loading",
    draft: toDraft(DEF, fields),
    err: "",
    saving: false,
  });
  const saveCtrl = useRef<AbortController | undefined>(undefined);
  const set = (p: Partial<typeof st>): void => setSt((s) => ({ ...s, ...p }));
  const setOne = (k: keyof C.NanoFlowSettings, v: string): void =>
    setSt((s) => ({ ...s, draft: { ...s.draft, [k]: v } }));
  useEffect(() => {
    const ctrl = new AbortController();
    void api.fetchNanoFlowSettings(ctrl.signal).then(
      (n) => !ctrl.signal.aborted && set({ draft: toDraft(n, fields), status: "" }),
      (r: unknown) => !ctrl.signal.aborted && set({ status: errOf(r) }),
    );
    return () => (ctrl.abort(), saveCtrl.current?.abort());
  }, [fields]);
  const save = (): void => {
    const parsed = parsePatch(st.draft, fields);
    if ("error" in parsed) return set({ err: parsed.error });
    saveCtrl.current?.abort();
    const ctrl = (saveCtrl.current = new AbortController());
    set({ saving: true });
    void api
      .updateNanoFlowSettings(parsed.patch, ctrl.signal)
      .then(
        (n) => !ctrl.signal.aborted && set({ draft: toDraft(n, fields), err: "" }),
        (r: unknown) => !ctrl.signal.aborted && set({ err: errOf(r) }),
      )
      .finally(() => !ctrl.signal.aborted && set({ saving: false }));
  };
  if (st.status === "loading") return <p className="dshtk-row-hint">正在读取设置…</p>;
  if (st.status) return <p className="dshtk-notice">{st.status}</p>;
  const reset = (): void => set({ draft: toDraft(DEF, fields) });
  return (
    <div className="dshtk-settings">
      {st.err && <p className="dshtk-notice">{st.err}</p>}
      <div className="dshtk-field-grid">
        {fields.map(([k, label, u]) => (
          <div key={k} className="dshtk-field">
            <span className="dshtk-field-label">{`${label}（${UNIT[u] ?? u}）`}</span>
            <span className="dshtk-field-control">
              <Input
                {...INP}
                value={st.draft[k]}
                aria-label={`${label} ${u}`}
                onChange={(e) => setOne(k, e.target.value)}
              />
              <button
                type="button"
                className="dshtk-field-reset"
                title={"恢复默认：" + label}
                onClick={() => setOne(k, fmt(DEF[k], u))}
              >
                <Rst size={14} />
              </button>
            </span>
          </div>
        ))}
      </div>
      <p className="dshtk-row-hint">
        {fields.some(([k]) => k === "modelIdleTimeoutSec")
          ? `连续无数据达到设定秒数时，宿主会中断请求并按策略重试。可填 1 至 ${C.MAX_MODEL_IDLE_TIMEOUT_SEC} 的整数。`
          : `子代理压缩阈值须大于 ${C.SUBAGENT_RETAIN_RATIO} 且不超过 1，保存后重启 DSH 生效。`}
      </p>
      <div className="dshtk-actions">
        {onClose && (
          <Btn variant="ghost" type="button" onClick={onClose}>
            取消
          </Btn>
        )}
        <Btn variant="outline" type="button" onClick={reset}>
          恢复默认
        </Btn>
        <Btn variant="primary" type="button" disabled={st.saving} onClick={save}>
          {st.saving ? "保存中…" : "保存"}
        </Btn>
      </div>
    </div>
  );
};
const STATUS_LABEL: Record<C.ToolkitToolInfo["status"], string> = {
  disabled: "已停用",
  starting: "启动中",
  active: "运行中",
  failed: "启动失败",
};
const renderTool = (
  t: C.ToolkitToolInfo,
  busy: boolean,
  open: boolean,
  onToggle: (on: boolean) => void,
  onOpen: () => void,
): ReactElement => {
  const isNano = t.id === C.TOOL_IDS.nanoFlow;
  const show = (isNano || t.id === C.TOOL_IDS.modelTimeout) && t.enabled;
  const settingsLabel = isNano ? "Nano Flow 设置" : "模型响应超时设置";
  const cfg = {
    variant: "ghost" as const,
    size: "sm" as const,
    "aria-label": settingsLabel,
    "aria-expanded": open,
    onClick: onOpen,
  };
  return (
    <li key={t.id} className="dshtk-row-card">
      <div className="dshtk-row-head">
        <span className="dshtk-row-identity">
          <span className="dshtk-row-name">{t.title}</span>
          <code className="dshtk-row-tag">{t.id}</code>
        </span>
        <span className="dshtk-row-actions">
          {show && (
            <Tooltip {...TIP} label={settingsLabel}>
              <Btn {...cfg}>
                <Chev size={14} />
              </Btn>
            </Tooltip>
          )}
          <Switch checked={t.enabled} label={t.title} disabled={busy} onChange={onToggle} />
        </span>
      </div>
      <p className="dshtk-row-hint">{t.description}</p>
      <div role="status" className={t.status === "failed" ? "dshtk-notice" : "dshtk-row-hint"}>
        {STATUS_LABEL[t.status]}
        {t.error && ` · ${t.error}`}
      </div>
      {show && open && (
        <div
          className="dshtk-settings-popover"
          role="group"
          aria-label={isNano ? "Nano Flow 上限" : "模型响应超时设置"}
        >
          <NanoFlowSettingsForm fields={isNano ? NANO_FIELDS : TIMEOUT_FIELDS} onClose={onOpen} />
        </div>
      )}
    </li>
  );
};
const useStartingTools = (st: PanelSt, set: (patch: Partial<PanelSt>) => void): void => {
  useEffect(() => {
    if (st.pending.size || !st.tools.some((tool) => tool.status === "starting")) return;
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const refresh = async (): Promise<void> => {
      try {
        const tools = await api.fetchToolkitState(ctrl.signal);
        if (!ctrl.signal.aborted) set({ tools, error: "" });
      } catch (error) {
        if (ctrl.signal.aborted) return;
        set({ error: errOf(error) });
        timer = setTimeout(refresh, 3_000);
      }
    };
    timer = setTimeout(refresh, 1_000);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [st.pending, st.tools]);
};
interface ToolkitPanelProps {}
export const ToolkitPanel: React.FC<ToolkitPanelProps> = (
  _props: ToolkitPanelProps,
): ReactElement => {
  const [st, setSt] = useState<PanelSt>(() => ({
    tools: [],
    error: "",
    loading: true,
    open: null,
    pending: new Set(),
  }));
  const ref = useRef({ seq: 0, applied: 0, ctrls: new Set<AbortController>() });
  const set = (p: Partial<PanelSt>): void => setSt((s) => ({ ...s, ...p }));
  useStartingTools(st, set);
  const mark = (id: string, on: boolean): void =>
    setSt((s) => ({
      ...s,
      pending: new Set(on ? [...s.pending, id] : [...s.pending].filter((x) => x !== id)),
    }));
  const onErr = (c: AbortController) => (r: unknown) =>
    !c.signal.aborted && set({ error: errOf(r) });
  useEffect(() => {
    const ctrl = new AbortController();
    const active = ref.current.ctrls;
    void api
      .fetchToolkitState(ctrl.signal)
      .then((tools) => !ctrl.signal.aborted && set({ tools, error: "" }), onErr(ctrl))
      .finally(() => !ctrl.signal.aborted && set({ loading: false }));
    return () => (ctrl.abort(), active.forEach((c) => c.abort()), active.clear());
  }, []);
  const toggle = (t: C.ToolkitToolInfo, on: boolean): void => {
    if (!on) setSt((s) => (s.open === t.id ? { ...s, open: null } : s));
    const ctrl = new AbortController();
    ref.current.ctrls.add(ctrl);
    const seq = (ref.current.seq += 1);
    mark(t.id, true);
    void api
      .setToolEnabled(t.id, on, ctrl.signal)
      .then(
        (tools) =>
          !ctrl.signal.aborted &&
          seq >= ref.current.applied &&
          ((ref.current.applied = seq), set({ tools, error: "" })),
        onErr(ctrl),
      )
      .finally(() => (ref.current.ctrls.delete(ctrl), !ctrl.signal.aborted && mark(t.id, false)));
  };
  const toggleOpen = (id: string): void =>
    setSt((s) => ({ ...s, open: s.open === id ? null : id }));
  return (
    <div className="dshtk-panel">
      <div className="dshtk-section">
        <h1 className="dshtk-title">toolkit</h1>
        <p className="dshtk-intro">
          工作区自研的工具集合。每个工具可以单独开关，开关状态保存在宿主侧，刷新与重启后保持。
        </p>
        {st.error && <p className="dshtk-notice">{st.error}</p>}
        {st.loading ? (
          <p className="dshtk-row-hint">正在读取工具状态…</p>
        ) : (
          <ul className="dshtk-rows">
            {st.tools.map((t) =>
              renderTool(
                t,
                st.pending.has(t.id),
                st.open === t.id,
                (on) => toggle(t, on),
                () => toggleOpen(t.id),
              ),
            )}
          </ul>
        )}
      </div>
    </div>
  );
};
