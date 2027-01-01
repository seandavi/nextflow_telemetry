"""nf-meta: cMD unpivot, readset ids, and the views over a tiny in-memory schema."""
import csv
import io
import tarfile
from itertools import permutations

import duckdb
import pytest
from cdsci.lake import Settings

from nextflow_telemetry.meta import store, zoe, zoe_link


def test_unpivot_cmd_folds_ontology_and_unit_columns():
    cols = ["study_name", "sample_id", "age", "age_unit", "disease", "disease_ontology_term_id",
            "bmi", "curator", "ncbi_accession"]
    rows = [{"study_name": "X_2020", "sample_id": "s1", "age": "18", "age_unit": "Month",
             "disease": "Healthy", "disease_ontology_term_id": "NCIT:C115935", "bmi": "NA",
             "curator": "c", "ncbi_accession": "SRR1;SRR2"}]
    out = {r["field"]: r for r in store.unpivot_cmd(rows, cols, "X_2020")}
    assert set(out) == {"age", "disease"}  # bmi NA dropped; unit/ontology folded
    assert out["age"]["value_unit"] == "Month"
    assert out["disease"]["value_ontology"] == "NCIT:C115935"
    assert out["age"]["ncbi_accession"] == "SRR1;SRR2" and out["age"]["curator"] == "c"


def _cmd_archive(path, files):
    with tarfile.open(path, "w:gz") as tar:
        for name, text in files.items():
            info = tarfile.TarInfo(f"repo-sha/inst/curated/{name}")
            info.size = len(text.encode())
            tar.addfile(info, io.BytesIO(text.encode()))
    return path


def _cmd_lake(tmp_path, monkeypatch, files):
    """A local lake whose cMD download is an offline archive of ``files``."""
    tgz = _cmd_archive(tmp_path / "cmd.tgz", files)
    monkeypatch.setattr(store, "_fetch", lambda url, dest: tgz)
    return store.connect(Settings(_env_file=None, lake_backend="local",
                                  storage_base_uri=f"file://{tmp_path}/lake"))


def test_load_cmd_loads_both_layouts_and_reports_every_study(tmp_path, monkeypatch):  # #329
    sha = "a" * 40
    con = _cmd_lake(tmp_path, monkeypatch, {
        "README.md": "not a study",
        "New_2020/New_2020_sample.tsv": "sample_id\tage\tsex\nn1\t30\tMale\nn2\t31\tNA\nn3\tNA\tNA\n",
        "New_2020/New_2020_study.tsv": "study_name\nNew_2020\n",
        "Old_2017/Old_2017.tsv": "sample_id\tage\no1\t40\n",
        # Both layouts: the current one is read, the legacy one is reported, not merged.
        "Both_2013/Both_2013_sample.tsv": "sample_id\tage\nb1\t50\n",
        "Both_2013/Both_2013.tsv": "sample_id\tage\nb1\t99\nb2\t99\n",
        "OhJ_2016/OhJ_2016_metadata.txt.nocheck": "StudySampleId\tAge\nm1\t5\n",
        "OhJ_2016/mapping.txt": "MAPPED",
        "NoId_2018/NoId_2018.tsv": "sample\tage\nx\t1\n",
        "Other_2019/samples.tsv": "sample_id\tage\nx\t1\n",
        "Empty_2021/Empty_2021_sample.tsv": "sample_id\tage\n",
    })
    try:
        receipt = store.load_cmd(con, sha)
        loaded = con.execute(f"SELECT study_name, sample_id, field, value FROM {store.S}.cmd_sample_values "
                             "WHERE release = ? ORDER BY ALL", [sha]).fetchall()
    finally:
        con.close()
    assert loaded == [("Both_2013", "b1", "age", "50"), ("New_2020", "n1", "age", "30"),
                      ("New_2020", "n1", "sex", "Male"), ("New_2020", "n2", "age", "31"),
                      ("Old_2017", "o1", "age", "40")]
    assert receipt == {
        "release": sha,
        "studies": {"found": 7, "included": 3, "unsupported": 3, "skipped": 1},
        "samples": 4, "values": 5,
        "included": {
            "Both_2013": {"layout": "sample", "rows": 1, "samples": 1, "other_files": ["Both_2013.tsv"]},
            "New_2020": {"layout": "sample", "rows": 3, "samples": 2},
            "Old_2017": {"layout": "legacy", "rows": 1, "samples": 1}},
        "unsupported": {
            "NoId_2018": {"layout": "legacy", "rows": 1, "reason": "sample table has no sample_id column"},
            "OhJ_2016": {"reason": "no sample table in a supported layout",
                         "other_files": ["OhJ_2016_metadata.txt.nocheck", "mapping.txt"]},
            "Other_2019": {"reason": "no sample table in a supported layout",
                           "other_files": ["samples.tsv"]}},
        "skipped": {"Empty_2021": {"layout": "sample", "rows": 0, "reason": "no sample values"}}}


