# Contributing to Nextflow Telemetry

Thank you for your interest in contributing! The following guidelines will help you get started quickly and ensure a smooth review process.

---

## Table of Contents

- [Code of Conduct](#code-of-conduct)
- [Getting Started](#getting-started)
- [Development Setup](#development-setup)
- [Making Changes](#making-changes)
- [Testing](#testing)
- [Submitting a Pull Request](#submitting-a-pull-request)
- [Reporting Issues](#reporting-issues)

---

## Code of Conduct

Please be respectful and considerate in all interactions. We follow the [Contributor Covenant](https://www.contributor-covenant.org/) code of conduct.

---

## Getting Started

1. **Fork** the repository on GitHub.
2. **Clone** your fork locally:

   ```bash
   git clone https://github.com/<your-username>/nextflow_telemetry.git
   cd nextflow_telemetry
   ```

3. Add the upstream remote so you can pull in future changes:

   ```bash
   git remote add upstream https://github.com/seandavi/nextflow_telemetry.git
   ```

---

## Development Setup

The production server is the Cloudflare Worker in `cf/`. The Python API in
`src/nextflow_telemetry/{main.py,routers/,services/}` is being retired (#551), so please don't add
features there.

Prerequisites, the local stack and the checks for each part of the repo are in the README:
[Development](README.md#development). In short:

```bash
just sync                   # Python dependencies
(cd cf && npm ci)           # Worker dependencies
just v2-local               # local Postgres + the Worker on http://127.0.0.1:8787
```

---

## Making Changes

1. Create a feature branch from `main`:

   ```bash
   git checkout -b feature/my-feature
   ```

2. Follow the project coding style ([AGENTS.md](AGENTS.md#coding-style)):
   - Keep route handlers thin; control-plane SQL belongs in `cf/src/control-store.ts`.
   - Python: PEP 8 with 4-space indentation, `snake_case`, SQLAlchemy Core (non-ORM), and logging
     over `print`.

3. Keep commits focused and use an imperative subject line, e.g.:
   - `feature: add retry metrics endpoint`
   - `fix: handle missing trace field in telemetry payload`
   - `docs: update README quickstart`

---

## Testing

Run the checks for what you changed before opening a PR:

```bash
# cf/
just worker-db                               # Postgres for the tests (Docker)
(cd cf && npm run typecheck && npm test)
just v2-local                                # in another terminal, then:
just contract

# Python, packages/nf_client/, frontend/
just ci                                      # mypy, pytest, nf-client tests, frontend build and check
```

Without Docker, `just typecheck` and `just test-offline` still run.

When adding non-trivial logic, please include tests: `cf/test/*.test.ts` for the Worker, `contract/` for the wire protocol, `tests/test_*.py` for Python.

---

## Submitting a Pull Request

1. Push your branch to your fork:

   ```bash
   git push origin feature/my-feature
   ```

2. Open a pull request against `main` on the upstream repository.

3. Fill in the PR template with:
   - **What changed and why.**
   - **Local verification steps** (commands you ran).
   - **Schema or environment changes** (new `.env` keys, DB migration files, etc.).
   - **Sample request/response** when API behavior changes.

4. A maintainer will review your PR. Please address any requested changes promptly.

---

## Reporting Issues

Please use [GitHub Issues](https://github.com/seandavi/nextflow_telemetry/issues) to report bugs or request features. When filing a bug report, include:

- Steps to reproduce the problem.
- Expected vs. actual behavior.
- Relevant log output or error messages.
- Your environment (OS, Python version, Docker version if applicable).
