import { describe, expect, it } from "vite-plus/test";

import { locateAssetsRoot, readPromptText, readUserPromptText } from "../session/assets.js";

const assetsRoot = locateAssetsRoot();
const prompt = readPromptText(assetsRoot);
const userPrompt = readUserPromptText(assetsRoot);

/** 固定提示词就是行为规范：改文本时这些断言会先红，避免实现与口径悄悄分叉。 */
describe("固定提示词的硬规则", () => {
  it("运行时规则置顶，保留单一绑定与新建确认约束", () => {
    expect(prompt.indexOf("## 运行时规则")).toBeLessThan(prompt.indexOf("## 领域文档"));
    expect(prompt).toContain("一个会话只绑定一个 Plan");
    expect(prompt).toContain("nano_flow_bind");
    expect(prompt).toContain("默认复用当前绑定 Plan");
    expect(prompt).toContain("新建 Plan 前显式向用户确认");
  });

  it("保留 note 按交付单元划分、开工即推进与 related_noted 口径", () => {
    expect(prompt).toContain("可独立验收的交付单元");
    expect(prompt).toContain("nano_flow_create");
    expect(prompt).toContain("in_progress");
    expect(prompt).toContain("related_noted");
    expect(prompt).toContain("## 相关");
  });

  it("保留维护循环收敛判据与 nano_flow_check", () => {
    expect(prompt).toContain("维护循环");
    expect(prompt).toContain("nano_flow_check");
    expect(prompt).toContain("0 报错、0 自动修复");
  });

  it("workflow 目录结构与 skill 一致，入口之外可放引用文件、脚本与静态文件", () => {
    expect(prompt).toContain("目录结构同 skill");
    expect(prompt).toContain("reference/");
    expect(prompt).toContain("scripts/");
  });

  it("plan 目录允许 artifacts 子目录保存当前 plan 独有的引用产物", () => {
    expect(prompt).toContain("artifacts/");
    expect(prompt).toContain("当前 Plan 独有的引用产物");
  });

  it("用户提示词仍是每轮注入的短文本，含条件触发运行时规则、subagent 边界与 plain language", () => {
    expect(userPrompt.length).toBeGreaterThan(0);
    expect(userPrompt.length).toBeLessThan(1_000);
    expect(userPrompt).toContain("## 运行时规则");
    expect(userPrompt).toContain("纯问答或只读查询无需跑");
    expect(userPrompt).toContain("subagent");
    expect(userPrompt).toContain("send_message");
    expect(userPrompt).toContain("ISO 24495-1:2023");
  });
});
