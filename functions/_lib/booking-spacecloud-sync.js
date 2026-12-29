import { clean, randomToken, safeEqual } from './auth.js';
import { bookingHoldScope, bookingHoldMatchesSql, holdStartSql, holdEndSql } from './booking-hold-scope.js';

const LEASE_MS = 120000;
const MAX_WEBSITE_BLOCK_ATTEMPTS = 4;
const WEBSITE_BLOCK_RETRY_WINDOW_MS = 20 * 60000;
const REVIEW_HOLD = "('pending','blocking','blocked','releasing','review')";
const absolute = (a, field) => `(CAST(strftime('%s', ${a}.date) AS INTEGER) / 60 + ${a}.${field})`;
const overlaps = (a,b) => `${absolute(a,'start_min')} < ${absolute(b,'end_min')} AND ${absolute(b,'start_min')} < ${absolute(a,'end_min')}`;
export const SYNC_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS spacecloud_admin_links (
    sync_code TEXT PRIMARY KEY, reservation_code TEXT NOT NULL,room TEXT NOT NULL,date TEXT NOT NULL,
    original_start INTEGER NOT NULL,original_end INTEGER NOT NULL,
    desired INTEGER NOT NULL DEFAULT 1,created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sc_admin_desired ON spacecloud_admin_links(reservation_code) WHERE desired=1`,
  `CREATE INDEX IF NOT EXISTS idx_sc_admin_parent ON spacecloud_admin_links(reservation_code)`,
  `DROP TRIGGER IF EXISTS sc_reservation_hold_insert`,
  `DROP TRIGGER IF EXISTS sc_reservation_hold_update`,
  `CREATE TABLE IF NOT EXISTS spacecloud_payment_checks (code TEXT PRIMARY KEY, after_ms INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS spacecloud_blocks (
    code TEXT PRIMARY KEY, room TEXT NOT NULL, date TEXT NOT NULL, start_min INTEGER NOT NULL, end_min INTEGER NOT NULL,
    marker TEXT NOT NULL UNIQUE, access_token TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending'
      CHECK(state IN ('pending','blocking','blocked','releasing','released','review','conflict')),
    cancel_requested INTEGER NOT NULL DEFAULT 0, receipt_json TEXT, verified_at INTEGER,
    error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS spacecloud_sync_jobs (
    id TEXT PRIMARY KEY, booking_code TEXT NOT NULL, room TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('block','verify','release')),
    state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','succeeded','conflict','review','cancelled')),
    lease_token TEXT, lease_until INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
    result_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sc_active_job ON spacecloud_sync_jobs (booking_code,action) WHERE state IN ('queued','leased')`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_sc_room_lease ON spacecloud_sync_jobs (room) WHERE state='leased'`,
  `CREATE INDEX IF NOT EXISTS idx_sc_jobs_state ON spacecloud_sync_jobs (state,created_at)`,
  `CREATE TABLE IF NOT EXISTS spacecloud_worker_calendar (
    room TEXT NOT NULL, date TEXT NOT NULL, events_json TEXT NOT NULL, checked_at INTEGER NOT NULL,
    PRIMARY KEY(room,date)
  )`,
  `CREATE TRIGGER IF NOT EXISTS sc_website_hold_insert BEFORE INSERT ON spacecloud_blocks
    WHEN EXISTS(SELECT 1 FROM booking_requests own WHERE own.code=NEW.code)
      AND NOT EXISTS(SELECT 1 FROM spacecloud_blocks own_hold WHERE own_hold.code=NEW.code)
    BEGIN SELECT CASE WHEN EXISTS(SELECT 1 FROM spacecloud_blocks s WHERE s.code<>NEW.code
      AND s.room=NEW.room AND s.state IN ${REVIEW_HOLD} AND ${overlaps('s','NEW')}) OR EXISTS(
      SELECT 1 FROM booking_requests b WHERE b.code<>NEW.code AND b.room=NEW.room
      AND (b.status IN ('awaiting_payment','confirmed','payment_review') OR
        (b.status='requested' AND b.expires_at>datetime('now','+9 hours'))) AND ${overlaps('b','NEW')}) OR EXISTS(
      SELECT 1 FROM reservations r WHERE r.code<>NEW.code AND r.space=NEW.room AND r.status='confirmed' AND ${overlaps('r','NEW')})
      THEN RAISE(ABORT,'booking-conflict') END; END`,
  ...['INSERT','UPDATE'].map(action => `CREATE TRIGGER IF NOT EXISTS sc_booking_hold_${action.toLowerCase()}
    BEFORE ${action} ON booking_requests WHEN NEW.status IN ('requested','awaiting_payment','confirmed','payment_review')
    BEGIN SELECT CASE WHEN EXISTS (SELECT 1 FROM spacecloud_blocks b WHERE b.code <> NEW.code
      AND b.room=NEW.room AND b.state IN ${REVIEW_HOLD} AND ${overlaps('b','NEW')})
      THEN RAISE(ABORT,'booking-conflict') END; END`),
  ...['INSERT','UPDATE'].map(action => `CREATE TRIGGER IF NOT EXISTS sc_reservation_hold_v2_${action.toLowerCase()}
    BEFORE ${action} ON reservations WHEN NEW.status='confirmed' AND NEW.space IN ('r1','r2','r3','r4','r5')
    BEGIN SELECT CASE WHEN EXISTS (SELECT 1 FROM spacecloud_blocks b WHERE b.code <> NEW.code
      AND NOT EXISTS(SELECT 1 FROM spacecloud_admin_links l WHERE l.sync_code=b.code AND l.reservation_code=NEW.code)
      AND b.room=NEW.space AND b.state IN ${REVIEW_HOLD} AND ${overlaps('b','NEW')})
      THEN RAISE(ABORT,'booking-conflict') END; END`)
];

const prepared = new WeakMap();
export async function ensureSyncSchema(env) {
  if (!env.DB) throw syncError('sync-not-ready','예약 데이터베이스 연결을 확인해 주세요.',503);
  if (!prepared.has(env.DB)) {
    const task = env.DB.batch(SYNC_SCHEMA.map(sql => env.DB.prepare(sql)));
    prepared.set(env.DB,task); task.catch(() => prepared.delete(env.DB));
  }
  await prepared.get(env.DB);
}
export const syncEnabled = env => env.SPACECLOUD_SYNC_ENABLED === 'true';
export const syncError = (code,message,status=409) => Object.assign(new Error(message),{code,status});
export function workerAuthorized(request,env) {
  const token = String(env.SPACECLOUD_WORKER_TOKEN || '');
  const supplied = request.headers.get('authorization') || '';
  return token.length >= 32 && supplied.startsWith('Bearer ') && safeEqual(supplied.slice(7),token);
}
const isoDate = value => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || '')) return false;
  const time=Date.parse(value+'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10)===value;
};
const nextDate = value => new Date(Date.parse(value+'T00:00:00Z')+86400000).toISOString().slice(0,10);
export function bookingSegments(booking) {
  if (!/^r[1-5]$/.test(booking?.room) || !isoDate(booking.date) || !Number.isInteger(booking.start_min)
    || !Number.isInteger(booking.end_min) || booking.start_min < 0 || booking.start_min >= 1440
    || booking.end_min <= booking.start_min || booking.end_min-booking.start_min > 1500
    || booking.start_min%60 || booking.end_min%60)
    throw syncError('sync-time-step','스페이스클라우드 자동 연동 예약은 1시간 단위로 선택해 주세요.',400);
  const marker = 'SFWEB:'+booking.code;
  const segments = [{date:booking.date,start_min:booking.start_min,end_min:Math.min(1440,booking.end_min),marker}];
  if (booking.end_min > 1440) segments.push({date:nextDate(booking.date),start_min:0,end_min:booking.end_min-1440,marker});
  return segments;
}
const unpack = row => {
  if (!row) return null;
  let receipt=null; try { receipt=JSON.parse(row.receipt_json || 'null'); } catch {}
  return {...row,receipt,segments:bookingSegments(row)};
};
export async function getSync(env,code) {
  await ensureSyncSchema(env);
  return unpack(await env.DB.prepare('SELECT * FROM spacecloud_blocks WHERE code=?1').bind(code).first());
}
const sameScope = (a,b) => a.room===b.room && a.date===b.date && a.start_min===b.start_min && a.end_min===b.end_min;
const sameBookingHold = (block,booking) => sameScope(block,bookingHoldScope(booking));
function checkedWebsiteHold(booking) {
  const {start_min:start,end_min:end}=booking;
  if(!Number.isInteger(start) || !Number.isInteger(end) || start<0 || start>=1440
    || start%30 || end%30 || end-start<60 || end-start>1440)
    throw syncError('sync-time-step','예약은 30분 단위로 1시간부터 24시간까지 선택해 주세요.',400);
  const scope=bookingHoldScope(booking);
  bookingSegments(scope);
  return scope;
}

