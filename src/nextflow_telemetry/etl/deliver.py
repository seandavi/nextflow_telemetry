"""Scoped, time-limited deliverables (#302): one registration x some collections,
as wide TSVs a requester can open without the lake.

Not a release (ADR-0011): no DOI, not immutable, and it may be deleted (an R2
lifecycle rule on ``deliverables/`` expires it; the README states the date).
The build reads the v2 jobs API and ``cmgd-raw`` (``source``), plus, when the lake is
reachable, sample metadata from the pinned releases in ``lake.cmgd_meta``: cMD's
curation, and Olm's Microbiome Repo for samples cMD hasn't curated (``olm_*`` columns).
It never touches the lake's result tables, ``releases/`` or ``index.json``.

  <out>/<name>/<YYYY-MM-DD>/  index.html, README.md, METHODS.md, samples.tsv.gz,
                              coverage.tsv.gz, metaphlan_<profile>.tsv.gz,
                              [humann4_*.tsv.gz, baqlava_vgb.tsv.gz], MANIFEST.tsv,
                              MANIFEST.sha256, <name>-<date>.tar.gz

Every table is gzipped with mtime 0, so the same data rebuilds to the same sha256.

Gene families stay per-sample files on cmgd-raw, linked from samples.tsv and
index.html. ``--sync`` copies that folder to ``<remote>/deliverables/<name>/<date>/``.
"""
from __future__ import annotations

import csv
import gzip
import hashlib
import io
import json
import re
import shutil
import subprocess
import sys
import tarfile
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from html import escape
from pathlib import Path
from statistics import median
from typing import TextIO

import httpx

from . import engine, export, methods, parsers, publish, site, source
from .methods import md_table
from .specs import CAVEATS, CONTAINERS, DATABASES, DEFAULT_METAPHLAN_PROFILE, SPECS
from .v2 import Registration

PREFIX = "deliverables"
EXPIRY_DAYS = 90  # matches the proposed R2 lifecycle rule (monode terraform/apps/cmgd)
RUNNING = {"claimed", "submitted", "running"}
BAQLAVA_SUBPATH = "baqlava/{key}_BAQLaVa_profile.txt"
# cmgd-raw is public over HTTPS (monode#53); publish leaves its env var unset by default.
RAW_BASE = (publish.RAW_PUBLIC_BASE_URL or "https://cmgd-raw.cancerdatasci.org").rstrip("/")
RUN_URL = "https://cmgd.cancerdatasci.org/runs/{}"
# Host-dependent version strings that say nothing about comparability.
IGNORED_TOOLS = {"awscli"}
# Versions that name a pre-release (humann v4.0.0.alpha.2, baqlava v1.2.0-devel).
PRERELEASE = re.compile(r"alpha|beta|devel|rc\d|\da\d+$")
NOT_TOOLS = {"pipeline", "git_commit", "metaphlan_profile", "humann_bundle"}
# Columns that hold unassigned abundance, not a feature (HUMAnN).
UNASSIGNED = ("UNMAPPED", "UNINTEGRATED", "UNGROUPED")
# cMD curation fields put first in samples.tsv when present; the rest follow sorted.
FIRST_FIELDS = ("study_condition", "disease", "age_years", "age_category", "sex",
                "country", "subject_id", "body_site")
QC_COLUMNS = ("reads_raw", "reads_decontaminated", "reads_surviving_fraction",
              "pipeline_version", "git_commit")
SAMPLE_COLUMNS = ("readset_id", "run_accessions", "collection", *QC_COLUMNS,
                  "qc_low_feature_tables", "qc_empty_tables", "git_revision", "run_name",
                  "run_started", "completed_at", "run_url", "raw_url", "genefamilies_url")
LOW_FEATURE_LIST = 20  # samples the low-feature caveat names; all are in samples.tsv.gz
# Olm's Microbiome Repo per-sample fields (CC-BY-4.0), for samples with no cMD curation.
OLM_FIELDS = ("health_condition", "health_condition_detail", "age_category",
              "age_at_collection_days", "sex", "country", "antibiotic_exposure", "subject_id",
              "timepoint_label")
