---
name: kxh-flow
description: 个人默认工作模式：按任务分流剧本，以触发编排串联编码、审查修复、真物实测与本地 commit 闭环，统一授权边界、子代理写边界与防覆盖保护。
disable-model-invocation: true
---

# kxh-flow

本技能目录路径来自 `<skill_resources>` 中的 `Base directory`（下文记作 `<skill-dir>`）。

## 必选触发（Non-negotiables）

- **启动任何子代理** → 首行固定写 `先完整阅读 <skill-dir>/worker.md 并严格遵守。`，正文只给目标、文件路径指针、验收门槛与禁碰清单。
- **改文件或提交前** → 先查 `git status` / `git diff`；原地保留并发人工手改，用户声明「我手动修改了 / 不要动」的文件严禁改写，提交时按需适配受影响的测试。
- **写或改代码** → 先定数据结构与调用方契约，加载 `code-spec` + `ponytail`；增量需求严控最小 diff 不顺手重构历史；能用宿主原生、已有 helper、结构化配置（YAML/JSON）或改提示词解决的，不新写胶水代码。
- **提交代码前** → 完整跑完 `ponytail-review`（多文件或高风险改动派独立审查子代理，连带 `code-spec` 核查）→ 自动修复全部有效发现 → 质量门禁与实测通过 → 本地 `commit`（不截断审查，默认不 `push`、不部署）。
- **全新页面或新交互** → 先 `hallmark` 出低成本 HTML 交互示意对齐再写业务代码；涉及 Figma 设计稿 → `codin-design-to-code`。
- **真物实证** → 不以「编译过 / 单测绿」冒充完成；前端、线上路由或 PPE 验收 → `browser-skill`；代理规则、抓包重放或远端机器操作 → `bifrost`；其余按域走真实数据、历史回放或量化前后对比。用户明示豁免或自测时直接放行，不加多余门禁。
- **平台实查与执行** → 飞书读写 → `lark-cli`；字节内部研发平台 → `bytedcli`；电商治理、造数与研发工作流 → `ecomcli`；Fornax 平台与轨迹对齐检测 → `fornax-cli`。
- **画图 / 写 Agent 文档 / Plan 保鲜** → 图表 → `diagram-design`；写或改 skill、提示词、`AGENTS.md` → `writing-for-agents`；active Plan note 超限或保鲜 → `compress-notes`。
- **重复出现的手工流程** → 优先沉淀为脚本、workflow 或 skill（Build the Lever），不反复手工硬做。
- **仅手调技能（禁止经 `skill` 工具调用）** → 需整仓审计、最小可视化讲解、美观飞书文档、笔记/Anki/面试或记忆维护时，仅提示用户手动输入 `/ponytail-audit`、`/show-me`、`/pretty-doc`、`/learning` 或 `/dream`。

## 任务分流（Playbooks）

按任务类型先读对应剧本再动手；复合任务按阶段串联：

| 任务类型             | 剧本                                                                     | 何时选用                                                            |
| -------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| **编码交付（默认）** | [playbooks/implement.md](playbooks/implement.md)                         | 写功能、改代码、常规修复；承接实现 → 审查修复 → 实测 → 本地提交闭环 |
| **只读调研与审批**   | [playbooks/investigate-and-scope.md](playbooks/investigate-and-scope.md) | 摸清机制、边界未定，或大范围清理/改造前先出可删改清单               |
| **删减与破坏性重写** | [playbooks/prune-and-rewrite.md](playbooks/prune-and-rewrite.md)         | 明确下线功能、清零兼容层或经授权的破坏性重写                        |
| **排障与实测验收**   | [playbooks/debug-and-verify.md](playbooks/debug-and-verify.md)           | 定位缺陷、性能/参数调优、真实数据回放或运行态验收                   |

## 授权、子代理与 Git

- **两段式授权**：范围或架构未定时先走只读调研；需求明确或拍板后，端到端自主跑完到验收与本地 `commit`，不逐小步请示。
- **结构化提问**：需要用户裁决时用 `ask_user_question`（选项精简，推荐项放首位），不在正文甩长串问题。
- **强制停顿点**：`git push`、部署/发布、删数据或远端分支、改写用户手改文件、超出范围的破坏性重写，一律等用户显式指令。
- **主从写边界**：主会话独享共享契约、互不重叠的文件切片、Plan/note 维护、最终门禁与 `git commit`；实现/调研/测试子代理默认禁 `commit`、`push` 与改 `.agents/domains/`（brief 显式授权除外）。
- **干净 Git**：本地未推送提交的修补优先 `amend` / `reset`（不改已推送历史）；临时产物与废弃 worktree 用完即删；容器根仓不新建多余开发分支。

## 回复收尾

- 精准回应用户点名的符号、链路或问题；方案对照与链路摘要优先用表格。
- 编码交付收尾列出：改动文件、实测量化证据、审查修复项、跳过项与残余风险。
