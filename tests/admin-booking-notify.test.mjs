import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {onRequestGet,onRequestPost} from '../functions/api/admin/reservation-notices.js';
import {onRequestGet as paymentStatus} from '../functions/api/booking/payment-status.js';
import {BOOKING_TEMPLATES} from '../functions/_lib/booking-templates.js';

let sender=0;
function fixture(t,{reply={code:0,info:{mid:'m1',scnt:1,fcnt:0}},approved=true,extra={}}={}) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){let args=[];const s={bind(...v){args=v;return s;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return s;},
    async batch(list){const out=[];for(const s of list)out.push(await s.run());return out;}};
  const env={DB,sqlite,sent:[],ADMIN_KEY:'test-admin',BOOKING_NOTIFY_START:'2026-01-01 00:00:00',BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',
    ALIGO_API_KEY:'k',ALIGO_USER_ID:'u',ALIGO_SENDER_KEY:'sender-'+(++sender),ALIGO_SENDER:'0212345678',...extra};
  const before=globalThis.fetch;t.after(()=>{globalThis.fetch=before;});
  globalThis.fetch=async(url,init)=>{
    const T=BOOKING_TEMPLATES.confirmed;
    if(String(url).includes('/template/list/'))return Response.json({code:0,list:[{templtCode:T.code,inspStatus:approved?'APR':'REJ',status:'A',templtContent:T.text,buttons:T.buttons.button}]});
    assert.equal(String(url),'https://kakaoapi.aligo.in/akv10/alimtalk/send/');
    env.sent.push(new URLSearchParams(init.body));env.onSend?.();
    if(reply instanceof Error)throw reply;
    return Response.json(typeof reply==='function'?reply():reply);
  };
  return env;
}
const day=n=>new Date(Date.now()+9*3600e3+n*864e5).toISOString().slice(0,10);
function insert(env,code,extra={}) {
  const row={status:'confirmed',space:'r3',date:day(10),start_min:1140,end_min:1320,customer_name:'점검 고객',phone:'',people:null,channel:'',amount:34000,
    amount_note:'정기 12회',pay_status:'paid',paid_at:day(0),...extra,code};
  const keys=Object.keys(row);
  env.sqlite.prepare(`INSERT INTO reservations(${keys},pay_method) VALUES(${keys.map(()=>'?')},'bank_blank')`).run(...Object.values(row));
}
const headers={authorization:'Bearer test-admin','content-type':'application/json'};
const options=async(env,code)=>{const r=await onRequestGet({env,request:new Request('https://example.test/api/admin/reservation-notices?code='+code,{headers})});return {status:r.status,...await r.json()};};
const send=async(env,body,more={})=>{const r=await onRequestPost({env,request:new Request('https://example.test/api/admin/reservation-notices',{method:'POST',headers:{...headers,...more},body:JSON.stringify({code:'R1',codes:['R1'],phone:'010-1234-5678',people:8,expected_total:34000,...body})})});return {status:r.status,...await r.json()};};
const notices=env=>env.sqlite.prepare('SELECT * FROM admin_booking_notices').all();

test('twelve registered sessions go out as one approved message with a working detail link',async t=>{
  const env=fixture(t),codes=[];
  for(let i=1;i<=12;i++){codes.push('R'+i);insert(env,'R'+i,{date:day(i*10),...(i%2?{}:{start_min:840,end_min:1020,amount:46000})});}
  const j=await options(env,'R1');
  assert.equal(j.sessions.length,12);assert(j.sessions.every(s=>s.selected));assert.equal(j.ready,true);
  const result=await send(env,{codes,expected_total:480000});
  assert.equal(result.state,'accepted');assert.equal(env.sent.length,1);
  const form=env.sent[0],text=form.get('message_1');
  assert.equal(form.get('receiver_1'),'01012345678');assert.equal(form.get('tpl_code'),'UN_4601');assert.equal(form.get('testMode'),'N');
  assert(text.includes('총 12회'));assert(text.includes('480,000원'));assert(text.includes('8명'));assert(text.includes('19:00~22:00'));assert(text.includes('14:00~17:00'));
  assert(!text.includes('점검 고객'));assert(text.length<=1000);
  const link=new URL(JSON.parse(form.get('button_1')).button[0].linkMo);
  const read=async query=>{const r=await paymentStatus({env,request:new Request('https://example.test/api/booking/payment-status?'+query)});return {status:r.status,...await r.json()};};
  let page=await read(link.searchParams);
  assert.equal(page.confirmation_state,'confirmed');assert.equal(page.bundle.sessions.length,12);assert.equal(page.amount,480000);assert.equal(page.can_pay,false);
  assert(!JSON.stringify(page).includes('5678'));
  assert.equal((await read('code='+link.searchParams.get('code')+'&t=wrong')).status,404);
  env.sqlite.exec("UPDATE reservations SET status='cancelled' WHERE code='R1'");
  page=await read(link.searchParams);assert.equal(page.bundle.sessions.length,11);
  env.sqlite.exec("UPDATE reservations SET status='cancelled'");assert.equal((await read(link.searchParams)).status,'cancelled');
});

