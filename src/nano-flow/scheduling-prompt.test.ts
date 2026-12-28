import { Context } from "@deepseek-ai/cordis";
import type { Session } from "@deepseek-ai/dsh-session";
import { SystemPrompt } from "@deepseek-ai/dsh-system-prompt";
import { describe, expect, it } from "vite-plus/test";

import { createSessionSchedulingStore, type TextFileIo } from "../host/store.js";
import { USER_CONTEXT_NAME } from "./plugin.js";
import { readPromptAsset, resolveAssetsRoot } from "./runtime.js";
import { attachSchedulingPrompt, ORCHESTRATION_CONTEXT_NAME } from "./scheduling-prompt.js";

const orchestration = readPromptAsset(resolveAssetsRoot(), "orchestration.md").trim();
const userPrompt = readPromptAsset(resolveAssetsRoot(), "user.md").trim();
const inputText = `${userPrompt}\n\n<!-- nano-flow turn 3 -->`;

const memoryIo = (): TextFileIo & { text: string | undefined } => {
  const box = {
    text: undefined as string | undefined,
    read: async () => box.text,
    write: async (text: string) => {
      box.text = text;
    },
  };
  return box;
};

const setupPrompt = async () => {
  const ctx = new Context();
  new SystemPrompt(ctx, {
    includeHarnessIdentity: { get: () => false },
    includeRuntimeContext: { get: () => true },
    personaPrefix: { get: () => "" },
    personaSuffix: { get: () => "" },
    toolOrder: { get: () => undefined },
  } as unknown as ConstructorParameters<typeof SystemPrompt>[1]);
  // 单测只验证按会话的上下文瀑布；不启动会话投影，仅提供空已提交段。
  (ctx.systemPrompt as unknown as { admission: { stateOf: () => { sections: [] } } }).admission = {
    stateOf: () => ({ sections: [] }),
  };
  const io = memoryIo();
  const warnings: string[] = [];
  const store = createSessionSchedulingStore(io, { warn: (m: string) => warnings.push(m) });
  await store.load();
  attachSchedulingPrompt(ctx, (sessionId) => store.enabled(sessionId));
  let input = inputText;
  const removeInput = ctx.systemPrompt.context({
    name: USER_CONTEXT_NAME,
    order: 1,
    interpolate: false,
    text: () => input,
  });
  const sessions = new Map<string, Session>();
  const sessionOf = (id: string): Session => {
    const existing = sessions.get(id);
    if (existing) return existing;
    const created = { id } as unknown as Session;
    sessions.set(id, created);
    return created;
  };
  const assembleFor = (id?: string) =>
    ctx.systemPrompt.assemble(id === undefined ? {} : { session: sessionOf(id) });
  return {
    ctx,
    store,
    io,
    warnings,
    setInput: (next: string): void => {
      input = next;
    },
    removeInput,
    sessionOf,
    assembleFor,
  };
};

describe("nano-flow scheduling prompt", () => {
  it("真实 SystemPrompt 按会话 ID 注入 orchestration，缺省开启且显式关闭优先", async () => {
    const { ctx, store, warnings, setInput, assembleFor, sessionOf } = await setupPrompt();
    const names = (assembly: { contexts: readonly { name: string }[] }): string[] =>
      assembly.contexts.map((entry) => entry.name);

    for (const id of ["a", "b", "new"]) {
      const assembly = await assembleFor(id);
      expect(names(assembly)).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
      expect(assembly.contexts[0]).toEqual({
        name: USER_CONTEXT_NAME,
        text: inputText,
        interpolate: false,
      });
    }
    expect(names(await assembleFor())).toEqual([USER_CONTEXT_NAME]);

    await store.set("a", false);
    expect(names(await assembleFor("a"))).toEqual([USER_CONTEXT_NAME]);
    const onB = await assembleFor("b");
    expect(names(onB)).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(onB.contexts[0]?.text).toContain(userPrompt);
    expect(onB.contexts[1]).toEqual({
      name: ORCHESTRATION_CONTEXT_NAME,
      text: orchestration,
      interpolate: false,
    });
    expect(names(await assembleFor("new"))).toEqual([
      USER_CONTEXT_NAME,
      ORCHESTRATION_CONTEXT_NAME,
    ]);
    expect(names(await assembleFor())).toEqual([USER_CONTEXT_NAME]);

    const refreshedInput = `${userPrompt}\n\n<!-- nano-flow turn 4 -->`;
    setInput(refreshedInput);
    const refreshed = ctx.systemPrompt.refreshContext(onB, { session: sessionOf("b") });
    expect(refreshed.contexts).toEqual([
      { name: USER_CONTEXT_NAME, text: refreshedInput, interpolate: false },
      { name: ORCHESTRATION_CONTEXT_NAME, text: orchestration, interpolate: false },
    ]);
    expect(names(ctx.systemPrompt.refreshContext(refreshed, { session: sessionOf("b") }))).toEqual([
      USER_CONTEXT_NAME,
      ORCHESTRATION_CONTEXT_NAME,
    ]);
    expect(names(await assembleFor("b"))).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);

    await store.set("b", false);
    expect(names(await assembleFor("a"))).toEqual([USER_CONTEXT_NAME]);
    expect(names(await assembleFor("b"))).toEqual([USER_CONTEXT_NAME]);
    await store.set("a", true);
    expect(names(await assembleFor("a"))).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(names(await assembleFor("b"))).toEqual([USER_CONTEXT_NAME]);
    expect(names(await assembleFor("new"))).toEqual([
      USER_CONTEXT_NAME,
      ORCHESTRATION_CONTEXT_NAME,
    ]);
    expect(warnings).toEqual([]);
  });

  it("有开启会话但缺少用户输入上下文时仍不注入，刷新与重复装配不重复", async () => {
    const { ctx, store, setInput, removeInput, assembleFor, sessionOf } = await setupPrompt();
    const names = (assembly: { contexts: readonly { name: string }[] }): string[] =>
      assembly.contexts.map((entry) => entry.name);
    await store.set("a", true);
    setInput(`${userPrompt}\n\n<!-- nano-flow turn 5 -->`);
    const on = await assembleFor("a");
    expect(names(on)).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(names(await assembleFor("a"))).toEqual([USER_CONTEXT_NAME, ORCHESTRATION_CONTEXT_NAME]);
    expect(names(ctx.systemPrompt.refreshContext(on, { session: sessionOf("a") }))).toEqual([
      USER_CONTEXT_NAME,
      ORCHESTRATION_CONTEXT_NAME,
    ]);

    removeInput();
    const otherPreset = await assembleFor("a");
    expect(names(otherPreset)).toEqual([]);
    expect(
      names(ctx.systemPrompt.refreshContext(otherPreset, { session: sessionOf("a") })),
    ).toEqual([]);
  });
});
