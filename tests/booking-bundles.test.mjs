import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../functions/_lib/auth.js';
import { ensurePayappSales, payappOnlySummary } from '../functions/_lib/payapp-sales.js';
import { onRequestGet as readSales } from '../functions/api/admin/sales.js';
import { onRequestGet as readAdmin, onRequestPost as admin } from '../functions/api/admin/booking-bundles.js';
import { onRequestGet as readReservation, onRequestPatch as editReservation } from '../functions/api/admin/reservations.js';
import { onRequestGet as read, onRequestPost as checkout } from '../functions/api/booking/payment-status.js';
import { onRequestPost as feedback } from '../functions/api/booking/payapp-feedback.js';

const now = Date.parse('2026-12-02T11:00:00+09:00');
const dates = [4,7,9,11,14,16,18,21,23].map(day => '2026-12-' + String(day).padStart(2,'0'));
const schedule = { room:'r3', dates, start_min:600, end_min:780, people:4, laptop:false };
const origin = 'https://example.test';
const post = (path,body,authorized) => new Request(origin+path,{method:'POST',headers:{
  origin,'Content-Type':'application/json',...(authorized ? { authorization:'Bearer test-admin' } : {})
},body:JSON.stringify(body)});
const adminPath = '/api/admin/booking-bundles', checkoutPath = '/api/booking/payment-status';
const reservationsPath = '/api/admin/reservations';
function reservationEdit(env,body,{authorized=true,requestOrigin=origin}={}) {
  const headers={'Content-Type':'application/json',origin:requestOrigin};
  if(authorized)headers.authorization='Bearer test-admin';
  return editReservation({env,request:new Request(origin+reservationsPath,{method:'PATCH',headers,body:JSON.stringify(body)})});
}
function reservationDetail(env,code) {
  return readReservation({env,request:new Request(origin+reservationsPath+'?code='+encodeURIComponent(code),{
    headers:{authorization:'Bearer test-admin'}
  })});
}

function fixture(t) {
  t.mock.method(Date,'now',()=>now);
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>db.close());
  let tail = Promise.resolve();
  const DB = {
    prepare(sql) {
      let values = [];
      const statement = {
        bind(...args) { values=args; return statement; },
        async first() { return db.prepare(sql).get(...values) || null; },
        async all() { return { results:db.prepare(sql).all(...values) }; },
        async run() { return { meta:db.prepare(sql).run(...values) }; }
      };
      return statement;
    },
    batch(statements) {
      const task=tail.then(async()=>{
        db.exec('BEGIN');
        try {
          const results=[];
          for(const statement of statements) results.push(await statement.run());
          db.exec('COMMIT');
          return results;
        } catch(error) { db.exec('ROLLBACK'); throw error; }
      });
      tail=task.catch(()=>{});
      return task;
    }
  };
  const env = { DB, ADMIN_KEY:'test-admin', PAYAPP_SITE_URL:origin, PAYAPP_ENABLED:'1', PAYAPP_USERID:'test-seller',
    PAYAPP_LINKKEY:'test-linkkey', PAYAPP_LINKVAL:'test-linkval', PAYAPP_REQUESTKEY:'test-requestkey' };
  let unavailableDate = '', failedCalendar = false;
  const provider = [];
  let calendarRequests = 0;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const host = new URL(url).hostname;
    if (host === 'api.spacecloud.kr') {
      calendarRequests++;
      if(failedCalendar) return new Response('',{status:503});
      return Response.json({year:2026,month:12,days:dates.map(date=>({
        year:2026,month:12,day:Number(date.slice(-2)),available:true,
        times:Array.from({length:24},(_,hour)=>({hour,available:date!==unavailableDate || hour!==10}))
      }))});
    }
    assert.equal(host,'api.payapp.kr');
    provider.push(Object.fromEntries(options.body.entries()));
    return new Response('state=1&mul_no='+(3149999+provider.length)+'&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-checkout');
  });
  const adminCall = async (body,authorized=true) => admin({ env,request:post(adminPath,body,authorized) });
  const issue = async (extra={}) => {
    const response = await adminCall({ action:'issue', ...schedule, total:315000,...extra });
    assert.equal(response.status,200);
    const {code,url}=await response.json();
    const link=new URL(url), token=link.searchParams.get('t');
    return {code, token, url};
  };
  const get = async account => read({env,request:new Request(origin+checkoutPath+'?code='+account.code+'&t='+account.token)});
  const pay = async (account, phone='01012345678', consent=true, name='예약 담당자') => checkout({env,request:post(checkoutPath,{code:account.code,t:account.token,phone,consent,name})});
  return { db, env, adminCall, issue, get, pay, provider, setUnavailable:value=>{unavailableDate=value;},
    setCalendarFailure:value=>{failedCalendar=value;}, calendarRequests:()=>calendarRequests };
}

