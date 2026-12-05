import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { BOOKING_SCHEMA } from '../functions/_lib/booking-schema.js';
import { SYNC_SCHEMA } from '../functions/_lib/booking-spacecloud-sync.js';

const schema = readFileSync(new URL('../schema.sql', import.meta.url), 'utf8');
const migration = readFileSync(new URL('../schema-upgrade-booking-minimum.sql', import.meta.url), 'utf8');
const bookingIndex = 'CREATE INDEX IF NOT EXISTS idx_booking_date';

// Deployed schema predates current fresh-install schema. Columns added by
// ensureBookingSchema are appended in production even when placed inline today.
const oldBookingSchema = `CREATE TABLE booking_requests (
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
    paid_at TEXT, refund_amount INTEGER NOT NULL DEFAULT 0, memo TEXT, payment_expires_at TEXT, expiry_requested_at TEXT,
    reissued_from TEXT, laptop_fee INTEGER NOT NULL DEFAULT 0, options_json TEXT NOT NULL DEFAULT '[]',
    payment_link_mode TEXT NOT NULL DEFAULT 'automatic' CHECK(payment_link_mode IN ('automatic','direct')),
    CHECK(start_min >= 0 AND start_min < 1440 AND start_min % 30 = 0),
    CHECK(end_min > start_min AND end_min - start_min BETWEEN 120 AND 1440 AND end_min % 30 = 0),
    CHECK(people > 0 AND amount >= 0)
  );`;

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const start = schema.indexOf('CREATE TABLE IF NOT EXISTS booking_requests (');
  const end = schema.indexOf(bookingIndex, start);
  assert(start >= 0 && end > start);
  db.exec(schema.slice(0, start) + oldBookingSchema + '\n' + schema.slice(end));
  for (const statement of [...BOOKING_SCHEMA, ...SYNC_SCHEMA]) db.exec(statement);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_reissued_from ON booking_requests(reissued_from)');
  return db;
}

function migrate(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(migration);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function addBooking(db, { id = null, code, room = 'r1', start = 600, end = 720, status = 'confirmed' }) {
  db.prepare(`INSERT INTO booking_requests(
    id, code, submission_id, fingerprint, room, date, start_min, end_min,
    people, customer_name, phone, purpose, amount, consent, notice_version, status
  ) VALUES (?, ?, ?, 'test', ?, '2030-06-01', ?, ?, 4, 'test', '01000000000', 'meeting', 42000, 1, 'test', ?)`)
    .run(id, code, 'submission-' + code, room, start, end, status);
}

function addHold(db, code, start, end) {
  db.prepare(`INSERT INTO spacecloud_blocks (
    code, room, date, start_min, end_min, marker, access_token, state, created_at, updated_at
  ) VALUES (?, 'r1', '2030-06-01', ?, ?, ?, 'test', 'blocked', 100, 200)`)
    .run(code, start, end, 'SFWEB:' + code);
}

function snapshot(db) {
  return {
    bookings: db.prepare('SELECT * FROM booking_requests ORDER BY id').all(),
    holds: db.prepare('SELECT * FROM spacecloud_blocks ORDER BY code').all(),
    payments: db.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all(),
    schemaObjects: db.prepare(`SELECT type, name, sql FROM sqlite_schema
      WHERE type IN ('trigger','index') ORDER BY name`).all(),
    highWaterMark: db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'booking_requests'").get().seq
  };
}

test('production migration preserves existing booking IDs, columns, payment history, guards and sequence', t => {
  const db = database(t);
  addBooking(db, {id: 4, code: 'B-existing'});
  addBooking(db, {id: 9, code: 'B-reissued', room: 'r2'});
  addBooking(db, {id: 20, code: 'B-deleted', room: 'r3'});
  db.exec("DELETE FROM booking_requests WHERE code = 'B-deleted'");
  db.exec(`UPDATE booking_requests SET
    updated_at='2030-05-01 12:00:00', email='test@example.com', company='test',
    requests='test note', ip_hash='test hash', expires_at='2030-05-03 12:00:00',
    approved_at='2030-05-02 12:00:00', external_checked_at='2030-05-02 12:00:00',
    payment_status='refund_pending', payment_id='309', payment_url='https://payapp.kr/test',
    paid_at='2030-05-02 12:30:00', refund_amount=5000, memo='partial refund',
    payment_expires_at='2030-05-04 12:00:00', expiry_requested_at='2030-05-04 12:00:00',
    reissued_from='B-original', laptop_fee=10000, options_json='["microphone"]',
    payment_link_mode='direct' WHERE code = 'B-reissued'`);
  addHold(db, 'B-existing', 600, 720);
  db.exec(`INSERT INTO booking_payapp_requests (code,kind,mul_no,label,amount,token,status,refund_amount)
    VALUES ('B-reissued','room','309','test',42000,'private-provider-token','partial_refund',5000)`);
  const before = snapshot(db);
  assert.equal(before.highWaterMark, 20);
  assert.throws(() => addBooking(db, {code: 'B-too-short-before', room: 'r5', end: 660}), /CHECK constraint failed/);

  migrate(db);
  assert.deepEqual(snapshot(db), before);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('booking_requests_one_hour', 'booking_minimum_migration_state')").all(), []);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');

  assert.throws(() => addBooking(db, {code: 'B-overlap', start: 660, end: 720}), /booking-conflict/);
  assert.throws(() => addBooking(db, {code: 'B-thirty-minutes', room: 'r5', end: 630}), /CHECK constraint failed/);
  assert.throws(() => addBooking(db, {code: 'B-nonaligned', room: 'r5', end: 675}), /CHECK constraint failed/);
  addBooking(db, {code: 'B-one-hour', room: 'r5', start: 630, end: 690});
  assert.equal(db.prepare("SELECT id FROM booking_requests WHERE code = 'B-one-hour'").get().id, 21);

  const once = snapshot(db);
  migrate(db);
  assert.deepEqual(snapshot(db), once);
});

test('migration refuses new FK dependencies and leaves the source untouched', t => {
  const db = database(t);
  addBooking(db, {code: 'B-existing'});
  db.exec(`CREATE TABLE future_notes(code TEXT NOT NULL REFERENCES booking_requests(code) ON DELETE CASCADE);
    INSERT INTO future_notes VALUES ('B-existing');`);
  const before = snapshot(db);
  assert.throws(() => migrate(db), /CHECK constraint failed/);
  assert.deepEqual(snapshot(db), before);
  assert.equal(db.prepare('SELECT code FROM future_notes').get().code, 'B-existing');
});

test('failed restoration of a changed booking guard rolls back the entire table replacement', t => {
  const db = database(t);
  addBooking(db, {code: 'B-existing'});
  db.exec(`DROP TRIGGER reservation_booking_guard_update;
    CREATE TRIGGER reservation_booking_guard_update BEFORE UPDATE ON reservations BEGIN SELECT 1; END;`);
  const before = snapshot(db);
  assert.throws(() => migrate(db), /CHECK constraint failed/);
  assert.deepEqual(snapshot(db), before);
  assert.throws(() => addBooking(db, {code: 'B-short', room: 'r5', end: 660}), /CHECK constraint failed/);
});
