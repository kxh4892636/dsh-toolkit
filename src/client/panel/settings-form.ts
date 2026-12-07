import {
  createElement,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FC,
  type ReactElement,
} from "react";
import { Button, IconRefreshOutlineRegular, Input } from "@deepseek-ai/dsh-client-ui-primitives";
import { DEFAULT_NANO_FLOW_SETTINGS, type NanoFlowSettings } from "../../contract.js";
import { describeHostError, fetchNanoFlowSettings, saveNanoFlowSettings } from "../host-api.js";

/** 1 KB = 1024 字节；界面按 KB 输入，存储仍是字节。 */
const KB = 1024;

interface SettingField {
  readonly key: keyof NanoFlowSettings;
  readonly label: string;
  readonly unit: string;
  readonly scale: number;
  /** 保存时取整（KB、字、条）；比例保留小数。 */
  readonly integer: boolean;
}

/** 设置区字段：与 `NanoFlowSettings` 一一对应；`unit` 是界面单位，`scale` 是换算到存储值的倍数。 */
const SETTING_FIELDS: readonly SettingField[] = [
  { key: "specMaxBytes", label: "spec.md", unit: "KB", scale: KB, integer: true },
  { key: "noteMaxBytes", label: "单条 note", unit: "KB", scale: KB, integer: true },
  { key: "noteDescriptionMaxChars", label: "描述字数", unit: "字", scale: 1, integer: true },
  { key: "planMaxNotes", label: "Plan note 数", unit: "条", scale: 1, integer: true },
  { key: "contextMaxBytes", label: "CONTEXT.md", unit: "KB", scale: KB, integer: true },
  { key: "questionMaxBytes", label: "单个 question", unit: "KB", scale: KB, integer: true },
  { key: "adrMaxBytes", label: "单个 ADR", unit: "KB", scale: KB, integer: true },
  { key: "workflowMaxBytes", label: "单个 workflow", unit: "KB", scale: KB, integer: true },
  { key: "guideMaxBytes", label: "GUIDE.md", unit: "KB", scale: KB, integer: true },
  { key: "rotateAt", label: "轮转阈值", unit: "比例", scale: 1, integer: false },
];

type Draft = Readonly<Record<keyof NanoFlowSettings, string>>;

type SettingsLoadState =
  | { readonly status: "loading" }
  | { readonly status: "ready" }
  | { readonly status: "error"; readonly message: string };

/** 存储值 → 界面文本；KB 带千分位并保留两位小数。 */
const toDisplay = (value: number, scale: number): string => {
  if (scale === 1) return String(value);
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 }).format(value / scale);
};

/** 标题右侧的单位说明。 */
const unitTitle = (unit: string): string => {
  if (unit === "KB") return "大小/KB";
  if (unit === "字") return "字数";
  return unit;
};

/** 界面文本 → 存储值：去掉千分位后解析；整数类字段按 scale 换算并取整。 */
const parseFieldValue = (raw: string, field: SettingField): number | undefined => {
  const cleaned = raw.replaceAll(",", "").replaceAll(" ", "");
  if (cleaned === "") return undefined;
  const value = Number(cleaned);
  if (!Number.isFinite(value)) return undefined;
  const scaled = value * field.scale;
  return field.integer ? Math.round(scaled) : scaled;
};

const toDraft = (settings: NanoFlowSettings): Draft => {
  const entries = SETTING_FIELDS.map((field): [keyof NanoFlowSettings, string] => [
    field.key,
    toDisplay(settings[field.key], field.scale),
  ]);
  return Object.fromEntries(entries) as Draft;
};

const parseDraftPatch = (
  draft: Draft,
): { readonly patch: Partial<NanoFlowSettings> } | { readonly error: string } => {
  const patch: Partial<Record<keyof NanoFlowSettings, number>> = {};
  for (const field of SETTING_FIELDS) {
    const value = parseFieldValue(draft[field.key], field);
    if (value === undefined) return { error: `${field.label} 必须是数字` };
    patch[field.key] = value;
  }
  return { patch };
};

interface SettingsFieldRowProps {
  readonly field: SettingField;
  readonly value: string;
  readonly onChange: (key: keyof NanoFlowSettings, value: string) => void;
  readonly onRestore: (field: SettingField) => void;
}

