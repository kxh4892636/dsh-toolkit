#!/usr/bin/env python3
"""笔记形态检测：只输出「参考值 + 实测值」，不给修改建议。

只测篇幅、条数与段落字数，不替代 NOTE.md 的内容验收。

用法:
    python3 note-metrics.py <目录或文件>... [--detail] [--json] [--exclude <路径子串>] [--check]

口径与 NOTE.md 一致:
    - 每篇行数: 知识笔记整份 Markdown 的行数, 上限 377;
    - 每节条数: 笔记按 H2 计数;
    - 单条段落字数: 列表项去掉 Markdown 标记后的字符数;
    - 参考值固定写在本文件，改动需同步 NOTE.md。

分位数用线性插值，纯统计时保留 1 位小数；--check 逐篇用未取整实值判定全部上限，任一超限返回 1。
"""

from __future__ import annotations

import json
import os
import re
import sys
import unicodedata
from fractions import Fraction

# NOTE.md 里的每节条数、单条段落字数分布数值；这里是唯一实现，脚本与文档要保持一致。
REFERENCE = {
    "section": {"mean": 3.5, "p50": 3.0, "p90": 6.0, "over8": 2.2},
    "paragraph": {"mean": 33.1, "p50": 30.0, "p90": 54.0},
}

# 超长阈值: 知识笔记单篇 377 行、每节 8 条。
LIMITS = {"line": 377, "section": 8}

BULLET = re.compile(r"^\s*[-*] ")
FENCE = re.compile(r"^\s*```")
H2 = re.compile(r"^## ")
USAGE = "用法: python3 note-metrics.py <目录或文件>... [--detail] [--json] [--exclude <路径子串>] [--check]\n"


def collect_files(targets: list[str], excludes: list[str]) -> tuple[list[str], list[str]]:
    """递归收集 Markdown 笔记，跳过 README.md 与命中的排除子串。"""
    files: list[str] = []
    missing: list[str] = []
    for target in targets:
        if any(pattern in target for pattern in excludes):
            continue
        if not os.path.exists(target):
            missing.append(target)
            continue
        if os.path.isfile(target):
            if target.endswith(".md") and os.path.basename(target) != "README.md":
                files.append(target)
            continue
        for root, dirs, names in os.walk(target):
            dirs[:] = sorted(d for d in dirs if not any(pattern in os.path.join(root, d) for pattern in excludes))
            for name in sorted(names):
                path = os.path.join(root, name)
                if not name.endswith(".md") or name == "README.md":
                    continue
                if any(pattern in path for pattern in excludes):
                    continue
                files.append(path)
    return files, missing


def body_lines(rows: list[str]) -> list[str]:
    """去掉 frontmatter 与围栏代码块, 只留正文行。"""
    start = 0
    if rows and rows[0].strip() == "---":
        start = 1
        while start < len(rows) and rows[start].strip() != "---":
            start += 1
        start += 1

    kept: list[str] = []
    fence = False
    for line in rows[start:]:
        if FENCE.match(line):
            fence = not fence
            continue
        if not fence:
            kept.append(line)
    return kept