def test_load_cmd_refuses_a_release_with_no_loadable_study(tmp_path, monkeypatch):  # #329
    con = _cmd_lake(tmp_path, monkeypatch, {"X_2020/other.tsv": "sample_id\tage\ns\t1\n"})
    try:
        with pytest.raises(ValueError, match="no curated study could be loaded"):
            store.load_cmd(con, "b" * 40)
        assert con.execute(f"SELECT count(*) FROM {store.S}.source_releases").fetchone() == (0,)
    finally:
        con.close()


def test_readset_id_golden_vectors():  # ADR-0007
    assert store.readset_id(["SRR000001"]) == "RS.29BkNp8wxCWwuhVe3luQxYtv97BwdwjF"
    runs = ["ERR478958", "ERR478959", "ERR478960", "ERR478961",
            "ERR480454", "ERR480455", "ERR480456", "ERR480457"]
    assert store.readset_id(runs[::-1] + runs[:1]) == "RS.l29A5uBFtCKLgc-EPvUhj0hD6Q02Z7qj"
    assert store.readset_id([" SRR1\n", "ERR2", "DRR3 "]) == "RS.uFRI93utvCk3llTO2fQPqARuz-e6Lj_-"


@pytest.mark.parametrize("acc, runs", [
    (None, []), ("", []), (" ; ;", []), ("Not applicable", []), ("SAMN1;SRS2", []),
    ("SRR2;SRR1", ["SRR2", "SRR1"]),
    ("SRR1;SRR1", ["SRR1", "SRR1"]),
    (" SRR1 ;\tERR2\n;", ["SRR1", "ERR2"]),
    ("SRR1;SRS2;Not applicable;srr3", ["SRR1"]),  # unlike registration, invalid tokens are dropped
    ("SRR1,SRR2", []), ("SRR1 SRR2;SRR3", ["SRR3"]),  # only ';' delimits
])
def test_runs_keeps_the_valid_semicolon_tokens(acc, runs):
    assert store._runs(acc) == runs


