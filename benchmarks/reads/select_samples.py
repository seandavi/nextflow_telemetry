#!/usr/bin/env python3
"""Pick the benchmark read set from the cMD lake (read-only) and write samples.tsv.

Run in the cdsci-lake checkout, which has the lake client:

    CU_OPENALEX_LAKE_BACKEND=postgres uv run python <here>/select_samples.py <here>/samples.tsv

Each stratum takes samples study by study (one from every study, then a second, ...), in the
order of md5(SEED + readset_id), until its quota is full. The lake grows, so a later run can
pick differently: samples.tsv is the record, this is how it was made.
"""
from __future__ import annotations

import sys
from pathlib import Path

from cdsci.lake import lake_connect

SEED = "cmgd-bench-1"
VERSION = "2.3.0"
# Studies whose site is in the study record but not in any per-sample field.
STUDY_SITE = {
    "MoradiJ_2025": "oral", "MinK_2024a": "oral", "MinK_2024b": "oral", "BelstromD_2017": "oral",
    "BelstromD_2021": "oral", "KoohiMoghadamM_2023": "oral", "FengZ_2024": "oral",
    "ZaramelaLS_2022": "oral", "FarinaR_2019": "oral",
    "PRJNA208535": "vagina", "WangX_2025": "vagina", "FeehilyC_2020": "vagina", "JungDR_2025": "vagina",
    "ThiruppathyD_2025": "skin", "MoustafaA_2018": "urine",
    "LeeG_2026": "gut", "YoonS_2023": "gut", "PRJNA1573223": "gut", "PRJEB15388": "gut",
}
# SRA's copies of many of their runs are incomplete, so their depths are wrong (curatedMetagenomicsNextflow#158).
EXCLUDE = ("BoktorJC_2023", "KartalE_2022")
# Host DNA, and depth, that suit a general sample. Extremes have strata of their own.
OK = "surviving >= 0.5 and reads between 5e6 and 1.5e8"
# (stratum, quota, most per study, condition). Earlier strata choose first.
STRATA = [
    ("near_empty", 10, 1, "reads between 1e3 and 1e5 and reads_raw < 1e8"),
    ("mouse_gut", 12, 4, "site = 'mouse gut'"),
    ("milk", 4, 4, "site = 'milk'"),
    ("urine", 6, 6, "site = 'urine'"),
    ("nasal", 6, 6, "site = 'nasal'"),
    ("vagina", 18, 4, "site = 'vagina'"),
    ("skin", 18, 5, "site = 'skin'"),
    ("oral", 30, 3, "site = 'oral'"),
    ("gut_host_heavy", 6, 1, "site = 'gut' and surviving < 0.5 and reads > 1e5"),
    ("gut_infant", 18, 2, f"site = 'gut' and age in ('infant', 'neonate', 'newborn') and {OK}"),
    ("gut_ion_torrent", 5, 2, "site = 'gut' and platform = 'ION_TORRENT'"),
    ("gut_bgi", 5, 2, "site = 'gut' and platform in ('BGISEQ', 'DNBSEQ')"),
    ("gut_short_reads", 6, 1, f"site = 'gut' and platform = 'ILLUMINA' and read_length < 90 and {OK}"),
    ("gut_shallow", 6, 1, "site = 'gut' and reads between 1e5 and 5e6 and surviving >= 0.5"),
    ("gut_deep", 5, 1, "site = 'gut' and reads between 1.5e8 and 3e8"),
    ("gut_general", 45, 1, f"site = 'gut' and coalesce(age, '') not in ('infant', 'neonate', 'newborn') and {OK}"),
]
# Strata that also keep the original reads, for testing host removal.
KEEP_ORIGINAL = {"near_empty": 2, "vagina": 3, "skin": 3, "oral": 3, "nasal": 2, "gut_host_heavy": 3,
                 "gut_general": 2, "mouse_gut": 2}

COLUMNS = ("readset_id", "stratum", "study_name", "site", "age", "country", "host", "platform", "instrument", "layout",
           "read_length", "reads_raw", "reads", "surviving", "gbases_raw", "gbases", "n_runs", "keep_original", "has_humann4a2", "run_ids")


