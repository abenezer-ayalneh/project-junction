# RUN-010 — Vendor Suspension and Appeal

**Status:** Specified — Not Executed — Not Verified  
**Target owner:** Trust & Safety, with Vendor Operations, Support, and Finance as case scope requires  
**Trigger:** A documented safety, policy, fraud, moderation, fulfillment, or account-risk concern requires a Vendor restriction, suspension, appeal, or reinstatement decision.

## Safeguards

- Open a trust case before enforcement, linking evidence, affected Vendor/workspace/Location, open Orders/Bookings, policy snapshot, risk tier, and permitted communication scope.
- Use the least restrictive action that protects Customers and the Platform. A restricted Vendor retains only access necessary to view records, cooperate with open commitments, and appeal; new customer-facing commitments are blocked as policy requires.
- Do not use suspension to change historical ledger records, suppress a lawful Customer remedy, or avoid a financial exception. High-risk/permanent action and high-risk reinstatement require distinct approval.

## Target procedure

1. Validate the case evidence and scope. Separate observed facts from allegations, determine urgency, and identify existing customer commitments and financial exposure.
2. Select the proportionate state transition—warning, restricted suspension, suspension, or another policy-defined action—and apply it through the declared Vendor/Trust state machine with reason/evidence/audit linkage.
3. Protect open Orders/Bookings: assign permitted operational follow-up, decide fulfillment/refund/support handling under the snapshotted policy, and invoke [RUN-007](PAYMENT-LEDGER-AND-PAYOUT-MISMATCH.md) only for actual financial exceptions.
4. Notify the Vendor with the permitted reason, effect, appeal method, record-access limits, and evidence deadline. Notify affected Customers only about their relevant commitment and remedy, not protected investigative facts.
5. Conduct an appeal review independently where feasible. Record uphold, modify, reinstate, or further-action rationale, required approvals, and any corrective follow-up.

## Rollback, recovery, and escalation

- Reverse or narrow an enforcement action only through the documented state transition after the required review; do not silently restore access or erase audit history.
- Escalate security/fraud indicators to [RUN-013](SECURITY-INCIDENT-AND-DATA-BREACH.md), unsafe media to [RUN-009](MEDIA-QUARANTINE-FAILURE.md), and unresolved customer/financial effects to the linked Support/Finance case and [RUN-007](PAYMENT-LEDGER-AND-PAYOUT-MISMATCH.md).
- Escalate whenever scope crosses Vendor workspaces, a permanent consequence is proposed, dual control is unavailable, an appeal alleges procedural unfairness, or a decision could create legal/regulatory obligations requiring future validation.

## Verification and evidence

Create restricted `EVD-OPS-*` evidence with case ID, policy/risk basis, action/state transition, approvers, affected open commitments, notices, appeal timeline/outcome, and customer-remedy result. Future execution must satisfy `TST-P05-003` and relevant `POL-TRUST-001` controls.

## Related normative documents

- [Abuse, moderation, and appeals](../../security/ABUSE-MODERATION-AND-APPEALS.md)
- [Returns, disputes, support, and reviews](../../domain/RETURNS-DISPUTES-SUPPORT-AND-REVIEWS.md)
- [Moderation and demo workspace state](../../state-machines/MODERATION-AND-DEMO-WORKSPACE.md)

## Local P05-C03 procedure — 2026-10-14

**Owner:** local Trust operator | **Frequency:** as needed | **Last updated:** 2026-10-14. This procedure is for the user's local machine only. No remote/staging execution is authorized. The existing target procedure and formal release gates remain separate.

### Prerequisites

- An existing email-verified non-Vendor operator account and live session in a real local workspace; never give an affected Vendor self-enforcement authority.
- Explicit operator workspace ID, permitted Vendor workspace IDs, reason, operator label and future grant expiry.
- Actual MFA and recent authentication within fifteen minutes for every Trust write. The configured session must record both; local runtime does not waive these checks.
- Current private decision history, scoped evidence, `POL-TRUST-001` basis, proportionate risk/state and the affected open obligations. Use structured text; attachment/URL evidence is not accepted.
- A second authorized reviewer for high-risk enforcement or suspension, and two reviewers independent of the original enforcement maker/checker for appeal resolution.

### Grant and read current history

From the repository root, set the following explicit local fixture/operator values using your verified local account and workspace IDs:

```sh
export LOCAL_TRUST_EMAIL='operator@example.invalid'
export LOCAL_TRUST_WORKSPACE_ID='<operator-workspace-uuid>'
export LOCAL_TRUST_VENDOR_WORKSPACE_IDS='<vendor-workspace-uuid>'
export LOCAL_TRUST_EXPIRES_AT='<future-ISO-timestamp>'
export LOCAL_OPERATOR_LABEL='Local Trust operator'
export LOCAL_TRUST_REASON='Scoped local enforcement review'
JUNCTION_RUNTIME_MODE=local node --env-file=.env tools/manage-local-trust.mjs grant
```

