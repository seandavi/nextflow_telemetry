import os
from dataclasses import dataclass

from sqlalchemy.engine import make_url


def _as_bool(value: str) -> bool:
    return value.strip().lower() in {"1", "true", "yes", "on"}

def _normalize_sqlalchemy_uri(uri: str) -> str:
    # Ensure async SQLAlchemy uses asyncpg when URI is provided without explicit driver.
    # Also translate the libpq TLS parameters PlanetScale URLs carry (ADR-0014, #442):
    # asyncpg rejects `sslmode` as a keyword and has no `sslrootcert=system`; with
    # ssl=verify-full it takes its CA file from PGSSLROOTCERT.
    url = make_url(uri)
    if url.drivername == "postgresql":
        url = url.set(drivername="postgresql+asyncpg")
    query = dict(url.query)
    if "sslmode" in query:
        query["ssl"] = query.pop("sslmode")
    if query.get("sslrootcert") == "system":
        del query["sslrootcert"]
    return url.set(query=query).render_as_string(hide_password=False)


@dataclass
class Settings:
    SQLALCHEMY_URI: str
    SKIP_DB_INIT: bool
    CORS_ORIGINS: list[str]
    # OAuth + session — populated by deploy from GCP Secret Manager.
    # Empty defaults are valid in dev/test; /auth/login returns 503 until set.
    OAUTH_CLIENT_ID: str
    OAUTH_CLIENT_SECRET: str
    OAUTH_REDIRECT_URI: str
    SESSION_SECRET: str
    # Bearer token for every control-plane write (ADR-0013 §6): dispatch,
    # registration, workflows, daemons, admin. The event routes are exempt. Set to
    # the v2 API token (GSM cdsci-nf-telemetry-v2-api-token). When empty,
    # require_service is permissive (logs a one-time warning).
    DISPATCH_TOKEN: str
    # Operator/CI auth for mutating catalog endpoints (e.g. POST /submissions).
    # Separate from DISPATCH_TOKEN so operator/CI credentials and the daemon's
    # dispatch credential can be revoked independently. Empty ⇒ token auth is
    # disabled and those endpoints require a logged-in contributor/admin session.
    OPERATOR_TOKEN: str
    # Cookie domain — set to ".cancerdatasci.org" in prod so the cookie is
    # sent by the SPA at cmgd.cancerdatasci.org to the API at
    # nf-telemetry.cancerdatasci.org (same eTLD+1, so SameSite=Lax works).
    # Empty in local dev makes the cookie host-only.
    SESSION_COOKIE_DOMAIN: str
    # Where to send the user after a successful OAuth callback. Typically
    # the frontend origin in prod; "/" works in dev when the SPA is
    # proxied through the same origin.
    FRONTEND_URL: str
    # Historical metrics tier: DuckDB over v2's NDJSON event archive.
    # EVENTS_ARCHIVE_URL is the directory holding the dt=YYYY-MM-DD partitions;
    # a local path works for tests. The R2_* keys (cdsci-r2-* in GCP SM) are
    # needed only for r2:// URLs.
    EVENTS_ARCHIVE_URL: str
    EVENTS_ARCHIVE_REFRESH_SECONDS: float
    R2_ACCOUNT_ID: str
    R2_ACCESS_KEY_ID: str
    R2_SECRET_ACCESS_KEY: str
    # v2 control-plane API (the Worker): run → workflow attribution and
    # collection membership for the historical tier.
    V2_API_URL: str
    # Bearer token for v2 writes (GSM cdsci-nf-telemetry-v2-api-token). Empty
    # disables the submission write-through to v2 POST /samples.
    V2_API_TOKEN: str
    # Control-plane deadlines (ADR-0013 decision 4, #374). Names and units are v2's
    # (cf/wrangler.jsonc), so CLAIM_TTL_MINUTES=0.1 means the same on both targets.
    # The sweep and the daily retired-job archive are off until cutover (M8).
    CLAIM_TTL_MINUTES: float
    SUBMIT_BACKSTOP_HOURS: float
    LIVENESS_MINUTES: float
    DEADLINE_SWEEP_SECONDS: float
    DEADLINE_SWEEP_ENABLED: bool
    RETIRED_ARCHIVE_ENABLED: bool
    # Directory (r2:// or local path) for retired versions' gzipped NDJSON jobs.
    RETIRED_ARCHIVE_URL: str
    # Where task logs and run logs live: r2://<bucket>, or a local directory path.
    # No default: the service refuses to start without it, so a dev or contract
    # run can never write into the production bucket the Worker owns.
    BLOB_STORE_URL: str
    # R2 → Postgres event ingester (ADR-0013 §3, #375). Off until cutover (M8).
    # EVENT_INGEST_URL is the bucket root holding telemetry/events/ (r2://<bucket> or a
    # local directory); required when enabled.
    EVENT_INGEST_ENABLED: bool
    EVENT_INGEST_SECONDS: float
    EVENT_INGEST_URL: str

