---
name: kaizen
description: 从各 Plan 的 log.jsonl 与工作区技能盘点中提炼个人工作习惯，以结构化强制优先、去散文裁剪与按需盲测消融的原则，通过 writing-for-agents 迭代工作区 AGENTS.md、repos/dsh-toolkit/src/nano-flow/prompts 与 kxh-* 个人 skill（默认主产物为 kxh-flow，含 kxh-kaizen 自身，不改第三方 skill）。
disable-model-invocation: true
---

# Kaizen

把用户的个人工作习惯、常驻硬约束与个人技能摩擦提炼并持续迭代到常驻指令层（工作区 `AGENTS.md` 与 `repos/dsh-toolkit/src/nano-flow/prompts/`）及 `repos/dsh-toolkit/src/nano-flow/skills/kxh-*` 个人 skill（预期主产物为 `kxh-flow`，也包含 `kxh-kaizen` 本身）。

核心原则：**先结构化强制，再删除死散文，仅保留经得起消融检验的不可机械化判断**。本技能串联 Plan 轨迹挖掘、结构化替换与 `writing-for-agents`（起草与裁剪），不替代后者。

## 与 `dream` 的分工及写边界

| 技能     | 职责                 | 可写目标                                                                                                                                                                                                                        | 只读边界                                                                   |
| -------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `kaizen` | 迭代工作方式与硬约束 | 工作区 `AGENTS.md`；`repos/dsh-toolkit/src/nano-flow/prompts/{system,user,orchestration}.md`（system/user 自注入 `AGENTS.md`）；`repos/dsh-toolkit/src/nano-flow/skills/kxh-*` 个人 skill（含 `kxh-flow` 与 `kxh-kaizen` 本身） | 非 `kxh-*` 第三方 skill、`.agents/domains/`、`GUIDE.md`、`.agents/skills/` |
| `dream`  | 迭代领域知识文档     | `.agents/domains/`（CONTEXT/questions/adr/workflows）、`GUIDE.md`、`.agents/skills/domain-*`                                                                                                                                    | 个人 skill、`AGENTS.md`、`prompts/`、Plan 正文与轨迹                       |

- **个人 skill 与第三方 skill 判据**：在 `repos/dsh-toolkit/src/nano-flow/skills/` 中，目录名以 **`kxh-` 前缀开头**（`kxh-*`）的即为个人 skill（可由 `kaizen` 迭代）；其余非 `kxh-` 前缀目录均为第三方只读 skill（上游同步走 `.agents/domains/dsh/workflows/002-更新随包远程skill/002-更新随包远程skill.md`）。若对第三方 skill 有高频补充用法，将包装规则写入 `kxh-flow`，原地保留第三方目录不动。

## 流程

### 0. 盘点目标范围、字节基线与技能清单

1. 核查可写目标现状并保护并发人工手改：
   - 在 `repos/dsh-toolkit` 跑 `git status` / `git diff`；读取 `src/nano-flow/prompts/{system,user,orchestration}.md`，扫描 `src/nano-flow/skills/` 按 `kxh-*` 目录前缀识别全部个人 skill（默认主目标 `kxh-flow/`，允许命中证据或用户点名的其他 `kxh-*` 个人 skill 及 `kxh-kaizen/` 自身）。
   - 在工作区根仓跑 `git status` / `git diff`，读取根 `AGENTS.md`。
   - 多文件审校或精简时，记录每个目标文件的当前字节数与总字节数作为前后对比基线（单文件极短微调可省略）。
2. 盘点当前工作区全部可用技能的精确注册名与调用策略（`model-invoked` vs `disable-model-invocation: true`），供后续编排引用：
   - `.agents` 层级：项目 `<gitRoot>/.agents/skills/`（含 `nested-skill` 发现的嵌套 `.agents/**/SKILL.md`）与用户 `$DSH_AGENTS_HOME`（缺省 `~/.agents/skills/` 及嵌套 `.agents`）。
   - 随包技能：`repos/dsh-toolkit/src/nano-flow/skills/`（个人与第三方一并纳入引用清单）。
3. 将现有 `AGENTS.md`、`prompts/{system,user,orchestration}.md` 与目标个人 skill 正文合并为「已生效规则」基线，防跨层重复。
4. 若目标个人 skill（默认 `kxh-flow`）已存在且用户尚未明示模式，直接用紧凑编号列表 + 推荐项（便于 `1 A / 2 B` 直答）：
   - 原地更新并精简常驻指令与受命中个人 skill（推荐，默认项）
   - 仅做去散文审校（按第 3 步先结构化强制再删死散文，不挖新日志）
   - 从零重写 `kxh-flow`（极少用，先问清原因）

