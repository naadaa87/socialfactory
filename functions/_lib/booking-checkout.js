import { randomToken } from './auth.js';
import { getBooking, kstTimestamp,applyBookingPayment,prepareBookings } from './booking.js';
import { createBookingPayment, cancelBookingPayment, checkoutUrl, payappConfig, ensurePayappSchema, validPayappUrl } from './booking-payapp.js';
import { payappPaymentConfig } from './payapp.js';
import { syncEnabled, getSync, enqueueSync, queueRelease, requireVerifiedBlock,requireCurrentCheckoutRead,syncError,bookingSegments,ensureUnpaidBookingSync } from './booking-spacecloud-sync.js';
import { assertCloudAdmission } from './booking-cloud-admission.js';
import {abandonUnwrittenPaidResize,paidBookingShorteningActive,paidResizeReleaseCandidates} from './booking-paid-resize.js';
import {LAPTOP_FEE} from './booking-options.js';
import { bookingHoldScope,bookingHoldMatchesSql,holdStartSql,holdEndSql } from './booking-hold-scope.js';

export const bookingPaymentHoldMinutes = env => Math.max(5,Math.min(60,Number(env.BOOKING_PAYMENT_HOLD_MINUTES) || 60));
const pendingHoldMinutes=env=>Math.min(15,bookingPaymentHoldMinutes(env));
const invoiceReviewMemo='결제요청 결과 확인 필요. 외부 시간 확보 유지.';

export function bookingPaymentDeadline(env, booking, synchronized) {
  const start = Date.parse(booking.date+'T00:00:00+09:00') + booking.start_min*60000;
  const time = value => value ? Date.parse(value.replace(' ','T')+'+09:00') : Infinity;
  const expiry = !booking.payment_expires_at && synchronized && booking.payment_link_mode!=='direct' && !booking.reissued_from
    ? time(booking.approved_at || booking.created_at) + bookingPaymentHoldMinutes(env)*60000
    : time(booking.payment_expires_at);
  return Math.min(start,expiry);
}

export function bookingPaymentOpen(env, booking, synchronized) {
  return booking?.status==='awaiting_payment' && booking.payment_status==='pending'
    && bookingPaymentDeadline(env,booking,synchronized)>Date.now();
}

export const syncStatusUrl = row => '/booking-status?code='+encodeURIComponent(row.code)+'&t='+encodeURIComponent(row.access_token);

export {LAPTOP_FEE};

/** Replace the invoice without changing the reservation or its external hold. */
export async function addBookingLaptop(env, code, expectedAmount) {
  let booking=await getBooking(env,code);
  const block=await getSync(env,code);
  if(!booking || booking.status!=='awaiting_payment' || booking.paid_at || booking.refund_amount || block?.state!=='blocked' || block.cancel_requested
    || bookingPaymentDeadline(env,booking,true)<=Date.now() || !payappConfig(env).ready)
    throw syncError('laptop-state','시간 확보와 미결제가 확인된 신청만 변경할 수 있습니다.');
  if(booking.laptop_fee!==0 && (booking.laptop_fee!==LAPTOP_FEE || booking.amount!==expectedAmount+LAPTOP_FEE))
    throw syncError('laptop-amount','현재 청구 금액을 다시 확인해 주세요.');
  if(booking.laptop_fee===LAPTOP_FEE && booking.payment_status==='pending' && booking.payment_url)return booking;

  if(!booking.laptop_fee) {
    if(booking.amount!==expectedAmount)throw syncError('laptop-amount','현재 청구 금액을 다시 확인해 주세요.');
    const claim=await env.DB.prepare(`UPDATE booking_requests SET payment_status='replacing',updated_at=?2
      WHERE code=?1 AND status='awaiting_payment' AND payment_status='pending' AND amount=?3 AND laptop_fee=0
      AND paid_at IS NULL AND refund_amount=0 AND EXISTS(SELECT 1 FROM spacecloud_blocks s WHERE s.code=?1 AND s.state='blocked' AND s.cancel_requested=0)
      AND EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.code=?1 AND p.kind='room' AND p.mul_no=booking_requests.payment_id
        AND p.amount=?3 AND p.paid_at IS NULL AND p.refund_amount=0 AND p.status IN ('requested','pending'))`)
      .bind(code,kstTimestamp(),expectedAmount).run();
    try {
      if(Number(claim.meta?.changes))await cancelBookingPayment(env,{booking,memo:'노트북 추가로 미결제 청구 교체'});
      const time=kstTimestamp();
      await env.DB.batch([
        env.DB.prepare(`UPDATE booking_payapp_requests SET code='VOID-'||mul_no,replaced_for=?1,updated_at=?3
          WHERE code=?1 AND kind='room' AND status='cancelled' AND paid_at IS NULL AND refund_amount=0 AND mul_no=?2
          AND EXISTS(SELECT 1 FROM booking_requests b WHERE b.code=?1 AND b.status='awaiting_payment'
            AND b.payment_status='replacing' AND b.paid_at IS NULL AND b.refund_amount=0 AND b.payment_id=?2)`)
          .bind(code,booking.payment_id,time),
        env.DB.prepare(`UPDATE booking_requests SET amount=amount+?4,laptop_fee=?4,payment_id=NULL,payment_url=NULL,payment_status='creating',updated_at=?3
          WHERE code=?1 AND status='awaiting_payment' AND payment_status='replacing' AND laptop_fee=0 AND paid_at IS NULL AND refund_amount=0
          AND payment_id=?2 AND EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.replaced_for=?1 AND p.mul_no=?2 AND p.status='cancelled')`)
          .bind(code,booking.payment_id,time,LAPTOP_FEE)
      ]);
    }catch(error){
      await env.DB.prepare("UPDATE booking_requests SET payment_status='review',updated_at=?2,memo='이전 청구 취소 결과 확인 필요. 기존 시간 확보 유지.' WHERE code=?1 AND payment_status='replacing'")
        .bind(code,kstTimestamp()).run();
      throw error;
    }
    booking=await getBooking(env,code);
  }
  if(booking.laptop_fee===LAPTOP_FEE && booking.payment_status==='pending' && booking.payment_url)return booking;
  if(booking.laptop_fee!==LAPTOP_FEE || !['creating','pending'].includes(booking.payment_status))
    throw syncError('laptop-replacing','현재 청구를 교체할 수 없습니다. 결제 상태를 확인해 주세요.');

  try {
    const payment=await createBookingPayment(env,{booking});
    await env.DB.prepare(`UPDATE booking_requests SET payment_id=?2,payment_url=?3,
      payment_status=CASE WHEN payment_status='creating' THEN 'pending' ELSE payment_status END,updated_at=?4
      WHERE code=?1 AND laptop_fee=?5 AND status='awaiting_payment' AND payment_status IN ('creating','pending','paid_verifying')`)
      .bind(code,String(payment.id),payment.url,kstTimestamp(),LAPTOP_FEE).run();
    return getBooking(env,code);
  }catch(error){
    // A concurrent request may have inserted the provider claim already. Let the
    // request that owns that claim finish without changing the booking state.
    const provider=await env.DB.prepare('SELECT status FROM booking_payapp_requests WHERE code=?1').bind(code).first();
    if(provider?.status!=='creating')await env.DB.prepare("UPDATE booking_requests SET payment_status='review',updated_at=?2,memo='새 청구 발급 결과 확인 필요. 기존 시간 확보 유지.' WHERE code=?1 AND payment_status IN ('creating','pending') AND payment_url IS NULL")
      .bind(code,kstTimestamp()).run();
    throw error;
  }
}

