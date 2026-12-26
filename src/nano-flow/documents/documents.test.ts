import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { DEFAULT_NANO_FLOW_SETTINGS, type NanoFlowSettings } from "../../contract.js";
import type { ToolRuntime } from "../runtime.js";
import { createCheckTool } from "./check.js";
import {
  GENERATED_MARKER,
  checkRelatedSection,
  findTrackedRange,
  formatText,
  linkTarget,
  normalizeCell,
  renderAdrIndex,
  renderNotesIndex,
  renderQuestionsIndex,
  renderTracked,
  renderWorkflowsIndex,
  syncTrackedSection,
  validateRelations,
  type ContextDocInput,
  type NoteRowInput,
} from "./render.js";
import {
  DEFAULT_CHECK_LIMITS,
  collapseToSingleLine,
  createWorkspaceWriter,
  isSingleLine,
  isValidDate,
  nameProblem,
  normalizeLimits,
  parseFrontmatter,
  planFieldFixes,
  propagateRenames,
  relativePath,
  removeFrontmatterKey,
  setFrontmatterScalar,
  sortByName,
  validateDocHeaders,
  yamlEscape,
  type Issue,
} from "./rules.js";
import { checkWorkspace, clearDocCache, collectDirtyPaths } from "./validate.js";

const tempDirs: string[] = [];

const makeTempDir = (prefix = "dsh-docs-test-"): string => {
  const temp = resolve(".temp");
  fs.mkdirSync(temp, { recursive: true });
  const dir = fs.mkdtempSync(join(temp, prefix));
  fs.mkdirSync(join(dir, ".agents"));
  fs.writeFileSync(join(dir, ".agents/nano-flow.json"), "{}");
  tempDirs.push(dir);
  return dir;
};

const writeFile = (root: string, rel: string, text: string): string => {
  const full = join(root, rel);
  fs.mkdirSync(dirname(full), { recursive: true });
  fs.writeFileSync(full, text, "utf8");
  return full;
};

const makeContext = (name: string, desc: string, extra = "", body = "领域说明。"): string =>
  `---\nname: ${name}\ndescription: ${desc}${extra ? `\n${extra}` : ""}\n---\n\n${body}\n`;

const makeSpec = (name: string, desc: string, status: string, body = "# 目标\n\n说明。"): string =>
  `---\nid: ${randomUUID()}\nname: ${name}\ndescription: ${desc}\nstatus: ${status}\n---\n\n${body}\n`;

const makeNote = (
  opts: {
    name: string;
    description: string;
    status: string;
    reason?: string;
    nextStep?: string;
    related?: readonly string[];
    extra?: string;
  },
  body = "交付细节。",
): string => {
  const lines = [
    `name: ${opts.name}`,
    `description: ${opts.description}`,
    `status: ${opts.status}`,
  ];
  if (opts.reason !== undefined) lines.push(`reason: ${opts.reason}`);
  if (opts.nextStep !== undefined) lines.push(`next_step: ${opts.nextStep}`);
  if (opts.related !== undefined) lines.push(`related_noted: [${opts.related.join(", ")}]`);
  if (opts.extra) lines.push(opts.extra);
  return `---\n${lines.join("\n")}\n---\n\n${body}\n`;
};

const makeRuntime = (
  workspaceDir: string,
  opts: { domainRoot?: string; limits?: Partial<NanoFlowSettings> } = {},
): ToolRuntime => {
  const domainRoot = opts.domainRoot ?? ".agents/skills";
  const limits: NanoFlowSettings = { ...DEFAULT_NANO_FLOW_SETTINGS, ...opts.limits };
  return {
    workspace: (cwd?: string): string => resolve(cwd ?? workspaceDir),
    domainRoot: (): string => domainRoot,
    domainsDir: (cwd?: string): string => join(resolve(cwd ?? workspaceDir), domainRoot),
    limits: (): NanoFlowSettings => limits,
    rebindSession: async (): Promise<void> => {},
    logger: { warn: (): void => {} },
  };
};

const git = (cwd: string, args: readonly string[]): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });

