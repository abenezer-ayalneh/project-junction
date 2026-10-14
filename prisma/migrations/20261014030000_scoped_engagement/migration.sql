-- Preserve existing saved searches; richer filters are additive and old rows remain readable.
ALTER TABLE saved_searches ADD COLUMN filters jsonb CHECK(filters IS NULL OR jsonb_typeof(filters)='object');

CREATE TABLE vendor_updates (
 id uuid PRIMARY KEY DEFAULT uuidv7(), vendor_id uuid NOT NULL REFERENCES vendors(id), listing_id uuid REFERENCES listings(id), author_id uuid NOT NULL REFERENCES users(id),
 text text NOT NULL CHECK(length(trim(text)) BETWEEN 10 AND 4000), state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','published','hidden','rejected')),
 version integer NOT NULL DEFAULT 1 CHECK(version>0), appeal_state text NOT NULL DEFAULT 'none' CHECK(appeal_state IN ('none','open','closed')), created_at timestamptz NOT NULL
);
CREATE INDEX vendor_updates_vendor_id_state_created_at_idx ON vendor_updates(vendor_id,state,created_at);
CREATE TABLE vendor_update_events (
 id uuid PRIMARY KEY DEFAULT uuidv7(), update_id uuid NOT NULL REFERENCES vendor_updates(id), version integer NOT NULL CHECK(version>0),
 action text NOT NULL CHECK(action IN ('submit','moderate','report','appeal','resolve_appeal')), actor_id uuid NOT NULL REFERENCES users(id),
 actor_role text NOT NULL CHECK(actor_role IN ('customer','vendor','trust')), reason text NOT NULL CHECK(length(trim(reason)) BETWEEN 10 AND 4000),
 decision text CHECK(decision IN ('publish','hide','reject')), occurred_at timestamptz NOT NULL, UNIQUE(update_id,version)
);
CREATE TABLE offering_inquiries (
 id uuid PRIMARY KEY DEFAULT uuidv7(), listing_id uuid NOT NULL REFERENCES listings(id), vendor_id uuid NOT NULL REFERENCES vendors(id),
 customer_id uuid NOT NULL REFERENCES users(id), customer_workspace_id uuid NOT NULL REFERENCES workspaces(id), offering_snapshot jsonb NOT NULL,
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','restricted')), version integer NOT NULL DEFAULT 1 CHECK(version>0),
 appeal_state text NOT NULL DEFAULT 'none' CHECK(appeal_state IN ('none','open','closed')), customer_blocked boolean NOT NULL DEFAULT false,
 vendor_blocked boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL, UNIQUE(customer_id,customer_workspace_id,listing_id)
);
CREATE TABLE inquiry_events (
 id uuid PRIMARY KEY DEFAULT uuidv7(), inquiry_id uuid NOT NULL REFERENCES offering_inquiries(id), version integer NOT NULL CHECK(version>0),
 action text NOT NULL CHECK(action IN ('open','message','block','report','moderate','appeal','resolve_appeal')), actor_id uuid NOT NULL REFERENCES users(id),
 actor_role text NOT NULL CHECK(actor_role IN ('customer','vendor','trust')), text text CHECK(text IS NULL OR length(trim(text)) BETWEEN 10 AND 4000),
 media_ids uuid[] NOT NULL CHECK(cardinality(media_ids)<=5), reason text CHECK(reason IS NULL OR length(trim(reason)) BETWEEN 10 AND 4000),
 outcome jsonb, occurred_at timestamptz NOT NULL, UNIQUE(inquiry_id,version)
);
ALTER TABLE media_assets ADD COLUMN inquiry_id uuid REFERENCES offering_inquiries(id);
ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check, DROP CONSTRAINT media_assets_content_type_check, DROP CONSTRAINT media_assets_video_accessibility_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check CHECK(kind IN ('short_video','listing_image','review_image','inquiry_image')),
 ADD CONSTRAINT media_assets_content_type_check CHECK((kind='short_video' AND content_type IS NULL) OR (kind IN ('listing_image','review_image','inquiry_image') AND content_type IN ('image/jpeg','image/png'))),
 ADD CONSTRAINT media_assets_video_accessibility_check CHECK(kind IN ('listing_image','review_image','inquiry_image') OR (caption_text IS NOT NULL AND length(caption_text)>0) OR (no_speech_declared AND description IS NOT NULL AND length(description)>0) OR state='quarantined'),
 ADD CONSTRAINT inquiry_media_scope CHECK((kind='inquiry_image')=(inquiry_id IS NOT NULL));
