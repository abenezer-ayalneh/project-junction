CREATE TABLE verified_reviews (
 id uuid PRIMARY KEY DEFAULT uuidv7(), customer_id uuid NOT NULL REFERENCES users(id), customer_workspace_id uuid NOT NULL REFERENCES workspaces(id),
 vendor_id uuid NOT NULL REFERENCES vendors(id), vendor_workspace_id uuid NOT NULL REFERENCES workspaces(id), listing_id uuid NOT NULL REFERENCES listings(id),
 component_type text NOT NULL CHECK(component_type IN ('goods_line','booking')), component_id uuid NOT NULL UNIQUE,
 quality_rating integer NOT NULL CHECK(quality_rating BETWEEN 1 AND 5), vendor_rating integer NOT NULL CHECK(vendor_rating BETWEEN 1 AND 5),
 text text NOT NULL CHECK(length(trim(text)) BETWEEN 10 AND 4000), media_ids uuid[] NOT NULL CHECK(cardinality(media_ids)<=5), staff_feedback text,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','published','hidden','rejected')), version integer NOT NULL DEFAULT 1 CHECK(version>0),
 appeal_state text NOT NULL DEFAULT 'none' CHECK(appeal_state IN ('none','open','closed')), created_at timestamptz NOT NULL
);
CREATE INDEX verified_reviews_listing_id_state_idx ON verified_reviews(listing_id,state);
CREATE TABLE review_events (
 id uuid PRIMARY KEY DEFAULT uuidv7(), review_id uuid NOT NULL REFERENCES verified_reviews(id), version integer NOT NULL CHECK(version>0),
 actor_id uuid NOT NULL REFERENCES users(id), actor_role text NOT NULL CHECK(actor_role IN ('customer','vendor','trust')),
 action text NOT NULL CHECK(action IN ('submit','moderate','report','appeal','resolve_appeal')), reason text NOT NULL CHECK(length(trim(reason))>=10),
 decision text CHECK(decision IN ('publish','hide','reject')), occurred_at timestamptz NOT NULL, UNIQUE(review_id,version)
);
CREATE TRIGGER review_event_immutable BEFORE UPDATE OR DELETE ON review_events FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER review_event_no_truncate BEFORE TRUNCATE ON review_events FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER review_no_truncate BEFORE TRUNCATE ON verified_reviews FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE FUNCTION verified_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Review history cannot be deleted'; END IF;
 IF (to_jsonb(NEW)-ARRAY['state','version','appeal_state']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','version','appeal_state']) OR NEW.version<>OLD.version+1
 THEN RAISE EXCEPTION 'Review content is immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER verified_review_guard BEFORE UPDATE OR DELETE ON verified_reviews FOR EACH ROW EXECUTE FUNCTION verified_review_guard();
CREATE FUNCTION review_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r verified_reviews; e review_events; n integer; s text='pending'; a text='none';
BEGIN
 IF TG_TABLE_NAME='verified_reviews' THEN SELECT * INTO STRICT r FROM verified_reviews WHERE id=NEW.id;
 ELSE SELECT * INTO STRICT r FROM verified_reviews WHERE id=NEW.review_id; END IF;
 SELECT count(*) INTO n FROM review_events WHERE review_id=r.id;
 IF n<>r.version OR (SELECT max(version) FROM review_events WHERE review_id=r.id)<>r.version THEN RAISE EXCEPTION 'Review history must be complete'; END IF;
 FOR e IN SELECT * FROM review_events WHERE review_id=r.id ORDER BY version LOOP
  IF e.action IN ('moderate','resolve_appeal') THEN s=CASE e.decision WHEN 'publish' THEN 'published' WHEN 'hide' THEN 'hidden' ELSE 'rejected' END; END IF;
  IF e.action='appeal' THEN a='open'; ELSIF e.action='resolve_appeal' THEN a='closed'; END IF;
 END LOOP;
 IF r.state<>s OR r.appeal_state<>a THEN RAISE EXCEPTION 'Review projection must match history'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER review_complete AFTER INSERT OR UPDATE ON verified_reviews DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION review_history_complete();
CREATE CONSTRAINT TRIGGER review_event_complete AFTER INSERT ON review_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION review_history_complete();

ALTER TABLE media_assets DROP CONSTRAINT media_assets_kind_check, DROP CONSTRAINT media_assets_content_type_check, DROP CONSTRAINT media_assets_video_accessibility_check;
ALTER TABLE media_assets ADD CONSTRAINT media_assets_kind_check CHECK(kind IN ('short_video','listing_image','review_image')),
 ADD CONSTRAINT media_assets_content_type_check CHECK((kind='short_video' AND content_type IS NULL) OR (kind IN ('listing_image','review_image') AND content_type IN ('image/jpeg','image/png'))),
 ADD CONSTRAINT media_assets_video_accessibility_check CHECK(kind IN ('listing_image','review_image') OR (caption_text IS NOT NULL AND length(caption_text)>0) OR (no_speech_declared AND description IS NOT NULL AND length(description)>0) OR state='quarantined');

CREATE FUNCTION review_target_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c uuid; w uuid; v uuid; vw uuid; l uuid; eligible boolean=false;
BEGIN
 IF NEW.component_type='goods_line' THEN
  SELECT p.customer_id,p.workspace_id,o.vendor_id,o.vendor_workspace_id,(ol.snapshot->>'listingId')::uuid,
    f.handoff_at IS NOT NULL AND (f.state='collected' OR d.state='delivered') AND EXISTS(
      SELECT 1 FROM jsonb_array_elements(COALESCE(d.quantity_snapshot,f.quantity_snapshot,'[]'::jsonb)) q WHERE (q->>'lineId')::uuid=ol.id AND (q->>'quantity')::integer>0)
  INTO c,w,v,vw,l,eligible FROM goods_order_lines ol JOIN goods_vendor_orders o ON o.id=ol.order_id JOIN goods_purchases p ON p.id=o.purchase_id
  LEFT JOIN goods_fulfillments f ON f.order_id=o.id LEFT JOIN goods_delivery_progress d ON d.fulfillment_id=f.id WHERE ol.id=NEW.component_id;
 ELSE
  SELECT h.customer_id,h.workspace_id,h.vendor_id,vendor.workspace_id,(b.snapshot->>'listingId')::uuid,b.state='completed' AND a.completed_at IS NOT NULL
  INTO c,w,v,vw,l,eligible FROM bookings b JOIN booking_holds h ON h.id=b.hold_id JOIN vendors vendor ON vendor.id=h.vendor_id LEFT JOIN booking_attendance a ON a.booking_id=b.id WHERE b.id=NEW.component_id;
 END IF;
 IF NOT COALESCE(eligible,false) OR NEW.customer_id IS DISTINCT FROM c OR NEW.customer_workspace_id IS DISTINCT FROM w OR NEW.vendor_id IS DISTINCT FROM v OR NEW.vendor_workspace_id IS DISTINCT FROM vw OR NEW.listing_id IS DISTINCT FROM l
 THEN RAISE EXCEPTION 'Review requires exact owned completed component'; END IF;
 IF NEW.component_type='goods_line' AND NEW.staff_feedback IS NOT NULL THEN RAISE EXCEPTION 'Staff feedback requires Booking'; END IF;
 IF (SELECT count(DISTINCT id) FROM unnest(NEW.media_ids) AS m(id))<>cardinality(NEW.media_ids) OR EXISTS(SELECT 1 FROM unnest(NEW.media_ids) AS m(id) WHERE NOT EXISTS(SELECT 1 FROM media_assets a WHERE a.id=m.id AND a.kind='review_image' AND a.uploader_id=NEW.customer_id AND a.listing_id=NEW.listing_id AND a.state='ready' AND a.scan_verdict='clean' AND a.retention_deleted_at IS NULL)) THEN RAISE EXCEPTION 'Review media requires owned scanned moderated assets'; END IF;
 IF NEW.version<>1 OR NEW.state<>'pending' OR NEW.appeal_state<>'none' THEN RAISE EXCEPTION 'Review must start pending'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER review_target_validate BEFORE INSERT ON verified_reviews FOR EACH ROW EXECUTE FUNCTION review_target_valid();
CREATE FUNCTION review_event_valid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE r verified_reviews; p review_events;
BEGIN
 SELECT * INTO STRICT r FROM verified_reviews WHERE id=NEW.review_id;
 IF NEW.version<>r.version THEN RAISE EXCEPTION 'Review event must match current version'; END IF;
 IF NEW.action='submit' AND (NEW.version<>1 OR NEW.actor_id<>r.customer_id OR NEW.actor_role<>'customer') THEN RAISE EXCEPTION 'Review submission requires its Customer'; END IF;
 IF NEW.action IN ('moderate','resolve_appeal') AND (NEW.actor_role<>'trust' OR NEW.decision IS NULL OR NEW.actor_id=r.customer_id) THEN RAISE EXCEPTION 'Review decision requires Trust'; END IF;
 IF NEW.action='appeal' AND (NEW.actor_id<>r.customer_id OR NEW.actor_role<>'customer' OR NOT EXISTS(SELECT 1 FROM review_events WHERE review_id=r.id AND action='moderate' AND decision IN ('hide','reject'))) THEN RAISE EXCEPTION 'Review appeal requires its Customer and adverse decision'; END IF;
 IF NEW.action='resolve_appeal' THEN
  SELECT * INTO STRICT p FROM review_events WHERE review_id=r.id AND action='moderate' ORDER BY version DESC LIMIT 1;
  IF NEW.actor_id=p.actor_id THEN RAISE EXCEPTION 'Appeal reviewer must be independent'; END IF;
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER review_event_validate BEFORE INSERT ON review_events FOR EACH ROW EXECUTE FUNCTION review_event_valid();
