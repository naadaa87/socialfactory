import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {onRequestGet as sales} from '../functions/api/admin/sales.js';
import {onRequestGet as dashboard} from '../functions/api/admin/dashboard.js';
import {ensurePayappSales} from '../functions/_lib/payapp-sales.js';
import {ensureTossSales} from '../functions/_lib/toss-sales.js';
import {bundleUseSalesSource} from '../functions/_lib/sales-basis.js';
const day=new Date(Date.now()+9*36e5).toISOString().slice(0,10),ym=day.slice(0,7),year=day.slice(0,4);
const prev=new Date(Date.parse(ym+'-01T00:00:00Z')-864e5).toISOString().slice(0,7);
async function fixture(t){
 const db=new DatabaseSync(':memory:');db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>db.close());
 const DB={prepare(sql){let a=[];const q={bind(...args){a=args;return q;},async first(){return db.prepare(sql).get(...a)||null;},async all(){return {results:db.prepare(sql).all(...a)};},async run(){return {meta:db.prepare(sql).run(...a)};}};return q;},async batch(qs){db.exec('BEGIN');try{const out=[];for(const q of qs)out.push(await q.run());db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}}};
 const env={DB,ADMIN_KEY:'admin',PAYAPP_USERID:'seller',PAYAPP_LINKKEY:'key',PAYAPP_LINKVAL:'val',PAYAPP_REQUESTKEY:'req',TOSS_PLACE_MERCHANT_ID:'42'};
 await ensurePayappSales(env);await ensureTossSales(env);
 const req=path=>new Request('https://example.test'+path,{headers:{authorization:'Bearer admin'}});
 const get=async extra=>{const q=new URLSearchParams({year,part:'summary'});for(const [k,v] of new URLSearchParams(extra||''))q.set(k,v);const r=await sales({env,request:req('/api/admin/sales?'+q)});assert.equal(r.status,200);return r.json();};
 return {db,env,req,get};
}
function seed(f){
 const p=prev+'-10 12:00:00';
 f.db.prepare("INSERT INTO reservations(code,space,date,start_min,end_min,customer_name,amount,refund_amount,pay_method,pay_status,paid_at) VALUES('ROOM','r1',?,600,720,'test',10000,2000,'card_online','refunded',?)").run(day,p);
 f.db.prepare("INSERT INTO orders(oid,status,product_id,product_name,amount,buyer_name,buyer_phone,start_date,paid_at) VALUES('ORDER','paid','x','test',20000,'test','',?,?)").run(day,p);
 f.db.exec("INSERT INTO customers(id,phone) VALUES(1,'01000000000')");
 f.db.prepare("INSERT INTO pass_payments(id,payment_key,status,customer_id,product_id,product_name,amount,paid_at) VALUES(1,'KIOSK','paid',1,'seat','seat',30000,?)").run(p);
 f.db.prepare("INSERT INTO passes(code,payment_id,customer_id,product_id,product_name,starts_at,ends_at) VALUES('PASS',1,1,'seat','seat',?,'2099-12-31')").run(day+' 12:00:00');
 f.db.prepare("INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status,paid_at,use_date) VALUES('OFFICE','office','office',40000,'token','paid',?,?)").run(p,day);
 f.db.prepare("INSERT INTO payapp_sales(seller_id,mul_no,product_name,state,amount,refund_amount,paid_at,origin,review_state) VALUES('seller','123456','direct','paid',50000,1000,?,'import','include')").run(p);
 f.db.prepare("INSERT INTO toss_payments(merchant_id,payment_id,order_id,state,source_type,payment_method,amount,refund_amount,approval_no,transaction_id,paid_at,provider_updated,origin,review_state) VALUES('42','terminal','o','APPROVED','CASH','CASH',60000,0,'a','t',?,1,'import','include')").run(p);
}
test('all channels default to use dates; undated direct and terminal payments remain in cumulative revenue only',async t=>{
 const f=await fixture(t);seed(f);
 const d=await f.get(),m=d.months.find(m=>m.ym===ym);
 assert.equal(d.basis,'use');assert.equal(m.total,98000);assert.equal(d.thisMonth.total,98000);
 assert.deepEqual(d.unassigned,{n:2,amount:109000});assert.equal(d.allTime.total,207000);
 assert.equal(m.byMethod.kiosk,30000);assert.equal(m.byMethod.office_payapp,40000);assert.equal(m.byMethod.toss_terminal,0);assert.equal(m.byMethod.payapp_direct,0);
 // 1월에는 지난달이 작년이므로 지난달이 속한 해를 조회합니다.
 const paid=await f.get('&basis=paid&year='+prev.slice(0,4));assert.equal(paid.months.find(m=>m.ym===prev).total,207000);assert.deepEqual(paid.unassigned,{n:0,amount:0});
 const dash=await(await dashboard({env:f.env,request:f.req('/api/admin/dashboard')})).json();assert.equal(dash.month.total,d.thisMonth.total);assert.deepEqual(dash.unassigned,d.unassigned);
 const filtered=await f.get('&provider=payapp');assert.equal(filtered.basis,'use');assert.equal(filtered.thisMonth.total,40000);assert.deepEqual(filtered.unassigned,{n:1,amount:49000});
 assert.equal((await f.get('&provider=payapp&basis=paid')).allTime.total,89000);
});
test('bundle sessions span use months and refund allocation preserves the exact net and original invoice count',async t=>{
 const f=await fixture(t),sessions=[{date:'2026-11-30',amount:3333},{date:'2026-12-01',amount:6667}];
 f.db.prepare("INSERT INTO booking_bundles(code,name,room,total,details,access_token) VALUES('BUNDLE','test','r2',10000,?,'token')").run(JSON.stringify({sessions}));
 f.db.prepare("INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status,paid_at) VALUES('BUNDLE','room_bundle','test',10000,'token','paid','2026-10-10 12:00:00')").run();
 for(const [i,s]of sessions.entries())f.db.prepare('INSERT INTO booking_bundle_sessions(bundle_code,date,reservation_code,amount) VALUES(?,?,?,?)').run('BUNDLE',s.date,'SESSION-'+i,s.amount);
 f.db.exec("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=1001 WHERE code='BUNDLE'");
 const allocated=f.db.prepare('SELECT * '+bundleUseSalesSource()+' ORDER BY use_date').all();
 assert.deepEqual(allocated.map(s=>s.amount-s.refund_amount),[3000,5999]);assert.equal(allocated.reduce((n,s)=>n+s.refund_amount,0),1001);
 // 회차 날짜가 2026년으로 고정돼 있어 조회 연도도 2026년으로 고정합니다.
 const d=await f.get('&year=2026');assert.equal(d.months[10].byMethod.room_bundle,3000);assert.equal(d.months[11].byMethod.room_bundle,5999);assert.equal(d.allTime.total,8999);assert.equal(d.allTime.n,1);
 const p=await f.get('&provider=payapp&year=2026');assert.equal(p.months[10].total,3000);assert.equal(p.months[11].total,5999);assert.equal(p.allTime.total,8999);assert.equal(p.allTime.n,1);
});
test('parking revenue and margin follow vehicle visit date rather than payment date without multiplying a multi-vehicle payment',async t=>{
 const f=await fixture(t);
 f.db.prepare("INSERT INTO orders(oid,status,product_id,product_name,amount,buyer_name,buyer_phone,paid_at,tid) VALUES('PARK','paid','parking-daily','parking',30000,'test','',?,'987')").run(prev+'-10 12:00:00');
 f.db.exec("INSERT INTO payapp_payments(oid,mul_no,nonce,request_id,request_hash) VALUES('PARK','987','n','r','h')");
 for(let i=0;i<2;i++)f.db.prepare("INSERT INTO parking_orders(oid,payment_oid,vehicle_price,ticket,plate,visit_date,terms) VALUES(?,'PARK',15000,'daily',?,?,'{}')").run('VEHICLE-'+i,'12가123'+i,day);
 const d=await f.get();assert.equal(d.thisMonth.total,30000);assert.equal(d.parkingSales.thisMonth,30000);assert.equal(d.parkingMargin.thisMonth,20000);assert.equal(d.parkingSales.allTime,30000);
 const p=await f.get('&basis=paid');assert.equal(p.parkingSales.thisMonth,0);assert.equal(p.parkingSales.allTime,30000);
});

