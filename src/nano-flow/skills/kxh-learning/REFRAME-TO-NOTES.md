# /reframe 输出转通用知识笔记

把一次 /reframe 的术语教学转成可长期复用的知识笔记，并让对应 Anki 卡片绑定同一笔记 UUID。笔记写法以 [NOTE.md](NOTE.md) 为准，制卡细节以 [ANKI.md](ANKI.md) 为准；本文件只规定这条流水线的输入、分流、迁移和退出条件。

## 1. 输入与分流

先收齐输入再动笔：

- /reframe 完整输出：术语清单、邻近领域迁移、未提及但该关心的事、用新词改写的描述；
- 操作者原始问题与意图：为什么做这次 /reframe，想解决什么判断；
- 目标 wiki 仓库与中转目录：缺省 `000-术语中转站`，由用户指定；
- 已有笔记与牌组：用于判断合并还是新建。

项目代码只用于确认术语边界（这个词在系统里指什么、和哪个词区分），不把术语清单扩写成项目功能清单。

每条材料先分类再决定落处：

| 类型                                           | 落处                                       |
| ---------------------------------------------- | ------------------------------------------ |
| 术语概念（稳定、可迁移）                       | 候选笔记主题                               |
| 项目事实（服务名、部署状态、提交、工单、账号） | 只帮助理解，不进通用笔记                   |
| 决策（本轮选定的实现）                         | 只留判断条件与取舍；具体实现标为该场景案例 |
| 遗留风险、未知                                 | 写成边界或未知，不写成结论                 |

完成判据：每条材料都有分类；候选主题只由稳定的术语概念组成。

## 2. 切主题与合并已有笔记

- 一概念或一子系统一篇；H1 是能独立回答的问题。
- 先查已有笔记：能合并改写的在原笔记上合并改写，保留 `id`；没有可合并的再新建主题并生成稳定 UUID。
- 本轮改动的笔记全部放到用户指定的中转目录平铺；文件名自明，不建服务名子目录。
- 不动本轮无关的旧笔记，不覆盖、不删除。需要迁移的旧笔记用 `mv` 或等价文件移动操作迁到中转目录并保留 `id`，旧位置不留同 id 副本。

完成判据：每个候选主题都明确合并到哪篇或新建，并保住原 UUID；迁移只改目标位置，旧位置没有同 id 副本。

## 3. 剥离项目，写成通用知识

删除或改写这些项目标识：

- 服务名、项目固定名、提交 sha、分支、PPE 或上线 rev、SOC 工单、trace、Appsecret、账号；
- 内网地址与内部链接：内网 IP、内网域名、端口，内部仓库、工单、文档或其他内部系统 URL；
- 不写 token、secret、商家或用户具体数据；
- 不写当前部署、修复或上线状态；
- 具体系统行为改写成「参与者 + 判断条件 + 失败信号」。

用户选定的实现无法支持普适结论时，标为该场景案例或未知，不写成标准。标准引用 RFC、OWASP 等官方页，真实系统出处回读原文，不凭记忆列链接；引用术语与来源保持一致。不可公开的出处只写名称，不贴内部链接。

写到测试或覆盖时说明测试地图（覆盖了哪些层、哪些没覆盖）；有测试或覆盖不等于已部署上线，状态未知就写未知。

完成判据：全文搜不到上述项目标识、内网地址、内部链接与密钥数据；每个结论脱离原项目仍成立，或已标为场景案例或未知。

## 4. 目录、frontmatter 与链接

目录分层、slug、短链与 Anki 牌组映射的权威规则见 `.agents/skills/domain-wiki/CONTEXT.md` 与其 `workflows/003-同步知识笔记的Anki卡片/003-同步知识笔记的Anki卡片.md`。动手前先读这些文档和 `repos/wiki` 现配置（`docusaurus.config.ts` 的 parseFrontMatter 与链接插件、`_category_.json`、现有笔记 frontmatter），不照抄记忆里的路径。

这条流水线只规定这些差异：

- 本轮改动的笔记放到用户指定的中转目录（缺省 `docs/020-知识/000-术语中转站/`）平铺，不按服务名建子目录；
- 中转目录不匹配 `parseFrontMatter` 的自动 slug 规则，新建笔记手写 `slug`。迁移旧笔记时，原 frontmatter 有显式 `slug` 就原样保留；没有显式 `slug` 的，按旧位置的 `parseFrontMatter` 路径规则算出原自动地址，并在新文件里写成显式 `slug`，旧链接不断。

