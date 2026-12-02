import { prepareBookings } from '../../_lib/booking.js';
import { adminGate } from '../../_lib/admin.js';
import { clean, json, sameOrigin } from '../../_lib/auth.js';
import { reconcileBookingBundle,renameBookingBundle,verifyBookingBundlePayer } from '../../_lib/booking-bundle-notify.js';
import { cancelBookingBundle, checkBookingBundle, issueBookingBundle, listBookingBundleInquiries, listBookingBundles, quoteBookingBundle } from '../../_lib/booking-bundle.js';

function failure(error) {
  console.error('booking-bundles', error.code || 'internal');
  return json({ ok:false, code:error.code, message:error.code ? error.message : '청구를 처리하지 못했습니다. 잠시 후 다시 확인해 주세요.' }, error.status || 500);
}

export async function onRequestGet({request,env}) {
  const deny = await adminGate(request,env);
  if (deny) return deny;
  try {
    await prepareBookings(env);
    const [results,inquiries]=await Promise.all([listBookingBundles(env),listBookingBundleInquiries(env)]);
    return json({ ok:true, results, inquiries });
  } catch (error) { return failure(error); }
}

export async function onRequestPost({request,env}) {
  if (!sameOrigin(request)) return json({ ok:false, message:'어드민에서 다시 진행해 주세요.' },403);
  const deny = await adminGate(request,env);
  if (deny) return deny;
  let body;
  try { body = await request.json(); }
  catch { return json({ ok:false, message:'입력값을 확인해 주세요.' },400); }
  try {
    await prepareBookings(env);
    if(['verify-payer','reconcile','notify-customer','rename'].includes(body?.action)) {
      const code=clean(body.code,64);
      if(!/^G[A-Za-z0-9_-]{16}$/.test(code))return json({ok:false,code:'INVALID_BUNDLE',message:'일괄 결제번호를 확인해 주세요.'},400);
      if(body.action==='rename') {
        const result=await renameBookingBundle(env,{code,name:body.name});
        return json({ok:true,...result,message:`${result.count}회 예약자명을 ${result.name}(으)로 변경했습니다.`});
      }
      let result={};
      if(body.action==='verify-payer')await verifyBookingBundlePayer(env,{code,mul_no:body.mul_no,phone:body.phone,payer_verified:body.payer_verified});
      else result=await reconcileBookingBundle(env,code,{recoverSkipped:body.action==='notify-customer'});
      return json({ok:true,item:(await listBookingBundles(env,{code}))[0],result});
    }
    if (body?.action === 'cancel') {
      await cancelBookingBundle(env,clean(body.code,64));
      return json({ ok:true });
    }
    if (!['preview','issue'].includes(body?.action)) return json({ ok:false, message:'요청을 확인해 주세요.' },400);
    const bundle = quoteBookingBundle(body);
    const sessions = await checkBookingBundle(env,bundle);
    const can_issue = sessions.every(row => row.availability === 'available');
    const preview = { ...bundle, sessions, can_issue };
    if (body.action === 'preview') return json({ ok:true, preview });
    if (!can_issue) return json({ ok:false, message:'결제 링크를 발급하기 전에 날짜별 예약 상태를 다시 확인해 주세요.', preview },409);
    return json({ ok:true, preview, ...await issueBookingBundle(env,bundle,body) });
  } catch (error) { return failure(error); }
}
