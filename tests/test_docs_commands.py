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


@pytest.mark.parametrize(("heading", "host", "target", "script"), [
    ("Staging", "nf-telemetry-staging", "staging", "deploy"),
    ("Production", "nf-telemetry", "production", "deploy:production"),
])
def test_worker_deploy_checks_and_migrates_its_own_database(
    heading: str, host: str, target: str, script: str,
) -> None:
    """Each environment has its own database, so each has its own check, migration and deploy."""
    text = (ROOT / "deploy/DEPLOY.md").read_text()
    section = re.search(rf"^### {heading}\n(.*?)(?=^##)", text, re.M | re.S)
    assert section, f"no {heading} deploy section"
    steps = re.findall(
        r"https://([\w-]+)\.seandavi\.workers\.dev/health/db|target=(\w+)|(run watch .*--exit-status)|npm run (deploy\S*?)\)",
        "\n".join(FENCE.findall(section[1])),
    )
    assert [next(filter(None, s)) for s in steps] == [
        host, target, 'run watch "${run##*/}" --exit-status', script,
    ]


def test_worker_rollbacks_name_a_version_and_cover_both_environments() -> None:
    """A bare `wrangler rollback` acts on production, whichever Worker is broken."""
    rollbacks = {
        command.strip()
        for doc in DOCS
        for command in re.findall(r"wrangler rollback([^\n)]*)", _code((ROOT / doc).read_text()))
    }
    assert rollbacks == {"<version-id> --env staging", "<version-id>"}
