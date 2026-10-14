# Event Catalog

**Status:** Specified — Not Executed — Not Verified  
**Normative owner:** domain-event contracts and consumers

| ID        | Event family                                     | Producer           | Consumers / ordering / recovery                                            |
| --------- | ------------------------------------------------ | ------------------ | -------------------------------------------------------------------------- |
| `EVT-001` | `VendorApplication*`, `VendorRestricted`         | Vendor/Trust       | operations, audit; per aggregate order; appeal event corrects state        |
| `EVT-010` | `Listing*`, `Media*`, `Import*`                  | Catalog            | search, moderation, notifications; rebuild projection from source          |
| `EVT-020` | `StockMoved`, `HoldCreated/Released/Expired`     | Inventory/Checkout | availability/search/ops; idempotent projection; release compensation       |
| `EVT-030` | `Checkout*`, `PurchaseCreated`, `Payment*`       | Checkout/Payments  | Orders, Bookings, Ledger, notification; inbox/outbox/reconciliation        |
| `EVT-040` | `VendorOrder*`, `Fulfillment*`                   | Ordering           | Customer/Vendor views, trust, earnings policy; evidence preserved          |
| `EVT-050` | `Booking*`, `Meeting*`, `Attendance*`            | Booking            | meeting adapter, notification, earnings; idempotent asynchronous provision |
| `EVT-060` | `Return*`, `Dispute*`, `SupportCase*`, `Review*` | Trust/Support      | ledger, notifications, moderation, audit; compensating decision event      |
| `EVT-070` | `Ledger*`, `Earning*`, `Transfer*`, `Payout*`    | Ledger/Finance     | reconciliation/statements; never mutate historic posting                   |
| `EVT-080` | `Notification*`, `Analytics*`, `DemoWorkspace*`  | Engagement/Demo    | delivery/projection/cleanup; no transactional authority                    |

Events carry immutable event ID, aggregate ID/version, causation/correlation/idempotency IDs, time, schema version, environment/workspace scope, producer, and minimal safe payload. Transactional outbox ensures committed source state; consumer inbox/dedup/retry/dead-letter/replay handles delivery. Ordering is guaranteed only per aggregate/source sequence; consumers reconcile from REST/source truth after gap.

Local `P02-C07` stored event names are `GoodsPaymentStarted`, `GoodsPaymentUnknown`, `GoodsPaymentFailed`, `GoodsPaymentResultRecorded`, `GoodsPurchaseCommitted`, `GoodsVendorOrderConfirmed`, `GoodsRefundRequested` and `GoodsRefundCompleted`, alongside `StockMoved` sold movements and hold release/expiry. Purchase/Order/stock/audit/outbox effects share one transaction; provider receipts are durable before their business reconciliation. Customer events use the Customer workspace and Vendor Order/stock events use only their Vendor workspace. The local refund operation and event IDs are stable across retry; no live finance/ledger/provider effect is claimed.

Local `P02-C08` adds `GoodsOrderPartiallyCancelled`, `GoodsOrderCancelled` and `GoodsCancellationReviewRequested` with existing `GoodsRefundRequested`/`GoodsRefundCompleted` and `StockMoved` effects. Vendor Order/stock events use that Vendor's workspace; Customer refund/review records use the Customer workspace. Quantity/disposition/value allocations, scoped refund intent, state, audit, outbox and replay outcome commit together. Review-required facts are durable; actual post-action review processing remains separately gated.

Local `P02-C09` adds `GoodsFulfillmentCreated`, `GoodsOrderPreparing`, `GoodsPickupReady`, `GoodsPickupAcknowledged`, `GoodsPickupCollected`, `GoodsPickupProofRejected`, `GoodsPickupExpired`, `GoodsPickupInspected` and `GoodsFulfillmentCancelled`. Events expose resource/status references and authoritative time, never collection codes or private evidence text. Ready/collected/expiry/inspection create durable Customer notification work; actual channel-delivery acceptance remains separate.

Local `P02-C10` adds `GoodsDeliveryMilestoneRecorded` for dispatch, failure, correction, verified delivery, deadline expiry and terminal inspection. Payloads contain resource/status/time references, never collection codes, address details or witness statements. Milestones and handoff/inspection evidence are immutable; stock/refund recovery uses the existing cancellation outbox transaction. Customer acknowledgement and rejected primary proof attempts are audited.

