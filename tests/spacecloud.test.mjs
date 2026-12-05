import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { parseCalendar, calendarRows, validateFeedConfig, loadSpacecloud, readFeedConfig, saveFeedConfig, withoutSupersededBookingHolds,
  mergeCalendarRows, filterExternal } from '../functions/_lib/spacecloud.js';
import { onRequestGet as getReservations, onRequestPost as createReservation, onRequestPatch as updateReservation } from '../functions/api/admin/reservations.js';
import { onRequestGet as getDashboard } from '../functions/api/admin/dashboard.js';
import { onRequestGet as getSettings, onRequestPost as configure } from '../functions/api/admin/spacecloud.js';
import { calendarReservationId, attachCalendarPayments } from '../functions/_lib/spacecloud-sales.js';
import { onRequestPost as importHistory } from '../functions/api/admin/spacecloud-history.js';
import { prepareBookings, applyBookingPayment, bookingAvailability, externalBookingConflict } from '../functions/_lib/booking.js';
import { paidBookingShorteningRows } from '../functions/_lib/booking-paid-resize.js';
import { onRequestGet as getBoard } from '../functions/api/admin/reservation-board.js';
import { onRequestGet as getPublicBoard } from '../functions/api/board/schedule.js';
import { onRequestGet as getSales } from '../functions/api/admin/sales.js';
import { loadCalendarDisplay, publishCalendarDisplay, refreshCalendarDisplay } from '../functions/_lib/spacecloud-display.js';

const url = id => `https://api.spacecloud.kr/partner/reservations/ical?product_id=${id}&ical_uid=exampletoken`;
const event = (uid = 'one', start = '20261024T230000', end = '20261025T010000', extra = '') =>
  `BEGIN:VEVENT\r\nUID:${uid}\r\nDTSTART;TZID=Asia/Seoul:${start}\r\nDTEND;TZID=Asia/Seoul:${end}\r\nSUMMARY:예약 일정\r\nURL:https://partner.spacecloud.kr/reservation/123\r\n${extra}END:VEVENT\r\n`;
const calendar = (...events) => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${events.join('')}END:VCALENDAR\r\n`;
function env(config = { r1: url(1) }) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const db = { prepare(sql) {
    let args = []; const statement = {
      bind(...values) { args = values; return statement; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async first() { return sqlite.prepare(sql).get(...args) || null; },
      async run() { return { meta: sqlite.prepare(sql).run(...args) }; }
    }; return statement;
  }, async batch(stmts) {
    sqlite.exec('BEGIN'); try { const results = []; for (const s of stmts) results.push(await s.run()); sqlite.exec('COMMIT'); return results; }
    catch(e) { sqlite.exec('ROLLBACK'); throw e; }
  }};
  return { DB: db, sqlite, ADMIN_KEY: 'test-only-admin-key-not-live', SESSION_SECRET: 'test-only-config-encryption-key',
    SPACECLOUD_ICAL_FEEDS: config ? JSON.stringify(config) : undefined };
}
const response = text => new Response(text, { status: 200 });
const headers = { authorization: 'Bearer test-only-admin-key-not-live', 'content-type': 'application/json' };

test('verified shortening reconciles stale website copies across availability and the saved display', async t => {
  const now=Date.parse('2026-12-05T10:00:00+09:00'),date='2026-12-22',next='2026-12-23';
  t.mock.timers.enable({apis:['Date'],now});
  const e=env({r1:url(1),r2:url(2)});t.after(()=>e.sqlite.close());
  e.SPACECLOUD_SYNC_ENABLED='true';
  const code='B261222-CALENDAR',marker='SFWEB:'+code;
  await prepareBookings(e);
  await paidBookingShorteningRows(e,[code]);
  e.sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r1',?,1380,1560,?,'hold','blocked',?,?)`).run(code,date,marker,now-90000,now);
  e.sqlite.prepare(`INSERT INTO booking_paid_resizes(id,code,room,before_date,before_start_min,before_end_min,target_date,target_start_min,
    target_end_min,state,phase,created_at,updated_at) VALUES('completed-test',?,'r1',?,1290,1560,?,1380,1560,'succeeded','writing',?,?)`)
    .run(code,date,date,now-1000,now);
  const icalHold=(id,start,end,title=marker)=>event(id,start,end).replace('SUMMARY:예약 일정','SUMMARY:'+title).replace(/URL:[^\r]+\r\n/,'');
  const old=icalHold('old-hold','20261222T210000','20261223T000000');
  const unchanged=icalHold('same-next-day','20261223T000000','20261223T020000');
  const nearby=icalHold('similar-but-distinct','20261222T200000','20261222T210000');
  const other=event('other-customer','20261222T210000','20261222T220000').replace('SUMMARY:예약 일정','SUMMARY:'+marker);
  t.mock.method(globalThis,'fetch',async address => response(String(address)===url(1)
    ? calendar(old,unchanged,nearby,other) : calendar(old)));
  const worker={date,start_min:1260,end_min:1440,marker};
  e.sqlite.prepare('INSERT INTO spacecloud_worker_calendar(room,date,events_json,checked_at) VALUES(?,?,?,?)')
    .run('r1',date,JSON.stringify([worker]),now-10);

  const live=await loadSpacecloud(e,{force:true,now:now+10});
  assert.deepEqual(live.results.map(r=>[r.space,r.date,r.start_min,r.end_min,!!r.source_url]),[
    ['r1',next,0,120,false],['r1',date,1200,1260,false],['r1',date,1260,1320,true],['r2',date,1260,1440,false]
  ]);
  assert.deepEqual((await bookingAvailability(e,'r1',date)).blocked,[{start_min:1200,end_min:1320},{start_min:1380,end_min:1560}]);
  assert.equal(await externalBookingConflict(e,{room:'r1',date,start_min:1320,end_min:1380},{force:false,padded:true}),false);
  assert.equal(await externalBookingConflict(e,{room:'r2',date,start_min:1320,end_min:1380},{force:false,padded:true}),true);

  const pending=(await calendarRows(parseCalendar(calendar(old,nearby,other)),'r1',now-20));
  await publishCalendarDisplay(e,{...live,results:pending},await readFeedConfig(e),now+20);
  const display=await loadCalendarDisplay(e,{from:date,to:date});
  assert.deepEqual(display.results.map(r=>[r.start_min,r.end_min,!!r.source_url]),[[1200,1260,false],[1260,1320,true]]);

  const [fresh]=await calendarRows(parseCalendar(calendar(old)),'r1',now+2000);
  const freshWorker={...worker,space:'r1',source:'spacecloud_worker',checked_at:now+2000};
  assert.deepEqual(await withoutSupersededBookingHolds(e,[fresh,freshWorker],{hostCheckedAt:now+1000,now:now+2000}),[fresh,freshWorker]);
  assert.deepEqual(await withoutSupersededBookingHolds(e,[fresh],{now:now+61000}),[fresh]);
});

