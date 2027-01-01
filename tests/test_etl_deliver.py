"""nf-etl deliver (#302): wide-table merge, coverage counting, README/manifest
writer, and one build against stubbed cmgd-raw and metadata (no network)."""
from __future__ import annotations

import csv
import gzip
import hashlib
import json
import tarfile
import zipfile
from datetime import date

import pytest

from nextflow_telemetry.etl import deliver, parsers, publish, source
from nextflow_telemetry.etl.v2 import Registration
from nextflow_telemetry.meta import store

REG = Registration(7, "cmgd_mpa4.2", "2.3.0", {"metaphlan_profile": "mpa4.2.6_vJan26"}, "2.3.2",
                   "https://github.com/seandavi/curatedMetagenomicsNextflow")
TODAY = date(2026, 10, 17)

METAPHLAN = {
    "RS.a": b"#mpa_vJan26\n#SampleID\tMetaphlan_Analysis\nUNCLASSIFIED\t-1\t10.0\t-\t7\n"
            b"k__Bacteria\t2\t90.0\t-\t80\nk__Bacteria|s__X\t2|9\t90.0\t-\t80\n",
    "RS.b": b"#mpa_vJan26\nUNCLASSIFIED\t-1\t40.0\t-\t7\nk__Archaea\t2157\t60.0\t-\t9\n",
}


def _manifest(key: str, commit: str) -> bytes:
    return json.dumps({
        "provenance": {"pipeline_version": "2.3.2", "git_commit": commit},
        "parameters": {"metaphlan_profile": "mpa4.2.6_vJan26"},
        "read_accounting": {"raw": {"number_reads": 100}, "decontaminated": {"number_reads": 90},
                            "reads_surviving_fraction": 0.9},
        "software_versions": {"metaphlan": "4.2.5", "awscli": f"aws-cli host-{key}"},
    }).encode()


def _item(key, status, *collections):
    return {"job_id": 1, "sample_key": key, "readset_id": key, "status": status,
            "ncbi_accession": f"SRR{key[-1]}", "collections": list(collections)}


ITEMS = [_item("RS.a", "completed", "S1"), _item("RS.b", "completed", "S1", "S2"),
         _item("RS.c", "completed", "S2"), _item("RS.d", "failed", "S2"),
         _item("RS.e", "pending", "S2"), _item("RS.f", "submitted", "S2"),
         _item("RS.g", "completed", "OTHER")]


def test_wide_is_samples_by_union_of_features_zero_filled():
    header, rows = deliver.wide({"RS.b": {"y": 2.0}, "RS.a": {"x": 1.0, "y": 3.0}})
    assert header == ["readset_id", "x", "y"]
    assert rows == [["RS.a", 1.0, 3.0], ["RS.b", 0, 2.0]]


def test_coverage_counts_per_requested_collection():
    cov = deliver.coverage(ITEMS, ["S1", "S2", "NOPE"], delivered={"RS.a", "RS.b"})
    assert cov == [
        {"collection": "S1", "registered": 2, "completed": 2, "delivered": 2,
         "dead_lettered": 0, "pending": 0, "running": 0},
        {"collection": "S2", "registered": 5, "completed": 2, "delivered": 1,
         "dead_lettered": 1, "pending": 1, "running": 1},
        {"collection": "NOPE", "registered": 0, "completed": 0, "delivered": 0,
         "dead_lettered": 0, "pending": 0, "running": 0},
    ]


def test_versions_and_readme_flag_mixed_versions():
    vers = deliver.versions([json.loads(_manifest("a", "c1")), json.loads(_manifest("b", "c2"))])
    assert "awscli" not in vers  # host-dependent noise
    assert vers["metaphlan"] == {"4.2.5": 2} and vers["git_commit"] == {"c1": 1, "c2": 1}
    cov = deliver.coverage(ITEMS, ["S1"], {"RS.a"})
    text = deliver.readme("t", TODAY, REG, cov, vers, [("f.tsv", "doc")],
                          deliver.Metadata(sources={"cmd": {"release": "abc123"}}, snapshot=5))
    assert "expires on **2027-01-15**" in text and "not a release" in text
    assert "**Mixed versions:** git_commit" in text
    assert "| metaphlan | 4.2.5 (2) |" in text and "cMD curation commit abc123" in text
    same = deliver.readme("t", TODAY, REG, cov, deliver.versions([json.loads(_manifest("a", "c1"))]),
                          [], deliver.Metadata())
    assert "directly comparable" in same and "**not included**" in same


def _sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def test_manifest_and_tarball(tmp_path):
    (tmp_path / "a.tsv").write_text("readset_id\tf\nRS.a\t1\nRS.b\t2\n")
    (tmp_path / "README.md").write_text("r\n")
    deliver.write_manifest(tmp_path, "t", TODAY)
    tsv = (tmp_path / "MANIFEST.tsv").read_bytes()
    assert tsv.decode().splitlines() == [
        "file\tbytes\tsha256\trows\tcols",
        f"README.md\t2\t{_sha(b'r' + chr(10).encode())}\t\t",
        f"a.tsv\t27\t{_sha((tmp_path / 'a.tsv').read_bytes())}\t2\t2"]
    lines = (tmp_path / "MANIFEST.sha256").read_text().splitlines()
    assert lines == [f"{_sha(tsv)}  MANIFEST.tsv",
                     f"{_sha(b'r' + chr(10).encode())}  README.md",
                     f"{_sha((tmp_path / 'a.tsv').read_bytes())}  a.tsv"]
    with tarfile.open(tmp_path / "t-2026-10-17.tar.gz") as t:
        assert sorted(t.getnames()) == ["t-2026-10-17/MANIFEST.sha256", "t-2026-10-17/MANIFEST.tsv",
                                        "t-2026-10-17/README.md", "t-2026-10-17/a.tsv"]


