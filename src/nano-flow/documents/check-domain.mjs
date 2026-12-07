#!/usr/bin/env node

import { fileURLToPath } from "node:url";

import fs from "node:fs";
import path from "node:path";

import {
  DOMAINS_DIR,
  CONTEXT_MAP_FILE,
  DEFAULT_LIMITS,
  KEBAB,
  addIssue,
  addFixed,
  describe,
  readEntries,
  exists,
  sortByName,
} from "./lib/base.mjs";
import { readDocument, recordDocumentName } from "./lib/checks.mjs";
import { collectDirtyPaths } from "./lib/pacing.mjs";
import {
  writeGenerated,
  renderContextMap,
  renderQuestionsIndex,
  renderAdrIndex,
  renderWorkflowsIndex,
} from "./lib/render.mjs";
import { scanPlans } from "./lib/scan-plan.mjs";

/** 名字规则只有 `lib/` 一处实现；这里转出给扩展侧的 TypeScript 用。 */
export {
  HAN,
  KEBAB,
  LIFECYCLES,
  NUMBERED_NAME,
  PLAN_NAME,
  isValidDate,
  nameProblem,
} from "./lib/base.mjs";

const checkContinuousNumbers = (ctx, documents) => {
  for (const [index, document] of documents.entries()) {
    const expected = String(index + 1).padStart(3, "0");
    if (!document.name.startsWith(`${expected}-`)) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        document.file,
        "number",
        `编号必须从 001 连续，期望 ${expected}`,
      );
    }
  }
};

const scanNumberedDocuments = (ctx, directory, kind, options) => {
  if (!exists(directory)) {
    if (options.required === true) {
      addIssue(ctx.errors, ctx.rootDir, directory, "missing", `缺少 ${kind} 目录`);
    }
    return [];
  }
  const documents = [];
  const names = new Set();
  for (const entry of readEntries(directory, ctx)) {
    if (entry.name === "index.md") continue;
    if (entry.name === "INDEX.md") {
      addIssue(ctx.errors, ctx.rootDir, directory, "index", "索引文件名必须是小写 index.md");
      continue;
    }
    if (entry.isDirectory()) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(directory, entry.name),
        "layout",
        "这里只允许文件",
      );
      continue;
    }
    if (!entry.name.endsWith(".md")) {
      addIssue(ctx.errors, ctx.rootDir, path.join(directory, entry.name), "layout", "只允许 .md");
      continue;
    }
    const file = path.join(directory, entry.name);
    const base = entry.name.slice(0, -3);
    const document = readDocument(ctx, file, kind, { required: true, expectedName: base });
    if (document === null) continue;
    recordDocumentName(ctx, file, document.data.name, base, "文件名", names);
    documents.push({
      name: document.data.name,
      description: document.data.description,
      status: document.data.status,
      data: document.data,
      body: document.body,
      content: document.content,
      file,
      fileName: entry.name,
    });
  }
  documents.sort(sortByName);
  if (options.continuous === true) checkContinuousNumbers(ctx, documents);
  return documents;
};

const scanWorkflows = (ctx, directory) => {
  if (!exists(directory)) return [];
  const documents = [];
  const names = new Set();
  for (const entry of readEntries(directory, ctx)) {
    if (entry.name === "index.md") continue;
    if (entry.name === "INDEX.md") {
      addIssue(ctx.errors, ctx.rootDir, directory, "index", "索引文件名必须是小写 index.md");
      continue;
    }
    if (!entry.isDirectory()) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(directory, entry.name),
        "layout",
        "workflow 必须是目录",
      );
      continue;
    }
    const base = entry.name;
    const file = path.join(directory, base, `${base}.md`);
    const document = readDocument(ctx, file, "workflow", { required: true, expectedName: base });
    if (document === null) continue;
    recordDocumentName(ctx, file, document.data.name, base, "目录/文件名", names);
    documents.push({
      name: document.data.name,
      description: document.data.description,
      data: document.data,
      body: document.body,
      content: document.content,
      file,
      fileName: path.join(base, `${base}.md`).replaceAll("\\", "/"),
    });
  }
  documents.sort(sortByName);
  checkContinuousNumbers(ctx, documents);
  return documents;
};

