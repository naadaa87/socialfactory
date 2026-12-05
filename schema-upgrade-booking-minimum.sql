-- Migrate the production booking_requests minimum from 120 to 60 minutes.
-- Apply the complete file as one D1 migration or batch. Current table order is
-- the deployed schema, including fields added by ensureBookingSchema.
-- Other booking, payment, reservation and SpaceCloud tables are not rebuilt.

CREATE TABLE booking_requests_one_hour (
    id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT NOT NULL UNIQUE, submission_id TEXT NOT NULL UNIQUE,
    fingerprint TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours')), updated_at TEXT,
    status TEXT NOT NULL DEFAULT 'requested' CHECK(status IN ('requested','awaiting_payment','confirmed','cancelled','expired','payment_review')),
    room TEXT NOT NULL CHECK(room IN ('r1','r2','r3','r4','r5')), date TEXT NOT NULL,
    start_min INTEGER NOT NULL, end_min INTEGER NOT NULL, people INTEGER NOT NULL,
    customer_name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT, company TEXT,
    purpose TEXT NOT NULL, purpose_detail TEXT, requests TEXT, amount INTEGER NOT NULL,
    consent INTEGER NOT NULL, notice_version TEXT NOT NULL, ip_hash TEXT,
    expires_at TEXT, approved_at TEXT, external_checked_at TEXT,
    payment_status TEXT NOT NULL DEFAULT 'unpaid', payment_id TEXT, payment_url TEXT,
    paid_at TEXT, refund_amount INTEGER NOT NULL DEFAULT 0, memo TEXT,
    payment_expires_at TEXT, expiry_requested_at TEXT, reissued_from TEXT,
    laptop_fee INTEGER NOT NULL DEFAULT 0, options_json TEXT NOT NULL DEFAULT '[]',
    payment_link_mode TEXT NOT NULL DEFAULT 'automatic' CHECK(payment_link_mode IN ('automatic','direct')),
    CHECK(start_min >= 0 AND start_min < 1440 AND start_min % 30 = 0),
    CHECK(end_min > start_min AND end_min - start_min BETWEEN 60 AND 1440 AND end_min % 30 = 0),
    CHECK(people > 0 AND amount >= 0)
  );

CREATE TABLE booking_minimum_migration_state (
  name TEXT PRIMARY KEY,
  definition TEXT NOT NULL DEFAULT '',
  valid INTEGER NOT NULL DEFAULT 1 CHECK(valid = 1)
);

INSERT INTO booking_minimum_migration_state(name, definition)
SELECT name, sql FROM sqlite_schema WHERE name IN (
  'idx_booking_date', 'idx_booking_created', 'idx_booking_ip', 'idx_booking_reissued_from',
  'booking_guard_insert', 'booking_guard_update', 'sc_booking_hold_insert', 'sc_booking_hold_update',
  'reservation_booking_guard_insert', 'reservation_booking_guard_update', 'sc_website_hold_insert'
);

-- Fail closed if anything beyond the minimum duration changed, or if another
-- table, trigger, view or index depends on booking_requests.
WITH tables AS (
  SELECT name,
    replace(replace(replace(replace(replace(lower(sql), ' ', ''), char(9), ''), char(10), ''), char(13), ''), '"', '') AS definition
  FROM sqlite_schema WHERE type = 'table' AND name IN ('booking_requests', 'booking_requests_one_hour')
)
INSERT INTO booking_minimum_migration_state(name, valid)
SELECT 'expected table and dependencies',
  COALESCE((SELECT replace(old.definition, 'between120and1440', 'between60and1440')
    = replace(target.definition, 'booking_requests_one_hour', 'booking_requests')
    FROM tables old CROSS JOIN tables target
    WHERE old.name = 'booking_requests' AND target.name = 'booking_requests_one_hour'), 0)
  AND (SELECT COUNT(*) FROM booking_minimum_migration_state) = 11
  AND NOT EXISTS(
    SELECT 1 FROM sqlite_schema
    WHERE name NOT IN ('booking_requests', 'booking_requests_one_hour')
      AND (tbl_name = 'booking_requests' OR instr(lower(COALESCE(sql, '')), 'booking_requests') > 0)
      AND sql IS NOT NULL
      AND name NOT IN (SELECT name FROM booking_minimum_migration_state)
  )
  AND NOT EXISTS(SELECT 1 FROM booking_requests
    WHERE code = '!booking-minimum-sequence!' OR submission_id = '!booking-minimum-sequence!');

