---
name: kaizen
description: 从各 Plan 的 log.jsonl 与工作区技能盘点中提炼个人工作习惯，经确认后通过 writing-for-agents 迭代工作区 AGENTS.md、repos/dsh-toolkit/src/nano-flow/prompts 与个人 skill（默认主产物为 kxh-flow，含 kaizen 自身，不改第三方 skill）。
disable-model-invocation: true
---

# Kaizen

把用户的个人工作习惯、常驻硬约束与个人技能摩擦提炼并持续迭代到常驻指令层（工作区 `AGENTS.md` 与 `repos/dsh-toolkit/src/nano-flow/prompts/`）及 `repos/dsh-toolkit/src/nano-flow/skills/` 下的个人 skill（预期主产物为 `kxh-flow`，也包含 `kaizen` 本身）。本技能编排两项能力：基于 Plan 轨迹的内联历史挖掘，以及 `writing-for-agents`（起草与文字去水）；它负责串联步骤，不替代两者。

## 与 `dream` 的分工及写边界

| 技能     | 职责                 | 可写目标                                                                                                                                                                                         | 只读边界                                                                                      |
| -------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `kaizen` | 迭代工作方式与硬约束 | 工作区 `AGENTS.md`；`repos/dsh-toolkit/src/nano-flow/prompts/{system,user}.md`（自注入 `AGENTS.md`）；`repos/dsh-toolkit/src/nano-flow/skills/` 下的个人 skill（含 `kxh-flow` 与 `kaizen` 本身） | 第三方 skill（含 `SOURCE.md` / `LICENSE`）、`.agents/domains/`、`GUIDE.md`、`.agents/skills/` |
| `dream`  | 迭代领域知识文档     | `.agents/domains/`（CONTEXT/questions/adr/workflows）、`GUIDE.md`、`.agents/skills/domain-*`                                                                                                     | 个人 skill、`AGENTS.md`、`prompts/`、Plan 正文与轨迹                                          |

- **个人 skill 与第三方 skill 判据**：在 `repos/dsh-toolkit/src/nano-flow/skills/` 中，目录内**不含 `SOURCE.md` 与 `LICENSE`** 的即为个人 skill（可由 `kaizen` 迭代）；含 `SOURCE.md` 或 `LICENSE` 的为第三方只读 skill（上游同步走 `.agents/domains/dsh/workflows/002-更新随包远程skill/002-更新随包远程skill.md`）。若对第三方 skill 有高频补充用法，将包装规则写入 `kxh-flow`，原地保留第三方目录不动。

## 流程

### 0. 核对目标范围、技能清单与基线

1. 核查可写目标现状并保护并发人工手改：
   - 在 `repos/dsh-toolkit` 跑 `git status` / `git diff`；读取 `src/nano-flow/prompts/{system,user}.md`，并扫描 `src/nano-flow/skills/`，按「不含 `SOURCE.md` / `LICENSE`」识别个人 skill 集合（默认主目标为 `kxh-flow/`，同时允许命中证据或用户点名的其他个人 skill 及 `kxh-kaizen/` 自身）。
   - 在工作区根仓跑 `git status` / `git diff`，读取根 `AGENTS.md`。
2. 盘点当前工作区全部可用技能的精确注册名与调用策略（`model-invoked` vs `disable-model-invocation: true`），供后续编排引用：
   - `.agents` 层级：项目 `<gitRoot>/.agents/skills/`（含 `nested-skill` 发现的嵌套 `.agents/**/SKILL.md`）与用户 `$DSH_AGENTS_HOME`（缺省 `~/.agents/skills/` 及嵌套 `.agents`）。
   - 随包技能：`repos/dsh-toolkit/src/nano-flow/skills/`（个人与第三方一并纳入引用清单）。
