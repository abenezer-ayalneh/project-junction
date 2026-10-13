CREATE TABLE support_grants (
 id uuid PRIMARY KEY DEFAULT uuidv7(), user_id uuid NOT NULL REFERENCES users(id), workspace_id uuid NOT NULL REFERENCES workspaces(id),
 vendor_workspace_ids uuid[] NOT NULL, expires_at timestamptz NOT NULL, revoked_at timestamptz,
 UNIQUE(user_id,workspace_id), CHECK(cardinality(vendor_workspace_ids)>0)
);
CREATE TABLE support_cases (
 id uuid PRIMARY KEY DEFAULT uuidv7(), kind text NOT NULL CHECK(kind IN ('support','return','dispute')), target jsonb NOT NULL,
 customer_id uuid NOT NULL REFERENCES users(id), customer_workspace_id uuid NOT NULL REFERENCES workspaces(id),
 vendor_id uuid NOT NULL REFERENCES vendors(id), vendor_workspace_id uuid NOT NULL REFERENCES workspaces(id),
 location_id uuid REFERENCES locations(id), return_id uuid REFERENCES goods_return_cases(id), policy_snapshot jsonb NOT NULL,
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','in_review','awaiting_customer','awaiting_vendor','closed')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL,
 CHECK(target->>'type' IN ('goods_line','booking'))
);
CREATE INDEX support_customer_scope ON support_cases(customer_workspace_id,customer_id);
CREATE INDEX support_vendor_scope ON support_cases(vendor_workspace_id,vendor_id);
CREATE TABLE support_case_events (
 id uuid PRIMARY KEY DEFAULT uuidv7(), case_id uuid NOT NULL REFERENCES support_cases(id), version integer NOT NULL CHECK(version>0),
 action text NOT NULL CHECK(action IN ('intake','message','triage')), actor_id uuid NOT NULL REFERENCES users(id),
 actor_role text NOT NULL CHECK(actor_role IN ('customer','vendor','support')), payload jsonb NOT NULL, occurred_at timestamptz NOT NULL,
 UNIQUE(case_id,version)
);
CREATE FUNCTION support_history_immutable() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Case history is immutable'; END; $$;
CREATE TRIGGER support_event_immutable BEFORE UPDATE OR DELETE ON support_case_events FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE FUNCTION support_case_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Case history is immutable'; END IF;
 IF (to_jsonb(NEW)-'state'-'version') IS DISTINCT FROM (to_jsonb(OLD)-'state'-'version') OR NEW.version<>OLD.version+1
 THEN RAISE EXCEPTION 'Case identity and original policy are immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER support_case_immutable BEFORE UPDATE OR DELETE ON support_cases FOR EACH ROW EXECUTE FUNCTION support_case_guard();
CREATE FUNCTION support_case_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c support_cases; count_events integer; last_version integer;
BEGIN
 IF TG_TABLE_NAME='support_cases' THEN SELECT * INTO c FROM support_cases WHERE id=NEW.id;
 ELSE SELECT * INTO c FROM support_cases WHERE id=NEW.case_id; END IF;
 SELECT count(*),max(version) INTO count_events,last_version FROM support_case_events WHERE case_id=c.id;
 IF count_events<>c.version OR last_version<>c.version THEN RAISE EXCEPTION 'Case history must be complete'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER support_case_complete AFTER INSERT OR UPDATE ON support_cases DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION support_case_history_complete();
