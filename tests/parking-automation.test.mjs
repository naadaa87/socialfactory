import test from 'node:test';import assert from 'node:assert/strict';
import {fixture} from './helpers/parking-fixture.mjs';
import {automaticParking,ensureAutomation,automationSign} from '../functions/_lib/parking-automation.js';
import {onRequestGet as automationStatus,onRequestPost as automationSettings} from '../functions/api/admin/parking-automation.js';
import {onRequestGet as receipt} from '../functions/api/orders/status.js';
import {runParkingQueue} from '../functions/_lib/parking-notify.js';
import {runCycle} from '../deploy/amano-server/worker.mjs';import {DISCOUNTS} from '../deploy/amano-server/client.mjs';
import {onRequestGet as publicConfig} from '../functions/api/parking/config.js';
import {onRequestGet as adminList} from '../functions/api/admin/parking.js';
async function setup(t){const f=await fixture(t);f.env.ALIGO_RELAY_SECRET='local-socialfactory-secret-for-tests-43-characters';f.env.ALIGO_RELAY_URL='https://relay.naranhistory.com/socialfactory/aligo/send';await ensureAutomation(f.env);f.db.exec('UPDATE parking_automation_settings SET enabled=1 WHERE id=1');
 const call=async(action,extra={},secret=f.env.ALIGO_RELAY_SECRET)=>{const body=JSON.stringify({time:Date.now(),action,...extra}),r=await automaticParking({env:f.env,request:new Request('https://socialfactory.test/api/parking/automation/server',{method:'POST',headers:{'X-Socialfactory-Signature':await automationSign(secret,body)},body})});return {status:r.status,body:await r.json()};};
 const multi=()=>f.body({vehicles:[{ticket:'1h',plate:'123가4567',plateConfirm:'123가4567'},{ticket:'2h',plate:'45나6789',plateConfirm:'45나6789'}]});
 const items=o=>f.db.prepare('SELECT * FROM parking_orders WHERE payment_oid=? ORDER BY rowid').all(o.oid);
 return {...f,call,multi,items};}
test('주차권 결제 상태와 등록 상태를 구분하고 입차 요청 10분 또는 차량번호 정정 요청만 알린다',async t=>{
 const f=await setup(t),o=await f.purchase();
 const admin=async()=>{
  const r=await adminList({env:f.env,request:f.req('/api/admin/parking?q='+o.oid,undefined,{authorization:'Bearer '+f.env.ADMIN_KEY})});
  assert.equal(r.status,200);return (await r.json()).results[0];
 };
 assert.equal((await admin()).registrationLabel,'등록 대상 아님');
 await f.cb(o);
 assert.equal((await admin()).registrationLabel,'아마노 입차 확인 대기');
 f.now(Date.parse('2026-11-04T11:30:00+09:00'));
 assert.deepEqual((await f.call('review-alerts')).body.items,[]);
 assert.equal((await f.act(o,'arrival')).status,200);
 f.now(Date.parse('2026-11-04T11:39:59+09:00'));
 assert.deepEqual((await f.call('review-alerts')).body.items,[]);
 f.now(Date.parse('2026-11-04T11:40:00+09:00'));
 assert.deepEqual((await f.call('review-alerts')).body.items,[{oid:o.oid,reason:'arrival'}]);
 assert.match((await admin()).registrationLabel,/확인 필요/);
 assert.equal((await f.act(o,'request',{reason:'취소 문의'})).status,200);
 assert.deepEqual((await f.call('review-alerts')).body.items,[]);
 assert.equal((await f.operator(o,'review',{memo:'확인'})).status,200);
 assert.equal((await f.act(o,'correction-request',{reason:'실제 번호 240보1348'})).status,200);
 assert.deepEqual((await f.call('review-alerts',{payment_oid:o.oid})).body.items,[{oid:o.oid,reason:'correction'}]);
 assert.equal((await f.call('review-alerts',{},'bad')).status,403);
});