/** Bootstrap a never-issued website booking and its first hold/job atomically. */
export async function ensureUnpaidBookingSync(env,booking,{initialInsert=null,repairOrphan=false,direct=true}={}) {
  if(!syncEnabled(env))throw syncError('sync-disabled','예약 자동 연동이 준비되지 않았습니다.',503);
  if(String(env.SPACECLOUD_WORKER_TOKEN || '').length<32)throw syncError('sync-not-configured','예약 연동 작업자 연결을 먼저 설정해 주세요.',503);
  if(!/^[A-Za-z0-9_-]{8,64}$/.test(booking?.code || '') || (initialInsert && repairOrphan))throw syncError('sync-invalid','예약 연동 정보를 확인해 주세요.',400);
  checkedWebsiteHold(booking);await ensureSyncSchema(env);
  const {bookingSyncOrphanPredicate}=await import('./booking-sync-recovery.js');
  const quiet=repairOrphan&&direct!==false;
  if(quiet) {
    const {ensureBookingNotifications}=await import('./booking-notify.js');
    await ensureBookingNotifications(env);
  }
  const now=Date.now(),id=randomToken(18),token=randomToken();
  const clock="datetime(?6/1000,'unixepoch','+9 hours')";
  const scope='b.code=?1 AND b.room=?2 AND b.date=?3 AND b.start_min=?4 AND b.end_min=?5';
  const eligible=bookingSyncOrphanPredicate('b','s',{now:clock,initial:!repairOrphan})+(quiet?`
    AND NOT EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code AND n.recipient='customer'
      AND n.kind IN ('received','payment_ready','unpaid_expired') AND n.state='sending')`:'');
  const args=[booking.code,booking.room,booking.date,booking.start_min,booking.end_min,now,id,token];
  const created="EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.id=?7 AND j.booking_code=?1 AND j.action='block' AND j.state='queued')";
  const statements=initialInsert?[initialInsert]:[];
  const jobIndex=statements.length;
  statements.push(
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT ?7,b.code,b.room,'block',?6,?6 FROM booking_requests b LEFT JOIN spacecloud_blocks s ON s.code=b.code
      WHERE ${scope} AND ${eligible}`).bind(...args.slice(0,7)),
    env.DB.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,created_at,updated_at)
      SELECT ?1,?2,?3,${holdStartSql('?4')},${holdEndSql('?5')},'SFWEB:'||?1,?8,?6,?6 WHERE ${created} ON CONFLICT(code) DO NOTHING`).bind(...args),
    env.DB.prepare(`UPDATE spacecloud_blocks SET updated_at=?6 WHERE code=?1 AND ${created}`).bind(...args.slice(0,7)),
    env.DB.prepare(`UPDATE booking_requests SET status='awaiting_payment',payment_status='sync_pending',expires_at=NULL,
      updated_at=${clock}${quiet?",payment_link_mode='direct',payment_expires_at=datetime(date,'+'||start_min||' minutes')":''}
      WHERE code=?1 AND ${created}`).bind(...args.slice(0,7))
  );
  if(quiet)statements.push(env.DB.prepare(`UPDATE booking_notifications SET state='skipped',updated_at=${clock}
    WHERE code=?1 AND recipient='customer' AND kind IN ('received','payment_ready','unpaid_expired')
      AND state='queued' AND message_id IS NULL AND ${created}`).bind(...args.slice(0,7)));
  // D1 rolls back the entire batch on any statement error. Make a failed
  // conditional bootstrap fail inside that batch, including an initial insert.
  // json('true') succeeds; the fixed non-JSON marker deliberately aborts a
  // partial bootstrap, rather than leaving a booking or job without its peers.
  statements.push(env.DB.prepare(`SELECT json(CASE WHEN ${initialInsert?'':'NOT '+created+' OR '}
    EXISTS(SELECT 1 FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code JOIN spacecloud_sync_jobs j ON j.booking_code=b.code
      WHERE ${scope} AND j.id=?7 AND j.state='queued' AND j.action='block'
        AND b.status='awaiting_payment' AND b.payment_status='sync_pending'
        AND s.state='pending' AND s.cancel_requested=0 AND s.marker='SFWEB:'||b.code
        AND ${bookingHoldMatchesSql('s','b')})
    THEN 'true' ELSE 'sync-bootstrap-incomplete' END)`).bind(...args.slice(0,7)));
  let results;
  try{results=await env.DB.batch(statements);}
  catch(error){
    if(/malformed JSON/i.test(String(error?.message)))throw syncError('sync-start-state','예약 상태가 변경되어 연동 작업을 만들지 않았습니다. 최신 상태를 확인해 주세요.');
    throw error;
  }
  const current=await getSync(env,booking.code);
  if(!current)throw syncError('sync-start-state','현재 예약은 외부 시간 확보를 재개할 수 없습니다. 결제·취소 상태를 확인해 주세요.');
  if(!sameBookingHold(current,booking))throw syncError('sync-scope','연동된 예약의 시간은 변경할 수 없습니다. 취소 후 다시 신청해 주세요.');
  if(current.state==='review')throw syncError('sync-review','외부 예약 처리 결과를 담당자가 확인하고 있습니다.');
  const repaired=Number(results[jobIndex]?.meta?.changes)>0;
  if(repairOrphan&&!repaired) {
    const resumed=await env.DB.prepare(`SELECT b.code FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
      WHERE ${scope} AND b.status='awaiting_payment' AND b.payment_status='sync_pending'
        AND b.payment_id IS NULL AND b.payment_url IS NULL AND b.paid_at IS NULL AND b.refund_amount=0 AND b.expiry_requested_at IS NULL
        AND datetime(b.date,'+'||b.start_min||' minutes')>${clock}
        AND (b.payment_expires_at IS NULL OR b.payment_expires_at>${clock})
        AND s.state IN ('pending','blocking') AND s.cancel_requested=0 AND ${bookingHoldMatchesSql('s','b')}
        AND EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.action='block' AND j.state IN ('queued','leased'))
        AND NOT EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code OR p.replaced_for=b.code)
        ${quiet?"AND b.payment_link_mode='direct'":''}`).bind(...args.slice(0,6)).first();
    if(!resumed)throw syncError('sync-start-state','예약·결제 또는 알림 상태가 변경되어 복구하지 않았습니다. 최신 상태를 확인해 주세요.');
  }
  return {...current,repaired};
}