Local `P02-C11` adds `GoodsReturnRecorded` with resource/action references for submission, decision, shipment, receipt, inspection and resolution. Customer and Vendor workspaces receive their scoped reference events, without private evidence. Immutable case events retain the detailed evidence. Accepted refunds use existing `GoodsRefundRequested`/`GoodsRefundCompleted`, compensating stock and scoped allocation events; original sale facts remain immutable. Formal earning freezes and ledger reversals depend on Phase 04.

Local `P03-C01` definition events are `ServiceConfigured`, `StaffProfileCreated`, `StaffProfileUpdated` and `StaffPublicConsentChanged`. They use only the owning Vendor workspace and stable aggregate IDs/versions; minimal payloads contain Listing/Staff IDs and omit profile names, User links and qualification lists. Configuration/profile state, audit, outbox and replay outcome share a transaction; retries do not append duplicates. These are durable definition facts, with no slot reservation, Booking or meeting-provider side effect. Remote delivery/provider acceptance is not claimed.

Local `P03-C02` events are `LocationScheduleUpdated`, `StaffScheduleUpdated` and `ServiceSchedulingRulesUpdated`. Each uses only the owning Vendor workspace and current aggregate version; minimal payloads carry resource IDs, not hours/exceptions/private profile names. Schedule/rule state, audit, outbox and replay outcome share the transaction and duplicate retries append no event. Scheduler permission CLI writes separate `schedule.authority-enabled/disabled` audit records with local operator provenance, without changing roles/Locations. Public slot reads emit no event and reserve nothing. Reservation/Booking events and external meeting effects remain later chunks.

Local `P03-C03` events are `BookingHoldCreated`, `BookingHoldReleased` and `BookingHoldExpired`. Created uses aggregate version 1; terminal release/expiry uses version 2. Each fact is scoped separately to the owning Customer and Vendor workspace (one fact when the workspaces coincide), with minimal opaque `holdId` payload and no private Staff name/ID, calendar or commercial snapshot. Hold/allocation/audit/outbox/replay effects commit together, and creation/release/expiry retries append no duplicate fact. Worker expiry requires no Customer identity. No paid Booking, payment or meeting effect is emitted by this chunk.

Local Phase 04 C02 adds `MixedCartUpdated` (Cart revision) and `MixedCheckoutQuoteCreated` (quote revision 1). Both publish only in the Customer workspace. Payloads contain Cart/quote IDs and revision, with no delivery address, policy/price snapshot, private Staff or appointment details. Cart/quote state, audit, outbox and replay outcome share one transaction; exact retries append no duplicate event. Merge preview and scoped reads emit no events and reserve/release no resources. These facts do not establish a hold or paid Purchase.

Local Phase 04 C03 adds `PromotionDefinitionPublished` and `CommissionRatePublished` in the owning configuration workspace, with opaque definition/rate references. `PromotionBudgetReserved`, `PromotionBudgetReleased` and `PromotionBudgetConsumed` refer to internal campaign-budget/coupon-usage reservations in the Customer workspace; payload contains only reservation/promotion/hold references, not prices, addresses, private Staff or operational balances. Definition/participant state, audit, outbox and replay share the caller transaction; release/consume replay creates no duplicate fact. A budget fact does not establish an all-or-nothing stock/Staff Hold or paid Purchase. Local operator grant/revoke writes protected audit records with reason/operator/subject/expiry and no public privilege event.

Local Phase 04 C04 adds `MixedCheckoutHoldCreated`, `MixedCheckoutHoldReleased`, `MixedCheckoutHoldExpired`: aggregate version 1 on creation, 2 on terminal transition, separately scoped to owning Customer and each affected Vendor workspace. Minimal payload contains hold/quote IDs and common expiry; private Staff/commercial terms are excluded. Goods participants also emit scoped `StockMoved`. All parent/participant/audit/outbox effects commit together; retries and competing terminal transitions append no duplicate fact. Worker expiry requires no Customer authority.

Local Phase 04 C05 emits `MixedPaymentRequested`, `MixedPaymentResultRecorded`, `MixedPaymentChanged`, `MixedRefundRequested`, `MixedRefundCompleted` only in the authoritative Customer workspace, with opaque payment/hold/refund IDs, state and explicit sandbox marker. Receipt-recorded means durable inbox acceptance, not capture or Purchase. Request is version 1, payment changes version 2, refund request/completion versions 1/2; events are invalidation facts, not a payment-state sequence. Capture/refund also emit immutable ledger facts. Request/attempt, receipt/outbox, capture/state/audit/outbox and refund/reversal/state/audit/outbox each commit together. Replays/duplicates and competing workers create no repeated monetary event. No private Staff, signing secret or provider payload is published.

