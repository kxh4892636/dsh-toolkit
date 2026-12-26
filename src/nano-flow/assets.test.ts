import { readFileSync } from "node:fs";

import { describe, expect, it } from "vite-plus/test";

const text = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

describe("Nano Flow 随包指引", () => {
  it("用持久 UUID 关联创建、绑定与 Dream 的增量标记", () => {
    const system = text("./prompts/system.md");
    const dream = text("./skills/kxh-dream/SKILL.md");
    expect(system).toContain("nano_flow_create");
    expect(system).toContain("nano_flow_bind");
    expect(system).toContain("UUID");
    expect(dream).toContain("nano_flow_check");
    expect(dream).toContain('nano_flow_dream({ action: "scan"');
    expect(dream).toMatch(/action: "mark".*planPath: .*UUID.*sessionId: .*turn:/u);
    expect(dream).toContain(".agents/plans/backup/");
  });

  it("区分工作区 DREAM 块、领域入口和私有日志", () => {
    const dream = text("./skills/kxh-dream/SKILL.md");
    expect(dream).toContain("AGENTS.md");
    expect(dream).toContain("<!-- DREAM START -->");
    expect(dream).toContain("<!-- DREAM END -->");
    expect(dream).toContain(".agents/skills/domain-<slug>/");
    const mining = text("./skills/kxh-kaizen/reference/mining.md");
    expect(mining).toContain(".agents/plans/{active,reference,backup}/*/log.jsonl");
    expect(mining).toContain('glob.glob(f".agents/plans/{stage}/*/log.jsonl")');
  });
});
