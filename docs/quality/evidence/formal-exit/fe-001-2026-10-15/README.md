# FE-001 coverage baseline v1 — 2026-10-15

**Evidence:** `EVD-REQ-FE001-20261015`

**Task state:** Awaiting review; 0 of 40 required tasks validated.

**Source commit:** `055cdfd78` (full hash in the matrix).

**Environment/operator:** Codex, static review on the user's local machine. No runtime acceptance suite, provider call, staging check, message, deployment or account deletion was executed. No fixtures were created.

The [coverage matrix](./coverage-matrix.md) maps **58 requirements** (Phase 00: 16 including inherited NFRs; Phase 01: 9; Phase 02: 8; Phase 03: 9; Phase 04: 8; Phase 05: 8) to **34 associated scenarios**, normative wording, relevant policy/invariant/API/state/event associations, dated artifacts, adverse/retry/concurrency/offline scope, and remaining FE tasks. Its [JSON version](./coverage-matrix.json) includes full wording and SHA-256 digests of 29 source documents/artifacts. Associations are semantic audit mappings, not fresh test results. Each row retains formal acceptance as open.

## Pass criteria and result

| Criterion                                                                                                                    | Result                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Every Phase 00–05 requirement, including inherited NFRs, and its catalog scenarios appears exactly once                      | Structural check passes for 58 requirements and 34 associated scenarios; no missing catalog mapping found       |
| Source wording, relevant normative control identifiers, evidence paths and remaining tasks resolve                           | Checked against local source files; API ranges remain catalog capability families, not endpoint identifiers     |
| Dated evidence is distinguished from implementation, target proof, current human acceptance and historical synthetic runtime | Explicit per-row scope/limits and profiles; no blanket reacceptance of old runtime results                      |
| Adverse/retry/concurrency/offline evidence and gaps are recorded                                                             | Profiles identify recorded scope and missing proof; no absent case is inferred from aggregate test counts       |
| Later dependencies, conditional providers and Phase 06 boundary reconciled                                                   | Dispositions below; all 40 required tasks remain required and all three conditional scope decisions remain open |
| Owner reviews and accepts the versioned coverage baseline                                                                    | **Pending**; no owner signature or acceptance inferred from the request to start validation                     |

## Reconciled later dependencies

1. **Phase 02 ledger, earning and aftercare seams:** Phase 04 C06/C08/C10 supplies mixed Purchase source ledger, goods 7/14-day earning release, exact partial refund/payout vectors and scoped freezes. Phase 05 C01/C02/C09/C11 supplies original-policy cases, inspection/refunds and checked financial operations. The dated Phase 02 dependency is no longer a blanket missing implementation. FE-022 must still connect the complete current goods/served/financial journey and target observations. Vendor pickup/delivery/inspection UI is not established by API tests or Customer aftercare evidence.
2. **Phase 03 ledger/earning/case seams:** Phase 04 supplies mixed Booking commitment, original source economics and 48-hour earning/freeze integration; Phase 05 supplies scoped Booking cases/aftercare. Original standalone Booking/delta facts are not retrospectively posted to the mixed ledger. FE-023 must verify the exact supported connected lifecycle, including substitution, waitlists, attendance and actual Meet/refund observations; C11's read-only iCal remains accepted only for its local scope.
3. **Phase 04 operational case context:** Phase 05 C02/C09 adds checked case/refund and financial investigation/chargeback handling. The old “later source-owned case operations” note describes its historical date. FE-021/024/025 still need current external observations, adopted operator configuration, full journey and reviewer acceptance.
4. **Phase 05 privacy:** Request guards, owned allowlisted exports/downloads, checked holds and internal disposable pseudonymization do exist. Full historical/field/store/attachment-byte/provider export and approved all-store/all-copy disposal do not. Normal erasure remains `governing_policy_not_adopted`. FE-002 and FE-004–009 remain required; an internal cleanup test cannot satisfy them.
5. **Foundation/runtime:** Current local account/Google linking and durable local regression supersede historical synthetic-persona evidence. DEC-190 local MFA/adult deferral remains unchanged. FE-010–014 retain strict target/auth/provider, complete current scope and end-to-end catalog durability requirements. The generic traceability matrix's old target/partial/historical passages are not current acceptance decisions; this row-level dated baseline provides the current reconciliation.