// Primary feed format, time handling and safety boundaries.
test('Korea wall time and UTC convert consistently, with overnight events split into daily slots', async () => {
  const a = parseCalendar(calendar(event()));
  const b = parseCalendar(calendar(event().replace('DTSTART;TZID=Asia/Seoul:20261024T230000', 'DTSTART:20261024T140000Z').replace('DTEND;TZID=Asia/Seoul:20261025T010000', 'DTEND:20261024T160000Z')));
  assert.equal(a[0].start, b[0].start); assert.equal(a[0].end, b[0].end);
  const rows = await calendarRows(a, 'r1', 1234);
  assert.deepEqual(rows.map(r => [r.date, r.start_min, r.end_min]), [['2026-10-24',1380,1440], ['2026-10-25',0,60]]);
  assert.equal(new Set(rows.map(r => r.code)).size, 2);
  assert.notEqual(rows[0].code, (await calendarRows(a, 'r2', 1234))[0].code);
  assert(rows.every(r => r.amount === null && r.pay_status === 'unknown' && r.external));
});
test('date-bounded calendar rows only hash and return days visible in the requested month', async () => {
  const events = parseCalendar(calendar(
    event('oct','20261031T230000','20261101T010000'),
    event('dec','20261201T100000','20261201T120000')));
  const october = await calendarRows(events, 'r1', 1, { from:'2026-10-01', to:'2026-10-31' });
  const november = await calendarRows(events, 'r1', 1, { from:'2026-11-01', to:'2026-11-30' });
  assert.deepEqual(october.map(r => r.date), ['2026-10-31']);
  assert.deepEqual(november.map(r => r.date), ['2026-11-01']);
  assert.equal(october[0].end_min, 1440);
  assert.equal(november[0].start_min, 0);
  assert.equal((await calendarRows(events, 'r1', 1)).length, 3);
});
test('date-only exclusive end, folded/escaped titles, and cancellation', async () => {
  const raw = event('all').replace('DTSTART;TZID=Asia/Seoul:20261024T230000','DTSTART;VALUE=DATE:20261024').replace('DTEND;TZID=Asia/Seoul:20261025T010000','DTEND;VALUE=DATE:20261026').replace('SUMMARY:예약 일정','SUMMARY:예약\\, 일\r\n 정\\n다음');
  const events = parseCalendar(calendar(raw)); assert.equal(events[0].title,'예약, 일정\n다음');
  assert.equal((await calendarRows(events, 'r1', 1)).length,2);
  assert.equal(parseCalendar(calendar(event('cancel',undefined,undefined,'STATUS:CANCELLED\r\n'))).length,0);
  assert.deepEqual(parseCalendar(calendar()),[]);
});
test('malformed calendars, duplicate UIDs, unsupported recurrence, invalid dates and URL injection fail safely', () => {
  for (const text of ['<html>error</html>',calendar(event(),event()),calendar(event('one',undefined,undefined,'RRULE:FREQ=DAILY\r\n')),
    calendar(event('one','20260230T230000')),calendar(event().replace('TZID=Asia/Seoul','TZID=Europe/Paris')),calendar(event().replace(/DTEND[^\r]+\r\n/,''))]) assert.throws(()=>parseCalendar(text));
  for(const bad of ['https://evil.invalid/','http://api.spacecloud.kr/partner/reservations/ical?product_id=1&ical_uid=x',url(1)+'&another=secret','https://api.spacecloud.kr.evil.invalid/partner/reservations/ical?product_id=1&ical_uid=x']) assert.throws(()=>validateFeedConfig({r1:bad}));
  assert.throws(()=>validateFeedConfig({r6:url(1)}));
});
test('snapshots are idempotent; cache TTL, failed/malformed fetch, disappearance and valid empty feeds work', async () => {
  const e=env();let calls=0,body=calendar(event('one','20261024T100000','20261024T120000')),fails=false;
  const fetcher=async()=>{calls++;if(fails)throw new Error('do not log private URL');return response(body);};
  const options={fetcher,now:1000000};
  const a=await loadSpacecloud(e,options),b=await loadSpacecloud(e,{...options,now:1001000});
  assert.equal(calls,1);assert.equal(a.results[0].code,b.results[0].code);
  await loadSpacecloud(e,{...options,force:true,now:1002000});assert.equal(calls,2);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_calendar_cache').get().n,1);
  fails=true;const failed=await loadSpacecloud(e,{...options,force:true,now:1003000});
  assert.equal(failed.results.length,1);assert(failed.info.rooms[0].error);assert.equal(failed.info.rooms[0].updated_at,1002000);
  fails=false;body='broken';assert.equal((await loadSpacecloud(e,{...options,force:true,now:1004000})).results.length,1);
  body=calendar();const empty=await loadSpacecloud(e,{...options,force:true,now:1005000});assert.equal(empty.results.length,0);assert.equal(empty.info.rooms[0].error,null);
});
test('warm monthly reads use at most six read queries, no upstream calls, and current payment/local records',async()=>{
 const e=env(),original=globalThis.fetch;e.SPACECLOUD_SYNC_ENABLED='true';
 globalThis.fetch=async()=>response(calendar(event('oct','20261024T100000','20261024T120000'),event('nov','20261124T100000','20261124T120000')));
 try {
  await loadSpacecloud(e,{force:true});
  e.sqlite.prepare("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('123','2026-10-24','2026-11-24','2026-10-20',40000,0,'r1')").run();
  const request=new Request('https://test.invalid/api/admin/reservations?from=2026-11-01&to=2026-11-30',{headers});
  await getReservations({env:e,request});
  e.sqlite.prepare("UPDATE spacecloud_sales SET amount=55000 WHERE reservation_id='123'").run();
  e.sqlite.prepare("INSERT INTO reservations(code,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status) VALUES('R-new','r5','2026-11-26',600,720,'직접 등록',12000,'bank_other','paid')").run();
  let fetches=0;globalThis.fetch=async()=>{fetches++;throw Error('upstream unavailable');};
  const statements=[],prepare=e.DB.prepare.bind(e.DB);e.DB.prepare=sql=>{statements.push(sql);return prepare(sql);};
  const result=await(await getReservations({env:e,request})).json();
  assert.equal(result.ok,true);assert.equal(fetches,0);assert.equal(result.results.length,2);
  assert.equal(result.results.find(r=>r.external).payment.amount,55000);
  assert.equal(result.results.find(r=>r.code==='R-new').amount,12000);
  assert(statements.length<=6,JSON.stringify(statements));assert(statements.every(sql=>/^SELECT\b/.test(sql)));
  assert(!statements.some(sql=>/calendar_history|reconcile/i.test(sql)));
  assert.deepEqual((await loadCalendarDisplay(e,{from:'2026-10-01',to:'2026-10-31'})).results.map(r=>r.date),['2026-10-24']);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});
test('stale display is returned while an upstream refresh runs in the background',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-13T00:00:00Z')});
 const e=env(),original=globalThis.fetch;
 globalThis.fetch=async()=>response(calendar(event('slow','20261114T100000','20261114T120000')));
 try {
  await loadSpacecloud(e,{force:true});t.mock.timers.tick(20000);
  let release,markStarted;const started=new Promise(resolve=>{markStarted=resolve;});
  globalThis.fetch=()=>new Promise(resolve=>{release=()=>resolve(response(calendar()));markStarted();});
  const jobs=[];const current=await loadCalendarDisplay(e,{waitUntil:job=>jobs.push(job)});
  assert.equal(current.results.length,1);assert.equal(jobs.length,1);
  await started;release();await Promise.all(jobs);
  assert.equal((await loadCalendarDisplay(e)).results.length,0);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});
test('completed source audits immediately publish moved and cancelled slots without waiting for iCal',async()=>{
 const {beginHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const {onRequestPost:sync}=await import('../functions/api/internal/spacecloud-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),original=globalThis.fetch;
 e.SPACECLOUD_WORKER_TOKEN='test-worker-token-longer-than-thirty-two';
 globalThis.fetch=async u=>response(u===url(1)?calendar(event('manual','20261114T100000','20261114T120000').replace(/URL:[^\r]+\r\n/,'')):calendar());
 try {
  await loadSpacecloud(e,{force:true});const plan=await beginHostCalendar(e);
  let calls=0;globalThis.fetch=async()=>{calls++;throw Error('must use collected snapshots');};
  const snapshots=plan.scopes.map(s=>({...s,events:s.space==='r2'&&s.month==='2026-11'?[{id:'55',date:'2026-11-15',start_min:840,end_min:960,title:'옮긴 최신 일정'}]:[]}));
  const result=await sync({env:e,request:new Request('https://test.invalid/api/internal/spacecloud-calendar',{method:'POST',headers:{authorization:'Bearer '+e.SPACECLOUD_WORKER_TOKEN},body:JSON.stringify({action:'sync',observed_at:plan.observed_at,complete:true,snapshots})})});
  assert.equal(result.status,200);assert.equal(calls,0);
  const display=await loadCalendarDisplay(e);
  assert.deepEqual(display.results.map(r=>[r.space,r.date,r.customer_name]),[['r2','2026-11-15','옮긴 최신 일정']]);
  await publishCalendarDisplay(e,{results:[],info:{configured:true,rooms:[]}},await readFeedConfig(e),Date.now()+1000);
  assert.equal((await loadCalendarDisplay(e)).results.length,1);
  await publishCalendarDisplay(e,{results:[],info:{configured:false,rooms:[]}},await readFeedConfig(e),1);
  assert.equal((await loadCalendarDisplay(e)).results.length,1);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});
test('changed feed configuration never serves an old projection and explicit refresh runs after older work',async()=>{
 const e=env(),original=globalThis.fetch;
 globalThis.fetch=async()=>response(calendar(event('old','20261114T100000','20261114T120000')));
 try {
  await loadSpacecloud(e,{force:true});await saveFeedConfig(e,{r1:url(99)});
  globalThis.fetch=async u=>{assert.equal(u,url(99));return response(calendar());};
  assert.equal((await loadCalendarDisplay(e)).results.length,0);
  let release,started;const ready=new Promise(resolve=>{started=resolve;});
  const first=refreshCalendarDisplay(e,{force:true,fetcher:()=>new Promise(resolve=>{release=()=>resolve(response(calendar()));started();})});
  await ready;
  const latest=refreshCalendarDisplay(e,{force:true,fetcher:async()=>response(calendar(event('latest','20261115T100000','20261115T120000')))});
  release();await Promise.all([first,latest]);
  assert.deepEqual((await loadCalendarDisplay(e)).results.map(r=>r.date),['2026-11-15']);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});
test('source audits refresh expired fallback feeds in the background without waiting for their network responses',async()=>{
 const {beginHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const {onRequestPost:sync}=await import('../functions/api/internal/spacecloud-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),original=globalThis.fetch;
 e.SPACECLOUD_WORKER_TOKEN='test-worker-token-longer-than-thirty-two';
 try {
  await loadSpacecloud(e,{now:Date.now()-60000,fetcher:async()=>response(calendar())});
  const plan=await beginHostCalendar(e),releases=[],jobs=[];let markStarted;
  const started=new Promise(resolve=>{markStarted=resolve;});
  globalThis.fetch=()=>new Promise(resolve=>{releases.push(()=>resolve(response(calendar())));if(releases.length===5)markStarted();});
  const result=await sync({env:e,waitUntil:job=>jobs.push(job),request:new Request('https://test.invalid/api/internal/spacecloud-calendar',{method:'POST',headers:{authorization:'Bearer '+e.SPACECLOUD_WORKER_TOKEN},body:JSON.stringify({action:'sync',observed_at:plan.observed_at,complete:true,snapshots:plan.scopes.map(s=>({...s,events:[]}))})})});
  assert.equal(result.status,200);assert.equal(jobs.length,1);
  await started;releases.forEach(release=>release());await Promise.all(jobs);
  assert((await loadCalendarDisplay(e)).info.rooms.every(room=>!room.stale&&!room.error));
 } finally {globalThis.fetch=original;e.sqlite.close();}
});
test('per-room feed failures preserve other rooms and changed URLs cannot expose old-room snapshots', async()=>{
 const e=env({r1:url(1),r2:url(2)});const fetcher=async u=>u===url(1)?response(calendar(event('same','20261024T100000','20261024T110000'))):Promise.reject(new Error('offline'));
 const a=await loadSpacecloud(e,{fetcher,now:2000000});assert.equal(a.results.length,1);assert(a.info.rooms.find(r=>r.space==='r2').error);
 e.SPACECLOUD_ICAL_FEEDS=JSON.stringify({r1:url(99)});const b=await loadSpacecloud(e,{fetcher,force:true,now:2001000});assert.equal(b.results.length,0);
});
test('settings are encrypted, read without URL disclosure, and can be recovered after secret rotation', async()=>{
 const e=env(null);await saveFeedConfig(e,{r1:url(1),r2:url(2)});
 const raw=e.sqlite.prepare('SELECT payload FROM spacecloud_calendar_settings').get().payload;
 assert(!raw.includes('exampletoken')&&!raw.includes('product_id'));
 assert.equal((await readFeedConfig(e)).length,2);await saveFeedConfig(e,{r1:'',r3:url(3)});assert.equal((await readFeedConfig(e)).length,3);
 const req=new Request('https://test.invalid/api/admin/spacecloud',{headers});const originalFetch=globalThis.fetch;globalThis.fetch=async()=>response(calendar());let result;try { result=await (await getSettings({request:req,env:e})).json(); } finally { globalThis.fetch=originalFetch; } assert.deepEqual(result.rooms,['r1','r2','r3']);assert(!JSON.stringify(result).includes('exampletoken'));
 e.SESSION_SECRET='rotated-test-secret';await assert.rejects(()=>readFeedConfig(e));
 await saveFeedConfig(e,Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)])));assert.equal((await readFeedConfig(e)).length,5);
});
test('manually accounted SpaceCloud slots are not displayed twice; payment filters exclude unknown amounts', async()=>{
 const rows=await calendarRows(parseCalendar(calendar(event('a','20261024T100000','20261024T120000'))),'r1',1);
 const manual=[{code:'R1',space:'r1',date:'2026-10-24',start_min:600,end_min:720,status:'confirmed',channel:'spacecloud',amount:100000}];
 assert.equal(mergeCalendarRows(manual,rows).length,1);assert.equal(mergeCalendarRows([{...manual[0],status:'cancelled'}],rows).length,2);
 assert.equal(filterExternal(rows,new URLSearchParams({pstatus:'paid'})).length,0);assert.equal(filterExternal(rows,new URLSearchParams({space:'r2'})).length,0);
 assert.equal(filterExternal(rows,new URLSearchParams({from:'2026-10-24',to:'2026-10-24'})).length,1);
});
test('admin endpoints reject anonymous requests before fetching feeds or accepting configuration', async()=>{
 const e=env();for(const handler of [getSettings,getReservations,getDashboard,configure]){
  const r=await handler({request:new Request('https://test.invalid/api/admin/spacecloud',{method:handler===configure?'POST':'GET'}),env:e});assert.equal(r.status,401);
 }
});
test('live API path merges external schedules but writes no payment/reservation rows and warns about conflicts', async()=>{
 const e=env();const oldFetch=globalThis.fetch;globalThis.fetch=async()=>response(calendar(event('a','20261024T100000','20261024T120000')));
 try{
  const req=new Request('https://test.invalid/api/admin/reservations?from=2026-10-24&to=2026-10-24',{headers});
  const data=await(await getReservations({request:req,env:e})).json();assert.equal(data.results.length,1);assert(data.results[0].external);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,0);
  const clash=await createReservation({request:new Request('https://test.invalid/api/admin/reservations',{method:'POST',headers,body:JSON.stringify({space:'r1',date:'2026-10-24',start_min:660,end_min:720,customer_name:'테스트',channel:'phone',amount:10000,pay_method:'bank_blank'})}),env:e});assert.equal(clash.status,409);
  const dash=await(await getDashboard({request:new Request('https://test.invalid/api/admin/dashboard',{headers}),env:e})).json();assert.equal(dash.month.total,0);
 }finally{globalThis.fetch=oldFetch;}
});

test('calendar booking links display imported payments once without changing revenue or allowing duplicate manual entry', async()=>{
 const e=env();const original=globalThis.fetch;
 globalThis.fetch=async()=>response(calendar(event('linked','20261024T100000','20261024T120000')));
 try{
  e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('123','2026-10-24','2026-10-24','2026-10-20',40000,10000,'r1')");
  const req=new Request('https://test.invalid/api/admin/reservations?from=2026-10-24&to=2026-10-24',{headers});
  const data=await(await getReservations({request:req,env:e})).json();
  assert.equal(data.results.length,1);assert.equal(data.results[0].amount,null);
  assert.deepEqual(data.results[0].payment,{reservation_id:'123',amount:40000,refund_amount:10000,paid_at:'2026-10-20',use_date:'2026-10-24',end_date:'2026-10-24'});
  const sourceCode=data.results[0].code;
  const denied=await createReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'POST',headers,body:JSON.stringify({sourceCode,amount:40000,paid_at:'2026-10-20'})})});
  assert.equal(denied.status,400);assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
  const {onRequestGet:sales}=await import('../functions/api/admin/sales.js');
  const total=await(await sales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json();
  assert.equal(total.total,30000);assert.equal(total.n,1);
  assert.equal(calendarReservationId('https://partner.spacecloud.kr/reservation/123'),'123');
  for(const bad of ['https://evil.test/reservation/123','https://partner.spacecloud.kr/reservation/123?other=1','https://partner.spacecloud.kr/reservation/nope'])assert.equal(calendarReservationId(bad),null);
  const {payment, ...calendarRow}=data.results[0];
  const mismatch=await attachCalendarPayments(e,[{...calendarRow,date:'2026-10-25'}]);
  assert.equal(mismatch[0].payment_conflict,true);assert.equal(mismatch[0].payment,undefined);
 }finally{globalThis.fetch=original;e.sqlite.close();}
});