def test_gzipped_tsv_is_reproducible_and_counted_inside(tmp_path):
    p = tmp_path / "b.tsv.gz"
    deliver.write_tsv(p, ["readset_id", "f", "g"], [["RS.a", 1, None], ["RS.b", 2, 3]])
    first = p.read_bytes()
    deliver.write_tsv(p, ["readset_id", "f", "g"], [["RS.a", 1, None], ["RS.b", 2, 3]])
    assert p.read_bytes() == first  # mtime 0: same data, same sha256
    assert gzip.decompress(first) == b"readset_id\tf\tg\nRS.a\t1\t\nRS.b\t2\t3\n"
    deliver.write_manifest(tmp_path, "t", TODAY)
    row = (tmp_path / "MANIFEST.tsv").read_text().splitlines()[1].split("\t")
    assert row == ["b.tsv.gz", str(len(first)), _sha(first), "2", "3"]


def _counts(counts):
    """A wide table from {sample: number of non-zero features out of 8}."""
    return ["readset_id", *"stuvwxyz"], [[k, *([1] * n + [0] * (8 - n))] for k, n in counts.items()]


def test_low_features_are_relative_to_the_samples_own_collection():
    deep, shallow = {"RS.d1": 8, "RS.d2": 8, "RS.d3": 3}, {"RS.s1": 2, "RS.s2": 2, "RS.s3": 2}
    colls = {**{k: ["DEEP"] for k in deep}, **{k: ["SHALLOW"] for k in shallow}}
    flags = deliver.feature_flags({"a.tsv.gz": _counts(deep | shallow)}, colls)
    assert flags.low == {"RS.d3": ["a.tsv.gz"]}  # the shallow study isn't flagged for its depth
    assert flags.low_by_collection == {"a.tsv.gz": {"DEEP": (1, 8)}}
    assert flags.empty == {}


def test_sample_in_several_collections_is_low_when_low_in_any():
    n = {"RS.1": 8, "RS.2": 8, "RS.x": 2, "RS.3": 2, "RS.4": 2}
    colls = {"RS.1": ["A"], "RS.2": ["A"], "RS.x": ["A", "B"], "RS.3": ["B"], "RS.4": ["B"]}
    for order in (["A", "B"], ["B", "A"]):
        flags = deliver.feature_flags({"a.tsv.gz": _counts(n)}, {**colls, "RS.x": order})
        assert flags.low == {"RS.x": ["a.tsv.gz"]}
        assert flags.low_by_collection == {"a.tsv.gz": {"A": (1, 8)}}


def test_empty_rows_are_flagged_apart_and_left_out_of_the_median():
    # With the three empty rows the median would be 1, and RS.3 not low.
    tables = {"a.tsv.gz": _counts({"RS.1": 8, "RS.2": 8, "RS.3": 2, "RS.4": 0, "RS.5": 0, "RS.6": 0}),
              "a_relab.tsv.gz": _counts({"RS.1": 8, "RS.2": 8, "RS.3": 2, "RS.4": 0}),  # never low
              "b.tsv.gz": _counts({"RS.1": 0, "RS.2": 0})}  # RS.3-6: no file, so no flag
    flags = deliver.feature_flags(tables, {f"RS.{i}": ["S"] for i in range(1, 7)})
    assert flags.low == {"RS.3": ["a.tsv.gz"]}
    assert flags.low_by_collection == {"a.tsv.gz": {"S": (1, 8)}}
    assert flags.empty == {"RS.4": ["a.tsv.gz", "a_relab.tsv.gz"], "RS.5": ["a.tsv.gz"],
                           "RS.6": ["a.tsv.gz"], "RS.1": ["b.tsv.gz"], "RS.2": ["b.tsv.gz"]}


def test_feature_flag_caveats(monkeypatch):
    tables = {"a.tsv.gz": _counts({"RS.1": 8, "RS.2": 8, "RS.3": 1, "RS.4": 1, "RS.5": 8}),
              "b.tsv.gz": _counts({"RS.1": 4, "RS.2": 1, "RS.3": 1, "RS.4": 1, "RS.5": 4,
                                   "RS.6": 4, "RS.7": 4, "RS.8": 0})}
    flags = deliver.feature_flags(tables, {f"RS.{i}": ["S1"] for i in range(1, 9)})
    monkeypatch.setattr(deliver, "LOW_FEATURE_LIST", 1)
    text = " ".join(deliver.caveats(REG, {}, TODAY, flags))
    assert "`a.tsv.gz`: 2 in S1 (median 8); `b.tsv.gz`: 3 in S1 (median 4)" in text
    assert "RS.3 (`a.tsv.gz`, `b.tsv.gz`) and 1 more" in text
    assert "RS.2" not in text and "RS.4" not in text  # in samples.tsv.gz only
    assert "**Empty tables:** samples whose row is present but all zero: 1 in `b.tsv.gz`" in text
    none = " ".join(deliver.caveats(REG, {}, TODAY, deliver.FeatureFlags({}, {}, {})))
    assert "Few features" not in none and "Empty tables" not in none


