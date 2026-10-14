# Moderation and Demo Workspace State Machines

**Status:** Specified — Not Executed — Not Verified

## `STATE-TRUST-001` — Moderation/enforcement

| From → to                               | Actor                                                   | Guard                                                               | Side effect                                                                      | Timeout/terminal/recovery                                                                 |
| --------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Reported/Signaled → Triaged             | authorized Trust/automation queue                       | report is in scope and minimally classified; automation only queues | assign risk/owner, preserve evidence, audit                                      | stale/duplicate report is linked/no-op; no automatic irreversible action                  |
| Triaged → NoAction                      | Trust reviewer                                          | evidence/policy supports no action                                  | record reason and safe notification where appropriate                            | terminal unless new report/evidence opens a fresh review                                  |
| Triaged → Warning                       | Trust reviewer                                          | proportionate policy breach with lower risk                         | notify, record corrective expectation/audit                                      | expiry/follow-up is scheduled; escalation requires new review                             |
| Triaged → Restricted                    | authorized Trust role                                   | policy/risk/evidence and required approval tier                     | block new commitments, preserve necessary records/open obligations, notify/audit | appeal may modify/reinstate; no ledger alteration                                         |
| Triaged → Suspended                     | authorized Trust role + distinct checker when high risk | serious/repeated breach with evidence/approval                      | suspend scoped capabilities, preserve evidence/open obligations, notify/audit    | appeal/reinstatement route; no automatic permanent financial outcome                      |
| Warning/Restricted/Suspended → Appealed | affected scoped actor                                   | appeal window/evidence rule                                         | preserve appeal evidence and assign independent review where required            | expired/invalid appeal receives reason, no history edit                                   |
| Appealed → Upheld/Modified/Reinstated   | authorized reviewer + required checker                  | appeal evidence and policy complete                                 | audit decision, adjust only prospective scope, notify parties                    | terminal subject to documented new evidence/review; no automatic irreversible enforcement |

Every decision has actor, policy, scope, evidence, reason, notification and audit. Restricted state blocks new commitments but retains necessary record/open-obligation access. No transition directly alters a ledger record.

## `STATE-DEMO-001` — Demo workspace

| From → to                  | Actor               | Guard                           | Side effect                                 | Timeout/terminal/recovery                     |
| -------------------------- | ------------------- | ------------------------------- | ------------------------------------------- | --------------------------------------------- |
| Requested → Provisioning   | reviewer/demo entry | abuse/Turnstile check and quota | synthetic namespace/personas                | failed provision cleans partial work          |
| Provisioning → Active      | demo controller     | isolated synthetic resources    | scoped session/access event                 | max 24-hour expiry clock                      |
| Active → Expired           | clock               | fixed 24 hours elapsed          | revoke access, enqueue purge                | no extension by default                       |
| Expired → Purging → Purged | cleanup worker      | all tagged resources found      | delete/tombstone DB/media/search/cache/jobs | retry idempotently; failure invokes `RUN-012` |

Role switching reissues scoped synthetic context; it does not grant simultaneously broad global authority. No state permits promotion to staging/portfolio production/future commercial data.

## Local P05-C03 state projection — 2026-10-14

The private aggregate starts at version zero with no applied state. Standard `enforce` appends an applied warning/restricted event. High-risk enforcement/suspension appends a proposal without changing effective state; distinct approve applies it and reject keeps the prior state. A fixed fifteen-minute expired proposal cannot be checked; a fresh expected-version proposal may replace it. Applied enforcement sets risk, prospective publication and a thirty-day appeal deadline. An Owner appeal changes only `appealState` to open. Independent checked upheld/modified/reinstated resolution closes the appeal while retaining all prior events. An open appeal must be resolved before another applied enforcement; high-risk state reduction cannot bypass checked appeal. Failed or stale commands change nothing.

Database append-only event/record identity guards, contiguous complete-version constraints and reconstructed projection checks prevent history deletion, orphaned state/version changes and unchecked high-risk applied events. Every event identifies `POL-TRUST-001`. Vendor `restricted` is the existing prospective commitment/publication projection for both restricted and suspended Trust states. Open paid Orders/Bookings, refunds, earning and ledger records remain unchanged. Reinstatement restores prior publication only. The policy windows and stricter dual appeal review are local derived defaults, not new User-originated policy decisions. [Phase 05 evidence](../quality/PHASE-05-LOCAL-ACCEPTANCE-EVIDENCE.md).

Standard applied restrictions expose `postActionReviewRequired` until a distinct live Trust reviewer appends an evidence-backed `post_review` command with the current version. The review preserves the effective restriction and appeal; its findings stay immutable. A checked appeal outcome also supplies independent review. Warnings and already checked high-risk actions do not need this separate post-action acknowledgement.

Each applied enforcement event saves the publication state immediately before that restriction, so voluntary unpublication after a warning survives later reinstatement. Escalation of an already restricted Vendor retains its existing restoration point. Lifting a standard restriction through a warning also requires a distinct checked proposal; this cannot silently discard the required post-action review. High-risk reductions still require independent checked appeal.