迁移时同时修被迁移笔记自身指向其他笔记的 outbound 相对链接，以及其他笔记指向它的 inbound 相对链接；相关笔记互相链接。完成改动后在 wiki 仓库运行：

```bash
pnpm --filter @kxh4892636/wiki build
```

构建必须通过，并逐条检查构建输出里的 markdown 链接警告（markdown 坏链只告警不挡构建）。

完成判据：改动笔记的 `id` 唯一、`slug` 符合仓库规则与原地址；构建通过且没有遗留 markdown 链接警告。

## 5. 篇幅检查

正文写法按 [NOTE.md](NOTE.md)，本文件不重复其规范。写完后跑：

```bash
python3 scripts/note-metrics.py <笔记路径或目录> --check
```

任一硬限制失败先改正文到通过，再进制卡。

## 6. 笔记与 Anki 成对

笔记通过 NOTE.md 与 note-metrics 后再制卡，制卡规则按 [ANKI.md](ANKI.md)，`nnf anki` 命令以 `nano-flow-cli` 技能与各级 `--help` 为准。

- 两个标识：笔记 frontmatter 的 `id` 是稳定 UUID，也是短链与卡背的定位键；Anki note ID 是 Anki 分配的整数，`nnf anki notes info` 等命令用它操作，不要把 UUID 当 `--note-id`。
- 查重：用 UUID 在卡片背面字段定位已有卡（`nnf anki notes find --query '背面:*<uuid>*'`，字段名以实际笔记类型为准），不按正面文本；改前先用 `nnf anki notes info --note-id <id>` 核对目标。
- 1:1 迁移：同 UUID 的卡片保留 Anki note ID 与学习进度。换牌组用 `nnf anki decks move --deck <deck> --card-id <card-id>`（card ID 从 `notes info` 结果取），改字段用 `nnf anki notes update --id <note-id> --field <name=value>`。
- 合并或删除：笔记被合并或删除后旧 UUID 在磁盘已不存在，按 wiki 域 `workflows/003-同步知识笔记的Anki卡片/` 的 orphan 流程处理，删除前取得用户确认，并清理空牌组。
- 改后回读：每次创建、移动或更新后都用 `nnf anki notes info --note-id <id>` 回读字段；`notes info` 返回不含牌组，牌组用 `nnf anki cards present --card-id <card-id>`（不加 `--answer`，返回 `deckName`）或用 `nnf anki notes find` 查询回读，确认与预期一致。
- 预览：制卡前显式展示牌组路径、笔记类型、正反面实际字段，用户确认后再创建。
- 背面写 `id` 的 wiki 短链（见 wiki 域「短链」词条）；`anki: false` 的笔记跳过。

完成判据：每篇 `anki: true` 笔记有对应卡片，卡片字段经 `notes info` 回读确认、牌组经 `cards present` 或 `notes find` 回读确认；1:1 迁移的卡片保留原 Anki note ID 与学习进度；合并或删除的 UUID 已按 orphan 流程确认处理，完成证据包含无 orphan。

## 7. 输入、产物与退出条件

- 用户输入项：/reframe 完整输出、原始问题与意图、目标 wiki 仓库、中转目录（缺省 `000-术语中转站`）、牌组配置、是否迁移已有卡。
- 产物清单：中转目录下新笔记或改写的笔记、旧位置移除与相关笔记的 outbound/inbound 链接修订、Anki 牌组与卡片变更、验证记录（note-metrics 输出、wiki build 输出与链接警告、git diff、Anki 查询、字段与牌组回读）。
- 检查点：材料分类完成 → 主题合并或新建已定且 UUID 稳定 → 通用化检查通过 → 路径与 frontmatter 符合 wiki 域规则与仓库配置 → wiki build 通过且无链接警告 → note-metrics 全过 → 制卡预览已确认。
- 退出条件（全部满足才算完成）：
  - 所有改动笔记都在指定中转目录且 note-metrics 通过；
  - wiki 构建通过，旧引用与短链 UUID 正确；
  - Anki 创建或迁移有可验证证据（UUID 查询、`notes info` 字段回读、`cards present` 或 `notes find` 牌组回读）；1:1 迁移保留 Anki note ID 与学习进度；合并或删除的 UUID 已按 orphan 流程取得确认并处理，完成后无 orphan。
- 阻断与未完成：wiki 构建失败、AnkiConnect 未配置或不可用、预览或删除未获确认时属于阻断，不得写成完成；结论分开列已完成项与未完成项，并写阻断原因和待办。
