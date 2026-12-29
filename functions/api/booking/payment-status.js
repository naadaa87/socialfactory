import { doorKey } from '../../_lib/door.js';
import { bookingBundleOpen, captureBookingBundleContact, checkBookingBundle, getBookingBundle, listBookingBundles, startBookingBundlePayment } from '../../_lib/booking-bundle.js';
import { json,clean,safeEqual,sameOrigin } from '../../_lib/auth.js';
import { ensurePayappSchema,payappConfig,validPayappUrl } from '../../_lib/booking-payapp.js';
import { payappPaymentConfig } from '../../_lib/payapp.js';
import { prepareBookings,getBooking,externalBookingConflict,kstTimestamp } from '../../_lib/booking.js';
import { getSync,requireVerifiedBlock,enqueueSync,validCheckoutRead,requireCurrentCheckoutRead } from '../../_lib/booking-spacecloud-sync.js';
import { wakeCloudRunner,readCloudCheckoutHold } from '../../_lib/spacecloud-runner.js';
import { assertCloudAdmission } from '../../_lib/booking-cloud-admission.js';
import { bookingHoldMatchesSql } from '../../_lib/booking-hold-scope.js';

import { bookingPaymentOpen,bookingPaymentDeadline,completedUnpaidSyncCandidate,issueUnpaidBookingCheckout,queueUnpaidCheckoutVerification,reconcileIssuedBookingPayment } from '../../_lib/booking-checkout.js';
import { scheduleBookingNotices } from '../../_lib/booking-notify.js';
import { ADMIN_NOTICE_CODE,adminNoticeStatus } from '../../_lib/admin-booking-notify.js';

const capacityFailure=()=>json({ok:false,error:'cloud-admission-unavailable',message:'온라인 예약 연동을 점검 중입니다. 잠시 후 다시 시도하거나 담당자에게 문의해 주세요.'},503);
const paymentChanged=()=>json({ok:false,error:'payment-changed',message:'결제 링크 상태가 바뀌었습니다. 상태를 다시 확인해 주세요.'},409);

export async function paymentContext(env,code,token) {
  await prepareBookings(env);await ensurePayappSchema(env);
  const row=await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(code).first();
  if (/^G[A-Za-z0-9_-]{16}$/.test(code)) {
    if (!token) return null;
    const draft=await getBookingBundle(env,code);
    if (!draft || (!safeEqual(token,draft.token) && !(row && safeEqual(token,row.token)))) return null;
    return {row,block:null,booking:null,bundle:draft.bundle,voided:draft.voided,hasBookerName:draft.has_booker_name,hasPayerPhone:draft.has_payer_phone};
  }
  const block=await getSync(env,code);
  if(!token)return null;
  if(!((row && safeEqual(token,row.token)) || (block && safeEqual(token,block.access_token)))) {
    const archived=await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE replaced_for=?1 AND token=?2').bind(code,token).first();
    return archived ? {row:archived,block:null,booking:null} : null;
  }
  let booking=(row?.kind==='room' || block) ? await getBooking(env,code) : null;
  if(row?.kind==='room' && block?.state==='blocked' && !block.cancel_requested
    && booking?.status==='awaiting_payment' && !booking.payment_url
    && ['creating','pending','review'].includes(booking.payment_status)) {
    const linked=await reconcileIssuedBookingPayment(env,row).catch(()=>false);
    if(linked)booking=await getBooking(env,code);
  }
  return {row,block,booking};
}
const preparingRoomPayment = (booking,block) => booking?.status==='awaiting_payment' && booking.payment_status==='sync_pending'
  && block?.state==='blocked' && !block.cancel_requested;
const pendingRoomPayment = () => json({ok:true,pending:true,preparing_payment:true,message:'확보한 일정의 결제 링크를 준비하고 있습니다.'},202);

async function readCheckoutScope(env,booking,block) {
  const startedAt=Date.now();
  const scope=block.end_min-block.start_min===1500
    ? {...block,booking_start_min:booking.start_min,booking_end_min:booking.end_min} : block;
  const receipt=await readCloudCheckoutHold(env,scope);
  return {startedAt,receipt:validCheckoutRead(receipt,block,startedAt)?receipt:null};
}