## Scenario precision findings

All definitions have catalog associations, but an association alone does not cover every clause. `REQ-P00-IAM-002` points to stale-membership scenario `TST-P00-001`, which does not explicitly specify full adult/MFA acceptance; FE-010–012 carry the missing subchecks. `REQ-P05-PRV-001` points to personalization scenario `TST-P05-002`, which does not specify full export/disposal; FE-004–009 carry the necessary completeness, hold, disposal and propagation subchecks. Cross-phase NFRs rely on broad Phase 06 quality families. FE-034 must review those subchecks alongside the parent scenarios before final signed coverage; this baseline does not treat catalog presence as proof or invent accepted scenario executions. No authoritative scenario IDs were changed.

## Conditional provider scope

| Item                                               | Assessment at this baseline                                                                               | Decision still required / trigger                                                                                                                                                                                 |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| C-01 SMS/AfroMessage                               | Optional in existing Phase 05 evidence; no SMS acceptance result or sending authorization                 | Owner decides released scope. If selected, assign a stable required task and update denominator before acceptance; otherwise record approved exclusion and revisit when SMS is selected                           |
| C-02 Web Push                                      | Optional; no accepted subscription/delivery/privacy lifecycle                                             | Same scope decision and promotion rule; revisit when Push becomes a supported released channel                                                                                                                    |
| C-03 MapTiler/external telemetry/backup candidates | Candidate names alone do not establish requirement scope; no candidate selected or excluded by this audit | Owner records selection/exclusion; selected processors need contracts/privacy/outage/cost proof. Required storage, observability and recovery outcomes FE-008/030–033 remain required regardless of vendor choice |

No conditional row is marked Not applicable without an approved rationale. No task is added, removed or waived; the denominator stays **40**. Existing FE-022–026 already cover the connected journey reconciliation, so no duplicate validation task is needed.

## Inherited gates and Phase 06 boundary

FE-002/003 governing policy, FE-004–009 complete privacy, FE-010–027 current auth/provider/storage/journey evidence, FE-028/029 independent quality review and FE-030–033 operational/capacity/recovery/isolation remain open in their recorded scope. FE-034 final evidence review and FE-035–040 formal phase decisions are not satisfied by this baseline.

NFRs link to Phase 06 scenario identifiers in the catalog because they are shared quality families. Their existing Phase 00–05 surface obligations remain in this checklist. Implementing/publicly deploying the synthetic demo, persona switch, quotas, 24-hour purge and public demonstration/claim/release decision stays with Phase 06. The public-demo portion of REQ-P03-MTG-001 does not authorize starting Phase 06. P06-C01 remains blocked on its recorded entry dependency.

## Verification and review record

Reproduce the local structural/digest/link check from the repository root:

```sh
node docs/quality/evidence/formal-exit/fe-001-2026-10-15/check-audit.mjs
pnpm docs:check
pnpm contracts:check
```

The checker compares current authoritative requirement definitions and catalog scenario associations to the frozen matrix, validates control/task IDs and all cited source digests, then resolves artifact links. A hash change is a revalidation trigger, not permission to overwrite the accepted baseline. It does not verify the historical tests again or establish owner/independent approval. Application tests were not rerun for this documentation-only audit. Check outputs and artifact checksums are recorded in [verification.json](./verification.json).

**Technical review:** Codex checked the matrix against the six phase requirement sources, cross-phase NFRs, acceptance catalog, normative control catalogs and dated evidence cited per row. This is self-review only. **Owner review:** pending; reviewer identity, date, accepted version/scope and any corrections must be appended before FE-001 becomes Validated. The requirement for owner review comes from [the FE-001 tracker row and workflow](../../../PHASE-00-05-REMAINING-FORMAL-EXIT-EVIDENCE.md#one-task-validation-workflow): “Local + owner review” and “A passing script alone does not establish those approvals.”

**Next:** Resume FE-001 owner review of v1. FE-002 is next only after FE-001 acceptance; it remains blocked on governing policy ownership/jurisdiction/reviewer/adoption. No later task was executed. Reopen this audit when requirements, scenario mappings, controlling policy, source code/configuration supporting dated evidence, selected providers or the released scope changes. Preserve prior versions and review decisions.