test('the nine-date invoice totals 315,000 won and provides one protected PayApp checkout without auto-sending SMS',async t=>{
  const f=fixture(t);
  assert.equal((await f.adminCall({ action:'preview', ...schedule },false)).status,401);
  const {preview} = await (await f.adminCall({ action:'preview', ...schedule })).json();
  assert.equal(f.calendarRequests(),1);
  assert.equal(preview.total,315000);
  assert.deepEqual(preview.sessions,dates.map(date=>({date,amount:35000,availability:'available'})));
  const invoice=await f.issue(), retry=await f.issue();
  assert.deepEqual(retry,invoice);
  assert.equal(f.provider.length,0);
  assert.equal((await f.get({...invoice,token:'incorrect'})).status,404);
  const status=await (await f.get(invoice)).json();
  assert.equal(status.needs_phone,true);
  assert.equal(status.needs_booker_name,true);
  assert.equal(status.amount,315000);
  assert.equal(status.bundle.people,4);
  assert.deepEqual(status.bundle.sessions.map(row=>row.date),dates);
  assert.equal((await f.pay(invoice,'',true)).status,400);
  assert.equal((await f.pay(invoice,'01012345678',true,'   ')).status,400);
  assert.equal((await f.pay(invoice,'01012345678',false)).status,400);
  assert.equal(f.provider.length,0);
  assert.equal((await f.pay(invoice)).status,200);
  assert.equal((await f.pay(invoice,'')).status,200);
  assert.equal(f.provider.length,1);
  assert.equal(f.provider[0].price,'315000');
  assert.equal(f.provider[0].recvphone,'01012345678');
  assert.equal(f.provider[0].smsuse,'n');
  const pending=await (await f.get(invoice)).json();
  assert.equal(pending.needs_phone,false);
  assert.equal(pending.needs_booker_name,false);
  assert(!JSON.stringify(pending).includes('예약 담당자'));
  assert(!JSON.stringify(pending).includes('01012345678'));
  const fields={userid:'test-seller',linkkey:'test-linkkey',linkval:'test-linkval',var1:invoice.code,var2:f.provider[0].var2,
    mul_no:'3150000',price:'315000',pay_state:'4',pay_date:'20261202110000',responsedate:'20261202110000'};
  fields.hash=await sha256Hex(fields.userid+fields.responsedate+f.env.PAYAPP_REQUESTKEY);
  const reply=await feedback({env:f.env,request:new Request(origin+'/api/booking/payapp-feedback',{
    method:'POST',body:new URLSearchParams(fields)
  })});
  assert.equal(await reply.text(),'SUCCESS');
  assert.equal((await (await f.get(invoice)).json()).status,'paid');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,9);
  assert.equal(f.db.prepare('SELECT SUM(amount) AS amount FROM reservations').get().amount,315000);
  assert.equal(f.db.prepare('SELECT payer_phone FROM booking_bundles WHERE code=?').get(invoice.code).payer_phone,'01012345678');
  await ensurePayappSales(f.env);
  f.db.prepare(`INSERT INTO payapp_sales(seller_id,mul_no,product_name,state,amount,refund_amount,paid_at,origin,review_state)
    VALUES('test-seller','3150000','같은 결제','paid',315000,0,'2026-12-02 11:00:00','webhook','include')`).run();
  const report=await readSales({env:f.env,request:new Request(origin+'/api/admin/sales?year=2026&part=summary',{
    headers:{authorization:'Bearer test-admin'}
  })}).then(r=>r.json());
  assert.equal(report.total,315000);
  assert.equal(report.bySpace.r3.amount,315000);
  assert.equal(report.n,1);
  const providerReport=await payappOnlySummary(f.env,'2026','2026-12-02');
  assert.equal(providerReport.total,315000);
  assert.equal(providerReport.n,1);
});

test('a linked rental inquiry reuses valid contact values without exposing them or creating a second PayApp request',async t=>{
  const f=fixture(t);
  // Exercise the automatic migration on a database created before inquiry links.
  f.db.exec('ALTER TABLE booking_bundles DROP COLUMN inquiry_id');
  const add=f.db.prepare(`INSERT INTO inquiries(receipt,submission_id,purpose,name,phone,message,consent)
    VALUES(?,?,?,?,?,'fixture',?) RETURNING id`);
  const {id}=add.get('SF-CONTACT-1','contact-1','regular','기존 대관 담당자','010-8765-4321',1);
  const unrelated=add.get('SF-CONTACT-2','contact-2','office','사무실 문의','010-8765-9999',1);
  const noConsent=add.get('SF-CONTACT-3','contact-3','rental','미동의 문의','010-8765-8888',0);
  const getAdmin=authorized=>readAdmin({env:f.env,request:new Request(origin+adminPath,{
    headers:authorized ? {authorization:'Bearer test-admin'} : {}
  })});
  assert.equal((await getAdmin(false)).status,401);
  const {inquiries}=await (await getAdmin(true)).json();
  assert.equal(inquiries.length,1);
  assert.equal(inquiries[0].id,id);
  assert.equal(inquiries[0].phone_last4,'4321');
  assert(!JSON.stringify(inquiries).includes('010-8765-4321'));
  for(const inquiry_id of [unrelated.id,noConsent.id]) {
    const response=await f.adminCall({action:'issue',...schedule,total:315000,inquiry_id});
    assert.equal(response.status,400);
  }

  const standalone=await f.issue(), linked=await f.issue({inquiry_id:id});
  assert.notEqual(standalone.code,linked.code);
  assert.deepEqual(await f.issue({inquiry_id:id}),linked);
  const status=await (await f.get(linked)).json();
  assert.equal(status.can_pay,true);
  assert.equal(status.needs_booker_name,false);
  assert.equal(status.needs_phone,false);
  assert(!JSON.stringify(status).includes('기존 대관 담당자'));
  assert(!JSON.stringify(status).includes('01087654321'));
  assert.equal((await f.pay(linked,'',false,'')).status,400);
  assert.equal((await f.pay(linked,'',true,'')).status,200);
  assert.equal((await f.pay(linked,'01011112222',true,'다른 이름')).status,200);
  assert.equal(f.provider.length,1);
  assert.equal(f.provider[0].recvphone,'01087654321');
  const saved=f.db.prepare('SELECT inquiry_id,booker_name,payer_phone,payer_source FROM booking_bundles WHERE code=?').get(linked.code);
  assert.equal(saved.inquiry_id,id);
  assert.equal(saved.booker_name,'기존 대관 담당자');
  assert.equal(saved.payer_phone,'01087654321');
  assert.equal(saved.payer_source,'inquiry');
});

