# 画板

只为流程、结构、状态、时序、时间线画图。表格或段落能说清的事，不画。

## 1. 出图

严禁跳过 `diagram-design` 手写裸 SVG；动笔前按顺序读齐并套用正式模板：

1. 读 `<diagram-design-root>/SKILL.md` 选定图型；涉及状态、门禁或风险流转时先读 `references/semantic-patterns.md`。
2. 读所选图型的 `references/type-<type>.md` 与 `references/primitives-core.md`（加旁注时补读 `references/primitive-annotation.md`）。
3. 复制 `assets/template.html` 或对应 `assets/example-<type>.html` 作为骨架，保留其结构原语与图例条，套用下面的 Lark 皮肤（默认尺寸 `doc-inline`，960×600）。
4. 运行 `python3 <diagram-design-root>/scripts/self_check.py <html文件>` 通过后再导出 SVG。

### Lark 皮肤

| 语义角色    | 值        | 用途             |
| ----------- | --------- | ---------------- |
| paper       | `#ffffff` | 画布、普通节点底 |
| paper-2     | `#f5f6f7` | 存储 / 次级底    |
| ink         | `#1f2329` | 主文字、强描边   |
| muted       | `#646a73` | 次文字、默认箭头 |
| soft        | `#8f959e` | 弱文字、辅助线   |
| rule        | `#dee0e3` | 细边框           |
| accent      | `#245bdb` | 唯一焦点，1-2 个 |
| accent-tint | `#f0f4ff` | 焦点节点底       |
| link        | `#245bdb` | 链接、HTTP 箭头  |

语义节点（对应 diagram-design 的 `focal` / `backend` / `store` / `external` / `input` / `optional` / `security`）：

| 类型        | fill      | stroke                |
| ----------- | --------- | --------------------- |
| 焦点        | `#f0f4ff` | `#245bdb`             |
| 普通        | `#ffffff` | `#dee0e3`             |
| 存储 / 状态 | `#f5f6f7` | `#dee0e3`             |
| 外部 / 云   | `#f6f1fe` | `#ad82f7`             |
| 输入 / 用户 | `#f0fbef` | `#8ee085`             |
| 可选 / 异步 | `#ffffff` | `#dee0e3`，虚线 `4,3` |
| 安全 / 边界 | `#fff5eb` | `#ffba6b`，虚线 `4,4` |
| 结果 / 收益 | `#f0fbef` | `#8ee085`             |
| 风险 / 反例 | `#fef1f1` | `#f98e8b`             |

## 相关

- [DocxXML 版式](docx-xml.md) — 画板在文档里的位置和上下文