def test_build_writes_both_flags_per_collection(tmp_path, monkeypatch):
    """S2 is shallow next to S1, RS.4 has an empty profile and RS.5 has none."""
    clades = {"RS.1": 6, "RS.2": 6, "RS.3": 2, "RS.4": 0, "RS.6": 2, "RS.7": 2}

    def fetch(prefix, sub):
        key = prefix.rsplit("/", 1)[1]
        if sub == "manifest.json":
            return _manifest(key, "c1")
        if sub.endswith("marker_rel_ab_w_read_stats.tsv.gz") and key in clades:
            return gzip.compress(b"#mpa_vJan26\n" + b"".join(
                b"k__%d\t2\t10.0\t-\t8\n" % i for i in range(clades[key])))
        return None

    monkeypatch.setattr(source, "locate", lambda w, v, k: f"r2:x/{k}")
    monkeypatch.setattr(source, "fetch", fetch)
    monkeypatch.setattr(deliver, "metadata", lambda samples, olm: deliver.Metadata())
    items = [_item(f"RS.{i}", "completed", "S1" if i < 6 else "S2") for i in range(1, 8)]
    d = deliver.build(REG, items, ["S1", "S2"], "t", tmp_path, today=TODAY)
    mpa = "metaphlan_mpa4.2.6_vJan26.tsv.gz"
    samples = csv.DictReader(deliver.read_text(d / "samples.tsv.gz"), delimiter="\t")
    assert {s["readset_id"]: (s["qc_low_feature_tables"], s["qc_empty_tables"]) for s in samples
            if s["qc_low_feature_tables"] or s["qc_empty_tables"]} == {
        "RS.3": (mpa, ""), "RS.4": ("", mpa)}
    text = (d / "README.md").read_text()
    assert f"`{mpa}`: 1 in S1 (median 6)" in text and f"all zero: 1 in `{mpa}`" in text
    assert "| empty-tables flag | 1 samples" in text and "- `qc_empty_tables`:" in text


# Real-shaped BAQLaVa v1.2.0-devel output (cmgd_humann4a2/2.4.2, trimmed): the sample
# column is named after the sample, and the total is max(nucleotide, translated).
BAQLAVA = (
    "BAQLaVa VGB\t{key}\tReference Species\tTaxonomy\tOther ICTV Genomes in VGB\n"
    "VGB_1\t62.5775156082\tCanhaevirus hiberniae\tr__duplodnaviria;k__heunggongvirae;"
    "p__uroviricota\tCanhaevirus hiberniae, Culoivirus faecalis\n"
    "VGB_1|translated\t62.5775156082\tCanhaevirus hiberniae\tr__duplodnaviria\t\n"
    "VGB_100062\t26.4528426797\tVGB_100062\tr__viruses_unclassified\t\n"
    "VGB_100062|nucleotide\t26.4528426797\tVGB_100062\tr__viruses_unclassified\t\n"
    "VGB_1593\t43.5\tVGB_1593\tr__a\t\n"
    "VGB_1593|nucleotide\t13.1\tVGB_1593\tr__a\t\n"
    "VGB_1593|translated\t43.5\tVGB_1593\tr__a\t\n")


def test_parse_baqlava_profile_keeps_vgb_totals():
    raw = BAQLAVA.format(key="RS.6ZeJGceRLYkm8H0zYj50aGrQ06BaYKZK").encode()
    assert list(parsers.parse_baqlava_profile(raw)) == [
        {"vgb": "VGB_1", "abundance": 62.5775156082, "reference_species": "Canhaevirus hiberniae"},
        {"vgb": "VGB_100062", "abundance": 26.4528426797, "reference_species": "VGB_100062"},
        {"vgb": "VGB_1593", "abundance": 43.5, "reference_species": "VGB_1593"}]


def test_build_fails_on_an_unreadable_output(tmp_path, monkeypatch):
    """A deliverable must not silently lose a sample to a storage error (#327)."""
    def fetch(prefix, sub):
        if sub == "manifest.json":
            return _manifest(prefix.rsplit("/", 1)[1], "c1")
        raise source.StorageError("403 Forbidden")

    monkeypatch.setattr(source, "locate", lambda w, v, k: f"r2:x/{k}")
    monkeypatch.setattr(source, "fetch", fetch)
    with pytest.raises(source.StorageError, match="403"):
        deliver.build(REG, ITEMS, ["S1", "S2"], "t", tmp_path, today=TODAY)


def test_build_writes_only_present_outputs(tmp_path, monkeypatch):
    def fetch(prefix, sub):
        key = prefix.rsplit("/", 1)[1]
        if sub == "manifest.json":
            return _manifest(key, "c1")
        if sub.endswith("marker_rel_ab_w_read_stats.tsv.gz"):
            return gzip.compress(METAPHLAN[key]) if key in METAPHLAN else None
        return None  # no BAQLaVa

    monkeypatch.setattr(source, "locate", lambda w, v, k: None if k == "RS.c" else f"r2:x/{k}")
    monkeypatch.setattr(source, "fetch", fetch)
    monkeypatch.setattr(deliver, "metadata", lambda samples, olm: deliver.Metadata(
        {"RS.a": {"disease": {"healthy"}, "zfield": {"1"}}}))
    d = deliver.build(REG, ITEMS, ["S1", "S2"], "t", tmp_path, today=TODAY)

    assert d == tmp_path / "t" / "2026-10-17"
    assert sorted(p.name for p in d.iterdir()) == [
        "MANIFEST.sha256", "MANIFEST.tsv", "METHODS.md", "README.md", "coverage.tsv.gz",
        "index.html", "metaphlan_mpa4.2.6_vJan26.tsv.gz", "samples.tsv.gz", "t-2026-10-17.tar.gz"]
    assert "Includes UNCLASSIFIED" in (d / "README.md").read_text()
    mpa = list(csv.reader(deliver.read_text(d / "metaphlan_mpa4.2.6_vJan26.tsv.gz"), delimiter="\t"))
    assert mpa[0] == ["readset_id", "UNCLASSIFIED", "k__Archaea", "k__Bacteria", "k__Bacteria|s__X"]
    assert mpa[2] == ["RS.b", "40.0", "60.0", "0", "0"]
    samples = list(csv.DictReader(deliver.read_text(d / "samples.tsv.gz"), delimiter="\t"))
    assert [(s["readset_id"], s["collection"], s["disease"]) for s in samples] == [
        ("RS.a", "S1", "healthy"), ("RS.b", "S1;S2", "")]
    assert list(samples[0])[-2:] == ["disease", "zfield"]  # FIRST_FIELDS first, rest sorted
    assert samples[0]["reads_raw"] == "100"
    cov = list(csv.DictReader(deliver.read_text(d / "coverage.tsv.gz"), delimiter="\t"))
    assert [(c["collection"], c["completed"], c["delivered"]) for c in cov] == [
        ("S1", "2", "2"), ("S2", "2", "1")]


