import { addDaysIso, isIsoDate } from './admin.js';
import { clean, phoneDigits, randomToken, sha256Hex } from './auth.js';
import { BOOKING_RATES, bookingCalendarRows, bookingIntervalsOverlap, calculateBookingAmount } from './booking.js';
import { LAPTOP_FEE } from './booking-checkout.js';
import { cancelBookingPayment, checkoutUrl, createPayment, payappConfig, paymentError } from './booking-payapp.js';
import { parsePublicAvailability, readPublicAvailabilityMonth } from '../../integrations/spacecloud-worker/public-availability.mjs';
import {syncEnabled} from './booking-spacecloud-sync.js';
import {bookingHoldScope} from './booking-hold-scope.js';

const MAX_DATES = 31;
const DATE_MESSAGE = '현재 이후부터 1년 이내의 이용일을 중복 없이 최대 31개 선택해 주세요.';

const startTime = (date, minutes) => Date.parse(date + 'T00:00:00+09:00') + minutes * 60000;
const timeLabel = minutes => String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');

export function quoteBookingBundle(body, now = Date.now()) {
  const invalid = message => paymentError('INVALID_BUNDLE', message, 400);
  const { room, dates, start_min, end_min, people, laptop, speaker = false, microphone = speaker, mirror = false, cafe_amount = 0 } = body || {};
  if (typeof room !== 'string' || !Object.hasOwn(BOOKING_RATES.rooms, room)) throw invalid('이용할 방을 선택해 주세요.');
  if (!Array.isArray(dates) || !dates.length || dates.length > MAX_DATES || new Set(dates).size !== dates.length) throw invalid(DATE_MESSAGE);
  const today = new Date(now + 9 * 3600000).toISOString().slice(0, 10);
  if (!dates.every(date => isIsoDate(date) && date >= today && date <= addDaysIso(today, 365))) throw invalid(DATE_MESSAGE);
  if (![start_min, end_min].every(value => Number.isInteger(value) && value % 30 === 0)
      || start_min < 0 || end_min > 1440 || end_min - start_min < BOOKING_RATES.min_minutes) {
    throw invalid('같은 날 안에서 30분 단위로 최소 1시간을 선택해 주세요.');
  }
  if (!Number.isInteger(people) || people < 1 || people > BOOKING_RATES.rooms[room].max) {
    throw invalid(`이 방은 최대 ${BOOKING_RATES.rooms[room].max}명까지 이용할 수 있습니다.`);
  }
  if (![laptop,speaker,microphone,mirror].every(value => typeof value === 'boolean')
      || !Number.isInteger(cafe_amount) || cafe_amount < 0 || cafe_amount > 10000000) throw invalid('옵션과 음료·다과 금액을 확인해 주세요.');
  const options = [
    ...(laptop ? [{ label:'노트북 1대', fee:LAPTOP_FEE }] : []),
    ...(microphone ? [{ label:'마이크 대여', fee:0 }] : []),
    ...(mirror ? [{ label:'전신거울 대여', fee:0 }] : []),
    ...(cafe_amount ? [{ label:'음료·다과', fee:cafe_amount }] : [])
  ];
  const optionFee = options.reduce((sum,option)=>sum+option.fee,0);

  const sessions = [...dates].sort().map(date => ({
    date,
    amount: calculateBookingAmount({ room, date, start_min, end_min }) + optionFee
  }));
  if (startTime(sessions[0].date, start_min) <= now) throw invalid(DATE_MESSAGE);
  const first = sessions[0].date;
  const roomName = `소셜팩토리 건대 ${room.slice(1)}번룸`;
  const dateList = sessions.map(({date}) => `${Number(date.slice(5,7))}/${Number(date.slice(8))}`).join('·');
  const details = `${roomName} ${dateList} ${timeLabel(start_min)}–${timeLabel(end_min)} ${people}명${laptop ? ' · 노트북' : ''}`;
  const label = details.length <= 80 ? details : `${roomName} · ${first}부터 ${sessions.length}회 대관`;
  const total = sessions.reduce((sum, row) => sum + row.amount, 0);
  if (total > 100000000) throw invalid('페이앱 청구 한도인 1억원 이하로 금액을 확인해 주세요.');
  return { room, start_min, end_min, people, options, label, sessions, total };
}

