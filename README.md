# dsh-toolkit

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件：**一组可独立开关的工具**、全局压缩设置工具 `compaction_settings`，以及一个极薄的 `Nano Flow` 预设（提供 `plan_bind` 与 NOTE 面板）。

侧边栏的 `toolkit` 面板逐项列出可开关工具与开关，开关状态由宿主持久化，刷新与重启后保持。**可开关工具默认关闭**，需要先在面板里打开。

| 工具 id         | 名称                      | 默认 | 作用                                                                         |
| --------------- | ------------------------- | ---- | ---------------------------------------------------------------------------- |
| `nested-skill`  | 嵌套 skill 发现           | 关   | 在 `.agents` 树内任意深度发现 `SKILL.md`（内建一层形态之外）                 |
| `office-skills` | 移除 dsh 自带 office 技能 | 关   | 屏蔽宿主内置的 office 技能（provider `dsh-office`）                          |
| `model-timeout` | 模型响应超时              | 关   | 模型请求连续无数据达到设定秒数时主动中断，由宿主按重试策略重试（默认 60 秒） |

另外两个工具不需要面板开关：

- `compaction_settings` 对所有预设与会话可用，动态设置自动压缩的触发阈值与保留比例。
- `plan_bind` 只挂载在 `Nano Flow` 预设内，用于把当前会话绑定到 Plan 并联动 NOTE 面板。

## 安装

桌面版自带 CLI 管理 `desktop` profile；`PATH` 上的 `dsh` 属于另一套安装，不认该 profile。

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" `
  plugin --profile desktop add <absolute path to the packed .tgz>
```

profile 的 `dsh.profile.bundles` 会多出本包及其 `cordis.patch.yml` 挂载。宿主启动时组合 bundle，因此**重启宿主**（或新建会话）后生效。

`plan_bind` 与 NOTE 面板通过 `nnf` CLI 读写 Plan。`nnf` 尚未发布到 npm（当前版本 0.0.1，从本地 tgz 安装），插件按以下顺序定位入口：

1. 插件配置 `nnfPath`（profile 的 cordis 配置，指向 `dist/main.mjs`）；
2. 环境变量 `NNF_PATH`，例如 `export NNF_PATH=/abs/path/to/nano-flow/dist/main.mjs`（PowerShell：`$env:NNF_PATH = 'C:\path\to\dist\main.mjs'`）；
3. 从插件安装位置用 `createRequire` 解析 `@kxh4892636/nano-flow/package.json`，取同包内的 `dist/main.mjs`。把 0.0.1 本地 tgz 装进同一 profile 的 `node_modules` 即可被解析到：

```bash
# 在 repos/nano-flow 打包，得到 kxh4892636-nano-flow-0.0.1.tgz
pnpm run build && npm pack
# 装进插件所在的 profile（示例为 web profile，DSH_HOME 默认 ~/.dsh）
pnpm --dir "$DSH_HOME/profiles/web" add /abs/path/kxh4892636-nano-flow-0.0.1.tgz
```

`nnfPath` 或 `NNF_PATH` 指向不存在的文件时直接报错，不回落。全局 `npm install --global` 得到的 `nnf` 不在解析链内，需要把 `nnfPath` 或 `NNF_PATH` 指向它的 `dist/main.mjs`（包目录可用 `npm root -g` 定位）。未找到 `nnf` 时 `plan_bind` 返回可读错误，NOTE 面板隐藏并记录警告。

## 样式方案

与宿主同一套做法：插件通过 `meta().stylesheets` 提供 `toolkit.css`，**只写 `--dsw-*` token，不出现字面色值**；能复用原生组件的地方直接复用，不重画控件。

| 位置             | 复用的原生样式 / 组件                                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 面板容器与行卡片 | 复刻设置页 `section / rows / rowCard / rowHead / rowName / rowTag / rowActions` 的度量：`--dsw-alias-settings-card-fill/-stroke`、`--dsw-radius-xl`、`0.5px` 描边、`12px 14px` 内边距 |
| 工具开关         | 宿主 `@deepseek-ai/dsh-client-ui-primitives` 的 `Switch`（滑块自带 `--dsw-alias-switch-thumb`）                                                                                       |
| 图标             | `currentColor` 描边 SVG，尺寸由 class 决定（与宿主 `.triggerIcon svg` 同规则）                                                                                                        |

## 工具：嵌套 skill 发现

把任意深度的 `SKILL.md` 注册成宿主 skill provider，典型布局：

```text
.agents/
└── skills/
    └── domain-dsh/
        └── references/
            └── extra/
                └── SKILL.md          ← 内建 provider 看不到，本工具能看到