REGISTRY_ACCEPT = ", ".join((
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json"))


@dataclass(frozen=True)
class Output:
    file: str
    subpath: str  # relative to the sample's publish prefix; {key} = the sample key
    parser: Callable[[bytes], Iterator[dict]]
    feature: str
    value: str
    doc: str


def _relab(parser: Callable[[bytes], Iterator[dict]]) -> Callable[[bytes], Iterator[dict]]:
    """``parser``'s community totals rescaled to sum to 1 per sample, as
    ``humann_renorm_table --units relab`` does (UNMAPPED etc. in the denominator)."""
    def parse(raw: bytes) -> Iterator[dict]:
        rows = [r for r in parser(raw) if r.get("stratum") is None]
        total = sum(r["abundance"] for r in rows) or 1.0
        return iter([{**r, "abundance": r["abundance"] / total} for r in rows])
    return parse


def outputs(reg: Registration) -> list[Output]:
    """The wide tables a registration can produce: the main MetaPhlAn pass (full
    reads), the HUMAnN pathway tables from its specs (raw and relative), HUMAnN 4
    reactions, and BAQLaVa. A table is only written when some sample has the file."""
    profile = reg.params.get("metaphlan_profile", DEFAULT_METAPHLAN_PROFILE)
    out = []
    for s in SPECS[(reg.workflow_id, reg.version)]:
        if s.table == "taxonomic_profile_metaphlan" and s.branched:
            out.append(Output(
                f"metaphlan_{profile}.tsv.gz", f"full_data/{s.subpath}", s.parser, "clade_name",
                "relative_abundance",
                f"MetaPhlAn relative abundance in percent ({profile}, all quality-controlled "
                "reads, main pass), as reported (`rel_ab_w_read_stats`, not renormalized). "
                "Columns are clade names exactly as MetaPhlAn reports them: full lineages at "
                "every rank, so don't sum across ranks; pick one (e.g. species: `s__` without "
                "`t__`) and treat it as compositional."))
        elif s.table in ("humann_pathabundance", "humann_pathcoverage"):
            bundle = s.tags["humann_bundle"]
            kind = s.table.removeprefix("humann_")
            stem = f"{bundle.split('.')[0]}_{kind}"
            totals = ("Community totals only: the per-taxon strata (`FEATURE|s__…`) are "
                      "dropped; each sample's stratified tables are under its `raw_url`.")
            out.append(Output(
                f"{stem}.tsv.gz", s.subpath, s.parser, "pathway",
                "abundance" if kind == "pathabundance" else "coverage",
                f"HUMAnN {kind} ({bundle}), MetaCyc pathways in HUMAnN's native units, "
                "unnormalized: values scale with sequencing depth, so normalize before "
                f"comparing samples. {totals} UNMAPPED (reads matching no gene family) and "
                "UNINTEGRATED (gene families in no pathway) are kept as columns."))
            if kind == "pathabundance":
                out.append(Output(
                    f"{stem}_relab.tsv.gz", s.subpath.replace(".tsv.gz", "_relab_unstratified.tsv.gz"),
                    s.parser, "pathway", "abundance",
                    f"The pipeline's relative-abundance version of `{stem}.tsv.gz` "
                    "(`humann_renorm_table --units relab`): each row sums to 1 including "
                    "UNMAPPED and UNINTEGRATED; drop those and rescale for pathway-only "
                    f"proportions. {totals}"))
            if kind == "pathabundance" and bundle.startswith("humann4"):
                sub = f"humann/{bundle}/out_3_reactions_unstratified.tsv.gz"
                doc = (f"HUMAnN reactions ({bundle}): gene families grouped into reactions "
                       f"with the utility mapping. {totals}")
                out.append(Output(
                    f"{stem.removesuffix('_pathabundance')}_reactions.tsv.gz", sub,
                    parsers.parse_humann_reactions, "reaction", "abundance",
                    f"{doc} Native units, unnormalized. UNMAPPED (reads matching no gene "
                    "family) and UNGROUPED (gene families in no reaction) are kept as columns."))
                out.append(Output(
                    f"{stem.removesuffix('_pathabundance')}_reactions_relab.tsv.gz", sub,
                    _relab(parsers.parse_humann_reactions), "reaction", "abundance",
                    f"{doc} Rescaled here to sum to 1 per sample including UNMAPPED and "
                    "UNGROUPED (the pipeline writes no relab reactions table), as "
                    "`humann_renorm_table --units relab` does."))
    out.append(Output(
        "baqlava_vgb.tsv.gz", BAQLAVA_SUBPATH, parsers.parse_baqlava_profile, "vgb", "abundance",
        "BAQLaVa abundance in RPK (reads per kilobase) per viral genome bin (VGB): the "
        "total line, which is the larger of the nucleotide and translated estimates, not "
        "their sum; unnormalized. Input is only the reads HUMAnN's nucleotide search left "
        "unaligned, so reads in bacterial pangenomes (prophages included) aren't counted. "
        "Each VGB's species and taxonomy are in the per-sample profile under `raw_url`."))
    return out


def coverage(items: Iterable[dict], collections: Sequence[str],
             delivered: set[str]) -> list[dict]:
    """Per collection: registered (all jobs of the registration in it), completed,
    delivered (completed with outputs found in cmgd-raw), dead_lettered (status
    failed), pending and running (claimed/submitted/running)."""
    rows: dict[str, Counter] = {c: Counter() for c in collections}
    for i in items:
        for c in set(i.get("collections") or ()) & rows.keys():
            n, st = rows[c], i["status"]
            n["registered"] += 1
            n["dead_lettered" if st == "failed" else "running" if st in RUNNING else st] += 1
            n["delivered"] += _key(i) in delivered
    cols = ("registered", "completed", "delivered", "dead_lettered", "pending", "running")
    return [{"collection": c, **{k: rows[c][k] for k in cols}} for c in collections]


def wide(profiles: dict[str, dict[str, float]]) -> tuple[list[str], list[list]]:
    """samples x features: one row per sample (sorted), one column per feature
    seen in any sample (sorted), 0 where a sample doesn't report it."""
    features = sorted({f for p in profiles.values() for f in p})
    return (["readset_id", *features],
            [[k, *(profiles[k].get(f, 0) for f in features)] for k in sorted(profiles)])


def write_tsv(path: Path, header: Sequence[str], rows: Iterable[Sequence]) -> None:
    """A TSV, gzipped with mtime 0 (reproducible bytes) when ``path`` ends in ``.gz``."""
    with path.open("wb") as raw:
        gz = gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) if path.suffix == ".gz" else None
        with io.TextIOWrapper(gz or raw, encoding="utf-8", newline="") as f:
            w = csv.writer(f, delimiter="\t", lineterminator="\n")
            w.writerow(header)
            w.writerows(["" if v is None else v for v in r] for r in rows)


def read_text(p: Path) -> TextIO:
    return gzip.open(p, "rt") if p.suffix == ".gz" else p.open()


def versions(manifests: Iterable[dict]) -> dict[str, Counter]:
    """tool -> Counter(version -> samples), from each sample's manifest.json:
    the pipeline version and commit, the MetaPhlAn profile / HUMAnN bundle, and
    every ``software_versions`` entry."""
    out: dict[str, Counter] = defaultdict(Counter)
    for m in manifests:
        prov, params = m.get("provenance") or {}, m.get("parameters") or {}
        for tool, v in {"pipeline": prov.get("pipeline_version"),
                        "git_commit": prov.get("git_commit"),
                        "metaphlan_profile": params.get("metaphlan_profile"),
                        "humann_bundle": params.get("humann_bundle"),
                        **(m.get("software_versions") or {})}.items():
            if v and tool not in IGNORED_TOOLS:
                out[tool][str(v)] += 1
    return dict(out)


def table_notes(header: Sequence[str], rows: Sequence[Sequence]) -> str:
    """What a built table says about itself: whether MetaPhlAn wrote an
    UNCLASSIFIED row, and the share of each HUMAnN unassigned column."""
    notes = []
    if any(h.startswith("k__") for h in header):
        notes.append(
            "Includes UNCLASSIFIED (the unknown fraction), so each rank sums to about 100 with "
            "it." if "UNCLASSIFIED" in header else
            "MetaPhlAn wrote no UNCLASSIFIED row for these samples, so each rank sums to about "
            "100 over the clades it could place; the unknown fraction is not represented.")
    for col in UNASSIGNED:
        if col in header:
            i = header.index(col)
            share = [r[i] / s * 100 for r in rows if (s := sum(r[1:]))]
            if share:
                notes.append(f"{col} is {min(share):.1f}–{max(share):.1f}% of the row total here.")
    return " ".join(notes)


@dataclass(frozen=True)
class FeatureFlags:
    """samples.tsv's per-sample table flags (``feature_flags``)."""
    low: dict[str, list[str]]  # sample -> tables: ``qc_low_feature_tables``
    empty: dict[str, list[str]]  # sample -> tables: ``qc_empty_tables``
    # table -> collection -> (low samples, the collection's median); only where some are low
    low_by_collection: dict[str, dict[str, tuple[int, float]]]


def feature_flags(tables: dict[str, tuple[list[str], list[list]]],
                  collections: dict[str, list[str]]) -> FeatureFlags:
    """Per sample, the tables where its row is empty (all zero) and those where it
    reports fewer than half the non-zero columns of the median sample of its own
    collection (``collections``: sample -> its collections); a sample in several is
    low when it is low in any. Empty rows count neither as low nor towards a median.
    Relab tables are checked for empty rows (the pathway one is a file of its own) but
    not for low ones: same non-zero features as the raw one. A sample with no row in a
    table had no output file, and gets neither flag for it."""
    low: dict[str, list[str]] = defaultdict(list)
    empty: dict[str, list[str]] = defaultdict(list)
    by: dict[str, dict[str, tuple[int, float]]] = defaultdict(dict)
    for f, (_, rows) in tables.items():
        counts: dict[str, dict[str, int]] = defaultdict(dict)  # collection -> sample -> n
        for r in rows:
            if n := sum(1 for v in r[1:] if v):
                for c in collections[r[0]]:
                    counts[c][r[0]] = n
            else:
                empty[r[0]].append(f)
        if "_relab" in f:
            continue
        flagged: set[str] = set()
        for c, ns in sorted(counts.items()):
            mid = median(ns.values())
            if few := {k for k, n in ns.items() if n < 0.5 * mid}:
                by[f][c] = (len(few), mid)
                flagged |= few
        for k in flagged:
            low[k].append(f)
    return FeatureFlags(dict(low), dict(empty), dict(by))


def caveats(reg: Registration, vers: dict[str, Counter], expires: date,
            flags: FeatureFlags) -> list[str]:
    """The registration's hand-written CAVEATS, first because they say which tables are
    wrong, then the generated ones (pre-release tools, mixed versions, samples with few
    features or empty tables: ``feature_flags``) and the expiry."""
    out = list(CAVEATS.get((reg.workflow_id, reg.version), []))
    pre = sorted(f"{t} {v}" for t, c in vers.items() if t not in NOT_TOOLS
                 and not t.endswith("_image") for v in c if PRERELEASE.search(v))
    if pre:
        out.append(f"**Pre-release tools:** {', '.join(pre)}. Their outputs may change in final "
                   "releases; don't compare them directly with other versions.")
    mixed = sorted(t for t, c in vers.items() if len(c) > 1)
    if mixed:
        out.append(f"**Mixed versions:** {', '.join(f'{t} {methods.joined(vers[t])}' for t in mixed)}.")
    if low := flags.low:
        multi = sorted(k for k, fs in low.items() if len(fs) > 1)
        named = ", ".join(f"{k} ({', '.join(f'`{f}`' for f in low[k])})"
                          for k in multi[:LOW_FEATURE_LIST])
        more = f" and {len(multi) - LOW_FEATURE_LIST} more" if len(multi) > LOW_FEATURE_LIST else ""
        out.append(
            "**Few features:** samples reporting fewer than half the non-zero columns of the "
            "median sample in their own collection: "
            + "; ".join(f"`{f}`: " + ", ".join(f"{n} in {c} (median {mid:g})"
                                              for c, (n, mid) in by.items())
                        for f, by in flags.low_by_collection.items()) +
            ". Usually shallow or low-diversity samples rather than failures; each sample's "
            "flagged tables are in `samples.tsv.gz` (`qc_low_feature_tables`). "
            + (f"Flagged in two or more tables: {named}{more}; check these before analysis."
               if multi else "No sample is flagged in more than one table."))
    if flags.empty:
        per = Counter(f for fs in flags.empty.values() for f in fs)
        out.append(
            "**Empty tables:** samples whose row is present but all zero: "
            + "; ".join(f"{n} in `{f}`" for f, n in per.items()) +
            ". The sample's output file exists but reports nothing above zero (a sample "
            "without the file has no row at all). Their tables are in `samples.tsv.gz` "
            "(`qc_empty_tables`); they are left out of the few-features medians and not "
            "counted as low.")
    out.append(f"**Not a release.** No DOI; expires on {expires}. For a permanent record cite a "
               "curatedMetagenomicData release once one covers these samples.")
    return out


def digest(image: str) -> str | None:
    """The digest a registry serves for an image tag today (anonymous pull token
    when it asks for one), or None on any failure. ponytail: a tag can move after
    the run; cMN#129 has the pipeline record the digest that ran."""
    try:
        host, _, rest = image.removeprefix("docker://").partition("/")
        repo, _, tag = rest.rpartition(":")
        url = f"https://{host}/v2/{repo}/manifests/{tag}"
        with httpx.Client(timeout=20) as c:
            r = c.head(url, headers={"Accept": REGISTRY_ACCEPT})
            if r.status_code == 401:
                auth = dict(re.findall(r'(\w+)="([^"]*)"', r.headers["www-authenticate"]))
                token = c.get(auth.pop("realm"), params=auth).json()["token"]
                r = c.head(url, headers={"Accept": REGISTRY_ACCEPT,
                                         "Authorization": f"Bearer {token}"})
            r.raise_for_status()
            return r.headers["docker-content-digest"]
    except Exception:  # noqa: BLE001 -- "not recorded" beats failing the build
        return None


def containers(reg: Registration, manifests: Sequence[dict], today: date) -> list[list[str]]:
    """[steps, image, digest] per image: the manifest's base image and
    ``software_versions.*_image``, plus the registration's CONTAINERS."""
    steps: dict[str, list[str]] = defaultdict(list)
    for m in manifests:
        base = (m.get("provenance") or {}).get("container")
        if base:
            steps[base.removeprefix("docker://")].append("base image (read download, QC, KneadData)")
        for k, v in (m.get("software_versions") or {}).items():
            if k.endswith("_image") and v:
                steps[v.removeprefix("docker://")].append(k.removesuffix("_image"))
    for step, image in CONTAINERS.get((reg.workflow_id, reg.version), {}).items():
        steps[image].append(step)
    out = []
    for image, s in sorted(steps.items()):
        d = digest(image)
        out.append([", ".join(dict.fromkeys(s)), image,
                    f"{d} (tag resolved on {today})" if d else "not recorded"])
    return out


def sample_summary(samples: Sequence[dict], cov: list[dict]) -> list[list[str]]:
    """README's and index.html's stand-in for a per-sample table, so their size
    doesn't grow with the sample count (Markdown cells)."""
    reads = [float(s["reads_decontaminated"]) for s in samples if s.get("reads_decontaminated")]
    revs = Counter(str(s.get("pipeline_version") or "unknown") for s in samples)
    low, empty = (sum(1 for s in samples if s.get(c))
                  for c in ("qc_low_feature_tables", "qc_empty_tables"))
    return [
        ["samples", f"{len(samples)} delivered, one row each in `samples.tsv.gz`"],
        ["per collection (delivered / completed / registered)",
         "; ".join(f"{c['collection']} {c['delivered']} / {c['completed']} / {c['registered']}"
                   for c in cov)],
        ["reads after QC and host removal",
         f"median {median(reads) / 1e6:.1f} million (range {min(reads) / 1e6:.1f}–"
         f"{max(reads) / 1e6:.1f} million)" if reads else "not recorded"],
        ["pipeline version", methods.joined(revs) if revs else "–"],
        ["few-features flag", f"{low} samples (`qc_low_feature_tables`; see Caveats)"],
        ["empty-tables flag", f"{empty} samples (`qc_empty_tables`; see Caveats)"],
    ]


def readme(name: str, today: date, reg: Registration, cov: list[dict],
           vers: dict[str, Counter], files: list[tuple[str, str]],
           meta: Metadata, notes: Sequence[str] = (), samples: Sequence[dict] = ()) -> str:
    expires = today + timedelta(days=EXPIRY_DAYS)
    mixed = sorted(t for t, c in vers.items() if len(c) > 1)
    comparability = (
        f"**Mixed versions:** {', '.join(mixed)} differ between samples (see the table). "
        "Check that a difference matters for your analysis before pooling those samples."
        if mixed else
        "Every delivered sample ran the same pipeline commit, tools and reference databases, "
        "so the samples are directly comparable with each other.")
    dbs = DATABASES.get((reg.workflow_id, reg.version))
    cmd_src, olm_src = meta.sources.get("cmd"), meta.sources.get("olm") if meta.olm else None
    cmd = (f"cMD curation commit {cmd_src['release']} (the pinned release in "
           f"`lake.cmgd_meta`, lake snapshot {meta.snapshot})" if cmd_src else
           "**not included**: the metadata store was unreachable when this was built, or "
           "had no pinned cMD release")
    olm_cite = methods.olm_citation(olm_src) if olm_src else ""
    olm = (f"""
- `olm_*` columns ({len(meta.olm)} samples without cMD curation): Olm's Microbiome Repo
  values, release `{olm_src['release']}` (the pinned release in `lake.cmgd_meta`, lake
  snapshot {meta.snapshot}), matched on BioSample or run. Each field has
  `__confidence` and `__route` columns, as Olm gives them; `;` joins several values.
  Source: {olm_cite}.
  Data package {olm_src['url']}, sha256 `{olm_src['sha256']}`.""" if olm_src else "")
    return f"""# curatedMetagenomicData deliverable: {name} ({today})

**This is not a release.** It has no DOI, it is not immutable and it **may be
deleted**: it expires on **{expires}** ({EXPIRY_DAYS} days after it was built). For
citable, durable data use the releases at {publish.PUBLIC_BASE_URL}/.

`METHODS.md` has paste-ready Methods text, how to read each table and what to cite.

## Scope

- Registration: `{reg.workflow_id}/{reg.version}` (registration id {reg.pk})
- Pipeline: {reg.repository_url or 'curatedMetagenomicsNextflow'}; the registration's current
  revision is `{reg.revision or 'unknown'}`, but each sample's own revision is in `samples.tsv.gz`
  (`pipeline_version`, `git_commit`) and the Versions table below.
- Collections: {', '.join(c['collection'] for c in cov)}
- Samples: completed jobs only; `coverage.tsv.gz` says how many of each collection that is.

{md_table(list(cov[0]), [list(c.values()) for c in cov]) if cov else ''}

## Samples

{md_table(["", ""], sample_summary(samples, cov))}

Per-sample runs, read counts, links and metadata are in `samples.tsv.gz`; file
checksums and dimensions in `MANIFEST.tsv`.

## Versions

Read from each delivered sample's `manifest.json` (number of samples per version):

{md_table(["tool", "version (samples)"],
          [[t, "; ".join(f"{v} ({n})" for v, n in sorted(c.items()))] for t, c in sorted(vers.items())])}

Reference databases pinned for the registration: {', '.join(f'{k} `{v}`' for k, v in dbs.items()) if dbs else 'not recorded'}.

## Comparability

{comparability} Results from other registrations (other MetaPhlAn databases, HUMAnN
bundles or pipeline versions) are not directly comparable with these.

## Caveats

{chr(10).join(f"{i}. {c}" for i, c in enumerate(notes, 1)) or 'None recorded.'}

## Files

{md_table(["file", "contents"], files)}

Every table is a gzipped TSV (`.tsv.gz`, tab-separated with a header row; `zcat` it, or
read it directly with R or pandas). The profile tables are samples x features: one row
per sample (`readset_id`), one column per feature.

## Columns of samples.tsv.gz

- `readset_id`: the sample's readset id (RS.…), the row key of every table here.
- `run_accessions`: semicolon-separated SRA/ENA runs the sample was built from.
- `collection`: the requested collection(s) (study) the sample belongs to.
- `reads_raw`, `reads_decontaminated`, `reads_surviving_fraction`: reads before and
  after host decontamination, and their ratio.
- `qc_low_feature_tables`: comma-separated tables in which the sample reports fewer than
  half the non-zero columns of the median sample in its own collection (in any of them,
  if it belongs to several); blank when none. `_relab` tables aren't checked for this.
- `qc_empty_tables`: comma-separated tables in which the sample's row is present but all
  zero; blank when none. These rows are left out of the medians and aren't repeated in
  `qc_low_feature_tables`. A sample missing from a table had no output file and isn't listed.
- `pipeline_version`, `git_commit`, `git_revision`: the pipeline that produced the sample.
- `run_name`, `run_started`, `completed_at`, `run_url`: the Nextflow run, when it started,
  when the job completed, and its page on the dashboard.
- `raw_url`: the sample's folder on cmgd-raw (every per-sample output; not listable, so
  append a path such as `manifest.json`). `genefamilies_url`: its HUMAnN gene families,
  unstratified (`_relab_unstratified`, `_stratified` and `_cpm` siblings sit next to it).
- Every further column is a curatedMetagenomicData curation field, named and valued
  exactly as the curation sheet gives it (several values are `;`-joined), except
  `age_years`: one age in years, from the sheet's `age` and its unit, else its
  `age_years`, and empty when neither is a number. Source:
  {cmd}.{olm}

## coverage.tsv.gz

`registered`: jobs of this registration in the collection; `completed`: finished;
`delivered`: completed and found in the output store (only these are in the tables);
`dead_lettered`: failed past their retry budget; `pending`: not started; `running`:
claimed, submitted or running.

## How to cite

{publish.CITATION["cmgd"]}
{f"{chr(10)}For the `olm_*` columns: {olm_cite}.{chr(10)}" if olm_src else ""}
Cite the tools too: `METHODS.md` section 5.
"""


def _inline(md: str) -> str:
    """The Markdown this module writes (**bold**, `code`) as HTML."""
    s = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", escape(md, quote=False))
    return re.sub(r"`(.+?)`", r"<code>\1</code>", s)


def index_html(name: str, today: date, reg: Registration, cov: list[dict], d: Path,
               files: list[tuple[str, str]], paragraphs: Sequence[str],
               vers: dict[str, Counter], conts: list[list[str]], notes: Sequence[str],
               samples: list[dict]) -> str:
    """The landing page: the README's and METHODS' content, every file linked
    explicitly (cmgd-public can't be listed) and a summary of the samples; the
    per-sample run/raw links are in samples.tsv.gz, so the page stays small."""
    expires = today + timedelta(days=EXPIRY_DAYS)
    dbs = DATABASES.get((reg.workflow_id, reg.version)) or {}

    def link(url: str | None, text: str) -> str:
        return f'<a href="{escape(url)}">{escape(text)}</a>' if url else "–"

    body = [
        f'<header class="top"><div class="crumbs">curatedMetagenomicData deliverable</div>'
        f'<h1>{escape(name)} ({today})</h1>'
        f'<p class="lede">Registration <code>{escape(reg.workflow_id)}/{escape(reg.version)}'
        f'</code>, {len(samples)} samples from {escape(", ".join(c["collection"] for c in cov))}.'
        "</p></header>",
        f'<p class="note"><b>Not a release.</b> No DOI, not immutable, and it expires on '
        f'<b>{expires}</b>. For citable data use the <a href="{publish.PUBLIC_BASE_URL}/">'
        "releases</a>.</p>",
        "<h2>Files</h2>",
        site._table(["file", "size", "contents"],
                    [[link(f, f), site._size((d / f).stat().st_size if (d / f).exists() else None),
                      _inline(doc)] for f, doc in files], num={1}),
        "<h2>Coverage</h2>",
        site._table(list(cov[0]), [[escape(str(v)) for v in c.values()] for c in cov],
                    num=set(range(1, len(cov[0])))) if cov else "",
        "<h2>Methods text</h2>",
        *(f"<blockquote><p>{_inline(p)}</p></blockquote>" for p in paragraphs),
        "<h2>Software</h2>",
        site._table(["tool", "version (samples)"],
                    [[escape(t), escape(methods.joined(c))] for t, c in sorted(vers.items())]),
        "<h3>Containers</h3>",
        site._table(["step", "image", "digest"], [[escape(v) for v in r] for r in conts]),
        "<h3>Reference databases</h3>",
        site._table(["database", "version"], [[escape(k), escape(v)] for k, v in dbs.items()])
        if dbs else "<p>Not recorded for this registration.</p>",
        "<h2>Caveats</h2>",
        "<ol>" + "".join(f"<li>{_inline(c)}</li>" for c in notes) + "</ol>",
        "<h2>Samples</h2>",
        site._table(["", ""], [[_inline(k), _inline(v)] for k, v in sample_summary(samples, cov)]),
        f"<p>Per-sample runs, read counts, run and cmgd-raw links and metadata: "
        f"{link('samples.tsv.gz', 'samples.tsv.gz')}. Checksums and dimensions: "
        f"{link('MANIFEST.tsv', 'MANIFEST.tsv')}.</p>",
        "<h2>How to cite</h2>",
        site._table(["tool / database", "citation"],
                    [[escape(n), escape(c)] for n, c in methods.citations(vers)]),
    ]
    return site.PAGE.substitute(title=escape(f"{name} deliverable"),
                                description=escape(f"cMD deliverable {name}, {today}"),
                                body="\n".join(body), root="../../..")


def write_manifest(d: Path, name: str, today: date) -> None:
    """``MANIFEST.tsv`` (file, bytes, sha256, rows, cols; rows exclude the header,
    cols include ``readset_id``, counted inside a ``.tsv.gz``; blank for non-TSVs;
    bytes and sha256 are of the file as shipped) and ``MANIFEST.sha256``
    (``sha256sum -c`` format) over every file, then ``<name>-<date>.tar.gz`` of
    them all, manifests included."""
    skip = {"MANIFEST.sha256", "MANIFEST.tsv"}
    files = sorted(p for p in d.iterdir() if p.is_file() and p.name not in skip
                   and not p.name.endswith(".tar.gz"))

    def sha(p: Path) -> str:
        with p.open("rb") as f:
            return hashlib.file_digest(f, "sha256").hexdigest()

    rows = []
    for p in files:
        n = c = None
        if p.name.endswith((".tsv", ".tsv.gz")):
            with read_text(p) as f:
                c = f.readline().count("\t") + 1
                n = sum(1 for _ in f)
        rows.append([p.name, p.stat().st_size, sha(p), n, c])
    write_tsv(d / "MANIFEST.tsv", ["file", "bytes", "sha256", "rows", "cols"], rows)
    files = sorted([*files, d / "MANIFEST.tsv"])
    (d / "MANIFEST.sha256").write_text("".join(f"{sha(p)}  {p.name}\n" for p in files))
    with tarfile.open(d / f"{name}-{today}.tar.gz", "w:gz") as t:
        for p in [*files, d / "MANIFEST.sha256"]:
            t.add(p, arcname=f"{name}-{today}/{p.name}")


def _key(item: dict) -> str:
    # ponytail: deliverables key on the readset id (2.3.0+ registrations); a 2.2.1
    # job without one falls back to its md5 sample_key.
    return item.get("readset_id") or item["sample_key"]


def _collect(reg: Registration, item: dict, outs: list[Output]):
    """(manifest bytes, {file: {feature: value}}, prefix) for one sample; None if
    unpublished. Each subpath is fetched once (a relab table reuses its source)."""
    prefix = source.locate(reg.workflow_id, reg.version, item["sample_key"])
    manifest = source.fetch(prefix, "manifest.json") if prefix else None
    if prefix is None or manifest is None:
        return None
    fetched: dict[str, bytes | None] = {}
    profiles = {}
    for o in outs:
        sub = o.subpath.format(key=item["sample_key"])
        if sub not in fetched:
            fetched[sub] = source.fetch(prefix, sub)
        if data := fetched[sub]:  # HUMAnN strata are dropped: community totals only
            profiles[o.file] = {r[o.feature]: r[o.value] for r in o.parser(data)
                                if r.get("stratum") is None}
    return manifest, profiles, prefix


@dataclass(frozen=True)
class Metadata:
    """Sample metadata read from ``lake.cmgd_meta`` at one snapshot. ``sources``: the
    pinned ``source_releases`` row per source the values came from."""
    cmd: dict[str, dict[str, set]] = field(default_factory=dict)
    olm: dict[str, dict[str, str]] = field(default_factory=dict)
    sources: dict[str, dict] = field(default_factory=dict)
    snapshot: int | None = None


def metadata(samples: list[tuple[str, str, str | None, str | None]], olm: bool = False) -> Metadata:
    """Metadata per sample (``samples``: (study_name, readset_id, ';'-joined runs,
    BioSample)) from the pinned source releases, as a release reads them (``publish``):
    cMD curation with its ``sample_metadata_cmd`` query and, with ``olm``, Olm's values
    for the samples cMD hasn't curated. Metadata is optional here: a source without a
    pin, or an Olm read that fails, is left out with a warning, and everything is when
    the lake isn't reachable."""
    try:
        from cdsci.lake import lake_connect  # type: ignore[import-untyped]

        con = lake_connect(read_only=True)
        try:
            sid = con.sql("SELECT max(snapshot_id) FROM lake.snapshots()").fetchone()[0]
            sources = {r["source"]: r for r in publish._source_releases(con, sid)}
            cmd: dict[str, dict[str, set]] = defaultdict(lambda: defaultdict(set))
            if "cmd" in sources:
                con.execute("CREATE TEMP TABLE deliver_samples "
                            "(study_name VARCHAR, sample_key VARCHAR, readset_id VARCHAR)")
                con.executemany("INSERT INTO deliver_samples VALUES (?, ?, ?)",
                                [(study, k, k) for study, k, _, _ in samples])
                sql = publish._meta_select(publish.META_TABLES["sample_metadata_cmd"][1], sid,
                                           "deliver_samples")
                # As the sheet has it, but one age in years: the view's pick of `age` and `age_years`.
                for key, name, value in con.sql(
                        "SELECT sample_key, if(field = 'age_years', field, source_field), "
                        f"if(field = 'age_years', value, value_raw) FROM ({sql})").fetchall():
                    if value not in (None, ""):
                        cmd[key][name].add(value)
                    elif name == "age_years":
                        cmd[key].setdefault(name, set())  # empty cell, not a lost column
            else:
                print("warning: no cMD metadata (no pinned release in lake.cmgd_meta)",
                      file=sys.stderr)
            olm_values: dict[str, dict[str, str]] = {}
            if olm and "olm" in sources:
                try:
                    olm_values = olm_metadata(
                        con, sid, sources["olm"]["release"],
                        [(k, runs, bs) for _, k, runs, bs in samples if k not in cmd])
                except Exception as e:  # noqa: BLE001 -- keep the cMD values already read
                    print(f"warning: no Olm metadata (lake.cmgd_meta: {e})", file=sys.stderr)
            elif olm:
                print("warning: no Olm metadata (no pinned release in lake.cmgd_meta)",
                      file=sys.stderr)
        finally:
            con.close()
    except Exception as e:  # noqa: BLE001 -- any lake failure means "no metadata"
        print(f"warning: samples.tsv has no sample metadata (lake.cmgd_meta: {e})",
              file=sys.stderr)
        return Metadata()
    return Metadata(cmd, olm_values, sources, sid)


def olm_metadata(con, sid: int, release: str,
                 samples: list[tuple[str, str | None, str | None]]) -> dict[str, dict[str, str]]:
    """One Olm release's wide-table values per sample (``samples``: (key, ';'-joined
    runs, BioSample)), as ``olm_<field>``, ``olm_<field>__confidence`` and
    ``olm_<field>__route`` columns. Olm keys a row by its BioSample, or by its run when
    it has none, so a sample matches on either. Rows Olm has retired are left out, as
    in ``olm_sample_values``."""
    want = [(k, a) for k, runs, bs in samples for a in {*(runs or "").split(";"), bs} if a]
    if not want:
        return {}
    wide_at = publish._meta_at("olm_samples_wide", sid)
    have = {r[0] for r in con.execute(f"DESCRIBE SELECT * FROM {wide_at}").fetchall()}
    cols = [c for f in OLM_FIELDS for c in (f, f"{f}__confidence", f"{f}__route") if c in have]
    con.execute("CREATE TEMP TABLE want (key VARCHAR, olm_key VARCHAR)")
    con.executemany("INSERT INTO want VALUES (?, ?)", want)
    sel = ", ".join(f'string_agg(DISTINCT w."{c}"::VARCHAR, \';\' ORDER BY w."{c}"::VARCHAR)'
                    for c in cols)
    rows = con.execute(f"SELECT want.key, {sel} FROM want JOIN {wide_at} w "
                       "ON w.sample_key = want.olm_key WHERE w.release = ? "
                       "AND w.release_retired IS NULL GROUP BY want.key", [release]).fetchall()
    out = {r[0]: {f"olm_{c}": v for c, v in zip(cols, r[1:]) if v is not None} for r in rows}
    return {k: v for k, v in out.items() if v}


def _links(reg: Registration, item: dict, prefix: str, manifest: dict) -> dict:
    """samples.tsv's run and cmgd-raw columns for one sample."""
    prov = manifest.get("provenance") or {}
    raw = (f"{RAW_BASE}{prefix.removeprefix('r2:cmgd-raw')}/"
           if prefix.startswith("r2:cmgd-raw/") else None)
    gf = next((s.subpath for s in SPECS[(reg.workflow_id, reg.version)]
               if s.table == publish.GENEFAMILY_FILES_TABLE), None)
    return {"git_revision": prov.get("git_revision"), "run_name": prov.get("run_name"),
            "run_started": prov.get("start_time"), "completed_at": item.get("completed_at"),
            "run_url": RUN_URL.format(prov["run_name"]) if prov.get("run_name") else None,
            "raw_url": raw,
            "genefamilies_url": (f"{raw}{gf.replace('.tsv.gz', '_unstratified.tsv.gz')}"
                                 if raw and gf else None)}


def build(reg: Registration, items: list[dict], collections: Sequence[str], name: str,
          out: Path | str, today: date | None = None, olm: bool = False) -> Path:
    """Write the deliverable into ``<out>/<name>/<date>/`` (replacing a same-day
    build) and return that directory. ``olm`` adds Olm's metadata for samples without
    cMD curation."""
    for n in (name, *collections):
        if not export.SAFE_NAME.match(n):
            raise ValueError(f"bad name {n!r}")
    today = today or date.today()
    expires = today + timedelta(days=EXPIRY_DAYS)
    d = Path(out) / name / today.isoformat()
    if d.exists():
        shutil.rmtree(d)
    d.mkdir(parents=True)

    wanted = set(collections)
    picked = [i for i in items
              if i["status"] == "completed" and wanted & set(i.get("collections") or ())]
    outs = outputs(reg)
    with ThreadPoolExecutor(engine.FETCH_WORKERS) as pool:
        got = {_key(i): (i, r) for i, r in zip(picked, pool.map(lambda i: _collect(reg, i, outs),
                                                               picked)) if r}

    files, tables = [], {}
    for o in outs:
        profiles = {k: r[1][o.file] for k, (_, r) in got.items() if o.file in r[1]}
        if not profiles:
            if got and (o.file != "baqlava_vgb.tsv.gz" or reg.params.get("skip_baqlava") is False):
                print(f"warning: no sample has {o.subpath}; {o.file} not written",
                      file=sys.stderr)
            continue
        header, rows = tables[o.file] = wide(profiles)
        write_tsv(d / o.file, header, rows)
        files.append((o.file, f"{o.doc} {table_notes(header, rows)} {len(profiles)} samples."
                      .replace("  ", " ")))

    in_scope = {k: sorted(wanted & set(i["collections"])) for k, (i, _) in got.items()}
    meta = metadata([(in_scope[k][0], k, i.get("ncbi_accession"), i.get("biosample_id"))
                     for k, (i, _) in got.items()], olm)
    fields = sorted({f for m in meta.cmd.values() for f in m},
                    key=lambda f: (FIRST_FIELDS.index(f) if f in FIRST_FIELDS else len(FIRST_FIELDS), f))
    olm_fields = [c for f in OLM_FIELDS for c in (f"olm_{f}", f"olm_{f}__confidence",
                                                  f"olm_{f}__route")
                  if any(c in m for m in meta.olm.values())]
    flags = feature_flags(tables, in_scope)
    samples, qc_rows, manifests = [], [], []
    for k, (i, (raw, _, prefix)) in sorted(got.items(), key=lambda kv: (in_scope[kv[0]], kv[0])):
        manifest = json.loads(raw)
        qc = next(parsers.parse_qc(raw), {})
        manifests.append(manifest)
        qc_rows.append(qc)
        samples.append({"readset_id": k, "run_accessions": i.get("ncbi_accession"),
                        "collection": ";".join(in_scope[k]),
                        **{c: qc.get(c) for c in QC_COLUMNS},
                        "qc_low_feature_tables": ",".join(flags.low.get(k, ())),
                        "qc_empty_tables": ",".join(flags.empty.get(k, ())),
                        **_links(reg, i, prefix, manifest),
                        **{f: ";".join(sorted(meta.cmd.get(k, {}).get(f, ()))) for f in fields},
                        **{f: meta.olm.get(k, {}).get(f) for f in olm_fields}})
    write_tsv(d / "samples.tsv.gz", [*SAMPLE_COLUMNS, *fields, *olm_fields],
              [list(s.values()) for s in samples])
    cov = coverage(items, collections, set(got))
    write_tsv(d / "coverage.tsv.gz", list(cov[0]), [list(c.values()) for c in cov])
    profile_files = list(files)
    files += [("samples.tsv.gz", "One row per delivered sample: runs, collection, read counts, "
                                 "few-features and empty-table QC flags, pipeline revision, run and cmgd-raw "
                                 "links, curated sample metadata."),
              ("coverage.tsv.gz", "Per collection: how many samples are registered, completed, "
                                  "delivered, dead-lettered, pending and running."),
              ("index.html", "This deliverable as a web page, every file linked."),
              ("README.md", "Scope, versions, caveats and column definitions."),
              ("METHODS.md", "Methods text, software/containers/databases, how to read each "
                             "table, caveats and citations."),
              ("MANIFEST.tsv", "Per file: bytes, sha256, rows (excluding the header) and "
                               "columns (TSVs only)."),
              ("MANIFEST.sha256", "sha256 of every file (`sha256sum -c MANIFEST.sha256`)."),
              (f"{name}-{today}.tar.gz", "Everything above in one archive.")]
    vers = versions(manifests)
    dbs = DATABASES.get((reg.workflow_id, reg.version)) or {}
    notes = caveats(reg, vers, expires, flags)
    paragraphs = methods.prose(manifests, vers, dbs, qc_rows)
    conts = containers(reg, manifests, today)
    (d / "README.md").write_text(readme(name, today, reg, cov, vers, files, meta, notes, samples))
    (d / "METHODS.md").write_text(methods.render(name, today, expires, reg, cov, len(samples),
                                                 paragraphs, vers, conts, dbs, profile_files,
                                                 notes, olm=meta.sources["olm"] if meta.olm else None))
    (d / "index.html").write_text(index_html(name, today, reg, cov, d, files, paragraphs, vers,
                                             conts, notes, samples))
    write_manifest(d, name, today)
    return d


def sync_commands(d: Path, name: str, remote: str = publish.SYNC_REMOTE) -> list[list[str]]:
    """Copy one built deliverable to ``<remote>/deliverables/<name>/<date>/``. Not
    ``--immutable``: a same-day rebuild replaces its files."""
    if not export.SAFE_NAME.match(name):
        raise ValueError(f"bad name {name!r}")
    return [["rclone", "copy", str(d), f"{remote}/{PREFIX}/{name}/{d.name}"]]


def sync(d: Path, name: str, remote: str = publish.SYNC_REMOTE, dry_run: bool = False) -> None:
    for cmd in sync_commands(d, name, remote):
        print(" ".join(cmd))
        if not dry_run:
            subprocess.run(cmd, check=True)


def url(d: Path, name: str) -> str:
    return f"{publish.PUBLIC_BASE_URL}/{PREFIX}/{name}/{d.name}/index.html"


ISSUE = re.compile(r"(?:https://github\.com/)?([\w.-]+/[\w.-]+)(?:#|/issues/)(\d+)")


def issue_url(ref: str) -> str:
    """``owner/repo#N`` or a GitHub issue URL, as the URL; anything else is an error
    (a bare ``#35`` names no repo)."""
    m = ISSUE.fullmatch(ref.strip())
    if not m:
        raise ValueError(f"--issue {ref!r}: use owner/repo#N or https://github.com/owner/repo/issues/N")
    return f"https://github.com/{m[1]}/issues/{m[2]}"


DELIVERIES = "deliveries"
DELIVERIES_COLS = {"name": "VARCHAR", "built": "DATE", "registration": "VARCHAR",
                   "collections": "VARCHAR[]", "n_samples": "INTEGER", "url": "VARCHAR",
                   "expires": "DATE", "manifest_sha256": "VARCHAR", "recipient": "VARCHAR",
                   "issue": "VARCHAR", "delivered_at": "TIMESTAMPTZ"}


def record(con, d: Path, name: str, reg: Registration, collections: list[str],
           recipient: str | None = None, issue: str | None = None) -> dict:
    """One ``lake.cmgd.deliveries`` row per synced deliverable, keyed (name, built):
    a same-day re-sync replaces it, as the upload replaces the files."""
    from cdsci.lake import ops  # type: ignore[import-untyped]

    from . import lake as etl_lake
    t = f"lake.{etl_lake.SCHEMA}.{DELIVERIES}"
    built = date.fromisoformat(d.name)
    with gzip.open(d / "samples.tsv.gz", "rt") as f:
        n = sum(1 for _ in f) - 1
    row = {"name": name, "built": built, "registration": f"{reg.workflow_id}/{reg.version}",
           "collections": sorted(collections), "n_samples": n, "url": url(d, name),
           "expires": built + timedelta(days=EXPIRY_DAYS),
           "manifest_sha256": hashlib.sha256((d / "MANIFEST.sha256").read_bytes()).hexdigest(),
           "recipient": recipient, "issue": issue and issue_url(issue), "delivered_at": datetime.now(UTC)}
    con.execute(f"CREATE TABLE IF NOT EXISTS {t} ("
                + ", ".join(f"{c} {ty}" for c, ty in DELIVERIES_COLS.items()) + ")")
    with ops.run(con, source=etl_lake.SOURCE.name, target=t, version=f"{name}/{d.name}") as r:
        con.execute(f"DELETE FROM {t} WHERE name = ? AND built = ?", [name, built])
        con.execute(f"INSERT INTO {t} VALUES ({', '.join('?' * len(row))})", list(row.values()))
        r.rows = 1
    return row