export const bookingBundleOpen = (bundle, now = Date.now()) => startTime(bundle.sessions[0].date, bundle.start_min) > now;

export async function checkBookingBundle(env, bundle) {
  const { room, sessions, start_min, end_min } = bundle;
  const from = addDaysIso(sessions[0].date, -1), to = sessions.at(-1).date;
  const months = new Map();
  for (const { date } of sessions) months.set(date.slice(0, 7), date);
  const [calendar, live] = await Promise.all([
    bookingCalendarRows(env, room, from, to, { from, to, cacheOnly:true }),
    Promise.all([...months].map(async ([month, date]) => {
      try { return [month, await readPublicAvailabilityMonth({ room, date })]; }
      catch { return [month, null]; }
    }))
  ]);

  const snapshots = new Map(live);
  const scope=row=>syncEnabled(env)?bookingHoldScope(row):row;
  return sessions.map(session => {
    const { date } = session;
    const interval = scope({ date, start_min, end_min });
    if (calendar.local.some(row => bookingIntervalsOverlap(interval, scope(row)))) return { ...session, availability:'admin_conflict' };
    if (calendar.remote.some(row => bookingIntervalsOverlap(interval, scope(row)))) return { ...session, availability:'spacecloud_conflict' };
    try {
      const access = parsePublicAvailability(snapshots.get(date.slice(0, 7)), { room, date });
      const hours = access.hours.slice(Math.floor(start_min / 60), Math.ceil(end_min / 60));
      const free = access.day_available && hours.every(Boolean);
      return { ...session, availability:free ? 'available' : 'spacecloud_conflict' };
    } catch {
      return { ...session, availability:'unverified' };
    }
  });
}

export async function getBookingBundle(env, code) {
  const row = await env.DB.prepare('SELECT details,access_token,voided,booker_name,payer_phone,confirmation_state,confirmed_at FROM booking_bundles WHERE code=?1').bind(code).first();
  return row ? { bundle:JSON.parse(row.details), token:row.access_token, voided:!!row.voided, has_booker_name:!!row.booker_name, has_payer_phone:!!row.payer_phone, confirmation_state:row.confirmation_state, confirmed_at:row.confirmed_at } : null;
}

export async function listBookingBundles(env,{code=null}={}) {
  const { results } = await env.DB.prepare(`SELECT b.code,b.name,b.booker_name,b.total,b.created_at,b.details,b.access_token,b.voided,
    p.status,p.refund_amount,p.mul_no,p.paid_at,p.merchant_account,b.payer_phone,b.payer_verified_at,b.payer_source,b.confirmation_state,b.confirmed_at,b.confirmation_error,
    (SELECT COUNT(*) FROM booking_bundle_sessions s WHERE s.bundle_code=b.code) AS registered_sessions,
    (SELECT COUNT(DISTINCT s.reservation_code) FROM booking_bundle_sessions s JOIN spacecloud_admin_links l ON l.reservation_code=s.reservation_code AND l.desired=1
      JOIN spacecloud_blocks x ON x.code=l.sync_code WHERE s.bundle_code=b.code AND x.state='blocked' AND x.cancel_requested=0 AND x.verified_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM spacecloud_admin_links old JOIN spacecloud_blocks old_block ON old_block.code=old.sync_code
        WHERE old.reservation_code=s.reservation_code AND (old_block.state='review' OR (old.desired=0 AND old_block.state NOT IN ('released','conflict'))))) AS verified_sessions,
    n.state AS notification_state,n.message_id AS notification_message_id FROM booking_bundles b
    LEFT JOIN booking_payapp_requests p ON p.code=b.code LEFT JOIN booking_bundle_notifications n ON n.code=b.code WHERE (?1 IS NULL OR b.code=?1) ORDER BY b.created_at DESC,b.code DESC LIMIT 50`).bind(code).all();
  return (results || []).map(row => {
    const bundle = JSON.parse(row.details);
    const state = row.voided ? 'cancelled' : row.status || 'awaiting_payer';
    const expired = ['awaiting_payer','requested','pending'].includes(state) && !bookingBundleOpen(bundle);
    return { code:row.code, name:row.booker_name || row.name, total:row.total, created_at:row.created_at,
      bundle, status:expired ? 'expired' : state, refund_amount:row.refund_amount || 0,
      mul_no:row.mul_no||null,paid_at:row.paid_at||null,seller_name:(row.merchant_account||payappConfig(env).account)==='gu'?'주식회사 지유공간개발':'주식회사 블랭크',
      confirmation_state:row.confirmation_state==='awaiting_payment' && state==='paid'?'paid':row.confirmation_state,confirmed_at:row.confirmed_at||null,confirmation_error:row.confirmation_error||null,
      registered_sessions:Number(row.registered_sessions)||0,verified_sessions:Number(row.verified_sessions)||0,
      payer_last4:row.payer_phone?.slice(-4)||null,payer_verified:!!row.payer_verified_at,payer_source:row.payer_source||null,
      notification_state:row.notification_state||null,notification_message_id:row.notification_message_id||null,
      url:!expired && ['awaiting_payer','requested','pending','paid'].includes(state)
        ? checkoutUrl(env,{code:row.code,token:row.access_token}) : null
    };
  });
}