afterEach(() => {
  clearDocCache();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("rules.ts", () => {
  it("normalizeLimits 仅接受正有限数字并回落默认值", () => {
    expect(normalizeLimits(null)).toEqual(DEFAULT_CHECK_LIMITS);
    expect(normalizeLimits(["bad"])).toEqual(DEFAULT_CHECK_LIMITS);
    const custom = normalizeLimits({
      noteMaxBytes: 2048,
      planMaxNotes: 5,
      specMaxBytes: 0,
      guideMaxBytes: -10,
      adrMaxBytes: Number.NaN,
      contextMaxBytes: Number.POSITIVE_INFINITY,
      questionMaxBytes: "999",
      unknownKey: 123,
    });
    expect(custom.noteMaxBytes).toBe(2048);
    expect(custom.planMaxNotes).toBe(5);
    expect(custom.specMaxBytes).toBe(DEFAULT_CHECK_LIMITS.specMaxBytes);
    expect(custom.guideMaxBytes).toBe(DEFAULT_CHECK_LIMITS.guideMaxBytes);
    expect(custom.adrMaxBytes).toBe(DEFAULT_CHECK_LIMITS.adrMaxBytes);
    expect(custom.contextMaxBytes).toBe(DEFAULT_CHECK_LIMITS.contextMaxBytes);
    expect(custom.questionMaxBytes).toBe(DEFAULT_CHECK_LIMITS.questionMaxBytes);
    expect("unknownKey" in custom).toBe(false);
  });

  it("字符串与排序工具覆盖基础边界", () => {
    expect(relativePath("/a/b", "/a/b/c/d.md")).toBe("c/d.md");
    expect(isSingleLine("单行文本")).toBe(true);
    expect(isSingleLine("第一行\n第二行")).toBe(false);
    expect(isSingleLine("第一行\r第二行")).toBe(false);
    expect(collapseToSingleLine("  第一行\n\t 第二行  ")).toBe("第一行 第二行");
    expect(yamlEscape('a\\b"c\td\r\ne\nf\rg')).toBe('a\\\\b\\"c\\td e f g');

    const items = [
      { name: "010-十" },
      { name: "002-乙" },
      { name: "002-甲" },
      { name: "abc" },
      { name: "def" },
      { name: "abc" },
    ];
    items.sort(sortByName);
    expect(items.map((x) => x.name)).toEqual(["002-乙", "002-甲", "010-十", "abc", "abc", "def"]);
    expect(sortByName({ name: "001-甲" }, { name: "001-甲" })).toBe(0);
    expect(sortByName({ name: "zzz" }, { name: "aaa" })).toBe(1);
  });

  it("isValidDate 校验格式、闰年与非法历法日期", () => {
    expect(isValidDate("2026-11-09")).toBe(true);
    expect(isValidDate("2024-02-29")).toBe(true);
    expect(isValidDate("2026-02-29")).toBe(false);
    expect(isValidDate("2026-02-30")).toBe(false);
    expect(isValidDate("2026-04-31")).toBe(false);
    expect(isValidDate("2026-13-01")).toBe(false);
    expect(isValidDate("2026-00-10")).toBe(false);
    expect(isValidDate("2026-1-9")).toBe(false);
    expect(isValidDate("not-a-date")).toBe(false);
  });

  it("nameProblem 校验 domain / plan / numbered 三类命名", () => {
    expect(nameProblem("domain", "dsh")).toBeNull();
    expect(nameProblem("domain", "nano-flow-2")).toBeNull();
    expect(nameProblem("domain", "DSH")).toContain("kebab-case");
    expect(nameProblem("domain", "nano_flow")).toContain("kebab-case");
    expect(nameProblem("domain", "-lead")).toContain("kebab-case");
    expect(nameProblem("domain", "")).toContain("kebab-case");

    expect(nameProblem("plan", "2026-11-09-文档校验")).toBeNull();
    expect(nameProblem("plan", "2026-02-30-非法日期")).toContain("YYYY-MM-DD-中文工作名");
    expect(nameProblem("plan", "2026-11-09-english-only")).toContain("YYYY-MM-DD-中文工作名");
    expect(nameProblem("plan", "bad-plan")).toContain("YYYY-MM-DD-中文工作名");

    expect(nameProblem("numbered", "001-中文标题")).toBeNull();
    expect(nameProblem("numbered", "   ")).toBe("缺少 name");
    expect(nameProblem("numbered", "001-第一行\n第二行")).toBe("name 必须是单行");
    expect(nameProblem("numbered", `001-${"中".repeat(90)}`)).toContain("超过 89");
    expect(nameProblem("numbered", "01-两位数")).toContain("三位数字前缀");
    expect(nameProblem("numbered", "001-english")).toBe("名称必须包含中文标题");
  });

  it("parseFrontmatter 覆盖快速路径、yaml 回落与错误处理", () => {
    expect(parseFrontmatter("没有头")).toEqual({ kind: "missing" });
    expect(parseFrontmatter("---\nname: 未闭合")).toEqual({ kind: "missing" });

    // 快速路径：注释、空行、标量、布尔、null、空值、行内数组、块数组、CRLF
    const fastDoc = [
      "---",
      "# comment",
      "",
      "name: 001-快速解析",
      "description: '单引号说明'",
      'next_step: "双引号下一步"',
      "flag_t: true",
      "flag_f: false",
      "empty_null: null",
      "tilde_null: ~",
      "bare_empty:",
      "empty_arr: []",
      "inline_arr: [002-乙, '003-丙', \"004-丁\", true, null]",
      "block_arr:",
      "  - 005-戊",
      "  - '006-己'",
      "---",
      "正文内容",
    ].join("\r\n");
    const parsedFast = parseFrontmatter(fastDoc);
    expect(parsedFast.kind).toBe("ok");
    if (parsedFast.kind === "ok") {
      expect(parsedFast.data).toEqual({
        name: "001-快速解析",
        description: "单引号说明",
        next_step: "双引号下一步",
        flag_t: true,
        flag_f: false,
        empty_null: null,
        tilde_null: null,
        bare_empty: null,
        empty_arr: [],
        inline_arr: ["002-乙", "003-丙", "004-丁", true, null],
        block_arr: ["005-戊", "006-己"],
      });
      expect(parsedFast.body).toBe("正文内容");
    }

    // 回落 yaml.parse：数字、块标量、嵌套对象、对象数组、转义双引号、嵌套行内数组
    const fallbackDoc = [
      "---",
      "name: 001-回落解析",
      "count: 42",
      "hex: 0x10",
      "description: |",
      "  第一行",
      "  第二行",
      'escaped: "含\\"引号"',
      "metadata:",
      "  nested: true",
      "  matrix: [[1, 2]]",
      "relations:",
      "  - to: common",
      "    description: 共享约定",
      "---",
      "body",
    ].join("\n");
    const parsedFb = parseFrontmatter(fallbackDoc);
    expect(parsedFb.kind).toBe("ok");
    if (parsedFb.kind === "ok") {
      expect(parsedFb.data["count"]).toBe(42);
      expect(parsedFb.data["hex"]).toBe(16);
      expect(parsedFb.data["description"]).toBe("第一行\n第二行\n");
      expect(parsedFb.data["escaped"]).toBe('含"引号');
      expect(parsedFb.data["metadata"]).toEqual({ nested: true, matrix: [[1, 2]] });
      expect(parsedFb.data["relations"]).toEqual([{ to: "common", description: "共享约定" }]);
    }

    // 大小写不敏感的 Null/NULL/True/False 回落 yaml.parse 正确解析，不误当字符串
    const caseScalars = parseFrontmatter(
      [
        "---",
        "name: 甲",
        "a: Null",
        "b: NULL",
        "c: True",
        "d: FALSE",
        "arr: [Null, True, False]",
        "blk:",
        "  - NULL",
        "  - TRUE",
        "---",
        "",
      ].join("\n"),
    );
    expect(caseScalars.kind).toBe("ok");
    if (caseScalars.kind === "ok") {
      expect(caseScalars.data["a"]).toBeNull();
      expect(caseScalars.data["b"]).toBeNull();
      expect(caseScalars.data["c"]).toBe(true);
      expect(caseScalars.data["d"]).toBe(false);
      expect(caseScalars.data["arr"]).toEqual([null, true, false]);
      expect(caseScalars.data["blk"]).toEqual([null, true]);
    }

    // 快速路径对非法行内数组/块数组项回落到 yaml.parse
    const trailingComma = parseFrontmatter("---\nname: 甲\narr: [a, ]\n---\n");
    expect(trailingComma.kind).toBe("ok");
    const unsafeBlockItem = parseFrontmatter("---\nname: 甲\narr:\n  - a: b\n---\n");
    expect(unsafeBlockItem.kind).toBe("ok");

    // 非对象 YAML / 空块 / 重复键 / 语法错
    expect(parseFrontmatter("---\n\n---\n")).toEqual({
      kind: "invalid",
      detail: "YAML 头必须是对象",
    });
    expect(parseFrontmatter("---\n- a\n- b\n---\n")).toEqual({
      kind: "invalid",
      detail: "YAML 头必须是对象",
    });
    const dupKey = parseFrontmatter("---\nname: 甲\nname: 乙\n---\n");
    expect(dupKey.kind).toBe("invalid");
    const syntaxErr = parseFrontmatter("---\nname: [unclosed\n---\n");
    expect(syntaxErr.kind).toBe("invalid");
  });

  it("setFrontmatterScalar 与 removeFrontmatterKey 保持引号与续行语义", () => {
    expect(setFrontmatterScalar("无头正文", "status", "completed")).toBeNull();
    expect(removeFrontmatterKey("无头正文", "reason")).toBeNull();

    const base = [
      "---",
      "name: 001-标题",
      "description: '原说明'",
      'next_step: "原下一步"',
      "multi: |",
      "  第一行",
      "  第二行",
      "---",
      "正文",
    ].join("\n");

    // 保留单引号并转义单引号
    const s1 = setFrontmatterScalar(base, "description", "含'单引号");
    expect(s1).toContain("description: '含''单引号'");

    // 保留双引号并转义反斜杠与双引号
    const s2 = setFrontmatterScalar(base, "next_step", '含\\与"引号');
    expect(s2).toContain('next_step: "含\\\\与\\"引号"');

    // 无引号遇特殊字符自动加单引号
    const s3 = setFrontmatterScalar(base, "name", "001-标题: 带冒号");
    expect(s3).toContain("name: '001-标题: 带冒号'");

    // 替换多行块字段
    const s4 = setFrontmatterScalar(base, "multi", "单行值");
    expect(s4).toContain("multi: 单行值\n---");
    expect(s4).not.toContain("第一行");

    // 新增不存在的键
    const s5 = setFrontmatterScalar(base, "status", "pending");
    expect(s5).toContain("status: 'pending'");

    // 移除存在与不存在的键
    expect(removeFrontmatterKey(base, "absent")).toBe(base);
    const removed = removeFrontmatterKey(base, "multi");
    expect(removed).not.toContain("multi:");
    expect(removed).not.toContain("第二行");
    expect(removed).toContain("正文");
  });

  it("propagateRenames 仅替换 frontmatter 内 related_noted 而不误改正文或其他字段", () => {
    const emptyRes = propagateRenames("---\nname: 001-甲\n---\n", new Map());
    expect(emptyRes.changed).toBe(false);

    const noRel = propagateRenames(
      "---\nname: 001-甲\n---\n001-旧",
      new Map([["001-旧", "001-新"]]),
    );
    expect(noRel.changed).toBe(false);

    // 块数组格式 + 正文/其他头字段含同名字符串
    const blockDoc = [
      "---",
      "name: 002-引用方",
      "description: 提到 001-旧(测试) 不应被改",
      "next_step: 检查 001-旧(测试) 后续",
      "related_noted:",
      "  - 001-旧(测试)",
      "  - '003-旧甲'",
      '  - "004-旧乙"',
      "---",
      "",
      "正文里也有 001-旧(测试) 与 '003-旧甲'，绝对不能被替换。",
    ].join("\n");
    const renames = new Map([
      ["001-旧(测试)", "001-新: 标题"],
      ["003-旧甲", "003-新甲"],
      ["004-旧乙", "004-新乙"],
    ]);
    const res1 = propagateRenames(blockDoc, renames);
    expect(res1.changed).toBe(true);
    expect(res1.content).toContain("  - '001-新: 标题'");
    expect(res1.content).toContain("  - '003-新甲'");
    expect(res1.content).toContain('  - "004-新乙"');
    expect(res1.content).toContain("description: 提到 001-旧(测试) 不应被改");
    expect(res1.content).toContain("next_step: 检查 001-旧(测试) 后续");
    expect(res1.content).toContain("正文里也有 001-旧(测试) 与 '003-旧甲'，绝对不能被替换。");

    // 行内数组格式
    const inlineDoc = [
      "---",
      "name: 002-行内引用",
      "related_noted: [001-旧, 003-保留, 004-旧尾]",
      "---",
      "正文 001-旧",
    ].join("\n");
    const res2 = propagateRenames(
      inlineDoc,
      new Map([
        ["001-旧", "001-新"],
        ["004-旧尾", "004-新尾"],
      ]),
    );
    expect(res2.changed).toBe(true);
    expect(res2.content).toContain("related_noted: [001-新, 003-保留, 004-新尾]");
    expect(res2.content).toContain("正文 001-旧");

    // related_noted 未命中任何改名
    const res3 = propagateRenames(inlineDoc, new Map([["999-无关", "999-新"]]));
    expect(res3.changed).toBe(false);

    // 新 name 含 $ 替换模式字符、相邻重复项与 A→B/B→C 链式改名
    const dollarDoc = "---\nrelated_noted: [001-旧, 001-旧]\n---\n";
    const resDollar = propagateRenames(dollarDoc, new Map([["001-旧", "001-费用$&$$$1"]]));
    expect(resDollar.changed).toBe(true);
    expect(resDollar.content).toBe("---\nrelated_noted: [001-费用$&$$$1, 001-费用$&$$$1]\n---\n");

    const dollarBlock = "---\nrelated_noted:\n  - 001-旧\n---\n";
    const resDollarBlk = propagateRenames(dollarBlock, new Map([["001-旧", "001-$&$$$1"]]));
    expect(resDollarBlk.content).toBe("---\nrelated_noted:\n  - 001-$&$$$1\n---\n");

    const chainMap = new Map([
      ["001-甲", "001-乙"],
      ["001-乙", "001-丙"],
    ]);
    const chainInline = propagateRenames("---\nrelated_noted: [001-甲, 001-乙]\n---\n", chainMap);
    expect(chainInline.content).toBe("---\nrelated_noted: [001-乙, 001-丙]\n---\n");

    const chainBlock = propagateRenames(
      "---\nrelated_noted:\n  - 001-甲\n  - 001-乙\n---\n",
      chainMap,
    );
    expect(chainBlock.content).toBe("---\nrelated_noted:\n  - 001-乙\n  - 001-丙\n---\n");
  });

  it("planFieldFixes 规划多行折叠、去 reason 与 name 对齐", () => {
    const raw = [
      "---",
      "name: |",
      "  001-旧",
      "  标题",
      "description: |",
      "  第一行",
      "  第二行",
      "status: pending",
      "reason: 不该有的阻塞原因",
      "next_step: |",
      "  下一步",
      "  详情",
      "---",
      "正文",
    ].join("\n");
    const parsed = parseFrontmatter(raw);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind === "ok") {
      const plan = planFieldFixes("note", raw, parsed, "001-新标题");
      expect(plan.renamedFrom).toBe("001-旧 标题");
      expect(plan.fixes.length).toBeGreaterThanOrEqual(4);
      expect(plan.data["name"]).toBe("001-新标题");
      expect(plan.data["description"]).toBe("第一行 第二行");
      expect(plan.data["next_step"]).toBe("下一步 详情");
      expect(plan.data["reason"]).toBeUndefined();
    }

    // blocked note 保留 reason，且无需修复时 fixes 为空
    const cleanBlocked = makeNote({
      name: "001-阻塞",
      description: "说明",
      status: "blocked",
      reason: "等待接口",
      nextStep: "跟进",
    });
    const parsedBlocked = parseFrontmatter(cleanBlocked);
    expect(parsedBlocked.kind).toBe("ok");
    if (parsedBlocked.kind === "ok") {
      const plan = planFieldFixes("note", cleanBlocked, parsedBlocked, "001-阻塞");
      expect(plan.fixes).toEqual([]);
      expect(plan.renamedFrom).toBe("");
    }
  });

  it("validateDocHeaders 覆盖全部头字段规则", () => {
    const run = (kind: Parameters<typeof validateDocHeaders>[0], data: Record<string, unknown>) => {
      const issues: { rule: string; message: string }[] = [];
      const ok = validateDocHeaders(kind, data, DEFAULT_CHECK_LIMITS, (rule, message) =>
        issues.push({ rule, message }),
      );
      return { ok, issues };
    };

    // 缺少 name / 多行 name 返回 false
    expect(run("context", { description: "说明" }).ok).toBe(false);
    expect(run("context", { name: "a\nb", description: "说明" }).ok).toBe(false);

    // 未知字段、长 context name、非对象 metadata、坏 description
    const rCtx = run("context", {
      name: "a".repeat(95),
      description: 123,
      metadata: "not-obj",
      extra_field: "x",
    });
    expect(rCtx.ok).toBe(true);
    expect(rCtx.issues.map((i) => i.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("未知头字段 extra_field"),
        expect.stringContaining("超过 89"),
        "缺少 description",
        "metadata 必须是对象",
      ]),
    );

    // description 多行与超长
    const rDesc = run("spec", {
      name: "计划",
      description: "x".repeat(DEFAULT_CHECK_LIMITS.noteDescriptionMaxChars + 1),
      status: "bad",
    });
    expect(rDesc.issues.map((i) => i.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("description 共"),
        expect.stringContaining("spec status 必须是"),
      ]),
    );
    const rDescMulti = run("spec", { name: "计划", description: "a\nb", status: "pending" });
    expect(rDescMulti.issues.some((i) => i.message === "description 必须是单行")).toBe(true);

    // numbered 无中文报 rule=name，ADR status 可选但非法报错
    const rAdr = run("adr", { name: "001-english", description: "说明", status: "invalid" });
    expect(rAdr.issues).toContainEqual({ rule: "name", message: "名称必须包含中文标题" });
    expect(rAdr.issues.some((i) => i.message.includes("ADR status"))).toBe(true);
    expect(run("adr", { name: "001-中文决策", description: "说明" }).issues).toEqual([]);

    // note: blocked 缺 reason、非 blocked 写 reason、非 completed 缺 next_step、坏 related_noted
    const rBlocked = run("note", {
      name: "001-阻塞",
      description: "说明",
      status: "blocked",
      reason: 123,
      next_step: "下一步",
      related_noted: ["002-合法", 99],
    });
    expect(rBlocked.issues.map((i) => i.message)).toEqual(
      expect.arrayContaining(["reason 必须是字符串", "related_noted 必须是 name 字符串数组"]),
    );

    const rPending = run("note", {
      name: "001-待办",
      description: "说明",
      status: "pending",
      reason: "多写了原因",
      related_noted: "not-array",
    });
    expect(rPending.issues.map((i) => i.message)).toEqual(
      expect.arrayContaining([
        "只有 blocked 的 note 才写 reason",
        "缺少 next_step",
        "related_noted 必须是 name 字符串数组",
      ]),
    );

    // completed note 可省 next_step
    expect(
      run("note", { name: "001-完成", description: "说明", status: "completed" }).issues,
    ).toEqual([]);
  });

  it("createWorkspaceWriter 覆盖原子写、未变更、越界拒绝与符号链接逃逸拒绝", () => {
    const root = makeTempDir("dsh-writer-root-");
    const outside = makeTempDir("dsh-writer-out-");
    const errs: string[] = [];
    const writer = createWorkspaceWriter(root, (file, msg) => errs.push(`${file}: ${msg}`));

    const f1 = join(root, "sub/a.txt");
    expect(writer.write(f1, "hello")).toBe("written");
    expect(writer.write(f1, "hello")).toBe("unchanged");
    const reserved = `${f1}.${process.pid}.tmp`;
    fs.writeFileSync(reserved, "手写内容");
    expect(writer.write(f1, "world")).toBe("written");
    expect(fs.readFileSync(reserved, "utf8")).toBe("手写内容");
    expect(fs.readFileSync(f1, "utf8")).toBe("world");

    // 路径越界
    expect(writer.write(join(outside, "escape.txt"), "bad")).toBe("rejected");
    expect(errs.at(-1)).toContain("目标不在工作区内");

    // 符号链接目录逃逸（且不得在外部创建深层子目录）
    const linkDir = join(root, "link-dir");
    fs.symlinkSync(outside, linkDir, process.platform === "win32" ? "junction" : "dir");
    expect(writer.write(join(linkDir, "x.txt"), "bad")).toBe("rejected");
    expect(errs.at(-1)).toContain("目标解析到工作区外");
    expect(writer.write(join(linkDir, "nested/deep/x.txt"), "bad")).toBe("rejected");
    expect(errs.at(-1)).toContain("目标解析到工作区外");
    expect(fs.existsSync(join(outside, "nested"))).toBe(false);

    // 目标是已存在目录导致写入失败
    const dirTarget = join(root, "existing-dir");
    fs.mkdirSync(dirTarget);
    expect(writer.write(dirTarget, "fail")).toBe("rejected");
    expect(errs.at(-1)).toContain("写入失败");
  });

  it("拒绝指向工作区外部的文件软链接", ({ skip }) => {
    const root = makeTempDir("dsh-writer-link-");
    const outside = makeTempDir("dsh-writer-out-");
    const errs: string[] = [];
    const writer = createWorkspaceWriter(root, (_, msg) => errs.push(msg));
    const file = writeFile(outside, "target.txt", "orig");
    const link = join(root, "link.txt");
    try {
      fs.symlinkSync(file, link, "file");
    } catch (e) {
      if (process.platform === "win32" && (e as NodeJS.ErrnoException).code === "EPERM")
        return skip("Windows 缺少文件软链接权限");
      throw e;
    }
    expect(writer.write(link, "bad")).toBe("rejected");
    expect(errs.at(-1)).toContain("目标文件解析到工作区外");
  });
});

