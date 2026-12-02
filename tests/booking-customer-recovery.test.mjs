import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,kstTimestamp} from '../functions/_lib/booking.js';
import {ensureBookingNotifications,recoverBookingCustomerNotice,runBookingNotifications} from '../functions/_lib/booking-notify.js';
import {BOOKING_TEMPLATES} from '../functions/_lib/booking-templates.js';
import {onRequestPatch} from '../functions/api/admin/booking-requests.js';

const origin='https://example.test',code='B261204-LAPTOPPAID';
async function fixture(t,{age=7*86400000,laptop=10000,reissued=true}={}) {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){sqlite.exec('BEGIN');try{const out=[];for(const q of statements)out.push(await q.run());sqlite.exec('COMMIT');return out;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const env={DB,sqlite,ADMIN_KEY:'test-only-admin',BOOKING_NOTIFY_START:kstTimestamp(Date.now()-60000),
    BOOKING_NOTIFY_STAFF:'01011112222,01033334444',BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',
    ALIGO_API_KEY:'test-key',ALIGO_USER_ID:'test-user',ALIGO_SENDER_KEY:'test-sender-'+crypto.randomUUID(),ALIGO_SENDER:'021234567'};
  await prepareBookings(env);await ensureBookingNotifications(env);
  const at=kstTimestamp(Date.now()-age);
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
    customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id,paid_at,updated_at,laptop_fee,reissued_from)
    VALUES(?,?,'customer-recovery','confirmed','r5','2026-12-04',960,1140,10,'테스트','010-9999-8888','meeting',130000,1,'test','paid','1300001',?,?,?,?)`)
    .run(code,code,at,at,laptop,reissued?'B261204-ORIGINAL':null);
  sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at)
    VALUES(?,'room','노트북 포함 실제 총액',130000,'private-current-payment-token','1300001','paid',?)`).run(code,at);
  return env;
}
const request=({admin=true,site=origin,bookingCode=code}={})=>new Request(origin+'/api/admin/booking-requests',{
  method:'PATCH',headers:{origin:site,'content-type':'application/json',...(admin?{authorization:'Bearer test-only-admin'}:{})},
  body:JSON.stringify({action:'notify-customer',code:bookingCode})});
function mockProvider(t,{approved=true,uncertain=false,onApproval}={}) {
  const sent=[];let checks=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).includes('/template/list/')) {
      checks++;await onApproval?.();
      return Response.json({code:0,list:[{templtCode:BOOKING_TEMPLATES.confirmed.code,inspStatus:'APR',status:'A',
        templtContent:approved?BOOKING_TEMPLATES.confirmed.text:'unapproved change',buttons:BOOKING_TEMPLATES.confirmed.buttons.button}]});
    }
    assert.equal(url,'https://kakaoapi.aligo.in/akv10/alimtalk/send/');
    const form=new URLSearchParams(options.body);sent.push(form);
    if(uncertain)throw Error('provider timed out');
    return Response.json({code:0,info:{mid:'mock-'+sent.length,scnt:1,fcnt:0}});
  });
  return {sent,get checks(){return checks;}};
}
const customerRow=env=>env.sqlite.prepare("SELECT * FROM booking_notifications WHERE code=? AND kind='confirmed' AND recipient='customer'").get(code);

test('explicit recovery sends one old reissued laptop confirmation with the paid total and preserves staff queues and financial records',async t=>{
  const env=await fixture(t),provider=mockProvider(t),template=JSON.stringify(BOOKING_TEMPLATES.confirmed);
  env.sqlite.prepare("INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES(?,'confirmed',0,'staff0','2222','queued')").run(code);
  env.sqlite.prepare("INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES(?,'received',0,'customer','8888','unknown')").run(code);
  const staff=env.sqlite.prepare("SELECT * FROM booking_notifications WHERE recipient='staff0'").get();
  const booking=env.sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code),payment=env.sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(code);
  const response=await onRequestPatch({env,request:request()});assert.equal(response.status,200);
  assert.equal((await response.json()).result.state,'accepted');assert.equal(provider.sent.length,1);
  const form=provider.sent[0];assert.equal(form.get('receiver_1'),'01099998888');assert.equal(form.get('testMode'),'N');
  assert.equal(form.get('tpl_code'),BOOKING_TEMPLATES.confirmed.code);assert.match(form.get('message_1'),/결제금액: 130,000원/);
  assert.match(form.get('message_1'),/5번룸 · 노트북 1대\(10,000원\) 포함/);assert.doesNotMatch(form.get('message_1'),/140,000/);
  assert.match(form.get('message_1'),/2026-12-04 16:00~19:00/);assert.match(form.get('button_1'),/private-current-payment-token/);
  assert.equal(JSON.stringify(BOOKING_TEMPLATES.confirmed),template);
  assert.deepEqual(env.sqlite.prepare("SELECT * FROM booking_notifications WHERE recipient='staff0'").get(),staff);
  assert.deepEqual(env.sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code),booking);
  assert.deepEqual(env.sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(code),payment);
  const again=await onRequestPatch({env,request:request()});assert.equal((await again.json()).result.reason,'existing-delivery');assert.equal(provider.sent.length,1);
  assert.equal(customerRow(env).state,'accepted');
});

