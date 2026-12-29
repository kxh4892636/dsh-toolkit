# dsh-toolkit

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件:**一组可独立开关的工具**.
侧边栏的 `toolkit` 面板逐项列出工具与开关,开关状态由宿主持久化,刷新与重启后保持.**所有工具默认关闭**,需要先在面板里打开.

当前工具:

| 工具 id         | 名称                      | 默认 | 作用                                                                                            |
| --------------- | ------------------------- | ---- | ----------------------------------------------------------------------------------------------- |
| `nested-skill`  | 嵌套 skill 发现           | 关   | 在 `.agents` 树内任意深度发现 `SKILL.md`(内建一层形态之外)                                      |
| `office-skills` | 移除 dsh 自带 office 技能 | 关   | 屏蔽宿主内置的 office 技能(provider `dsh-office`)                                               |
| `nano-flow`     | Nano Flow 预设            | 关   | 在预设选择器注册「Nano Flow」预设(固定提示词、工具、随包 skill、Note 面板、Plan 日志与原生压缩) |

打开 `nano-flow` 开关后预设选择器里才会出现"Nano Flow",只有选中它的会话才挂载 Nano Flow 的提示词,工具与 skill.

「Nano Flow 设置」保存只更新当前面板的字段，单项和整组恢复默认只改草稿，取消会丢弃未保存的修改。已有配置继续生效；Nano Flow 压缩阈值保存后会重新注册预设，新会话生效，已有会话保持旧值。

## 安装

桌面版自带 CLI 管理 `desktop` profile;`PATH` 上的 `dsh` 属于另一套安装,不认该 profile.

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  plugin --profile desktop add <absolute path to the packed .tgz>
```

profile 的 `dsh.profile.bundles` 会多出本包及其 `cordis.patch.yml` 挂载.宿主启动时组合 bundle,
因此**重启宿主**(或新建会话)后生效.

## 样式方案

与宿主同一套做法:插件通过 `meta().stylesheets` 提供 `toolkit.css`,**只写 `--dsw-*` token,不出现字面色值**;能复用原生组件的地方直接复用,不重画控件.

| 位置             | 复用的原生样式 / 组件                                                                                                                                                             |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 面板容器与行卡片 | 复刻设置页 `section / rows / rowCard / rowHead / rowName / rowTag / rowActions` 的度量:`--dsw-alias-settings-card-fill/-stroke`,`--dsw-radius-xl`,`0.5px` 描边,`12px 14px` 内边距 |
| 工具开关         | 宿主 `@deepseek-ai/dsh-client-ui-primitives` 的 `Switch`(滑块自带 `--dsw-alias-switch-thumb`)                                                                                     |
| 图标             | `currentColor` 描边 SVG,尺寸由 class 决定(与宿主 `.triggerIcon svg` 同规则)                                                                                                       |

## 工具一:嵌套 skill 发现

把任意深度的 `SKILL.md` 注册成宿主 skill provider,典型布局:

```text
.agents/
└── skills/
    └── nano-flow/
        └── references/
            └── skills/
                └── code-spec/
                    └── SKILL.md          ← 内建 provider 看不到,本工具能看到