test('a draft with only one valid contact value asks for the missing value only',async t=>{
  const f=fixture(t);
  const add=f.db.prepare(`INSERT INTO inquiries(receipt,submission_id,purpose,name,phone,message,consent)
    VALUES(?,?,'rental',?,?,'fixture',1) RETURNING id`);
  for(const {suffix,name,phone} of [
    {suffix:'name',name:'대관 담당자',phone:'02-123-4567'},
    {suffix:'phone',name:'',phone:'010-1234-5678'}
  ]) {
    const {id}=add.get('SF-'+suffix,suffix,name,phone);
    const invoice=await f.issue({inquiry_id:id});
    const hasName=Boolean(name);
    const status=await (await f.get(invoice)).json();
    assert.equal(status.needs_booker_name,!hasName);
    assert.equal(status.needs_phone,hasName);
    assert.equal((await f.pay(invoice,'',true,'')).status,400);
    assert.equal((await f.pay(invoice,hasName?'010-2345-6789':'',true,hasName?'':'예약 담당자')).status,200);
    const saved=f.db.prepare('SELECT booker_name,payer_phone FROM booking_bundles WHERE code=?').get(invoice.code);
    assert.equal(saved.booker_name,name || '예약 담당자');
    assert.equal(saved.payer_phone,hasName?'01023456789':'01012345678');
  }
});

test('contact saved before provider creation is reused when the customer returns',async t=>{
  const f=fixture(t), invoice=await f.issue();
  f.db.prepare("UPDATE booking_bundles SET booker_name='기존 예약자',payer_phone='01087654321' WHERE code=?").run(invoice.code);
  const status=await (await f.get(invoice)).json();
  assert.equal(status.needs_booker_name,false);
  assert.equal(status.needs_phone,false);
  assert.equal((await f.pay(invoice,'',true,'')).status,200);
  assert.equal(f.provider[0].recvphone,'01087654321');
});

test('previously opened unpaid invoices collect the missing name without changing the PayApp request or pinned phone',async t=>{
  const f=fixture(t),invoice=await f.issue();
  assert.equal((await f.pay(invoice)).status,200);
  f.db.prepare('UPDATE booking_bundles SET booker_name=NULL WHERE code=?').run(invoice.code);
  const before=await (await f.get(invoice)).json();
  assert.equal(before.needs_phone,false);
  assert.equal(before.needs_booker_name,true);
  assert.equal((await f.pay(invoice,'',true,'')).status,400);
  assert.equal((await f.pay(invoice,'',true,'예약 대표')).status,200);
  const saved=f.db.prepare('SELECT booker_name,payer_phone FROM booking_bundles WHERE code=?').get(invoice.code);
  assert.equal(saved.booker_name,'예약 대표');
  assert.equal(saved.payer_phone,'01012345678');
  assert.equal(f.provider.length,1);
});