选择**原地更新**时，后续步骤按增量口径收窄：

- 第 1 步仅挖掘对应目标上次改动之后的新增轮次（分别取 `git log -1 --format=%cI -- AGENTS.md`、`git -C repos/dsh-toolkit log -1 --format=%cI -- src/nano-flow/prompts` 与 `git -C repos/dsh-toolkit log -1 --format=%cI -- src/nano-flow/skills/<dir>`），除非用户要求全量扫描。
- 第 2 步聚焦「近期变化、摩擦点与拟删除/结构化替换的规则」，不从零盘问。
- 第 4 步原地修订：保留未被推翻的段落，删除过期或已由机制强制的散文，仅为真正独立的新规则新增条目或剧本。

**完成标准**：模式、个人/第三方技能划分、全量技能引用清单、已生效规则基线、字节基线（多文件时）与增量时间窗全部核实。

### 1. 挖掘各 Plan 的 `log.jsonl` 历史

仅扫描当前工作区 `.agents/domains/*/plans/{active,reference,archived}/*/log.jsonl`（仅当用户显式给出额外 `.agents/domains` 路径时才纳入；纯去散文审校模式可跳过本步）。

先读 [历史轨迹挖掘规范](reference/mining.md)，统计各 `log.jsonl` 的人类 `turn` 量与时间范围，切成 2–3 个互不重叠切片，并发起等量只读 `subagent` 并行挖掘（发起后直接结束本回合等系统回传结果，不用 `wait_agent`；需指定模型或推理档位时先查 `list_subagent_models`，否则继承默认）。

每个切片子代理用 `bash` + `python3` 流式解析纯 v2 `log.jsonl`（避开 `read` 的 50 KB 上限），聚焦 6 类默认信号并附出处：

- 回复偏好（长度、语气、表格/格式与高频纠偏）
- 委派与并行习惯（子代理拆分、模型选择、主从写边界）
- 验收与审查姿态（`done` 的门槛、真物实测、审查修复）
- 代码与文档纪律（遵循原则、lint/format、常用技能串联）
- 工程与 Git 约定（worktree、临时目录、commit/push 与发布门禁）
- 元偏好与技能摩擦（高频调用或纠正的 `.agents` / 随包技能、常驻提示词失效点、个人 skill 自身缺陷含 `kxh-kaizen` 流程问题、顺手修技能或提议新技能）

全部切片回传后做交叉筛选：在 ≥2 个切片或 ≥2 个独立 Plan 中复现的信号视为高置信；单次偶发或前后矛盾的信号直接丢弃。

**完成标准**：全部切片回传零遗漏，保留的每条高置信信号均带 ≥2 处独立出处。

### 2. 直接向用户确认

历史日志会漏掉尚未出现的新意图。用正文紧凑编号列表（每题 4–6 个选项，推荐项放首位）发起 1–2 轮精简确认：

- 原地更新 / 审校模式：展示提案对照（标明动作：结构化替换 / 删除死散文 / 修订或新增规则，以及目标落点），确认采纳、调整或否决项（涉及删旧规则、新增校验代码或改写常驻 `AGENTS.md` / `prompts/` 必问），并询问近期新增或变化的习惯。
- 从零重写模式：先宽问关注维度，再针对所选维度追问具体规则。
- 结构化轮次结束后，用一句开放式追问兜底，补收选项未覆盖的细节。

**完成标准**：每条拟落盘的机制替换、删减与保留规则均获明确裁决。

### 3. 逐条分类、结构化强制与分层归位

先剔除模型默认行为已覆盖的 no-op，以及属于业务领域知识、应交由 `/dream` 沉淀的条目。再对**每一条存量规则与新候选**（不以整文件粗判）做三分处理：

1. **复述代码 / 门禁类（直接删除）**：凡是复述源码、类型定义、`package.json` 脚本，或现有 lint / 编译器 / `nano_flow_check` 已经强制执行的声明，整条删除。
2. **可机械强制类（先立检查，再删散文）**：能靠类型、typed API、带替代指引的 lint 规则、单测或 `nano_flow_check` 拦截的规则，优先转为真实可执行检查；**在真实违规样本上验证检查会红后，彻底删除被替代的散文**（严禁在检查旁边再留一份重复散文）。
   - **安全护栏**：未实际检查并验证真实拦截代码前，绝不凭猜测删除运维、运行态或安全策略护栏；在对应强制代码落盘通过前保留该护栏散文。
