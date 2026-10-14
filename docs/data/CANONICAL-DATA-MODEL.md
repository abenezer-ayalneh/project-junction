# Canonical Data Model

> **Document status:** specified
> **System claim:** **Specified — Not Executed — Not Verified**
> **Decision coverage:** [`DEC-010`, `DEC-016`–`DEC-025`, `DEC-049`–`DEC-055`, `DEC-125`, `DEC-129`–`DEC-152`, `DEC-162`–`DEC-189`](../governance/DECISION-REGISTER.md)
> **Normative owner:** target entity relationships; physical columns remain future implementation work

## Model conventions

Identifiers use UUIDv7 [DEC-121]. Money is integer minor units plus ISO currency. Instants use UTC; schedules retain IANA time-zone meaning. Mutable configuration has a version; committed commercial terms are snapshots. `workspace_id` identifies isolated demo ownership where applicable and can never be supplied as trusted caller context.

## Identity and supply

- `User` has sessions, verification factors, MFA/recovery methods, Customer profile, preferences, and optional saved provider payment-method references.
- `Vendor` has lifecycle, Storefront profile, policy selections, commission override, verification references, and memberships.
- `VendorMembership` joins User to Vendor with a preset role and optional Location scope.
- `Staff` belongs to a Vendor and may link to a User. Public profile publication requires explicit Staff consent [DEC-150].
- `Location` owns structured address/pin, hours, inventory, pickup capability, delivery zones, Staff work, and appointment mode.

## Offerings and capacity

- `ProductListing` owns simple/variant Product content; each `ProductVariant` has Vendor SKU and optional barcode.
- `ServiceListing` owns fixed-price/fixed-duration `ServiceOption` and add-ons with known price/time effects.
- Product and Service taxonomies are typed separately but can share curated themes [DEC-044].
- `StockMovement` is immutable. `StockBalance` is a maintained/verified projection. `StockReservation` binds variant, Location, quantity, hold, and expiry.
- `StaffQualification`, recurring `ScheduleRule`, `ScheduleException`, and `SlotReservation` determine availability. Release 1 has no room/equipment capacity [DEC-156].

## Cart, checkout, and commitment

- Anonymous Cart data is client-local. An authenticated `Cart`/snapshot records server-known selections after visible merge [DEC-152].
- `CheckoutQuote` records current validation; it grants no stock/slot guarantee.
- `CheckoutHold` owns one all-or-nothing 15-minute reservation set [DEC-125].
- `Purchase` is the Customer receipt and coordinates one payment result.
- `VendorOrder` represents one Vendor's Product group at one fulfillment Location [DEC-131].
- `Booking` is a separately managed fixed appointment for one Customer party with optional attendee data [DEC-134]. Multiple Bookings remain independent under one Purchase [DEC-182].

## Fulfillment and services

- `Fulfillment` snapshots pickup/delivery method, Location, address/zone/fee/ETA, handoff code/evidence, milestones, failure/retry, and completion.
- `Booking` snapshots Service Option/add-ons, price, Staff choice/assignment, mode, Location/online details, start/end/buffers/time zone, cancellation/amendment policy, and meeting state.
- `BookingAmendment` preserves original and proposed allocation plus financial delta. Failure to charge additional value leaves the original Booking intact [DEC-033].
- `WaitlistEntry` is notification-only and creates neither priority nor reservation [DEC-165].

## Money, trust, and engagement

- `PaymentOperation`, `RefundOperation`, `ProviderInboxEvent`, and `ReconciliationItem` track provider-independent intent and verified result.
- `LedgerAccount`, `LedgerTransaction`, and `LedgerPosting` form the immutable double-entry subledger.
- `EarningLot`, `Freeze`, `Transfer`, `PayoutBatch`, and `VendorStatement` represent availability and disbursement.
- `Coupon`, `Campaign`, `BudgetReservation`, and immutable `PromotionSnapshot` separate Vendor and Platform funding.
- `ReturnCase`, `Dispute`, `Appeal`, and `EvidenceItem` preserve affected units/Booking, reason, financial/logistics decisions, and audit.
- `Review` is tied to a completed Product line or Booking; Vendor response and Customer edit history are retained.
- `Conversation` is scoped to an offering/Order/Booking/return/dispute; `SupportCase` is operational and does not itself authorize money decisions [DEC-168].
- `ModerationCase`, `Notification`, `AuditEntry`, `AnalyticsEvent`, `Media`, and `DemoWorkspace` carry their own lifecycle and retention class.

