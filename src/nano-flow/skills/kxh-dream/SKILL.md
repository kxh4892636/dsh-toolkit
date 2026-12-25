---
name: dream
description: 执行 Nano Flow 记忆维护任务时使用。按域复核 Plan 证据，更新领域文档、GUIDE 与 domain-* skill，归档无用的 reference Plan，校验并提交。
---

仅在用户或既有定时任务授权范围内执行 dream 维护。Plan 只读，全程不问用户。动手前用 `skill` 工具加载并遵循 `writing-for-agents`，加载失败就停。

## GUIDE 专项维护

仅当用户明确要求单独维护 GUIDE（含首次迁移或无增量复核）时走本节，完成即返回。主会话亲自执行或指派一名专职代理执行，只有该 dream 维护者能写 GUIDE。

1. 只读复核现有 GUIDE、领域文档与已验证的 Plan 结论，按[晋升与剪枝](reference/领域文档.md)逐条核实。不读日志，不调用 `nano_flow_dream`，不动游标。
2. 仅检查 `.agents/domains/GUIDE.md` 的 Git 状态与初读以来的变化。目标有未提交改动或并发变化就停并报告。只改 GUIDE，报告依据和取舍。
3. 由交付方统一跑 `nano_flow_check`，核对篇幅和差异。专项不自动提交，按用户授权单独提交 GUIDE，不夹带其他文件。

## 常规维护

工作区不干净就停并报告。以下步骤由 dream 主会话负责，只有主会话能写 GUIDE。

## 1. 取输入

调 `nano_flow_dream`，`action: "scan"`，拿输入清单。游标读写与 turn 上界口径都在工具里，不自己扫 `log.jsonl`；工具报错时如实报告并停止。

清单按域给三类输入，用法不同：

- **新证据**：游标之后的新 turn。新结论只从这里来，优先处理。
- **存量 Plan**：每域目录下全部 `active` + `reference`，带 spec 状态、note 完成数与 `log` 字节数（没有轨迹的显示 `log 无`）。判断哪些 Plan 待上浮、哪些可归档。
- **领域文档盘点**：`CONTEXT.md`、`questions/`、`adr/`、`workflows/` 的规模与时间，`index.md` 是否齐，以及「域文档可能落后」标记。决定复核范围。

要轨迹细节时按 [轨迹](reference/轨迹.md) 用 `python3` 下钻；没有新证据时读 `spec.md`、note 的「验证/结论」段与域文档就够。

## 2. 定范围

- 有新证据的域：处理涉及的 Plan。
- 带「域文档可能落后」标记的域：纳入本轮复核。
- 没有标记的轮次：抽查离现在最近的 Plan 所属域，照样出结论。

只写范围内的域；`common` 是唯一共享面，其他域只读（第 4 步的 `domain-*` skill 同步按全量域目录对齐）。

## 3. 维护

按 [五个 pass](reference/领域文档.md) 走：纠错与提炼以新证据为主，建链、晋升、剪枝每轮都跑。无增量轮次做复核 pass：补缺、纠错、去重，即这五个 pass 里不依赖新证据的部分。

多个域要处理时按 [并行](reference/并行.md) 分派 `subagent`，父会话汇总。

每条改动带出处（note 名或 `sessionId/turn`）。准入：有证据 + 未来会再用 + 不与现有重复。

## 4. 同步领域 skill

对照 `.agents/domains/` 的全部业务域目录，维护 `.agents/skills/domain-{domain}/SKILL.md` 与之一一对应：

- 缺则新建，本轮改动或与域文档漂移则更新，已删除的域同步移除对应 `domain-*` 目录；仅操作 `domain-*` 目录，保留 `.agents/skills/` 下其他 skill。
- frontmatter 只含 `name: domain-{domain}` 与模型可触发的单行 `description`；`description` 按 `writing-for-agents` 的 context pointer 规则，从 `{domain}/CONTEXT.md` 与 `workflows/index.md`（如有）提炼触发词与核心场景（前置关键词，一分支一触发，精短）。
- 正文固定只有一句话：`读取 {domain} 的领域文档`。

完成标准：`.agents/domains/` 每个业务域目录都有合规且与当前域文档一致的 `.agents/skills/domain-{domain}/SKILL.md`，且无孤立 `domain-*` 目录。

## 5. 归档

`reference` 的 Plan 三条同时成立才迁 `archived`，且能在 note、spec 或领域文档里指到依据：

1. 结论已上浮：稳定结论已在领域文档（CONTEXT / ADR / workflow）里。
2. 无在办事项：note 全 `completed` 且 spec 为 `completed`。
3. 无唯一出处：没有 note、领域文档或当前 Plan 拿它当唯一依据。

动作：`git mv` 迁目录 → 修指向它的相对链接并人工校验 note 的 `## 相关` 链接（目标存在、原因非空）→ `nano_flow_check` → commit message 写明迁移项与理由。单次 commit 最多归档 3 个。`active` 的 Plan 迁移见 system 的 Plan 生命周期规则。第 3 条真查引用，不只读 note 状态：`archived` 是冻结态，误归档等于下架一份结论。

## 6. 收尾

1. 跑 `nano_flow_check`（覆盖领域文档的 `## 相关` 链接与 `GUIDE.md` 篇幅），失败先修本次引入的问题，仍失败则报告、不提交。
2. 父会话做一次 `git commit`（`docs(dream): …`），成功后用 `nano_flow_dream` 的 `mark` 推进游标；失败或未提交不推进。无增量轮次没有 mark 对象，游标不动。
3. 报告：核查了哪些域、改了什么或为什么没改、同步了哪些 `domain-*` skill、归档了哪些 Plan（没有就写没有）、未处理项与改动文件。

## 写入边界

- 可写：`{domain}/CONTEXT.md`、`questions/NNN-*.md`、`adr/NNN-*.md`、`workflows/...`、`GUIDE.md`、`.agents/skills/domain-*/SKILL.md`（增改删仅限 `domain-*` 目录）；归档时用 `git mv` 迁 Plan 目录，不改其内容，并同步指向它的相对链接（含 note 的 `## 相关` 条目，只改路径不改正文）；游标只由 `nano_flow_dream` 的 `mark` 写。
- 只读：`spec.md`、note、全部生成物（`CONTEXT-MAP.md`、各 `index.md`、`notes_index.md`、spec `## 追踪 Note`）、`system.md`、`.agents/skills/` 下非 `domain-*` skill。
