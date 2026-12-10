// 将 src/nano-flow 的 prompts 与 skills 复制到 dist/nano-flow。
import { realpathSync } from "node:fs";
import { cp, mkdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const EXCLUDED = /(?:\.d\.m?ts|\.test\.[^./\\]+|(?:^|[/\\])(?:[^/\\]+\.)?test-support\.[^./\\]+)$/u;
export const shouldCopyAsset = (file) => !EXCLUDED.test(file);

const HERE = fileURLToPath(import.meta.url);
export const copyNanoFlowAssets = async (
  rootDir = resolve(dirname(HERE), ".."),
  target = join(rootDir, "dist", "nano-flow"),
) => {
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true });
  for (const d of ["prompts", "skills"])
    await cp(join(rootDir, "src", "nano-flow", d), join(target, d), {
      recursive: true,
      filter: shouldCopyAsset,
    });
  return target;
};
const isDirectEntry = () => {
  try {
    return Boolean(process.argv[1] && realpathSync(process.argv[1]) === realpathSync(HERE));
  } catch {
    return false;
  }
};
if (isDirectEntry()) console.log("copy-nano-flow-assets: wrote " + (await copyNanoFlowAssets()));