CREATE TRIGGER vendor_update_event_immutable BEFORE UPDATE OR DELETE ON vendor_update_events FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER vendor_update_event_no_truncate BEFORE TRUNCATE ON vendor_update_events FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER vendor_update_no_truncate BEFORE TRUNCATE ON vendor_updates FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER inquiry_event_immutable BEFORE UPDATE OR DELETE ON inquiry_events FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER inquiry_event_no_truncate BEFORE TRUNCATE ON inquiry_events FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER inquiry_no_truncate BEFORE TRUNCATE ON offering_inquiries FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE FUNCTION engagement_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE allowed text[];
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Engagement history cannot be deleted'; END IF;
 allowed=CASE WHEN TG_TABLE_NAME='vendor_updates' THEN ARRAY['state','version','appeal_state'] ELSE ARRAY['state','version','appeal_state','customer_blocked','vendor_blocked'] END;
 IF to_jsonb(NEW)-allowed IS DISTINCT FROM to_jsonb(OLD)-allowed OR NEW.version<>OLD.version+1 THEN RAISE EXCEPTION 'Engagement content and scope are immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER vendor_update_guard BEFORE UPDATE OR DELETE ON vendor_updates FOR EACH ROW EXECUTE FUNCTION engagement_record_guard();
CREATE TRIGGER inquiry_guard BEFORE UPDATE OR DELETE ON offering_inquiries FOR EACH ROW EXECUTE FUNCTION engagement_record_guard();
CREATE FUNCTION engagement_target_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l listings; v vendors;
BEGIN
 IF NEW.listing_id IS NOT NULL THEN
  SELECT * INTO STRICT l FROM listings WHERE id=NEW.listing_id;
  IF l.vendor_id<>NEW.vendor_id OR l.state<>'published' THEN RAISE EXCEPTION 'Engagement requires a published scoped offering'; END IF;
 END IF;
 SELECT * INTO STRICT v FROM vendors WHERE id=NEW.vendor_id;
 IF v.application_state<>'approved' OR v.published_at IS NULL OR NEW.version<>1 OR NEW.appeal_state<>'none' THEN RAISE EXCEPTION 'Engagement requires a published Vendor and initial history'; END IF;
 IF TG_TABLE_NAME='offering_inquiries' THEN
 IF NEW.offering_snapshot IS DISTINCT FROM jsonb_build_object('kind',l.kind,'title',l.title,'version',l.version) THEN RAISE EXCEPTION 'Inquiry must preserve its offering snapshot'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER vendor_update_target BEFORE INSERT ON vendor_updates FOR EACH ROW EXECUTE FUNCTION engagement_target_valid();
CREATE TRIGGER inquiry_target BEFORE INSERT ON offering_inquiries FOR EACH ROW EXECUTE FUNCTION engagement_target_valid();
CREATE FUNCTION vendor_update_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r vendor_updates; e vendor_update_events; n integer; last integer; s text='pending'; a text='none';
BEGIN
 IF TG_TABLE_NAME='vendor_updates' THEN SELECT * INTO STRICT r FROM vendor_updates WHERE id=NEW.id;
 ELSE SELECT * INTO STRICT r FROM vendor_updates WHERE id=NEW.update_id; END IF;
 SELECT count(*),max(version) INTO n,last FROM vendor_update_events WHERE update_id=r.id;
 IF n<>r.version OR last<>r.version THEN RAISE EXCEPTION 'Vendor update history must be complete'; END IF;
 FOR e IN SELECT * FROM vendor_update_events WHERE update_id=r.id ORDER BY version LOOP
  IF e.action IN ('moderate','resolve_appeal') THEN s=CASE e.decision WHEN 'publish' THEN 'published' WHEN 'hide' THEN 'hidden' ELSE 'rejected' END; END IF;
  IF e.action='appeal' THEN a='open'; ELSIF e.action='resolve_appeal' THEN a='closed'; END IF;
 END LOOP;
 IF r.state<>s OR r.appeal_state<>a THEN RAISE EXCEPTION 'Vendor update projection must match history'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER vendor_update_complete AFTER INSERT OR UPDATE ON vendor_updates DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vendor_update_history_complete();
