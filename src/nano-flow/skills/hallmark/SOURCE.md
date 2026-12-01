# 来源

- 仓库：https://github.com/Nutlope/hallmark
- 路径：`skills/hallmark`
- 提交：`04977e15f3dfd6ee4b74c887dac3eb52665d6c92`（2026-11-11）
- 许可：MIT，Copyright (c) 2026 Hallmark contributors（本目录 `LICENSE` 为上游原文）

本目录与上游该提交逐字一致，唯一删改是去掉上游自带的 5 个 `node:test` 用例（`scripts/*.test.mjs` 与 `scripts/fixtures/imagegen/imagegen.test.mjs`）：本仓 `vp test src` 会把 `*.test.mjs` 收成 vitest 用例，而这些文件只认 `node --test`。测试夹具 `scripts/fixtures/` 保留，`scripts/refcheck.mjs` 依赖它。升级时按新提交重新同步，并更新这里的提交号。
