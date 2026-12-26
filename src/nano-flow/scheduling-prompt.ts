import type { Context } from "@deepseek-ai/cordis";
import type { PromptPresentation } from "@deepseek-ai/dsh-system-prompt";

import { USER_CONTEXT_NAME } from "./plugin.js";
import { readPromptAsset, resolveAssetsRoot } from "./runtime.js";

export const ORCHESTRATION_CONTEXT_NAME = "nano-flow:orchestration";

export const applySchedulingPrompt = (
  assembly: Pick<PromptPresentation, "contexts">,
  enabled: boolean,
  orchestration: string,
): void => {
  const { contexts } = assembly;
  for (let i = contexts.length - 1; i >= 0; i--) {
    if (contexts[i]?.name === ORCHESTRATION_CONTEXT_NAME) contexts.splice(i, 1);
  }
  if (!enabled || !orchestration) return;
  const inputIndex = contexts.findIndex((entry) => entry.name === USER_CONTEXT_NAME);
  if (inputIndex < 0) return;
  contexts.splice(inputIndex + 1, 0, {
    name: ORCHESTRATION_CONTEXT_NAME,
    text: orchestration,
    interpolate: false,
  });
};

export const attachSchedulingPrompt = (
  ctx: Pick<Context, "effect" | "on">,
  enabled: (sessionId: string) => boolean,
): void => {
  const orchestration = readPromptAsset(
    resolveAssetsRoot(import.meta.url),
    "orchestration.md",
  ).trim();
  ctx.effect(
    () =>
      ctx.on("system-prompt/assemble", async (_assembly, context, next) => {
        const assembly = await next();
        const sessionId = context.session?.id;
        applySchedulingPrompt(
          assembly,
          sessionId !== undefined && enabled(sessionId),
          orchestration,
        );
        return assembly;
      }),
    "toolkit: nano-flow scheduling prompt",
  );
};
