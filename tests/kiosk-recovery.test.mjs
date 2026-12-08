import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {deviceTokenHash} from '../functions/_lib/kiosk.js';
import {onRequestGet as listDeferred,onRequestPost as recovery} from '../functions/api/kiosk/recovery.js';
import {onRequestPost as intent} from '../functions/api/kiosk/intents.js';
import {onRequestPost as result} from '../functions/api/kiosk/result.js';
import {onRequestGet as adminList,onRequestPatch as adminPatch} from '../functions/api/admin/passes.js';

async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>sqlite.close());
  const DB={
    prepare(sql){let args=[];const stmt={bind(...v){args=v;return stmt},async first(){return sqlite.prepare(sql).get(...args)||null},async run(){return {meta:sqlite.prepare(sql).run(...args)}},async all(){return {results:sqlite.prepare(sql).all(...args)}}};return stmt},
    async batch(statements){const values=[];sqlite.exec('BEGIN');try{for(const statement of statements)values.push(await (/^SELECT/.test(statement.kind||'')?statement.all():statement.run()));sqlite.exec('COMMIT');return values}catch(e){sqlite.exec('ROLLBACK');throw e}}
  };
  const prepare=DB.prepare;
  DB.prepare=(sql)=>Object.assign(prepare(sql),{kind:sql.trim()});
  const token='sfk_fixture-recovery-device-token',other='sfk_fixture-other-device-token';
  for(const [id,tok] of [[1,token],[2,other]]) sqlite.prepare("INSERT INTO kiosk_devices(id,name,status,token_hash) VALUES (?,'fixture','active',?)").run(id,await deviceTokenHash(tok));
  sqlite.exec("INSERT INTO customers(id,phone) VALUES(1,'01000000000')");
  const key='SFK261207090000ABCDEFGH';
  sqlite.prepare("INSERT INTO pass_payments(id,payment_key,device_id,customer_id,product_id,product_name,amount) VALUES(1,?,1,1,'seat-2h','2시간권',4000)").run(key);
  const env={DB,ADMIN_KEY:'admin-key',KIOSK_TEST:'1'};
  const req=(path,tok,body,method=body===undefined?'GET':'POST')=>new Request('https://fixture.invalid/api/'+path,{method,headers:{authorization:'Bearer '+tok,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  return {sqlite,key,env,token,other,req,async request(tok=token,body={paymentKey:key}){return recovery({request:req('kiosk/recovery',tok,body),env})},
    pass(status='active'){sqlite.prepare("INSERT INTO passes(code,payment_id,customer_id,product_id,product_name,pass_group,starts_at,ends_at,status) VALUES('fixture-pass',1,1,'seat-2h','2시간권','seat','2026-12-07 09:00:00','2026-12-07 11:00:00',?)").run(status)},
    paid(){sqlite.exec("UPDATE pass_payments SET status='paid',approval_number='FIXTURE',paid_at='2026-12-07 09:00:00'")}
  };
}

test('복구 대조는 인증된 원 단말기에만 허용하고 개인정보·승인 원문을 반환하지 않음',async t=>{
  const f=await fixture(t);f.paid();f.pass();
  assert.equal((await f.request('')).status,401);
  assert.equal((await f.request('sfk_fixture-other-device-token')).status,404);
  const r=await f.request();assert.match(r.headers.get('cache-control'),/no-store/);
  const j=await r.json();assert.deepEqual(j,{ok:true,settled:true,status:'paid'});
  assert(!JSON.stringify(j).includes('01000000000'));
  f.sqlite.exec("UPDATE kiosk_devices SET status='revoked' WHERE id=1");assert.equal((await f.request()).status,401);
});
test('paid라도 승인 정보·이용권이 없으면 기록을 자동 정리하지 않음',async t=>{
  const f=await fixture(t);f.paid();assert.equal((await (await f.request()).json()).settled,false);
  f.pass();assert.equal((await (await f.request()).json()).settled,true);
  f.sqlite.exec('UPDATE pass_payments SET approval_number=NULL');assert.equal((await (await f.request()).json()).settled,false);
});
for(const status of ['pending','timeout','failed','canceled']) test(status+'는 미승인 확정으로 취급하지 않음',async t=>{
  const f=await fixture(t);f.paid();f.pass();f.sqlite.prepare('UPDATE pass_payments SET status=?').run(status);
  const before=f.sqlite.prepare('SELECT * FROM pass_payments').get();
  assert.equal((await (await f.request()).json()).settled,false);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM pass_payments').get(),before);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM notification_jobs').get().n,0);
});
test('환불 원장과 이용권 취소가 모두 확정돼야 취소 복구 기록을 정리',async t=>{
  const f=await fixture(t);f.paid();f.pass();
  f.sqlite.exec("UPDATE pass_payments SET status='refunded',refunded_at='2026-12-07 09:01:00'");
  assert.equal((await (await f.request()).json()).settled,false);
  f.sqlite.exec("UPDATE passes SET status='cancelled'");assert.equal((await (await f.request()).json()).settled,true);
});
test('잘못된 키·없는 거래·다른 경로 거래는 복구 확정 불가',async t=>{
  const f=await fixture(t);
  assert.equal((await f.request(undefined,{paymentKey:'bad'})).status,400);
  assert.equal((await f.request(undefined,{paymentKey:'SFK261207090000NOTFOUND'})).status,404);
  f.paid();f.pass();f.sqlite.exec("UPDATE pass_payments SET channel='admin'");assert.equal((await f.request()).status,404);
});