3. **不可机械化判断类（常驻最小化、按需下沉）**：仅对机械检查抓不到的判断准则保留散文，按单一真相源唯一归位，严禁跨层重复与触碰第三方 skill：
   - **工作区 `AGENTS.md`（每轮常驻，成本最高）**：收缩到当前工作区专属的极简路径、目录或环境硬约定（如 `.worktrees/`、`.temp/`、`.hallmark/`）。
   - **`repos/dsh-toolkit/src/nano-flow/prompts/{system,user}.md`（dsh-toolkit 自注入 `AGENTS.md`，每轮常驻）**：收缩到跨工作区、无论是否调用个人 skill 都每轮必须生效的通用运行规则与短提醒；新增前先找可删减的过期句抵消篇幅。
   - **`repos/dsh-toolkit/src/nano-flow/prompts/orchestration.md`（“调度模式”开关控制，按需注入）**：主会话调度、委派与回传规则的单一事实源；开启“调度模式”时加入 user prompt 组装，关闭时不注入，其他层只引用不复制。
   - **`repos/dsh-toolkit/src/nano-flow/skills/kxh-flow/`（预期主产物，按需手调）**：承接跨任务的个人工作模式、流程编排与第三方/外部技能补充用法，归位到 `SKILL.md`、`worker.md` 与 `playbooks/*.md`。
   - **其他个人 skill（含 `kxh-kaizen/` 自身）**：仅当证据或用户指示明确指向该专职个人 skill 的专属流程或避坑点时原地落位，不把通用个人偏好塞进专职 skill。

**完成标准**：每条规则完成三分定性；全部可机械化项已规划真实检查与红绿验证；零跨层重复，零第三方 skill 与领域文档写入。

### 4. 执行结构化替换并更新目标文件

1. 先落盘第 3 步获准的机械化检查（类型 / lint / 测试 / `nano_flow_check`），验证其在真实违规样本上触发失败且在合规代码上通过，再删除被替代的散文。
2. 动笔修改任何 `AGENTS.md`、`prompts/` 或个人 skill 前，用 `skill` 工具加载 `writing-for-agents`（不拿读文件代替调用），并阅读其 `SKILL-MECHANICS.md`：
   - **常驻指令层（`AGENTS.md`、`prompts/{system,user}.md`）**：保持极简硬规则与短指针形态，严控常驻上下文负载。
   - **目标个人 skill（`repos/dsh-toolkit/src/nano-flow/skills/kxh-*`）**：
     - **Frontmatter 契约**（对齐 `repos/dsh-toolkit/src/nested-skill/parse.ts`）：kebab-case `name`，单行 YAML 标量 `description`，仅用 kebab-case 开关键（`disable-model-invocation`，不用 `disableModelInvocation` 等旧键）；手调技能（如 `kxh-flow`、`kaizen`）保持 `disable-model-invocation: true` 并同步 `agents/openai.yaml`（`policy:\n  allow_implicit_invocation: false`），仅当用户明确要求自动触发时改为 model-invoked 并补触发分支。
     - **技能引用口径**：引用 `.agents` 层级与 `repos/dsh-toolkit/src/nano-flow/skills/` 下的技能时，只写精确注册名与触发条件，不复制正文或复述 `description`；对 `disable-model-invocation: true` 的技能仅提示用户手动输入 `/<skill>`，不写成由 `skill` 工具调用。

**完成标准**：获准的机械化检查已验红转绿、被替代散文已删净、全部目标文档与技能引用均与磁盘事实一致，第三方 skill 零改动。

### 5. 精炼正文、按需盲测消融与体感核对

1. 逐行应用 `writing-for-agents` 的裁剪与引导词纪律：正面表述目标行为、用紧凑概念折叠重复表述、为步骤配可检查完成标准、整句删除 no-op 与过期沉积。
2. **早停判据**：若第 3–4 步后残存散文已归零，或仅剩极短且显而易见的不可机械化护栏，直接进入体感核对，不强加消融仪式或多余字节报表。
3. **按需盲测消融**：当常驻 `AGENTS.md` / `prompts/` 仍较重、个人 skill 篇幅膨胀，或对某组残存散文是否真正带来收益存在争议时，按 [盲测消融规范](reference/ablation.md) 执行预登记裁剪规则的 A/B/C 隔离盲测：
   - 未达预登记门槛的文档或规则直接删除，不事后找理由强留。
   - 多轮复现中反复出现的失败模式，转成测试、类型或 lint，不靠追加散文补丁。