export async function enqueueSync(env,booking,action='block') {
  if (!syncEnabled(env)) throw syncError('sync-disabled','예약 자동 연동이 준비되지 않았습니다.',503);
  if (String(env.SPACECLOUD_WORKER_TOKEN || '').length<32) throw syncError('sync-not-configured','예약 연동 작업자 연결을 먼저 설정해 주세요.',503);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(booking?.code || '') || !['block','verify','release'].includes(action)) throw syncError('sync-invalid','예약 연동 정보를 확인해 주세요.',400);
  const scope=checkedWebsiteHold(booking);
  await ensureSyncSchema(env);
  const now=Date.now();
  await env.DB.prepare(`INSERT INTO spacecloud_blocks (code,room,date,start_min,end_min,marker,access_token,created_at,updated_at)
    VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?8) ON CONFLICT(code) DO NOTHING`)
    .bind(booking.code,scope.room,scope.date,scope.start_min,scope.end_min,'SFWEB:'+booking.code,randomToken(),now).run();
  const current=await getSync(env,booking.code);
  if (!sameBookingHold(current,booking)) throw syncError('sync-scope','연동된 예약의 시간은 변경할 수 없습니다. 취소 후 다시 신청해 주세요.');
  if (current.state==='review') throw syncError('sync-review','외부 예약 처리 결과를 담당자가 확인하고 있습니다.');
  if (action==='block' && ['blocked','releasing','released','conflict'].includes(current.state)) return current;
  if (action==='verify' && (current.state!=='blocked' || current.cancel_requested)) throw syncError('sync-not-ready','외부 예약 시간 확보를 확인하고 있습니다.');
  if (action==='release' && current.state==='released') return current;
  const statements=[];
  if (action==='release') {
    statements.push(env.DB.prepare(`UPDATE spacecloud_blocks SET cancel_requested=1,state='releasing',verified_at=NULL,updated_at=?2 WHERE code=?1`).bind(booking.code,now));
    statements.push(env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?2 WHERE booking_code=?1 AND state='queued' AND action<>'release'`).bind(booking.code,now));
  }
  statements.push(env.DB.prepare(`INSERT INTO spacecloud_sync_jobs (id,booking_code,room,action,created_at,updated_at)
    SELECT ?1,?2,?3,?4,?5,?5 WHERE NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs WHERE booking_code=?2 AND action=?4 AND state IN ('queued','leased'))`)
    .bind(randomToken(18),booking.code,booking.room,action,now));
  if (action==='verify') statements.push(env.DB.prepare('UPDATE spacecloud_blocks SET verified_at=NULL,updated_at=?2 WHERE code=?1').bind(booking.code,now));
  await env.DB.batch(statements);
  return getSync(env,booking.code);
}
export const queueRelease = (env,booking) => enqueueSync(env,booking,'release');

// Only the original, unpaid hold can be tried again. The normal worker checks
// the exact marker on both calendars before writing or preparing a payment.
export async function retryUnpaidBookingSync(env,code) {
  if (!syncEnabled(env)) throw syncError('sync-disabled','예약 자동 연동이 준비되지 않았습니다.',503);
  await ensureSyncSchema(env);
  const id=randomToken(18),now=Date.now();
  const inserted="EXISTS (SELECT 1 FROM spacecloud_sync_jobs WHERE id=?2 AND booking_code=?1 AND state='queued')";
  const results=await env.DB.batch([
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT ?2,s.code,s.room,'block',?3,?3
      FROM spacecloud_blocks s JOIN booking_requests b ON b.code=s.code
      WHERE s.code=?1 AND s.state='review' AND s.cancel_requested=0 AND s.verified_at IS NULL
        AND b.status='awaiting_payment' AND b.payment_status='sync_pending'
        AND b.paid_at IS NULL AND b.payment_id IS NULL AND b.payment_url IS NULL AND b.refund_amount=0
        AND ${bookingHoldMatchesSql('s','b')}
        AND (unixepoch(b.date)-32400+b.start_min*60)*1000>?3
        AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code)
        AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=s.code AND j.state IN ('queued','leased'))
        AND EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=s.code AND j.state='review' AND j.action='block')
        AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=s.code AND j.state='review' AND j.action<>'block')`)
      .bind(code,id,now),
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?3
      WHERE booking_code=?1 AND state='review' AND action='block' AND ${inserted}`).bind(code,id,now),
    env.DB.prepare(`UPDATE spacecloud_blocks SET state='pending',error=NULL,updated_at=?3 WHERE code=?1 AND ${inserted}`)
      .bind(code,id,now),
    env.DB.prepare(`UPDATE booking_requests SET updated_at=datetime(?3/1000,'unixepoch','+9 hours') WHERE code=?1 AND ${inserted}`)
      .bind(code,id,now)
  ]);
  if (!Number(results[0]?.meta?.changes)) throw syncError('sync-retry-state','이미 처리 중이거나 결제·취소 이력이 있는 신청입니다. 최신 상태를 확인해 주세요.');
  return {state:'pending'};
}

function validateReceipt(receipt,block,action) {
  if (!receipt || !sameScope(receipt,block) || receipt.marker!==block.marker || !Array.isArray(receipt.segments)) return false;
  const expected=bookingSegments(block);
  if (receipt.segments.length!==expected.length || !expected.every((e,i)=>{
    const r=receipt.segments[i]; return r && r.date===e.date && r.start_min===e.start_min && r.end_min===e.end_min && r.marker===e.marker;
  })) return false;
  return action==='release' ? receipt.verified_released===true : receipt.verified_blocked===true && receipt.no_conflicts===true;
}
export async function requireVerifiedBlock(env,booking,{maxAgeMs=30000}={}) {
  if (!syncEnabled(env)) throw syncError('sync-disabled','예약 자동 연동이 준비되지 않았습니다.',503);
  const block=await getSync(env,booking.code),now=Date.now();
  if (!block || !sameBookingHold(block,booking) || block.state!=='blocked' || block.cancel_requested
    || !validateReceipt(block.receipt,block,'block') || !Number.isFinite(block.verified_at)
    || block.verified_at>now || now-block.verified_at>Math.max(0,Math.min(maxAgeMs,30000)))
    throw syncError('sync-not-ready','스페이스클라우드 최신 일정과 시간 확보를 확인하고 있습니다. 잠시 후 다시 진행해 주세요.');
  return block;
}

export function validCheckoutRead(receipt,block,startedAt,now=Date.now()) {
  return validateReceipt(receipt,block,'verify') && Number.isFinite(receipt.observed_at)
    && receipt.observed_at>=startedAt-1000 && receipt.observed_at<=now+1000 && now-receipt.observed_at<=30000;
}

// Inline reads authorize only the current navigation, never a later paid-booking verification.
export async function requireCurrentCheckoutRead(env,booking,original,receipt,startedAt) {
  const current=await getSync(env,booking.code);
  if(!current || current.state!=='blocked' || current.cancel_requested || current.updated_at!==original.updated_at
    || !sameBookingHold(current,booking) || !validCheckoutRead(receipt,current,startedAt))
    throw syncError('sync-not-ready','스페이스클라우드 최신 일정과 시간 확보를 확인하고 있습니다. 잠시 후 다시 진행해 주세요.');
  return current;
}

async function quarantineExpired(env,now) {
  await env.DB.batch([
    env.DB.prepare(`UPDATE spacecloud_blocks SET state='review',verified_at=NULL,error='연동 작업자 응답 지연: 외부 처리 여부 확인 필요',updated_at=?1
      WHERE code IN (SELECT booking_code FROM spacecloud_sync_jobs WHERE state='leased' AND lease_until<=?1)`).bind(now),
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='review',updated_at=?1 WHERE state='leased' AND lease_until<=?1`).bind(now)
  ]);
}
// SpaceCloud opens dates about 90 days ahead (same window as admin-spacecloud-sync.js).
const BOOKING_WINDOW_MS=90*86400000;
export async function claimSyncJob(env) {
  await ensureSyncSchema(env);
  const now=Date.now(); await quarantineExpired(env,now);
  // The partial unique index is the final arbiter when two worker polls race.
  // An uncertain website hold stalls its whole room only until its time has passed;
  // afterwards it stays in review for an operator but blocks overlapping work only.
  // Guests cannot book a date SpaceCloud has not opened, so staff holds for those dates
  // wait until every bookable date is protected.
  const token=randomToken(),until=now+LEASE_MS;
  try {
    await env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='leased',lease_token=?1,lease_until=?2,attempts=attempts+1,updated_at=?3
      WHERE id=(SELECT j.id FROM spacecloud_sync_jobs j JOIN spacecloud_blocks b ON b.code=j.booking_code
        WHERE j.state='queued' AND b.state NOT IN ('review','released','conflict')
        AND (j.action<>'block' OR j.attempts<2 OR j.updated_at+(j.attempts-1)*60000<=?3)
        AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs l
          LEFT JOIN spacecloud_blocks uncertain ON uncertain.code=l.booking_code
          WHERE l.room=j.room AND (l.state='leased' OR (l.state='review'
            AND (uncertain.code IS NULL OR (NOT EXISTS(SELECT 1 FROM spacecloud_admin_links a WHERE a.sync_code=uncertain.code)
                AND (unixepoch(uncertain.date)-32400+uncertain.end_min*60)*1000>?3)
              OR (${overlaps('uncertain','b')})))))
        ORDER BY CASE WHEN j.action='release' THEN 0
          WHEN j.booking_code LIKE 'BADM%' AND (unixepoch(b.date)-32400)*1000-${BOOKING_WINDOW_MS}>?3 THEN 3
          WHEN j.action='verify' THEN 1 ELSE 2 END,CASE WHEN j.booking_code LIKE 'BADM%' THEN 1 ELSE 0 END,j.created_at,b.date,j.id LIMIT 1)
        AND state='queued'`).bind(token,until,now).run();
  } catch(error) {
    if (/UNIQUE.*spacecloud_sync_jobs.room/i.test(String(error?.message))) return null;
    throw error;
  }
  const job=await env.DB.prepare("SELECT * FROM spacecloud_sync_jobs WHERE lease_token=?1 AND state='leased'").bind(token).first();
  if (!job) return null;
  const block=await getSync(env,job.booking_code);
  // The worker verifies the customer interval before accepting 25 hours of coverage.
  const original=block.end_min-block.start_min===1500 && !/^BADM[a-f0-9]{32}$/.test(block.code)
    ? await env.DB.prepare('SELECT start_min AS booking_start_min,end_min AS booking_end_min FROM booking_requests WHERE code=?1').bind(block.code).first() : null;
  if (job.action==='block') await env.DB.prepare("UPDATE spacecloud_blocks SET state=CASE WHEN cancel_requested=1 THEN 'releasing' ELSE 'blocking' END,updated_at=?2 WHERE code=?1 AND state<>'review'").bind(block.code,now).run();
  return {id:job.id,job_id:job.id,lease_token:token,lease_until:until,action:job.action,code:block.code,
    room:block.room,date:block.date,start_min:block.start_min,end_min:block.end_min,marker:block.marker,segments:block.segments,
    ...(original || {}),replaces:job.action!=='release'?await adminReplacements(env,block):[]};
}
async function adminReplacements(env,block) {
  const {results}=await env.DB.prepare(`SELECT b.* FROM spacecloud_admin_links own
    JOIN spacecloud_admin_links old ON old.reservation_code=own.reservation_code AND old.sync_code<>own.sync_code
    JOIN spacecloud_blocks b ON b.code=old.sync_code
    WHERE own.sync_code=?1 AND old.desired=0 AND b.room=?2 AND b.state IN ('blocked','blocking','releasing')`)
    .bind(block.code,block.room).all();
  return (results || []).flatMap(row=>bookingSegments(row));
}
async function leasedJob(env,body,{allowComplete=false}={}) {
  const id=clean(body?.job_id,100),token=clean(body?.lease_token,100);
  const job=await env.DB.prepare('SELECT * FROM spacecloud_sync_jobs WHERE id=?1').bind(id).first();
  if (!job || !token || !safeEqual(token,job.lease_token)) throw syncError('sync-lease','연동 작업 권한을 확인해 주세요.',409);
  if (allowComplete && ['succeeded','conflict','review'].includes(job.state)) return job;
  if (job.state!=='leased' || job.lease_until<=Date.now()) throw syncError('sync-lease-expired','연동 작업 유효시간이 지났습니다. 추가 변경을 중단해 주세요.',409);
  return job;
}
export async function heartbeatSyncJob(env,body) {
  await ensureSyncSchema(env);
  const job=await leasedJob(env,body),now=Date.now(),until=now+LEASE_MS;
  const result=await env.DB.prepare(`UPDATE spacecloud_sync_jobs SET lease_until=?3,updated_at=?4 WHERE id=?1 AND lease_token=?2 AND state='leased' AND lease_until>?4`)
    .bind(job.id,job.lease_token,until,now).run();
  if (!Number(result.meta?.changes)) throw syncError('sync-lease-expired','연동 작업 유효시간이 지났습니다.',409);
  return {ok:true,lease_until:until};
}

async function requeueTransientBlockRead(env,job,now) {
  const results=await env.DB.batch([
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='queued',lease_token=NULL,lease_until=NULL,updated_at=?3
      WHERE id=?1 AND lease_token=?2 AND state='leased' AND lease_until>?3
        AND action='block'
        AND EXISTS (SELECT 1 FROM spacecloud_blocks s WHERE s.code=spacecloud_sync_jobs.booking_code
          AND s.state='blocking' AND s.cancel_requested=0 AND (
          (spacecloud_sync_jobs.attempts<${MAX_WEBSITE_BLOCK_ATTEMPTS}
            AND spacecloud_sync_jobs.created_at>?3-${WEBSITE_BLOCK_RETRY_WINDOW_MS}
            AND EXISTS(SELECT 1 FROM booking_requests b WHERE b.code=s.code
              AND b.status='awaiting_payment' AND b.payment_status='sync_pending'
              AND b.payment_id IS NULL AND b.payment_url IS NULL AND b.paid_at IS NULL AND b.refund_amount=0
              AND b.expiry_requested_at IS NULL AND (b.payment_expires_at IS NULL OR b.payment_expires_at>datetime(?3/1000,'unixepoch','+9 hours'))
              AND ${bookingHoldMatchesSql('s','b')}
              AND (unixepoch(b.date)-32400+b.start_min*60)*1000>?3
              AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code)))
          OR (spacecloud_sync_jobs.attempts=1 AND EXISTS(SELECT 1 FROM spacecloud_admin_links l
            WHERE l.sync_code=s.code AND l.desired=1
            AND (unixepoch(l.date)-32400+l.original_end*60)*1000>?3))))`)
      .bind(job.id,job.lease_token,now),
    env.DB.prepare(`UPDATE spacecloud_blocks SET state='pending',verified_at=NULL,error=?4,updated_at=?3
      WHERE code=?1 AND state='blocking' AND cancel_requested=0 AND EXISTS (
        SELECT 1 FROM spacecloud_sync_jobs WHERE id=?2 AND state='queued' AND updated_at=?3)`)
      .bind(job.booking_code,job.id,now,'일시적인 조회 오류가 발생해 스페이스클라우드 일정을 자동 재확인합니다.'),
    // Start the next preparation window with the retry. The payment deadline
    // starts after verification, and the job-level cap bounds the whole retry cycle.
    env.DB.prepare(`UPDATE booking_requests SET updated_at=datetime(?3/1000,'unixepoch','+9 hours')
      WHERE code=?1 AND status='awaiting_payment' AND payment_status='sync_pending' AND EXISTS (
        SELECT 1 FROM spacecloud_sync_jobs WHERE id=?2 AND booking_code=?1 AND state='queued' AND updated_at=?3)`)
      .bind(job.booking_code,job.id,now)
  ]);
  return Number(results[0]?.meta?.changes)>0;
}

