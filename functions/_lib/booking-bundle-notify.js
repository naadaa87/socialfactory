import { sha256Hex,clean } from './auth.js';
import { prepareBookings,kstTimestamp } from './booking.js';
import { checkBookingBundle,pinBookingBundlePayer } from './booking-bundle.js';
import { paymentError } from './booking-payapp.js';
import { syncEnabled } from './booking-spacecloud-sync.js';
import { reconcileAdminReservations,adminReservationSyncStatus } from './admin-spacecloud-sync.js';
import { wakeCloudRunner } from './spacecloud-runner.js';
import { renderAligoMessage,sendAligo } from './aligo.js';
import { bookingDeliveryTemplate,usesDoorKey } from './booking-templates.js';
import { doorKey } from './door.js';
import {ensureBundleOperatorNotices,notifyBundleOperators} from './booking-bundle-operator-notify.js';
import {bookingStaffSmsSettings} from './booking-notify.js';

const phonePattern=/^01[016789]\d{7,8}$/;
const paid = row => row && !row.voided && row.payment_status==='paid' && row.paid_at && row.kind==='room_bundle'
  && row.paid_amount===row.total && row.payment_refund===0 && row.recorded_refund===0 && row.mul_no && !row.replaced_for;
const read=async(env,code)=>env.DB.prepare(`SELECT b.*,p.kind,p.status AS payment_status,p.amount AS paid_amount,
  p.refund_amount AS payment_refund,p.mul_no,p.paid_at,p.replaced_for,
  COALESCE((SELECT SUM(f.amount) FROM booking_payapp_refunds f WHERE f.code=p.code),0) AS recorded_refund FROM booking_bundles b
  JOIN booking_payapp_requests p ON p.code=b.code WHERE b.code=?1`).bind(code).first();
const sessionRows=async(env,code)=>(await env.DB.prepare(`SELECT r.*,s.date AS session_date,s.amount AS session_amount
  FROM booking_bundle_sessions s JOIN reservations r ON r.code=s.reservation_code WHERE s.bundle_code=?1 ORDER BY s.date`).bind(code).all()).results;
const optionsText=bundle=>bundle.options.map(option=>option.label+(option.fee?' '+Number(option.fee).toLocaleString('ko-KR')+'원':'')).join(', ');
function details(row) {
  const bundle=JSON.parse(row.details);
  if(!Array.isArray(bundle.sessions) || !bundle.sessions.length || bundle.sessions.length>31
    || new Set(bundle.sessions.map(session=>session.date)).size!==bundle.sessions.length
    || bundle.sessions.reduce((sum,session)=>sum+session.amount,0)!==row.total)throw paymentError('BUNDLE_DETAILS','일괄 결제의 일정과 금액을 확인해 주세요.');
  return bundle;
}
const localMatches=(bundle,rows,code)=>rows.length===bundle.sessions.length && bundle.sessions.every(session=>rows.some(row=>
  row.session_date===session.date && row.date===session.date && row.space===bundle.room
  && row.start_min===bundle.start_min && row.end_min===bundle.end_min && row.status==='confirmed'
  && row.amount===session.amount && row.session_amount===session.amount && row.pay_status==='paid'
  && row.refund_amount===0 && row.inquiry_ref===code));
