"""Compare the historical metrics routes of two servers on the same time window (#446).

The reference is the production Worker (which proxies to the Python service, DuckDB over
the R2 event log); the candidate is a Worker serving them as SQL over task_events. Equal
means equal after `normalize`. Each candidate request is also timed, for the partitioning
rule in docs/specs/446-pg-hyperdrive-historical-metrics-as-sql.md ("Latency and the
partitioning rule").

    compare_historical_metrics.py --since 2026-08-01T00:00:00Z --until 2026-11-30T00:00:00Z \\
        [--reference https://nf-telemetry.cancerdatasci.org/api] \\
        [--candidate https://nf-telemetry-staging.seandavi.workers.dev/api] \\
        [--cohort ID ...] [--repeat 5]

Prints one JSON report; exits 1 if any request is unequal or isn't 200 on both sides.
Stdlib only.
"""
from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from typing import Any

REFERENCE = "https://nf-telemetry.cancerdatasci.org/api"
CANDIDATE = "https://nf-telemetry-staging.seandavi.workers.dev/api"
DROPPED = ("generated_at_utc", "telemetry_id")
TIMESTAMPS = ("utc_time", "bucket_start", "latest_process_completed_utc")
# Departure 1: the candidate counts only the events it stores, so these three differ by design.
INFORMATIONAL_EVENTS = ("started", "completed", "error")


def _utc_iso(value: str) -> str:
    t = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if t.tzinfo is None:
        t = t.replace(tzinfo=timezone.utc)
    t = t.astimezone(timezone.utc)
    return t.strftime("%Y-%m-%dT%H:%M:%S.") + f"{t.microsecond // 1000:03d}Z"


def normalize(body: Any) -> Any:
    """Drop generated_at_utc and telemetry_id; timestamps as UTC ISO with milliseconds and Z;
    floats to 6 decimals; lists of objects sorted (order is checked by the Worker unit tests)."""
    if isinstance(body, dict):
        return {
            k: _utc_iso(v) if k in TIMESTAMPS and isinstance(v, str) else normalize(v)
            for k, v in body.items() if k not in DROPPED
        }
    if isinstance(body, list):
        items = [normalize(x) for x in body]
        if items and all(isinstance(x, dict) for x in items):
            items.sort(key=lambda x: json.dumps(x, sort_keys=True))
        return items
    if isinstance(body, float):
        return round(body, 6)
    return body


def diff_paths(a: Any, b: Any, path: str = "$", limit: int = 5) -> list[str]:
    """The first `limit` JSON paths at which two normalized bodies differ."""
    out: list[str] = []

    def walk(x: Any, y: Any, p: str) -> None:
        if len(out) >= limit:
            return
        if isinstance(x, dict) and isinstance(y, dict):
            for k in sorted(x.keys() | y.keys()):
                if k not in x or k not in y:
                    out.append(f"{p}.{k}")
                else:
                    walk(x[k], y[k], f"{p}.{k}")
        elif isinstance(x, list) and isinstance(y, list):
            if len(x) != len(y):
                out.append(f"{p}[len {len(x)} != {len(y)}]")
            for i, (xi, yi) in enumerate(zip(x, y)):
                walk(xi, yi, f"{p}[{i}]")
        elif x != y:
            out.append(p)

    walk(a, b, path)
    return out[:limit]


def get(base: str, path: str) -> tuple[int, Any, float]:
    """(status, JSON body or None, elapsed ms)."""
    request = urllib.request.Request(base.rstrip("/") + path, headers={
        "accept": "application/json", "user-agent": "compare_historical_metrics/1"})
    started = time.perf_counter()
    try:
        with urllib.request.urlopen(request, timeout=300) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as e:
        status, raw = e.code, e.read()
    ms = (time.perf_counter() - started) * 1000
    try:
        return status, json.loads(raw), ms
    except ValueError:
        return status, None, ms


def request_paths(since: str, until: str) -> list[str]:
    window = f"since={since}&until={until}"
    ranked = f"{window}&min_samples=1"
    return [
        f"/metrics/processes/summary?{ranked}&limit=200",
        f"/metrics/processes/retries?{ranked}&limit=500",
        f"/metrics/processes/resources-by-attempt?{ranked}&limit=1000",
        f"/metrics/processes/failures?{ranked}&limit=500",
        f"/metrics/processes/failure-signatures?{window}&limit=1000",
        f"/metrics/processes/tasks?{window}&limit=1",
        f"/metrics/processes/tasks?{window}&status=FAILED&limit=500",
        f"/metrics/processes/timeline?{window}&bucket=day",
        f"/metrics/processes/timeline?{window}&bucket=hour",
    ]


def split_informational(body: Any) -> tuple[Any, list[Any]]:
    """The summary's event_mix rows that differ by design, taken out of the comparison."""
    if not (isinstance(body, dict) and isinstance(body.get("event_mix"), list)):
        return body, []
    mix = body["event_mix"]
    kept = [r for r in mix if r.get("event") not in INFORMATIONAL_EVENTS]
    return {**body, "event_mix": kept}, [r for r in mix if r.get("event") in INFORMATIONAL_EVENTS]


def compare(reference: str, candidate: str, path: str, repeat: int) -> dict[str, Any]:
    ref_status, ref_body, ref_ms = get(reference, path)
    timings: list[float] = []
    cand_status, cand_body = 0, None
    for _ in range(repeat):
        cand_status, cand_body, ms = get(candidate, path)
        timings.append(ms)
    ref_cmp, ref_info = split_informational(normalize(ref_body))
    cand_cmp, cand_info = split_informational(normalize(cand_body))
    equal = ref_status == cand_status == 200 and ref_cmp == cand_cmp
    return {
        "path": path,
        "reference_status": ref_status,
        "candidate_status": cand_status,
        "equal": equal,
        "differences": [] if equal else (diff_paths(ref_cmp, cand_cmp) if ref_status == cand_status == 200 else []),
        "informational": {"reference": ref_info, "candidate": cand_info} if ref_info or cand_info else None,
        "reference_ms": round(ref_ms),
        "p50_ms": round(statistics.median(timings)) if timings else None,
        "max_ms": round(max(timings)) if timings else None,
    }


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--since", required=True, help="ISO-8601 lower bound, e.g. 2026-08-01T00:00:00Z")
    parser.add_argument("--until", required=True, help="ISO-8601 upper bound")
    parser.add_argument("--reference", default=REFERENCE)
    parser.add_argument("--candidate", default=CANDIDATE)
    parser.add_argument("--cohort", action="append", default=[], help="collection id; repeatable")
    parser.add_argument("--repeat", type=int, default=5, help="times each candidate request is timed")
    args = parser.parse_args(argv)

    paths = request_paths(args.since, args.until)
    if args.cohort:
        status, failures, _ = get(args.reference, f"/metrics/processes/failures?since={args.since}&until={args.until}&min_samples=1&limit=500")
        top = [r["process"] for r in (failures or {}).get("rows", [])[:3]] if status == 200 else []
        paths += [
            f"/cohorts/{urllib.parse.quote(cohort, safe='')}/failures?process={urllib.parse.quote(process, safe='')}"
            "&all_workflows=true&limit=1000"
            for cohort in args.cohort for process in top
        ]
    results = [compare(args.reference, args.candidate, p, args.repeat) for p in paths]
    print(json.dumps({"reference": args.reference, "candidate": args.candidate, "since": args.since,
                      "until": args.until, "results": results}, indent=2))
    raise SystemExit(0 if all(r["equal"] for r in results) else 1)


if __name__ == "__main__":
    main()
