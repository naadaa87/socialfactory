/* 관리자가 직접 등록한 예약의 확정 알림톡. 담당자가 버튼을 눌렀을 때만, 고른 일정을 1통으로 묶어 보냅니다. */
import {sha256Hex,phoneDigits,safeEqual} from './auth.js';
import {ROOM_KEYS,kstNow} from './admin.js';
import {approvedWebsiteTemplate,renderAligoMessage,sendAligo} from './aligo.js';
import {BOOKING_TEMPLATES} from './booking-templates.js';

const phonePattern=/^01[016789]\d{7,8}$/;
const template=BOOKING_TEMPLATES.confirmed;
const COLS='code,status,space,date,start_min,end_min,customer_name,phone,people,channel,amount,amount_note,pay_status,paid_at';
const fail=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
export const ADMIN_NOTICE_CODE=/^AN[a-f0-9]{14}$/;

async function ensureSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS admin_booking_notices (
    code TEXT PRIMARY KEY, access_token TEXT NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
    room TEXT NOT NULL, reservation_codes TEXT NOT NULL, people INTEGER NOT NULL, last4 TEXT NOT NULL,
    state TEXT NOT NULL, message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')), updated_at TEXT NOT NULL DEFAULT (datetime('now','+9 hours')))`).run();
}
const time=minutes=>(minutes>1440?'익일 ':'')+(minutes===1440?'24:00':String(Math.floor(minutes%1440/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0'));
const startsAt=row=>Date.parse(row.date+'T00:00:00+09:00')+row.start_min*60000;
const byTime=(a,b)=>startsAt(a)-startsAt(b);

// 홈페이지 결제 예약은 기존 결제 알림을, 스페이스클라우드 예약은 그쪽 안내를 씁니다.
async function websiteCodes(env,codes) {
  const {results:tables}=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('booking_requests','booking_bundle_sessions')").all();
  const found=new Set(),list=JSON.stringify(codes);
  for(const {name} of tables) {
    const column=name==='booking_requests'?'code':'reservation_code';
    const {results}=await env.DB.prepare(`SELECT ${column} AS code FROM ${name} WHERE ${column} IN (SELECT value FROM json_each(?1))`).bind(list).all();
    results.forEach(row=>found.add(row.code));
  }
  return found;
}
const readRows=async(env,codes)=>(await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code IN (SELECT value FROM json_each(?1))`)
  .bind(JSON.stringify(codes)).all()).results;

async function readBase(env,code) {
  const row=await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code=?1`).bind(code).first();
  if(!row)throw fail('not-found','예약을 찾을 수 없습니다.',404);
  if(!ROOM_KEYS.includes(row.space) || row.channel==='spacecloud' || (await websiteCodes(env,[code])).size)
    throw fail('notice-target','관리자 화면에서 직접 등록한 1~5번룸 예약만 이 버튼으로 보낼 수 있습니다.');
  if(row.status!=='confirmed')throw fail('notice-cancelled','취소된 예약에는 확정 알림톡을 보낼 수 없습니다.');
  if(row.pay_status!=='paid')throw fail('notice-unpaid','알림톡 문구가 "결제가 완료되어 예약이 확정되었습니다"입니다. 입금을 확인하고 결제 완료로 바꾼 뒤 보내 주세요.');
  if(startsAt(row)<=Date.now())throw fail('notice-past','이미 시작한 예약에는 확정 알림톡을 보낼 수 없습니다.');
  return row;
}
// 같은 이름 · 같은 룸의 앞으로 남은 결제 완료 예약. 연락처가 서로 다르면 다른 고객으로 봅니다.
async function related(env,base) {
  const {results}=await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE customer_name=?1 AND space=?2 AND status='confirmed'
    AND pay_status='paid' AND COALESCE(channel,'')<>'spacecloud' AND date>=?3 ORDER BY date,start_min LIMIT 200`)
    .bind(base.customer_name,base.space,kstNow().slice(0,10)).all();
  const website=await websiteCodes(env,results.map(row=>row.code)),phone=phoneDigits(base.phone||'');
  return results.filter(row=>{
    const other=phoneDigits(row.phone||'');
    return !website.has(row.code) && startsAt(row)>Date.now() && (!phone || !other || phone===other);
  });
}
function readiness(env) {
  return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(env.BOOKING_NOTIFY_START||'') && kstNow()>=env.BOOKING_NOTIFY_START
    && env.BOOKING_NOTIFY_CUSTOMER==='1' && env.BOOKING_NOTIFY_LIVE==='1'
    && ['ALIGO_API_KEY','ALIGO_USER_ID','ALIGO_SENDER_KEY','ALIGO_SENDER'].every(key=>String(env[key]||'').trim())
    && /^\d{8,16}$/.test(String(env.ALIGO_SENDER||'').replace(/\D/g,''));
}

export async function adminNoticeOptions(env,code) {
  await ensureSchema(env);
  const base=await readBase(env,code),rows=await related(env,base);
  const {results:history}=await env.DB.prepare(`SELECT n.code,n.last4,n.state,n.updated_at,json_array_length(n.reservation_codes) AS count
    FROM admin_booking_notices n WHERE EXISTS(SELECT 1 FROM json_each(n.reservation_codes) WHERE value=?1) ORDER BY n.created_at DESC LIMIT 5`).bind(code).all();
  return {ready:readiness(env),customer_name:base.customer_name,room:base.space,
    phone:base.phone || rows.find(row=>row.phone)?.phone || '',people:base.people || rows.find(row=>row.people)?.people || null,
    sessions:rows.map(row=>({code:row.code,date:row.date,start_min:row.start_min,end_min:row.end_min,amount:row.amount,
      // 함께 결제한 정기 예약만 미리 골라 두고, 별도 결제한 예약은 담당자가 직접 고릅니다.
      selected:row.code===code || !!base.amount_note && row.amount_note===base.amount_note && row.paid_at===base.paid_at})),history};
}

const weekday=date=>'일월화수목금토'[new Date(date+'T00:00:00Z').getUTCDay()];
function noticeMessage(notice,rows,total) {
  const line=row=>row.date+'('+weekday(row.date)+') '+time(row.start_min)+'~'+time(row.end_min);
  return renderAligoMessage(template,{예약번호:notice.code,조회키:notice.access_token,공간:notice.room.slice(1)+'번룸',
    이용일시:rows.length===1?line(rows[0]):'총 '+rows.length+'회\n'+rows.map(line).join('\n'),
    인원:notice.people,결제금액:total.toLocaleString('ko-KR')});
}
// 발송과 같은 문구 생성기를 씁니다. 기록을 만들거나 발송사를 부르지 않습니다.
export async function previewAdminNotice(env,{code,codes,people}) {
  const base=await readBase(env,code);
  if(!Array.isArray(codes) || !codes.includes(code))throw fail('sessions','보낼 일정을 확인해 주세요. 지금 열어 둔 예약은 꼭 포함되어야 합니다.',400);
  const rows=(await related(env,base)).filter(row=>codes.includes(row.code)).sort(byTime);
  if(rows.length!==codes.length)throw fail('sessions-changed','예약 상태가 바뀐 일정이 있습니다. 예약 상세를 다시 열어 주세요.');
  const valid=Number.isSafeInteger(people) && people>=1 && people<=500;
  const message=noticeMessage({code:'(보낼 때 자동 생성)',access_token:'',room:base.space,people:valid?people:'(인원 입력 전) '},rows,rows.reduce((sum,row)=>sum+row.amount,0));
  return {text:message.text,buttons:message.buttons.button.map(button=>button.name),too_long:message.text.length>1000};
}
const fingerprintOf=(phone,people,rows)=>sha256Hex(JSON.stringify([phone,people,rows.map(row=>[row.code,row.space,row.date,row.start_min,row.end_min,row.amount])]));

export async function sendAdminNotice(env,{code,codes,phone:input,people,expected_total}) {
  const phone=phoneDigits(String(input||''));
  if(!phonePattern.test(phone))throw fail('phone','받는 분 휴대폰 번호를 확인해 주세요.',400);
  if(!Number.isSafeInteger(people) || people<1 || people>500)throw fail('people','이용 인원을 숫자로 적어 주세요.',400);
  if(!Array.isArray(codes) || !codes.length || codes.length>60 || codes.some(item=>typeof item!=='string') || new Set(codes).size!==codes.length || !codes.includes(code))
    throw fail('sessions','보낼 일정을 확인해 주세요. 지금 열어 둔 예약은 꼭 포함되어야 합니다.',400);
  if(!readiness(env))throw fail('notice-not-ready','고객 알림톡 실발송 설정을 확인해 주세요.',503);
  await ensureSchema(env);
  const pick=async()=>{const rows=(await related(env,await readBase(env,code))).filter(row=>codes.includes(row.code)).sort(byTime);
    if(rows.length!==codes.length)throw fail('sessions-changed','예약 상태가 바뀐 일정이 있습니다. 예약 상세를 다시 열어 주세요.');
    if(rows.some(row=>row.phone && phoneDigits(row.phone)!==phone))throw fail('phone-mismatch','예약에 적힌 연락처와 받는 번호가 다릅니다. 예약의 연락처를 먼저 수정해 주세요.');
    return rows;};
  const rows=await pick(),total=rows.reduce((sum,row)=>sum+row.amount,0);
  if(total!==expected_total)throw fail('amount-changed','예약 금액이 바뀌었습니다. 예약 상세를 다시 열어 주세요.');
  const fingerprint=await fingerprintOf(phone,people,rows);
  const random=crypto.randomUUID().replaceAll('-','')+crypto.randomUUID().replaceAll('-','');
  const draft={code:'AN'+random.slice(0,14),access_token:random.slice(16,56),room:rows[0].space,people};
  if(noticeMessage(draft,rows,total).text.length>1000)throw fail('too-long','일정이 많아 알림톡 한 통에 담을 수 없습니다. 나눠서 보내 주세요.',400);
  if(!await approvedWebsiteTemplate(env,template))throw fail('notice-template','승인된 예약 확정 알림톡 문구를 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.',503);
  // 보내지 않은 것이 확실한 건(failed · skipped)만 다시 보냅니다. 접수됐거나 결과가 불확실한 건은 반복하지 않습니다.
  const claim=await env.DB.prepare(`INSERT INTO admin_booking_notices(code,access_token,fingerprint,room,reservation_codes,people,last4,state)
    VALUES(?1,?2,?3,?4,?5,?6,?7,'sending') ON CONFLICT(fingerprint) DO UPDATE SET state='sending',updated_at=datetime('now','+9 hours')
    WHERE admin_booking_notices.state IN ('failed','skipped') AND admin_booking_notices.message_id IS NULL`)
    .bind(draft.code,draft.access_token,fingerprint,draft.room,JSON.stringify(rows.map(row=>row.code)),people,phone.slice(-4)).run();
  const notice=await env.DB.prepare('SELECT * FROM admin_booking_notices WHERE fingerprint=?1').bind(fingerprint).first();
  if(!Number(claim.meta?.changes))return {state:notice.state,already:true,count:rows.length};
  const update=(state,id=null)=>env.DB.prepare(`UPDATE admin_booking_notices SET state=?2,message_id=?3,updated_at=datetime('now','+9 hours')
    WHERE code=?1 AND state='sending'`).bind(notice.code,state,id).run();
  try {
    if(await fingerprintOf(phone,people,await pick())!==fingerprint)throw fail('sessions-changed','예약 내용이 바뀌어 보내지 않았습니다. 예약 상세를 다시 열어 주세요.');
  }catch(error){await update('skipped');throw error;}
  let sent;
  try {sent=await sendAligo({...env,ALIGO_TEST_MODE:'N'},{phone},noticeMessage(notice,rows,total),template);}
  catch(error) {
    const state=error.retryable===false?'unknown':'failed';
    await update(state);
    return {state,count:rows.length};
  }
  await update('accepted',sent.messageId);
  return {state:'accepted',count:rows.length};
}

// 알림톡의 "예약 상세 보기". 보낸 뒤 바뀐 일정 · 취소도 현재 상태로 보여 줍니다.
export async function adminNoticeStatus(env,code,token) {
  if(!token)return null;
  await ensureSchema(env);
  const notice=await env.DB.prepare('SELECT * FROM admin_booking_notices WHERE code=?1').bind(code).first();
  if(!notice || !safeEqual(token,notice.access_token))return null;
  const rows=(await readRows(env,JSON.parse(notice.reservation_codes))).filter(row=>row.status==='confirmed').sort(byTime);
  const total=rows.reduce((sum,row)=>sum+row.amount,0),paid=rows.length>0 && rows.every(row=>row.pay_status==='paid');
  const label='소셜팩토리 '+notice.room.slice(1)+'번룸 예약';
  return {ok:true,code,kind:'room_bundle',label,sellerName:null,amount:total,refund_amount:0,status:rows.length?'paid':'cancelled',
    paid_at:null,payment_deadline:null,payment_deadline_elapsed:false,booking:null,sync:null,
    confirmation_state:paid?'confirmed':'review',
    ...(rows.length?{bundle:{room:rows[0].space,people:notice.people,options:[],total,label,start_min:rows[0].start_min,end_min:rows[0].end_min,
      sessions:rows.map(row=>({room:row.space,date:row.date,start_min:row.start_min,end_min:row.end_min,amount:row.amount}))}}:{}),
    can_start_payment:false,can_prepare_payment:false,can_pay:false,can_cancel:false};
}
