import {publicParking,parkingOrder} from '../functions/_lib/parking.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/parking-fixture.mjs';
import {automaticParking,ensureAutomation,automationSign} from '../functions/_lib/parking-automation.js';
import {runCycle} from '../deploy/amano-server/worker.mjs';
import {DISCOUNTS} from '../deploy/amano-server/client.mjs';
import {onRequestGet as parkingConfig} from '../functions/api/parking/config.js';

async function setup(t) {
 const f=await fixture(t);
 f.env.ALIGO_RELAY_SECRET='local-socialfactory-payment-secret-at-least-32';
 await ensureAutomation(f.env);
 f.db.exec('UPDATE parking_automation_settings SET enabled=1');
 const call=async(action,data={})=>{
  const body=JSON.stringify({action,...data,time:Date.now()});
  const response=await automaticParking({env:f.env,request:new Request('https://local.test/automation',{
   method:'POST',headers:{'X-Socialfactory-Signature':await automationSign(f.env.ALIGO_RELAY_SECRET,body)},body})});
  return {status:response.status,body:await response.json()};
 };
 return {...f,call};
}

test('4·5·6시간권 통합 결제 후 차량마다 무료 할인부터 적용하고 고객별 원장에 실제 차감액을 남긴다',async t=>{
 const f=await setup(t),plans=[
  {ticket:'4h',plate:'123가4567',price:16000,paid:3,free:1,codes:['1','8']},
  {ticket:'5h',plate:'45나6789',price:20000,paid:4,free:1,codes:['1','8','6']},
  {ticket:'6h',plate:'234다5678',price:24000,paid:6,free:0,codes:['8','7','6']}
 ];
 const config=await (await parkingConfig({env:f.env})).json();
 assert(config.ready);
 for(const {ticket,price} of plans)assert.equal(config.tickets.find(p=>p.id===ticket).price,price);
 const order=await f.purchase(f.body({vehicles:plans.map(({ticket,plate})=>({ticket,plate,plateConfirm:plate}))}));
 assert.equal(order.amount,60000);
 await f.cb(order);
 const registrations=[],memory={};
 let balance=90000;
 const rides=new Map(plans.map(({plate,free},i)=>{
  const entry={id:String(i+1),plate,cardType:'0',entryAt:'2026-11-04T10:00:00',out:false};
  const discounts=free?[]:[{id:'already-free',code:'1',...DISCOUNTS['1'],entryId:entry.id}];
  return [plate,{entry,types:Object.entries(DISCOUNTS).map(([id,v])=>({id,...v})),discounts}];
 }));
 const site=async(action,data)=>{
  const response=await f.call(action,data);
  assert.equal(response.status,200,JSON.stringify(response));
  return response.body;
 };
 const client={credentials:{username:'mock-operator'},login:async()=>{},entries:async plate=>[rides.get(plate).entry],
  detail:async entry=>({...structuredClone(rides.get(entry.plate)),balance}),
  register:async(entry,code,oid)=>{
   const value=DISCOUNTS[code];balance-=value.price;registrations.push({plate:entry.plate,code});
   rides.get(entry.plate).discounts.push({id:String(registrations.length),code,...value,charged:value.price,
    entryId:entry.id,memo:oid,account:'mock-operator'});
  }};
 const store={read:key=>memory[key]?structuredClone(memory[key]):null,save:(key,value)=>memory[key]=structuredClone(value)};
 assert.equal((await runCycle({site,client,store})).processed,3);
 for(const plan of plans){
  const applied=f.db.prepare(`SELECT p.status,cost,paid_hours,free_hours FROM parking_orders p
   JOIN parking_automation_claims a ON p.oid=a.oid WHERE p.plate=?`).get(plan.plate);
  assert.equal(applied.status,'applied');
  assert.equal(applied.paid_hours,plan.paid);assert.equal(applied.free_hours,plan.free);
  assert.equal(applied.cost,plan.paid*3000);
  assert.deepEqual(registrations.filter(p=>p.plate===plan.plate).map(p=>p.code),plan.codes);
 }
 assert.equal(f.db.prepare("SELECT COUNT(*) n FROM parking_events WHERE kind='applied'").get().n,3);
 assert.equal((await runCycle({site,client,store})).processed,0);
 assert.equal(registrations.length,8);
});

test('기존 아마노 등록 원장은 차감 기록을 보존하면서 유료 6시간까지 원자적으로 확장된다',async t=>{
 const f=await setup(t),order=await f.purchase();
 f.db.exec(`DROP TABLE parking_automation_claims;
  CREATE TABLE parking_automation_claims(oid TEXT PRIMARY KEY REFERENCES parking_orders(oid),
   free_hours INTEGER NOT NULL CHECK(free_hours IN (0,1)),paid_hours INTEGER NOT NULL CHECK(paid_hours BETWEEN 0 AND 3),
   cost INTEGER NOT NULL CHECK(cost>=0),created_at TEXT NOT NULL)`);
 f.db.prepare('INSERT INTO parking_automation_claims VALUES(?,?,?,?,?)').run(order.oid,1,1,3000,'2026-11-04 10:55:00');
 const claim=()=>f.db.prepare('SELECT * FROM parking_automation_claims').get();
 const previous=claim();
 await Promise.all([ensureAutomation(f.env),ensureAutomation(f.env)]);
 assert.deepEqual(claim(),previous);
 f.db.exec('UPDATE parking_automation_claims SET paid_hours=6');
 assert.equal(claim().paid_hours,6);
 assert.throws(()=>f.db.exec('UPDATE parking_automation_claims SET paid_hours=7'),/CHECK constraint failed/);
});

