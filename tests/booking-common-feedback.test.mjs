import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {sha256Hex} from '../functions/_lib/auth.js';
import {kstStamp,payappConfig} from '../functions/_lib/payapp.js';
import {prepareBookings,kstTimestamp} from '../functions/_lib/booking.js';
import {onRequestPost as common} from '../functions/api/pay/payapp/sales-feedback.js';
import {onRequestPost as direct} from '../functions/api/booking/payapp-feedback.js';

const now=Date.parse('2026-12-02T12:00:00+09:00'),code='B-COMMON-FALLBACK',origin='https://example.test';
async function fixture(t) {
  t.mock.method(Date,'now',()=>now);
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  let batchTail=Promise.resolve(),failReservation=false,network=0;
  t.mock.method(globalThis,'fetch',async url=>{
    network++;
    assert.equal(new URL(url).hostname,'api.spacecloud.kr','Only mocked public calendar reads are expected');
    return Response.json({year:2026,month:12,days:[{year:2026,month:12,day:4,available:true,
      times:Array.from({length:24},(_,hour)=>({hour,available:true}))}]});
  });
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){if(failReservation&&/INSERT INTO reservations/.test(sql)){failReservation=false;throw Error('transient-db-error');}return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    batch(statements){const task=batchTail.then(async()=>{sqlite.exec('BEGIN');try{const out=[];for(const q of statements)out.push(await q.run());sqlite.exec('COMMIT');return out;}catch(error){sqlite.exec('ROLLBACK');throw error;}});batchTail=task.catch(()=>{});return task;}};
  const env={DB,ADMIN_KEY:'test-admin',PAYAPP_SITE_URL:origin,PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-original',
    PAYAPP_LINKKEY:'test-link',PAYAPP_LINKVAL:'test-value',PAYAPP_REQUESTKEY:'test-request',
    PAYAPP_GU_USERID:'test-new',PAYAPP_GU_LINKKEY:'new-link',PAYAPP_GU_LINKVAL:'new-value',PAYAPP_GU_REQUESTKEY:'new-request'};
  await prepareBookings(env);
  const seedRoom=()=>{
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
      customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id,updated_at)
      VALUES(?,?,'test','awaiting_payment','r3','2026-12-04',600,780,4,'테스트','01012345678','meeting',130000,1,'test','pending','119940001',?)`)
      .run(code,code,kstTimestamp(now));
    sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,merchant_account,merchant_userid)
      VALUES(?,'room','일반 대관 청구',130000,'test-private-current-token','119940001','requested','blank','test-original')`).run(code);
  };
  const signed=async(extra={},account='blank')=>{
    const c=payappConfig(env,account),responsedate=kstStamp();
    return {userid:c.userid,linkkey:c.linkkey,linkval:c.linkval,responsedate,
      hash:await sha256Hex(c.userid+responsedate+c.requestkey),var1:code,var2:'test-private-current-token',
      mul_no:'119940001',price:'130000',pay_state:'4',pay_date:kstStamp(),reqdate:kstStamp(),
      goodname:'소셜팩토리 결제링크',pay_type:'1',feedbacktype:'1',...extra};
  };
  const send=async(handler,fields)=>{
    const tasks=[],request=new Request(origin+'/callback',{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams(fields)});
    const response=await handler({env,request,waitUntil(task){tasks.push(task);}});
    await Promise.allSettled(tasks);return response;
  };
  return {env,sqlite,seedRoom,signed,send,get network(){return network;},failNextReservation(){failReservation=true;},
    booking:()=>sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code),payment:()=>sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(code)};
}

test('a valid common webhook settles a known room invoice when its request-specific callback is missing',async t=>{
  const f=await fixture(t);f.seedRoom();
  const response=await f.send(common,await f.signed());assert.equal(response.status,200);assert.equal(await response.text(),'SUCCESS');
  assert.equal(f.payment().status,'paid');assert.equal(f.booking().status,'confirmed');assert.equal(f.booking().payment_status,'paid');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,1);assert.equal(f.network,0);
});

