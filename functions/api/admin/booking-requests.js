import { json,clean,sameOrigin } from '../../_lib/auth.js';
import { adminGate,kstNow } from '../../_lib/admin.js';
import { prepareBookings,BOOKING_COLUMNS,BOOKING_STATUSES,getBooking,externalBookingConflict,isBookingConflict } from '../../_lib/booking.js';
import { createBookingPayment,payappConfig,payappProviderFailure,validPayappUrl,checkoutUrl } from '../../_lib/booking-payapp.js';
import { syncEnabled,getSync,retryUnpaidBookingSync } from '../../_lib/booking-spacecloud-sync.js';
import { assertCloudAdmission } from '../../_lib/booking-cloud-admission.js';
import { startSynchronizedBooking,cancelBookingRequest,reissueExpiredBooking,addBookingLaptop,bookingPaymentHoldMinutes } from '../../_lib/booking-checkout.js';
import { bookingNotificationSettings,ensureBookingNotifications,scheduleBookingNotices,testBookingOperatorSms,recoverBookingOperatorNotices,recoverBookingCustomerNotice } from '../../_lib/booking-notify.js';
import { wakeCloudRunner } from '../../_lib/spacecloud-runner.js';
import { selectedBookingOptions } from '../../_lib/booking-options.js';
import { bookingHoldMatchesSql } from '../../_lib/booking-hold-scope.js';
import { bookingSyncOrphanPredicate,bookingSyncRecoveryCandidate } from '../../_lib/booking-sync-recovery.js';
import { eligibleBookingPaymentReminders,sendBookingPaymentReminder } from '../../_lib/booking-payment-reminder.js';
import { sendBookingRecoveryApology } from '../../_lib/booking-recovery-notice.js';
import { eligiblePaidBookingShorteningCodes,paidBookingShorteningRows,queuePaidBookingShortening,retryPaidBookingShortening } from '../../_lib/booking-paid-resize.js';

const shorteningActions=['shorten-time','retry-shorten-time'];

function paymentFailure(row) {
  const empty={payment_failure:null,payment_error_code:null,payment_error_message:null};
  if(!row || !['failed','review','cancelled'].includes(row.status))return empty;
  if(row.failure==='PAYAPP_REJECTED') {
    // Regenerate fixed wording from the bounded provider code. Provider prose
    // and even a previously stored message must never enter the admin payload.
    const provider=payappProviderFailure(row.provider_error_code);
    return {payment_failure:row.failure,payment_error_code:provider.code,payment_error_message:provider.code
      ? provider.message : '페이앱에서 발급이 거절되었습니다. 상세 사유 기록이 없습니다.'};
  }
  const messages={
    PAYAPP_NOT_CONFIGURED:'페이앱 연결 설정을 확인해 주세요. 결제 링크가 발급되지 않았습니다.',
    PAYAPP_UNCERTAIN:'페이앱 발급 결과를 확인하지 못했습니다. 판매자 결제내역을 확인하기 전에는 중복 발급하지 마세요.'
  };
  return Object.hasOwn(messages,row.failure)
    ? {payment_failure:row.failure,payment_error_code:null,payment_error_message:messages[row.failure]} : empty;
}