settings = Settings(
    SQLALCHEMY_URI=_normalize_sqlalchemy_uri(
        os.environ.get("SQLALCHEMY_URI", "postgresql://postgres:postgres@localhost:5432/cmdg_dev")
    ),
    SKIP_DB_INIT=_as_bool(os.environ.get("TELEMETRY_SKIP_DB_INIT", "0")),
    CORS_ORIGINS=os.environ.get("CORS_ORIGINS", "*").split(","),
    OAUTH_CLIENT_ID=os.environ.get("OAUTH_CLIENT_ID", ""),
    OAUTH_CLIENT_SECRET=os.environ.get("OAUTH_CLIENT_SECRET", ""),
    OAUTH_REDIRECT_URI=os.environ.get("OAUTH_REDIRECT_URI", "http://localhost:8000/auth/callback"),
    SESSION_SECRET=os.environ.get("SESSION_SECRET", "dev-insecure-do-not-use-in-prod"),
    DISPATCH_TOKEN=os.environ.get("DISPATCH_TOKEN", ""),
    OPERATOR_TOKEN=os.environ.get("OPERATOR_TOKEN", ""),
    SESSION_COOKIE_DOMAIN=os.environ.get("SESSION_COOKIE_DOMAIN", ""),
    FRONTEND_URL=os.environ.get("FRONTEND_URL", "/"),
    EVENTS_ARCHIVE_URL=os.environ.get("EVENTS_ARCHIVE_URL", "r2://nf-telemetry/telemetry/events"),
    EVENTS_ARCHIVE_REFRESH_SECONDS=float(os.environ.get("EVENTS_ARCHIVE_REFRESH_SECONDS", "300")),
    R2_ACCOUNT_ID=os.environ.get("R2_ACCOUNT_ID", ""),
    R2_ACCESS_KEY_ID=os.environ.get("R2_ACCESS_KEY_ID", ""),
    R2_SECRET_ACCESS_KEY=os.environ.get("R2_SECRET_ACCESS_KEY", ""),
    V2_API_URL=os.environ.get("V2_API_URL", "https://nf-telemetry.seandavi.workers.dev/api"),
    V2_API_TOKEN=os.environ.get("V2_API_TOKEN", ""),
    CLAIM_TTL_MINUTES=float(os.environ.get("CLAIM_TTL_MINUTES", "5")),
    SUBMIT_BACKSTOP_HOURS=float(os.environ.get("SUBMIT_BACKSTOP_HOURS", "168")),
    LIVENESS_MINUTES=float(os.environ.get("LIVENESS_MINUTES", "10")),
    BLOB_STORE_URL=os.environ.get("BLOB_STORE_URL", ""),
    DEADLINE_SWEEP_SECONDS=float(os.environ.get("DEADLINE_SWEEP_SECONDS", "30")),
    DEADLINE_SWEEP_ENABLED=_as_bool(os.environ.get("DEADLINE_SWEEP_ENABLED", "0")),
    RETIRED_ARCHIVE_ENABLED=_as_bool(os.environ.get("RETIRED_ARCHIVE_ENABLED", "0")),
    RETIRED_ARCHIVE_URL=os.environ.get("RETIRED_ARCHIVE_URL", "r2://nf-telemetry/archive/jobs"),
    EVENT_INGEST_ENABLED=_as_bool(os.environ.get("EVENT_INGEST_ENABLED", "0")),
    EVENT_INGEST_SECONDS=float(os.environ.get("EVENT_INGEST_SECONDS", "30")),
    EVENT_INGEST_URL=os.environ.get("EVENT_INGEST_URL", ""),
)
