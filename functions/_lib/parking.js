import {json,clean,phoneDigits,formatPhone,safeEqual,getMember,sha256Hex} from './auth.js';
import {ensurePayapp} from './payapp.js';
import {kstNow} from './admin.js';
import {orderToken} from './shop.js';
import {getGuest,ownsGuestOrder} from './guest-orders.js';
export const PARKING_POLICY='sf-parking-20261116-24h-v4';
export const MAX_HOURLY_PARKING_HOURS=6;
export const TICKETS={
 ...Object.fromEntries(Array.from({length:MAX_HOURLY_PARKING_HOURS},(_,i)=>{
  const hours=i+1;
  return [hours+'h',{label:hours+'시간권',price:hours*4000,hours}];
 })),
 daily:{label:'당일권 (자정 종료)',price:30000,hours:null,description:'선택한 이용일 23:59까지 적용됩니다. 입차 후 24시간권이 아닙니다.'},
 '24h':{label:'24시간권 (입차 후 24시간)',price:40000,hours:24,description:'실제 입차 시각부터 24시간 적용됩니다. 자정을 넘어 다음 날까지 이어집니다.'}
};
export const PARKING_SCHEMA=[
 `CREATE TABLE IF NOT EXISTS parking_settings(id INTEGER PRIMARY KEY CHECK(id=1),value TEXT NOT NULL)`,
 `CREATE TABLE IF NOT EXISTS parking_orders(oid TEXT PRIMARY KEY,payment_oid TEXT NOT NULL REFERENCES orders(oid),vehicle_price INTEGER NOT NULL CHECK(vehicle_price>0),ticket TEXT NOT NULL,plate TEXT NOT NULL,visit_date TEXT NOT NULL,terms TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'waiting',version INTEGER NOT NULL DEFAULT 0,operation_key TEXT,arrival_at TEXT,entry_id TEXT,entry_at TEXT,applied_at TEXT,request_at TEXT,request_reason TEXT,reviewed_at TEXT,memo TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT(datetime('now','+9 hours')),updated_at TEXT)`,
 `CREATE INDEX IF NOT EXISTS idx_parking_payment ON parking_orders(payment_oid)`,
 `CREATE INDEX IF NOT EXISTS idx_parking_queue ON parking_orders(status,visit_date)`,
 `CREATE TABLE IF NOT EXISTS parking_events(id INTEGER PRIMARY KEY AUTOINCREMENT,event_key TEXT NOT NULL UNIQUE,oid TEXT NOT NULL REFERENCES parking_orders(oid),kind TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 0,refund_amount INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT 'queued',attempts INTEGER NOT NULL DEFAULT 0,message_id TEXT,last_error TEXT,created_at TEXT NOT NULL DEFAULT(datetime('now','+9 hours')),updated_at TEXT,sent_at TEXT)`,
 `CREATE INDEX IF NOT EXISTS idx_parking_events_due ON parking_events(status,id)`,
 `CREATE TABLE IF NOT EXISTS parking_history(id INTEGER PRIMARY KEY AUTOINCREMENT,oid TEXT NOT NULL,action TEXT NOT NULL,version INTEGER NOT NULL,note TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL DEFAULT(datetime('now','+9 hours')),UNIQUE(oid,version))`
];
// 기존 1차량 주문·알림 ID를 그대로 보존하며 결제와 차량 등록을 분리합니다.
export const PARKING_MULTI_MIGRATION=[
 `CREATE TABLE parking_multi_guard(version INTEGER CHECK(version=0))`,
 `INSERT INTO parking_multi_guard SELECT COUNT(*) FROM pragma_table_info('parking_orders') WHERE name='payment_oid'`,
 `CREATE TABLE parking_orders_multi AS SELECT p.*,p.oid AS payment_oid,o.amount AS vehicle_price FROM parking_orders p JOIN orders o ON o.oid=p.oid`,
 `CREATE TABLE parking_events_multi AS SELECT * FROM parking_events`,
 `DROP TABLE parking_events`, `DROP TABLE parking_orders`,
 PARKING_SCHEMA[1],
 `INSERT INTO parking_orders(oid,payment_oid,vehicle_price,ticket,plate,visit_date,terms,status,version,operation_key,arrival_at,entry_id,entry_at,applied_at,request_at,request_reason,reviewed_at,memo,created_at,updated_at) SELECT oid,payment_oid,vehicle_price,ticket,plate,visit_date,terms,status,version,operation_key,arrival_at,entry_id,entry_at,applied_at,request_at,request_reason,reviewed_at,memo,created_at,updated_at FROM parking_orders_multi`,
 PARKING_SCHEMA[4],
 `INSERT INTO parking_events SELECT * FROM parking_events_multi`,
 `DROP TABLE parking_events_multi`, `DROP TABLE parking_orders_multi`, `DROP TABLE parking_multi_guard`
];
export async function ensureParking(env){
 await ensurePayapp(env);
 const {results}=await env.DB.prepare('PRAGMA table_info(parking_orders)').all();
 if(results.length&&!results.some(c=>c.name==='payment_oid')){
  try{await env.DB.batch(PARKING_MULTI_MIGRATION.map(q=>env.DB.prepare(q)));}
  catch(e){const latest=await env.DB.prepare('PRAGMA table_info(parking_orders)').all();if(!latest.results.some(c=>c.name==='payment_oid'))throw e;}
 }
 await env.DB.batch(PARKING_SCHEMA.map(q=>env.DB.prepare(q)));
}
export const defaults={enabled:false,confirmed:false,daily_enabled:false,process_minutes:10,daily_details:"이용일 당일 23:59까지(한국시간). 입차 후 24시간권이 아닙니다. 재입차는 구매 전에 문의해 주세요. 결제 승인 후 입차를 확인해 자동 등록합니다. 미입차 차량은 1분마다 재확인하며, 구매 내역의 ‘입차했어요’ 버튼으로 즉시 재확인을 요청할 수 있습니다. 주말·공휴일·야간에도 처리합니다. 익일·초과 정산: 자정 이후 계속 주차하려면 다음 날 날짜의 시간권 또는 당일권을 별도로 구매해야 합니다. 할인 적용 완료를 확인하고 출차해 주세요.",holidays:[]};
export async function parkingSettings(env){const row=await env.DB.prepare('SELECT value FROM parking_settings WHERE id=1').first();let v={};try{v=JSON.parse(row?.value||'{}')}catch{}const s={...defaults,...v};return {...s,daily_details:registrationDetails(s.daily_details)};}
export const registrationDetails=text=>String(text||'').replace('결제 후 입차 알림과 운영자의 등록이 필요합니다.','결제 승인 후 입차를 확인해 자동 등록합니다. 미입차 차량은 1분마다 재확인하며, 구매 내역의 ‘입차했어요’ 버튼으로 즉시 재확인을 요청할 수 있습니다. 주말·공휴일·야간에도 처리합니다.').replace('결제 후 구매 내역에서 차량별 입차 등록을 요청해 주세요. 주말·공휴일·야간에도 자동 등록합니다.','결제 승인 후 입차를 확인해 자동 등록합니다. 미입차 차량은 1분마다 재확인하며, 구매 내역의 ‘입차했어요’ 버튼으로 즉시 재확인을 요청할 수 있습니다. 주말·공휴일·야간에도 처리합니다.').replace('야간·운영시간 외 등록·출차는 구매 전에 문의해 주세요.','할인 적용 완료를 확인하고 출차해 주세요.');
export const parkingPolicyTag=s=>sha256Hex(JSON.stringify([PARKING_POLICY,'24/7',s.process_minutes,s.daily_enabled,registrationDetails(s.daily_details),TICKETS]));
export const hhmm=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
export const operationText=s=>'자동 등록: 매일 24시간 (주말·공휴일·야간 포함). 결제 승인 후 바로 입차를 확인해 등록하며, 미입차 차량은 1분 간격으로 다시 확인합니다.';
export function validDate(s){try{return /^\d{4}-\d{2}-\d{2}$/.test(s||'') && new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;}catch{return false}}
// 과거 수동 운영 시간·휴무일 설정은 보존하지만 자동 등록을 제한하지 않습니다.
export function openDate(s){return validDate(s);}
export function arrivalOpen(s,now=kstNow()){return s.confirmed&&openDate(now.slice(0,10));}
export const parkingRegistrationDateOpen=(p,now=kstNow())=>p.visit_date===now.slice(0,10)||p.ticket==='24h'&&p.visit_date===new Date(Date.parse(now.slice(0,10)+'T00:00:00Z')-864e5).toISOString().slice(0,10);
export function plateOf(v){const s=String(v||'').normalize('NFKC').replace(/[\s-]/g,'');return /^(?:[가-힣]{2})?\d{2,3}[가-힣]\d{4}$/.test(s)?s:null;}
export function validateParking(b,s){
 const ticket=typeof b.ticket==='string'&&Object.hasOwn(TICKETS,b.ticket)?TICKETS[b.ticket]:null,plate=plateOf(b.plate),date=clean(b.date,10),name=clean(b.name,30),phone=phoneDigits(b.phone);
 if(!ticket)return {error:'주차권을 선택해 주세요.'};
 if(b.ticket==='daily'&&!s.daily_enabled)return {error:'당일권 판매 조건을 확인 중입니다. 카카오톡으로 문의해 주세요.'};
 if(!plate||plateOf(b.plateConfirm)!==plate)return {error:'차량번호 전체를 두 번 동일하게 입력해 주세요. 예: 123가4567'};
 const today=kstNow().slice(0,10),limit=new Date(Date.now()+9*3600e3+90*864e5).toISOString().slice(0,10);
 if(!openDate(date)||date<today||date>limit)return {error:'오늘부터 90일 안의 유효한 이용일을 선택해 주세요. 주말·공휴일도 이용할 수 있습니다.'};
 if(date===today&&!arrivalOpen(s))return {error:'주차 등록 운영 조건을 확인 중입니다. 잠시 후 다시 확인해 주세요.'};
 if(!name||!/^01[016789]\d{7,8}$/.test(phone))return {error:'이름과 휴대폰 번호를 확인해 주세요.'};
 if(b.agreeTerms!==true||b.agreePrivacy!==true||b.agreeRefund!==true||b.confirmed!==true||b.policy!==PARKING_POLICY)return {error:'구매 내용과 주차 등록·취소 안내를 확인해 주세요.'};
 return {ticket:b.ticket,plate,date,name,phone:formatPhone(phone),...ticket};
}
export function validateParkingVehicles(b,s){
 const vehicles=b.vehicles===undefined?[{ticket:b.ticket,plate:b.plate,plateConfirm:b.plateConfirm}]:b.vehicles;
 if(!Array.isArray(vehicles)||vehicles.length<1||vehicles.length>10)return {error:'차량은 1대부터 최대 10대까지 구매할 수 있습니다.'};
 const items=[],seen=new Set();
 for(const [i,v]of vehicles.entries()){
  if(!v||typeof v!=='object'||Array.isArray(v))return {error:'차량 정보를 확인해 주세요.'};
  const item=validateParking({...b,ticket:v.ticket,plate:v.plate,plateConfirm:v.plateConfirm},s);
  if(item.error)return {error:'차량 '+(i+1)+': '+item.error};
  if(seen.has(item.plate))return {error:'같은 차량번호를 두 번 입력했습니다. 차량마다 한 번씩 입력해 주세요.'};
  seen.add(item.plate);items.push(item);
 }
 return {items};
}
export const PARKING_JOIN=`SELECT p.*,o.id AS order_id,o.status AS payment_status,o.product_id,o.product_name,o.amount AS payment_amount,p.vehicle_price AS amount,o.buyer_name,o.buyer_phone,o.member_id,o.paid_at,o.test_mode,pg.refunded_amount,pg.payurl,
 (o.tid=pg.mul_no) AS payment_verified,
 COALESCE((SELECT MAX(h.version) FROM parking_history h WHERE h.oid=p.oid AND h.action IN ('correct-plate','manual-complete')),0) AS plate_revision,
 (SELECT h.created_at FROM parking_history h WHERE h.oid=p.oid AND h.action='correct-plate' ORDER BY h.version DESC LIMIT 1) AS plate_corrected_at,
 (SELECT h.action FROM parking_history h WHERE h.oid=p.oid AND h.action IN ('request','correction-request') ORDER BY h.version DESC LIMIT 1) AS last_request_action,
 (SELECT MAX(h.version) FROM parking_history h WHERE h.oid=p.oid AND h.action='auto-claim') AS auto_claim_version,
 (SELECT MAX(h.version) FROM parking_history h WHERE h.oid=p.oid AND h.action='issue' AND h.note LIKE '서버 자동 등록 확인 필요 · %') AS auto_issue_version,
 (SELECT h.note FROM parking_history h WHERE h.oid=p.oid AND h.action='manual-complete' ORDER BY h.version DESC LIMIT 1) AS manual_completion_note
 FROM parking_orders p JOIN orders o ON o.oid=p.payment_oid JOIN payapp_payments pg ON pg.oid=p.payment_oid`;
