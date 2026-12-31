import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {enrichBoardNames} from '../board-names.mjs';
import {matchingReservationDetail,reservationDetails} from '../reservation-details.mjs';

const now=Date.parse('2026-12-02T03:00:00Z'),venue='소셜팩토리 건대 (초특가)';
const state={origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'PRIVATE_AUTH'})}]}]};
const event=(id='10970228',date='2026-12-02')=>({id,date,start_min:600,end_min:1080,title:'김**',kind:'reservation'});
const snapshots=(events=[event()],space='r1',product_id='140236')=>[{space,product_id,month:'2026-12',events}];
const detail=(id='10970228',extra={})=>({id,space:{space_name:venue,product_name:'1번룸 (최대 36명)',product_id:140236},
  user_info:{name:'김민수',phone:'PRIVATE_PHONE',email:'PRIVATE_EMAIL'},options:[{name:'노트북대여',count:1,price:10000},{name:'전신거울',count:'1'},{name:'스피커',count:2}],note:'마이크는 필요 없습니다.\n거울 1개 준비 부탁드립니다.',...extra});
function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async run(){return sqlite.prepare(sql).run(...args);},async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};}};return q;}};
  return {sqlite,env:{STATE_DB:DB}};
}

test('the verified official detail fields preserve source option names, explicit quantities and customer requests without price inference',()=>{
  const raw=detail(),matched=matchingReservationDetail(raw,{...event(),space:'r1',product_id:'140236'},venue);
  assert.deepEqual(reservationDetails(matched),{selected_options:[{label:'노트북대여',quantity:1},{label:'전신거울',quantity:1},{label:'스피커',quantity:2}],requests:raw.note});
  assert.deepEqual(reservationDetails({...raw,options:[],note:null}),{selected_options:[],requests:''});
  for(const note of ['',null])assert.deepEqual(reservationDetails({...raw,options:[],note}),{selected_options:[],requests:''});
});

test('missing or invalid metadata remains unknown instead of claiming no selected options',()=>{
  for(const extra of [{options:undefined},{options:{}},{note:undefined},{note:{}},{options:[{name:'마이크',count:0}]},{options:[{name:'마이크'}]},{options:[{name:'마이크',count:'1대'}]},{options:[{name:'',count:1}]},{options:[{name:'마이크',count:1.5}]}])assert.equal(reservationDetails(detail(undefined,extra)),null);
});

test('option labels remove NUL but reject all remaining ASCII control characters, including edge whitespace controls',()=>{
  assert.equal(reservationDetails(detail(undefined,{options:[{name:'스\u0000피커',count:1}]})).selected_options[0].label,'스피커');
  for(const code of [...Array.from({length:31},(_,index)=>index+1),127]) {
    for(const name of ['마이크'+String.fromCharCode(code)+'대여',String.fromCharCode(code)+'마이크', '마이크'+String.fromCharCode(code)])
      assert.equal(reservationDetails(detail(undefined,{options:[{name,count:1}]})),null,'ASCII '+code);
  }
});

test('only an exact reservation, venue and calendar product scope may provide details, including uppercase API keys',()=>{
  const target={...event(),space:'r1',product_id:'140236'};
  for(const extra of [{id:'999'},{space:{space_name:'다른 공간',product_name:'1번룸 (최대 36명)'}},{space:{space_name:venue,product_name:'2번룸 (최대 40명)'}},{product_id:140235},{space:{space_name:venue,product_name:'1번룸 (최대 36명)',product_id:140235}}])assert.equal(matchingReservationDetail(detail(undefined,extra),target,venue),null);
  assert.equal(matchingReservationDetail(detail(),{...target,product_id:'140235'},venue),null);
  const raw={ID:10970228,SPACE:{SPACE_NAME:venue,PRODUCT_NAME:'1번룸 (최대 36명)',PRODUCT_ID:140236},OPTIONS:[{NAME:'전신거울',COUNT:'1'}],NOTE:''};
  assert.deepEqual(reservationDetails(matchingReservationDetail(raw,target,venue)),{selected_options:[{label:'전신거울',quantity:1}],requests:''});
});

