# P05-C02 implementation plan — 2026-10-13

In progress, not completion evidence. Work is local only, on `codex/p05-c02-dispute-operations` from clean integrated `main` (`a6f490c09`). C01 provides the implementation dependency; no formal phase/provider/retention/recovery gate is closed.

## Required final behavior

- Goods use original 7/14-day unused change-of-mind and mandatory 30-day fault policies, anchored to verified handoff. A later accepted fault claim needs explicit evidence and approval. Return logistics/receipt/inspection remain authoritative; no exchange command exists, and replacement is a fresh Purchase with current terms.
- Disputes freeze exact still-unrefunded goods units or remaining Booking value, including original/additive captures. Existing ReturnCase and Booking-contest freezes must not be counted twice. Unrelated line quantities, delivery and independent Purchase components remain intact.
- Finance proposals record original policy/evidence and server-derived full/strict-partial/no-refund funding. Dedicated live scoped Finance authority and actual recent MFA are mandatory. A distinct currently authorized maker/checker and a fixed 15-minute proposal expiry are conservative local derived controls. Support cannot approve financial outcomes.
- Approval stages exactly one scoped refund through the owning goods/Booking and mixed refund primitives. Partial goods funding requires a narrowly authorized mediated fraction, retaining original segment funding, promotion/subsidy/commission and delivery rules. Inspection/stock disposition occurs only on the actual return path; mediation must not fabricate physical return or cancel unrelated obligations.
- Pending/unknown provider result stays visible and unavailable, uses a stable refund identity and is retried by the actual local worker. Closure follows verified refund/reversal; no-refund releases only affected value. Original sale, evidence, decision, posting and policy remain immutable.
- Existing standalone historical goods/Booking facts remain supported without inventing retrospective sale postings. Their bounded provider/refund records are preserved. Mixed Purchases use exact immutable component reversal postings.

## Implemented so far

Strict case-outcome/proposal/approval/denial contracts and five passing goods-policy/outcome boundary tests. CaseReservation/CaseOperation/CaseRefund draft schema and migration, scoped Finance/maker checks, exact reservation helper and proposal/checker/refund-completion orchestration typecheck. The source compensation callback is not implemented or wired yet. Draft earning wrapper and append-only checks are not runtime verified. No deployed migration or accepted runtime behavior yet.

## Remaining implementation and proof

1. Exact case reservations and source-derived earning freeze/release, including Return/Booking-contest overlap.
2. Current scoped Finance authority, immutable proposal/checker evidence/expiry, version/replay guards and source-context approval.
3. Narrow mediated goods fraction and independent Booking refund authorization in database funding checks; retain all original amount/scope/ledger validators.
4. Case-linked operational return handling, inspection/logistics rules, legacy refund recovery and mixed refund completion closure; provider uncertainty must not imply success.
5. Signed-cookie no-store read/mutation routes and OpenAPI; actual worker integration.
6. PostgreSQL tests for original 7/14/30 boundaries, full/partial/no-refund goods/Booking, original/additive funding, independent components, duplicate/overlap/race, maker/checker/revocation/expiry, immutable history, late fault and pending-provider recovery. Built HTTP/actual worker proof, affected Nx checks and schema compatibility/upgrade/restore.
7. Complete requirement audit/evidence/status docs, one Conventional Commit and integrate into local `main`; stop before C03.

## Partial goods accounting decision

Partial monetary compensation cannot consume an entire original unit's future refund entitlement. Mixed goods refund staging must therefore use explicit original unit offsets and remaining vectors, allowing bounded later refunds on a previously partially refunded unit. New partial fractions use compact homogeneous unit ranges, with explicit `MixedRefundFunding.unitFunding` per-unit vectors. Exact aggregate Customer/subsidy fraction floors, distributed over bounded compact unit ranges, are the derived local rounding rule exposed in the proposal preview. Commission uses bounded weighted allocation; every unit preserves original source caps and conservation. Do not expand into individual units: valid original quantities reach 2,147,483,647. Split original compact segments at prior refund/reservation/cancellation boundaries, scale uniform per-unit funding and stage one row per range. Old null-unitFunding full-refund ranges consume their original unit vectors without backfill; new rows store exact uniform residual per-unit vectors. LegacyGoodsUnitRefund similarly stores a start unit index, quantity and total cash divisible by quantity, with separate goods/delivery kinds. Prior full-quantity funding remains interpretable without backfill. Goods Return/Dispute freezes must use exact remaining unit value rather than summing refund quantities as if every refund were full.

Standalone historical goods need append-only LegacyGoodsUnitRefund source facts for the same residual calculation, without retrospectively inventing a sale ledger. New normal returns/cancellations on a partially compensated unit must consume the residual cash only. Delivery consideration has a separate original fee boundary; full affected Vendor-fault fulfillment can recover it once. Physical cancellation/stock transitions still reflect actual quantities and inspected disposition; financial compensation alone does not fabricate a physical return. Preserve these requirements when continuing implementation.

## Verification progress — 2026-10-14

The source accounting, operational compensation, Finance orchestration, signed-cookie API and worker are wired. Six compact funding tests (including 300 generated funding scenarios), five policy tests, and schema compatibility pass. The recovery rerun passes all sixteen C02 PostgreSQL scenarios and built signed-cookie HTTP/actual-worker checks. Two initial test-isolation failures were corrected by draining each fixture before resetting its clock and holding the controlled provider outage for all pending attempts.

A deferred database constraint now requires newly staged CaseRefund amounts and all mixed funding parts to equal the immutable checked proposal. Its fresh focused run is pending. Full regression, remaining requirement coverage, final docs/evidence, local migration application and integration into main remain outstanding. This is an in-progress implementation record, not chunk acceptance.

## Final closure — 2026-10-14

The remaining work recorded above is complete. See the [final requirement audit](../phase-05-c02-2026-10-14/acceptance-audit.md) and [verification record](../phase-05-c02-2026-10-14/verification.json) for current proof, limitations and local integration. This plan preserves the original implementation decisions and intermediate progress; final aggregate-fraction rounding supersedes the original per-unit-floor draft.
