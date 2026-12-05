import { addDaysIso, isIsoDate } from './admin.js';
import { randomToken } from './auth.js';
import { bookingHoldMatchesSql, bookingHoldScope } from './booking-hold-scope.js';
import { bookingSegments, syncEnabled, syncError } from './booking-spacecloud-sync.js';

const ACTIVE = "('queued','leased','review')";
const LEASE_MS = 120000;
const MAX_ATTEMPTS = 4;
const prepared = new WeakMap();

async function ensurePaidResizeSchema(env) {
  if (!prepared.has(env.DB)) {
    const task = env.DB.batch([
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS booking_paid_resizes (
        id TEXT PRIMARY KEY, code TEXT NOT NULL, room TEXT NOT NULL,
        before_date TEXT NOT NULL, before_start_min INTEGER NOT NULL, before_end_min INTEGER NOT NULL,
        target_date TEXT NOT NULL, target_start_min INTEGER NOT NULL, target_end_min INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','leased','review','succeeded','abandoned')),
        phase TEXT NOT NULL DEFAULT 'planned' CHECK(phase IN ('planned','writing')),
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
        lease_token TEXT, lease_until INTEGER, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`),
      env.DB.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS idx_booking_paid_resize_active ON booking_paid_resizes(code) WHERE state IN ${ACTIVE}`),
      env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_booking_paid_resize_queue ON booking_paid_resizes(state,retry_at,created_at)')
    ]);
    prepared.set(env.DB,task);
    task.catch(() => prepared.delete(env.DB));
  }
  await prepared.get(env.DB);
}

const confirmedPayment = `b.status='confirmed' AND r.status='confirmed' AND b.payment_status IN ('paid','refund_pending')
  AND p.status IN ('paid','partial_refund') AND b.refund_amount BETWEEN 0 AND p.amount AND r.pay_status IN ('paid','refunded')`;
const activePayment = `${confirmedPayment} AND b.refund_amount<p.amount`;
const settledCancellation = `b.status='cancelled' AND r.status='cancelled' AND b.payment_status='refunded' AND p.status='refunded'
  AND b.refund_amount=p.amount AND r.pay_status='refunded'`;
const ownedSchedule = `FROM booking_requests b JOIN reservations r ON r.code=b.code
  JOIN booking_payapp_requests p ON p.code=b.code JOIN spacecloud_blocks s ON s.code=b.code
  WHERE p.kind='room' AND p.replaced_for IS NULL AND p.mul_no=b.payment_id AND p.paid_at IS NOT NULL
    AND b.paid_at IS NOT NULL AND r.paid_at IS NOT NULL AND b.amount=p.amount AND r.amount=p.amount
    AND b.refund_amount=p.refund_amount AND r.refund_amount=p.refund_amount
    AND r.space=b.room AND r.date=b.date AND r.start_min=b.start_min AND r.end_min=b.end_min
    AND r.channel='web' AND r.pay_method='card_online'
    AND s.state='blocked' AND s.cancel_requested=0 AND s.marker='SFWEB:'||b.code AND ${bookingHoldMatchesSql('s','b')}
    AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.state IN ('queued','leased','review'))`;
const currentBase = `AND b.code=?1 AND b.room=?2 AND b.date=?3 AND b.start_min=?4 AND b.end_min=?5`;
const turnTime = (date,minute) => Date.parse(date+'T00:00:00+09:00')+minute*60000;
const validMinute = value => Number.isInteger(value) && value>=0 && value%30===0;
const badScope = () => syncError('resize-scope','기존 예약 안에서 앞으로 이용할 시간을 최소 1시간, 30분 단위로 선택해 주세요.',400);
const changed = () => syncError('resize-state','시간 또는 결제 상태가 변경되었습니다. 최신 예약을 다시 확인해 주세요.');