REG4 = Registration(14, "cmgd_humann4a2", "2.4.2",
                    {"metaphlan_profile": "mpa4.1.1_vOct22", "humann_bundle": "humann4.0.0a2",
                     "skip_baqlava": False}, "2.4.3",
                    "https://github.com/seandavi/curatedMetagenomicsNextflow")
H4 = "humann/humann4.0.0a2/"
H4_FILES = {
    f"{H4}out_4_pathabundance.tsv.gz": "# Pathway HUMAnN v4.0.0.alpha.2\tout_Abundance\n"
                                       "UNMAPPED\t20\nUNINTEGRATED\t70\nPWY-1: a\t6\n"
                                       "PWY-1: a|s__X\t6\nPWY-2: b\t4\n",
    f"{H4}out_4_pathabundance_relab_unstratified.tsv.gz": (
        "# Pathway HUMAnN v4.0.0.alpha.2\tout_Abundance\nUNMAPPED\t0.2\nUNINTEGRATED\t0.7\n"
        "PWY-1: a\t0.06\nPWY-2: b\t0.04\n"),
    f"{H4}out_3_reactions_unstratified.tsv.gz": "# Reaction HUMAnN v4.0.0.alpha.2\tout\n"
                                                "UNMAPPED\t10\nUNGROUPED\t30\nRXN-1\t10\n",
}
VERSIONS4 = {"RS.p": ("2.4.2", "06f4f47aaaa"), "RS.q": ("2.4.3", "94b9ea9bbbb")}


def _manifest4(key: str, version: str, commit: str) -> bytes:
    return json.dumps({
        "provenance": {"pipeline_version": version, "git_commit": commit, "git_revision": version,
                       "nextflow_version": "25.10.8", "run_name": f"r-{key}",
                       "start_time": "2026-10-17T15:40:14-04:00",
                       "container": "docker://ghcr.io/seandavi/curatedmetagenomics:metaphlan4.2.6"},
        "parameters": {"metaphlan_profile": "mpa4.1.1_vOct22", "humann_bundle": "humann4.0.0a2"},
        "read_accounting": {"raw": {"number_reads": 60_000_000},
                            "decontaminated": {"number_reads": 57_000_000},
                            "reads_surviving_fraction": 0.95},
        "software_versions": {"awscli": "aws-cli/1", "fastqc": "v0.12.1", "fasterq-dump": "3.2.1",
                              "kneaddata": "v0.12.3", "trimmomatic": "0.39", "kraken2": "2.1.3",
                              "metaphlan": "4.1.1", "bowtie2": "2.5.4",
                              "humann": "v4.0.0.alpha.2", "baqlava": "v1.2.0-devel",
                              "baqlava_image": "ghcr.io/seandavi/humann-baqlava:4.0.0a2-1.2.0"},
    }).encode()


def _build4(tmp_path, monkeypatch):
    fetched = []

    def fetch(prefix, sub):
        key = prefix.rsplit("/", 1)[1]
        fetched.append(sub)
        if sub == "manifest.json":
            return _manifest4(key, *VERSIONS4[key])
        if sub == "full_data/metaphlan_markers/marker_rel_ab_w_read_stats.tsv.gz":
            return gzip.compress(b"#mpa_vOct22_CHOCOPhlAnSGB_202403\nk__Bacteria\t2\t100.0\t-\t9\n")
        if sub == f"baqlava/{key}_BAQLaVa_profile.txt":
            return BAQLAVA.format(key=key).encode()
        return gzip.compress(H4_FILES[sub].encode()) if sub in H4_FILES else None

    items = [_item("RS.p", "completed", "ZhangX_2015"), _item("RS.q", "completed", "baqlava_test")]
    items[0]["completed_at"] = "2026-10-17T20:44:05Z"
    monkeypatch.setattr(source, "locate", lambda w, v, k: f"r2:cmgd-raw/{w}/{v}/{k}")
    monkeypatch.setattr(source, "fetch", fetch)
    monkeypatch.setattr(deliver, "metadata", lambda samples, olm: deliver.Metadata())
    monkeypatch.setattr(deliver, "digest", lambda image: "sha256:f00" if "quay" in image else None)
    return deliver.build(REG4, items, ["ZhangX_2015", "baqlava_test"], "p", tmp_path,
                         today=TODAY), fetched


def _tsv(path):
    return list(csv.reader(deliver.read_text(path), delimiter="\t"))