```

注册名取 skill frontmatter 的 `name` 原样;rank 是同来源一层形态的 rank 加一
(项目 `.agents` 201 / custom 301 / 用户 `.agents` 501),因此同来源同名冲突时显式声明的
一层形态获胜,跨来源仍按宿主来源序.某个扫描根的 watcher 起不来时,本次目录以
`complete: false` 返回,注册表保留上一份结果而不是缓存它.关闭该工具会卸载 provider,
嵌套 skill 立刻从目录里消失.

## 工具二:移除 dsh 自带 office 技能

DSH 的 `@deepseek-ai/dsh-skill-office` 以 `dsh-office` 提供内置 `office`。开启后过滤 `ctx.skills` 的 `list`、`snapshot` 和 `get` 中该 provider 的条目，关闭即恢复。其他 provider 的同名技能和 `document_*` 工具不受影响。

## 预设:Nano Flow

`nano-flow` 是 toolkit 面板里的一个开关(默认关):打开时根插件调用
`ctx.agentPresets.register()` 把预设注册进 roster,关闭时注销.预设行挂载的也是本包的
唯一入口 `dist/index.mjs`,靠 `config.nanoFlowOnly: true` 只走预设内的那一半.预设的 standing mount 在独立
作用域里注册,所以**开关就是预设是否出现**:打开后预设选择器里才有"Nano Flow",选中它的
会话才有提示词,工具与 skill.预设通过 `@deepseek-ai/dsh-tool-registry-ptc` 设置根工具。模型通过 `run_code` 内的 `tools` SDK 调用四个 Nano Flow 工具。宿主需要提供 PTC 运行时。关闭开关会同时卸载 Plan 日志监听。预设保留宿主原生压缩组：`dsh-compaction-basic` 接收 `{ thresholdRatio }`（由 Nano Flow 设置中的 `subagentThresholdRatio` 提供，默认 0.4，持久化到 `$DSH_HOME/toolkit/nano-flow.json`），同组挂载 `dsh-command-compact`（提供 `/compact`）与 `dsh-compaction-tool-result-pruner`（`thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024`，上下文溢出恢复时裁剪超长工具结果）。

Nano Flow 从会话本地工作目录向上查找 `.agents/nano-flow.json` 标记。找不到标记时，使用最近的已有 Plan 或领域布局，均没有时使用起始目录。新工作区可在根目录放内容为 `{}` 的标记，让子目录中的会话共用同一批 Plan。指定远程主机后，跳过本地 DREAM 块和笔记读取，并拒绝四个工具调用。管理员显式指定 `workspace` 时使用该本地路径。

打开 `nano-flow` 后，点击开关旁的「Nano Flow 设置」箭头，可调整 9 项文档限制与子代理压缩阈值（默认 0.4，范围 (0, 1]）。保存后会注销并用新阈值重新注册 `nano-flow` 预设；新会话生效，已有会话及其子代理保持旧阈值，不需要重启 DSH。

挂载后会话里多出六样东西:

| 类别       | 内容                                                                                                                                                                                                                                                  |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 固定提示词 | `prompts/system.md`，附加工作区根 `AGENTS.md` 中唯一完整的 DREAM 块正文，作为系统提示词段 `order: 1` 注入                                                                                                                                             |
| 每轮提示词 | `prompts/user.md`, 按 `agents.turnBoundaryOf(session).lastTurn` 在每轮装配运行时上下文; 不冒充用户消息, UI 以 context 卡片显示                                                                                                                        |
| 工具       | `nano_flow_create`(domain / plan / note 的目录与模板)、`nano_flow_bind`(绑定/切换 Plan)、`nano_flow_check`(校验 + 自动修复 + 生成全部索引) 与 `nano_flow_dream`(按游标扫描新 turn 与推进游标)                                                         |
| skill      | `skills/` 动态发现: `writing-for-agents`,`compress-notes`,`dream`,`kaizen`,`hallmark`,`code-spec`,`kxh-flow`,`learning`,`ponytail`,`ponytail-audit`,`ponytail-review`,`show-me`,`pretty-doc`,`diagram-design`,`sharpen`,`reframe`,`in-your-own-words` |
| Note 面板  | 输入框上方 dock: 已绑定 Plan 时常驻, **默认展开**、点标题收起, 列未完成 note(中文状态名 + 名称, hover 显示描述/原因/下一步), 列表为空显示「全部完成」; 客户端 5s 轮询宿主路由                                                                         |
| Plan 日志  | 已绑定会话每轮把 `<plan>/log.jsonl` 追加纯 v2 轨迹(`session`/`turn`/`event`, 输入输出与工具参数结果全量无截断, 子代理会话共写同文件并标 `parent`), 绑定表在 `$DSH_HOME/toolkit/nano-flow-plan-bindings.json`                                          |

输入框工具栏的“调度模式”开关按会话隔离（新会话默认开）控制 `prompts/orchestration.md`：仅当前会话开启时作为独立运行时上下文加入 user prompt 组装，关闭时不注入；选中状态按会话存于 `$DSH_HOME/toolkit/nano-flow-scheduling.json`（缺省视为开启，显式关闭写 `false`，已有条目优先），不影响其他会话或全局设置。

`pretty-doc` 可手动调用，也可由模型按需调用，把素材写成飞书文档。画板走 diagram-design 的 SVG，嵌入前用 `scripts/larkify_svg.py` 内联样式（飞书画板不认 CSS，ADR 017）。

**目录布局**

```text
AGENTS.md                         # 人工规则和独立 DREAM 块
.agents/
├── nano-flow.json                # 可选工作区标记
├── skills/domain-<slug>/
│   ├── SKILL.md                  # 领域入口与指引
│   ├── CONTEXT.md                # 职责、术语、relations
│   ├── questions/                # index.md 与 001-中文问题.md
│   ├── adr/                      # index.md 与 001-中文决策.md
│   └── workflows/
│       ├── index.md
│       └── 001-中文工作流/
│           ├── 001-中文工作流.md # 入口文档
│           └── <领域功能>/       # 可选，按领域功能组织细节、脚本与资源
└── plans/{active,reference,backup}/
    └── YYYY-MM-DD-中文工作名/
        ├── spec.md               # YAML 头的 id 是持久 UUID
        ├── notes_index.md        # 生成
        ├── 001-中文标题.md
        ├── log.jsonl             # 本机私有轨迹，加入 Git 忽略规则
        └── artifacts/            # 可选，Plan 独有的引用产物
