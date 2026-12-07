import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vite-plus/test";

// @ts-expect-error build script is plain ESM without declaration file
import { copyNanoFlowAssets, shouldCopyAsset } from "../scripts/copy-nano-flow-assets.mjs";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

interface Manifest {
  scripts: Record<string, string>;
  files: readonly string[];
}

const readManifest = async (): Promise<Manifest> =>
  JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as Manifest;

const listFilesRecursive = async (root: string): Promise<string[]> => {
  const results: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) await walk(full);
      else results.push(relative(root, full).replaceAll("\\", "/"));
    }
  };
  await walk(root);
  return results;
};

describe("打包契约", () => {
  it("构建挂在 prepack 上：pnpm pack 与 pnpm publish 都会跑", async () => {
    const { scripts } = await readManifest();
    // pnpm pack 的生命周期只有 prepack / prepare / postpack；prepublishOnly 仅随 publish 执行，
    // 挂在那里打包会静默带上陈旧 dist（缺 dist/nano-flow/）。
    expect(scripts["prepublishOnly"]).toBeUndefined();
    expect(scripts["prepack"]).toContain("build");
  });

  it("build 产出打包所需的全部 dist（宿主半、客户端半、nano-flow 资产）", async () => {
    const { scripts, files } = await readManifest();
    expect(files).toContain("dist");
    expect(scripts["build"]).toContain("copy-nano-flow-assets.mjs");
    expect(scripts["build"]).toContain("wrap-client.mjs");
  });

  it("copy-nano-flow-assets 过滤测试与类型声明，并保持 templates/guide.md 为 0 字节", async () => {
    expect(shouldCopyAsset("/a/b/pacing.mjs")).toBe(true);
    expect(shouldCopyAsset("/a/b/pacing.test.ts")).toBe(false);
    expect(shouldCopyAsset("/a/b/pacing.d.mts")).toBe(false);
    expect(shouldCopyAsset("/a/b/test-support.ts")).toBe(false);
    expect(shouldCopyAsset("/a/b/index.test-support.ts")).toBe(false);

    const tempDir = await mkdtemp(join(tmpdir(), "dsh-toolkit-pack-"));
    try {
      const target = join(tempDir, "nano-flow");
      await copyNanoFlowAssets(packageRoot, target);
      const copied = await listFilesRecursive(target);
      expect(copied).toContain("prompts/system.md");
      expect(copied).toContain("prompts/user.md");
      expect(copied).toContain("scripts/check-domain.mjs");
      expect(copied).toContain("scripts/dream-scan.mjs");
      expect(copied).toContain("scripts/lib/base.mjs");
      expect(copied).toContain("scripts/lib/pacing.mjs");
      expect(copied).toContain("scripts/lib/scan-plan.mjs");
      expect(copied.filter((file) => /(?:\.test\.|\.d\.m?ts|test-support\.)/u.test(file))).toEqual(
        [],
      );
      const guideStats = await stat(join(target, "templates", "guide.md"));
      expect(guideStats.size).toBe(0);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
