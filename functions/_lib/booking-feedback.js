import {clean} from './auth.js';
import {payappPaymentMatches} from './payapp.js';
import {validateFeedback,recordFeedback,accumulateRefund,findBookingPartialInvoice} from './booking-payapp.js';
import {applyBookingPayment} from './booking.js';
import {releaseAfterPayment} from './booking-checkout.js';
import {wakeCloudRunner} from './spacecloud-runner.js';
import {scheduleBookingNotices} from './booking-notify.js';
import {scheduleBookingBundleConfirmations} from './booking-bundle-notify.js';

// A common notification also includes unrelated direct and other-site payments.
// Route notices only for an existing invoice owned by the authenticated
// merchant. The booking processor validates the supplied identity again.
export async function isKnownBookingFeedback(env,fields,account) {
  // Common receipts include sales states the booking lifecycle does not handle.
  // Preserve those receipts without routing them into booking retries or notices.
  if(!['1','4','8','32','9','64','10','70','71'].includes(fields.pay_state))return false;
  const original=await findBookingPartialInvoice(env,fields);
  if(payappPaymentMatches(account,original))return true;
  if(typeof fields.var1!=='string' || !fields.var1 || typeof fields.var2!=='string' || !fields.var2)return false;
  const row=await env.DB.prepare(`SELECT merchant_account,merchant_userid FROM booking_payapp_requests
    WHERE (code=?1 OR replaced_for=?1) AND token=?2`).bind(clean(fields.var1,64),fields.var2).first();
  return !!(row && payappPaymentMatches(account,row));
}

// Both request-specific and common notifications use the full original booking
// validation and lifecycle. A common notification is never an approval shortcut.
export async function processBookingFeedback(env,fields,{waitUntil}={}) {
  let bookingCode,bundleCode;
  try {
    const notification=await validateFeedback(env,fields);
    const {row,event}=notification;
    if(notification.stale && ['pending','cancelled'].includes(event.state))return {ok:true};
    if(event.state==='pending' && ['paid','cancelled','refunded','partial_refund'].includes(row.status))return {ok:true};
    if(event.state==='paid' && ['refunded','partial_refund'].includes(row.status))return {ok:true};
    if(event.state==='refund_pending' && row.status==='refunded')return {ok:true};
    if(row.replaced_for) {
      await accumulateRefund(env,notification);
      await recordFeedback(env,notification);
      return {ok:true};
    }
    if(row.kind==='room')bookingCode=row.code;
    await accumulateRefund(env,notification);
    let result={ok:true};
    if(row.kind==='room')result=await applyBookingPayment(env,event);
    if(!result || result.ok===false)return {ok:false,status:503};
    if(result.review || (row.kind!=='room' && event.state==='paid' && row.status==='cancelled'))notification.event={...event,state:'review'};
    await recordFeedback(env,notification);
    if(row.kind==='room_bundle')bundleCode=row.code;
    if(row.kind==='room' && !result.keepHold && ['cancelled','refunded'].includes(event.state))await releaseAfterPayment(env,row.code);
    if(row.kind==='room')await wakeCloudRunner(env,{waitUntil});
    return {ok:true};
  }finally{
    if(bookingCode)await scheduleBookingNotices(env,waitUntil,{code:bookingCode});
    if(bundleCode)await scheduleBookingBundleConfirmations(env,waitUntil,{code:bundleCode});
  }
}
