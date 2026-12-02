import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../functions/_lib/auth.js';
import { ensurePayappSales, payappOnlySummary } from '../functions/_lib/payapp-sales.js';
import { onRequestGet as readSales } from '../functions/api/admin/sales.js';
import { onRequestPost as admin } from '../functions/api/admin/booking-bundles.js';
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
    return new Response('state=1&mul_no=3150000&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-checkout');
  });
  const adminCall = async (body,authorized=true) => admin({ env,request:post(adminPath,body,authorized) });
  const issue = async () => {
    const response = await adminCall({ action:'issue', ...schedule, total:315000 });
    assert.equal(response.status,200);
    const {code,url}=await response.json();
    const link=new URL(url), token=link.searchParams.get('t');
    return {code, token, url};
  };
  const get = async account => read({env,request:new Request(origin+checkoutPath+'?code='+account.code+'&t='+account.token)});
  const pay = async (account, phone='01012345678', consent=true) => checkout({env,request:post(checkoutPath,{code:account.code,t:account.token,phone,consent})});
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
  assert.equal(status.amount,315000);
  assert.equal(status.bundle.people,4);
  assert.deepEqual(status.bundle.sessions.map(row=>row.date),dates);
  assert.equal((await f.pay(invoice,'',true)).status,400);
  assert.equal((await f.pay(invoice,'01012345678',false)).status,400);
  assert.equal(f.provider.length,0);
  assert.equal((await f.pay(invoice)).status,200);
  assert.equal((await f.pay(invoice,'')).status,200);
  assert.equal(f.provider.length,1);
  assert.equal(f.provider[0].price,'315000');
  assert.equal(f.provider[0].recvphone,'01012345678');
  assert.equal(f.provider[0].smsuse,'n');
  assert.equal((await (await f.get(invoice)).json()).needs_phone,false);
  const fields={userid:'test-seller',linkkey:'test-linkkey',linkval:'test-linkval',var1:invoice.code,var2:f.provider[0].var2,
    mul_no:'3150000',price:'315000',pay_state:'4',pay_date:'20261202110000',responsedate:'20261202110000'};
  fields.hash=await sha256Hex(fields.userid+fields.responsedate+f.env.PAYAPP_REQUESTKEY);
  const reply=await feedback({env:f.env,request:new Request(origin+'/api/booking/payapp-feedback',{
    method:'POST',body:new URLSearchParams(fields)
  })});
  assert.equal(await reply.text(),'SUCCESS');
  assert.equal((await (await f.get(invoice)).json()).status,'paid');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM reservations').get().n,0);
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
