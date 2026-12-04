import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,kstTimestamp} from '../functions/_lib/booking.js';
import {addDaysIso,kstToday} from '../functions/_lib/admin.js';
import {onRequestPatch,onRequestGet} from '../functions/api/admin/booking-requests.js';
import {ensureBookingNotifications,runBookingNotifications} from '../functions/_lib/booking-notify.js';
import {BOOKING_TEMPLATES} from '../functions/_lib/booking-templates.js';

const origin='https://example.test',code='B-DIRECT-TEST',paymentId='123456',amount=220000;
async function fixture(t,{legacy=false}={}) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  if(legacy)sqlite.exec('ALTER TABLE booking_requests DROP COLUMN payment_link_mode');
  let batchTail=Promise.resolve();const hooks={};
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){await hooks.beforeRun?.(sql,args);return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){const task=batchTail.then(async()=>{sqlite.exec('BEGIN');try{const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}});batchTail=task.catch(()=>{});return task;}};
  const env={DB,ADMIN_KEY:'direct-link-admin',SPACECLOUD_SYNC_ENABLED:'true',PAYAPP_SITE_URL:origin,
    BOOKING_NOTIFY_START:kstTimestamp(Date.now()-60000),BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',
    ALIGO_API_KEY:'mock-key',ALIGO_USER_ID:'mock-user',ALIGO_SENDER:'021234567',ALIGO_SENDER_KEY:'mock-sender'};
  const date=addDaysIso(kstToday(),10),url=origin+'/booking-status?code='+code+'&t=private-original-token';
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,
    requests,options_json,amount,consent,notice_version,payment_status,payment_id,payment_url,approved_at,memo)
    VALUES(?,?,'fingerprint','awaiting_payment','r2',?,600,1080,40,'테스트','010-1234-5678','meeting',
      '마이크 2대 요청','["microphone"]',?,1,'test','pending',?,?,?,'운영자 원문 메모')`)
    .run(code,code,date,amount,paymentId,url,kstTimestamp());
  await prepareBookings(env);await ensureBookingNotifications(env);
  sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,pay_url,status,merchant_account,merchant_userid)
    VALUES(?,'room','기존 청구',?,'private-original-token',?,'https://payapp.kr/original-test-invoice','requested','blank','original-seller')`).run(code,amount,paymentId);
  sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,verified_at,created_at,updated_at)
    VALUES(?,'r2',?,600,1080,?,'private-hold-token','blocked',?,?,?)`).run(code,date,'SFWEB:'+code,Date.now(),Date.now(),Date.now());
  const addNotice=(kind,state='queued',version=0,recipient='customer',id=null)=>sqlite.prepare(`INSERT INTO booking_notifications
    (code,kind,version,recipient,last4,state,message_id) VALUES(?,?,?,?,'5678',?,?)`).run(code,kind,version,recipient,state,id);
  const convert=async(extra={},admin=true,site=origin)=>{
    const response=await onRequestPatch({env,request:new Request(origin+'/api/admin/booking-requests',{method:'PATCH',
      headers:{origin:site,'content-type':'application/json',...(admin?{authorization:'Bearer '+env.ADMIN_KEY}:{})},
      body:JSON.stringify({code,action:'direct-payment-link',expected_payment_id:paymentId,expected_amount:amount,...extra})})});
    return {response,body:await response.json()};
  };
  return {sqlite,env,hooks,convert,addNotice,date,url};
}
function mockDelivery(t) {
  const sent=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).includes('/template/list/')) {
      const tpl=options.body.get('tpl_code'),template=Object.values(BOOKING_TEMPLATES).find(item=>item.code===tpl);
      return Response.json({code:0,list:template?[{templtCode:tpl,inspStatus:'APR',status:'A',templtContent:template.text,buttons:template.buttons.button}]:[]});
    }
    assert(String(url).includes('/alimtalk/send/')||String(url)==='https://apis.aligo.in/send/','no payment or external hold requests');
    sent.push({url:String(url),form:new URLSearchParams(options.body)});
    return String(url).includes('/alimtalk/send/')?Response.json({code:0,info:{mid:sent.length,scnt:1,fcnt:0}})
      :Response.json({result_code:1,msg_id:sent.length,success_cnt:1,error_cnt:0});
  });return sent;
}

test('legacy bookings default to automatic mode and reject invalid persisted link modes',async t=>{
  const f=await fixture(t,{legacy:true});
  assert.equal(f.sqlite.prepare('SELECT payment_link_mode FROM booking_requests').get().payment_link_mode,'automatic');
  assert.throws(()=>f.sqlite.exec("UPDATE booking_requests SET payment_link_mode='unknown'"),/CHECK constraint/);
});

test('direct conversion preserves the original invoice, merchant and hold, skips only unsent customer lifecycle notices and is idempotent',async t=>{
  const f=await fixture(t),sent=mockDelivery(t);
  for(const kind of ['received','payment_ready','unpaid_expired'])f.addNotice(kind);
  for(const [index,state] of ['accepted','failed','unknown','test','skipped'].entries())f.addNotice('received',state,index+1,'customer',state==='accepted'?'already-sent':null);
  f.addNotice('confirmed','queued',0,'staff0');
  const provider=f.sqlite.prepare('SELECT * FROM booking_payapp_requests').get(),hold=f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get();
  const old=f.sqlite.prepare('SELECT * FROM booking_requests').get();
  const results=await Promise.all([f.convert(),f.convert()]);assert(results.every(result=>result.response.status===200));
  const current=f.sqlite.prepare('SELECT * FROM booking_requests').get();
  assert.equal(current.payment_link_mode,'direct');assert.equal(current.payment_expires_at,f.date+' 10:00:00');
  for(const field of Object.keys(old).filter(key=>!['payment_link_mode','payment_expires_at','updated_at'].includes(key)))assert.equal(current[field],old[field],field);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_requests').get(),provider);assert.deepEqual(f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get(),hold);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_requests').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_sync_jobs').get().n,0);
  for(const kind of ['received','payment_ready','unpaid_expired'])assert.equal(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE kind=? AND version=0 AND recipient='customer'").get(kind).state,'skipped');
  assert.deepEqual(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE kind='received' AND version>0 ORDER BY version").all().map(row=>row.state),['accepted','failed','unknown','test','skipped']);
  assert.equal(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE recipient='staff0'").get().state,'queued');
  await runBookingNotifications(f.env);assert.equal(sent.length,0);
});

test('conversion requires same-origin admin access and the exact currently active invoice',async t=>{
  const f=await fixture(t);t.mock.method(globalThis,'fetch',async()=>{throw Error('no external request');});
  assert.equal((await f.convert({},false)).response.status,401);assert.equal((await f.convert({},true,'https://other.test')).response.status,403);
  assert.equal((await f.convert({expected_payment_id:''})).response.status,400);
  assert.equal((await f.convert({expected_payment_id:'999'})).response.status,409);
  assert.equal((await f.convert({expected_amount:amount+1})).response.status,409);
  assert.equal(f.sqlite.prepare('SELECT payment_link_mode FROM booking_requests').get().payment_link_mode,'automatic');
});

test('changed, paid, expired, released and uncertain states cannot be converted or revive a cancelled payment',async t=>{
  for(const [status,paymentStatus] of [['requested','unpaid'],['awaiting_payment','sync_pending'],['awaiting_payment','creating'],['awaiting_payment','cancelling'],
    ['awaiting_payment','releasing'],['awaiting_payment','replacing'],['awaiting_payment','paid_verifying'],['awaiting_payment','review'],
    ['expired','cancelled'],['cancelled','cancelled'],['confirmed','paid'],['payment_review','review']]) {
    const f=await fixture(t);f.sqlite.prepare('UPDATE booking_requests SET status=?,payment_status=?').run(status,paymentStatus);
    const before=f.sqlite.prepare('SELECT * FROM booking_requests').get();assert.equal((await f.convert()).response.status,409,status+'/'+paymentStatus);
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_requests').get(),before);
  }
  for(const sql of ["UPDATE booking_payapp_requests SET status='paid'","UPDATE booking_payapp_requests SET status='cancelled'",
    "UPDATE booking_payapp_requests SET status='review'","UPDATE booking_payapp_requests SET amount=1","UPDATE booking_payapp_requests SET paid_at='2026-12-04 12:00:00'",
    'UPDATE booking_payapp_requests SET refund_amount=1',"UPDATE booking_payapp_requests SET mul_no='999'",'UPDATE booking_requests SET refund_amount=1',
    "UPDATE booking_requests SET expiry_requested_at='2026-12-04 12:00:00'","UPDATE spacecloud_blocks SET state='blocking'","UPDATE spacecloud_blocks SET state='released'",
    'UPDATE spacecloud_blocks SET cancel_requested=1','UPDATE spacecloud_blocks SET start_min=660',
    `INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES('${paymentId}','${code}',1)`]) {
    const f=await fixture(t);f.sqlite.exec(sql);assert.equal((await f.convert()).response.status,409,sql);
    assert.equal(f.sqlite.prepare('SELECT payment_link_mode FROM booking_requests').get().payment_link_mode,'automatic');
  }
});

test('an already claimed lifecycle delivery prevents conversion and keeps all delivery evidence unchanged',async t=>{
  const f=await fixture(t);f.addNotice('payment_ready','sending');f.addNotice('received','queued');
  const before=f.sqlite.prepare('SELECT * FROM booking_notifications ORDER BY kind').all();
  assert.equal((await f.convert()).response.status,409);
  assert.equal(f.sqlite.prepare('SELECT payment_link_mode FROM booking_requests').get().payment_link_mode,'automatic');
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_notifications ORDER BY kind').all(),before);
});

test('a conversion that wins after notice selection prevents its later sender claim and sends nothing',async t=>{
  const f=await fixture(t),sent=mockDelivery(t);let converted=false;
  f.hooks.beforeRun=async sql=>{
    if(!converted&&sql.includes("UPDATE booking_notifications SET state='sending'")) {
      converted=true;assert.equal((await f.convert()).response.status,200);
    }
  };
  await runBookingNotifications(f.env);assert.equal(converted,true);assert.equal(sent.length,0);
  assert(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE recipient='customer'").all().every(row=>row.state==='skipped'));
});

test('direct links produce no expiry notice but retain customer confirmation and both operator payment texts exactly once',async t=>{
  const f=await fixture(t),sent=mockDelivery(t);assert.equal((await f.convert()).response.status,200);
  f.env.BOOKING_NOTIFY_STAFF='01011112222,01033334444';
  f.sqlite.prepare("UPDATE booking_requests SET status='confirmed',payment_status='paid',paid_at=?,updated_at=?").run(kstTimestamp(),kstTimestamp());
  f.sqlite.prepare("UPDATE booking_payapp_requests SET status='paid',paid_at=?").run(kstTimestamp());
  await runBookingNotifications(f.env);await runBookingNotifications(f.env);
  assert.equal(sent.length,3);assert.equal(sent.filter(item=>item.url.includes('/alimtalk/send/')).length,1);
  assert.equal(sent.filter(item=>item.url==='https://apis.aligo.in/send/').length,2);
  assert(f.sqlite.prepare('SELECT kind,state FROM booking_notifications').all().every(row=>row.kind==='confirmed'&&row.state==='accepted'));
  // A different unpaid direct booking remains quiet even after proved expiry.
  const expired=await fixture(t);assert.equal((await expired.convert()).response.status,200);
  expired.sqlite.exec("UPDATE booking_requests SET status='expired',payment_status='cancelled'; UPDATE booking_payapp_requests SET status='cancelled'; UPDATE spacecloud_blocks SET state='released'");
  await runBookingNotifications(expired.env);assert.equal(sent.length,3);
  assert.equal(expired.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_notifications').get().n,0);
});

test('a replacement suppresses its original unsent expiry notice without changing accepted or uncertain history',async t=>{
  const f=await fixture(t),sent=mockDelivery(t);
  f.sqlite.exec("UPDATE booking_requests SET status='expired',payment_status='cancelled'; UPDATE booking_payapp_requests SET status='cancelled'; UPDATE spacecloud_blocks SET state='released'");
  f.addNotice('unpaid_expired');f.addNotice('unpaid_expired','accepted',1,'customer','accepted-receipt');f.addNotice('unpaid_expired','unknown',2);
  f.sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,consent,notice_version,reissued_from,payment_status)
    VALUES('B-REPLACEMENT','replacement','test','awaiting_payment','r2',?,600,1080,40,'테스트','01012345678','meeting',220000,1,'test',?,'sync_pending')`).run(f.date,code);
  await runBookingNotifications(f.env);assert.equal(sent.length,0);
  assert.deepEqual(f.sqlite.prepare("SELECT state,message_id FROM booking_notifications WHERE kind='unpaid_expired' ORDER BY version").all().map(row=>[row.state,row.message_id]),
    [['skipped',null],['accepted','accepted-receipt'],['unknown',null]]);
});

test('admin policy exposes only the effective hold duration, including an explicit environment override',async t=>{
  const f=await fixture(t);
  const list=()=>onRequestGet({env:f.env,request:new Request(origin+'/api/admin/booking-requests',{headers:{authorization:'Bearer '+f.env.ADMIN_KEY}})});
  assert.deepEqual((await (await list()).json()).paymentPolicy,{holdMinutes:60});
  f.env.BOOKING_PAYMENT_HOLD_MINUTES='15';assert.deepEqual((await (await list()).json()).paymentPolicy,{holdMinutes:15});
});