const rentalInquiryScope = "purpose IN ('rental','regular','business') AND consent=1";

function normalizeBookerName(input) {
  const name=clean(input,41).normalize('NFC');
  return name && name.length<=40 && !/[\u0000-\u001F\u007F]/.test(name) ? name : null;
}

function normalizePayerPhone(input) {
  const phone=phoneDigits(input);
  return /^01[016789]\d{7,8}$/.test(phone) ? phone : null;
}

export async function listBookingBundleInquiries(env) {
  const {results}=await env.DB.prepare(`SELECT id,receipt,name,phone,when_text,created_at FROM inquiries
    WHERE ${rentalInquiryScope} ORDER BY id DESC LIMIT 300`).all();
  return results.flatMap(row=>{
    const name=normalizeBookerName(row.name), phone=normalizePayerPhone(row.phone);
    return name || phone ? [{id:row.id,receipt:row.receipt,name,phone_last4:phone?.slice(-4) || null,
      when_text:row.when_text,created_at:row.created_at}] : [];
  });
}

async function bookingBundleInquiry(env,id) {
  if(id==null)return null;
  const row=Number.isSafeInteger(id) && id>0
    ? await env.DB.prepare(`SELECT id,name,phone FROM inquiries WHERE id=?1 AND ${rentalInquiryScope}`).bind(id).first()
    : null;
  const name=normalizeBookerName(row?.name), phone=normalizePayerPhone(row?.phone);
  if(!row || (!name && !phone))throw paymentError('INVALID_BUNDLE_INQUIRY','연결할 대관 문의를 다시 확인해 주세요.',400);
  return {id:row.id,name,phone};
}

export async function issueBookingBundle(env, bundle, body) {
  if (!bookingBundleOpen(bundle)) throw paymentError('BUNDLE_EXPIRED','첫 이용시간이 지났습니다. 일정을 다시 선택해 주세요.');
  if (body.total !== bundle.total) throw paymentError('QUOTE_CHANGED','청구금액이 달라졌습니다. 예약 가능 여부와 금액을 다시 확인해 주세요.');
  if (!payappConfig(env).ready) throw paymentError('PAYAPP_NOT_CONFIGURED','페이앱 연결 설정을 먼저 완료해 주세요.',503);
  const name = clean(body.name,80), details = JSON.stringify(bundle);
  const inquiry = await bookingBundleInquiry(env,body.inquiry_id);
  const hash = await sha256Hex(JSON.stringify(inquiry ? [details,name,inquiry.id] : [details,name]));
  const candidate = 'G' + randomToken(12);
  await env.DB.prepare(`INSERT OR IGNORE INTO booking_bundles(code,draft_hash,name,room,total,details,access_token,inquiry_id,
    booker_name,payer_phone,payer_source,payer_verified_at)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,CASE WHEN ?10 IS NOT NULL THEN 'inquiry' END,
      CASE WHEN ?10 IS NOT NULL THEN datetime('now','+9 hours') END)`).bind(candidate,hash,name,bundle.room,bundle.total,details,
    randomToken(32),inquiry?.id ?? null,inquiry?.name ?? null,inquiry?.phone ?? null).run();
  const draft = await env.DB.prepare('SELECT code,access_token AS token FROM booking_bundles WHERE draft_hash=?1 AND voided=0').bind(hash).first();
  if (!draft) throw paymentError('BUNDLE_CHANGED','청구 상태를 다시 확인해 주세요.');
  return { code:draft.code, url:checkoutUrl(env,draft) };
}