export async function finishSyncJob(env,body) {
  await ensureSyncSchema(env);
  const job=await leasedJob(env,body,{allowComplete:true});
  if (job.state!=='leased') return {ok:true,already:true,code:job.booking_code,status:job.state};
  const block=await getSync(env,job.booking_code),now=Date.now();
  let status=body.status;
  if (!['succeeded','conflict','review'].includes(status)) throw syncError('sync-result','연동 처리 결과를 확인해 주세요.',400);
  if (status==='review' && body.retryable_read===true && job.action==='block'
    && await requeueTransientBlockRead(env,job,now))
    return {ok:true,code:block.code,status:'retrying',state:'pending'};
  // A conflict is safe to release only when the worker proves it created no block.
  if (status==='conflict' && !(job.action==='block' && body.receipt?.verified_released===true && validateReceipt(body.receipt,block,'release'))) status='review';
  if (status==='succeeded' && !validateReceipt(body.receipt,block,job.action)) status='review';
  // The observation time belongs to the final browser check, not to a delayed HTTP acknowledgement.
  const observedAt=body.receipt?.observed_at;
  if(status==='succeeded' && job.action!=='release' && (typeof observedAt!=='number' || !Number.isFinite(observedAt)
    || observedAt<now-30000 || observedAt>now+5000)) status='review';
  const state=status==='review' ? 'review' : status==='conflict' ? 'conflict'
    : job.action==='release' ? 'released' : block.cancel_requested ? 'releasing' : 'blocked';
  const receipt=status==='succeeded' ? JSON.stringify({marker:block.marker,room:block.room,date:block.date,
    start_min:block.start_min,end_min:block.end_min,segments:bookingSegments(block),
    no_conflicts:body.receipt.no_conflicts===true,verified_blocked:body.receipt.verified_blocked===true,
    verified_released:body.receipt.verified_released===true,
    observed_at:typeof observedAt==='number' && Number.isFinite(observedAt) ? Math.min(now,observedAt) : null,
    job_created_at:job.created_at}) : null;
  const error=status==='succeeded' ? null : clean(body.message,300) || (status==='conflict' ? '외부 예약 일정과 겹칩니다.' : '외부 처리 결과 확인이 필요합니다.');
  const results=await env.DB.batch([
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state=?3,result_json=?4,updated_at=?5 WHERE id=?1 AND lease_token=?2 AND state='leased' AND lease_until>?5`)
      .bind(job.id,job.lease_token,status,JSON.stringify({status,message:error}),now),
    env.DB.prepare(`UPDATE spacecloud_blocks SET state=CASE WHEN ?3='blocked' AND cancel_requested=1 THEN 'releasing' ELSE ?3 END,
      receipt_json=COALESCE(?4,receipt_json),verified_at=CASE WHEN cancel_requested=1 THEN NULL ELSE ?5 END,error=?6,updated_at=?7
      WHERE code=?1 AND EXISTS (SELECT 1 FROM spacecloud_sync_jobs WHERE id=?2 AND state=?8 AND updated_at=?7)`)
      .bind(block.code,job.id,state,receipt,status==='succeeded' && job.action!=='release' && !block.cancel_requested ? Math.min(now,observedAt) : null,error,now,status)
  ]);
  if (!Number(results[0]?.meta?.changes)) throw syncError('sync-lease-expired','연동 작업 유효시간이 지났습니다.',409);
  return {ok:true,code:block.code,status,state};
}

export async function saveWorkerCalendar(env,body) {
  await ensureSyncSchema(env);
  const room=clean(body.room,10),start=body.range_start,end=body.range_end;
  if (!/^r[1-5]$/.test(room) || !isoDate(start) || !isoDate(end) || end<start || Date.parse(end)-Date.parse(start)>31*86400000
    || !Array.isArray(body.events) || body.events.length>2000) throw syncError('sync-snapshot','일정 수집 범위를 확인해 주세요.',400);
  const byDay=new Map();
  for (let date=start;date<=end;date=nextDate(date)) byDay.set(date,[]);
  for (const event of body.events) {
    if (!byDay.has(event.date) || !Number.isInteger(event.start_min) || !Number.isInteger(event.end_min)
      || event.start_min<0 || event.end_min>1440 || event.end_min<=event.start_min) throw syncError('sync-snapshot','일정 수집 결과를 확인해 주세요.',400);
    // Never retain names, phone numbers, purpose or arbitrary host calendar text.
    byDay.get(event.date).push({date:event.date,start_min:event.start_min,end_min:event.end_min,
      marker:/^SFWEB:[A-Za-z0-9_-]{8,64}$/.test(event.marker || '') ? event.marker : null});
  }
  const now=Date.now();
  await env.DB.batch([...byDay].map(([date,events])=>env.DB.prepare(`INSERT INTO spacecloud_worker_calendar (room,date,events_json,checked_at)
    VALUES (?1,?2,?3,?4) ON CONFLICT(room,date) DO UPDATE SET events_json=excluded.events_json,checked_at=excluded.checked_at`)
    .bind(room,date,JSON.stringify(events),now)));
  return {ok:true,room,range_start:start,range_end:end,checked_at:now};
}
export async function loadWorkerCalendar(env,{room,date}={}) {
  await ensureSyncSchema(env);
  const conditions=[],values=[];
  if (room) {values.push(room);conditions.push('room=?'+values.length);}
  if (date) {values.push(date);conditions.push('date=?'+values.length);}
  const stmt=env.DB.prepare('SELECT * FROM spacecloud_worker_calendar'+(conditions.length ? ' WHERE '+conditions.join(' AND ') : ''));
  const {results}=await (values.length ? stmt.bind(...values) : stmt).all();
  const rows=[];
  for (const row of results || []) {
    let events=[];try{events=JSON.parse(row.events_json);}catch{}
    for (const event of events) rows.push({space:row.room,date:event.date,start_min:event.start_min,end_min:event.end_min,
      marker:event.marker,source:'spacecloud_worker',checked_at:row.checked_at});
  }
  return {results:rows,rooms:(results || []).map(row=>({space:row.room,date:row.date,checked_at:row.checked_at,stale:Date.now()-row.checked_at>300000}))};
}