test('calendar conflicts are displayed per date and new conflicts or unavailable data block checkout before any PayApp call',async t=>{
  const f=fixture(t);
  const invoice=await f.issue();
  f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status)
    VALUES('R-EXISTING','confirmed','r3',?,690,810,'기존 예약',10000,'card_offline','paid')`).run(dates[1]);
  f.setUnavailable(dates[3]);
  const {preview}=await (await f.adminCall({action:'preview',...schedule,laptop:true})).json();
  assert.equal(preview.total,405000);
  assert.equal(preview.sessions[1].availability,'admin_conflict');
  assert.equal(preview.sessions[3].availability,'spacecloud_conflict');
  assert.equal(preview.can_issue,false);
  assert.equal((await f.adminCall({action:'issue',...schedule,total:315000})).status,409);
  assert.equal((await f.pay(invoice)).status,409);
  f.setCalendarFailure(true);
  assert.equal((await f.pay(invoice)).status,503);
  assert.equal(f.provider.length,0);
});

test('expired links and cancelled drafts do not open PayApp and a cancelled draft can be reissued',async t=>{
  const f=fixture(t);
  const invoice=await f.issue();
  assert.equal((await f.adminCall({action:'cancel',code:invoice.code})).status,200);
  assert.equal(await (await f.get(invoice)).json().then(j=>j.status),'cancelled');
  assert.equal((await f.pay(invoice)).status,409);
  const replacement=await f.issue();
  assert.notEqual(replacement.code,invoice.code);
  Date.now=()=>Date.parse('2026-12-04T10:01:00+09:00');
  assert.equal(await (await f.get(replacement)).json().then(j=>j.status),'expired');
  assert.equal((await f.pay(replacement)).status,409);
  assert.equal(f.provider.length,0);
});

// These tests use only fake provider responses and in-memory reservations.
import { reconcileBookingBundle,runBookingBundleConfirmations } from '../functions/_lib/booking-bundle-notify.js';
import { BOOKING_TEMPLATES } from '../functions/_lib/booking-templates.js';
function confirmationMode(t,f,{failure=false}={}) {
  Object.assign(f.env,{SPACECLOUD_SYNC_ENABLED:'true',BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',BOOKING_NOTIFY_START:'2026-11-01 00:00:00',
    ALIGO_API_KEY:'mock-key',ALIGO_USER_ID:'mock-user',ALIGO_SENDER:'0212345678',ALIGO_SENDER_KEY:crypto.randomUUID()});
  const previous=globalThis.fetch,sends=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url).includes('/template/list/'))return Response.json({code:0,list:[{templtCode:BOOKING_TEMPLATES.confirmed.code,inspStatus:'APR',status:'A',
      templtContent:BOOKING_TEMPLATES.confirmed.text,buttons:BOOKING_TEMPLATES.confirmed.buttons.button}]});
    if(String(url).includes('/alimtalk/send/')) {
      sends.push(new URLSearchParams(options.body));
      if(failure)throw Error('mock uncertain provider submission');
      return Response.json({code:0,info:{mid:7000+sends.length,scnt:1,fcnt:0}});
    }
    if(String(url).includes('api.payapp.kr') && new URLSearchParams(options.body).get('cmd')==='payrequest') {
      const code=new URLSearchParams(options.body).get('var1');
      assert.equal(f.db.prepare('SELECT payer_phone FROM booking_bundles WHERE code=?').get(code).payer_phone,'01012345678');
    }
    return previous(url,options);
  });
  return sends;
}
async function notifyBundle(f,invoice,state='4',extra={}) {
  const row=f.db.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(invoice.code);
  const fields={userid:'test-seller',linkkey:'test-linkkey',linkval:'test-linkval',var1:invoice.code,var2:row.token,mul_no:row.mul_no,
    price:String(row.amount),pay_state:state,pay_date:'20261202110000',responsedate:'20261202110000',...extra};
  fields.hash=await sha256Hex(fields.userid+fields.responsedate+f.env.PAYAPP_REQUESTKEY);
  return feedback({env:f.env,request:new Request(origin+'/api/booking/payapp-feedback',{method:'POST',body:new URLSearchParams(fields)})});
}
function verifyHolds(f,count=9) {
  const links=f.db.prepare('SELECT l.sync_code FROM booking_bundle_sessions s JOIN spacecloud_admin_links l ON l.reservation_code=s.reservation_code AND l.desired=1 ORDER BY s.date').all();
  for(const {sync_code} of links.slice(0,count)) {
    f.db.prepare("UPDATE spacecloud_blocks SET state='blocked',verified_at=?,receipt_json='{}' WHERE code=?").run(now,sync_code);
    f.db.prepare("UPDATE spacecloud_sync_jobs SET state='succeeded' WHERE booking_code=?").run(sync_code);
  }
}

test('paid multi-date invoices register all sessions but confirm the customer only after all nine owned holds are verified',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();
  await f.pay(invoice);assert.equal(await(await notifyBundle(f,invoice)).text(),'SUCCESS');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_sessions WHERE bundle_code=?').get(invoice.code).n,9);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=?').get(invoice.code).n,9);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=? AND customer_name='예약 담당자' AND phone='01012345678'").get(invoice.code).n,9);
  assert.equal(f.db.prepare('SELECT SUM(amount) AS amount FROM reservations WHERE inquiry_ref=?').get(invoice.code).amount,315000);
  const codes=f.db.prepare('SELECT reservation_code FROM booking_bundle_sessions WHERE bundle_code=? ORDER BY date').all();
  assert(codes.every(row=>row.reservation_code.length===20));assert.equal(sends.length,0);
  verifyHolds(f,8);const partial=await reconcileBookingBundle(f.env,invoice.code);assert.equal(partial.state,'sync_pending');assert.equal(partial.verified,8);assert.equal(sends.length,0);
  verifyHolds(f);await Promise.all([reconcileBookingBundle(f.env,invoice.code),reconcileBookingBundle(f.env,invoice.code)]);
  assert.equal(sends.length,1);assert.equal(sends[0].get('receiver_1'),'01012345678');assert.equal(sends[0].get('tpl_code'),'UN_4601');assert.equal(sends[0].get('failover'),'Y');
  for(const date of dates)assert(sends[0].get('message_1').includes(date));assert.match(sends[0].get('message_1'),/매회 10:00~13:00/);
  assert.equal(f.db.prepare('SELECT state FROM booking_bundle_notifications WHERE code=?').get(invoice.code).state,'accepted');
  assert.equal((await (await f.get(invoice)).json()).confirmation_state,'confirmed');
  await notifyBundle(f,invoice);await runBookingBundleConfirmations(f.env);assert.equal(sends.length,1);
  assert.deepEqual(f.db.prepare('SELECT reservation_code FROM booking_bundle_sessions WHERE bundle_code=? ORDER BY date').all(),codes);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_payapp_requests WHERE code=?').get(invoice.code).n,1);
});

test('an administrator can correct the name on every reservation linked to one confirmed invoice',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();
  await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  await reconcileBookingBundle(f.env,invoice.code);

  f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status,inquiry_ref)
    VALUES('R-OTHER','confirmed','r5',?,960,1080,'다른 예약자',10000,'card_offline','paid',?)`).run(dates[0],invoice.code);
  const sessions=()=>f.db.prepare(`SELECT r.* FROM reservations r JOIN booking_bundle_sessions s ON s.reservation_code=r.code
    WHERE s.bundle_code=? ORDER BY s.date`).all(invoice.code);
  const unchanged=rows=>rows.map(({customer_name,updated_at,...row})=>row);
  const before=unchanged(sessions());
  const payment=()=>f.db.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(invoice.code);
  const paidBefore=payment();
  const body={action:'rename',code:invoice.code,name:'새 예약자'};
  assert.equal((await f.adminCall(body,false)).status,401);
  const response=await f.adminCall(body);
  assert.equal(response.status,200);
  assert.equal((await response.json()).count,9);
  assert(sessions().every(row=>row.customer_name==='새 예약자'));
  assert.equal(f.db.prepare('SELECT booker_name FROM booking_bundles WHERE code=?').get(invoice.code).booker_name,'새 예약자');
  assert.equal(f.db.prepare("SELECT customer_name FROM reservations WHERE code='R-OTHER'").get().customer_name,'다른 예약자');
  assert.deepEqual(unchanged(sessions()),before);
  assert.deepEqual(payment(),paidBefore);
  assert.equal(sends.length,1);

  const detail=await reservationDetail(f.env,before[0].code);
  assert.equal(detail.status,200);
  assert.equal((await detail.json()).results[0].booking_link.count,9);
  const rename={action:'rename',code:before[0].code,customer_name:'일자별 예약에서 변경',expected_count:9};
  assert.equal((await reservationEdit(f.env,{...rename,expected_count:1})).status,409);
  assert(sessions().every(row=>row.customer_name==='새 예약자'));
  assert.equal((await reservationEdit(f.env,rename)).status,200);
  assert(sessions().every(row=>row.customer_name===rename.customer_name));
  assert.equal(f.db.prepare('SELECT booker_name FROM booking_bundles WHERE code=?').get(invoice.code).booker_name,rename.customer_name);
  assert.deepEqual(unchanged(sessions()),before);
  assert.deepEqual(payment(),paidBefore);
  assert.equal(sends.length,1);

  f.db.prepare("UPDATE reservations SET status='cancelled' WHERE code=?").run(before[0].code);
  assert.equal((await f.adminCall({...body,name:'변경 금지'})).status,409);
  assert.equal((await reservationEdit(f.env,{...rename,customer_name:'변경 금지'})).status,409);
  assert(sessions().every(row=>row.customer_name===rename.customer_name));
  assert.equal(f.db.prepare('SELECT booker_name FROM booking_bundles WHERE code=?').get(invoice.code).booker_name,rename.customer_name);
});