const publicSync = block => block ? {state:block.state,message:({pending:'외부 예약 시간을 확인하고 있습니다.',blocking:'스페이스클라우드 시간을 확보하고 있습니다.',
  blocked:'예약 시간을 확보했습니다. 결제 직전 일정을 다시 확인합니다.',releasing:'결제 취소를 확인했습니다. 예약 시간 확보를 해제하고 있습니다.',
  released:'예약 시간 확보가 해제되었습니다.',review:'담당자가 외부 예약 상태를 확인하고 있습니다. 추가 결제 없이 기다려 주세요.',conflict:'선택한 시간에 다른 예약이 있어 결제를 진행할 수 없습니다.'})[block.state]} : null;

export async function onRequestGet({request,env}) {
  if(!env.DB)return json({ok:false,message:'연결을 확인하고 다시 시도해 주세요.'},503);
  const url=new URL(request.url),code=clean(url.searchParams.get('code'),64),token=clean(url.searchParams.get('t'),128);
  if(ADMIN_NOTICE_CODE.test(code)) {
    const notice=await adminNoticeStatus(env,code,token);
    return notice?json(notice):json({ok:false,message:'예약 확인 링크를 확인해 주세요.'},404);
  }
  const context=await paymentContext(env,code,token);
  if(!context)return json({ok:false,message:'결제 확인 링크를 확인해 주세요.'},404);
  const {row,block,booking,bundle,voided,hasBookerName,hasPayerPhone}=context;
  if(row?.replaced_for)return json({ok:true,code,kind:'room',label:row.label,amount:row.amount,status:'replaced',payment_deadline:null,payment_deadline_elapsed:false,can_start_payment:false,can_pay:false,can_cancel:false});
  // A legacy expired record may predate the current hold policy. Its original
  // deadline is unknown unless it was persisted; never invent a new past time.
  const knownDeadline=booking && (booking.status!=='expired' || booking.payment_expires_at);
  const deadline=knownDeadline && row?.kind==='room'?bookingPaymentDeadline(env,booking,!!block):NaN;
  const paymentDeadline=Number.isFinite(deadline)?kstTimestamp(deadline).replace(' ','T')+'+09:00':null;
  const bundleDraftReady=!!(bundle && !row && !voided && bookingBundleOpen(bundle) && payappConfig(env).ready);
  const canPrepareRoom=!row && preparingRoomPayment(booking,block) && payappConfig(env).ready
    && !!await completedUnpaidSyncCandidate(env,code);
  const eligible=bundleDraftReady || !!(row && payappPaymentConfig(env,row).configured && ['requested','pending'].includes(row.status) && validPayappUrl(row.pay_url)
    && (!bundle || (!voided && bookingBundleOpen(bundle))) && (row.kind!=='room' || bookingPaymentOpen(env,booking,!!block)) && (!block || (block.state==='blocked' && !block.cancel_requested)));
  let fresh=!block;
  if(block && eligible) {try{await requireVerifiedBlock(env,booking);fresh=true;}catch{}}
  let status=row?.status || (bundle ? 'awaiting_payer' : 'sync_pending');
  if(voided)status='cancelled';
  if(booking?.payment_status==='paid_verifying')status='paid_verifying';
  if(booking?.payment_status==='review' && !row)status='review';
  if(block?.state==='blocked' && !block.cancel_requested && ['sync_pending','creating'].includes(booking?.payment_status)
    && (!row || row.status==='creating'))status='payment_preparing';
  if(block?.state==='review')status='sync_review';
  else if(block?.state==='conflict')status='sync_conflict';
  else if(block?.state==='releasing')status='releasing';
  else if(block?.state==='released' && !row)status='cancelled';
  if(['requested','pending'].includes(status) && row && (!validPayappUrl(row.pay_url) || !payappPaymentConfig(env,row).configured))status='payment_unavailable';
  if(bundle && ['awaiting_payer','requested','pending'].includes(status) && !bookingBundleOpen(bundle))status='expired';
  if(booking?.status==='expired')status='expired';
  const bundleItem=bundle?(await listBookingBundles(env,{code}))[0]:null;
  const confirmation=bundleItem?{confirmation_state:bundleItem.confirmation_state,registered_sessions:bundleItem.registered_sessions,verified_sessions:bundleItem.verified_sessions,notification_state:bundleItem.notification_state}:{};
  const canCancel=!!(booking && block && ['requested','awaiting_payment'].includes(booking.status)
    && !['creating','paid','paid_verifying','cancelling','replacing','review','refund_pending'].includes(booking.payment_status) && !['review','released','releasing','conflict'].includes(block.state));
  // 출입 링크는 확정된 대관에만 줍니다. 실제 표시 여부(이용 시간·취소)는 /api/door가 다시 확인합니다.
  const doorReady=bundle ? confirmation.confirmation_state==='confirmed' && status==='paid'
    : (row?.kind || 'room')==='room' && booking?.status==='confirmed' && !!booking.paid_at;
  const door_key=doorReady ? (await doorKey(env,bundle ? 'b' : 'q',code)) || null : null;
  return json({ok:true,code,door_key,kind:row?.kind || (bundle ? 'room_bundle' : 'room'),label:row?.label || bundle?.label || `소셜팩토리 ${booking.room.replace('r','')}번룸 ${booking.date}`,
    sellerName:(row || bundle) ? ((row?.merchant_account || payappConfig(env).account)==='gu'?'주식회사 지유공간개발':'주식회사 블랭크') : null,
    amount:row?.amount ?? bundle?.total ?? booking.amount,refund_amount:row?.refund_amount || 0,status,paid_at:row?.paid_at || null,
    payment_deadline:paymentDeadline,payment_deadline_elapsed:paymentDeadline!==null && deadline<=Date.now(),
    booking:booking ? {room:booking.room,date:booking.date,start_min:booking.start_min,end_min:booking.end_min,people:booking.people,status:booking.status,payment_status:booking.payment_status,selected_options:booking.selected_options} : null,
    ...(booking?{selected_options:booking.selected_options}:{}),
    ...(bundle ? { bundle, needs_phone:eligible && !hasPayerPhone, needs_booker_name:eligible && !hasBookerName,...confirmation } : {}), sync:publicSync(block),can_start_payment:eligible || canPrepareRoom,can_prepare_payment:canPrepareRoom,can_pay:eligible && fresh,can_cancel:canCancel});
}