test('the common webhook records a bundle approval and schedules the existing bundle pipeline without inventing customer details',async t=>{
  const f=await fixture(t),bundleCode='G-COMMON-BUNDLE';
  f.sqlite.prepare('INSERT INTO booking_bundles(code,draft_hash,name,room,total,details,access_token) VALUES(?,?,?,?,?,?,?)')
    .run(bundleCode,'draft','테스트','r3',315000,JSON.stringify({room:'r3',start_min:600,end_min:780,people:4,options:[],sessions:[{date:'2026-12-04',amount:315000}]}),'test-bundle-access');
  f.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,merchant_account,merchant_userid)
    VALUES(?,'room_bundle','일괄 대관 청구',315000,'test-bundle-payment-token','119940002','requested','blank','test-original')`).run(bundleCode);
  const response=await f.send(common,await f.signed({var1:bundleCode,var2:'test-bundle-payment-token',mul_no:'119940002',price:'315000'}));
  assert.equal(response.status,200);assert.equal(await response.text(),'SUCCESS');
  assert.equal(f.sqlite.prepare('SELECT status FROM booking_payapp_requests WHERE code=?').get(bundleCode).status,'paid');
  assert.equal(f.sqlite.prepare('SELECT payer_phone FROM booking_bundles WHERE code=?').get(bundleCode).payer_phone,null);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_bundle_notifications').get().n,0);
  assert.equal(f.network,1); // Existing downstream pipeline rechecks the public calendar.
});

test('request-specific and common callbacks share idempotent approval, partial refund, full refund and late-approval handling',async t=>{
  const f=await fixture(t);f.seedRoom();const paid=await f.signed();
  await Promise.all([f.send(common,paid),f.send(direct,{...paid,feedbacktype:'0'})]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);assert.equal(f.booking().status,'confirmed');
  const partial=await f.signed({pay_state:'70',mul_no:'119940003',orig_mul_no:'119940001',price:'10000',orig_price:'130000'});
  assert.equal((await f.send(common,partial)).status,200);assert.equal((await f.send(direct,partial)).status,200);
  assert.equal(f.payment().refund_amount,10000);assert.equal(f.booking().refund_amount,10000);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_payapp_refunds').get().n,1);
  assert.equal((await f.send(common,await f.signed({pay_state:'64'}))).status,200);
  assert.equal(f.booking().status,'cancelled');assert.equal(f.payment().status,'refunded');assert.equal(f.payment().refund_amount,130000);
  await f.send(direct,paid);await f.send(common,paid);
  assert.equal(f.payment().status,'refunded');assert.equal(f.booking().status,'cancelled');assert.equal(f.network,0);
});

test('signed partial refunds match the original paid invoice when custom fields are absent',async t=>{
  const f=await fixture(t);f.seedRoom();
  assert.equal((await f.send(direct,await f.signed())).status,200);
  f.sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r3','2026-12-04',600,780,?,?,'blocked',?,?)`).run(code,'SFWEB:'+code,'test-block-token',now,now);
  const partial=await f.signed({pay_state:'71',mul_no:'119940005',orig_mul_no:'119940001',price:'20000',orig_price:'130000'});
  delete partial.var1;
  delete partial.var2;
  const results=await Promise.all([
    f.send(direct,{...partial,feedbacktype:'0'}),
    f.send(common,{...partial,feedbacktype:'1'}),
    f.send(common,{...partial,feedbacktype:'1',var1:code})
  ]);
  for(const response of results)assert.equal(await response.text(),'SUCCESS');
  assert.equal(f.payment().status,'partial_refund');
  assert.equal(f.payment().refund_amount,20000);
  assert.equal(f.booking().status,'confirmed');
  assert.equal(f.booking().refund_amount,20000);
  assert.equal(f.sqlite.prepare('SELECT amount-refund_amount net FROM reservations WHERE code=?').get(code).net,110000);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_payapp_refunds').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales_refunds').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT state FROM spacecloud_blocks WHERE code=?').get(code).state,'blocked');
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_sync_jobs WHERE action='release'").get().n,0);
  assert.equal(f.network,0);
});

