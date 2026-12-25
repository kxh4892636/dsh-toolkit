import { isRecord } from "../shared/guards.js";

export const PLAN_SESSION_SERVICE = "toolkitPlanSession";
export interface ToolkitPlanSessionFacade {
  sessionLogPath(sessionId: string): Promise<string | undefined>;
}
export const serviceOf = <T>(ctx: { get(key: string): unknown }, key: string): T | undefined => {
  try {
    return (ctx.get(key) as T | undefined) ?? undefined;
  } catch {
    return undefined;
  }
};
export const hasMethod = <T>(service: unknown, method: string): service is T =>
  isRecord(service) && typeof service[method] === "function";
