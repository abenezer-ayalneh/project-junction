# Phase 05 C01 local evidence — 2026-10-13

[Verification](./verification.json) and [requirement audit](./acceptance-audit.md) record the implemented scope and boundaries. `final-integration.log` is the passing final C01 PostgreSQL plus full built HTTP/worker run, including compatibility/populated upgrade/restore. `workspace-final.log` proves five-project lint/typecheck/unit checks, with later integration-test type/lint checks in their own logs. API/worker and web builds are recorded separately.

`broad-postgresql-and-fixture-diagnostic.log` proves all 376 PostgreSQL cases across 25 isolated suites. That command subsequently failed because the promotion smoke fixture ran twice; the runner sequencing was fixed and every built smoke check passed in the final run. The diagnostic log is retained transparently rather than represented as a passing whole command.

The actual local development database has 51 migrations and empty case/event/Support-grant tables. Fixtures use disposable loopback schemas only. No remote development, staging deployment or live money; formal gates remain open.
