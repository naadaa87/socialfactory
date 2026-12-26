import {renderAligoMessage,sendAligo} from './aligo.js';
import {phoneDigits} from './auth.js';
import {guestSmsConfig,sendAligoSms} from './guest-sms.js';
import {prepareBookings,kstTimestamp} from './booking.js';
import {validPayappUrl} from './booking-payapp.js';
import {bookingPaymentDeadline,bookingPaymentOpen} from './booking-checkout.js';
import {assertCloudAdmission,HOST_LOGIN_REQUIRED} from './booking-cloud-admission.js';
import {BOOKING_TEMPLATES,BOOKING_DOOR_TEMPLATES,bookingDeliveryTemplate} from './booking-templates.js';
import {doorKey} from './door.js';
import {selectedBookingOptions} from './booking-options.js';
import {formatBookingStaffSms} from './booking-staff-sms.js';

const channelLabels = {confirmed:'결제 완료',cancelled:'취소',partial:'부분환불',review:'확인필요'};
const phonePattern = /^01[016789]\d{7,8}$/;
const kst = "datetime('now','+9 hours')";
const paidNotices = `
  SELECT b.code,b.updated_at AS event_at,p.token AS checkout_token,p.pay_url,b.refund_amount,
    CASE
      WHEN b.status='cancelled' AND p.status='refunded' AND b.refund_amount=p.refund_amount AND b.refund_amount>0 THEN 'cancelled'
      WHEN b.status='confirmed' AND p.status='partial_refund' AND b.refund_amount=p.refund_amount AND b.refund_amount>0 THEN 'partial'
      WHEN b.status='confirmed' AND b.payment_status='paid' AND b.paid_at IS NOT NULL
        AND p.status='paid' AND b.amount=p.amount AND b.refund_amount=0 AND p.refund_amount=0 THEN 'confirmed'
      WHEN b.status='payment_review' AND (p.status IN ('review','paid') OR p.provider_state='4') THEN 'review'
    END AS notice
  FROM booking_requests b JOIN booking_payapp_requests p ON p.code=b.code AND p.kind='room'
  WHERE b.payment_id=p.mul_no AND p.paid_at IS NOT NULL
`;
const systemCode = 'spacecloud-system';
const paymentSmsKind = 'payment_ready'; // UN_4770 requires additional Kakao review.
const bookingHelpChat = 'https://pf.kakao.com/_uTiFX/chat';
const customerLifecycleKinds = ['received',paymentSmsKind,'unpaid_expired'];
const staffUrgentKinds = ['review','paid_delay','sync_issue','sync_outage','sync_restored'];
const listSql = values => values.map(value=>"'"+value+"'").join(',');
const customerLifecycleSql = listSql(customerLifecycleKinds);
const staffUrgentSql = listSql(staffUrgentKinds);
const paidDelayMs = 120000;
const syncDelayMs = 300000;

// Staff adding a laptop later replaces the invoice and contacts the customer directly.
// A laptop chosen on the booking form is part of the first invoice and is announced normally.
const originalInvoice = `(laptop_fee=0 OR NOT EXISTS(
        SELECT 1 FROM booking_payapp_requests replaced WHERE replaced.replaced_for=candidates.code))`;

