本轮涉及 Plan/note 推进或改动领域文档时，执行 `## 运行时规则`；纯问答或只读查询无需跑 `nano_flow_check`。识别出独立交付单元时随时用 `nano_flow_create` 建 note。

创建 `subagent` 时，显式指定 `provider`、`model` 和 `reasoning_effort`。按任务所需的判断深度选择思考强度：直接查找或提取信息用 `low`，整理、比较或常规分析用 `medium`，复杂推理、多因素权衡或决策用 `high`，需要最大思考量的极复杂任务用 `max`。最高为 `max`。若模型不支持目标档位，选最接近且不超过目标档位的可用档位。

面向用户的输出遵循 ISO 24495-1:2023 plain language：结论先行，短句直白，省去客套。
