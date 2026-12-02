import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,kstTimestamp} from '../functions/_lib/booking.js';
import {onRequestPatch} from '../functions/api/admin/booking-requests.js';
import {runBookingNotifications,bookingStaffSmsSettings} from '../functions/_lib/booking-notify.js';

const origin='https://example.test',code='B261122-ABCDEFGH12';
async function fixture() {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){let args=[];const statement={
    bind(...values){args=values;return statement;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){return {meta:sqlite.prepare(sql).run(...args)};}
  };return statement;},async batch(statements){const results=[];for(const statement of statements)results.push(await statement.run());return results;}};
  const env={DB,sqlite,ADMIN_KEY:'test-only-admin',BOOKING_NOTIFY_START:kstTimestamp(Date.now()-4*86400000),
    BOOKING_NOTIFY_STAFF:'01011112222,01033334444',BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',
    ALIGO_API_KEY:'test-key',ALIGO_USER_ID:'test-user',ALIGO_SENDER:'021234567'};
  await prepareBookings(env);
  const paidAt=kstTimestamp(Date.now()-2*86400000);
  sqlite.prepare(`INSERT INTO booking_requests (code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
    customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id,paid_at,updated_at)
    VALUES (?,?,'test','confirmed','r5','2026-11-22',960,1140,10,'테스트','01099998888','meeting',120000,1,'test','paid','123',?,?)`)
    .run(code,code,paidAt,paidAt);
  sqlite.prepare(`INSERT INTO booking_payapp_requests (code,kind,label,amount,token,mul_no,status,paid_at)
    VALUES (?,'room','test',120000,'private-test-token','123','paid',?)`).run(code,paidAt);
  return env;
}
const request=({admin=true,site=origin,bookingCode=code}={})=>new Request(origin+'/api/admin/booking-requests',{
  method:'PATCH',headers:{origin:site,'content-type':'application/json',...(admin?{authorization:'Bearer test-only-admin'}:{})},
  body:JSON.stringify({action:'notify-operators',code:bookingCode})
});

test('explicit operator recovery sends only the missing staff SMS for an older paid booking and deduplicates retries',async t=>{
  const env=await fixture(),sends=[];
  t.after(()=>env.sqlite.close());
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://apis.aligo.in/send/');
    const form=new URLSearchParams(options.body);sends.push(form);
    assert.equal(form.get('testmode_yn'),'N');
    return Response.json({result_code:1,msg_id:sends.length,success_cnt:1,error_cnt:0});
  });
  const before=env.sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code);
  const response=await onRequestPatch({env,request:request()});
  assert.equal(response.status,200);
  const result=await response.json();
  assert.equal(result.result.accepted,2);
  assert.equal(result.notices.length,2);
  assert(result.notices.every(notice=>notice.state==='accepted'));
  assert.deepEqual(sends.map(form=>form.get('receiver')).sort(),['01011112222','01033334444']);
  assert(sends.every(form=>form.get('msg').includes('120,000원')));
  assert(sends.every(form=>form.get('msg')==='[소셜팩토리] 5번룸 11/22 16:00~19:00 결제 완료 120,000원 '+code && form.get('msg_type')==='SMS'));
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) AS n FROM booking_notifications WHERE recipient='customer'").get().n,0);
  assert.deepEqual(env.sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code),before);
  assert.equal((await onRequestPatch({env,request:request()})).status,200);
  assert.equal(sends.length,2);
});

test('operator recovery requires same-origin admin authorization, live SMS readiness, and a settled payment',async t=>{
  const env=await fixture();let sends=0;
  t.after(()=>env.sqlite.close());
  t.mock.method(globalThis,'fetch',async()=>{sends++;throw Error('unexpected network');});
  assert.equal((await onRequestPatch({env,request:request({admin:false})})).status,401);
  assert.equal((await onRequestPatch({env,request:request({site:'https://other.test'})})).status,403);
  env.BOOKING_NOTIFY_LIVE='0';
  assert.equal((await onRequestPatch({env,request:request()})).status,503);
  env.BOOKING_NOTIFY_LIVE='1';
  env.sqlite.prepare("UPDATE booking_requests SET payment_status='paid_verifying' WHERE code=?").run(code);
  assert.equal((await onRequestPatch({env,request:request()})).status,409);
  env.sqlite.prepare("UPDATE booking_requests SET payment_status='paid',refund_amount=1 WHERE code=?").run(code);
  assert.equal((await onRequestPatch({env,request:request()})).status,409);
  assert.equal(sends,0);
});