```

索引由 `nano_flow_check` 按检查范围重新生成。`active` 的 note 全部完成且值得保留时，经用户确认可迁入 `reference`。废弃 Plan 冻结在 `backup`，恢复先迁回 `active`。迁移要保留 UUID、同步相对链接并重新检查。

轨迹完整记录输入、输出和工具参数，请在工作区 `.gitignore` 中加入 `.agents/plans/*/*/log.jsonl`，避免私有内容随 Plan 提交。

**YAML 头**

所有领域文档以 YAML 头开始，固定包含 `name` 与 `description`；自由扩展放进 `metadata`：

```yaml
---
name: 001-取消订单
description: 客户可以取消未发货订单。
status: pending
related_noted: []
next_step: 读取 spec 并确认接口契约
metadata:
  owner: 订单组
---
```

- `name` 是索引的唯一键；`adr` / `question` / `note` / `workflow` 的 name 必须带三位数字前缀，
  并与文件名或目录名一致；`related_noted` 引用同一个 Plan 里的 note name。
- CONTEXT 额外有 `relations: [{ to: 目标域 slug, description: 关系说明 }]`，跨域关系只在源域定义一次。
- ADR 可选 `status`：`proposed | accepted | deprecated | superseded`。
- spec 固定 `status`：`pending | in_progress | completed`，由全部 note 派生。
- note 固定 `status`：`pending | in_progress | blocked | completed`；`blocked` 时 `reason` 必填，
  其他状态不写；`next_step` 是单行下一步。`related_noted` 只表达关联，不构成 DAG。
  **只有用户验收通过后才写 `completed`**；交付完成但未验收时置 `blocked` 并在 `reason` 写“等待用户验收”。
  `blocked` 表示这条 note 无法正常继续：等待用户验收或确认、被其他 note 阻塞、外部前置未就绪等。
- spec 正文自由组织，只在最后保留 `## 追踪 Note`；check 用未完成 note 自动生成该表。
  `notes_index.md` 收录全部 note（name / description / related_noted）。

**工具**

四个工具由预设提供，直接在 `run_code` 中调用。下面的示例从空工作区开始，在各步之间查看返回值。

```ts
inspect(
  await tools.nano_flow_create({
    kind: "domain",
    domain: "shop",
    name: "电商",
    description: "商品和订单",
  }),
);
const name = "2026-12-01-支付改造";
inspect(await tools.nano_flow_create({ kind: "plan", name, description: "核验支付流程" }));
inspect(await tools.nano_flow_bind({ plan: name }));
inspect(
  await tools.nano_flow_create({
    kind: "note",
    plan: name,
    title: "支付回调",
    description: "验证回调状态",
  }),
);
inspect(await tools.nano_flow_check({}));
```

- `nano_flow_create` 仅在创建领域时传 `domain`，只补缺失文件。Plan 默认建在 `active` 下，返回 UUID。新建 note 时传 `title` 自动编号，或用 `name` 指定完整编号和标题。
- `nano_flow_bind` 是唯一绑定入口。`plan` 传 UUID 或唯一目录名，可用 `lifecycle` 限定范围。重名用 UUID。改名或迁移时保留 `spec.md` 的 `id`。切换绑定后，看板和后续日志随之切换。未绑定时不显示看板，也不写日志。

  **旧版会话重新绑定**　升级时会保留只有路径的旧绑定记录。绑定缺少有效的 Plan UUID 或工作区绝对路径时，Note 面板暂不显示，私有日志暂停写入，以免其他 Plan 复用旧路径后读错笔记或写错日志。请从目标 Plan 的 `spec.md` 复制 `id`，在原会话调用 `nano_flow_bind({ plan: "<UUID>" })`。核对回执中的 UUID。绑定成功后，面板恢复显示，后续轨迹写入该 Plan 的 `log.jsonl`。