export async function onRequestGet({request,env}) {
  const denied = await adminGate(request,env); if (denied) return denied;
  try {
    await prepareBookings(env);
    const url = new URL(request.url), status = clean(url.searchParams.get('status'),30);
    const where = BOOKING_STATUSES.includes(status) ? ' WHERE status=?1' : '';
    const statement = env.DB.prepare(`SELECT ${BOOKING_COLUMNS} FROM booking_requests${where} ORDER BY created_at DESC,id DESC LIMIT 500`);
    const {results} = await (where ? statement.bind(status) : statement).all();
    const bookingCodes=(results || []).map(item=>item.code),codes=JSON.stringify(bookingCodes);
    const [eligible,shorteningRows]=await Promise.all([eligiblePaidBookingShorteningCodes(env,bookingCodes),paidBookingShorteningRows(env,bookingCodes)]);
    const shortenings=new Map(shorteningRows.map(item=>[item.code,item]));
    const {results:payments}=await env.DB.prepare(`SELECT code,status,failure,provider_error_code FROM booking_payapp_requests
      WHERE kind='room' AND code IN (SELECT value FROM json_each(?))`).bind(codes).all();
    const paymentsByCode=new Map((payments || []).map(item=>[item.code,item]));
    await ensureBookingNotifications(env);
    const reminderCodes=await eligibleBookingPaymentReminders(env,bookingCodes);
    const {results:notices}=await env.DB.prepare(`SELECT n.code,n.kind,n.recipient,n.last4,n.state,n.updated_at FROM booking_notifications n
      WHERE n.code IN (SELECT value FROM json_each(?)) AND n.version=(SELECT MAX(i.version) FROM booking_notifications i
        WHERE i.code=n.code AND i.kind=n.kind AND i.recipient=n.recipient)`).bind(codes).all();
    const byCode=new Map();
    for(const {code,...notice} of notices) {
      if(!byCode.has(code))byCode.set(code,[]);
      byCode.get(code).push(notice);
    }
    const {results:repairable}=await env.DB.prepare(`SELECT b.code FROM booking_requests b
      LEFT JOIN spacecloud_blocks s ON s.code=b.code WHERE b.code IN (SELECT value FROM json_each(?2))
        AND ${bookingSyncOrphanPredicate('b','s',{missingOnly:true})}
        AND NOT EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code AND n.recipient='customer'
          AND n.kind IN ('received','payment_ready','unpaid_expired') AND n.state='sending')`)
      .bind(kstNow(),codes).all();
    const repairableCodes=new Set((repairable || []).map(item=>item.code));
    // Reading the history must not activate the bundle notification policy or
    // require its new outbox to exist before the first deployment finishes.
    const bundleNotices=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='booking_bundle_operator_notices'").first();
    const recentFields='code,kind,recipient,last4,state,updated_at';
    const history=`SELECT ${recentFields},created_at FROM booking_notifications WHERE code<>?1`
      +(bundleNotices?` UNION ALL SELECT ${recentFields},created_at FROM booking_bundle_operator_notices`:'');
    const {results:recentNotifications}=await env.DB.prepare(`SELECT ${recentFields} FROM (${history})
      ORDER BY updated_at DESC,created_at DESC,code,recipient LIMIT 40`).bind('operator-test').all();
    const enriched=await Promise.all((results || []).map(async item=>{
      const sync=await getSync(env,item.code);
      const payment=paymentsByCode.get(item.code),shortening=shortenings.get(item.code) || null;
      const canShorten=eligible.has(item.code) && !['queued','leased','review'].includes(shortening?.state)
        && item.end_min-item.start_min>=90 && Date.parse(item.date+'T00:00:00+09:00')+item.end_min*60000>Date.now();
      const syncCoverage=sync && (sync.start_min!==item.start_min || sync.end_min!==item.end_min)
        ? {start_min:sync.start_min,end_min:sync.end_min} : null;
      return {...item,...paymentFailure(payment),selected_options:selectedBookingOptions(item),sync_state:sync?.state || null,sync_error:sync?.error || null,
        sync_coverage:syncCoverage,shortening,can_send_payment_reminder:reminderCodes.has(item.code),can_shorten_time:canShorten,can_repair_sync:syncEnabled(env) && repairableCodes.has(item.code),notifications:byCode.get(item.code) || []};
    }));
    return json({ok:true,results:enriched,recentNotifications,notificationSettings:await bookingNotificationSettings(env),paymentPolicy:{holdMinutes:bookingPaymentHoldMinutes(env)},payapp:{ready:payappConfig(env).ready},sync:{enabled:syncEnabled(env),ready:syncEnabled(env) && String(env.SPACECLOUD_WORKER_TOKEN || '').length>=32}});
  } catch (error) {
    console.error('admin-bookings-get',error?.message);
    return json({ok:false,error:'db-error',message:'예약 신청을 불러오지 못했습니다.'},500);
  }
}

