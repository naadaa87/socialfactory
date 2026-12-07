import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {deviceTokenHash} from '../functions/_lib/kiosk.js';
import {onRequestPost as recovery} from '../functions/api/kiosk/recovery.js';

async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const stmt={bind(...v){args=v;return stmt},async first(){return sqlite.prepare(sql).get(...args)||null},async run(){return {meta:sqlite.prepare(sql).run(...args)}},async all(){return {results:sqlite.prepare(sql).all(...args)}}};return stmt}};
  const token='sfk_fixture-recovery-device-token',other='sfk_fixture-other-device-token';
  for(const [id,tok] of [[1,token],[2,other]]) sqlite.prepare("INSERT INTO kiosk_devices(id,name,status,token_hash) VALUES (?,'fixture','active',?)").run(id,await deviceTokenHash(tok));
  sqlite.exec("INSERT INTO customers(id,phone) VALUES(1,'01000000000')");
  const key='SFK261207090000ABCDEFGH';
  sqlite.prepare("INSERT INTO pass_payments(id,payment_key,device_id,customer_id,product_id,product_name,amount) VALUES(1,?,1,1,'seat-2h','2시간권',4000)").run(key);
  const env={DB};
  return {sqlite,key,async request(tok=token,body={paymentKey:key}){return recovery({request:new Request('https://fixture.invalid/api/kiosk/recovery',{method:'POST',headers:{authorization:'Bearer '+tok,'content-type':'application/json'},body:JSON.stringify(body)}),env})},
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
