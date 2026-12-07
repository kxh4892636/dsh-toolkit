// 把 src/nano-flow 里按能力分目录的资产映射成 dist/nano-flow 的发布布局。
// 源码按领域分（session / documents / dream / skills），发布包的
// prompts / templates / skills / scripts 是稳定的运行时契约。
import { realpathSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXCLUDED_ASSET =
  /(?:\.d\.m?ts|\.test\.[^./\\]+|(?:^|[/\\])(?:[^/\\]+\.)?test-support\.[^./\\]+)$/u;

export const shouldCopyAsset = (file) => !EXCLUDED_ASSET.test(file);

const entries = [
  { from: "session/prompts", to: "prompts" },
  { from: "documents/templates", to: "templates" },
  { from: "skills", to: "skills" },
  { from: "documents/check-domain.mjs", to: "scripts/check-domain.mjs" },
  { from: "documents/lib", to: "scripts/lib" },
  { from: "dream/scan.mjs", to: "scripts/dream-scan.mjs" },
];

export const copyNanoFlowAssets = async (
  rootDir = resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  target = join(rootDir, "dist", "nano-flow"),
) => {
  const source = join(rootDir, "src", "nano-flow");
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const entry of entries) {
    await cp(join(source, entry.from), join(target, entry.to), {
      recursive: true,
      filter: shouldCopyAsset,
    });
  }
  return target;
};

const samePath = (left, right) => {
  try {
    return realpathSync(left) === realpathSync(right);
  } catch {
    return false;
  }
};

const invoked = process.argv[1] ?? "";
if (invoked !== "" && samePath(invoked, fileURLToPath(import.meta.url))) {
  const target = await copyNanoFlowAssets();
  console.log(`copy-nano-flow-assets: wrote ${target}`);
}