/** Preserve the original provider record and create at most one replacement for it. */
export async function reissueExpiredBooking(env, original) {
  const replacement=()=>env.DB.prepare('SELECT code FROM booking_requests WHERE reissued_from=?1').bind(original.code).first();
  const existing=await replacement();
  if(existing)return existing.code;
  if(!syncEnabled(env) || !payappConfig(env).ready)
    throw syncError('reissue-unavailable','스페이스클라우드와 페이앱 연결을 확인해 주세요.',503);
  if(original.status!=='expired' || original.payment_status!=='cancelled')
    throw syncError('reissue-state','미결제 만료와 기존 청구 취소가 확인된 예약만 재발급할 수 있습니다.');
  bookingSegments(bookingHoldScope(original));
  await assertCloudAdmission(env);

  const now=Date.now(),code='B'+original.date.replace(/-/g,'').slice(2)+'-'+randomToken(9).replace(/[^A-Za-z0-9]/g,'').slice(0,10).toUpperCase();
  // The booking overlap triggers apply to the new hold. All three rows become visible together.
  const results=await env.DB.batch([
    env.DB.prepare(`INSERT INTO booking_requests
      (code,submission_id,fingerprint,created_at,updated_at,status,room,date,start_min,end_min,people,
      customer_name,phone,email,company,purpose,purpose_detail,requests,amount,consent,notice_version,
      payment_status,payment_expires_at,reissued_from,laptop_fee,options_json,memo,payment_link_mode)
      SELECT ?2,?3,b.fingerprint,?4,?4,'awaiting_payment',b.room,b.date,b.start_min,b.end_min,b.people,
      b.customer_name,b.phone,b.email,b.company,b.purpose,b.purpose_detail,b.requests,b.amount,b.consent,b.notice_version,
      'sync_pending',datetime(b.date,'+'||b.start_min||' minutes'),b.code,b.laptop_fee,b.options_json,b.memo,b.payment_link_mode
      FROM booking_requests b JOIN booking_payapp_requests p ON p.code=b.code
      JOIN spacecloud_blocks s ON s.code=b.code
      WHERE b.code=?1 AND b.status='expired' AND b.payment_status='cancelled' AND b.paid_at IS NULL AND b.refund_amount=0
      AND s.state='released' AND ${bookingHoldMatchesSql('s','b')} AND p.kind='room' AND p.status='cancelled' AND p.mul_no=b.payment_id
      AND p.paid_at IS NULL AND p.refund_amount=0 AND datetime(b.date,'+'||${holdStartSql('b.start_min')}||' minutes')>?4
      AND NOT EXISTS(SELECT 1 FROM booking_requests r WHERE r.reissued_from=b.code)`)
      .bind(original.code,code,randomToken(),kstTimestamp(now)),
    env.DB.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,created_at,updated_at)
      SELECT code,room,date,${holdStartSql('start_min')},${holdEndSql('end_min')},'SFWEB:'||code,?3,?4,?4
      FROM booking_requests WHERE code=?1 AND reissued_from=?2`)
      .bind(code,original.code,randomToken(),now),
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT ?3,code,room,'block',?4,?4 FROM booking_requests WHERE code=?1 AND reissued_from=?2`)
      .bind(code,original.code,randomToken(18),now)
  ]);
  if(Number(results[0]?.meta?.changes))return code;
  const concurrent=await replacement();
  if(concurrent)return concurrent.code;
  throw syncError('reissue-state','이용 시작 시각이나 기존 결제·시간 해제 상태를 다시 확인해 주세요.');
}

