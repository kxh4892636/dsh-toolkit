import { useEffect, useState } from "react";
import {
  NANO_FLOW_NOTES_REFRESH_MS,
  NANO_FLOW_PRESET_ID,
  type NotesSnapshot,
} from "../../contract.js";
import { fetchNanoFlowNotes } from "../host-api.js";

/**
 * 按会话轮询未完成 note 快照：仅在 nano-flow 预设下发起请求；
 * 会话刚打开返回 `null` 时 1s 重试最多 3 次，请求失败时保留上一次快照。
 * @param sessionId - 当前会话 id。
 * @param preset - 当前会话的 Agent 预设投影值。
 * @returns 未就绪时 `undefined`、无快照时 `null`、有快照时返回快照对象。
 */
export const useNotesSnapshot = (
  sessionId: string,
  preset: unknown,
): NotesSnapshot | null | undefined => {
  const [snapshot, setSnapshot] = useState<NotesSnapshot | null | undefined>(undefined);

  useEffect(() => {
    setSnapshot(undefined);
    if (preset !== NANO_FLOW_PRESET_ID) return;

    const controller = new AbortController();
    let retries = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const clearRetry = (): void => {
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };

    const load = (): void => {
      fetchNanoFlowNotes(sessionId, controller.signal)
        .then((next) => {
          if (controller.signal.aborted) return;
          setSnapshot(next);
          clearRetry();
          // 会话刚打开时宿主可能还没登记，1s 后再试几次。
          if (next === null && retries < 3) {
            retries += 1;
            retryTimer = setTimeout(load, 1_000);
          }
        })
        .catch(() => {
          // 宿主路由不可达或响应损坏时保持上一次快照；面板下次轮询再试。
        });
    };

    load();
    const timer = setInterval(load, NANO_FLOW_NOTES_REFRESH_MS);
    return (): void => {
      controller.abort();
      clearInterval(timer);
      clearRetry();
    };
  }, [preset, sessionId]);

  return snapshot;
};