CREATE CONSTRAINT TRIGGER vendor_update_event_complete AFTER INSERT ON vendor_update_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION vendor_update_history_complete();
CREATE FUNCTION inquiry_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r offering_inquiries; e inquiry_events; n integer; last integer; s text='open'; a text='none'; cb boolean=false; vb boolean=false;
BEGIN
 IF TG_TABLE_NAME='offering_inquiries' THEN SELECT * INTO STRICT r FROM offering_inquiries WHERE id=NEW.id;
 ELSE SELECT * INTO STRICT r FROM offering_inquiries WHERE id=NEW.inquiry_id; END IF;
 SELECT count(*),max(version) INTO n,last FROM inquiry_events WHERE inquiry_id=r.id;
 IF n<>r.version OR last<>r.version THEN RAISE EXCEPTION 'Inquiry history must be complete'; END IF;
 FOR e IN SELECT * FROM inquiry_events WHERE inquiry_id=r.id ORDER BY version LOOP
  IF e.action IN ('moderate','resolve_appeal') THEN s=e.outcome->>'state'; END IF;
  IF e.action='appeal' THEN a='open'; ELSIF e.action='resolve_appeal' THEN a='closed'; END IF;
  IF e.action='block' THEN
   IF e.actor_role='customer' THEN cb=(e.outcome->>'blocked')::boolean; ELSIF e.actor_role='vendor' THEN vb=(e.outcome->>'blocked')::boolean; ELSE RAISE EXCEPTION 'Only participants block'; END IF;
  END IF;
 END LOOP;
 IF r.state<>s OR r.appeal_state<>a OR r.customer_blocked<>cb OR r.vendor_blocked<>vb THEN RAISE EXCEPTION 'Inquiry projection must match history'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER inquiry_complete AFTER INSERT OR UPDATE ON offering_inquiries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION inquiry_history_complete();
CREATE CONSTRAINT TRIGGER inquiry_event_complete AFTER INSERT ON inquiry_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION inquiry_history_complete();

