import { createElement, type FC, type ReactElement, type ReactNode } from "react";

/**
 * 测试替身：`@deepseek-ai/dsh-client-ui-primitives/client` 只存在于宿主的浏览器模块表里，
 * 单测通过 vite 的 test.alias 指向本文件，让组件树可以在 happy-dom 下渲染。
 */
interface ButtonProps {
  readonly variant?: "ghost" | "outline" | "primary";
  readonly size?: "sm";
  readonly type?: "button";
  readonly disabled?: boolean;
  readonly onClick?: () => void;
  readonly children?: ReactNode;
  readonly "aria-label"?: string;
  readonly "aria-expanded"?: boolean;
}

export const Button: FC<ButtonProps> = (props: ButtonProps): ReactElement => {
  const {
    disabled,
    onClick,
    children,
    "aria-label": ariaLabel,
    "aria-expanded": ariaExpanded,
  } = props;
  return createElement(
    "button",
    {
      type: props.type ?? "button",
      disabled,
      onClick,
      "aria-label": ariaLabel,
      "aria-expanded": ariaExpanded,
    },
    children,
  );
};

interface InputProps {
  readonly type?: string;
  readonly value?: string;
  readonly className?: string;
  readonly inputMode?: "decimal";
  readonly "aria-label"?: string;
  readonly onChange?: (event: { target: { value: string } }) => void;
}

export const Input: FC<InputProps> = (props: InputProps): ReactElement => {
  const { type = "text", value, className, inputMode, "aria-label": ariaLabel, onChange } = props;
  return createElement("input", {
    type,
    value,
    className,
    inputMode,
    "aria-label": ariaLabel,
    onChange: (event: { target: { value: string } }): void => {
      onChange?.(event);
    },
  });
};

interface TooltipProps {
  readonly label: string;
  readonly side?: "top";
  readonly delayMs?: number;
  readonly portal?: boolean;
  readonly children?: ReactNode;
}

export const Tooltip: FC<TooltipProps> = (props: TooltipProps): ReactElement => {
  const { label, children } = props;
  return createElement("span", { title: label }, children);
};

interface IconProps {
  readonly size?: number;
}

const makeIcon = (): FC<IconProps> => {
  const Icon: FC<IconProps> = (props: IconProps): ReactElement => {
    const { size = 14 } = props;
    return createElement("svg", { width: size, height: size });
  };
  return Icon;
};

export const IconChevronDownOutlineRegular: FC<IconProps> = makeIcon();
export const IconRefreshOutlineRegular: FC<IconProps> = makeIcon();

interface SwitchProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly disabled?: boolean;
}

/** 替身开关：与宿主 `Switch` 一样输出 role="switch" 的按钮。 */
export const Switch: FC<SwitchProps> = (props: SwitchProps): ReactElement => {
  const { checked, onChange, label, disabled } = props;
  return createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": checked,
      "aria-label": label,
      disabled,
      onClick: (): void => {
        onChange(!checked);
      },
    },
    createElement("span", null),
  );
};

interface CheckboxProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label: string;
  readonly disabled?: boolean;
  readonly title?: string;
  readonly className?: string;
}

/** 替身复选框：与宿主 `Checkbox` 一样输出原生 checkbox 与可见 label。 */
export const Checkbox: FC<CheckboxProps> = (props: CheckboxProps): ReactElement => {
  const { checked, onChange, label, disabled, title, className } = props;
  return createElement(
    "label",
    { className, title },
    createElement("input", {
      type: "checkbox",
      checked,
      disabled,
      onChange: (event: { target: { checked: boolean } }): void => {
        onChange(event.target.checked);
      },
    }),
    createElement("span", null, label),
  );
};