test('verified completed HOST bookings restore missing past slots without adding revenue twice', async()=>{
 const e=env(), original=globalThis.fetch;
 globalThis.fetch=async()=>response(calendar());
 try {
  e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('987654321','2026-10-24','2026-10-24','2026-10-18',54321,0,'r1')");
  const item={reservation_id:'987654321',venue:'소셜팩토리 건대 (초특가)',status:'USEDC',space:'r1',date:'2026-10-24',start_min:540,end_min:960};
  const call=(action,rows=[item])=>importHistory({env:e,request:new Request('https://test.invalid/api/admin/spacecloud-history',{method:'POST',headers,body:JSON.stringify({action,rows})})});
  assert.equal((await (await call('preview')).json()).new_count,1);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_calendar_history').get().n,0);
  assert.equal((await call('commit')).status,200);
  assert.equal((await (await call('commit')).json()).new_count,0);
  const r=await(await getReservations({env:e,request:new Request('https://test.invalid/api/admin/reservations?from=2026-10-24&to=2026-10-24',{headers})})).json();
  assert.equal(r.results.length,1);assert.equal(r.results[0].start_min,540);assert.equal(r.results[0].end_min,960);
  assert.equal(r.results[0].payment.amount,54321);assert.equal(r.results[0].historical,true);
  globalThis.fetch=async()=>response(calendar(event('same-id','20261024T090000','20261024T160000').replace('/reservation/123','/reservation/987654321')));
  await loadSpacecloud(e,{force:true});
  const live=await(await getReservations({env:e,request:new Request('https://test.invalid/api/admin/reservations?from=2026-10-24&to=2026-10-24',{headers})})).json();
  assert.equal(live.results.length,1);assert.equal(live.results[0].historical,undefined);
  const {onRequestGet:getSales}=await import('../functions/api/admin/sales.js');
  const sales=await(await getSales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json();
  assert.equal(sales.total,54321);assert.equal(sales.n,1);
  assert.equal((await call('commit',[{...item,reservation_id:'999'}])).status,409);
  assert.equal((await call('commit',[{...item,venue:'다른 매장'}])).status,409);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});

test('a previously seen paid calendar booking remains after the feed drops it; vanished future slots do not',async()=>{
 const e=env();let body=calendar(event('keep','20261024T100000','20261024T120000'));
 const fetcher=async()=>response(body),before=Date.parse('2026-10-23T00:00:00Z'),after=Date.parse('2026-10-25T00:00:00Z');
 e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('123','2026-10-24','2026-10-24','2026-10-20',40000,0,'r1')");
 await loadSpacecloud(e,{fetcher,force:true,now:before});body=calendar();
 const past=await loadSpacecloud(e,{fetcher,force:true,now:after});
 assert.equal(past.results.length,1);assert.equal(past.results[0].historical,true);
 const e2=env();body=calendar(event('cancelled-before-use','20261024T100000','20261024T120000'));
 await loadSpacecloud(e2,{fetcher,force:true,now:before});body=calendar();
 const removed=await loadSpacecloud(e2,{fetcher,force:true,now:before+600000});
 assert.equal(removed.results.length,0);
 assert.equal(e2.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_calendar_history').get().n,0);
 e.sqlite.close();e2.sqlite.close();
});
test('date-bounded history preserves a past paid booking only in its month', async () => {
  const e = env(); let body = calendar(event('paid-past','20261024T100000','20261024T120000'));
  const fetcher = async () => response(body);
  const before = Date.parse('2026-10-23T00:00:00Z'), after = Date.parse('2026-10-25T00:00:00Z');
  e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('123','2026-10-24','2026-10-24','2026-10-20',40000,0,'r1')");
  await loadSpacecloud(e,{fetcher,force:true,now:before}); body = calendar();
  const october = await loadSpacecloud(e,{fetcher,force:true,now:after,from:'2026-10-01',to:'2026-10-31'});
  const november = await loadSpacecloud(e,{fetcher,now:after+1000,from:'2026-11-01',to:'2026-11-30'});
  assert.equal(october.results.length, 1);
  assert.equal(october.results[0].historical, true);
  assert.equal(november.results.length, 0);
  e.sqlite.close();
});

test('host-added bookings without a payment ID survive expiry individually with stable codes and no revenue', async () => {
  const e=env(), before=Date.parse('2026-10-31T00:00:00Z'), after=Date.parse('2026-11-01T00:00:00Z');
  const manual=(uid,start,end)=>event(uid,start,end).replace(/URL:[^\r]+\r\n/,'');
  let body=calendar(manual('host-added-one','20261031T150000','20261031T170000'),
    manual('host-added-two','20261031T180000','20261031T200000'));
  const fetcher=async()=>response(body);
  const live=await loadSpacecloud(e,{fetcher,force:true,now:before});
  assert.equal(live.results.length,2);
  body=calendar();
  const past=await loadSpacecloud(e,{fetcher,force:true,now:after,from:'2026-10-01',to:'2026-10-31'});
  assert.deepEqual(past.results.map(r=>r.code).sort(),live.results.map(r=>r.code).sort());
  assert(past.results.every(r=>r.historical&&r.amount===null&&r.pay_status==='unknown'&&r.source_url===''));
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sales').get().n,0);
  assert.equal((await loadSpacecloud(e,{fetcher,now:after+1000,from:'2026-11-01',to:'2026-11-30'})).results.length,0);
  // A returning feed must not double either anonymous booking or collapse both into one.
  body=calendar(manual('host-added-one','20261031T150000','20261031T170000'));
  const returned=await loadSpacecloud(e,{fetcher,force:true,now:after+2000});
  assert.equal(returned.results.length,2);
  assert.equal(new Set(returned.results.map(r=>r.code)).size,2);
  e.sqlite.close();
});

test('host-added future cancellation, rescheduling and changed feed links do not resurrect old slots', async () => {
  const e=env(), now=Date.parse('2026-10-30T00:00:00Z');
  let body=calendar(event('host-added','20261031T150000','20261031T170000').replace(/URL:[^\r]+\r\n/,''));
  const fetcher=async()=>response(body);
  await loadSpacecloud(e,{fetcher,force:true,now});
  body=calendar(event('host-added','20261101T150000','20261101T170000').replace(/URL:[^\r]+\r\n/,''));
  await loadSpacecloud(e,{fetcher,force:true,now:now+1000});
  body=calendar();
  assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:now+2000})).results.length,0);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_calendar_history').get().n,0);
  body=calendar(event('host-added','20261031T150000','20261031T170000').replace(/URL:[^\r]+\r\n/,''));
  await loadSpacecloud(e,{fetcher,force:true,now:now+3000});
  e.SPACECLOUD_ICAL_FEEDS=JSON.stringify({r1:url(99)});body=calendar();
  assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:Date.parse('2026-11-02T00:00:00Z')})).results.length,0);
  e.sqlite.close();
});

test('upgrade salvages host-added events from the last good cache before its first replacement', async () => {
  const e=env(), before=Date.parse('2026-10-31T00:00:00Z'), after=Date.parse('2026-11-01T00:00:00Z');
  let body=calendar(event('old-cache-only','20261031T150000','20261031T170000').replace(/URL:[^\r]+\r\n/,''));
  const fetcher=async()=>response(body);
  const live=await loadSpacecloud(e,{fetcher,force:true,now:before});
  // Simulate the old implementation, which never archived manual calendar entries.
  e.sqlite.exec('DELETE FROM spacecloud_calendar_history');body=calendar();
  const past=await loadSpacecloud(e,{fetcher,force:true,now:after});
  assert.equal(past.results.length,1);
  assert.equal(past.results[0].code,live.results[0].code);
  e.sqlite.close();
});

