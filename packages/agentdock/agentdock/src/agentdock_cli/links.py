"""The optional `docks/` view: symlinks from a parent dock to its children."""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

from agentdock_cli.core import (
    ID_RE,
    WINDOWS_RESERVED,
    display_path,
    dock_path,
    is_isolated,
    is_link,
    norm_key,
    real_path,
    same_path,
)


def _remove_link(p: Path) -> None:
    if p.is_symlink():
        p.unlink()
    elif is_link(p):
        p.rmdir()


def _create_dir_link(link: Path, target: Path, strict: bool) -> str | None:
    try:
        link.symlink_to(target, target_is_directory=True)
        return None
    except OSError as exc:
        if os.name == "nt":
            # Symlinks need a privilege on Windows; a junction to a local directory does not.
            try:
                import _winapi

                _winapi.CreateJunction(str(target), str(link))
                return None
            except (ImportError, OSError):
                pass
        if strict:
            raise SystemExit(f"agentdock: failed to create symlink {display_path(link)}: {exc}") from exc
        return f"skipped symlink {display_path(link)} (registry-only mode works without symlinks: {exc})"


def sync_docks_symlinks(reg: dict[str, Any], extra_parents: list[Path] | None = None) -> list[str]:
    """Maintain optional docks/ symlinks; ownership lives in trusted registry.json."""
    notes: list[str] = []
    docks = reg.get("docks", {})
    managed_map: dict[str, list[str]] = reg.setdefault("managed_links", {})
    default_view = reg.get("view", "auto")

    children_by_parent: dict[str, list[tuple[str, Path]]] = {k: [] for k in docks}
    for dock_id, entry in docks.items():
        if not isinstance(entry, dict) or not entry.get("path"):
            continue
        parent_id = entry.get("parent")
        related = parent_id in docks and not any(is_isolated(dock_path(reg, d)) for d in (dock_id, parent_id))
        if parent_id and related and ID_RE.fullmatch(dock_id):
            children_by_parent.setdefault(parent_id, []).append((dock_id, real_path(entry["path"])))

    targets: list[tuple[str, Path, str, dict[str, Path]]] = []
    seen_keys: set[str] = set()
    for parent_id, entry in docks.items():
        if not isinstance(entry, dict) or not entry.get("path"):
            continue
        p = real_path(entry["path"])
        pk = norm_key(p)
        seen_keys.add(pk)
        view_mode = entry.get("view", default_view)
        desired = {} if view_mode == "none" else {cid: cpath for cid, cpath in children_by_parent.get(parent_id, [])}
        targets.append((pk, p, view_mode, desired))

    for p in extra_parents or []:
        rp = real_path(p)
        pk = norm_key(rp)
        if pk not in seen_keys:
            targets.append((pk, rp, "none", {}))

    for pk, parent_path, view_mode, desired in targets:
        if not parent_path.is_dir():
            continue
        docks_dir = parent_path / "docks"
        if is_link(docks_dir):
            notes.append(f"refused symlinked docks/ dir at {display_path(docks_dir)}")
            continue

        # Clean up legacy in-repo metadata file if present from v0.1
        legacy_meta = docks_dir / ".agentdock-links.json"
        legacy_names: set[str] = set()
        if legacy_meta.is_file() and not legacy_meta.is_symlink():
            try:
                raw_legacy = json.loads(legacy_meta.read_text(encoding="utf-8-sig"))
                if isinstance(raw_legacy, list):
                    legacy_names = {
                        x for x in raw_legacy if isinstance(x, str) and ID_RE.fullmatch(x) and x not in WINDOWS_RESERVED
                    }
            except Exception:
                pass
            legacy_meta.unlink()

        prev_managed = {
            x
            for x in (managed_map.get(pk) or [])
            if isinstance(x, str) and ID_RE.fullmatch(x) and x not in WINDOWS_RESERVED
        } | legacy_names

        if not desired:
            if docks_dir.is_dir():
                for name in sorted(prev_managed):
                    item = docks_dir / name
                    if item.parent == docks_dir and is_link(item):
                        _remove_link(item)
                        notes.append(f"removed stale symlink {display_path(item)}")
            managed_map.pop(pk, None)
            continue

        docks_dir.mkdir(exist_ok=True)
        for name in sorted(prev_managed - set(desired)):
            item = docks_dir / name
            if item.parent == docks_dir and is_link(item):
                _remove_link(item)
                notes.append(f"removed stale symlink {display_path(item)}")

        new_managed: set[str] = set()
        strict = view_mode == "symlink"
        for cid, cpath in sorted(desired.items()):
            if not ID_RE.fullmatch(cid) or cid in WINDOWS_RESERVED:
                continue
            link = docks_dir / cid
            if link.parent != docks_dir:
                continue
            if is_link(link):
                if same_path(link, cpath):
                    new_managed.add(cid)
                    continue
                if cid not in prev_managed:
                    notes.append(f"skipped user-owned symlink {display_path(link)}")
                    continue
                _remove_link(link)
            elif link.exists():
                notes.append(f"skipped non-symlink {display_path(link)}")
                continue
            err = _create_dir_link(link, cpath, strict=strict)
            if err:
                notes.append(err)
            else:
                new_managed.add(cid)
                notes.append(f"linked {display_path(link)} -> {display_path(cpath)}")

        if new_managed:
            managed_map[pk] = sorted(new_managed)
        else:
            managed_map.pop(pk, None)
    return notes
