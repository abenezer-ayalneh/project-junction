ALTER TABLE finance_records DROP CONSTRAINT finance_records_kind_check;
ALTER TABLE finance_records ADD CONSTRAINT finance_records_kind_check CHECK(kind IN ('refund_review','reconciliation','exception','exception_investigation','exception_resolution','resolution_proposal','denial','policy_proposal','fee_proposal','correction_proposal','approval','batch','transfer','transfer_observation','transfer_terminal'));

-- A mismatch holds only the correlated allocation's next payout eligibility.
CREATE FUNCTION finance_exception_hold(aid uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
 WITH allocation AS (SELECT a.*, CASE WHEN a.kind='delivery' THEN (a.snapshot->>'vendor')::bigint
  ELSE (a.snapshot->>'vendorEarningMinorUnits')::bigint END + COALESCE((SELECT sum(vendor_minor_units) FROM mixed_additional_captures WHERE allocation_id=a.id),0) AS gross
  FROM mixed_commerce_allocations a WHERE a.id=aid),
 holds AS (SELECT e.source_id, max(CASE
  WHEN e.source_id=a.id OR e.source_id IN (SELECT payment_id FROM mixed_purchases WHERE id=a.purchase_id)
   OR e.source_id IN (SELECT id FROM ledger_transactions WHERE source_id=a.id) THEN a.gross
  WHEN e.source_id IN (SELECT id FROM mixed_refund_funding WHERE allocation_id=a.id)
   THEN COALESCE((SELECT vendor_minor_units FROM mixed_refund_funding WHERE id=e.source_id AND ledger_id IS NOT NULL),0)::bigint
  WHEN e.source_id IN (SELECT id FROM mixed_additional_captures WHERE allocation_id=a.id)
   THEN (SELECT vendor_minor_units FROM mixed_additional_captures WHERE id=e.source_id)::bigint
  ELSE COALESCE((SELECT sum((l->>'amount')::bigint) FROM finance_records t CROSS JOIN LATERAL jsonb_array_elements(t.payload->'lots') l
   WHERE t.kind='transfer' AND t.id=e.source_id AND l->>'allocationId'=a.id::text
    AND EXISTS(SELECT 1 FROM finance_records o WHERE o.kind='transfer_terminal' AND o.source_id=t.id AND o.payload->>'outcome'='failed')),0) END) AS amount
  FROM allocation a JOIN finance_records e ON e.kind='exception' AND e.workspace_id IN
   (a.vendor_workspace_id,(SELECT workspace_id FROM mixed_purchases WHERE id=a.purchase_id))
  WHERE NOT EXISTS(SELECT 1 FROM finance_records r WHERE r.kind='exception_resolution' AND r.source_id=e.id)
  GROUP BY e.source_id)
 SELECT LEAST(COALESCE((SELECT sum(amount) FROM holds),0),COALESCE((SELECT gross FROM allocation),0))::bigint;
$$;
CREATE FUNCTION finance_exception_blocks(aid uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
 SELECT finance_exception_hold(aid)>0;
$$;
CREATE OR REPLACE FUNCTION validate_finance_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE proposal finance_records%ROWTYPE; transfer finance_records%ROWTYPE; lot jsonb; available bigint; used bigint; a mixed_commerce_allocations%ROWTYPE;
BEGIN
 PERFORM pg_advisory_xact_lock(hashtextextended('junction:goods-checkout',0));
 IF NEW.kind='approval' THEN
  SELECT * INTO STRICT proposal FROM finance_records WHERE id=NEW.source_id AND workspace_id=NEW.workspace_id;
  IF proposal.kind NOT IN ('policy_proposal','fee_proposal','correction_proposal','resolution_proposal') OR NEW.actor_id IS NULL OR proposal.actor_id=NEW.actor_id
   OR NEW.operation_key<>'approve:'||proposal.id::text THEN RAISE EXCEPTION 'Finance approval requires a distinct actor and exact proposal'; END IF;
 END IF;
 IF NEW.kind='transfer' THEN
  IF (NEW.payload->>'amount')::bigint<=0 OR NEW.payload->>'currency'<>'ETB' OR jsonb_array_length(NEW.payload->'lots')=0 THEN RAISE EXCEPTION 'Invalid transfer'; END IF;
  available:=0;
  FOR lot IN SELECT value FROM jsonb_array_elements(NEW.payload->'lots') LOOP
   SELECT * INTO STRICT a FROM mixed_commerce_allocations WHERE id=(lot->>'allocationId')::uuid AND vendor_workspace_id=NEW.workspace_id;
   SELECT COALESCE(sum((j.value->>'amount')::bigint),0) INTO used FROM finance_records r CROSS JOIN LATERAL jsonb_array_elements(r.payload->'lots') AS j(value)
    WHERE r.kind='transfer' AND r.workspace_id=NEW.workspace_id AND j.value->>'allocationId'=a.id::text
    AND NOT EXISTS(SELECT 1 FROM finance_records o WHERE o.kind='transfer_terminal' AND o.source_id=r.id AND o.payload->>'outcome'='failed');
   IF (lot->>'amount')::bigint<=0 OR (lot->>'amount')::bigint>GREATEST((earning_expected(a.id,NEW.created_at)->>'available')::bigint-used,0)
    THEN RAISE EXCEPTION 'Transfer exceeds current unallocated earning'; END IF;
   available:=available+(lot->>'amount')::bigint;
  END LOOP;
  IF available<>(NEW.payload->>'amount')::bigint OR (SELECT count(*) FROM jsonb_array_elements(NEW.payload->'lots'))<>(SELECT count(DISTINCT l->>'allocationId') FROM jsonb_array_elements(NEW.payload->'lots') l)
   THEN RAISE EXCEPTION 'Transfer allocation must conserve unique lots'; END IF;
 END IF;
 IF NEW.kind='transfer_terminal' THEN
  SELECT * INTO STRICT transfer FROM finance_records WHERE id=NEW.source_id AND kind='transfer' AND workspace_id=NEW.workspace_id;
  IF NEW.operation_key<>'terminal:'||transfer.id::text OR NEW.payload->>'outcome' NOT IN ('succeeded','failed') THEN RAISE EXCEPTION 'Invalid terminal transfer observation'; END IF;
 END IF;
 RETURN NEW;
END; $$;

CREATE FUNCTION validate_finance_operations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p finance_records%ROWTYPE; e finance_records%ROWTYPE; l jsonb;
BEGIN
 IF NEW.kind='refund_review' AND NOT EXISTS(SELECT 1 FROM goods_order_cancellations c
  JOIN goods_vendor_orders o ON o.id=c.order_id JOIN goods_refund_operations r ON r.id=c.refund_id
  WHERE c.id=NEW.source_id AND o.vendor_workspace_id=NEW.workspace_id AND c.actor_id<>NEW.actor_id
   AND r.state='succeeded' AND r.provider_reference IS NOT NULL) THEN RAISE EXCEPTION 'Refund review requires scoped completed refund and independent actor'; END IF;
 IF NEW.kind IN ('exception_investigation','resolution_proposal','exception_resolution') THEN
  SELECT * INTO STRICT e FROM finance_records WHERE id=NEW.source_id AND workspace_id=NEW.workspace_id AND kind='exception';
  IF NEW.actor_id IS NULL THEN RAISE EXCEPTION 'Exception action requires an actor'; END IF;
  IF NEW.kind='resolution_proposal' AND NOT EXISTS(SELECT 1 FROM finance_records WHERE id=(NEW.payload->>'investigationId')::uuid
   AND kind='exception_investigation' AND source_id=e.id AND workspace_id=e.workspace_id) THEN RAISE EXCEPTION 'Resolution requires scoped investigation'; END IF;
 END IF;
 IF NEW.kind IN ('policy_proposal','fee_proposal','correction_proposal','resolution_proposal') THEN
  IF NEW.actor_id IS NULL OR NEW.payload->>'riskTier' IS DISTINCT FROM 'high'
   OR NEW.payload->>'sessionId' IS NULL OR NEW.payload->>'expiresAt' IS NULL
   OR (NEW.payload->>'expiresAt')::timestamptz<>NEW.created_at+interval '15 minutes'
   THEN RAISE EXCEPTION 'Financial proposal requires authority and fixed expiry'; END IF;
 END IF;
 IF NEW.kind IN ('approval','denial') THEN
  SELECT * INTO STRICT p FROM finance_records WHERE id=NEW.source_id AND workspace_id=NEW.workspace_id;
  IF p.kind NOT IN ('policy_proposal','fee_proposal','correction_proposal','resolution_proposal') OR NEW.actor_id IS NULL OR NEW.actor_id=p.actor_id THEN
   RAISE EXCEPTION 'Decision requires a distinct proposal actor'; END IF;
  IF EXISTS(SELECT 1 FROM finance_records WHERE source_id=p.id AND kind IN ('approval','denial')) THEN RAISE EXCEPTION 'Proposal already decided'; END IF;
  IF NOT (p.payload ? 'expiresAt') OR NOT (p.payload ? 'sessionId') THEN RAISE EXCEPTION 'Legacy pending proposal requires reproposal'; END IF;
  IF NEW.created_at>=(p.payload->>'expiresAt')::timestamptz THEN RAISE EXCEPTION 'Proposal expired'; END IF;
 END IF;
 IF NEW.kind='transfer' THEN
  FOR l IN SELECT value FROM jsonb_array_elements(NEW.payload->'lots') LOOP
   IF (l->>'amount')::bigint>GREATEST((earning_expected((l->>'allocationId')::uuid,NEW.created_at)->>'available')::bigint
    - finance_exception_hold((l->>'allocationId')::uuid)
    - COALESCE((SELECT sum((j->>'amount')::bigint) FROM finance_records t CROSS JOIN LATERAL jsonb_array_elements(t.payload->'lots') j
     WHERE t.kind='transfer' AND j->>'allocationId'=l->>'allocationId' AND NOT EXISTS(SELECT 1 FROM finance_records o WHERE o.kind='transfer_terminal' AND o.source_id=t.id AND o.payload->>'outcome'='failed')),0),0)
    THEN RAISE EXCEPTION 'Unresolved exception blocks affected payout'; END IF;
  END LOOP;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER finance_operations_validate BEFORE INSERT ON finance_records FOR EACH ROW EXECUTE FUNCTION validate_finance_operations();
CREATE UNIQUE INDEX finance_exception_one_resolution ON finance_records(source_id) WHERE kind='exception_resolution';

-- Closure and its checker decision commit atomically, including fee reversal.
CREATE FUNCTION check_finance_exception_resolution() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p finance_records%ROWTYPE;
BEGIN
 SELECT * INTO STRICT p FROM finance_records WHERE id=(NEW.payload->>'proposalId')::uuid
  AND workspace_id=NEW.workspace_id AND source_id=NEW.source_id AND kind IN ('correction_proposal','resolution_proposal');
 IF NOT EXISTS(SELECT 1 FROM finance_records WHERE kind='approval' AND source_id=p.id AND actor_id=NEW.actor_id)
  THEN RAISE EXCEPTION 'Exception closure requires exact checked approval'; END IF;
 IF p.kind='correction_proposal' AND NOT EXISTS(SELECT 1 FROM ledger_transactions
  WHERE workspace_id=NEW.workspace_id AND reversal_of=(p.payload->>'transactionId')::uuid)
  THEN RAISE EXCEPTION 'Correction closure requires immutable reversal'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER finance_exception_resolution_check AFTER INSERT ON finance_records
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.kind='exception_resolution') EXECUTE FUNCTION check_finance_exception_resolution();

CREATE UNIQUE INDEX finance_refund_one_review ON finance_records(source_id) WHERE kind='refund_review';
