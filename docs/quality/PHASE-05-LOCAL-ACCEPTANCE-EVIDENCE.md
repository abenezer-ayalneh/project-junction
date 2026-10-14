# Phase 05 local acceptance evidence

## P05-C01 — Scoped support cases and evidence — 2026-10-13

**Complete locally.** Owned goods line/quantity or Booking intake, required structured private evidence, original purchased policy and append-only participant/Support communication are implemented. Return intake references an existing exact ReturnCase without duplicating logistics or refunds. Support has dedicated expiring/revocable Vendor-workspace grants, actual fresh-MFA triage and no Finance or enforcement powers. Expected versions and current-authority replay protect recovery; case, history, audit and scoped reference outbox commit atomically.

Eleven C01 PostgreSQL scenarios verify ownership/Location scope, required evidence, original policy, existing ReturnCase linkage, no financial/stock effects, fresh-MFA/grant scope/revocation, replay/concurrent versions, raw immutable/forged history rejection and atomic rollback. All 376 PostgreSQL cases across 25 isolated suites passed. The initial broad command then encountered a duplicate promotion HTTP fixture invocation; runner sequencing was fixed and the final C01 plus complete built HTTP/actual-worker check passed. Five-project Nx lint/typecheck/unit checks pass (123 unit tests, one worker test skipped), API/worker/web builds and 51-migration compatibility/populated upgrade/restore pass. Six optional dependency/source-map API warnings remain as before.

Actual local development schema is current at 51 migrations with zero cases, case events or Support grants; no operational grants or commerce were seeded. [Verification record](./evidence/phase-05-c01-2026-10-13/verification.json), [requirement audit](./evidence/phase-05-c01-2026-10-13/acceptance-audit.md).

All development/testing is local. C01 supplies partial TST-P05-001 evidence; financial mediation/dual approval and formal Phase 05 entry/exit are not accepted. UI aftercare remains C10 and refunds/dispute decisions/freezes C02. Evidence intake is structured private text; arbitrary attachment IDs/URLs are rejected and do not bypass scanned-media authority. Governing retention/pseudonymization and target provider/recovery/accessibility/public-release gates remain open.

**Next:** `P05-C02` — Return/refund and dispute operations.

## P05-C02 — Return/refund and dispute operations — 2026-10-14

**Complete locally**, with implementation and evidence integrated into local `main`. Exact affected-component reservations/earning freezes, immutable checked full/partial/no-refund outcomes, original policy/source preview, actual recent MFA/distinct Finance maker/checker, source-context compensation and once-only worker recovery are implemented. Original 7/14/30 policy, explicit checked late fault, physical receipt/inspection/disposition, delivery-fee recovery and fresh-Purchase exchange preserve original sale and independent Orders/Bookings. Compact unit ranges retain partially refunded units' residual entitlement, promotional sources and additional Booking captures; standalone historical cash does not gain a fabricated ledger. Financial attendance decisions retain original completion/no-show/contest facts.

All 396 PostgreSQL cases across 26 suites and complete built HTTP/actual-worker checks pass; final focused C02 proof passes twenty-two cases, including no-show and standalone Booking additions after the broad run. Five-project checks pass (134 unit tests; one existing worker test skipped), final source lint/typechecks, API/worker/web builds, OpenAPI snapshot and final 52-migration compatibility/populated upgrade/restore pass. Actual local schema matches final source checksum and has zero cases, operations, case refunds or active Support/Finance grants. Existing nine lint warnings and six API build warnings remain. Earlier fixture isolation, delivery snapshot and native equivalent-fraction diagnostics were corrected before final verification.

[Verification record](./evidence/phase-05-c02-2026-10-14/verification.json), [requirement audit](./evidence/phase-05-c02-2026-10-14/acceptance-audit.md). Every mediated outcome uses distinct approval and fixed fifteen-minute expiry as conservative local derived controls; aggregate fractional source floors use bounded weighted unit allocation. C10 aftercare UI, notification delivery, rights/retention and wider Finance operations retain their chunk scope. All work is local; live provider, independent accessibility, governing retention, target recovery and formal phase/public-release gates remain open.

**Next:** `P05-C03` — Restricted suspension and appeal. No C03 work was started.