export async function queuePaidBookingShortening(env,code,body,{now=Date.now()}={}) {
  if (!syncEnabled(env)) throw syncError('resize-disabled','스페이스클라우드 자동 연동을 확인해 주세요.',503);
  const {expected_date:date,expected_start_min:previousStart,expected_end_min:previousEnd,start_min:start,end_min:end}=body;
  if (!isIsoDate(date) || ![previousStart,previousEnd,start,end].every(validMinute) || previousStart>=1440
      || previousEnd-previousStart>1440 || start<previousStart || end>previousEnd || end-start<60
      || (start===previousStart && end===previousEnd) || turnTime(date,end)<=now) throw badScope();
  await ensurePaidResizeSchema(env);
  const days=Math.floor(start/1440),targetDate=addDaysIso(date,days),targetStart=start-days*1440,targetEnd=end-days*1440;
  const id=randomToken(18);
  try {
    const queued=await env.DB.prepare(`INSERT INTO booking_paid_resizes(id,code,room,before_date,before_start_min,before_end_min,
        target_date,target_start_min,target_end_min,created_at,updated_at)
      SELECT ?1,b.code,b.room,b.date,b.start_min,b.end_min,?6,?7,?8,?9,?9 ${ownedSchedule}
      AND b.code=?2 AND b.date=?3 AND b.start_min=?4 AND b.end_min=?5 AND (${activePayment})
      AND NOT EXISTS(SELECT 1 FROM booking_paid_resizes x WHERE x.code=b.code AND x.state IN ${ACTIVE})`)
      .bind(id,code,date,previousStart,previousEnd,targetDate,targetStart,targetEnd,now).run();
    if (Number(queued.meta?.changes)) return {id,state:'queued'};
  }catch(error){if(!/UNIQUE/i.test(String(error?.message)))throw error;}
  const same=await env.DB.prepare(`SELECT id,state FROM booking_paid_resizes WHERE code=?1 AND state IN ${ACTIVE}
    AND before_date=?2 AND before_start_min=?3 AND before_end_min=?4 AND target_date=?5 AND target_start_min=?6 AND target_end_min=?7`)
    .bind(code,date,previousStart,previousEnd,targetDate,targetStart,targetEnd).first();
  if (same) return same;
  throw changed();
}

export async function eligiblePaidBookingShorteningCodes(env,codes) {
  if (!codes.length || !syncEnabled(env)) return new Set();
  const rows=await env.DB.prepare(`SELECT b.code ${ownedSchedule}
    AND (${activePayment}) AND b.code IN (SELECT value FROM json_each(?1))`).bind(JSON.stringify(codes)).all();
  return new Set((rows.results || []).map(row=>row.code));
}

export async function paidBookingShorteningRows(env,codes) {
  if (!codes.length) return [];
  await ensurePaidResizeSchema(env);
  const rows=await env.DB.prepare(`SELECT code,state,target_date,target_start_min,target_end_min,error
    FROM booking_paid_resizes WHERE id IN (SELECT (SELECT id FROM booking_paid_resizes x WHERE x.code=value
      ORDER BY CASE WHEN state IN ${ACTIVE} THEN 0 ELSE 1 END,created_at DESC,id DESC LIMIT 1) FROM json_each(?1))`)
    .bind(JSON.stringify(codes)).all();
  return rows.results || [];
}

export async function paidBookingShorteningActive(env,code) {
  await ensurePaidResizeSchema(env);
  const active=await env.DB.prepare(`SELECT 1 FROM booking_paid_resizes WHERE code=?1 AND state IN ${ACTIVE} LIMIT 1`).bind(code).first();
  return !!active;
}

export async function abandonUnwrittenPaidResize(env,code) {
  await ensurePaidResizeSchema(env);
  await env.DB.prepare(`UPDATE booking_paid_resizes SET state='abandoned',lease_token=NULL,lease_until=NULL,error=NULL,updated_at=?2
    WHERE code=?1 AND state IN ${ACTIVE} AND phase='planned'
      AND EXISTS(SELECT 1 ${ownedSchedule} AND b.code=?1 AND (${settledCancellation}))`).bind(code,Date.now()).run();
}

export async function retryPaidBookingShortening(env,code,{now=Date.now()}={}) {
  if (!syncEnabled(env)) throw syncError('resize-disabled','스페이스클라우드 자동 연동을 확인해 주세요.',503);
  await ensurePaidResizeSchema(env);
  const retry=await env.DB.prepare(`UPDATE booking_paid_resizes SET state='queued',retry_at=0,attempts=0,
    lease_token=NULL,lease_until=NULL,error=NULL,updated_at=?2 WHERE code=?1 AND state='review'`).bind(code,now).run();
  if (!Number(retry.meta?.changes)) throw changed();
  return {state:'queued'};
}

const scopes = job => Object.fromEntries(['before','target'].map(key=>[key,bookingHoldScope({code:job.code,room:job.room,
  date:job[key+'_date'],start_min:job[key+'_start_min'],end_min:job[key+'_end_min'],marker:'SFWEB:'+job.code})]));

