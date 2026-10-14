CREATE TABLE trust_grants (
 id uuid PRIMARY KEY DEFAULT uuidv7(), user_id uuid NOT NULL REFERENCES users(id), workspace_id uuid NOT NULL REFERENCES workspaces(id),
 vendor_workspace_ids uuid[] NOT NULL CHECK(cardinality(vendor_workspace_ids)>0), expires_at timestamptz NOT NULL, revoked_at timestamptz,
 UNIQUE(user_id,workspace_id)
);
CREATE TABLE trust_records (
 vendor_id uuid PRIMARY KEY REFERENCES vendors(id), state text CHECK(state IN ('warning','restricted','suspended','reinstated')),
 risk text CHECK(risk IN ('standard','high')), version integer NOT NULL DEFAULT 0 CHECK(version>=0),
 appeal_state text NOT NULL DEFAULT 'none' CHECK(appeal_state IN ('none','open','closed')), appeal_deadline timestamptz, original_published_at timestamptz
);
CREATE TABLE trust_events (
 id uuid PRIMARY KEY DEFAULT uuidv7(), vendor_id uuid NOT NULL REFERENCES trust_records(vendor_id), version integer NOT NULL CHECK(version>0),
 action text NOT NULL CHECK(action IN ('enforcement','proposal','approval','rejection','appeal','post_review')), actor_id uuid NOT NULL REFERENCES users(id),
 policy_id text NOT NULL DEFAULT 'POL-TRUST-001' CHECK(policy_id='POL-TRUST-001'), actor_role text NOT NULL CHECK(actor_role IN ('trust','vendor')), payload jsonb NOT NULL, occurred_at timestamptz NOT NULL,
 UNIQUE(vendor_id,version)
);
CREATE UNIQUE INDEX trust_proposal_once ON trust_events((payload->>'proposalId')) WHERE action IN ('approval','rejection');
CREATE TRIGGER trust_event_immutable BEFORE UPDATE OR DELETE ON trust_events FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER trust_event_no_truncate BEFORE TRUNCATE ON trust_events FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER trust_record_no_truncate BEFORE TRUNCATE ON trust_records FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE FUNCTION trust_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Trust history cannot be deleted'; END IF;
 IF NEW.vendor_id<>OLD.vendor_id OR NEW.original_published_at IS DISTINCT FROM OLD.original_published_at OR NEW.version<>OLD.version+1
 THEN RAISE EXCEPTION 'Trust identity and publication history are immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER trust_record_guard BEFORE UPDATE OR DELETE ON trust_records FOR EACH ROW EXECUTE FUNCTION trust_record_guard();
CREATE FUNCTION trust_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r trust_records; n integer; last_version integer;
BEGIN
 IF TG_TABLE_NAME='trust_records' THEN SELECT * INTO r FROM trust_records WHERE vendor_id=NEW.vendor_id;
 ELSE SELECT * INTO r FROM trust_records WHERE vendor_id=NEW.vendor_id; END IF;
 SELECT count(*),max(version) INTO n,last_version FROM trust_events WHERE vendor_id=r.vendor_id;
 IF n<>r.version OR COALESCE(last_version,0)<>r.version THEN RAISE EXCEPTION 'Trust history must be complete'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER trust_record_complete AFTER INSERT OR UPDATE ON trust_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trust_history_complete();
CREATE CONSTRAINT TRIGGER trust_event_complete AFTER INSERT ON trust_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION trust_history_complete();

