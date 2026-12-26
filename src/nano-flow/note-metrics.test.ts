import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

const scriptPath = fileURLToPath(
  new URL("./skills/kxh-learning/scripts/note-metrics.py", import.meta.url),
);

type PythonCommand = { command: string; prefix: string[] };

const findPython = (): PythonCommand => {
  const configured = process.env["PYTHON"];
  const candidates: PythonCommand[] = configured
    ? [{ command: configured, prefix: [] }]
    : [
        { command: "python3", prefix: [] },
        { command: "python", prefix: [] },
        { command: "py", prefix: ["-3"] },
      ];
  const found = candidates.find(
    ({ command, prefix }) =>
      spawnSync(command, [...prefix, "--version"], { encoding: "utf8" }).status === 0,
  );
  if (!found) throw new Error("note-metrics 回归测试需要可用的 Python 3");
  return found;
};

const python = findPython();
const tempDirs: string[] = [];

interface CheckFailure {
  file: string;
  metric: string;
  actual: number;
  limit: number;
}

interface MetricsPayload {
  summary: {
    files: number;
    bulletCount: number;
    sectionCount: number;
    line: { max: number; over: number };
    section: { mean: number; p50: number; p90: number; over8: number };
    paragraph: { mean: number; p50: number; p90: number };
  };
  notes?: { file: string; lines: number; bullets: number; sections: number }[];
  check?: { passed: boolean; files: number; failures: CheckFailure[] };
}

const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "note-metrics-"));
  tempDirs.push(dir);
  return dir;
};

const uniform = (counts: number[], length = 1): number[][] =>
  counts.map((count) => Array.from({ length: count }, () => length));

const noteText = (sections: number[][]): string => {
  const blocks = sections.map((lengths, index) =>
    [`## 问题${index + 1}`, ...lengths.map((length) => `- ${"字".repeat(length)}`)].join("\n"),
  );
  return ["# 标题", ...blocks].join("\n\n") + "\n";
};

const writeNote = (dir: string, name: string, sections: number[][]): string => {
  const file = join(dir, name);
  writeFileSync(file, noteText(sections), "utf8");
  return file;
};

const writeLines = (dir: string, name: string, count: number): string => {
  const file = join(dir, name);
  writeFileSync(
    file,
    ["# 行数", ...Array.from({ length: count - 1 }, () => "")].join("\n") + "\n",
    "utf8",
  );
  return file;
};

const run = (args: string[]) =>
  spawnSync(python.command, [...python.prefix, scriptPath, ...args], { encoding: "utf8" });

const stdoutOf = (result: ReturnType<typeof run>): string =>
  typeof result.stdout === "string" ? result.stdout : "";

