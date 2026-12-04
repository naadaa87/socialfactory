import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings} from '../functions/_lib/booking.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';
import {sendBookingRecoveryApology} from '../functions/_lib/booking-recovery-notice.js';

const code='B-RECOVERY-TEST',expected={expectedPaymentId:'1234567',expectedAmount:60000};
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  let beforeRun=null,beforeRead=null;
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){beforeRead?.(sql);return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){beforeRun?.(sql);return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){sqlite.exec('BEGIN');try{const out=[];for(const q of statements)out.push(await q.run());sqlite.exec('COMMIT');return out;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const env={DB,BOOKING_NOTIFY_LIVE:'1',BOOKING_NOTIFY_CUSTOMER:'1',PAYAPP_SITE_URL:'https://example.test',
    ALIGO_API_KEY:'PRIVATE-SMS-KEY',ALIGO_USER_ID:'test-sender',ALIGO_SENDER:'021234567'};
  await prepareBookings(env);await ensureBookingNotifications(env);
  const url='https://example.test/booking-status?code='+code+'&t=PRIVATE-CHECKOUT-TOKEN';
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,
    purpose,requests,amount,consent,notice_version,payment_status,payment_id,payment_url,payment_link_mode,payment_expires_at)
    VALUES(?,?,'test','awaiting_payment','r1','2099-12-05',1020,1140,22,'이혜미','010-5822-2665','meeting','UNTRUSTED-MEMO',60000,1,'test','pending','1234567',?,'direct','2099-12-05 17:00:00')`).run(code,code,url);
  sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,pay_url,status,merchant_account,merchant_userid)
    VALUES(?,'room','대관',60000,'PRIVATE-CHECKOUT-TOKEN','1234567','https://payapp.kr/current','requested','gu','test-merchant')`).run(code);
  sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r1','2099-12-05',1020,1140,?,'PRIVATE-BLOCK-TOKEN','blocked',1,2)`).run(code,'SFWEB:'+code);
  sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,message_id)
    VALUES(?,'received',0,'customer','2665','accepted','old-receipt')`).run(code);
  return {env,sqlite,url,notice:()=>sqlite.prepare("SELECT * FROM booking_notifications WHERE code=? AND kind='recovery_link'").get(code),
    onRun:callback=>beforeRun=callback,onRead:callback=>beforeRead=callback};
}
function provider(t,{uncertain=false,rejected=false,onSend}={}) {
  const sent=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://apis.aligo.in/send/');const form=new URLSearchParams(options.body);sent.push(form);await onSend?.();
    if(uncertain)throw Error('network timeout');
    return Response.json(rejected?{result_code:-101}:{result_code:1,msg_id:'test-message-'+sent.length,success_cnt:1,error_cnt:0});
  });return sent;
}

test('one explicit fixed apology and existing checkout link go only to the stored payer while booking, invoices and prior notices stay unchanged',async t=>{
  const f=await fixture(t),sent=provider(t),before={booking:f.sqlite.prepare('SELECT * FROM booking_requests').all(),payment:f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all(),hold:f.sqlite.prepare('SELECT * FROM spacecloud_blocks').all(),received:f.sqlite.prepare("SELECT * FROM booking_notifications WHERE kind='received'").all()};
  const result=await sendBookingRecoveryApology(f.env,code,{...expected,phone:'01011112222',message:'arbitrary message',url:'https://evil.test'});
  assert.equal(result.state,'accepted');assert.equal(result.last4,'2665');assert.equal(sent.length,1);
  const form=sent[0];assert.equal(form.get('receiver'),'01058222665');assert.equal(form.get('msg_type'),'LMS');assert.equal(form.get('testmode_yn'),'N');
  const text=form.get('msg');for(const value of ['이혜미 님','불편을 드려 죄송합니다','다시 신청하실 필요 없이','60000'.replace('60000','60,000'),'17:00~19:00','1번룸',f.url])assert(text.includes(value));
  for(const value of ['UNTRUSTED-MEMO','arbitrary message','evil.test','PRIVATE-SMS-KEY'])assert(!text.includes(value));
  assert(!JSON.stringify(result).includes('01058222665'));assert(!JSON.stringify(result).includes('PRIVATE-CHECKOUT-TOKEN'));
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_requests').all(),before.booking);assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all(),before.payment);assert.deepEqual(f.sqlite.prepare('SELECT * FROM spacecloud_blocks').all(),before.hold);assert.deepEqual(f.sqlite.prepare("SELECT * FROM booking_notifications WHERE kind='received'").all(),before.received);
  assert.equal((await sendBookingRecoveryApology(f.env,code,expected)).reason,'existing-delivery');assert.equal(sent.length,1);
});

test('accepted, in-flight, uncertain, rejected and even unsent existing apology records cannot be retried automatically',async t=>{
  const sent=provider(t);
  for(const state of ['accepted','sending','unknown','failed','test','skipped','queued'])await t.test(state,async sub=>{
    const f=await fixture(sub);f.sqlite.prepare("INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES(?,'recovery_link',0,'customer','9999',?)").run(code,state);
    const before=f.notice(),result=await sendBookingRecoveryApology(f.env,code,expected);assert.equal(result.state,state);assert.equal(result.reason,'existing-delivery');assert.deepEqual(f.notice(),before);
  });assert.equal(sent.length,0);
});

test('simultaneous explicit requests claim exactly one provider submission',async t=>{
  const f=await fixture(t),sent=provider(t),results=await Promise.all([sendBookingRecoveryApology(f.env,code,expected),sendBookingRecoveryApology(f.env,code,expected)]);
  assert.equal(sent.length,1);assert.equal(f.notice().state,'accepted');assert(results.every(row=>['sending','accepted'].includes(row.state)));
});

test('only the matching direct, current, unpaid and unrefunded room invoice with its exact owned hold can be sent',async t=>{
  const sent=provider(t);
  for(const sql of ["UPDATE booking_requests SET payment_link_mode='automatic'","UPDATE booking_requests SET payment_status='review'","UPDATE booking_requests SET status='confirmed',payment_status='paid',paid_at='2026-12-04 12:00:00'","UPDATE booking_requests SET refund_amount=1","UPDATE booking_requests SET expiry_requested_at='2026-12-04 12:00:00'","UPDATE booking_requests SET payment_expires_at='2000-01-01 00:00:00'","UPDATE booking_payapp_requests SET status='paid'","UPDATE booking_payapp_requests SET amount=60001","UPDATE booking_payapp_requests SET token='changed'","UPDATE booking_payapp_requests SET pay_url='http://evil.test'","UPDATE spacecloud_blocks SET state='review'","UPDATE spacecloud_blocks SET room='r2'","UPDATE spacecloud_blocks SET cancel_requested=1","INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES('1234568','B-RECOVERY-TEST',1)","INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES('B-RECOVERY-TEST','payment_ready',0,'customer','2665','sending')"])await t.test(sql,async sub=>{
    const f=await fixture(sub);f.sqlite.exec(sql);await assert.rejects(sendBookingRecoveryApology(f.env,code,expected));assert.equal(f.notice(),undefined);
  });assert.equal(sent.length,0);
});

test('provider timeouts and rejections retain attempted-delivery evidence and never cause another send',async t=>{
  for(const uncertain of [true,false])await t.test(uncertain?'uncertain':'rejected',async sub=>{
    const f=await fixture(sub),sent=provider(sub,{uncertain,rejected:!uncertain});const result=await sendBookingRecoveryApology(f.env,code,expected);
    assert.equal(result.state,uncertain?'unknown':'failed');await sendBookingRecoveryApology(f.env,code,expected);assert.equal(sent.length,1);
  });
});

test('a paid callback winning just before the atomic notice claim prevents any send',async t=>{
  const f=await fixture(t),sent=provider(t);f.onRun(sql=>{if(sql.startsWith('INSERT OR IGNORE INTO booking_notifications')){f.onRun(null);f.sqlite.exec("UPDATE booking_requests SET status='confirmed',payment_status='paid',paid_at='2026-12-04 12:00:00'; UPDATE booking_payapp_requests SET status='paid',paid_at='2026-12-04 12:00:00';");}});
  await assert.rejects(sendBookingRecoveryApology(f.env,code,expected),error=>error.code==='recovery-notice-state');assert.equal(sent.length,0);assert.equal(f.notice(),undefined);
});

test('payer changes after claiming are skipped and a receipt persistence failure stays sending rather than becoming retryable',async t=>{
  await t.test('payer changed',async sub=>{
    const f=await fixture(sub),sent=provider(sub);let reads=0;f.onRead(sql=>{if(sql.startsWith('SELECT b.*')&&++reads===2)f.sqlite.exec("UPDATE booking_requests SET phone='01011112222'");});
    assert.equal((await sendBookingRecoveryApology(f.env,code,expected)).state,'skipped');assert.equal(sent.length,0);
  });
  await t.test('receipt persistence failed',async sub=>{
    const f=await fixture(sub),sent=provider(sub);f.onRun(sql=>{if(sql.startsWith('UPDATE booking_notifications SET state='))throw Error('receipt write failed');});
    await assert.rejects(sendBookingRecoveryApology(f.env,code,expected));assert.equal(f.notice().state,'sending');assert.equal((await sendBookingRecoveryApology(f.env,code,expected)).state,'sending');assert.equal(sent.length,1);
  });
});
