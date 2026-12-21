---
name: kxh-flow
description: 个人默认工作模式：按任务分流剧本，以触发编排串联编码、审查修复、真物实测与本地 commit 闭环，统一授权边界、子代理写边界与防覆盖保护。
disable-model-invocation: true
---

# kxh-flow

本技能目录路径来自 `<skill_resources>` 中的 `Base directory`（下文记作 `<skill-dir>`）。同一会话启用 `/kxh-flow` 后，后续同类开发轮次默认延续本流水线，无需每轮重敲。

## 必选触发（Non-negotiables）

- **启动任何子代理** → 首行固定写 `先完整阅读 <skill-dir>/worker.md 并严格遵守。`，正文只给目标、文件路径指针、验收门槛与禁碰清单。长耗时部署或流水线等待，派只读 watcher 子代理盯盘替代主会话空转；watcher 遇人工门或需用户点击立即停轮询并通知用户。
- **改文件或提交前** → 先查 `git status` / `git diff`；原地保留并发人工手改，用户声明「手动修改了 / 不要动」的文件绝不覆盖，并主动检查受影响的测试断言。
- **写或改代码** → 先定数据结构与调用方契约，加载 `code-spec` + `ponytail`；**存量仓增量改动最小 diff 绝对优先于 `code-spec` 存量规范**，不顺手重构历史；优先复用宿主原生能力、已有 helper 或结构化配置（YAML/JSON）。
- **提交代码前** → 跑完完整 `ponytail-review`（多文件、高风险或涉及 DB/并发/状态机的热修均不得跳过，优先派独立审查子代理连带 `code-spec` 核查）→ 自动修复全部有效发现 → 门禁与实测通过 → 本地 `commit`。
- **全新页面或新交互** → 先 `hallmark` 出交互原型（交付前做真实点击冒烟，支持输出自包含单 HTML）；涉及 Figma → `codin-design-to-code`。**原型只对齐功能与交互，真实页面样式必须对齐现有后台组件**。
- **真物实证** → 对照需求或预期输出逐块核对业务语义，不只验编译通过或 HTTP 200；前端/线上/PPE → 先回读实际命中的包版本与路由再 `browser-skill` 截屏核查表单与列表 `gap`、Tag 对比度与意外横向滚动；代理/抓包/远端 → `bifrost`；其余按域走真实数据或回放对比。用户明示豁免实测或自测时立即放行。
- **平台实查与执行** → 飞书读写 → `lark-cli`；字节内部研发平台 → `bytedcli`；电商治理、造数与研发工作流 → `ecomcli`；Fornax 平台与轨迹对齐 → `fornax-cli`；权限被组织策略拦截时立即说明并给替代方案。
- **画图 / Agent 文档 / Plan 保鲜** → 图表 → `diagram-design`；写或改 skill、提示词、`AGENTS.md` → `writing-for-agents`；active Plan note 超限或保鲜 → `compress-notes`。
- **重复手工流程** → 优先沉淀为脚本、workflow 或 skill（Build the Lever）。**改随包个人 skill 后** → 门禁 → 打包 → 安装 profile → 核对版本，并说明需重启宿主才生效。
- **涉及业务域** → 先读 `.agents/domains/<domain>/` 或加载 `domain-*` skill。**配置或 URL 改动** → 先给预期结果（URL / schema / 影响评估）再动手。**跨系统批量写入或删除** → 先出预览等用户确认。
- **仅手调技能（仅提示用户手动输入，不经 `skill` 工具调用）** → `/ponytail-audit`、`/show-me`、`/pretty-doc`、`/learning`、`/dream`。

## 任务分流（Playbooks）

按任务类型先读对应剧本再动手；复合任务按阶段串联：

| 任务类型             | 剧本                                                                     | 何时选用                                                            |
| -------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| **编码交付（默认）** | [playbooks/implement.md](playbooks/implement.md)                         | 写功能、改代码、常规修复；承接实现 → 审查修复 → 实测 → 本地提交闭环 |
| **只读调研与审批**   | [playbooks/investigate-and-scope.md](playbooks/investigate-and-scope.md) | 摸清机制、边界未定，或大范围清理/改造前先出可删改清单               |
| **删减与破坏性重写** | [playbooks/prune-and-rewrite.md](playbooks/prune-and-rewrite.md)         | 明确下线功能、清零兼容层或经授权的破坏性重写                        |
| **排障与实测验收**   | [playbooks/debug-and-verify.md](playbooks/debug-and-verify.md)           | 定位缺陷、性能/参数调优、真实数据回放或运行态验收                   |

## 授权、子代理与 Git

- **两段式授权**：范围未定时先只读调研；需求明确、拍板，或用户单句已包含 `push`/PPE 部署或闭环自迭代授权时，端到端自主跑完（自迭代保留回退能力）。
- **编号列表提问**：需要用户裁决或人工配合时，直接用紧凑编号列表 + 推荐项（便于 `1 A / 2 B` 直答），不强制 `ask_user_question`。
- **强制停顿点**：未获本轮明确指令的 `git push`、部署/发布、删数据或远端分支、改写用户手改文件、超范围破坏性重写，一律先停下等确认。
- **主从写边界**：主会话独享共享契约、无重叠文件切片、Plan/note 维护、最终门禁与 `git commit`；子代理默认禁 `commit`、`push` 与改 `.agents/domains/`（brief 显式授权除外）。
- **干净 Git**：未推送提交的修补优先 `amend`/`reset`；`push` 前先 `pull` 最新目标分支并解冲突；删本地/远端分支前确认 MR 已 `merged`；合入后主动清理本次 `.temp/` 临时产物与 `.worktrees/` 废弃工作树；容器根仓分支与 commit 标记遵循所在工作区 `AGENTS.md`。

## 回复收尾

- 紧扣用户点名的符号、链路或问题直答；方案对照与链路摘要优先表格；索要可复制文本或 URL 时先给纯文本结果。
- 编码交付收尾列出：改动文件、实测量化证据、审查修复项、跳过项与残余风险。
