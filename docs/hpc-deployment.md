# HPC deployment guide

One procedure for every SLURM cluster (Alpine, Anvil, Bridges-2 and FASRC).
Paths, variables and the file inventory are in [`hpc-layout.md`](hpc-layout.md).

## Architecture

```
┌──────────────────────────────┐        ┌──────────────────────────┐
│  Worker control plane (cf/)  │◄───────│  login node              │
│  nf-telemetry.seandavi       │ HTTPS  │  nf-client daemon (tmux) │
│  .workers.dev                │        │  claims batches, sbatch  │
└──────────────────────────────┘        └──────────┬───────────────┘
         ▲                                         │ sbatch
         │ -with-weblog, run-wrapper events        ▼
         │                              ┌──────────────────────────┐
         └──────────────────────────────│  SLURM wrapper job        │
                                        │  runs nextflow, which     │
                                        │  submits per-sample tasks │
                                        └──────────────────────────┘
```

The daemon runs on the cluster and only makes outbound HTTPS calls
([ADR 0001](adr/0001-pull-mode-orchestration.md)). The daemon's dispatch calls
carry the bearer token; `/telemetry` and `/runs/{run}/event` are open. The
wrapper job's only secret is the R2 write key for `-profile r2`
([ADR 0008](adr/0008-object-storage-on-r2.md)), which the Nextflow driver uses
for the `publishDir` copy.

## First-time setup on a cluster

```bash
# from a workstation with this repo
scp config/nf_tel.env.<cluster> <cluster>:~/.nf_tel.env
gcloud secrets versions access latest --secret=cdsci-nf-telemetry-v2-api-token --project=cdsci-infra \
  | sed 's/^/export NF_OPERATOR_TOKEN=/' \
  | ssh <cluster> 'umask 077; cat > ~/.nf_tel.secrets'
g() { gcloud secrets versions access latest --secret=$1 --project=cdsci-infra; }
# GitHub token for Nextflow's per-run pipeline clones (unauthenticated API: 60/h per cluster IP)
g cmgd-nextflow-github-token | sed 's/^/export GITHUB_TOKEN=/' | ssh <cluster> 'umask 077; cat > ~/.nf_tel.github'
printf 'export R2_ACCOUNT_ID=%s\nexport R2_ACCESS_KEY_ID=%s\nexport R2_SECRET_ACCESS_KEY=%s\n' \
  "$(g cdsci-r2-account-id)" "$(g cdsci-r2-access-key-id)" "$(g cdsci-r2-secret-access-key)" \
  | ssh <cluster> 'umask 077; cat > ~/.nf_tel.r2'

# on the cluster
echo '[ -f ~/.nf_tel.env ] && . ~/.nf_tel.env' >> ~/.bash_profile
source ~/.nf_tel.env
mkdir -p $NF_TEL_DAEMON $NF_TEL_LOGS $NF_TEL_STORE
git clone https://github.com/seandavi/nextflow_telemetry $NF_TEL_REPO
uv tool install --python 3.13 "nf-client @ git+file://$NF_TEL_REPO@$(git -C $NF_TEL_REPO rev-parse HEAD)#subdirectory=packages/nf_client"
curl -fsSL https://get.nextflow.io -o $NF_TEL_DAEMON/nextflow && chmod +x $NF_TEL_DAEMON/nextflow   # pinned by NXF_VER
```

The daemon checks these files before each claim. If a key is missing or GitHub rejects the
token, it claims nothing and sends the reason in its heartbeat, which the health report and
the Infra page show. A fixed file takes effect within about a minute, without a restart.

Before the first start, render the template and let SLURM validate it without
claiming work:

```bash
sbatch --test-only <rendered script>
```

A partition, qos or account the cluster no longer accepts fails here instead of
on every batch.

## Pipeline prerequisites

- The reference store at `$NF_TEL_STORE` should be populated before running more
  than one batch at a time, or concurrent runs download the same databases.
