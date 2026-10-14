# Authentication, Authorization, and Dual Control

**Status:** Specified — Not Executed — Not Verified  
**Normative owner:** access security and privileged-action control  
**Decision coverage:** `DEC-010`, `DEC-053`, `DEC-107`, `DEC-117`, `DEC-118`, `DEC-162`, `DEC-163`

## Authentication

Public browse requires no account. Local development uses verified email/password or Google authentication and retains server-derived authorization, membership, grant, revocation, and audit controls. Adult identity verification and MFA are deliberately deferred from local development and are mandatory pre-public-release gates; email or Google verification never substitutes for them. A Customer may supply optional attendee details for a minor only; the adult remains the contracting account holder. Authentication failures are generic, rate limited, audited, and never disclose account existence beyond a deliberately selected recovery flow.

## Authorization contract

Every authoritative API and WebSocket operation derives an `AccessContext` server-side from session, active role, Vendor membership, optional Location scope, and immutable request metadata. Client-provided Vendor, role, or location claims are never authority. The decision point must deny unknown permissions, use ownership-aware queries, and write an audit event for privileged mutation.

| Actor family          | Permitted authority                                                | Explicit restrictions                            |
| --------------------- | ------------------------------------------------------------------ | ------------------------------------------------ |
| Customer              | own profile, Cart, Purchase, Booking, return/dispute/support cases | cannot operate Vendor or Platform records        |
| Vendor member         | assigned Vendor and optional Location operations                   | cannot see another Vendor or Platform ledger     |
| Staff profile         | assigned schedule/service delivery actions; may have no User login | no finance or broad catalog authority by default |
| Platform Support      | scoped Support Cases and customer assistance                       | no unilateral financial correction or suspension |
| Platform Trust/Safety | moderation, restricted suspension, appeal workflow                 | high-risk action may require second approval     |
| Platform Finance      | refund/payout/reconciliation work                                  | no unapproved payout or destructive ledger edit  |
| Platform Owner        | exceptional configuration/emergency authority                      | still audited; not a bypass for immutable ledger |

## Dual control

`POL-ACCESS-001` requires maker-checker control by risk tier. Low-risk support edits are single-actor and audited. Medium-risk actions (high-value refund, Vendor restriction, data export) require a reason and post-action review. High-risk actions (payout release/override, permanent suspension, bulk export, secret recovery) require a distinct approver, evidence, expiry, and a denial path. No actor may approve their own pending action. Emergency access has a short TTL and triggers retrospective review.

## Local goods cancellation authority — 2026-10-12

`P02-C08` derives exact expiring Order cancellation authorities in server AccessContext from separate `GoodsCancellationGrant` rows. Platform Finance cancellation/read is function- and Order-scoped; catalog review or generic foundation capability grants no finance authority. Self-purchase and same-Vendor membership conflicts are rejected, including new conflicts after grant issuance; revocation/expiry are live checks. A local loopback operator CLI provides explicit provenance, reason, expiry and grant/revoke audit without a public self-grant API. Its default hour (maximum configured 24 hours) is a derived local operational limit. Vendor Owner cancellation requires current assigned Vendor/Location membership. Explicit restricted-Vendor derivation permits existing Order resolution/context switching only; ordinary publication/stock/new commitment derivation still denies restricted Vendors. All proportional cancellations record reviewRequired and post-action review work; risk-tier review processing remains an open Phase 05/finance gate, and MFA remains a mandatory non-local release condition. See [P02-C08 evidence](../requirements/PHASE-02-GOODS-COMMERCE.md#p02-c08--partial-cancellation-and-refund-allocation--2026-10-12).

## Local Trust authority and checked enforcement — 2026-10-14

`P05-C03` uses separate `TrustGrant` rows with explicit operator workspace, permitted Vendor workspaces, expiry/revocation and audited local CLI provenance. Operators must be non-Vendor users in real workspaces. Trust commands enforce actual recent MFA even in local mode. High-risk restrictions/all suspensions have immutable fixed fifteen-minute maker proposals and distinct checker decisions; both grants and the original maker session must still be live. Appeal maker/checker must also differ from both original enforcement actors. Low-risk warning/restriction is single-actor with recorded evidence/reason; changing a high-risk restriction requires checked appeal. Support/Finance/catalog-review capabilities do not imply Trust authority. Local grant administration has no public self-grant endpoint and requires a loopback database, existing verified identity and explicit expiry/scope/provenance.

Restricted Owner context/read access does not authorize new commands. Each ordinary write derives authority again, while existing obligation endpoints explicitly permit restricted Vendor contexts and retain component/Location scope. The shared commerce lock orders suspension against holds and payment commitment. No suspension writes a ledger, earning or original purchased policy. See [RUN-010](../operations/runbooks/VENDOR-SUSPENSION-AND-APPEAL.md#local-p05-c03-procedure--2026-10-14).

Standard applied restrictions expose `postActionReviewRequired` until a distinct live Trust reviewer appends an evidence-backed `post_review` command with the current version. The review preserves the effective restriction and appeal; its findings stay immutable. A checked appeal outcome also supplies independent review. Warnings and already checked high-risk actions do not need this separate post-action acknowledgement.

Each applied enforcement event saves the publication state immediately before that restriction, so voluntary unpublication after a warning survives later reinstatement. Escalation of an already restricted Vendor retains its existing restoration point. Lifting a standard restriction through a warning also requires a distinct checked proposal; this cannot silently discard the required post-action review. High-risk reductions still require independent checked appeal.

## Phase 05 C09 local Finance risk controls

Local Finance investigation uses low-risk audited reason/classification/evidence. Completed goods cancellation refunds receive independent medium-risk post-action review with verified original completion; escalation opens exact affected funding exceptions. Pending fee, payout-policy, correction and closure proposals conservatively use high-risk distinct checked approval, original live maker session/grant/MFA and fixed fifteen-minute expiry. Denials are final; expired historical pending proposals must be recreated. Every operational mutation requires actual recent MFA even locally. Support/Trust/Reviewer/Vendor authority does not confer Finance scope. Closure/approval/fee reversal are atomic and immutable, and unresolved exceptions block only correlated next payout allocations at application and database boundaries. [Control details](../operations/LOCAL-FINANCE-OPERATIONS.md). Commercial thresholds, external provider acceptance and formal release gates remain open.