3. 将现有 `AGENTS.md`、`prompts/{system,user}.md` 与目标个人 skill 正文合并为「已生效规则」基线，防跨层重复。
4. 若目标个人 skill（默认 `kxh-flow`）已存在且用户尚未明示模式，用 `ask_user_question` 确认意图：
   - 原地更新常驻指令与受命中个人 skill（推荐，重复运行默认项）
   - 从零重写 `kxh-flow`（极少用，先问清原因）

选择**原地更新**时，后续步骤按增量口径收窄：

- 第 1 步仅挖掘对应目标上次改动之后的新增轮次（分别取 `git log -1 --format=%cI -- AGENTS.md`、`git -C repos/dsh-toolkit log -1 --format=%cI -- src/nano-flow/prompts` 与 `git -C repos/dsh-toolkit log -1 --format=%cI -- src/nano-flow/skills/<name>`），除非用户要求全量扫描。
- 第 2 步聚焦「近期有哪些变化、遗漏或某个个人 skill / 常驻规则的摩擦点」，不从零盘问。
- 第 4 步原地修订：保留未被新证据推翻的段落，修订过时规则，仅为真正独立的新规则新增条目、小节或剧本。

**完成标准**：模式（更新/重写）、个人/第三方技能划分、全量技能引用清单、已生效规则基线、各目标现状与增量时间窗全部核实。

### 1. 挖掘各 Plan 的 `log.jsonl` 历史

仅扫描当前工作区 `.agents/domains/*/plans/{active,reference,archived}/*/log.jsonl`（仅当用户显式给出额外 `.agents/domains` 路径时才纳入；不跨出工作区扫描无关项目）。

先读 [历史轨迹挖掘规范](reference/mining.md)，统计各 `log.jsonl` 的 `turn` 量与时间范围，切成 2–3 个互不重叠的切片，并发起等量只读 `subagent` 并行挖掘（发起后直接结束本回合等系统回传结果，不用 `wait_agent`；需要指定模型或推理档位时先查 `list_subagent_models`，否则继承默认）。

每个切片子代理用 `bash` + `python3` 流式解析 `log.jsonl`（跳过 `read` 以避开 50 KB 上限），聚焦 6 类默认信号并附出处：

- 回复偏好（长度、语气、表格/格式与高频纠偏）
- 委派与并行习惯（子代理拆分、模型选择、主从写边界）
- 验收与审查姿态（`done` 的门槛、真物实测、审查修复）
- 代码与文档纪律（遵循原则、lint/format、常用技能串联）
- 工程与 Git 约定（worktree、临时目录、commit/push 与发布门禁）
- 元偏好与技能摩擦（高频调用或纠正的 `.agents` / 随包技能、常驻提示词失效点、个人 skill 自身缺陷含 `kaizen` 自身流程问题、顺手修技能或提议新技能）

全部切片回传后做交叉筛选：在 ≥2 个切片或 ≥2 个独立 Plan 中复现的信号视为高置信；单次偶发或前后矛盾的信号直接丢弃。

**完成标准**：全部切片回传零遗漏，保留的每条高置信信号均带 ≥2 处独立出处。

### 2. 直接向用户确认

历史日志会漏掉尚未出现的新意图。用 `ask_user_question` 发起 1–2 轮精简确认（每题 4–6 个选项，推荐项放首位，分类/提案勾选使用 `multi_select: true`）：

- 原地更新模式：展示高置信增删改提案（注明具体落点为 `AGENTS.md`、`prompts/{system,user}.md`、`kxh-flow` 或其他个人 skill 含 `kaizen`），确认采纳、调整或否决项（涉及删旧规则或改写常驻 `AGENTS.md` / `prompts/` 必问），并询问近期新增或变化的习惯。
- 从零重写模式：先宽问关注维度，再针对所选维度追问具体规则。
- 结构化轮次结束后，用一句开放式追问兜底，补收选项未覆盖的细节。

**完成标准**：每条拟落盘规则、落点与用户补充意图均获明确裁决。

### 3. 聚类与分层归位