CREATE FUNCTION engagement_event_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE u vendor_updates; q offering_inquiries; v vendors; p uuid; current_version integer;
BEGIN
 IF TG_TABLE_NAME='vendor_update_events' THEN
  SELECT * INTO STRICT u FROM vendor_updates WHERE id=NEW.update_id; SELECT * INTO STRICT v FROM vendors WHERE id=u.vendor_id; current_version=u.version;
  IF NEW.action='submit' AND (NEW.version<>1 OR NEW.actor_id<>u.author_id OR NEW.actor_role<>'vendor') THEN RAISE EXCEPTION 'Update submission requires its author'; END IF;
  IF NEW.action IN ('moderate','resolve_appeal') AND (NEW.actor_role<>'trust' OR NEW.decision IS NULL) THEN RAISE EXCEPTION 'Update decision requires Trust'; END IF;
  IF NEW.action='appeal' AND NEW.actor_role<>'vendor' THEN RAISE EXCEPTION 'Update appeal requires its Vendor'; END IF;
  IF NEW.action='resolve_appeal' THEN SELECT actor_id INTO STRICT p FROM vendor_update_events WHERE update_id=u.id AND action='moderate' ORDER BY version DESC LIMIT 1; END IF;
 ELSE
  SELECT * INTO STRICT q FROM offering_inquiries WHERE id=NEW.inquiry_id; SELECT * INTO STRICT v FROM vendors WHERE id=q.vendor_id; current_version=q.version;
  IF NEW.actor_role='customer' AND NEW.actor_id<>q.customer_id THEN RAISE EXCEPTION 'Inquiry Customer must own the thread'; END IF;
  IF NEW.action='open' AND (NEW.version<>1 OR NEW.actor_role<>'customer' OR NEW.text IS NULL OR cardinality(NEW.media_ids)>0) THEN RAISE EXCEPTION 'Inquiry starts with its Customer text'; END IF;
  IF NEW.action='message' AND (NEW.actor_role='trust' OR NEW.text IS NULL OR q.state<>'open' OR q.customer_blocked OR q.vendor_blocked) THEN RAISE EXCEPTION 'Messages require an open unblocked participant thread'; END IF;
  IF NEW.action IN ('moderate','resolve_appeal') AND (NEW.actor_role<>'trust' OR COALESCE(NEW.outcome->>'state','') NOT IN ('open','restricted')) THEN RAISE EXCEPTION 'Inquiry decision requires Trust'; END IF;
  IF NEW.action IN ('block','report','appeal') AND (NEW.actor_role='trust' OR NEW.reason IS NULL) THEN RAISE EXCEPTION 'Inquiry participant command requires reason'; END IF;
  IF NEW.action='resolve_appeal' THEN SELECT actor_id INTO STRICT p FROM inquiry_events WHERE inquiry_id=q.id AND action='moderate' ORDER BY version DESC LIMIT 1; END IF;
  IF (SELECT count(DISTINCT id) FROM unnest(NEW.media_ids) AS m(id))<>cardinality(NEW.media_ids) OR EXISTS(SELECT 1 FROM unnest(NEW.media_ids) AS m(id) WHERE NOT EXISTS(SELECT 1 FROM media_assets a WHERE a.id=m.id AND a.kind='inquiry_image' AND a.inquiry_id=q.id AND a.listing_id=q.listing_id AND a.uploader_id=NEW.actor_id AND a.state='ready' AND a.scan_verdict='clean' AND a.retention_deleted_at IS NULL)) THEN RAISE EXCEPTION 'Inquiry attachments require owned scanned moderated thread assets'; END IF;
 END IF;
 IF NEW.version<>current_version THEN RAISE EXCEPTION 'Engagement event must match its current version'; END IF;
 IF NEW.actor_role='vendor' AND NOT EXISTS(SELECT 1 FROM vendor_memberships m WHERE m.vendor_id=v.id AND m.user_id=NEW.actor_id AND m.role='vendor_owner' AND m.revoked_at IS NULL) THEN RAISE EXCEPTION 'Engagement requires current Vendor Owner'; END IF;
 IF NEW.actor_role='trust' AND (EXISTS(SELECT 1 FROM vendor_memberships m WHERE m.user_id=NEW.actor_id AND m.revoked_at IS NULL) OR NOT EXISTS(SELECT 1 FROM trust_grants g WHERE g.user_id=NEW.actor_id AND g.revoked_at IS NULL AND g.expires_at>NEW.occurred_at AND v.workspace_id=ANY(g.vendor_workspace_ids))) THEN RAISE EXCEPTION 'Engagement requires dedicated scoped Trust'; END IF;
 IF NEW.action='resolve_appeal' AND NEW.actor_id=p THEN RAISE EXCEPTION 'Engagement appeal requires independent reviewer'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER vendor_update_event_validate BEFORE INSERT ON vendor_update_events FOR EACH ROW EXECUTE FUNCTION engagement_event_valid();
CREATE TRIGGER inquiry_event_validate BEFORE INSERT ON inquiry_events FOR EACH ROW EXECUTE FUNCTION engagement_event_valid();
CREATE FUNCTION inquiry_media_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q offering_inquiries;
BEGIN
 IF NEW.kind='inquiry_image' AND TG_OP='INSERT' THEN
  SELECT * INTO STRICT q FROM offering_inquiries WHERE id=NEW.inquiry_id;
  IF NEW.listing_id<>q.listing_id OR NEW.uploader_id IS NULL OR (NEW.uploader_id<>q.customer_id AND NOT EXISTS(SELECT 1 FROM vendor_memberships m WHERE m.vendor_id=q.vendor_id AND m.user_id=NEW.uploader_id AND m.role='vendor_owner' AND m.revoked_at IS NULL)) THEN RAISE EXCEPTION 'Inquiry image must belong to its thread participant'; END IF;
 END IF;
 IF TG_OP='UPDATE' AND (NEW.inquiry_id IS DISTINCT FROM OLD.inquiry_id OR NEW.listing_id<>OLD.listing_id OR NEW.uploader_id IS DISTINCT FROM OLD.uploader_id OR NEW.kind<>OLD.kind) THEN RAISE EXCEPTION 'Media ownership and thread scope are immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER inquiry_media_validate BEFORE INSERT OR UPDATE ON media_assets FOR EACH ROW EXECUTE FUNCTION inquiry_media_valid();
