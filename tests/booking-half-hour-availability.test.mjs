import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,bookingAvailability,externalBookingConflict,calculateBookingAmount,getBooking} from '../functions/_lib/booking.js';
import {checkBookingBundle,quoteBookingBundle} from '../functions/_lib/booking-bundle.js';
import {onRequestPost as submit} from '../functions/api/booking/requests.js';
import {addDaysIso} from '../functions/_lib/admin.js';

const origin='https://example.test',date='2027-06-07';
// 이용일이 고정돼 있으므로 '현재'도 이용일 며칠 전으로 고정합니다. 실제 날짜가 이용일을 지나도 결과가 같습니다.
const beforeUseDate=t=>t.mock.method(Date,'now',()=>Date.parse('2027-06-01T10:00:00+09:00'));
async function fixture(t,{automatic=true}={}) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  let tail=Promise.resolve();const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){const task=tail.then(async()=>{sqlite.exec('BEGIN');try{const result=[];for(const q of statements)result.push(await q.run());sqlite.exec('COMMIT');return result;}catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,SPACECLOUD_SYNC_ENABLED:automatic?'true':'false',SPACECLOUD_WORKER_TOKEN:'test-only-half-hour-worker-token-long-enough',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'test-only-half-hour-admin-token-long-enough',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-half-hour',PAYAPP_LINK_KEY:'mock-key',PAYAPP_LINK_VALUE:'mock-value',PAYAPP_REQUEST_KEY:'mock-request',PAYAPP_SITE_URL:origin};
  await prepareBookings(env);
  const reservation=(day,start,end,code='R-LOCAL')=>sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status)
    VALUES(?,'confirmed','r3',?,?,?,'existing',30000,'card_offline','paid')`).run(code,day,start,end);
  const remote=(day,start,end,marker=null)=>sqlite.prepare(`INSERT INTO spacecloud_worker_calendar(room,date,events_json,checked_at) VALUES('r3',?,?,?)`)
    .run(day,JSON.stringify([{date:day,start_min:start,end_min:end,marker}]),Date.now());
  return {env,sqlite,reservation,remote};
}
function network(t) {
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url:String(url),method:options?.method||'GET'});
    if(String(url)==='https://runner.example.workers.dev/status')return Response.json({ok:true,enabled:true,allow_writes:true,login_saved:true,public_login_saved:true,
      runner:{busy:false,review:false},budget:{utc_day:new Date(Date.now()).toISOString().slice(0,10),utc_month:new Date(Date.now()).toISOString().slice(0,7),daily_limit_ms:2700000,daily_reserved_ms:0,
        monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
    if(String(url)==='https://runner.example.workers.dev/run')return Response.json({ok:true,scheduled:true},{status:202});
    if(new URL(url).hostname==='api.spacecloud.kr')return Response.json({year:2027,month:6,days:[{year:2027,month:6,day:7,available:true,times:Array.from({length:24},(_,hour)=>({hour,available:true}))}]});
    throw Error('No payment, message or external reservation write expected');
  });return calls;
}
const input=(extra={})=>({submissionId:crypto.randomUUID(),room:'r3',date,start_min:630,end_min:780,people:4,name:'예약자',phone:'01012345678',purpose:'meeting',consent:true,...extra});
const send=async(env,body)=>{
  const response=await submit({env,request:new Request(origin+'/api/booking/requests',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(body)})});
  return {response,body:await response.json()};
};

test('automatic half-hour submission retains the exact customer interval and half-hour price while its hold covers full hours',async t=>{
  beforeUseDate(t);
  const f=await fixture(t),calls=network(t),body=input(),result=await send(f.env,body);
  assert.equal(result.response.status,200);assert.equal(result.body.amount,30000);
  const booking=await getBooking(f.env,result.body.code),hold=f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get();
  assert.deepEqual([booking.start_min,booking.end_min,booking.amount],[630,780,30000]);assert.deepEqual([hold.start_min,hold.end_min],[600,780]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_payapp_requests').get().n,0);
  assert(calls.every(call=>call.url.startsWith('https://runner.example.workers.dev/')));
  for(const extra of [{end_min:660},{start_min:615},{end_min:2100}]) {
    const invalid=await send(f.env,input(extra));assert.equal(invalid.response.status,400);assert.equal(invalid.body.error,'invalid');
  }
});

test('all public availability uses thirty-minute choices, with hourly occupied envelopes only when automatic synchronization is enabled',async t=>{
  for(const automatic of [true,false]) {
    const f=await fixture(t,{automatic});f.reservation(date,630,750);f.remote(date,870,990);
    const status=await bookingAvailability(f.env,'r3',date);assert.equal(status.step_minutes,30);assert.equal(status.min_minutes,60);
    assert.deepEqual(status.blocked,automatic?[{start_min:600,end_min:780},{start_min:840,end_min:1020}]:[{start_min:630,end_min:750},{start_min:870,end_min:990}]);
  }
});

test('availability rounds previous-day and next-day coverage without losing midnight overflow',async t=>{
  const f=await fixture(t);f.reservation(addDaysIso(date,-1),1410,1530,'R-PREVIOUS');f.remote(date,1410,1530);
  assert.deepEqual((await bookingAvailability(f.env,'r3',date)).blocked,[{start_min:-60,end_min:120},{start_min:1380,end_min:1560}]);
});

test('today blocks the current incomplete hour for automatic holds while manual booking preserves the next half hour',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2027-06-07T10:10:00+09:00'));
  for(const automatic of [true,false]) {
    const f=await fixture(t,{automatic}),status=await bookingAvailability(f.env,'r3',date);
    assert.equal(status.hold_step_minutes,automatic?60:30);
    assert(status.blocked.some(row=>row.start_min===0&&row.end_min===(automatic?660:630)));
  }
});

test('today merges the elapsed-hour boundary with overlapping occupied envelopes',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2027-06-07T10:10:00+09:00'));
  const f=await fixture(t);f.reservation(date,630,750);
  assert.deepEqual((await bookingAvailability(f.env,'r3',date)).blocked,[{start_min:0,end_min:780}]);
});

test('a half-hour request cannot start when its required external padded start is already past',async t=>{
  t.mock.method(Date,'now',()=>Date.parse('2027-06-07T10:10:00+09:00'));
  const f=await fixture(t),calls=network(t),result=await send(f.env,input({start_min:630,end_min:750}));
  assert.equal(result.response.status,400);assert.equal(result.body.error,'sync-start-past');assert.equal(result.body.field,'start_min');
  assert.match(result.body.message,/외부 일정 확보에 필요한 시간이 지났습니다/);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_requests').get().n,0);assert.equal(calls.length,0);
  const manual=await fixture(t,{automatic:false});assert.equal((await send(manual.env,input({start_min:630,end_min:750}))).response.status,200);
});

test('a duplicate of an already-held booking stays accessible when the padded start passes but the actual start remains future',async t=>{
  let clock=Date.parse('2027-06-07T09:50:00+09:00');t.mock.method(Date,'now',()=>clock);
  const f=await fixture(t);network(t);const body=input({start_min:630,end_min:750});
  const first=await send(f.env,body);assert.equal(first.response.status,200);
  clock=Date.parse('2027-06-07T10:10:00+09:00');
  const duplicate=await send(f.env,body);assert.equal(duplicate.response.status,200);assert.equal(duplicate.body.duplicate,true);assert.equal(duplicate.body.code,first.body.code);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_requests').get().n,1);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_sync_jobs').get().n,1);
});

test('padded external conflict checks reject unsafe adjacency while the explicit manual path remains exact',async t=>{
  beforeUseDate(t);
  const f=await fixture(t);f.remote(date,570,630);
  const booking={room:'r3',date,start_min:630,end_min:750};
  assert.equal(await externalBookingConflict(f.env,booking),false);
  assert.equal(await externalBookingConflict(f.env,booking,{padded:true}),true);
  const status=await bookingAvailability(f.env,'r3',date);assert.deepEqual(status.blocked,[{start_min:540,end_min:660}]);
  const calls=network(t),result=await send(f.env,input({start_min:630,end_min:750}));assert.equal(result.response.status,409);assert.equal(result.body.error,'conflict');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_requests').get().n,0);assert(calls.every(call=>call.method==='GET'));
});

test('bundle checks use the existing hourly reservation cover without changing quote amounts or the manual path',async t=>{
  beforeUseDate(t);
  network(t);const bundle=quoteBookingBundle({room:'r3',dates:[date],start_min:630,end_min:750,people:4,laptop:false});
  assert.equal(bundle.total,22500);assert.equal(bundle.total,calculateBookingAmount({room:'r3',date,start_min:630,end_min:750}));
  for(const remote of [false,true])for(const automatic of [false,true]) {
    const f=await fixture(t,{automatic});if(remote)f.remote(date,570,630);else f.reservation(date,570,630);
    const checked=await checkBookingBundle(f.env,bundle);
    assert.equal(checked[0].availability,automatic?(remote?'spacecloud_conflict':'admin_conflict'):'available');assert.equal(checked[0].amount,22500);
  }
});