test('the reservation detail can rename a single paid website booking without changing payment or schedule',async t=>{
  const f=fixture(t),code='B-NAME-TEST';
  f.db.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
    customer_name,phone,purpose,purpose_detail,amount,consent,notice_version,payment_status,payment_id,paid_at)
    VALUES(?,?,?,'confirmed','r3',?,600,780,4,'기존 이름','01012345678','study','독서모임 정기 토론',60000,1,'test','paid','1234','2026-12-02 11:00:00')`)
    .run(code,code,code,dates[0]);
  f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,inquiry_ref,channel,amount,pay_method,pay_status)
    VALUES(?,'confirmed','r3',?,600,780,'기존 이름',?,'web',60000,'card_online','paid')`).run(code,dates[0],code);
  const detail=await reservationDetail(f.env,code);
  assert.equal(detail.status,200);
  assert.deepEqual((await detail.json()).results[0].booking_link,{kind:'single',count:1,purpose_detail:'독서모임 정기 토론'});
  const booking=()=>f.db.prepare('SELECT * FROM booking_requests WHERE code=?').get(code);
  const reservation=()=>f.db.prepare('SELECT * FROM reservations WHERE code=?').get(code);
  const otherFields=({customer_name,updated_at,...row})=>row;
  const before=[otherFields(booking()),otherFields(reservation())];
  const body={action:'rename',code,customer_name:'새 예약자',expected_count:1,amount:1,date:dates[1]};
  assert.equal((await reservationEdit(f.env,body,{authorized:false})).status,401);
  assert.equal((await reservationEdit(f.env,body,{requestOrigin:'https://other.test'})).status,403);
  assert.equal((await reservationEdit(f.env,{...body,customer_name:'   '})).status,400);
  assert.equal((await reservationEdit(f.env,{...body,action:'update'})).status,409);
  assert.equal((await reservationEdit(f.env,body)).status,200);
  assert.equal(booking().customer_name,body.customer_name);
  assert.equal(reservation().customer_name,body.customer_name);
  assert.deepEqual([otherFields(booking()),otherFields(reservation())],before);
  assert.equal(f.provider.length,0);
});