test('a later notice safely acknowledges a refund already entered from the provider statement',async t=>{
  const f=await fixture(t);f.seedRoom();await f.send(direct,await f.signed());
  f.sqlite.prepare('INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES(?,?,?)').run('119940005',code,45000);
  f.sqlite.prepare("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=45000 WHERE code=?").run(code);
  f.sqlite.prepare("UPDATE booking_requests SET payment_status='refund_pending',refund_amount=45000 WHERE code=?").run(code);
  f.sqlite.prepare("UPDATE reservations SET pay_status='refunded',refund_amount=45000 WHERE code=?").run(code);
  const partial=await f.signed({pay_state:'70',var1:'',var2:'',mul_no:'119940005',orig_mul_no:'119940001',price:'45000',orig_price:'130000'});
  assert.equal(await (await f.send(common,partial)).text(),'SUCCESS');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_payapp_refunds').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT amount-refund_amount net FROM reservations WHERE code=?').get(code).net,85000);
});

test('inconsistent partial refunds do not enter the booking or common sales ledgers',async t=>{
  const f=await fixture(t);f.seedRoom();await f.send(direct,await f.signed());
  const partial={pay_state:'71',var1:'',var2:'',mul_no:'119940005',orig_mul_no:'119940001',price:'20000',orig_price:'130000'};
  for(const override of [
    {var1:code,var2:'wrong-token'}, {var2:'wrong-token'}, {var1:'WRONG-BOOKING'},
    {orig_price:'129999'}, {mul_no:'119940001'}, {mul_no:'0119940001'}, {mul_no:'wrong-id'}, {price:'0'}, {price:'130001'}
  ]) {
    const fields=await f.signed({...partial,...override});
    assert.equal((await f.send(direct,fields)).status,403);
    assert(!((await f.send(common,fields)).ok));
  }
  const wrongMerchant=await f.signed(partial,'gu');
  assert.equal((await f.send(direct,wrongMerchant)).status,403);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_payapp_refunds').get().n,0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales_refunds').get().n,0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,0);
  assert.equal(f.payment().refund_amount,0);
  assert.equal(await (await f.send(common,await f.signed(partial))).text(),'SUCCESS');
  assert.equal(f.payment().refund_amount,20000);
});

test('missing custom fields cannot acknowledge approvals, full refunds, unpaid or archived invoices',async t=>{
  const f=await fixture(t);f.seedRoom();
  assert.equal((await f.send(direct,await f.signed({var1:'',var2:''}))).status,403);
  const partial=await f.signed({pay_state:'70',var1:'',var2:'',mul_no:'119940005',orig_mul_no:'119940001',price:'20000',orig_price:'130000'});
  assert.equal((await f.send(direct,partial)).status,403);
  assert.equal((await f.send(common,partial)).status,403);
  await f.send(direct,await f.signed());
  assert.equal((await f.send(direct,await f.signed({pay_state:'64',var1:'',var2:''}))).status,403);
  f.sqlite.prepare('UPDATE booking_payapp_requests SET replaced_for=? WHERE code=?').run('ORIGINAL-BOOKING',code);
  assert.equal((await f.send(direct,partial)).status,403);
  assert.equal((await f.send(common,partial)).status,403);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_payapp_refunds').get().n,0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,0);
  assert.equal(f.booking().status,'confirmed');
});

test('a common approval still requires fresh external verification before confirming a synchronized room',async t=>{
  const f=await fixture(t);f.seedRoom();
  f.env.SPACECLOUD_SYNC_ENABLED='true';f.env.SPACECLOUD_WORKER_TOKEN='test-worker-token-more-than-thirty-two-characters';
  f.sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r3','2026-12-04',600,780,?,?,'blocked',?,?)`).run(code,'SFWEB:'+code,'test-block-token',now,now);
  const response=await f.send(common,await f.signed());assert.equal(response.status,200);
  assert.equal(f.payment().status,'paid');assert.equal(f.booking().status,'awaiting_payment');assert.equal(f.booking().payment_status,'paid_verifying');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_sync_jobs WHERE booking_code=? AND action='verify'").get(code).n,1);
});

test('unknown, incorrect-token and foreign-merchant common notifications remain sales-only',async t=>{
  const f=await fixture(t);f.seedRoom();const before=f.booking();
  for(const [extra,account] of [
    [{var1:'OTHER-SITE',var2:'other-site-private-token',mul_no:'119940010'},'blank'],
    [{var2:'incorrect-token',mul_no:'119940011'},'blank'],
    [{mul_no:'119940001'},'gu']
  ])assert.equal((await f.send(common,await f.signed(extra,account))).status,200);
  assert.deepEqual(f.booking(),before);assert.equal(f.payment().status,'requested');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,3);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);assert.equal(f.network,0);
});

