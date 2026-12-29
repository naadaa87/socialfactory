/** /api/admin/reservation-notices — 관리자 등록 예약의 확정 알림톡 (로그인 필요)
 * GET  ?code=예약번호   함께 보낼 수 있는 일정 · 연락처 · 보낸 기록
 * POST { action:'preview', code, codes, people }   보낼 문구 미리보기 (발송 · 기록 없음)
 * POST { code, codes, phone, people, expected_total }   고른 일정을 알림톡 1통으로 발송
 */
import {json,clean,sameOrigin} from '../../_lib/auth.js';
import {adminGate} from '../../_lib/admin.js';
import {adminNoticeOptions,previewAdminNotice,sendAdminNotice} from '../../_lib/admin-booking-notify.js';

const failed=error=>{
  if(error.status)return json({ok:false,error:error.code,message:error.message},error.status);
  console.error('admin-reservation-notice',error?.code || 'db-error');
  return json({ok:false,error:'db-error',message:'알림톡 처리 결과를 확인하지 못했습니다. 다시 보내기 전에 예약 상세를 새로 열어 보낸 기록을 확인해 주세요.'},500);
};
export async function onRequestGet({request,env}) {
  const denied=await adminGate(request,env);if(denied)return denied;
  try {return json({ok:true,...await adminNoticeOptions(env,clean(new URL(request.url).searchParams.get('code'),20))});}
  catch(error){return failed(error);}
}
export async function onRequestPost({request,env}) {
  const denied=await adminGate(request,env);if(denied)return denied;
  if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
  let body;try{body=await request.json();}catch{return json({ok:false,error:'bad-json'},400);}
  if(body?.action==='preview') {
    try {return json({ok:true,...await previewAdminNotice(env,{...body,code:clean(body.code,20)})});}
    catch(error){return failed(error);}
  }
  try {
    const result=await sendAdminNotice(env,{...body,code:clean(body?.code,20)});
    const messages={accepted:result.already?'같은 내용의 알림톡을 이미 보냈습니다. 다시 보내지 않았습니다.':'예약 확정 알림톡 1통('+result.count+'회 일정)이 발송사에 접수되었습니다.',
      failed:'발송사가 알림톡을 거절했습니다. 알리고 전송내역과 잔액을 확인한 뒤 다시 보내 주세요.'};
    return json({ok:true,...result,message:messages[result.state]||'발송 결과를 확인하지 못했습니다. 중복 발송을 막기 위해 다시 보내지 않습니다. 알리고 전송내역을 확인해 주세요.'});
  } catch(error){return failed(error);}
}