def main(out: Path) -> None:
    c = lake_connect(read_only=True)
    c.execute("SET memory_limit='40GB'; SET threads=12")
    c.execute(f"""create temp table q as
        select *, string_split(replace(run_ids, ',', ';'), ';') runs, trim(runs[1]) run from lake.cmgd.qc_metrics
        where workflow_id = 'cmgd_mpa4.2' and version = '{VERSION}'""")
    c.execute("""create temp table olm as select run_accession run, any_value(sample_key) sk
        from lake.cmgd_meta.olm_runs semi join q on q.run = run_accession group by 1""")
    c.execute("""create temp table wide as select sample_key sk, any_value(body_site_class) cls, any_value(age_category) age,
        any_value(country) country from lake.cmgd_meta.olm_samples_wide semi join olm on olm.sk = sample_key group by 1""")
    c.execute("""create temp table cmd as select trim(u) run, max(value) filter (field = 'body_site') site,
        max(value) filter (field = 'age_group') age, max(value) filter (field = 'country') country
        from (select field, value, unnest(string_split(replace(ncbi_accession, ',', ';'), ';')) u
              from lake.cmgd_meta.cmd_sample_values where field in ('body_site', 'age_group', 'country')) group by 1""")
    c.execute("""create temp table sra as
        select q.run, any_value(e.platform) platform, any_value(e.instrument_model) instrument, any_value(e.library_layout) layout,
               any_value(e.library_strategy) strategy, any_value(s.organism) organism,
               any_value(list_filter(s.attributes, z -> lower(z.tag) in ('host', 'specific_host', 'host_scientific_name'))[1].value) host
        from q join lake.omicidx.sra_run r on r.accession = q.run
        join lake.omicidx.sra_experiment e on e.accession = r.experiment_accession
        left join lake.omicidx.sra_sample s on s.accession = e.sample_accession group by 1""")
    c.execute("create temp table fixed(study_name varchar, site varchar)")
    c.executemany("insert into fixed values (?, ?)", list(STUDY_SITE.items()))
    c.execute(f"""create temp table pool as select q.readset_id, q.study_name, q.run_ids, len(q.runs) n_runs,
        q.reads_raw, q.reads_decontaminated reads, q.reads_surviving_fraction surviving,
        round(q.bases_raw / 1e9, 3) gbases_raw, round(q.bases_decontaminated / 1e9, 3) gbases,
        round(q.bases_raw / nullif(q.reads_raw, 0))::int read_length,
        case when sra.organism ilike '%mouse%' or sra.host ilike '%mus musculus%' then 'mouse gut'
             when cmd.site in ('feces', 'stool') then 'gut'      when cmd.site = 'oral cavity' then 'oral'
             when cmd.site = 'skin epidermis' then 'skin'        when cmd.site = 'nasal cavity' then 'nasal'
             when cmd.site is not null then cmd.site             when fixed.site is not null then fixed.site
             when wide.cls = 'primary' then 'gut' end site,
        case when sra.organism ilike '%mouse%' or sra.host ilike '%mus musculus%' then null
             else lower(coalesce(cmd.age, nullif(wide.age, 'unknown'))) end age,
        coalesce(iso.iso2, cmd.country, wide.country) country,
        case when sra.organism ilike '%mouse%' or sra.host ilike '%mus musculus%' then 'mouse' else 'human' end host,
        sra.platform, sra.instrument, sra.layout,
        q.readset_id in (select readset_id from lake.cmgd.qc_metrics where workflow_id = 'cmgd_humann4a2') has_humann4a2,
        md5(? || q.readset_id) h
        from q left join olm using (run) left join wide using (sk) left join cmd using (run) left join sra using (run)
        left join fixed using (study_name)
        left join (select name, any_value(iso2) iso2 from lake.cmgd_meta.country_iso2 group by 1) iso
            on iso.name = coalesce(cmd.country, wide.country)
        where coalesce(sra.strategy, 'WGS') <> 'AMPLICON' and coalesce(sra.organism, '') not ilike '%wastewater%'
          and coalesce(sra.organism, '') not in ('Bacillota bacterium', 'Escherichia coli') and len(q.runs) <= 8
          and q.study_name not in {EXCLUDE}""", [SEED])
    c.execute("create temp table picked as select *, '' stratum, 0::bigint rn from pool limit 0")
    for name, quota, per_study, where in STRATA:
        c.execute(f"""insert into picked select * exclude (k), '{name}', row_number() over (order by k, h) from (
            select *, row_number() over (partition by study_name order by h) k from pool
            where ({where}) and readset_id not in (select readset_id from picked)
            qualify k <= {per_study}) order by k, h limit {quota}""")
        n = c.execute("select count(*) from picked where stratum = ?", [name]).fetchone()[0]
        print(f"{name:<16} {n:>3} of {quota}" + ("" if n == quota else "   SHORT"), file=sys.stderr)
    keep = " or ".join(f"(stratum = '{s}' and rn <= {n})" for s, n in KEEP_ORIGINAL.items())
    rows = c.execute(f"""select {', '.join(x if x != 'keep_original' else f'({keep}) keep_original' for x in COLUMNS)}
        from picked order by stratum, rn""").fetchall()
    assert len({r[0] for r in rows}) == len(rows), "a sample was picked twice"
    out.write_text("".join("\t".join("" if v is None else str(v) for v in r) + "\n" for r in [COLUMNS, *rows]))
    print(f"{len(rows)} samples -> {out}", file=sys.stderr)


if __name__ == "__main__":
    main(Path(sys.argv[1]).resolve())
