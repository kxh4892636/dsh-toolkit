import { Context } from "@deepseek-ai/cordis";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { describe, expect, it } from "vite-plus/test";

import { USER_CONTEXT_NAME } from "./plugin.js";
import { readPromptAsset, resolveAssetsRoot } from "./runtime.js";
import { attachSchedulingPrompt, ORCHESTRATION_CONTEXT_NAME } from "./scheduling-prompt.js";

const orchestration = readPromptAsset(resolveAssetsRoot(), "orchestration.md").trim();
const userPrompt = readPromptAsset(resolveAssetsRoot(), "user.md").trim();
const inputText = `${userPrompt}\n\n<!-- nano-flow turn 3 -->`;

const setupPrompt = () => {
  const ctx = new Context();
  new SystemPrompt(ctx, {
    includeHarnessIdentity: false,
    includeRuntimeContext: true,
    personaPrefix: { get: () => "" },
    personaSuffix: { get: () => "" },
    toolOrder: undefined,
  } as unknown as ConstructorParameters<typeof SystemPrompt>[1]);
  let enabled = false;
  let input = inputText;
  attachSchedulingPrompt(ctx, () => enabled);
  const removeInput = ctx.systemPrompt.context({
    name: USER_CONTEXT_NAME,
    order: 1,
    interpolate: false,
    text: () => input,
  });
  return {
    ctx,
    setEnabled: (next: boolean): void => {
      enabled = next;
    },
    setInput: (next: string): void => {
      input = next;
    },
    removeInput,
  };
};

describe("nano-flow scheduling prompt", () => {
  it("真实 SystemPrompt assemble 与 refreshContext 在开启时保留注入、关闭和无输入时隔离且不重复", async () => {
    const { ctx, setEnabled, setInput, removeInput } = setupPrompt();
    const names = (assembly: { contexts: readonly { name: string }[] }): string[] =>
      assembly.contexts.map((entry) => entry.name);

    const off = await ctx.systemPrompt.assemble({});
    expect(off.contexts).toEqual([
      { name: USER_CONTEXT_NAME, text: inputText, interpolate: false },
    ]);
    expect(names(ctx.systemPrompt.refreshContext(off, {}))).toEqual([USER_CONTEXT_NAME]);

    setEnabled(true);
    const on = await ctx.systemPrompt.assemble({});
    expect(names(on)).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(on.contexts[0]).toEqual({
      name: USER_CONTEXT_NAME,
      text: inputText,
      interpolate: false,
    });
    expect(on.contexts[1]).toEqual({
      name: ORCHESTRATION_CONTEXT_NAME,
      text: orchestration,
      interpolate: false,
    });

    const refreshedInput = `${userPrompt}\n\n<!-- nano-flow turn 4 -->`;
    setInput(refreshedInput);
    const refreshed = ctx.systemPrompt.refreshContext(on, {});
    expect(refreshed.contexts).toEqual([
      { name: USER_CONTEXT_NAME, text: refreshedInput, interpolate: false },
      { name: ORCHESTRATION_CONTEXT_NAME, text: orchestration, interpolate: false },
    ]);
    expect(names(ctx.systemPrompt.refreshContext(refreshed, {}))).toEqual([
      USER_CONTEXT_NAME,
      ORCHESTRATION_CONTEXT_NAME,
    ]);
    const repeated = await ctx.systemPrompt.assemble({});
    expect(names(repeated)).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(repeated.contexts[1]).toEqual({
      name: ORCHESTRATION_CONTEXT_NAME,
      text: orchestration,
      interpolate: false,
    });

    setEnabled(false);
    const offAgain = await ctx.systemPrompt.assemble({});
    expect(offAgain.contexts).toEqual([
      { name: USER_CONTEXT_NAME, text: refreshedInput, interpolate: false },
    ]);
    expect(names(ctx.systemPrompt.refreshContext(offAgain, {}))).toEqual([USER_CONTEXT_NAME]);

    setEnabled(true);
    removeInput();
    const otherPreset = await ctx.systemPrompt.assemble({});
    expect(names(otherPreset)).toEqual([]);
    expect(names(ctx.systemPrompt.refreshContext(otherPreset, {}))).toEqual([]);
  });
});