- `nano_flow_check` 空参全量检查。可传 `domain`（slug）或 `plan` 单独检查，也可同时指定，分别检查各自范围。全量检查包括工作区 `AGENTS.md` 中 `<!-- DREAM START -->` 到 `<!-- DREAM END -->` 之间的篇幅。检查还覆盖领域入口、UUID、文档头字段、`## 相关` 互链与 active Plan 的 note 数量。它会自动修复确定性问题并生成分区和 Plan 索引，不改绑定。
- `nano_flow_dream` 的 `action: "scan"` 按工作区盘点 `active` 与 `reference` Plan 和领域知识，列出游标之后的新 turn。只有完成维护、校验和提交后，才用 `action: "mark"` 和 `marks: [{ planPath: "<扫描返回的 UUID>", sessionId: "<会话 ID>", turn: 7 }]` 记录实际处理到的轮次。
- 确定性自动修复（结果进「已自动修复 N 项」，只报不改的仍进 errors）：spec 状态按 note 派生、
  name 与文件名不一致时对齐并联动 `related_noted`、非 blocked 的 note 去掉 `reason`、
  多行头字段折成单行、域下缺 `questions/` 时建目录。

**上限与压缩**

- 可视化设置面板维护 10 项：9 项文档上限与 `subagentThresholdRatio` 压缩阈值，数值持久化到 `$DSH_HOME/toolkit/nano-flow.json`：
  spec / note / CONTEXT / question / ADR / workflow / DREAM 块体积（`guideMaxBytes` 默认 21 KiB）、description 字数、
  单个 active Plan 的 note 数。体积字段在面板里以 **KB** 输入
  （1 KB = 1024 字节，存储仍是字节）。ADR 数量与追踪 Note 行数不限制。上限只由面板与
  `nano_flow_check` 生效，不再向提示词注入「篇幅限制」块。
- `subagentThresholdRatio` 默认 0.4，合法范围为 (0, 1]，写入 `$DSH_HOME/toolkit/nano-flow.json`；`nano-flow` 预设把它作为 `thresholdRatio` 传给 `@deepseek-ai/dsh-compaction-basic`，其余压缩配置仍沿用官方默认（含 `auto: true`），同组挂载 `@deepseek-ai/dsh-command-compact`（提供 `/compact`）与 `@deepseek-ai/dsh-compaction-tool-result-pruner`（阈值 8192/4096/1024），隔离组同时声明 `compaction: true` 与 `toolResultPruner: true`。保存阈值会重新注册预设：新会话使用新值，已被现有会话持有的旧 preset generation 保持旧值。
- 用户或已有定时任务可授权运行 `dream` 随包技能。默认游标保存在 `$DSH_HOME/toolkit/nano-flow-dream.json`，v3 按 Plan UUID 和会话记录 `lastTurn`。只读取 v2 轨迹，游标只进不退。
  领域文档与入口在 `.agents/skills/domain-*` 就地维护。工作区通用经验只改 DREAM 块，保留块外人工规则。页面间互链写在文末 `## 相关` 段（`- [链接](相对.md) — 原因`）。
- 主会话与子代理都使用上述 `dsh-compaction-basic` 原生自动压缩（阈值由 Nano Flow 设置提供，默认 0.4；不单独设置 `retainRatio`，其余沿用官方默认）；同组 `dsh-compaction-tool-result-pruner` 在上下文溢出恢复时把超长工具结果替换为 head/middle/tail，完整原文仍保留在会话日志并记录 `compaction/prune` 事件；插件不监听压力，也不手写 `agent/pre-step` 的 `compactIfNeeded`，没有轮转检查点/恢复流程；压缩沿用同一会话，日志保留 `compaction/start|summary|end` 与 `compact-checkpoint` 替换消息。
- Plan `log.jsonl` 仍记录 compaction 事件：`plan-log` 订阅会话事件，把 `compaction/end`、`compaction/summary`
  落成 `kind: "compaction"` 的 `v: 2` event，按 `compactionId` 幂等。