def test_build_flags_an_empty_pathway_table_without_its_counterpart(tmp_path, monkeypatch):
    """The raw and relab pathway tables are separate files: a sample can have either alone."""
    zero = gzip.compress(b"# Pathway\tout_Abundance\nPWY-1\t0\n")
    have = {("RS.relab", f"{H4}out_4_pathabundance_relab_unstratified.tsv.gz"),
            ("RS.raw", f"{H4}out_4_pathabundance.tsv.gz")}

    def fetch(prefix, sub):
        key = prefix.rsplit("/", 1)[1]
        if sub == "manifest.json":
            return _manifest4(key, "2.4.2", "c1")
        return zero if (key, sub) in have else None

    monkeypatch.setattr(source, "locate", lambda w, v, k: f"r2:x/{k}")
    monkeypatch.setattr(source, "fetch", fetch)
    monkeypatch.setattr(deliver, "metadata", lambda samples, olm: deliver.Metadata())
    monkeypatch.setattr(deliver, "digest", lambda image: None)
    items = [_item(k, "completed", "S1") for k in ("RS.relab", "RS.raw")]
    d = deliver.build(REG4, items, ["S1"], "t", tmp_path, today=TODAY)
    samples = csv.DictReader(deliver.read_text(d / "samples.tsv.gz"), delimiter="\t")
    assert {s["readset_id"]: s["qc_empty_tables"] for s in samples} == {
        "RS.relab": "humann4_pathabundance_relab.tsv.gz", "RS.raw": "humann4_pathabundance.tsv.gz"}
    text = (d / "README.md").read_text()
    assert ("all zero: 1 in `humann4_pathabundance.tsv.gz`; "
            "1 in `humann4_pathabundance_relab.tsv.gz`") in text
    assert "is empty for them too" not in text


def test_build_humann4a2_pilot(tmp_path, monkeypatch):
    """cmgd_humann4a2/2.4.2: BAQLaVa at its key-templated path, HUMAnN raw + relab
    pathway and reaction tables, run/raw links, MANIFEST.tsv and index.html."""
    d, fetched = _build4(tmp_path, monkeypatch)

    assert _tsv(d / "baqlava_vgb.tsv.gz")[0] == ["readset_id", "VGB_1", "VGB_100062", "VGB_1593"]
    assert fetched.count(f"{H4}out_3_reactions_unstratified.tsv.gz") == 2  # once per sample
    assert _tsv(d / "humann4_pathabundance.tsv.gz")[1] == ["RS.p", "6.0", "4.0", "70.0", "20.0"]
    assert _tsv(d / "humann4_pathabundance_relab.tsv.gz")[0][1:] == [
        "PWY-1: a", "PWY-2: b", "UNINTEGRATED", "UNMAPPED"]
    rxn = _tsv(d / "humann4_reactions_relab.tsv.gz")
    assert rxn[0] == ["readset_id", "RXN-1", "UNGROUPED", "UNMAPPED"]
    assert [float(v) for v in rxn[1][1:]] == [0.2, 0.6, 0.2]
    assert _tsv(d / "humann4_reactions.tsv.gz")[1] == ["RS.p", "10.0", "30.0", "10.0"]

    s = {r["readset_id"]: r for r in csv.DictReader(deliver.read_text(d / "samples.tsv.gz"), delimiter="\t")}
    raw = "https://cmgd-raw.cancerdatasci.org/cmgd_humann4a2/2.4.2/RS.p/"
    assert s["RS.p"]["raw_url"] == raw and s["RS.p"]["completed_at"] == "2026-10-17T20:44:05Z"
    assert s["RS.p"]["genefamilies_url"] == f"{raw}{H4}out_2_genefamilies_unstratified.tsv.gz"
    assert s["RS.p"]["run_url"] == "https://cmgd.cancerdatasci.org/runs/r-RS.p"
    assert s["RS.q"]["git_revision"] == "2.4.3" and s["RS.q"]["qc_low_feature_tables"] == ""

    readme = (d / "README.md").read_text()
    assert "no UNCLASSIFIED row" in readme and "registration's current" in readme
    assert "UNMAPPED is 20.0–20.0% of the row total" in readme
    assert "humann v4.0.0.alpha.2" in readme and "baqlava v1.2.0-devel" in readme  # pre-release
    assert "Patched UniRef file name" in readme  # specs.CAVEATS
    assert "utility_mapping `demo" in readme
    for page in ("README.md", "METHODS.md", "index.html"):  # the HUMAnN 4 errors (#547)
        text = (d / page).read_text()
        assert "Wrong reactions and pathways." in text and "Levi Waldron" in text
        assert "Paired-end samples: gene families and BAQLaVa" in text
    assert "1. **Wrong reactions and pathways.**" in readme  # the first caveat

    # MANIFEST.tsv covers every file but itself, the .sha256 and the tarball, with real dims.
    man = {r["file"]: r for r in csv.DictReader((d / "MANIFEST.tsv").open(), delimiter="\t")}
    assert set(man) == {p.name for p in d.iterdir()} - {
        "MANIFEST.tsv", "MANIFEST.sha256", "p-2026-10-17.tar.gz"}
    for f, r in man.items():
        assert int(r["bytes"]) == (d / f).stat().st_size
        assert r["sha256"] == _sha((d / f).read_bytes())
        if f.endswith(".tsv.gz"):
            rows = _tsv(d / f)
            assert (int(r["rows"]), int(r["cols"])) == (len(rows) - 1, len(rows[0]))
        else:
            assert r["rows"] == r["cols"] == ""
    assert f"{_sha((d / 'MANIFEST.tsv').read_bytes())}  MANIFEST.tsv" in (
        d / "MANIFEST.sha256").read_text()

    html = (d / "index.html").read_text()
    missing = [f for f in [*man, "MANIFEST.tsv", "MANIFEST.sha256", "p-2026-10-17.tar.gz"]
               if f'href="{f}"' not in html and f != "index.html"]
    assert not missing
    assert "sha256:f00 (tag resolved on 2026-10-17)" in html and "not recorded" in html
    assert "runs/r-RS.p" not in html  # summary, not a per-sample table
    assert "ZhangX_2015 1 / 1 / 1; baqlava_test 1 / 1 / 1" in html
    assert "median 57.0 million" in html and "2.4.2 (1 sample) / 2.4.3 (1 sample)" in html


