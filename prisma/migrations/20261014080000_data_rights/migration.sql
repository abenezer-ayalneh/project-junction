ALTER TABLE users ADD COLUMN closed_at timestamptz;
CREATE TABLE rights_requests (
 id uuid PRIMARY KEY DEFAULT uuidv7(), user_id uuid NOT NULL REFERENCES users(id), workspace_id uuid NOT NULL REFERENCES workspaces(id),
 kind text NOT NULL CHECK (kind IN ('export','deletion')), reason text NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','blocked','ready','completed','cancelled','expired')),
 version integer NOT NULL DEFAULT 1 CHECK (version > 0), blockers text[] NOT NULL DEFAULT '{}', evidence jsonb NOT NULL,
 artifact jsonb, expires_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK ((artifact IS NULL) OR (kind='export' AND state='ready' AND expires_at IS NOT NULL))
);
CREATE INDEX rights_requests_state_created_at_idx ON rights_requests(state,created_at);
CREATE INDEX rights_requests_user_id_workspace_id_created_at_idx ON rights_requests(user_id,workspace_id,created_at);
CREATE UNIQUE INDEX rights_one_active ON rights_requests(user_id) WHERE state IN ('pending','blocked','ready');
CREATE TABLE rights_events (
 id uuid PRIMARY KEY DEFAULT uuidv7(), request_id uuid NOT NULL REFERENCES rights_requests(id), version integer NOT NULL,
 action text NOT NULL, evidence jsonb NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(), UNIQUE(request_id,version)
);
CREATE TRIGGER rights_event_immutable BEFORE UPDATE OR DELETE ON rights_events FOR EACH ROW EXECUTE FUNCTION support_history_immutable();
CREATE TRIGGER rights_event_no_truncate BEFORE TRUNCATE ON rights_events FOR EACH STATEMENT EXECUTE FUNCTION support_history_immutable();
CREATE TABLE privacy_holds (
 id uuid PRIMARY KEY DEFAULT uuidv7(), user_id uuid NOT NULL REFERENCES users(id), workspace_id uuid NOT NULL REFERENCES workspaces(id), purpose text NOT NULL,
 authority text NOT NULL, reference text NOT NULL, next_review_at timestamptz NOT NULL, record_classes text[] NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), released_at timestamptz
);
CREATE INDEX privacy_holds_user_id_released_at_idx ON privacy_holds(user_id,released_at);
CREATE FUNCTION rights_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Rights evidence is retained'; END IF;
 IF (NEW.id,NEW.user_id,NEW.workspace_id,NEW.kind,NEW.reason,NEW.created_at) IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.workspace_id,OLD.kind,OLD.reason,OLD.created_at)
 OR NEW.version <> OLD.version+1 OR OLD.state IN ('completed','cancelled','expired') THEN RAISE EXCEPTION 'Invalid rights transition'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER rights_request_guard BEFORE UPDATE OR DELETE ON rights_requests FOR EACH ROW EXECUTE FUNCTION rights_request_guard();
CREATE FUNCTION rights_history_complete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NOT EXISTS (SELECT 1 FROM rights_events WHERE request_id=NEW.id AND version=NEW.version) THEN RAISE EXCEPTION 'Missing rights evidence'; END IF; RETURN NEW;
END $$;
CREATE CONSTRAINT TRIGGER rights_history_complete AFTER INSERT OR UPDATE ON rights_requests DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION rights_history_complete();
CREATE FUNCTION privacy_hold_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Hold evidence is retained'; END IF;
 IF (NEW.id,NEW.user_id,NEW.workspace_id,NEW.purpose,NEW.authority,NEW.reference,NEW.next_review_at,NEW.record_classes,NEW.created_at) IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.workspace_id,OLD.purpose,OLD.authority,OLD.reference,OLD.next_review_at,OLD.record_classes,OLD.created_at) OR OLD.released_at IS NOT NULL OR NEW.released_at IS NULL THEN RAISE EXCEPTION 'Invalid hold release'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER privacy_hold_guard BEFORE UPDATE OR DELETE ON privacy_holds FOR EACH ROW EXECUTE FUNCTION privacy_hold_guard();
CREATE FUNCTION closed_identity_guard() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF OLD.closed_at IS NOT NULL AND (NEW.email,NEW.closed_at,NEW.verified_at,NEW.adult_verification_state) IS DISTINCT FROM (OLD.email,OLD.closed_at,OLD.verified_at,OLD.adult_verification_state) THEN RAISE EXCEPTION 'Closed identity cannot be restored'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER closed_identity_guard BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION closed_identity_guard();

-- Advisory analytics must keep metric/component identities distinct and stable before capture.
-- Rebuild from retained authoritative outbox; no business source or ledger record is changed.
DELETE FROM analytics_events;
DELETE FROM analytics_projections;
ALTER TABLE analytics_events DROP CONSTRAINT analytics_events_pkey;
DROP INDEX analytics_fact_key;
ALTER TABLE analytics_events ADD PRIMARY KEY(fact_key);
CREATE INDEX analytics_source_fact ON analytics_events(event_id,vendor_id,kind);
