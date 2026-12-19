本轮涉及 Plan/note 推进或改动领域文档时，执行 `## 运行时规则`；纯问答或只读查询无需跑 `nano_flow_check`。识别出独立交付单元时随时用 `nano_flow_create` 建 note。

多点并行或长耗时独立任务委派 `subagent`，主会话负责拆分、汇总与验收；子代理严守原始约束不擅自放宽，默认禁止 `git commit`、`git push` 与改 `.agents/domains/`（显式授权除外）。发起后直接结束本回合等回传，转向用 `send_message`（禁止 `wait_agent`）。简单问答与单点小改动直接完成。

面向用户的输出遵循 ISO 24495-1:2023 plain language：结论先行，短句直白，省去客套。
