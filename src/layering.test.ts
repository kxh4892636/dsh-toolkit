import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const DIST_CLIENT = fileURLToPath(new URL("../dist/client.js", import.meta.url));

/** 收集 src 下全部生产源文件（含 .ts 与 .tsx，跳过测试、声明与测试替身）。 */
const sourceFiles = (): string[] => {
  const files: string[] = [];
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!/\.tsx?$/u.test(entry.name)) continue;
      if (/\.test\.tsx?$/u.test(entry.name)) continue;
      if (entry.name.endsWith(".d.ts") || entry.name === "test-primitives.ts") continue;
      files.push(full);
    }
  };
  walk(SRC);
  return files;
};

const toPosix = (path: string): string => path.replaceAll("\\", "/");

/** 取出一个文件里所有 import/export from 的原始模块说明符。 */
const specifiersOf = (file: string): string[] => {
  const text = readFileSync(file, "utf8");
  const specs: string[] = [];
  for (const match of text.matchAll(/from ["']([^"']+)["']/g)) {
    const specifier = match[1];
    if (specifier) specs.push(specifier);
  }
  return specs;
};

/** 取出一个文件里所有相对 import 的目标（绝对路径）。 */
const importsOf = (file: string): string[] =>
  specifiersOf(file)
    .filter((specifier) => specifier.startsWith("."))
    .map((specifier) => join(file, "..", specifier.replace(/\.[mc]?[jt]sx?$/u, ".ts")));

const violations = (predicate: (from: string, to: string) => string | undefined): string[] => {
  const found: string[] = [];
  for (const file of sourceFiles()) {
    for (const target of importsOf(file)) {
      const reason = predicate(toPosix(relative(SRC, file)), toPosix(relative(SRC, target)));
      if (reason !== undefined) found.push(reason);
    }
  }
  return found;
};

describe("分层依赖", () => {
  it("shared 不依赖 host / client / nano-flow / nested-skill", () => {
    const bad = violations((from, to) => {
      if (!from.startsWith("shared/")) return undefined;
      if (/^(host|client|nano-flow|nested-skill)\//u.test(to)) return from + " -> " + to;
      return undefined;
    });
    expect(bad).toEqual([]);
  });

  it("nested-skill 不依赖 host / client / nano-flow", () => {
    const bad = violations((from, to) => {
      if (!from.startsWith("nested-skill/")) return undefined;
      if (/^(host|client|nano-flow)\//u.test(to)) return from + " -> " + to;
      return undefined;
    });
    expect(bad).toEqual([]);
  });

  it("nano-flow 不依赖 client", () => {
    const bad = violations((from, to) => {
      if (!from.startsWith("nano-flow/")) return undefined;
      if (to.startsWith("client/")) return from + " -> " + to;
      return undefined;
    });
    expect(bad).toEqual([]);
  });

  it("client 不依赖 host（两端分别打包）", () => {
    const clientFiles = sourceFiles().filter((f) =>
      toPosix(relative(SRC, f)).startsWith("client/"),
    );
    expect(clientFiles.some((f) => f.endsWith(".tsx"))).toBe(true);

    const bad = violations((from, to) => {
      if (!from.startsWith("client/")) return undefined;
      if (to.startsWith("host/") || to.startsWith("nano-flow/") || to.startsWith("nested-skill/"))
        return from + " -> " + to;
      return undefined;
    });
    expect(bad).toEqual([]);
  });

  it("client 源码与 dist/client.js 产物遵守浏览器打包边界", () => {
    const forbiddenHostDeps =
      /^(?:node:|@deepseek-ai\/(?:cordis|dsh-fs|dsh-home-paths|dsh-skill|schemastery)|chokidar|yaml)/u;
    const badSpecs: string[] = [];
    for (const file of sourceFiles()) {
      const rel = toPosix(relative(SRC, file));
      if (!rel.startsWith("client/")) continue;
      for (const spec of specifiersOf(file)) {
        if (forbiddenHostDeps.test(spec)) badSpecs.push(rel + " -> " + spec);
      }
    }
    expect(badSpecs).toEqual([]);

    if (existsSync(DIST_CLIENT)) {
      const bundle = readFileSync(DIST_CLIENT, "utf8");
      expect(bundle).toContain("window.__ModuleLoader__.load({");
      expect(bundle).toContain('id: "@kxh4892636/dsh-toolkit"');
      expect(bundle).not.toMatch(/require\(["']node:/u);
      const allowedExternal = new Set([
        "react",
        "react/jsx-runtime",
        "react-dom",
        "react-dom/client",
        "@deepseek-ai/dsh-client-ui-primitives/client",
      ]);
      const externalReqs = [...bundle.matchAll(/require\((["'])([^"']+)\1\)/g)].map((m) => m[2]!);
      for (const req of externalReqs) {
        expect(allowedExternal.has(req)).toBe(true);
      }
    }
  });
});
