import {approvedWebsiteTemplate,sendAligo} from './aligo.js';
import {phoneDigits} from './auth.js';
import {prepareBookings} from './booking.js';
import {bookingHoldMatchesSql} from './booking-hold-scope.js';
import {bookingCustomerNotice,ensureBookingNotifications} from './booking-notify.js';
import {checkoutUrl,payappConfig,validPayappUrl} from './booking-payapp.js';
import {BOOKING_TEMPLATES} from './booking-templates.js';
import {guestSmsConfig,sendAligoSms} from './guest-sms.js';

const kst="datetime('now','+9 hours')";
const template=BOOKING_TEMPLATES.payment_ready;
const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
// One attempt for the original amount and, if the invoice is replaced, one for the laptop amount.
const version='CASE WHEN b.laptop_fee>0 THEN 1 ELSE 0 END';
const reminderKinds="'payment_reminder_kakao','payment_reminder_sms'";
const eligible=(blockReminders=true)=>`FROM booking_requests b
  JOIN booking_payapp_requests p ON p.code=b.code AND p.kind='room'
  JOIN spacecloud_blocks s ON s.code=b.code
  WHERE (b.reissued_from IS NOT NULL OR b.payment_link_mode='direct')
    AND b.status='awaiting_payment' AND b.payment_status='pending'
    AND b.paid_at IS NULL AND b.refund_amount=0 AND b.expiry_requested_at IS NULL
    AND b.payment_expires_at>${kst} AND datetime(b.date,'+'||b.start_min||' minutes')>${kst}
    AND b.payment_url IS NOT NULL AND p.mul_no=b.payment_id AND p.amount=b.amount
    AND p.status IN ('requested','pending') AND p.paid_at IS NULL AND p.refund_amount=0 AND p.replaced_for IS NULL
    AND p.pay_url IS NOT NULL AND length(p.token) BETWEEN 1 AND 128
    AND s.state='blocked' AND s.cancel_requested=0 AND s.marker='SFWEB:'||b.code AND ${bookingHoldMatchesSql('s','b')}
    AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.action='release' AND j.state IN ('queued','leased','review'))
    AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds r WHERE r.code=b.code OR r.mul_no=b.payment_id)
    AND NOT EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code AND n.recipient='customer'
      AND n.kind IN ('payment_ready','recovery_link'${blockReminders?', '+reminderKinds:''}) AND n.state='sending')`;
const withoutAttempt=`AND NOT EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code
  AND n.kind IN (${reminderKinds}) AND n.version=(${version}) AND n.recipient='customer')`;
const enabled=env=>env.BOOKING_NOTIFY_LIVE==='1' && env.BOOKING_NOTIFY_CUSTOMER==='1';
const phoneOK=phone=>/^01[016789]\d{7,8}$/.test(phone);
const validLink=(env,b)=>payappConfig(env).validOrigin && validPayappUrl(b.pay_url) && b.payment_url===checkoutUrl(env,{code:b.code,token:b.checkout_token});
const columns=`b.*,p.token AS checkout_token,p.pay_url,(${version}) AS reminder_version,1 AS sync_code`;

export async function eligibleBookingPaymentReminders(env,codes) {
  if(!enabled(env) || !codes.length)return new Set();
  const {results}=await env.DB.prepare(`SELECT b.code,b.phone,b.payment_url,p.token AS checkout_token,p.pay_url
    ${eligible()} AND b.code IN (SELECT value FROM json_each(?)) ${withoutAttempt}`).bind(JSON.stringify(codes)).all();
  return new Set(results.filter(b=>phoneOK(phoneDigits(b.phone)) && validLink(env,b)).map(b=>b.code));
}