test('a legacy paid invoice accepts only its PG-verified missing phone and never replaces a pinned payer',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();
  f.db.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at,merchant_account,merchant_userid)
    VALUES(?,'room_bundle','legacy',315000,'legacy-provider-token','119990835','paid','2026-12-02 10:46:49','blank','test-seller')`).run(invoice.code);
  await reconcileBookingBundle(f.env,invoice.code);assert.equal(sends.length,0);
  assert.equal((await f.adminCall({action:'verify-payer',code:invoice.code,mul_no:'wrong',phone:'01012345678',payer_verified:true})).status,409);
  assert.equal((await f.adminCall({action:'verify-payer',code:invoice.code,mul_no:'119990835',phone:'01012345678'})).status,400);
  assert.equal((await f.adminCall({action:'verify-payer',code:invoice.code,mul_no:'119990835',phone:'01012345678',payer_verified:true})).status,200);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=? AND phone=?').get(invoice.code,'01012345678').n,9);
  assert.equal((await f.adminCall({action:'verify-payer',code:invoice.code,mul_no:'119990835',phone:'01087654321',payer_verified:true})).status,409);
  assert.equal(f.db.prepare('SELECT mul_no,merchant_account FROM booking_payapp_requests WHERE code=?').get(invoice.code).mul_no,'119990835');
  verifyHolds(f);assert.equal((await reconcileBookingBundle(f.env,invoice.code)).accepted,1);assert.equal(sends.length,1);
});

test('an admin reservation race aborts the entire bundle registration without adopting another customer slot',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);
  const prepare=f.env.DB.prepare.bind(f.env.DB);let injected=false;
  f.env.DB.prepare=function(sql) {
    if(!injected && sql.startsWith('INSERT INTO booking_bundle_sessions')) {
      injected=true;f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status)
        VALUES('R-RACE','confirmed','r3',?,600,780,'other customer',35000,'card_offline','paid')`).run(dates[4]);
    }
    return prepare(sql);
  };
  assert.equal(await(await notifyBundle(f,invoice)).text(),'SUCCESS');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_sessions WHERE bundle_code=?').get(invoice.code).n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=?').get(invoice.code).n,0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE code='R-RACE'").get().n,1);assert.equal(sends.length,0);
  assert.equal(f.db.prepare('SELECT confirmation_state FROM booking_bundles WHERE code=?').get(invoice.code).confirmation_state,'review');
});

test('uncertain confirmation submissions stay unknown and are never automatically resent',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f,{failure:true}),invoice=await f.issue();await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  assert.equal((await reconcileBookingBundle(f.env,invoice.code)).unknown,1);assert.equal(sends.length,1);
  await reconcileBookingBundle(f.env,invoice.code);await runBookingBundleConfirmations(f.env);
  assert.equal(sends.length,1);assert.equal(f.db.prepare('SELECT state FROM booking_bundle_notifications WHERE code=?').get(invoice.code).state,'unknown');
});

test('partial refunds preserve linked reservations and full refunds cancel only their own sessions and release owned holds',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  await reconcileBookingBundle(f.env,invoice.code);assert.equal(sends.length,1);
  f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status)
    VALUES('R-UNRELATED','confirmed','r5',?,960,1080,'other',10000,'card_offline','paid')`).run(dates[0]);
  assert.equal(await(await notifyBundle(f,invoice,'71',{orig_mul_no:'3150000',orig_price:'315000',mul_no:'3150001',price:'5000'})).text(),'SUCCESS');
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=? AND status='confirmed'").get(invoice.code).n,9);assert.equal(sends.length,1);
  assert.equal(await(await notifyBundle(f,invoice,'9')).text(),'SUCCESS');
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=? AND status='cancelled' AND pay_status='refunded' AND refund_amount=amount").get(invoice.code).n,9);
  assert.equal(f.db.prepare('SELECT SUM(refund_amount) AS total FROM reservations WHERE inquiry_ref=?').get(invoice.code).total,315000);
  assert.equal(f.db.prepare("SELECT status FROM reservations WHERE code='R-UNRELATED'").get().status,'confirmed');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_sessions s JOIN spacecloud_admin_links l ON l.reservation_code=s.reservation_code WHERE s.bundle_code=? AND l.desired=1').get(invoice.code).n,0);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM booking_bundle_sessions s JOIN spacecloud_admin_links l ON l.reservation_code=s.reservation_code JOIN spacecloud_sync_jobs j ON j.booking_code=l.sync_code WHERE s.bundle_code=? AND j.action='release' AND j.state='queued'").get(invoice.code).n,9);
  await notifyBundle(f,invoice,'9');assert.equal(sends.length,1);assert.equal(f.db.prepare('SELECT state FROM booking_bundle_notifications WHERE code=?').get(invoice.code).state,'accepted');
});

test('a refund arriving immediately after the outbox claim prevents an unsubmitted confirmation',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  const prepare=f.env.DB.prepare.bind(f.env.DB);let refunded=false;
  f.env.DB.prepare=function(sql) {
    const statement=prepare(sql),run=statement.run;
    if(sql.includes("UPDATE booking_bundle_notifications SET state='sending'"))statement.run=async function(){const result=await run();
      if(!refunded){refunded=true;f.db.prepare("UPDATE booking_payapp_requests SET status='refunded',refund_amount=amount WHERE code=?").run(invoice.code);}return result;};
    return statement;
  };
  const result=await reconcileBookingBundle(f.env,invoice.code);assert.equal(result.accepted,0);assert.equal(sends.length,0);
  assert.equal(f.db.prepare('SELECT state FROM booking_bundle_notifications WHERE code=?').get(invoice.code).state,'skipped');
  await runBookingBundleConfirmations(f.env);assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=? AND status='cancelled'").get(invoice.code).n,9);
});

test('terminal recent invoices do not starve an older confirmation waiting for its final hold',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  f.db.prepare("UPDATE booking_bundles SET created_at='2026-01-01 00:00:00' WHERE code=?").run(invoice.code);
  for(let index=0;index<5;index++) {
    const code='G-terminal-'+index;
    f.db.prepare(`INSERT INTO booking_bundles(code,name,room,total,details,access_token,payer_phone,confirmation_state,confirmed_at,created_at)
      SELECT ?,name,room,total,details,'unused','01012345678','confirmed','2026-12-02 11:00:00','2026-12-02 11:00:00' FROM booking_bundles WHERE code=?`).run(code,invoice.code);
    f.db.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at,merchant_account,merchant_userid)
      VALUES(?,'room_bundle','terminal',315000,'unused',?,'paid','2026-12-02 11:00:00','blank','test-seller')`).run(code,'700000'+index);
    f.db.prepare("INSERT INTO booking_bundle_notifications(code,recipient_hash,last4,confirmation_hash,state,message_id) VALUES(?,'unused','5678','unused','accepted',?)").run(code,'old-'+index);
  }
  const result=await runBookingBundleConfirmations(f.env);
  assert.deepEqual(result.results.map(item=>item.code),[invoice.code]);assert.equal(result.accepted,1);assert.equal(sends.length,1);
});