test('결제 알림 조회는 결제일 기준으로 통합 결제 1건을 반환하고 환불·미결제·타 상품·과거 건을 제외',async t=>{
 const f=await setup(t),o=await f.purchase(f.body({date:'2026-11-05',vehicles:[
  {ticket:'1h',plate:'123가4567',plateConfirm:'123가4567'},
  {ticket:'daily',plate:'45나6789',plateConfirm:'45나6789'}]}));
 const request={since:'2026-11-04 00:00:00'};
 assert.equal((await f.call('payments',request)).body.payments.length,0);
 await f.cb(o);
 // SQLite uses its own clock, independent of this fixture's Date.now stub.
 f.db.prepare('UPDATE orders SET paid_at=? WHERE oid=?').run('2026-11-04 11:00:00',o.oid);
 const feed=(await f.call('payments',request)).body;
 assert.equal(feed.payments.length,1);assert.equal(feed.payments[0].amount,34000);
 assert.equal(feed.payments[0].vehicles.length,2);assert(!JSON.stringify(feed).includes('01012345678'));
 assert.equal((await f.call('payments',{...request,after:feed.next})).body.payments.length,0);
 assert.equal((await f.call('payment',{...request,oid:o.oid})).body.payments.length,1);
 assert.equal((await f.call('payments',{since:'2026-11-05 00:00:00'})).body.payments.length,0);
 f.db.exec('UPDATE payapp_payments SET refunded_amount=1000');
 assert.equal((await f.call('payments',request)).body.payments.length,0);
 assert.equal((await f.call('payments',{since:'invalid'})).status,400);
});

for(const ticket of ['daily','24h'])test(ticket+' 2대를 무료 1시간→아마노 당일권 코드로 등록하고 재호출은 중복 차감하지 않음',async t=>{
 const f=await setup(t),o=await f.purchase(f.body({vehicles:[
  {ticket,plate:'123가4567',plateConfirm:'123가4567'},
  {ticket,plate:'45나6789',plateConfirm:'45나6789'}]}));
 assert.equal(o.amount,ticket==='24h'?80000:60000);
 await f.cb(o);
 const rows=f.db.prepare('SELECT * FROM parking_orders ORDER BY rowid').all();
 const memory={},store={read:key=>memory[key]?structuredClone(memory[key]):null,
  save:(key,value)=>memory[key]=structuredClone(value)};
 let balance=244000;
 const registrations=[];
 const state=new Map(rows.map((p,i)=>[p.plate,{entry:{id:String(i+1),plate:p.plate,
  cardType:'0',entryAt:'2026-11-04T10:00:00',out:false},
  types:Object.entries(DISCOUNTS).map(([id,v])=>({id,...v})),discounts:[]}]));
 const site=async(action,data={})=>{
  const response=await f.call(action,data);assert.equal(response.status,200,JSON.stringify(response));return response.body;
 };
 const client={credentials:{username:'local-account'},login:async()=>{},
  entries:async plate=>[state.get(plate).entry],
  detail:async entry=>({...structuredClone(state.get(entry.plate)),balance}),
  register:async(entry,code,oid)=>{
   const value=DISCOUNTS[code];balance-=value.price;registrations.push({plate:entry.plate,code});
   state.get(entry.plate).discounts.push({id:String(registrations.length),code,...value,
    charged:value.price,entryId:entry.id,memo:oid,account:'local-account'});
  }};
 assert.equal((await runCycle({site,client,store})).processed,2);
 assert.equal(balance,204000);
 assert.equal(publicParking(await parkingOrder(f.env,rows[0].oid)).validUntil,ticket==='24h'?'2026-11-05 10:00':'2026-11-04 23:59');
 assert(f.db.prepare('SELECT cost,paid_hours FROM parking_automation_claims').all().every(p=>p.cost===20000&&p.paid_hours===0));
 for(const row of rows)assert.deepEqual(registrations.filter(r=>r.plate===row.plate).map(r=>r.code),['1','10']);
 assert(f.db.prepare('SELECT status,arrival_at FROM parking_orders').all().every(p=>p.status==='applied'&&p.arrival_at));
 assert.equal(f.db.prepare("SELECT COUNT(*) n FROM parking_events WHERE kind='arrival'").get().n,2);
 assert.equal((await runCycle({site,client,store})).processed,0);assert.equal(registrations.length,4);
});

