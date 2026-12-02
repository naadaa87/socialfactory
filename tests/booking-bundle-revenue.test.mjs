import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {ensurePayappSales,payappOnlySummary} from '../functions/_lib/payapp-sales.js';
import {ensureSpacecloudSales,reservationRevenueSource} from '../functions/_lib/spacecloud-sales.js';
import {onRequestGet as sales} from '../functions/api/admin/sales.js';
import {onRequestGet as dashboard} from '../functions/api/admin/dashboard.js';
import {onRequestGet as kpi} from '../functions/api/admin/kpi.js';

const now=Date.parse('2026-12-02T11:00:00+09:00'),paid='2026-12-02 11:00:00';
const dates=[4,7,9,11,14,16,18,21,23].map(day=>'2026-12-'+String(day).padStart(2,'0'));
function fixture(t,{legacy=false}={}) {
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{throw Error('No external calls expected in bundle revenue tests');});
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  if(!legacy)db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},
    async first(){return db.prepare(sql).get(...args)||null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:db.prepare(sql).run(...args)};}};return q;},
    async batch(statements){db.exec('BEGIN');try{const result=[];for(const q of statements)result.push(await q.run());db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}};
  const env={DB,ADMIN_KEY:'test-only-report-admin',PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-only-seller',PAYAPP_LINKKEY:'test-only-key',PAYAPP_LINKVAL:'test-only-value',PAYAPP_REQUESTKEY:'test-only-request'};
  const request=path=>new Request('https://example.test'+path,{headers:{authorization:'Bearer test-only-report-admin'}});
  const call=async(handler,path)=>{const response=await handler({env,request:request(path),waitUntil(){}});assert.equal(response.status,200);return response.json();};
  return {db,env,summary:query=>call(sales,'/api/admin/sales?year=2026&part=summary'+(query||'')),dash:()=>call(dashboard,'/api/admin/dashboard'),kpi:()=>call(kpi,'/api/admin/kpi?from=2026-12-01&to=2026-12-31&basis=paid')};
}
function reservation(f,code,date,amount,space='r3') {
  f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,phone,people,channel,amount,pay_method,pay_status,paid_at)
    VALUES(?,'confirmed',?,?,600,780,'보고서 테스트','010-1234-5678',4,'web',?,'card_online','paid',?)`).run(code,space,date,amount,paid.slice(0,10));
}
async function seed(f) {
  await ensurePayappSales(f.env);
  assert(f.db.prepare("SELECT name FROM sqlite_master WHERE name='booking_bundle_sessions'").get(),'booking schema initialization must also prepare the bundle session links');
  f.db.prepare('INSERT INTO booking_bundles(code,draft_hash,name,room,total,details,access_token) VALUES(?,?,?,?,?,?,?)')
    .run('G-REPORT','draft','일괄 예약자','r3',315000,JSON.stringify({room:'r3',start_min:600,end_min:780,people:4,sessions:dates.map(date=>({date,amount:35000}))}),'test-only-token');
  f.db.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at)
    VALUES('G-REPORT','room_bundle','3번룸 9회 대관',315000,'test-only-token','119990835','paid',?)`).run(paid);
  for(const [index,date] of dates.entries()) {
    const code='BG-REPORT-'+index;reservation(f,code,date,35000);
    f.db.prepare('INSERT INTO booking_bundle_sessions(bundle_code,date,reservation_code,amount) VALUES(?,?,?,?)').run('G-REPORT',date,code,35000);
  }
  reservation(f,'ROOM-REPORT','2026-12-03',130000,'r1');
  f.db.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at)
    VALUES('ROOM-REPORT','room','1번룸 대관',130000,'test-only-other-token','119990836','paid',?)`).run(paid);
  // The common PayApp feed must not add the bundle invoice a second time.
  f.db.prepare(`INSERT INTO payapp_sales(seller_id,mul_no,product_name,state,amount,refund_amount,paid_at,origin,review_state)
    VALUES('test-only-seller','119990835','동일한 일괄 결제','paid',315000,0,?,'webhook','include')`).run(paid);
}

test('nine priced bundle sessions remain on the calendar while revenue and recent payments count the original invoice once',async t=>{
  const f=fixture(t);await seed(f);
  const result=await f.summary(),dash=await f.dash(),metrics=await f.kpi();
  assert.equal(result.total,445000);assert.equal(result.n,2);assert.equal(result.byMethod.card_online,130000);assert.equal(result.byMethod.room_bundle,315000);
  assert.equal(result.bySpace.r3.amount,315000);assert.equal(result.bySpace.r1.amount,130000);
  assert.equal(result.byChannel.web.amount,445000);assert.equal(result.byChannel.web.n,2);
  assert.equal(dash.month.total,445000);assert.equal(dash.month.reservations,130000);assert.equal(dash.month.byMethod.room_bundle,315000);
  assert.equal(dash.month.booked,10);assert(dash.upcoming.some(row=>row.code==='BG-REPORT-0'));
  assert(dash.ordersRecent.some(row=>row.oid==='G-REPORT'&&row.kind==='booking'&&row.status==='paid'&&row.amount===315000));
  assert(dash.ordersRecent.some(row=>row.oid==='ROOM-REPORT'&&row.kind==='booking'));
  assert.equal(metrics.summary.rooms,445000);assert.equal(metrics.sales.byRoom.r3.amount,315000);assert.equal(metrics.people.bookings,10);
  assert.equal(metrics.occupancy.minutes,10*180);
  const filtered=await f.summary('&provider=payapp');assert.equal(filtered.total,445000);assert.equal(filtered.n,2);assert.equal(filtered.byMethod.room_bundle,315000);
  const withoutOnline=await f.summary('&orders=0');assert.equal(withoutOnline.total,130000);assert.equal(withoutOnline.n,1);
  assert.equal(f.db.prepare('SELECT SUM(amount) total FROM reservations WHERE code LIKE ?').get('BG-REPORT-%').total,315000);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM '+await reservationRevenueSource(f.env)).get().n,1);
});

test('partial and full bundle refunds affect every financial summary once, independently of session refund display',async t=>{
  const f=fixture(t);await seed(f);
  f.db.exec("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=35000 WHERE code='G-REPORT';UPDATE reservations SET pay_status='refunded',refund_amount=1000 WHERE code='BG-REPORT-0'");
  let result=await f.summary();assert.equal(result.total,410000);assert.equal(result.refunds,35000);
  assert.equal((await f.dash()).month.total,410000);assert.equal((await f.kpi()).summary.rooms,410000);
  assert.equal((await payappOnlySummary(f.env,'2026','2026-12-02')).total,410000);
  f.db.exec("UPDATE booking_payapp_requests SET status='refunded',refund_amount=315000 WHERE code='G-REPORT';UPDATE reservations SET status='cancelled',pay_status='refunded',refund_amount=35000 WHERE code LIKE 'BG-REPORT-%'");
  result=await f.summary();assert.equal(result.total,130000);assert.equal(result.refunds,315000);
  assert.equal((await f.dash()).month.total,130000);assert.equal((await f.kpi()).summary.rooms,130000);
  assert.equal((await f.summary('&provider=payapp')).total,130000);
});

test('recent payments merge booking invoices and legacy orders even before the ordinary booking table exists',async t=>{
  const f=fixture(t);await seed(f);
  f.db.exec("DROP TABLE booking_requests;UPDATE booking_payapp_requests SET paid_at='20261202113000' WHERE code='ROOM-REPORT';UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=35000 WHERE code='G-REPORT'");
  f.db.prepare(`INSERT INTO orders(oid,status,product_id,product_name,amount,buyer_name,buyer_phone,paid_at)
    VALUES('LEGACY-RECENT','paid','cowork-day','기존 이용권',6000,'기존 고객','01012345678','2026-12-02 12:00:00')`).run();
  const recent=(await f.dash()).ordersRecent;
  assert.deepEqual(recent.map(row=>row.oid),['LEGACY-RECENT','ROOM-REPORT','G-REPORT']);
  assert.equal(recent[2].buyer_name,'일괄 예약자');assert.equal(recent[2].status,'partial_refund');assert.equal(recent[2].kind,'booking');
});

test('reservation revenue source works before the bundle-session table exists and immediately respects new links without hiding calendar rows',async t=>{
  const f=fixture(t,{legacy:true});
  f.db.exec('CREATE TABLE reservations(code TEXT PRIMARY KEY,date TEXT,paid_at TEXT,amount INTEGER,refund_amount INTEGER,pay_method TEXT,pay_status TEXT,channel TEXT,space TEXT,start_min INTEGER,end_min INTEGER,status TEXT)');
  await ensureSpacecloudSales(f.env);
  f.db.exec("INSERT INTO reservations VALUES('BG-LEGACY','2026-12-04','2026-12-02',35000,0,'card_online','paid','web','r3',600,780,'confirmed')");
  assert.equal(f.db.prepare('SELECT SUM(amount) total FROM '+await reservationRevenueSource(f.env)).get().total,35000);
  f.db.exec("CREATE TABLE booking_bundle_sessions(bundle_code TEXT NOT NULL,date TEXT NOT NULL,reservation_code TEXT NOT NULL UNIQUE,amount INTEGER NOT NULL,PRIMARY KEY(bundle_code,date));INSERT INTO booking_bundle_sessions VALUES('G-LEGACY','2026-12-04','BG-LEGACY',35000)");
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM '+await reservationRevenueSource(f.env)).get().n,0);
  assert.equal(f.db.prepare("SELECT amount FROM reservations WHERE code='BG-LEGACY'").get().amount,35000);
});