test('same-date sessions use a stable ROWS refund allocation, even if legacy rows do not enforce date uniqueness',async t=>{
 const f=await fixture(t);
 f.db.exec("INSERT INTO booking_bundles(code,name,room,total,details,access_token) VALUES('SAME-DAY','test','r2',10000,'{}','t')");
 f.db.exec("INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status,paid_at,refund_amount) VALUES('SAME-DAY','room_bundle','test',10000,'t','partial_refund','2026-10-10 12:00:00',1001)");
 // Production has PRIMARY KEY(bundle_code,date). A temporary legacy relation exercises the stronger allocation invariant.
 f.db.exec('CREATE TEMP TABLE booking_bundle_sessions(bundle_code TEXT,date TEXT,reservation_code TEXT,amount INTEGER)');
 for(const [id,date,amount] of [['a','2026-11-30',1111],['b','2026-11-30',2222],['c','2026-12-01',6667]])
  f.db.prepare('INSERT INTO booking_bundle_sessions VALUES(?,?,?,?)').run('SAME-DAY',date,id,amount);
 const rows=f.db.prepare('SELECT * '+bundleUseSalesSource()).all();
 assert.equal(rows.reduce((n,s)=>n+s.refund_amount,0),1001);
 assert.equal(rows.reduce((n,s)=>n+s.amount-s.refund_amount,0),8999);
 assert.deepEqual(rows.map(s=>s.refund_amount),[111,222,668]);
});
