import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const ORIGINAL_VITEST = process.env["VITEST"];
const ORIGINAL_DSH_HOME = process.env["DSH_HOME"];
const tempDirs: string[] = [];

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
};

afterEach(async () => {
  restoreEnv("VITEST", ORIGINAL_VITEST);
  restoreEnv("DSH_HOME", ORIGINAL_DSH_HOME);
  vi.resetModules();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const makeHome = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "dsh-mount-report-"));
  tempDirs.push(dir);
  return dir;
};

describe("mount-report", () => {
  it("stays disabled under VITEST=true without writing to disk", async () => {
    const home = await makeHome();
    process.env["DSH_HOME"] = home;
    process.env["VITEST"] = "true";
    vi.resetModules();
    const { recordMount } = await import("./mount-report.js");

    recordMount("entry", { via: "root" });
    expect(existsSync(join(home, "toolkit", "nano-flow-mount.json"))).toBe(false);
  });

  it("lazily restores same-PID stages from disk and resets stale PID reports", async () => {
    const home = await makeHome();
    const reportPath = join(home, "toolkit", "nano-flow-mount.json");
    await mkdir(join(home, "toolkit"), { recursive: true });
    await writeFile(
      reportPath,
      JSON.stringify({
        at: "2026-01-01T00:00:00.000Z",
        pid: process.pid,
        stages: { entry: { via: "root" } },
      }),
      "utf8",
    );

    process.env["DSH_HOME"] = home;
    process.env["VITEST"] = "false";
    vi.resetModules();
    const mod1 = await import("./mount-report.js");
    mod1.recordMount("ready", { section: "nano-flow:system" });

    const merged = JSON.parse(await readFile(reportPath, "utf8")) as {
      pid: number;
      stages: Record<string, Record<string, unknown>>;
    };
    expect(merged.pid).toBe(process.pid);
    expect(merged.stages["entry"]).toEqual({ via: "root" });
    expect(merged.stages["ready"]).toEqual({ section: "nano-flow:system" });

    // 不同 PID 的旧报告应被丢弃，只保留当前进程阶段。
    await writeFile(
      reportPath,
      JSON.stringify({
        at: "2026-01-01T00:00:00.000Z",
        pid: process.pid + 1,
        stages: { stale: { old: true } },
      }),
      "utf8",
    );
    vi.resetModules();
    const mod2 = await import("./mount-report.js");
    mod2.recordMount("rotation", { tokenMeter: true });

    const fresh = JSON.parse(await readFile(reportPath, "utf8")) as {
      stages: Record<string, Record<string, unknown>>;
    };
    expect(fresh.stages["stale"]).toBeUndefined();
    expect(fresh.stages["rotation"]).toEqual({ tokenMeter: true });

    // disableMountReport 后不再写入新阶段。
    mod2.disableMountReport();
    mod2.recordMount("error", { message: "ignored" });
    const afterDisable = JSON.parse(await readFile(reportPath, "utf8")) as {
      stages: Record<string, Record<string, unknown>>;
    };
    expect(afterDisable.stages["error"]).toBeUndefined();
  });
});