// Re-evaluate the current state both when enqueueing and just before sending.
// D1 allows at most five compound SELECT terms. Materialize the five lifecycle
// branches so the optimizer cannot flatten them into the three outer branches.
const bookingEvents = `
  WITH candidates AS (
    SELECT b.*,p.token,p.pay_url,p.mul_no,p.status AS provider_status,p.paid_at AS provider_paid_at,
      s.code AS sync_code,s.state AS sync_state,s.cancel_requested,s.updated_at AS sync_updated_at,
      checks.after_ms AS verification_started_at
    FROM booking_requests b
    LEFT JOIN booking_payapp_requests p ON p.code=b.code AND p.kind='room'
    LEFT JOIN spacecloud_blocks s ON s.code=b.code
    LEFT JOIN spacecloud_payment_checks checks ON checks.code=b.code
  ), lifecycle_events AS MATERIALIZED (
    SELECT code,'received',0,created_at,NULL,NULL FROM candidates
      WHERE payment_link_mode='automatic' AND reissued_from IS NULL AND ${originalInvoice} AND status IN ('requested','awaiting_payment') AND payment_status IN ('unpaid','sync_pending','creating','pending')
        AND (sync_state IS NULL OR sync_state IN ('pending','blocking','blocked'))
    UNION ALL
    SELECT code,'payment_ready',0,updated_at,token,pay_url FROM candidates
      WHERE payment_link_mode='automatic' AND reissued_from IS NULL AND ${originalInvoice} AND status='awaiting_payment' AND payment_status='pending' AND provider_status IN ('requested','pending')
        AND paid_at IS NULL AND provider_paid_at IS NULL AND token IS NOT NULL AND payment_id=mul_no
        AND (sync_code IS NULL OR (sync_state='blocked' AND cancel_requested=0))
        AND (payment_expires_at IS NULL OR payment_expires_at>${kst})
        AND datetime(date,'+'||start_min||' minutes')>${kst}
    UNION ALL
    SELECT code,'unpaid_expired',0,updated_at,NULL,NULL FROM candidates
      WHERE payment_link_mode='automatic' AND reissued_from IS NULL AND status='expired' AND paid_at IS NULL AND provider_paid_at IS NULL
        AND (provider_status IS NULL OR provider_status='cancelled')
        AND (sync_code IS NULL OR sync_state='released')
        AND NOT EXISTS(SELECT 1 FROM booking_requests replacement WHERE replacement.reissued_from=candidates.code)
    UNION ALL
    SELECT code,'paid_delay',0,COALESCE(updated_at,created_at),NULL,NULL FROM candidates
      WHERE status='awaiting_payment' AND payment_status='paid_verifying'
        AND sync_state='blocked' AND provider_status IN ('paid','partial_refund')
        AND COALESCE(verification_started_at,unixepoch(paid_at||'+09:00')*1000)<=unixepoch()*1000-${paidDelayMs}
    UNION ALL
    SELECT code,'sync_issue',0,MAX(COALESCE(updated_at,created_at),
        COALESCE(datetime(sync_updated_at/1000,'unixepoch','+9 hours'),created_at)),NULL,NULL
      FROM candidates WHERE status<>'confirmed' AND NOT (
        status='payment_review' AND provider_paid_at IS NOT NULL AND provider_status IN ('paid','review'))
        AND (payment_status='review' OR sync_state IN ('review','conflict') OR
          (sync_state IN ('pending','blocking','releasing') AND sync_updated_at<=unixepoch()*1000-${syncDelayMs}) OR
          ((payment_status IN ('creating','cancelling','replacing') OR
            (payment_status='sync_pending' AND COALESCE(sync_state,'') NOT IN ('pending','blocking','releasing')))
            AND updated_at<=datetime('now','+9 hours','-5 minutes')))
  ), events AS (
    SELECT code,notice,CASE WHEN notice='partial' THEN refund_amount ELSE 0 END AS version,event_at,checkout_token,pay_url
      FROM (${paidNotices}) WHERE notice IS NOT NULL
    UNION ALL
    SELECT * FROM lifecycle_events
    UNION ALL
    SELECT '${systemCode}','sync_outage',incident_at,datetime(incident_at/1000,'unixepoch','+9 hours'),NULL,NULL
      FROM booking_integration_health WHERE unavailable=1
    UNION ALL
    -- A recovery notice only follows an outage notice that actually went out,
    -- so operators who saw the failure also see that it was fixed.
    SELECT '${systemCode}','sync_restored',h.incident_at,datetime(h.checked_at/1000,'unixepoch','+9 hours'),NULL,NULL
      FROM booking_integration_health h WHERE h.unavailable=0 AND EXISTS(
        SELECT 1 FROM booking_notifications n WHERE n.code='${systemCode}' AND n.kind='sync_outage'
          AND n.version=h.incident_at AND n.state IN ('accepted','test','unknown'))
  )
`;

const notificationSchemas=new WeakMap();
async function prepareNotificationSchema(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS booking_notifications (
    code TEXT NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL,
    recipient TEXT NOT NULL, last4 TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', message_id TEXT,
    created_at TEXT NOT NULL DEFAULT (${kst}), updated_at TEXT NOT NULL DEFAULT (${kst}),
    PRIMARY KEY(code,kind,version,recipient))`).run();
  await env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_booking_notice_queue ON booking_notifications(state,created_at)').run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS booking_integration_health (
    id INTEGER PRIMARY KEY CHECK(id=1), unavailable INTEGER NOT NULL,
    incident_at INTEGER NOT NULL, checked_at INTEGER NOT NULL, reason TEXT)`).run();
  const {results}=await env.DB.prepare('PRAGMA table_info(booking_integration_health)').all();
  if(!results.some(column=>column.name==='reason')) {
    try {await env.DB.prepare('ALTER TABLE booking_integration_health ADD COLUMN reason TEXT').run();}
    catch(error) {if(!/duplicate column/i.test(error.message))throw error;}
  }
}