test('known common receipts in sales-only states retain SUCCESS without changing an invoice or scheduling notices',async t=>{
  const f=await fixture(t);f.seedRoom();const before=f.booking();
  for(const pay_state of ['16','31']){
    const response=await f.send(common,await f.signed({pay_state}));
    assert.equal(response.status,200);assert.equal(await response.text(),'SUCCESS');
    assert.deepEqual(f.booking(),before);assert.equal(f.payment().status,'requested');
  }
  assert.equal(f.sqlite.prepare('SELECT state FROM payapp_sales').get().state,'cancelled');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='booking_notifications'").get().n,0);assert.equal(f.network,0);
});

test('a matching code and token never bypass merchant, original transaction or amount validation',async t=>{
  for(const extra of [{price:'130001'},{mul_no:'999999999'}]) {
    const f=await fixture(t);f.seedRoom();const before=f.booking();
    const response=await f.send(common,await f.signed(extra));assert.equal(response.status,403);
    assert.deepEqual(f.booking(),before);assert.equal(f.payment().status,'requested');
    // The authenticated common sales receipt is retained even if booking reconciliation fails.
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,1);
  }
});

test('a transient known-invoice failure returns a retryable HTTP failure and a repeated common notification completes it once',async t=>{
  const f=await fixture(t);f.seedRoom();f.failNextReservation();const paid=await f.signed();
  const failed=await f.send(common,paid);assert.equal(failed.status,503);assert.equal(await failed.text(),'FAIL');
  assert.equal(f.payment().status,'requested');assert.equal(f.booking().payment_status,'pending');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,1);
  const retry=await f.send(common,paid);assert.equal(retry.status,200);assert.equal(f.payment().status,'paid');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
});

test('an archived laptop invoice callback only updates its original invoice and cannot replace the current booking payment',async t=>{
  const f=await fixture(t);f.seedRoom();f.sqlite.prepare('UPDATE booking_requests SET laptop_fee=10000 WHERE code=?').run(code);
  f.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,replaced_for,merchant_account,merchant_userid)
    VALUES('VOID-119940099','room','교체 전 청구',120000,'old-private-token','119940099','cancelled',?,'blank','test-original')`).run(code);
  const before=f.booking(),response=await f.send(common,await f.signed({var2:'old-private-token',mul_no:'119940099',price:'120000'}));
  assert.equal(response.status,200);assert.deepEqual(f.booking(),before);assert.equal(f.payment().status,'requested');
  assert.equal(f.sqlite.prepare("SELECT status FROM booking_payapp_requests WHERE code='VOID-119940099'").get().status,'review');
});

test('invalid signatures, stale timestamps and duplicate fields never enter either booking processor',async t=>{
  const f=await fixture(t);f.seedRoom();const before=f.booking();
  assert.equal((await f.send(common,await f.signed({hash:'invalid'}))).status,403);
  const c=payappConfig(f.env,'blank'),old=kstStamp(now-16*60000);
  assert.equal((await f.send(common,await f.signed({responsedate:old,hash:await sha256Hex(c.userid+old+c.requestkey)}))).status,403);
  const fields=await f.signed(),body=new URLSearchParams(fields);body.append('price','130000');
  for(const handler of [common,direct]) {
    const response=await handler({env:f.env,request:new Request(origin+'/callback',{method:'POST',body})});assert.equal(response.status,400);
  }
  assert.deepEqual(f.booking(),before);assert.equal(f.payment().status,'requested');assert.equal(f.network,0);
});

test('a valid unrelated common receipt works before the regular booking table exists',async t=>{
  const f=await fixture(t);f.sqlite.exec('DROP TABLE booking_requests');
  const response=await f.send(common,await f.signed({var1:'OTHER-SITE',var2:'other-token'}));assert.equal(response.status,200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM payapp_sales').get().n,1);
  assert.equal(f.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='booking_requests'").get(),undefined);assert.equal(f.network,0);
});