## Relationship invariants

1. Every tenant-owned record belongs to exactly one real or demo workspace boundary.
2. A Vendor cannot observe or mutate another Vendor's Order/Booking/finance detail merely because both appear in one Purchase.
3. One Stock/Slot reservation belongs to one active hold and can be committed at most once.
4. One Product line uses one Vendor fulfillment Location; there is no split fulfillment.
5. Every ledger transaction balances within one currency.
6. Every public review references an eligible completed component.
7. Every policy/price/commission/promotion decision needed later is snapshotted rather than recalculated from current configuration.

## Related documents

- [Canonical public types](../interfaces/CANONICAL-PUBLIC-TYPES.md)
- [Money and ledger model](MONEY-AND-DOUBLE-ENTRY-LEDGER.md)
- [Location, address, and geospatial model](LOCATION-ADDRESS-AND-GEOSPATIAL-MODEL.md)

## Local goods payment/commitment storage — 2026-10-12

`P02-C07` adds goods-only physical `GoodsPaymentAttempt`, immutable `GoodsLocalPaymentResult`, `GoodsPurchase`, immutable `GoodsVendorOrder`/`GoodsOrderLine` commercial snapshots and recoverable `GoodsRefundOperation`. Each payment links one hold and its exact ETB amount; each Purchase uniquely links that hold/payment and scopes its Customer/workspace. Orders uniquely group Purchase/Vendor at the held Location, and each Order line uniquely links its held allocation. Sold inventory movements reference immutable Order lines. Deferred database checks require complete paid commitment and bounded refunds; child insert guards seal committed aggregates. These are the local goods implementations of the conceptual Purchase/Order boundary, not a claim that the mixed-commerce/final double-entry ledger model is complete.

Local `P02-C08` adds immutable `GoodsOrderCancellation`/`GoodsCancellationLine` quantity/value/disposition records, each cancellation uniquely linked to its durable `GoodsRefundOperation`. Inventory movements link exact cancellation lines and original paid Order lines. Purchase/Order commercial snapshots remain sealed while bounded Order/payment state and append-only effects expose remaining quantity and refund progress. Deferred guards enforce matching complete effects, quantity/capture limits and delivery allocation. Separate `GoodsCancellationGrant` rows bind expiring Platform Finance authority to one User/workspace/Order with provenance and conflict/revocation checks; they do not confer catalog or broad finance authority.

Local `P02-C09` persists `GoodsFulfillment` purchased snapshots, readiness quantity/clock/code ciphertext/digest and immutable `GoodsPickupAcknowledgement`, `GoodsPickupHandoff`, `GoodsPickupInspection`. Inspection links its exact pickup-expiry cancellation/refund effect; database guards preserve time, quantity, scope and evidence invariants. `VendorMembership.goodsFulfillmentEnabled` is explicit scoped operational permission. Terminal pickup clears recoverable code ciphertext.

## Local Service definition seam — P03-C01, 2026-10-12

`listings.service_configuration` is a bounded versioned JSON document validated by strict shared contracts. It stores stable Option/add-on IDs, uniform commercial effects, eligible Locations/modes and Staff qualification references; the existing Vendor workspace lock serializes updates. API writes verify every Staff/Location belongs to the Vendor and every eligible Location is authorized; these JSON references do not have database foreign keys. This is definition configuration, not a reservation or Booking snapshot. `service_configuration_version` supplies optimistic concurrency; configured Services cannot be converted into Products. Legacy Service rows default to null configuration/version zero and gain no scheduling availability automatically.

