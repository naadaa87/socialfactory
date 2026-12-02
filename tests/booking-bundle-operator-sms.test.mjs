import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,kstTimestamp} from '../functions/_lib/booking.js';
import {ensureBundleOperatorNotices,notifyBundleOperators,bundleOperatorMessage} from '../functions/_lib/booking-bundle-operator-notify.js';
import {reconcileBookingBundle,runBookingBundleConfirmations} from '../functions/_lib/booking-bundle-notify.js';
import {reconcileAdminReservations} from '../functions/_lib/admin-spacecloud-sync.js';
import {staffSmsBytes} from '../functions/_lib/booking-staff-sms.js';

const initial=Date.parse('2026-12-02T12:00:00+09:00');
async function fixture(t) {
  let clock=initial,tail=Promise.resolve(),schemaFailure=false,receiptFailure=false,customerFailure=false,afterClaim=null;
  t.mock.method(Date,'now',()=>clock);
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  const DB={prepare(sql){let values=[];const statement={bind(...args){values=args;return statement;},
    async first(){return sqlite.prepare(sql).get(...values)||null;},async all(){return {results:sqlite.prepare(sql).all(...values)};},
    async run(){
      if(schemaFailure && sql.includes('booking_bundle_operator_'))throw Error('operator-db-unavailable');
      if(customerFailure && sql.includes('INSERT OR IGNORE INTO booking_bundle_notifications'))throw Error('customer-db-unavailable');
      if(receiptFailure && sql.includes('UPDATE booking_bundle_operator_notices SET state=?3') && values[2]==='accepted'){receiptFailure=false;throw Error('accepted-write-unavailable');}
      const result={meta:sqlite.prepare(sql).run(...values)};
      if(afterClaim && sql.includes("UPDATE booking_bundle_operator_notices SET state='sending'") && result.meta.changes){const action=afterClaim;afterClaim=null;action();}
      return result;
    }};return statement;},
    batch(statements){const task=tail.then(async()=>{sqlite.exec('BEGIN');try{const out=[];for(const statement of statements)out.push(await statement.run());sqlite.exec('COMMIT');return out;}catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,BOOKING_NOTIFY_START:'2026-11-01 00:00:00',BOOKING_NOTIFY_LIVE:'1',BOOKING_NOTIFY_STAFF:'01011112222,01033334444',BOOKING_NOTIFY_CUSTOMER:'0',
    ALIGO_API_KEY:'test-key',ALIGO_USER_ID:'test-user',ALIGO_SENDER:'0212345678',SPACECLOUD_SYNC_ENABLED:'true'};
  await prepareBookings(env);
  const seed=(code,{paidAt=kstTimestamp(),confirmed=true,options=[{label:'노트북 1대',fee:10000},{label:'마이크 대여',fee:0},{label:'전신거울 대여',fee:0}],count=2}={})=>{
    const sessions=Array.from({length:count},(_,i)=>({date:new Date(Date.parse('2026-12-04T00:00:00Z')+i*86400000).toISOString().slice(0,10),amount:45000}));
    const bundle={room:'r3',start_min:600,end_min:780,people:4,options,sessions,total:sessions.length*45000,label:'일괄 대관'};
    sqlite.prepare(`INSERT INTO booking_bundles(code,draft_hash,name,room,total,details,access_token,payer_phone,confirmation_state,confirmed_at)
      VALUES(?,?,'테스트','r3',?,?,'private-token','01099998888',?,?)`).run(code,code,bundle.total,JSON.stringify(bundle),confirmed?'confirmed':'awaiting_payment',confirmed?kstTimestamp():null);
    sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at)
      VALUES(?,'room_bundle','일괄 대관',?,'private-provider-token',?, ?,?)`).run(code,bundle.total,code+'-mul',paidAt?'paid':'requested',paidAt);
    return bundle;
  };
  const read=code=>sqlite.prepare(`SELECT b.*,p.kind,p.status AS payment_status,p.amount AS paid_amount,p.refund_amount AS payment_refund,
    p.mul_no,p.paid_at,p.replaced_for,COALESCE((SELECT SUM(amount) FROM booking_payapp_refunds f WHERE f.code=b.code),0) AS recorded_refund
    FROM booking_bundles b JOIN booking_payapp_requests p ON p.code=b.code WHERE b.code=?`).get(code);
  let valid=true,mode='accepted';const sent=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{assert.equal(url,'https://apis.aligo.in/send/');const form=new URLSearchParams(options.body);sent.push(form);
    if(mode==='unknown')throw Error('uncertain-provider');
    return Response.json(mode==='rejected'?{result_code:-101}:{result_code:1,msg_id:'mid-'+sent.length,success_cnt:1,error_cnt:0});});
  const notify=code=>notifyBundleOperators(env,read(code),JSON.parse(read(code).details),{readCurrent:async()=>read(code),verifyCurrent:async row=>({valid,bundle:JSON.parse(row.details)})});
  const states=code=>sqlite.prepare('SELECT * FROM booking_bundle_operator_notices WHERE code=? ORDER BY recipient').all(code);
  return {env,sqlite,seed,read,notify,states,sent,setMode:value=>mode=value,setValid:value=>valid=value,advance:ms=>clock+=ms,
    failSchema:value=>schemaFailure=value,failCustomer:value=>customerFailure=value,failReceipt:()=>receiptFailure=true,afterClaim:action=>afterClaim=action};
}

test('atomic activation permanently excludes old paid IDs and preserves an old unpaid link paid by the first post-cutover callback, including the same second',async t=>{
  const f=await fixture(t);f.seed('G-OLD');f.seed('G-UNPAID',{paidAt:null,confirmed:false});
  await ensureBundleOperatorNotices(f.env);
  const policy=f.sqlite.prepare('SELECT * FROM booking_bundle_operator_policy').get();assert.equal(policy.started_at,kstTimestamp());
  assert.equal(f.sqlite.prepare('SELECT eligible FROM booking_bundle_operator_events WHERE code=?').get('G-OLD').eligible,0);
  f.sqlite.prepare("UPDATE booking_payapp_requests SET status='paid',paid_at=? WHERE code='G-UNPAID'").run(kstTimestamp());
  f.sqlite.prepare("UPDATE booking_bundles SET confirmation_state='confirmed',confirmed_at=? WHERE code='G-UNPAID'").run(kstTimestamp());
  assert.equal((await f.notify('G-OLD')).accepted,0);assert.equal((await f.notify('G-UNPAID')).accepted,2);
  await ensureBundleOperatorNotices(f.env);assert.equal(f.sqlite.prepare('SELECT eligible FROM booking_bundle_operator_events WHERE code=?').get('G-UNPAID').eligible,1);
  f.advance(5000);await ensureBundleOperatorNotices(f.env);assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_bundle_operator_policy').get(),policy);
  await f.notify('G-OLD');await f.notify('G-UNPAID');assert.equal(f.sent.length,2);
});

test('fallback activation conservatively baselines already-paid history and rejects backdated first events permanently',async t=>{
  const f=await fixture(t);f.seed('G-PAID-BEFORE-ACTIVATION');await ensureBundleOperatorNotices(f.env);
  assert.equal((await f.notify('G-PAID-BEFORE-ACTIVATION')).accepted,0);
  f.seed('G-LATE-OLD',{paidAt:'2026-11-30 15:21:38'});await f.notify('G-LATE-OLD');
  f.sqlite.prepare("UPDATE booking_payapp_requests SET paid_at='2026-12-03 12:00:00' WHERE code='G-LATE-OLD'").run();await f.notify('G-LATE-OLD');assert.equal(f.sent.length,0);
});

test('each configured operator receives one complete message with all sessions and per-session options, with uncertain and rejected submissions never repeated',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-NEW');
  await Promise.all([f.notify('G-NEW'),f.notify('G-NEW')]);await f.notify('G-NEW');assert.equal(f.sent.length,2);
  assert.deepEqual(f.sent.map(form=>form.get('receiver')).sort(),['01011112222','01033334444']);
  for(const form of f.sent){const text=form.get('msg');assert.equal(form.get('msg_type'),'LMS');assert(text.includes('2026-12-04'));assert(text.includes('2026-12-05'));assert(text.includes('매회 10:00~13:00'));assert(text.includes('노트북 1대'));assert(text.includes('마이크 대여 (수량 미입력)'));assert(text.includes('전신거울 대여 (수량 미입력)'));assert(!text.includes('마이크 대여 1'));assert(text.includes('회차당'));assert(staffSmsBytes(text)<=2000);}
  for(const mode of ['unknown','rejected']){f.seed('G-'+mode);f.setMode(mode);await f.notify('G-'+mode);const before=f.sent.length;await f.notify('G-'+mode);assert.equal(f.sent.length,before);assert(f.states('G-'+mode).every(row=>row.state===(mode==='unknown'?'unknown':'failed')));}
  const stored=JSON.stringify(f.states('G-NEW'));assert(!stored.includes('01011112222'));assert(!stored.includes('노트북'));assert(!stored.includes('private-token'));
});

test('live settings, the same two-operator test receipts and exact recipient identity guard the new outbox',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-READY');f.env.BOOKING_NOTIFY_REQUIRE_SMS_TEST='1';
  await f.notify('G-READY');assert.equal(f.sent.length,0);
  for(const [index,last4] of ['2222','4444'].entries())f.sqlite.prepare("INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES('operator-test','test',0,?,?,'accepted')").run('staff'+index,last4);
  f.env.BOOKING_NOTIFY_LIVE='0';await f.notify('G-READY');assert.equal(f.sent.length,0);
  f.env.BOOKING_NOTIFY_LIVE='1';await f.notify('G-READY');assert.equal(f.sent.length,2);
  f.seed('G-CHANGED');await notifyBundleOperators(f.env,f.read('G-CHANGED'),JSON.parse(f.read('G-CHANGED').details),{send:false});
  f.env.BOOKING_NOTIFY_REQUIRE_SMS_TEST='0';f.env.BOOKING_NOTIFY_STAFF='01055556666,01077778888';await f.notify('G-CHANGED');assert.equal(f.sent.length,2);assert(f.states('G-CHANGED').every(row=>row.state==='skipped'));
  f.seed('G-ONE');f.env.BOOKING_NOTIFY_STAFF='01055556666';await f.notify('G-ONE');assert.equal(f.sent.length,2);assert.deepEqual(f.states('G-ONE'),[]);
});

test('a lost final hold or a refund immediately after the claim prevents an operator submission',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-HOLD');f.setValid(false);await f.notify('G-HOLD');assert.equal(f.sent.length,0);
  f.setValid(true);f.seed('G-REFUND');f.afterClaim(()=>f.sqlite.prepare("UPDATE booking_payapp_requests SET status='refunded',refund_amount=amount WHERE code='G-REFUND'").run());
  await f.notify('G-REFUND');assert.equal(f.sent.length,0);assert(f.states('G-REFUND').every(row=>row.state==='skipped'));
});

test('a receipt persistence failure becomes unknown and an expired in-flight claim is never resent',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-RECEIPT');f.failReceipt();await f.notify('G-RECEIPT');assert.equal(f.states('G-RECEIPT')[0].state,'unknown');
  const before=f.sent.length;await f.notify('G-RECEIPT');assert.equal(f.sent.length,before);
  f.seed('G-SENDING');await notifyBundleOperators(f.env,f.read('G-SENDING'),JSON.parse(f.read('G-SENDING').details),{send:false});
  f.sqlite.prepare("UPDATE booking_bundle_operator_notices SET state='sending',updated_at='2000-01-01 00:00:00' WHERE code='G-SENDING'").run();
  await ensureBundleOperatorNotices(f.env);await f.notify('G-SENDING');assert.equal(f.sent.length,before);assert(f.states('G-SENDING').every(row=>row.state==='unknown'));
});

test('31 complete sessions and all source option labels fit without truncating the selected option list',async t=>{
  const f=await fixture(t),bundle=f.seed('G-LONG',{count:31,options:[{label:'노트북 1대',fee:10000},{label:'스피커 대여',fee:0},{label:'전신거울 대여',fee:0},{label:'음료·다과',fee:30000}]});
  const message=bundleOperatorMessage(f.read('G-LONG'),bundle);for(const session of bundle.sessions)assert(message.text.includes(session.date));
  for(const option of bundle.options)assert(message.text.includes(option.label));assert(staffSmsBytes(message.text)<=2000);assert(!message.text.includes('생략'));assert(!message.text.includes('마이크 대여'));
});

async function linkConfirmedSessions(f,code) {
  const row=f.read(code),bundle=JSON.parse(row.details);
  for(const [index,session] of bundle.sessions.entries()){
    const reservation=code.slice(0,14)+'-'+index;
    f.sqlite.prepare('INSERT INTO booking_bundle_sessions(bundle_code,date,reservation_code,amount) VALUES(?,?,?,?)').run(code,session.date,reservation,session.amount);
    f.sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,phone,people,purpose,channel,amount,pay_method,pay_status,paid_at,inquiry_ref,memo)
      VALUES(?,'confirmed','r3',?,600,780,'테스트','01099998888',4,'공간대관','web',?,'card_online','paid','2026-12-02',?,'PRIVATE STAFF MEMO')`).run(reservation,session.date,session.amount,code);
  }
  await reconcileAdminReservations(f.env);
  for(const {sync_code} of f.sqlite.prepare('SELECT sync_code FROM spacecloud_admin_links WHERE reservation_code IN(SELECT reservation_code FROM booking_bundle_sessions WHERE bundle_code=?)').all(code)){
    f.sqlite.prepare("UPDATE spacecloud_blocks SET state='blocked',verified_at=?,receipt_json='{}' WHERE code=?").run(Date.now(),sync_code);
    f.sqlite.prepare("UPDATE spacecloud_sync_jobs SET state='succeeded' WHERE booking_code=?").run(sync_code);
  }
}

test('cron drains operator-only queued notices after the customer outbox was accepted and preserves all existing customer and reservation rows',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-CRON');await linkConfirmedSessions(f,'G-CRON');
  f.sqlite.prepare("INSERT INTO booking_bundle_notifications(code,recipient_hash,last4,confirmation_hash,state,message_id) VALUES('G-CRON','customer-hash','8888','customer-proof','accepted','customer-mid')").run();
  const beforeCustomer=f.sqlite.prepare("SELECT * FROM booking_bundle_notifications WHERE code='G-CRON'").get(),beforeReservations=f.sqlite.prepare("SELECT * FROM reservations WHERE inquiry_ref='G-CRON'").all();
  await notifyBundleOperators(f.env,f.read('G-CRON'),JSON.parse(f.read('G-CRON').details),{send:false});
  const result=await runBookingBundleConfirmations(f.env);assert.equal(result.results[0].operator.accepted,2);assert.equal(f.sent.length,2);
  assert.deepEqual(f.sqlite.prepare("SELECT * FROM booking_bundle_notifications WHERE code='G-CRON'").get(),beforeCustomer);assert.deepEqual(f.sqlite.prepare("SELECT * FROM reservations WHERE inquiry_ref='G-CRON'").all(),beforeReservations);
  assert.deepEqual((await runBookingBundleConfirmations(f.env)).results,[]);
});