def test_methods_names_every_manifest_version(tmp_path, monkeypatch):
    """Drift guard: every version string in the manifests appears in METHODS.md, so
    a template slot can't silently point at the wrong key."""
    d, _ = _build4(tmp_path, monkeypatch)
    text = (d / "METHODS.md").read_text()
    for key, (version, commit) in VERSIONS4.items():
        m = json.loads(_manifest4(key, version, commit))
        wanted = {m["provenance"]["pipeline_version"], m["provenance"]["git_commit"][:7],
                  m["provenance"]["nextflow_version"], *m["parameters"].values(),
                  *(v for k, v in m["software_versions"].items() if k not in deliver.IGNORED_TOOLS)}
        assert not [v for v in wanted if v not in text]
    prose = text.split("## 1. Methods text")[1].split("## 2.")[0]
    for v in ("fasterq-dump 3.2.1", "Trimmomatic 0.39", "Bowtie 2 2.5.4", "KneadData v0.12.3",
              "MetaPhlAn 4.1.1 using the mpa_vOct22_CHOCOPhlAnSGB_202403",
              "HUMAnN v4.0.0.alpha.2", "BAQLaVa v1.2.0-devel", "Nextflow 25.10.8",
              "v2.4.2, commit 06f4f47 (1 sample)"):
        assert v in prose
    assert "not recorded" not in prose
    assert "releases/tag/v1.2.0-devel" in text and "doi:10.1093/nar/gkz862" in text
    assert "Kraken" not in text.split("## 5. How to cite")[1]  # run, but not delivered or cited


M = "lake.cmgd_meta"
OLM_ITEMS = [{**_item("RS.a", "completed", "S1"), "biosample_id": "SAMN1"},  # by BioSample
             _item("RS.b", "completed", "S1"),                               # by run (SRRb)
             _item("RS.g", "completed", "S1"),                               # cMD-curated: no olm_*
             _item("RS.r", "completed", "S1")]                               # retired by Olm


@pytest.fixture
def lake(tmp_path, monkeypatch):
    """An empty local lake; returns ``connect()``, which is also what ``deliver`` opens."""
    import cdsci.lake

    settings = cdsci.lake.Settings(lake_backend="local", storage_base_uri=f"file://{tmp_path}/lake")
    real = cdsci.lake.lake_connect

    def connect(read_only=False):
        return real(settings, read_only=read_only)

    monkeypatch.setattr(store, "get_settings", lambda: settings)
    monkeypatch.setattr(cdsci.lake, "lake_connect", connect)
    monkeypatch.setattr(source, "locate", lambda w, v, k: f"r2:x/{k}")
    monkeypatch.setattr(source, "fetch", lambda prefix, sub: _manifest(prefix.rsplit("/", 1)[1], "c1")
                        if sub == "manifest.json" else None)
    return connect


@pytest.fixture
def meta_lake(lake):
    """``lake.cmgd_meta`` with two Olm releases (R1 pinned) and two cMD commits (abc
    pinned); returns ``connect()``."""
    con = lake()
    con.execute(f"CREATE SCHEMA {M}")
    con.execute(f"""CREATE TABLE {M}.source_releases AS SELECT source, release, package_version, doi, license,
        'https://example.org/' || release || '.zip' AS url, 'sha-' || release AS sha256, now() AS loaded_at, pinned
        FROM (VALUES ('olm', 'R1', '1.0.0', '10.1/one', 'CC-BY-4.0', true),
                     ('olm', 'R2', '2.0.0', NULL, 'CC-BY-4.0', false),
                     ('cmd', 'abc', NULL, NULL, 'CC0-1.0', true), ('cmd', 'def', NULL, NULL, 'CC0-1.0', false))
        t(source, release, package_version, doi, license, pinned)""")
    con.execute(f"""CREATE TABLE {M}.olm_samples_wide AS SELECT * FROM (VALUES
        ('R1', 'SAMN1', NULL, 'healthy', 0.9, 'R1', 'adult'), ('R2', 'SAMN1', NULL, 'IBD', 0.8, 'R3', 'adult'),
        ('R1', 'SRRb', NULL, 'disease', 0.5, 'R2', 'infant'), ('R2', 'SRRb', NULL, 'disease', 0.5, 'R2', 'infant'),
        ('R1', 'SRRg', NULL, 'curated', 1.0, 'R1', 'adult'), ('R1', 'SRRr', 'R1', 'stale', 1.0, 'R1', 'adult'))
        t(release, sample_key, release_retired, health_condition, health_condition__confidence,
          health_condition__route, age_category)""")
    con.execute(f"CREATE TABLE {M}.sample_xref AS SELECT 'RS.g' AS readset_id, 'SRRg' AS run_accession")
    con.execute(f"""CREATE TABLE {M}.sample_values AS SELECT 'cmd' AS source, release, 'g' AS sample,
        ['SRRg'] AS run_accessions, 'disease' AS field, value, 'disease' AS source_field, value AS value_raw,
        NULL::VARCHAR AS value_unit, NULL::VARCHAR AS value_ontology, 'c' AS curator
        FROM (VALUES ('abc', 'cmd-old'), ('def', 'cmd-new')) t(release, value)""")
    con.close()
    return lake


def _pin(con, **pins):
    for src, release in pins.items():
        con.execute(f"UPDATE {M}.source_releases SET pinned = (release = ?) WHERE source = ?", [release, src])