export async function onRequestPost({request,env,waitUntil}) {
  if(!sameOrigin(request))return json({ok:false,message:'홈페이지에서 다시 진행해 주세요.'},403);
  if(!env.DB)return json({ok:false,message:'연결을 확인하고 다시 시도해 주세요.'},503);
  let body;try{body=await request.json();}catch{return json({ok:false,message:'입력값을 확인해 주세요.'},400);}
  if(body?.consent!==true)return json({ok:false,message:'예약·청구 조건과 개인정보 안내를 확인해 주세요.'},400);
  const context=await paymentContext(env,clean(body.code,64),clean(body.t,128));
  if(!context)return json({ok:false,message:'결제 확인 링크를 확인해 주세요.'},404);
  let {row}=context;
  const {block,booking,bundle,voided,hasBookerName,hasPayerPhone}=context;
  if(!row && !bundle && preparingRoomPayment(booking,block))return prepareRoomPayment(env,booking,waitUntil);
  if(voided || (row && (row.replaced_for || !['requested','pending'].includes(row.status) || !validPayappUrl(row.pay_url))) || (!row && !bundle))
    return json({ok:false,message:'현재 결제를 진행할 수 없습니다. 담당자에게 확인해 주세요.'},409);
  if(row ? !payappPaymentConfig(env,row).configured : !payappConfig(env).ready)
    return json({ok:false,message:'결제 연결 설정을 확인하고 있습니다. 담당자에게 문의해 주세요.'},503);
  if(bundle) {
    if (!bookingBundleOpen(bundle)) return json({ok:false,message:'첫 이용시간이 지나 결제할 수 없습니다. 담당자에게 문의해 주세요.'},409);
    const sessions=await checkBookingBundle(env,bundle).catch(()=>null);
    if (!sessions || sessions.some(row=>row.availability==='unverified')) return json({ok:false,message:'현재 최신 일정을 확인할 수 없습니다. 잠시 후 다시 시도해 주세요.'},503);
    const conflicts=sessions.filter(row=>row.availability!=='available').map(row=>row.date);
    if (conflicts.length) return json({ok:false,message:conflicts.join(', ')+'에 이용할 수 없는 시간이 있습니다. 결제 전에 담당자에게 문의해 주세요.'},409);
    if (!bookingBundleOpen(bundle)) return json({ok:false,message:'첫 이용시간이 지나 결제할 수 없습니다. 담당자에게 문의해 주세요.'},409);
  }
  if(bundle) {
    const code=clean(body.code,64);
    try {
      if(!row) {
        await startBookingBundlePayment(env,code,bundle,{phone:body.phone,name:body.name});
        row=await env.DB.prepare('SELECT * FROM booking_payapp_requests WHERE code=?1').bind(code).first();
      } else if(!hasBookerName || !hasPayerPhone) {
        await captureBookingBundleContact(env,code,{phone:body.phone,name:body.name});
      }
    } catch(error) {
      return json({ok:false,message:error.code ? error.message : '페이앱에 연결하지 못했습니다. 잠시 후 다시 확인해 주세요.'},error.status || 503);
    }
    if(!row || !validPayappUrl(row.pay_url))return json({ok:false,message:'결제 상태가 변경되었습니다. 다시 확인해 주세요.'},409);
  }
  let directReceipt=null,directStartedAt=0;
  if(row.kind==='room') {
    if(!bookingPaymentOpen(env,booking,!!block))return json({ok:false,message:'예약 상태나 이용시간이 변경되었습니다. 담당자에게 확인해 주세요.'},409);
    if(block) {
      try {await requireVerifiedBlock(env,booking);}
      catch(error) {
        if(block.state!=='blocked' || block.cancel_requested)return json({ok:false,message:'외부 예약 시간을 확인하고 있습니다. 현재 결제를 진행할 수 없습니다.'},409);
        try {await assertCloudAdmission(env);}
        catch {
          await scheduleBookingNotices(env,waitUntil,{integrationFailed:true});
          return capacityFailure();
        }
        const checked=await readCheckoutScope(env,booking,block);
        directStartedAt=checked.startedAt;
        directReceipt=checked.receipt;
        if(!directReceipt) {
          // Do not clear a receipt that was refreshed while the direct read was running.
          try {await requireVerifiedBlock(env,booking);}
          catch {
            try {await enqueueSync(env,booking,'verify');}
            catch {return json({ok:false,message:'외부 예약 시간이 변경되어 결제를 진행할 수 없습니다. 담당자에게 확인해 주세요.'},409);}
            await wakeCloudRunner(env,{waitUntil});
            return json({ok:true,pending:true,message:'스페이스클라우드 최신 일정을 확인하고 있습니다.'},202);
          }
        }
      }
    } else if(await externalBookingConflict(env,booking))return json({ok:false,message:'외부 일정이 변경되었습니다. 담당자에게 확인해 주세요.'},409);
  }
  if(block) {
    try {await assertCloudAdmission(env);}
    catch {
      await scheduleBookingNotices(env,waitUntil,{integrationFailed:true});
      return capacityFailure();
    }
  }
  let deadline=null,checkedBlock=null;
  if(row.kind==='room') {
    const latest=await getBooking(env,row.code);
    if(!bookingPaymentOpen(env,latest,!!block))return paymentChanged();
    // The status request can take time: its response cannot refresh calendar proof.
    if(block)try {
      checkedBlock=directReceipt ? await requireCurrentCheckoutRead(env,latest,block,directReceipt,directStartedAt)
        : await requireVerifiedBlock(env,latest);
    }catch{return json({ok:false,message:'스페이스클라우드 최신 일정을 다시 확인한 뒤 결제를 진행해 주세요.'},409);}
    deadline=kstTimestamp(bookingPaymentDeadline(env,latest,!!block));
  }
  // Only the invoice checked by this request can receive consent and be returned.
  // Verification can take long enough for payment, cancellation or replacement.
  const accepted=await env.DB.prepare(`UPDATE booking_payapp_requests SET accepted_at=datetime('now','+9 hours'),consent_version='2026-11-06'
    WHERE code=?1 AND token=?2 AND mul_no=?3 AND pay_url=?4 AND kind=?5 AND amount=?6
    AND merchant_account=?7 AND merchant_userid IS ?8 AND status IN ('requested','pending')
    AND paid_at IS NULL AND refund_amount=0 AND replaced_for IS NULL
    AND (kind<>'room_bundle' OR EXISTS (SELECT 1 FROM booking_bundles g WHERE g.code=?1 AND g.voided=0 AND g.booker_name IS NOT NULL AND g.payer_phone IS NOT NULL))
    AND (kind<>'room' OR (?9>datetime('now','+9 hours') AND EXISTS (
      SELECT 1 FROM booking_requests b WHERE b.code=?1 AND b.status='awaiting_payment' AND b.payment_status='pending'
        AND b.payment_id=?3 AND b.amount=?6 AND b.paid_at IS NULL AND b.refund_amount=0 AND b.expiry_requested_at IS NULL
        AND (b.payment_expires_at IS NULL OR b.payment_expires_at>datetime('now','+9 hours'))
        AND (?10 IS NULL OR EXISTS (SELECT 1 FROM spacecloud_blocks s WHERE s.code=b.code AND s.state='blocked'
          AND s.cancel_requested=0 AND ${bookingHoldMatchesSql('s','b')}
          AND s.updated_at=?10 AND s.verified_at IS ?11 AND s.receipt_json IS ?12)))))`)
    .bind(row.code,row.token,row.mul_no,row.pay_url,row.kind,row.amount,row.merchant_account,row.merchant_userid,deadline,
      checkedBlock?.updated_at ?? null,checkedBlock?.verified_at ?? null,checkedBlock?.receipt_json ?? null).run();
  if(!Number(accepted.meta?.changes))return paymentChanged();
  return json({ok:true,url:row.pay_url});
}

