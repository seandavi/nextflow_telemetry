"""Declarative per-(workflow, version) output specs.

The only thing that changes when a pipeline version adds/renames/moves a file is
this registry. Frozen dataclass, not pydantic: developer-authored config, not an
untrusted trust boundary.

A spec's ``subpath`` is relative to the branch dir (``full_data``/``rarefied_data``)
when ``branched`` is True, or to the sample root otherwise; ``{key}`` in it stands
for the sample key (``OutputSpec.path``). ``tags`` are columns
the engine sets on every row of the spec (they override the common columns).
An ``indexed`` spec isn't loaded: the object gets one index row (key, size,
sha256, parsed row count) instead, which is how HUMAnN gene families are handled (#228).

Every output is required: a published sample without one isn't ingested. The only
exception is a step the pipeline was told to skip: ``skip_param`` names the pipeline
parameter that turns the spec's step off, and ``SKIP_RAREFIED`` turns off the
rarefied branch.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Callable, Iterator

from . import parsers


@dataclass(frozen=True)
class OutputSpec:
    subpath: str
    table: str
    parser: Callable[[bytes], Iterator[dict]]
    tags: dict = field(default_factory=dict)
    branched: bool = True
    indexed: bool = False
    skip_param: str | None = None

    def path(self, sample_key: str) -> str:
        return self.subpath.format(key=sample_key)


# Outputs every registration so far publishes: the main MetaPhlAn pass, bracken,
# resistome and the manifest. Same paths in 2.2.1 and 2.3.0.
CORE: list[OutputSpec] = [
    # Separate per-method tables — metaphlan (percent) and bracken (read-count
    # fraction) are different value interpretations, so they don't share a column.
    OutputSpec(
        "metaphlan_markers/marker_rel_ab_w_read_stats.tsv.gz",
        "taxonomic_profile_metaphlan", parsers.parse_metaphlan_profile,
    ),
    OutputSpec(
        "kraken/bracken.species.txt.gz",
        "taxonomic_profile_bracken", parsers.parse_bracken, skip_param="skip_kraken",
    ),
    OutputSpec(
        "kraken/bracken.genus.txt.gz",
        "taxonomic_profile_bracken", parsers.parse_bracken, skip_param="skip_kraken",
    ),
    OutputSpec(
        "resistome/card_kma.res.gz",
        "resistome", parsers.parse_resistome, skip_param="skip_resistome",
    ),
    OutputSpec(
        "manifest.json", "qc_metrics", parsers.parse_qc, branched=False,
    ),
    OutputSpec(
        "metaphlan_markers/marker_abundance.tsv.gz",
        "marker_abundance", parsers.parse_marker_abundance,
    ),
    OutputSpec(
        "metaphlan_markers/marker_presence.tsv.gz",
        "marker_presence", parsers.parse_marker_presence,
    ),
]


def humann(bundle: str, metaphlan_profile: str, genefamilies: str, pathabundance: str,
           pathcoverage: str | None) -> list[OutputSpec]:
    """A HUMAnN bundle's outputs under ``humann/<bundle>/`` (pipeline ADR-0016/0018):
    the bundle's own MetaPhlAn profile and the unnormalized tables, full-depth
    reads only. File names are HUMAnN's native ones, which differ by release.
    Gene families are 120k–1.7M rows/sample in the pilot (#88/#98), so they stay
    per-sample files in cmgd-raw and are only indexed (#228); pathways are
    ~0.4k–8k rows and go into the lake."""
    d = f"humann/{bundle}"
    tags = {"data_type": "full_data", "humann_bundle": bundle}
    specs = [
        OutputSpec(f"{d}/metaphlan/metaphlan_rel_ab_w_read_stats.tsv", "taxonomic_profile_metaphlan",
                   parsers.parse_metaphlan_profile, branched=False, skip_param="skip_humann",
                   tags={**tags, "metaphlan_profile": metaphlan_profile}),
        OutputSpec(f"{d}/{genefamilies}", "humann_genefamilies_files",
                   parsers.parse_humann_genefamilies, branched=False, tags=tags, indexed=True,
                   skip_param="skip_humann"),
        OutputSpec(f"{d}/{pathabundance}", "humann_pathabundance", parsers.parse_humann_pathabundance,
                   branched=False, tags=tags, skip_param="skip_humann"),
    ]
    if pathcoverage:
        specs.append(OutputSpec(f"{d}/{pathcoverage}", "humann_pathcoverage",
                                parsers.parse_humann_pathcoverage, branched=False, tags=tags,
                                skip_param="skip_humann"))
    return specs


# Keyed by registration (ADR-0010): one bundle = one workflow_id.
SPECS: dict[tuple[str, str], list[OutputSpec]] = {
    ("cmgd_nextflow", "2.2.1"): CORE,
    ("cmgd_mpa4.2", "2.3.0"): CORE,
    ("cmgd_humann3.9", "2.3.0"): CORE + humann(
        "humann3.9", "mpa4.1.1_vJun23",
        "out_genefamilies.tsv.gz", "out_pathabundance.tsv.gz", "out_pathcoverage.tsv.gz"),
    # HUMAnN 4 numbers its tables and has no pathcoverage.
    ("cmgd_humann4a1", "2.3.0"): CORE + humann(
        "humann4.0.0a1", "mpa4.1.1_vOct22",
        "out_2_genefamilies.tsv.gz", "out_4_pathabundance.tsv.gz", None),
    # Same bundle files as a1, plus BAQLaVa. The reaction tables are delivered
    # (deliver.py) but have no lake table.
    ("cmgd_humann4a2", "2.4.2"): CORE + humann(
        "humann4.0.0a2", "mpa4.1.1_vOct22",
        "out_2_genefamilies.tsv.gz", "out_4_pathabundance.tsv.gz", None) + [
        OutputSpec("baqlava/{key}_BAQLaVa_profile.txt", "baqlava_vgb",
                   parsers.parse_baqlava_profile, branched=False, skip_param="skip_baqlava")],
}

BRANCHES = ("full_data", "rarefied_data")
# With this parameter set the pipeline runs only the full-depth branch, and
# publishes it at the sample root instead of under full_data/.
SKIP_RAREFIED = "skip_rarefied"

# The main MetaPhlAn pass's profile when a registration doesn't set
# `metaphlan_profile` (pipeline default since 2.3.0; 2.2.x ran the same
# MetaPhlAn 4.2.2 + vJan25 index).
DEFAULT_METAPHLAN_PROFILE = "mpa4.2.2_vJan25"

# Reference databases pinned in the pipeline's nextflow.config for a
# registration (ADR-0010: params are immutable per version). Per-sample
# manifests don't record the Kraken or CARD versions yet (plan L6), so a
# release's provenance block reads them here. Registrations without an entry
# publish ``databases: null``.
DATABASES: dict[tuple[str, str], dict[str, str]] = {
    ("cmgd_mpa4.2", "2.3.0"): {
        "metaphlan": "4.2.6",
        "metaphlan_index": "mpa_vJan26_CHOCOPhlAnSGB_202605",
        "kraken2_bracken": "k2_pluspf_16_GB_20260226",
        "card": "broadstreet-v4.0.1",
    },
    # cMN 2.4.2 conf/humann_bundles.config (humann4.0.0a2), conf/metaphlan_profiles.config
    # (mpa4.1.1_vOct22) and nextflow.config. The KneadData human_genome index and the
    # BAQLaVa DB come from their tools' download commands and are unversioned (cMN#129).
    ("cmgd_humann4a2", "2.4.2"): {
        "metaphlan": "4.1.1",
        "metaphlan_index": "mpa_vOct22_CHOCOPhlAnSGB_202403",
        "chocophlan": "full, vOct22_CHOCOPhlAnSGB_202403",
        "uniref": "uniref90_ec_filtered_diamond, release 2019_06",
        # The full mapping was downloaded, but HUMAnN read its packaged demo file (cMN#141).
        "utility_mapping": "demo (packaged with HUMAnN; the full mapping was not read)",
        "kraken2_bracken": "k2_pluspf_16_GB_20260226",
        "card": "broadstreet-v4.0.1",
        "human_genome": "KneadData human_genome Bowtie 2 index (unversioned)",
        "baqlava_db": "baqlava_database --download (unversioned)",
    },
}

# Images a step ran in that the manifest doesn't name, by registration, from the
# pipeline config at that revision. The manifest itself records the base image
# (provenance.container) and software_versions.*_image; cMN#129 asks the pipeline
# to record every image with its digest.
CONTAINERS: dict[tuple[str, str], dict[str, str]] = {
    ("cmgd_humann4a2", "2.4.2"): {
        "MetaPhlAn": "quay.io/biocontainers/metaphlan:4.1.1--pyhdfd78af_0",
        "HUMAnN": "ghcr.io/seandavi/humann-baqlava:4.0.0a2-1.2.0",
    },
}

# The two HUMAnN 4 errors (#547), found by Levi Waldron; fixed in pipeline 2.5.0.
_DEMO_MAPPING = (
    "**Wrong reactions and pathways.** HUMAnN read its small demo gene-to-reaction mapping "
    "instead of the full one (only 1,868 of 8,725 reactions have any gene in it), so the "
    "reaction and pathway tables are wrong for every sample. Don't use them. Found by Levi "
    "Waldron (curatedMetagenomicsNextflow#141).")
_SHARED_READ_NAMES = (
    "**Paired-end samples: gene families{also} are affected.** Both mates of a pair reached "
    "HUMAnN under one read name, so two aligned mates shared the weight of one read. "
    "{measured}Single-end samples don't have this problem. Found by Levi Waldron "
    "(curatedMetagenomicsNextflow#142).")

# Registrations `nf-etl publish` and `nf-etl bucketed` refuse, --sync included, and why.
# `nf-etl deliver` only warns. The corrected results come from a rerun under a new
# registration, so an entry here stays.
RELEASE_HOLDS: dict[tuple[str, str], str] = {
    ("cmgd_humann4a1", "2.3.0"): (
        "its HUMAnN 4 reactions and pathways are wrong, and gene families are affected in "
        "paired-end samples (seandavi/nextflow_telemetry#547)"),
    ("cmgd_humann4a2", "2.4.2"): (
        "its HUMAnN 4 reactions and pathways are wrong, and gene families and baqlava_vgb are "
        "affected in paired-end samples (seandavi/nextflow_telemetry#547)"),
}

# Registration-scoped caveats a deliverable can't derive from its data (Markdown).
CAVEATS: dict[tuple[str, str], list[str]] = {
    ("cmgd_humann4a1", "2.3.0"): [
        _DEMO_MAPPING,
        _SHARED_READ_NAMES.format(also="", measured=""),
    ],
    ("cmgd_humann4a2", "2.4.2"): [
        _DEMO_MAPPING,
        _SHARED_READ_NAMES.format(
            also=" and BAQLaVa's viral profiles (`baqlava_vgb`)",
            measured="In two paired-end samples, correcting it moved gene families by a "
                     "Bray-Curtis dissimilarity of about 0.07 and BAQLaVa's profiles by 0.06 to "
                     "0.08. "),
        "**Revision moved during the run.** The registration's revision went from 2.4.2 to "
        "2.4.3 on 2026-10-17 and to 2.4.4 on 2026-10-18. 2.4.3 only deletes intermediate "
        "files earlier (curatedMetagenomicsNextflow#126); 2.4.4 only renames BAQLaVa's input "
        "file so BAQLaVa no longer fails on sample keys containing `gz` or `fq` "
        "(curatedMetagenomicsNextflow#130). Results are unchanged. `samples.tsv.gz` gives "
        "each sample's revision.",
        "**Patched UniRef file name.** HUMAnN 4.0.0a2 checks that a protein database's file "
        "names carry its expected version tag, so BAQLaVa's DIAMOND database files were "
        "symlinked under names ending `_2019_06` (pipeline 2.4.2, #125; humann#82). The "
        "database contents are unchanged.",
        "**Paired-end reads merged.** All FASTQ files of a sample, both mates included, were "
        "concatenated and processed as single-end reads (the curatedMetagenomicData "
        "convention), so read counts in `samples.tsv.gz` count each mate.",
        "**Unversioned databases.** The KneadData human reference index and the BAQLaVa "
        "database are fetched by their tools' download commands, which don't pin a release.",
    ],
}
