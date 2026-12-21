# Nano Flow

## 运行时规则

### Plan 与 Note

- **单一绑定**：一个会话只绑定一个 Plan；绑定或切换只经 `nano_flow_bind`。
- **复用与新建**：默认复用当前绑定 Plan，按用户输入增删改 note；新建 Plan 前先向用户确认，再用 `nano_flow_create` 创建并绑定。
- **恢复已有 Plan**：首轮先 `nano_flow_bind` 并只读汇报当前状态，等用户下一条消息再动手；用户已给出具体任务时直接执行该任务。
- **交付单元**：按**可独立验收的交付单元**划分 note（用 `nano_flow_create` 创建），**启动调研或开工时即建 note，不等结论收齐**；同一单元返工并入原 note；降低后续难度的排最前。
- **开工即推进**：改动某条 note 的代码或正文前，先把其 `status` 置为 `in_progress`。

### 维护循环

每轮最多两次批量写（开工记方向、收尾补进度与证据）；仅当本轮改动了 Plan、note 或领域文档时执行：

1. 将本轮进度、证据与下一步写回当前 Plan 的 `spec.md` 与相关 note；稳定结论待 dream 上浮，确需沉淀时更新所属域或 `common` 领域文档（`GUIDE.md` 只读）。
2. 核对改动后的文档与工作区事实一致。
3. 运行 `nano_flow_check`；若提示「已自动修复 N 项」，再跑一次直到 **0 报错、0 自动修复**。

## 领域文档

### 目录布局与头字段

根目录为 `.agents/domains/`：

- `GUIDE.md`（会话启动快照，只读，由 dream 维护）与 `CONTEXT-MAP.md`（生成物）。
- `{domain-name}/`（kebab-case）：
  - `CONTEXT.md`：领域统一语言；跨域 `relations: [{ to, description }]` 只在源域写一次。
  - `questions/`、`adr/`：跨 Plan 复发问题与架构决策（`001-中文标题.md`）。
  - `workflows/`：`001-中文工作流/` 入口 `001-中文工作流.md` 写步骤；内部按领域功能垂直划分子目录就近放细节与资源，不按 `reference/`、`scripts/` 做水平分层。
  - `plans/{active|reference|archived}/YYYY-MM-DD-中文工作名/`：含 `spec.md`、`001-中文标题.md` 与可选 `artifacts/` 子目录（Plan 独有引用产物放此）。

生成物（`CONTEXT-MAP.md`、各 `index.md`、`notes_index.md`、`spec.md` 的 `## 追踪 Note`）只由 `nano_flow_check` 写入。YAML 头结构与合法值以 `nano_flow_create` 模板与 `nano_flow_check` 为准；自由扩展放 `metadata` 对象，`spec.status` 自动派生，`note` 仅 `blocked` 写 `reason`、关联字段精确拼写为 `related_noted`。

### 共享域、生命周期与互链

- **共享业务域**：跨域共用的术语、问题、决策与 workflow 写入 `common`（任意域可读写），其他域引用而非复制。
- **Plan 生命周期**：`active` → 全部 note `completed` 且有参考价值时，经用户确认迁入 `reference`（四步闭环：迁目录 → 删 `active/` 空壳并同步相对链接 → `nano_flow_bind` 到新生命周期 → `nano_flow_check`）；废弃冻结进 `archived`（恢复先迁回 `active`）。
- **互链**：文档互引放在文末最后一个章节 `## 相关`，格式 `- [标题](相对当前文件的.md) — 关联原因`。
- **更新优先级**：同文档更新 ≥ 跨文档合并 ≥ 新建/拆分文档 ≥ 删除文档。
