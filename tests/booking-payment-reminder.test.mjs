import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings} from '../functions/_lib/booking.js';
import {BOOKING_TEMPLATES} from '../functions/_lib/booking-templates.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';
import {onRequestGet,onRequestPatch} from '../functions/api/admin/booking-requests.js';

const code='B-REISSUE-TEST',origin='https://socialfactory.co.kr';
const token='PRIVATE-CHECKOUT-TOKEN',paymentId='1234567',amount=105000;
const paymentUrl=origin+'/booking-status?code='+code+'&t='+token;
const template=BOOKING_TEMPLATES.payment_ready;
const noticeKinds=['payment_reminder_kakao','payment_reminder_sms'];

async function fixture(t,{approved=false,uncertain=false,afterTemplate,afterClaim}={}) {
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){const meta=sqlite.prepare(sql).run(...args);
      if(Number(meta.changes) && sql.startsWith('INSERT OR IGNORE INTO booking_notifications'))afterClaim?.(sqlite);
      return {meta};}};return q;},async batch(queries){return Promise.all(queries.map(q=>q.run()));}};
  const env={DB,ADMIN_KEY:'test-admin',BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',
    ALIGO_API_KEY:'key',ALIGO_USER_ID:'user',ALIGO_SENDER:'021234567',ALIGO_SENDER_KEY:t.name,PAYAPP_SITE_URL:origin};
  await prepareBookings(env);await ensureBookingNotifications(env);
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,
    purpose,amount,consent,notice_version,payment_status,payment_id,payment_url,payment_expires_at,reissued_from)
    VALUES(?,?,'fixture','awaiting_payment','r1','2099-12-20',810,1020,30,'고객','010-1111-2222','education',?,1,'fixture','pending',?,?,'2099-12-20 13:30:00','B-OLD-FIXTURE')`)
    .run(code,code,amount,paymentId,paymentUrl);
  sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,pay_url,status)
    VALUES(?,'room','대관',?,?,?,'https://payapp.kr/current','requested')`).run(code,amount,token,paymentId);
  sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r1','2099-12-20',780,1020,?,'PRIVATE-HOLD-TOKEN','blocked',1,1)`).run(code,'SFWEB:'+code);
  const sends=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const form=new URLSearchParams(options.body);
    if(url==='https://kakaoapi.aligo.in/akv10/template/list/'){
      afterTemplate?.(sqlite);
      return Response.json({code:0,list:[{templtCode:template.code,inspStatus:approved?'APR':'REJ',status:'R',
        templtContent:template.text,buttons:template.buttons.button}]});
    }
    if(!['https://kakaoapi.aligo.in/akv10/alimtalk/send/','https://apis.aligo.in/send/'].includes(url))throw Error('Unexpected external URL');
    sends.push({url,form});
    if(uncertain)throw Error('timeout');
    return Response.json(url.includes('kakaoapi')?{code:0,info:{mid:'kakao-id',scnt:1,fcnt:0}}:
      {result_code:1,msg_id:'sms-id',success_cnt:1,error_cnt:0});
  });
  const patch=async({admin=true,site=origin,expected=paymentId,price=amount}={})=>{
    const response=await onRequestPatch({env,request:new Request(origin+'/api/admin/booking-requests',{method:'PATCH',
      headers:{origin:site,'content-type':'application/json',...(admin?{authorization:'Bearer '+env.ADMIN_KEY}:{})},
      body:JSON.stringify({action:'notify-payment',code,expected_amount:price,expected_payment_id:expected,phone:'01099999999'})})});
    return [response.status,await response.json()];
  };
  const list=async()=>{const r=await onRequestGet({env,request:new Request(origin+'/api/admin/booking-requests',{headers:{authorization:'Bearer '+env.ADMIN_KEY}})});assert.equal(r.status,200);return r.json();};
  return {env,sqlite,patch,list,sends,notices:()=>sqlite.prepare('SELECT kind,version,state,last4,message_id FROM booking_notifications').all()};
}