export async function claimPaidBookingShortening(env,{now=Date.now()}={}) {
  await ensurePaidResizeSchema(env);
  await env.DB.prepare(`UPDATE booking_paid_resizes SET state='review',lease_token=NULL,lease_until=NULL,updated_at=?1,
    error='외부 일정 반영을 확인해 주세요. 기존 예약 시간은 보호 중입니다.' WHERE state='leased' AND lease_until<=?1 AND attempts>=?2`)
    .bind(now,MAX_ATTEMPTS).run();
  const token=randomToken(24);
  const job=await env.DB.prepare(`UPDATE booking_paid_resizes SET state='leased',lease_token=?1,lease_until=?2,attempts=attempts+1,updated_at=?3
    WHERE id=(SELECT id FROM booking_paid_resizes WHERE (state='queued' AND retry_at<=?3 OR state='leased' AND lease_until<=?3)
      AND attempts<?4 ORDER BY created_at,id LIMIT 1) RETURNING *`).bind(token,now+LEASE_MS,now,MAX_ATTEMPTS).first();
  return job?{kind:'booking-resize',id:job.id,code:job.code,lease_token:token,phase:job.phase,...scopes(job)}:null;
}

function releasedSegments(before,target) {
  const retained=bookingSegments(target);
  return bookingSegments(before).flatMap(segment=>{
    const keep=retained.find(day=>day.date===segment.date);
    if(!keep)return [segment];
    return [{...segment,end_min:keep.start_min},{...segment,start_min:keep.end_min}].filter(part=>part.end_min>part.start_min);
  });
}

const sameSegments = (received,expected) => Array.isArray(received) && received.length===expected.length
  && expected.every((segment,index)=>['date','start_min','end_min','marker'].every(key=>received[index]?.[key]===segment[key]));

async function finishPaidResize(env,job,receipt,now) {
  const {before,target}=scopes(job),segments=bookingSegments(target),released=releasedSegments(before,target);
  if (job.phase!=='writing' || receipt?.shortened!==true || receipt.verified_blocked!==true || receipt.no_conflicts!==true
    || !Number.isFinite(receipt.observed_at) || receipt.observed_at<now-30000 || receipt.observed_at>now+5000
    || !['room','date','start_min','end_min','marker'].every(key=>receipt[key]===target[key])
    || !sameSegments(receipt.segments,segments) || !sameSegments(receipt.released_segments,released))
    throw syncError('resize-proof','스페이스클라우드 변경·유지 범위를 확인할 수 없습니다.');
  const original=[job.code,job.room,job.before_date,job.before_start_min,job.before_end_min];
  const condition=`EXISTS(SELECT 1 ${ownedSchedule} ${currentBase} AND ((${confirmedPayment}) OR (${settledCancellation})))`;
  const authorized=`EXISTS(SELECT 1 FROM booking_paid_resizes WHERE id=?5 AND lease_token=?6 AND state='succeeded' AND updated_at=?7)`;
  const saved=JSON.stringify({...target,segments,no_conflicts:true,verified_blocked:true,verified_released:false,observed_at:Math.min(now,receipt.observed_at),job_created_at:job.created_at});
  const fields=[job.code,job.target_date,job.target_start_min,job.target_end_min,job.id,job.lease_token,now];
  const results=await env.DB.batch([
    env.DB.prepare(`UPDATE booking_paid_resizes SET state='succeeded',error=NULL,updated_at=?8
      WHERE id=?6 AND lease_token=?7 AND state='leased' AND lease_until>?8 AND ${condition}`)
      .bind(...original,job.id,job.lease_token,now),
    env.DB.prepare(`UPDATE booking_requests SET date=?2,start_min=?3,end_min=?4,updated_at=datetime(?7/1000,'unixepoch','+9 hours')
      WHERE code=?1 AND ${authorized}`).bind(...fields),
    env.DB.prepare(`UPDATE reservations SET date=?2,start_min=?3,end_min=?4,updated_at=datetime(?7/1000,'unixepoch','+9 hours')
      WHERE code=?1 AND ${authorized}`).bind(...fields),
    env.DB.prepare(`UPDATE spacecloud_blocks SET date=?5,start_min=?6,end_min=?7,receipt_json=?8,verified_at=?9,updated_at=?4
      WHERE code=?1 AND EXISTS(SELECT 1 FROM booking_paid_resizes WHERE id=?2 AND lease_token=?3 AND state='succeeded' AND updated_at=?4)`)
      .bind(job.code,job.id,job.lease_token,now,target.date,target.start_min,target.end_min,saved,Math.min(now,receipt.observed_at)),
    // The new local hold covers the remaining times. Remove only this marker
    // from older snapshots, leaving other calendar events in place.
    env.DB.prepare(`UPDATE spacecloud_worker_calendar SET events_json=(SELECT json_group_array(json(value)) FROM json_each(events_json)
      WHERE json_extract(value,'$.marker') IS NOT ?1) WHERE room=?2 AND date IN (SELECT value FROM json_each(?3)) AND checked_at<=?4
      AND EXISTS(SELECT 1 FROM booking_paid_resizes WHERE id=?5 AND lease_token=?6 AND state='succeeded' AND updated_at=?4)`)
      .bind(before.marker,job.room,JSON.stringify(bookingSegments(before).map(segment=>segment.date)),now,job.id,job.lease_token),
    env.DB.prepare(`SELECT CASE WHEN NOT ${authorized} OR EXISTS(SELECT 1 FROM booking_requests b
      JOIN reservations r ON r.code=b.code JOIN spacecloud_blocks s ON s.code=b.code
      WHERE b.code=?1 AND b.date=?2 AND b.start_min=?3 AND b.end_min=?4 AND r.date=b.date AND r.start_min=b.start_min AND r.end_min=b.end_min
      AND ${bookingHoldMatchesSql('s','b')}) THEN 1 ELSE json('resize-incomplete') END`).bind(...fields)
  ]);
  if (!Number(results[0]?.meta?.changes)) throw changed();
  return {ok:true,code:job.code,state:'succeeded'};
}

