"""Shared pytest fixtures.

Integration tests use a session-scoped testcontainers postgres instance, started
with its schema by the first test that needs it. Each integration test gets its own
FastAPI TestClient wired to the shared DB. Tests that need the container are marked
``db``; ``pytest -m "not db"`` runs the rest without Docker.
"""
from __future__ import annotations

import asyncio
import importlib
import os
import sys
import tempfile
from collections.abc import Generator

import pytest
from testcontainers.postgres import PostgresContainer

# config reads these at import; local directories keep tests off R2.
os.environ.setdefault("BLOB_STORE_URL", tempfile.mkdtemp(prefix="blobs-"))
os.environ.setdefault("EVENTS_ARCHIVE_URL", tempfile.mkdtemp(prefix="events-"))


def pytest_collection_modifyitems(items: list[pytest.Item]) -> None:
    for item in items:
        if "postgres_container" in getattr(item, "fixturenames", ()):
            item.add_marker("db")


# ---------------------------------------------------------------------------
# Postgres container — one per test session
# ---------------------------------------------------------------------------

@pytest.fixture(scope="session")
def postgres_container() -> Generator[PostgresContainer, None, None]:
    with PostgresContainer("postgres:16-alpine") as pg:
        yield pg


@pytest.fixture(scope="session")
def db_asyncpg_url(postgres_container: PostgresContainer) -> str:
    """asyncpg connection URL for the test database, with all tables created."""
    url = postgres_container.get_connection_url().replace(
        "postgresql+psycopg2://", "postgresql+asyncpg://"
    )
    from sqlalchemy.ext.asyncio import create_async_engine
    import nextflow_telemetry.control_db  # noqa: F401
    from nextflow_telemetry.db import metadata

    async def _create():
        engine = create_async_engine(url)
        async with engine.begin() as conn:
            await conn.run_sync(metadata.create_all)
        await engine.dispose()

    asyncio.run(_create())
    return url


# ---------------------------------------------------------------------------
# App-level fixtures (unit tests — mocked DB)
# ---------------------------------------------------------------------------

@pytest.fixture()
def app_module(monkeypatch: pytest.MonkeyPatch):
    """FastAPI app with DB init skipped (unit tests)."""
    monkeypatch.setenv("TELEMETRY_SKIP_DB_INIT", "1")
    if "nextflow_telemetry.main" in sys.modules:
        module = importlib.reload(sys.modules["nextflow_telemetry.main"])
    else:
        module = importlib.import_module("nextflow_telemetry.main")
    return module


# ---------------------------------------------------------------------------
# Integration fixtures — real DB
# ---------------------------------------------------------------------------

@pytest.fixture()
def integration_client(db_asyncpg_url: str):
    """TestClient wired to the testcontainers postgres DB."""
    os.environ["SQLALCHEMY_URI"] = db_asyncpg_url
    os.environ["TELEMETRY_SKIP_DB_INIT"] = "1"
    for mod_name in list(sys.modules):
        if mod_name.startswith("nextflow_telemetry"):
            del sys.modules[mod_name]
    module = importlib.import_module("nextflow_telemetry.main")

    from fastapi.testclient import TestClient
    with TestClient(module.app) as client:
        yield client, module


@pytest.fixture()
def db_url(db_asyncpg_url: str) -> str:
    return db_asyncpg_url


@pytest.fixture(autouse=True)
def clean_db(request):
    """Automatically clean the DB before any test that interacts with it."""
    if any(f in request.fixturenames for f in ("db_asyncpg_url", "db_url", "integration_client", "live_server")):
        db_asyncpg_url = request.getfixturevalue("db_asyncpg_url")
        from sqlalchemy.ext.asyncio import create_async_engine
        import nextflow_telemetry.control_db  # noqa: F401
        from nextflow_telemetry.db import metadata
        import asyncio

        async def _clean():
            engine = create_async_engine(db_asyncpg_url)
            async with engine.begin() as conn:
                for table in reversed(metadata.sorted_tables):
                    await conn.execute(table.delete())
            await engine.dispose()

        asyncio.run(_clean())