test('one scoped read enriches the name and metadata, reuses its cache and stores no full user or contact fields',async t=>{
  const {env,sqlite}=fixture(t);let calls=0;
  const fetcher=async(url,options)=>{calls++;assert.equal(url,'https://api.spacecloud.kr/partner/reservations/10970228');assert.equal(options.method,'GET');assert.equal(options.redirect,'manual');return Response.json(detail());};
  const first=snapshots(),privateNames=await enrichBoardNames(env,first,state,{fetcher,now});
  assert.deepEqual(privateNames,[{space:'r1',reservation_id:'10970228',name:'김민수'}]);
  assert.equal(first[0].events[0].board_name,'김○수');assert.equal(first[0].events[0].selected_options[2].label,'스피커');assert.equal(first[0].events[0].selected_options[2].quantity,2);
  assert.equal(first[0].events[0].details_checked_at,now);assert.equal(first[0].events[0].details_state,'ready');
  const second=snapshots();assert.deepEqual(await enrichBoardNames(env,second,state,{fetcher,now:now+5000}),[]);assert.equal(calls,1);
  assert.equal(second[0].events[0].details_checked_at,now);
  const stored=JSON.stringify(sqlite.prepare('SELECT * FROM cloud_reservation_details').all())+JSON.stringify(sqlite.prepare('SELECT * FROM cloud_board_names').all())+JSON.stringify(first);
  for(const secret of ['김민수','PRIVATE_PHONE','PRIVATE_EMAIL','PRIVATE_AUTH','"price":'])assert(!stored.includes(secret),secret);
});

test('a source edit can authoritatively clear options and notes and a failed refresh preserves the last successful value and time',async t=>{
  const {env}=fixture(t);await enrichBoardNames(env,snapshots(),state,{now,fetcher:async()=>Response.json(detail())});
  const cleared=snapshots();await enrichBoardNames(env,cleared,state,{now:now+10000,fetcher:async()=>Response.json(detail(undefined,{options:[],note:''}))});
  assert.deepEqual(cleared[0].events[0].selected_options,[]);assert.equal(cleared[0].events[0].requests,'');
  const failed=snapshots(),geometry=JSON.stringify(failed);let calls=0;
  await enrichBoardNames(env,failed,state,{now:now+20000,fetcher:async()=>{calls++;throw Error('PRIVATE_NETWORK_ERROR');}});
  assert.deepEqual(failed[0].events[0].selected_options,[]);assert.equal(failed[0].events[0].requests,'');assert.equal(failed[0].events[0].details_checked_at,now+10000);assert.equal(failed[0].events[0].details_state,'stale');
  const fields=({selected_options,requests,details_checked_at,details_state,board_name,...value})=>value;
  assert.deepEqual(fields(failed[0].events[0]),JSON.parse(geometry)[0].events[0]);
  await enrichBoardNames(env,snapshots(),state,{now:now+30000,fetcher:async()=>{calls++;throw Error('offline');}});assert.equal(calls,1);
});

test('mismatched detail identities cannot supply metadata or replace a previous verified value',async t=>{
  const {env}=fixture(t);const fetcher=async()=>Response.json(detail(undefined,{id:'wrong'}));
  const unknown=snapshots();await enrichBoardNames(env,unknown,state,{fetcher,now});assert.equal(unknown[0].events[0].selected_options,undefined);assert.equal(unknown[0].events[0].requests,undefined);
  await enrichBoardNames(env,snapshots(),state,{now:now+60000,fetcher:async()=>Response.json(detail())});
  const latest=snapshots();await enrichBoardNames(env,latest,state,{now:now+70000,fetcher});assert.equal(latest[0].events[0].selected_options[0].label,'노트북대여');assert.equal(latest[0].events[0].details_checked_at,now+60000);assert.equal(latest[0].events[0].details_state,'stale');
});

test('cached details cannot move to another product or an ambiguous duplicate reservation id',async t=>{
  const {env}=fixture(t);await enrichBoardNames(env,snapshots(),state,{now,fetcher:async()=>Response.json(detail())});
  const moved=snapshots(undefined,'r2','140235');await enrichBoardNames(env,moved,state,{now:now+5000,fetcher:async()=>Response.json(detail())});assert.equal(moved[0].events[0].selected_options,undefined);
  const duplicate=[...snapshots(),...snapshots(undefined,'r2','140235')];let calls=0;await enrichBoardNames(env,duplicate,state,{now:now+10000,fetcher:async()=>{calls++;return Response.json(detail());}});
  assert.equal(calls,0);assert(duplicate.every(scope=>scope.events[0].selected_options===undefined));
});

test('all paid events in the current plan progress beyond the old seven-day window with a bounded shared request budget',async t=>{
  const {env}=fixture(t),rows=snapshots([event('1'),event('2'),event('3'),event('4'),event('5'),event('6'),event('7'),event('8'),event('91','2027-01-12'),event('92','2026-10-01')]);
  rows[0].events.push({...event('manual'),kind:undefined});let calls=[];
  const fetcher=async url=>{const id=url.split('/').pop();calls.push(id);return Response.json(detail(id));};
  await enrichBoardNames(env,rows,state,{now,fetcher});assert.equal(calls.length,6);assert.deepEqual(calls.slice(0,4),['1','2','3','4']);
  const next=snapshots(rows[0].events.map(({selected_options,requests,details_checked_at,details_state,board_name,...value})=>value));calls=[];
  await enrichBoardNames(env,next,state,{now:now+10000,fetcher});assert.equal(calls.length,6);assert(calls.includes('91'));assert(calls.includes('92'));assert(!calls.includes('manual'));assert(next[0].events.filter(row=>row.selected_options).length===10);
});