test('rotating upstream UIDs keep booking codes stable and do not multiply current or historical manual events', async()=>{
 const e=env(),before=Date.parse('2026-10-30T00:00:00Z'),after=Date.parse('2026-11-01T00:00:00Z');
 let sequence=0,empty=false;
 const fetcher=async()=>response(empty?calendar():calendar(
   event('random-paid-'+(++sequence),'20261031T100000','20261031T120000'),
   event('random-manual-'+sequence,'20261031T150000','20261031T170000').replace(/URL:[^\r]+\r\n/,'')
 ));
 const first=await loadSpacecloud(e,{fetcher,force:true,now:before});
 for(let n=1;n<=3;n++){
  const again=await loadSpacecloud(e,{fetcher,force:true,now:before+n*600000});
  assert.deepEqual(again.results.map(r=>r.code),first.results.map(r=>r.code));
 }
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_calendar_history').get().n,2);
 // Previously deployed versions persisted every random UID. Read those legacy
 // records by the same logical identity too, without deleting historical data.
 e.sqlite.exec("INSERT INTO spacecloud_calendar_history SELECT space,'legacy-random-copy',reservation_id,config_hash,start_ms,end_ms,title,source,recorded_at FROM spacecloud_calendar_history WHERE reservation_id='' LIMIT 1");
 empty=true;
 const past=await loadSpacecloud(e,{fetcher,force:true,now:after});
 assert.equal(past.results.length,2);
 assert.deepEqual(past.results.map(r=>r.code).sort(),first.results.map(r=>r.code).sort());
 e.sqlite.close();
});

test('explicit past cancellations and host-verified removals suppress archived copies',async()=>{
 const e=env(),before=Date.parse('2026-10-30T00:00:00Z'),after=Date.parse('2026-11-01T00:00:00Z');
 let body=calendar(event('live','20261031T100000','20261031T120000'));
 const fetcher=async()=>response(body);
 await loadSpacecloud(e,{fetcher,force:true,now:before});
 e.sqlite.exec("INSERT INTO spacecloud_calendar_history SELECT space,'legacy-copy',reservation_id,config_hash,start_ms,end_ms,title,source,recorded_at FROM spacecloud_calendar_history LIMIT 1");
 body=calendar(event('new-random-cancel','20261031T100000','20261031T120000','STATUS:CANCELLED\r\n'));
 assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:after})).results.length,0);
 body=calendar(event('restored','20261031T100000','20261031T120000'));
 assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:after+1000})).results.length,1);
 e.sqlite.exec("INSERT OR IGNORE INTO spacecloud_calendar_history SELECT space,'legacy-copy',reservation_id,config_hash,start_ms,end_ms,title,source,recorded_at FROM spacecloud_calendar_history WHERE source='feed' LIMIT 1");
 e.sqlite.exec("UPDATE spacecloud_calendar_history SET source='host_cancelled' WHERE uid='legacy-copy'");
 body=calendar();
 assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:after+2000})).results.length,0);
 e.sqlite.close();
});