export async function renameBookingBundle(env,{code,name:input,expectedCount}) {
  const name=clean(input,40);
  if(!name)throw paymentError('INVALID_BOOKER_NAME','예약자 이름을 입력해 주세요.',400);
  const row=await read(env,code);
  const incomplete=()=>paymentError('BUNDLE_SESSION_REVIEW','결제 상태와 전체 회차의 예약 확정을 먼저 확인해 주세요.');
  if(!paid(row) || row.confirmation_state!=='confirmed')throw incomplete();
  const bundle=details(row),sessions=await sessionRows(env,code);
  if(expectedCount!==undefined && expectedCount!==sessions.length)
    throw paymentError('BUNDLE_SESSION_COUNT','회차 수가 변경되었습니다. 예약 상세를 다시 열어 주세요.');
  if(!localMatches(bundle,sessions,code))throw incomplete();

  // Check the paid state and every linked row again inside the same D1 transaction.
  const confirmed=`EXISTS(SELECT 1 FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
    WHERE b.code=?1 AND b.voided=0 AND b.confirmation_state='confirmed'
      AND p.kind='room_bundle' AND p.status='paid' AND p.paid_at IS NOT NULL AND p.mul_no IS NOT NULL
      AND p.amount=b.total AND p.refund_amount=0 AND p.replaced_for IS NULL
      AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=b.code AND f.amount>0)
      AND (SELECT COUNT(*) FROM booking_bundle_sessions s JOIN reservations r ON r.code=s.reservation_code
        WHERE s.bundle_code=b.code AND r.inquiry_ref=b.code AND r.status='confirmed' AND r.pay_status='paid'
          AND r.refund_amount=0 AND r.amount=s.amount AND r.date=s.date)=?3)`;
  const results=await env.DB.batch([
    env.DB.prepare(`UPDATE booking_bundles SET booker_name=?2 WHERE code=?1 AND ${confirmed}`)
      .bind(code,name,sessions.length),
    env.DB.prepare(`UPDATE reservations SET customer_name=?2,updated_at=datetime('now','+9 hours')
      WHERE inquiry_ref=?1 AND code IN(SELECT reservation_code FROM booking_bundle_sessions WHERE bundle_code=?1)
        AND ${confirmed}`).bind(code,name,sessions.length)
  ]);
  if(Number(results[0]?.meta?.changes)!==1 || Number(results[1]?.meta?.changes)!==sessions.length)throw incomplete();
  return {name,count:sessions.length};
}

async function mark(env,code,state,error=null) {
  await env.DB.prepare('UPDATE booking_bundles SET confirmation_state=?2,confirmation_error=?3 WHERE code=?1').bind(code,state,error).run();
}
async function evidence(env,row) {
  const bundle=details(row),rows=await sessionRows(env,row.code);
  if(!paid(row) || !localMatches(bundle,rows,row.code) || !syncEnabled(env))return {bundle,rows,verified:0,valid:false};
  const states=await adminReservationSyncStatus(env,rows);
  const {results:proof}=await env.DB.prepare(`SELECT DISTINCT s.reservation_code FROM booking_bundle_sessions s
    JOIN reservations r ON r.code=s.reservation_code JOIN spacecloud_admin_links l ON l.reservation_code=r.code AND l.desired=1
    JOIN spacecloud_blocks x ON x.code=l.sync_code WHERE s.bundle_code=?1 AND l.room=r.space AND l.date=r.date
    AND l.original_start=r.start_min AND l.original_end=r.end_min AND x.room=r.space AND x.date=r.date
    AND x.start_min=(r.start_min/60)*60 AND x.end_min=((r.end_min+59)/60)*60
    AND x.marker='SFWEB:'||l.sync_code AND x.state='blocked' AND x.cancel_requested=0 AND x.verified_at IS NOT NULL`).bind(row.code).all();
  const good=new Set(proof.map(item=>item.reservation_code));
  const verified=states.filter(item=>good.has(item.code) && item.spacecloud_sync?.state==='blocked').length;
  return {bundle,rows,verified,problem:states.some(item=>['review','released'].includes(item.spacecloud_sync?.state)),valid:verified===bundle.sessions.length};
}

// Payer verification attaches a missing legacy phone; it never replaces a pinned recipient.
export async function verifyBookingBundlePayer(env,{code,mul_no,phone,payer_verified}) {
  if(payer_verified!==true || typeof mul_no!=='string')throw paymentError('PAYER_VERIFICATION','페이앱 원거래에서 확인한 결제자 번호인지 확인해 주세요.',400);
  await prepareBookings(env);
  const row=await read(env,code);
  if(!paid(row) || row.mul_no!==mul_no)throw paymentError('PAYMENT_MISMATCH','해당 일괄 결제의 승인 거래번호를 확인해 주세요.');
  await pinBookingBundlePayer(env,code,phone,'provider-verified');
}

