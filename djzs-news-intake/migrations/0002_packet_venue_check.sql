-- djzs-news-intake schema v2 (2026-11-29, DJZS-NEWS-PKT-v1.1): a packet keeps the venue lookup it passed.
-- JSON {venue, id, http_status, title, market_status, checked_at} for a kalshi: or polymarket: venue_ref;
-- null for a series: ref or no venue. The same object is inside packet_sha256's preimage.
ALTER TABLE packets ADD COLUMN venue_check TEXT;
