import { reconcileAdminReservations } from '../../_lib/admin-spacecloud-sync.js';
import { json,clean } from '../../_lib/auth.js';
import { prepareBookings } from '../../_lib/booking.js';
import { workerAuthorized,syncEnabled,claimSyncJob,finishSyncJob,heartbeatSyncJob,saveWorkerCalendar } from '../../_lib/booking-spacecloud-sync.js';
import { sweepUnpaidBookings,recoverCompletedBookingSync,recoverPaidVerifyingBookings,sweepPaidResizeReleases } from '../../_lib/booking-checkout.js';
import { recoverBookingSyncOrphans } from '../../_lib/booking-sync-recovery.js';
import { loadSpacecloud } from '../../_lib/spacecloud.js';
import { refreshCalendarDisplay } from '../../_lib/spacecloud-display.js';

import { scheduleBookingBundleConfirmations } from '../../_lib/booking-bundle-notify.js';
import { scheduleBookingNotices,recordBookingHostLoginSignal } from '../../_lib/booking-notify.js';

const gate = (request,env) => !workerAuthorized(request,env) ? json({ok:false,error:'unauthorized'},401)
  : !syncEnabled(env) ? json({ok:false,error:'sync-disabled'},503) : null;
const failure = error => json({ok:false,error:error?.code || 'sync-error',message:error?.code ? error.message : '예약 연동 작업을 처리하지 못했습니다.'},Number(error?.status) || 503);

const invoiceFailureCodes = new Set([
  'sync-not-ready','cloud-admission-unavailable','booking-payment-claim','PAYAPP_NOT_CONFIGURED',
  'PAYAPP_REJECTED','PAYAPP_REVIEW','PAYAPP_UNCERTAIN','INVALID_PAYMENT'
]);
async function recordInvoiceFollowUpFailure(env,jobId,code,error) {
  const reason=invoiceFailureCodes.has(error?.code) ? error.code : 'first-invoice-unavailable';
  console.error('booking-first-invoice-follow-up',code,reason);
  try {
    await env.DB.prepare(`UPDATE spacecloud_sync_jobs SET result_json=json_set(
      CASE WHEN json_valid(result_json) THEN result_json ELSE '{}' END,
      '$.first_invoice_error',?3,'$.first_invoice_error_at',?4)
      WHERE id=?1 AND booking_code=?2 AND action IN ('block','verify') AND state='succeeded'`)
      .bind(jobId,code,reason,Date.now()).run();
  } catch {console.error('booking-first-invoice-follow-up',code,'diagnostic-unavailable');}
  return reason;
}

export async function onRequestGet({request,env}) {
  const denied=gate(request,env);if(denied)return denied;
  try {await prepareBookings(env);const orphanSync=await recoverBookingSyncOrphans(env);await sweepUnpaidBookings(env);await loadSpacecloud(env);await reconcileAdminReservations(env);return json({ok:true,orphan_sync:orphanSync,job:await claimSyncJob(env)});}catch(error){return failure(error);}
}
export async function onRequestPost({request,env,waitUntil}) {
  const denied=gate(request,env);if(denied)return denied;
  let body;try {const text=await request.text();if(text.length>300000)return json({ok:false,error:'too-large'},413);body=JSON.parse(text);}catch{return json({ok:false,error:'bad-json'},400);}
  let noticeOptions,invoiceDeferred=false;
  try {
    if(body?.action==='host-login-required' || body?.action==='host-login-restored') {
      const observed=await recordBookingHostLoginSignal(env,waitUntil,{restored:body.action==='host-login-restored'});
      return json({ok:true,observed});
    }
    await prepareBookings(env);
    // This action deliberately never claims a job. Payment expiry must keep running
    // even when the browser is logged out, quarantined or out of usage allowance.
    if(body?.action==='maintenance') {
      noticeOptions={};
      const orphanSync=await recoverBookingSyncOrphans(env);
      await sweepUnpaidBookings(env);await sweepPaidResizeReleases(env);await refreshCalendarDisplay(env);
      const adminSync=await reconcileAdminReservations(env);
      const paidVerify=await recoverPaidVerifyingBookings(env).catch(()=>{
        console.error('booking-paid-verify-recovery','recovery-unavailable');
        return {failed:1};
      });
      const recovery=recoverCompletedBookingSync(env).catch(()=>{
        console.error('booking-completed-sync-recovery','recovery-unavailable');
        return {failed:1};
      });
      // Recovery can wait on a provider, but the worker maintenance response
      // must stay available for its next calendar and queue checks.
      if(waitUntil)waitUntil(recovery);
      const completedSync=waitUntil ? {scheduled:true} : await recovery;
      return json({ok:true,maintenance:true,orphan_sync:orphanSync,completed_sync:completedSync,paid_verify:paidVerify,admin_sync:adminSync});
    }
    if(body?.action==='heartbeat')return json(await heartbeatSyncJob(env,body));
    if(body?.action==='snapshot')return json(await saveWorkerCalendar(env,body));
    if(body?.action!=='complete')return json({ok:false,error:'invalid-action'},400);
    const result=await finishSyncJob(env,body);
    noticeOptions={code:result.code};
    // A repeated completion also retries a failed post-acknowledgement payment finalization.
    if(result.status==='succeeded' || result.status==='conflict') {
      const {onSyncCompleted}=await import('../../_lib/booking-checkout.js');
      const jobId=clean(body.job_id,100);
      const deferFirstInvoice=invoice=>{
        const logFailure=error=>recordInvoiceFollowUpFailure(env,jobId,result.code,error);
        if(typeof waitUntil!=='function')return invoice.catch(async error=>{await logFailure(error);throw error;});
        // The proof is durable. Let the worker close its browser after the ACK,
        // even when admission or PayApp has not completed the first invoice.
        invoiceDeferred=true;
        const background=invoice.catch(async error=>{
          if(await logFailure(error)==='cloud-admission-unavailable')
            await scheduleBookingNotices(env,undefined,{integrationFailed:true});
        }).finally(async()=>{
          await Promise.all([
            scheduleBookingNotices(env,undefined,{code:result.code}),
            reconcileAdminReservations(env).catch(()=>console.error('booking-first-invoice-follow-up',result.code,'admin-reconcile-unavailable'))
          ]);
        });
        try {waitUntil(background);}catch{return background;}
      };
      await onSyncCompleted(env,result.code,{deferFirstInvoice});
      if(!invoiceDeferred)await reconcileAdminReservations(env);
      // A released hold can still be present in the five-minute iCal cache.
      // Refresh the real feed; retain its conservative stale fallback on errors.
      if(result.status==='succeeded' && result.state==='released') await loadSpacecloud(env,{force:true});
    }
    return json(result);
  }catch(error){
    if(error?.code==='cloud-admission-unavailable')await scheduleBookingNotices(env,waitUntil,{integrationFailed:true});
    return failure(error);
  } finally {
    if(noticeOptions){
      if(!invoiceDeferred)await scheduleBookingNotices(env,waitUntil,noticeOptions);
      await scheduleBookingBundleConfirmations(env,waitUntil);
    }
  }
}
