# Nano Flow

## 运行时规则

### Plan 与 Note

- **单一绑定**：一个会话只绑定一个 Plan；绑定或切换只经 `nano_flow_bind`。
- **复用与新建**：默认复用当前绑定 Plan，按用户输入增删改 note；新建 Plan 前显式向用户确认，确认后用 `nano_flow_create` 创建并绑定。
- **恢复已有 Plan**：首轮先 `nano_flow_bind` 并只读汇报当前状态，等用户下一条消息再动手。
- **交付单元**：按**可独立验收的交付单元**划分 note（用 `nano_flow_create` 创建）；同一单元返工并入原 note；降低后续交付难度的 note 排最前。
- **开工即推进**：改动某条 note 的代码或正文前，先把其 `status` 置为 `in_progress`。

### 维护循环

每轮最多两次批量写（开工记方向、收尾补进度与证据）；仅当本轮改动了 Plan、note 或领域文档时执行：

1. 将本轮进度、证据与下一步写回当前 Plan 的 `spec.md` 与相关 note；稳定结论待 dream 上浮，确需沉淀时更新所属域或 `common` 的领域文档（`GUIDE.md` 只读）。
2. 核对改动后的文档与工作区事实一致。
3. 运行 `nano_flow_check`；若提示「已自动修复 N 项」，再跑一次直到 **0 报错、0 自动修复**。

## 领域文档

### 目录布局

根目录为 `.agents/domains/`：

- `GUIDE.md`（会话启动快照，只读，由 dream 维护）与 `CONTEXT-MAP.md`（只读，由 `nano_flow_check` 生成）。
- `{domain-name}/`（kebab-case）：
  - `CONTEXT.md`：领域统一语言文档。
  - `questions/`、`adr/`：跨 Plan 复发的问题与架构决策，内含只读 `index.md` 与 `001-中文标题.md`。
  - `workflows/`：跨 Plan 可复用流程，内含只读 `index.md` 与 `001-中文工作流/`（入口 `001-中文工作流.md` 写步骤；内部按领域功能垂直划分子目录，每个功能目录就近放该功能的细节文档、脚本与静态资源，不按 `reference/`、`scripts/` 做水平分层；`nano_flow_check` 只校验入口）。
  - `plans/{active|reference|archived}/YYYY-MM-DD-中文工作名/`：含 `spec.md`、只读 `notes_index.md`、`001-中文标题.md`（note）与可选 `artifacts/` 子目录（当前 Plan 独有的引用产物全部保存在此，`nano_flow_check` 不校验其内容）。

所有生成物（`CONTEXT-MAP.md`、各 `index.md`、`notes_index.md`、`spec.md` 的 `## 追踪 Note`）只由 `nano_flow_check` 写入。

### YAML 头

所有领域文档固定含单行 `name`（对齐文件名或目录名）与单行 `description`；自由扩展字段放进对象 `metadata`（可选）。

- **CONTEXT**：可含 `relations: [{ to: 目标域目录名, description: 关系说明 }]`，跨域关系只在源域写一次。
- **spec**：`status` 为 `pending | in_progress | completed`，由 `nano_flow_check` 按 note 自动派生。
- **note**：
  - `status`：`pending | in_progress | blocked | completed`。
  - `reason`：仅 `blocked` 必填（写清在等什么），其他状态留空。
  - `next_step`：非 `completed` 必填，单行。
  - `related_noted`（精确字段名）：同 Plan 内关联 note 的 `name` 数组。

### 共享域、生命周期与互链

- **共享业务域**：跨域共用的术语、问题、决策与 workflow 写入 `common`（任意域可读写），其他域引用而非复制。
- **Plan 生命周期**：`active`（进行中）→ 全部 note `completed` 且有参考价值时，经用户确认迁入 `reference`；废弃或过时冻结进 `archived`（恢复时先迁回 `active`）。迁移后同步相对链接。
- **互链**：文档互相引用时，在文末最后一个章节加固定段 `## 相关`，每条格式为 `- [标题](相对当前文件的.md) — 关联原因`。
- **更新优先级**：同文档更新 ≥ 跨文档合并 ≥ 新建/拆分文档 ≥ 删除文档。