先剔除模型默认行为已覆盖的 no-op，以及属于业务领域知识、应交由 `/dream` 沉淀的条目。

再将保留规则按**单一真相源**唯一归位，严禁跨层重复定义，并确保落点全部在可写目标内（零第三方 skill 改动）：

- **工作区 `AGENTS.md`（每轮常驻，上下文成本最高）**：只收当前工作区专属的极简路径、目录或环境硬约定（如 `.worktrees/`、`.temp/`、`.hallmark/`）；新增前先检视可删减的过期句以控篇幅。
- **`repos/dsh-toolkit/src/nano-flow/prompts/{system,user}.md`（dsh-toolkit 自注入 `AGENTS.md`，每轮常驻）**：只收跨工作区、无论是否调用个人 skill 都必须每轮生效的 Nano Flow 通用规则与每轮行为护栏（`system.md` 放领域文档与运行时规则，`user.md` 放每轮短提醒）；新增前同样优先删减冗余旧句抵消篇幅。
- **`repos/dsh-toolkit/src/nano-flow/skills/kxh-flow/`（预期主产物，按需手调）**：收跨任务的个人工作模式与流程编排（回复风格、自主权与提问、先调研后动手、子代理契约、代码与文档纪律、审查与真物实测、Git 与工程流程、对第三方或外部技能的补充用法），按职责归位到 `SKILL.md`（Non-negotiables、任务分流、授权与 Git、收尾）、`worker.md`（子代理契约）与 `playbooks/*.md`（任务剧本）。
- **其他个人 skill（含 `kxh-kaizen/` 自身）**：仅当证据或用户指示明确指向某个专职个人 skill（如 `kaizen`、`code-spec`、`compress-notes`、`learning`、`pretty-doc`、`dream`）的专属流程或避坑点时，原地落位到该个人 skill；不把通用个人偏好塞进专职 skill。

**完成标准**：产出清晰的改动归位清单，零跨层重复，零 no-op，零第三方 skill 与领域文档写入。

### 4. 起草或原地更新目标文件

动笔前用 `skill` 工具加载 `writing-for-agents`（不拿读文件代替调用），并阅读其 `SKILL-MECHANICS.md`。

- **更新常驻指令层（`AGENTS.md`、`prompts/{system,user}.md`）**：保持极简硬规则与短指针形态，严控常驻上下文负载，不塞长段流程说明。
- **更新 `repos/dsh-toolkit/src/nano-flow/skills/` 下的目标个人 skill**：
  - **Frontmatter 契约**（对齐 `repos/dsh-toolkit/src/nested-skill/parse.ts`）：kebab-case `name`，单行 YAML 标量 `description`，仅使用 kebab-case 开关键（`disable-model-invocation`，不用 `disableModelInvocation` 等旧键）；手调技能（如 `kxh-flow`、`kaizen`）保持 `disable-model-invocation: true` 并同步 `agents/openai.yaml`（`policy:\n  allow_implicit_invocation: false`），仅当用户明确要求自动触发时改为 model-invoked 并补触发分支。
  - **技能引用口径**：引用 `.agents` 层级与 `repos/dsh-toolkit/src/nano-flow/skills/` 下的技能时，只写精确注册名与触发条件，不复制其正文或复述其 `description`；对 `disable-model-invocation: true` 的技能仅提示用户手动输入 `/<skill>`，不写成由 `skill` 工具调用。

**完成标准**：全部目标文件已落盘，frontmatter 与全部技能引用均与磁盘事实一致，第三方 skill 目录零改动。

### 5. 精炼正文与体感核对

逐行应用 `writing-for-agents` 的裁剪与引导词纪律：正面表述目标行为、用紧凑概念折叠重复表述、为步骤配可检查完成标准、整句删除 no-op 与过期沉积。常驻指令与个人 skill 都应精炼可执行，不写成冗长手册。

向用户展示精简 diff 与关键增删摘要，做体感核对（读起来像本人习惯、无遗漏、无赘述），按反馈迭代直至定稿。