describe("render.ts", () => {
  it("linkTarget 与 normalizeCell 正确转义", () => {
    expect(linkTarget("001-中文 标题[1]%.md")).toBe("001-中文%20标题%5B1%5D%25.md");
    const special = "001-章节#2(草案)).md";
    expect(linkTarget(special)).toBe("001-章节%232%28草案%29%29.md");
    expect(
      renderNotesIndex([
        {
          name: special.slice(0, -3),
          fileName: special,
          status: "completed",
          description: "链接",
          related: [],
        },
      ]),
    ).toContain("(001-章节%232%28草案%29%29.md)");
    expect(linkTarget("001-发布/001-发布.md")).toBe("001-发布/001-发布.md");
    expect(normalizeCell("a | b\n  c")).toBe("a \\| b c");
    expect(normalizeCell(42)).toBe("42");
    expect(normalizeCell(true)).toBe("true");
    expect(normalizeCell(null)).toBe("");
    expect(normalizeCell({})).toBe("");
  });

  it("renderTracked / renderNotesIndex / 索引表格渲染排序与列内容", () => {
    const notes: NoteRowInput[] = [
      {
        name: "004-已完成",
        description: "done",
        fileName: "004-已完成.md",
        status: "completed",
        related: [],
      },
      {
        name: "003-待办",
        description: "p|1",
        fileName: "003-待办.md",
        status: "pending",
        nextStep: "做A",
        related: ["001-阻塞"],
      },
      {
        name: "002-进行中",
        description: "wip",
        fileName: "002-进行中.md",
        status: "in_progress",
        related: [],
      },
      {
        name: "001-阻塞",
        description: "blk",
        fileName: "001-阻塞.md",
        status: "blocked",
        reason: "等上游",
        nextStep: "催",
        related: [],
      },
      {
        name: "005-未知态",
        description: "unk",
        fileName: "005-未知态.md",
        status: "custom",
        related: [],
      },
    ];
    const tracked = renderTracked(notes);
    expect(tracked).toContain(GENERATED_MARKER);
    expect(tracked).not.toContain("004-已完成");
    const idxBlk = tracked.indexOf("001-阻塞");
    const idxWip = tracked.indexOf("002-进行中");
    const idxPnd = tracked.indexOf("003-待办");
    const idxUnk = tracked.indexOf("005-未知态");
    expect(idxBlk).toBeLessThan(idxWip);
    expect(idxWip).toBeLessThan(idxPnd);
    expect(idxPnd).toBeLessThan(idxUnk);
    expect(tracked).toContain("p\\|1");

    const notesIndex = renderNotesIndex(notes);
    expect(notesIndex).toContain("# Notes Index");
    expect(notesIndex).toContain("004-已完成");

    expect(
      renderQuestionsIndex([{ name: "001-问", description: "描述", fileName: "001-问.md" }]),
    ).toContain("# Questions");
    const adrIdx = renderAdrIndex([
      { name: "001-决", description: "描述", fileName: "001-决.md", status: "accepted" },
      { name: "002-无态", description: "描述2", fileName: "002-无态.md" },
    ]);
    expect(adrIdx).toContain("| accepted |");
    expect(adrIdx).toContain("| — |");
    expect(
      renderWorkflowsIndex([{ name: "001-流", description: "描述", fileName: "001-流/001-流.md" }]),
    ).toContain("# Workflows");
  });

  it("checkRelatedSection 校验位置、唯一性、格式、.md 后缀与目标存在性", () => {
    const root = makeTempDir("dsh-rel-");
    const doc = writeFile(root, "a/doc.md", "");
    writeFile(root, "a/目标.md", "# target");

    // 无 ## 相关 -> 通过
    const okEmpty: Issue[] = [];
    checkRelatedSection(root, doc, "普通正文", okEmpty);
    expect(okEmpty).toEqual([]);

    // 合法（含锚点与 percent-encoded 中文路径）
    const okValid: Issue[] = [];
    checkRelatedSection(
      root,
      doc,
      "## 正文\n\n## 相关\n- [目标](目标.md#sec) — 关联原因\n- [编码](%E7%9B%AE%E6%A0%87.md) — 编码链接\n",
      okValid,
    );
    expect(okValid).toEqual([]);

    // 多个 ## 相关 + 非最后章节 + 空内容
    const badPos: Issue[] = [];
    checkRelatedSection(root, doc, "## 相关\n\n## 后续\n\n## 相关\n", badPos);
    expect(badPos.map((e) => e.message)).toEqual(
      expect.arrayContaining([
        "只允许一个「## 相关」段",
        "「## 相关」必须是最后一个章节",
        "「## 相关」不能为空",
      ]),
    );

    // 坏格式、非 .md、缺失目标、非法 % 序列
    const badItems: Issue[] = [];
    checkRelatedSection(
      root,
      doc,
      [
        "## 相关",
        "- 格式不对",
        "- [脚本](run.ts) — 不是 md",
        "- [不存在](missing.md) — 缺文件",
        "- [坏编码](%ZZ.md) — 非法百分号",
      ].join("\n"),
      badItems,
    );
    expect(badItems.map((e) => e.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining("相关条目必须是"),
        expect.stringContaining("只允许 .md"),
        expect.stringContaining("目标不存在：missing.md"),
        expect.stringContaining("目标不存在：%ZZ.md"),
      ]),
    );
  });

  it("findTrackedRange 与 syncTrackedSection 处理缺失、替换、重复与非末节", () => {
    const root = "/ws";
    const specFile = "/ws/spec.md";
    const notes: NoteRowInput[] = [
      {
        name: "001-甲",
        description: "描述",
        fileName: "001-甲.md",
        status: "pending",
        nextStep: "做",
        related: [],
      },
    ];

    // 缺失 -> 追加
    const e1: Issue[] = [];
    const added = syncTrackedSection("# Spec\n", notes, root, specFile, e1);
    expect(e1).toEqual([]);
    expect(added.changed).toBe(true);
    expect(added.content).toContain("## 追踪 Note");
    expect(syncTrackedSection("# Spec\n\n## 追踪 Note\n", notes, root, specFile, e1)).toEqual(
      added,
    );

    // 再次同步 -> 无变更
    const e2: Issue[] = [];
    const same = syncTrackedSection(added.content, notes, root, specFile, e2);
    expect(e2).toEqual([]);
    expect(same.changed).toBe(false);

    // 重复章节 -> invalid 且不改内容
    const e3: Issue[] = [];
    const dupText = "# Spec\n\n## 追踪 Note\n\n## 追踪 Note\n";
    expect(findTrackedRange(dupText, root, specFile, e3)).toEqual({ kind: "invalid" });
    expect(e3[0]?.message).toContain("只允许一个");
    const dupSync = syncTrackedSection(dupText, notes, root, specFile, []);
    expect(dupSync.changed).toBe(false);

    // 非最后章节 -> invalid
    const e4: Issue[] = [];
    expect(findTrackedRange("## 追踪 Note\n\n### 子标题\n", root, specFile, e4)).toEqual({
      kind: "invalid",
    });
    expect(e4[0]?.message).toContain("必须是最后一个章节");
  });

  it("validateRelations 覆盖排序、校验与去重", () => {
    const root = "/ws";
    const dRoot = "/ws/.agents/skills";

    const contexts: ContextDocInput[] = [
      {
        domain: "zeta",
        name: "Zeta",
        description: "Z 域",
        file: join(dRoot, "zeta/CONTEXT.md"),
        data: {
          relations: [
            { to: "common", description: "依赖公共" },
            { to: "common", description: "重复定义" },
            { to: "alpha", description: "调用 Alpha" },
            { to: "ghost", description: "不存在" },
            { to: "Bad_Case", description: "坏域名" },
            { to: "common", description: "   " },
            "not-object",
          ],
        },
      },
      {
        domain: "common",
        name: "Common",
        description: "公共域",
        file: join(dRoot, "common/CONTEXT.md"),
        data: { relations: null },
      },
      {
        domain: "alpha",
        name: "Alpha",
        description: "A 域",
        file: join(dRoot, "alpha/CONTEXT.md"),
        data: { relations: "not-array" },
      },
    ];
    const errs: Issue[] = [];
    validateRelations(root, contexts, contexts, errs);
    expect(errs.map((e) => e.message)).toEqual(
      expect.arrayContaining([
        "relations 必须是数组",
        "relation 必须是对象",
        "relation.to 必须是 kebab-case 域名",
        "relation.description 不能为空",
        "relation.to 指向不存在的域 ghost",
        "关系 zeta->common 重复定义",
      ]),
    );

    // 直接调用 validateRelations 覆盖同一源域多条合法关系排序
    const directErrs: Issue[] = [];
    const rels = validateRelations(root, [contexts[0]!], contexts, directErrs);
    expect(rels.map((r) => `${r.from}->${r.to}`)).toEqual(["Zeta->Alpha", "Zeta->Common"]);
  });

  it("formatText 输出通过、失败、警告、自动修复与索引更新", () => {
    expect(formatText({ ok: true, errors: [], warnings: [], fixed: [], updated: [] })).toBe(
      "领域文档校验通过。",
    );
    const full = formatText({
      ok: false,
      errors: [{ path: "a.md", rule: "header", message: "缺字段" }],
      warnings: [{ path: "b.md", rule: "pacing", message: "未改状态" }],
      fixed: [{ path: "c.md", rule: "name", message: "已对齐" }],
      updated: ["notes_index.md"],
    });
    expect(full).toContain("领域文档校验失败，共 1 项：");
    expect(full).toContain("a.md: [header] 缺字段");
    expect(full).toContain("警告 1 项：");
    expect(full).toContain("已自动修复 1 项：");
    expect(full).toContain("已更新索引 1 个：");
    expect(full).toContain("- notes_index.md");
  });
});