Staff rows add a display name, profile version and nullable public-consent timestamp. Database checks require a User link and name for public consent. Optional linking verifies/locks an existing active same-Vendor membership and changes only its Staff reference. Private profiles may remain qualified without a User. Public definition responses omit private Staff references and all User links. Allocation, calendar and Booking persistence remain subsequent chunks.

## Local authoritative schedule seam — P03-C02, 2026-10-12

Location rows add `schedule_calendar`/`schedule_version`; Staff rows add per-mode `schedule`/`schedule_version`; Service Listings add `scheduling_rules`/`scheduling_rules_version`. Strict shared contracts validate bounded timezone-local windows and exception dates. All old/new physical Location references are checked against the live Vendor membership; no calendar reference foreign keys are implied by the JSON. Legacy rows default to null/version zero. `vendor_memberships.scheduling_enabled` defaults false and is an explicit scoped operational permission rather than a new identity role.

`staff_allocations` has a real Staff foreign key, UTC half-open occupied bounds and held/booked/terminal state; held rows require expiry. It is the durable occupancy read seam across Services, Locations and modes. C02 does not provide allocation writes to callers or an exclusion/atomic allocation guarantee. C03/C05 will own hold and Booking linkage/commitment. Controlled fixtures verify existing occupancy filtering, not paid Booking creation. Public slot reads use PostgreSQL repeatable-read so definition, schedule and occupancy form a consistent evaluated snapshot; later holds must revalidate current state.

## Local Booking hold and strict occupancy — P03-C03, 2026-10-12

`booking_holds` binds verified Customer/workspace and Vendor with immutable accepted selection/commercial JSON and fixed expiry. `staff_allocations.hold_id` is nullable for legacy occupancy, has a real hold foreign key and is unique, so a hold links at most one concrete Staff interval. C03 API writes create exactly one allocation transactionally and expose no private any-Staff identity. A `btree_gist` extension in `public` supports Staff UUID equality with a half-open `tstzrange` overlap exclusion for held/booked states. Expired held rows must be explicitly retired before reallocation because time-dependent predicates cannot replace a durable state transition. Inactive rows remain historical and do not block.

Database triggers prevent changing a hold's original ownership/terms/deadline and prevent terminal hold resurrection/deletion. Acceptance/release/expiry and audit/outbox/replay changes are atomic; injected failures leave no orphan hold/allocation or partial recovery. C02 hold-less expired intervals are retired for the accepting Vendor; all new C03 allocations use the hold link. The shared checkout lock precedes Customer/Vendor workspace locks to prevent lock-order inversion with goods commerce. These invariants prove local no-overlap; paid Booking linkage, policy snapshots, provider settlement and mixed atomic checkout remain later scope.

## Local Phase 04 C02 implementation boundary — 2026-10-12

`MixedCart` persists Customer/workspace-scoped selections with a stable identity and optimistic revision; explicit saves advance one revision. Anonymous merge preview is non-persistent and cannot silently choose between conflicting fulfillment or appointment selections. `MixedCheckoutQuote` binds an immutable selection/snapshot to exactly one scoped Cart revision, with a five-minute expiry. Component snapshots preserve Vendor goods/SKU/quantity/fulfillment/policy and independent Booking intent Option/add-ons/mode/Location/Staff preference/interval/timezone/policy; total uses explicit Money. Revision changes make an existing quote stale without rewriting its commercial history. The tables grant no reservation, payment or Purchase authority. Promotion/commission fields are null until C03. [Local C02 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c02--mixed-cart-and-quote-coordination--2026-10-12).

## Local Phase 04 C03 financial definitions — 2026-10-13

`PlatformFinanceGrant` is an explicit user/workspace/expiry/revocation configuration capability with operator provenance; active Vendor affiliation prevents its use. `PromotionDefinition` and `CommissionRate` are immutable audited configuration records. Coupon code uniqueness is Vendor-scoped; campaign code is Platform-scoped. Rates have global/Vendor scope and effective windows; no category key or inferred default exists.