// Only the explicit admin action can claim and send this notice. It has no automatic retry.
export async function sendBookingPaymentReminder(env,code,{expectedPaymentId,expectedAmount}={}) {
  if(!/^[A-Za-z0-9_-]{8,64}$/.test(code || '') || !/^\d{1,30}$/.test(expectedPaymentId || '')
    || !Number.isSafeInteger(expectedAmount) || expectedAmount<1000)
    throw fail('payment-reminder-input','현재 결제 링크와 청구 금액을 다시 확인해 주세요.',400);
  if(!enabled(env))throw fail('payment-reminder-config','고객 알림 실발송 설정을 확인해 주세요.',503);
  await prepareBookings(env);
  await ensureBookingNotifications(env);
  const args=[code,expectedPaymentId,expectedAmount];
  const currentInvoice='AND b.code=?1 AND b.payment_id=?2 AND b.amount=?3';
  const read=()=>env.DB.prepare(`SELECT ${columns} ${eligible()} ${currentInvoice}`).bind(...args).first();
  const readAttempt=()=>env.DB.prepare(`SELECT n.kind,n.state FROM booking_notifications n JOIN booking_requests b ON b.code=n.code
    WHERE n.code=?1 AND b.payment_id=?2 AND b.amount=?3 AND n.kind IN (${reminderKinds})
    AND n.version=(${version}) AND n.recipient='customer'`).bind(...args).first();
  const result=row=>({channel:row.kind==='payment_reminder_kakao'?'alimtalk':'sms',state:row.state});
  const prior=await readAttempt();
  if(prior)return result(prior);
  const booking=await read();
  const unavailable=()=>fail('payment-reminder-state','결제 기한과 시간 확보가 유효한 미결제 링크를 확인해 주세요. 만료된 링크는 먼저 재발급해 주세요.');
  if(!booking || !validLink(env,booking))throw unavailable();
  const phone=phoneDigits(booking.phone);
  if(!phoneOK(phone))throw fail('payment-reminder-phone','예약 고객의 휴대전화번호를 확인해 주세요.');

  const kakao=await approvedWebsiteTemplate(env,template);
  if(!kakao && !guestSmsConfig(env).configured)
    throw fail('payment-reminder-channel','승인된 결제 안내 알림톡 또는 장문문자 발송 설정을 확인해 주세요.',503);
  const kind=kakao?'payment_reminder_kakao':'payment_reminder_sms';
  const noticeVersion=booking.reminder_version;
  const sameSnapshot=`AND b.phone=?6 AND b.payment_url=?7 AND p.token=?8 AND p.pay_url=?9
    AND b.payment_expires_at=?10 AND b.date=?11 AND b.start_min=?12 AND b.end_min=?13 AND b.room=?14 AND (${version})=?15`;
  const snapshot=[...args,kind,phone.slice(-4),booking.phone,booking.payment_url,booking.checkout_token,booking.pay_url,
    booking.payment_expires_at,booking.date,booking.start_min,booking.end_min,booking.room,noticeVersion];
  const claim=await env.DB.prepare(`INSERT OR IGNORE INTO booking_notifications(code,kind,version,recipient,last4,state)
    SELECT b.code,?4,(${version}),'customer',?5,'sending' ${eligible()} ${currentInvoice} ${sameSnapshot} ${withoutAttempt}`).bind(...snapshot).run();
  if(!Number(claim.meta?.changes)) {
    const existing=await readAttempt();
    if(existing)return result(existing);
    throw unavailable();
  }
  const update=(state,id=null)=>env.DB.prepare(`UPDATE booking_notifications SET state=?,message_id=?,updated_at=${kst}
    WHERE code=? AND kind=? AND version=? AND recipient='customer' AND state='sending'`).bind(state,id,code,kind,noticeVersion).run();
  // Check the same invoice, hold and recipient again after claiming, excluding this action's own record.
  const current=await env.DB.prepare(`SELECT ${columns} ${eligible(false)} ${currentInvoice}
    AND EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code AND n.kind=?4
      AND n.version=?15 AND n.recipient='customer' AND n.last4=?5 AND n.state='sending') ${sameSnapshot}`).bind(...snapshot).first();
  if(!current) {
    await update('skipped');return result({kind,state:'skipped'});
  }
  const message=bookingCustomerNotice(env,current,'payment_ready',template);
  let sent;
  try {
    sent=kakao
      ? await sendAligo({...env,ALIGO_TEST_MODE:'N'},{phone},message,template)
      : await sendAligoSms(env,phone,message.text+'\n\n예약 확인 및 결제: '+current.payment_url,{long:true,test:false});
  } catch(error) {
    const state=error?.confirmedFailure || error?.message?.startsWith('알리고 요청 거절 (코드 ') ? 'failed' : 'unknown';
    await update(state);
    return result({kind,state});
  }
  await update('accepted',sent.messageId);
  return result({kind,state:'accepted'});
}
