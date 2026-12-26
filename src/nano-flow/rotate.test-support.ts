import { Context, getTraceable, symbols } from "@deepseek-ai/cordis";
import { vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, NANO_FLOW_PRESET_ID } from "../contract.js";
import { attachRotation, type RotationSession } from "./rotate.js";

export type Listener = (session: unknown, event: unknown) => void;
export type EventSnap = { readonly type: string; readonly seq?: number; readonly data?: unknown };
export type Stress = {
  readonly pressureTokens?: number;
  readonly projectedTokens?: number;
  readonly contextWindow?: number;
};
export type ChangeListener = (
  session: RotationSession,
  key: string,
  value: unknown,
  seq: number,
) => void;

export const flushMicrotasks = async (rounds = 30): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

export const textOf = (req: Record<string, unknown>): string =>
  (req["content"] as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";

export const promptLabel = (req: Record<string, unknown>): string => {
  const text = textOf(req);
  if (text.includes("（轮转前检查点）")) return "PRE";
  if (text.includes("（轮转后恢复）")) return "POST";
  return text.slice(0, 6);
};

export const readyAgent = () => ({ ctx: {}, whenIdle: vi.fn(async (): Promise<void> => {}) });

export const makeSession = (
  id: string,
  events: EventSnap[],
  header?: Record<string, unknown>,
): RotationSession => ({
  id,
  header: { agentPreset: NANO_FLOW_PRESET_ID, ...header },
  snapshotEvents: () => events,
});

const createEvents = () => {
  const listeners = new Set<Listener>();
  const subscribe = (listener: Listener): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const emit = (session: unknown, event: unknown): void => {
    for (const listener of Array.from(listeners)) listener(session, event);
  };
  return { listeners, subscribe, emit };
};

const createPressureFeed = (initial?: Stress) => {
  const pressureBySession = new WeakMap<object, Stress>();
  let defaultStress = initial;
  const getProjections = vi.fn(
    (session: RotationSession, _keys: string[]): { values: { contextPressure?: Stress } } => {
      const value = pressureBySession.get(session) ?? defaultStress;
      return { values: value === undefined ? {} : { contextPressure: value } };
    },
  );
  const changeListeners = new Set<ChangeListener>();
  const onChanged = vi.fn((listener: ChangeListener): (() => void) => {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  });
  const notify = (session: RotationSession): void => {
    for (const listener of Array.from(changeListeners)) {
      listener(session, "contextPressure", {}, 1);
    }
  };
  const emitPressure = (session: RotationSession, pressure?: Stress): void => {
    if (pressure === undefined) pressureBySession.delete(session);
    else pressureBySession.set(session, pressure);
    notify(session);
  };
  const storePressure = (session: RotationSession, pressure: Stress): void => {
    pressureBySession.set(session, pressure);
  };
  return {
    getProjections,
    onChanged,
    changeCount: () => changeListeners.size,
    emitPressure,
    storePressure,
  };
};

export type HarnessOptions = {
  rotateAt?: number;
  presetId?: string;
  omitCtrl?: boolean;
  nonFnPrompt?: boolean;
  omitMeter?: boolean;
  omitSubscribe?: boolean;
  omitProjections?: boolean;
  omitOnChanged?: boolean;
  proxy?: boolean;
  pressure?: Stress | undefined;
  beforeAttach?: (maps: {
    agentsMap: Map<string, unknown>;
    sessionsMap: Map<string, RotationSession>;
  }) => void;
};

const createServiceTable = (
  opts: HarnessOptions | undefined,
  ctrl: { prompt: unknown },
  feed: ReturnType<typeof createPressureFeed>,
  meter: unknown,
  composedPreset: ReturnType<typeof vi.fn>,
  serviceFor: ReturnType<typeof vi.fn>,
  agentsMap: Map<string, unknown>,
  sessionsMap: Map<string, RotationSession>,
): Record<string, unknown> => {
  const sessionController = opts?.proxy
    ? getTraceable(
        new Context(),
        Object.assign(ctrl, { ctx: new Context(), [symbols.tracker]: { property: "ctx" } }),
      )
    : ctrl;
  const projections = opts?.omitOnChanged
    ? { getProjections: feed.getProjections }
    : { getProjections: feed.getProjections, onChanged: feed.onChanged };
  return {
    ...(opts?.omitCtrl ? {} : { sessionController }),
    ...(opts?.omitMeter ? {} : { tokenMeter: meter }),
    ...(opts?.omitProjections ? {} : { sessionProjections: projections }),
    agents: { get: (id: string) => agentsMap.get(id) },
    agentPresets: { composedPreset, serviceFor },
    sessions: { list: () => Array.from(sessionsMap.values()) },
  };
};

const createSettingsControl = (opts?: HarnessOptions) => {
  let rotateAt = opts?.rotateAt ?? 0.55;
  const listeners = new Set<() => void>();
  const onSettingsChange = vi.fn((listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  const emit = (): void => {
    for (const listener of Array.from(listeners)) listener();
  };
  return {
    current: () => ({ ...DEFAULT_NANO_FLOW_SETTINGS, rotateAt }),
    onSettingsChange,
    changeRotateAt: (next: number): void => {
      rotateAt = next;
      emit();
    },
    listenerCount: () => listeners.size,
  };
};

export const createHarness = (opts?: HarnessOptions) => {
  const events = createEvents();
  const warnings: string[] = [];
  const origPrompt = vi.fn(
    async (_req: Record<string, unknown>, _sig: AbortSignal): Promise<{ accepted: boolean }> => ({
      accepted: true,
    }),
  );
  const ctrl = opts?.nonFnPrompt
    ? ({ prompt: "not-a-fn" } as unknown as {
        prompt: (req: Record<string, unknown>, sig: AbortSignal) => Promise<{ accepted: boolean }>;
      })
    : { prompt: origPrompt };
  const pressureFn = vi.fn(
    (_s: RotationSession): { pressureTokens?: number; contextWindow?: number } => ({
      pressureTokens: 800,
      contextWindow: 1000,
    }),
  );
  const meter = { contextPressure: pressureFn };
  const feed = createPressureFeed(
    opts && "pressure" in opts
      ? opts.pressure
      : {
          projectedTokens: 550,
          contextWindow: 1000,
        },
  );
  const compactNow = vi.fn(async (_agent: unknown, _sig: AbortSignal): Promise<unknown> => ({}));
  const composedPreset = vi.fn((_ctx: unknown): string | undefined => NANO_FLOW_PRESET_ID);
  const serviceFor = vi.fn((_agent: unknown, name: string): unknown =>
    name === "compaction" ? { compactNow } : undefined,
  );
  const agentsMap = new Map<string, unknown>();
  const sessionsMap = new Map<string, RotationSession>();
  const serviceTable = createServiceTable(
    opts,
    ctrl,
    feed,
    meter,
    composedPreset,
    serviceFor,
    agentsMap,
    sessionsMap,
  );
  const settings = createSettingsControl(opts);
  opts?.beforeAttach?.({ agentsMap, sessionsMap });
  const detach = attachRotation({
    services: { get: (k: string) => serviceTable[k] },
    logger: { warn: (m: string) => warnings.push(m) },
    settings: settings.current,
    sessionOf: (id: string) => sessionsMap.get(id),
    onSettingsChange: settings.onSettingsChange,
    ...(opts?.presetId !== undefined ? { presetId: opts.presetId } : {}),
    ...(opts?.omitSubscribe ? {} : { subscribe: events.subscribe }),
  });
  return {
    ctrl,
    origPrompt,
    pressureFn,
    meter,
    ...feed,
    compactNow,
    composedPreset,
    serviceFor,
    agentsMap,
    sessionsMap,
    warnings,
    emit: events.emit,
    subscribe: events.subscribe,
    subscriptions: events.listeners,
    onSettingsChange: settings.onSettingsChange,
    settingsChangeCount: settings.listenerCount,
    changeRotateAt: settings.changeRotateAt,
    detach,
  };
};
