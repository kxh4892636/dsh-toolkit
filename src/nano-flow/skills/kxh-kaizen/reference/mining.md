# 历史轨迹挖掘规范

供 `kaizen` 第 1 步统计切片与并行只读 `subagent` 使用。

## `log.jsonl` 结构与切片原则

- **语料位置**：从工作区根目录运行脚本，扫描 `.agents/plans/{active,reference,backup}/*/log.jsonl`。
- **行格式**：纯 v2 JSONL（`v: 2`）；`type: "session"` 为会话段头（子代理带 `parent`），`type: "event"` 为生命周期事件，`type: "turn"` 为对话轮次（含 `sessionId`、`turn`、`startedAt`、`input.{source, text, skills}`、`output.text`、`tools[]`）。仅处理 `v == 2` 的 `turn` 记录，跳过非 v2 历史记录。
- **流式解析**：v2 记录全量无截断，单行可超 50 KB，用 Python 3 流式过滤，避免用 `read` 读整份日志。以下示例用 Bash，PowerShell 下将 Python 正文通过单引号 here-string 传给 `python -X utf8 -`，保留脚本参数。
- **轮转注入过滤**：`input.text` 可能包含「（轮转前检查点）」或「（轮转后恢复）」标记（追加在正文末尾、`/kxh-flow` 手势行后或标记开头后混真实正文）。统计前用 `ROT_PROMPTS` 精确移除完整轮转提示词（恢复提示含 `/kxh-flow\n` 前缀），再移除残留标记本身，保留剩余真实用户文本判断人类 `turn` 与 skills 偏好；剩余为空才跳过。两个脚本使用同一 `clean_rotation` 逻辑，未知轮转变体残留需人工核对。
- **切片方法**：先跑盘点脚本按人类 `turn` 数（`input.source == "human"` 且剥离轮转后仍有正文）与 `startedAt` 范围均分为 2–3 个互不重叠切片（按文件组或大日志行号区间切分）；增量模式只保留 `startedAt >= sinceIso` 的 `turn`。

## 脚本模板

### 1. 盘点待扫 `log.jsonl`

```bash
python3 - "<since_iso_or_empty>" <<'PY'
import glob, json, re, sys
from datetime import datetime, timezone

ROT_PROMPTS = (
    "（轮转前检查点）上下文已达轮转阈值，即将执行轮转。若有进行中任务请先暂停，立即把当前进度、关键上下文与下一步更新到当前 Plan 的 `spec.md` 与 note，然后结束本轮；轮转压缩完成后会自动恢复并继续执行。",
    "/kxh-flow\n（轮转后恢复）轮转已结束。读取 `spec.md` 与 `notes_index.md`，执行 `nano_flow_check`；若轮转前有未完成的进行中任务，请继续执行。",
    "（轮转后恢复）轮转已结束。读取 `spec.md` 与 `notes_index.md`，执行 `nano_flow_check`；若轮转前有未完成的进行中任务，请继续执行。",
    "（轮转前检查点）更新当前 Plan 的 `spec.md` 与 note，然后结束这一轮。",
    "（轮转前检查点）更新当前 Plan 的 `spec.md` 与 note：进度、证据、下一步，然后结束这一轮。",
    "（轮转后恢复）读取 `spec.md` 与 `notes_index.md`，然后执行 `nano_flow_check`。",
)
ROT_MARKER = re.compile(r"（轮转前检查点）|（轮转后恢复）")

def clean_rotation(text):
    t = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    for p in ROT_PROMPTS:
        t = t.replace(p, "")
    t = ROT_MARKER.sub("", t)
    return t.strip()

def parse_ts(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None

since_dt = parse_ts(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else None
for path in sorted(p for stage in ("active", "reference", "backup")
                   for p in glob.glob(f".agents/plans/{stage}/*/log.jsonl")):
    turns, first_dt, last_dt = 0, None, None
    with open(path, encoding="utf-8", errors="ignore") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                rec = json.loads(line)
            except Exception:
                continue
            if rec.get("v") != 2 or rec.get("type") != "turn":
                continue
            inp = rec.get("input") or {}
            if inp.get("source") != "human":
                continue
            if not clean_rotation(inp.get("text")):
                continue
            ts_dt = parse_ts(rec.get("startedAt", ""))
            if since_dt and ts_dt and ts_dt < since_dt:
                continue
            turns += 1
            if ts_dt:
                first_dt = ts_dt if not first_dt or ts_dt < first_dt else first_dt
                last_dt = ts_dt if not last_dt or ts_dt > last_dt else last_dt
    if turns:
        first_s = first_dt.date().isoformat() if first_dt else ""
        last_s = last_dt.date().isoformat() if last_dt else ""
        print(f"{turns:4d} turns | {first_s}..{last_s} | {path}")
PY
```