4. 向用户展示精简 diff、关键增删/结构化替换摘要（多文件审校时附每文件与总字节数前后对比），做体感核对并迭代至定稿。

**完成标准**：用户确认定稿可落地，且无未过消融门槛仍强留的冗余散文。

### 6. 校验与落地

容器根仓与 `repos/dsh-toolkit` 是两个独立 Git 仓（根仓 `git status` 看不到子仓改动；如需 worktree，按 `AGENTS.md` 建在 `.worktrees/` 下），按实际改动分仓校验并提交：

1. **`repos/dsh-toolkit`（改动 `prompts/`、个人 skill 或校验代码时）**：
   - 核对 `git status` 确认未触碰任何非 `kxh-*` 的第三方 skill 目录。
   - 跑通门禁与构建：`pnpm check`、`pnpm exec vp test run src scripts`、`pnpm build`。
   - 实物校验：用 `createAssetSkillProvider("dist/nano-flow/skills")` 验证受改个人 skill 可正常解析，目录内所有相对链接目标均存在；改动 `prompts/` 时核对 `dist/nano-flow/prompts/` 已同步更新。
   - 若新增或删除了个人 skill，同步更新 `repos/dsh-toolkit/README.md` 的随包 skill 清单。
   - 仅暂存获准文件并在 `repos/dsh-toolkit` 内执行本地 `git commit`；`git push`、`pnpm pack` 与宿主 profile 安装/重启均等用户显式下令（发布时走 `.agents/domains/dsh/workflows/001-发布dsh-toolkit并真机验收/001-发布dsh-toolkit并真机验收.md`）。
2. **容器根仓（改动 `AGENTS.md` 或相关规则代码时）**：
   - 核对 `git diff` 无误后在工作区根仓执行本地 `git commit`（默认不 `git push`）。

**完成标准**：门禁与实物解析全绿，第三方 skill 零改动，各受改仓库本地提交干净，向用户回报 commit 哈希与改动摘要。

## 守则

- **机制优先于散文**：能写进类型、lint、单测或 `nano_flow_check` 的规则不留在散文里；检查验红后立刻删掉对应散文，绝不双轨并存。
- **不凭猜测删护栏**：未检查并验证真实强制代码前，保留运维、运行态与安全护栏。
- **多处复现再固化**：单次偶发或前后自相矛盾的偏好按噪音丢弃；跨 ≥2 个切片或 ≥2 个独立 Plan 复现才写入。
- **严守可写边界**：只改 `AGENTS.md`、`repos/dsh-toolkit/src/nano-flow/prompts/`、`repos/dsh-toolkit/src/nano-flow/skills/kxh-*` 个人 skill（含 `kxh-kaizen` 本身）及获准的新增强制检查；非 `kxh-*` 第三方 skill、`.agents/domains/` 与 `.agents/skills/` 一律只读。
- **引用而非内联**：对其他技能、工作流与规范文档只留名称/路径指针与触发条件；不跨 `AGENTS.md`、`prompts/` 与个人 skill 重复定义。
- **角色泛指与去对称**：正文统一使用「用户 / 主会话 / 子代理」，不硬编码个人名字；某维度无非默认规则时直接省略。

## 验收口径

- 常规更新与单文件精简：以第 6 步的结构/门禁验收 + 字节精简结果 + 用户体感核对为准。
- 高成本常驻指令或争议散文：以 [盲测消融规范](reference/ablation.md) 的预登记裁剪规则得分与探针通过率为准；未过线即删。
- 仅当某个个人 skill 设为 model-invoked 且触发准确率出问题时，再单独调优 `description`。

## 适用边界

- 迭代领域文档（`.agents/domains/`、`GUIDE.md`、`.agents/skills/domain-*`）与归档 Plan → 使用 `/dream`，不用 `/kaizen`。
- 同步第三方随包 skill 到上游新版本 → 走 `.agents/domains/dsh/workflows/002-更新随包远程skill/002-更新随包远程skill.md`。
- 从零新建一个与历史习惯无关的单一任务型技能或窄流程 → 直接加载 `writing-for-agents`，无需挖掘日志。