export async function startSynchronizedBooking(env, booking,options={}) {
  if (!syncEnabled(env)) return null;
  if (!payappConfig(env).ready) throw syncError('payapp-not-ready','온라인 예약 결제를 준비 중입니다. 담당자에게 문의해 주세요.',503);
  return ensureUnpaidBookingSync(env,booking,options);
}

/** Only a proved external block may reach the provider. Replayed worker acks are safe. */
export async function onSyncCompleted(env, code,{recoverCompleted=false,deferFirstInvoice}={}) {
  const [block,booking]=await Promise.all([getSync(env,code),getBooking(env,code)]);
  if (!block || !booking) return;
  if(recoverCompleted && !await completedUnpaidSyncCandidate(env,code))return;
  if (block.state==='released' || block.state==='conflict') {
    await ensurePayappSchema(env);
    const payment=await env.DB.prepare('SELECT status FROM booking_payapp_requests WHERE code=?1').bind(code).first();
    if (payment && !['failed','cancelled','refunded'].includes(payment.status)) {
      await env.DB.prepare(`UPDATE booking_requests SET status='payment_review',payment_status='review',
        memo='외부 시간 해제 후 결제내역 확인 필요',updated_at=?2 WHERE code=?1`).bind(code,kstTimestamp()).run();
      return;
    }
    await env.DB.prepare(`UPDATE booking_requests SET
      status=CASE WHEN status='expired' OR (?3='released' AND expiry_requested_at IS NOT NULL AND paid_at IS NULL AND refund_amount=0) THEN 'expired' ELSE 'cancelled' END,
      payment_status=CASE WHEN payment_status='refunded' THEN payment_status ELSE 'cancelled' END,
      updated_at=?2 WHERE code=?1 AND status IN ('requested','awaiting_payment','cancelled','expired')
      AND payment_status NOT IN ('paid','paid_verifying','review','refund_pending')
      AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests p WHERE p.code=booking_requests.code AND p.status IN ('paid','review','partial_refund'))`).bind(code,kstTimestamp(),block.state).run();
    return;
  }
  if(block.state==='blocked' && !block.cancel_requested && booking.status==='awaiting_payment' && booking.payment_status==='paid_verifying') {
    try {
      await requireVerifiedBlock(env,booking);
      await applyBookingPayment(env,{code,id:booking.payment_id,state:'paid',paid_at:booking.paid_at,external_verified:true});
    } catch(error) {
      // A proof that aged past the freshness limit before finalization must not
      // leave a paid booking waiting forever: ask the worker for a new check.
      if(error?.code!=='sync-not-ready')throw error;
      await enqueueSync(env,await getBooking(env,code),'verify');
    }
    return;
  }
  if (block.cancel_requested || block.state!=='blocked' || booking.status!=='awaiting_payment' || booking.payment_status!=='sync_pending') return;
  const issue=issueSynchronizedBookingPayment(env,booking,block,{recoverCompleted});
  if(deferFirstInvoice)return deferFirstInvoice(issue);
  return issue;
}

