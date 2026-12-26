"""Opt-in start block: what a session should know about its own dock before the first step.

Offline, read-only and bounded. It describes only the dock the session starts in, never an
ancestor or child, so it does not depend on the registry or on inheritance consent.
"""

from __future__ import annotations

import datetime as dt
import os
import re
import subprocess
from pathlib import Path
from typing import Any

START_SECTIONS = ("now", "git", "threads")
MAX_START_BYTES = 1024
STALE_DAYS = 14
DUE_DAYS = 10
FETCH_DAYS = 7
MAX_THREADS = 8
MAX_DUE = 5
MAX_THREAD_FILES = 200
MAX_THREAD_HEAD = 4096
GIT_TIMEOUT = 2.0
CLOSED = {"done", "closed", "complete", "completed"}
WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")


def sections(mf: dict[str, Any]) -> list[str]:
    value = mf.get("start")
    if not isinstance(value, list):
        return []
    return [s for s in START_SECTIONS if s in value]


def _iso(value: str) -> dt.date | None:
    try:
        return dt.date.fromisoformat(value[:10])
    except ValueError:
        return None


def _now_line(now: dt.datetime, host: str) -> str:
    where = "over SSH" if os.environ.get("SSH_CONNECTION") or os.environ.get("SSH_TTY") else "local"
    stamp = f"{WEEKDAYS[now.weekday()]} {now:%Y-%m-%d %H:%M} {now.tzname() or ''}".strip()
    return f"Session start: {stamp} · {host or 'unknown host'} · {where}"


def _git(root: Path, *args: str) -> str | None:
    try:
        r = subprocess.run(
            ["git", "-C", str(root), *args],
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=GIT_TIMEOUT,
            check=False,
            env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"},
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout if r.returncode == 0 else None


def _git_line(root: Path, now: dt.datetime) -> str | None:
    """Only problems; never fetches, so the age of the last fetch qualifies ahead/behind."""
    out = _git(root, "status", "--porcelain=v2", "--branch")
    if out is None:
        return None
    changes = ahead = behind = 0
    upstream = ""
    detached = False
    for line in out.splitlines():
        if line.startswith("# branch.head "):
            detached = line.endswith("(detached)")
        elif line.startswith("# branch.upstream "):
            upstream = line.split(" ", 2)[2]
        elif line.startswith("# branch.ab "):
            m = re.match(r"# branch\.ab \+(\d+) -(\d+)", line)
            if m:
                ahead, behind = int(m.group(1)), int(m.group(2))
        elif line and not line.startswith("#"):
            changes += 1
    problems = []
    if detached:
        problems.append("detached HEAD")
    if changes:
        problems.append(f"{changes} uncommitted change{'s' if changes != 1 else ''}")
    if ahead:
        problems.append(f"{ahead} unpushed")
    if behind:
        problems.append(f"{behind} behind {upstream}")
    if upstream:
        rel = _git(root, "rev-parse", "--git-path", "FETCH_HEAD")
        try:
            age = (now.timestamp() - (root / (rel or "").strip()).stat().st_mtime) / 86400 if rel else 0
        except OSError:
            age = 0
        if age >= FETCH_DAYS:
            problems.append(f"last fetch {int(age)} days ago")
    return "git: " + " · ".join(problems) if problems else None


def _front_matter(path: Path) -> dict[str, str]:
    with path.open("rb") as fh:
        text = fh.read(MAX_THREAD_HEAD).decode("utf-8-sig", errors="replace")
    m = re.match(r"---\r?\n(.*?)\r?\n---(?:\r?\n|$)", text, re.S)
    fields: dict[str, str] = {}
    for line in m.group(1).splitlines() if m else []:
        key, sep, value = line.partition(":")
        if sep and key.strip().isidentifier():
            fields[key.strip().lower()] = value.strip().strip("\"'")
    return fields


def _thread_lines(root: Path, open_rel: str, today: dt.date, clean: Any) -> list[str]:
    folder = root / open_rel
    try:
        if not folder.resolve().is_relative_to(root.resolve()):
            return []
        files = sorted(p for p in folder.glob("*.md") if p.is_file() and not p.is_symlink())[:MAX_THREAD_FILES]
    except OSError:
        return []
    active: list[tuple[dt.date, str]] = []
    due: list[tuple[dt.date, str]] = []
    later = 0
    for path in files:
        if path.stem.lower() in ("readme", "index"):
            continue
        try:
            fm = _front_matter(path)
        except OSError:
            continue
        status = fm.get("status", "active").lower()
        if status in CLOSED:
            continue
        slug = clean(path.stem, 60)
        for item in fm.get("due", "").split(";"):
            day = _iso(item.strip())
            if day and 0 <= (day - today).days <= DUE_DAYS:
                due.append((day, f"{WEEKDAYS[day.weekday()]} {day} {clean(item.strip()[10:], 60)} ({slug})"))
        if status == "later":
            later += 1
            continue
        updated = _iso(fm.get("updated", ""))
        note = "" if status == "active" else f" {clean(status, 20)}"
        if not updated:
            note += " no date, STALE: verify first"
        elif (today - updated).days > STALE_DAYS:
            note += f" {updated} STALE: verify first"
        else:
            note += f" {updated}"
        active.append((updated or dt.date.min, f"  {slug}{note}"))
    lines = [f"Due: {text}" for _, text in sorted(due)[:MAX_DUE]]
    if active:
        lines.append(f"Open threads ({open_rel}/<name>.md, start at ## Next):")
        ordered = [text for _, text in sorted(active, key=lambda a: a[0], reverse=True)]
        lines += ordered[:MAX_THREADS]
        if len(ordered) > MAX_THREADS:
            lines.append(f"  +{len(ordered) - MAX_THREADS} more")
    if later:
        lines.append(f"Parked threads there: {later}")
    return lines


def build(root: Path, mf: dict[str, Any], host: str, open_rel: str, clean: Any) -> str:
    wanted = sections(mf)
    now = dt.datetime.now().astimezone()
    lines: list[str] = []
    if "now" in wanted:
        lines.append(_now_line(now, host))
    if "git" in wanted:
        line = _git_line(root, now)
        if line:
            lines.append(line)
    if "threads" in wanted and open_rel:
        lines += _thread_lines(root, open_rel, now.date(), clean)
    return "\n".join(lines) + "\n" if lines else ""