test('an operator schema outage cannot block the existing bundle confirmation or customer pipeline',async t=>{
  const f=await fixture(t);f.seed('G-OUTAGE');await linkConfirmedSessions(f,'G-OUTAGE');f.failSchema(true);
  const result=await reconcileBookingBundle(f.env,'G-OUTAGE');assert.equal(result.state,'confirmed');assert.equal(result.operator.error,'operator-schema-unavailable');assert.equal(f.sent.length,0);
  assert(f.sqlite.prepare("SELECT * FROM booking_bundle_notifications WHERE code='G-OUTAGE'").get());assert.equal(f.read('G-OUTAGE').confirmation_state,'confirmed');
});

test('a customer outbox write failure cannot block the separately claimed operator deliveries',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-CUSTOMER-OUTAGE');await linkConfirmedSessions(f,'G-CUSTOMER-OUTAGE');f.failCustomer(true);
  await assert.rejects(reconcileBookingBundle(f.env,'G-CUSTOMER-OUTAGE'),/customer-db-unavailable/);assert.equal(f.sent.length,2);assert(f.states('G-CUSTOMER-OUTAGE').every(row=>row.state==='accepted'));
  assert.equal(f.read('G-CUSTOMER-OUTAGE').confirmation_state,'confirmed');
});

test('a later global notification start does not repeatedly select earlier operator-only candidates',async t=>{
  const f=await fixture(t);await ensureBundleOperatorNotices(f.env);f.seed('G-START');await linkConfirmedSessions(f,'G-START');
  f.sqlite.prepare("INSERT INTO booking_bundle_notifications(code,recipient_hash,last4,confirmation_hash,state) VALUES('G-START','customer','8888','proof','accepted')").run();
  f.env.BOOKING_NOTIFY_START='2026-12-02 12:00:01';f.advance(2000);
  assert.deepEqual((await runBookingBundleConfirmations(f.env)).results,[]);assert.equal(f.sent.length,0);
});
