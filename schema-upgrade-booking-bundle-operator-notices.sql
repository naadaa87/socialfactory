-- Submit this SQL as one D1 query batch (--command), not a bulk import.
-- This changes only operator notification metadata, never bookings or payments.
CREATE TABLE IF NOT EXISTS booking_bundle_operator_policy (id INTEGER PRIMARY KEY CHECK(id=1),started_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS booking_bundle_operator_events (code TEXT PRIMARY KEY,eligible INTEGER NOT NULL,reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')));
CREATE TABLE IF NOT EXISTS booking_bundle_operator_notices (code TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'bundle_confirmed',
    version INTEGER NOT NULL DEFAULT 0,recipient TEXT NOT NULL,recipient_hash TEXT NOT NULL,last4 TEXT NOT NULL,
    confirmation_hash TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),updated_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),
    PRIMARY KEY(code,recipient));
INSERT OR IGNORE INTO booking_bundle_operator_events(code,eligible,reason)
  SELECT b.code,0,'paid-before-activation' FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
  WHERE p.kind='room_bundle' AND p.paid_at IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM booking_bundle_operator_policy WHERE id=1);
INSERT OR IGNORE INTO booking_bundle_operator_policy(id,started_at) VALUES(1,datetime('now','+9 hours'));