Expected: one explicit expiring grant and `platform.trust-granted` audit, with no commerce changes. Failure: correct the existing verified identity/live non-Vendor session or explicit real Vendor scope; do not seed broad privileges. Repeat for each required independent operator. Do not store authentication cookies in committed files or command logs.

Use the authenticated local API client to `GET /v1/trust/vendors/<vendor-id>`. Expect `Cache-Control: no-store`, current version/state and private ordered events. The current Owner can use the same route while restricted. A 403 means missing/revoked/expired/session/workspace/Vendor authority; do not change history to work around it.

### Record enforcement and check where required

Send `POST /v1/trust/vendors/<vendor-id>/commands` with a fresh `idempotency-key` and the current expected version. A standard restriction command is:

```json
{
	"action": "enforce",
	"expectedVersion": 0,
	"state": "restricted",
	"risk": "standard",
	"reason": "Observed scoped policy evidence warrants restriction.",
	"evidence": [{ "category": "policy", "statement": "Private structured evidence supporting this policy decision." }]
}
```

A standard warning/restriction applies immediately. A standard restriction shows `postActionReviewRequired: true`: a distinct Trust reviewer must submit `action: post_review`, current `expectedVersion`, reason and evidence to record independent post-action findings. This acknowledges review without lifting the restriction; use checked appeal to change the appealed outcome. `risk: high` or `state: suspended` instead records a proposal with its event ID and fixed fifteen-minute expiry; effective publication remains unchanged until approved. The distinct checker sends:

```json
{
	"action": "check",
	"expectedVersion": 1,
	"proposalId": "<proposal-event-uuid>",
	"decision": "approve",
	"reason": "Independent evidence and policy review accepts this action."
}
```

Use `decision: reject` to retain the prior state with an immutable rejection. Approval requires current expected version, a distinct checker, fresh MFA and the still-live original maker session/grant. Expired proposals require a new proposal; stale versions require rereading the current history. Retry an uncertain response with the original key and unchanged body, then read current history. Restriction must hide current public supply and deny new commitments while retaining paid fulfillment/Booking/support/refund/receipt/earning access.

### Appeal and prospective restoration

The affected Owner sends `action: appeal`, current `expectedVersion`, a reason and evidence before the displayed thirty-day deadline. Effective restrictions remain in force. Two authorized reviewers independent of the original enforcement maker/checker resolve the appeal: the first sends `action: resolve_appeal`, current version, `outcome: upheld`, `modified` or `reinstated`, reason/evidence. Only `modified` includes `state: warning` or `restricted`. The second checks the resulting proposal before its expiry using the same `check` command. Every appeal outcome uses distinct approval locally.

Expected: closed appeal, complete prior evidence/history and an explicit prospective decision. Reinstatement restores only the publication snapshot saved at the applicable applied restriction; intervening voluntary unpublication after a warning is retained. Lifting a standard restriction through a warning also requires a distinct checked proposal; high-risk reduction requires independent checked appeal. A formerly unpublished Vendor remains unpublished. No outcome edits paid policy, Purchase, Order, Booking, earning or ledger history. The thirty-day window, fifteen-minute proposal and dual approval for all appeal outcomes are conservative local derived controls; policy adoption remains separately governed.

### Verify, recover and revoke

- Read current private history and verify effective state, consecutive versions, `POL-TRUST-001`, evidence and distinct approval ancestry. Verify both affected Vendor and acting operator audit/outbox references.
- Check public discovery/new commitment denial and current paid obligation access under the original component/Location authority. A verified payment arriving after restriction must compensate once without creating a new Purchase; unknown/failed refunds remain pending for the existing local worker.
- If a transaction/audit/outbox fails, reread history: all authoritative effects should have rolled back. Never directly edit Vendor state or delete events to recover.
- For a wrong applied restriction, use the recorded appeal and required independent checked outcome. For pending proposals, reject or make a new versioned proposal. For missing dual-control personnel, keep the proposed high-risk action unapplied and escalate to the local Trust owner.
- Revoke each temporary authority after verification:

```sh
JUNCTION_RUNTIME_MODE=local node --env-file=.env tools/manage-local-trust.mjs revoke
```

Expected: `platform.trust-revoked` audit and immediate denial of new operator writes/reads/replays. Owners retain their own history and obligations. Persist evidence with IDs/state/timing and verification results, without cookies or unnecessary private evidence. Outbound notification delivery and the aftercare UI remain C06/C10; the current private history supplies immediate notice and recovery. Escalate financial mismatches using RUN-007 and account/security incidents using RUN-013; no commercial or remote action follows from this local procedure.
