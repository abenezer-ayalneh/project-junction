# Phase 05 local acceptance evidence

## P05-C01 — Scoped support cases and evidence — 2026-10-13

**Complete locally.** Owned goods line/quantity or Booking intake, required structured private evidence, original purchased policy and append-only participant/Support communication are implemented. Return intake references an existing exact ReturnCase without duplicating logistics or refunds. Support has dedicated expiring/revocable Vendor-workspace grants, actual fresh-MFA triage and no Finance or enforcement powers. Expected versions and current-authority replay protect recovery; case, history, audit and scoped reference outbox commit atomically.

Eleven C01 PostgreSQL scenarios verify ownership/Location scope, required evidence, original policy, existing ReturnCase linkage, no financial/stock effects, fresh-MFA/grant scope/revocation, replay/concurrent versions, raw immutable/forged history rejection and atomic rollback. All 376 PostgreSQL cases across 25 isolated suites passed. The initial broad command then encountered a duplicate promotion HTTP fixture invocation; runner sequencing was fixed and the final C01 plus complete built HTTP/actual-worker check passed. Five-project Nx lint/typecheck/unit checks pass (123 unit tests, one worker test skipped), API/worker/web builds and 51-migration compatibility/populated upgrade/restore pass. Six optional dependency/source-map API warnings remain as before.

Actual local development schema is current at 51 migrations with zero cases, case events or Support grants; no operational grants or commerce were seeded. [Verification record](./evidence/phase-05-c01-2026-10-13/verification.json), [requirement audit](./evidence/phase-05-c01-2026-10-13/acceptance-audit.md).

All development/testing is local. C01 supplies partial TST-P05-001 evidence; financial mediation/dual approval and formal Phase 05 entry/exit are not accepted. UI aftercare remains C10 and refunds/dispute decisions/freezes C02. Evidence intake is structured private text; arbitrary attachment IDs/URLs are rejected and do not bypass scanned-media authority. Governing retention/pseudonymization and target provider/recovery/accessibility/public-release gates remain open.

**Next:** `P05-C02` — Return/refund and dispute operations.