`PromotionReservation` binds the owned quote, original allocation, Customer/workspace, common internal hold reference, bounded expiry and one terminal outcome. Vendor coupon rows enforce usage without spending Platform capacity. `CampaignBudgetMovement` is immutable and `CampaignBudgetBalance` is a reconciled guarded projection initialized from a campaign cap; it cannot be edited independently of movements or overspent even by contending repeatable-read writers. C03 provides an internal lifecycle participant, not a standalone Customer reservation workflow. Actual all-or-nothing Hold linkage/integration is C04; economic ledger/Purchase/receipt/refund integration is C05–C06. [C03 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c03--promotion-and-commission-snapshots--2026-10-13).

## Local Phase 04 C04 mixed reservation aggregate — 2026-10-13

`MixedCheckoutHold` uniquely binds an owned quote and current Cart revision, immutable original snapshot and exactly 15-minute deadline; a partial unique index permits only one holding parent per Cart. `MixedHoldStockLine` freezes each goods component dimension/quantity; `InventoryMovement.mixedHoldId` links matching held/released movements, preserving legacy returns/quarantine/loss rules. `MixedHoldBookingIntent` freezes independent intent terms; unique `StaffAllocation.mixedIntentId` links one concrete buffered allocation and excludes simultaneous legacy/mixed ownership. Existing Staff overlap exclusion remains authoritative.

Deferred checks require complete goods/Booking/promotion participants with shared scope/deadline and aligned terminal states. Immutable history/transition/Cart-lock guards reject partial raw release, missing participants, deadline/term mutation and component removal. Application locks and revalidation enforce stock availability and Staff qualification. Promotion reservations use the parent ID as their internal hold reference and cannot expire independently while the parent holds. There is no payment/Purchase commit in C04. [C04 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c04--atomic-mixed-15-minute-hold--2026-10-13).

## Local Phase 04 C05 payment inbox and compensation — 2026-10-13

`MixedPaymentAttempt` uniquely binds the owned Hold, fixed provider reference, original ETB Money/deadline and creation time. Nullable unique capture ledger relation links immutable balanced capture evidence, with matching reconciled provider receipt. `MixedPaymentRefund` uniquely binds a positive capture on a released/expired hold, its full original amount, stable provider operation reference and unique exact reversal. Deferred checks align payment/hold/refund and ledger evidence; identity/terms/deadline and completed outcomes cannot mutate or be deleted/truncated. Zero-payable attempts have no cash capture/refund.

`ProviderInboxEvent` uses provider `local-mixed-payment`, provider/event ID uniqueness and immutable original payload/hash/reference/scope/time. Accepted malformed/binding conflicts remain private exceptions; pending processing seals one reconciled/superseded/exception outcome. Captures and full refund reversals are scoped to the original Customer workspace and use processor clearing/Customer refund liability. Vendor commercial postings/Purchase remain C06. Expiry/release invokes payment compensation in the same aggregate transaction; provider refund I/O remains outside that transaction.

All development and verification are local. [C05 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c05--payment-inbox-and-compensation--2026-10-13).

## Local Phase 04 C06 Purchase split and receipt — 2026-10-13

`MixedPurchase` uniquely binds the original Hold/payment and immutable full receipt, Customer/workspace and verified timely `paidAt`. `MixedCommerceAllocation` preserves each original goods line, Booking and positive delivery fee with seller/workspace/Location and exact funding. Existing `GoodsPurchase`/`Booking` records point to the root with nullable standalone payment references; materialized goods/Booking holds preserve existing operational scope without creating another charge or reserving stock/Staff again. Original mixed stock movements transition once to sold; concrete Staff allocation transitions to booked with no expiry. Committed roots/components/invoices cannot mutate, disappear or grow new projections.