const scanDomain = (ctx, domainEntry) => {
  const domain = domainEntry.name;
  if (!KEBAB.test(domain)) {
    addIssue(
      ctx.errors,
      ctx.rootDir,
      path.join(ctx.domainsRoot, domain),
      "name",
      "domain 必须是 kebab-case",
    );
    return null;
  }
  const domainPath = path.join(ctx.domainsRoot, domain);
  const contextFile = path.join(domainPath, "CONTEXT.md");
  const document = readDocument(ctx, contextFile, "context", { required: true });
  const context =
    document === null
      ? null
      : {
          domain,
          file: contextFile,
          name: document.data.name,
          description: document.data.description,
          data: document.data,
          body: document.body,
          content: document.content,
        };
  const questionsDirectory = path.join(domainPath, "questions");
  const adrDirectory = path.join(domainPath, "adr");
  const workflowsDirectory = path.join(domainPath, "workflows");
  if (!exists(questionsDirectory)) {
    try {
      fs.mkdirSync(questionsDirectory, { recursive: true });
      addFixed(ctx.fixed, ctx.rootDir, questionsDirectory, "missing", "创建 questions 目录");
    } catch (error) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        questionsDirectory,
        "write",
        `创建目录失败: ${describe(error)}`,
      );
    }
  }
  const questions = scanNumberedDocuments(ctx, questionsDirectory, "question", {
    required: true,
    continuous: true,
  });
  const adrs = scanNumberedDocuments(ctx, adrDirectory, "adr", {
    required: false,
    continuous: true,
  });
  const workflows = scanWorkflows(ctx, workflowsDirectory);
  const plans = scanPlans(ctx, domainPath);

  if (exists(questionsDirectory)) {
    writeGenerated(
      ctx,
      path.join(questionsDirectory, "index.md"),
      `${renderQuestionsIndex(questions)}\n`,
    );
  }
  if (exists(adrDirectory)) {
    writeGenerated(ctx, path.join(adrDirectory, "index.md"), `${renderAdrIndex(adrs)}\n`);
  }
  if (exists(workflowsDirectory)) {
    writeGenerated(
      ctx,
      path.join(workflowsDirectory, "index.md"),
      `${renderWorkflowsIndex(workflows)}\n`,
    );
  }
  return { domain, context, questions, adrs, workflows, plans };
};

const normalizeLimits = (raw) => {
  const limits = { ...DEFAULT_LIMITS };
  if (typeof raw !== "object" || raw === null) return limits;
  for (const key of Object.keys(DEFAULT_LIMITS)) {
    const value = raw[key];
    if (typeof value === "number" && Number.isFinite(value) && value > 0) limits[key] = value;
  }
  return limits;
};

const checkGuideFile = (ctx, domainsRoot) => {
  const guideFile = path.join(domainsRoot, "GUIDE.md");
  if (!exists(guideFile)) writeGenerated(ctx, guideFile, "");
  try {
    const guideSize = fs.statSync(guideFile).size;
    if (guideSize > ctx.limits.guideMaxBytes) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        guideFile,
        "size",
        `GUIDE.md ${guideSize} 字节，超过 ${ctx.limits.guideMaxBytes}；只保留索引与指针`,
      );
    }
  } catch (error) {
    addIssue(ctx.errors, ctx.rootDir, guideFile, "read", `读取失败: ${describe(error)}`);
  }
};

const collectDomains = (ctx, domainsRoot) => {
  const domains = [];
  for (const entry of readEntries(domainsRoot, ctx)) {
    if (!entry.isDirectory()) continue;
    if (
      ctx.domainFilter !== undefined &&
      ctx.domainFilter !== "" &&
      entry.name !== ctx.domainFilter
    ) {
      continue;
    }
    const scanned = scanDomain(ctx, entry);
    if (scanned !== null) domains.push(scanned);
  }
  if (ctx.domainFilter !== undefined && ctx.domainFilter !== "" && domains.length === 0) {
    addIssue(ctx.errors, ctx.rootDir, domainsRoot, "domain", `domain 不存在: ${ctx.domainFilter}`);
  }
  if (ctx.planFilter !== undefined && ctx.planFilter !== "") {
    const found = domains.some((domain) =>
      domain.plans.some((plan) => plan.name === ctx.planFilter),
    );
    if (!found) {
      addIssue(ctx.errors, ctx.rootDir, domainsRoot, "plan", `Plan 不存在: ${ctx.planFilter}`);
    }
  }
  return domains;
};

const finalizeContextMap = (ctx, domainsRoot, domains, options) => {
  const contexts = domains.map((domain) => domain.context).filter((context) => context !== null);
  const seenContextNames = new Set();
  for (const context of contexts) {
    if (seenContextNames.has(context.name)) {
      addIssue(ctx.errors, ctx.rootDir, context.file, "name", `context name 重复 ${context.name}`);
    }
    seenContextNames.add(context.name);
  }
  // 单域过滤或宽松模式只做校验，不用不完整的集合覆盖全量 CONTEXT-MAP。
  if ((options.domain === undefined || options.domain === "") && options.strict !== false) {
    writeGenerated(ctx, path.join(domainsRoot, CONTEXT_MAP_FILE), renderContextMap(ctx, contexts));
  }
};