const SettingsFieldRow: FC<SettingsFieldRowProps> = (
  props: SettingsFieldRowProps,
): ReactElement => {
  const { field, value, onChange, onRestore } = props;
  return createElement(
    "div",
    { className: "dshtk-field" },
    createElement(
      "span",
      { className: "dshtk-field-label" },
      `${field.label}（${unitTitle(field.unit)}）`,
    ),
    createElement(
      "span",
      { className: "dshtk-field-control" },
      createElement(Input, {
        className: "dshtk-input",
        type: "text",
        inputMode: "decimal",
        value,
        "aria-label": `${field.label} ${field.unit}`,
        onChange: (event: { target: { value: string } }): void => {
          onChange(field.key, event.target.value);
        },
      }),
      createElement(
        "button",
        {
          type: "button",
          className: "dshtk-field-reset",
          title: `恢复默认：${field.label}`,
          onClick: (): void => {
            onRestore(field);
          },
        },
        createElement(IconRefreshOutlineRegular, { size: 14 }),
      ),
    ),
  );
};

/** Nano Flow 上限设置表单：自管拉取、草稿编辑、校验与保存。 */
export const NanoFlowSettingsForm: FC = (): ReactElement => {
  const [loadState, setLoadState] = useState<SettingsLoadState>({ status: "loading" });
  const [draft, setDraft] = useState<Draft>(() => toDraft(DEFAULT_NANO_FLOW_SETTINGS));
  const [saveError, setSaveError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const saveControllerRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    fetchNanoFlowSettings(controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setDraft(toDraft(next));
        setLoadState({ status: "ready" });
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setLoadState({ status: "error", message: describeHostError(reason) });
      });
    return (): void => {
      controller.abort();
      saveControllerRef.current?.abort();
    };
  }, []);

  const updateField = useCallback((key: keyof NanoFlowSettings, value: string): void => {
    setDraft((current) => ({ ...current, [key]: value }));
  }, []);

  const restoreAll = useCallback((): void => {
    setDraft(toDraft(DEFAULT_NANO_FLOW_SETTINGS));
  }, []);

  const restoreField = useCallback((field: SettingField): void => {
    setDraft((current) => ({
      ...current,
      [field.key]: toDisplay(DEFAULT_NANO_FLOW_SETTINGS[field.key], field.scale),
    }));
  }, []);

  const save = useCallback((): void => {
    const parsed = parseDraftPatch(draft);
    if ("error" in parsed) {
      setSaveError(parsed.error);
      return;
    }
    saveControllerRef.current?.abort();
    const controller = new AbortController();
    saveControllerRef.current = controller;
    setSaving(true);
    saveNanoFlowSettings(parsed.patch, controller.signal)
      .then((next) => {
        if (controller.signal.aborted) return;
        setDraft(toDraft(next));
        setSaveError(undefined);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setSaveError(describeHostError(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setSaving(false);
      });
  }, [draft]);

  if (loadState.status === "loading") {
    return createElement("p", { className: "dshtk-row-hint" }, "正在读取设置…");
  }
  if (loadState.status === "error") {
    return createElement("p", { className: "dshtk-notice" }, loadState.message);
  }
  return createElement(SettingsFormFields, {
    draft,
    saving,
    saveError,
    onChange: updateField,
    onRestoreField: restoreField,
    onRestoreAll: restoreAll,
    onSave: save,
  });
};

interface SettingsFormFieldsProps {
  readonly draft: Draft;
  readonly saving: boolean;
  readonly saveError: string | undefined;
  readonly onChange: (key: keyof NanoFlowSettings, value: string) => void;
  readonly onRestoreField: (field: SettingField) => void;
  readonly onRestoreAll: () => void;
  readonly onSave: () => void;
}

const SettingsFormFields: FC<SettingsFormFieldsProps> = (
  props: SettingsFormFieldsProps,
): ReactElement => {
  const { draft, saving, saveError, onChange, onRestoreField, onRestoreAll, onSave } = props;
  return createElement(
    "div",
    { className: "dshtk-settings" },
    saveError === undefined ? null : createElement("p", { className: "dshtk-notice" }, saveError),
    createElement(
      "div",
      { className: "dshtk-field-grid" },
      ...SETTING_FIELDS.map((field) =>
        createElement(SettingsFieldRow, {
          key: field.key,
          field,
          value: draft[field.key],
          onChange,
          onRestore: onRestoreField,
        }),
      ),
    ),
    createElement(
      "div",
      { className: "dshtk-actions" },
      createElement(
        Button,
        { variant: "outline", type: "button", onClick: onRestoreAll },
        "恢复默认",
      ),
      createElement(
        Button,
        { variant: "primary", type: "button", disabled: saving, onClick: onSave },
        saving ? "保存中…" : "保存",
      ),
    ),
  );
};