const purchase = (phone) => ({ productId: 'seat-2h', phone, agreePrivacy: true });
const makeIntent = (f, phone, tok = f.token) => intent({request:f.req('kiosk/intents',tok,purchase(phone)),env:f.env});
const makeOldTimeout = (f) => f.sqlite.prepare("UPDATE pass_payments SET status='timeout',created_at=datetime('now','+9 hours','-1 day'),fail_reason='결제 응답 확인 필요' WHERE payment_key=?").run(f.key);
const defer = (f, nextPaymentKey, tok = f.token) => f.request(tok,{paymentKey:f.key,nextPaymentKey,action:'defer'});
const report = (f, payload, tok = f.token) => result({request:f.req('kiosk/result',tok,{paymentKey:f.key,...payload}),env:f.env});

test('결제 응답 유실을 즉시 한 번만 기록하고 같은 번호를 막되 단말기 보류 대기 시간은 유지', async t => {
  const f = await fixture(t);
  const timeout = {type:'TIMEOUT',message:'결제 응답 확인 필요'};
  assert.equal((await report(f,timeout,f.other)).status,403);
  assert.equal((await report(f,timeout)).status,200);
  assert.equal((await report(f,timeout)).status,200);

  const payment = f.sqlite.prepare('SELECT status, fail_reason FROM pass_payments WHERE id=1');
  assert.deepEqual({...payment.get()},{status:'timeout',fail_reason:'토스 결제 SDK 호출 오류 · 승인 결과 미확인'});
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM kiosk_payment_reviews WHERE resolved_at IS NULL').get().n,1);
  assert.equal((await makeIntent(f,'01000000000',f.other)).status,409);
  const next = await makeIntent(f,'01000000001');
  assert.equal(next.status,200);
  const {paymentKey} = await next.json();
  assert.equal((await (await defer(f,paymentKey)).json()).deferred,false);

  f.sqlite.exec("UPDATE pass_payments SET updated_at=datetime('now','+9 hours','-3 minutes') WHERE id=1");
  const reviews = await adminList({request:f.req('admin/passes?view=payments&status=review','admin-key'),env:f.env});
  assert.deepEqual((await reviews.json()).results.map(row=>row.payment_key),[f.key]);
  assert.equal((await (await defer(f,paymentKey)).json()).deferred,true);
  assert.equal(payment.get().status,'timeout');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passes').get().n,0);
});

for (const type of ['CANCELED','FAILED']) test(`단말기 ${type} 결과가 온 거래를 정리하고 뒤늦은 시간 초과로 되돌리지 않음`, async t => {
  const f = await fixture(t);
  assert.equal((await report(f,{type:'TIMEOUT'})).status,200);
  assert.equal((await (await f.request()).json()).settled,false);
  assert.equal((await report(f,{type})).status,200);
  assert.equal((await report(f,{type:'TIMEOUT'})).status,200);
  assert.deepEqual(await (await f.request()).json(),{ok:true,settled:true,status:type.toLowerCase()});
  assert.equal((await makeIntent(f,'01000000000')).status,200);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM passes').get().n,0);
});