// The same claim serves the worker, maintenance and a consented customer retry.
// An inline read proves the existing hold without changing the worker's receipt.
async function issueSynchronizedBookingPayment(env,booking,block,{recoverCompleted=false,directReceipt=null,directStartedAt=0,admitted=false}={}) {
  if(!admitted)await assertCloudAdmission(env);
  const current=directReceipt
    ? await requireCurrentCheckoutRead(env,booking,block,directReceipt,directStartedAt)
    : await requireVerifiedBlock(env,booking);
  const now=Date.now(),code=booking.code;
  const completedProof=recoverCompleted?`AND ${completedUnpaidSyncSql({now:'?8',cutoff:'?4'})}`:'';
  const transition=await env.DB.prepare(`UPDATE booking_requests AS b SET payment_status='creating',approved_at=?2,external_checked_at=?2,
    payment_expires_at=COALESCE(payment_expires_at,CASE WHEN payment_link_mode='direct' OR reissued_from IS NOT NULL
      THEN datetime(date,'+'||start_min||' minutes')
      ELSE MIN(datetime(date,'+'||start_min||' minutes'),datetime(?2,'+'||?3||' minutes')) END),updated_at=?2
    WHERE code=?1 AND status='awaiting_payment' AND payment_status='sync_pending' AND amount=?5
      AND payment_id IS NULL AND payment_url IS NULL AND paid_at IS NULL AND refund_amount=0 AND expiry_requested_at IS NULL
      AND COALESCE(updated_at,created_at)>?4 AND datetime(date,'+'||start_min||' minutes')>?2
      AND (payment_expires_at IS NULL OR payment_expires_at>?2)
      AND NOT EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code OR p.replaced_for=b.code)
      AND EXISTS(SELECT 1 FROM spacecloud_blocks s WHERE s.code=b.code AND s.state='blocked' AND s.cancel_requested=0
        AND ${bookingHoldMatchesSql('s','b')} AND s.updated_at=?6 AND s.receipt_json IS ?7 AND s.verified_at IS ?10
        AND ?9 BETWEEN ?8-30000 AND ?8+1000 ${completedProof})`)
    .bind(code,kstTimestamp(now),bookingPaymentHoldMinutes(env),kstTimestamp(now-pendingHoldMinutes(env)*60000),booking.amount,
      current.updated_at,current.receipt_json,now,directReceipt?.observed_at ?? current.verified_at,current.verified_at).run()
    .catch(()=>{throw syncError('booking-payment-claim','결제 링크 준비 상태를 저장하지 못했습니다.',503);});
  if (!Number(transition.meta?.changes)) return {issued:false};
  try {await createBookingPayment(env,{booking});}
  catch(error) {
    if (error.code==='PAYAPP_REJECTED' || error.code==='PAYAPP_NOT_CONFIGURED') {
      const release=await env.DB.prepare(`UPDATE booking_requests SET payment_status='releasing',memo='결제요청 미발행: 외부 시간 해제 중',updated_at=?2
        WHERE code=?1 AND payment_status='creating' AND NOT EXISTS (
          SELECT 1 FROM booking_payapp_requests p WHERE p.code=?1 AND (p.status<>'failed' OR p.mul_no IS NOT NULL))`)
        .bind(code,kstTimestamp()).run();
      if(!Number(release.meta?.changes))throw error;
      await queueRelease(env,await getBooking(env,code));
      return;
    }
    await env.DB.prepare(`UPDATE booking_requests SET payment_status='review',memo=?3,updated_at=?2
      WHERE code=?1 AND payment_status='creating'`).bind(code,kstTimestamp(),invoiceReviewMemo).run();
    throw error;
  }
  // PayApp has durably returned an invoice. Any failure below is a local write
  // failure; recovery links the same invoice without contacting PayApp again.
  const row=await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(code).first();
  return {issued:await reconcileIssuedBookingPayment(env,row)};
}

function issuedBookingPaymentSql({now='?1',holdMinutes='?2'}={}) {
  const starts="datetime(b.date,'+'||b.start_min||' minutes')";
  return `b.status='awaiting_payment' AND b.approved_at IS NOT NULL AND b.external_checked_at IS NOT NULL
    AND (b.payment_status IN ('creating','pending') OR (b.payment_status='review' AND b.memo='${invoiceReviewMemo}'))
    AND (b.payment_id IS NULL OR b.payment_id=p.mul_no) AND b.payment_url IS NULL
    AND b.paid_at IS NULL AND b.refund_amount=0 AND b.expiry_requested_at IS NULL AND ${starts}>${now}
    AND COALESCE(b.payment_expires_at,
      CASE WHEN b.payment_link_mode<>'direct' AND b.reissued_from IS NULL
        THEN datetime(b.approved_at,'+'||${holdMinutes}||' minutes') END,${starts})>${now}
    AND p.code=b.code AND p.kind='room' AND p.amount=b.amount AND p.replaced_for IS NULL
    AND p.status IN ('requested','pending') AND p.paid_at IS NULL AND p.refund_amount=0
    AND length(p.mul_no) BETWEEN 1 AND 30 AND p.mul_no NOT GLOB '*[^0-9]*'
    AND p.pay_url IS NOT NULL AND length(p.token) BETWEEN 1 AND 128
    AND EXISTS (SELECT 1 FROM spacecloud_blocks s WHERE s.code=b.code AND s.state='blocked' AND s.cancel_requested=0
      AND s.marker='SFWEB:'||b.code AND ${bookingHoldMatchesSql('s','b')})
    AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.action='release'
      AND j.state IN ('queued','leased','review'))
    AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests a WHERE a.replaced_for=b.code
      AND (a.status<>'cancelled' OR a.paid_at IS NOT NULL OR a.refund_amount<>0))
    AND NOT EXISTS (SELECT 1 FROM booking_payapp_refunds r WHERE r.code=b.code)
    AND NOT EXISTS (SELECT 1 FROM spacecloud_payment_checks c WHERE c.code=b.code)
    AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.code=b.code)`;
}

