import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,getBooking,kstTimestamp} from '../functions/_lib/booking.js';
import {bookingPaymentHoldMinutes,bookingPaymentDeadline,bookingPaymentOpen,sweepUnpaidBookings,cancelBookingRequest,onSyncCompleted,reissueExpiredBooking} from '../functions/_lib/booking-checkout.js';

const initial=Date.parse('2026-12-04T12:00:00+09:00'),code='B-PAYMENT-WINDOW-TEST';
async function fixture(t,{synchronized=true,holdMinutes,allowIssue=false}={}) {
  let clock=initial,tail=Promise.resolve(),onSelected=null,onClaim=null;
  t.mock.method(Date,'now',()=>clock);
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const statement={bind(...values){args=values;return statement;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){const results=sqlite.prepare(sql).all(...args);if(onSelected&&sql.includes('SELECT b.code FROM booking_requests b LEFT JOIN spacecloud_blocks')){const action=onSelected;onSelected=null;action();}return {results};},
    async run(){if(onClaim&&sql.includes("UPDATE booking_requests SET payment_status='cancelling'")){const action=onClaim;onClaim=null;action();}return {meta:sqlite.prepare(sql).run(...args)};}};return statement;},
    batch(statements){const task=tail.then(async()=>{sqlite.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,SPACECLOUD_SYNC_ENABLED:synchronized?'true':'false',SPACECLOUD_WORKER_TOKEN:'test-worker-token-more-than-thirty-two-characters',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'test-admin-token-more-than-thirty-two-characters',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-merchant',PAYAPP_LINKKEY:'test-link',PAYAPP_LINKVAL:'test-value',PAYAPP_REQUESTKEY:'test-request',PAYAPP_SITE_URL:'https://example.test',
    ...(holdMinutes===undefined?{}:{BOOKING_PAYMENT_HOLD_MINUTES:String(holdMinutes)})};
  await prepareBookings(env);const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url==='https://runner.example.workers.dev/status') {
      assert(allowIssue);return Response.json({ok:true,enabled:true,allow_writes:true,login_saved:true,public_login_saved:true,
        runner:{busy:false,review:false},budget:{utc_day:new Date(clock).toISOString().slice(0,10),utc_month:new Date(clock).toISOString().slice(0,7),
          daily_limit_ms:2700000,daily_reserved_ms:0,monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
    }
    assert.equal(url,'https://api.payapp.kr/oapi/v2');const form=new URLSearchParams(options.body);calls.push(form);
    if(form.get('cmd')==='payrequest'){assert(allowIssue);return new Response('state=1&mul_no=123456&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-payment');}
    assert.equal(form.get('cmd'),'paycancel');assert.equal(form.get('cancelmode'),'ready');return new Response('state=1');
  });
  const seed=({age=0,mode='automatic',status='awaiting_payment',paymentStatus='pending',providerStatus='requested',paidAt=null,expiry=null,reissued=false,date='2026-12-22',start=600}={})=>{
    const created=kstTimestamp(clock-age*60000);
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
      customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id,paid_at,approved_at,created_at,updated_at,payment_expires_at,payment_link_mode,reissued_from)
      VALUES(?,?,'test',?,'r2',?,?,?,40,'테스트','01012345678','meeting',220000,1,'test',?,?,?,?,?,?,?,?,?)`)
      .run(code,code,status,date,start,start+480,paymentStatus,paymentStatus==='sync_pending'?null:'123456',paidAt,paymentStatus==='sync_pending'?null:created,created,created,expiry,mode,reissued?'B-OLD-EXPIRED':null);
    if(paymentStatus!=='sync_pending')sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at,merchant_userid)
      VALUES(?,'room','테스트 청구',220000,'private-provider-token','123456',?,?,'test-merchant')`).run(code,providerStatus,paidAt);
    if(synchronized)sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at,verified_at)
      VALUES(?,'r2',?,?,?,?,'private-block-token',?,?,?,?)`).run(code,date,start,start+480,'SFWEB:'+code,paymentStatus==='sync_pending'?'pending':'blocked',clock,clock,clock);
    if(synchronized)sqlite.prepare('UPDATE spacecloud_blocks SET receipt_json=? WHERE code=?').run(JSON.stringify({
      marker:'SFWEB:'+code,room:'r2',date,start_min:start,end_min:start+480,no_conflicts:true,verified_blocked:true,
      segments:[{date,start_min:start,end_min:start+480,marker:'SFWEB:'+code}]}),code);
  };
  const booking=()=>getBooking(env,code);
  const snapshot=()=>({booking:sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code),payment:sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(code),hold:sqlite.prepare('SELECT * FROM spacecloud_blocks WHERE code=?').get(code),jobs:sqlite.prepare('SELECT * FROM spacecloud_sync_jobs').all()});
  const direct=expiry=>sqlite.prepare("UPDATE booking_requests SET payment_link_mode='direct',payment_expires_at=?,updated_at=? WHERE code=?").run(expiry,kstTimestamp(),code);
  return {env,sqlite,seed,calls,booking,snapshot,direct,advance:ms=>clock+=ms,afterSelection:action=>onSelected=action,beforeClaim:action=>onClaim=action};
}

test('the normal payment window defaults to sixty minutes and still respects explicit 5..60 minute settings',()=>{
  for(const [value,expected] of [[undefined,60],['',60],['not-a-number',60],['15',15],['5',5],['2',5],['90',60]])assert.equal(bookingPaymentHoldMinutes(value===undefined?{}:{BOOKING_PAYMENT_HOLD_MINUTES:value}),expected);
});

test('default pending invoices remain payable after twenty and fifty-nine minutes and expire at sixty',async t=>{
  const f=await fixture(t);f.seed({age:20});const booking=await f.booking();
  assert.equal(bookingPaymentDeadline(f.env,booking,true),initial+40*60000);assert(bookingPaymentOpen(f.env,booking,true));
  await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert.equal((await f.booking()).payment_status,'pending');
  f.advance(39*60000);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert(bookingPaymentOpen(f.env,await f.booking(),true));
  f.advance(60000);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,1);assert.equal(f.snapshot().payment.status,'cancelled');assert.equal(f.snapshot().hold.state,'releasing');
});

test('explicit fifteen-minute payment windows retain the original boundary',async t=>{
  const f=await fixture(t,{holdMinutes:15});f.seed({age:14});await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);
  f.advance(60000);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,1);assert.equal((await f.booking()).payment_status,'releasing');
});

test('provider issuance stores its deadline once, preserving explicit limits and capping new windows at use start',async t=>{
  for(const setup of [
    {name:'default sixty',expected:'2026-12-04 13:00:00'},
    {name:'custom fifteen',holdMinutes:15,expected:'2026-12-04 12:15:00'},
    {name:'explicit automatic',expiry:'2026-12-04 12:30:00',expected:'2026-12-04 12:30:00'},
    {name:'direct',mode:'direct',expiry:'2026-12-22 10:00:00',expected:'2026-12-22 10:00:00'},
    {name:'reissued',reissued:true,expiry:'2026-12-22 10:00:00',expected:'2026-12-22 10:00:00'},
    {name:'use starts sooner',advance:30,date:'2026-12-04',start:780,expected:'2026-12-04 13:00:00'}
  ])await t.test(setup.name,async t=>{
    const f=await fixture(t,{allowIssue:true,holdMinutes:setup.holdMinutes});f.advance((setup.advance||0)*60000);f.seed({...setup,paymentStatus:'sync_pending'});
    f.sqlite.prepare("UPDATE spacecloud_blocks SET state='blocked' WHERE code=?").run(code);
    await onSyncCompleted(f.env,code);
    const booking=await f.booking();assert.equal(booking.payment_status,'pending');assert.equal(booking.payment_expires_at,setup.expected);
    assert.equal(f.calls.filter(form=>form.get('cmd')==='payrequest').length,1);
    f.env.BOOKING_PAYMENT_HOLD_MINUTES='5';await onSyncCompleted(f.env,code);
    assert.equal((await f.booking()).payment_expires_at,setup.expected);assert.equal(f.calls.length,1);
  });
});

test('an issued sixty-minute deadline remains fixed after the environment changes to five minutes',async t=>{
  const f=await fixture(t,{allowIssue:true});f.seed({paymentStatus:'sync_pending'});
  f.sqlite.prepare("UPDATE spacecloud_blocks SET state='blocked' WHERE code=?").run(code);await onSyncCompleted(f.env,code);
  const deadline=bookingPaymentDeadline(f.env,await f.booking(),true);assert.equal(deadline,initial+60*60000);
  f.env.BOOKING_PAYMENT_HOLD_MINUTES='5';assert.equal(bookingPaymentDeadline(f.env,await f.booking(),true),deadline);
  f.advance(6*60000);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,1);assert.equal((await f.booking()).payment_status,'pending');
  f.advance(54*60000);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,2);assert.equal(f.snapshot().payment.status,'cancelled');
});

test('only legacy automatic invoices without a stored deadline use the current policy fallback',async t=>{
  const f=await fixture(t,{holdMinutes:15});f.seed({age:20});const booking=await f.booking();
  assert.equal(booking.payment_expires_at,null);assert.equal(bookingPaymentOpen(f.env,booking,true),false);
  f.env.BOOKING_PAYMENT_HOLD_MINUTES='60';assert.equal(bookingPaymentDeadline(f.env,booking,true),initial+40*60000);
  await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);
});

test('reissuing an expired invoice preserves its link mode, amount and paid laptop option without reviving the original',async t=>{
  for(const mode of ['automatic','direct'])await t.test(mode,async t=>{
    const f=await fixture(t,{allowIssue:true});f.seed({mode,status:'expired',paymentStatus:'cancelled',providerStatus:'cancelled',expiry:kstTimestamp(initial-1000)});
    f.sqlite.prepare("UPDATE spacecloud_blocks SET state='released' WHERE code=?").run(code);
    f.sqlite.prepare("UPDATE booking_requests SET amount=230000,laptop_fee=10000,options_json='[\"microphone\",\"mirror\"]' WHERE code=?").run(code);
    f.sqlite.prepare('UPDATE booking_payapp_requests SET amount=230000 WHERE code=?').run(code);
    const original=f.snapshot(),replacementCode=await reissueExpiredBooking(f.env,await f.booking());
    const replacement=await getBooking(f.env,replacementCode);
    assert.equal(replacement.payment_link_mode,mode);assert.equal(replacement.payment_expires_at,'2026-12-22 10:00:00');
    assert.equal(replacement.amount,230000);assert.equal(replacement.laptop_fee,10000);assert.equal(replacement.options_json,'["microphone","mirror"]');
    assert.equal(replacement.reissued_from,code);assert.equal(replacement.payment_status,'sync_pending');assert.equal(f.calls.length,0);
    assert.deepEqual(f.snapshot().booking,original.booking);assert.deepEqual(f.snapshot().payment,original.payment);assert.deepEqual(f.snapshot().hold,original.hold);
  });
});

test('direct and reissued invoices use their explicit deadline capped at use start while old automatic approval age does not expire them',async t=>{
  for(const setup of [{mode:'direct'},{reissued:true}])await t.test(JSON.stringify(setup),async t=>{
    const f=await fixture(t);f.seed({...setup,age:120,expiry:'2026-12-22 10:00:00'});
    assert.equal(bookingPaymentDeadline(f.env,await f.booking(),true),Date.parse('2026-12-22T10:00:00+09:00'));
    await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert.equal((await f.booking()).payment_status,'pending');
    f.sqlite.prepare("UPDATE booking_requests SET payment_expires_at='2026-12-23 10:00:00' WHERE code=?").run(code);
    assert.equal(bookingPaymentDeadline(f.env,await f.booking(),true),Date.parse('2026-12-22T10:00:00+09:00'));
  });
});

test('direct invoices cannot remain payable after use start even without an explicit deadline',async t=>{
  for(const synchronized of [true,false])await t.test(String(synchronized),async t=>{
    const f=await fixture(t,{synchronized});f.seed({mode:'direct',age:120,expiry:null,date:'2026-12-04',start:600});
    assert.equal(bookingPaymentOpen(f.env,await f.booking(),synchronized),false);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,1);
  });
});

test('a stale sweep selection or stale booking snapshot cannot cancel an administrator extension that won first',async t=>{
  for(const boundary of ['selection','claim'])await t.test(boundary,async t=>{
    const f=await fixture(t);f.seed({age:61});
    const extend=()=>f.direct('2026-12-22 10:00:00');
    if(boundary==='selection')f.afterSelection(extend);else f.beforeClaim(extend);
    await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);const current=f.snapshot();assert.equal(current.booking.payment_link_mode,'direct');assert.equal(current.booking.payment_status,'pending');assert.equal(current.booking.expiry_requested_at,null);assert.equal(current.payment.status,'requested');assert.equal(current.hold.state,'blocked');assert.equal(current.jobs.length,0);
  });
});

test('the expired claim also rechecks an already-direct explicit expiry extension',async t=>{
  const f=await fixture(t);f.seed({mode:'direct',expiry:kstTimestamp(initial-1000)});const stale=await f.booking();f.direct('2026-12-22 10:00:00');
  assert.equal(await cancelBookingRequest(f.env,stale,{expired:true}),false);assert.equal(f.calls.length,0);assert.equal((await f.booking()).payment_status,'pending');
});

test('pre-issuance synchronization stays limited to fifteen minutes, or a shorter explicit window, in both sweep and cancellation claim',async t=>{
  for(const [hold,boundary] of [[undefined,15],[60,15],[15,15],[5,5]])await t.test(String(hold),async t=>{
    const f=await fixture(t,{holdMinutes:hold});f.seed({paymentStatus:'sync_pending',age:boundary-1});
    await sweepUnpaidBookings(f.env);assert.equal(f.snapshot().hold.state,'pending');assert.equal(f.snapshot().jobs.length,0);
    f.advance(60000);await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert.equal(f.snapshot().hold.state,'releasing');assert.equal(f.snapshot().jobs.length,1);
  });
});

test('a newer pre-issuance attempt invalidates a stale pending-timeout selection',async t=>{
  const f=await fixture(t);f.seed({paymentStatus:'sync_pending',age:16});
  f.beforeClaim(()=>f.sqlite.prepare('UPDATE booking_requests SET updated_at=? WHERE code=?').run(kstTimestamp(),code));
  await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert.equal((await f.booking()).payment_status,'sync_pending');assert.equal(f.snapshot().hold.state,'pending');assert.equal(f.snapshot().jobs.length,0);
});

test('manual cancellation still closes an unpaid direct invoice before expiry',async t=>{
  const f=await fixture(t);f.seed({mode:'direct',expiry:'2026-12-22 10:00:00'});
  assert.equal(await cancelBookingRequest(f.env,await f.booking()),true);assert.equal(f.calls.length,1);assert.equal(f.snapshot().payment.status,'cancelled');assert.equal(f.snapshot().hold.state,'releasing');
});

test('payment, partial-refund and review states retain their money, hold and queue without cancellation',async t=>{
  for(const setup of [{status:'confirmed',paymentStatus:'paid',providerStatus:'paid',paidAt:'2026-12-04 10:00:00'},
    {status:'confirmed',paymentStatus:'refund_pending',providerStatus:'partial_refund',paidAt:'2026-12-04 10:00:00'},
    {status:'payment_review',paymentStatus:'review',providerStatus:'review'}])await t.test(setup.paymentStatus,async t=>{
    const f=await fixture(t);f.seed({...setup,age:120,mode:'direct',expiry:kstTimestamp(initial-1000)});
    const before=f.snapshot();await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert.deepEqual(f.snapshot(),before);
  });
});

test('already cancelled and expired requests remain terminal when a stale timeout is retried',async t=>{
  for(const status of ['cancelled','expired'])await t.test(status,async t=>{
    const f=await fixture(t);f.seed({status,paymentStatus:'cancelled',providerStatus:'cancelled',age:120,mode:'direct',expiry:kstTimestamp(initial-1000)});
    const before=f.snapshot();await sweepUnpaidBookings(f.env);
    assert.equal(await cancelBookingRequest(f.env,await f.booking(),{expired:true}),false);
    assert.equal(f.calls.length,0);assert.deepEqual(f.snapshot(),before);
  });
});

test('a paid callback winning after timeout selection prevents any ready-only provider cancellation',async t=>{
  const f=await fixture(t);f.seed({age:61});f.beforeClaim(()=>{
    f.sqlite.prepare("UPDATE booking_requests SET payment_status='paid_verifying',paid_at=? WHERE code=?").run(kstTimestamp(),code);
    f.sqlite.prepare("UPDATE booking_payapp_requests SET status='paid',paid_at=? WHERE code=?").run(kstTimestamp(),code);
  });
  await sweepUnpaidBookings(f.env);assert.equal(f.calls.length,0);assert.equal((await f.booking()).payment_status,'paid_verifying');assert.equal(f.snapshot().hold.state,'blocked');
});
