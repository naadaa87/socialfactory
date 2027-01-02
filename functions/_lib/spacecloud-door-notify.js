/* 스페이스클라우드 예약자에게 보내는 출입 안내 알림톡.
 * - 결제가 끝난 예약(RSCMP)만, 이용 전날 10:00부터 예약마다 한 번 보냅니다. 그 뒤에 들어온 예약은 바로 보냅니다.
 * - 연락처는 클라우드 실행기가 보낼 때만 전달하고 여기서는 저장하지 않습니다. 기록에는 끝 4자리만 남기고 이용 종료 7일 뒤 지웁니다.
 * - 승인 코드(BOOKING_ALIMTALK_SPACECLOUD_DOOR)가 없으면 연락처를 요청하지도, 보내지도 않습니다.
 */
import {approvedWebsiteTemplate,renderAligoMessage,sendAligo} from './aligo.js';
import {SPACECLOUD_DOOR_TEMPLATE as template} from './booking-templates.js';
import {doorKey,getDoorSetting,validDoorCode} from './door.js';

const DAY=86400000,KST=9*3600000,MAX_ATTEMPTS=3;
export const MAX_DOOR_CONTACTS=6;
const phonePattern=/^01[016789]\d{7,8}$/;
const month=ms=>new Date(ms+KST).toISOString().slice(0,7);
const midnight=date=>Date.parse(date+'T00:00:00+09:00');
const time=minutes=>(minutes>1440?'익일 ':'')+(minutes===1440?'24:00':String(Math.floor(minutes%1440/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0'));

async function ensureSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS spacecloud_door_notices (
    reservation_id TEXT PRIMARY KEY, last4 TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 1,
    message_id TEXT, ends_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`).run();
}
const configured=env=>env.BOOKING_NOTIFY_LIVE==='1' && env.BOOKING_NOTIFY_CUSTOMER==='1'
  && !!String(env[template.env]||'').trim() && !!String(env.SESSION_SECRET||'');
async function ready(env) {
  if(!configured(env))return false;
  const door=await getDoorSetting(env);
  return !!door && validDoorCode(door.code) && await approvedWebsiteTemplate(env,template);
}

// 지금 안내할 시간이 된 예약. 가장 최근에 확인한 호스트 달력만 봅니다.
async function dueBookings(env,now) {
  await ensureSchema(env);
  const months=[...new Set([month(now-DAY),month(now),month(now+DAY)])];
  const {results}=await env.DB.prepare('SELECT space,events_json FROM spacecloud_host_calendars WHERE month IN (SELECT value FROM json_each(?1))')
    .bind(JSON.stringify(months)).all();
  const bookings=new Map();
  for(const row of results)for(const event of JSON.parse(row.events_json)) {
    if(!event.reservation_id)continue;
    const start=midnight(event.date)+event.start_min*60000,end=midnight(event.date)+event.end_min*60000;
    if(end<=now || now<midnight(event.date)-DAY+10*3600000)continue;
    const old=bookings.get(event.reservation_id);
    if(!old || start<old.start)bookings.set(event.reservation_id,{...event,space:row.space,start,end});
  }
  const {results:notices}=await env.DB.prepare('SELECT reservation_id,state,attempts FROM spacecloud_door_notices').all();
  for(const notice of notices)if(notice.state!=='failed' || notice.attempts>=MAX_ATTEMPTS)bookings.delete(notice.reservation_id);
  return bookings;
}

/** 실행기에 연락처를 요청할 예약번호. 보낼 준비가 안 됐으면 빈 목록이라 연락처가 오가지 않습니다. */
export async function doorContactIds(env,now=Date.now()) {
  if(!configured(env))return [];
  const ids=[...(await dueBookings(env,now)).keys()];
  return ids.length && await ready(env) ? ids : [];
}

export async function sendSpacecloudDoorNotices(env,contacts,now=Date.now()) {
  const out={accepted:0,failed:0,unknown:0};
  if(!Array.isArray(contacts) || !contacts.length || contacts.length>MAX_DOOR_CONTACTS || !configured(env))return out;
  const bookings=await dueBookings(env,now);
  await env.DB.prepare('DELETE FROM spacecloud_door_notices WHERE ends_at<?1').bind(now-7*DAY).run();
  const targets=contacts.filter(c=>phonePattern.test(c?.phone||'') && bookings.get(c.reservation_id)?.space===c.space);
  if(!targets.length || !await ready(env))return out;
  for(const {reservation_id:id,phone} of targets) {
    const booking=bookings.get(id);
    // 접수됐거나 결과가 불확실한 건은 다시 보내지 않고, 업체가 거절한 건만 다시 시도합니다.
    const claim=await env.DB.prepare(`INSERT INTO spacecloud_door_notices(reservation_id,last4,state,ends_at,updated_at) VALUES(?1,?2,'sending',?3,?4)
      ON CONFLICT(reservation_id) DO UPDATE SET last4=excluded.last4,state='sending',attempts=attempts+1,ends_at=excluded.ends_at,updated_at=excluded.updated_at
      WHERE spacecloud_door_notices.state='failed' AND spacecloud_door_notices.attempts<${MAX_ATTEMPTS}`).bind(id,phone.slice(-4),booking.end,now).run();
    if(!Number(claim.meta?.changes))continue;
    let state='accepted',messageId=null;
    try {
      const message=renderAligoMessage(template,{출입키:await doorKey(env,'s',id),예약번호:id,공간:booking.space.slice(1)+'번룸',
        이용일시:booking.date+' '+time(booking.start_min)+'~'+time(booking.end_min)});
      messageId=(await sendAligo({...env,ALIGO_TEST_MODE:'N'},{phone},message,template)).messageId;
    }catch(error) {state=error.retryable===false?'unknown':'failed';}
    await env.DB.prepare("UPDATE spacecloud_door_notices SET state=?2,message_id=?3,updated_at=?4 WHERE reservation_id=?1 AND state='sending'")
      .bind(id,state,messageId,now).run();
    out[state]++;
  }
  return out;
}

/** 관리자 화면용 요약. 이용 종료 7일이 지난 기록은 지우므로 최근 건수만 나옵니다. */
export async function spacecloudDoorSummary(env,now=Date.now()) {
  const out={accepted:0,failed:0,unknown:0,waiting:0};
  try {
    await ensureSchema(env);
    const {results}=await env.DB.prepare('SELECT state,COUNT(*) AS n FROM spacecloud_door_notices GROUP BY state').all();
    for(const {state,n} of results)out[state in out?state:'unknown']+=Number(n);
    if(configured(env))out.waiting=(await dueBookings(env,now)).size;
  }catch(error){if(!/no such table/i.test(error?.message||''))throw error;}
  return out;
}