`MixedRefundFunding` records immutable original unit offset/quantity or Booking fraction, exact Customer/subsidy/commission/Vendor amounts and original capture source. Existing cancellation/return/Booking refund queues reference the true mixed payment. Per-part provider acknowledgment and exact compensating ledger evidence are atomic; each source has its own cap. `MixedAdditionalCapture` records controlled accepted positive Booking amendments at the original rate, with immutable source/provider reference/ledger and receipt addenda. Original allocation/receipt/budget consumption remain unchanged. Negative amendments and cancellation refund remaining original and additional sources independently. `MixedExternalInvoice` is an immutable seller-issued invoice number and HTTPS document reference, not an uploaded or validated tax document. Migration 48 is additive; legacy historical facts receive no retrospective finance postings.

All development and verification are local. [C06 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c06--purchase-split-and-receipt--2026-10-13).

## Local C08 earning availability storage — 2026-10-13

The mixed allocation is the earning lot identity and immutable economic scope. `earning_revisions` stores append-only sequential source-derived partitions (`gross`, `pending`, `available`, `frozen`, `refundPending`, `refunded`), original eligibility and scoped freeze references. Gross includes additive Booking capture; the partitions conserve it exactly. No independently editable Vendor balance or legacy financial backfill is introduced. Refund economic entries remain C06; batch/transfer/payout records remain C09. Source/history constraints and local evidence are recorded in [C08 evidence](../quality/PHASE-04-LOCAL-ACCEPTANCE-EVIDENCE.md#p04-c08--earning-release-and-scoped-freezes--2026-10-13).

## Local Phase 05 C01 case persistence — 2026-10-13

`SupportCase` is a typed support/return/dispute intake aggregate tied to one exact purchased goods line/quantity or Booking. It retains original Customer/workspace, Vendor/workspace/Location, purchased policy and optional exact ReturnCase reference. These identity fields remain immutable. `SupportCaseEvent` stores private structured intake, messages and triage with actor/role/time/version; update/delete/truncate are rejected. Deferred constraints require contiguous complete history at commit, and insert validation binds scope/policy to the purchased component. `SupportGrant` records dedicated expiring/revocable case scope; operator CLI audit retains provenance. Grants add no refund, Finance or enforcement authority. No evidence attachment bypass or deletion workflow is introduced; governing retention/pseudonymization remains a formal gate and C08 scope.

## Local Phase 05 C02 source accounting — 2026-10-14

`CaseReservation` is an immutable exact financial source reservation for one goods line/quantity or Booking. It freezes only remaining Vendor value; it does not reserve stock or Staff. `CaseOperation` stores proposal, approval, denial and verified refund completion with immutable maker/checker source links. `CaseRefund` binds one approval to exactly one original goods or Booking refund. Scoped grants, source ownership, distinct checker, unchanged original proposal and exact staged source vectors are enforced alongside original ledger/capture constraints.

`MixedRefundFunding.unitFunding` records homogeneous per-unit residual vectors. Compact ranges split at original segments and prior refund/claim boundaries, preserving Customer cash, subsidy, commission and Vendor funding without expanding quantities. Old full-refund rows remain interpretable without backfill. `LegacyGoodsUnitRefund` journals bounded original cash for standalone goods without inventing a historical ledger. New `GoodsReturnCase.unitRanges` preserve actual units through logistics and subsequent residual refunds. All new financial records reject update/delete/truncate; provider recovery updates retain immutable source metadata.

## Local Phase 05 C08 rights records — 2026-10-14

`RightsRequest` is the concrete owned export/deletion aggregate, with User/workspace, kind, immutable intake, state/version, blockers, minimal result evidence and a separately expiring private export artifact. A partial unique index permits one active request per account; append-only `RightsEvent` and deferred completeness guard protect each transition. `PrivacyHold` records subject/workspace, case/security reference, scoped classes, reason, operator, review time and immutable audited release; review never automatically releases preservation. `User.closed_at` and the stable pseudonymous identity preserve economic/case/audit references and prevent access/sync resurrection. Normal deletion is policy-blocked; disposal records are proved only in captured disposable loopback schemas. [Field/store control map and limits](./LOCAL-DATA-RIGHTS-WORKFLOW.md).
