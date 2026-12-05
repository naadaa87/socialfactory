/** PayApp server REST integration. Secrets never leave the server; no automatic SMS. */
import { clean, randomToken, safeEqual, sha256Hex } from './auth.js';
import { payappConfig as merchantConfig, payappPaymentConfig, payappFeedbackConfig, ensurePayappMerchantColumns } from './payapp.js';

const API = 'https://api.payapp.kr/oapi/v2';
const invoiceSales = kind => `FROM (SELECT p.code,p.amount,p.use_date,COALESCE(p.refund_amount,0) AS refund_amount,b.room,CASE
  WHEN length(paid_at)=14 AND paid_at NOT GLOB '*[^0-9]*' THEN datetime(substr(paid_at,1,4)||'-'||substr(paid_at,5,2)||'-'||substr(paid_at,7,2)||' '||substr(paid_at,9,2)||':'||substr(paid_at,11,2)||':'||substr(paid_at,13,2))
  WHEN upper(substr(paid_at,-1))='Z' OR (substr(paid_at,-6,1) IN ('+','-') AND substr(paid_at,-3,1)=':') THEN datetime(paid_at,'+9 hours')
  ELSE datetime(paid_at) END AS paid_kst FROM booking_payapp_requests p LEFT JOIN booking_bundles b ON b.code=p.code
  WHERE p.kind='${kind}' AND p.status IN ('paid','partial_refund','refunded') AND p.paid_at IS NOT NULL) WHERE paid_kst IS NOT NULL`;