const bytes=text=>[...text].reduce((count,char)=>count+(char.charCodeAt(0)<128?1:2),0);
function captureSms(t) {
  const sends=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://apis.aligo.in/send/');const form=new URLSearchParams(options.body);sends.push(form);
    return Response.json({result_code:1,msg_id:sends.length,success_cnt:1,error_cnt:0});
  });
  return sends;
}
test('staff receive structured choices and original requested quantities without inferring free counts or exposing staff memo',async t=>{
  const env=await fixture(),sends=captureSms(t);t.after(()=>env.sqlite.close());
  const requestNote='마이크 2개, 전신거울 3개 요청\n배치도 확인 부탁드립니다.';
  env.sqlite.prepare(`UPDATE booking_requests SET options_json='["microphone","mirror"]',laptop_fee=10000,amount=130000,
    requests=?,memo='운영자 전용 메모 노트북 99대' WHERE code=?`).run('[선택 옵션] 마이크 대여 · 전신거울 대여\n'+requestNote,code);
  env.sqlite.prepare('UPDATE booking_payapp_requests SET amount=130000 WHERE code=?').run(code);
  const before=env.sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code);
  assert.equal((await onRequestPatch({env,request:request()})).status,200);assert.equal(sends.length,2);
  for(const form of sends) {
    const message=form.get('msg');assert.equal(form.get('msg_type'),'LMS');assert(bytes(message)<=2000);
    assert.match(message,/선택 옵션: 노트북 1대 · 마이크 대여 \(수량: 요청 메모 확인\) · 전신거울 대여 \(수량: 요청 메모 확인\)/);
    assert(message.includes('요청 메모:\n'+requestNote));assert(!message.includes('[선택 옵션]'));
    assert(!message.includes('운영자 전용'));assert(!message.includes('99대'));assert(!message.includes('마이크 대여 × 1'));
    assert(!message.includes('private-test-token'));assert(!message.includes('01099998888'));
  }
  await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
  assert.deepEqual(env.sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code),before);
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM booking_notifications WHERE recipient='customer'").get().n,0);
});

test('missing free quantities are flagged and legacy customer notes are transmitted verbatim without making up choices',async t=>{
  await t.test('selected but quantity not entered',async sub=>{
    const env=await fixture(),sends=captureSms(sub);sub.after(()=>env.sqlite.close());
    env.sqlite.prepare(`UPDATE booking_requests SET options_json='["microphone","mirror"]',requests='[선택 옵션] 마이크 대여 · 전신거울 대여' WHERE code=?`).run(code);
    await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
    assert(sends.every(form=>/마이크 대여 \(수량 미입력\)/.test(form.get('msg')) && /전신거울 대여 \(수량 미입력\)/.test(form.get('msg'))));
    assert(sends.every(form=>!form.get('msg').includes('요청 메모:')));
  });
  await t.test('legacy customer text only',async sub=>{
    const env=await fixture(),sends=captureSms(sub);sub.after(()=>env.sqlite.close());
    env.sqlite.prepare("UPDATE booking_requests SET requests='[선택 옵션] 마이크 2개 요청합니다.',memo='전신거울 99개' WHERE code=?").run(code);
    await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
    assert(sends.every(form=>form.get('msg').includes('요청 메모:\n[선택 옵션] 마이크 2개 요청합니다.') && !form.get('msg').includes('선택 옵션:') && !form.get('msg').includes('99개')));
  });
  await t.test('unrelated prose never becomes an equipment count',async sub=>{
    const env=await fixture(),sends=captureSms(sub);sub.after(()=>env.sqlite.close());
    env.sqlite.prepare(`UPDATE booking_requests SET options_json='["microphone"]',requests='회의에는 8명이 참석합니다.' WHERE code=?`).run(code);
    await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
    assert(sends.every(form=>form.get('msg').includes('마이크 대여 (수량: 요청 메모 확인)') && !form.get('msg').includes('× 8') && !form.get('msg').includes('마이크 1')));
  });
});

test('staff SMS switches at exactly 90 bytes while longer messages use LMS',async t=>{
  const base='[소셜팩토리] 5번룸 11/22 16:00~19:00 결제 완료 120,000원 '+code+'\n요청 메모:\n';
  for(const size of [90,91])await t.test(String(size)+' bytes',async sub=>{
    const env=await fixture(),sends=captureSms(sub);sub.after(()=>env.sqlite.close());
    assert(bytes(base)<90);env.sqlite.prepare('UPDATE booking_requests SET requests=? WHERE code=?').run('x'.repeat(size-bytes(base)),code);
    await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
    for(const form of sends){assert.equal(bytes(form.get('msg')),size);assert.equal(form.get('msg_type'),size===90?'SMS':'LMS');}
  });
});

test('long customer notes retain the complete option section and explicit omission link within the LMS byte limit',async t=>{
  const env=await fixture(),sends=captureSms(t);t.after(()=>env.sqlite.close());
  env.sqlite.prepare(`UPDATE booking_requests SET options_json='["microphone","mirror"]',laptop_fee=10000,amount=130000,requests=? WHERE code=?`)
    .run('[선택 옵션] 마이크 대여 · 전신거울 대여\n'+'긴'.repeat(2000),code);
  env.sqlite.prepare('UPDATE booking_payapp_requests SET amount=130000 WHERE code=?').run(code);
  await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
  for(const form of sends) {
    const text=form.get('msg');assert.equal(form.get('msg_type'),'LMS');assert(bytes(text)<=2000);assert(bytes(text)>=1999);
    assert(text.includes('선택 옵션: 노트북 1대 · 마이크 대여 (수량: 요청 메모 확인) · 전신거울 대여 (수량: 요청 메모 확인)'));
    assert(text.endsWith('[요청 메모 일부 생략]\n전체 요청: https://socialfactory.co.kr/admin#booking'));
  }
});