def test_load_xref_predicts_the_pinned_readset_ids(tmp_path, monkeypatch):
    """Ids pinned from the digest meta.store computed itself before #590."""
    monkeypatch.setattr(store, "_v2_samples", lambda: [
        {"readset_id": "RS.stored", "ncbi_accession": "SRR9", "biosample_id": "SAM9"},  # kept, never recomputed
        {"readset_id": None, "ncbi_accession": "SRR8", "biosample_id": None}])
    con = store.connect(Settings(_env_file=None, lake_backend="local",
                                 storage_base_uri=f"file://{tmp_path}/lake"))
    try:
        con.execute(f"""INSERT INTO {store.S}.source_releases (source, release, pinned) VALUES
            ('olm', 'R1', true), ('cmd', 'abc', true), ('cmd', 'old', false)""")
        con.execute(f"""CREATE TABLE {store.S}.olm_runs AS SELECT * FROM (VALUES
            ('R1', 'ERR2', 'SAM1', 'PRJ1', 'SAMEA1', 'ERS1'), ('R1', 'SRR1', 'SAM1', 'PRJ1', 'SAMEA1', 'ERS1'),
            ('R1', 'DRR3', 'SAM1', 'PRJ1', 'SAMEA1', 'ERS1'), ('R1', 'bad', 'SAM1', 'PRJ1', 'SAMEA1', 'ERS1'),
            ('R1', 'bad', 'SAM2', 'PRJ1', 'SAMEA2', 'ERS2'), ('R1', 'SRR7', NULL, 'PRJ1', NULL, NULL))
            t(release, run_accession, sample_key, study_accession, sample_accession, secondary_sample_accession)""")
        con.execute(f"""CREATE TABLE {store.S}.cmd_sample_values AS SELECT * FROM (VALUES
            ('abc', 'SRR1;ERR2;DRR3'), ('abc', ' DRR3; SRR1 ;ERR2;SRR1;'), ('abc', 'SRR000001;SRS5'),
            ('abc', NULL), ('abc', ''), ('abc', 'Not applicable'), ('old', 'SRR6'))
            t(release, ncbi_accession)""")
        mixed, single = "RS.uFRI93utvCk3llTO2fQPqARuz-e6Lj_-", "RS.29BkNp8wxCWwuhVe3luQxYtv97BwdwjF"
        store.load_xref(con)
        assert con.execute(f"SELECT readset_id, run_accession, biosample, origins FROM {store.S}.sample_xref "
                           "ORDER BY ALL").fetchall() == [
            (single, "SRR000001", None, ["cmd"]),
            ("RS.stored", "SRR9", "SAM9", ["v2"]),
            (mixed, "DRR3", "SAMEA1", ["cmd", "olm"]),
            (mixed, "ERR2", "SAMEA1", ["cmd", "olm"]),
            (mixed, "SRR1", "SAMEA1", ["cmd", "olm"])]
    finally:
        con.close()


def test_load_xref_keeps_the_existing_key_of_a_non_ascii_accession(tmp_path, monkeypatch):
    """``\\d`` accepts any Unicode digit; a rebuild must not prune the key derived before #590."""
    legacy, run = "RS.A1dPLthzjVDJ1M6BXZgvQHY9SZKTEPYf", "SRR\u0661\u0662\u0663"
    monkeypatch.setattr(store, "_v2_samples", lambda: [])
    con = store.connect(Settings(_env_file=None, lake_backend="local",
                                 storage_base_uri=f"file://{tmp_path}/lake"))
    try:
        con.execute(f"INSERT INTO {store.S}.source_releases (source, release, pinned) VALUES ('cmd', 'abc', true)")
        con.execute(f"""CREATE TABLE {store.S}.olm_runs (release VARCHAR, run_accession VARCHAR, sample_key VARCHAR,
            study_accession VARCHAR, sample_accession VARCHAR, secondary_sample_accession VARCHAR)""")
        con.execute(f"CREATE TABLE {store.S}.cmd_sample_values AS SELECT 'abc' AS release, '{run}' AS ncbi_accession")
        con.execute(f"""CREATE TABLE {store.S}.sample_xref AS SELECT '{legacy}' AS readset_id, '{run}' AS run_accession,
            NULL::VARCHAR AS biosample, NULL::VARCHAR AS sra_sample, NULL::VARCHAR AS bioproject, ['cmd'] AS origins""")
        store.load_xref(con)
        assert con.execute(f"SELECT readset_id, run_accession FROM {store.S}.sample_xref").fetchall() == [(legacy, run)]
    finally:
        con.close()