describe("validate.ts", () => {
  it("缺少 .agents 报错，领域和 Plan 不要求同时存在", () => {
    const root = makeTempDir();
    expect(checkWorkspace(join(root, "missing")).errors[0]?.rule).toBe("missing");
    writeFile(
      root,
      ".agents/plans/backup/2026-11-09-备份/spec.md",
      makeSpec("备份", "说明", "pending"),
    );
    expect(checkWorkspace(root).ok).toBe(true);
    expect(fs.existsSync(join(root, ".agents/skills"))).toBe(false);
  });

  it("全量只读 DREAM，按 UTF-8 字节限额，拒绝重复和破损标记", () => {
    const root = makeTempDir();
    const block = "<!-- DREAM START -->\n中文\n<!-- DREAM END -->";
    const text = `${"x".repeat(100)}\n${block}\n`;
    const file = writeFile(root, "AGENTS.md", text);
    expect(checkWorkspace(root, { limits: { guideMaxBytes: 6 } }).ok).toBe(true);
    const report = checkWorkspace(root, { limits: { guideMaxBytes: 5 } });
    expect(report.errors).toEqual([
      { path: "AGENTS.md", rule: "size", message: "DREAM 块 6 字节，超过 5 字节" },
    ]);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    for (const bad of [text + block, "<!-- DREAM START -->"]) {
      writeFile(root, "AGENTS.md", bad);
      expect(checkWorkspace(root).errors[0]?.rule).toBe("dream");
      expect(fs.readFileSync(file, "utf8")).toBe(bad);
    }
    expect(fs.existsSync(join(root, ".agents/GUIDE.md"))).toBe(false);
    expect(fs.existsSync(join(root, ".agents/skills/GUIDE.md"))).toBe(false);
  });

  it("多行领域入口描述只报错，不自动改写 SKILL.md", () => {
    const root = makeTempDir();
    const dom = ".agents/skills/domain-demo";
    const raw = makeContext("domain-demo", "|-\n  第一行\n  第二行");
    const skill = writeFile(root, `${dom}/SKILL.md`, raw);
    writeFile(root, `${dom}/CONTEXT.md`, makeContext("示例", "说明"));
    expect(checkWorkspace(root).errors).toEqual([
      { path: `${dom}/SKILL.md`, rule: "header", message: "description 必须是单行" },
    ]);
    expect(fs.readFileSync(skill, "utf8")).toBe(raw);
  });

  it("只读非领域技能、越界目录、孤立入口及手写索引", () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const dom = ".agents/skills/domain-demo";
    writeFile(root, ".agents/skills/ordinary/CONTEXT.md", "非领域技能");
    writeFile(root, ".agents/skills/domain-other/SKILL.md", "手写技能");
    writeFile(root, `${dom}/SKILL.md`, makeContext("domain-wrong", "说明", "", ""));
    writeFile(root, `${dom}/CONTEXT.md`, makeContext("示例", "说明"));
    const file = writeFile(root, `${dom}/questions/index.md`, "手写索引");
    fs.symlinkSync(
      outside,
      join(root, dom, "adr"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const report = checkWorkspace(root);
    expect(report.errors.map((e) => e.rule)).toEqual(["name", "content", "index", "layout"]);
    expect(fs.readFileSync(file, "utf8")).toBe("手写索引");
    expect(fs.existsSync(join(outside, "index.md"))).toBe(false);
    expect(checkWorkspace(root, { domain: "other" }).ok).toBe(false);
    for (const dir of ["ordinary", "domain-other"])
      expect(fs.existsSync(join(root, ".agents/skills", dir, "questions"))).toBe(false);
    expect(checkWorkspace(root, { domainsPath: outside }).ok).toBe(false);
  });

  it("同名 Plan 只能按 UUID 筛选，跨生命周期查重并忽略私有 log.md", () => {
    const root = makeTempDir();
    const name = "2026-11-09-同名";
    const dir = `.agents/plans/active/${name}`;
    const backup = `.agents/plans/backup/${name}`;
    const spec = makeSpec("同名", "说明", "pending");
    const id = /id: (.+)/u.exec(spec)![1]!;
    writeFile(root, `${dir}/spec.md`, spec);
    const log = writeFile(root, `${dir}/log.md`, "私有，不能改写");
    writeFile(root, `${backup}/spec.md`, makeSpec("同名", "说明", "pending"));
    expect(checkWorkspace(root, { plan: name }).ok).toBe(false);
    expect(checkWorkspace(root, { plan: id.toUpperCase() }).ok).toBe(true);
    expect(fs.existsSync(join(root, dir, "notes_index.md"))).toBe(true);
    expect(fs.existsSync(join(root, backup, "notes_index.md"))).toBe(false);
    expect(fs.readFileSync(log, "utf8")).toBe("私有，不能改写");
    writeFile(root, `${backup}/spec.md`, spec.replace(id, id.toUpperCase()));
    expect(
      checkWorkspace(root).errors.some((e) => e.rule === "id" && e.message.includes("重复")),
    ).toBe(true);
    expect(checkWorkspace(root, { plan: id }).ok).toBe(false);
    expect(fs.existsSync(join(root, backup, "notes_index.md"))).toBe(false);
    expect(fs.readFileSync(join(root, backup, "spec.md"), "utf8")).toBe(
      spec.replace(id, id.toUpperCase()),
    );
    for (const invalid of [spec.replace(id, "bad"), spec.replace(`id: ${id}\n`, "")]) {
      const file = writeFile(root, `${backup}/spec.md`, invalid);
      expect(checkWorkspace(root).errors.some((e) => e.rule === "id")).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toBe(invalid);
    }
  });

  it("保留手写追踪段和手写索引，兼容已生成的 nnf 表格", () => {
    const root = makeTempDir();
    const dir = ".agents/plans/active/2026-11-09-手写";
    const spec = makeSpec("保护", "说明", "in_progress", "## 追踪 Note\n\n人工说明");
    const file = writeFile(root, `${dir}/spec.md`, spec);
    const index = writeFile(root, `${dir}/notes_index.md`, "人工索引");
    expect(checkWorkspace(root).errors.map((e) => e.rule)).toEqual(["spec", "index"]);
    expect(fs.readFileSync(file, "utf8")).toBe(spec);
    expect(fs.readFileSync(index, "utf8")).toBe("人工索引");
    const prior = `${renderNotesIndex([])}\n`.replace("nano_flow_check", "nnf check");
    writeFile(root, `${dir}/notes_index.md`, prior);
    writeFile(root, `${dir}/spec.md`, makeSpec("保护", "说明", "pending"));
    expect(checkWorkspace(root).ok).toBe(true);
    expect(fs.readFileSync(index, "utf8")).toBe(prior);
    writeFile(
      root,
      `${dir}/001-新增.md`,
      makeNote({ name: "001-新增", description: "说明", status: "completed" }),
    );
    expect(checkWorkspace(root).ok).toBe(true);
    expect(fs.readFileSync(index, "utf8")).toContain("001-新增");
  });

  it("覆盖全部 6 项自动修复并验证二次运行收敛为 0 修复", () => {
    const root = makeTempDir();
    const dom = ".agents/skills/domain-dsh";
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    writeFile(root, `${dom}/CONTEXT.md`, makeContext("DSH", "宿主工具集"));
    // 1. 缺 questions/ 目录 -> 自动创建
    const planDir = `.agents/plans/active/2026-11-09-综合修复`;
    // 2. spec status 初始 pending，但 note 含 in_progress -> 派生改为 in_progress
    writeFile(root, `${planDir}/spec.md`, makeSpec("综合修复", "描述", "pending"));
    // 3. note1: name 不对齐文件名 + 多行 description + 非 blocked 带 reason
    writeFile(
      root,
      `${planDir}/001-新名称.md`,
      [
        "---",
        "name: 001-旧名称",
        "description: |",
        "  多行",
        "  描述",
        "status: in_progress",
        "reason: 不该保留",
        "next_step: 继续",
        "---",
        "正文内容。",
      ].join("\n"),
    );
    // 4. note2: related_noted 引用 001-旧名称，正文也提到 001-旧名称（propagateRenames 只改 frontmatter）
    writeFile(
      root,
      `${planDir}/002-关联方.md`,
      makeNote(
        {
          name: "002-关联方",
          description: "引用 001-旧名称 说明",
          status: "completed",
          related: ["001-旧名称"],
        },
        "正文提到 001-旧名称 不应改动。",
      ),
    );

    const r1 = checkWorkspace(root);
    expect(r1.ok).toBe(true);
    expect(fs.existsSync(join(root, dom, "questions"))).toBe(true);
    expect(r1.fixed.map((f) => f.message)).toEqual(
      expect.arrayContaining([
        "创建 questions 目录",
        "description 多行合并为单行",
        "非 blocked 的 note 去掉 reason",
        "name 对齐文件名为 001-新名称（原 001-旧名称）",
        "related_noted 随改名更新：001-旧名称 → 001-新名称",
        "spec 状态按 note 派生改为 in_progress",
      ]),
    );

    const n2After = fs.readFileSync(join(root, `${planDir}/002-关联方.md`), "utf8");
    expect(n2After).toContain("related_noted: [001-新名称]");
    expect(n2After).toContain("description: 引用 001-旧名称 说明");
    expect(n2After).toContain("正文提到 001-旧名称 不应改动。");

    const specAfter = fs.readFileSync(join(root, `${planDir}/spec.md`), "utf8");
    expect(specAfter).toContain("status: in_progress");
    expect(specAfter).toContain("## 追踪 Note");
    expect(specAfter).toContain("001-新名称");
    expect(specAfter).not.toContain("002-关联方");

    // 二次校验收敛：0 报错、0 修复、0 更新
    const r2 = checkWorkspace(root);
    expect(r2.ok).toBe(true);
    expect(r2.fixed).toEqual([]);
    expect(r2.updated).toEqual([]);
  });

  it("spec 状态派生覆盖空 note、全 completed 与非法初始状态", () => {
    const root = makeTempDir();
    const dom = ".agents/skills/domain-dsh";
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    writeFile(root, `${dom}/CONTEXT.md`, makeContext("DSH", "说明"));
    writeFile(root, `${dom}/questions/index.md`, "");

    // 0 条 note -> pending
    const pEmpty = `.agents/plans/active/2026-11-01-空计划`;
    writeFile(root, `${pEmpty}/spec.md`, makeSpec("空计划", "描述", "in_progress"));

    // 全 completed -> completed
    const pDone = `.agents/plans/reference/2026-11-02-已完成`;
    writeFile(root, `${pDone}/spec.md`, makeSpec("已完成", "描述", "in_progress"));
    writeFile(
      root,
      `${pDone}/001-完成项.md`,
      makeNote({ name: "001-完成项", description: "描述", status: "completed" }),
    );

    // 非法 spec status -> 报错不派生
    const pBad = `.agents/plans/active/2026-11-03-坏状态`;
    writeFile(root, `${pBad}/spec.md`, makeSpec("坏状态", "描述", "invalid"));

    const res = checkWorkspace(root);
    expect(res.ok).toBe(false);
    expect(fs.readFileSync(join(root, `${pEmpty}/spec.md`), "utf8")).toContain("status: pending");
    expect(fs.readFileSync(join(root, `${pDone}/spec.md`), "utf8")).toContain("status: completed");
    expect(
      res.errors.some((e) => e.path.includes("2026-11-03-坏状态") && e.rule === "status"),
    ).toBe(true);
  });

  it("Plan 布局、artifacts 允许、其他子目录拒绝、note 上限、related 与超限检查", () => {
    const root = makeTempDir();
    const dom = ".agents/skills/domain-dsh";
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    writeFile(root, `${dom}/CONTEXT.md`, makeContext("DSH", "说明"));
    writeFile(root, `${dom}/questions/index.md`, "");

    const planDir = `.agents/plans/active/2026-11-09-布局检查`;
    writeFile(root, `${planDir}/spec.md`, makeSpec("布局检查", "描述", "pending"));
    writeFile(root, `${planDir}/artifacts/raw.txt`, "允许的产物");
    fs.mkdirSync(join(root, `${planDir}/extra-dir`), { recursive: true });
    writeFile(root, `${planDir}/story.md`, "遗留文件");
    writeFile(root, `${planDir}/spec-part.md`, "拆分的 spec");
    writeFile(root, `${planDir}/log.jsonl`, "{}");
    writeFile(root, `${planDir}/bad-note.md`, "坏文件名");
    writeFile(
      root,
      `${planDir}/001-自引用.md`,
      makeNote(
        {
          name: "001-自引用",
          description: "描述",
          status: "pending",
          nextStep: "做",
          related: ["001-自引用", "999-不存在"],
        },
        "x".repeat(300),
      ),
    );
    writeFile(
      root,
      `${planDir}/002-第二条.md`,
      makeNote({ name: "002-第二条", description: "描述", status: "pending", nextStep: "做" }),
    );

    // reference plan 超过 planMaxNotes 不报错
    const refPlan = `.agents/plans/reference/2026-11-08-参考计划`;
    writeFile(root, `${refPlan}/spec.md`, makeSpec("参考计划", "描述", "completed"));
    writeFile(
      root,
      `${refPlan}/001-甲.md`,
      makeNote({ name: "001-甲", description: "描述", status: "completed" }),
    );
    writeFile(
      root,
      `${refPlan}/002-乙.md`,
      makeNote({ name: "002-乙", description: "描述", status: "completed" }),
    );

    const res = checkWorkspace(root, { limits: { planMaxNotes: 1, noteMaxBytes: 250 } });
    expect(res.ok).toBe(false);
    expect(res.warnings.some((w) => w.rule === "legacy" && w.path.endsWith("story.md"))).toBe(true);
    expect(res.errors.some((e) => e.rule === "layout" && e.path.endsWith("extra-dir"))).toBe(true);
    expect(res.errors.some((e) => e.path.includes("artifacts"))).toBe(false);
    expect(res.errors.some((e) => e.rule === "name" && e.path.endsWith("spec-part.md"))).toBe(true);
    expect(res.errors.some((e) => e.rule === "name" && e.path.endsWith("bad-note.md"))).toBe(true);
    expect(
      res.errors.some((e) => e.rule === "notes" && e.path.includes("2026-11-09-布局检查")),
    ).toBe(true);
    expect(
      res.errors.some((e) => e.rule === "notes" && e.path.includes("2026-11-08-参考计划")),
    ).toBe(false);
    expect(res.errors.some((e) => e.message === "related_noted 不能引用自身")).toBe(true);
    expect(res.errors.some((e) => e.message.includes("引用了不存在的 note 999-不存在"))).toBe(true);
    expect(res.errors.some((e) => e.rule === "size" && e.path.endsWith("001-自引用.md"))).toBe(
      true,
    );
  });

  it("目录结构校验：section 布局、编号连续性、重复 context name、非法生命周期与命名", () => {
    const root = makeTempDir();
    const d1 = ".agents/skills/domain-alpha";
    const d2 = ".agents/skills/domain-beta";
    writeFile(root, ".agents/skills/domain-alpha/SKILL.md", makeContext("domain-alpha", "说明"));
    writeFile(root, `${d1}/CONTEXT.md`, makeContext("同名域", "说明"));
    writeFile(root, ".agents/skills/domain-beta/SKILL.md", makeContext("domain-beta", "说明"));
    writeFile(root, `${d2}/CONTEXT.md`, makeContext("同名域", "说明2"));
    writeFile(root, `${d2}/questions/index.md`, "");

    // questions: INDEX.md、子目录、非 md、断号 001 -> 003
    writeFile(root, `${d1}/questions/INDEX.md`, "");
    fs.mkdirSync(join(root, `${d1}/questions/sub`), { recursive: true });
    writeFile(root, `${d1}/questions/raw.txt`, "x");
    writeFile(
      root,
      `${d1}/questions/001-问题甲.md`,
      "---\nname: 001-问题甲\ndescription: 描述\n---\n内容\n\n## 相关\n- [缺](nope.md) — 原因\n",
    );
    writeFile(
      root,
      `${d1}/questions/003-问题丙.md`,
      "---\nname: 003-问题丙\ndescription: 描述\n---\n内容\n",
    );

    // workflows: 非目录报错 + 合法目录 workflow
    writeFile(root, `${d2}/workflows/plain.md`, "not a dir");
    writeFile(
      root,
      `${d1}/workflows/001-发布流程/001-发布流程.md`,
      "---\nname: 001-发布流程\ndescription: 步骤\n---\n步骤\n",
    );

    // plans: 根目录文件、非法生命周期、生命周期下文件、非法 plan 名
    writeFile(root, `.agents/plans/stray.txt`, "x");
    fs.mkdirSync(join(root, `.agents/plans/draft`), { recursive: true });
    writeFile(root, `.agents/plans/active/stray.md`, "x");
    fs.mkdirSync(join(root, `.agents/plans/active/bad-plan`), { recursive: true });

    const res = checkWorkspace(root);
    expect(res.ok).toBe(false);
    expect(res.errors.map((e) => e.message)).toEqual(
      expect.arrayContaining([
        "context name 重复 同名域",
        "索引文件名必须是小写 index.md",
        "这里只允许文件",
        "只允许 .md",
        "编号必须从 001 连续，期望 002",
        "workflow 必须是目录",
        "plans 下只允许生命周期目录",
        expect.stringContaining("生命周期必须是"),
        "生命周期下只允许 Plan 目录",
        "Plan 目录名必须是 YYYY-MM-DD-中文工作名",
        expect.stringContaining("相关链接目标不存在：nope.md"),
      ]),
    );
    expect(fs.readFileSync(join(root, `${d1}/workflows/index.md`), "utf8")).toContain(
      "001-发布流程/001-发布流程.md",
    );
    const overWf = checkWorkspace(root, { limits: { workflowMaxBytes: 10 } });
    expect(
      overWf.errors.some(
        (e) =>
          e.rule === "size" &&
          e.path.endsWith("001-发布流程.md") &&
          e.message.includes("按领域功能垂直划分子目录"),
      ),
    ).toBe(true);
  });

  it("strict: false 将缺失/无效 frontmatter 降级为警告且不写 CONTEXT-MAP", () => {
    const root = makeTempDir();
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    writeFile(root, ".agents/skills/domain-dsh/CONTEXT.md", "旧格式无 frontmatter");
    writeFile(root, ".agents/skills/domain-dsh/questions/001-坏头.md", "---\n: [bad\n---\n");

    const rStrict = checkWorkspace(root, { strict: true });
    expect(rStrict.ok).toBe(false);
    expect(rStrict.errors.filter((e) => e.rule === "header").length).toBeGreaterThanOrEqual(2);

    const rLoose = checkWorkspace(root, { strict: false });
    expect(rLoose.ok).toBe(true);
    expect(rLoose.warnings.filter((w) => w.rule === "header").length).toBe(2);
    expect(rLoose.updated.some((u) => u.endsWith("CONTEXT-MAP.md"))).toBe(false);
  });

  it("domain 过滤与 plan 过滤短路不扫无关域和文档", () => {
    const root = makeTempDir();
    writeFile(root, ".agents/skills/domain-good/SKILL.md", makeContext("domain-good", "说明"));
    writeFile(root, ".agents/skills/domain-good/CONTEXT.md", makeContext("正常域", "说明"));
    writeFile(root, ".agents/skills/domain-good/questions/index.md", "");
    writeFile(
      root,
      ".agents/plans/active/2026-11-09-目标计划/spec.md",
      makeSpec("目标计划", "描述", "pending"),
    );
    // 坏域：若被扫描一定会产生错误
    writeFile(root, ".agents/skills/domain-broken/SKILL.md", makeContext("domain-broken", "说明"));
    writeFile(root, ".agents/skills/domain-broken/CONTEXT.md", "无 YAML 头");
    writeFile(root, ".agents/plans/active/2026-11-09-坏计划/spec.md", "无 YAML 头");

    // domain 过滤：只扫 good，不写 CONTEXT-MAP
    const rDom = checkWorkspace(root, { domain: "good" });
    expect(rDom.ok).toBe(true);
    expect(fs.existsSync(join(root, ".agents/skills/CONTEXT-MAP.md"))).toBe(false);

    // 不存在的 domain
    const rNoDom = checkWorkspace(root, { domain: "ghost" });
    expect(rNoDom.ok).toBe(false);
    expect(rNoDom.errors[0]?.rule).toBe("domain");

    const rPlan = checkWorkspace(root, { plan: "2026-11-09-目标计划" });
    expect(rPlan.ok).toBe(true);
    expect(fs.existsSync(join(root, ".agents/skills/GUIDE.md"))).toBe(false);

    // plan + domain 过滤
    const rPlanDom = checkWorkspace(root, { domain: "good", plan: "2026-11-09-目标计划" });
    expect(rPlanDom.ok).toBe(true);

    // plan 过滤：不存在的 domain / 不存在的 plan
    const rPlanBadDom = checkWorkspace(root, { domain: "ghost", plan: "2026-11-09-目标计划" });
    expect(rPlanBadDom.ok).toBe(false);
    expect(rPlanBadDom.errors[0]?.rule).toBe("domain");

    const rNoPlan = checkWorkspace(root, { plan: "2026-11-09-不存在" });
    expect(rNoPlan.ok).toBe(false);
    expect(rNoPlan.errors[0]?.rule).toBe("plan");

    // plan 过滤传入越界域名 "../other" 必须被 nameProblem 拒绝
    writeFile(
      root,
      ".agents/other/plans/active/2026-11-09-逃逸计划/spec.md",
      makeSpec("逃逸计划", "描述", "pending"),
    );
    const rEscapeDom = checkWorkspace(root, {
      domain: "../other",
      plan: "2026-11-09-逃逸计划",
    });
    expect(rEscapeDom.ok).toBe(false);
    expect(rEscapeDom.errors[0]?.rule).toBe("domain");
    expect(rEscapeDom.errors[0]?.message).toContain("kebab-case");
  });

  it("进程级文档缓存命中、修改失效与 clearDocCache", () => {
    const root = makeTempDir();
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    const ctxFile = writeFile(
      root,
      ".agents/skills/domain-dsh/CONTEXT.md",
      makeContext("DSH", "说明"),
    );
    writeFile(root, ".agents/skills/domain-dsh/questions/index.md", "");

    // 先跑一次生成所有索引，使后续调用不再触发写盘
    expect(checkWorkspace(root).ok).toBe(true);
    clearDocCache();

    const readSpy = vi.spyOn(fs, "readFileSync");
    expect(checkWorkspace(root).ok).toBe(true);
    const ctxReadsFirst = readSpy.mock.calls.filter(
      (c) => String(c[0]) === resolve(ctxFile),
    ).length;
    expect(ctxReadsFirst).toBe(1);

    // 第二次调用命中缓存，不再读 CONTEXT.md
    readSpy.mockClear();
    expect(checkWorkspace(root).ok).toBe(true);
    const ctxReadsSecond = readSpy.mock.calls.filter(
      (c) => String(c[0]) === resolve(ctxFile),
    ).length;
    expect(ctxReadsSecond).toBe(0);

    // 修改文件（size 变化）导致缓存失效并重新读取
    writeFile(root, ".agents/skills/domain-dsh/CONTEXT.md", makeContext("DSH", "更新后的更长说明"));
    readSpy.mockClear();
    expect(checkWorkspace(root).ok).toBe(true);
    const ctxReadsThird = readSpy.mock.calls.filter(
      (c) => String(c[0]) === resolve(ctxFile),
    ).length;
    expect(ctxReadsThird).toBe(1);

    // clearDocCache 清空缓存后重新读取
    clearDocCache();
    readSpy.mockClear();
    expect(checkWorkspace(root).ok).toBe(true);
    const ctxReadsFourth = readSpy.mock.calls.filter(
      (c) => String(c[0]) === resolve(ctxFile),
    ).length;
    expect(ctxReadsFourth).toBe(1);
  });

  it("spec.md 写拒后 docCache 不被原地脏改，二次校验仍报状态不匹配", () => {
    const ws = makeTempDir("dsh-ws-");
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("拒绝写入");
    });
    const planRel = ".agents/plans/active/2026-11-09-拒写缓存";
    writeFile(ws, `${planRel}/spec.md`, makeSpec("拒写缓存", "说明", "pending"));
    writeFile(
      ws,
      `${planRel}/001-完成项.md`,
      makeNote({ name: "001-完成项", description: "已完成", status: "completed" }),
    );

    const r1 = checkWorkspace(ws, { plan: "2026-11-09-拒写缓存" });
    expect(r1.ok).toBe(false);
    expect(r1.errors.some((e) => e.rule === "status" && e.message.includes("实际为 pending"))).toBe(
      true,
    );

    // 命中缓存再次运行，缓存里的 status 仍应是 pending 而非被脏改为 completed
    const r2 = checkWorkspace(ws, { plan: "2026-11-09-拒写缓存" });
    expect(r2.ok).toBe(false);
    expect(r2.errors.some((e) => e.rule === "status" && e.message.includes("实际为 pending"))).toBe(
      true,
    );
  });

  it("collectDirtyPaths 与懒加载 git pacing 告警", () => {
    // 非 git 目录返回 null
    const nonGit = makeTempDir("dsh-nongit-");
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dirname(nonGit));
    expect(collectDirtyPaths(nonGit, ".agents/plans")).toBeNull();

    // 真实 git init 临时仓
    const repo = makeTempDir("dsh-git-pacing-");
    git(repo, ["init", "-q", "-b", "main"]);

    const dom = ".agents/skills/domain-dsh";
    const activePlan = `.agents/plans/active/2026-11-09-节奏测试`;
    const refPlan = `.agents/plans/reference/2026-11-08-历史计划`;
    const longBody = "这是足够长的真实正文内容，用于超过一百二十字节的门槛检测。".repeat(3);

    writeFile(repo, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    writeFile(repo, `${dom}/CONTEXT.md`, makeContext("DSH", "说明"));
    writeFile(repo, `${dom}/questions/index.md`, "");
    writeFile(repo, `${activePlan}/spec.md`, makeSpec("节奏测试", "描述", "pending"));
    writeFile(
      repo,
      `${activePlan}/001-真实待办.md`,
      makeNote(
        { name: "001-真实待办", description: "功能开发", status: "pending", nextStep: "开工" },
        longBody,
      ),
    );
    writeFile(
      repo,
      `${activePlan}/002-占位待办.md`,
      makeNote(
        { name: "002-占位待办", description: "占位说明", status: "pending", nextStep: "开工" },
        longBody,
      ),
    );
    writeFile(
      repo,
      `${activePlan}/003-短正文.md`,
      makeNote(
        { name: "003-短正文", description: "短内容", status: "pending", nextStep: "开工" },
        "短正文",
      ),
    );
    writeFile(
      repo,
      `${activePlan}/004-待改名.md`,
      makeNote({ name: "004-待改名", description: "将被重命名", status: "completed" }),
    );
    writeFile(repo, `${refPlan}/spec.md`, makeSpec("历史计划", "描述", "pending"));
    writeFile(
      repo,
      `${refPlan}/001-历史待办.md`,
      makeNote(
        { name: "001-历史待办", description: "参考记录", status: "pending", nextStep: "无" },
        longBody,
      ),
    );

    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);

    // 干净仓无脏路径、无 pacing 警告
    expect(collectDirtyPaths(repo, ".agents/plans")?.size).toBe(0);
    const cleanRes = checkWorkspace(repo, { plan: "2026-11-09-节奏测试" });
    expect(cleanRes.warnings.filter((w) => w.rule === "pacing")).toEqual([]);

    // 修改已追踪的 pending note、占位 note、短正文 note、reference note；新增未追踪和暂存新文件；重命名一个文件
    writeFile(
      repo,
      `${activePlan}/001-真实待办.md`,
      makeNote(
        { name: "001-真实待办", description: "功能开发", status: "pending", nextStep: "开工" },
        `${longBody}新增改动。`,
      ),
    );
    writeFile(
      repo,
      `${activePlan}/002-占位待办.md`,
      makeNote(
        { name: "002-占位待办", description: "占位说明", status: "pending", nextStep: "开工" },
        `${longBody}新增改动。`,
      ),
    );
    writeFile(
      repo,
      `${activePlan}/003-短正文.md`,
      makeNote(
        { name: "003-短正文", description: "短内容", status: "pending", nextStep: "开工" },
        "仍短",
      ),
    );
    writeFile(
      repo,
      `${refPlan}/001-历史待办.md`,
      makeNote(
        { name: "001-历史待办", description: "参考记录", status: "pending", nextStep: "无" },
        `${longBody}修改。`,
      ),
    );
    writeFile(
      repo,
      `${activePlan}/005-未追踪.md`,
      makeNote(
        { name: "005-未追踪", description: "未提交", status: "pending", nextStep: "开工" },
        longBody,
      ),
    );
    writeFile(
      repo,
      `${activePlan}/006-新增暂存.md`,
      makeNote(
        { name: "006-新增暂存", description: "新加", status: "pending", nextStep: "开工" },
        longBody,
      ),
    );
    git(repo, ["add", `${activePlan}/006-新增暂存.md`]);
    git(repo, ["mv", `${activePlan}/004-待改名.md`, `${activePlan}/004-已改名.md`]);

    const dirty = collectDirtyPaths(repo, ".agents/plans");
    expect(dirty).not.toBeNull();
    expect(dirty?.has(`${activePlan}/001-真实待办.md`)).toBe(true);
    expect(dirty?.has(`${activePlan}/004-已改名.md`)).toBe(true);
    expect(dirty?.has(`${activePlan}/005-未追踪.md`)).toBe(false);
    expect(dirty?.has(`${activePlan}/006-新增暂存.md`)).toBe(false);

    // 仅 001-真实待办 触发 pacing 警告；占位、短正文、未追踪、新增暂存、reference 均不触发
    const dirtyRes = checkWorkspace(repo, { plan: "2026-11-09-节奏测试" });
    const pacingPaths = dirtyRes.warnings.filter((w) => w.rule === "pacing").map((w) => w.path);
    expect(pacingPaths).toEqual([`${activePlan}/001-真实待办.md`]);

    const refRes = checkWorkspace(repo, { plan: "2026-11-08-历史计划" });
    expect(refRes.warnings.filter((w) => w.rule === "pacing")).toEqual([]);
  });
});

