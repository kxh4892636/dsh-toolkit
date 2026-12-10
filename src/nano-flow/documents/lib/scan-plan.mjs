import path from "node:path";

import {
  HAN,
  LIFECYCLES,
  PLAN_NAME,
  SPEC_STATUSES,
  addIssue,
  exists,
  isValidDate,
  readEntries,
  sortByName,
} from "./base.mjs";
import { readDocument, recordDocumentName } from "./checks.mjs";
import { propagateRenames, setFrontmatterScalar, writeFixed } from "./fix.mjs";
import { pacingWarnings } from "./pacing.mjs";
import { findTrackedRange, renderNotesIndex, renderTracked, writeGenerated } from "./render.mjs";

const scanPlanNotes = (ctx, planDirectory) => {
  const names = new Set();
  const notes = [];
  for (const entry of readEntries(planDirectory, ctx)) {
    if (entry.isDirectory()) {
      if (entry.name === "artifacts") continue;
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(planDirectory, entry.name),
        "layout",
        "Plan 内只允许 artifacts 子目录",
      );
      continue;
    }
    if (entry.name === "spec.md" || entry.name === "notes_index.md") continue;
    if (entry.name === "story.md") {
      addIssue(
        ctx.warnings,
        ctx.rootDir,
        path.join(planDirectory, entry.name),
        "legacy",
        "story.md 已并入 spec.md，可删除",
      );
      continue;
    }
    if (entry.name.startsWith("spec-")) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(planDirectory, entry.name),
        "name",
        "spec 不拆分；把细节移到 note 或领域文档，并在 spec.md 留下指针",
      );
      continue;
    }
    if (!entry.name.endsWith(".md")) continue;
    if (!/^\d{3}-.+\.md$/u.test(entry.name)) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(planDirectory, entry.name),
        "name",
        "note 文件名必须是 NNN-中文标题.md",
      );
      continue;
    }
    const file = path.join(planDirectory, entry.name);
    const base = entry.name.slice(0, -3);
    const document = readDocument(ctx, file, "note", { required: true, expectedName: base });
    if (document === null) continue;
    recordDocumentName(ctx, file, document.data.name, base, "文件名", names);
    notes.push({
      name: document.data.name,
      description: document.data.description,
      status: document.data.status,
      reason: document.data.reason,
      nextStep: document.data.next_step,
      related: Array.isArray(document.data.related_noted) ? document.data.related_noted : [],
      data: document.data,
      body: document.body,
      content: document.content,
      file,
      fileName: entry.name,
      renamedFrom: document.renamedFrom,
    });
  }
  notes.sort(sortByName);
  return notes;
};

const validateRelatedNotes = (ctx, notes) => {
  const renames = new Map();
  for (const note of notes) {
    if (note.renamedFrom !== "") renames.set(note.renamedFrom, note.name);
  }
  if (renames.size > 0) propagateRenames(ctx, notes, renames);
  for (const note of notes) {
    for (const related of note.related) {
      if (related === note.name) {
        addIssue(ctx.errors, ctx.rootDir, note.file, "related", "related_noted 不能引用自身");
      } else if (!notes.some((candidate) => candidate.name === related)) {
        addIssue(
          ctx.errors,
          ctx.rootDir,
          note.file,
          "related",
          `related_noted 引用了不存在的 note ${related}`,
        );
      }
    }
  }
};