- `src/nano-flow/documents/` 是唯一校验与索引生成实现，`nano_flow_check` 在进程内直接调用
  `checkWorkspace` 并读取当前设置（`runtime.limits()`），不再拉起子进程脚本。

**已删除的旧能力**

`nano_flow_read` / `nano_flow_write`、`notes.json` 与 notes DAG、`notes-guard` 的 fs/tools
收口、ready 面板与 `/api/toolkit/nano-flow-ready`、`story.md`、旧 `QUESTIONS.md` / `INDEX.md`、
`assets.lock.json`。文档改用普通文件工具读写；`nano_flow_check` 负责机器校验与索引。

`model-timeout` 工具已移除。曾启用它的用户若在异常退出后仍受旧的无数据超时影响，请检查并移除根级与 provider 级的 `streamIdleTimeoutMs` 覆盖；插件不会自动清理。

**验证**

1. 重新构建并安装插件，重启宿主；新建会话时预设选择器出现"Nano Flow"。
2. 选中该预设：系统提示里出现 Nano Flow 规则；本轮首次请求的上下文中有一句
   `prompts/user.md`（UI 以 context 卡片显示，不显示为用户消息），后续每轮再追加一次。
3. 换一个预设：上述提示词、工具与 skill 全部消失。
4. 在空工作区创建领域、Plan 和 note。核对 `domain-shop/SKILL.md`、`CONTEXT.md`、独立 Plan 的 `spec.md` 和 UUID、`notes_index.md`。从嵌套目录按 UUID 绑定并校验，检查生成的索引。
5. 打开 toolkit 面板的"Nano Flow 设置"，确认列出 9 项文档上限与「子代理压缩阈值」（默认 0.4）；改一个上限并保存，重启后值保持，下一次 check 生效。改阈值并保存后，核对新会话的 `nano-flow` 预设把新值传给 `compaction-basic`，已有会话保持旧值。
6. 核对原生压缩：在 nano-flow 会话中执行 `/compact`（由同组 `dsh-command-compact` 提供），确认日志出现
   `compaction/start|summary|end` 与一条 `compact-checkpoint` 替换消息、会话 id 不变、GUI 历史仍在，
   下一条请求的 `usage.totalTokens` 回落，且 Plan `log.jsonl` 追加 `kind: "compaction"` 事件。
   再让会话自然达到配置的压缩阈值，确认 `dsh-compaction-basic` 原生自动压缩在主会话与子代理上生效，
   阈值来自 Nano Flow 设置（默认 0.4，可在 `$DSH_HOME/toolkit/nano-flow.json` 持久化）；修改后新会话使用新阈值。
   工具结果超过 8192 字符时，溢出恢复后核对 `compaction/prune` 事件与模型可见的 head/middle/tail 文本。
7. 把一条 note 置 `blocked` 但不写 `reason`：`nano_flow_check` 报"缺少 reason"；补上后通过，
   spec 的状态与 `## 追踪 Note` 自动更新。
8. 在 nano-flow 会话里改一条未完成 note 的 `status`：输入框上方的 Note 面板默认展开、5s 内更新；
   hover 显示该 note 的 `description`，有 `reason`（阻塞）与 `next_step` 时各多一行；note 全部完成时显示“全部完成”，会话未绑定或绑定目录失效时面板消失。
9. 先在新会话调用 `nano_flow_bind`，再正常对话几轮（至少触发一次工具调用）：当前 Plan 目录出现
   纯 v2 `log.jsonl`（`v: 2`），首行是本会话 `session` 段头，其后每轮一行 `turn`（`sessionId`/`turn`/`input`/`output`/`tools`/`usage`，无截断；若派发子代理则同文件追加带 `parent` 的子会话记录）。
   重启/重开会话后历史正常加载，会话日志里不再出现 `nano-flow/notes`。
10. 在同一会话用 `nano_flow_bind` 切到另一个 Plan：Note 看板立即换 Plan，后续轮次写入新 Plan 的
    `log.jsonl`；旧 Plan 的日志保留已写入的轮次，不再追加。

## 配置

全部字段可选;写在 profile 的 cordis 配置里,面板开关写在状态文件中(见下).