test('the same notice is never sent twice, including concurrent clicks and unknown results',async t=>{
  const env=fixture(t);insert(env,'R1');
  const both=await Promise.all([send(env,{}),send(env,{})]);
  assert.equal(env.sent.length,1);assert.equal(both.filter(x=>x.already).length,1);
  assert.equal((await send(env,{})).already,true);assert.equal(env.sent.length,1);
  assert.equal((await options(env,'R1')).history[0].state,'accepted');
  const lost=fixture(t,{reply:new Error('timeout')});insert(lost,'R1');
  assert.equal((await send(lost,{})).state,'unknown');await send(lost,{});assert.equal(lost.sent.length,1);
});

test('a provider rejection can be retried and keeps one record',async t=>{
  let first=true;const env=fixture(t,{reply:()=>first?(first=false,{code:-99,message:'no'}):{code:0,info:{mid:'m2',scnt:1,fcnt:0}}});insert(env,'R1');
  assert.equal((await send(env,{})).state,'failed');assert.equal((await send(env,{})).state,'accepted');
  assert.equal(notices(env).length,1);assert.equal(env.sent.length,2);
});

test('unpaid, cancelled, past, SpaceCloud and website-paid reservations are refused without sending',async t=>{
  const env=fixture(t);
  insert(env,'R1',{pay_status:'unpaid',paid_at:null});insert(env,'R2',{status:'cancelled'});insert(env,'R3',{date:'2020-01-01'});insert(env,'R4',{channel:'spacecloud'});insert(env,'R5',{date:day(12)});
  env.sqlite.prepare(`INSERT INTO booking_requests(code,status,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,submission_id,fingerprint,consent,notice_version)
    VALUES('R5','confirmed','r3',?,1140,1320,2,'점검 고객','01012345678','meeting',0,'s','h',1,'t')`).run(day(12));
  for(const code of ['R1','R2','R3','R4','R5']){const r=await send(env,{code,codes:[code]});assert.equal(r.status,409,code);assert(r.message);}
  assert.equal(env.sent.length,0);
});

test('other customers stay out, separately paid sessions are not preselected, and stale input is refused',async t=>{
  const env=fixture(t);insert(env,'R1',{phone:'010-1234-5678'});
  insert(env,'R2',{date:day(11),phone:'010-9999-9999'});insert(env,'R3',{date:day(12),customer_name:'다른 고객'});insert(env,'R4',{date:day(13),space:'r1'});
  insert(env,'R5',{date:day(14),amount_note:'별도'});
  const j=await options(env,'R1');assert.deepEqual(j.sessions.map(s=>[s.code,s.selected]),[['R1',true],['R5',false]]);
  assert.equal((await send(env,{codes:['R1','R2'],expected_total:68000})).error,'sessions-changed');
  assert.equal((await send(env,{expected_total:1})).error,'amount-changed');
  assert.equal((await send(env,{phone:'010-1111-2222'})).error,'phone-mismatch');
  assert.equal((await send(env,{phone:'02-123-4567'})).status,400);assert.equal((await send(env,{people:0})).status,400);
  assert.equal((await send(env,{}, {origin:'https://evil.test'})).status,403);
  assert.equal((await send(env,{}, {authorization:'Bearer nope'})).status,401);
  assert.equal(env.sent.length,0);
});

test('sending stays off without live settings or an approved template',async t=>{
  const off=fixture(t,{extra:{BOOKING_NOTIFY_LIVE:'0'}});insert(off,'R1');
  assert.equal((await options(off,'R1')).ready,false);assert.equal((await send(off,{})).status,503);assert.equal(off.sent.length,0);
  const env=fixture(t,{approved:false});insert(env,'R1');
  assert.equal((await send(env,{})).error,'notice-template');assert.equal(env.sent.length,0);assert.equal(notices(env).length,0);
});

test('the preview shows exactly what will be sent and never sends or records',async t=>{
  const env=fixture(t),codes=['R1','R2'];
  insert(env,'R1');insert(env,'R2',{date:day(20),amount:46000});
  const shown=await send(env,{action:'preview',codes,people:8});
  assert.equal(shown.ok,true);assert.equal(shown.too_long,false);assert(shown.buttons.length);
  assert.equal(env.sent.length,0);
  assert.equal(env.sqlite.prepare("SELECT name FROM sqlite_master WHERE name='admin_booking_notices'").get(),undefined);
  assert((await send(env,{action:'preview',codes,people:0})).text.includes('인원 입력 전'));
  assert.equal((await send(env,{action:'preview',codes:['R2']})).status,400);
  assert.equal((await send(env,{action:'preview',codes:['R1','X']})).status,409);
  await send(env,{codes,people:8,expected_total:80000});
  const hide=text=>text.replace(/AN[a-f0-9]{14}/g,'(보낼 때 자동 생성)');
  assert.equal(hide(env.sent[0].get('message_1')),shown.text);
});