def _base_schema(con):
    con.execute("CREATE SCHEMA m")
    con.execute("""CREATE TABLE m.source_releases AS SELECT * FROM (VALUES
        ('olm', 'R1', true), ('cmd', 'abc', true)) t(source, release, pinned)""")
    # One Olm sample (two runs) with age (from cMD) and sex (independent, disagrees).
    con.execute("""CREATE TABLE m.olm_samples_wide AS SELECT 'R1' AS release, 'PRJ1' AS study_accession,
        'SAM1' AS sample_key, 'SAM1' AS biosample_accession, NULL::VARCHAR AS release_retired,
        10958.0 AS age_at_collection_days, 0.9 AS age_at_collection_days__confidence,
        'R2' AS age_at_collection_days__route,
        'male' AS sex, 0.8 AS sex__confidence, 'R1' AS sex__route,
        NULL::DOUBLE AS bmi, NULL::DOUBLE AS bmi__confidence, NULL::VARCHAR AS bmi__route""")
    con.execute("""CREATE TABLE m.olm_determinations AS SELECT * FROM (VALUES
        ('R1', 'SAM1', 'age_at_collection_days', 'R2', 'external.cmd', 'import', NULL),
        ('R1', 'SAM1', 'sex', 'R1', 'biosample', 'parser', NULL))
        t(release, sample_key, field_name, route, evidence_source, determined_by, release_retired)""")
    con.execute("""CREATE TABLE m.olm_runs AS SELECT * FROM (VALUES
        ('R1', 'SRR1', 'SAM1', 'PRJ1'), ('R1', 'SRR2', 'SAM1', 'PRJ1'))
        t(release, run_accession, sample_key, study_accession)""")
    con.execute("""CREATE TABLE m.cmd_sample_values AS SELECT * FROM (VALUES
        ('cmd', 'abc', 'X_2020', 's1', 'SRR1;SRR2', 'c', 'age', '30.4', NULL, 'Year'),
        ('cmd', 'abc', 'X_2020', 's1', 'SRR1;SRR2', 'c', 'sex', 'Female', NULL, NULL),
        ('cmd', 'abc', 'X_2020', 's1', 'SRR1;SRR2', 'c', 'country', 'Japan', NULL, NULL))
        t(source, release, study_name, sample_id, ncbi_accession, curator, field, value,
          value_ontology, value_unit)""")
    con.execute(f"CREATE TABLE m.field_map AS SELECT * FROM read_csv('{store.HERE / 'field_map.csv'}', all_varchar=true)")
    con.execute(f"CREATE TABLE m.country_iso2 AS SELECT * FROM read_csv('{store.HERE / 'country_iso2.csv'}', all_varchar=true)")
    con.execute("CREATE TABLE m.sample_xref AS SELECT 'RS.x' AS readset_id, unnest(['SRR1', 'SRR2']) AS run_accession")
    con.execute("CREATE TABLE m.olm_sample_values AS "
                + store.olm_unpivot_sql(["age_at_collection_days", "bmi", "sex"], "m"))
    for table, columns in (("zoe_sample_values", zoe.COLUMNS), ("zoe_sample_link", zoe_link.COLUMNS)):
        con.execute(f"CREATE TABLE m.{table} ({', '.join(c + ' VARCHAR' for c in columns)})")