const syncSpecDocument = (ctx, spec, specFile, notes) => {
  const specStatus = spec.data.status;
  const expected = notes.every((note) => note.status === "pending")
    ? "pending"
    : notes.every((note) => note.status === "completed")
      ? "completed"
      : "in_progress";
  if (specStatus !== expected) {
    // 只在原值是合法枚举时改；缺键或拼错仍报，避免猜。
    const rewritten = SPEC_STATUSES.includes(specStatus)
      ? setFrontmatterScalar(spec.content, "status", expected)
      : null;
    if (
      rewritten !== null &&
      writeFixed(ctx, specFile, rewritten, "status", `spec 状态按 note 派生改为 ${expected}`)
    ) {
      spec.content = rewritten;
      spec.data.status = expected;
    } else {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        specFile,
        "status",
        `spec 状态应为 ${expected}，实际为 ${specStatus}`,
      );
    }
  }
  const range = findTrackedRange(spec.content, ctx, specFile);
  const tracked = renderTracked(notes);
  if (range.kind === "missing") {
    const next = `${spec.content.replace(/\s+$/u, "")}\n\n## 追踪 Note\n\n${tracked}\n`;
    writeGenerated(ctx, specFile, next);
  } else if (range.kind === "found") {
    const next = `${spec.content.slice(0, range.start)}## 追踪 Note\n\n${tracked}\n`;
    writeGenerated(ctx, specFile, next);
  }
};

const scanPlan = (ctx, planDirectory, planName, lifecycle) => {
  const specFile = path.join(planDirectory, "spec.md");
  const spec = readDocument(ctx, specFile, "spec", { required: true });
  const notes = scanPlanNotes(ctx, planDirectory);
  if (lifecycle === "active" && notes.length > ctx.limits.planMaxNotes) {
    addIssue(
      ctx.errors,
      ctx.rootDir,
      planDirectory,
      "notes",
      `Plan 有 ${notes.length} 条 note，超过上限 ${ctx.limits.planMaxNotes}；调用 compress-notes 技能保鲜：合并同一交付单元的 note、删除已被证据覆盖的 note`,
    );
  }
  validateRelatedNotes(ctx, notes);
  pacingWarnings(ctx, { lifecycle, notes }, ctx.dirty);
  if (spec !== null) syncSpecDocument(ctx, spec, specFile, notes);
  writeGenerated(ctx, path.join(planDirectory, "notes_index.md"), `${renderNotesIndex(notes)}\n`);
  return { name: planName, lifecycle, notes, spec };
};

const scanPlans = (ctx, domainPath) => {
  const plansRoot = path.join(domainPath, "plans");
  if (!exists(plansRoot)) return [];
  const plans = [];
  for (const lifecycleEntry of readEntries(plansRoot, ctx)) {
    if (!lifecycleEntry.isDirectory()) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(plansRoot, lifecycleEntry.name),
        "layout",
        "plans 下只允许生命周期目录",
      );
      continue;
    }
    if (!LIFECYCLES.includes(lifecycleEntry.name)) {
      addIssue(
        ctx.errors,
        ctx.rootDir,
        path.join(plansRoot, lifecycleEntry.name),
        "lifecycle",
        `生命周期必须是 ${LIFECYCLES.join(" | ")}`,
      );
      continue;
    }
    const lifecyclePath = path.join(plansRoot, lifecycleEntry.name);
    for (const planEntry of readEntries(lifecyclePath, ctx)) {
      if (!planEntry.isDirectory()) {
        addIssue(
          ctx.errors,
          ctx.rootDir,
          path.join(lifecyclePath, planEntry.name),
          "layout",
          "生命周期下只允许 Plan 目录",
        );
        continue;
      }
      const match = PLAN_NAME.exec(planEntry.name);
      if (match === null || !isValidDate(match[1]) || !HAN.test(match[2])) {
        addIssue(
          ctx.errors,
          ctx.rootDir,
          path.join(lifecyclePath, planEntry.name),
          "name",
          "Plan 目录名必须是 YYYY-MM-DD-中文工作名",
        );
        continue;
      }
      if (
        ctx.planFilter !== undefined &&
        ctx.planFilter !== "" &&
        planEntry.name !== ctx.planFilter
      ) {
        continue;
      }
      plans.push(
        scanPlan(
          ctx,
          path.join(lifecyclePath, planEntry.name),
          planEntry.name,
          lifecycleEntry.name,
        ),
      );
    }
  }
  return plans;
};

export { scanPlans };