test('removed future calendar-backed payments disappear from schedules while their financial records remain',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-01T08:00:00Z')});
 const e=env(),original=globalThis.fetch;
 const code='SC1-0123456789abcdef';
 e.sqlite.exec(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at,memo)
 VALUES('${code}','confirmed','r1','2026-11-08',600,840,'예약 일정','spacecloud',40000,'spacecloud','paid','2026-11-01','외부 일정 연결: ${code}')`);
 const req=new Request('https://test.invalid/api/admin/reservations?from=2026-11-01&to=2026-11-30',{headers});
 try{
  globalThis.fetch=async()=>response(calendar(event('volatile','20261108T100000','20261108T140000').replace(/URL:[^\r]+\r\n/,'')));
  assert.equal((await(await getReservations({env:e,request:req})).json()).results.length,1);
  globalThis.fetch=async()=>response(calendar());await loadSpacecloud(e,{force:true});
  assert.equal((await(await getReservations({env:e,request:req})).json()).results.length,0);
  assert.equal(e.sqlite.prepare('SELECT amount FROM reservations').get().amount,40000);
  const {onRequestGet:sales}=await import('../functions/api/admin/sales.js');
  const total=await(await sales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json();
  assert.equal(total.total,40000);
  globalThis.fetch=async()=>response(calendar(event('new-id','20261108T100000','20261108T140000').replace(/URL:[^\r]+\r\n/,'')));
  await loadSpacecloud(e,{force:true,from:'2026-10-01',to:'2026-10-31'});
  assert.equal((await(await getReservations({env:e,request:req})).json()).results.length,1);
  globalThis.fetch=async()=>{throw Error('offline')};await loadSpacecloud(e,{force:true});
  assert.equal((await(await getReservations({env:e,request:req})).json()).results.length,1);
  globalThis.fetch=async()=>response(calendar());await loadSpacecloud(e,{force:true});
  globalThis.fetch=async()=>{throw Error('offline')};await loadSpacecloud(e,{force:true});
  assert.equal((await(await getReservations({env:e,request:req})).json()).results.length,0);
  t.mock.timers.tick(8*86400000);
  // Crossing the original end time must not resurrect a cancelled paid slot.
  assert.equal((await(await getReservations({env:e,request:req})).json()).results.length,0);
 }finally{globalThis.fetch=original;e.sqlite.close();}
});

test('reconciliation keeps local/past bookings, requires a healthy room feed, and uses unfiltered source rows',()=>{
 const now=Date.parse('2026-11-01T08:00:00Z');
 const linked={code:'SC1-0123456789abcdef',space:'r1',date:'2026-11-08',start_min:600,end_min:840,customer_name:'예약 일정',channel:'spacecloud',status:'confirmed'};
 const info={configured:true,rooms:[{space:'r1',updated_at:now,error:null,stale:false}]};
 const same={...linked,external:true,code:'SC1-fedcba9876543210'};
 assert.equal(mergeCalendarRows([linked],[],{info,now}).length,0);
 assert.equal(mergeCalendarRows([linked],[],{info,now,sourceRows:[same]}).length,1);
 for(const changed of [{code:'R1'},{channel:'phone'},{date:'2026-10-31'}]) assert.equal(mergeCalendarRows([{...linked,...changed}],[],{info,now}).length,1);
 for(const changed of [{configured:false},{error:'offline'},{rooms:[]},{rooms:[{space:'r1',updated_at:now,error:'offline'}]},{rooms:[{space:'r1',updated_at:now,stale:true}]}])assert.equal(mergeCalendarRows([linked],[],{info:{...info,...changed},now}).length,1);
 assert.equal(mergeCalendarRows([linked],[],{now}).length,1);
});

test('uses the Workers-supported manual redirect policy and refuses redirected feeds', async()=>{
 const e=env();let calls=0;
 const fetcher=async(u,init)=>{calls++;assert.equal(init.redirect,'manual');return new Response('',{status:302,headers:{location:'https://untrusted.invalid/private'}});};
 const data=await loadSpacecloud(e,{fetcher,force:true,now:3000000});
 assert.equal(calls,1);assert.equal(data.results.length,0);assert(data.info.rooms[0].error.includes('HTTP 302'));
});

test('SpaceCloud actual revenue is idempotent and included in totals, channel shares and dashboard', async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-25T03:00:00Z')});
 const e=env(); const original=globalThis.fetch;
 globalThis.fetch=async()=>response(calendar(event('revenue','20261024T100000','20261024T120000')));
 try {
  const feed=await loadSpacecloud(e); const sourceCode=feed.results[0].code;
  const post=body=>createReservation({request:new Request('https://test.invalid/api/admin/reservations',{method:'POST',headers,body:JSON.stringify(body)}),env:e});
  assert.equal((await post({sourceCode,amount:123.5,paid_at:'2026-10-20'})).status,400);
  assert.equal((await post({sourceCode,amount:100000})).status,400);
  const first=await post({sourceCode,amount:100000,paid_at:'2026-10-20',space:'r5',channel:'naver'});
  assert.equal(first.status,200);const data=await first.json();assert.equal(data.item.channel,'spacecloud');assert.equal(data.item.space,'r1');
  const again=await(await post({sourceCode,amount:900000,paid_at:'2026-10-20'})).json();assert(again.already);assert.equal(again.item.amount,100000);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,1);
  e.sqlite.exec("INSERT INTO reservations (code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at) VALUES ('NAVER1','confirmed','r2','2026-10-24',600,720,'네이버 고객','naver',50000,'card_online','paid','2026-10-22')");
  e.sqlite.exec("INSERT INTO orders (oid,status,product_id,product_name,qty,amount,buyer_name,buyer_phone,pay_method,device,test_mode,paid_at,start_date) VALUES ('WEB1','paid','cowork-day','이용권',1,10000,'홈페이지','01012345678','card','pc',0,'2026-10-23','2026-10-24')");
  const {onRequestGet:getSales}=await import('../functions/api/admin/sales.js');
  const query=async tail=>(await getSales({request:new Request('https://test.invalid/api/admin/sales?year=2026'+tail,{headers}),env:e})).json();
  const sales=await query('');assert.equal(sales.total,160000);assert.equal(sales.byChannel.spacecloud.amount,100000);assert.equal(sales.byChannel.naver.amount,50000);assert.equal(sales.byChannel.web.amount,10000);assert.equal(sales.unrecordedSpacecloud,0);
  assert.equal(Object.values(sales.byChannel).reduce((n,x)=>n+x.amount,0),sales.total);
  assert.equal((await query('&orders=0')).total,150000);assert.equal((await query('&basis=paid')).total,160000);
  const dash=await(await getDashboard({request:new Request('https://test.invalid/api/admin/dashboard',{headers}),env:e})).json();assert.equal(dash.month.byChannel.spacecloud.amount,100000);
  e.sqlite.exec("UPDATE reservations SET refund_amount=20000,pay_status='refunded' WHERE channel='spacecloud'");
  assert.equal((await query('')).byChannel.spacecloud.amount,80000);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});

test('multi-day calendar slots cannot accidentally book the full payment on every date',async()=>{
 const e=env();const original=globalThis.fetch;globalThis.fetch=async()=>response(calendar(event()));
 try {const rows=await loadSpacecloud(e);const result=await createReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'POST',headers,body:JSON.stringify({sourceCode:rows.results[0].code,amount:100000,paid_at:'2026-10-20'})})});assert.equal(result.status,400);assert.equal(e.sqlite.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,0);}
 finally{globalThis.fetch=original;e.sqlite.close();}
});

test('settlement import previews without writes, rejects ambiguity, and totals gross less refund once', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-25T03:00:00Z')});
  const {onRequestPost:importSales}=await import('../functions/api/admin/spacecloud-import.js');
  const {onRequestGet:sales}=await import('../functions/api/admin/sales.js');
  const e=env(null);const call=async(action,rows)=>importSales({env:e,request:new Request('https://example.test/api/admin/spacecloud-import',{method:'POST',headers,body:JSON.stringify({action,rows})})});
  const row={reservation_id:'1234',venue:'소셜팩토리 건대 (초특가)',use_date:'2026-10-19',end_date:'2026-10-19',paid_at:'2026-10-18',amount:20000,refund_amount:2000};
  assert.equal((await (await call('preview',[row])).json()).total,18000);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sales').get().n,0);
  await call('commit',[row]);await call('commit',[row]);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sales').get().n,1);
  const d=await (await sales({env:e,request:new Request('https://example.test/api/admin/sales?year=2026',{headers})})).json();
  assert.equal(d.total,18000);assert.equal(d.byChannel.spacecloud.amount,18000);assert.equal(d.thisMonth.total,18000);
  const dash=await(await getDashboard({env:e,request:new Request('https://example.test/api/admin/dashboard',{headers})})).json();assert.equal(dash.month.total,18000);
  for(const changed of [{amount:21000},{venue:'다른 지점'},{refund_amount:20001},{paid_at:'2026-02-30'}]) assert.equal((await call('commit',[{...row,...changed}])).status,409);
  assert.equal((await call('commit',[row,row])).status,409);
  assert.equal(e.sqlite.prepare('SELECT amount FROM spacecloud_sales').get().amount,20000);
  const anonymous=await importSales({env:e,request:new Request('https://example.test/',{method:'POST'})});assert.equal(anonymous.status,401);
});

test('settlement linked to a calendar-backed manual sale does not count twice',async()=>{
  const {onRequestPost:importSales}=await import('../functions/api/admin/spacecloud-import.js');
  const {onRequestGet:sales}=await import('../functions/api/admin/sales.js');
  const e=env();const raw=calendar(event('linked','20261024T100000','20261024T120000'));
  const originalFetch=globalThis.fetch;globalThis.fetch=async()=>response(raw);
  try{
    const [source]= (await loadSpacecloud(e)).results;
    await createReservation({env:e,request:new Request('https://example.test/',{method:'POST',headers,body:JSON.stringify({sourceCode:source.code,amount:20000,paid_at:'2026-10-23'})})});
    const row={reservation_id:'123',venue:'소셜팩토리 건대 (초특가)',use_date:'2026-10-24',end_date:'2026-10-24',paid_at:'2026-10-23',amount:20000,refund_amount:0};
    const r=await importSales({env:e,request:new Request('https://example.test/',{method:'POST',headers,body:JSON.stringify({action:'commit',rows:[row]})})});assert.equal(r.status,200);
    const d=await(await sales({env:e,request:new Request('https://example.test/?year=2026',{headers})})).json();assert.equal(d.total,20000);assert.equal(d.n,1);assert.equal(d.unrecordedSpacecloud,0);
    assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
  }finally{globalThis.fetch=originalFetch;}
});

test('automatic collection accepts a verified payment beside a separate same-day manual booking', async t => {
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-08T20:31:00+09:00')});
  const e = env({r2:url(2),r3:url(3)});
  const seminar = event('seminar','20261108T100000','20261108T130000').replace(/URL:[^\r]+\r\n/, '');
  const paidBooking = event('paid','20261108T170000','20261108T220000').replace('/123','/987');
  const original = globalThis.fetch;
  globalThis.fetch = async u => response(calendar(String(u) === url(2) ? seminar : paidBooking));
  t.after(() => { globalThis.fetch = original; e.sqlite.close(); });
  const {onRequestPost:sync} = await import('../functions/api/spacecloud-sync.js');
  const {createCode,exchange} = await import('../functions/_lib/spacecloud-sync.js');
  const {token} = await exchange(e, await createCode(e));
  const [manual] = (await loadSpacecloud(e)).results.filter(x => x.space === 'r2');
  const create = await createReservation({env:e,request:new Request('https://example.test/',{
    method:'POST',headers,body:JSON.stringify({sourceCode:manual.code,amount:55000,paid_at:'2026-11-01'})
  })});
  assert.equal(create.status,200);
  const legacyCode = 'SC2-0000000000000000';
  e.sqlite.prepare('UPDATE reservations SET code=? WHERE code=?').run(legacyCode,manual.code);
  e.sqlite.exec(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at)
    VALUES('OLD','cancelled','r1','2026-11-08',600,780,'기존 세미나','spacecloud',40000,'spacecloud','paid','2026-11-01')`);
  e.sqlite.prepare('INSERT INTO reservation_payment_relinks(original_code,replacement_code) VALUES(?,?)').run('OLD',legacyCode);
  const row = {reservation_id:'987',venue:'소셜팩토리 건대 (초특가)',use_date:'2026-11-08',
    end_date:'2026-11-08',paid_at:'2026-11-08',amount:100000,refund_amount:0};
  const collect = rows => sync({env:e,request:new Request('https://example.test/api/spacecloud-sync',{
    method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify({action:'sync',complete:true,observed_at:Date.now(),rows})
  })});
  const salesSummary = async (part = '') => (await getSales({env:e,request:new Request(
    'https://example.test/?year=2026'+part,{headers})})).json();
  e.sqlite.exec(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at)
    VALUES('UNVERIFIED','confirmed','r3','2026-11-08',1020,1320,'수기 일정','spacecloud',50000,'spacecloud','paid','2026-11-08')`);
  const before = await salesSummary();
  assert.equal(before.unrecordedSpacecloud,0); // The manual slot masks it on the reservation list.
  assert.deepEqual(before.spacecloudPaymentGaps,{count:1,rows:[
    {reservation_id:'987',date:'2026-11-08',space:'r3',date_conflict:false}
  ]});
  e.sqlite.prepare("DELETE FROM reservations WHERE code='UNVERIFIED'").run();
  e.sqlite.prepare(`INSERT INTO spacecloud_sync_audit(reservation_id,observed_at,after_refund,action,reason)
    VALUES(?,?,0,'review',?)`).run(row.reservation_id,Date.now()-60000,'같은 이용일의 기존 스페이스클라우드 매출 확인 필요');
  const run = await (await collect([row])).json();
  assert.equal(run.counts.added,1);
  await collect([row]);
  const unverified = await (await collect([{...row,reservation_id:'988'}])).json();
  assert.equal(unverified.counts.review,1);
  const {onRequestGet:syncStatus} = await import('../functions/api/admin/spacecloud-sync.js');
  const status = await (await syncStatus({env:e,request:new Request('https://example.test/',{headers})})).json();
  assert.deepEqual(status.review.map(x=>x.reservation_id),['988']);
  const reservations = await (await getReservations({env:e,request:new Request(
    'https://example.test/?from=2026-11-08&to=2026-11-08',{headers})})).json();
  assert.equal(reservations.results.find(r=>r.external && r.space==='r3').payment.amount,100000);
  const sales = await salesSummary();
  assert.deepEqual(sales.spacecloudPaymentGaps,{count:0,rows:[]});
  assert.equal(sales.total,155000);
  assert.equal(sales.n,2);
  const fast = await salesSummary('&part=summary');
  assert.equal(fast.total, sales.total);
  assert.deepEqual(fast.allTime, sales.allTime);
  assert.deepEqual(fast.thisMonth, sales.thisMonth);
  assert.deepEqual(fast.lastMonth, sales.lastMonth);
  assert.equal(fast.spacecloudPaymentGaps, undefined);
  const calendarSummary = await salesSummary('&part=spacecloud');
  assert.deepEqual(calendarSummary.spacecloudPaymentGaps, sales.spacecloudPaymentGaps);
  assert.equal(calendarSummary.unrecordedSpacecloud, sales.unrecordedSpacecloud);
  assert.equal(calendarSummary.total, undefined);
});

test('pre-settlement payment and later settlement share one ID; future use is counted by paid month',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-10-25T03:00:00Z')});
 const {onRequestPost:importSales}=await import('../functions/api/admin/spacecloud-import.js');
 const {onRequestGet:sales}=await import('../functions/api/admin/sales.js');
 const e=env(null);const row={reservation_id:'999',venue:'소셜팩토리 건대 (초특가)',use_date:'2026-11-06',end_date:'2026-11-06',paid_at:'2026-10-24',amount:45000,refund_amount:0};
 const call=(rows,source)=>importSales({env:e,request:new Request('https://example.test/',{method:'POST',headers,body:JSON.stringify({action:'commit',rows,source})})});
 await call([row],'host-draft');await call([row],'settlement-xlsx');
 const get=async basis=>(await(await sales({env:e,request:new Request('https://example.test/?year=2026'+(basis?'&basis='+basis:''),{headers})})).json());
 const paid=await get('paid');assert.equal(paid.basis,'paid');assert.equal(paid.total,45000);assert.equal(paid.n,1);assert.equal(paid.months[9].total,45000);assert.equal(paid.months[10].total,0);
 const use=await get();assert.equal(use.basis,'use');assert.equal(use.months[9].total,0);assert.equal(use.months[10].total,45000);
 const d=await(await getDashboard({env:e,request:new Request('https://example.test/',{headers})})).json();assert.equal(d.basis,'use');assert.equal(d.month.total,0);
 assert.equal((await call([{...row,refund_amount:45000}],'host-draft')).status,409);
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sales').get().n,1);
});

test('an explicitly relinked replacement payment counts once and preserves original payment and refund evidence', async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-01T08:00:00Z')});
 const e=env(null);
 const {onRequestGet:getSales}=await import('../functions/api/admin/sales.js');
 const query=async()=>(await(await getSales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json());
 e.sqlite.exec(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at)
 VALUES('OLD1','confirmed','r1','2026-11-08',600,840,'예약 일정','spacecloud',40000,'spacecloud','paid','2026-11-01'),
 ('NEW2','confirmed','r2','2026-11-08',600,780,'예약 일정','spacecloud',55000,'spacecloud','paid','2026-11-01')`);
 assert.equal((await query()).total,95000);
 const link=()=>e.sqlite.exec("INSERT INTO reservation_payment_relinks(original_code,replacement_code,note) VALUES('OLD1','NEW2','관리자 확인: 같은 예약의 대체 결제 기록') ON CONFLICT(original_code) DO NOTHING");
 link();link();
 const result=await query();assert.equal(result.total,55000);assert.equal(result.n,1);
 assert.equal(result.bySpace.r1.amount,0);assert.equal(result.bySpace.r2.amount,55000);
 assert.equal(result.byChannel.spacecloud.amount,55000);assert.equal(result.thisMonth.total,55000);
 const dash=await(await getDashboard({env:e,request:new Request('https://test.invalid/api/admin/dashboard',{headers})})).json();
 assert.equal(dash.month.total,55000);assert.equal(dash.month.reservationsN,1);
 assert.deepEqual({...e.sqlite.prepare("SELECT amount,refund_amount,paid_at FROM reservations WHERE code='OLD1'").get()},
  {amount:40000,refund_amount:0,paid_at:'2026-11-01'});
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,2);
 // A later settlement link to the original must not reintroduce its amount.
 e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space,linked_code) VALUES('999','2026-11-08','2026-11-08','2026-11-01',40000,0,'r1','OLD1')");
 assert.equal((await query()).total,55000);
 e.sqlite.exec("UPDATE reservations SET refund_amount=10000,pay_status='refunded' WHERE code='NEW2'");
 const refunded=await query();assert.equal(refunded.total,45000);assert.equal(refunded.refunds,10000);
 e.sqlite.close();
});

