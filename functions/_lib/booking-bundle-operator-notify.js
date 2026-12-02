import {sha256Hex} from './auth.js';
import {kstTimestamp} from './booking.js';
import {bookingStaffSmsSettings} from './booking-notify.js';
import {formatBookingStaffSms,staffSmsBytes} from './booking-staff-sms.js';
import {sendAligoSms} from './guest-sms.js';

export const BUNDLE_OPERATOR_SCHEMA=[
  `CREATE TABLE IF NOT EXISTS booking_bundle_operator_policy (id INTEGER PRIMARY KEY CHECK(id=1),started_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS booking_bundle_operator_events (code TEXT PRIMARY KEY,eligible INTEGER NOT NULL,reason TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')))`,
  `CREATE TABLE IF NOT EXISTS booking_bundle_operator_notices (code TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'bundle_confirmed',
    version INTEGER NOT NULL DEFAULT 0,recipient TEXT NOT NULL,recipient_hash TEXT NOT NULL,last4 TEXT NOT NULL,
    confirmation_hash TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'queued',message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),updated_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')),
    PRIMARY KEY(code,recipient))`
];
// Run these two statements atomically, in this order, when pre-seeding production.
// Existing paid IDs are excluded even when a late callback has a boundary timestamp.
export const BUNDLE_OPERATOR_BASELINE_SQL=`INSERT OR IGNORE INTO booking_bundle_operator_events(code,eligible,reason)
  SELECT b.code,0,'paid-before-activation' FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
  WHERE p.kind='room_bundle' AND p.paid_at IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM booking_bundle_operator_policy WHERE id=1)`;
export async function ensureBundleOperatorNotices(env) {
  await env.DB.batch(BUNDLE_OPERATOR_SCHEMA.map(sql=>env.DB.prepare(sql)));
  await env.DB.batch([
    env.DB.prepare(BUNDLE_OPERATOR_BASELINE_SQL),
    env.DB.prepare('INSERT OR IGNORE INTO booking_bundle_operator_policy(id,started_at) VALUES(1,?1)').bind(kstTimestamp())
  ]);
  await env.DB.prepare(`UPDATE booking_bundle_operator_notices SET state='unknown',updated_at=datetime('now','+9 hours')
    WHERE state='sending' AND updated_at<datetime('now','+9 hours','-10 minutes')`).run();
}

function settled(row) {
  return row && !row.voided && row.kind==='room_bundle' && row.payment_status==='paid' && !!row.paid_at && !!row.mul_no
    && !row.replaced_for && row.paid_amount===row.total && row.payment_refund===0 && row.recorded_refund===0
    && row.confirmation_state==='confirmed' && !!row.confirmed_at;
}
const fingerprint=row=>sha256Hex(JSON.stringify([row.details,row.mul_no,row.total]));

export function bundleOperatorMessage(row,bundle) {
  const time=value=>String(Math.floor(value/60)).padStart(2,'0')+':'+String(value%60).padStart(2,'0');
  const text='[소셜팩토리] 일괄대관 결제 완료\n'+row.code+'\n'+bundle.room.slice(1)+'번룸 · '+bundle.people+'명 · '+bundle.sessions.length+'회\n'
    +bundle.sessions.map(session=>session.date).join('\n')+'\n매회 '+time(bundle.start_min)+'~'+time(bundle.end_min)
    +'\n합계 '+Number(row.total).toLocaleString('ko-KR')+'원\n옵션은 회차당 기준';
  const options=bundle.options.map(option=>/^노트북\s*1대$/.test(option.label)
    ?{label:'노트북',quantity:1,unit:'대'}:{label:option.label});
  const result=formatBookingStaffSms({text,long:true},{options});
  if(staffSmsBytes(result.text)>2000)throw Object.assign(new Error('bundle-staff-message-too-long'),{confirmedFailure:true});
  return result;
}