export function ensureBookingNotifications(env) {
  if(!notificationSchemas.has(env.DB)) {
    const schema=prepareNotificationSchema(env);
    notificationSchemas.set(env.DB,schema);
    schema.catch(()=>notificationSchemas.delete(env.DB));
  }
  return notificationSchemas.get(env.DB);
}

function config(env) {
  const start = String(env.BOOKING_NOTIFY_START || '');
  const staff = [...new Set(String(env.BOOKING_NOTIFY_STAFF || '').split(',').map(phone=>phone.trim()).filter(phone=>phonePattern.test(phone)))];
  return {start:/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(start) ? start : '',staff,
    customer:env.BOOKING_NOTIFY_CUSTOMER==='1'};
}

async function bookingStaffReady(env, staff) {
  if(env.BOOKING_NOTIFY_REQUIRE_SMS_TEST!=='1')return staff.length>0;
  if(staff.length!==2)return false;
  const {results}=await env.DB.prepare("SELECT recipient,last4 FROM booking_notifications WHERE code='operator-test' AND state='accepted'").all();
  return staff.every((phone,index)=>results.some(row=>row.recipient==='staff'+index && row.last4===phone.slice(-4)));
}

export async function bookingStaffSmsSettings(env) {
  await ensureBookingNotifications(env);
  const {start,staff}=config(env),live=env.BOOKING_NOTIFY_LIVE==='1',smsReady=guestSmsConfig(env).configured;
  const staffReady=await bookingStaffReady(env,staff);
  return {start,staff,started:!!start,live,smsReady,staffReady,ready:!!start && kstTimestamp()>=start && live && smsReady && staffReady};
}

export async function bookingNotificationSettings(env) {
  const {start,staff,customer}=config(env);
  return {
    started:!!start,
    live:env.BOOKING_NOTIFY_LIVE==='1',
    smsReady:guestSmsConfig(env).configured,
    customer,
    lifecycleTemplatesConfigured:customerLifecycleKinds.filter(kind=>{
      if(kind===paymentSmsKind)return false;
      const template=BOOKING_TEMPLATES[kind];
      return String(env[template.env] || template.code || '').trim();
    }).length,
    staffReady:await bookingStaffReady(env,staff),
    staffCount:staff.length
  };
}

async function recordIntegrationHealth(env,{unavailable,checkedAt,reason=null}) {
  const result=await env.DB.prepare(`INSERT INTO booking_integration_health(id,unavailable,incident_at,checked_at,reason) VALUES(1,?1,?2,?2,?3)
    ON CONFLICT(id) DO UPDATE SET unavailable=excluded.unavailable,checked_at=excluded.checked_at,
      reason=CASE WHEN excluded.unavailable=0 THEN NULL WHEN excluded.reason IS NOT NULL THEN excluded.reason
        WHEN booking_integration_health.unavailable=1 THEN booking_integration_health.reason ELSE NULL END,
      incident_at=CASE WHEN booking_integration_health.unavailable=0 THEN MAX(excluded.incident_at,booking_integration_health.incident_at+1) ELSE booking_integration_health.incident_at END
    WHERE excluded.checked_at>=booking_integration_health.checked_at`).bind(unavailable ? 1 : 0,checkedAt,reason).run();
  return !!Number(result.meta?.changes);
}

async function checkBookingIntegration(env) {
  const checkedAt=Date.now();
  try {await assertCloudAdmission(env);return {unavailable:false,checkedAt};}
  catch(error) {return {unavailable:true,checkedAt,reason:error?.reason===HOST_LOGIN_REQUIRED ? HOST_LOGIN_REQUIRED : null};}
}

async function scheduleNoticeTask(env,waitUntil,work) {
  if(!config(env).start)return;
  const task=work().catch(()=>console.error('booking-notifications: queue unavailable'));
  if (typeof waitUntil === 'function') {
    try {waitUntil(task);return;}catch {}
  }
  await task;
}

