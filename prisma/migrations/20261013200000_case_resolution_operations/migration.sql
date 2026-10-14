-- CreateTable
CREATE TABLE "case_reservations" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "case_id" UUID NOT NULL,
    "allocation_id" UUID,
    "offset" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL,
    "funding" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "case_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "case_operations" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "case_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "operation_key" TEXT NOT NULL,
    "actor_id" UUID NOT NULL,
    "source_id" UUID,
    "payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "case_operations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "case_refunds" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "operation_id" UUID NOT NULL,
    "goods_refund_id" UUID,
    "booking_refund_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "case_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "case_reservations_case_id_key" ON "case_reservations"("case_id");

-- CreateIndex
CREATE INDEX "case_reservations_allocation_id_idx" ON "case_reservations"("allocation_id");

-- CreateIndex
CREATE INDEX "case_operations_case_id_created_at_idx" ON "case_operations"("case_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "case_operations_case_id_operation_key_key" ON "case_operations"("case_id", "operation_key");

-- CreateIndex
CREATE UNIQUE INDEX "case_refunds_operation_id_key" ON "case_refunds"("operation_id");

-- CreateIndex
CREATE UNIQUE INDEX "case_refunds_goods_refund_id_key" ON "case_refunds"("goods_refund_id");

-- CreateIndex
CREATE UNIQUE INDEX "case_refunds_booking_refund_id_key" ON "case_refunds"("booking_refund_id");

-- AddForeignKey
ALTER TABLE "case_reservations" ADD CONSTRAINT "case_reservations_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "support_cases"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_reservations" ADD CONSTRAINT "case_reservations_allocation_id_fkey" FOREIGN KEY ("allocation_id") REFERENCES "mixed_commerce_allocations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_operations" ADD CONSTRAINT "case_operations_source_id_fkey" FOREIGN KEY ("source_id") REFERENCES "case_operations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_operations" ADD CONSTRAINT "case_operations_case_id_fkey" FOREIGN KEY ("case_id") REFERENCES "support_cases"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_operations" ADD CONSTRAINT "case_operations_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_refunds" ADD CONSTRAINT "case_refunds_operation_id_fkey" FOREIGN KEY ("operation_id") REFERENCES "case_operations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_refunds" ADD CONSTRAINT "case_refunds_goods_refund_id_fkey" FOREIGN KEY ("goods_refund_id") REFERENCES "goods_refund_operations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "case_refunds" ADD CONSTRAINT "case_refunds_booking_refund_id_fkey" FOREIGN KEY ("booking_refund_id") REFERENCES "booking_refunds"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- These facts are append-only. Commands derive their values from purchased sources.
ALTER TABLE case_reservations ADD CONSTRAINT case_reservation_shape CHECK ("offset">=0 AND quantity>0 AND jsonb_typeof(funding)='array');
ALTER TABLE case_operations ADD CONSTRAINT case_operation_kind CHECK(kind IN ('proposal','approval','denial','refund_completed'));
ALTER TABLE case_refunds ADD CONSTRAINT case_refund_one_source CHECK((goods_refund_id IS NULL)<>(booking_refund_id IS NULL));
CREATE UNIQUE INDEX case_operation_terminal_source ON case_operations(source_id) WHERE kind IN ('approval','denial');
CREATE TRIGGER case_reservation_immutable BEFORE UPDATE OR DELETE ON case_reservations FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER case_reservation_no_truncate BEFORE TRUNCATE ON case_reservations FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER case_operation_immutable BEFORE UPDATE OR DELETE ON case_operations FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER case_operation_no_truncate BEFORE TRUNCATE ON case_operations FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER case_refund_immutable BEFORE UPDATE OR DELETE ON case_refunds FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER case_refund_no_truncate BEFORE TRUNCATE ON case_refunds FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE FUNCTION validate_case_operation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c support_cases;p case_operations;
BEGIN
 SELECT * INTO STRICT c FROM support_cases WHERE id=NEW.case_id;
 IF c.kind='support' THEN RAISE EXCEPTION 'Assistance cannot issue financial case decisions'; END IF;
 IF NEW.kind IN ('approval','denial') THEN
  SELECT * INTO STRICT p FROM case_operations WHERE id=NEW.source_id AND case_id=c.id AND kind='proposal';
  IF NEW.payload->'proposal' IS DISTINCT FROM p.payload THEN RAISE EXCEPTION 'Checker decision must retain the original immutable proposal'; END IF;
  IF NEW.actor_id=p.actor_id OR (p.payload->>'expiresAt')::timestamptz<=NEW.created_at THEN RAISE EXCEPTION 'A current distinct checker is required'; END IF;
  IF NEW.kind='approval' AND NOT EXISTS(SELECT 1 FROM platform_finance_grants g WHERE g.user_id=p.actor_id AND g.workspace_id=(p.payload->>'grantWorkspaceId')::uuid AND g.revoked_at IS NULL AND g.expires_at>NEW.created_at AND c.vendor_workspace_id=ANY(g.settlement_workspace_ids)) THEN RAISE EXCEPTION 'Proposal authority is no longer valid'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER case_operation_validate BEFORE INSERT ON case_operations FOR EACH ROW EXECUTE FUNCTION validate_case_operation();

ALTER TABLE support_cases DROP CONSTRAINT support_cases_state_check;
ALTER TABLE support_cases ADD CONSTRAINT support_cases_state_check CHECK(state IN ('open','in_review','awaiting_customer','awaiting_vendor','decision_pending','refund_pending','closed'));
ALTER TABLE support_case_events DROP CONSTRAINT support_case_events_actor_role_check;
ALTER TABLE support_case_events ADD CONSTRAINT support_case_events_actor_role_check CHECK(actor_role IN ('customer','vendor','support','finance'));
ALTER TABLE support_case_events DROP CONSTRAINT support_case_events_action_check;
ALTER TABLE support_case_events ADD CONSTRAINT support_case_events_action_check CHECK(action IN ('intake','message','triage','proposal','approval','denial','refund_completed'));

-- Preserve the original earnings calculation and layer only case-owned sources.
CREATE FUNCTION earning_expected_before_cases(aid uuid, at_time timestamptz) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE a mixed_commerce_allocations%ROWTYPE; b bookings%ROWTYPE; att booking_attendance%ROWTYPE;
 gross bigint; refunded bigint; refund_pending bigint; remaining bigint; frozen bigint:=0;
 eligible timestamptz; handed timestamptz; days integer; unit_offset integer:=0; units integer;
 segment jsonb; ignored integer; consumed integer; case_row record; freeze_value bigint;
 sources jsonb:='[]'::jsonb; pending bigint:=0; available bigint:=0;
BEGIN
 SELECT * INTO STRICT a FROM mixed_commerce_allocations WHERE id=aid;
 gross:=CASE WHEN a.kind='delivery' THEN (a.snapshot->>'vendor')::bigint ELSE (a.snapshot->>'vendorEarningMinorUnits')::bigint END;
 gross:=gross+COALESCE((SELECT sum(vendor_minor_units) FROM mixed_additional_captures WHERE allocation_id=aid),0);
 SELECT COALESCE(sum(vendor_minor_units) FILTER(WHERE ledger_id IS NOT NULL),0),
 COALESCE(sum(vendor_minor_units) FILTER(WHERE ledger_id IS NULL),0),COALESCE(sum(quantity) FILTER(WHERE additional_capture_id IS NULL),0)
 INTO refunded,refund_pending,unit_offset FROM mixed_refund_funding WHERE allocation_id=aid;
 remaining:=gross-refunded-refund_pending;
 IF remaining<0 THEN RAISE EXCEPTION 'Earning refunds exceed original funding'; END IF;
 IF a.kind='booking' THEN
  SELECT * INTO STRICT b FROM bookings WHERE id=a.booking_id;
  SELECT * INTO att FROM booking_attendance WHERE booking_id=b.id;
  IF b.state IN ('completed','no_show_final') AND att.contested_at IS NULL THEN eligible:=att.earning_available_at; END IF;
  -- Retained cancellation consideration has no attendance. Keep it pending until
  -- the original service end and snapshotted contest delay (conservative local rule).
  IF b.state='cancelled' THEN eligible:=((COALESCE(b.current_snapshot,b.snapshot)->>'end')::timestamptz)
   +make_interval(hours=>(COALESCE(b.current_snapshot,b.snapshot)#>>'{policy,contestHours}')::integer); END IF;
  IF b.state='contested' OR att.contested_at IS NOT NULL THEN
   frozen:=remaining;
   IF frozen>0 THEN sources:=jsonb_build_array(jsonb_build_object('kind','booking_contest','sourceId',att.id,'minorUnits',frozen)); END IF;
  END IF;
 ELSE
  IF a.kind='goods' THEN
   SELECT COALESCE(ph.handed_off_at,dh.handed_off_at),(l.snapshot#>>'{policy,changeOfMindDays}')::integer
   INTO handed,days FROM goods_order_lines l JOIN goods_fulfillments f ON f.order_id=l.order_id
   LEFT JOIN goods_pickup_handoffs ph ON ph.fulfillment_id=f.id
   LEFT JOIN goods_delivery_progress dp ON dp.fulfillment_id=f.id LEFT JOIN goods_delivery_handoffs dh ON dh.progress_id=dp.id
   WHERE l.id=a.goods_order_line_id;
   FOR case_row IN SELECT * FROM goods_return_cases WHERE order_line_id=a.goods_order_line_id
    AND state NOT IN ('declined','resolved_no_refund','refund_pending') ORDER BY created_at,id LOOP
    freeze_value:=0;
    FOR segment IN SELECT value FROM jsonb_array_elements(goods_return_unit_ranges(case_row.id)) LOOP
     freeze_value:=freeze_value+(mixed_goods_range_remaining(aid,(segment->>'offset')::integer,(segment->>'quantity')::integer)->>'vendor')::bigint;
    END LOOP;
    frozen:=frozen+freeze_value;
    sources:=sources||jsonb_build_array(jsonb_build_object('kind','goods_return','sourceId',case_row.id,'minorUnits',freeze_value));
   END LOOP;
  ELSE
   -- Delivery consideration follows successful handoff and the longest line window.
   SELECT COALESCE(ph.handed_off_at,dh.handed_off_at),max((l.snapshot#>>'{policy,changeOfMindDays}')::integer)
   INTO handed,days FROM mixed_commerce_allocations ga JOIN goods_order_lines l ON l.id=ga.goods_order_line_id
   JOIN goods_fulfillments f ON f.order_id=l.order_id LEFT JOIN goods_pickup_handoffs ph ON ph.fulfillment_id=f.id
   LEFT JOIN goods_delivery_progress dp ON dp.fulfillment_id=f.id LEFT JOIN goods_delivery_handoffs dh ON dh.progress_id=dp.id
   WHERE ga.purchase_id=a.purchase_id AND ga.component_id=a.component_id AND ga.kind='goods'
   GROUP BY ph.handed_off_at,dh.handed_off_at;
  END IF;
  IF handed IS NOT NULL AND days IN (7,14) THEN eligible:=handed+make_interval(days=>days); END IF;
 END IF;
 IF frozen>remaining THEN RAISE EXCEPTION 'Earning freeze exceeds remaining funding'; END IF;
 IF eligible IS NOT NULL AND eligible<=at_time THEN available:=remaining-frozen; ELSE pending:=remaining-frozen; END IF;
 RETURN jsonb_build_object('gross',gross,'pending',pending,'available',available,'frozen',frozen,
 'refundPending',refund_pending,'refunded',refunded,'eligibleAt',eligible,'freezes',sources);
END; $$;


CREATE OR REPLACE FUNCTION earning_expected(aid uuid, at_time timestamptz) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE result jsonb; a mixed_commerce_allocations; r record; extra bigint:=0; amount bigint; available bigint; pending bigint; frozen bigint; eligible timestamptz; resolution timestamptz; attendance booking_attendance;
BEGIN
 result:=earning_expected_before_cases(aid,at_time);
 SELECT * INTO STRICT a FROM mixed_commerce_allocations WHERE id=aid;
 IF a.kind='booking' THEN
  SELECT max(o.created_at) INTO resolution FROM case_operations o JOIN support_cases c ON c.id=o.case_id JOIN case_reservations cr ON cr.case_id=c.id
   WHERE cr.allocation_id=aid AND c.state='closed' AND o.kind='approval';
  IF resolution IS NOT NULL THEN
   SELECT * INTO attendance FROM booking_attendance WHERE booking_id=a.booking_id;
   IF attendance.contested_at IS NOT NULL THEN
    eligible:=COALESCE(attendance.completed_at,attendance.no_show_final_at,resolution)+interval '48 hours';
    amount:=(result->>'frozen')::bigint;
    result:=jsonb_set(jsonb_set(result,'{frozen}','0'),'{freezes}','[]');
    IF eligible<=at_time THEN result:=jsonb_set(result,'{available}',to_jsonb((result->>'available')::bigint+amount));
    ELSE result:=jsonb_set(result,'{pending}',to_jsonb((result->>'pending')::bigint+amount)); END IF;
    result:=jsonb_set(result,'{eligibleAt}',to_jsonb(eligible));
   END IF;
  END IF;
 END IF;
 FOR r IN SELECT cr.*,c.return_id,c.id AS source FROM case_reservations cr JOIN support_cases c ON c.id=cr.case_id
  WHERE cr.allocation_id=aid AND c.state NOT IN ('closed','refund_pending') LOOP
  -- The existing return/contest participant already freezes the same value.
  IF a.kind='booking' AND (result->>'frozen')::bigint>0 THEN CONTINUE; END IF;
  IF r.return_id IS NOT NULL AND EXISTS(SELECT 1 FROM jsonb_array_elements(result->'freezes') f WHERE f->>'kind'='goods_return' AND f->>'sourceId'=r.return_id::text) THEN CONTINUE; END IF;
  IF a.kind='booking' THEN amount:=(result->>'pending')::bigint+(result->>'available')::bigint-extra;
  ELSE SELECT COALESCE(sum((v->>'vendor')::bigint),0) INTO amount FROM jsonb_array_elements(r.funding) v; END IF;
  IF amount<0 THEN RAISE EXCEPTION 'Case reservation exceeds remaining funding'; END IF;
  extra:=extra+amount;
  result:=jsonb_set(result,'{freezes}',(result->'freezes')||jsonb_build_array(jsonb_build_object('kind','dispute','sourceId',r.source,'minorUnits',amount)));
 END LOOP;
 available:=(result->>'available')::bigint;pending:=(result->>'pending')::bigint;frozen:=(result->>'frozen')::bigint;
 IF extra>available+pending THEN RAISE EXCEPTION 'Case freeze exceeds original remaining payable'; END IF;
 amount:=LEAST(extra,available);available:=available-amount;pending:=pending-(extra-amount);
 RETURN result||jsonb_build_object('available',available,'pending',pending,'frozen',frozen+extra);
END; $$;

-- CreateTable
CREATE TABLE "legacy_goods_unit_refunds" (
    "id" UUID NOT NULL DEFAULT uuidv7(),
    "refund_id" UUID NOT NULL,
    "line_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "unit_index" INTEGER NOT NULL,
    "amount_cents" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "legacy_goods_unit_refunds_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "legacy_goods_unit_refunds_line_id_kind_unit_index_idx" ON "legacy_goods_unit_refunds"("line_id", "kind", "unit_index");

-- CreateIndex
CREATE UNIQUE INDEX "legacy_goods_unit_refunds_refund_id_line_id_kind_unit_index_key" ON "legacy_goods_unit_refunds"("refund_id", "line_id", "kind", "unit_index");

-- AddForeignKey
ALTER TABLE "legacy_goods_unit_refunds" ADD CONSTRAINT "legacy_goods_unit_refunds_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "goods_refund_operations"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "legacy_goods_unit_refunds" ADD CONSTRAINT "legacy_goods_unit_refunds_line_id_fkey" FOREIGN KEY ("line_id") REFERENCES "goods_order_lines"("id") ON DELETE NO ACTION ON UPDATE NO ACTION;

ALTER TABLE mixed_refund_funding ADD COLUMN unit_funding jsonb;
ALTER TABLE legacy_goods_unit_refunds ADD COLUMN quantity integer NOT NULL;
ALTER TABLE legacy_goods_unit_refunds ADD CONSTRAINT legacy_goods_unit_range CHECK(unit_index>=0 AND quantity>0 AND amount_cents>=0 AND kind IN ('goods','delivery') AND amount_cents%quantity=0);
CREATE TRIGGER legacy_goods_unit_immutable BEFORE UPDATE OR DELETE ON legacy_goods_unit_refunds FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER legacy_goods_unit_no_truncate BEFORE TRUNCATE ON legacy_goods_unit_refunds FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();

ALTER TABLE goods_return_cases ADD COLUMN unit_ranges jsonb;

CREATE FUNCTION mixed_goods_remaining_unit(aid uuid,pos integer,before_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE a mixed_commerce_allocations; f mixed_refund_funding; original jsonb; value jsonb; k text; n bigint;
BEGIN
 SELECT * INTO STRICT a FROM mixed_commerce_allocations WHERE id=aid AND kind='goods';
 IF pos<0 OR pos>=(a.snapshot->>'quantity')::integer THEN RAISE EXCEPTION 'Original unit offset is invalid'; END IF;
 original:=jsonb_build_object('customer',mixed_original_amount(a.snapshot,'customerUnitMinorUnits',pos,1),'subsidy',mixed_original_amount(a.snapshot,'platformSubsidyUnitMinorUnits',pos,1),'commission',mixed_original_amount(a.snapshot,'commissionUnitMinorUnits',pos,1),'vendor',mixed_original_amount(a.snapshot,'vendorEarningUnitMinorUnits',pos,1));
 value:=original;
 FOR f IN SELECT * FROM mixed_refund_funding WHERE allocation_id=aid AND "offset"<=pos AND pos<"offset"+quantity AND (before_id IS NULL OR id<before_id) LOOP
  FOREACH k IN ARRAY ARRAY['customer','subsidy','commission','vendor'] LOOP
   n:=(value->>k)::bigint-COALESCE((f.unit_funding->>k)::bigint,(original->>k)::bigint);
   IF n<0 THEN RAISE EXCEPTION 'Refund exceeds original unit funding'; END IF;
   value:=jsonb_set(value,ARRAY[k],to_jsonb(n));
  END LOOP;
 END LOOP;
 RETURN value;
END; $$;

CREATE FUNCTION mixed_goods_range_remaining(aid uuid,start_pos integer,units integer,before_id uuid DEFAULT NULL) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE a mixed_commerce_allocations; cuts integer[]; pos integer; stop integer; previous integer; value jsonb; result jsonb:='{"customer":0,"subsidy":0,"commission":0,"vendor":0}'; k text;
BEGIN
 SELECT * INTO STRICT a FROM mixed_commerce_allocations WHERE id=aid;
 IF units<=0 OR start_pos<0 OR start_pos+units>(a.snapshot->>'quantity')::integer THEN RAISE EXCEPTION 'Original range is invalid'; END IF;
 SELECT array_agg(DISTINCT point ORDER BY point) INTO cuts FROM (
  SELECT start_pos AS point UNION SELECT start_pos+units
  UNION SELECT (sum((s.value->>'quantity')::integer) OVER(ORDER BY s.ordinality))::integer FROM jsonb_array_elements(a.snapshot->'unitSegments') WITH ORDINALITY s
  UNION SELECT "offset" FROM mixed_refund_funding WHERE allocation_id=aid AND (before_id IS NULL OR id<before_id)
  UNION SELECT "offset"+quantity FROM mixed_refund_funding WHERE allocation_id=aid AND (before_id IS NULL OR id<before_id)
 ) q WHERE point>=start_pos AND point<=start_pos+units;
 previous:=start_pos;
 FOREACH stop IN ARRAY cuts LOOP
  IF stop>previous THEN
   value:=mixed_goods_remaining_unit(aid,previous,before_id);
   FOREACH k IN ARRAY ARRAY['customer','subsidy','commission','vendor'] LOOP result:=jsonb_set(result,ARRAY[k],to_jsonb((result->>k)::bigint+(value->>k)::bigint*(stop-previous))); END LOOP;
  END IF;
  previous:=stop;
 END LOOP;
 RETURN result;
END; $$;

CREATE FUNCTION validate_case_refund_link() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE op case_operations;c support_cases; paid uuid; amount integer; sale goods_order_lines; bk bookings;
BEGIN
 SELECT * INTO STRICT op FROM case_operations WHERE id=NEW.operation_id AND kind='approval';
 SELECT * INTO STRICT c FROM support_cases WHERE id=op.case_id;
 IF c.target->>'type'='goods_line' THEN
  IF NEW.goods_refund_id IS NULL THEN RAISE EXCEPTION 'Goods case requires its goods refund'; END IF;
  SELECT * INTO STRICT sale FROM goods_order_lines WHERE id=(c.target->>'lineId')::uuid;
  SELECT CASE WHEN p.mixed_purchase_id IS NOT NULL THEN mp.payment_id ELSE p.payment_id END INTO paid FROM goods_vendor_orders o JOIN goods_purchases p ON p.id=o.purchase_id LEFT JOIN mixed_purchases mp ON mp.id=p.mixed_purchase_id WHERE o.id=sale.order_id;
  IF NOT EXISTS(SELECT 1 FROM goods_refund_operations r WHERE r.id=NEW.goods_refund_id AND COALESCE(r.mixed_payment_id,r.payment_id)=paid) THEN RAISE EXCEPTION 'Case refund crosses original capture'; END IF;
 ELSE
  IF NEW.booking_refund_id IS NULL THEN RAISE EXCEPTION 'Booking case requires its Booking refund'; END IF;
  SELECT * INTO STRICT bk FROM bookings WHERE id=(c.target->>'bookingId')::uuid;
  SELECT CASE WHEN bk.mixed_purchase_id IS NOT NULL THEN p.payment_id ELSE bk.payment_id END INTO paid FROM mixed_purchases p WHERE p.id=bk.mixed_purchase_id;
  paid:=COALESCE(paid,bk.payment_id);
  IF NOT EXISTS(SELECT 1 FROM booking_refunds r WHERE r.id=NEW.booking_refund_id AND COALESCE(r.mixed_payment_id,r.payment_id)=paid) THEN RAISE EXCEPTION 'Case refund crosses original Booking capture'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER case_refund_link_validate BEFORE INSERT ON case_refunds FOR EACH ROW EXECUTE FUNCTION validate_case_refund_link();

CREATE OR REPLACE FUNCTION verify_mixed_refund_funding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE f mixed_refund_funding;a mixed_commerce_allocations;root mixed_purchases;cash BIGINT;subsidy BIGINT;commission BIGINT;vendor BIGINT;actual_state TEXT;money INT;payment UUID;extra mixed_additional_captures; unit jsonb; remaining_unit jsonb; point integer; k text; case_id uuid;
BEGIN
 SELECT * INTO STRICT f FROM mixed_refund_funding WHERE id=NEW.id;SELECT * INTO STRICT a FROM mixed_commerce_allocations WHERE id=f.allocation_id;SELECT * INTO STRICT root FROM mixed_purchases WHERE id=a.purchase_id;
 IF f.quantity<0 OR f.offset<0 OR f.denominator<=0 OR f.numerator<0 OR f.numerator>f.denominator OR (f.goods_refund_id IS NULL)=(f.booking_refund_id IS NULL) THEN RAISE EXCEPTION 'Invalid original refund identity or fraction';END IF;
 IF a.kind='goods' AND (f.quantity<=0 OR f.additional_capture_id IS NOT NULL OR (f.unit_funding IS NULL AND f.numerator<>f.denominator)) THEN RAISE EXCEPTION 'Goods refund range or funding metadata is invalid'; END IF;
 IF a.kind='goods' AND f.numerator<>f.denominator AND NOT EXISTS(SELECT 1 FROM case_refunds cr JOIN case_operations o ON o.id=cr.operation_id JOIN support_cases c ON c.id=o.case_id WHERE cr.goods_refund_id=f.goods_refund_id AND o.kind='approval' AND c.target->>'lineId'=a.goods_order_line_id::text) THEN RAISE EXCEPTION 'Partial goods funding requires a scoped case approval'; END IF;
 IF a.kind='delivery' THEN cash:=(a.snapshot->>'customer')::bigint;subsidy:=0;commission:=0;vendor:=cash;IF f.quantity<>1 OR f.offset<>0 OR f.numerator<>f.denominator THEN RAISE EXCEPTION 'Delivery refunds use the complete original fee';END IF;
 ELSIF a.kind='goods' AND f.unit_funding IS NOT NULL THEN
  unit:=f.unit_funding;
  IF jsonb_typeof(unit)<>'object' OR (unit->>'customer')::bigint+(unit->>'subsidy')::bigint<>(unit->>'commission')::bigint+(unit->>'vendor')::bigint THEN RAISE EXCEPTION 'Unit funding must conserve original sources'; END IF;
  FOR point IN SELECT DISTINCT p FROM (
   SELECT f.offset AS p UNION SELECT "offset" FROM mixed_refund_funding WHERE allocation_id=a.id AND id<f.id
   UNION SELECT "offset"+quantity FROM mixed_refund_funding WHERE allocation_id=a.id AND id<f.id
   UNION SELECT (sum((s.value->>'quantity')::integer) OVER(ORDER BY s.ordinality))::integer FROM jsonb_array_elements(a.snapshot->'unitSegments') WITH ORDINALITY s
  ) cuts WHERE p>=f.offset AND p<f.offset+f.quantity LOOP
   remaining_unit:=mixed_goods_remaining_unit(a.id,point,f.id);
   FOREACH k IN ARRAY ARRAY['customer','subsidy','commission','vendor'] LOOP
    IF (unit->>k)::bigint<0 OR (unit->>k)::bigint>(remaining_unit->>k)::bigint THEN RAISE EXCEPTION 'Refund exceeds remaining original unit source'; END IF;
    IF f.numerator=f.denominator AND unit IS DISTINCT FROM remaining_unit THEN RAISE EXCEPTION 'Full unit refund requires exact residual funding'; END IF;
   END LOOP;
  END LOOP;
  cash:=(unit->>'customer')::bigint*f.quantity;subsidy:=(unit->>'subsidy')::bigint*f.quantity;commission:=(unit->>'commission')::bigint*f.quantity;vendor:=(unit->>'vendor')::bigint*f.quantity;
 ELSE
  IF f.additional_capture_id IS NOT NULL THEN SELECT * INTO STRICT extra FROM mixed_additional_captures WHERE id=f.additional_capture_id;IF extra.allocation_id<>a.id THEN RAISE EXCEPTION 'Extra refund must remain on original component';END IF;cash:=extra.customer_minor_units;subsidy:=0;commission:=extra.commission_minor_units;vendor:=extra.vendor_minor_units;
  ELSE
  IF f.offset+f.quantity>(a.snapshot->>'quantity')::int THEN RAISE EXCEPTION 'Refund quantity exceeds original';END IF;
  cash:=mixed_original_amount(a.snapshot,'customerUnitMinorUnits',f.offset,f.quantity);
  subsidy:=mixed_original_amount(a.snapshot,'platformSubsidyUnitMinorUnits',f.offset,f.quantity);
  commission:=mixed_original_amount(a.snapshot,'commissionUnitMinorUnits',f.offset,f.quantity);vendor:=cash+subsidy-commission;END IF;
 IF a.kind='booking' THEN SELECT cash-COALESCE(sum(customer_minor_units),0),subsidy-COALESCE(sum(subsidy_minor_units),0),commission-COALESCE(sum(commission_minor_units),0),vendor-COALESCE(sum(vendor_minor_units),0) INTO cash,subsidy,commission,vendor FROM mixed_refund_funding WHERE allocation_id=a.id AND additional_capture_id IS NOT DISTINCT FROM f.additional_capture_id AND id<f.id;END IF;
 cash:=cash*f.numerator/f.denominator;subsidy:=subsidy*f.numerator/f.denominator;commission:=least(commission*f.numerator/f.denominator,cash+subsidy);vendor:=cash+subsidy-commission;
 END IF;
 IF f.customer_minor_units<>cash OR f.subsidy_minor_units<>subsidy OR f.commission_minor_units<>commission OR f.vendor_minor_units<>vendor THEN RAISE EXCEPTION 'Refund must use exact conserved original funding';END IF;
 IF f.goods_refund_id IS NOT NULL THEN SELECT state,amount_cents,mixed_payment_id INTO actual_state,money,payment FROM goods_refund_operations WHERE id=f.goods_refund_id;
  IF a.kind='goods' AND NOT EXISTS(SELECT 1 FROM goods_order_cancellations c JOIN goods_cancellation_lines l ON l.cancellation_id=c.id WHERE c.refund_id=f.goods_refund_id AND l.order_line_id=a.goods_order_line_id AND l.quantity=(SELECT sum(quantity) FROM mixed_refund_funding WHERE goods_refund_id=f.goods_refund_id AND allocation_id=a.id) AND l.refund_cents=(SELECT sum(customer_minor_units) FROM mixed_refund_funding WHERE goods_refund_id=f.goods_refund_id AND allocation_id=a.id)) AND NOT EXISTS(SELECT 1 FROM case_refunds cr JOIN case_operations o ON o.id=cr.operation_id JOIN support_cases c ON c.id=o.case_id JOIN case_reservations rs ON rs.case_id=c.id WHERE cr.goods_refund_id=f.goods_refund_id AND o.kind='approval' AND c.target->>'lineId'=a.goods_order_line_id::text AND EXISTS(SELECT 1 FROM jsonb_array_elements(rs.funding) j WHERE (j->>'offset')::integer<=f.offset AND f.offset+f.quantity<=(j->>'offset')::integer+(j->>'quantity')::integer)) THEN RAISE EXCEPTION 'Goods refund must match affected purchased quantities';END IF;
  IF a.kind='delivery' AND NOT EXISTS(SELECT 1 FROM goods_order_cancellations c JOIN goods_vendor_orders o ON o.id=c.order_id WHERE c.refund_id=f.goods_refund_id AND c.delivery_refund_cents=f.customer_minor_units AND o.vendor_id=a.vendor_id AND o.location_id=a.location_id AND c.delivery_refund_cents>0) AND NOT EXISTS(SELECT 1 FROM case_refunds cr JOIN case_operations op ON op.id=cr.operation_id JOIN support_cases c ON c.id=op.case_id JOIN goods_order_lines l ON l.id=(c.target->>'lineId')::uuid JOIN goods_vendor_orders o ON o.id=l.order_id WHERE cr.goods_refund_id=f.goods_refund_id AND op.kind='approval' AND o.vendor_id=a.vendor_id AND o.location_id=a.location_id AND (c.target->>'quantity')::integer=(l.snapshot->>'quantity')::integer AND (SELECT count(*) FROM goods_order_lines WHERE order_id=o.id)=1 AND op.payload#>>'{proposal,command,basis}' IN ('fault','wrong_item','material_misdescription')) THEN RAISE EXCEPTION 'Delivery refund requires affected complete original goods group';END IF;
 ELSE SELECT state,amount_cents,mixed_payment_id INTO actual_state,money,payment FROM booking_refunds WHERE id=f.booking_refund_id;IF a.booking_id IS NULL OR (NOT EXISTS(SELECT 1 FROM booking_cancellations WHERE booking_id=a.booking_id AND refund_cents=(SELECT sum(customer_minor_units) FROM mixed_refund_funding WHERE booking_refund_id=f.booking_refund_id)) AND NOT EXISTS(SELECT 1 FROM booking_refunds r JOIN booking_amendments m ON r.semantic_key='amendment:'||m.id::text WHERE r.id=f.booking_refund_id AND m.booking_id=a.booking_id AND m.delta_cents<0)) AND NOT EXISTS(SELECT 1 FROM case_refunds cr JOIN case_operations op ON op.id=cr.operation_id JOIN support_cases c ON c.id=op.case_id WHERE cr.booking_refund_id=f.booking_refund_id AND op.kind='approval' AND c.target->>'bookingId'=a.booking_id::text) THEN RAISE EXCEPTION 'Booking refund must match independent cancellation';END IF;END IF;
 IF EXISTS(SELECT 1 FROM mixed_refund_funding r WHERE r.allocation_id=a.id AND r.additional_capture_id IS NOT DISTINCT FROM f.additional_capture_id GROUP BY r.allocation_id HAVING sum(r.customer_minor_units)>CASE WHEN f.additional_capture_id IS NOT NULL THEN extra.customer_minor_units WHEN a.kind='delivery' THEN (a.snapshot->>'customer')::bigint ELSE (a.snapshot->>'customerMinorUnits')::bigint END OR sum(r.subsidy_minor_units)>CASE WHEN f.additional_capture_id IS NOT NULL OR a.kind='delivery' THEN 0 ELSE (a.snapshot->>'platformSubsidyMinorUnits')::bigint END) THEN RAISE EXCEPTION 'Refund exceeds its original capture source';END IF;
 IF payment IS DISTINCT FROM root.payment_id THEN RAISE EXCEPTION 'Refund cannot cross Purchase payment';END IF;
 IF (f.ledger_id IS NOT NULL OR f.provider_reference IS NOT NULL OR actual_state IN ('completed','succeeded')) AND cash+subsidy>0 AND (f.provider_reference IS NULL OR f.ledger_id IS NULL OR NOT mixed_ledger_vector(f.ledger_id,a.vendor_workspace_id,f.id,'mixed-component-refund:'||f.id::text,a.id,a.vendor_id,a.location_id,-cash,-subsidy,commission,vendor)) THEN RAISE EXCEPTION 'Completed refund requires scoped compensating postings';END IF;RETURN NULL;
END; $$;

CREATE FUNCTION preserve_case_unit_metadata() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.unit_funding IS DISTINCT FROM OLD.unit_funding THEN RAISE EXCEPTION 'Original unit refund metadata is immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER mixed_refund_unit_immutable BEFORE UPDATE ON mixed_refund_funding FOR EACH ROW EXECUTE FUNCTION preserve_case_unit_metadata();

CREATE OR REPLACE FUNCTION support_event_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c support_cases;o case_operations;
BEGIN
 SELECT * INTO STRICT c FROM support_cases WHERE id=NEW.case_id;
 IF NEW.version<>c.version OR NEW.occurred_at<c.created_at THEN RAISE EXCEPTION 'Case event must match current version and time'; END IF;
 IF NEW.action='intake' THEN
  IF NEW.version<>1 OR c.state<>'open' OR NEW.actor_role NOT IN ('customer','vendor') OR NEW.payload->>'kind' IS DISTINCT FROM c.kind OR NEW.payload->'target' IS DISTINCT FROM c.target OR COALESCE(length(trim(NEW.payload->>'reason')),0)<10 OR COALESCE(jsonb_array_length(NEW.payload->'evidence'),0)<1 THEN RAISE EXCEPTION 'Case intake requires participant evidence'; END IF;
 ELSIF NEW.action='message' THEN
  IF c.state='closed' OR COALESCE(length(trim(NEW.payload->>'statement')),0)<10 THEN RAISE EXCEPTION 'Case message requires an open case and statement'; END IF;
 ELSIF NEW.action='triage' THEN
  IF NEW.actor_role<>'support' OR NEW.payload->>'state' IS DISTINCT FROM c.state OR COALESCE(length(trim(NEW.payload->>'reason')),0)<10 OR (c.kind<>'support' AND c.state='closed') OR EXISTS(SELECT 1 FROM case_operations WHERE case_id=c.id AND kind='approval') THEN RAISE EXCEPTION 'Support cannot change financial outcomes'; END IF;
 ELSE
  SELECT * INTO STRICT o FROM case_operations WHERE id=(NEW.payload->>'operationId')::uuid AND case_id=c.id AND kind=NEW.action;
  IF NEW.actor_role<>'finance' OR NEW.actor_id<>o.actor_id THEN RAISE EXCEPTION 'Financial event requires exact operation provenance'; END IF;
  IF NEW.action='proposal' AND c.state<>'decision_pending' OR NEW.action='denial' AND c.state<>'in_review' OR NEW.action='refund_completed' AND c.state<>'closed' OR NEW.action='approval' AND c.state NOT IN ('closed','refund_pending') THEN RAISE EXCEPTION 'Case state must match financial operation'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE OR REPLACE FUNCTION support_case_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' OR OLD.state='closed' THEN RAISE EXCEPTION 'Closed case history is immutable'; END IF;
 IF (to_jsonb(NEW)-'state'-'version') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'version') OR NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Case identity and original policy are immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE OR REPLACE FUNCTION validate_case_operation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c support_cases;p case_operations;
BEGIN
 SELECT * INTO STRICT c FROM support_cases WHERE id=NEW.case_id;
 IF c.kind='support' THEN RAISE EXCEPTION 'Assistance cannot issue financial decisions'; END IF;
 IF NEW.kind<>'refund_completed' THEN
  IF NEW.actor_id=c.customer_id OR EXISTS(SELECT 1 FROM vendor_memberships WHERE user_id=NEW.actor_id AND revoked_at IS NULL) OR NOT EXISTS(SELECT 1 FROM platform_finance_grants g JOIN workspaces w ON w.id=g.workspace_id WHERE g.user_id=NEW.actor_id AND g.workspace_id=(NEW.payload->>'grantWorkspaceId')::uuid AND w.kind='real' AND g.revoked_at IS NULL AND g.expires_at>NEW.created_at AND c.vendor_workspace_id=ANY(g.settlement_workspace_ids)) THEN RAISE EXCEPTION 'Current scoped Finance authority is required'; END IF;
 END IF;
 IF NEW.kind IN ('approval','denial') THEN
  SELECT * INTO STRICT p FROM case_operations WHERE id=NEW.source_id AND case_id=c.id AND kind='proposal';
  IF NEW.actor_id=p.actor_id OR (p.payload->>'expiresAt')::timestamptz<=NEW.created_at OR (p.payload->>'caseVersion')::integer<>c.version THEN RAISE EXCEPTION 'A current distinct checker and unchanged case are required'; END IF;
  IF NOT EXISTS(SELECT 1 FROM platform_finance_grants g WHERE g.user_id=p.actor_id AND g.workspace_id=(p.payload->>'grantWorkspaceId')::uuid AND g.revoked_at IS NULL AND g.expires_at>NEW.created_at AND c.vendor_workspace_id=ANY(g.settlement_workspace_ids)) OR EXISTS(SELECT 1 FROM vendor_memberships WHERE user_id=p.actor_id AND revoked_at IS NULL) THEN RAISE EXCEPTION 'Proposal authority is no longer valid'; END IF;
 ELSIF NEW.kind='refund_completed' THEN
  IF NOT EXISTS(SELECT 1 FROM case_refunds cr JOIN case_operations a ON a.id=cr.operation_id LEFT JOIN goods_refund_operations g ON g.id=cr.goods_refund_id LEFT JOIN booking_refunds b ON b.id=cr.booking_refund_id WHERE a.id=NEW.source_id AND a.case_id=c.id AND a.kind='approval' AND a.actor_id=NEW.actor_id AND COALESCE(g.state,b.state)='succeeded') THEN RAISE EXCEPTION 'Case closure requires a verified original refund'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE UNIQUE INDEX case_one_approved_outcome ON case_operations(case_id) WHERE kind='approval';

CREATE FUNCTION legacy_goods_unit_remaining(lid uuid,pos integer,before_id uuid DEFAULT NULL) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE l goods_order_lines; old_units integer; remaining bigint; f legacy_goods_unit_refunds;
BEGIN
 SELECT * INTO STRICT l FROM goods_order_lines WHERE id=lid;
 IF pos<0 OR pos>=(l.snapshot->>'quantity')::integer THEN RAISE EXCEPTION 'Legacy unit exceeds original quantity'; END IF;
 SELECT COALESCE(sum(cl.quantity),0) INTO old_units FROM goods_cancellation_lines cl JOIN goods_order_cancellations c ON c.id=cl.cancellation_id
 WHERE cl.order_line_id=lid AND NOT EXISTS(SELECT 1 FROM legacy_goods_unit_refunds u WHERE u.refund_id=c.refund_id AND u.line_id=lid AND u.kind='goods');
 remaining:=CASE WHEN pos<old_units THEN 0 ELSE (l.snapshot->>'unitPriceCents')::bigint END;
 FOR f IN SELECT * FROM legacy_goods_unit_refunds WHERE line_id=lid AND kind='goods' AND unit_index<=pos AND pos<unit_index+quantity AND (before_id IS NULL OR id<before_id) LOOP
  remaining:=remaining-f.amount_cents/f.quantity;
 END LOOP;
 IF remaining<0 THEN RAISE EXCEPTION 'Legacy refunds exceed original unit value'; END IF;
 RETURN remaining;
END; $$;
CREATE FUNCTION validate_legacy_goods_unit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l goods_order_lines;o goods_vendor_orders;p goods_purchases;r goods_refund_operations; point integer;fee bigint;
BEGIN
 SELECT * INTO STRICT l FROM goods_order_lines WHERE id=NEW.line_id;
 SELECT * INTO STRICT o FROM goods_vendor_orders WHERE id=l.order_id;
 SELECT * INTO STRICT p FROM goods_purchases WHERE id=o.purchase_id;
 SELECT * INTO STRICT r FROM goods_refund_operations WHERE id=NEW.refund_id;
 IF p.mixed_purchase_id IS NOT NULL OR r.payment_id IS DISTINCT FROM p.payment_id OR NEW.unit_index+NEW.quantity>(l.snapshot->>'quantity')::integer THEN RAISE EXCEPTION 'Legacy refund source mismatch'; END IF;
 IF NEW.kind='goods' THEN
  FOR point IN SELECT DISTINCT x FROM (SELECT NEW.unit_index x UNION SELECT unit_index FROM legacy_goods_unit_refunds WHERE line_id=l.id AND kind='goods' AND id<NEW.id UNION SELECT unit_index+quantity FROM legacy_goods_unit_refunds WHERE line_id=l.id AND kind='goods' AND id<NEW.id) q WHERE x>=NEW.unit_index AND x<NEW.unit_index+NEW.quantity LOOP
   IF NEW.amount_cents/NEW.quantity>legacy_goods_unit_remaining(l.id,point,NEW.id) THEN RAISE EXCEPTION 'Legacy refund exceeds remaining original unit cash'; END IF;
  END LOOP;
 ELSE
  SELECT (o.snapshot->>'deliveryFeeCents')::bigint-COALESCE((SELECT sum(delivery_refund_cents) FROM goods_order_cancellations WHERE order_id=o.id),0)-COALESCE((SELECT sum(u.amount_cents) FROM legacy_goods_unit_refunds u JOIN goods_order_lines x ON x.id=u.line_id WHERE x.order_id=o.id AND u.kind='delivery' AND u.id<NEW.id),0) INTO fee;
  IF NEW.quantity<>1 OR NEW.unit_index<>0 OR NEW.amount_cents<>fee THEN RAISE EXCEPTION 'Delivery refund requires exact remaining original fee'; END IF;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM goods_order_cancellations c JOIN goods_cancellation_lines cl ON cl.cancellation_id=c.id WHERE c.refund_id=r.id AND cl.order_line_id=l.id) AND NOT EXISTS(SELECT 1 FROM case_refunds cr JOIN case_operations op ON op.id=cr.operation_id JOIN support_cases c ON c.id=op.case_id WHERE cr.goods_refund_id=r.id AND op.kind='approval' AND c.target->>'lineId'=l.id::text) THEN RAISE EXCEPTION 'Legacy unit refund requires an owned source operation'; END IF;
 IF r.amount_cents<>(SELECT sum(amount_cents) FROM legacy_goods_unit_refunds WHERE refund_id=r.id)+COALESCE((SELECT delivery_refund_cents FROM goods_order_cancellations WHERE refund_id=r.id),0) THEN RAISE EXCEPTION 'Legacy refund must equal exact staged units and delivery'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER legacy_goods_unit_checked AFTER INSERT ON legacy_goods_unit_refunds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_legacy_goods_unit();

ALTER TABLE goods_refund_operations DROP CONSTRAINT goods_refund_amount_check;
ALTER TABLE goods_refund_operations ADD CONSTRAINT goods_refund_amount_check CHECK(amount_cents>=0);

CREATE OR REPLACE FUNCTION check_goods_cancellation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target UUID; valid BOOLEAN;
BEGIN
 IF TG_TABLE_NAME='goods_order_cancellations' THEN target:=NEW.id; ELSIF TG_TABLE_NAME='goods_cancellation_lines' THEN target:=NEW.cancellation_id; ELSE SELECT cancellation_id INTO target FROM goods_cancellation_lines WHERE id=NEW.cancellation_line_id;END IF; IF EXISTS(SELECT 1 FROM goods_order_cancellations c JOIN goods_refund_operations r ON r.id=c.refund_id WHERE c.id=target AND r.mixed_payment_id IS NOT NULL) THEN RETURN NEW;END IF;
 IF TG_TABLE_NAME = 'goods_order_cancellations' THEN target := NEW.id;
 ELSIF TG_TABLE_NAME = 'goods_cancellation_lines' THEN target := NEW.cancellation_id;
 ELSE
   IF NEW.cancellation_line_id IS NULL THEN RETURN NEW; END IF;
   EXECUTE format('SELECT cancellation_id FROM %I.goods_cancellation_lines WHERE id = $1', TG_TABLE_SCHEMA) INTO target USING NEW.cancellation_line_id;
 END IF;

 EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I.goods_order_cancellations c
   JOIN %I.goods_vendor_orders o ON o.id = c.order_id JOIN %I.goods_purchases p ON p.id = o.purchase_id
   JOIN %I.goods_refund_operations r ON r.id = c.refund_id
   WHERE c.id = $1 AND r.payment_id = p.payment_id AND r.semantic_key = ''cancellation:'' || c.id::text
     AND r.amount_cents::bigint = c.item_refund_cents::bigint + c.delivery_refund_cents
     AND c.item_refund_cents::bigint = (SELECT sum(cl.refund_cents::bigint) FROM %I.goods_cancellation_lines cl WHERE cl.cancellation_id = c.id)
     AND EXISTS (SELECT 1 FROM %I.goods_cancellation_lines cl WHERE cl.cancellation_id = c.id)
     AND NOT EXISTS (SELECT 1 FROM %I.goods_cancellation_lines cl JOIN %I.goods_order_lines ol ON ol.id = cl.order_line_id
       JOIN %I.goods_hold_lines hl ON hl.id = ol.hold_line_id
       WHERE cl.cancellation_id = c.id AND (ol.order_id <> o.id
         OR cl.refund_cents::bigint <> CASE WHEN EXISTS(SELECT 1 FROM legacy_goods_unit_refunds u WHERE u.refund_id=r.id AND u.line_id=ol.id AND u.kind=''goods'') THEN (SELECT sum(u.amount_cents) FROM legacy_goods_unit_refunds u WHERE u.refund_id=r.id AND u.line_id=ol.id AND u.kind=''goods'') ELSE cl.quantity::bigint * (ol.snapshot->>''unitPriceCents'')::bigint END
         OR (EXISTS(SELECT 1 FROM legacy_goods_unit_refunds u WHERE u.refund_id=r.id AND u.line_id=ol.id AND u.kind=''goods'') AND cl.quantity<>(SELECT sum(u.quantity) FROM legacy_goods_unit_refunds u WHERE u.refund_id=r.id AND u.line_id=ol.id AND u.kind=''goods''))
         OR EXISTS (SELECT 1 FROM %I.inventory_movements m WHERE m.cancellation_line_id = cl.id
           AND (m.order_line_id <> ol.id OR m.listing_id <> hl.listing_id OR m.location_id <> hl.location_id
             OR m.sku IS DISTINCT FROM hl.sku OR m.actor_id <> c.actor_id OR m.note <> c.note
             OR m.reserved_delta <> 0 OR (m.reason = ''returned'' AND m.on_hand_delta <> cl.quantity)
             OR (m.reason IN (''damaged'',''quarantined'',''lost'') AND (m.on_hand_delta <> -cl.quantity OR m.reason <> CASE cl.stock_disposition WHEN ''quarantine'' THEN ''quarantined'' ELSE cl.stock_disposition END))))
         OR (SELECT sum(all_cl.quantity::bigint) FROM %I.goods_cancellation_lines all_cl WHERE all_cl.order_line_id = ol.id) > (ol.snapshot->>''quantity'')::integer
         OR (SELECT count(*) FROM %I.inventory_movements m WHERE m.cancellation_line_id = cl.id AND m.order_line_id = ol.id
           AND m.listing_id = hl.listing_id AND m.location_id = hl.location_id AND m.sku IS NOT DISTINCT FROM hl.sku
           AND m.reason = ''returned'' AND m.on_hand_delta = cl.quantity AND m.reserved_delta = 0) <> 1
         OR (SELECT count(*) FROM %I.inventory_movements m WHERE m.cancellation_line_id = cl.id AND m.order_line_id = ol.id
           AND m.listing_id = hl.listing_id AND m.location_id = hl.location_id AND m.sku IS NOT DISTINCT FROM hl.sku
           AND m.reason = CASE cl.stock_disposition WHEN ''quarantine'' THEN ''quarantined'' WHEN ''lost'' THEN ''lost'' ELSE ''damaged'' END AND m.on_hand_delta = -cl.quantity AND m.reserved_delta = 0) <> CASE WHEN cl.stock_disposition IN (''damaged'',''quarantine'',''lost'') THEN 1 ELSE 0 END))
     AND (SELECT COALESCE(sum(all_c.delivery_refund_cents::bigint),0) FROM %I.goods_order_cancellations all_c WHERE all_c.order_id = o.id) + COALESCE((SELECT sum(u.amount_cents) FROM legacy_goods_unit_refunds u JOIN goods_order_lines l ON l.id=u.line_id WHERE l.order_id=o.id AND u.kind=''delivery''),0) <= (o.snapshot->>''deliveryFeeCents'')::integer
     AND (c.delivery_refund_cents = 0 OR NOT EXISTS (SELECT 1 FROM %I.goods_order_lines ol WHERE ol.order_id = o.id
       AND (SELECT COALESCE(sum(cl.quantity),0) FROM %I.goods_cancellation_lines cl WHERE cl.order_line_id = ol.id) < (ol.snapshot->>''quantity'')::integer)))',
 TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,
 TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,
 TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA,TG_TABLE_SCHEMA) INTO valid USING target;
 IF valid IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'Cancellation requires matching quantities, stock and scoped refund allocation' USING ERRCODE = '23514'; END IF;
 RETURN NEW;
END;
$$;

CREATE FUNCTION goods_return_unit_ranges(rid uuid) RETURNS jsonb LANGUAGE plpgsql AS $$
DECLARE r goods_return_cases; held jsonb; used integer;
BEGIN
 SELECT * INTO STRICT r FROM goods_return_cases WHERE id=rid;
 IF r.unit_ranges IS NOT NULL THEN RETURN r.unit_ranges; END IF;
 SELECT jsonb_agg(jsonb_build_object('offset',(j->>'offset')::integer,'quantity',(j->>'quantity')::integer)) INTO held FROM case_reservations cr JOIN support_cases c ON c.id=cr.case_id CROSS JOIN LATERAL jsonb_array_elements(cr.funding) j WHERE c.return_id=rid AND c.state NOT IN ('closed','refund_pending');
 IF held IS NOT NULL THEN RETURN held; END IF;
 SELECT COALESCE(sum(cl.quantity),0) INTO used FROM goods_cancellation_lines cl WHERE cl.order_line_id=r.order_line_id;
 used:=used+COALESCE((SELECT sum(x.quantity) FROM goods_return_cases x WHERE x.order_line_id=r.order_line_id AND x.state NOT IN ('declined','resolved_no_refund','refund_pending') AND (x.created_at,x.id)<(r.created_at,r.id)),0);
 RETURN jsonb_build_array(jsonb_build_object('offset',used,'quantity',r.quantity));
END; $$;

CREATE FUNCTION validate_case_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c support_cases;a mixed_commerce_allocations;part jsonb;expected jsonb;total_qty bigint:=0; capture mixed_additional_captures; cash bigint; subsidy bigint; commission bigint; vendor bigint; k text;
BEGIN
 SELECT * INTO STRICT c FROM support_cases WHERE id=NEW.case_id;
 IF c.kind='support' OR NEW.quantity<=0 OR jsonb_array_length(NEW.funding)=0 THEN RAISE EXCEPTION 'Financial reservation requires an owned component'; END IF;
 IF c.target->>'type'='goods_line' THEN
  SELECT * INTO a FROM mixed_commerce_allocations WHERE goods_order_line_id=(c.target->>'lineId')::uuid;
  IF NEW.allocation_id IS DISTINCT FROM a.id OR NEW.quantity<>(c.target->>'quantity')::integer THEN RAISE EXCEPTION 'Case reservation crosses its purchased component'; END IF;
  FOR part IN SELECT value FROM jsonb_array_elements(NEW.funding) LOOP
   total_qty:=total_qty+(part->>'quantity')::integer;
   IF a.id IS NOT NULL THEN
    expected:=mixed_goods_range_remaining(a.id,(part->>'offset')::integer,(part->>'quantity')::integer);
    IF (part->>'customer')::bigint<>(expected->>'customer')::bigint OR (part->>'subsidy')::bigint<>(expected->>'subsidy')::bigint OR (part->>'commission')::bigint<>(expected->>'commission')::bigint OR (part->>'vendor')::bigint<>(expected->>'vendor')::bigint THEN RAISE EXCEPTION 'Case hold must use exact remaining original funding'; END IF;
   ELSE
    IF (part->>'customer')::bigint<>(part->>'quantity')::bigint*legacy_goods_unit_remaining((c.target->>'lineId')::uuid,(part->>'offset')::integer) OR (part->>'vendor')::bigint<>(part->>'customer')::bigint OR (part->>'subsidy')::bigint<>0 OR (part->>'commission')::bigint<>0 THEN RAISE EXCEPTION 'Legacy case hold must use residual captured cash'; END IF;
   END IF;
  END LOOP;
  IF total_qty<>NEW.quantity OR EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.funding) WITH ORDINALITY x(value,n) CROSS JOIN jsonb_array_elements(NEW.funding) WITH ORDINALITY y(value,n) WHERE x.n<y.n AND int8range((x.value->>'offset')::bigint,(x.value->>'offset')::bigint+(x.value->>'quantity')::bigint,'[)')&&int8range((y.value->>'offset')::bigint,(y.value->>'offset')::bigint+(y.value->>'quantity')::bigint,'[)')) THEN RAISE EXCEPTION 'Case reservation requires exact disjoint unit ranges'; END IF;
 ELSE
  SELECT * INTO a FROM mixed_commerce_allocations WHERE booking_id=(c.target->>'bookingId')::uuid;
  IF NEW.quantity<>1 OR NEW.allocation_id IS DISTINCT FROM a.id THEN RAISE EXCEPTION 'Case hold must remain on its independent Booking'; END IF;
  IF a.id IS NOT NULL THEN
   FOR part IN SELECT value FROM jsonb_array_elements(NEW.funding) LOOP
    IF (part->>'allocationId')::uuid IS DISTINCT FROM a.id OR (part->>'offset')::integer<>0 OR (part->>'quantity')::integer<>1 OR (part->>'numerator')::integer<>(part->>'denominator')::integer THEN RAISE EXCEPTION 'Booking reservation requires complete remaining original sources'; END IF;
    IF part->>'additionalCaptureId' IS NOT NULL THEN
     SELECT * INTO STRICT capture FROM mixed_additional_captures WHERE id=(part->>'additionalCaptureId')::uuid AND allocation_id=a.id;
     cash:=capture.customer_minor_units;subsidy:=0;commission:=capture.commission_minor_units;vendor:=capture.vendor_minor_units;
    ELSE
     cash:=(a.snapshot->>'customerMinorUnits')::bigint;subsidy:=(a.snapshot->>'platformSubsidyMinorUnits')::bigint;commission:=(a.snapshot->>'commissionMinorUnits')::bigint;vendor:=cash+subsidy-commission;
    END IF;
    SELECT cash-COALESCE(sum(customer_minor_units),0),subsidy-COALESCE(sum(subsidy_minor_units),0),commission-COALESCE(sum(commission_minor_units),0),vendor-COALESCE(sum(vendor_minor_units),0) INTO cash,subsidy,commission,vendor FROM mixed_refund_funding WHERE allocation_id=a.id AND additional_capture_id IS NOT DISTINCT FROM (part->>'additionalCaptureId')::uuid;
    expected:=jsonb_build_object('customer',cash,'subsidy',subsidy,'commission',commission,'vendor',vendor);
    FOREACH k IN ARRAY ARRAY['customer','subsidy','commission','vendor'] LOOP
     IF (part->>k)::bigint IS DISTINCT FROM (expected->>k)::bigint OR (part->>k)::bigint<0 THEN RAISE EXCEPTION 'Booking case hold must use exact residual funding'; END IF;
    END LOOP;
   END LOOP;
   IF EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.funding) p GROUP BY p->>'additionalCaptureId' HAVING count(*)>1) THEN RAISE EXCEPTION 'Booking case cannot duplicate capture sources'; END IF;
  END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER case_reservation_validate BEFORE INSERT ON case_reservations FOR EACH ROW EXECUTE FUNCTION validate_case_reservation();

-- Deferred proof binds newly staged money to the immutable checked proposal.
-- Existing native refunds may be linked for recovery without staging money again.
CREATE FUNCTION verify_case_approved_funding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE op case_operations; source jsonb; expected bigint; actual bigint; f mixed_refund_funding;
BEGIN
 SELECT * INTO STRICT op FROM case_operations WHERE id=NEW.operation_id AND kind='approval';
 source:=op.payload#>'{proposal,source}';
 IF source->>'existingRefund'=COALESCE(NEW.goods_refund_id,NEW.booking_refund_id)::text THEN RETURN NULL; END IF;
 SELECT COALESCE(sum((p->>'customer')::bigint),0) INTO expected FROM jsonb_array_elements(source->'funding') p;
 IF NEW.goods_refund_id IS NOT NULL THEN SELECT amount_cents INTO STRICT actual FROM goods_refund_operations WHERE id=NEW.goods_refund_id;
 ELSE SELECT amount_cents INTO STRICT actual FROM booking_refunds WHERE id=NEW.booking_refund_id; END IF;
 IF actual<>expected THEN RAISE EXCEPTION 'Case refund money must equal the checked original source'; END IF;
 IF source->>'mixedPaymentId' IS NOT NULL THEN
  FOR f IN SELECT * FROM mixed_refund_funding WHERE goods_refund_id=NEW.goods_refund_id OR booking_refund_id=NEW.booking_refund_id LOOP
   IF NOT EXISTS(SELECT 1 FROM jsonb_array_elements(source->'funding') p
    WHERE p->>'allocationId'=f.allocation_id::text
     AND (p->>'additionalCaptureId') IS NOT DISTINCT FROM f.additional_capture_id::text
     AND (p->>'offset')::integer=f.offset AND (p->>'quantity')::integer=f.quantity
     AND (p->>'numerator')::bigint*f.denominator=f.numerator::bigint*(p->>'denominator')::bigint
     AND (p->>'customer')::bigint=f.customer_minor_units AND (p->>'subsidy')::bigint=f.subsidy_minor_units
     AND (p->>'commission')::bigint=f.commission_minor_units AND (p->>'vendor')::bigint=f.vendor_minor_units
     AND (p->'unitFunding') IS NOT DISTINCT FROM f.unit_funding)
   THEN RAISE EXCEPTION 'Case funding must match the checked source vector'; END IF;
  END LOOP;
  IF (SELECT count(*) FROM mixed_refund_funding WHERE goods_refund_id=NEW.goods_refund_id OR booking_refund_id=NEW.booking_refund_id)<>jsonb_array_length(source->'funding') THEN RAISE EXCEPTION 'Case funding must contain every checked source once'; END IF;
 END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER case_approved_funding_validate AFTER INSERT ON case_refunds DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_case_approved_funding();