## Local Phase 04 C06 Purchase split and receipt — 2026-10-13

`MixedPurchaseCommitted` carries root Purchase/payment IDs and sandbox marker in the Customer workspace, atomically with capture allocation, all independent Orders/Bookings, exact ledger postings, consumed funding and audit. Existing `GoodsVendorOrderConfirmed`/`BookingConfirmed` are emitted in their existing scoped workspaces. `MixedComponentRefundCompleted` carries opaque refund/payment IDs and goods/Booking kind only when every part has authoritative acknowledgment and exact compensating postings. Ledger events accompany each monetary source. These are invalidation facts; consumers read authoritative scoped state. No provider payload, invoice document contents or private Staff assignment is published.

All development and verification are local. [C06 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c06--purchase-split-and-receipt--2026-10-13).

## Local C08 availability event — 2026-10-13

`EarningAvailabilityChanged` is the implemented `Earning*` member under `EVT-070`. It carries allocation ID and sequential version in the authoritative seller workspace, atomically with its immutable revision/audit and source commerce transition. It signals availability/freeze/refund classification only, not a cash transfer or new economic sale. Worker/current-read replay emits nothing when authority is unchanged. No private concrete any-Staff identity or provider payload is published. C09 owns transfer/payout events.

### Phase 04 C09 local Finance records

`FinanceRecordCreated` commits with each immutable scoped proposal, approval, reconciliation/exception/resolution, weekly batch, component transfer reservation or controlled observation. Its payload contains record/kind/source references and `sandbox: true`; economic ledger entries continue to emit `LedgerTransactionPosted`/`LedgerTransactionReversed`. Unknown observations retain the stable transfer identity and reservations. Events do not represent external provider or bank settlement.

## Local Phase 05 C01 case events — 2026-10-13

`SupportCaseRecorded` carries only case ID/action and aggregate version. Customer, Vendor and acting Support workspaces receive scoped durable references, never evidence text or financial commands. Original intake, subsequent communication and triage are append-only private `SupportCaseEvent` records with actor/role, time and monotonically increasing version. Case, event, audit and outbox persist in one transaction; failure rolls them all back. Financial/dispute outcomes and notification delivery remain subsequent chunks.

## Local Phase 05 C02 financial case events — 2026-10-14

`SupportCaseRecorded` also signals proposal, approval, denial, refund request and verified completion through opaque scoped references. Private `CaseOperation` and `SupportCaseEvent` retain original evidence, actor/role and immutable outcome; the outbox never includes evidence or provider payloads. Actual worker completion uses a system audit actor with original approval provenance, never a fabricated Finance session. Commerce refund and ledger events remain their original source facts. Availability changes derive only from affected-component reservations and refunds. Refund intent and approval history commit together or roll back together.

## Local Phase 05 C03 Trust decision events — 2026-10-14

`TrustDecisionRecorded` carries Vendor/event IDs, action and aggregate version to the affected Vendor and acting Trust workspaces. It contains no evidence, maker session, grant or provider data. The private `TrustEvent` history contains enforcement, checked proposal/approval/rejection and Owner appeal with `POL-TRUST-001`; immutable ancestry and complete versions reconstruct the current `TrustRecord`. Decision/history, prospective publication change, audit and outbox commit together. An outbox failure rolls everything back. Events cannot alter an Order, Booking, earning or ledger; payment compensation retains source commerce events. Private history is the immediate affected-party notice/recovery surface; outbound delivery/preferences remain C06, and the presentation remains C10.

## Local Phase 05 C08 rights evidence — 2026-10-14

Rights state changes use private append-only `rights_events` plus minimal `privacy.*` audit, committed with the request/source transaction. They are not broadcast domain/realtime messages and do not contain export data, credentials or copied private content. Requested, ready, blocked, retry, cancel, expired, completed-fixture and processing-failed outcomes preserve sequential versions; Trust hold placement/release has an independent audited operator/reason. No normal-worker deletion completion is emitted under the unadopted policy. [Local control map](../data/LOCAL-DATA-RIGHTS-WORKFLOW.md).

### Phase 05 C09 investigation and checked closure

`FinanceRecordCreated` also covers immutable exception investigations, completed-refund post-action reviews, final denials and expiring resolution proposals. Source references, actor/risk/evidence and approval ancestry stay in private Finance history; the outbox retains opaque scoped references. An approved exception closure commits atomically with its checker decision and any named fee reversal. Resolved exceptions remain recorded and recurring automatic findings create a new generation. Payout eligibility uses current unresolved source correlations, preserving original commerce/earning/ledger/transfer history.
