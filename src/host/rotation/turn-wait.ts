import type { WaitForTurnEnd } from "../../nano-flow/session/rotate.js";
import { isRecord } from "../../shared/record.js";

/** 订阅 `session/event` 并返回退订函数的窄接口。 */
export type SessionEventSubscriber = (
  listener: (session: unknown, event: unknown) => void,
) => () => void;

/**
 * 构造等某会话下一个 `turn/end` 的函数。
 *
 * 插件注入的那一轮走的是真实 `prompt`：准入即返回（只入 inbox），因此「这一轮跑完了」
 * 只能由会话事件判定，宿主没有提供「某条消息跑完」的 promise。超时与取消都以 reject
 * 表达，由轮转方按失败处理（只 warn，不阻断用户消息）。
 * @param subscribe - 订阅 `session/event` 的函数。
 * @returns 供轮转使用的 `WaitForTurnEnd` 实现。
 */
export const createWaitForTurnEnd = (subscribe: SessionEventSubscriber): WaitForTurnEnd => {
  return ({ sessionId, signal, afterTurn, timeoutMs }): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: () => void = () => {};
      const onAbort = (): void => {
        finish(signal.reason ?? new Error("rotation wait aborted"));
      };
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        unsubscribe();
        if (error === undefined) resolve();
        else reject(error);
      };
      timer = setTimeout(() => finish(new Error(`no turn/end within ${timeoutMs} ms`)), timeoutMs);
      unsubscribe = subscribe((session: unknown, event: unknown): void => {
        if (!isRecord(session) || session["id"] !== sessionId) return;
        if (!isRecord(event) || event["type"] !== "turn/end") return;
        // 只认注入之后那一轮：更早的轮次结束时开跑压缩会撞上 busy。
        const data = event["data"];
        const turn = isRecord(data) ? data["turn"] : undefined;
        if (afterTurn !== undefined && typeof turn === "number" && turn <= afterTurn) return;
        finish();
      });
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
};