test('a refund ledger write failure defers callback processing and its committed receipt also blocks cron confirmation',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  const prepare=f.env.DB.prepare.bind(f.env.DB);
  f.env.DB.prepare=function(sql) {
    const statement=prepare(sql);
    if(sql.startsWith('UPDATE booking_payapp_requests SET mul_no=COALESCE'))statement.run=async()=>{throw Error('mock ledger write unavailable');};
    return statement;
  };
  const response=await notifyBundle(f,invoice,'71',{orig_mul_no:'3150000',orig_price:'315000',mul_no:'3150099',price:'5000'});
  assert.equal(response.status,503);assert.equal(await response.text(),'RETRY');assert.equal(sends.length,0);
  assert.equal(f.db.prepare('SELECT status FROM booking_payapp_requests WHERE code=?').get(invoice.code).status,'paid');
  assert.equal(f.db.prepare('SELECT amount FROM booking_payapp_refunds WHERE code=?').get(invoice.code).amount,5000);
  assert.equal(f.db.prepare('SELECT confirmation_state FROM booking_bundles WHERE code=?').get(invoice.code).confirmation_state,'sync_pending');
  await runBookingBundleConfirmations(f.env);assert.equal(sends.length,0);
  assert.equal(f.db.prepare('SELECT confirmation_state FROM booking_bundles WHERE code=?').get(invoice.code).confirmation_state,'review');
  f.env.DB.prepare=prepare;
  assert.equal(await(await notifyBundle(f,invoice,'71',{orig_mul_no:'3150000',orig_price:'315000',mul_no:'3150099',price:'5000'})).text(),'SUCCESS');
  assert.equal(f.db.prepare('SELECT status,refund_amount FROM booking_payapp_requests WHERE code=?').get(invoice.code).refund_amount,5000);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM reservations WHERE inquiry_ref=? AND status='confirmed'").get(invoice.code).n,9);assert.equal(sends.length,0);
});

async function skippedConfirmation(t) {
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);await notifyBundle(f,invoice);verifyHolds(f);
  await reconcileBookingBundle(f.env,invoice.code,{send:false});
  f.db.prepare("UPDATE booking_bundle_notifications SET state='skipped' WHERE code=? AND message_id IS NULL").run(invoice.code);
  return {f,sends,invoice};
}

test('only an explicit notify-customer action resumes an unchanged, unsubmitted skipped bundle confirmation once',async t=>{
  const {f,sends,invoice}=await skippedConfirmation(t);
  await notifyBundle(f,invoice);await runBookingBundleConfirmations(f.env);await runBookingBundleConfirmations(f.env,{code:invoice.code});
  await f.adminCall({action:'reconcile',code:invoice.code,recoverSkipped:true});
  assert.equal(sends.length,0);assert.equal(f.db.prepare('SELECT state FROM booking_bundle_notifications WHERE code=?').get(invoice.code).state,'skipped');
  const replies=await Promise.all([f.adminCall({action:'notify-customer',code:invoice.code}),f.adminCall({action:'notify-customer',code:invoice.code})]);
  assert(replies.every(response=>response.status===200));assert.equal(sends.length,1);
  assert.equal(f.db.prepare('SELECT state,message_id FROM booking_bundle_notifications WHERE code=?').get(invoice.code).state,'accepted');
  await f.adminCall({action:'notify-customer',code:invoice.code});await runBookingBundleConfirmations(f.env);assert.equal(sends.length,1);
});

