import {phoneDigits} from './auth.js';
import {prepareBookings} from './booking.js';
import {checkoutUrl,validPayappUrl} from './booking-payapp.js';
import {ensureBookingNotifications} from './booking-notify.js';
import {guestSmsConfig,sendAligoSms} from './guest-sms.js';
import {bookingHoldMatchesSql} from './booking-hold-scope.js';

const kind='recovery_link';
const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
const scope=`FROM booking_requests b JOIN booking_payapp_requests p ON p.code=b.code AND p.kind='room'
  JOIN spacecloud_blocks s ON s.code=b.code
  WHERE b.code=?1 AND b.payment_id=?2 AND b.amount=?3 AND b.status='awaiting_payment' AND b.payment_status='pending'
    AND b.payment_link_mode='direct' AND b.paid_at IS NULL AND b.refund_amount=0 AND b.expiry_requested_at IS NULL
    AND b.payment_expires_at>datetime('now','+9 hours') AND datetime(b.date,'+'||b.start_min||' minutes')>datetime('now','+9 hours')
    AND p.mul_no=b.payment_id AND p.amount=b.amount AND p.status IN ('requested','pending')
    AND p.paid_at IS NULL AND p.refund_amount=0 AND p.replaced_for IS NULL
    AND s.state='blocked' AND s.cancel_requested=0 AND ${bookingHoldMatchesSql('s','b')}
    AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds r WHERE r.code=b.code OR r.mul_no=b.payment_id)
    AND NOT EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code AND n.recipient='customer'
      AND n.kind IN ('received','payment_ready','unpaid_expired') AND n.state='sending')`;
const hm=n=>(n>=1440?'익일 ':'')+String(Math.floor(n%1440/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');

// Explicit administrator action only. A fixed message goes to the stored payer;
// callers cannot supply an arbitrary recipient, link, or message body.
export async function sendBookingRecoveryApology(env,code,{expectedPaymentId,expectedAmount}={}) {
  if(typeof code!=='string'||!/^[A-Za-z0-9_-]{8,64}$/.test(code)||typeof expectedPaymentId!=='string'
    ||!/^\d+$/.test(expectedPaymentId)||!Number.isSafeInteger(expectedAmount)||expectedAmount<1000)
    throw fail('recovery-notice-input','현재 예약번호와 결제 링크·금액을 다시 확인해 주세요.',400);
  if(env.BOOKING_NOTIFY_LIVE!=='1'||env.BOOKING_NOTIFY_CUSTOMER!=='1'||!guestSmsConfig(env).configured)
    throw fail('recovery-notice-config','고객 문자 실발송 설정을 확인해 주세요.',503);
  await prepareBookings(env);await ensureBookingNotifications(env);
  const readNotice=()=>env.DB.prepare(`SELECT state,last4,message_id FROM booking_notifications
    WHERE code=? AND kind='recovery_link' AND version=0 AND recipient='customer'`).bind(code).first();
  const result=async(reason='')=>{const row=await readNotice();return {state:row?.state||'not-sent',last4:row?.last4||null,reason};};
  if(await readNotice())return result('existing-delivery');
  const args=[code,expectedPaymentId,expectedAmount];
  const read=()=>env.DB.prepare(`SELECT b.*,p.token AS checkout_token,p.pay_url ${scope}`).bind(...args).first();
  const booking=await read();
  if(!booking)throw fail('recovery-notice-state','시간 확보와 정상 미결제 링크가 확인된 직접 전달용 예약만 안내할 수 있습니다.');
  const phone=phoneDigits(booking.phone),last4=phone.slice(-4);
  if(!/^(?:010\d{8}|01[16789]\d{7,8})$/.test(phone))throw fail('recovery-notice-phone','고객 휴대전화번호를 확인해 주세요.');
  const url=checkoutUrl(env,{code,token:booking.checkout_token});
  if(booking.payment_url!==url||!validPayappUrl(booking.pay_url))throw fail('recovery-notice-link','현재 발급된 결제 링크를 확인해 주세요.');
  // Claim the delivery directly as sending. Global queued-notice cleanup must
  // never turn a possibly attempted one-off delivery into a retryable message.
  const claim=await env.DB.prepare(`INSERT OR IGNORE INTO booking_notifications(code,kind,version,recipient,last4,state)
    SELECT b.code,'recovery_link',0,'customer',?4,'sending' ${scope}
      AND b.phone=?5 AND b.payment_url=?6 AND p.token=?7 AND p.pay_url=?8`)
    .bind(...args,last4,booking.phone,url,booking.checkout_token,booking.pay_url).run();
  if(!Number(claim.meta?.changes)) {
    if(await readNotice())return result('already-claimed');
    throw fail('recovery-notice-state','예약·결제 또는 안내 처리 상태가 변경되었습니다.');
  }
  const update=(state,id=null)=>env.DB.prepare(`UPDATE booking_notifications SET state=?,message_id=?,updated_at=datetime('now','+9 hours')
    WHERE code=? AND kind='recovery_link' AND version=0 AND recipient='customer' AND state='sending'`).bind(state,id,code).run();
  const current=await read();
  if(!current||phoneDigits(current.phone)!==phone||current.payment_url!==url||current.checkout_token!==booking.checkout_token||current.pay_url!==booking.pay_url) {
    await update('skipped');return result('booking-changed');
  }
  const name=String(current.customer_name||'').replace(/[\r\n]/g,' ').slice(0,40);
  const message=`[소셜팩토리]\n${name} 님, 시스템 처리 문제로 결제 안내가 지연되어 불편을 드려 죄송합니다.\n기존 신청은 그대로 유지됩니다. 다시 신청하실 필요 없이 아래 링크에서 결제하실 수 있습니다.\n\n${current.date} ${hm(current.start_min)}~${hm(current.end_min)} · ${current.room.slice(1)}번룸\n${current.people}명 · ${Number(current.amount).toLocaleString('ko-KR')}원\n결제 기한: ${current.payment_expires_at.slice(0,16)} (한국시간)\n${url}\n\n문의: https://pf.kakao.com/_uTiFX/chat`;
  let sent;
  try {sent=await sendAligoSms(env,phone,message,{long:true,test:false});}
  catch(error){await update(error.confirmedFailure?'failed':'unknown');return result();}
  // A receipt persistence failure leaves sending in place and blocks duplicates.
  await update('accepted',sent.messageId);
  return result();
}