async function registerSessions(env,row) {
  const bundle=details(row),linked=await sessionRows(env,row.code);
  if(linked.length) {
    if(!localMatches(bundle,linked,row.code))throw paymentError('BUNDLE_SESSION_REVIEW','기존 일괄 예약의 일정과 결제 연결을 확인해 주세요.');
    return {bundle,newlyRegistered:false};
  }
  if(bundle.sessions.some(session=>Date.parse(session.date+'T00:00:00+09:00')+bundle.start_min*60000<=Date.now()))
    throw paymentError('BUNDLE_PAST','이미 시작한 일정이 포함되어 있습니다. 운영자가 등록 내역을 확인해 주세요.');
  const availability=await checkBookingBundle(env,bundle);
  if(availability.some(session=>session.availability==='unverified')
    && availability.every(session=>['available','unverified'].includes(session.availability)))
    throw paymentError('BUNDLE_CALENDAR_UNAVAILABLE','외부 일정 조회를 다시 확인하고 있습니다. 확인이 끝날 때까지 예약 등록과 확정 안내를 보류합니다.',503);
  if(availability.some(session=>session.availability!=='available'))throw paymentError('BUNDLE_CONFLICT','일부 날짜의 예약 가능 여부를 확인해야 합니다. 결제 원장을 유지하고 일괄 등록을 보류합니다.');
  const statements=[];
  for(const session of bundle.sessions) {
    // Existing admin APIs accept at most 20 characters for reservation codes.
    const reservationCode='BG'+(await sha256Hex(row.code+'|'+session.date)).slice(0,18);
    statements.push(env.DB.prepare('INSERT INTO booking_bundle_sessions(bundle_code,date,reservation_code,amount) VALUES(?1,?2,?3,?4)')
      .bind(row.code,session.date,reservationCode,session.amount));
    statements.push(env.DB.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,phone,people,purpose,channel,
      amount,list_amount,amount_note,pay_method,pay_status,paid_at,inquiry_ref,memo)
      VALUES(?1,'confirmed',?2,?3,?4,?5,?6,?7,?8,'공간대관','web',?9,?9,'일괄 결제 회차별 배분','card_online','paid',?10,?11,?12)`)
      .bind(reservationCode,bundle.room,session.date,bundle.start_min,bundle.end_min,clean(row.booker_name || row.name,40)||'공간대관 고객',row.payer_phone||'',
        bundle.people,session.amount,row.paid_at.slice(0,10),row.code,
        (bundle.options.length?'[선택 옵션] '+bundle.options.map(option=>option.label).join(' · ')+'\n':'')
          +'홈페이지 일괄 결제 '+row.code+(bundle.options.length?' · '+optionsText(bundle):'')));
  }
  statements.push(env.DB.prepare("UPDATE booking_bundles SET confirmation_state='sync_pending',confirmation_error=NULL WHERE code=?1").bind(row.code));
  try {await env.DB.batch(statements);}
  catch(error) {
    const existing=await sessionRows(env,row.code);
    if(localMatches(bundle,existing,row.code))return {bundle,newlyRegistered:false};
    throw paymentError('BUNDLE_REGISTRATION','일정 충돌 또는 등록 상태를 확인해야 합니다. 일부 날짜만 임의 확정하지 않았습니다.');
  }
  return {bundle,newlyRegistered:true};
}

async function enqueueConfirmation(env,row,bundle) {
  if(!phonePattern.test(row.payer_phone||''))return false;
  const recipient=await sha256Hex(row.payer_phone),fingerprint=await sha256Hex(row.details+'|'+row.mul_no+'|'+recipient);
  await env.DB.prepare(`INSERT OR IGNORE INTO booking_bundle_notifications(code,recipient_hash,last4,confirmation_hash)
    SELECT ?1,?2,?3,?4 WHERE EXISTS(SELECT 1 FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
      WHERE b.code=?1 AND b.confirmation_state='confirmed' AND b.confirmed_at IS NOT NULL AND p.status='paid' AND p.refund_amount=0
      AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=p.code))`)
    .bind(row.code,recipient,row.payer_phone.slice(-4),fingerprint).run();
  return true;
}
function confirmationMessage(row,bundle,template,door_key) {
  const time=minutes=>String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
  const schedule=bundle.sessions.map(session=>session.date).join('\n')+'\n매회 '+time(bundle.start_min)+'~'+time(bundle.end_min)
    +(bundle.options.length?'\n옵션: '+optionsText(bundle):'');
  return renderAligoMessage(template,{예약번호:row.code,조회키:row.access_token,출입키:door_key,공간:bundle.room.slice(1)+'번룸',
    이용일시:schedule,인원:bundle.people,결제금액:Number(row.total).toLocaleString('ko-KR')});
}
async function sendConfirmation(env,code,{recoverSkipped=false}={}) {
  const job=await env.DB.prepare('SELECT * FROM booking_bundle_notifications WHERE code=?1').bind(code).first();
  const recovering=recoverSkipped===true && job?.state==='skipped' && job.message_id===null;
  if(!job || (job.state!=='queued' && !recovering))return {accepted:0};
  if(env.BOOKING_NOTIFY_CUSTOMER!=='1' || env.BOOKING_NOTIFY_LIVE!=='1' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(env.BOOKING_NOTIFY_START||'') || kstTimestamp()<env.BOOKING_NOTIFY_START)return {accepted:0,pending:true};
  const template=await bookingDeliveryTemplate(env,'confirmed');
  if(!template)return {accepted:0,pending:true};
  const row=await read(env,code),proof=row?await evidence(env,row):null;
  const recipient=row && phonePattern.test(row.payer_phone||'')?await sha256Hex(row.payer_phone):'';
  const hash=row?await sha256Hex(row.details+'|'+row.mul_no+'|'+recipient):'';
  if(!proof?.valid || row.confirmation_state!=='confirmed' || job.recipient_hash!==recipient || job.confirmation_hash!==hash) {
    await env.DB.prepare("UPDATE booking_bundle_notifications SET state='skipped',updated_at=datetime('now','+9 hours') WHERE code=?1 AND state='queued'").bind(code).run();
    return {accepted:0,skipped:true};
  }
  const message=confirmationMessage(row,proof.bundle,template,usesDoorKey(template) ? await doorKey(env,'b',row.code) : undefined);
  if(message.text.length>1000)throw paymentError('BUNDLE_MESSAGE','전체 일정이 알림톡 허용 길이를 초과합니다. 담당자가 안내 내용을 확인해 주세요.');
  if(recovering) {
    // Only an explicit admin send may resume a never-submitted, unchanged notice.
    const resumed=await env.DB.prepare(`UPDATE booking_bundle_notifications SET state='queued',updated_at=datetime('now','+9 hours')
      WHERE code=?1 AND state='skipped' AND message_id IS NULL AND recipient_hash=?2 AND confirmation_hash=?3
      AND EXISTS(SELECT 1 FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
        WHERE b.code=?1 AND b.voided=0 AND b.confirmation_state='confirmed' AND b.confirmed_at IS NOT NULL
        AND b.payer_phone=?4 AND b.details=?5 AND p.mul_no=?6 AND p.kind='room_bundle' AND p.replaced_for IS NULL
        AND p.status='paid' AND p.paid_at IS NOT NULL AND p.amount=b.total AND p.refund_amount=0
        AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=p.code))`)
      .bind(code,recipient,hash,row.payer_phone,row.details,row.mul_no).run();
    if(!Number(resumed.meta?.changes))return {accepted:0};
  }
  const claim=await env.DB.prepare(`UPDATE booking_bundle_notifications SET state='sending',updated_at=datetime('now','+9 hours')
    WHERE code=?1 AND state='queued' AND confirmation_hash=?2 AND EXISTS(SELECT 1 FROM booking_payapp_requests p
      JOIN booking_bundles b ON b.code=p.code WHERE p.code=?1 AND p.status='paid' AND p.refund_amount=0 AND b.confirmation_state='confirmed'
      AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=p.code))`)
    .bind(code,hash).run();
  if(!Number(claim.meta?.changes))return {accepted:0};
  const finalRow=await read(env,code),finalProof=finalRow?await evidence(env,finalRow):null;
  if(!finalProof?.valid || finalRow.confirmation_state!=='confirmed' || finalRow.payer_phone!==row.payer_phone || finalRow.details!==row.details || finalRow.mul_no!==row.mul_no) {
    await env.DB.prepare("UPDATE booking_bundle_notifications SET state='skipped',updated_at=datetime('now','+9 hours') WHERE code=?1 AND state='sending' AND message_id IS NULL").bind(code).run();
    return {accepted:0,skipped:true};
  }
  try {
    const result=await sendAligo({...env,ALIGO_TEST_MODE:'N'},{phone:row.payer_phone},message,template);
    await env.DB.prepare("UPDATE booking_bundle_notifications SET state='accepted',message_id=?2,updated_at=datetime('now','+9 hours') WHERE code=?1 AND state='sending'").bind(code,result.messageId).run();
    return {accepted:1};
  } catch(error) {
    const state=error.retryable===false?'unknown':'failed';
    await env.DB.prepare("UPDATE booking_bundle_notifications SET state=?2,updated_at=datetime('now','+9 hours') WHERE code=?1 AND state='sending'").bind(code,state).run();
    return {accepted:0,[state]:1};
  }
}

async function cleanupRefundedBundle(env,row) {
  if(row.kind!=='room_bundle' || row.payment_status!=='refunded' || !row.paid_at || row.paid_amount!==row.total || row.payment_refund!==row.total)return false;
  await env.DB.batch([
    env.DB.prepare(`UPDATE reservations SET status='cancelled',pay_status='refunded',refund_amount=amount,
      refunded_at=COALESCE(refunded_at,datetime('now','+9 hours')),cancelled_at=COALESCE(cancelled_at,datetime('now','+9 hours')),
      cancel_reason='일괄 페이앱 전액환불 확인',updated_at=datetime('now','+9 hours')
      WHERE inquiry_ref=?1 AND code IN(SELECT reservation_code FROM booking_bundle_sessions WHERE bundle_code=?1)
        AND EXISTS(SELECT 1 FROM booking_payapp_requests p JOIN booking_bundles b ON b.code=p.code
          WHERE p.code=?1 AND p.kind='room_bundle' AND p.status='refunded' AND p.amount=b.total AND p.refund_amount=b.total)`)
      .bind(row.code),
    env.DB.prepare("UPDATE booking_bundles SET confirmation_state='refunded',confirmation_error=NULL WHERE code=?1 AND EXISTS(SELECT 1 FROM booking_payapp_requests WHERE code=?1 AND status='refunded' AND refund_amount=amount)").bind(row.code),
    env.DB.prepare("UPDATE booking_bundle_notifications SET state='skipped',updated_at=datetime('now','+9 hours') WHERE code=?1 AND state='queued'").bind(row.code)
  ]);
  if(syncEnabled(env)){await reconcileAdminReservations(env);await wakeCloudRunner(env);}
  return true;
}

export async function reconcileBookingBundle(env,code,{send=true,wake=true,recoverSkipped=false}={}) {
  await prepareBookings(env);
  let operatorSchema=true;
  try {await ensureBundleOperatorNotices(env);}catch {operatorSchema=false;console.error('bundle-operator-notices: schema unavailable');}
  let row=await read(env,code);
  if(!row)throw paymentError('BUNDLE_NOT_FOUND','일괄 결제 내역을 찾지 못했습니다.',404);
  await env.DB.prepare('UPDATE booking_bundles SET confirmation_checked_at=?2 WHERE code=?1').bind(code,Date.now()).run();
  if(await cleanupRefundedBundle(env,row))return {accepted:0,state:'refunded'};
  if(!paid(row)) {
    await mark(env,code,['requested','pending'].includes(row.payment_status)?'awaiting_payment':'review','payment-not-settled');
    await env.DB.prepare("UPDATE booking_bundle_notifications SET state='skipped',updated_at=datetime('now','+9 hours') WHERE code=?1 AND state='queued'").bind(code).run();
    return {accepted:0,state:'review'};
  }
  let registration;
  try {registration=await registerSessions(env,row);}
  catch(error){
    const retryable=error.code==='BUNDLE_CALENDAR_UNAVAILABLE',state=retryable?'paid':'review';
    await mark(env,code,state,error.code||'registration-review');
    return {accepted:0,state,error:error.code||'registration-review',...(retryable?{pending:true,registered:0,verified:0}:{})};
  }
  if(!syncEnabled(env)){await mark(env,code,'review','sync-disabled');return {accepted:0,state:'review'};}
  await reconcileAdminReservations(env);
  row=await read(env,code);
  const proof=await evidence(env,row);
  if(!proof.valid) {const state=proof.problem?'review':'sync_pending';await mark(env,code,state,proof.problem?'hold-review':null);if(wake||registration.newlyRegistered)await wakeCloudRunner(env);return {accepted:0,state,registered:proof.rows.length,verified:proof.verified};}
  await env.DB.prepare(`UPDATE booking_bundles SET confirmation_state='confirmed',confirmed_at=COALESCE(confirmed_at,datetime('now','+9 hours')),confirmation_error=NULL
    WHERE code=?1 AND EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE code=?1 AND status='paid' AND refund_amount=0
      AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds f WHERE f.code=p.code))`).bind(code).run();
  row=await read(env,code);
  const delivered=await Promise.allSettled([
    (async()=>{await enqueueConfirmation(env,row,proof.bundle);return send?sendConfirmation(env,code,{recoverSkipped}):{accepted:0};})(),
    operatorSchema?notifyBundleOperators(env,row,proof.bundle,{readCurrent:()=>read(env,code),verifyCurrent:current=>evidence(env,current),send}):Promise.resolve({error:'operator-schema-unavailable'})
  ]);
  if(delivered[0].status==='rejected')throw delivered[0].reason;
  if(delivered[1].status==='rejected')console.error('bundle-operator-notices: processing unavailable');
  return {state:'confirmed',registered:proof.rows.length,verified:proof.verified,...delivered[0].value,
    operator:delivered[1].status==='fulfilled'?delivered[1].value:{error:'operator-queue-unavailable'}};
}
export async function runBookingBundleConfirmations(env,{code=null,limit=5}={}) {
  await prepareBookings(env);
  let operatorReady=false,operatorStart=null;
  try {await ensureBundleOperatorNotices(env);const settings=await bookingStaffSmsSettings(env);operatorReady=settings.ready && settings.staff.length===2;operatorStart=settings.start;}
  catch {console.error('bundle-operator-notices: schema unavailable');}
  const operatorCondition=operatorReady?`OR (p.paid_at>=?2 AND p.paid_at>=(SELECT started_at FROM booking_bundle_operator_policy WHERE id=1) AND (
    NOT EXISTS(SELECT 1 FROM booking_bundle_operator_events e WHERE e.code=b.code)
    OR EXISTS(SELECT 1 FROM booking_bundle_operator_events e WHERE e.code=b.code AND e.eligible=1) AND (
      (SELECT COUNT(*) FROM booking_bundle_operator_notices o WHERE o.code=b.code)<2
      OR EXISTS(SELECT 1 FROM booking_bundle_operator_notices o WHERE o.code=b.code AND o.state='queued'))))`:'';
  const codes=code?[code]:(await env.DB.prepare(`SELECT b.code FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code
    LEFT JOIN booking_bundle_notifications n ON n.code=b.code
    WHERE p.kind='room_bundle' AND p.paid_at IS NOT NULL AND (
      p.status='paid' AND p.refund_amount=0 AND b.voided=0 AND b.confirmation_state<>'review'
        AND (b.confirmation_state<>'confirmed' OR n.state='queued' OR n.code IS NULL AND b.payer_phone IS NOT NULL ${operatorCondition})
      OR p.status='refunded' AND b.confirmation_state<>'refunded'
        AND EXISTS(SELECT 1 FROM booking_bundle_sessions s WHERE s.bundle_code=b.code)
      OR p.status='partial_refund' AND b.confirmation_state<>'review'
        AND EXISTS(SELECT 1 FROM booking_bundle_sessions s WHERE s.bundle_code=b.code))
    ORDER BY COALESCE(b.confirmation_checked_at,0),b.created_at,b.code LIMIT ?1`).bind(Math.max(1,Math.min(20,limit)),...(operatorReady?[operatorStart]:[])).all()).results.map(row=>row.code);
  const results=[];
  for(const item of codes)try{results.push({code:item,...await reconcileBookingBundle(env,item,{wake:!!code})});}catch{results.push({code:item,state:'review',error:'bundle-processing'});}
  await env.DB.prepare("UPDATE booking_bundle_notifications SET state='unknown',updated_at=datetime('now','+9 hours') WHERE state='sending' AND updated_at<datetime('now','+9 hours','-10 minutes')").run();
  return {results,accepted:results.reduce((sum,result)=>sum+(result.accepted||0),0)};
}
export async function scheduleBookingBundleConfirmations(env,waitUntil,{code=null}={}) {
  const task=runBookingBundleConfirmations(env,{code}).catch(()=>console.error('bundle-confirmations: processing unavailable'));
  if(typeof waitUntil==='function')try{waitUntil(task);return;}catch{}
  await task;
}