INSERT INTO booking_requests_one_hour (
  id, code, submission_id, fingerprint, created_at, updated_at, status, room, date,
  start_min, end_min, people, customer_name, phone, email, company, purpose, purpose_detail, requests,
  amount, consent, notice_version, ip_hash, expires_at, approved_at, external_checked_at,
  payment_status, payment_id, payment_url, paid_at, refund_amount, memo, payment_expires_at,
  expiry_requested_at, reissued_from, laptop_fee, options_json, payment_link_mode
)
SELECT id, code, submission_id, fingerprint, created_at, updated_at, status, room, date,
  start_min, end_min, people, customer_name, phone, email, company, purpose, purpose_detail, requests,
  amount, consent, notice_version, ip_hash, expires_at, approved_at, external_checked_at,
  payment_status, payment_id, payment_url, paid_at, refund_amount, memo, payment_expires_at,
  expiry_requested_at, reissued_from, laptop_fee, options_json, payment_link_mode FROM booking_requests;

-- Advancing the temporary table's AUTOINCREMENT and deleting its sentinel
-- preserves the high-water mark even when the old largest IDs were deleted.
INSERT INTO booking_requests_one_hour(
  id, code, submission_id, fingerprint, room, date, start_min, end_min, people,
  customer_name, phone, purpose, amount, consent, notice_version
)
SELECT seq, '!booking-minimum-sequence!', '!booking-minimum-sequence!', '', 'r1', '2000-01-01', 0, 60, 1, '', '', '', 0, 0, ''
FROM sqlite_sequence
WHERE name = 'booking_requests' AND seq > COALESCE((SELECT MAX(id) FROM booking_requests_one_hour), 0);

DELETE FROM booking_requests_one_hour WHERE code = '!booking-minimum-sequence!';

INSERT INTO booking_minimum_migration_state(name, valid)
SELECT 'all rows and ID sequence copied',
  (SELECT COUNT(*) FROM booking_requests) = (SELECT COUNT(*) FROM booking_requests_one_hour)
  AND COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'booking_requests'), 0)
    = COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'booking_requests_one_hour'), 0);

-- External dependent triggers must be absent while the table name is changing.
DROP TRIGGER reservation_booking_guard_insert;
DROP TRIGGER reservation_booking_guard_update;
DROP TRIGGER sc_website_hold_insert;
DROP TABLE booking_requests;
ALTER TABLE booking_requests_one_hour RENAME TO booking_requests;

CREATE INDEX idx_booking_date ON booking_requests (date, room, status);

CREATE INDEX idx_booking_created ON booking_requests (created_at DESC);

CREATE INDEX idx_booking_ip ON booking_requests (ip_hash, created_at);

CREATE UNIQUE INDEX idx_booking_reissued_from ON booking_requests(reissued_from);

CREATE TRIGGER booking_guard_insert
    BEFORE INSERT ON booking_requests WHEN (NEW.status IN ('awaiting_payment', 'confirmed') OR (NEW.status = 'requested' AND NEW.expires_at > datetime('now', '+9 hours')))
    BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM booking_requests b WHERE b.code <> NEW.code
        AND b.room = NEW.room AND (b.status IN ('awaiting_payment', 'confirmed') OR (b.status = 'requested' AND b.expires_at > datetime('now', '+9 hours'))) AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min))
        THEN RAISE(ABORT, 'booking-conflict') END;
      SELECT CASE WHEN EXISTS (SELECT 1 FROM reservations r WHERE r.status = 'confirmed'
        AND r.code <> NEW.code AND r.space = NEW.room AND (CAST(strftime('%s', r.date) AS INTEGER) / 60 + r.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', r.date) AS INTEGER) / 60 + r.end_min))
        THEN RAISE(ABORT, 'booking-conflict') END;
    END;

CREATE TRIGGER booking_guard_update
    BEFORE UPDATE ON booking_requests WHEN (NEW.status IN ('awaiting_payment', 'confirmed') OR (NEW.status = 'requested' AND NEW.expires_at > datetime('now', '+9 hours')))
    BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM booking_requests b WHERE b.code <> NEW.code
        AND b.room = NEW.room AND (b.status IN ('awaiting_payment', 'confirmed') OR (b.status = 'requested' AND b.expires_at > datetime('now', '+9 hours'))) AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min))
        THEN RAISE(ABORT, 'booking-conflict') END;
      SELECT CASE WHEN EXISTS (SELECT 1 FROM reservations r WHERE r.status = 'confirmed'
        AND r.code <> NEW.code AND r.space = NEW.room AND (CAST(strftime('%s', r.date) AS INTEGER) / 60 + r.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', r.date) AS INTEGER) / 60 + r.end_min))
        THEN RAISE(ABORT, 'booking-conflict') END;
    END;

CREATE TRIGGER sc_booking_hold_insert
    BEFORE INSERT ON booking_requests WHEN NEW.status IN ('requested','awaiting_payment','confirmed','payment_review')
    BEGIN SELECT CASE WHEN EXISTS (SELECT 1 FROM spacecloud_blocks b WHERE b.code <> NEW.code
      AND b.room=NEW.room AND b.state IN ('pending','blocking','blocked','releasing','review') AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min))
      THEN RAISE(ABORT,'booking-conflict') END; END;

CREATE TRIGGER sc_booking_hold_update
    BEFORE UPDATE ON booking_requests WHEN NEW.status IN ('requested','awaiting_payment','confirmed','payment_review')
    BEGIN SELECT CASE WHEN EXISTS (SELECT 1 FROM spacecloud_blocks b WHERE b.code <> NEW.code
      AND b.room=NEW.room AND b.state IN ('pending','blocking','blocked','releasing','review') AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min))
      THEN RAISE(ABORT,'booking-conflict') END; END;