test('verified host-added amounts can be registered and edited beside unrelated same-day imports, without duplicates',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-01T08:00:00Z')});
 const e=env({r3:url(3)}),original=globalThis.fetch;
 const raw=calendar(event('changing-uid','20261030T220000','20261031T000000').replace(/URL:[^\r]+\r\n/,''));
 globalThis.fetch=async()=>response(raw);
 try{
  e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('888','2026-10-30','2026-10-30','2026-10-25',50000,0,'r3')");
  const source=(await loadSpacecloud(e)).results[0];
  const post=body=>createReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'POST',headers,body:JSON.stringify(body)})});
  const body={sourceCode:source.code,amount:30000,paid_at:'2026-10-30'};
  const created=await post(body);assert.equal(created.status,200);
  assert.equal((await(await post(body)).json()).already,true);
  const saved=(await created.json()).item;
  const updated=await updateReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'PATCH',headers,body:JSON.stringify({...saved,action:'update',amount:35000})})});
  assert.equal(updated.status,200);assert.equal((await updated.json()).item.amount,35000);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sales').get().n,1);
  const {onRequestGet:sales}=await import('../functions/api/admin/sales.js');
  const total=await(await sales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json();
  assert.equal(total.total,85000);assert.equal(total.n,2);
  // Even an unlinked imported payment for this exact booking remains protected.
  globalThis.fetch=async()=>response(raw.replace('END:VEVENT','URL:https://partner.spacecloud.kr/reservation/888\r\nEND:VEVENT'));
  await loadSpacecloud(e,{force:true});
  const ownImport=await updateReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'PATCH',headers,body:JSON.stringify({...saved,action:'update',amount:36000})})});
  assert.equal(ownImport.status,400);
  globalThis.fetch=async()=>response(raw);await loadSpacecloud(e,{force:true});
  // A copied slot under a legacy code is recognized rather than charged again.
  e.sqlite.prepare("UPDATE reservations SET code='SC3-0000000000000000'").run();
  assert.equal((await(await post(body)).json()).already,true);
  assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
  // Ordinary unverified entries keep the existing same-day ambiguity check.
  assert.equal((await post({space:'r3',date:'2026-10-30',start_min:600,end_min:720,customer_name:'다른 예약',channel:'spacecloud',amount:10000,pay_method:'spacecloud',paid_at:'2026-10-30'})).status,400);
 }finally{globalThis.fetch=original;e.sqlite.close();}
});

test('a free room change keeps the existing payment beside same-day imports and follows the moved source once',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-23T12:00:00+09:00')});
 for(const ownLinked of [false,true]){
  const e=env({r2:url(2),r4:url(4)});let moved=false;
  const raw=calendar(event('manual','20261123T130000','20261123T170000').replace(/URL:[^\r]+\r\n/,''));
  const original=globalThis.fetch;globalThis.fetch=async input=>response(moved==='both'||new URL(input).searchParams.get('product_id')===(moved?'4':'2')?raw:calendar());
  try{
   const source=(await loadSpacecloud(e)).results[0];
   const created=await createReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'POST',headers,body:JSON.stringify({sourceCode:source.code,amount:120000,paid_at:'2026-10-27'})})});
   assert.equal(created.status,200);const saved=(await created.json()).item;
   e.sqlite.prepare('INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space,linked_code) VALUES(?,?,?,?,?,0,?,?)')
    .run('987','2026-11-23','2026-11-23','2026-10-27',ownLinked?120000:160000,ownLinked?'r2':'r5',ownLinked?saved.code:null);
   const patch=fields=>updateReservation({env:e,request:new Request('https://test.invalid/api/admin/reservations',{method:'PATCH',headers,body:JSON.stringify({...saved,action:'update',space:'r4',list_amount:140000,...fields})})});
   // Money, payment identity and revenue dates remain protected.
   for(const fields of [{amount:140000},{pay_method:'bank_other'},{paid_at:'2026-11-23'},...(ownLinked?[{date:'2026-11-24'}]:[])])assert.equal((await patch(fields)).status,400,JSON.stringify(fields));
   e.sqlite.exec("INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status) VALUES('CLASH','confirmed','r4','2026-11-23',840,900,'다른 예약','phone',0,'card_offline','unpaid')");
   assert.equal((await patch({})).status,409);
   assert.equal(e.sqlite.prepare('SELECT space FROM reservations WHERE code=?').get(saved.code).space,'r2');
   e.sqlite.exec("DELETE FROM reservations WHERE code='CLASH'");
   moved='both';await loadSpacecloud(e,{force:true});
   assert.equal((await patch({})).status,409,'a simultaneous matching event in both rooms is still a genuine conflict');
   // The connected host calendar is moved too, so source refresh cannot restore room 2.
   moved=true;await loadSpacecloud(e,{force:true});
   const changed=await patch({});assert.equal(changed.status,200);
   const item=(await changed.json()).item;assert.equal(item.space,'r4');assert.equal(item.amount,120000);assert.equal(item.list_amount,140000);assert.equal(item.paid_at,'2026-10-27');assert.equal(item.pay_method,'spacecloud');
   const rows=(await(await getReservations({env:e,request:new Request('https://test.invalid/api/admin/reservations?from=2026-11-23&to=2026-11-23',{headers})})).json()).results;
   assert.equal(rows.length,1);assert.equal(rows[0].space,'r4');assert.equal(rows[0].code,saved.code);
   assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
   assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sales').get().n,1);
   const sales=await(await getSales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json();
   assert.equal(sales.total,ownLinked?120000:280000);assert.equal(sales.n,ownLinked?1:2);
  }finally{globalThis.fetch=original;e.sqlite.close();}
 }
});

test('own overnight SpaceCloud blocks stay out of schedules and manual sales after refund even while the feed still lists them', async t => {
  t.mock.timers.enable({ apis:['Date'], now:Date.parse('2026-11-01T00:30:00+09:00') });
  const e = env({ r1:url(1), r2:url(2) });
  t.after(() => e.sqlite.close());
  const code = 'B261031-OWNTEST', marker = 'SFWEB:' + code;
  const previous = '2026-10-31', today = '2026-11-01';
  const blockEvent = (uid, start, end) => event(uid,start,end)
    .replace('SUMMARY:예약 일정','SUMMARY:' + marker)
    .replace(/URL:[^\r]+\r\n/,'');
  const first = blockEvent('own-before-midnight','20261031T220000','20261101T000000');
  const second = blockEvent('own-after-midnight','20261101T000000','20261101T020000');
  const genuine = event('real-spacecloud','20261101T100000','20261101T120000');
  const differentPeriod = blockEvent('own-title-different-period','20261101T140000','20261101T160000');
  const realUrl = 'https://partner.spacecloud.kr/reservation/987654';
  const realLink = blockEvent('own-title-with-payment-link','20261101T000000','20261101T020000')
    .replace('END:VEVENT','URL:' + realUrl + '\r\nEND:VEVENT');
  // An identical title with a different room or time is still a separate event.
  t.mock.method(globalThis,'fetch',async input => {
    const product = new URL(input).searchParams.get('product_id');
    assert(['1','2'].includes(product));
    return response(product === '1' ? calendar(first,second,genuine,differentPeriod,realLink) : calendar(second));
  });
  await prepareBookings(e);
  e.sqlite.prepare(`INSERT INTO booking_requests
    (code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id)
    VALUES(?,'overnight-fixture','fixture','awaiting_payment','r1',?,1320,1560,2,'김민수','01012345678','meeting',15000,1,'fixture','pending','99')`)
    .run(code,previous);
  assert.equal((await applyBookingPayment(e,{ code,id:'99',state:'paid' })).ok,true);
  e.sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r1',?,1320,1560,?,'fixture-token','blocked',?,?)`).run(code,previous,marker,Date.now(),Date.now());
  const endpoint = (path, body) => new Request('https://test.invalid' + path,
    { headers, ...(body ? { method:'POST', body:JSON.stringify(body) } : {}) });
  const get = async (handler, path) => {
    const result = await handler({ request:endpoint(path), env:e });
    assert.equal(result.status,200);
    return result.json();
  };
  const post = sourceCode => createReservation({ env:e,
    request:endpoint('/api/admin/reservations',{ sourceCode,amount:15000,paid_at:today }) });
  const range = '/api/admin/reservations?from=' + previous + '&to=' + today;
  const own = await calendarRows(parseCalendar(calendar(first,second)),'r1',Date.now());
  const before = await get(getReservations,range);
  assert.equal(before.results.length,5);
  assert.equal(before.results.filter(row => row.code === code).length,1);
  assert.equal(before.results.filter(row => row.external && row.space === 'r1').length,3);
  assert(before.results.some(row => row.source_url === realUrl));
  const todayOnly = await get(getReservations,'/api/admin/reservations?from=' + today + '&to=' + today + '&space=r1');
  assert.equal(todayOnly.results.filter(row => row.code === code).length,1);
  assert(!todayOnly.results.some(row => own.some(block => block.code === row.code)));
  const searched = await get(getReservations,range + '&q=' + encodeURIComponent(marker));
  assert.deepEqual(searched.results.filter(row => row.external).map(row => row.space + '/' + row.start_min).sort(),['r1/0','r1/840','r2/0']);
  const dashboard = await get(getDashboard,'/api/admin/dashboard');
  assert.equal(dashboard.counts.today,5);
  assert.equal(dashboard.basis,'use');
  assert.equal(dashboard.month.total,0); // October-start overnight bookings do not become November revenue.
  const monitor = await get(getBoard,'/api/admin/reservation-board');
  assert.equal(monitor.reservations.length,5);
  assert.equal(monitor.reservations.filter(row => row.room === 'r1' && row.continued).length,1);
  assert.deepEqual((await get(getPublicBoard,'/api/board/schedule')).reservations,monitor.reservations);
  const beforeSales = await get(getSales,'/api/admin/sales?year=2026');
  assert.equal(beforeSales.total,15000);
  assert.equal(beforeSales.months[9].total,15000);
  assert.equal(beforeSales.months[10].total,0);
  assert.equal(beforeSales.byChannel.web.amount,15000);
  assert.equal(beforeSales.unrecordedSpacecloud,4);

  // Confirm release in our ledger while the upstream iCal feed still shows its old copies.
  assert.equal((await applyBookingPayment(e,{ code,id:'99',state:'refunded',refund_amount:15000 })).ok,true);
  e.sqlite.prepare("UPDATE spacecloud_blocks SET state='released',cancel_requested=1 WHERE code=?").run(code);
  await loadSpacecloud(e,{ force:true });
  for (const row of own) {
    const rejected = await post(row.code);
    assert.equal(rejected.status,409);
    assert.equal((await rejected.json()).error,'booking-payment-linked');
  }
  const remaining = await get(getReservations,range + '&status=confirmed');
  assert.equal(remaining.results.length,4);
  assert.equal((await get(getDashboard,'/api/admin/dashboard')).counts.today,4);
  assert.equal((await get(getBoard,'/api/admin/reservation-board')).reservations.length,4);
  assert.equal((await get(getPublicBoard,'/api/board/schedule')).reservations.length,4);
  const afterSales = await get(getSales,'/api/admin/sales?year=2026');
  assert.equal(afterSales.total,0);
  assert.equal(afterSales.refunds,15000);
  assert.equal(afterSales.unrecordedSpacecloud,4);
  const real = remaining.results.find(row => row.space === 'r1' && row.external && row.start_min === 600);
  assert.equal((await post(real.code)).status,200);
  const recorded = await get(getSales,'/api/admin/sales?year=2026');
  assert.equal(recorded.total,15000);
  assert.equal(recorded.byChannel.spacecloud.amount,15000);
  assert.equal(recorded.unrecordedSpacecloud,3);
});

