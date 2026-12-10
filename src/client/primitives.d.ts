// 宿主平台 UI 基座声明（全局环境声明，禁含顶层 import/export）。
declare module "@deepseek-ai/dsh-client-ui-primitives" {
  type C<P> = import("react").ComponentType<P>;
  type N = import("react").ReactNode;
  type A = { disabled?: boolean; "aria-label"?: string };
  export const Button: C<
    A &
      Partial<{
        variant: "ghost" | "outline" | "primary";
        size: "sm";
        onClick: () => void;
        type: "button";
        children: N;
        "aria-expanded": boolean;
      }>
  >;
  export const Input: C<
    A &
      Partial<{
        type: string;
        value: string;
        className: string;
        inputMode: "decimal";
        onChange: (e: { target: { value: string } }) => void;
      }>
  >;
  export const Switch: C<A & { checked: boolean; onChange: (c: boolean) => void; label: string }>;
  export const Tooltip: C<
    { label: string } & Partial<{ side: "top"; delayMs: number; portal: boolean; children: N }>
  >;
  export const IconChevronDownOutlineRegular: C<{ size?: number }>;
  export const IconRefreshOutlineRegular: C<{ size?: number }>;
}
