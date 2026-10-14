# Returns, Disputes, Support, and Reviews

**Status:** Specified — Not Executed — Not Verified  
**Normative owner:** post-purchase case and feedback behavior  
**Decision coverage:** `DEC-030`, `DEC-031`, `DEC-035`, `DEC-038`–`DEC-041`, `DEC-060`, `DEC-063`, `DEC-064`, `DEC-133`, `DEC-146`, `DEC-166`, `DEC-183`, `DEC-187`, `DEC-188`

Policies are Platform templates selected by Vendor and snapshotted on Product line/Booking. Goods change-of-mind uses 7- or 14-day policy with 30-day fault protection. Product exchange does not exist: Customer uses ReturnCase/refund and makes a fresh Purchase. Vendor-fault logistics and full-failure original delivery follow snapshotted policy; eligible change-of-mind return logistics is Customer-paid.

ReturnCase targets exact line/quantity, reason, eligibility, evidence, logistics, receipt/inspection, stock disposition, refund, earning effect, and optional Dispute. A Dispute is an evidence-backed authorized decision: full refund, partial refund, or no refund. It freezes only affected value and never changes unrelated Purchase components. Refund/stock/ledger effects use state transitions/new movements/postings.

SupportCase is the in-app case for assistance; private offering inquiry and transaction-scoped messages are permitted, but no public Q&A/general inbox. Review eligibility follows completed Product line/Booking; one verified review per eligible component, dimensions distinguish listing/service and Vendor experience, Staff feedback stays private, public content is moderated with report/appeal route.

Evidence is private/scoped/quarantined, retained/minimized/pseudonymized according to data policy, and cannot circumvent Customer/Vendor/Platform authority.

Local `P02-C11` implements scoped goods ReturnCases and ordered logistics/inspection/refund evidence under the paid 7/14/30-day policy. Refund allocation reuses the immutable goods compensation ledger and preserves original sale facts. Customer case reads reconcile provider outcomes; inspection does not automatically restock. No return UI, formal Dispute, SupportCase, earning mutation or live carrier/provider acceptance is claimed. See the [dated C11 evidence](../requirements/PHASE-02-GOODS-COMMERCE.md#p02-c11--goods-returns-and-inspection--2026-10-12).

## Local Phase 05 C01 case intake — 2026-10-13

Support/return/dispute intake and private component-scoped communication preserve original purchased policies, exact quantities/Booking, provenance and immutable history. Return intake links the existing scoped goods ReturnCase without duplicating its logistics or economics; dispute intake records evidence but cannot decide or freeze/refund value until C02. Dedicated expiring Support grants permit scoped reads and fresh-MFA triage, without catalog/Finance privilege inheritance. Customers and assigned Vendor Owners communicate; participants cannot triage. Evidence is structured private text with required statements; attachment IDs/URLs and arbitrary fields are rejected. UI aftercare remains C10, moderation/reviews C04, delivery C06 and privacy rights C08. [Phase 05 requirements](../requirements/PHASE-05-TRUST-OPERATIONS-AND-ENGAGEMENT.md#p05-c01-local-implementation--2026-10-13).

## Local Phase 05 C02 operational implementation — 2026-10-14

Return/dispute handling now separates private Support communication from checked Finance decisions. Exact goods ranges or one Booking preserve original policy/evidence and freeze only residual affected Vendor value. Full/partial/no-refund outcomes are immutable, require current explicit Finance scope and independent approval, and create source-context refund commands without editing the sale. Actual inspection alone authorizes physical return/disposition; financial compensation preserves stock and unrelated Orders/Bookings. Unknown refunds stay pending for idempotent worker recovery. Repeated bounded claims use residual original cash/subsidy/commission/Vendor vectors, including additional Booking captures and standalone historical cash. A Product exchange requires a fresh Purchase and current terms.

This is the local C02 operational slice. Purchase aftercare presentation remains C10; notification delivery, moderation, retention/rights and wider Finance operations retain their own chunk/gate scope.