test('public board shows the original admin reservation once while retaining genuine overlapping bookings',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-18T16:10:00+09:00')});
 const e=env({r3:url(3)});t.after(()=>e.sqlite.close());
 const syncCode='BADM'+'a'.repeat(32),marker='SFWEB:'+syncCode;
 const own=event('admin-hold','20261118T160000','20261118T170000')
   .replace('SUMMARY:예약 일정','SUMMARY:'+marker).replace(/URL:[^\r]+\r\n/,'');
 const other=event('real-paid-booking','20261118T160000','20261118T170000').replace('SUMMARY:예약 일정','SUMMARY:김민수');
 t.mock.method(globalThis,'fetch',async()=>response(calendar(own,other)));
 await prepareBookings(e);
 e.sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method)
   VALUES('R261117-MDA5','confirmed','r3','2026-11-18',960,1020,'정진수','kakao',0,'bank_blank')`).run();
 e.sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
   VALUES(?,'r3','2026-11-18',960,1020,?,'test-token','blocked',1,1)`).run(syncCode,marker);
 const read=async()=>{const result=await getPublicBoard({env:e});assert.equal(result.status,200);return result.json();};
 const data=await read();
 assert.deepEqual(data.reservations.map(r=>r.name).sort(),['김○수','정○수']);
 assert(data.reservations.every(r=>r.room==='r3' && r.end-r.start===3600000));
 assert(!JSON.stringify(data).includes('SFWEB'));assert(!JSON.stringify(data).includes('R261117-MDA5'));
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
 // A stale upstream hold must not reappear after the original is cancelled/released.
 e.sqlite.exec("UPDATE reservations SET status='cancelled'; UPDATE spacecloud_blocks SET state='released'");
 assert.deepEqual((await read()).reservations.map(r=>r.name),['김○수']);
});

test('an extended manual booking replaces its completed earlier version and stays corrected after expiry',async()=>{
 const e=env();
 const manual=(uid,start,end)=>event(uid,start,end).replace(/URL:[^\r]+\r\n/,'').replace('SUMMARY:예약 일정','SUMMARY:클라이온 (부가사용)');
 let body=calendar(manual('old','20261113T100000','20261113T120000'));
 const fetcher=async()=>response(body);
 const first=await loadSpacecloud(e,{fetcher,force:true,now:Date.parse('2026-11-13T11:00:00+09:00')});
 body=calendar(manual('new','20261113T100000','20261113T140000'));
 const latest=await loadSpacecloud(e,{fetcher,force:true,now:Date.parse('2026-11-13T12:30:00+09:00')});
 assert.deepEqual(latest.results.map(r=>[r.date,r.start_min,r.end_min]),[['2026-11-13',600,840]]);
 assert.equal(e.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_calendar_history WHERE source='feed_superseded'").get().n,1);
 body=calendar();
 const expired=await loadSpacecloud(e,{fetcher,force:true,now:Date.parse('2026-11-14T01:00:00+09:00')});
 assert.equal(expired.results.length,1);assert.equal(expired.results[0].end_min,840);
 assert.notEqual(expired.results[0].code,first.results[0].code);
 // Neither an upstream failure nor a narrow month query can resurrect the old slot.
 const failed=await loadSpacecloud(e,{fetcher:async()=>{throw Error('offline')},force:true,now:Date.parse('2026-11-14T02:00:00+09:00'),from:'2026-11-13',to:'2026-11-13'});
 assert.equal(failed.results.length,1);assert.equal(failed.results[0].end_min,840);
 e.sqlite.close();
});

test('manual sessions remain separate when both are current, on different dates, or do not overlap',async()=>{
 const e=env(),now=Date.parse('2026-11-13T12:30:00+09:00');
 const manual=(uid,start,end)=>event(uid,start,end).replace(/URL:[^\r]+\r\n/,'');
 let body=calendar(manual('previous-day','20261112T100000','20261112T120000'),
  manual('morning','20261113T080000','20261113T100000'),manual('old','20261113T100000','20261113T120000'));
 const fetcher=async()=>response(body);
 await loadSpacecloud(e,{fetcher,force:true,now:now-86400000});
 body=calendar(manual('explicit-one','20261113T100000','20261113T120000'),manual('explicit-two','20261113T100000','20261113T140000'));
 const result=await loadSpacecloud(e,{fetcher,force:true,now});
 assert.equal(result.results.length,4);
 assert.equal(e.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_calendar_history WHERE source='feed_superseded'").get().n,0);
 e.sqlite.close();
});

test('a failed replacement fetch cannot retire a completed manual booking',async()=>{
 const e=env(),before=Date.parse('2026-11-13T11:00:00+09:00');
 const first=await loadSpacecloud(e,{fetcher:async()=>response(calendar(event('manual','20261113T100000','20261113T120000').replace(/URL:[^\r]+\r\n/,''))),force:true,now:before});
 const failed=await loadSpacecloud(e,{fetcher:async()=>response('broken'),force:true,now:before+7200000});
 assert.equal(failed.results.length,1);assert.equal(failed.results[0].code,first.results[0].code);
 assert.equal(e.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_calendar_history WHERE source='feed_superseded'").get().n,0);
 e.sqlite.close();
});

test('payment booking IDs replace old archived dates and rooms even outside the requested date filter',async()=>{
 const e=env({r1:url(1),r2:url(2)}),before=Date.parse('2026-11-12T11:00:00+09:00'),after=Date.parse('2026-11-13T12:30:00+09:00');
 let changed=false;
 const fetcher=async u=>response(calendar(...(changed ? u===url(2)?[event('moved','20261115T100000','20261115T140000')]:[] : u===url(1)?[event('old','20261112T100000','20261112T120000')]:[])));
 await loadSpacecloud(e,{fetcher,force:true,now:before});changed=true;
 const oldMonth=await loadSpacecloud(e,{fetcher,force:true,now:after,from:'2026-11-12',to:'2026-11-12'});
 assert.equal(oldMonth.results.length,0);
 const result=await loadSpacecloud(e,{fetcher,now:after+1000});
 assert.deepEqual(result.results.map(r=>[r.space,r.date,r.start_min,r.end_min]),[['r2','2026-11-15',600,840]]);
 e.sqlite.close();
});

test('superseded past payment-linked slots leave the timetable without changing the revenue ledger',async t=>{
 t.mock.timers.enable({apis:['Date'],now:Date.parse('2026-11-13T11:00:00+09:00')});
 const e=env(),original=globalThis.fetch;
 const manual=(uid,end)=>event(uid,'20261113T100000',end).replace(/URL:[^\r]+\r\n/,'');
 let body=calendar(manual('old','20261113T120000'));globalThis.fetch=async()=>response(body);
 try {
  const old=await loadSpacecloud(e,{force:true});const code=old.results[0].code;
  e.sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at)
   VALUES(?,'confirmed','r1','2026-11-13',600,720,'예약 일정','spacecloud',40000,'spacecloud','paid','2026-11-13')`).run(code);
  t.mock.timers.tick(90*60000);body=calendar(manual('new','20261113T140000'));
  await loadSpacecloud(e,{force:true});
  const req=new Request('https://test.invalid/api/admin/reservations?from=2026-11-13&to=2026-11-13',{headers});
  const result=await(await getReservations({env:e,request:req})).json();
  assert.equal(result.results.length,1);assert.equal(result.results[0].end_min,840);
  assert.equal(e.sqlite.prepare('SELECT amount FROM reservations WHERE code=?').get(code).amount,40000);
  const sales=await(await getSales({env:e,request:new Request('https://test.invalid/api/admin/sales?year=2026',{headers})})).json();
  assert.equal(sales.total,40000);assert.equal(sales.n,1);
  // Restoring the exact original slot also restores its existing payment copy.
  body=calendar(manual('restored','20261113T120000'));await loadSpacecloud(e,{force:true});
  const restored=await(await getReservations({env:e,request:req})).json();
  assert.equal(restored.results.length,1);assert.equal(restored.results[0].code,code);
 } finally {globalThis.fetch=original;e.sqlite.close();}
});

test('authoritative monthly host snapshots reconcile manual date/room/name changes, cancellation and restoration while preserving sales',async()=>{
 const {beginHostCalendar,finishHostCalendar,requestHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)])));
 const before=Date.parse('2026-10-30T00:00:00Z'),now=Date.parse('2026-11-13T04:00:00Z');
 let body=calendar(event('old','20261031T100000','20261031T120000').replace(/URL:[^\r]+\r\n/,'').replace('SUMMARY:예약 일정','SUMMARY:이전 이름'));
 const fetcher=async u=>response(u===url(1)?body:calendar());
 const old=await loadSpacecloud(e,{fetcher,force:true,now:before});body=calendar();await loadSpacecloud(e,{fetcher,force:true,now});
 const code=old.results[0].code;
 e.sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at) VALUES(?,'confirmed','r1','2026-10-31',600,720,'이전 이름','spacecloud',40000,'spacecloud','paid','2026-10-31')`).run(code);
 const plan=await beginHostCalendar(e,{now:now+1000});
 const snapshots=plan.scopes.map(s=>({...s,events:s.space==='r2'&&s.month==='2026-11'?[
  {id:'55',date:'2026-11-08',start_min:840,end_min:1020,title:'최신 이름'},
  {id:'56',date:'2026-11-15',start_min:840,end_min:1020,title:'최신 이름'}]:[]}));
 const result=await finishHostCalendar(e,{observed_at:plan.observed_at,complete:true,snapshots});assert.equal(result.counts.removed,1);
 const latest=await loadSpacecloud(e,{fetcher,now:now+2000,from:'2026-10-01',to:'2026-11-30'});
 assert.deepEqual(latest.results.map(r=>[r.space,r.date,r.start_min,r.customer_name]),[['r2','2026-11-08',840,'최신 이름'],['r2','2026-11-15',840,'최신 이름']]);
 assert(latest.info.removed_linked_codes.includes(code));
 assert.equal(e.sqlite.prepare('SELECT amount FROM reservations WHERE code=?').get(code).amount,40000);
 // Even a stale iCal reappearance cannot resurrect the obsolete version.
 body=calendar(event('delayed','20261031T100000','20261031T120000').replace(/URL:[^\r]+\r\n/,'').replace('SUMMARY:예약 일정','SUMMARY:이전 이름'));
 assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:now+4000})).results.length,2);
 await requestHostCalendar(e,now+5000);const next=await beginHostCalendar(e,{now:now+6000});
 assert(next);await finishHostCalendar(e,{observed_at:next.observed_at,complete:true,snapshots:next.scopes.map(s=>({...s,events:s.space==='r1'&&s.month==='2026-10'?[{id:'55',date:'2026-10-31',start_min:600,end_min:720,title:'이전 이름'}]:[]}))});
 const restored=await loadSpacecloud(e,{fetcher,now:now+7000});assert.equal(restored.results.length,1);assert.equal(restored.results[0].code,code);
 assert(!restored.info.removed_linked_codes.includes(code));
 e.sqlite.close();
});