test('manual skipped recovery requires the original recipient, transaction, unsent state and every owned paid hold',async t=>{
  const cases=[
    ['changed recipient',f=>f.db.exec("UPDATE booking_bundle_notifications SET recipient_hash='different'")],
    ['changed transaction',f=>f.db.exec("UPDATE booking_payapp_requests SET mul_no='different'")],
    ['changed confirmation details',f=>f.db.exec("UPDATE booking_bundles SET details=json_set(details,'$.people',5)")],
    ['existing provider message id',f=>f.db.exec("UPDATE booking_bundle_notifications SET message_id='already-submitted'")],
    ['partial refund',f=>f.db.exec("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=5000")],
    ['committed refund receipt',f=>f.db.exec("INSERT INTO booking_payapp_refunds(mul_no,code,amount) SELECT 'partial',code,5000 FROM booking_bundles")],
    ['one unverified hold',f=>f.db.exec("UPDATE spacecloud_blocks SET verified_at=NULL WHERE code=(SELECT sync_code FROM spacecloud_admin_links LIMIT 1)")],
    ['one foreign hold marker',f=>f.db.exec("UPDATE spacecloud_blocks SET marker='FOREIGN' WHERE code=(SELECT sync_code FROM spacecloud_admin_links LIMIT 1)")],
    ...['failed','unknown','test','accepted'].map(state=>[state,f=>f.db.prepare('UPDATE booking_bundle_notifications SET state=?').run(state)])
  ];
  for(const [name,change] of cases)await t.test(name,async sub=>{
    const {f,sends,invoice}=await skippedConfirmation(sub);change(f);
    const response=await f.adminCall({action:'notify-customer',code:invoice.code});assert.equal(response.status,200);assert.equal(sends.length,0);
    const job=f.db.prepare('SELECT state FROM booking_bundle_notifications WHERE code=?').get(invoice.code);
    assert.equal(job.state,['failed','unknown','test','accepted'].includes(name)?name:'skipped');
  });
});

test('a temporarily unverified calendar leaves paid registration pending and cron registers it exactly once after recovery',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);f.setCalendarFailure(true);
  assert.equal(await(await notifyBundle(f,invoice)).text(),'SUCCESS');
  const pending=f.db.prepare('SELECT confirmation_state,confirmation_error FROM booking_bundles WHERE code=?').get(invoice.code);
  assert.equal(pending.confirmation_state,'paid');assert.equal(pending.confirmation_error,'BUNDLE_CALENDAR_UNAVAILABLE');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_sessions').get().n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_notifications').get().n,0);assert.equal(sends.length,0);
  const retry=await runBookingBundleConfirmations(f.env);assert.equal(retry.results[0].state,'paid');assert.equal(retry.results[0].pending,true);
  f.setCalendarFailure(false);const recovered=await runBookingBundleConfirmations(f.env);
  assert.equal(recovered.results[0].state,'sync_pending');assert.equal(recovered.results[0].registered,9);assert.equal(sends.length,0);
  assert.equal(f.db.prepare('SELECT confirmation_error FROM booking_bundles WHERE code=?').get(invoice.code).confirmation_error,null);
  await runBookingBundleConfirmations(f.env);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_sessions').get().n,9);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,9);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_payapp_requests').get().n,1);assert.equal(f.provider.length,1);
  verifyHolds(f);assert.equal((await runBookingBundleConfirmations(f.env)).accepted,1);
  await runBookingBundleConfirmations(f.env);assert.equal(sends.length,1);
});

test('a real reservation conflict still requires manual review when other dates have unverified calendars',async t=>{
  const f=fixture(t),sends=confirmationMode(t,f),invoice=await f.issue();await f.pay(invoice);
  f.db.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,amount,pay_method,pay_status)
    VALUES('R-CONFLICT','confirmed','r3',?,600,780,'other customer',35000,'card_offline','paid')`).run(dates[0]);f.setCalendarFailure(true);
  assert.equal(await(await notifyBundle(f,invoice)).text(),'SUCCESS');
  const row=f.db.prepare('SELECT confirmation_state,confirmation_error FROM booking_bundles WHERE code=?').get(invoice.code);
  assert.equal(row.confirmation_state,'review');assert.equal(row.confirmation_error,'BUNDLE_CONFLICT');
  f.setCalendarFailure(false);assert.deepEqual((await runBookingBundleConfirmations(f.env)).results,[]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM booking_bundle_sessions').get().n,0);assert.equal(sends.length,0);
});

test('new bundle previews and invoices reject retired rental options',async t=>{
  const f=fixture(t);
  for(const option of ['speaker','microphone','mirror']){
    for(const action of ['preview','issue']){
      const response=await f.adminCall({action,...schedule,[option]:true});
      assert.equal(response.status,400);
      assert.match((await response.json()).message,/판매를 종료했습니다/);
    }
  }
  const current=await(await f.adminCall({action:'preview',...schedule})).json();
  assert.deepEqual(current.preview.options,[]);
  assert.equal(current.preview.total,315000);
});

test('an already issued bundle keeps its original option snapshot and label during registration',async t=>{
  const f=fixture(t);confirmationMode(t,f);const invoice=await f.issue();
  const original=JSON.parse(f.db.prepare('SELECT details FROM booking_bundles WHERE code=?').get(invoice.code).details);
  original.options=[{label:'스피커 대여',fee:0},{label:'전신거울 대여',fee:0}];const stored=JSON.stringify(original);
  f.db.prepare('UPDATE booking_bundles SET details=? WHERE code=?').run(stored,invoice.code);
  await f.pay(invoice);await notifyBundle(f,invoice);
  assert.equal(f.db.prepare('SELECT details FROM booking_bundles WHERE code=?').get(invoice.code).details,stored);
  assert(f.db.prepare('SELECT memo FROM reservations WHERE inquiry_ref=?').all(invoice.code).every(row=>row.memo.startsWith('[선택 옵션] 스피커 대여 · 전신거울 대여\n')));
});
