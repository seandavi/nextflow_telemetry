"""The entry-point docs name only commands and links that exist (#591)."""
from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
DOCS = [
    "AGENTS.md", "README.md", "CONTRIBUTING.md", "cf/README.md", "cf/STATUS.md",
    "deploy/DEPLOY.md", "deploy/onclappc02/README.md",
]
FENCE = re.compile(r"^ *```.*?^ *```", re.M | re.S)


def _code(text: str) -> str:
    """Fenced blocks and inline spans, where a command can appear."""
    return "\n".join(FENCE.findall(text) + re.findall(r"`([^`\n]+)`", FENCE.sub("", text)))


def _anchors(path: Path) -> set[str]:
    """GitHub's heading anchors."""
    headings = re.findall(r"^#+ (.+)$", FENCE.sub("", path.read_text()), re.M)
    return {re.sub(r"[^\w\- ]", "", h.lower()).strip().replace(" ", "-") for h in headings}


@pytest.mark.parametrize("doc", DOCS)
def test_commands_exist(doc: str) -> None:
    code = _code((ROOT / doc).read_text())
    recipes = set(re.findall(r"^([a-z][\w-]*)(?! *:=).*:", (ROOT / "justfile").read_text(), re.M))
    # `just v2_url=$B v2-seed` sets a variable first.
    used = set(re.findall(r"\bjust (?:\w+=\S+ )?([a-z][\w-]*)(?![\w*-])", code))
    assert used <= recipes, f"no such just recipe: {sorted(used - recipes)}"

    scripts: set[str] = set()
    for package in ("cf", "frontend"):
        scripts |= set(json.loads((ROOT / package / "package.json").read_text())["scripts"])
    npm = set(re.findall(r"\bnpm run ([\w:-]+)", code))
    assert npm <= scripts, f"no such npm script: {sorted(npm - scripts)}"


@pytest.mark.parametrize("doc", DOCS)
def test_relative_links_resolve(doc: str) -> None:
    path = ROOT / doc
    broken = []
    for link in re.findall(r"\]\(([^)\s]+)\)", FENCE.sub("", path.read_text())):
        if "://" in link:
            continue
        target, _, anchor = link.partition("#")
        file = (path.parent / target).resolve() if target else path
        if not file.exists() or (anchor and file.suffix == ".md" and anchor not in _anchors(file)):
            broken.append(link)
    assert not broken