test('host snapshot validation is all-or-nothing and failed collection retains last verified schedules',async()=>{
 const {beginHostCalendar,finishHostCalendar,failHostCalendar,hostCalendarSummary}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),now=Date.parse('2026-11-13T04:00:00Z');
 await loadSpacecloud(e,{fetcher:async()=>response(calendar()),now});
 const plan=await beginHostCalendar(e,{now});const full=plan.scopes.map(s=>({...s,events:[]}));
 await assert.rejects(()=>finishHostCalendar(e,{observed_at:now,complete:true,snapshots:full.slice(1)}),{code:'host-calendar-incomplete'});
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_host_calendars').get().n,0);
 const bad=structuredClone(full);bad.at(-1).events=[{id:'4',date:'2026-12-01',start_min:600,end_min:500,title:'잘못된 시간'}];
 await assert.rejects(()=>finishHostCalendar(e,{observed_at:now,complete:true,snapshots:bad}));
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_host_calendar_removed').get().n,0);
 await failHostCalendar(e,now,'host-calendar-http');assert.equal((await hostCalendarSummary(e)).status,'error');
 await assert.rejects(()=>finishHostCalendar(e,{observed_at:now,complete:true,snapshots:full}),{code:'host-calendar-stale'});
 e.sqlite.close();
});

test('an older full host mirror cannot retain a website hold that the live feed has released',async()=>{
 const {beginHostCalendar,finishHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),now=Date.parse('2026-11-13T04:00:00Z');
 await loadSpacecloud(e,{fetcher:async()=>response(calendar()),now});
 e.sqlite.exec("INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at) VALUES('B261113-EXAMPLE','r1','2026-11-14',600,720,'SFWEB:B261113-EXAMPLE','test-token','released',1,1)");
 const plan=await beginHostCalendar(e,{now});
 await finishHostCalendar(e,{observed_at:now,complete:true,snapshots:plan.scopes.map(s=>({...s,events:s.space==='r1'&&s.month==='2026-11'?[{id:'88',date:'2026-11-14',start_min:600,end_min:720,title:'SFWEB:B261113-EXAMPLE'}]:[]}))});
 const result=await loadSpacecloud(e,{fetcher:async()=>response(calendar()),force:true,now:now+1000});
 assert.equal(result.results.length,0);e.sqlite.close();
});

test('the quick audit becomes due after ten seconds and preserves provider Retry-After backoff',async t=>{
 const {beginHostCalendar,finishHostCalendar,failHostCalendar,hostCalendarSummary}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const now=Date.parse('2026-11-13T04:00:00Z');t.mock.timers.enable({apis:['Date'],now});
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)])));
 await loadSpacecloud(e,{fetcher:async()=>response(calendar()),now});
 const plan=await beginHostCalendar(e,{now});await finishHostCalendar(e,{observed_at:now,complete:true,snapshots:plan.scopes.map(s=>({...s,events:[]}))});
 assert.equal((await hostCalendarSummary(e)).interval_ms,10000);
 assert.equal(await beginHostCalendar(e,{now:now+9999}),null);
 const next=await beginHostCalendar(e,{now:now+10000});assert(next);
 await failHostCalendar(e,next.observed_at,'host-calendar-rate-limit',120000);
 assert.equal(await beginHostCalendar(e,{now:now+90000}),null);
 assert(await beginHostCalendar(e,{now:now+120001}));e.sqlite.close();
});

test('paid booking moves and cancellations replace stale iCal occupancy without modifying imported revenue',async()=>{
 const {beginHostCalendar,finishHostCalendar,requestHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),now=Date.parse('2026-11-13T04:00:00Z');
 const old=event('stale','20261115T100000','20261115T120000');
 const fetcher=async u=>response(u===url(1)?calendar(old):calendar());
 await loadSpacecloud(e,{fetcher,now});
 e.sqlite.exec("INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES('123','2026-11-15','2026-11-15','2026-11-13',40000,0,'r1')");
 const plan=await beginHostCalendar(e,{now:now+1000});
 await finishHostCalendar(e,{observed_at:plan.observed_at,complete:true,snapshots:plan.scopes.map(s=>({...s,paid_ids:s.space==='r2'&&s.month==='2026-11'?['123']:[],events:s.space==='r2'&&s.month==='2026-11'?[{id:'123',date:'2026-11-16',start_min:840,end_min:960,title:'최신 예약자*',kind:'reservation'}]:[]}))});
 const moved=await loadSpacecloud(e,{fetcher,force:true,now:now+2000});
 assert.deepEqual(moved.results.map(r=>[r.space,r.date,r.start_min,r.end_min]),[['r2','2026-11-16',840,960]]);
 assert.equal(e.sqlite.prepare('SELECT amount FROM spacecloud_sales').get().amount,40000);
 await requestHostCalendar(e,now+3000);const cancel=await beginHostCalendar(e,{now:now+4000});
 await finishHostCalendar(e,{observed_at:cancel.observed_at,complete:true,snapshots:cancel.scopes.map(s=>({...s,paid_ids:[],events:[]}))});
 assert.equal((await loadSpacecloud(e,{fetcher,force:true,now:now+5000})).results.length,0);
 assert.equal(e.sqlite.prepare('SELECT amount FROM spacecloud_sales').get().amount,40000);e.sqlite.close();
});

test('a paid booking with observed but unsupported multi-day geometry is retained rather than treated as cancelled',async()=>{
 const {beginHostCalendar,finishHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),now=Date.parse('2026-11-13T04:00:00Z');
 const fetcher=async u=>response(u===url(1)?calendar(event('known','20261115T100000','20261115T120000')):calendar());
 const first=await loadSpacecloud(e,{fetcher,now});const plan=await beginHostCalendar(e,{now});
 await finishHostCalendar(e,{observed_at:now,complete:true,snapshots:plan.scopes.map(s=>({...s,paid_ids:s.space==='r2'&&s.month==='2026-11'?['123']:[],events:[]}))});
 const after=await loadSpacecloud(e,{fetcher,now:now+1000});assert.equal(after.results.length,1);assert.equal(after.results[0].code,first.results[0].code);e.sqlite.close();
});

test('next-month padding does not keep the previous date when a paid booking moves across the month boundary',async()=>{
 const {beginHostCalendar,finishHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),now=Date.parse('2026-11-13T04:00:00Z');
 const fetcher=async u=>response(u===url(1)?calendar(event('old','20261129T100000','20261129T120000')):calendar());
 await loadSpacecloud(e,{fetcher,now});const plan=await beginHostCalendar(e,{now});
 await finishHostCalendar(e,{observed_at:now,complete:true,snapshots:plan.scopes.map(s=>({...s,paid_ids:s.space==='r1'?['123']:[],events:s.space==='r1'&&s.month==='2026-12'?[{id:'123',date:'2026-12-01',start_min:600,end_min:720,title:'예약자*',kind:'reservation'}]:[]}))});
 const result=await loadSpacecloud(e,{fetcher,force:true,now:now+1000});assert.deepEqual(result.results.map(r=>r.date),['2026-12-01']);e.sqlite.close();
});


test('full host names stay in an admin-only table while the shared and public calendars retain the mask',async()=>{
 const {beginHostCalendar,finishHostCalendar}=await import('../functions/_lib/spacecloud-host-calendar.js');
 const {attachCalendarPayments}=await import('../functions/_lib/spacecloud-sales.js');
 const {boardRows}=await import('../functions/_lib/reservation-board.js');
 const e=env(Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,url(n)]))),now=Date.parse('2026-11-16T03:00:00Z');
 const fetcher=async()=>response(calendar());await loadSpacecloud(e,{fetcher,now});
 const plan=await beginHostCalendar(e,{now:now+1000});
 const snapshots=plan.scopes.map(s=>({...s,paid_ids:s.space==='r1'&&s.month==='2026-11'?['123']:[],events:s.space==='r1'&&s.month==='2026-11'?[{id:'123',date:'2026-11-16',start_min:600,end_min:720,title:'김**',kind:'reservation',board_name:'김○수'}]:[]}));
 const bad=structuredClone(snapshots);bad.find(s=>s.events.length).events[0].board_name='김민수';
 await assert.rejects(()=>finishHostCalendar(e,{observed_at:plan.observed_at,complete:true,snapshots:bad}),{code:'host-calendar-board-name'});
 await finishHostCalendar(e,{observed_at:plan.observed_at,complete:true,snapshots,admin_names:[
  {space:'r1',reservation_id:'123',name:'김민수'}, {space:'r2',reservation_id:'123',name:'다른이름'}
 ]});
 const external=await loadSpacecloud(e,{fetcher,now:now+2000,from:'2026-11-16',to:'2026-11-16'});
 assert.equal(external.results[0].customer_name,'김**');assert.equal(external.results[0].board_name,'김○수');
 const named=await attachCalendarPayments(e,external.results,{adminSourceRows:external.results});
 assert.equal(named[0].admin_name,'김민수');
 assert.equal(named[0].customer_name,'김**');
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_admin_names').get().n,1);
 assert(!JSON.stringify(external.results).includes('김민수'));
 const board=boardRows(external.results,'2026-11-16');assert.equal(board[0].name,'김○수');
 const payload=JSON.stringify(board);assert(!payload.includes('board_name'));assert(!payload.includes('source_url'));assert(!payload.includes('김민수'));
 assert.equal(e.sqlite.prepare('SELECT COUNT(*) count FROM reservations').get().count,0);e.sqlite.close();
});