test('accepted, uncertain, rejected, test, in-flight and provider-identified customer notices are never retried',async t=>{
  const provider=mockProvider(t);
  for(const [state,id,last4] of [['accepted',null,'8888'],['unknown',null,'8888'],['failed',null,'8888'],['test',null,'8888'],['sending',null,'8888'],['skipped','known-provider-id','8888'],['queued','known-provider-id','8888'],['queued',null,'0000']]) {
    const env=await fixture(t);
    env.sqlite.prepare("INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,message_id) VALUES(?,'confirmed',0,'customer',?,?,?)").run(code,last4,state,id);
    const before=customerRow(env),result=await recoverBookingCustomerNotice(env,code);
    assert.equal(result.reason,'existing-delivery');assert.deepEqual(customerRow(env),before);
  }
  assert.equal(provider.sent.length,0);assert.equal(provider.checks,0);
});

test('only a matching skipped notice with no provider submission may be recovered, and simultaneous requests claim one delivery',async t=>{
  const env=await fixture(t),provider=mockProvider(t);
  env.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,created_at,updated_at)
    VALUES(?,'confirmed',0,'customer','8888','skipped',datetime('now','+9 hours','-7 days'),datetime('now','+9 hours','-7 days'))`).run(code);
  await Promise.all([recoverBookingCustomerNotice(env,code),recoverBookingCustomerNotice(env,code)]);
  assert.equal(provider.sent.length,1);assert.equal(customerRow(env).state,'accepted');
});

test('customer recovery enforces admin origin, live customer settings and exact paid financial state before submitting',async t=>{
  const env=await fixture(t);let calls=0;t.mock.method(globalThis,'fetch',async()=>{calls++;throw Error('unexpected network');});
  assert.equal((await onRequestPatch({env,request:request({admin:false})})).status,401);
  assert.equal((await onRequestPatch({env,request:request({site:'https://other.test'})})).status,403);
  for(const key of ['BOOKING_NOTIFY_LIVE','BOOKING_NOTIFY_CUSTOMER']) {
    env[key]='0';assert.equal((await onRequestPatch({env,request:request()})).status,503);env[key]='1';
  }
  for(const [change,restore] of [
    ["UPDATE booking_payapp_requests SET amount=120000","UPDATE booking_payapp_requests SET amount=130000"],
    ["UPDATE booking_payapp_requests SET refund_amount=1","UPDATE booking_payapp_requests SET refund_amount=0"],
    ["UPDATE booking_requests SET paid_at=NULL","UPDATE booking_requests SET paid_at='2026-11-25 10:00:00'"],
    ["UPDATE booking_requests SET payment_id='old-invoice'","UPDATE booking_requests SET payment_id='1300001'"],
    ["UPDATE booking_requests SET payment_status='refund_pending'","UPDATE booking_requests SET payment_status='paid'"],
    ["UPDATE booking_requests SET phone='invalid'","UPDATE booking_requests SET phone='01099998888'"]
  ]) {
    env.sqlite.exec(change);assert.equal((await onRequestPatch({env,request:request()})).status,409);env.sqlite.exec(restore);
  }
  assert.equal(calls,0);assert.equal(customerRow(env),undefined);
});

test('unapproved templates leave the customer queue untouched and uncertain provider submissions are recorded without retries',async t=>{
  const env=await fixture(t),unapproved=mockProvider(t,{approved:false});
  const response=await onRequestPatch({env,request:request()});assert.equal(response.status,503);assert.equal(customerRow(env),undefined);assert.equal(unapproved.sent.length,0);
  env.ALIGO_SENDER_KEY='another-'+crypto.randomUUID();
  const uncertain=mockProvider(t,{uncertain:true});
  assert.equal((await recoverBookingCustomerNotice(env,code)).state,'unknown');
  assert.equal((await recoverBookingCustomerNotice(env,code)).state,'unknown');assert.equal(uncertain.sent.length,1);
});

test('refunds appearing during template verification prevent a confirmation claim',async t=>{
  const env=await fixture(t),provider=mockProvider(t,{onApproval(){env.sqlite.exec("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=10000");}});
  const result=await recoverBookingCustomerNotice(env,code);assert.equal(result.accepted,0);assert.equal(provider.sent.length,0);assert.equal(customerRow(env),undefined);
});

test('future automatic confirmations include the real total and laptop option for a paid reissued reservation',async t=>{
  const env=await fixture(t,{age:0}),provider=mockProvider(t);env.BOOKING_NOTIFY_STAFF='';
  const result=await runBookingNotifications(env,{code});assert.equal(result.accepted,1);assert.equal(provider.sent.length,1);
  assert.match(provider.sent[0].get('message_1'),/130,000원/);assert.match(provider.sent[0].get('message_1'),/노트북 1대\(10,000원\) 포함/);
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM booking_notifications WHERE kind IN ('received','payment_ready')").get().n,0);
  await runBookingNotifications(env,{code});assert.equal(provider.sent.length,1);
});
