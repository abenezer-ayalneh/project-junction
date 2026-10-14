ALTER TABLE discovery_preferences DROP CONSTRAINT discovery_preferences_pkey;
ALTER TABLE discovery_preferences ADD PRIMARY KEY(user_id,workspace_id);
CREATE TABLE analytics_projections(event_id uuid PRIMARY KEY REFERENCES outbox_events(event_id));
CREATE TABLE analytics_events(fact_key text NOT NULL,event_id uuid NOT NULL REFERENCES outbox_events(event_id),vendor_id uuid NOT NULL REFERENCES vendors(id),kind text NOT NULL CHECK(kind IN ('listing_saved','listing_removed','vendor_followed','vendor_unfollowed','goods_quoted','goods_held','goods_purchased','goods_cancelled','goods_collected','goods_delivered','goods_returned','booking_quoted','booking_held','booking_confirmed','booking_cancelled','booking_completed','booking_no_show','stock_moved','listing_published')),day date NOT NULL,PRIMARY KEY(event_id,vendor_id,kind));
CREATE INDEX analytics_vendor_day ON analytics_events(vendor_id,day);
CREATE UNIQUE INDEX analytics_fact_key ON analytics_events(fact_key);
