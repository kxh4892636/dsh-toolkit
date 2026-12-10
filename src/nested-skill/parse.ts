import type { SkillInvocationPolicy } from "@deepseek-ai/dsh-skill";
import { parse as parseYaml } from "yaml";
import { isRecord } from "../shared/guards.js";
const FRONTMATTER = /^---\r?\n(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/u;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LEGACY = ["disableModelInvocation", "modelInvocable", "userInvocable"] as const;
export interface ParsedSkillMeta {
  name: string;
  description: string;
  whenToUse?: string;
  invocation: SkillInvocationPolicy;
  metadata?: Record<string, unknown>;
}
export interface ParsedSkill extends ParsedSkillMeta {
  content: string;
}
const parseFrontmatter = (block: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = parseYaml(block);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
};
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const bool = (d: Record<string, unknown>, k: string): boolean | undefined | null => {
  if (!Object.hasOwn(d, k)) return undefined;
  const v = d[k];
  if (typeof v === "boolean") return v;
  if (typeof v !== "string" && typeof v !== "number") return null;
  const s = String(v);
  return /^(true|yes|on|1)$/i.test(s) ? true : /^(false|no|off|0)$/i.test(s) ? false : null;
};
const parseParts = (raw: string): [ParsedSkillMeta, number] | undefined => {
  const m = FRONTMATTER.exec(raw);
  const d = m && parseFrontmatter(m[1] ?? "");
  if (!m || !d) return undefined;
  const [name, description] = [str(d["name"]), str(d["description"])];
  if (!name || !description || !SKILL_NAME.test(name) || LEGACY.some((k) => Object.hasOwn(d, k)))
    return undefined;
  const [dis, usr] = [bool(d, "disable-model-invocation"), bool(d, "user-invocable")];
  if (dis === null || usr === null) return undefined;
  const meta: ParsedSkillMeta = {
    name,
    description,
    invocation: { modelInvocable: dis !== true, userInvocable: usr !== false },
  };
  const when = str(d["whenToUse"]);
  if (when) meta.whenToUse = when;
  if (isRecord(d["metadata"])) meta.metadata = d["metadata"];
  return [meta, m[0].length];
};
export const parseSkillMeta = (raw: string): ParsedSkillMeta | undefined => parseParts(raw)?.[0];
export const parseSkillText = (raw: string): ParsedSkill | undefined => {
  const p = parseParts(raw);
  return p && { ...p[0], content: raw.slice(p[1]).trim() };
};