def paragraph_length(line: str) -> int:
    """列表项去掉 Markdown 链接、强调与行内代码标记后的字数。"""
    text = BULLET.sub("", line, count=1).strip()
    text = re.sub(r"\*\*|`", "", text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    return len(text)


def read_note(file: str) -> dict:
    """解析一份笔记: 条目总数、每节条数、段落字数。"""
    with open(file, encoding="utf-8") as handle:
        rows = handle.read().split("\n")
    if rows and rows[-1] == "":
        rows.pop()

    lines = body_lines(rows)
    bullets = 0
    paragraphs: list[int] = []
    sections: list[int] = []
    current: int | None = None
    for line in lines:
        if H2.match(line):
            if current is not None:
                sections.append(current)
            current = 0
            continue
        if BULLET.match(line):
            bullets += 1
            paragraphs.append(paragraph_length(line))
            if current is not None:
                current += 1
    if current is not None:
        sections.append(current)

    return {
        "file": file,
        "lines": len(rows),
        "bullets": bullets,
        "paragraph": paragraphs,
        "section": sections,
    }


def quantile(values: list[float], percent: float) -> float:
    """线性插值分位数; 输入无需预排序。"""
    if not values:
        return 0.0
    ordered = sorted(values)
    position = (len(ordered) - 1) * percent / 100
    lower = int(position)
    upper = min(lower + 1, len(ordered) - 1)
    return ordered[lower] + (ordered[upper] - ordered[lower]) * (position - lower)


def mean(values: list[float]) -> float:
    return 0.0 if not values else sum(values) / len(values)


def percent(count: int, total: int) -> float:
    return 0.0 if total == 0 else count / total * 100


def summarize(notes: list[dict]) -> dict:
    """汇总单篇行数、每节条数与单条段落字数分布。"""
    sections = [value for note in notes for value in note["section"]]
    paragraphs = [value for note in notes for value in note["paragraph"]]
    rnd = lambda value: round(value, 1)  # noqa: E731
    return {
        "files": len(notes),
        "bulletCount": sum(note["bullets"] for note in notes),
        "sectionCount": len(sections),
        "line": {
            "max": max((note["lines"] for note in notes), default=0),
            "over": sum(1 for note in notes if note["lines"] > LIMITS["line"]),
        },
        "section": {
            "mean": rnd(mean(sections)),
            "p50": rnd(quantile(sections, 50)),
            "p90": rnd(quantile(sections, 90)),
            "over8": rnd(percent(sum(1 for value in sections if value > LIMITS["section"]), len(sections))),
        },
        "paragraph": {
            "mean": rnd(mean(paragraphs)),
            "p50": rnd(quantile(paragraphs, 50)),
            "p90": rnd(quantile(paragraphs, 90)),
        },
    }


def exact_quantile(values: list[int], percent: int) -> Fraction:
    """与 quantile 同口径的精确分位数，避免浮点边界与取整影响判定。"""
    if not values:
        return Fraction(0)
    ordered = sorted(values)
    position = Fraction((len(ordered) - 1) * percent, 100)
    lower = position.numerator // position.denominator
    upper = min(lower + 1, len(ordered) - 1)
    return Fraction(ordered[lower]) + Fraction(ordered[upper] - ordered[lower]) * (position - lower)


def exact_mean(values: list[int]) -> Fraction:
    return Fraction(sum(values), len(values)) if values else Fraction(0)


def exact_percent(count: int, total: int) -> Fraction:
    return Fraction(count * 100, total) if total else Fraction(0)


def report_number(value: Fraction) -> int | float:
    return value.numerator if value.denominator == 1 else float(value)


def check_notes(notes: list[dict]) -> dict:
    """逐篇判定全部上限；判定用 Fraction 实值，汇总的目录均值不能抵消单篇超限。"""
    failures: list[dict] = []
    for note in notes:
        sections = note["section"]
        paragraphs = note["paragraph"]
        measured = {
            "line": (Fraction(note["lines"]), Fraction(LIMITS["line"])),
            "section.mean": (exact_mean(sections), Fraction(str(REFERENCE["section"]["mean"]))),
            "section.p50": (exact_quantile(sections, 50), Fraction(str(REFERENCE["section"]["p50"]))),
            "section.p90": (exact_quantile(sections, 90), Fraction(str(REFERENCE["section"]["p90"]))),
            "section.over8": (
                exact_percent(sum(1 for value in sections if value > LIMITS["section"]), len(sections)),
                Fraction(str(REFERENCE["section"]["over8"])),
            ),
            "paragraph.mean": (exact_mean(paragraphs), Fraction(str(REFERENCE["paragraph"]["mean"]))),
            "paragraph.p50": (exact_quantile(paragraphs, 50), Fraction(str(REFERENCE["paragraph"]["p50"]))),
            "paragraph.p90": (exact_quantile(paragraphs, 90), Fraction(str(REFERENCE["paragraph"]["p90"]))),
        }
        for metric, (actual, limit) in measured.items():
            if actual > limit:
                failures.append(
                    {
                        "file": note["file"],
                        "metric": metric,
                        "actual": report_number(actual),
                        "limit": report_number(limit),
                    }
                )
    return {"passed": not failures, "files": len(notes), "failures": failures}


CHECK_LABELS = {
    "line": "每篇行数",
    "section.mean": "每节条数均值",
    "section.p50": "每节条数 P50",
    "section.p90": "每节条数 P90",
    "section.over8": "超过 8 条的节占比 %",
    "paragraph.mean": "单条段落字数均值",
    "paragraph.p50": "单条段落字数 P50",
    "paragraph.p90": "单条段落字数 P90",
}


def render_check(report: dict) -> str:
    missing = report.get("missing", [])
    if report["passed"]:
        return f"检查通过：{report['files']} 篇均未超过上限"
    title = f"检查未通过：{report['files']} 篇中发现 {len(report['failures'])} 项超限"
    if missing:
        title += f"，另有 {len(missing)} 个输入路径不存在"
    lines = [title]
    for item in report["failures"]:
        actual = item["actual"] if isinstance(item["actual"], int) else f"{item['actual']:.15g}"
        limit = item["limit"] if isinstance(item["limit"], int) else f"{item['limit']:.15g}"
        lines.append(
            f"  {item['file']}: {item['metric']} ({CHECK_LABELS[item['metric']]}) 实际 {actual} > 上限 {limit}"
        )
    for path in missing:
        lines.append(f"  输入路径不存在: {path}")
    return "\n".join(lines)


def rows(summary: dict) -> list[list[str]]:
    one = lambda value: f"{value:.1f}"  # noqa: E731
    return [
        ["每篇行数", "最长", f"<= {LIMITS['line']}", str(summary["line"]["max"])],
        ["", "超限篇数", "0", str(summary["line"]["over"])],
        ["每节条数", "均值", one(REFERENCE["section"]["mean"]), one(summary["section"]["mean"])],
        ["", "P50", one(REFERENCE["section"]["p50"]), one(summary["section"]["p50"])],
        ["", "P90", one(REFERENCE["section"]["p90"]), one(summary["section"]["p90"])],
        ["", "超 8 条占比 %", one(REFERENCE["section"]["over8"]), one(summary["section"]["over8"])],
        ["单条段落字数", "均值", one(REFERENCE["paragraph"]["mean"]), one(summary["paragraph"]["mean"])],
        ["", "P50", one(REFERENCE["paragraph"]["p50"]), one(summary["paragraph"]["p50"])],
        ["", "P90", one(REFERENCE["paragraph"]["p90"]), one(summary["paragraph"]["p90"])],
    ]


def width_of(text: str) -> int:
    """显示宽度: 全角与 CJK 记 2 列。"""
    return sum(2 if unicodedata.east_asian_width(char) in "WF" else 1 for char in text)


def render(summary: dict) -> str:
    header = ["指标", "统计量", "参考", "实测"]
    body = rows(summary)
    widths = [max(width_of(header[i]), *(width_of(row[i]) for row in body)) + 2 for i in range(4)]
    line = lambda cells: "".join(  # noqa: E731
        cell + " " * max(0, widths[index] - width_of(cell)) for index, cell in enumerate(cells)
    ).rstrip()
    divider = " ".join("─" * (size - 1) for size in widths)
    out = [
        f"篇数 {summary['files']} · 条目 {summary['bulletCount']} · 小节 {summary['sectionCount']}",
        line(header),
        divider,
        *(line(row) for row in body),
    ]
    return "\n".join(out)


def split_args(argv: list[str]) -> tuple[list[str], list[str], bool, bool, bool]:
    detail = False
    as_json = False
    check = False
    excludes: list[str] = []
    targets: list[str] = []
    index = 0
    while index < len(argv):
        arg = argv[index]
        if arg == "--exclude":
            value = argv[index + 1] if index + 1 < len(argv) else ""
            if not value or value.startswith("-"):
                raise ValueError("--exclude 缺少值")
            excludes.append(value)
            index += 2
            continue
        if arg.startswith("--exclude="):
            value = arg.split("=", 1)[1]
            if not value:
                raise ValueError("--exclude 缺少值")
            excludes.append(value)
        elif arg == "--detail":
            detail = True
        elif arg == "--json":
            as_json = True
        elif arg == "--check":
            check = True
        elif arg.startswith("-"):
            raise ValueError(f"未知选项: {arg}")
        else:
            targets.append(arg)
        index += 1
    return targets, excludes, detail, as_json, check


def main(argv: list[str]) -> int:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    try:
        targets, excludes, detail, as_json, check = split_args(argv)
    except ValueError as error:
        sys.stderr.write(f"{error}\n{USAGE}")
        return 2
    if not targets:
        sys.stderr.write(USAGE)
        return 2
    files, missing = collect_files(targets, excludes)
    if missing:
        sys.stderr.write(f"路径不存在: {', '.join(missing)}\n")
    if not files:
        sys.stderr.write("没有找到 Markdown 笔记\n")
        if check and as_json:
            report = check_notes([])
            report["passed"] = False
            if missing:
                report["missing"] = missing
            payload = {"summary": summarize([])}
            if detail:
                payload["notes"] = []
            payload["check"] = report
            sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        return 1
    notes = [read_note(file) for file in files]
    summary = summarize(notes)
    report = check_notes(notes) if check else None
    if report is not None and missing:
        report["passed"] = False
        report["missing"] = missing
    code = 1 if report is not None and not report["passed"] else 0
    if as_json:
        payload = {"summary": summary}
        if detail:
            payload["notes"] = [
                {
                    "file": note["file"],
                    "lines": note["lines"],
                    "bullets": note["bullets"],
                    "sections": len(note["section"]),
                }
                for note in notes
            ]
        if report is not None:
            payload["check"] = report
        sys.stdout.write(json.dumps(payload, ensure_ascii=False, indent=2) + "\n")
        return code
    sys.stdout.write(render(summary) + "\n")
    if detail:
        sys.stdout.write("\n逐篇现状（行数 / 小节数 / 条目数）\n")
        for note in sorted(notes, key=lambda item: item["lines"], reverse=True):
            over = note["lines"] > LIMITS["line"]
            sys.stdout.write(
                f"{note['lines']:>4} / {len(note['section']):>3} / {note['bullets']:>3}  {note['file']}"
                f"{'  超限' if over else ''}\n"
            )
    if report is not None:
        sys.stdout.write("\n" + render_check(report) + "\n")
    return code


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