def test_views_unpivot_harmonize_and_compare():
    con = duckdb.connect()
    _base_schema(con)
    for name, sql in store.views_sql("m").items():
        con.execute(f"CREATE VIEW m.{name} AS {sql}")

    olm = con.execute("SELECT source_field, value_raw, route, evidence_source, run_accessions "
                      "FROM m.olm_sample_values ORDER BY 1").fetchall()
    assert olm == [("age_at_collection_days", "10958.0", "R2", "external.cmd", ["SRR1", "SRR2"]),
                   ("sex", "male", "R1", "biosample", ["SRR1", "SRR2"])]
    vals = dict(con.execute("SELECT source || ':' || field, value FROM m.sample_values").fetchall())
    assert vals == {"olm:age_years": "30.0", "olm:sex": "male", "cmd:age_years": "30.4",
                    "cmd:sex": "female", "cmd:country": "JP"}
    harm = dict(con.execute("SELECT field, source FROM m.sample_harmonized").fetchall())
    assert harm == {"age_years": "cmd", "sex": "cmd", "country": "cmd"}

    cmp = {(f, s): (b, a, d, c, o) for f, s, b, a, d, c, o in con.execute(
        "SELECT field, olm_rows, n_both, n_agree, n_disagree, n_cmd_only, n_olm_only "
        "FROM m.compare_cmd_olm").fetchall()}
    assert len(cmp) == 12  # 6 fields x {all, independent}
    assert cmp[("age_years", "all")] == (1, 1, 0, 0, 0)  # within 1 year
    assert cmp[("age_years", "independent")] == (0, 0, 0, 1, 0)  # external.cmd dropped
    assert cmp[("sex", "independent")] == (1, 0, 1, 0, 0)
    assert cmp[("bmi", "all")] == (0, 0, 0, 0, 0)

    with open(store.HERE / "field_map.csv") as f:
        assert {r["field"] for r in csv.DictReader(f)} == {
            "age_years", "sex", "country", "bmi", "antibiotics_current_use", "health_condition"}


@pytest.mark.parametrize(("age", "unit", "age_years", "want"), [
    ("23", "Year", "23", ("23.0", "age")),
    ("378", "Day", "1.03561643835616", ("1.03", "age")),  # converted age wins
    (None, None, "23", ("23.0", "age_years")),
    ("Not applicable", "Day", "23", ("23.0", "age_years")),  # age's unit is not age_years' unit
    ("NaN", None, "23", ("23.0", "age_years")),
    ("23", None, "Not applicable", ("23.0", "age")),
    (None, None, "Not applicable", (None, "age_years")),  # LassalleF_2017
    ("Not applicable", None, "unclear", (None, "age")),
])
def test_cmd_record_has_one_age(age, unit, age_years, want):  # #288
    with duckdb.connect() as con:
        _base_schema(con)
        con.execute("DELETE FROM m.cmd_sample_values WHERE field = 'age'")
        raw = [(f, v, u) for f, v, u in (("age", age, unit), ("age_years", age_years, None)) if v]
        con.executemany("INSERT INTO m.cmd_sample_values VALUES "
                        "('cmd', 'abc', 'X_2020', 's1', 'SRR1;SRR2', 'c', ?, ?, NULL, ?)", raw)
        for name, sql in store.views_sql("m").items():
            con.execute(f"CREATE VIEW m.{name} AS {sql}")
        assert con.execute("SELECT value, source_field FROM m.sample_values WHERE source = 'cmd' "
                           "AND field IN ('age', 'age_years')").fetchall() == [want]
        assert con.execute("SELECT value FROM m.sample_harmonized WHERE field = 'age_years'"
                           ).fetchall() == ([(want[0],)] if want[0] else [])
        n_both, n_olm_only = con.execute(
            "SELECT n_both, n_olm_only FROM m.compare_cmd_olm "
            "WHERE field = 'age_years' AND olm_rows = 'all'").fetchall()[0]
        assert (n_both, n_olm_only) == ((1, 0) if want[0] else (0, 1))


@pytest.mark.parametrize("candidates", list(permutations([
    ("age", "53"), ("age", "54"), ("age_years", "53"),
])))
def test_harmonized_ties_do_not_depend_on_input_order(candidates):
    with duckdb.connect() as con:
        _base_schema(con)
        con.execute("DELETE FROM m.cmd_sample_values WHERE field = 'age'")
        for field, value in candidates:
            con.execute("INSERT INTO m.cmd_sample_values VALUES "
                        "('cmd', 'abc', 'X_2020', 's1', 'SRR1;SRR2', 'c', ?, ?, NULL, 'Year')",
                        [field, value])
        for name, sql in store.views_sql("m").items():
            con.execute(f"CREATE VIEW m.{name} AS {sql}")
        assert con.execute("SELECT value, source, release FROM m.sample_harmonized "
                           "WHERE readset_id = 'RS.x' AND field = 'age_years'").fetchall() == [
            ("53.0", "cmd", "abc")]