export async function captureBookingBundleContact(env,code,{phone,name}) {
  const saved=await env.DB.prepare('SELECT booker_name,payer_phone FROM booking_bundles WHERE code=?1 AND voided=0').bind(code).first();
  if(!saved)throw paymentError('BUNDLE_CHANGED','청구 상태를 다시 확인해 주세요.');
  const bookerName=saved.booker_name || normalizeBookerName(name);
  if(!bookerName)throw paymentError('INVALID_BOOKER_NAME','예약자 이름을 40자 이내로 입력해 주세요.',400);
  return pinBookingBundlePayer(env,code,saved.payer_phone || phone,'checkout',bookerName);
}

export async function startBookingBundlePayment(env,code,bundle,contact) {
  const phone=await captureBookingBundleContact(env,code,contact);
  return createPayment(env,{code,kind:'room_bundle',label:bundle.label,amount:bundle.total,phone});
}

export async function pinBookingBundlePayer(env,code,input,source='checkout',bookerName=null) {
  const phone=normalizePayerPhone(input);
  if(!phone)throw paymentError('INVALID_PAYER','결제자 휴대폰 번호를 확인해 주세요.',400);
  await env.DB.prepare(`UPDATE booking_bundles SET payer_phone=?2,payer_source=COALESCE(payer_source,?3),
    payer_verified_at=COALESCE(payer_verified_at,datetime('now','+9 hours')),booker_name=COALESCE(booker_name,?4)
    WHERE code=?1 AND voided=0 AND (payer_phone IS NULL OR payer_phone=?2)
      AND (?4 IS NULL OR booker_name IS NULL OR booker_name=?4)`)
    .bind(code,phone,source,bookerName).run();
  const saved=await env.DB.prepare('SELECT payer_phone,booker_name FROM booking_bundles WHERE code=?1 AND voided=0').bind(code).first();
  if(!saved || saved.payer_phone!==phone)throw paymentError('PAYER_MISMATCH','이미 연결된 결제자 연락처와 다릅니다. 기존 결제 내역을 확인해 주세요.');
  if(bookerName && saved.booker_name!==bookerName)throw paymentError('BOOKER_MISMATCH','이미 입력한 예약자 이름과 다릅니다. 결제 상태를 다시 확인해 주세요.');
  await env.DB.prepare(`UPDATE reservations SET phone=?2 WHERE (phone IS NULL OR phone='')
    AND code IN(SELECT reservation_code FROM booking_bundle_sessions WHERE bundle_code=?1)`).bind(code,phone).run();
  return phone;
}

export async function cancelBookingBundle(env, code) {
  const local = await env.DB.prepare(`UPDATE booking_bundles SET voided=1,draft_hash=NULL WHERE code=?1
    AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests WHERE code=?1)`).bind(code).run();
  if (Number(local.meta?.changes)) return;
  const row = await env.DB.prepare("SELECT code FROM booking_payapp_requests WHERE code=?1 AND kind='room_bundle'").bind(code).first();
  if (!row) throw paymentError('BUNDLE_NOT_FOUND','청구 내역을 찾지 못했습니다.',404);
  await cancelBookingPayment(env,{booking:row,memo:'미결제 공간대관 일괄 청구 취소'});
  await env.DB.prepare('UPDATE booking_bundles SET voided=1,draft_hash=NULL WHERE code=?1').bind(code).run();
}