export async function updatePaidBookingShortening(env,body,{now=Date.now()}={}) {
  await ensurePaidResizeSchema(env);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(body.id||'') || !/^[A-Za-z0-9_-]{20,64}$/.test(body.lease_token||'')) throw changed();
  const job=await env.DB.prepare('SELECT * FROM booking_paid_resizes WHERE id=?1 AND lease_token=?2').bind(body.id,body.lease_token).first();
  if (!job) throw changed();
  if (job.state==='succeeded' && body.action==='complete' && body.state==='succeeded')return {ok:true,code:job.code,state:'succeeded'};
  if (job.state!=='leased' || job.lease_until<=now) throw changed();
  if (body.action==='checkpoint' && body.phase==='writing') {
    const updated=await env.DB.prepare(`UPDATE booking_paid_resizes SET phase='writing',updated_at=?8 WHERE id=?6 AND lease_token=?7
      AND state='leased' AND lease_until>?8 AND EXISTS(SELECT 1 ${ownedSchedule} ${currentBase}
        AND ((${confirmedPayment}) OR (booking_paid_resizes.phase='writing' AND (${settledCancellation}))))`)
      .bind(job.code,job.room,job.before_date,job.before_start_min,job.before_end_min,job.id,job.lease_token,now).run();
    if (!Number(updated.meta?.changes)) throw changed();
    return {ok:true};
  }
  if (body.action!=='complete' || !['succeeded','retry','review'].includes(body.state)) throw changed();
  if (body.state==='succeeded')return finishPaidResize(env,job,body.receipt,now);
  const retry=body.state==='retry' && job.attempts<MAX_ATTEMPTS;
  const delay=Math.max(15000,Math.min(300000,Number(body.retry_after_ms)||60000));
  const error=retry?'스페이스클라우드 일정 확인을 다시 시도합니다.':'스페이스클라우드 변경 범위를 확인해 주세요. 기존 예약 시간은 보호 중입니다.';
  await env.DB.prepare(`UPDATE booking_paid_resizes SET state=?3,lease_token=NULL,lease_until=NULL,retry_at=?4,error=?5,updated_at=?6
    WHERE id=?1 AND lease_token=?2 AND state='leased' AND lease_until>?6`)
    .bind(job.id,job.lease_token,retry?'queued':'review',now+delay,error,now).run();
  return {ok:true,code:job.code,state:retry?'queued':'review'};
}

/** Recover the release if a full refund arrived during an edit. */
export async function paidResizeReleaseCandidates(env) {
  await ensurePaidResizeSchema(env);
  const result=await env.DB.prepare(`SELECT b.code ${ownedSchedule} AND (${settledCancellation})
    AND EXISTS(SELECT 1 FROM booking_paid_resizes x WHERE x.code=b.code
      AND (x.state IN ('succeeded','abandoned') OR x.phase='planned'))
    AND NOT EXISTS(SELECT 1 FROM booking_paid_resizes x WHERE x.code=b.code AND x.state IN ${ACTIVE} AND x.phase='writing') LIMIT 5`).all();
  return result.results || [];
}