def test_views_harmonize_zoe_precedence_sex_and_bmi_flag():
    con = duckdb.connect()
    _base_schema(con)
    con.execute("INSERT INTO m.source_releases VALUES ('zoe', 'Z1', true)")
    # (cohort, sample, link_status, runs, age, sex, bmi)
    samples = [("P3_US21", "P3_a", "resolved", "SRR1", "50", "female", "107.9"),
               ("P1", "P1_b", "resolved", "ERR9", "43", "M", "22.0"),
               ("P2", "predict2_1", "unresolved_no_key", None, None, "F", None),
               ("P3_US21", "P3_c", "ambiguous", "ERR7;ERR8", None, "male", None),
               ("P3_US21", "P3_lo", "resolved", "ERR21", None, None, "12"),
               ("P3_US21", "P3_hi", "resolved", "ERR22", None, None, "70"),
               ("P3_US21", "P3_lo2", "resolved", "ERR23", None, None, "11.9"),
               ("P3_US21", "P3_hi2", "resolved", "ERR24", None, None, "70.1")]
    for cohort, sample, status, runs, age, sex, bmi in samples:
        for field, v in (("age", age), ("sex", sex), ("bmi", bmi)):
            if v is not None:
                con.execute("INSERT INTO m.zoe_sample_values (release, cohort, bioproject, source_sample, "
                            "field, value_raw, value_unit, source) VALUES ('Z1', ?, 'PRJ', ?, ?, ?, "
                            "?, 'zoe')", [cohort, sample, field, v, {"age": "year", "bmi": "kg/m2"}.get(field)])
        con.execute("INSERT INTO m.zoe_sample_link (release, cohort, source_sample, link_status, "
                    "biosample, run_accessions) VALUES ('Z1', ?, ?, ?, 'SAMX', ?)",
                    [cohort, sample, status, runs])
    con.execute("INSERT INTO m.sample_xref VALUES ('RS.z', 'ERR9'), ('RS.amb', 'ERR7')")
    con.execute("""INSERT INTO m.olm_sample_values (source, release, study, sample, biosample, run_accessions,
        source_field, value_raw, confidence, route, evidence_source) VALUES
        ('olm', 'R1', 'PRJ1', 'SAM2', 'SAM2', ['ERR9'], 'sex', 'female', 0.9, 'R1', 'biosample')""")
    for name, sql in store.views_sql("m").items():
        con.execute(f"CREATE VIEW m.{name} AS {sql}")

    def harm(readset):
        return {f: (v, src, rel, flag) for f, v, src, rel, flag in con.execute(
            "SELECT field, value, source, release, value_flag FROM m.sample_harmonized "
            "WHERE readset_id = ?", [readset]).fetchall()}

    x = harm("RS.x")
    assert x["age_years"][1] == x["sex"][1] == "cmd"
    assert x["bmi"] == ("107.9", "zoe", "Z1", "implausible_bmi")
    assert harm("RS.z") == {"age_years": ("43.0", "zoe", "Z1", None), "sex": ("male", "zoe", "Z1", None),
                            "bmi": ("22.0", "zoe", "Z1", None)}
    assert harm("RS.amb") == {}
    assert con.execute("SELECT value, run_accessions FROM m.sample_values WHERE sample = 'predict2_1'"
                       ).fetchall() == [("female", None)]
    flags = dict(con.execute("SELECT sample, value_flag FROM m.sample_values WHERE field = 'bmi' "
                             "AND sample LIKE 'P3_%'").fetchall())
    assert flags == {"P3_a": "implausible_bmi", "P3_lo": None, "P3_hi": None,
                     "P3_lo2": "implausible_bmi", "P3_hi2": "implausible_bmi"}