/**
 * 校验工作区并生成索引。
 * @param {string} rootDirectory - 工作区根。
 * @param {object} options - domainsPath / limits / domain / plan / strict。
 * @returns {{ok: boolean, errors: object[], warnings: object[], fixed: object[], updated: string[]}}
 */
export const checkWorkspace = (rootDirectory, options = {}) => {
  const rootDir = path.resolve(rootDirectory);
  const domainsPath = options.domainsPath ?? DOMAINS_DIR;
  const domainsRoot = path.isAbsolute(domainsPath)
    ? path.resolve(domainsPath)
    : path.resolve(rootDir, domainsPath);
  const ctx = {
    rootDir,
    domainsRoot,
    limits: normalizeLimits(options.limits),
    errors: [],
    warnings: [],
    fixed: [],
    updated: [],
    domainFilter: options.domain,
    planFilter: options.plan,
    strict: options.strict !== false,
    // 只取一次：git 调用有 2s 上限，逐 Plan 收集会把失败概率乘上 Plan 数。
    dirty: collectDirtyPaths(rootDir, path.relative(rootDir, domainsRoot).replaceAll("\\", "/")),
  };
  if (!exists(domainsRoot)) {
    addIssue(ctx.errors, rootDir, domainsRoot, "missing", "领域根不存在；先运行 nano_flow_create");
    return {
      ok: false,
      errors: ctx.errors,
      warnings: ctx.warnings,
      fixed: ctx.fixed,
      updated: ctx.updated,
    };
  }
  checkGuideFile(ctx, domainsRoot);
  const domains = collectDomains(ctx, domainsRoot);
  finalizeContextMap(ctx, domainsRoot, domains, options);
  return {
    ok: ctx.errors.length === 0,
    errors: ctx.errors,
    warnings: ctx.warnings,
    fixed: [...ctx.fixed].sort((left, right) => left.path.localeCompare(right.path)),
    updated: [...new Set(ctx.updated)].sort((left, right) => left.localeCompare(right)),
  };
};

const formatIssues = (issues) =>
  issues.map((issue) => `${issue.path}: [${issue.rule}] ${issue.message}`).join("\n");

export const formatText = (result) => {
  const lines = [];
  if (result.ok) {
    lines.push("领域文档校验通过。");
  } else {
    lines.push(`领域文档校验失败，共 ${result.errors.length} 项：`);
    lines.push(formatIssues(result.errors));
  }
  if (result.warnings.length > 0) {
    lines.push(`警告 ${result.warnings.length} 项：`);
    lines.push(formatIssues(result.warnings));
  }
  if (result.fixed.length > 0) {
    lines.push(`已自动修复 ${result.fixed.length} 项：`);
    lines.push(formatIssues(result.fixed));
  }
  if (result.updated.length > 0) {
    lines.push(`已更新索引 ${result.updated.length} 个：`);
    lines.push(result.updated.map((file) => `- ${file}`).join("\n"));
  }
  return lines.join("\n");
};

const parseArgs = (argv) => {
  const options = { rootDirectory: argv[0] ?? process.cwd(), json: false, strict: true };
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--json") options.json = true;
    else if (arg === "--domains") options.domainsPath = argv[(index += 1)];
    else if (arg === "--limits") {
      try {
        options.limits = JSON.parse(argv[(index += 1)] ?? "{}");
      } catch {
        options.limits = {};
      }
    } else if (arg === "--domain") options.domain = argv[(index += 1)];
    else if (arg === "--plan") options.plan = argv[(index += 1)];
    else if (arg === "--strict") options.strict = true;
    else if (arg === "--no-strict") options.strict = false;
  }
  return options;
};

const runDomainCheck = ({
  rootDirectory,
  args = process.argv.slice(2),
  stdout = (message) => console.log(message),
  stderr = (message) => console.error(message),
} = {}) => {
  try {
    const root = rootDirectory ?? args[0] ?? process.cwd();
    const options = parseArgs([root, ...args.slice(1)]);
    const result = checkWorkspace(options.rootDirectory, options);
    if (options.json === true) {
      stdout(JSON.stringify(result));
    } else if (result.ok) {
      stdout(formatText(result));
    } else {
      stderr(formatText(result));
    }
    return result.ok ? 0 : 1;
  } catch (error) {
    stderr(`领域文档校验异常: ${error instanceof Error ? error.stack : String(error)}`);
    return 1;
  }
};

/** 符号链接也认：比较 realpath，避免经软链路径调用时静默无输出。 */
const samePath = (left, right) => {
  try {
    return fs.realpathSync(left) === fs.realpathSync(right);
  } catch {
    return false;
  }
};

const invokedPath = process.argv[1] ?? "";
if (invokedPath !== "" && samePath(invokedPath, fileURLToPath(import.meta.url))) {
  process.exitCode = runDomainCheck();
}