export const OFFICE_SALES_FROM = invoiceSales('office');
export const BUNDLE_SALES_FROM = invoiceSales('room_bundle');
const readyDatabases = new WeakMap();
export const PAYAPP_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS booking_payapp_requests (
    code TEXT PRIMARY KEY, kind TEXT NOT NULL, inquiry_id INTEGER, label TEXT NOT NULL,
    amount INTEGER NOT NULL, token TEXT NOT NULL, mul_no TEXT UNIQUE, pay_url TEXT,
    merchant_account TEXT NOT NULL DEFAULT 'blank' CHECK(merchant_account IN ('blank','gu')), merchant_userid TEXT,
    status TEXT NOT NULL DEFAULT 'creating', provider_state TEXT, provider_stamp TEXT,
    paid_at TEXT, use_date TEXT, accepted_at TEXT, consent_version TEXT, refund_amount INTEGER NOT NULL DEFAULT 0, failure TEXT,
    provider_error_code TEXT, provider_error_message TEXT, replaced_for TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')), updated_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS booking_bundles (
    code TEXT PRIMARY KEY, draft_hash TEXT UNIQUE, name TEXT NOT NULL, room TEXT NOT NULL,
    total INTEGER NOT NULL, details TEXT NOT NULL, access_token TEXT NOT NULL, voided INTEGER NOT NULL DEFAULT 0,
    inquiry_id INTEGER,booker_name TEXT,payer_phone TEXT,payer_verified_at TEXT,payer_source TEXT,confirmation_state TEXT NOT NULL DEFAULT 'awaiting_payment',confirmed_at TEXT,confirmation_error TEXT,confirmation_checked_at INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')))`,
  `CREATE TABLE IF NOT EXISTS booking_bundle_sessions (
    bundle_code TEXT NOT NULL,date TEXT NOT NULL,reservation_code TEXT NOT NULL UNIQUE,amount INTEGER NOT NULL CHECK(amount>=0),
    PRIMARY KEY(bundle_code,date))`,
  `CREATE TABLE IF NOT EXISTS booking_bundle_notifications (
    code TEXT PRIMARY KEY,recipient_hash TEXT NOT NULL,last4 TEXT NOT NULL,confirmation_hash TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued',message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),updated_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')))`,
  'CREATE INDEX IF NOT EXISTS idx_booking_payapp_status ON booking_payapp_requests(status, created_at)',
  `CREATE TABLE IF NOT EXISTS booking_payapp_refunds (mul_no TEXT PRIMARY KEY, code TEXT NOT NULL, amount INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')))`
];
export function paymentError(code, message, status = 409) {
  return Object.assign(new Error(message), { code, status });
}
export function validUseDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}
export function payappConfig(env, account) {
  const cfg = merchantConfig(env, account);
  const origin = String(env.PAYAPP_SITE_URL || '').replace(/\/$/, '');
  let validOrigin = false;
  try { const u = new URL(origin); validOrigin = u.protocol === 'https:' && u.origin === origin && !u.username && !u.password; } catch {}
  return { ...cfg, ready: !!(cfg.live && validOrigin), origin, validOrigin };
}
export async function ensurePayappSchema(env) {
  if (!env.DB) throw paymentError('NO_DB', '데이터베이스 연결이 필요합니다.', 503);
  if (!readyDatabases.has(env.DB)) {
    const task=(async()=>{
      await env.DB.batch(PAYAPP_SCHEMA.map(sql=>env.DB.prepare(sql)));
      await ensurePayappMerchantColumns(env, 'booking_payapp_requests');
      const {results}=await env.DB.prepare('PRAGMA table_info(booking_payapp_requests)').all();
      if(!results.some(column=>column.name==='use_date')) {
        try{await env.DB.prepare('ALTER TABLE booking_payapp_requests ADD COLUMN use_date TEXT').run();}
        catch(error){
          const current=(await env.DB.prepare('PRAGMA table_info(booking_payapp_requests)').all()).results || [];
          if(!current.some(column=>column.name==='use_date'))throw error;
        }
      }
      if(!results.some(column=>column.name==='replaced_for')) {
        try{await env.DB.prepare('ALTER TABLE booking_payapp_requests ADD COLUMN replaced_for TEXT').run();}
        catch(error){if(!/duplicate column/i.test(error.message))throw error;}
      }
      for(const name of ['provider_error_code','provider_error_message'])if(!results.some(column=>column.name===name)) {
        try {await env.DB.prepare('ALTER TABLE booking_payapp_requests ADD COLUMN '+name+' TEXT').run();}
        catch(error){if(!/duplicate column/i.test(error.message))throw error;}
      }
      await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_booking_payapp_replaced ON booking_payapp_requests(replaced_for) WHERE replaced_for IS NOT NULL').run();
      await ensureBookingBundleSchema(env);
    })();
    readyDatabases.set(env.DB,task);
    task.catch(()=>readyDatabases.delete(env.DB));
  }
  await readyDatabases.get(env.DB);
}
async function ensureBookingBundleSchema(env) {
  const columns={inquiry_id:'INTEGER',booker_name:'TEXT',payer_phone:'TEXT',payer_verified_at:'TEXT',payer_source:'TEXT',confirmation_state:"TEXT NOT NULL DEFAULT 'awaiting_payment'",confirmed_at:'TEXT',confirmation_error:'TEXT',confirmation_checked_at:'INTEGER'};
  const present=(await env.DB.prepare('PRAGMA table_info(booking_bundles)').all()).results;
  for(const [name,type] of Object.entries(columns))if(!present.some(column=>column.name===name)) {
    try {await env.DB.prepare('ALTER TABLE booking_bundles ADD COLUMN '+name+' '+type).run();}
    catch(error){if(!/duplicate column/i.test(error.message))throw error;}
  }
  await env.DB.batch([
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS booking_bundle_payer_guard BEFORE UPDATE OF payer_phone ON booking_bundles
      WHEN OLD.payer_phone IS NOT NULL AND NEW.payer_phone IS NOT OLD.payer_phone
      BEGIN SELECT RAISE(ABORT,'bundle-payer-immutable'); END`),
    env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS booking_bundle_session_paid_guard BEFORE INSERT ON booking_bundle_sessions
      BEGIN SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
        JOIN json_each(b.details,'$.sessions') d
        WHERE b.code=NEW.bundle_code AND b.voided=0 AND p.kind='room_bundle' AND p.status='paid' AND p.paid_at IS NOT NULL
        AND p.refund_amount=0 AND p.amount=b.total AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=p.code)
        AND json_extract(d.value,'$.date')=NEW.date
        AND json_extract(d.value,'$.amount')=NEW.amount)
        THEN RAISE(ABORT,'bundle-payment-changed') END; END`),
    ...['INSERT','UPDATE'].map(action=>env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS booking_bundle_reservation_${action.toLowerCase()}_guard
      BEFORE ${action} ON reservations WHEN NEW.status='confirmed' AND NEW.space IN ('r1','r2','r3','r4','r5')
      BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM reservations r WHERE r.code<>NEW.code AND r.status='confirmed'
        AND r.space=NEW.space AND (EXISTS(SELECT 1 FROM booking_bundle_sessions s WHERE s.reservation_code=r.code)
          OR EXISTS(SELECT 1 FROM booking_bundle_sessions s WHERE s.reservation_code=NEW.code))
        AND (CAST(strftime('%s',r.date) AS INTEGER)/60+r.start_min)<(CAST(strftime('%s',NEW.date) AS INTEGER)/60+NEW.end_min)
        AND (CAST(strftime('%s',NEW.date) AS INTEGER)/60+NEW.start_min)<(CAST(strftime('%s',r.date) AS INTEGER)/60+r.end_min))
        THEN RAISE(ABORT,'booking-conflict') END; END`))
  ]);
}
const stamp = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace(/\D/g, '');
export function validPayappUrl(value) {
  try { const u = new URL(value); return u.protocol === 'https:' && !u.username && !u.password && (u.hostname === 'payapp.kr' || u.hostname.endsWith('.payapp.kr')); } catch { return false; }
}
export function checkoutUrl(env,row) {
  const cfg = payappConfig(env);
  if (!cfg.validOrigin) throw paymentError('PAYAPP_NOT_CONFIGURED', '정식 HTTPS 홈페이지 주소를 확인해 주세요.', 503);
  return cfg.origin + '/booking-status?code=' + encodeURIComponent(row.code) + '&t=' + encodeURIComponent(row.token);
}
const providerFailureMessages=Object.freeze({
  '20020':'페이앱 결제요청 정보를 확인해 주세요.',
  '30051':'페이앱 판매자 계정의 결제 이용 상태를 확인해 주세요.',
  '30052':'페이앱 거래금액을 확인해 주세요.',
  '30053':'페이앱 API 요청을 처리하지 못했습니다. 판매자 결제내역을 확인해 주세요.',
  '40018':'결제요청 수신 휴대전화번호를 확인해 주세요.',
  '50054':'페이앱 최소 결제요청 금액을 확인해 주세요.',
  '70001':'페이앱 HTTPS 연동 주소를 확인해 주세요.',
  '70010':'페이앱 판매자 아이디와 연동 KEY 설정을 확인해 주세요.',
  '70020':'페이앱 결제요청 파라미터를 확인해 주세요.',
  '70040':'페이앱 연동 요청 종류를 확인해 주세요.',
  '70060':'페이앱 판매자 계정의 결제 권한과 이용 상태를 확인해 주세요.',
  '70080':'페이앱 결제통보 응답 연결을 확인해 주세요.'
});
export function payappProviderFailure(value) {
  const text=typeof value==='string'?value.trim():'';
  const code=/^[0-9]{5}$/.test(text)?text:null;
  return {code,message:providerFailureMessages[code] || '페이앱에서 결제요청을 거절했습니다. 판매자 결제내역을 확인해 주세요.'};
}
async function callPayapp(env, fields, cfg = payappConfig(env), requireLive = true) {
  if (!(requireLive ? cfg.ready : cfg.configured)) throw paymentError('PAYAPP_NOT_CONFIGURED', '페이앱 연결 설정을 먼저 완료해 주세요.', 503);
  const requestdate = stamp();
  const form = new URLSearchParams({ ...fields, userid: cfg.userid, linkkey: cfg.linkkey, requestdate,
    hash: await sha256Hex(cfg.userid + requestdate + cfg.requestkey) });
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetch(API, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, body: form, signal: controller.signal });
    if (!response.ok) throw paymentError('PAYAPP_UNCERTAIN', '페이앱 응답을 확인하지 못했습니다. 관리자 결제내역을 확인해 주세요.', 502);
    const text = await response.text();
    if (text.length > 65536) throw paymentError('PAYAPP_UNCERTAIN', '페이앱 응답을 확인하지 못했습니다.', 502);
    const result = Object.fromEntries(new URLSearchParams(text));
    if (result.state === '0') {
      // Provider prose may echo request values or credentials. Keep only a
      // normalized code and our own fixed safe wording, never errorMessage.
      const provider=payappProviderFailure(result.errno);
      throw Object.assign(paymentError('PAYAPP_REJECTED', '페이앱 요청이 거절되었습니다. 판매자 설정과 결제내역을 확인해 주세요.', 502),
        {providerCode:provider.code,providerMessage:provider.message});
    }
    if (result.state !== '1') throw paymentError('PAYAPP_UNCERTAIN', '페이앱 응답 형식을 확인하지 못했습니다. 판매자 결제내역을 확인해 주세요.', 502);
    return result;
  } catch (error) {
    if (error.code) throw error;
    throw paymentError('PAYAPP_UNCERTAIN', '페이앱 처리 결과를 확인하지 못했습니다. 중복 발급 전에 판매자 결제내역을 확인해 주세요.', 502);
  } finally { clearTimeout(timer); }
}
// A retry always retains the original invoice, even while the new account is not ready.
function existingPayment(env, row, {amount, kind, use_date}) {
  if (row.amount !== amount || row.kind !== kind || (kind === 'office' && row.use_date !== use_date)) throw paymentError('PAYMENT_MISMATCH', '이미 생성한 청구 내용과 다릅니다. 기존 결제내역을 확인해 주세요.');
  if (row.mul_no && validPayappUrl(row.pay_url) && ['requested','pending','paid'].includes(row.status)) return { id: row.mul_no, url: checkoutUrl(env,row) };
  throw paymentError('PAYAPP_REVIEW', '이미 결제요청을 처리한 기록이 있습니다. 페이앱 판매자 결제내역을 확인해 주세요.');
}
export async function createPayment(env, { code, kind, label, amount, phone, email = '', inquiry_id = null, use_date = null }) {
  await ensurePayappSchema(env);
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(code) || !['room','office','room_bundle'].includes(kind) || !Number.isSafeInteger(amount) || amount < 1000 || amount > 100000000 || !/^0\d{8,10}$/.test(phone.replace(/\D/g, '')))
    throw paymentError('INVALID_PAYMENT', '청구금액과 연락처를 확인해 주세요.', 400);
  if (kind === 'office' && !validUseDate(use_date)) throw paymentError('INVALID_USE_DATE', '이용 시작일을 확인해 주세요.', 400);
  const useDate = kind === 'office' ? use_date : null;
  const existing = await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(code).first();
  if (existing) return existingPayment(env, existing, {amount, kind, use_date:useDate});
  const cfg = payappConfig(env);
  if (!cfg.ready) throw paymentError('PAYAPP_NOT_CONFIGURED', '페이앱 연결 설정을 먼저 완료해 주세요.', 503);
  const token = randomToken(32);
  await env.DB.prepare(`INSERT OR IGNORE INTO booking_payapp_requests (code,kind,inquiry_id,label,amount,token,merchant_account,merchant_userid,use_date)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9 WHERE ?2<>'room_bundle' OR EXISTS (
      SELECT 1 FROM booking_bundles WHERE code=?1 AND voided=0)`)
    .bind(code, kind, inquiry_id, clean(label, 80), amount, token, cfg.account, cfg.userid, useDate).run();
  let row = await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(code).first();
  if (!row) throw paymentError('BUNDLE_CLOSED', '이 결제 링크는 사용할 수 없습니다.');
  if (row.token !== token) return existingPayment(env, row, {amount, kind, use_date:useDate});
  try {
    const result = await callPayapp(env, { cmd: 'payrequest', goodname: row.label, price: String(amount), recvphone: phone.replace(/\D/g, ''),
      recvemail: email, reqaddr: '0', feedbackurl: cfg.origin + '/api/booking/payapp-feedback', var1: code, var2: token,
      smsuse: 'n', checkretry: 'y', openpaytype: 'card,kakaopay,naverpay,applepay,tosspay,rbank',
      returnurl: cfg.origin + '/booking-status?code=' + encodeURIComponent(code) + '&t=' + encodeURIComponent(token) }, cfg);
    if (!/^\d+$/.test(result.mul_no || '') || !validPayappUrl(result.payurl)) throw paymentError('PAYAPP_UNCERTAIN', '결제요청 결과 확인이 필요합니다.', 502);
    if (row.mul_no && row.mul_no !== result.mul_no) throw paymentError('PAYAPP_UNCERTAIN', '결제번호 확인이 필요합니다.', 502);
    await env.DB.prepare("UPDATE booking_payapp_requests SET mul_no=COALESCE(mul_no,?1),pay_url=?2,status=CASE WHEN status='creating' THEN 'requested' ELSE status END,updated_at=datetime('now','+9 hours') WHERE code=?3 AND (mul_no IS NULL OR mul_no=?1)")
      .bind(result.mul_no, result.payurl, code).run();
    row = await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(code).first();
    if (row.mul_no !== result.mul_no) throw paymentError('PAYAPP_UNCERTAIN', '결제번호 확인이 필요합니다.', 502);
    return { id: result.mul_no, url: checkoutUrl(env,row) };
  } catch (error) {
    const provider=error.code==='PAYAPP_REJECTED'?payappProviderFailure(error.providerCode):{code:null,message:null};
    await env.DB.prepare(`UPDATE booking_payapp_requests SET status=CASE WHEN status='creating' THEN ?3 ELSE status END,
      failure=?1,provider_error_code=?4,provider_error_message=?5,updated_at=datetime('now','+9 hours') WHERE code=?2`)
      .bind(error.code || 'PAYAPP_UNCERTAIN', code,error.code==='PAYAPP_REJECTED'?'failed':'review',provider.code,provider.message).run();
    throw error;
  }
}
export function createBookingPayment(env, { booking }) {
  const label=`소셜팩토리 ${booking.room.replace('r','')}번룸 ${booking.date}${booking.laptop_fee?' · 노트북 1대':''}`;
  return createPayment(env, { code: booking.code, kind: 'room', label, amount: booking.amount, phone: booking.phone, email: booking.email || '' });
}
export async function cancelBookingPayment(env, { booking, memo = '예약 신청 취소' }) {
  await ensurePayappSchema(env);
  const row = await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(booking.code).first();
  if (!row) return { ok: true };
  if (row.status === 'cancelled') return { ok: true };
  if (row.status === 'failed' && !row.mul_no) {
    await env.DB.prepare("UPDATE booking_payapp_requests SET status='cancelled',updated_at=datetime('now','+9 hours') WHERE code=?1 AND status='failed' AND mul_no IS NULL").bind(row.code).run();
    return {ok:true};
  }
  if (!row.mul_no || ['paid','refunded','partial_refund','review'].includes(row.status)) throw paymentError('PAYAPP_REVIEW', '페이앱 결제내역을 확인해야 합니다. 시간은 계속 확보됩니다.');
  const cfg = payappPaymentConfig(env, row);
  await callPayapp(env, { cmd: 'paycancel', mul_no: row.mul_no, cancelmemo: memo, cancelmode: 'ready', partcancel: '0' }, cfg, false);
  await env.DB.prepare("UPDATE booking_payapp_requests SET status='cancelled',updated_at=datetime('now','+9 hours') WHERE (code=?1 OR replaced_for=?1) AND token=?2 AND status IN ('creating','requested','pending','cancelled')").bind(row.code,row.token).run();
  const latest = await env.DB.prepare('SELECT status FROM booking_payapp_requests WHERE (code=?1 OR replaced_for=?1) AND token=?2').bind(row.code,row.token).first();
  if (latest.status !== 'cancelled') throw paymentError('PAYAPP_REVIEW', '결제 상태가 변경되었습니다. 판매자 내역을 확인해 주세요.');
  return { ok: true };
}
export function parseProviderTime(value) {
  if (!/^\d{14}$/.test(value || '')) return null;
  const v = value.slice(0,4)+'-'+value.slice(4,6)+'-'+value.slice(6,8)+'T'+value.slice(8,10)+':'+value.slice(10,12)+':'+value.slice(12,14)+'+09:00';
  const n = Date.parse(v);
  return Number.isFinite(n) && new Date(n + 9 * 3600e3).toISOString().slice(0,19).replace(/\D/g,'') === value ? n : null;
}
const providerNumber = /^\d{1,30}$/;
export const isBookingPartialFeedback = fields => ['70','71'].includes(fields.pay_state);

export async function findBookingPartialInvoice(env, fields) {
  if (!isBookingPartialFeedback(fields) || !providerNumber.test(fields.orig_mul_no || '')) return null;
  return env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE mul_no=?1').bind(fields.orig_mul_no).first();
}
const missingIdentity = value => value === undefined || value === '';

export async function validateFeedback(env, fields) {
  const cfg = await payappFeedbackConfig(env, fields);
  if (!cfg) throw paymentError('INVALID_FEEDBACK','결제통보 인증 실패',403);
  await ensurePayappSchema(env);
  const partial = isBookingPartialFeedback(fields);
  const matchOriginal = partial && (missingIdentity(fields.var1) || missingIdentity(fields.var2));
  const row = matchOriginal ? await findBookingPartialInvoice(env, fields)
    : await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE (code=?1 OR replaced_for=?1) AND token=?2')
      .bind(partial ? (fields.var1 || '') : clean(fields.var1,64),String(fields.var2 || '')).first();
  if (!row) throw paymentError('INVALID_FEEDBACK','결제요청 연결 실패',403);
  // A partial notice without the original custom fields can only resolve an
  // already paid, current invoice pinned to the authenticated issuer.
  if (matchOriginal) {
    if (row.replaced_for || !row.merchant_userid || !row.paid_at || !['paid','partial_refund','refunded'].includes(row.status)
        || (!missingIdentity(fields.var1) && fields.var1 !== row.code)
        || (!missingIdentity(fields.var2) && !safeEqual(fields.var2,row.token)))
      throw paymentError('INVALID_FEEDBACK','원거래 확인이 필요합니다.',403);
  } else if (!safeEqual(fields.var2 || '',row.token)) {
    throw paymentError('INVALID_FEEDBACK','결제요청 연결 실패',403);
  }
  const owner = payappPaymentConfig(env, row);
  if (!owner.configured || cfg.account !== owner.account || !safeEqual(cfg.userid, owner.userid))
    throw paymentError('INVALID_FEEDBACK','결제 판매자 불일치',403);
  const id = partial ? fields.orig_mul_no : fields.mul_no;
  const expected = partial ? fields.orig_price : fields.price;
  if (!providerNumber.test(id || '') || (row.mul_no && row.mul_no !== id) || !/^\d+$/.test(expected || '') || Number(expected) !== row.amount)
    throw paymentError('INVALID_FEEDBACK','결제번호 또는 금액 불일치',403);
  if (partial && (!row.mul_no || !/^[1-9]\d{0,29}$/.test(fields.mul_no || '') || fields.mul_no === id
      || !/^\d+$/.test(fields.price || '') || Number(fields.price) <= 0 || Number(fields.price) > row.amount))
    throw paymentError('INVALID_FEEDBACK','부분취소 번호 또는 금액 오류',403);
  const state = { '1':'pending','4':'paid','8':'cancelled','32':'cancelled','9':'refunded','64':'refunded','10':'pending','70':'refund_pending','71':'refund_pending' }[fields.pay_state];
  if (!state) throw paymentError('UNSUPPORTED_FEEDBACK','확인되지 않은 결제상태',400);
  return { row, event: { code: row.code, id, state, paid_at: fields.pay_date || null, refund_amount: partial ? Number(fields.price) : state === 'refunded' ? row.amount : 0 },
    fields, stale: !!(row.provider_stamp && fields.responsedate < row.provider_stamp) };
}
export async function recordFeedback(env, { row, event, fields }) {
  const status = event.state === 'refund_pending' ? 'partial_refund' : event.state;
  await env.DB.prepare(`UPDATE booking_payapp_requests SET mul_no=COALESCE(mul_no,?1),status=CASE
      WHEN ?2='pending' AND status IN ('paid','cancelled','refunded','partial_refund','review') THEN status
      WHEN ?2='paid' AND status IN ('refunded','partial_refund') THEN status
      WHEN ?2='paid' AND status='cancelled' THEN 'review'
      WHEN ?2='partial_refund' AND status='refunded' THEN status
      WHEN ?2 IN ('pending','cancelled') AND provider_stamp > ?4 THEN status
      ELSE ?2 END,
    provider_state=CASE WHEN provider_stamp > ?4 THEN provider_state ELSE ?3 END,
    provider_stamp=MAX(COALESCE(provider_stamp,''),?4),
    paid_at=COALESCE(paid_at,?5),refund_amount=MAX(refund_amount,?6),updated_at=datetime('now','+9 hours') WHERE (code=?7 OR replaced_for=?7) AND token=?8`)
    .bind(event.id,status,fields.pay_state,fields.responsedate,normalizePayappDate(event.paid_at),event.refund_amount,row.code,row.token).run();
}
export function normalizePayappDate(value) {
  if (!value) return null;
  if (parseProviderTime(value) !== null) return value.slice(0,4)+'-'+value.slice(4,6)+'-'+value.slice(6,8)+' '+value.slice(8,10)+':'+value.slice(10,12)+':'+value.slice(12,14);
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value : null;
}
/** Provider partial-cancellation transaction IDs make repeated notifications idempotent. */
export async function accumulateRefund(env, notification) {
  if(notification.event.state!=='refund_pending') return;
  const {fields,row,event}=notification;
  if(!/^\d+$/.test(fields.mul_no || '')) throw paymentError('INVALID_FEEDBACK','부분취소번호 오류',403);
  await env.DB.prepare(`INSERT OR IGNORE INTO booking_payapp_refunds (mul_no,code,amount)
    SELECT ?1,?2,?3 WHERE COALESCE((SELECT SUM(amount) FROM booking_payapp_refunds WHERE code=?2),0)+?3 <= ?4`)
    .bind(fields.mul_no,row.code,Number(fields.price),row.amount).run();
  const refund=await env.DB.prepare('SELECT code,amount FROM booking_payapp_refunds WHERE mul_no=?1').bind(fields.mul_no).first();
  if(!refund || refund.code!==row.code || refund.amount!==Number(fields.price)) throw paymentError('INVALID_FEEDBACK','부분취소 내역 불일치',403);
  const total=await env.DB.prepare('SELECT SUM(amount) AS amount FROM booking_payapp_refunds WHERE code=?1').bind(row.code).first();
  if(Number(total.amount)>row.amount) throw paymentError('INVALID_FEEDBACK','부분취소 합계 오류',403);
  event.refund_amount=Number(total.amount);
}

// Namespaced public helper for production revenue integration.
export const ensureBookingPayappSchema=ensurePayappSchema;