// This path only starts the first unpaid invoice for the token's original booking.
// Server-side amount, original hold and fresh provider proof are rechecked at the claim.
async function prepareRoomPayment(env,booking,waitUntil) {
  if(!payappConfig(env).ready)return json({ok:false,message:'결제 연결 설정을 확인하고 있습니다. 담당자에게 문의해 주세요.'},503);
  const candidate=await completedUnpaidSyncCandidate(env,booking.code);
  if(!candidate)return pendingRoomPayment();
  try {await assertCloudAdmission(env);}
  catch {
    await scheduleBookingNotices(env,waitUntil,{integrationFailed:true});
    return capacityFailure();
  }
  const {block}=candidate;
  let directReceipt=null,directStartedAt=0;
  if(Date.now()-block.verified_at>30000) {
    const checked=await readCheckoutScope(env,candidate.booking,block);
    directReceipt=checked.receipt;
    directStartedAt=checked.startedAt;
    if(!directReceipt) {
      if(await queueUnpaidCheckoutVerification(env,block))await wakeCloudRunner(env,{waitUntil});
      return pendingRoomPayment();
    }
  }
  try {
    const result=await issueUnpaidBookingCheckout(env,{...candidate,directReceipt,directStartedAt});
    if(result?.issued)await scheduleBookingNotices(env,waitUntil,{code:booking.code});
    return pendingRoomPayment();
  }catch(error){
    if(error?.code==='sync-not-ready')return pendingRoomPayment();
    return json({ok:false,message:'결제 링크 발급 상태를 확인해야 합니다. 담당자에게 문의해 주세요.'},503);
  }
}