test('a live reissued invoice accepts one same-origin admin Alimtalk and records it in the reservation and notice history',async t=>{
  const f=await fixture(t,{approved:true});
  assert.equal((await f.list()).results[0].can_send_payment_reminder,true);
  assert.equal((await f.patch({admin:false}))[0],401);
  assert.equal((await f.patch({site:'https://other.test'}))[0],403);
  assert.equal((await f.patch({expected:'7654321'}))[0],409);
  assert.equal(f.sends.length,0);
  const results=await Promise.all([f.patch(),f.patch()]);
  assert(results.every(([status,{result}])=>status===200 && result.channel==='alimtalk' && ['accepted','sending'].includes(result.state)));
  assert.equal(f.sends.length,1);
  const {form}=f.sends[0];
  assert.equal(form.get('receiver_1'),'01011112222');
  assert.equal(form.get('tpl_code'),template.code);assert.equal(form.get('testMode'),'N');
  for(const value of ['105,000원','2099-12-20 13:30','13:30~17:00'])assert(form.get('message_1').includes(value));
  assert.equal(JSON.parse(form.get('button_1')).button[0].linkMo,paymentUrl);
  const listed=await f.list();
  assert.equal(listed.results[0].can_send_payment_reminder,false);
  for(const notice of [listed.results[0].notifications[0],listed.recentNotifications[0]])
    assert.deepEqual([notice.kind,notice.state,notice.last4],[noticeKinds[0],'accepted','2222']);
});

test('a direct extension uses one LMS when the payment template is not approved; a laptop replacement can send its new amount and link once',async t=>{
  const f=await fixture(t);
  f.sqlite.exec("UPDATE booking_requests SET reissued_from=NULL,payment_link_mode='direct'");
  assert.equal((await f.patch())[1].result.channel,'sms');
  assert.equal(f.sends[0].form.get('msg_type'),'LMS');
  assert(f.sends[0].form.get('msg').includes(paymentUrl));
  const nextId='2234567',nextToken='NEW-CHECKOUT-KEY',nextUrl=paymentUrl.replace(token,nextToken);
  f.sqlite.prepare('UPDATE booking_requests SET laptop_fee=10000,amount=?,payment_id=?,payment_url=?').run(115000,nextId,nextUrl);
  f.sqlite.prepare('UPDATE booking_payapp_requests SET amount=?,mul_no=?,token=?').run(115000,nextId,nextToken);
  assert.equal((await f.list()).results[0].can_send_payment_reminder,true);
  assert.equal((await f.patch())[0],409);
  await f.patch({expected:nextId,price:115000});
  await f.patch({expected:nextId,price:115000});
  assert.equal(f.sends.length,2);assert(f.sends[1].form.get('msg').includes(nextUrl));assert(f.sends[1].form.get('msg').includes('115,000원'));
  assert.deepEqual(f.notices().map(n=>[n.version,n.state]),[[0,'accepted'],[1,'accepted']]);
});

test('deadlines, cancelled or collected invoices, lost holds, and ordinary automatic bookings cannot send',async t=>{
  for(const sql of [
    "UPDATE booking_requests SET payment_expires_at='2000-01-01 13:30:00'",
    "UPDATE booking_requests SET expiry_requested_at=datetime('now')",
    "UPDATE booking_payapp_requests SET status='cancelled'",
    "UPDATE booking_payapp_requests SET status='paid'",
    "UPDATE spacecloud_blocks SET state='released'",
    "UPDATE booking_requests SET reissued_from=NULL"
  ])await t.test(sql,async sub=>{
    const f=await fixture(sub);f.sqlite.exec(sql);
    assert.equal((await f.list()).results[0].can_send_payment_reminder,false);
    assert.equal((await f.patch())[0],409);
    assert.equal(f.sends.length,0);assert.deepEqual(f.notices(),[]);
  });
});

test('a payment recorded before or immediately after the claim suppresses the reminder',async t=>{
  const markPaid=sqlite=>sqlite.exec("UPDATE booking_payapp_requests SET status='paid'");
  for(const [hook,status] of [['afterTemplate',409],['afterClaim',200]])await t.test(hook,async sub=>{
    const f=await fixture(sub,{approved:true,[hook]:markPaid});
    const response=await f.patch();
    assert.equal(response[0],status);assert.equal(f.sends.length,0);
    assert.deepEqual(f.notices().map(n=>n.state),hook==='afterTemplate'?[]:['skipped']);
  });
});

test('an uncertain Alimtalk submission stays visible and never triggers an extra LMS or retry',async t=>{
  const f=await fixture(t,{approved:true,uncertain:true});
  for(let n=0;n<2;n++)assert.deepEqual((await f.patch())[1].result,{channel:'alimtalk',state:'unknown'});
  assert.equal(f.sends.length,1);assert.equal(f.notices()[0].state,'unknown');
});