### 2. 单文件流式提取人类消息与技能/工具信号

```bash
python3 - "<log.jsonl>" "<since_iso_or_empty>" <<'PY'
import json, re, sys
from datetime import datetime, timezone

ROT_PROMPTS = (
    "（轮转前检查点）上下文已达轮转阈值，即将执行轮转。若有进行中任务请先暂停，立即把当前进度、关键上下文与下一步更新到当前 Plan 的 `spec.md` 与 note，然后结束本轮；轮转压缩完成后会自动恢复并继续执行。",
    "/kxh-flow\n（轮转后恢复）轮转已结束。读取 `spec.md` 与 `notes_index.md`，执行 `nano_flow_check`；若轮转前有未完成的进行中任务，请继续执行。",
    "（轮转后恢复）轮转已结束。读取 `spec.md` 与 `notes_index.md`，执行 `nano_flow_check`；若轮转前有未完成的进行中任务，请继续执行。",
    "（轮转前检查点）更新当前 Plan 的 `spec.md` 与 note，然后结束这一轮。",
    "（轮转前检查点）更新当前 Plan 的 `spec.md` 与 note：进度、证据、下一步，然后结束这一轮。",
    "（轮转后恢复）读取 `spec.md` 与 `notes_index.md`，然后执行 `nano_flow_check`。",
)
ROT_MARKER = re.compile(r"（轮转前检查点）|（轮转后恢复）")

def clean_rotation(text):
    t = (text or "").replace("\r\n", "\n").replace("\r", "\n")
    for p in ROT_PROMPTS:
        t = t.replace(p, "")
    t = ROT_MARKER.sub("", t)
    return t.strip()

def parse_ts(s):
    if not isinstance(s, str) or not s:
        return None
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except ValueError:
        return None

path = sys.argv[1]
since_dt = parse_ts(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else None
skill_hits, tool_hits, turns = {}, {}, []
with open(path, encoding="utf-8", errors="ignore") as f:
    for idx, line in enumerate(f, 1):
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if rec.get("v") != 2 or rec.get("type") != "turn":
            continue
        ts = rec.get("startedAt", "")
        ts_dt = parse_ts(ts)
        if since_dt and ts_dt and ts_dt < since_dt:
            continue
        for t in rec.get("tools") or []:
            name = t.get("name") if isinstance(t, dict) else None
            if name:
                tool_hits[name] = tool_hits.get(name, 0) + 1
        inp = rec.get("input") or {}
        if inp.get("source") != "human":
            continue
        raw = (inp.get("text") or "").replace("\r\n", "\n").replace("\r", "\n")
        text = clean_rotation(raw)
        if not text:
            continue
        rot_post = ROT_PROMPTS[1] in raw
        for name in inp.get("skills") or []:
            if isinstance(name, str) and name:
                if rot_post and name == "kxh-flow" and "/kxh-flow" not in text:
                    continue
                skill_hits[name] = skill_hits.get(name, 0) + 1
        turns.append((idx, rec.get("turn"), ts[:10], text[:400]))
print("SKILLS:", json.dumps(skill_hits, ensure_ascii=False))
print("TOOLS:", json.dumps(tool_hits, ensure_ascii=False))
print("HUMAN_TURNS:", len(turns))
for idx, t, d, text in turns:
    print(f"L{idx} T{t} [{d}] {text.replace(chr(10), ' / ')}")
PY
```

需要核对某轮的助理回复或工具调用细节时，按行号下钻单条记录，一次只看命中的轮次。

## 子代理回传格式

每条候选信号只保留 3 项，省略业务背景复述：

- **模式**：一句话写清可执行的偏好规则或反复出现的摩擦点。
- **强度**：出现次数 + 跨几个 Plan/会话（仅单次出现标为「弱信号」）。
- **证据**：`<log路径> L<行号>/T<轮号>：「短原话」`（高置信至少 2 条）。