| 字段                        | 默认                              | 含义                         |
| --------------------------- | --------------------------------- | ---------------------------- |
| `watch`                     | `true`                            | 监听扫描根以感知目录变化     |
| `watchUsePolling`           | `false`                           | 以轮询代替原生文件系统事件   |
| `watchPollIntervalMs`       | `100`                             | 轮询探测间隔                 |
| `watchStabilityThresholdMs` | `200`                             | 变更条目稳定窗口             |
| `includeUserRoots`          | `true`                            | 是否扫描用户 `.agents` 根    |
| `agentsHome`                | `$DSH_AGENTS_HOME` \| `~/.agents` | 用户 agent 根                |
| `excludedDirs`              | 见源码                            | 额外剪除的目录名             |
| `extraRoots`                | `[]`                              | 以 `custom` 来源扫描的额外根 |
| `stateFile`                 | `$DSH_HOME/toolkit/state.json`    | 工具开关的文件位置           |

状态文件形状:

```json
{
  "version": 1,
  "tools": { "nested-skill": true, "office-skills": false }
}
```

## 宿主路由

浏览器半通过连接服务的同源路由读写开关(`ctx.connection.fetch.register`,已鉴权):

| 路由                                | 方法 | 请求                            | 响应                                                               |
| ----------------------------------- | ---- | ------------------------------- | ------------------------------------------------------------------ |
| `/api/toolkit/state`                | GET  | -                               | `{ tools: [{ id, title, description, enabled, status, error? }] }` |
| `/api/toolkit/state`                | POST | `{ id, enabled }`               | 同上(切换后的目录)                                                 |
| `/api/toolkit/nano-flow`            | GET  | -                               | `{ settings }`                                                     |
| `/api/toolkit/nano-flow`            | POST | `{ patch }`                     | 同上(保存后的完整设置)                                             |
| `/api/toolkit/nano-flow/notes`      | GET  | query `?sessionId=<id>`         | `{ snapshot \| null }`                                             |
| `/api/toolkit/nano-flow/scheduling` | GET  | query `?sessionId=<id>`         | `{ schedulingMode }`                                               |
| `/api/toolkit/nano-flow/scheduling` | POST | `{ sessionId, schedulingMode }` | `{ schedulingMode }`                                               |

错误体为 `{ error, message }`:`invalid-body`(400),`unknown-tool`(400),
`invalid-settings`(400),`internal`(500).

## 宿主要求和验证

插件面向 DSH `0.4.0-rc.1`，声明 `engines.dsh` 为 `^0.4.0-rc.1`。客户端直接使用该版本的官方类型。

1. 在侧边栏打开 toolkit。`enabled` 表示保存的开关，`status` 表示 `disabled`、`starting`、`active` 或 `failed`。预设装配失败时查看 `error`。
2. 在本地工作区启用嵌套技能，验证新会话可发现多层目录中的技能。指定远程执行主机时不扫描本地目录。
3. 打开 Office 屏蔽，验证内置 `office` 不可见，关闭后恢复。
4. 启用 Nano Flow，在新会话预设列表选择它，确认 `run_code` 提供四个 Nano Flow 工具及 goal 工具。

## 卸载

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  plugin --profile desktop remove @kxh4892636/dsh-toolkit
```

## 开发

```powershell
pnpm --filter @kxh4892636/dsh-toolkit test
pnpm --filter @kxh4892636/dsh-toolkit check
pnpm --filter @kxh4892636/dsh-toolkit build
```

打包用 `pnpm pack`:`prepack` 是 `vp run --no-cache build`,先跑一次完整 `build`,所以
tarball 一定带 `dist/nano-flow/`.`pnpm pack` 的生命周期只有 `prepack` / `prepare` /
`postpack`,**不执行 `prepublishOnly`**--把构建挂在那里的写法会让本地打包静默带上陈旧
`dist`(缺 nano-flow 资产,装进去运行时 `resolveAssetsRoot()` 直接抛错).要禁用 `vp run`
的缓存,flag 必须写在脚本名之前(`vp run --no-cache build`),写在后面会被转发给被调脚本.

`build` 分两步:`vp pack` 按 `vite.config.ts` 顺序产出宿主半 `dist/index.mjs` 与客户端半
`dist/client.js`(后者通过 banner/footer 直接包成宿主模块载体的 `window.__ModuleLoader__.load`
形态),`scripts/copy-nano-flow-assets.mjs` 将 `prompts/` 与 `skills/` 复制到 `dist/nano-flow/`.
`react`,`react-dom` 与 UI 基座必须保持外部--它们由宿主页面提供,自带一份会拆开 hook 上下文,
浏览器打包边界由 `src/layering.test.ts` 守住.