test('미입차·취소 문의·다른 결제의 차량을 즉시 등록 대상으로 섞지 않음',async t=>{
 const f=await setup(t),a=await f.purchase(),b=await f.purchase(f.body({plate:'45나6789',plateConfirm:'45나6789'}));
 await f.cb(a);await f.cb(b);
 let feed=await f.call('orders',{payment_oid:a.oid});assert.deepEqual(feed.body.items.map(p=>p.oid),[a.oid]);
 const site=async(action,data={})=>(await f.call(action,data)).body,memory={};
 const result=await runCycle({site,client:{login:async()=>{},entries:async()=>[]},
  store:{read:key=>memory[key],save:(key,value)=>memory[key]=value}});
 assert.equal(result.waiting,2);assert.equal(result.processed,0);
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM parking_automation_claims').get().n,0);
 await f.act(a,'request',{reason:'차량번호 확인'});
 assert.equal((await f.call('orders',{payment_oid:a.oid})).body.items.length,0);
});

test('입차 요청 전 발생한 등록 오류도 확인 필요로 보류되어 반복 자동 차감을 막음',async t=>{
 const f=await setup(t),o=await f.purchase();await f.cb(o);
 const result=await f.call('issue',{oid:o.oid,data:{memo:'아마노 잔액 부족'}});
 assert.equal(result.status,200);assert.equal(f.db.prepare('SELECT status FROM parking_orders').get().status,'issue');
 assert.equal((await f.call('orders')).body.items.length,0);
});


test('결제 승인 응답의 백그라운드 작업은 관리자 문자와 즉시 등록을 함께 깨운다',async t=>{
 const f=await setup(t),o=await f.purchase(),calls=[],jobs=[];
 const original=globalThis.fetch;
 t.mock.method(globalThis,'fetch',async(url,options)=>{
  if(url==='https://relay.naranhistory.com/socialfactory/amano'){
   calls.push(JSON.parse(options.body));return Response.json({ok:true});
  }
  return original(url,options);
 });
 const {onRequestPost:feedback}=await import('../functions/api/pay/payapp/feedback.js');
 // Reuse the fixture's signed callback payload while capturing waitUntil.
 const request=await (async()=>{
  // A valid duplicate paid callback still safely wakes the idempotent server.
  await f.cb(o);
  const {kstStamp}=await import('../functions/_lib/payapp.js');
  const {sha256Hex}=await import('../functions/_lib/auth.js');
  const pg=f.db.prepare('SELECT * FROM payapp_payments WHERE oid=?').get(o.oid),date=kstStamp();
  return new Request('https://socialfactory.test/api/pay/payapp/feedback',{method:'POST',body:new URLSearchParams({
   userid:f.env.PAYAPP_USERID,linkkey:f.env.PAYAPP_LINKKEY,linkval:f.env.PAYAPP_LINKVAL,responsedate:date,
   hash:await sha256Hex(f.env.PAYAPP_USERID+date+f.env.PAYAPP_REQUESTKEY),pay_state:'4',mul_no:pg.mul_no,
   price:String(o.amount),var1:o.oid,var2:pg.nonce,pay_type:'1'})});
 })();
 assert.equal(await(await feedback({env:f.env,request,waitUntil:job=>jobs.push(job)})).text(),'SUCCESS');
 await Promise.all(jobs);
 assert.deepEqual(calls.map(c=>c.action).sort(),['paid-notices','process']);
 assert(calls.every(c=>c.oid===o.oid));
});

test('자정 직전 입차한 24시간권은 다음 날에도 등록·알림이 가능하고 이미 지난 24시간은 차단',async t=>{
 const f=await setup(t),o=await f.purchase(f.body({ticket:'24h'})),daily=await f.purchase(f.body({ticket:'daily',plate:'45나6789',plateConfirm:'45나6789'}));await f.cb(o);await f.cb(daily);
 f.now(Date.parse('2026-11-04T15:01:00Z'));
 assert.deepEqual((await f.call('orders')).body.items.map(p=>p.oid),[o.oid]);
 const claim={entry_id:'late-entry',entry_at:'2026-11-04 23:59',plate_confirm:'123가4567',confirm_entry:true,free_used:false,confirm_no_free:true};
 assert.equal((await f.call('claim',{oid:o.oid,data:{...claim,entry_at:'2026-11-04 00:00'}})).status,409);
 assert.equal((await f.call('claim',{oid:o.oid,data:claim})).status,200);
 assert.equal((await f.call('complete',{oid:o.oid,data:{cost:20000,confirm_paid_applied:true,confirm_free_applied:true}})).status,200);
 assert.equal(publicParking(await parkingOrder(f.env,o.oid)).validUntil,'2026-11-05 23:59');
 f.env.ALIGO_RELAY_URL='https://relay.naranhistory.com/socialfactory/aligo/send';
 const {runParkingQueue}=await import('../functions/_lib/parking-notify.js');await runParkingQueue(f.env);
 assert.equal(f.db.prepare("SELECT status FROM parking_events WHERE oid=? AND kind='applied'").get(o.oid).status,'accepted');
});