// Customer and operator deliveries have separate outboxes. No former accepted,
// uncertain or rejected operator submission is automatically sent again.
export async function notifyBundleOperators(env,row,bundle,{readCurrent,verifyCurrent,send=true}={}) {
  const out={accepted:0,failed:0,unknown:0};
  if(!settled(row))return out;
  const policy=await env.DB.prepare('SELECT started_at FROM booking_bundle_operator_policy WHERE id=1').first();
  if(!policy || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(policy.started_at))return out;
  const eligible=row.paid_at>=policy.started_at;
  await env.DB.prepare(`INSERT OR IGNORE INTO booking_bundle_operator_events(code,eligible,reason) VALUES(?1,?2,?3)`)
    .bind(row.code,eligible?1:0,eligible?'paid-after-activation':'payment-before-cutoff').run();
  const event=await env.DB.prepare('SELECT eligible FROM booking_bundle_operator_events WHERE code=?1').bind(row.code).first();
  if(event?.eligible!==1)return out;
  const settings=await bookingStaffSmsSettings(env);
  if(settings.staff.length!==2 || !settings.start || row.paid_at<settings.start)return {...out,pending:true};
  const hash=await fingerprint(row);
  for(const [index,phone] of settings.staff.entries()) {
    await env.DB.prepare(`INSERT OR IGNORE INTO booking_bundle_operator_notices(code,recipient,recipient_hash,last4,confirmation_hash)
      VALUES(?1,?2,?3,?4,?5)`).bind(row.code,'staff'+index,await sha256Hex(phone),phone.slice(-4),hash).run();
  }
  if(!send || !settings.ready)return {...out,pending:true};
  const {results:jobs}=await env.DB.prepare("SELECT * FROM booking_bundle_operator_notices WHERE code=?1 AND state='queued' ORDER BY recipient").bind(row.code).all();
  for(const job of jobs) {
    const phone=settings.staff[Number(job.recipient.replace('staff',''))];
    const update=(state,id=null)=>env.DB.prepare(`UPDATE booking_bundle_operator_notices SET state=?3,message_id=?4,updated_at=datetime('now','+9 hours')
      WHERE code=?1 AND recipient=?2 AND state='sending'`).bind(row.code,job.recipient,state,id).run();
    if(!phone || phone.slice(-4)!==job.last4 || await sha256Hex(phone)!==job.recipient_hash || job.confirmation_hash!==hash) {
      await env.DB.prepare("UPDATE booking_bundle_operator_notices SET state='skipped',updated_at=datetime('now','+9 hours') WHERE code=?1 AND recipient=?2 AND state='queued'").bind(row.code,job.recipient).run();continue;
    }
    const current=await readCurrent(),proof=current && await verifyCurrent(current);
    if(!settled(current) || !proof?.valid || await fingerprint(current)!==hash) {
      await env.DB.prepare("UPDATE booking_bundle_operator_notices SET state='skipped',updated_at=datetime('now','+9 hours') WHERE code=?1 AND recipient=?2 AND state='queued'").bind(row.code,job.recipient).run();continue;
    }
    const claim=await env.DB.prepare(`UPDATE booking_bundle_operator_notices SET state='sending',updated_at=datetime('now','+9 hours')
      WHERE code=?1 AND recipient=?2 AND state='queued' AND confirmation_hash=?3
      AND EXISTS(SELECT 1 FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
        WHERE b.code=?1 AND b.voided=0 AND b.confirmation_state='confirmed' AND b.confirmed_at IS NOT NULL
        AND b.details=?4 AND p.kind='room_bundle' AND p.status='paid' AND p.paid_at IS NOT NULL AND p.mul_no=?5
        AND p.amount=b.total AND p.refund_amount=0 AND p.replaced_for IS NULL
        AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=p.code))`)
      .bind(row.code,job.recipient,hash,row.details,row.mul_no).run();
    if(!Number(claim.meta?.changes))continue;
    const latest=await readCurrent(),latestProof=latest && await verifyCurrent(latest);
    if(!settled(latest) || !latestProof?.valid || await fingerprint(latest)!==hash) {await update('skipped');continue;}
    try {
      const message=bundleOperatorMessage(latest,latestProof.bundle);
      const result=await sendAligoSms(env,phone,message.text,{long:message.long});
      await update('accepted',result.messageId);out.accepted++;
    }catch(error){const state=error.confirmedFailure===true?'failed':'unknown';await update(state);out[state]++;}
  }
  return out;
}