def _olm_build(out, olm=True):
    d = deliver.build(REG, OLM_ITEMS, ["S1"], "t", out, today=TODAY, olm=olm)
    samples = {s["readset_id"]: s for s in
               csv.DictReader(deliver.read_text(d / "samples.tsv.gz"), delimiter="\t")}
    return samples, " ".join((d / "README.md").read_text().split()), (d / "METHODS.md").read_text()


def test_olm_columns_for_uncurated_samples_by_biosample_or_run(tmp_path, meta_lake):
    samples, _, _ = _olm_build(tmp_path / "out")
    assert list(samples["RS.a"])[-4:] == ["olm_health_condition", "olm_health_condition__confidence",
                                          "olm_health_condition__route", "olm_age_category"]
    assert (samples["RS.a"]["olm_health_condition"], samples["RS.a"]["olm_age_category"]) == (
        "healthy", "adult")
    assert samples["RS.b"]["olm_health_condition__route"] == "R2"
    assert samples["RS.g"]["olm_health_condition"] == "" and samples["RS.g"]["disease"] == "cmd-old"
    assert samples["RS.r"]["olm_health_condition"] == ""  # retired, as in olm_sample_values
    samples, readme, methods_md = _olm_build(tmp_path / "no-olm", olm=False)
    assert "olm_health_condition" not in samples["RS.a"] and samples["RS.g"]["disease"] == "cmd-old"
    assert "Microbiome Repo" not in readme + methods_md


def test_samples_have_one_cmd_age_in_years(tmp_path, meta_lake):  # #288
    """`age_years` is the view's normalized value, and no raw `age` stands next to it."""
    con = meta_lake()
    con.execute(f"INSERT INTO {M}.sample_values BY NAME SELECT * REPLACE ('age_years' AS field, "
                f"'1.03' AS value, 'age' AS source_field, '378' AS value_raw, 'Day' AS value_unit) "
                f"FROM {M}.sample_values WHERE release = 'abc'")
    con.close()
    samples, readme, _ = _olm_build(tmp_path / "out")
    assert samples["RS.g"]["age_years"] == "1.03" and "age" not in samples["RS.g"]
    assert "one age in years" in readme
    con = meta_lake()
    con.execute(f"UPDATE {M}.sample_values SET value = NULL, value_raw = 'Not applicable' WHERE field = 'age_years'")
    con.close()
    samples, _, _ = _olm_build(tmp_path / "none")
    assert "Not applicable" not in samples["RS.g"].values()
    assert samples["RS.g"]["age_years"] == ""  # the column stays


def test_metadata_attribution_follows_the_pinned_release(tmp_path, meta_lake):
    """The release, package, DOI and sha256 named are those of the values delivered (#331)."""
    samples, readme, methods_md = _olm_build(tmp_path / "r1")
    assert samples["RS.a"]["olm_health_condition"] == "healthy"
    cite = "Microbiome Repo, release R1 (data package 1.0.0), OlmLab, doi:10.1/one, CC-BY-4.0"
    assert readme.count(cite) == 2 and cite in methods_md
    assert "release `R1`" in readme and "https://example.org/R1.zip, sha256 `sha-R1`" in readme
    assert "cMD curation commit abc" in readme

    con = meta_lake()
    _pin(con, olm="R2", cmd="def")
    sid = con.sql("SELECT max(snapshot_id) FROM lake.snapshots()").fetchall()[0][0]
    con.close()
    samples, readme, methods_md = _olm_build(tmp_path / "r2")
    assert samples["RS.a"]["olm_health_condition"] == "IBD" and samples["RS.g"]["disease"] == "cmd-new"
    cite = "Microbiome Repo, release R2 (data package 2.0.0), OlmLab, CC-BY-4.0"
    assert readme.count(cite) == 2 and cite in methods_md
    assert "sha256 `sha-R2`" in readme and f"lake snapshot {sid})" in readme
    assert "cMD curation commit def" in readme
    assert "release R1" not in readme + methods_md and "sha-R1" not in readme


def test_metadata_is_read_at_one_snapshot(tmp_path, meta_lake, monkeypatch):
    """A pin move or reload between the reads doesn't reach the deliverable."""
    real, moved = publish._source_releases, []

    def then_move(con, sid):
        rows = real(con, sid)
        _pin(con, olm="R2", cmd="def")
        con.execute(f"UPDATE {M}.olm_samples_wide SET health_condition = 'reloaded'")
        moved.append(sid)
        return rows

    # writable, so the hook can change the lake on the connection the build reads with
    monkeypatch.setattr("cdsci.lake.lake_connect", lambda read_only: meta_lake())
    monkeypatch.setattr(publish, "_source_releases", then_move)
    samples, readme, _ = _olm_build(tmp_path / "out")
    assert moved
    assert samples["RS.a"]["olm_health_condition"] == "healthy" and samples["RS.g"]["disease"] == "cmd-old"
    assert "release `R1`" in readme and "commit abc" in readme and f"lake snapshot {moved[0]})" in readme


def test_unreachable_lake_means_no_metadata_and_no_attribution(tmp_path, meta_lake, monkeypatch, capsys):
    def down(read_only):
        raise OSError("lake down")

    monkeypatch.setattr("cdsci.lake.lake_connect", down)
    samples, readme, methods_md = _olm_build(tmp_path / "out")
    assert not [c for c in samples["RS.a"] if c.startswith("olm_") or c == "disease"]
    assert "**not included**" in readme and "Microbiome Repo" not in readme + methods_md
    assert "lake down" in capsys.readouterr().err


