import { kstTimestamp,prepareBookings } from './booking.js';
import { syncEnabled,syncError } from './booking-spacecloud-sync.js';
import { payappConfig } from './booking-payapp.js';
import { assertCloudAdmission } from './booking-cloud-admission.js';

// Only a never-started synchronization may be reconstructed automatically.
// Any provider row or job history is evidence to retain for manual review.
// `now` is a SQL expression containing a Korean local timestamp, not epoch ms.
export function bookingSyncOrphanPredicate(b='b',s='s',{now='?1',missingOnly=false,initial=false}={}) {
  const missing=`${s}.code IS NULL`;
  const pending=`${s}.state='pending' AND ${s}.cancel_requested=0
    AND ${s}.room=${b}.room AND ${s}.date=${b}.date
    AND ${s}.start_min=${b}.start_min AND ${s}.end_min=${b}.end_min
    AND ${s}.marker='SFWEB:'||${b}.code AND length(${s}.access_token)>0
    AND ${s}.receipt_json IS NULL AND ${s}.verified_at IS NULL AND ${s}.error IS NULL`;
  const state=initial?`((${b}.status='requested' AND ${b}.payment_status='unpaid'
    AND (${b}.expires_at IS NULL OR ${b}.expires_at>${now})) OR (${b}.status='awaiting_payment' AND ${b}.payment_status='sync_pending'))`
    :`${b}.status='awaiting_payment' AND ${b}.payment_status='sync_pending'`;
  return `${state}
    AND length(${b}.code) BETWEEN 8 AND 64 AND ${b}.code NOT GLOB '*[^A-Za-z0-9_-]*'
    AND ${b}.payment_id IS NULL AND ${b}.payment_url IS NULL AND ${b}.paid_at IS NULL
    AND ${b}.refund_amount=0 AND ${b}.expiry_requested_at IS NULL
    AND ${b}.approved_at IS NULL AND ${b}.external_checked_at IS NULL
    AND (${b}.payment_expires_at IS NULL OR ${b}.payment_expires_at>${now})
    AND ${b}.room IN ('r1','r2','r3','r4','r5') AND date(${b}.date)=${b}.date
    AND ${b}.start_min>=0 AND ${b}.start_min<1440 AND ${b}.start_min%60=0
    AND ${b}.end_min>${b}.start_min AND ${b}.end_min-${b}.start_min<=1440 AND ${b}.end_min%60=0
    AND datetime(${b}.date,'+'||${b}.start_min||' minutes')>${now}
    AND (${missingOnly?missing:`${missing} OR (${pending})`})
    AND NOT EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.code=${b}.code OR p.replaced_for=${b}.code)
    AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds r WHERE r.code=${b}.code)
    AND NOT EXISTS(SELECT 1 FROM reservations r WHERE r.code=${b}.code)
    AND NOT EXISTS(SELECT 1 FROM booking_requests child WHERE child.reissued_from=${b}.code)
    AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=${b}.code)
    AND NOT EXISTS(SELECT 1 FROM spacecloud_payment_checks c WHERE c.code=${b}.code)
    AND NOT EXISTS(SELECT 1 FROM spacecloud_admin_links l WHERE l.sync_code=${b}.code OR l.reservation_code=${b}.code)`;
}

export async function bookingSyncRecoveryCandidate(env,code,{missingOnly=false}={}) {
  await prepareBookings(env);
  return env.DB.prepare(`SELECT b.* FROM booking_requests b LEFT JOIN spacecloud_blocks s ON s.code=b.code
    WHERE b.code=?2 AND ${bookingSyncOrphanPredicate('b','s',{missingOnly})}`)
    .bind(kstTimestamp(),code).first();
}

const recoveryError=error=>[
  'cloud-admission-unavailable','payapp-not-ready','sync-not-configured','sync-time-step','sync-start-state'
].includes(error?.code)?error.code:/booking-conflict/.test(String(error?.message||''))?'booking-conflict':'sync-recovery-unavailable';

/** Reconstruct at most five never-started jobs; provider issuance remains in the proved worker callback. */
export async function recoverBookingSyncOrphans(env) {
  const outcome={checked:0,recovered:0,skipped:0,failed:0,errors:[]};
  if(!syncEnabled(env))return outcome;
  let candidates;
  try {
    await prepareBookings(env);
    ({results:candidates}=await env.DB.prepare(`SELECT b.code FROM booking_requests b LEFT JOIN spacecloud_blocks s ON s.code=b.code
      WHERE ${bookingSyncOrphanPredicate()} ORDER BY b.created_at,b.code LIMIT 5`).bind(kstTimestamp()).all());
  }catch(error) {
    outcome.failed=1;outcome.errors.push({error:recoveryError(error)});return outcome;
  }
  for(const {code} of candidates||[]) {
    outcome.checked++;
    try {
      const booking=await bookingSyncRecoveryCandidate(env,code);
      if(!booking){outcome.skipped++;continue;}
      if(!payappConfig(env).ready)throw syncError('payapp-not-ready','온라인 예약 결제 연결을 확인해 주세요.',503);
      await assertCloudAdmission(env);
      const {startSynchronizedBooking}=await import('./booking-checkout.js');
      const result=await startSynchronizedBooking(env,booking,{repairOrphan:true,direct:false});
      if(result?.repaired)outcome.recovered++;else outcome.skipped++;
    }catch(error) {
      outcome.failed++;outcome.errors.push({code,error:recoveryError(error)});
    }
  }
  return outcome;
}
