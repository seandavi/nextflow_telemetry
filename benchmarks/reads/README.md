# Benchmark read set

200 samples for testing profilers and pipeline changes on real reads. **Nothing is downloaded
yet.** It replaces the unplanned archive of `rarefied.fastq` files deleted in #555.

- [`samples.tsv`](samples.tsv): the samples, with accessions. This is the record.
- [`select_samples.py`](select_samples.py): how they were picked (fixed seed; study by study within
  each group). The lake grows, so running it again later can give a different list.

| Group | Samples | What it is for |
|---|---:|---|
| `gut_general` | 45 | One each from 45 studies; adults, plus samples with no recorded age |
| `gut_infant` | 18 | Infants and newborns, 18 studies |
| `gut_deep`, `gut_shallow` | 5, 6 | More than 150M reads; 0.1M to 5M reads |
| `gut_host_heavy` | 6 | Less than half the reads survive host removal |
| `gut_short_reads`, `gut_ion_torrent`, `gut_bgi` | 6, 5, 5 | Read length under 90; other sequencers |
| `oral`, `skin`, `vagina` | 30, 18, 18 | |
| `nasal`, `urine`, `milk` | 6, 6, 4 | One study each; that is all we have |
| `mouse_gut` | 12 | Four studies |
| `near_empty` | 10 | 1,000 to 100,000 reads left |

## Columns

`reads`, `gbases` and `surviving` are after host removal; `reads_raw` and `gbases_raw` are before. All
come from `cmgd_mpa4.2` 2.3.0. `site`, `age` and `country` are empty when no source records them.
`keep_original` marks the 20 samples whose original reads are kept too, for testing host removal.

## Plan for the files

Full-depth reads after host removal, gzipped, plus the 20 originals: about 0.5 TB. The main copy goes in
the private R2 bucket `cmgd-private` under `benchmarks/reads/`, with checksums. Copies on cluster scratch
are temporary.

## Know before using it

- It is chosen for variety, not to represent the corpus. Don't use it to estimate corpus averages.
- Mouse samples have had *human* reads removed, not mouse reads, so `surviving` does not measure their
  mouse DNA.
- `BoktorJC_2023` and `KartalE_2022` are left out: SRA's copies of many of their runs
  are incomplete, so the recorded depths are wrong (seandavi/curatedMetagenomicsNextflow#158).
- Failed jobs are left out. They published nothing, and most failed while downloading.
- 30 runs have no FASTQ at ENA and must come from SRA.