export function scheduleBookingNotices(env,waitUntil,options={}) {
  const scope=options.integrationFailed ? {...options,code:systemCode} : options;
  return scheduleNoticeTask(env,waitUntil,()=>runBookingNotifications(env,scope));
}

export async function recordBookingHostLoginSignal(env,waitUntil,{restored=false}={}) {
  if(!config(env).start)return false;
  const health=await checkBookingIntegration(env);
  // A delayed worker report must not open an incident after a reconnection.
  // Only the authenticated current status can confirm the reported outcome.
  if(restored ? health.unavailable : health.reason!==HOST_LOGIN_REQUIRED)return false;
  await ensureBookingNotifications(env);
  if(!await recordIntegrationHealth(env,health))return false;
  await scheduleNoticeTask(env,waitUntil,()=>processBookingNotifications(env,{code:systemCode,staffOnly:true}));
  return true;
}

function slotTime(minutes) {
  return (minutes>=1440?'익일 ':'')+String(Math.floor((minutes%1440)/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
}

const won = amount => Number(amount).toLocaleString('ko-KR');

// 출입 안내판(BOOKING_DOOR_TEMPLATES)은 이용권처럼 예약번호로 서명한 출입키가 필요합니다.
async function withDoorKey(env,booking,template) {
  return Object.values(BOOKING_DOOR_TEMPLATES).includes(template) ? {...booking,door_key:await doorKey(env,'q',booking.code)} : booking;
}

export function bookingCustomerNotice(env, booking, kind, template) {
  return renderAligoMessage(template,{
    출입키:booking.door_key,
    예약번호:booking.code,
    조회키:booking.checkout_token,
    공간:booking.room.slice(1)+'번룸'+(booking.laptop_fee>0 ? ' · 노트북 1대('+won(booking.laptop_fee)+'원) 포함' : ''),
    이용일시:booking.date+' '+slotTime(booking.start_min)+'~'+slotTime(booking.end_min),
    인원:booking.people,
    결제금액:won(booking.amount),
    결제기한:kind==='payment_ready' ? kstTimestamp(bookingPaymentDeadline(env,booking,!!booking.sync_code)).slice(0,16) : undefined,
    환불금액:won(booking.refund_amount),
    남은금액:won(Math.max(0,booking.amount-booking.refund_amount))
  });
}

function staffBaseNotice(booking, kind) {
  if(kind==='sync_outage')return {text:booking.integration_reason===HOST_LOGIN_REQUIRED
    ? '[소셜팩토리] 대관 연동 장애. 스페이스클라우드 호스트 로그인 확인이 필요합니다. 어드민 예약 메뉴에서 호스트 로그인 다시 연결 후 저장해 주세요.'
    : '[소셜팩토리] 대관 연동 장애. 관리자 예약 메뉴에서 클라우드 상태를 확인해 주세요.',long:true};
  if(kind==='sync_restored')return {text:'[소셜팩토리] 대관 연동 복구 완료. 스페이스클라우드 연결이 정상으로 돌아왔습니다. 별도 조치는 필요 없습니다.',long:true};
  if(kind==='paid_delay')return {text:`[소셜팩토리] 결제 후 예약 확정 지연 ${booking.code}. 예약 상태를 확인해 주세요.`,long:true};
  if(kind==='sync_issue')return {text:`[소셜팩토리] 대관 연동 확인 필요 ${booking.code}. 관리자 예약 메뉴를 확인해 주세요.`,long:true};
  if(kind==='review')return {text:`[소셜팩토리] 결제 확인필요 ${booking.code} ${won(booking.amount)}원`};
  const space = booking.room.slice(1)+'번룸';
  const time = slotTime(booking.start_min)+'~'+slotTime(booking.end_min);
  const shortDate=booking.date.slice(5).replace('-','/');
  const amount=won(kind==='confirmed'?booking.amount:booking.refund_amount);
  return {text:`[소셜팩토리] ${space} ${shortDate} ${time} ${channelLabels[kind]} ${amount}원 ${booking.code}`};
}

function staffNotice(booking,kind) {
  const base=staffBaseNotice(booking,kind);
  if(kind==='sync_outage' || kind==='sync_restored')return base;
  const selected=selectedBookingOptions(booking),free=selected.filter(option=>option.id!=='laptop');
  const options=selected.map(option=>option.id==='laptop'?{label:'노트북',quantity:1,unit:'대'}:{label:option.label});
  return formatBookingStaffSms(base,{options,requests:booking.requests,
    generatedPrefix:free.length?'[선택 옵션] '+free.map(option=>option.label).join(' · '):''});
}

export async function runBookingNotifications(env,{limit=15,code=null,checkIntegration=false,integrationFailed=false}={}) {
  return processBookingNotifications(env,{limit,code,checkIntegration,integrationFailed});
}

// Recovery is explicit, limited to one currently paid reservation, and never
// touches customer queues or retries a failed/uncertain provider submission.
export async function recoverBookingOperatorNotices(env,code) {
  if(typeof code!=='string' || !/^[A-Za-z0-9_-]{4,64}$/.test(code))
    throw Object.assign(new Error('알림을 확인할 예약번호를 지정해 주세요.'),{code:'booking-notice-scope',status:400});
  await prepareBookings(env);
  const booking=await env.DB.prepare(`SELECT b.code FROM booking_requests b
    JOIN booking_payapp_requests p ON p.code=b.code AND p.kind='room'
    WHERE b.code=? AND b.status='confirmed' AND b.payment_status='paid'
      AND p.status='paid' AND p.paid_at IS NOT NULL AND b.payment_id=p.mul_no
      AND b.refund_amount=0 AND p.refund_amount=0`).bind(code).first();
  if(!booking)return {enabled:false,reason:'not-confirmed-paid'};
  return processBookingNotifications(env,{code,staffOnly:true,recover:true});
}

const confirmedCustomerPayment = `FROM booking_requests b
  JOIN booking_payapp_requests p ON p.code=b.code AND p.kind='room'
  WHERE b.code=?1 AND b.status='confirmed' AND b.payment_status='paid' AND b.paid_at IS NOT NULL
    AND p.status='paid' AND p.paid_at IS NOT NULL AND p.mul_no=b.payment_id AND p.amount=b.amount
    AND b.refund_amount=0 AND p.refund_amount=0 AND p.replaced_for IS NULL`;

// A named, current paid reservation may recover one customer confirmation. This
// deliberately bypasses only the historical cutoff, never an attempted delivery.
export async function recoverBookingCustomerNotice(env,code) {
  const failure=(code,message,status)=>Object.assign(new Error(message),{code,status});
  if(typeof code!=='string' || !/^[A-Za-z0-9_-]{4,64}$/.test(code))
    throw failure('booking-notice-scope','알림을 확인할 예약번호를 지정해 주세요.',400);
  const {start,customer}=config(env);
  if(!start || !customer || env.BOOKING_NOTIFY_LIVE!=='1'
    || !['ALIGO_API_KEY','ALIGO_USER_ID','ALIGO_SENDER_KEY','ALIGO_SENDER'].every(key=>String(env[key]||'').trim())
    || !/^\d{8,16}$/.test(String(env.ALIGO_SENDER||'').replace(/\D/g,'')))
    throw failure('booking-customer-not-ready','고객 알림톡 실발송 설정을 확인해 주세요.',503);
  await prepareBookings(env);
  await ensureBookingNotifications(env);
  const readBooking=()=>env.DB.prepare(`SELECT b.*,p.token AS checkout_token,p.pay_url ${confirmedCustomerPayment}`).bind(code).first();
  const current=await readBooking();
  if(!current)throw failure('booking-customer-state','결제금액과 예약 확정·무환불 상태가 일치하는 예약만 고객 알림을 보낼 수 있습니다.',409);
  const phone=phoneDigits(current.phone),last4=phone.slice(-4);
  if(!phonePattern.test(phone))throw failure('booking-customer-phone','예약 고객의 휴대폰 번호를 확인해 주세요.',409);
  const readNotice=()=>env.DB.prepare(`SELECT last4,state,message_id FROM booking_notifications
    WHERE code=? AND kind='confirmed' AND version=0 AND recipient='customer'`).bind(code).first();
  const result=async(reason='')=>{
    const notice=await readNotice(),state=notice?.state||'not-queued';
    return {enabled:true,accepted:state==='accepted'?1:0,failed:state==='failed'?1:0,unknown:state==='unknown'?1:0,state,reason};
  };
  const prior=await readNotice();
  if(prior && (prior.last4!==last4 || prior.message_id || !['queued','skipped'].includes(prior.state)))
    return result('existing-delivery');
  const template=await bookingDeliveryTemplate(env,'confirmed');
  if(!template)
    throw failure('booking-customer-template','승인된 예약 확정 알림톡 템플릿을 확인해 주세요.',503);
  // A skipped row has never reached the provider. Accepted, failed, test and
  // uncertain rows retain their original delivery key and are never requeued.
  await env.DB.prepare(`UPDATE booking_notifications SET state='queued',updated_at=${kst}
    WHERE code=?1 AND kind='confirmed' AND version=0 AND recipient='customer' AND last4=?2
      AND state='skipped' AND message_id IS NULL AND EXISTS (SELECT 1 ${confirmedCustomerPayment})`).bind(code,last4).run();
  await env.DB.prepare(`INSERT OR IGNORE INTO booking_notifications(code,kind,version,recipient,last4)
    SELECT b.code,'confirmed',0,'customer',?2 ${confirmedCustomerPayment}`).bind(code,last4).run();
  const claim=await env.DB.prepare(`UPDATE booking_notifications SET state='sending',updated_at=${kst}
    WHERE code=?1 AND kind='confirmed' AND version=0 AND recipient='customer' AND last4=?2
      AND state='queued' AND message_id IS NULL AND EXISTS (SELECT 1 ${confirmedCustomerPayment})`).bind(code,last4).run();
  if(!Number(claim.meta?.changes))return result('already-claimed');
  const update=(state,id=null)=>env.DB.prepare(`UPDATE booking_notifications SET state=?,message_id=?,updated_at=${kst}
    WHERE code=? AND kind='confirmed' AND version=0 AND recipient='customer' AND state='sending'`).bind(state,id,code).run();
  const booking=await readBooking();
  if(!booking || phoneDigits(booking.phone)!==phone) {
    await update('skipped');
    return result('booking-changed');
  }
  let sent;
  try {
    sent=await sendAligo({...env,ALIGO_TEST_MODE:'N'},{phone},bookingCustomerNotice(env,await withDoorKey(env,booking,template),'confirmed',template),template);
  }catch(error){
    await update(error.retryable===false?'unknown':'failed');
    return result();
  }
  // If persisting the provider receipt fails, leave the claimed state in place;
  // an uncertain delivery must never be mistaken for a retryable unsent job.
  await update('accepted',sent.messageId);
  return result();
}

async function processBookingNotifications(env,{limit=15,code=null,checkIntegration=false,integrationFailed=false,staffOnly=false,recover=false}={}) {
  const {start,staff,customer}=config(env);
  const test=env.BOOKING_NOTIFY_LIVE!=='1';
  const sendEnv={...env,ALIGO_TEST_MODE:test?'Y':'N'};
  if(!start)return {enabled:false};
  await prepareBookings(env);
  await ensureBookingNotifications(env);
  const staffReady=await bookingStaffReady(env,staff);
  const targets=staffReady ? staff.map((phone,index)=>({key:'staff'+index,phone})) : [];
  if(customer && !staffOnly)targets.push({key:'customer'});
  if(staffReady && (integrationFailed || (checkIntegration && env.SPACECLOUD_SYNC_ENABLED==='true' && env.SPACECLOUD_BOOKING_OPEN!=='false'))) {
    const health=integrationFailed?{unavailable:true,checkedAt:Date.now()}:await checkBookingIntegration(env);
    await recordIntegrationHealth(env,health);
  }

  if(staffOnly && recover && code) {
    for(const {key,phone} of targets)await env.DB.prepare(`UPDATE booking_notifications
      SET state='queued',updated_at=${kst}
      WHERE code=?1 AND kind='confirmed' AND version=0 AND recipient=?2 AND last4=?3
        AND state='skipped' AND message_id IS NULL
        AND EXISTS (SELECT 1 FROM (${paidNotices}) e
          WHERE e.code=?1 AND e.notice='confirmed' AND e.event_at>=?4)`)
      .bind(code,key,phone.slice(-4),start).run();
  }

  for(const {key,phone} of targets) {
    await env.DB.prepare(`${bookingEvents}
      INSERT OR IGNORE INTO booking_notifications (code,kind,version,recipient,last4)
      SELECT e.code,e.notice,e.version,?1,CASE WHEN ?1='customer' THEN substr(b.phone,-4) ELSE ?2 END
      FROM events e LEFT JOIN booking_requests b ON b.code=e.code
      WHERE e.event_at>=?3 AND (?5 OR e.event_at>=datetime('now','+9 hours','-1 day'))
        AND (?4 IS NULL OR e.code=?4)
        AND (CASE WHEN ?1='customer' THEN e.notice NOT IN (${staffUrgentSql})
          ELSE e.notice NOT IN (${customerLifecycleSql}) END)`)
      .bind(key,phone?.slice(-4)||'',start,code,staffOnly && recover && !!code ? 1 : 0).run();
  }
  await env.DB.prepare(`UPDATE booking_notifications SET state='unknown',updated_at=${kst}
    WHERE state='sending' AND (?1 IS NULL OR code=?1) AND (?2=0 OR recipient<>'customer')
      AND updated_at<datetime('now','+9 hours','-10 minutes')`).bind(code,staffOnly ? 1 : 0).run();
  await env.DB.prepare(`${bookingEvents}
    UPDATE booking_notifications SET state='skipped',updated_at=${kst}
    WHERE state='queued' AND (?1 IS NULL OR code=?1) AND (?2=0 OR recipient<>'customer')
      AND ((?3=0 AND created_at<datetime('now','+9 hours','-1 day')) OR NOT EXISTS (
      SELECT 1 FROM events e LEFT JOIN booking_requests b ON b.code=e.code
      WHERE e.code=booking_notifications.code AND e.notice=booking_notifications.kind AND e.version=booking_notifications.version
        AND (booking_notifications.recipient<>'customer' OR substr(b.phone,-4)=booking_notifications.last4)
    ))`).bind(code,staffOnly ? 1 : 0,staffOnly && recover && !!code ? 1 : 0).run();

  const results=staffOnly ? [] : (await env.DB.prepare(`SELECT DISTINCT kind FROM booking_notifications
    WHERE state='queued' AND recipient='customer' AND (?1 IS NULL OR code=?1) AND kind<>?2`).bind(code,paymentSmsKind).all()).results;
  const approvals=new Map();
  if(customer && !staffOnly)await Promise.all(results.map(async ({kind})=>{
    const template=await bookingDeliveryTemplate(env,kind);
    if(template)approvals.set(kind,template);
  }));
  const allowedKinds=JSON.stringify([...approvals.keys(),paymentSmsKind]);
  const activeRecipients=JSON.stringify(targets.map(target=>target.key));
  const {results:jobs}=await env.DB.prepare(`SELECT * FROM booking_notifications WHERE state='queued'
    AND (?1 IS NULL OR code=?1) AND recipient IN (SELECT value FROM json_each(?2))
    AND (recipient<>'customer' OR kind IN (SELECT value FROM json_each(?3)))
    ORDER BY CASE WHEN kind IN (${staffUrgentSql}) THEN 0 WHEN kind IN (${customerLifecycleSql}) THEN 1 ELSE 2 END,
      created_at,CASE kind WHEN 'received' THEN 0 WHEN 'payment_ready' THEN 1 ELSE 2 END,recipient
    LIMIT ?4`).bind(code,activeRecipients,allowedKinds,limit).all();
  const out={enabled:true,accepted:0,test:0,failed:0,unknown:0,waiting:results.length-approvals.size};
  if(!staffReady && env.BOOKING_NOTIFY_REQUIRE_SMS_TEST==='1')out.waitingForOperatorTest=true;
  const sendJob=async job=>{
    const update=(state,id=null)=>env.DB.prepare(`UPDATE booking_notifications SET state=?,message_id=?,updated_at=${kst}
      WHERE code=? AND kind=? AND version=? AND recipient=? AND state='sending'`)
      .bind(state,id,job.code,job.kind,job.version,job.recipient).run();
    const claim=await env.DB.prepare(`UPDATE booking_notifications SET state='sending',updated_at=${kst}
      WHERE code=? AND kind=? AND version=? AND recipient=? AND state='queued'
        AND (recipient<>'customer' OR kind NOT IN (${customerLifecycleSql}) OR EXISTS(
          SELECT 1 FROM booking_requests b WHERE b.code=booking_notifications.code AND b.payment_link_mode='automatic'
            AND b.reissued_from IS NULL AND (booking_notifications.kind<>'unpaid_expired' OR NOT EXISTS(
              SELECT 1 FROM booking_requests replacement WHERE replacement.reissued_from=b.code))))`)
      .bind(job.code,job.kind,job.version,job.recipient).run();
    if(!claim.meta.changes)return;
    const booking=await env.DB.prepare(`${bookingEvents}
      SELECT b.*,e.checkout_token,e.pay_url,s.code AS sync_code,
        CASE WHEN e.notice='sync_outage' THEN (SELECT reason FROM booking_integration_health WHERE id=1 AND incident_at=e.version) END AS integration_reason
      FROM events e
      LEFT JOIN booking_requests b ON b.code=e.code LEFT JOIN spacecloud_blocks s ON s.code=e.code
      WHERE e.code=? AND e.notice=? AND e.version=?`).bind(job.code,job.kind,job.version).first();
    const isCustomer=job.recipient==='customer';
    const phone=isCustomer?phoneDigits(booking?.phone):targets.find(target=>target.key===job.recipient)?.phone;
    if(!booking || !phonePattern.test(phone||'') || phone.slice(-4)!==job.last4 ||
      (job.kind==='payment_ready' && (!validPayappUrl(booking.pay_url) || !bookingPaymentOpen(env,booking,!!booking.sync_code)))) {
      await update('skipped');
      return;
    }
    const isAlimtalk=isCustomer && job.kind!==paymentSmsKind;
    let result;
    try {
      if(isCustomer) {
        const template=approvals.get(job.kind) || BOOKING_TEMPLATES[job.kind];
        const message=bookingCustomerNotice(env,await withDoorKey(env,booking,template),job.kind,template);
        result=isAlimtalk
          ? await sendAligo(sendEnv,{phone},message,template)
          : await sendAligoSms(env,phone,message.fallbackText
              +'\n\n현재 예약은 미확정입니다. 결제와 최종 일정 확인 후 확정됩니다. 이용 일시와 결제 기한은 한국 시간입니다.'
              +'\n\n소셜팩토리 카카오톡 문의\n'+bookingHelpChat,{test,long:true});
      } else {
        const {text,long}=staffNotice(booking,job.kind);
        result=await sendAligoSms(env,phone,text,{test,long});
      }
    } catch(error) {
      const failure=isAlimtalk?error.retryable!==false:error.confirmedFailure===true;
      const state=failure?'failed':'unknown';
      await update(state);
      out[state]++;
      return;
    }
    const state=result.test?'test':'accepted';
    await update(state,result.messageId);
    out[state]++;
  };
  const urgent=jobs.filter(job=>staffUrgentKinds.includes(job.kind));
  for(let i=0;i<urgent.length;i+=4) {
    const results=await Promise.allSettled(urgent.slice(i,i+4).map(sendJob));
    if(results.some(result=>result.status==='rejected'))console.error('booking-notifications: staff result unavailable');
  }
  for(const job of jobs)if(!staffUrgentKinds.includes(job.kind))await sendJob(job);
  return out;
}

export async function testBookingOperatorSms(env) {
  const {staff}=config(env);
  if(staff.length!==2)return {configured:false,results:[]};
  await ensureBookingNotifications(env);
  const results=[];
  // One live connection test per destination. Production booking events use their own keys.
  for(const [index,phone] of staff.entries()) {
    const key='staff'+index;
    const last4=phone.slice(-4);
    const claim=await env.DB.prepare(`INSERT OR IGNORE INTO booking_notifications
      (code,kind,version,recipient,last4,state) VALUES ('operator-test','test',0,?,?,'sending')`)
      .bind(key,last4).run();
    if(claim.meta.changes) {
      let state,id=null;
      try {
        const result=await sendAligoSms(env,phone,'[소셜팩토리] 공간대관 운영자 문자 수신 시험');
        id=result.messageId;
        state='accepted';
      } catch(error) {
        state=error.confirmedFailure?'failed':'unknown';
      }
      await env.DB.prepare(`UPDATE booking_notifications SET state=?,message_id=?,updated_at=${kst}
        WHERE code='operator-test' AND recipient=?`).bind(state,id,key).run();
    }
    const row=await env.DB.prepare("SELECT last4,state FROM booking_notifications WHERE code='operator-test' AND recipient=?").bind(key).first();
    results.push(row);
  }
  return {configured:true,results};
}