CREATE CONSTRAINT TRIGGER support_event_complete AFTER INSERT ON support_case_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION support_case_history_complete();
CREATE FUNCTION support_case_target_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE customer uuid; customer_workspace uuid; seller uuid; seller_workspace uuid; location uuid; policy jsonb; quantity integer; r goods_return_cases;
BEGIN
 IF NEW.target->>'type'='goods_line' THEN
  SELECT p.customer_id,p.workspace_id,o.vendor_id,o.vendor_workspace_id,o.location_id,l.snapshot->'policy',(l.snapshot->>'quantity')::integer
  INTO STRICT customer,customer_workspace,seller,seller_workspace,location,policy,quantity
  FROM goods_order_lines l JOIN goods_vendor_orders o ON o.id=l.order_id JOIN goods_purchases p ON p.id=o.purchase_id WHERE l.id=(NEW.target->>'lineId')::uuid;
  IF NEW.target->>'quantity' IS NULL OR (NEW.target->>'quantity')::integer<=0 OR (NEW.target->>'quantity')::integer>quantity THEN RAISE EXCEPTION 'Invalid case quantity'; END IF;
 ELSIF NEW.target->>'type'='booking' THEN
  SELECT h.customer_id,h.workspace_id,h.vendor_id,v.workspace_id,(b.snapshot->>'locationId')::uuid,b.snapshot->'policy'
  INTO STRICT customer,customer_workspace,seller,seller_workspace,location,policy FROM bookings b JOIN booking_holds h ON h.id=b.hold_id JOIN vendors v ON v.id=h.vendor_id WHERE b.id=(NEW.target->>'bookingId')::uuid;
 ELSE RAISE EXCEPTION 'Case requires exact purchased component'; END IF;
 IF NEW.customer_id<>customer OR NEW.customer_workspace_id<>customer_workspace OR NEW.vendor_id<>seller OR NEW.vendor_workspace_id<>seller_workspace
 OR NEW.location_id IS DISTINCT FROM location OR NEW.policy_snapshot IS DISTINCT FROM policy THEN RAISE EXCEPTION 'Case scope and policy must match purchased component'; END IF;
 IF NEW.kind='return' AND NEW.return_id IS NULL THEN RAISE EXCEPTION 'Return intake requires existing ReturnCase'; END IF;
 IF NEW.return_id IS NOT NULL THEN
  SELECT * INTO STRICT r FROM goods_return_cases WHERE id=NEW.return_id;
  IF NEW.kind NOT IN ('return','dispute') OR NEW.target->>'type'<>'goods_line' OR r.order_line_id<>(NEW.target->>'lineId')::uuid OR r.quantity<>(NEW.target->>'quantity')::integer OR r.customer_id<>NEW.customer_id THEN RAISE EXCEPTION 'ReturnCase scope mismatch'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER support_case_validate_target BEFORE INSERT ON support_cases FOR EACH ROW EXECUTE FUNCTION support_case_target_valid();
CREATE TRIGGER support_case_no_truncate BEFORE TRUNCATE ON support_cases FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER support_event_no_truncate BEFORE TRUNCATE ON support_case_events FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE FUNCTION support_event_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c support_cases;
BEGIN
 SELECT * INTO STRICT c FROM support_cases WHERE id=NEW.case_id;
 IF NEW.version<>c.version OR NEW.occurred_at<c.created_at THEN RAISE EXCEPTION 'Case event must match current version and time'; END IF;
 IF NEW.action='intake' THEN
  IF NEW.version<>1 OR c.state<>'open' OR NEW.actor_role='support' OR NEW.payload->>'kind' IS DISTINCT FROM c.kind OR NEW.payload->'target' IS DISTINCT FROM c.target
   OR COALESCE(length(trim(NEW.payload->>'reason')),0)<10 OR COALESCE(jsonb_array_length(NEW.payload->'evidence'),0)<1 THEN RAISE EXCEPTION 'Case intake requires participant evidence'; END IF;
 ELSIF NEW.action='message' THEN
  IF c.state='closed' OR COALESCE(length(trim(NEW.payload->>'statement')),0)<10 THEN RAISE EXCEPTION 'Case message requires an open case and statement'; END IF;
 ELSIF NEW.action='triage' THEN
  IF NEW.actor_role<>'support' OR NEW.payload->>'state' IS DISTINCT FROM c.state OR COALESCE(length(trim(NEW.payload->>'reason')),0)<10 OR (c.kind<>'support' AND c.state='closed') THEN RAISE EXCEPTION 'Case triage cannot resolve return or dispute economics'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER support_event_validate BEFORE INSERT ON support_case_events FOR EACH ROW EXECUTE FUNCTION support_event_valid();