test('전날 시간 초과 거래는 그대로 두고 다른 번호는 결제 준비, 같은 번호는 다른 단말기에서도 차단',async t=>{
  const f=await fixture(t);makeOldTimeout(f);
  const old=f.sqlite.prepare('SELECT * FROM pass_payments WHERE payment_key=?').get(f.key);
  const same=await (await makeIntent(f,'01000000000')).json();
  const next=await (await makeIntent(f,'01000000001')).json();
  const blocked=await defer(f,same.paymentKey);assert.equal(blocked.status,409);
  assert.deepEqual(await (await defer(f,next.paymentKey)).json(),{ok:true,settled:false,deferred:true});
  assert.equal((await makeIntent(f,'010-0000-0000',f.other)).status,409);
  assert.equal((await makeIntent(f,'01000000002')).status,200);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM pass_payments WHERE payment_key=?').get(f.key),old);
  const lists=await Promise.all([f.token,f.other].map(async tok=>(await (await listDeferred({request:f.req('kiosk/recovery',tok),env:f.env})).json()).entries));
  assert.deepEqual(lists,[[{paymentKey:f.key}],[]]);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM passes').get().n,0);
});

test('진행 중이거나 다른 단말기의 새 거래에 대해 보류 허가를 주지 않음',async t=>{
  const f=await fixture(t);
  const next=await (await makeIntent(f,'01000000001')).json();
  assert.equal((await (await defer(f,next.paymentKey)).json()).deferred,false);
  makeOldTimeout(f);
  const other=await (await makeIntent(f,'01000000002',f.other)).json();
  assert.equal((await defer(f,other.paymentKey)).status,404);
  assert.equal((await defer(f,next.paymentKey,f.other)).status,404);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM kiosk_payment_reviews').get().n,0);
});

test('보류 거래 승인 응답이 늦게 도착해도 결제와 발급은 원거래에 한 번만 기록',async t=>{
  const f=await fixture(t);assert.equal((await report(f,{type:'TIMEOUT'})).status,200);
  f.sqlite.exec("UPDATE pass_payments SET updated_at=datetime('now','+9 hours','-3 minutes') WHERE id=1");
  const next=await (await makeIntent(f,'01000000001')).json();await defer(f,next.paymentKey);
  const payload={type:'SUCCESS',response:{paymentMethod:'CARD',card:{approvalNumber:'FIXTURE',timestamp:1}}};
  for(let i=0;i<2;i++)assert.equal((await report(f,payload)).status,200);
  assert.equal((await report(f,{type:'TIMEOUT'})).status,200);
  assert.deepEqual(await (await f.request()).json(),{ok:true,settled:true,status:'paid'});
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM passes WHERE payment_id=1').get().n,1);
  assert.equal((await makeIntent(f,'01000000000')).status,200);
  assert.deepEqual((await (await listDeferred({request:f.req('kiosk/recovery',f.token),env:f.env})).json()).entries,[]);
});

test('버전 14 호환: 관리자 확인 근거가 기록되어야 미확인 로컬 거래를 정리할 수 있음',async t=>{
  const f=await fixture(t);makeOldTimeout(f);
  f.sqlite.prepare("INSERT INTO kiosk_error_logs (event_id,device_id,payment_key,kind,code) VALUES ('fixture',1,?,'PAYMENT_RECOVERY_FAILED','UNKNOWN')").run(f.key);
  const old=f.sqlite.prepare('SELECT * FROM pass_payments WHERE payment_key=?').get(f.key);
  const found=await adminList({request:f.req('admin/passes?view=payments&status=review','admin-key'),env:f.env});
  assert.equal(found.status,200);
  assert.deepEqual((await found.json()).results.map(row=>row.payment_key),[f.key]);
  const stamp=(body,tok='admin-key')=>adminPatch({request:f.req('admin/passes',tok,{action:'confirm-no-charge',paymentId:1,...body},'PATCH'),env:f.env});
  assert.equal((await stamp({confirmed:true,note:'fixture'},f.token)).status,401);
  assert.equal((await stamp({confirmed:true,note:''})).status,400);
  assert.equal((await stamp({confirmed:false,note:'fixture'})).status,400);
  assert.equal((await (await f.request()).json()).settled,false);
  assert.equal((await stamp({confirmed:true,note:'VAN 확인: 미승인'})).status,200);
  assert.equal((await (await f.request()).json()).settled,true);
  assert.equal((await stamp({confirmed:true,note:'overwrite'})).status,409);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM pass_payments WHERE payment_key=?').get(f.key),old);
});