export async function reconcileIssuedBookingPayment(env,row) {
  if(row?.kind!=='room' || row.replaced_for || !['requested','pending'].includes(row.status)
    || !/^\d{1,30}$/.test(row.mul_no || '') || !validPayappUrl(row.pay_url)
    || !payappPaymentConfig(env,row).configured || !payappConfig(env).validOrigin)return false;
  const linked=await env.DB.prepare(`UPDATE booking_requests AS b SET payment_id=?3,payment_url=?4,
    payment_status='pending',memo=CASE WHEN b.payment_status='review' AND b.memo=?9 THEN NULL ELSE b.memo END,updated_at=?2
    WHERE b.code=?1 AND EXISTS (SELECT 1 FROM booking_payapp_requests p WHERE
      ${issuedBookingPaymentSql({now:'?2',holdMinutes:'?5'})}
      AND p.mul_no=?3 AND p.token=?6 AND p.merchant_account IS ?7 AND p.merchant_userid IS ?8 AND p.pay_url=?10)`)
    .bind(row.code,kstTimestamp(),row.mul_no,checkoutUrl(env,row),bookingPaymentHoldMinutes(env),
      row.token,row.merchant_account,row.merchant_userid,invoiceReviewMemo,row.pay_url).run();
  return !!Number(linked.meta?.changes);
}

async function recoverIssuedBookingPayments(env) {
  const {results}=await env.DB.prepare(`SELECT p.* FROM booking_requests b JOIN booking_payapp_requests p ON p.code=b.code
    WHERE ${issuedBookingPaymentSql()} ORDER BY b.updated_at,b.code LIMIT 10`)
    .bind(kstTimestamp(),bookingPaymentHoldMinutes(env)).all();
  let relinked=0,relinkFailed=0;
  for(const row of results || []) {
    try {if(await reconcileIssuedBookingPayment(env,row))relinked++;}
    catch {relinkFailed++;console.error('booking-issued-payment-recovery','relink-pending');}
  }
  return {relinked,relinkFailed};
}

// A successful worker acknowledgement is durable before its payment follow-up.
// Resume only the never-issued stage, with the same exact completed proof; a
// provider claim (including an uncertain `creating` row) always excludes retry.
function completedUnpaidSyncSql({now='?1',cutoff='?2'}={}) {
  const proof="CASE WHEN json_valid(s.receipt_json) THEN s.receipt_json ELSE '{}' END";
  const timestamp=`datetime(${now}/1000,'unixepoch','+9 hours')`;
  return `b.status='awaiting_payment' AND b.payment_status='sync_pending'
    AND b.payment_id IS NULL AND b.payment_url IS NULL AND b.paid_at IS NULL AND b.refund_amount=0
    AND b.approved_at IS NULL AND b.external_checked_at IS NULL AND b.expiry_requested_at IS NULL
    AND COALESCE(b.updated_at,b.created_at)>${cutoff} AND COALESCE(b.updated_at,b.created_at)<=${timestamp}
    AND (b.payment_expires_at IS NULL OR b.payment_expires_at>${timestamp})
    AND datetime(b.date,'+'||b.start_min||' minutes')>${timestamp}
    AND s.state='blocked' AND s.cancel_requested=0 AND s.error IS NULL
    AND ${bookingHoldMatchesSql('s','b')} AND s.marker='SFWEB:'||b.code
    AND s.verified_at>0 AND s.verified_at<=${now}
    AND json_extract(${proof},'$.marker')=s.marker AND json_extract(${proof},'$.room')=b.room
    AND json_extract(${proof},'$.date')=b.date AND json_extract(${proof},'$.start_min')=s.start_min AND json_extract(${proof},'$.end_min')=s.end_min
    AND json_extract(${proof},'$.verified_blocked')=1 AND json_extract(${proof},'$.no_conflicts')=1
    AND json_extract(${proof},'$.observed_at')=s.verified_at
    AND EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.room=b.room
      AND j.action='block' AND j.state='succeeded' AND j.attempts>0)
    AND EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.room=b.room
      AND j.action IN ('block','verify') AND j.state='succeeded' AND j.attempts>0
      AND j.created_at=json_extract(${proof},'$.job_created_at') AND j.updated_at>=s.verified_at)
    AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code
      AND (j.action='release' OR j.state IN ('queued','leased','review','conflict') OR (j.state='cancelled' AND j.attempts>0)))
    AND NOT EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code OR p.replaced_for=b.code)
    AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds r WHERE r.code=b.code)
    AND NOT EXISTS(SELECT 1 FROM spacecloud_payment_checks c WHERE c.code=b.code)
    AND NOT EXISTS(SELECT 1 FROM reservations r WHERE r.code=b.code)
    AND NOT EXISTS(SELECT 1 FROM spacecloud_admin_links l WHERE l.sync_code=b.code OR l.reservation_code=b.code)`;
}

export async function completedUnpaidSyncCandidate(env,code) {
  const booking=await env.DB.prepare(`SELECT b.* FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
    WHERE b.code=?3 AND ${completedUnpaidSyncSql()}`)
    .bind(Date.now(),kstTimestamp(Date.now()-pendingHoldMinutes(env)*60000),code).first();
  if(!booking)return null;
  const block=await getSync(env,code),receipt=block?.receipt,segments=bookingSegments(bookingHoldScope(booking));
  if(!receipt || !Array.isArray(receipt.segments) || receipt.segments.length!==segments.length || !segments.every((expected,index)=>{
    const actual=receipt.segments[index];return actual && ['date','start_min','end_min','marker'].every(key=>actual[key]===expected[key]);
  }))return null;
  return {booking,block};
}