```

注册名取 skill frontmatter 的 `name` 原样；rank 是同来源一层形态的 rank 加一（项目 `.agents` 201 / custom 301 / 用户 `.agents` 501），因此同来源同名冲突时显式声明的一层形态获胜，跨来源仍按宿主来源序。某个扫描根的 watcher 起不来时，本次目录以 `complete: false` 返回，注册表保留上一份结果而不是缓存它。关闭该工具会卸载 provider，嵌套 skill 立刻从目录里消失。

## 工具：移除 dsh 自带 office 技能

DSH 的 `@deepseek-ai/dsh-skill-office` 以 `dsh-office` 提供内置 `office`。开启后过滤 `ctx.skills` 的 `list`、`snapshot` 和 `get` 中该 provider 的条目，关闭即恢复。其他 provider 的同名技能和 `document_*` 工具不受影响。

## 工具：模型响应超时

打开 `model-timeout` 后，插件通过宿主 `settings` 服务把所有已配置 provider 的 `streamIdleTimeoutMs` 设为「模型响应超时设置」里的秒数（默认 60），关闭时恢复用户原值或取消覆盖。重试沿用宿主 `dsh-llm-retry` 的 provider 重试策略。设置值存在 `$DSH_HOME/toolkit/settings.json`（`modelIdleTimeoutSec`，默认 60）。

## 会话级工具：compaction_settings

`compaction_settings` 对所有预设与会话可用，动态设置后续自动压缩的触发阈值与保留比例：

| 参数             | 含义                                                       | 范围     | 默认                                |
| ---------------- | ---------------------------------------------------------- | -------- | ----------------------------------- |
| `thresholdRatio` | 自动压缩触发阈值，占上下文窗口比例                         | `(0, 1]` | `0.8`                               |
| `retainRatio`    | 压缩后逐字保留的近期上下文比例（基于扣除输出预留后的窗口） | `(0, 1]` | `0.16`，且必须小于 `thresholdRatio` |

- 两项独立，至少传一个；省略的参数保持当前值。参数非法或 `retainRatio >= thresholdRatio` 时报错且不改当前值。
- 仅在当前 DSH 进程内存中生效：运行时覆盖所有预设与会话的宿主 `compaction-basic` 实例配置（含隔离预设），清除旧的 `retainTokens` 并同步 `modelPolicies`，新出现的压缩实例自动套用。不写宿主配置、不写设置文件、不是 toolkit 面板开关。
- 重启 DSH 后恢复宿主配置默认值，需要重新设置。
- 旧 Nano Flow 的 `subagentThresholdRatio`（0.4）不是保留比例，已随旧实现删除。

## 预设：Nano Flow

`Nano Flow` 预设始终注册（没有面板开关），是在 PTC 预设基础上去掉部分工具、并额外提供 Plan 绑定与 NOTE 面板的极薄预设：

- 继承 PTC 行为：默认 persona 前缀、`agent-instructions`、`time-context`、`tool-registry-ptc`、shell / fs / jobs / schedule 工具、带 `customSkillDirs`（解析 `@deepseek-ai/dsh-agent-preset/skills`）的 `skill-filesystem` 与 `tool-skill`、goal 工具、子代理工具、web 与 `present`。
- 继承完整原生压缩链：`compaction-basic`（`auto: true`）、`command-compact` 与 `tool-result-pruner`，默认开启宿主自动压缩；阈值与保留比例由 `compaction_settings` 的全局设置独立覆盖。
- 以当前 web PTC 预设为基准，去掉旧预设实际缺席的工具：`ask-user`、`planning/plan-mode`、`tool-todo`、`tool-document`、`tool-plugin-manager/market`、`workflow-ptc/tool-workflow`。
- 不包含旧 Nano Flow 的提示词注入、随包 skill、Plan 日志采集、调度模式开关或自定义轮转；Plan、note、领域文档、dream、全局指令与受管 skill 统一由 `nnf` CLI 管理。
- 仅该预设额外提供 `plan_bind` 工具与 NOTE 面板。

### plan_bind

工具 schema 只有 `{ plan: string }`（`additionalProperties: false`），`plan` 是 Plan 稳定 id 或目录名；会话 id、原生日志路径与工作区由宿主注入，不由模型传。

- 只在本地工作目录可用；远程工作目录报错「Plan 绑定仅支持本地工作目录」。
- 宿主从当前会话取 `sessionId`、从 `sessionPersistence.stat(sid).location.path` 取原生日志路径（仅作索引，不读日志内容）、从 `workingDirectory.ensure` 取工作区；任一项缺失即报错，不猜路径。
- 以绝对工作区路径为子进程 `cwd` 调用 `nnf plan bind --plan <plan> --agent dsh --session <sid> --log-path <path>`，不传 `--workspace`，由 nnf 向上解析工作区根；成功返回绑定摘要并立即联动 NOTE 面板。同一会话只保留一个绑定，再次调用即切换。
- `nnf` 入口依次取插件配置 `nnfPath`、环境变量 `NNF_PATH`、本包可解析的 `@kxh4892636/nano-flow` 包内 `dist/main.mjs`。以 `process.execPath <entry> ... --compact` 启动，不经过 shell，默认 60 秒超时并响应中止信号；非零退出或非法输出抛可读错误（解析 stderr 的 `error` / `hint`）。

### NOTE 面板

输入框上方的只读 dock，只在 `Nano Flow` 预设的会话中出现，切换会话或预设会清空旧快照：未绑定或绑定失效时隐藏；绑定后显示该 Plan 的未完成 note（状态名 + 名称，悬停显示描述、原因与下一步）。

- 每 5 秒请求 `/api/toolkit/plan-notes?sessionId=<id>`，支持 ETag / 304。
- 宿主路由以工作区为 `cwd` 先调用 `nnf plan bound --agent dsh --session <sid>`（不传 `--workspace`）；`bound=false` 时返回空快照并隐藏面板；已绑定则以 `plan.id` 调用 `nnf plan status --plan <id>`，把未完成 note 映射为 `{ planName, planTitle?, planPath, notes }`。
- 调用失败与未绑定分开处理：未绑定返回空快照，调用失败记录警告并返回 500。
- 远程工作目录且未显式配置 `workspace` 时不显示面板。

## 配置

全部字段可选，写在 profile 的 cordis 配置里；面板开关写在状态文件中（见下）。

| 字段                        | 默认                              | 含义                                                                                     |
| --------------------------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| `watch`                     | `true`                            | 监听扫描根以感知目录变化                                                                 |
| `watchUsePolling`           | `false`                           | 以轮询代替原生文件系统事件                                                               |
| `watchPollIntervalMs`       | `100`                             | 轮询探测间隔                                                                             |
| `watchStabilityThresholdMs` | `200`                             | 变更条目稳定窗口                                                                         |
| `includeUserRoots`          | `true`                            | 是否扫描用户 `.agents` 根                                                                |
| `agentsHome`                | `$DSH_AGENTS_HOME` \| `~/.agents` | 用户 agent 根                                                                            |
| `excludedDirs`              | 见源码                            | 额外剪除的目录名                                                                         |
| `extraRoots`                | `[]`                              | 以 `custom` 来源扫描的额外根                                                             |
| `stateFile`                 | `$DSH_HOME/toolkit/state.json`    | 工具开关的文件位置                                                                       |
| `settingsFile`              | `$DSH_HOME/toolkit/settings.json` | 模型响应超时设置的文件位置                                                               |
| `workspace`                 | 无                                | 固定 `plan_bind` 与 NOTE 面板使用的本地工作区根                                          |
| `nnfPath`                   | 无                                | `nnf` 入口（`dist/main.mjs`）；缺省读 `NNF_PATH`，再解析已安装的 `@kxh4892636/nano-flow` |

`nanoFlowOnly` 是预设行内部使用的分流开关，供插件自身挂载，不供用户配置。

状态文件形状：

```json
{
  "version": 1,
  "tools": { "nested-skill": true, "office-skills": false }
}
```

## 宿主路由

浏览器半通过连接服务的同源路由读写开关与读取面板（`ctx.connection.fetch.register`，已鉴权）：

| 路由                      | 方法 | 请求                    | 响应                                                               |
| ------------------------- | ---- | ----------------------- | ------------------------------------------------------------------ |
| `/api/toolkit/state`      | GET  | -                       | `{ tools: [{ id, title, description, enabled, status, error? }] }` |
| `/api/toolkit/state`      | POST | `{ id, enabled }`       | 同上（切换后的目录）                                               |
| `/api/toolkit/settings`   | GET  | -                       | `{ settings: { modelIdleTimeoutSec } }`                            |
| `/api/toolkit/settings`   | POST | `{ patch }`             | 同上（保存后的设置）                                               |
| `/api/toolkit/plan-notes` | GET  | query `?sessionId=<id>` | `{ snapshot \| null }`，带 ETag / 304                              |

错误体为 `{ error, message }`：`invalid-body`（400）、`unknown-tool`（400）、`invalid-settings`（400）、`internal`（500）。

## 验证

1. 在侧边栏打开 toolkit。`enabled` 表示保存的开关，`status` 表示 `disabled`、`starting`、`active` 或 `failed`。
2. 打开嵌套 skill，验证新会话可发现多层目录中的技能；指定远程执行主机时不扫描本地目录。
3. 打开 Office 屏蔽，验证内置 `office` 不可见，关闭后恢复。
4. 打开模型响应超时，修改秒数并保存，重启后保持且宿主 provider 的 `streamIdleTimeoutMs` 生效。
5. 在任意预设会话调用 `compaction_settings`（如 `{"thresholdRatio":0.7,"retainRatio":0.2}`）：返回已应用的压缩引擎数；后续自动压缩按新值运行；非法值报错；重启 DSH 后恢复宿主默认；宿主配置文件未被改写。
6. 新建会话时预设选择器出现「Nano Flow」。选中后可用 `plan_bind`，其他预设中没有该工具。
7. 在 Nano Flow 会话调用 `plan_bind`（参数为 Plan id 或目录名）：返回绑定摘要，输入框上方出现并刷新 NOTE 面板；再绑定另一个 Plan 时面板切换；新会话未绑定时面板隐藏。
8. 移除或改错 `nnfPath` / `NNF_PATH` 且未安装 `@kxh4892636/nano-flow` 时，`plan_bind` 返回可读错误，NOTE 面板隐藏并记录警告。
9. 确认旧的 `nano_flow_create` / `nano_flow_check` / `nano_flow_bind` / `nano_flow_dream` 工具、固定提示词与随包 skill 注入、调度开关、Plan 日志、自动轮转与旧 `/api/toolkit/nano-flow*` 路由均已移除。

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

打包用 `pnpm pack`：`prepack` 是 `vp run --no-cache build`，先跑一次完整 `build`，所以 tarball 一定带最新 `dist/`。`pnpm pack` 的生命周期只有 `prepack` / `prepare` / `postpack`，**不执行 `prepublishOnly`**——把构建挂在那里的写法会让本地打包静默带上陈旧 `dist`。要禁用 `vp run` 的缓存，flag 必须写在脚本名之前（`vp run --no-cache build`），写在后面会被转发给被调脚本。

`build` 一次 `vp pack` 按 `vite.config.ts` 顺序产出宿主半 `dist/index.mjs` 与客户端半 `dist/client.js`（后者通过 banner/footer 直接包成宿主模块载体的 `window.__ModuleLoader__.load` 形态）。`react`、`react-dom` 与 UI 基座必须保持外部——它们由宿主页面提供，自带一份会拆开 hook 上下文；浏览器打包边界由 `src/layering.test.ts` 守住。