describe("check.ts", () => {
  it("createCheckTool 执行全量与过滤校验，并校验参数类型", () => {
    const root = makeTempDir();
    writeFile(root, ".agents/skills/domain-dsh/SKILL.md", makeContext("domain-dsh", "说明"));
    writeFile(root, ".agents/skills/domain-dsh/CONTEXT.md", makeContext("DSH", "说明"));
    writeFile(root, ".agents/skills/domain-dsh/questions/index.md", "");
    writeFile(
      root,
      ".agents/plans/active/2026-11-09-工具测试/spec.md",
      makeSpec("工具测试", "描述", "pending"),
    );

    const tool = createCheckTool(makeRuntime(root));
    expect(tool.name).toBe("nano_flow_check");
    expect(tool.parameters["type"]).toBe("object");

    for (const filter of [{ domain: "" }, { plan: "  " }])
      expect(() => tool.execute(filter, { cwd: root })).toThrow("缺少必填参数");
    expect(
      fs.readFileSync(join(root, ".agents/skills/domain-dsh/questions/index.md"), "utf8"),
    ).toBe("");
    const rDefault = tool.execute(undefined, { cwd: root });
    expect(rDefault).toContain("领域文档校验通过。");

    const rFiltered = tool.execute(
      { domain: "dsh", plan: "2026-11-09-工具测试", strict: false },
      { cwd: root },
    );
    expect(rFiltered).toContain("领域文档校验通过。");

    expect(() => tool.execute({ domain: 123 })).toThrow("参数 domain 必须是字符串");
    expect(() => tool.execute({ plan: {} })).toThrow("参数 plan 必须是字符串");
    expect(() => tool.execute({ strict: "yes" })).toThrow("参数 strict 必须是布尔值");
  });
});