test('frequent today-name refreshes cannot starve tomorrow metadata or its later refresh',async t=>{
  const {env}=fixture(t),events=[...Array.from({length:6},(_,i)=>event(String(i+1))),event('tomorrow-id','2026-12-03')];
  events[6].id='99';let calls=[];
  const fetcher=async url=>{const id=url.split('/').pop();calls.push(id);return Response.json(detail(id));};
  await enrichBoardNames(env,snapshots(events),state,{now,fetcher});assert.equal(calls.length,6);assert(!calls.includes('99'));
  calls=[];const second=snapshots(events.map(value=>({...value})));
  await enrichBoardNames(env,second,state,{now:now+10000,fetcher});assert(calls.includes('99'));assert.equal(second[0].events[6].details_checked_at,now+10000);
  for(let tick=2;tick<=32;tick++)await enrichBoardNames(env,snapshots(events.map(value=>({...value}))),state,{now:now+tick*10000,fetcher});
  assert(calls.filter(id=>id==='99').length>=2,'the upcoming reservation also refreshes after five minutes while all six today names stay due');
});

test('past and distant-future admin names keep the one-hour refresh without persisting their full names in worker caches',async t=>{
  const {env,sqlite}=fixture(t);let calls=0;
  const events=[event('1','2026-10-01'),event('2','2027-01-12')],fresh=()=>snapshots(events.map(value=>({...value})));
  const fetcher=async url=>{calls++;return Response.json(detail(url.split('/').pop()));};
  assert.equal((await enrichBoardNames(env,fresh(),state,{now,fetcher})).length,2);
  assert.deepEqual(await enrichBoardNames(env,fresh(),state,{now:now+3599999,fetcher}),[]);assert.equal(calls,2);
  assert.equal((await enrichBoardNames(env,fresh(),state,{now:now+3600000,fetcher})).length,2);assert.equal(calls,4);
  const stored=JSON.stringify(sqlite.prepare('SELECT * FROM cloud_board_names').all())+JSON.stringify(sqlite.prepare('SELECT * FROM cloud_reservation_details').all());
  assert(!stored.includes('김민수'));assert(!stored.includes('PRIVATE_PHONE'));assert(!stored.includes('PRIVATE_EMAIL'));
});

test('provider backoff preserves occupancy and the successful metadata timestamp without additional requests',async t=>{
  const {env}=fixture(t);await enrichBoardNames(env,snapshots(),state,{now,fetcher:async()=>Response.json(detail())});let calls=0;
  const failed=snapshots();await enrichBoardNames(env,failed,state,{now:now+10000,fetcher:async()=>{calls++;return new Response('',{status:429,headers:{'Retry-After':'180'}});}});
  assert.equal(failed[0].events[0].details_checked_at,now);assert.equal(failed[0].events[0].details_state,'stale');assert.equal(failed[0].events[0].start_min,600);
  const backoff=snapshots();await enrichBoardNames(env,backoff,state,{now:now+120000,fetcher:async()=>{calls++;throw Error('must not fetch');}});assert.equal(calls,1);assert.equal(backoff[0].events[0].details_state,'stale');
});

test('cache unavailability leaves the source occupancy untouched',async()=>{
  const rows=snapshots(),before=JSON.stringify(rows);await enrichBoardNames({STATE_DB:{prepare(){throw Error('cache-unavailable');}}},rows,state,{now,fetcher:async()=>{throw Error('must not fetch');}});assert.equal(JSON.stringify(rows),before);
});

test('contacts are returned only for requested bookings with a completed payment and are never cached',async t=>{
  const {env,sqlite}=fixture(t),fetcher=async url=>{const id=url.split('/').pop();return Response.json(detail(id,{user_info:{name:'김민수',phone:id==='4'?'010-****-5678':'010-1234-5678'}}));};
  const rows=[{...snapshots(['1','2','3','4'].map(id=>event(id)))[0],confirmed_ids:['1','3','4']}],contacts=[];
  await enrichBoardNames(env,rows,state,{fetcher,now,contacts,contactIds:['1','2','4']});
  assert.deepEqual(contacts,[{space:'r1',reservation_id:'1',phone:'01012345678'}]);
  const stored=JSON.stringify(rows)+['cloud_reservation_details','cloud_board_names'].map(name=>JSON.stringify(sqlite.prepare('SELECT * FROM '+name).all())).join('');
  assert(!stored.includes('01012345678'));assert(!stored.includes('010-1234'));
  const none=[];await enrichBoardNames(env,[{...snapshots([event('1')])[0],confirmed_ids:['1']}],state,{fetcher,now:now+20000,contacts:none});assert.deepEqual(none,[]);
});