test('번호 정정은 검증된 미적용 주문만 변경하고 회차가 바뀐 아마노 작업을 거절한다',async t=>{
 const f=await setup(t),o=await f.purchase(f.multi()),[a,b]=f.items(o),target={oid:a.oid,token:o.token};
 const correct={newPlate:'240보1348',newPlateConfirm:'240보1348',correctionReason:'고객 확인',confirmCorrection:true};
 assert.equal((await f.operator(target,'correct-plate',correct)).status,409);
 await f.cb(o);
 assert.equal((await f.operator(target,'memo',{memo:'고객 확인 중'})).status,200);
 assert.equal(f.items(o)[0].status,'waiting');
 assert.equal((await f.act(target,'request',{reason:'취소 문의'})).status,200);
 assert.equal((await f.operator(target,'correct-plate',correct)).status,409);
 assert.equal((await f.operator(target,'review',{memo:'고객 확인 중'})).status,200);
 assert.equal((await f.act(target,'correction-request',{reason:'실제 번호 확인'})).status,200);
 assert.equal((await f.operator(target,'correct-plate',{...correct,newPlate:b.plate,newPlateConfirm:b.plate})).status,409);
 const before=f.db.prepare('SELECT * FROM orders WHERE oid=?').get(o.oid);
 assert.equal((await f.operator(target,'correct-plate',correct)).status,200);
 const [changed,unrelated]=f.items(o);
 assert.equal(changed.plate,correct.newPlate);
 assert.equal(changed.memo,'고객 확인 중');
 assert.ok(changed.reviewed_at);
 assert.deepEqual(unrelated,b);
 assert.deepEqual(f.db.prepare('SELECT * FROM orders WHERE oid=?').get(o.oid),before);
 assert.match(f.db.prepare("SELECT note FROM parking_history WHERE oid=? AND action='correct-plate'").get(a.oid).note,/123가4567 → 240보1348/);
 const claim={entry_id:'AMANO-NEW',entry_at:'2026-11-04T10:55',plate_confirm:correct.newPlate,confirm_entry:true,free_used:false,confirm_no_free:true};
 assert.equal((await f.call('claim',{oid:a.oid,data:{...claim,plate_revision:0}})).status,409);
 assert.equal((await f.call('issue',{oid:a.oid,data:{memo:'이전 번호로 확인',plate_revision:0}})).status,409);
 assert.equal((await f.call('claim',{oid:a.oid,data:{...claim,plate_revision:changed.version}})).status,200);
 assert.equal((await f.operator(target,'correct-plate',{...correct,newPlate:'111가2233',newPlateConfirm:'111가2233'})).status,409);
});
for(const at of ['2026-11-07T01:30:00+09:00','2026-11-08T03:00:00+09:00','2026-12-25T22:30:00+09:00','2026-11-09T00:00:00+09:00'])test('주말·공휴일·심야 통합 구매부터 차량별 자동 등록·완료 알림까지: '+at,async t=>{
 const f=await setup(t),date=at.slice(0,10);f.now(Date.parse(at));Object.assign(f.settings,{start_min:600,end_min:1080,cutoff_min:1070,holidays:[date]});f.save();
 const cfg=await(await publicConfig({env:f.env})).json();assert.equal(cfg.ready,true);assert.equal(cfg.automationEnabled,true);assert.match(cfg.operation,/매일 24시간/);assert.deepEqual(cfg.holidays,[]);assert.doesNotMatch(cfg.dailyDetails,/야간·운영시간 외|운영자의 등록/);
 const o=await f.purchase({...f.multi(),date,termsVersion:cfg.termsVersion}),rows=f.items(o);await f.cb(o);for(const p of rows)assert.equal((await f.act({oid:p.oid,token:o.token},'arrival')).status,200);
 assert.equal((await f.call('orders')).body.items.length,2);
 const memory={},store={read:k=>memory[k]?structuredClone(memory[k]):null,save:(k,v)=>memory[k]=structuredClone(v)};let balance=50000,mutations=0;
 const state=new Map(rows.map((p,i)=>[p.plate,{entry:{id:String(200+i),plate:p.plate,cardType:'0',entryAt:at.slice(0,19),out:false},types:Object.entries(DISCOUNTS).map(([id,v])=>({id,...v})),discounts:[]}]));
 const site=async(action,data={})=>{const r=await f.call(action,data);assert.equal(r.status,200,JSON.stringify(r));return r.body;};
 const client={credentials:{username:'local-account'},login:async()=>{},entries:async plate=>[state.get(plate).entry],detail:async e=>({...structuredClone(state.get(e.plate)),balance}),register:async(e,code,oid)=>{const d=state.get(e.plate),v=DISCOUNTS[code];balance-=v.price;d.discounts.push({id:'NIGHT-'+(++mutations),code,...v,charged:v.price,entryId:e.id,memo:oid,account:'local-account'});}};
 const flush=async()=>{f.db.prepare("UPDATE parking_events SET created_at=? WHERE status='queued'").run(at.slice(0,19).replace('T',' '));return runParkingQueue(f.env);};
 assert.equal((await flush()).sent,4);const result=await runCycle({site,client,store});assert.equal(result.processed,2);assert.deepEqual(result.issues,[]);assert.equal(balance,47000);assert.equal((await flush()).sent,2);assert.equal((await runCycle({site,client,store})).processed,0);assert.equal(mutations,3);
 // 과거 주문에 저장된 수동 운영 문구도 현재 구매내역·알림에서 갱신합니다.
 const old=JSON.stringify({operation:'평일 10~18시',dailyDetails:'야간·운영시간 외 등록·출차는 구매 전에 문의해 주세요.'});f.db.prepare('UPDATE parking_orders SET terms=? WHERE payment_oid=?').run(old,o.oid);
 const j=await(await receipt({env:f.env,request:f.req('/api/orders/status?oid='+o.oid+'&t='+o.token)})).json();assert(j.order.parkingVehicles.every(p=>p.status==='applied'&&/매일 24시간/.test(p.operation)&&!p.dailyDetails.includes('운영시간 외')));
 const messages=f.calls.filter(c=>String(c.url).endsWith('/socialfactory/aligo/send'));assert.equal(messages.length,6);assert.equal(messages.filter(c=>/매일 24시간/.test(c.form.get('message_1'))).length,4);assert(messages.every(c=>!/평일 10~18시/.test(c.form.get('message_1'))));
});
test('자동 등록은 서명·시각·활성화·당일·실결제·자동 입차 확인을 검증하며 개인정보를 노출하지 않음',async t=>{const f=await setup(t),o=await f.purchase(f.multi()),[a,b]=f.items(o);assert.equal((await f.call('orders',{},'bad')).status,403);assert.equal((await f.call('orders',{time:Date.now()-61000})).status,403);assert.equal((await f.call('orders')).body.items.length,0);await f.cb(o);assert.equal((await f.call('orders')).body.items.length,2);await f.act(o,'arrival');let q=await f.call('orders');assert.deepEqual(q.body.items.map(p=>p.oid).sort(),[a.oid,b.oid].sort());assert(!JSON.stringify(q).includes('01012345678'));assert(!JSON.stringify(q).includes(o.token));f.db.exec('UPDATE parking_automation_settings SET enabled=0');assert.equal((await f.call('orders')).body.operating,false);f.db.exec('UPDATE parking_automation_settings SET enabled=1');f.now(Date.parse('2026-11-04T09:01:00Z'));assert.equal((await f.call('orders')).body.operating,true);f.settings.confirmed=false;f.save();assert.equal((await f.call('orders')).body.operating,false);});
test('서버 등록 잠금은 차량별 원금·무료 배정과 함께 원자적으로 저장, 무료·유료 적용 증거 없이 완료 불가',async t=>{const f=await setup(t),o=await f.purchase(f.multi()),[a,b]=f.items(o);await f.cb(o);await f.act(o,'arrival');const data={entry_id:'AUTO-A',entry_at:'2026-11-04T10:55',plate_confirm:a.plate,confirm_entry:true,confirm_no_free:true};assert.equal((await f.call('claim',{oid:a.oid,data:{...data,entry_at:'2026-11-03T10:55'}})).status,409);assert.equal((await f.call('claim',{oid:a.oid,data})).status,200);assert.equal((await f.call('claim',{oid:a.oid,data})).status,409);const p=(await f.call('order',{oid:a.oid})).body.order;assert.equal(p.free_hours,1);assert.equal(p.paid_hours,0);assert.equal(p.price,4000);assert.equal((await f.call('complete',{oid:a.oid,data:{cost:3000,confirm_paid_applied:true,confirm_free_applied:true}})).status,409);assert.equal((await f.call('complete',{oid:a.oid,data:{cost:0,confirm_paid_applied:true}})).status,409);assert.equal((await f.call('complete',{oid:a.oid,data:{cost:0,confirm_paid_applied:true,confirm_free_applied:true}})).status,200);assert.equal(f.db.prepare('SELECT status FROM parking_orders WHERE oid=?').get(b.oid).status,'waiting');assert.equal((await f.call('complete',{oid:a.oid,data:{cost:0,confirm_paid_applied:true,confirm_free_applied:true}})).status,409);});
test('아마노 서버 처리기가 실제 소셜팩토리 서명 API와 연결되어 두 차량 무료 우선 등록·완료 알림까지 처리',async t=>{
 const f=await setup(t),o=await f.purchase(f.multi()),rows=f.items(o);await f.cb(o);for(const p of rows)await f.act({oid:p.oid,token:o.token},'arrival');
 const memory={},store={read:k=>memory[k]?structuredClone(memory[k]):null,save:(k,v)=>memory[k]=structuredClone(v)},mutations=[];let balance=50000;
 const state=new Map(rows.map((p,i)=>[p.plate,{entry:{id:String(100+i),plate:p.plate,cardType:'0',entryAt:'2026-11-04T10:55:00',out:false},types:Object.entries(DISCOUNTS).map(([id,v])=>({id,...v})),discounts:[]}]));
 const site=async(action,data={})=>{const r=await f.call(action,data);assert.equal(r.status,200,JSON.stringify(r));return r.body;};
 const client={credentials:{username:'local-account'},login:async()=>{},entries:async plate=>[state.get(plate).entry],detail:async e=>({...structuredClone(state.get(e.plate)),balance}),register:async(e,code,oid)=>{const d=state.get(e.plate),v=DISCOUNTS[code];balance-=v.price;mutations.push({plate:e.plate,code,oid});d.discounts.push({id:'AUTO-'+mutations.length,code,...v,charged:v.price,entryId:e.id,memo:oid,account:'local-account'});}};
 assert.equal((await runParkingQueue(f.env)).sent,4);
 const result=await runCycle({site,client,store});assert.equal(result.processed,2);assert.equal(result.issues.length,0);assert.deepEqual(mutations.filter(m=>m.plate===rows[0].plate).map(m=>m.code),['1']);assert.deepEqual(mutations.filter(m=>m.plate===rows[1].plate).map(m=>m.code),['1','6']);assert.equal(balance,47000);assert(f.db.prepare('SELECT status FROM parking_orders').all().every(p=>p.status==='applied'));assert.equal((await runParkingQueue(f.env)).sent,2);assert.equal((await runCycle({site,client,store})).processed,0);assert.equal(mutations.length,3);assert.equal((await runParkingQueue(f.env)).sent,0);
 const j=await(await receipt({env:f.env,request:f.req('/api/orders/status?oid='+o.oid+'&t='+o.token)})).json();assert.equal(j.order.parkingAutomation,true);assert.equal(j.order.parkingVehicles.length,2);assert(j.order.parkingVehicles.every(p=>p.status==='applied'));
});
test('등록 처리 중 환불 또는 자동 등록 중지 시 완료·추가 유료 등록을 거절',async t=>{const f=await setup(t),o=await f.purchase();await f.cb(o);await f.act(o,'arrival');await f.call('claim',{oid:o.oid,data:{entry_id:'AUTO-REFUND',entry_at:'2026-11-04T10:55',plate_confirm:'123가4567',confirm_entry:true,confirm_no_free:true}});f.db.exec('UPDATE parking_automation_settings SET enabled=0');assert.equal((await f.call('order',{oid:o.oid})).body.order.refund_pending,true);assert.equal((await f.call('complete',{oid:o.oid,data:{cost:3000,confirm_paid_applied:true,confirm_free_applied:true}})).status,409);f.db.exec('UPDATE parking_automation_settings SET enabled=1');await f.cb(o,'9');assert.equal((await f.call('complete',{oid:o.oid,data:{cost:3000,confirm_paid_applied:true,confirm_free_applied:true}})).status,409);assert.equal(f.db.prepare("SELECT COUNT(*) n FROM parking_events WHERE kind='applied'").get().n,0);});
test('관리자 연결 상태는 인증 필요, 실패한 활성화는 꺼짐 유지·중지는 서버 오류에도 먼저 적용',async t=>{
 const f=await setup(t);f.db.exec('UPDATE parking_automation_settings SET enabled=0');assert.equal((await automationStatus({env:f.env,request:f.req('/api/admin/parking-automation')})).status,401);
 const existing=globalThis.fetch;t.mock.method(globalThis,'fetch',async(url,options)=>url==='https://relay.naranhistory.com/socialfactory/amano'?Response.json({ok:false},{status:503}):existing(url,options));
 const send=body=>automationSettings({env:f.env,request:f.req('/api/admin/parking-automation',body,{authorization:'Bearer '+f.env.ADMIN_KEY})});assert.equal((await send({action:'settings',enabled:true,confirm_policy:true})).status,502);assert.equal(f.db.prepare('SELECT enabled FROM parking_automation_settings').get().enabled,0);f.db.exec('UPDATE parking_automation_settings SET enabled=1');await send({action:'settings',enabled:false});assert.equal(f.db.prepare('SELECT enabled FROM parking_automation_settings').get().enabled,0);
});
test('통합 주차권 구매 내역은 인증한 구매자에게만 보이고 회원·비회원 모두 차량 2대를 복구',async t=>{
 const {onRequestGet:guestList}=await import('../functions/api/guest/orders.js');const {onRequestGet:memberList}=await import('../functions/api/member/orders.js');const {sha256Hex}=await import('../functions/_lib/auth.js');
 const f=await setup(t),o=await f.purchase(f.multi());await f.cb(o);const guest='local-guest-token-'.repeat(4);f.db.prepare('INSERT INTO guest_order_sessions(token_hash,phone,created_at,expires_at) VALUES (?,?,?,?)').run(await sha256Hex(guest),'01012345678','2026-11-04 10:00:00','2099-01-01 00:00:00');
 const request=(path,cookie)=>f.req(path,undefined,{cookie});let r=await guestList({env:f.env,request:request('/api/guest/orders','sf_guest='+guest)}),j=await r.json();assert.deepEqual(j.results.map(p=>p.oid),[o.oid]);assert.equal(j.results[0].product_id,'parking-multi');r=await receipt({env:f.env,request:request('/api/orders/status?oid='+o.oid,'sf_guest='+guest)});j=await r.json();assert.equal(j.order.parkingVehicles.length,2);
 f.db.prepare('INSERT INTO members(id,name,phone) VALUES(?,?,?)').run(42,'구매자','01012345678');const token='local-member-token-'.repeat(3);f.db.prepare('INSERT INTO sessions(token_hash,member_id,expires_at) VALUES(?,?,?)').run(await sha256Hex(token),42,'2099-01-01 00:00:00');f.db.prepare('UPDATE orders SET member_id=42 WHERE oid=?').run(o.oid);
 r=await memberList({env:f.env,request:request('/api/member/orders','sf_session='+token)});j=await r.json();assert.equal(j.results[0].product_id,'parking-multi');assert.equal(j.results[0].amount,12000);r=await receipt({env:f.env,request:request('/api/orders/status?oid='+o.oid,'sf_session='+token)});assert.equal((await r.json()).order.parkingVehicles.length,2);assert.equal((await receipt({env:f.env,request:request('/api/orders/status?oid='+o.oid,'sf_guest='+guest)})).status,403);
});
test('자동 등록 잠금 저장에 실패하면 차량 상태도 롤백되고 할인 등록을 시작할 수 없음',async t=>{const f=await setup(t),o=await f.purchase();await f.cb(o);await f.act(o,'arrival');f.db.exec("CREATE TRIGGER block_auto_claim BEFORE INSERT ON parking_automation_claims BEGIN SELECT RAISE(ABORT,'test rollback'); END");await assert.rejects(()=>f.call('claim',{oid:o.oid,data:{entry_id:'AUTO-ROLLBACK',entry_at:'2026-11-04T10:55',plate_confirm:'123가4567',confirm_entry:true,confirm_no_free:true}}));const p=f.db.prepare('SELECT status,entry_id FROM parking_orders WHERE oid=?').get(o.oid);assert.equal(p.status,'requested');assert.equal(p.entry_id,null);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM parking_automation_claims').get().n,0);});