/** Continue a token-authenticated room checkout after a successful block without an invoice. */
export async function issueUnpaidBookingCheckout(env,{booking,block,directReceipt,directStartedAt}) {
  return issueSynchronizedBookingPayment(env,booking,block,{recoverCompleted:true,directReceipt,directStartedAt,admitted:true});
}

/** Recheck the existing hold only if the stored completion is still stale and unchanged. */
export async function queueUnpaidCheckoutVerification(env,block) {
  const now=Date.now(),id=randomToken(18),created="EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.id=?4 AND j.booking_code=?3 AND j.state='queued')";
  const args=[now,kstTimestamp(now-pendingHoldMinutes(env)*60000),block.code,id,block.receipt_json];
  const queued=await env.DB.batch([
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT ?4,b.code,b.room,'verify',?1,?1 FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
      WHERE b.code=?3 AND ${completedUnpaidSyncSql()} AND s.verified_at<?1-30000 AND s.receipt_json=?5`).bind(...args),
    env.DB.prepare(`UPDATE spacecloud_blocks SET verified_at=NULL,updated_at=?1 WHERE code=?3 AND ${created}`).bind(...args.slice(0,4))
  ]);
  return !!Number(queued[0]?.meta?.changes);
}

/** Retry a lost first-invoice follow-up; stale proof only queues an existing-hold verification. */
export async function recoverCompletedBookingSync(env) {
  const outcome={checked:0,resumed:0,verifying:0,skipped:0,failed:0,relinked:0,relinkFailed:0};
  let issuanceAttempted=false;
  let admission;
  if(!syncEnabled(env))return outcome;
  await prepareBookings(env);
  try {Object.assign(outcome,await recoverIssuedBookingPayments(env));}
  catch {outcome.relinkFailed++;console.error('booking-issued-payment-recovery','recovery-unavailable');}
  if(!payappConfig(env).ready)return outcome;
  const {results}=await env.DB.prepare(`SELECT b.code FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
    WHERE ${completedUnpaidSyncSql()} ORDER BY b.created_at,b.code LIMIT 5`)
    .bind(Date.now(),kstTimestamp(Date.now()-pendingHoldMinutes(env)*60000)).all();
  for(const {code} of results||[]) {
    outcome.checked++;
    try {
      const candidate=await completedUnpaidSyncCandidate(env,code);
      if(!candidate){outcome.skipped++;continue;}
      const {block}=candidate;
      if(block.verified_at>=Date.now()-30000) {
        if(issuanceAttempted){outcome.skipped++;continue;}
        issuanceAttempted=true;
        const result=await onSyncCompleted(env,code,{recoverCompleted:true});
        if(result?.issued)outcome.resumed++;else outcome.skipped++;
      }else {
        admission ??= assertCloudAdmission(env);
        await admission;
        if(await queueUnpaidCheckoutVerification(env,block))outcome.verifying++;else outcome.skipped++;
      }
    }catch(error) {outcome.failed++;console.error('booking-completed-sync-recovery',error?.code || 'recovery-pending');}
  }
  return outcome;
}

// A paid booking waits for a post-payment calendar check. If that check was lost
// (wake failure, an acknowledgement that failed after the job closed, a worker
// restart), nothing else asks for it again. Queue one more read-only verify job;
// the normal completion path still decides confirmation or operator review.
export const PAID_VERIFY_RETRY_MS=60000;
export async function recoverPaidVerifyingBookings(env,{now=Date.now()}={}) {
  const outcome={checked:0,queued:0,failed:0};
  if(!syncEnabled(env))return outcome;
  await prepareBookings(env);
  const {results}=await env.DB.prepare(`SELECT b.code FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
    WHERE b.status='awaiting_payment' AND b.payment_status='paid_verifying' AND b.payment_id IS NOT NULL
      AND s.state='blocked' AND s.cancel_requested=0
      AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code
        AND (j.state IN ('queued','leased','review') OR (j.action='verify' AND j.updated_at>?1)))
    ORDER BY b.paid_at,b.code LIMIT 5`).bind(now-PAID_VERIFY_RETRY_MS).all();
  for(const {code} of results || []) {
    outcome.checked++;
    try {await enqueueSync(env,await getBooking(env,code),'verify');outcome.queued++;}
    catch(error) {outcome.failed++;console.error('booking-paid-verify-recovery',error?.code || 'recovery-pending');}
  }
  return outcome;
}

// Selection and the atomic cancellation claim use the same current-row expiry.
// An admin extension that wins the row first must invalidate a stale sweep.
function unpaidExpirySql(b,s,{now='?2',enabled='?3',paymentCutoff='?1',pendingCutoff='?4'}={}) {
  const starts=`datetime(${b}.date,'+'||${b}.start_min||' minutes')`;
  return `((${enabled} AND ${s}.state IN ('pending','blocking','blocked') AND (
    CASE WHEN ${b}.payment_status='sync_pending' THEN COALESCE(${b}.updated_at,${b}.created_at)<=${pendingCutoff}
      WHEN ${b}.payment_expires_at IS NOT NULL OR ${b}.payment_link_mode='direct' OR ${b}.reissued_from IS NOT NULL THEN COALESCE(${b}.payment_expires_at,${starts})<=${now}
      ELSE COALESCE(${b}.approved_at,${b}.created_at)<=${paymentCutoff} END OR ${starts}<=${now}))
    OR (${s}.code IS NULL AND (CASE WHEN ${b}.payment_link_mode='direct' THEN COALESCE(${b}.payment_expires_at,${starts})
      ELSE ${b}.payment_expires_at END)<=${now} AND EXISTS(SELECT 1 FROM booking_payapp_requests p
      WHERE p.code=${b}.code AND p.kind='room' AND p.mul_no=${b}.payment_id AND p.paid_at IS NULL)))`;
}

export async function cancelBookingRequest(env, booking, {expired = false, reason = null} = {}) {
  const block=await getSync(env,booking.code);
  if (!block && booking.status!=='awaiting_payment') return false;
  if (block && ['released','conflict'].includes(block.state)) {await onSyncCompleted(env,booking.code);return true;}
  if (block?.state==='review' && !block.cancel_requested)
    throw syncError('sync-review','스페이스클라우드의 확보 여부를 먼저 다시 확인해 주세요.');
  if (['confirmed','payment_review'].includes(booking.status) || ['creating','replacing','review','paid','paid_verifying','refund_pending'].includes(booking.payment_status))
    throw syncError('payment-review','결제·환불 결과를 먼저 확인해야 합니다. 시간은 계속 확보됩니다.');
  if(booking.payment_status==='releasing' || block?.cancel_requested)return true;
  const now=kstTimestamp(),paymentCutoff=kstTimestamp(Date.now()-bookingPaymentHoldMinutes(env)*60000),pendingCutoff=kstTimestamp(Date.now()-pendingHoldMinutes(env)*60000);
  const claim=await env.DB.prepare(`UPDATE booking_requests SET payment_status='cancelling',updated_at=?2,expiry_requested_at=CASE WHEN ?3 THEN ?2 ELSE NULL END
    WHERE code=?1 AND status IN ('requested','awaiting_payment') AND paid_at IS NULL
    AND payment_status IN ('unpaid','sync_pending','pending','failed')
    AND (?3=0 OR EXISTS(SELECT 1 FROM booking_requests current LEFT JOIN spacecloud_blocks hold ON hold.code=current.code
      WHERE current.code=booking_requests.code AND ${unpaidExpirySql('current','hold',{enabled:'?4',paymentCutoff:'?5',pendingCutoff:'?6'})}))`)
    .bind(booking.code,now,expired ? 1 : 0,syncEnabled(env)?1:0,paymentCutoff,pendingCutoff).run();
  if(!Number(claim.meta?.changes)) {
    if(expired)return false;
    throw syncError('payment-state-changed','예약 상태가 변경되었습니다. 다시 확인해 주세요.');
  }
  // A return page or closed browser is never evidence that the provider payment failed.
  try {await cancelBookingPayment(env,{booking});}
  catch(error) {
    await env.DB.prepare(`UPDATE booking_requests SET payment_status='review',memo='결제 취소 결과 확인 필요. 외부 시간 확보 유지.',updated_at=?2
      WHERE code=?1 AND payment_status='cancelling'`).bind(booking.code,kstTimestamp()).run();
    throw error;
  }
  if (!block) {
    await env.DB.prepare(`UPDATE booking_requests SET status=CASE WHEN expiry_requested_at IS NOT NULL THEN 'expired' ELSE 'cancelled' END,
      payment_status='cancelled',memo=COALESCE(?3,memo),updated_at=?2 WHERE code=?1 AND paid_at IS NULL AND refund_amount=0
      AND ((status='awaiting_payment' AND payment_status='cancelling') OR (status IN ('cancelled','expired') AND payment_status='cancelled'))`)
      .bind(booking.code,kstTimestamp(),reason).run();
    return true;
  }
  const latest=await getBooking(env,booking.code);
  if(latest.status==='cancelled' && ['cancelled','refunded'].includes(latest.payment_status)) {await queueRelease(env,latest);return true;}
  const release=await env.DB.prepare(`UPDATE booking_requests SET payment_status='releasing',updated_at=?2 WHERE code=?1
    AND status IN ('requested','awaiting_payment') AND payment_status='cancelling'`).bind(booking.code,kstTimestamp()).run();
  if(!Number(release.meta?.changes))throw syncError('payment-state-changed','결제 상태가 변경되어 시간 해제를 보류했습니다. 담당자에게 확인해 주세요.');
  await queueRelease(env,await getBooking(env,booking.code));
  return true;
}

export async function releaseAfterPayment(env, code) {
  const booking=await getBooking(env,code),block=await getSync(env,code);
  if (!booking || !block || !['cancelled','expired'].includes(booking.status)) return;
  if (['paid','review','refund_pending'].includes(booking.payment_status)) return;
  if (booking.payment_status==='refunded') await abandonUnwrittenPaidResize(env,code);
  if (await paidBookingShorteningActive(env,code)) return;
  // A completed shortening may have changed the hold since the first read.
  const latest=await getBooking(env,code);
  if (!latest || !['cancelled','expired'].includes(latest.status) || latest.payment_status!==booking.payment_status) return;
  await queueRelease(env,latest);
  return true;
}

export async function sweepPaidResizeReleases(env) {
  for(const {code} of await paidResizeReleaseCandidates(env)) {
    try {await releaseAfterPayment(env,code);}
    catch {console.error('booking-resize-refund-release','retry-on-maintenance');}
  }
}

// Recover only the gap after a committed cancellation and before the first
// release job. The worker verifies and releases the stored marker as usual.
const interruptedReleaseSql=`b.status IN ('requested','awaiting_payment') AND b.payment_status='releasing'
  AND b.paid_at IS NULL AND b.refund_amount=0 AND s.state IN ('pending','blocking','blocked') AND s.cancel_requested=0
  AND s.marker='SFWEB:'||b.code AND ${bookingHoldMatchesSql('s','b')}
  AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.action='release')
  AND NOT EXISTS (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.state='review')
  AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests a WHERE a.replaced_for=b.code
    AND (a.status<>'cancelled' OR a.paid_at IS NOT NULL OR a.refund_amount<>0))
  AND NOT EXISTS (SELECT 1 FROM booking_payapp_refunds r WHERE r.code=b.code)
  AND NOT EXISTS (SELECT 1 FROM spacecloud_payment_checks c WHERE c.code=b.code)
  AND NOT EXISTS (SELECT 1 FROM reservations r WHERE r.code=b.code)
  AND (
    (b.payment_id IS NULL AND b.payment_url IS NULL AND NOT EXISTS (SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code))
    OR EXISTS (SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code AND p.kind='room' AND p.replaced_for IS NULL
      AND p.amount=b.amount AND p.paid_at IS NULL AND p.refund_amount=0 AND (
        (p.status='cancelled' AND p.mul_no=b.payment_id AND length(p.mul_no) BETWEEN 1 AND 30 AND p.mul_no NOT GLOB '*[^0-9]*')
        OR (p.status IN ('failed','cancelled') AND p.failure='PAYAPP_REJECTED' AND p.mul_no IS NULL AND p.pay_url IS NULL
          AND b.payment_id IS NULL AND b.payment_url IS NULL))))`;

async function recoverInterruptedBookingReleases(env) {
  if(!syncEnabled(env) || String(env.SPACECLOUD_WORKER_TOKEN || '').length<32)return;
  const {results}=await env.DB.prepare(`SELECT b.code FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
    WHERE ${interruptedReleaseSql} ORDER BY b.updated_at,b.code LIMIT 5`).all();
  for(const {code} of results || []) {
    const id=randomToken(18),now=Date.now();
    const inserted="EXISTS (SELECT 1 FROM spacecloud_sync_jobs WHERE id=?2 AND booking_code=?1 AND state='queued')";
    try {
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO spacecloud_sync_jobs (id,booking_code,room,action,created_at,updated_at)
          SELECT ?2,b.code,s.room,'release',?3,?3 FROM booking_requests b JOIN spacecloud_blocks s ON s.code=b.code
          WHERE b.code=?1 AND ${interruptedReleaseSql}`).bind(code,id,now),
        env.DB.prepare(`UPDATE spacecloud_blocks SET cancel_requested=1,state='releasing',verified_at=NULL,updated_at=?3
          WHERE code=?1 AND ${inserted}`).bind(code,id,now),
        env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?3
          WHERE booking_code=?1 AND state='queued' AND action<>'release' AND ${inserted}`).bind(code,id,now)
      ]);
    }catch {console.error('booking-release-recovery','requeue-pending');}
  }
}

/** Release timed-out holds only after cancelling the unpaid provider request. */
export async function sweepUnpaidBookings(env) {
  try {await recoverInterruptedBookingReleases(env);}
  catch {console.error('booking-release-recovery','recovery-unavailable');}
  const minutes=bookingPaymentHoldMinutes(env);
  const now=kstTimestamp(), cutoff=kstTimestamp(Date.now()-minutes*60000),pendingCutoff=kstTimestamp(Date.now()-pendingHoldMinutes(env)*60000);
  const {results}=await env.DB.prepare(`SELECT b.code FROM booking_requests b LEFT JOIN spacecloud_blocks s ON s.code=b.code
    WHERE b.status='awaiting_payment' AND b.paid_at IS NULL AND b.payment_status IN ('sync_pending','pending','failed')
    AND ${unpaidExpirySql('b','s')}
    ORDER BY b.created_at LIMIT 5`).bind(cutoff,now,syncEnabled(env) ? 1 : 0,pendingCutoff).all();
  for(const item of results || []) {
    try {await cancelBookingRequest(env,await getBooking(env,item.code),{expired:true});}
    catch(error) {console.error('booking-hold-cleanup',error.code || 'cleanup-pending');}
  }
}