CREATE TRIGGER reservation_booking_guard_insert
    BEFORE INSERT ON reservations WHEN NEW.status = 'confirmed' AND NEW.space IN ('r1','r2','r3','r4','r5')
    BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM booking_requests b WHERE b.code <> NEW.code
        AND b.room = NEW.space AND (b.status IN ('awaiting_payment', 'confirmed') OR (b.status = 'requested' AND b.expires_at > datetime('now', '+9 hours'))) AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min))
        THEN RAISE(ABORT, 'booking-conflict') END;
    END;

CREATE TRIGGER reservation_booking_guard_update
    BEFORE UPDATE ON reservations WHEN NEW.status = 'confirmed' AND NEW.space IN ('r1','r2','r3','r4','r5')
    BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM booking_requests b WHERE b.code <> NEW.code
        AND b.room = NEW.space AND (b.status IN ('awaiting_payment', 'confirmed') OR (b.status = 'requested' AND b.expires_at > datetime('now', '+9 hours'))) AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min))
        THEN RAISE(ABORT, 'booking-conflict') END;
    END;

CREATE TRIGGER sc_website_hold_insert BEFORE INSERT ON spacecloud_blocks
    WHEN EXISTS(SELECT 1 FROM booking_requests own WHERE own.code=NEW.code)
      AND NOT EXISTS(SELECT 1 FROM spacecloud_blocks own_hold WHERE own_hold.code=NEW.code)
    BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM spacecloud_blocks s WHERE s.code<>NEW.code
      AND s.room=NEW.room AND s.state IN ('pending','blocking','blocked','releasing','review') AND (CAST(strftime('%s', s.date) AS INTEGER) / 60 + s.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', s.date) AS INTEGER) / 60 + s.end_min)) OR EXISTS(
      SELECT 1 FROM booking_requests b WHERE b.code<>NEW.code AND b.room=NEW.room
      AND (b.status IN ('awaiting_payment','confirmed','payment_review') OR
        (b.status='requested' AND b.expires_at>datetime('now','+9 hours'))) AND (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', b.date) AS INTEGER) / 60 + b.end_min)) OR EXISTS(
      SELECT 1 FROM reservations r WHERE r.code<>NEW.code AND r.space=NEW.room AND r.status='confirmed' AND (CAST(strftime('%s', r.date) AS INTEGER) / 60 + r.start_min) < (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.end_min) AND (CAST(strftime('%s', NEW.date) AS INTEGER) / 60 + NEW.start_min) < (CAST(strftime('%s', r.date) AS INTEGER) / 60 + r.end_min))
      THEN RAISE(ABORT,'booking-conflict') END; END;

-- Recreated indexes and triggers must exactly match their pre-migration SQL.
INSERT INTO booking_minimum_migration_state(name, valid)
SELECT 'all guards and indexes restored',
  NOT EXISTS(SELECT 1 FROM booking_minimum_migration_state original
    LEFT JOIN sqlite_schema current ON current.name = original.name
    WHERE original.definition <> '' AND COALESCE(current.sql, '') <> original.definition);

DROP TABLE booking_minimum_migration_state;
