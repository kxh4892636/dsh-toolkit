import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

import type {
  SkillCandidate,
  SkillDefinition,
  SkillLookupOptions,
  SkillProvider,
} from "@deepseek-ai/dsh-skill";

import { parseSkillText } from "../nested-skill/parse.js";
import { isRecord } from "../shared/guards.js";

// 优先级略高于项目 .agents/skills（201）；仅缓存非空目录，读失败或为空时清理以便重试。
const RANK = 200;
const PROVIDER = "nano-flow-assets";
type Catalog = { candidates: readonly SkillCandidate[]; contents: ReadonlyMap<string, string> };
const cache = new Map<string, Promise<Catalog>>();

const loadCatalog = async (skillsDir: string): Promise<Catalog> => {
  const contents = new Map<string, string>();
  const entries = await readdir(skillsDir, { withFileTypes: true }).catch(() => null);
  if (!entries) {
    cache.delete(skillsDir);
    return { candidates: [], contents };
  }
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  const candidates = (
    await Promise.all(
      dirs.map(async (dir): Promise<SkillCandidate | undefined> => {
        const path = join(skillsDir, dir);
        const file = join(path, "SKILL.md");
        const raw = await readFile(file, "utf8").catch(() => undefined);
        const p = raw === undefined ? undefined : parseSkillText(raw);
        if (!p) return undefined;
        contents.set(file, p.content);
        return {
          path: file,
          name: p.name,
          description: p.description,
          invocation: p.invocation,
          source: "bundled",
          provider: PROVIDER,
          resourceBase: { kind: "directory", path },
          rank: RANK,
          locator: { file },
          ...(p.whenToUse !== undefined && { whenToUse: p.whenToUse }),
          ...(p.metadata !== undefined && { metadata: p.metadata }),
        };
      }),
    )
  ).filter((x): x is SkillCandidate => x !== undefined);
  if (candidates.length === 0) cache.delete(skillsDir);
  return { candidates, contents };
};

export const createAssetSkillProvider = (skillsDir: string): SkillProvider => {
  const catalog = (): Promise<Catalog> => {
    let hit = cache.get(skillsDir);
    if (!hit) {
      hit = loadCatalog(skillsDir).catch((err: unknown) => {
        cache.delete(skillsDir);
        throw err;
      });
      cache.set(skillsDir, hit);
    }
    return hit;
  };
  return {
    name: PROVIDER,
    list: async (o: SkillLookupOptions): Promise<readonly SkillCandidate[]> =>
      o.signal?.aborted ? [] : await catalog().then((c) => (o.signal?.aborted ? [] : c.candidates)),
    get: async (c: SkillCandidate, o: SkillLookupOptions): Promise<SkillDefinition | undefined> => {
      const file = isRecord(c.locator) ? c.locator["file"] : undefined;
      if (o.signal?.aborted || typeof file !== "string") return undefined;
      const content = (await catalog()).contents.get(file);
      if (o.signal?.aborted || content === undefined) return undefined;
      const { rank: _r, locator: _l, ...summary } = c;
      return { ...summary, content };
    },
  };
};