const parsePayload = (output: string): MetricsPayload => JSON.parse(output) as MetricsPayload;

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("note-metrics.py", () => {
  it("keeps pure statistics and the original JSON shape without --check", () => {
    const dir = makeTempDir();
    writeNote(dir, "ok.md", uniform([1, 2]));
    writeNote(dir, "over-section.md", uniform([9]));

    const plain = run([dir]);
    expect(plain.status).toBe(0);
    expect(stdoutOf(plain)).toContain("篇数 2");
    expect(stdoutOf(plain)).not.toContain("检查");

    const json = run([dir, "--json"]);
    expect(json.status).toBe(0);
    const payload = parsePayload(stdoutOf(json));
    expect(Object.keys(payload)).toEqual(["summary"]);
    expect(payload.summary.files).toBe(2);
    expect(payload.summary.section.mean).toBe(4);
    expect(payload.check).toBeUndefined();

    const detail = run([dir, "--json", "--detail"]);
    expect(detail.status).toBe(0);
    const detailed = parsePayload(stdoutOf(detail));
    expect(detailed.notes?.map((note) => note.bullets)).toEqual([3, 9]);
    expect(detailed.check).toBeUndefined();

    const excluded = run([dir, "--json", "--exclude", "ok.md"]);
    expect(excluded.status).toBe(0);
    expect(parsePayload(stdoutOf(excluded)).summary.files).toBe(1);
  });

  it("rejects unknown options and missing --exclude values instead of ignoring them", () => {
    const dir = makeTempDir();
    const good = writeNote(dir, "good.md", uniform([1, 2]));
    const cases = [
      { args: [good, "--chek", "--json"], message: "未知选项: --chek" },
      { args: [good, "--check", "--json", "--unknown"], message: "未知选项: --unknown" },
      { args: [good, "--check", "-x"], message: "未知选项: -x" },
      { args: [good, "--exclude"], message: "--exclude 缺少值" },
      { args: [good, "--exclude", "--check"], message: "--exclude 缺少值" },
      { args: ["--exclude", "--check", good], message: "--exclude 缺少值" },
      { args: [good, "--check", "--exclude"], message: "--exclude 缺少值" },
      { args: [good, "--check", "--exclude="], message: "--exclude 缺少值" },
    ];

    for (const item of cases) {
      const result = run(item.args);
      expect(result.status, item.args.join(" ")).toBe(2);
      const stderr = typeof result.stderr === "string" ? result.stderr : "";
      expect(stderr, item.args.join(" ")).toContain(item.message);
      expect(stderr, item.args.join(" ")).toContain("用法: python3 note-metrics.py");
      expect(stdoutOf(result), item.args.join(" ")).toBe("");
    }
  });

  it("fails --check when inputs are missing or no valid target remains", () => {
    const dir = makeTempDir();
    const good = writeNote(dir, "good.md", uniform([1, 2]));
    const missing = join(dir, "missing.md");

    const legacy = run([good, missing]);
    expect(legacy.status).toBe(0);
    expect(stdoutOf(legacy)).toContain("篇数 1");
    expect(legacy.stderr).toContain(missing);

    const human = run([good, missing, "--check"]);
    expect(human.status).toBe(1);
    expect(human.stderr).toContain(missing);
    expect(stdoutOf(human)).toContain("检查未通过");
    expect(stdoutOf(human)).toContain("输入路径不存在");
    expect(stdoutOf(human)).toContain(missing);
    expect(stdoutOf(human)).not.toContain("检查通过");

    const json = run([good, missing, "--check", "--json"]);
    expect(json.status).toBe(1);
    const payload = parsePayload(stdoutOf(json));
    expect(payload.summary.files).toBe(1);
    expect(payload.check).toEqual({
      passed: false,
      files: 1,
      failures: [],
      missing: [missing],
    });

    const onlyMissing = run([missing, "--check", "--json"]);
    expect(onlyMissing.status).toBe(1);
    expect(onlyMissing.stderr).toContain(missing);
    const missingPayload = parsePayload(stdoutOf(onlyMissing));
    expect(missingPayload.summary.files).toBe(0);
    expect(missingPayload.check).toEqual({
      passed: false,
      files: 0,
      failures: [],
      missing: [missing],
    });

    const excluded = run([good, "--check", "--json", "--exclude=good.md"]);
    expect(excluded.status).toBe(1);
    expect(excluded.stderr).toContain("没有找到 Markdown 笔记");
    expect(parsePayload(stdoutOf(excluded)).check).toEqual({
      passed: false,
      files: 0,
      failures: [],
    });

    const onlyMissingHuman = run([missing, "--check"]);
    expect(onlyMissingHuman.status).toBe(1);
    expect(stdoutOf(onlyMissingHuman)).toBe("");
    expect(onlyMissingHuman.stderr).toContain("没有找到 Markdown 笔记");
  });

  it("checks a single specified note without being dragged down by older notes", () => {
    const dir = makeTempDir();
    const good = writeNote(dir, "good.md", uniform([1, 2]));
    const bad = writeNote(dir, "bad.md", uniform([9]));

    const single = run([good, "--check", "--json"]);
    expect(single.status).toBe(0);
    const payload = parsePayload(stdoutOf(single));
    expect(payload.summary.files).toBe(1);
    expect(payload.check).toEqual({ passed: true, files: 1, failures: [] });

    const human = run([good, "--check"]);
    expect(human.status).toBe(0);
    expect(stdoutOf(human)).toContain("检查通过：1 篇均未超过上限");

    const singleBad = run([bad, "--check", "--json"]);
    expect(singleBad.status).toBe(1);
    const badPayload = parsePayload(stdoutOf(singleBad));
    expect(badPayload.summary.files).toBe(1);
    expect(badPayload.check?.files).toBe(1);
    expect(badPayload.check?.failures.length).toBeGreaterThan(0);
    expect(badPayload.check?.failures.every((item) => item.file === bad)).toBe(true);

    const wholeDir = run([dir, "--check", "--json"]);
    expect(wholeDir.status).toBe(1);
    const dirPayload = parsePayload(stdoutOf(wholeDir));
    expect(dirPayload.summary.files).toBe(2);
    expect(dirPayload.check?.files).toBe(2);
    expect(dirPayload.check?.failures.some((item) => item.file === bad)).toBe(true);
  });

  it("uses the 377-line limit for statistics and --check: 377 passes, 378 fails, 234 passes", () => {
    const dir = makeTempDir();
    const at377 = writeLines(dir, "at-377.md", 377);
    const old234 = writeLines(dir, "old-234.md", 234);
    const at378 = writeLines(dir, "at-378.md", 378);

    const stats377 = run([at377, "--json"]);
    expect(stats377.status).toBe(0);
    const payload377 = parsePayload(stdoutOf(stats377));
    expect(payload377.summary.line).toEqual({ max: 377, over: 0 });
    expect(payload377.check).toBeUndefined();
    const table377 = stdoutOf(run([at377]));
    expect(table377).toContain("<= 377");
    expect(table377).not.toContain("<= 233");
    const check377 = run([at377, "--check", "--json"]);
    expect(check377.status).toBe(0);
    expect(parsePayload(stdoutOf(check377)).check).toEqual({
      passed: true,
      files: 1,
      failures: [],
    });

    const stats234 = run([old234, "--json"]);
    expect(stats234.status).toBe(0);
    expect(parsePayload(stdoutOf(stats234)).summary.line).toEqual({ max: 234, over: 0 });
    const check234 = run([old234, "--check", "--json"]);
    expect(check234.status).toBe(0);
    expect(parsePayload(stdoutOf(check234)).check).toEqual({
      passed: true,
      files: 1,
      failures: [],
    });

    const stats378 = run([at378, "--json"]);
    expect(stats378.status).toBe(0);
    const payload378 = parsePayload(stdoutOf(stats378));
    expect(payload378.summary.line).toEqual({ max: 378, over: 1 });
    expect(payload378.check).toBeUndefined();
    const check378 = run([at378, "--check", "--json"]);
    expect(check378.status).toBe(1);
    const result378 = parsePayload(stdoutOf(check378));
    expect(result378.check).toEqual({
      passed: false,
      files: 1,
      failures: [{ file: at378, metric: "line", actual: 378, limit: 377 }],
    });
    const human378 = run([at378, "--check"]);
    expect(human378.status).toBe(1);
    expect(stdoutOf(human378)).toContain(`${at378}: line`);
    expect(stdoutOf(human378)).toContain("实际 378 > 上限 377");
  });

  it("passes when each remaining hard limit sits at equality", () => {
    const dir = makeTempDir();
    writeLines(dir, "line.md", 377);
    writeNote(dir, "section-mean.md", uniform([1, 2, 3, 3, 3, 4, 5, 7]));
    writeNote(dir, "section-p90.md", uniform([1, 1, 1, 1, 1, 2, 2, 3, 3, 6, 6]));
    writeNote(dir, "paragraph-mean.md", [
      [20, 25, 28],
      [30, 30, 30],
      [40, 42, 43, 43],
    ]);
    writeNote(dir, "paragraph-quantiles.md", [
      [1, 1, 1],
      [1, 30, 30],
      [30, 30, 54, 54],
    ]);

    const json = run([dir, "--json", "--check"]);
    expect(json.status).toBe(0);
    const payload = parsePayload(stdoutOf(json));
    expect(payload.summary.files).toBe(5);
    expect(payload.check).toEqual({ passed: true, files: 5, failures: [] });

    const human = run([dir, "--check"]);
    expect(human.status).toBe(0);
    expect(stdoutOf(human)).toContain("检查通过：5 篇均未超过上限");
  });

  it("counts 2.2% over-8 sections as passing at equality, not by rounding", () => {
    const dir = makeTempDir();
    const file = writeNote(
      dir,
      "over8-equal.md",
      uniform([...Array.from({ length: 11 }, () => 9), ...Array.from({ length: 489 }, () => 1)]),
    );

    const json = run([file, "--json", "--check"]);
    expect(json.status).toBe(1);
    const payload = parsePayload(stdoutOf(json));
    expect(payload.check?.failures.map((item) => item.metric)).toEqual(["line"]);
  });

  it("fails just-over values per metric without rounding them down", () => {
    const cases: {
      name: string;
      sections?: number[][];
      rawLines?: number;
      metric: string;
      actual: number;
      limit: number;
    }[] = [
      { name: "line", rawLines: 378, metric: "line", actual: 378, limit: 377 },
      {
        name: "section-mean",
        sections: uniform([1, 2, 3, 3, 3, 4, 5, 8]),
        metric: "section.mean",
        actual: 29 / 8,
        limit: 3.5,
      },
      {
        name: "section-p50",
        sections: uniform([0, 0, 3, 4, 4, 4]),
        metric: "section.p50",
        actual: 3.5,
        limit: 3,
      },
      {
        name: "section-p90",
        sections: uniform([0, 0, 0, 0, 0, 0, 0, 0, 0, 7, 7]),
        metric: "section.p90",
        actual: 7,
        limit: 6,
      },
      {
        name: "section-over8",
        sections: uniform([9, ...Array.from({ length: 44 }, () => 2)]),
        metric: "section.over8",
        actual: 100 / 45,
        limit: 2.2,
      },
      {
        name: "paragraph-mean",
        sections: [
          [20, 25, 28],
          [30, 30, 30],
          [40, 42, 43, 44],
        ],
        metric: "paragraph.mean",
        actual: 33.2,
        limit: 33.1,
      },
      {
        name: "paragraph-p50",
        sections: [
          [1, 1, 1],
          [1, 30, 31],
          [31, 31, 31, 31],
        ],
        metric: "paragraph.p50",
        actual: 30.5,
        limit: 30,
      },
      {
        name: "paragraph-p90",
        sections: [
          [1, 1, 1],
          [1, 1, 1],
          [1, 30, 55, 55],
        ],
        metric: "paragraph.p90",
        actual: 55,
        limit: 54,
      },
    ];

    for (const item of cases) {
      const dir = makeTempDir();
      const file = join(dir, `${item.name}.md`);
      if (item.rawLines) {
        writeLines(dir, `${item.name}.md`, item.rawLines);
      } else {
        writeNote(dir, `${item.name}.md`, item.sections ?? []);
      }

      const json = run([file, "--json", "--check"]);
      expect(json.status, item.name).toBe(1);
      const payload = parsePayload(stdoutOf(json));
      expect(payload.check?.passed, item.name).toBe(false);
      expect(payload.check?.failures, item.name).toHaveLength(1);
      const failure = payload.check?.failures[0];
      expect(failure?.file, item.name).toBe(file);
      expect(failure?.metric, item.name).toBe(item.metric);
      expect(failure?.actual, item.name).toBeCloseTo(item.actual, 10);
      expect(failure?.limit, item.name).toBe(item.limit);

      const human = run([file, "--check"]);
      expect(human.status, item.name).toBe(1);
      const output = stdoutOf(human);
      expect(output, item.name).toContain("检查未通过");
      expect(output, item.name).toContain(`${file}: ${item.metric}`);
      expect(output, item.name).toContain(`上限 ${item.limit}`);
    }
  });

  it("checks every note separately even when pooled directory stats pass", () => {
    const dir = makeTempDir();
    const bad = writeNote(dir, "bad.md", uniform([0, 0, 3, 4, 4, 4]));
    writeNote(dir, "good.md", uniform([1, 1, 1, 1, 1, 1]));

    const json = run([dir, "--json", "--detail", "--check"]);
    expect(json.status).toBe(1);
    const payload = parsePayload(stdoutOf(json));
    expect(payload.summary.section.mean).toBeLessThanOrEqual(3.5);
    expect(payload.summary.section.p50).toBeLessThanOrEqual(3);
    expect(payload.summary.section.p90).toBeLessThanOrEqual(6);
    expect(payload.summary.section.over8).toBeLessThanOrEqual(2.2);
    expect(payload.summary.paragraph.mean).toBeLessThanOrEqual(33.1);
    expect(payload.notes).toHaveLength(2);
    expect(payload.check?.passed).toBe(false);
    expect(payload.check?.failures).toEqual([
      { file: bad, metric: "section.p50", actual: 3.5, limit: 3 },
    ]);
  });
});