test('exactly 2000 mixed-text bytes are sent intact while 2001 bytes show a bounded explicit omission',async t=>{
  const base='[소셜팩토리] 5번룸 11/22 16:00~19:00 결제 완료 120,000원 '+code+'\n요청 메모:\n';
  for(const size of [2000,2001])await t.test(String(size)+' bytes',async sub=>{
    const env=await fixture(),sends=captureSms(sub);sub.after(()=>env.sqlite.close());
    const note='가'.repeat(500)+'x'.repeat(size-bytes(base)-1000);
    env.sqlite.prepare('UPDATE booking_requests SET requests=? WHERE code=?').run(note,code);
    await onRequestPatch({env,request:request()});assert.equal(sends.length,2);
    for(const form of sends) {
      const text=form.get('msg');assert.equal(form.get('msg_type'),'LMS');assert(bytes(text)<=2000);
      if(size===2000){assert.equal(bytes(text),2000);assert(text.endsWith(note));assert(!text.includes('일부 생략'));}
      else assert(text.endsWith('[요청 메모 일부 생략]\n전체 요청: https://socialfactory.co.kr/admin#booking'));
    }
  });
});

test('the shared staff configuration retains current recipients, live readiness and the same operator receipt checks',async t=>{
  const env=await fixture();t.after(()=>env.sqlite.close());
  let settings=await bookingStaffSmsSettings(env);assert.equal(settings.ready,true);assert.deepEqual(settings.staff,['01011112222','01033334444']);
  env.BOOKING_NOTIFY_REQUIRE_SMS_TEST='1';assert.equal((await bookingStaffSmsSettings(env)).ready,false);
  for(const [recipient,last4] of [['staff0','2222'],['staff1','4444']])env.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state)
    VALUES('operator-test','sms-test',0,?,?,'accepted')`).run(recipient,last4);
  assert.equal((await bookingStaffSmsSettings(env)).ready,true);
  env.BOOKING_NOTIFY_STAFF='01011112222,01033335555';assert.equal((await bookingStaffSmsSettings(env)).staffReady,false);
  env.BOOKING_NOTIFY_STAFF='01011112222,01033334444';env.BOOKING_NOTIFY_LIVE='0';assert.equal((await bookingStaffSmsSettings(env)).ready,false);
  env.BOOKING_NOTIFY_LIVE='1';env.BOOKING_NOTIFY_START=kstTimestamp(Date.now()+60000);assert.equal((await bookingStaffSmsSettings(env)).ready,false);
});

test('confirmed, partial refund, cancellation and review keep their staff routes and version deduplication with option details',async t=>{
  const env=await fixture(),sends=captureSms(t);t.after(()=>env.sqlite.close());env.BOOKING_NOTIFY_CUSTOMER='0';
  env.sqlite.prepare(`UPDATE booking_requests SET options_json='["microphone"]',requests='마이크 2개',updated_at=? WHERE code=?`).run(kstTimestamp(),code);
  await runBookingNotifications(env,{code});assert.equal(sends.length,2);
  env.sqlite.prepare("UPDATE booking_requests SET payment_status='refund_pending',refund_amount=10000,updated_at=? WHERE code=?").run(kstTimestamp(),code);
  env.sqlite.prepare("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=10000 WHERE code=?").run(code);
  await runBookingNotifications(env,{code});assert.equal(sends.length,4);
  env.sqlite.prepare("UPDATE booking_requests SET status='cancelled',payment_status='refunded',refund_amount=amount,updated_at=? WHERE code=?").run(kstTimestamp(),code);
  env.sqlite.prepare("UPDATE booking_payapp_requests SET status='refunded',refund_amount=amount WHERE code=?").run(code);
  await runBookingNotifications(env,{code});assert.equal(sends.length,6);
  env.sqlite.prepare("UPDATE booking_requests SET status='payment_review',payment_status='review',refund_amount=0,updated_at=? WHERE code=?").run(kstTimestamp(),code);
  env.sqlite.prepare("UPDATE booking_payapp_requests SET status='review',refund_amount=0,provider_state='4' WHERE code=?").run(code);
  await runBookingNotifications(env,{code});assert.equal(sends.length,8);
  for(const [index,label] of ['결제 완료','부분환불','취소','결제 확인필요'].entries())assert(sends.slice(index*2,index*2+2).every(form=>form.get('msg').includes(label)));
  assert(sends.every(form=>form.get('msg').includes('요청 메모:\n마이크 2개') && form.get('msg').includes('마이크 대여 (수량: 요청 메모 확인)')));
  await runBookingNotifications(env,{code});assert.equal(sends.length,8);
  assert.deepEqual(env.sqlite.prepare("SELECT kind,COUNT(*) n FROM booking_notifications WHERE state='accepted' GROUP BY kind ORDER BY kind").all().map(row=>[row.kind,row.n]),[['cancelled',2],['confirmed',2],['partial',2],['review',2]]);
});