CREATE FUNCTION trust_event_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r trust_records; p trust_events; c jsonb;
BEGIN
 SELECT * INTO STRICT r FROM trust_records WHERE vendor_id=NEW.vendor_id;
 IF NEW.version<>r.version THEN RAISE EXCEPTION 'Trust event must match current version'; END IF;
 IF NEW.action IN ('approval','rejection') THEN
  SELECT * INTO STRICT p FROM trust_events WHERE id=(NEW.payload->>'proposalId')::uuid AND vendor_id=NEW.vendor_id AND action='proposal';
  IF p.version<>NEW.version-1 OR p.actor_id=NEW.actor_id OR NEW.occurred_at >= (p.payload->>'expiresAt')::timestamptz
   OR NEW.payload->'approvedCommand' IS DISTINCT FROM p.payload->'command' THEN RAISE EXCEPTION 'Trust check requires current distinct unexpired proposal'; END IF;
  c=NEW.payload;
 ELSIF NEW.action='proposal' THEN
  c=NEW.payload->'command';
  IF (NEW.payload->>'expiresAt')::timestamptz IS DISTINCT FROM NEW.occurred_at+interval '15 minutes' THEN RAISE EXCEPTION 'Trust proposal has a fixed expiry'; END IF;
 ELSE c=NEW.payload; END IF;
 IF (c->>'expectedVersion')::integer IS DISTINCT FROM NEW.version-1 OR COALESCE(length(trim(c->>'reason')),0)<10 THEN RAISE EXCEPTION 'Trust event requires expected version and reason'; END IF;
 IF NEW.action NOT IN ('approval','rejection') AND COALESCE(jsonb_array_length(c->'evidence'),0)<1 THEN RAISE EXCEPTION 'Trust evidence is required'; END IF;
 IF (NEW.action='appeal')<>(NEW.actor_role='vendor') THEN RAISE EXCEPTION 'Trust event role mismatch'; END IF;
 IF NEW.action='enforcement' AND (c->>'risk'='high' OR c->>'state'='suspended') THEN RAISE EXCEPTION 'High-risk enforcement requires a checked proposal'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER trust_event_validate BEFORE INSERT ON trust_events FOR EACH ROW EXECUTE FUNCTION trust_event_valid();
CREATE OR REPLACE FUNCTION trust_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r trust_records; e trust_events; c jsonb; n integer; last_version integer;
 s text; risk text; appeal text='none'; deadline timestamptz;
BEGIN
 SELECT * INTO r FROM trust_records WHERE vendor_id=NEW.vendor_id;
 SELECT count(*),max(version) INTO n,last_version FROM trust_events WHERE vendor_id=r.vendor_id;
 IF n<>r.version OR COALESCE(last_version,0)<>r.version THEN RAISE EXCEPTION 'Trust history must be complete'; END IF;
 FOR e IN SELECT * FROM trust_events WHERE vendor_id=r.vendor_id ORDER BY version LOOP
  IF e.action='appeal' THEN
   IF s IS NULL OR s='reinstated' OR appeal<>'none' OR e.occurred_at>=deadline THEN RAISE EXCEPTION 'Trust appeal not eligible'; END IF;
   appeal='open';
  ELSIF e.action='enforcement' OR e.action='approval' THEN
   c=CASE WHEN e.action='enforcement' THEN e.payload ELSE e.payload->'approvedCommand' END;
   IF c->>'action'='enforce' THEN
    IF appeal='open' THEN RAISE EXCEPTION 'Resolve open appeal first'; END IF;
    s=c->>'state'; risk=c->>'risk'; appeal='none'; deadline=e.occurred_at+interval '30 days';
   ELSIF c->>'action'='resolve_appeal' THEN
    IF appeal<>'open' THEN RAISE EXCEPTION 'Trust resolution requires open appeal'; END IF;
    IF c->>'outcome'='reinstated' THEN s='reinstated'; ELSIF c->>'outcome'='modified' THEN s=c->>'state'; END IF;
    appeal='closed';
   ELSE RAISE EXCEPTION 'Invalid applied Trust command'; END IF;
  END IF;
 END LOOP;
 IF r.state IS DISTINCT FROM s OR r.risk IS DISTINCT FROM risk OR r.appeal_state<>appeal OR r.appeal_deadline IS DISTINCT FROM deadline
 THEN RAISE EXCEPTION 'Trust projection must match immutable decisions'; END IF;
 RETURN NULL;
END; $$;
