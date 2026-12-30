import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { attachCalendarPayments } from '../functions/_lib/spacecloud-sales.js';
import { onRequestGet } from '../functions/api/admin/reservations.js';

function fixture(t, fail = () => false) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  const queries=[];
  const DB={prepare(sql){let args=[];const run=fn=>{queries.push(sql);if(fail(sql))throw new Error('D1_ERROR: Network connection lost.');return fn(sqlite.prepare(sql));};
    const s={bind(...v){args=v;return s;},async first(){return run(q=>q.get(...args)||null);},async all(){return {results:run(q=>q.all(...args))};},
      async run(){return {meta:run(q=>q.run(...args))};}};return s;},
    async batch(list){const out=[];for(const s of list)out.push(await s.run());return out;}};
  const env={DB,ADMIN_KEY:'load-test-admin'};
  const get=()=>onRequestGet({env,request:new Request('https://example.test/api/admin/reservations?from=2026-12-28&to=2026-12-29',{headers:{authorization:'Bearer load-test-admin'}})});
  return {env,sqlite,queries,get};
}

test('a calendar with more than 100 external bookings stays inside the D1 condition depth limit',async t=>{
  const f=fixture(t),rows=[];
  for(let n=0;n<250;n++)rows.push({code:'SC1-'+String(n).padStart(16,'0'),external:true,channel:'spacecloud',space:'r1',date:'2026-12-29',
    source_url:'https://partner.spacecloud.kr/reservation/'+(9000000+n)});
  await attachCalendarPayments(f.env,rows,{adminSourceRows:rows});
  const insert=f.sqlite.prepare('INSERT INTO spacecloud_sales(reservation_id,use_date,end_date,paid_at,amount,refund_amount,space) VALUES(?,?,?,?,?,0,?)');
  for(let n=0;n<250;n++)insert.run(String(9000000+n),'2026-12-29','2026-12-29','2026-12-01',1000+n,'r1');
  f.queries.length=0;
  const paid=await attachCalendarPayments(f.env,rows,{adminSourceRows:rows});
  assert.deepEqual(paid.map(row=>row.payment.amount),rows.map((row,n)=>1000+n));
  for(const sql of f.queries)assert.ok((sql.match(/\bOR\b/g)||[]).length<10,'조건을 OR로 길게 잇지 않는다');
});

test('one brief database error does not blank the reservation list',async t=>{
  let left=1;const f=fixture(t,sql=>/FROM reservations/.test(sql)&&left-->0),log=t.mock.method(console,'error',()=>{});
  const response=await f.get();
  assert.equal(response.status,200);assert.equal((await response.json()).ok,true);
  assert.equal(log.mock.calls.filter(call=>call.arguments[0]==='res-get').length,1);
});

test('a repeated failure names the failing step without exposing the database error',async t=>{
  const f=fixture(t,sql=>/FROM reservations/.test(sql));t.mock.method(console,'error',()=>{});
  const response=await f.get(),body=await response.json();
  assert.equal(response.status,500);assert.equal(body.error,'db-error');
  assert.match(body.message,/확인 단계: 예약 목록/);assert.doesNotMatch(JSON.stringify(body),/D1_ERROR|SELECT/);
});
