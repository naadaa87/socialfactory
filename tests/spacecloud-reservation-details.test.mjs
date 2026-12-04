import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { loadSpacecloud } from '../functions/_lib/spacecloud.js';
import { beginHostCalendar,finishHostCalendar,requestHostCalendar } from '../functions/_lib/spacecloud-host-calendar.js';
import { normalizedReservationDetails } from '../functions/_lib/spacecloud-reservation-details.js';
import { attachCalendarPayments } from '../functions/_lib/spacecloud-sales.js';
import { onRequestGet as reservations } from '../functions/api/admin/reservations.js';
import { onRequestGet as dashboard } from '../functions/api/admin/dashboard.js';
import { onRequestGet as board } from '../functions/api/board/schedule.js';
import { onRequestGet as availability } from '../functions/api/booking/availability.js';

const NOW=Date.parse('2026-12-02T09:00:00+09:00'),DATE='2026-12-02',ID='10970228';
const choices=[{label:'노트북대여',quantity:1},{label:'전신거울',quantity:2},{label:'스피커',quantity:1}];
const note='고객 요청 <내용>\n준비 수량을 확인해 주세요.';
const emptyCalendar='BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n';
function fixture(t) {
  let clock=NOW;t.mock.method(Date,'now',()=>clock);
  t.mock.method(globalThis,'fetch',async()=>new Response(emptyCalendar));
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const statement={bind(...values){args=values;return statement;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return statement;},async batch(statements){
      sqlite.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results;}
      catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const feeds=Object.fromEntries([1,2,3,4,5].map(n=>['r'+n,`https://api.spacecloud.kr/partner/reservations/ical?product_id=${n}&ical_uid=test-token`]));
  const env={DB,ADMIN_KEY:'metadata-test-admin',SPACECLOUD_ICAL_FEEDS:JSON.stringify(feeds)};
  const event=(extra={})=>({id:ID,kind:'reservation',date:DATE,start_min:600,end_min:1080,title:'예약자*',...extra});
  const request=path=>new Request('https://example.test'+path,{headers:{authorization:'Bearer metadata-test-admin'}});
  return {env,sqlite,feeds,event,request,advance(){clock+=20000;},now:()=>clock,async sync(events,{adminNames=[]}={}){
    await loadSpacecloud(env,{cacheOnly:true});await requestHostCalendar(env,clock);const plan=await beginHostCalendar(env,{now:clock});assert(plan);
    const snapshots=plan.scopes.map(scope=>({...scope,paid_ids:scope.space==='r1'&&scope.month===DATE.slice(0,7)?events.map(item=>item.id):[],
      events:scope.space==='r1'&&scope.month===DATE.slice(0,7)?events:[]}));
    await finishHostCalendar(env,{observed_at:clock,complete:true,snapshots,admin_names:adminNames});return loadSpacecloud(env,{cacheOnly:true});
  }};
}

test('actual options and quantities survive host persistence and admin projection but stay out of public board and availability',async t=>{
  const f=fixture(t),data=await f.sync([f.event({selected_options:choices,requests:note,details_checked_at:NOW,details_state:'ready'})],{adminNames:[{space:'r1',reservation_id:ID,name:'김민수'}]});
  assert.deepEqual(data.results[0].selected_options,choices);assert.equal(data.results[0].requests,note);assert.equal(data.results[0].memo,'');
  const stored=JSON.parse(f.sqlite.prepare("SELECT events_json FROM spacecloud_host_calendars WHERE space='r1' AND month='2026-12'").get().events_json)[0];
  assert.deepEqual(stored.selected_options,choices);assert.equal(stored.requests,note);
  const admin=await(await reservations({env:f.env,request:f.request('/api/admin/reservations?from='+DATE+'&to='+DATE)})).json();
  assert.deepEqual(admin.results[0].selected_options,choices);assert.equal(admin.results[0].details_checked_at,NOW);
  assert.equal(admin.results[0].admin_name,'김민수');assert.equal(admin.results[0].customer_name,'예약자*');assert(!JSON.stringify(data).includes('김민수'));
  const publicBoard=await(await board({env:f.env})).json();assert.equal(publicBoard.reservations.length,1);
  const publicAvailability=await(await availability({env:f.env,request:new Request('https://example.test/api/booking/availability?room=r1&date='+DATE)})).json();
  assert(publicAvailability.blocked.some(slot=>slot.start_min===600&&slot.end_min===1080));
  for(const payload of [publicBoard,publicAvailability])for(const secret of [note,'노트북대여','selected_options','details_checked_at',ID,'김민수'])assert(!JSON.stringify(payload).includes(secret));
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
});

test('stable and ledger-linked local detail reads retain exact reservation metadata and preserve their original memo and money',async t=>{
  const f=fixture(t),data=await f.sync([f.event({selected_options:choices,requests:note,details_checked_at:NOW})],{adminNames:[{space:'r1',reservation_id:ID,name:'연결 고객'}]}),source=data.results[0];
  const insert=code=>f.sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,memo)
    VALUES(?,'confirmed','r1',?,600,1080,'예약자*','spacecloud',45000,'spacecloud','paid','운영자 원래 메모')`).run(code,DATE);
  insert(source.code);
  let result=await(await reservations({env:f.env,request:f.request('/api/admin/reservations?code='+source.code)})).json();
  assert.deepEqual(result.results[0].selected_options,choices);assert.equal(result.results[0].requests,note);assert.equal(result.results[0].memo,'운영자 원래 메모');assert.equal(result.results[0].amount,45000);
  assert.equal(result.results[0].admin_name,'연결 고객');
  f.sqlite.prepare('DELETE FROM reservations WHERE code=?').run(source.code);insert('R-LEGACY');
  f.sqlite.prepare(`INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,linked_code,space)
    VALUES(?,?,?,'2026-12-01',45000,0,'R-LEGACY','r1')`).run(ID,DATE,DATE);
  result=await(await reservations({env:f.env,request:f.request('/api/admin/reservations?code=R-LEGACY')})).json();
  assert.deepEqual(result.results[0].selected_options,choices);assert.equal(result.results[0].requests,note);assert.equal(result.results[0].memo,'운영자 원래 메모');
  assert.equal(result.results[0].admin_name,'연결 고객');
  const home=await(await dashboard({env:f.env,request:f.request('/api/admin/dashboard')})).json();
  assert.deepEqual(home.todayList.find(row=>row.code==='R-LEGACY').selected_options,choices);
  f.sqlite.prepare('DELETE FROM spacecloud_sales').run();
  result=await(await reservations({env:f.env,request:f.request('/api/admin/reservations?code=R-LEGACY')})).json();
  assert.equal(result.results[0].selected_options,undefined);assert.equal(result.results[0].requests,undefined);
  assert.equal(f.sqlite.prepare("SELECT memo FROM reservations WHERE code='R-LEGACY'").get().memo,'운영자 원래 메모');
});

test('failed detail reads retain the previous success as stale, distinguish unknown, and accept a verified empty selection',async t=>{
  const f=fixture(t);await f.sync([f.event({selected_options:choices,requests:note,details_checked_at:NOW})]);f.advance();
  let data=await f.sync([f.event(),f.event({id:'999',start_min:1080,end_min:1200})]);
  const saved=data.results.find(row=>row.source_reservation_id===ID),unknown=data.results.find(row=>row.source_reservation_id==='999');
  assert.deepEqual(saved.selected_options,choices);assert.equal(saved.requests,note);assert.equal(saved.details_state,'stale');assert.equal(saved.details_checked_at,NOW);
  assert.equal(unknown.details_state,'unknown');assert.equal(unknown.selected_options,undefined);assert.equal(unknown.requests,undefined);
  f.advance();data=await f.sync([f.event({selected_options:[],requests:'',details_checked_at:f.now()})]);
  assert.deepEqual(data.results[0].selected_options,[]);assert.equal(data.results[0].requests,'');assert.equal(data.results[0].details_state,'ready');
  f.advance();data=await f.sync([f.event({selected_options:[{label:'잘못된 수량',quantity:0}],requests:'not valid',details_checked_at:f.now()})]);
  assert.equal(data.results.length,1);assert.equal(data.results[0].details_state,'stale');assert.deepEqual(data.results[0].selected_options,[]);assert.equal(data.results[0].requests,'');
  f.advance();f.env.SPACECLOUD_ICAL_FEEDS=JSON.stringify({...f.feeds,r1:f.feeds.r1.replace('product_id=1','product_id=9')});
  data=await f.sync([f.event()]);assert.equal(data.results[0].details_state,'unknown');assert.equal(data.results[0].selected_options,undefined);
});

test('ambiguous ledger or source matches never attach another reservation options by name or slot',async t=>{
  const f=fixture(t),data=await f.sync([f.event({selected_options:choices,requests:note,details_checked_at:NOW})]);
  const row={code:'R-AMBIGUOUS',channel:'spacecloud',space:'r1',date:DATE,memo:'unchanged'};
  for(const id of [ID,'123'])f.sqlite.prepare(`INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,linked_code,space)
    VALUES(?,?,?,'2026-12-01',10000,0,'R-AMBIGUOUS','r1')`).run(id,DATE,DATE);
  let projected=await attachCalendarPayments(f.env,[row],{sourceRows:data.results});assert.equal(projected[0].selected_options,undefined);
  f.sqlite.prepare("DELETE FROM spacecloud_sales WHERE reservation_id='123'").run();
  projected=await attachCalendarPayments(f.env,[row],{sourceRows:[data.results[0],{...data.results[0],code:'another-slot',selected_options:[]}]});assert.equal(projected[0].selected_options,undefined);
  projected=await attachCalendarPayments(f.env,[{...row,space:'r2'}],{sourceRows:data.results});assert.equal(projected[0].selected_options,undefined);
  assert.equal(projected[0].memo,'unchanged');
});

test('normalized detail wire bounds match the worker and missing timestamps are only filled by authenticated snapshot receipt',()=>{
  const accepted={selected_options:Array.from({length:50},()=>({label:'가'.repeat(200),quantity:10000,fee:999})),requests:'가'.repeat(4000)};
  assert.equal(normalizedReservationDetails(accepted),null);
  const result=normalizedReservationDetails(accepted,{now:NOW,defaultCheckedAt:NOW});assert.equal(result.selected_options.length,50);assert.equal(result.selected_options[0].fee,undefined);assert.equal(result.details_checked_at,NOW);
  for(const change of [{details_state:'unknown'},{details_checked_at:NOW+300001},{selected_options:[{label:'bad\nlabel',quantity:1}]},{selected_options:[{label:'valid',quantity:10001}]}])assert.equal(normalizedReservationDetails({...accepted,...change},{now:NOW,defaultCheckedAt:NOW}),null);
});
