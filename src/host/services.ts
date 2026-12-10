import type { NanoFlowSettings } from "../contract.js";
import { isRecord } from "../shared/guards.js";

export const NANO_FLOW_SERVICE = "toolkitNanoFlow";
export interface ToolkitNanoFlowFacade {
  settings(): NanoFlowSettings;
  rebindSession(sessionId: string, planDirectory: string, workspace: string): Promise<void>;
}
export type HostSession = { readonly header?: { readonly cwd?: string } };
export type HostSessionStore = { get(id: string): HostSession | undefined };
export type HostSessionPersistence = {
  list(): Promise<readonly { readonly header: { readonly id: string } }[]>;
};

export const serviceOf = <T>(ctx: { get(key: string): unknown }, key: string): T | undefined => {
  try {
    return (ctx.get(key) as T | undefined) ?? undefined;
  } catch {
    return undefined;
  }
};
export const hasMethod = <T>(service: unknown, method: string): service is T =>
  isRecord(service) && typeof service[method] === "function";