export async function onRequestPatch({request,env,waitUntil}) {
  const denied = await adminGate(request,env); if (denied) return denied;
  let body; try { body = await request.json(); } catch { return json({ok:false,error:'bad-json'},400); }
  const code = clean(body?.code,30), action = clean(body?.action,20);
  const shorteningAction=shorteningActions.includes(action);
  if(shorteningAction && !sameOrigin(request))return json({ok:false,error:'origin'},403);
  try {
    if(action==='test-operator-sms') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      return json(await testBookingOperatorSms(env));
    }
    await prepareBookings(env);
    const booking = await getBooking(env,code);
    if (!booking) return json({ok:false,error:'not-found',message:'신청을 찾을 수 없습니다.'},404);
    if(shorteningAction) {
      const shortening=action==='shorten-time' ? await queuePaidBookingShortening(env,code,{
        expected_date:body.expected_date,expected_start_min:body.expected_start_min,expected_end_min:body.expected_end_min,
        start_min:body.start_min,end_min:body.end_min
      }) : await retryPaidBookingShortening(env,code);
      if(shortening.state==='queued')await wakeCloudRunner(env,{waitUntil});
      const messages={queued:'시간 단축을 접수했습니다. 잠시 후 새로고침해 결과를 확인해 주세요.',
        leased:'스페이스클라우드 일정을 확인 중입니다.',review:'시간 단축 확인이 필요합니다. 예약에서 다시 확인을 눌러 주세요.',
        succeeded:'예약 시간을 단축했습니다.'};
      return json({ok:true,shortening,message:messages[shortening.state]},shortening.state==='succeeded'?200:202);
    }
    if(action==='notify-payment') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      const result=await sendBookingPaymentReminder(env,code,{expectedPaymentId:clean(body.expected_payment_id,64),expectedAmount:body.expected_amount});
      const channel=result.channel==='alimtalk'?'알림톡':'장문문자';
      const messages={accepted:'결제 안내 '+channel+' 발송사 접수를 확인했습니다.',failed:'결제 안내 '+channel+' 접수가 거절됐습니다. 공간대관 알림에서 확인해 주세요.',
        sending:'결제 안내를 전송 중입니다. 중복으로 보내지 않습니다.',unknown:'결제 안내 전송 결과를 확인할 수 없습니다. 알리고 전송내역을 확인해 주세요.',
        skipped:'예약 또는 결제 링크 상태가 변경되어 안내를 보내지 않았습니다.'};
      return json({ok:true,result,message:messages[result.state]});
    }
    if(action==='notify-recovery') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      const expectedPaymentId=clean(body.expected_payment_id,64),expectedAmount=body.expected_amount;
      if(!/^\d+$/.test(expectedPaymentId) || !Number.isSafeInteger(expectedAmount) || expectedAmount<1000)
        return json({ok:false,error:'recovery-payment',message:'현재 결제 링크와 청구금액을 다시 확인해 주세요.'},400);
      const result=await sendBookingRecoveryApology(env,code,{expectedPaymentId,expectedAmount});
      return json({ok:true,result,state:result.state,message:result.state==='accepted'
        ? '복구 사과·결제 링크 문자의 발송사 접수를 확인했습니다. 같은 문자는 다시 보내지 않습니다.'
        : '복구 사과·결제 링크 문자 처리 상태를 공간대관 알림에서 확인해 주세요. 중복 요청하지 마세요.'});
    }
    if(action==='repair-sync') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      if(!syncEnabled(env) || String(env.SPACECLOUD_WORKER_TOKEN || '').length<32)
        return json({ok:false,error:'sync-not-ready',message:'스페이스클라우드 자동 연동 연결을 확인해 주세요.'},503);
      if(!payappConfig(env).ready)return json({ok:false,error:'payapp-not-ready',message:'페이앱 연결 설정을 확인해 주세요.'},503);
      await ensureBookingNotifications(env);
      const candidate=await bookingSyncRecoveryCandidate(env,code,{missingOnly:true});
      const sending=await env.DB.prepare(`SELECT 1 FROM booking_notifications WHERE code=? AND recipient='customer'
        AND kind IN ('received','payment_ready','unpaid_expired') AND state='sending' LIMIT 1`).bind(code).first();
      if(!candidate || sending)return json({ok:false,error:'sync-repair-state',message:'결제·취소 이력이 없고 연동이 시작되지 않은 신청만 복구할 수 있습니다. 최신 상태를 확인해 주세요.'},409);
      await assertCloudAdmission(env);
      const sync=await startSynchronizedBooking(env,candidate,{repairOrphan:true});
      if(!sync || sync.state!=='pending')return json({ok:false,error:'sync-repair-state',message:'신청 또는 연동 상태가 변경되었습니다. 새로고침 후 확인해 주세요.'},409);
      await wakeCloudRunner(env,{waitUntil});
      return json({ok:true,item:await getBooking(env,code),sync_state:sync.state,
        message:'기존 신청번호로 일정 연동 복구를 요청했습니다. 시간이 확보되면 결제 링크가 여기에 표시됩니다. 링크를 직접 전달해 주세요. 신청 접수·결제 안내·미결제 만료 알림은 추가 발송하지 않습니다.'},202);
    }
    if(action==='direct-payment-link') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      const expectedId=clean(body.expected_payment_id,64),amount=body.expected_amount;
      if(!/^\d+$/.test(expectedId) || !Number.isSafeInteger(amount) || amount<1000)
        return json({ok:false,error:'direct-link-payment',message:'현재 결제 링크와 청구금액을 다시 확인해 주세요.'},400);
      const provider=await env.DB.prepare("SELECT * FROM booking_payapp_requests WHERE code=? AND kind='room'").bind(code).first();
      if(!provider || !validPayappUrl(provider.pay_url) || booking.payment_url!==checkoutUrl(env,provider))
        return json({ok:false,error:'direct-link-state',message:'발급이 완료된 정상 미결제 링크만 직접 전달용으로 전환할 수 있습니다.'},409);
      await ensureBookingNotifications(env);
      // The same eligibility predicate protects both the booking transition and
      // suppression of unsent lifecycle notices in one atomic D1 batch. A sender
      // that has claimed its notice first wins; its in-flight delivery is kept.
      const eligible=`b.code=?1 AND b.status='awaiting_payment' AND b.payment_status='pending'
        AND b.payment_id=?2 AND b.amount=?3 AND b.payment_url=?7 AND b.paid_at IS NULL AND b.refund_amount=0
        AND b.expiry_requested_at IS NULL AND datetime(b.date,'+'||b.start_min||' minutes')>?4
        AND EXISTS(SELECT 1 FROM booking_payapp_requests p WHERE p.code=b.code AND p.kind='room'
          AND p.mul_no=b.payment_id AND p.amount=b.amount AND p.status IN ('requested','pending')
          AND p.paid_at IS NULL AND p.refund_amount=0 AND p.replaced_for IS NULL AND p.pay_url=?5 AND p.token=?6)
        AND NOT EXISTS(SELECT 1 FROM booking_payapp_refunds r WHERE r.code=b.code OR r.mul_no=b.payment_id)
        AND (EXISTS(SELECT 1 FROM spacecloud_blocks s WHERE s.code=b.code AND s.state='blocked' AND s.cancel_requested=0
          AND ${bookingHoldMatchesSql('s','b')})
          OR (?8=0 AND b.external_checked_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM spacecloud_blocks s WHERE s.code=b.code)))
        AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=b.code AND j.action='release' AND j.state IN ('queued','leased','review'))
        AND NOT EXISTS(SELECT 1 FROM booking_notifications n WHERE n.code=b.code AND n.recipient='customer'
          AND n.kind IN ('received','payment_ready','unpaid_expired') AND n.state='sending')`;
      const args=[code,expectedId,amount,kstNow(),provider.pay_url,provider.token,booking.payment_url,syncEnabled(env)?1:0];
      const result=await env.DB.batch([
        env.DB.prepare(`UPDATE booking_requests AS b SET payment_link_mode='direct',
          payment_expires_at=datetime(b.date,'+'||b.start_min||' minutes'),updated_at=?4 WHERE ${eligible}`).bind(...args),
        env.DB.prepare(`UPDATE booking_notifications SET state='skipped',updated_at=?4
          WHERE code=?1 AND recipient='customer' AND kind IN ('received','payment_ready','unpaid_expired')
            AND state='queued' AND message_id IS NULL AND EXISTS(SELECT 1 FROM booking_requests b
              WHERE b.payment_link_mode='direct' AND ${eligible})`).bind(...args)
      ]);
      if(!Number(result[0]?.meta?.changes))return json({ok:false,error:'direct-link-state',message:'예약·결제 또는 알림 처리 상태가 변경되었습니다. 새로고침 후 확인해 주세요.'},409);
      return json({ok:true,item:await getBooking(env,code),message:'추가 청구 없이 기존 링크를 직접 전달용으로 전환했습니다. 이용 시작 전까지 결제할 수 있으며 신청 접수·결제 안내·미결제 만료 알림은 추가 발송하지 않습니다.'});
    }
    if(action==='add-laptop') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      const expected=body.expected_amount;
      if(!Number.isSafeInteger(expected) || expected<1000 || expected>99990000)
        return json({ok:false,error:'laptop-amount',message:'기존 청구 금액을 확인해 주세요.'},400);
      const item=await addBookingLaptop(env,code,expected);
      if(!item?.payment_url || item.payment_status!=='pending')return json({ok:false,error:'laptop-state',message:'새 청구 상태를 확인해 주세요.'},409);
      return json({ok:true,item,message:'노트북 대여비를 포함한 새 결제 링크가 발급되었습니다.'});
    }
    if(action==='reissue-payment') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      const replacement=await reissueExpiredBooking(env,booking);
      const sync=await getSync(env,replacement);
      if(sync && ['pending','blocking'].includes(sync.state))await wakeCloudRunner(env,{waitUntil});
      return json({ok:true,code:replacement,message:'시간 확보를 확인하면 새 결제 링크가 목록에 표시됩니다.'},202);
    }
    if(action==='retry-sync') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      if(body.resume_payment!==true)return json({ok:false,error:'sync-retry-confirm',message:'시간 확보 후 결제 안내를 재개할지 확인해 주세요.'},400);
      if(!payappConfig(env).ready)return json({ok:false,error:'payapp-not-ready',message:'페이앱 연결 설정을 확인해 주세요.'},503);
      await assertCloudAdmission(env);
      const sync=await retryUnpaidBookingSync(env,code);
      await wakeCloudRunner(env,{waitUntil});
      return json({ok:true,sync_state:sync.state,message:booking.reissued_from
        ? '스페이스클라우드 일정 재확인을 요청했습니다. 시간 확보를 확인하면 새 결제 링크가 목록에 표시됩니다.'
        : '스페이스클라우드 일정 재확인을 요청했습니다. 시간 확보를 확인한 뒤 결제 안내가 진행됩니다.'},202);
    }
    if(action==='notify-customer') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      const result=await recoverBookingCustomerNotice(env,code);
      return json({ok:true,result,message:result.state==='accepted'
        ? '고객 예약 확정 알림톡의 발송사 접수를 확인했습니다. 접수된 알림은 중복 발송하지 않습니다.'
        : ['sending','unknown'].includes(result.state)
          ? '기존 발송 결과를 확인하고 있습니다. 알리고 전송내역에서 접수 상태를 확인해 주세요.'
          : '고객 예약 확정 알림 처리 상태를 공간대관 알림에서 확인해 주세요.'});
    }
    if(action==='notify-operators') {
      if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
      if(booking.status!=='confirmed' || booking.payment_status!=='paid' || !booking.paid_at || Number(booking.refund_amount)!==0)
        return json({ok:false,error:'payment-state',message:'결제 완료·예약 확정 건만 운영자 결제 문자를 보낼 수 있습니다.'},409);
      await ensureBookingNotifications(env);
      const settings=await bookingNotificationSettings(env);
      if(!settings.started || !settings.live || !settings.staffReady || !settings.smsReady)
        return json({ok:false,error:'sms-not-ready',message:'운영자 문자 실발송 설정과 수신번호를 확인해 주세요.'},503);
      const result=await recoverBookingOperatorNotices(env,code);
      const {results:notices}=await env.DB.prepare(`SELECT recipient,last4,state FROM booking_notifications
        WHERE code=? AND kind='confirmed' AND recipient<>'customer' ORDER BY recipient`).bind(code).all();
      const accepted=notices.filter(notice=>notice.state==='accepted').length;
      return json({ok:true,result,notices,message:accepted===settings.staffCount
        ? `운영자 ${accepted}명 결제 문자 발송사 접수를 확인했습니다. 접수된 문자는 중복 발송하지 않습니다.`
        : '운영자 문자 처리 결과를 공간대관 알림에서 확인해 주세요.'});
    }
    if (action === 'approve') {
      if(syncEnabled(env)) {
        if(booking.status==='requested')await startSynchronizedBooking(env,booking);
        const sync=await getSync(env,code);
        if(!sync)return json({ok:false,message:'자동 연동 상태를 확인해 주세요.'},409);
        await wakeCloudRunner(env,{waitUntil});
        return json({ok:true,item:{...await getBooking(env,code),sync_state:sync.state},pending:!booking.payment_url});
      }
      if (booking.status === 'awaiting_payment' && booking.payment_url) return json({ok:true,item:booking,already:true});
      if (booking.status !== 'requested') return json({ok:false,error:'state',message:'검토 중인 신청만 승인할 수 있습니다.'},409);
      if (body.external_checked !== true) return json({ok:false,error:'external-check',message:'스페이스클라우드 등 외부 채널의 예약과 해당 시간 판매 중지를 확인해 주세요.'},400);
      if (!payappConfig(env).ready) return json({ok:false,error:'payapp-not-ready',message:'페이앱 연결 설정을 먼저 완료해 주세요.'},503);
      if (Date.parse(booking.date+'T00:00:00+09:00') + booking.start_min * 60000 <= Date.now()) return json({ok:false,error:'past',message:'이용 시작시간이 지난 신청은 승인할 수 없습니다.'},409);
      if (await externalBookingConflict(env,booking)) return json({ok:false,error:'conflict',message:'외부 일정과 겹칩니다. 예약 시간을 다시 확인해 주세요.'},409);
      const transition = await env.DB.prepare(`UPDATE booking_requests SET status='awaiting_payment',payment_status='creating',approved_at=?2,
        external_checked_at=?2,payment_expires_at=expires_at,updated_at=?2 WHERE code=?1 AND status='requested' AND expires_at > ?2`).bind(code,kstNow()).run();
      if (!Number(transition?.meta?.changes)) return json({ok:false,error:'state',message:'신청 상태가 변경되었습니다. 목록을 새로고침해 주세요.'},409);
      try {
        const payment = await createBookingPayment(env,{booking:await getBooking(env,code),request});
        await env.DB.prepare(`UPDATE booking_requests SET payment_id=?2,payment_url=?3,
          payment_status=CASE WHEN payment_status='creating' THEN 'pending' ELSE payment_status END,updated_at=?4 WHERE code=?1`)
          .bind(code,String(payment.id),payment.url,kstNow()).run();
        return json({ok:true,item:await getBooking(env,code)});
      } catch (error) {
        await env.DB.prepare(`UPDATE booking_requests SET payment_status='review',memo='페이앱 결제요청 결과 확인 필요. 판매자 결제내역 확인 전 시간 점유 해제 금지.',updated_at=?2 WHERE code=?1 AND payment_status='creating'`).bind(code,kstNow()).run();
        return json({ok:false,error:clean(error?.code,60) || 'payment-request',message:clean(error?.message,200) || '결제요청 결과를 확인해 주세요. 중복 발행하지 마세요.'},Number(error?.status) || 502);
      }
    }
    if (action === 'cancel') {
      if(await getSync(env,code)) {
        await cancelBookingRequest(env,booking);
        await wakeCloudRunner(env,{waitUntil});
        return json({ok:true,item:{...await getBooking(env,code),sync_state:(await getSync(env,code)).state},pending:true});
      }
      if (booking.status === 'cancelled' || booking.status === 'expired') return json({ok:true,item:booking,already:true});
      if (booking.status === 'confirmed' || booking.status === 'payment_review') return json({ok:false,error:'payment-review',message:'결제·환불 내역을 먼저 확인해야 합니다. 페이앱 판매자 화면에서 확인해 주세요.'},409);
      if (booking.status === 'awaiting_payment') {
        if (booking.payment_status === 'creating') return json({ok:false,error:'payment-creating',message:'결제요청 생성 중입니다. 잠시 후 다시 확인해 주세요.'},409);
        await cancelBookingRequest(env,booking,{reason:clean(body.reason,500)});
      } else {
        await env.DB.prepare(`UPDATE booking_requests SET status='cancelled',memo=?2,updated_at=?3
          WHERE code=?1 AND status='requested'`).bind(code,clean(body.reason,500),kstNow()).run();
      }
      return json({ok:true,item:await getBooking(env,code)});
    }
    return json({ok:false,error:'invalid',message:'지원하지 않는 작업입니다.'},400);
  } catch (error) {
    if (isBookingConflict(error)) return json({ok:false,error:'conflict',message:'같은 시간에 다른 예약이 있습니다. 일정을 다시 확인해 주세요.'},409);
    console.error('admin-bookings-change',error?.code || error?.message);
    return json({ok:false,error:clean(error?.code,60) || 'db-error',message:clean(error?.message,200) || '신청을 변경하지 못했습니다.'},Number(error?.status) || 500);
  } finally {
    if(code && !shorteningAction && !['notify-operators','notify-customer','notify-recovery','retry-sync','repair-sync','reissue-payment','add-laptop','direct-payment-link'].includes(action))await scheduleBookingNotices(env,waitUntil,{code});
  }
}

export const onRequestPost = onRequestPatch;