**完成标准**：用户确认定稿可落地。

### 6. 校验与落地

容器根仓与 `repos/dsh-toolkit` 是两个独立 Git 仓（根仓 `git status` 看不到子仓改动；如需 worktree，按 `AGENTS.md` 建在 `.worktrees/` 下），按实际改动分仓校验并提交：

1. **`repos/dsh-toolkit`（改动 `prompts/` 或个人 skill 时）**：
   - 核对 `git status` 确认未触碰任何含 `SOURCE.md` / `LICENSE` 的第三方 skill。
   - 跑通门禁与构建：`pnpm check`、`pnpm test --run`（改动 `scripts/` 时同步跑 `pnpm exec vp test src scripts`）、`pnpm build`。
   - 实物校验：用 `createAssetSkillProvider("dist/nano-flow/skills")` 验证受改个人 skill 可正常解析，且目录内所有相对链接目标均存在；若改动了 `prompts/`，核对 `dist/nano-flow/prompts/` 已同步更新。
   - 若新增或删除了个人 skill，同步更新 `repos/dsh-toolkit/README.md` 的随包 skill 清单。
   - 仅暂存获准文件并在 `repos/dsh-toolkit` 内执行本地 `git commit`；`git push`、`pnpm pack` 与宿主 profile 安装/重启均等用户显式下令（`prompts/` 与随包 skill 需打包安装并重启宿主才进运行时，发布时走 `.agents/domains/dsh/workflows/001-发布dsh-toolkit并真机验收/001-发布dsh-toolkit并真机验收.md`）。
2. **容器根仓（改动 `AGENTS.md` 时）**：
   - 核对 `git diff AGENTS.md` 无误后在工作区根仓执行本地 `git commit`（默认不 `git push`）。

**完成标准**：门禁与实物解析全绿，第三方 skill 零改动，各受改仓库本地提交干净，向用户回报 commit 哈希与改动摘要。

## 守则

- **多处复现再固化**：单次偶发或前后自相矛盾的偏好按噪音丢弃；跨 ≥2 个切片或 ≥2 个独立 Plan 复现才写入。
- **严守可写边界**：只改 `AGENTS.md`、`repos/dsh-toolkit/src/nano-flow/prompts/` 与 `repos/dsh-toolkit/src/nano-flow/skills/` 下的个人 skill（含 `kaizen` 本身）；第三方 skill、`.agents/domains/` 与 `.agents/skills/` 一律只读。
- **写可执行规则，不写空话**：只保留能改变代理行为的具体规则（如「方案对比优先用表格」），删掉「沟通清晰」这类默认 no-op 与修辞。
- **引用而非内联**：对其他技能、工作流与规范文档只留名称/路径指针与触发条件；不跨 `AGENTS.md`、`prompts/` 与个人 skill 重复定义。
- **角色泛指**：规则正文统一使用「用户 / 主会话 / 子代理」，不硬编码个人名字。
- **不强求对称**：某维度没有非默认规则时直接省略对应小节或剧本。

## 验收口径

`AGENTS.md`、`prompts/` 与个人 skill 均属于主观产出，不做跑分式基准循环：以第 6 步的结构与构建门禁 + 用户体感核对（是否贴合本人习惯、有无漏项或冗余）作为验收标准。仅当某个个人 skill 设为 model-invoked 且触发准确率出问题时，再单独调优 `description`。

## 适用边界

- 迭代领域文档（`.agents/domains/`、`GUIDE.md`、`.agents/skills/domain-*`）与归档 Plan → 使用 `/dream`，不用 `/kaizen`。
- 同步第三方随包 skill 到上游新版本 → 走 `.agents/domains/dsh/workflows/002-更新随包远程skill/002-更新随包远程skill.md`。
- 从零新建一个与历史习惯无关的单一任务型技能或窄流程 → 直接加载 `writing-for-agents`，无需挖掘日志。