def test_olm_read_failure_keeps_cmd_metadata(tmp_path, meta_lake, capsys):
    con = meta_lake()
    con.execute(f"ALTER TABLE {M}.olm_samples_wide DROP COLUMN release_retired")
    con.close()
    samples, readme, methods_md = _olm_build(tmp_path / "out")
    assert samples["RS.g"]["disease"] == "cmd-old" and "cMD curation commit abc" in readme
    assert "olm_health_condition" not in samples["RS.a"]
    assert "Microbiome Repo" not in readme + methods_md
    assert "no Olm metadata" in capsys.readouterr().err


def _olm_zip(path, values, matched=True):
    """An Olm data package of release R1: ``values`` is {sample_key: health_condition};
    without ``matched``, no value has its determination."""
    import duckdb

    rows = ", ".join(f"('{k}', '{v}')" for k, v in values.items())
    v = f"(VALUES {rows}) t(sample_key, health_condition)"
    tables = {
        "gut_studies.parquet": "SELECT 'PRJ1' AS study_accession",
        "gut_runs.parquet": f"SELECT 'SRR' || sample_key AS run_accession, sample_key FROM {v}",
        "gut_sample_metadata_wide.parquet":
            "SELECT sample_key, 'PRJ1' AS study_accession, sample_key AS biosample_accession, "
            "NULL::VARCHAR AS release_retired, health_condition, 0.9 AS health_condition__confidence, "
            f"'R1' AS health_condition__route FROM {v}",
        "gut_sample_determinations.parquet":
            f"SELECT sample_key, 'health_condition' AS field_name, '{'R1' if matched else 'R9'}' AS route, "
            f"'parser' AS determined_by, 'biosample' AS evidence_source, NULL::VARCHAR AS release_retired FROM {v}",
        "gut_sandpiper_sample_summary.parquet": f"SELECT sample_key FROM {v}"}
    version = {"release_id": "R1", "package_version": "1.0.0", "tables": {}}
    with zipfile.ZipFile(path, "w") as z, duckdb.connect() as con:
        for name, sql in tables.items():
            f = path.with_name(name)
            con.execute(f"COPY ({sql}) TO '{f}' (FORMAT parquet)")
            version["tables"][name] = {"sha256": hashlib.sha256(f.read_bytes()).hexdigest(),
                                       "rows": 1 if name == "gut_studies.parquet" else len(values)}
            z.write(f, name)
        z.writestr("VERSION.json", json.dumps(version))
    return str(path)


def _load_olm(src):
    con = store.connect()
    try:
        store.load_olm(con, src)
    finally:
        con.close()


def test_olm_only_lake_and_a_rejected_reload_of_its_release(tmp_path, lake):
    """Olm is delivered from a lake with no cMD release or views, and loading another
    zip as the same release changes neither the values nor their attribution."""
    good = _olm_zip(tmp_path / "good.zip", {"SAMN1": "healthy"})
    sha = hashlib.sha256((tmp_path / "good.zip").read_bytes()).hexdigest()
    _load_olm(good)

    def check(out):
        samples, readme, _ = _olm_build(tmp_path / "out" / out)
        assert samples["RS.a"]["olm_health_condition"] == "healthy"
        assert f"good.zip, sha256 `{sha}`" in readme and "**not included**" in readme

    check("before")
    for name, matched in (("unmatched.zip", False), ("valid.zip", True)):
        with pytest.raises(ValueError, match="already loaded"):
            _load_olm(_olm_zip(tmp_path / name, {"SAMN1": "IBD"}, matched))
        check(name)
    _load_olm(good)  # the recorded zip still reloads
    check("reloaded")


def test_failed_first_olm_load_leaves_nothing_in_the_release_loaded_next(tmp_path, lake):
    with pytest.raises(ValueError, match="not 1:1"):
        _load_olm(_olm_zip(tmp_path / "bad.zip", {"SAMN1": "IBD", "SRRb": "stale"}, matched=False))
    _load_olm(_olm_zip(tmp_path / "good.zip", {"SAMN1": "healthy"}))
    samples, _, _ = _olm_build(tmp_path / "out")
    assert samples["RS.a"]["olm_health_condition"] == "healthy"
    assert samples["RS.b"]["olm_health_condition"] == ""


def test_record_delivery_replaces_same_day_row(tmp_path):
    from cdsci.lake import Settings

    from nextflow_telemetry.etl import lake

    con = lake.connect(Settings(lake_backend="local", storage_base_uri=f"file://{tmp_path}/lake"))
    d = tmp_path / "x" / "2026-10-19"
    d.mkdir(parents=True)
    with gzip.open(d / "samples.tsv.gz", "wt") as f:
        f.write("readset_id\nRS.a\nRS.b\n")
    (d / "MANIFEST.sha256").write_text("abc  samples.tsv.gz\n")
    deliver.record(con, d, "x", REG, ["B", "A"], recipient="Long")
    row = deliver.record(con, d, "x", REG, ["B", "A"], recipient="Long", issue="seandavi/curatedMetagenomicsNextflow#35")
    assert row["url"].endswith("/deliverables/x/2026-10-19/index.html")
    got = con.execute("SELECT n_samples, collections, expires::VARCHAR, issue "
                      "FROM lake.cmgd.deliveries").fetchall()
    assert got == [(2, ["A", "B"], "2027-01-17",
                    "https://github.com/seandavi/curatedMetagenomicsNextflow/issues/35")]


def test_issue_url_needs_a_repo():
    u = "https://github.com/seandavi/curatedMetagenomicsNextflow/issues/35"
    assert deliver.issue_url("seandavi/curatedMetagenomicsNextflow#35") == u
    assert deliver.issue_url(u) == u
    for bad in ("#35", "35", "cMN#35", "https://example.com/a/b/issues/3"):
        try:
            deliver.issue_url(bad)
        except ValueError:
            continue
        raise AssertionError(bad)
