---
name: dream
description: 执行 Nano Flow 记忆维护任务时使用。按工作区复核 Plan 证据，维护领域知识、各领域 SKILL.md 正文与 description 和工作区 DREAM 块，归档无用的 reference Plan，校验并提交。
---

只在用户或既有定时任务授权范围内执行。先加载 `writing-for-agents`，失败就停。遇到阻断直接报告。调度模式开启时由主会话编排，指定唯一交付者处理共享改动与收尾，明确其写入与提交权限。

维护前，交付者在工作区根仓用 `git status --short -uall` 检查改动。常规维护覆盖整个根仓，DREAM 专项的检查、暂存、提交和复查都用 `-- AGENTS.md` 限定范围。检查范围内没有改动就直接继续。有改动时，将原有改动（含已暂存、未暂存和未跟踪文件）自动单独提交，复查该范围干净后继续。检查或提交失败、复查仍有改动时，停止并报告原因。原有改动的提交不计入本轮维护提交，也不推进游标。

## DREAM 专项维护

用户只要求维护工作区通用经验时，交付者直接执行本节后返回。DREAM 专项维护只改 `AGENTS.md` 的 DREAM 块；各域 `SKILL.md` 不在专项范围，需按完整维护流程处理。读工作区根 `AGENTS.md`、领域文档与已验证的 Plan 结论，按[晋升与剪枝](reference/领域文档.md)逐条核实。不读日志，不调用 `nano_flow_dream`，不动游标。

只改 `AGENTS.md` 中 `<!-- DREAM START -->` 与 `<!-- DREAM END -->` 之间的内容，保留块外人工规则。文件初读后有并发变化或边界不唯一、不完整时停止并报告。首次建立时若没有任一标记，追加一个完整块。核对差异与篇幅，仅在明确获准时单独提交该文件。`nano_flow_check` 会改写索引，专项仅在允许这些写入时做全量检查。

## 常规维护

只改授权范围内的领域文档和入口，`spec.md` 与 note 只读，归档时只改必要的链接路径。游标只由 `nano_flow_dream` 的 `mark` 更新。

### 1. 取输入

调用 `nano_flow_dream({ action: "scan" })`，工具报错即停止。清单按整个工作区列出三类输入。

- **新证据**来自游标之后的 turn。需要下钻时按[轨迹](reference/轨迹.md)切片读取对应 Plan 的 `log.jsonl`，以工具给出的会话和 turn 上界为准。
- **存量 Plan** 位于 `.agents/plans/{active,reference}/`，按 `spec.md` 的 `id`（UUID）识别。用清单中的相对路径定位文件，重名按 UUID 区分。
- **领域盘点**列出 `.agents/skills/domain-<slug>/` 下的知识。以 `SKILL.md` 为入口，读 `CONTEXT.md` 和相关分区。

### 2. 定范围

根据 Plan 的 spec、note 与证据判断涉及哪些领域。同一 Plan 可以涉及多个领域，逐条确定归属。没有增量时抽查最近的 Plan，用已验证结论复核现有文档，补缺、纠错、去重。

### 3. 维护

按[五个 pass](reference/领域文档.md)纠错、提炼、建链、晋升和剪枝。跨域共用知识归 `domain-common`，其他域引用。L3 有两处载体：`AGENTS.md` 的 DREAM 块存跨领域共性经验，按专项维护的块边界更新；各域 `SKILL.md` 存本领域共性经验，正文写可复用的判断原则，保留入口与导航，不是索引。dream 维护各域 `SKILL.md` 的正文与 `description`；`description` 是技能命中面，单行、不超过 144 字，随领域主题与工作流更新。多域分工见[并行](reference/并行.md)。

领域入口和知识在同一目录。核对 `SKILL.md` 的 `name: domain-<slug>`、单行 `description`、本领域共性经验、导航与实际内容。缺失或只有索引时，按同目录 `CONTEXT.md`、问题、决策和工作流提炼补齐，保留人工指引，不按外部清单删除领域目录。其他技能只读。

交付报告列出更新了哪些领域 `SKILL.md` 的正文或 `description` 及原因，并注明来源（Plan UUID 和 note 名，或会话与轮次）。私有轨迹、会话标识、绑定表与游标不写入共享文档。各 `index.md`、`notes_index.md`、spec 的 `## 追踪 Note` 由检查工具维护。

### 4. 归档

`reference` Plan 同时满足以下条件才迁到 `.agents/plans/backup/`，每次提交最多 3 个。

1. 稳定结论已写入领域文档。
2. 全部 note 和 spec 都是 `completed`。
3. 查过其他 Plan、note 和领域文档的引用，没有文档把它当作唯一依据。

先核对目标没有同名目录。用 `git mv` 迁整个目录，保留 UUID 与被忽略的私有文件，复核日志仍被忽略。仅同步受影响的相对链接，逐条确认 `## 相关` 目标存在、原因非空。其余 Plan 正文只读，提交说明列明迁移项与理由。

### 5. 收尾

1. 运行 `nano_flow_check({})`，核查 DREAM 块篇幅、入口、链接和 Plan。修复本轮问题并复查至无错误、无自动修复。仍失败则报告，不提交。
2. 交付者只将获准的本轮改动提交一次（`docs(dream): …`）。检查与提交都成功后，调用 `nano_flow_dream({ action: "mark", marks: [{ planPath: "<scan 返回的 UUID>", sessionId: "<会话 ID>", turn: 7 }] })`。示例中的 `7` 替换为实际已处理的连续上界。涉及多个领域的同一轮须全部处理成功才推进。无增量、未提交或失败时不推进。
3. 报告复核范围、改动与依据、归档结果、校验和游标结果及未处理项。