export async function parkingOrder(env,oid){return env.DB.prepare(PARKING_JOIN+' WHERE p.oid=?').bind(oid).first();}
export async function parkingItems(env,oid){const {results}=await env.DB.prepare(PARKING_JOIN+' WHERE p.payment_oid=? ORDER BY p.created_at,p.rowid').bind(oid).all();return results;}
export const PARKING_STATUS={waiting:'아마노 입차 확인 대기',requested:'입차 요청 접수',processing:'등록 처리 중',applied:'할인 적용 완료',issue:'등록 확인 필요'};
export const PARKING_REVIEW_DELAY_MINUTES=10;
const verifiedPayment=p=>p.payment_status==='paid'&&p.paid_at&&p.payment_verified&&!p.test_mode&&!p.refunded_amount;
const canResolveRegistrationRequest=p=>!p.request_at||p.reviewed_at||p.last_request_action==='correction-request';
export function parkingCanCorrectPlate(p,now=kstNow()){
 return verifiedPayment(p)
  &&['waiting','requested','issue'].includes(p.status)&&!p.entry_id&&!p.entry_at&&!p.applied_at
  &&canResolveRegistrationRequest(p)
  &&(p.visit_date>=now.slice(0,10)||parkingRegistrationDateOpen(p,now));
}
export function parkingCanManualComplete(p,now=kstNow()){
 const automationInProgress=p.auto_claim_version>0&&!(p.auto_issue_version>p.auto_claim_version&&p.status==='issue');
 return verifiedPayment(p)&&!p.applied_at&&canResolveRegistrationRequest(p)&&p.visit_date<=now.slice(0,10)
  &&['waiting','requested','processing','issue'].includes(p.status)&&!automationInProgress;
}
export function parkingAdminRegistration(p,now=kstNow()){
 if(p.status==='applied')return p.manual_completion_note?'할인 적용 완료 · 수동':PARKING_STATUS.applied;
 if(p.refunded_amount||p.payment_status==='refunded')return '등록 중지 · 취소·환불';
 if(p.payment_status!=='paid')return '등록 대상 아님';
 if(p.request_at&&!p.reviewed_at)return '취소·정정 문의 확인 필요';
 const lastCheckRequestedAt=p.plate_corrected_at>p.arrival_at?p.plate_corrected_at:p.arrival_at;
 if(p.status==='requested'&&lastCheckRequestedAt&&lastCheckRequestedAt<=new Date(Date.parse(now.replace(' ','T')+'Z')-PARKING_REVIEW_DELAY_MINUTES*60000).toISOString().slice(0,19).replace('T',' '))return '확인 필요 · 입차 기록 미확인';
 return PARKING_STATUS[p.status];
}
export function publicParking(p,s=defaults){let terms={};try{terms=JSON.parse(p.terms)}catch{}return {oid:p.oid,paymentOid:p.payment_oid,ticket:p.ticket,ticketLabel:TICKETS[p.ticket]?.label,ticketDescription:TICKETS[p.ticket]?.description||'',validUntil:p.ticket==='daily'?p.visit_date+' 23:59':p.ticket==='24h'&&p.entry_at?new Date(Date.parse(p.entry_at.replace(' ','T')+'+09:00')+24*3600e3+9*3600e3).toISOString().slice(0,16).replace('T',' '):null,plate:p.plate,date:p.visit_date,status:p.status,statusLabel:PARKING_STATUS[p.status],paymentStatus:p.payment_status,amount:p.amount,refundedAmount:p.payment_amount===p.amount?p.refunded_amount:p.refunded_amount>=p.payment_amount?p.amount:0,paymentRefundedAmount:p.refunded_amount,refundHold:p.refunded_amount>0&&p.refunded_amount<p.payment_amount,arrivalAt:p.arrival_at,appliedAt:p.applied_at,requestedAt:p.request_at,reviewedAt:p.reviewed_at,canRequestCorrection:!!parkingCanCorrectPlate(p),version:p.version,operation:operationText(s),dailyDetails:registrationDetails(terms.dailyDetails),createdAt:p.created_at};}
export async function parkingAccess(request,env,oid,token){const p=await parkingOrder(env,oid);if(!p)return false;const o=await env.DB.prepare('SELECT * FROM orders WHERE oid=?').bind(p.payment_oid).first();if(!o)return false;const m=await getMember(request,env);return safeEqual(String(token||''),await orderToken(env,p.payment_oid))||safeEqual(String(token||''),await orderToken(env,oid))||!!(m&&m.id===o.member_id)||ownsGuestOrder(await getGuest(request,env),o);}
export function eventStmt(env,p,kind,{version=p.version,refund=p.refunded_amount||0,operation=null}={}){const key=p.oid+':'+kind+':'+(kind==='refund'?refund:kind==='paid'||kind==='arrival'?0:version);return env.DB.prepare(`INSERT OR IGNORE INTO parking_events(event_key,oid,kind,version,refund_amount) SELECT ?,?,?,?,? FROM parking_orders p JOIN orders o ON o.oid=p.payment_oid JOIN payapp_payments pg ON pg.oid=p.payment_oid WHERE p.oid=? AND p.version=? AND (? IS NULL OR p.operation_key=?) AND o.test_mode=0 AND (CASE WHEN ?='refund' THEN pg.refunded_amount>=? AND ?>0 AND (p.vehicle_price=o.amount OR pg.refunded_amount>=o.amount) ELSE o.status='paid' AND o.paid_at IS NOT NULL AND o.tid=pg.mul_no AND pg.refunded_amount=0 END)`).bind(key,p.oid,kind,version,refund,p.oid,version,operation,operation,kind,refund,refund);}
// 콜백 재시도·누락 복구도 동일 이벤트 키를 쓰므로 한 번만 발송 대기열에 들어갑니다.
export async function syncParkingOrder(env,oid){await ensureParking(env);const items=await parkingItems(env,oid),batch=[];for(const p of items){if(p.payment_status==='paid'&&p.paid_at&&!p.refunded_amount)batch.push(eventStmt(env,p,'paid'));if(p.refunded_amount>0)batch.push(eventStmt(env,p,'refund'));}if(batch.length)await env.DB.batch(batch);}
export async function parkingAction(env,p,b,admin=false){
 const s=await parkingSettings(env),now=kstNow(),action=b.action,version=p.version+1,operation=crypto.randomUUID(),sql=(q,...a)=>env.DB.prepare(q.startsWith('UPDATE parking_orders SET ')?q.replace(' SET '," SET operation_key='"+operation+"',"):q).bind(...a);let update,event,note='';
 if(!Number.isInteger(b.expectedVersion)||b.expectedVersion!==p.version)return {error:'상태가 변경되었습니다. 새로고침 후 확인해 주세요.',status:409};
 const paid="EXISTS(SELECT 1 FROM orders o JOIN payapp_payments pg ON pg.oid=o.oid WHERE o.oid=parking_orders.payment_oid AND o.status='paid' AND o.paid_at IS NOT NULL AND pg.refunded_amount=0)";
 const verifiedPaid=`EXISTS(SELECT 1 FROM orders o JOIN payapp_payments pg ON pg.oid=o.oid WHERE o.oid=parking_orders.payment_oid
   AND o.status='paid' AND o.test_mode=0 AND o.paid_at IS NOT NULL AND o.tid=pg.mul_no AND pg.refunded_amount=0)`;
 const plateAvailable=`NOT EXISTS(SELECT 1 FROM parking_orders other JOIN orders o ON o.oid=other.payment_oid JOIN payapp_payments pg ON pg.oid=o.oid
   WHERE other.oid<>parking_orders.oid AND other.plate=? AND other.visit_date=parking_orders.visit_date
     AND (other.payment_oid=parking_orders.payment_oid OR other.entry_id IS NOT NULL OR other.applied_at IS NOT NULL
       OR (o.status='paid' AND o.test_mode=0 AND o.paid_at IS NOT NULL AND o.tid=pg.mul_no AND pg.refunded_amount=0)))`;
 if(action==='arrival'&&!admin){
  if(p.arrival_at)return {ok:true,duplicate:true};
  if(!arrivalOpen(s)||!parkingRegistrationDateOpen(p,now))return {error:'이용일 당일의 등록 접수 시간에 요청해 주세요. '+operationText(s),status:409};
  update=sql(`UPDATE parking_orders SET status='requested',arrival_at=?,version=?,updated_at=? WHERE oid=? AND version=? AND status='waiting' AND (request_at IS NULL OR reviewed_at IS NOT NULL) AND ${paid}`,now,version,now,p.oid,p.version);event='arrival';
 }else if(['request','correction-request'].includes(action)&&!admin){
  note=clean(b.reason,300);if(!note)return {error:'취소·정정 문의 내용을 입력해 주세요.',status:400};
  if(p.request_at&&!p.reviewed_at)return {ok:true,duplicate:true};
  if(action==='correction-request'&&!parkingCanCorrectPlate(p,now))return {error:'처리 중이거나 적용된 할인은 고객센터에서 확인해 주세요.',status:409};
  update=sql(`UPDATE parking_orders SET request_at=?,request_reason=?,reviewed_at=NULL,version=?,updated_at=? WHERE oid=? AND version=? AND ${paid}`,now,note,version,now,p.oid,p.version);
 }else if(admin&&action==='correct-plate'){
  const plate=plateOf(b.newPlate),reason=clean(b.correctionReason,300);
  if(!plate||plateOf(b.newPlateConfirm)!==plate||plate===p.plate||!reason||b.confirmCorrection!==true)
   return {error:'실제 차량번호를 두 번 입력하고 정정 사유와 아마노 확인 항목을 확인해 주세요.',status:400};
  if(!parkingCanCorrectPlate(p,now))return {error:'등록·이용일·결제 상태와 미처리 취소 문의를 먼저 확인해 주세요.',status:409};
  note=`${p.plate} → ${plate} · ${reason}`;
  update=sql(`UPDATE parking_orders SET plate=?,status=CASE WHEN arrival_at IS NULL THEN 'waiting' ELSE 'requested' END,
   reviewed_at=CASE WHEN request_at IS NOT NULL THEN ? ELSE reviewed_at END,version=?,updated_at=?
   WHERE oid=? AND version=? AND status IN ('waiting','requested','issue') AND entry_id IS NULL AND entry_at IS NULL AND applied_at IS NULL
     AND ${verifiedPaid} AND ${plateAvailable}`,
   plate,now,version,now,p.oid,p.version,plate);
 }else if(admin&&action==='manual-complete'){
  if(!parkingCanManualComplete(p,now))return {error:'결제나 문의 상태를 확인하고, 자동 등록이 진행 중이면 결과를 기다려 주세요.',status:409};
  if(b.confirmApplied!==true)return {error:'아마노에서 할인 적용을 확인해 주세요.',status:400};
  const enteredPlate=clean(b.plateConfirm,20),entry=clean(b.entryId,80),enteredAt=clean(b.entryAt,25),memo=clean(b.memo,500);
  const plate=enteredPlate?plateOf(enteredPlate):p.plate;
  const stamp=/^(\d{4}-\d{2}-\d{2})[T ]([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/.exec(enteredAt);
  const at=stamp&&`${stamp[1]} ${stamp[2]}:${stamp[3]}:00`;
  if(!plate||(enteredAt&&(!stamp||stamp[1]!==p.visit_date||!validDate(stamp[1])||at>now)))
   return {error:'추가로 입력한 차량번호나 입차시각을 확인해 주세요.',status:400};
  if((p.entry_id&&entry&&p.entry_id!==entry)||(p.entry_at&&at&&p.entry_at.slice(0,16)!==at.slice(0,16))||(plate!==p.plate&&(p.entry_id||p.entry_at)))
   return {error:'이미 연결된 아마노 입차 기록과 일치해야 합니다.',status:409};
  const correction=plate!==p.plate;
  const completedEntryId=p.entry_id||entry||null,completedEntryAt=p.entry_at||at;
  const requestedNotice=b.notifyCustomer===true&&parkingRegistrationDateOpen(p,now);
  if(requestedNotice&&p.ticket==='24h'&&!completedEntryAt)
   return {error:'24시간권 완료 알림톡에 종료 시각을 표시하려면 입차시각을 적어 주세요.',status:400};
  note=[correction?`${p.plate} → ${plate}`:plate,completedEntryId&&`입차번호 ${completedEntryId}`,completedEntryAt,memo].filter(Boolean).join(' · ');
  update=sql(`UPDATE parking_orders SET plate=?,status='applied',entry_id=?,entry_at=?,arrival_at=COALESCE(arrival_at,?),applied_at=?,
   reviewed_at=CASE WHEN request_at IS NOT NULL AND reviewed_at IS NULL THEN ? ELSE reviewed_at END,
   memo=COALESCE(NULLIF(?,''),memo),version=?,updated_at=?
   WHERE oid=? AND version=? AND applied_at IS NULL AND ${verifiedPaid}${correction?' AND '+plateAvailable:''}`,
   plate,completedEntryId,completedEntryAt,completedEntryAt,now,now,memo,version,now,p.oid,p.version,...(correction?[plate]:[]));
  const expired24h=p.ticket==='24h'&&completedEntryAt&&Date.parse(completedEntryAt.replace(' ','T')+'+09:00')+864e5<=Date.now();
  if(requestedNotice&&!expired24h)event='applied';
 }else if(admin&&action==='memo'){
  note=clean(b.memo,500);
  update=sql('UPDATE parking_orders SET memo=?,version=?,updated_at=? WHERE oid=? AND version=?',note,version,now,p.oid,p.version);
 }else if(admin&&action==='claim'){
  const at=String(b.entryAt||'').replace('T',' ').slice(0,16)+':00',entry=clean(b.entryId,80);
  if(!['requested','issue'].includes(p.status)||!parkingRegistrationDateOpen(p,now)||!s.confirmed)return {error:'이용일 당일 접수된 입차 요청만 처리해 주세요.',status:409};
  if(plateOf(b.plateConfirm)!==p.plate||b.confirmEntry!==true||!entry||!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(at)||!validDate(at.slice(0,10))||at.slice(0,10)!==p.visit_date||at>now)return {error:'아마노 입차번호·입차시각·차량번호를 확인해 주세요.',status:400};
  update=sql(`UPDATE parking_orders SET status='processing',arrival_at=COALESCE(arrival_at,?),entry_id=?,entry_at=?,version=?,memo=?,updated_at=? WHERE oid=? AND version=? AND (request_at IS NULL OR reviewed_at IS NOT NULL) AND ${paid}`,now,entry,at,version,clean(b.memo,500),now,p.oid,p.version);
 }else if(admin&&action==='complete'){
  if(p.status!=='processing'||b.confirmApplied!==true||!p.entry_id||!p.entry_at)return {error:'아마노에서 실제 할인 적용을 완료했는지 확인해 주세요.',status:409};
  update=sql(`UPDATE parking_orders SET status='applied',applied_at=?,version=?,memo=?,updated_at=? WHERE oid=? AND version=? AND status='processing' AND (request_at IS NULL OR reviewed_at IS NOT NULL) AND ${paid}`,now,version,clean(b.memo,500),now,p.oid,p.version);event='applied';
 }else if(admin&&action==='issue'){
  note=clean(b.memo,500);if(!note||p.status==='applied')return {error:'확인이 필요한 사유를 입력해 주세요. 이미 적용된 주문은 되돌리지 않습니다.',status:400};
  update=sql(`UPDATE parking_orders SET status='issue',memo=?,version=?,updated_at=? WHERE oid=? AND version=? AND ${paid}`,note,version,now,p.oid,p.version);
 }else if(admin&&action==='review'){
  note=clean(b.memo,500);if(!p.request_at||p.reviewed_at||!note)return {error:'문의 처리 메모를 입력해 주세요.',status:400};
  update=sql('UPDATE parking_orders SET reviewed_at=?,memo=?,version=?,updated_at=? WHERE oid=? AND version=?',now,note,version,now,p.oid,p.version);
 }else return {error:'지원하지 않는 요청입니다.',status:400};
 const batch=[update,sql('INSERT OR IGNORE INTO parking_history(oid,action,version,note,created_at) SELECT oid,?,?,?,? FROM parking_orders WHERE oid=? AND version=? AND operation_key=?',action,version,note,now,p.oid,version,operation)];
 if(event)batch.push(eventStmt(env,p,event,{version,operation}));
 const result=await env.DB.batch(batch);if(!result[0].meta.changes)return {error:action==='correct-plate'?'같은 이용일에 이미 결제된 차량이 있거나 주문 상태가 변경되었습니다. 새로고침 후 확인해 주세요.':'결제·처리 상태가 변경되었습니다. 새로고침 후 확인해 주세요.',status:409};return {ok:true};
}