- No per-release `nextflow pull`: every run clones the pipeline at its revision
  into `$WORKDIR/assets` (`NXF_ASSETS`, #192), so a new tag needs nothing on the
  clusters. `$NXF_HOME/assets` is no longer used by dispatched runs.

### Launching from a local pipeline copy

By default every run clones the pipeline from GitHub, so no run starts while GitHub is
unreachable or its API limit is used up. With this setting in the client yaml, runs launch
from a copy on the cluster instead (#565). It is off unless set:

```yaml
submission:
  pipeline_mirror: "${NF_TEL_HOME}/pipelines"   # persistent storage that compute nodes can read
```

- The daemon keeps one bare Git copy per tag, under 1 MB, such as
  `pipelines/github.com/seandavi/curatedMetagenomicsNextflow.git/2.5.2/curatedMetagenomicsNextflow.git`.
  After claiming a batch it looks for the registered tag's copy, and contacts GitHub only if
  there is none. A lock file per repository keeps two fetches from overlapping.
- Each job still makes its own checkout in `$WORKDIR/assets`, from the copy. It checks that the
  checkout is at the commit the daemon found, and doesn't start the run otherwise. `nf-client`
  writes that check and `submit_slurm.sh.j2` only places it; the daemon submits nothing if its
  copy of the template leaves it out.
- Only tags launch. A branch or a commit SHA is refused.
- The manifest's revision is always the registered tag. A GitHub launch can record another tag
  of the same commit instead, even one added later (Nextflow 25.10.8). So on a cluster with this
  setting, run only releases whose commit has one tag, and never add a second tag to that commit
  while the release is in use. Otherwise the label depends on which cluster ran the sample.
  Nothing enforces this; the commit is the same either way.
- A tag never moves in the copy. If one is moved on GitHub, this cluster keeps the old commit;
  release a new tag instead.
- The GitHub token is neither checked nor needed on that cluster. R2 keys still are.

When the daemon can't get a tag, it doesn't submit the batch. The claim expires after 5
minutes and its samples return to the queue without using a retry. The daemon then claims
nothing for 5 minutes, then 10, 20 and at most 30 between further failures, and its heartbeat
says why, as for missing credentials. Runs already submitted continue.

**Limit:** the server picks the version, and the daemon learns it only from the claim. So one
registration it can't launch holds up that cluster's other workflows too. Until that is solved,
set `dispatch.workflow_id` on a cluster with this setting to workflows registered by tag.
`cmgd_test` 0.45.1, which Alpine accepts, is registered by commit.

Nextflow plugins are separate from this: one missing from `$NXF_HOME/plugins` is still
downloaded at launch, and Nextflow asks its registry about plugins with no pinned version.

Before turning it on for a cluster:

1. Check that file locks work on the storage, from the login node. It must
   print `locked`:

   ```bash
   mkdir -p $NF_TEL_HOME/pipelines && cd $NF_TEL_HOME/pipelines
   flock -n probe.lock bash -c 'flock -n probe.lock true || echo locked'; rm probe.lock
   ```

   Where locks aren't supported, the daemon reports the error and submits nothing.
2. Run one sample the usual way and save its manifest. The next run overwrites it:
   `rclone copyto r2:cmgd-raw/<workflow_id>/<version>/<sample_id>/manifest.json github.json`.
3. Set `pipeline_mirror`, run the same sample again at the same revision, and save
   `mirror.json` the same way.
4. Compare them. This fails if the commit or revision label differs or is missing:

   ```bash
   python3 scripts/compare_pipeline_manifests.py github.json mirror.json
   ```

   The labels match only while the commit has one tag, so a pass here holds only as long as
   nobody adds another (see above). To list a release's tags:
   `git ls-remote --tags <repository_url> | grep <commit>`.
   `command_line` always differs: it names the copy instead of the GitHub URL.
5. Launch once from a compute node that can't reach GitHub.

To go back, remove the setting; the daemon re-reads the yaml on every poll. Delete the copy only
when no queued job still needs it.

## Loading work

Workflows and samples are registered against the control plane from any machine
with the operator token:

```bash
export NF_OPERATOR_TOKEN=$(gcloud secrets versions access latest --secret=cdsci-nf-telemetry-v2-api-token --project=cdsci-infra)
S=https://nf-telemetry.seandavi.workers.dev/api
nf-client register-workflow --server $S --id cmgd_nextflow --version 2.2.1 \
  --repo https://github.com/seandavi/curatedMetagenomicsNextflow --revision 23e89cd --max-retries 2
nf-client add-cmd --server $S --study ZellerG_2014 --limit 2 --reconcile
```

Do not use `nf-client submit --dry-run` as a smoke test: fetching a batch claims it.

A registration is one pipeline configuration ([ADR 0010](adr/0010-registrations-are-bundles.md)).
`--param key=value` (repeatable) pins pipeline params, which runs receive as
`-params-file params.json`; `--collection` (repeatable) limits the jobs to
samples in those collections. A cluster that serves several bundles lists
them in its client yaml:

```yaml
dispatch:
  workflow_id:
    - cmgd_humann3.9
    - cmgd_humann4a1
```

## Sample data model

| Field | Content |
|---|---|
| `sample_id` | md5 of the sorted, deduplicated run accessions (content address; outputs are published under it) |
| `ncbi_accession` | Semicolon-separated run accessions (e.g. `SRR001;SRR002`) |
| `biosample_id` | BioSample accession when known (set by study submissions; empty for cMD TSV loads) |

The submit template writes a TSV with columns `sample_id` and `NCBI_accession`
(the pipeline's column name) and passes it as `--metadata_tsv`.

## Concurrency

`max_concurrent_runs` caps wrapper jobs in the queue; the daemon checks `squeue`
before each submission. `dispatch.batch_size` is samples per wrapper job.
