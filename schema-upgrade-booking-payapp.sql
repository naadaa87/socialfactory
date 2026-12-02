-- 페이앱 승인 후 청구 및 부분취소 원장 (기존 주문 보존)
CREATE TABLE IF NOT EXISTS booking_payapp_requests (
    code TEXT PRIMARY KEY, kind TEXT NOT NULL, inquiry_id INTEGER, label TEXT NOT NULL,
    amount INTEGER NOT NULL, token TEXT NOT NULL, mul_no TEXT UNIQUE, pay_url TEXT,
    merchant_account TEXT NOT NULL DEFAULT 'blank' CHECK(merchant_account IN ('blank','gu')), merchant_userid TEXT,
    status TEXT NOT NULL DEFAULT 'creating', provider_state TEXT, provider_stamp TEXT,
    paid_at TEXT, use_date TEXT, accepted_at TEXT, consent_version TEXT, refund_amount INTEGER NOT NULL DEFAULT 0, failure TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')), updated_at TEXT);

-- 일정별 명세를 하나의 페이앱 청구로 연결합니다.
CREATE TABLE IF NOT EXISTS booking_bundles (
    code TEXT PRIMARY KEY, draft_hash TEXT UNIQUE, name TEXT NOT NULL, room TEXT NOT NULL,
    total INTEGER NOT NULL, details TEXT NOT NULL, access_token TEXT NOT NULL, voided INTEGER NOT NULL DEFAULT 0,
    inquiry_id INTEGER,booker_name TEXT,payer_phone TEXT,payer_verified_at TEXT,payer_source TEXT,confirmation_state TEXT NOT NULL DEFAULT 'awaiting_payment',confirmed_at TEXT,confirmation_error TEXT,confirmation_checked_at INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')));

CREATE INDEX IF NOT EXISTS idx_booking_payapp_status ON booking_payapp_requests(status, created_at);

CREATE TABLE IF NOT EXISTS booking_payapp_refunds (mul_no TEXT PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')));

-- Multi-date invoice allocations and its one-time customer confirmation outbox.
CREATE TABLE IF NOT EXISTS booking_bundle_sessions (bundle_code TEXT NOT NULL,date TEXT NOT NULL,reservation_code TEXT NOT NULL UNIQUE,amount INTEGER NOT NULL CHECK(amount>=0),PRIMARY KEY(bundle_code,date));
CREATE TABLE IF NOT EXISTS booking_bundle_notifications (code TEXT PRIMARY KEY,recipient_hash TEXT NOT NULL,last4 TEXT NOT NULL,confirmation_hash TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',message_id TEXT,created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),updated_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')));

-- 기존 사무실 청구의 use_date 칸은 서버가 첫 요청 시 자동 추가합니다.
-- 수동 변경은 PRAGMA table_info(booking_payapp_requests)에서 칸이 없는 경우에만 한 번 실행합니다:
-- ALTER TABLE booking_payapp_requests ADD COLUMN use_date TEXT;
-- 기존 이용 시작일은 추정하지 않고 관리자 청구 내역에서 확인해 입력합니다.
