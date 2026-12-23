"""_normalize_sqlalchemy_uri: asyncpg driver and the libpq TLS parameters (#442)."""
from nextflow_telemetry.config import _normalize_sqlalchemy_uri as normalize


def test_adds_asyncpg_driver() -> None:
    assert normalize("postgresql://u:p@h/db") == "postgresql+asyncpg://u:p@h/db"


def test_planetscale_url_shape() -> None:
    url = "postgresql://u:p%40x@h:5432/db?sslmode=verify-full&sslrootcert=system"
    assert normalize(url) == "postgresql+asyncpg://u:p%40x@h:5432/db?ssl=verify-full"


def test_other_sslrootcert_is_kept() -> None:
    out = normalize("postgresql://u:p@h/db?sslmode=verify-full&sslrootcert=/etc/x.pem")
    assert "sslrootcert=%2Fetc%2Fx.pem" in out or "sslrootcert=/etc/x.pem" in out


def test_asyncpg_url_without_query_is_unchanged() -> None:
    url = "postgresql+asyncpg://u:p@h:5432/db"
    assert normalize(url) == url
