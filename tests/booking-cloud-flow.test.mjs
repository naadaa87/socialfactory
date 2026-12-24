import {LAPTOP_FEE} from '../functions/_lib/booking-options.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { sha256Hex } from '../functions/_lib/auth.js';
import { kstToday,addDaysIso } from '../functions/_lib/admin.js';
import { getBooking,prepareBookings,applyBookingPayment,calculateBookingAmount } from '../functions/_lib/booking.js';
import { getSync,finishSyncJob } from '../functions/_lib/booking-spacecloud-sync.js';
import { cancelBookingRequest,onSyncCompleted,sweepUnpaidBookings } from '../functions/_lib/booking-checkout.js';
import { onRequestPost as submit } from '../functions/api/booking/requests.js';
import { onRequestGet as pollWorker,onRequestPost as completeWorker } from '../functions/api/internal/spacecloud-sync.js';
import { onRequestGet as paymentStatus,onRequestPost as checkout } from '../functions/api/booking/payment-status.js';
import { onRequestPost as cancel } from '../functions/api/booking/cancel.js';
import { onRequestPost as feedback } from '../functions/api/booking/payapp-feedback.js';

import { onRequestPatch as updateBooking,onRequestGet as listBookings } from '../functions/api/admin/booking-requests.js';
import { runBookingNotifications,recoverBookingOperatorNotices,ensureBookingNotifications } from '../functions/_lib/booking-notify.js';
import { kstTimestamp } from '../functions/_lib/booking.js';
import { BOOKING_TEMPLATES } from '../functions/_lib/booking-templates.js';

const ORIGIN='https://example.test';
function fixture() {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  let batchTail=Promise.resolve();
  const DB={prepare(sql){let args=[];const statement={bind(...values){args=values;return statement;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return statement;},async batch(statements){
      const task=batchTail.then(async()=>{sqlite.exec('BEGIN');try{const result=[];for(const s of statements)result.push(await s.run());sqlite.exec('COMMIT');return result;}
      catch(error){sqlite.exec('ROLLBACK');throw error;}});batchTail=task.catch(()=>{});return task;}};
  return {DB,sqlite,ADMIN_KEY:'test-sync-flow-admin',BOOKING_PAYMENT_HOLD_MINUTES:'15',SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'test-only-worker-token-more-than-thirty-two-characters',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'test-only-cloud-admission-admin-token-more-than-thirty-two',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-sync-merchant',PAYAPP_LINK_KEY:'test-sync-key',PAYAPP_LINK_VALUE:'test-sync-value',PAYAPP_REQUEST_KEY:'test-sync-request-key',PAYAPP_SITE_URL:ORIGIN};
}
const post=(path,body,token)=>new Request(ORIGIN+path,{method:'POST',headers:{'content-type':'application/json',origin:ORIGIN,...(token?{authorization:'Bearer '+token}:{})},body:JSON.stringify(body)});
const body=(extra={})=>({submissionId:crypto.randomUUID(),room:'r5',date:addDaysIso(kstToday(),12),start_min:600,end_min:720,people:6,name:'테스트 예약자',phone:'01012345678',purpose:'meeting',consent:true,...extra});
async function create(env,input=body()) {
  const response=await submit({request:post('/api/booking/requests',input),env});return {response,data:await response.json(),input};
}
async function nextJob(env) {
  const response=await pollWorker({request:new Request(ORIGIN+'/api/internal/spacecloud-sync',{headers:{authorization:'Bearer '+env.SPACECLOUD_WORKER_TOKEN}}),env});
  assert.equal(response.status,200);return (await response.json()).job;
}
const receipt=(job,extra={})=>({marker:job.marker,room:job.room,date:job.date,start_min:job.start_min,end_min:job.end_min,segments:job.segments,no_conflicts:true,verified_blocked:true,observed_at:Date.now(),...extra});
async function done(env,job,{status='succeeded',proof=receipt(job),retryableRead}={}) {
  return completeWorker({request:post('/api/internal/spacecloud-sync',{action:'complete',job_id:job.id,lease_token:job.lease_token,status,receipt:proof,retryable_read:retryableRead},env.SPACECLOUD_WORKER_TOKEN),env});
}
const paymentRow=(env,code)=>env.sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(code);
const tokenFrom=data=>new URL(data.status_url,ORIGIN).searchParams.get('t');
test('receipt recovery is read-only, private, and available while new requests are paused',async()=>withProvider(async calls=>{
  const env=fixture(),receiptId='receipt-'+crypto.randomUUID();
  const original=await create(env,body({submissionId:receiptId}));
  assert.equal(original.response.status,200);
  env.sqlite.prepare('UPDATE booking_requests SET options_json=? WHERE code=?').run('["microphone"]',original.data.code);
  env.SPACECLOUD_BOOKING_OPEN='false';
  env.PAYAPP_ENABLED='0';
  const recovered=await create(env,{receiptId});
  assert.equal(recovered.response.status,200);
  assert.equal(recovered.response.headers.get('cache-control'),'no-store');
  assert.equal(recovered.data.code,original.data.code);
  assert.equal(recovered.data.status_url,original.data.status_url);
  assert.deepEqual(recovered.data.schedule.options,['microphone']);
  for(const key of ['phone','name','customer_name','company','email','requests','receiptId'])
    assert.equal(recovered.data[key] ?? recovered.data.schedule[key],undefined,key);
  assert.equal((await create(env,{receiptId:'receipt-'+crypto.randomUUID()})).response.status,404);
  assert.equal((await create(env,{receiptId:original.data.code})).response.status,404);
  assert.equal((await create(env,body())).response.status,503);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_requests').get().n,1);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_sync_jobs').get().n,1);
  assert.deepEqual(calls,[]);
}));
const stamp=()=>new Date(Date.now()+9*3600000).toISOString().slice(0,19).replace(/\D/g,'');
async function notify(env,code,state,extra={}) {
  const row=paymentRow(env,code),fields={userid:env.PAYAPP_USERID,linkkey:env.PAYAPP_LINK_KEY,linkval:env.PAYAPP_LINK_VALUE,
    responsedate:stamp(),var1:code,var2:row.token,mul_no:row.mul_no,price:String(row.amount),pay_state:state,pay_date:stamp(),...extra};
  fields.hash=await sha256Hex(env.PAYAPP_USERID+fields.responsedate+env.PAYAPP_REQUEST_KEY);
  return feedback({request:new Request(ORIGIN+'/api/booking/payapp-feedback',{method:'POST',body:new URLSearchParams(fields)}),env});
}
const requestCheckout=(env,code,t)=>checkout({request:post('/api/booking/payment-status',{code,t,consent:true}),env});
const readyCloudStatus=()=>({ok:true,enabled:true,allow_writes:true,login_saved:true,public_login_saved:true,runner:{busy:false,review:false},budget:{utc_day:new Date().toISOString().slice(0,10),utc_month:new Date().toISOString().slice(0,7),daily_limit_ms:2700000,daily_reserved_ms:0,monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
async function withProvider(run,{mode='success',cloudStatus,sms,alimtalk,unapproved=false,checkoutRead,onPayCancel,onSms}={}) {
  const previous=globalThis.fetch,calls=[];
  globalThis.fetch=async(url,options)=>{
    if(String(url)==='https://runner.example.workers.dev/status'){
      assert.equal(options?.method || 'GET','GET');assert.equal(new Headers(options?.headers).get('authorization'),'Bearer test-only-cloud-admission-admin-token-more-than-thirty-two');
      const data=readyCloudStatus();if(cloudStatus)cloudStatus(data);return Response.json(data);
    }
    if(String(url)==='https://runner.example.workers.dev/run'){
      assert.equal(options?.method,'POST');assert.equal(new Headers(options?.headers).get('authorization'),'Bearer test-only-worker-token-more-than-thirty-two-characters');
      return Response.json({ok:true,scheduled:true},{status:202});
    }
    if(String(url)==='https://runner.example.workers.dev/checkout-verify'){
      assert.equal(options?.method,'POST');assert.equal(new Headers(options?.headers).get('authorization'),'Bearer test-only-worker-token-more-than-thirty-two-characters');
      return Response.json({ok:true,receipt:await checkoutRead?.(JSON.parse(options.body)) || null});
    }
    if(alimtalk && String(url).includes('/template/list/')) {
      const code=options.body.get('tpl_code');
      const kind=Object.keys(BOOKING_TEMPLATES).find(key=>'mock-'+key===code || code==='mock-unapproved-receipt' && key==='received');
      const template=BOOKING_TEMPLATES[kind];
      return Response.json({code:0,list:template?[{templtCode:code,inspStatus:unapproved?'REQ':'APR',
        status:'A',templtContent:template.text,buttons:template.buttons.button}]:[]});
    }
    if(alimtalk && String(url).includes('/alimtalk/send/')) {
      alimtalk.push(new URLSearchParams(options.body));
      return Response.json({code:0,info:{mid:alimtalk.length,scnt:1,fcnt:0}});
    }
    if(sms && String(url)==='https://apis.aligo.in/send/') {
      sms.push(new URLSearchParams(options.body));
      if(onSms)await onSms();
      return Response.json({result_code:1,msg_id:sms.length,success_cnt:1,error_cnt:0});
    }
    assert.equal(url,'https://api.payapp.kr/oapi/v2');const form=new URLSearchParams(options.body);calls.push(form);
    if(form.get('cmd')==='paycancel' && onPayCancel){const result=await onPayCancel(form);if(result)return result;}
    if(mode==='unknown')throw new Error('network interruption');
    if(mode==='rejected')return new Response('state=0&errorMessage=denied');
    return new Response(form.get('cmd')==='paycancel'?'state=1':'state=1&mul_no=987654&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-sync-payment');};
  try{return await run(calls);}finally{globalThis.fetch=previous;}
}

test('new automatic reservation holds locally and exposes no provider payment until exact external block proof',async()=>withProvider(async calls=>{
  const env=fixture(),created=await create(env);assert.equal(created.response.status,200);assert.equal(created.data.status,'awaiting_payment');
  const code=created.data.code,t=tokenFrom(created.data);assert(t);assert.equal(calls.length,0);assert(!paymentRow(env,code));
  let response=await requestCheckout(env,code,t);assert.equal(response.status,409);assert(!JSON.stringify(await response.json()).includes('payapp.kr'));
  const job=await nextJob(env);assert.equal(job.action,'block');assert(!JSON.stringify(job).includes('테스트 예약자'));assert(!JSON.stringify(job).includes('01012345678'));
  response=await done(env,job);assert.equal(response.status,200);assert.equal(calls.length,1);assert.equal(calls[0].get('cmd'),'payrequest');
  assert.equal((await getBooking(env,code)).payment_status,'pending');
  response=await requestCheckout(env,code,t);assert.equal(response.status,200);assert.equal((await response.json()).url,'https://payapp.kr/test-sync-payment');
  assert.equal((await done(env,job)).status,200);assert.equal(calls.length,1);
}));

test('a half-hour booking keeps its use time and amount through hold, checkout, approval and reservation confirmation',async()=>withProvider(async calls=>{
  const env=fixture(),input=body({start_min:630,end_min:780});
  const {response,data}=await create(env,input);assert.equal(response.status,200);
  const code=data.code,booking=await getBooking(env,code);
  assert.deepEqual([booking.start_min,booking.end_min],[630,780]);
  const blockJob=await nextJob(env);
  assert.deepEqual([blockJob.start_min,blockJob.end_min],[600,780]);
  assert.equal((await done(env,blockJob)).status,200);
  assert.equal(Number(calls[0].get('price')),booking.amount);
  const checkoutResponse=await requestCheckout(env,code,tokenFrom(data));assert.equal(checkoutResponse.status,200);
  assert.equal((await notify(env,code,'4')).status,200);
  const verify=await nextJob(env);assert.equal(verify.action,'verify');
  assert.deepEqual([verify.start_min,verify.end_min],[600,780]);
  assert.equal((await done(env,verify)).status,200);
  const reservation=env.sqlite.prepare('SELECT start_min,end_min,amount,pay_status FROM reservations WHERE code=?').get(code);
  assert.deepEqual({...reservation},{start_min:630,end_min:780,amount:booking.amount,pay_status:'paid'});
  assert.equal(calls.length,1);
}));

test('one-hour reservations at :00 and :30 reach PayApp at their actual price and complete verification',async t=>{
  for(const start of [660,690])await t.test(String(start),async()=>withProvider(async calls=>{
    const env=fixture(),input=body({room:'r3',start_min:start,end_min:start+60});
    const half=await create(env,body({room:'r3',start_min:start,end_min:start+30}));
    assert.equal(half.response.status,400);assert.equal(await nextJob(env),null);
    const {response,data}=await create(env,input);assert.equal(response.status,200);
    const code=data.code,expected=calculateBookingAmount({room:input.room,date:input.date,start_min:start,end_min:start+60});
    const job=await nextJob(env);
    const coverage=start===660?[660,720]:[660,780];
    assert.deepEqual([job.start_min,job.end_min],coverage);
    assert.equal((await done(env,job)).status,200);
    assert.equal(Number(calls[0].get('price')),expected);
    const opened=await requestCheckout(env,code,tokenFrom(data));assert.equal(opened.status,200);
    assert.equal((await opened.json()).url,'https://payapp.kr/test-sync-payment');
    assert.equal((await notify(env,code,'4')).status,200);
    const verification=await nextJob(env);assert.equal(verification.action,'verify');
    assert.deepEqual([verification.start_min,verification.end_min],coverage);
    assert.equal((await done(env,verification)).status,200);
    const confirmed=env.sqlite.prepare('SELECT start_min,end_min,amount,pay_status FROM reservations WHERE code=?').get(code);
    assert.deepEqual({...confirmed},{start_min:start,end_min:start+60,amount:expected,pay_status:'paid'});
    assert.equal(calls.length,1);
  }));
});

test('two adjacent half-hour website bookings cannot claim the same external hour concurrently',async()=>withProvider(async calls=>{
  const env=fixture(),first=body({start_min:480,end_min:630}),second=body({start_min:630,end_min:750});
  const outcomes=await Promise.all([create(env,first),create(env,second)]);
  assert.deepEqual(outcomes.map(result=>result.response.status).sort((a,b)=>a-b),[200,409]);
  for(const table of ['booking_requests','spacecloud_blocks','spacecloud_sync_jobs'])
    assert.equal(env.sqlite.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n,1);
  assert.equal(calls.length,0);
}));

test('a half-hour overnight hold uses two hourly segments and releases only its original marker and range',async()=>withProvider(async calls=>{
  const env=fixture(),{response,data}=await create(env,body({start_min:1350,end_min:1470}));assert.equal(response.status,200);
  const first=await nextJob(env);assert.deepEqual(first.segments.map(s=>[s.start_min,s.end_min]),[[1320,1440],[0,60]]);
  await done(env,first);
  const cancellation=await cancel({request:post('/api/booking/cancel',{code:data.code,t:tokenFrom(data)}),env});assert.equal(cancellation.status,202);
  const release=await nextJob(env);
  assert.equal(release.action,'release');assert.equal(release.marker,first.marker);assert.deepEqual(release.segments,first.segments);
  await done(env,release,{proof:receipt(release,{verified_released:true,verified_blocked:false})});
  assert.equal((await getSync(env,data.code)).state,'released');assert.equal(calls.length,2);
}));

test('24 hours starting on a half-hour supplies the trusted interval for the worker’s 25-hour hourly coverage',async()=>withProvider(async()=>{
  const env=fixture(),{response}=await create(env,body({start_min:630,end_min:2070}));assert.equal(response.status,200);
  const job=await nextJob(env);
  assert.deepEqual([job.start_min,job.end_min,job.booking_start_min,job.booking_end_min],[600,2100,630,2070]);
  assert.deepEqual(job.segments.map(part=>[part.start_min,part.end_min]),[[600,1440],[0,660]]);
}));

test('stale checkout waits for a fresh worker verification and only then returns the provider URL',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code,t=tokenFrom(data);await done(env,await nextJob(env));
  env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now()-31000,code);
  const pending=await requestCheckout(env,code,t);assert.equal(pending.status,202);const result=await pending.json();assert.equal(result.pending,true);assert(!result.url);
  assert.equal(paymentRow(env,code).accepted_at,null);
  const verify=await nextJob(env);assert.equal(verify.action,'verify');await done(env,verify);
  const allowed=await requestCheckout(env,code,t);assert.equal(allowed.status,200);assert((await allowed.json()).url.startsWith('https://payapp.kr/'));assert.equal(calls.length,1);
}));

test('a fresh direct read opens checkout without waiting for or replacing a durable verification job',async()=>withProvider(async calls=>{
 const env=fixture(),{data}=await create(env),code=data.code,t=tokenFrom(data);await done(env,await nextJob(env));
 env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now()-31000,code);
 const allowed=await requestCheckout(env,code,t);
 assert.equal(allowed.status,200);
 assert.equal((await allowed.json()).url,'https://payapp.kr/test-sync-payment');
 assert.equal(await nextJob(env),null);
 assert.equal(calls.length,1);
}, {checkoutRead:scope=>receipt({...scope,segments:[{date:scope.date,start_min:scope.start_min,end_min:scope.end_min,marker:scope.marker}]})}));

test('a direct read cannot open checkout if the hold changes before the provider link is returned',async()=>{
 let env;
 await withProvider(async calls=>{
  env=fixture();const {data}=await create(env),code=data.code;await done(env,await nextJob(env));
  env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now()-31000,code);
  const denied=await requestCheckout(env,code,tokenFrom(data));
  assert.equal(denied.status,409);
  assert(!(await denied.json()).url);
  assert.equal(calls.length,1);
 },{checkoutRead:scope=>{
  env.sqlite.prepare("UPDATE spacecloud_blocks SET state='releasing',cancel_requested=1 WHERE code=?").run(scope.code);
  return receipt({...scope,segments:[{date:scope.date,start_min:scope.start_min,end_min:scope.end_min,marker:scope.marker}]});
 }});
});

test('lost capacity or runner readiness after blocking cannot claim creating or issue a PayApp invoice',async()=>{
  for(const reason of ['budget','not-ready']){
    let ready=true;
    await withProvider(async calls=>{
      const env=fixture(),{data}=await create(env),job=await nextJob(env);ready=false;
      const response=await done(env,job);assert.equal(response.status,503);assert.equal(calls.length,0);assert(!paymentRow(env,data.code));
      const booking=await getBooking(env,data.code);assert.equal(booking.payment_status,'sync_pending');assert.equal(booking.approved_at,null);assert.equal((await getSync(env,data.code)).state,'blocked');
    },{cloudStatus(data){if(!ready){if(reason==='budget')data.budget.rolling_32d_reserved_ms=data.budget.rolling_32d_limit_ms;else data.runner.review=true;}}});
  }
});

test('a stale checkout cannot enqueue another verification when cloud capacity is unavailable',async()=>{
  let ready=true;
  await withProvider(async calls=>{
    const env=fixture(),{data}=await create(env),code=data.code,t=tokenFrom(data);await done(env,await nextJob(env));
    env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now()-31000,code);ready=false;
    const response=await requestCheckout(env,code,t),body=await response.json();assert.equal(response.status,503);assert.equal(body.error,'cloud-admission-unavailable');assert(!body.url);
    assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_sync_jobs WHERE booking_code=? AND action='verify'").get(code).n,0);
    assert.equal(paymentRow(env,code).accepted_at,null);assert.equal(calls.length,1);assert.equal((await getBooking(env,code)).payment_status,'pending');
  },{cloudStatus(data){if(!ready)data.budget.daily_reserved_ms=data.budget.daily_limit_ms;}});
});

test('a fresh block cannot expose an existing provider URL after cloud capacity or readiness is lost',async()=>{
  for(const reason of ['budget','not-ready']){
    let ready=true;
    await withProvider(async calls=>{
      const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));ready=false;
      const response=await requestCheckout(env,code,tokenFrom(data)),body=await response.json();assert.equal(response.status,503);assert.equal(body.error,'cloud-admission-unavailable');assert(!body.url);
      assert.equal(calls.length,1);assert.equal((await getSync(env,code)).state,'blocked');assert.equal((await getBooking(env,code)).payment_status,'pending');
    },{cloudStatus(data){if(!ready){if(reason==='budget')data.budget.monthly_reserved_ms=data.budget.monthly_limit_ms;else data.login_saved=false;}}});
  }
});

test('checkout cannot open or apply consent to a different invoice that wins during the final calendar check',async t=>{
  for(const change of ['cancelled','replaced','paid'])await t.test(change,async()=>{
    let env,code,changeInvoice=false;
    await withProvider(async calls=>{
      env=fixture();const {data}=await create(env);code=data.code;await done(env,await nextJob(env));
      changeInvoice=true;
      const response=await requestCheckout(env,code,tokenFrom(data));
      assert.equal(response.status,409);assert.equal((await response.json()).url,undefined);
      assert.equal(paymentRow(env,code).accepted_at,null);assert.equal(calls.length,1);
    },{cloudStatus(){
      if(!changeInvoice)return;
      changeInvoice=false;
      if(change==='replaced') {
        env.sqlite.prepare("UPDATE booking_payapp_requests SET token='replacement-token',mul_no='987655',pay_url='https://payapp.kr/new-invoice' WHERE code=?").run(code);
        env.sqlite.prepare("UPDATE booking_requests SET payment_id='987655' WHERE code=?").run(code);
      }else env.sqlite.prepare('UPDATE booking_payapp_requests SET status=? WHERE code=?').run(change,code);
    }});
  });
});

test('a verification enqueued after the last proof check invalidates the final checkout claim',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  const prepare=env.DB.prepare;
  env.DB.prepare=sql=>{
    if(sql.startsWith('UPDATE booking_payapp_requests SET accepted_at='))
      env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=NULL,updated_at=updated_at+1 WHERE code=?').run(code);
    return prepare(sql);
  };
  const response=await requestCheckout(env,code,tokenFrom(data));
  assert.equal(response.status,409);assert.equal((await response.json()).url,undefined);
  assert.equal(paymentRow(env,code).accepted_at,null);assert.equal(calls.length,1);
}));

test('an unopenable invoice explicitly reports payment unavailable while keeping its provider URL private',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  env.sqlite.prepare('UPDATE booking_payapp_requests SET pay_url=NULL WHERE code=?').run(code);
  const status=await (await paymentStatus({request:new Request(ORIGIN+data.status_url),env})).json();
  assert.equal(status.status,'payment_unavailable');assert.equal(status.can_start_payment,false);assert.equal(status.can_pay,false);assert.equal(status.url,undefined);
}));

test('a cloud status response cannot refresh stale calendar proof before issuing an invoice or returning its URL',async()=>{
  let env,code,ageProof=false;
  await withProvider(async calls=>{
    env=fixture();const created=await create(env);code=created.data.code;const job=await nextJob(env);ageProof=true;
    let response=await done(env,job);assert.equal(response.status,409);assert.equal(calls.length,0);assert(!paymentRow(env,code));assert.equal((await getBooking(env,code)).payment_status,'sync_pending');
    ageProof=false;
    env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now(),code);await onSyncCompleted(env,code);assert.equal(calls.length,1);
    ageProof=true;response=await requestCheckout(env,code,tokenFrom(created.data));assert.equal(response.status,409);assert(!(await response.json()).url);
  },{cloudStatus(){if(ageProof)env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now()-31000,code);}});
});

test('a later capacity failure cannot reject paid finalization or confirmed refund release',async()=>{
  let ready=true,reads=0;
  await withProvider(async calls=>{
    const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));ready=false;const before=reads;
    assert.equal(await (await notify(env,code,'4')).text(),'SUCCESS');const verify=await nextJob(env);assert.equal(verify.action,'verify');assert.equal((await done(env,verify)).status,200);
    assert.equal((await getBooking(env,code)).status,'confirmed');assert.equal((await getBooking(env,code)).payment_status,'paid');
    assert.equal(await (await notify(env,code,'9')).text(),'SUCCESS');const release=await nextJob(env);assert.equal(release.action,'release');
    assert.equal((await done(env,release,{proof:receipt(release,{verified_released:true,verified_blocked:false})})).status,200);
    assert.equal((await getSync(env,code)).state,'released');assert.equal((await getBooking(env,code)).status,'cancelled');assert.equal(reads,before);assert.equal(calls.length,1);
  },{cloudStatus(data){reads++;if(!ready)data.budget.rolling_32d_reserved_ms=data.budget.rolling_32d_limit_ms;}});
});

test('unknown provider issuance retains both holds, blocks cancellation and never issues a second payment',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),job=await nextJob(env);assert.equal((await done(env,job)).status,502);
  assert.equal((await getBooking(env,data.code)).payment_status,'review');assert.equal((await getSync(env,data.code)).state,'blocked');
  const denied=await cancel({request:post('/api/booking/cancel',{code:data.code,t:tokenFrom(data)}),env});assert.equal(denied.status,409);
  assert.equal((await done(env,job)).status,200);assert.equal(calls.length,1);assert.equal(await nextJob(env),null);
  const competing=await create(env,body());assert.equal(competing.response.status,409);
},{mode:'unknown'}));

test('definite provider refusal queues release and retains occupancy until the worker confirms removal',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code;assert.equal((await done(env,await nextJob(env))).status,200);
  assert.equal((await getSync(env,code)).state,'releasing');assert.equal((await getBooking(env,code)).status,'awaiting_payment');
  assert.equal((await create(env)).response.status,409);
  const release=await nextJob(env);assert.equal(release.action,'release');await done(env,release,{proof:receipt(release,{verified_released:true,verified_blocked:false})});
  assert.equal((await getBooking(env,code)).status,'cancelled');assert.equal((await getSync(env,code)).state,'released');assert.equal(calls.length,1);
  const status=await (await paymentStatus({request:new Request(ORIGIN+data.status_url),env})).json();
  assert.equal(status.status,'failed');assert.equal(status.can_start_payment,false);assert.equal(status.can_pay,false);
  assert.equal((await create(env)).response.status,200);
},{mode:'rejected'}));

test('customer cancellation during initial synchronization creates no provider request and releases only owned block',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),block=await nextJob(env);
  const response=await cancel({request:post('/api/booking/cancel',{code:data.code,t:tokenFrom(data)}),env});assert.equal(response.status,202);
  await done(env,block);assert.equal(calls.length,0);assert.equal((await getSync(env,data.code)).state,'releasing');
  const release=await nextJob(env);assert.equal(release.action,'release');assert.equal(release.marker,block.marker);
  await done(env,release,{proof:receipt(release,{verified_released:true})});assert.equal((await getBooking(env,data.code)).status,'cancelled');
}));

test('verified provider cancellation and full refund both release while partial refund preserves room occupancy',async()=>withProvider(async()=>{
  for(const paid of [false,true]) {
    const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
    if(paid) {
      assert.equal((await notify(env,code,'4')).status,200);
      const verify=await nextJob(env);assert.equal(verify.action,'verify');await done(env,verify);
      assert.equal((await getBooking(env,code)).status,'confirmed');
      const row=paymentRow(env,code);
      assert.equal((await notify(env,code,'70',{mul_no:'987655',orig_mul_no:row.mul_no,orig_price:String(row.amount),price:'1000'})).status,200);
      assert.equal((await getBooking(env,code)).status,'confirmed');assert.equal((await getSync(env,code)).state,'blocked');assert.equal(await nextJob(env),null);
    }
    const response=await notify(env,code,paid?'9':'8');assert.equal(await response.text(),'SUCCESS');
    assert.equal((await getSync(env,code)).state,'releasing');const release=await nextJob(env);assert.equal(release.action,'release');
    await done(env,release,{proof:receipt(release,{verified_released:true})});assert.equal((await getBooking(env,code)).status,'cancelled');
  }
}));

test('cancellation claims its state before a concurrent provider issuance can appear after the no-payment read',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code,job=await nextJob(env);
  await finishSyncJob(env,{job_id:job.id,lease_token:job.lease_token,status:'succeeded',receipt:receipt(job)});
  const stale=await getBooking(env,code),originalPrepare=env.DB.prepare;
  let resume,signal;
  const paused=new Promise(resolve=>{signal=resolve;}),gate=new Promise(resolve=>{resume=resolve;});
  let intercepted=false;
  env.DB.prepare=function(sql){
    const statement=originalPrepare.call(this,sql);
    if(sql==='SELECT * FROM booking_payapp_requests WHERE code=?1') {
      const first=statement.first;
      statement.first=async function(){const result=await first.call(this);if(!intercepted){intercepted=true;signal();await gate;}return result;};
    }
    return statement;
  };
  const cancellation=cancelBookingRequest(env,stale);
  await paused;
  try {await onSyncCompleted(env,code);}finally{resume();}
  await cancellation;
  const payment=paymentRow(env,code),block=await getSync(env,code);
  assert(!(block.cancel_requested && payment && ['creating','requested','pending'].includes(payment.status)),
    'time must not be released while a newly issued PayApp request remains active');
  assert(calls.length===0 || calls.some(form=>form.get('cmd')==='paycancel'));
}));

test('simultaneous automatic submissions accept one room hold and one synchronization job',async()=>withProvider(async calls=>{
  const env=fixture();await prepareBookings(env);const results=await Promise.all([create(env),create(env)]);
  assert.deepEqual(results.map(x=>x.response.status).sort(),[200,409]);assert.equal(calls.length,0);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_blocks').get().n,1);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sync_jobs').get().n,1);
}));

test('unpaid timeout cancels the provider request before a worker can release the external hold',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  env.sqlite.prepare("UPDATE booking_requests SET approved_at=datetime('now','+9 hours','-20 minutes'),payment_expires_at=datetime('now','+9 hours','-5 minutes') WHERE code=?").run(code);
  const release=await nextJob(env);assert.equal(release.action,'release');
  assert.deepEqual(calls.map(form=>form.get('cmd')),['payrequest','paycancel']);
  assert.equal(paymentRow(env,code).status,'cancelled');assert.equal((await getBooking(env,code)).status,'awaiting_payment');
  await done(env,release,{proof:receipt(release,{verified_released:true})});assert.equal((await getBooking(env,code)).status,'expired');
}));

test('late paid callback cannot confirm or release a room after cancellation wins the database race',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  const originalPrepare=env.DB.prepare,originalBatch=env.DB.batch;
  env.DB.prepare=function(sql){const statement=originalPrepare.call(this,sql);statement._sql=sql;return statement;};
  let signal,resume;
  const paused=new Promise(resolve=>{signal=resolve;}),gate=new Promise(resolve=>{resume=resolve;});
  env.DB.batch=async function(statements){
    if(statements.some(statement=>/^INSERT INTO reservations/.test(statement._sql || ''))){signal();await gate;}
    return originalBatch.call(this,statements);
  };
  const callback=applyBookingPayment(env,{code,id:paymentRow(env,code).mul_no,state:'paid',paid_at:stamp(),external_verified:true});await paused;
  try {await cancelBookingRequest(env,await getBooking(env,code));}finally{resume();}
  assert.equal((await callback).ok,true);
  assert.equal((await getBooking(env,code)).status,'payment_review');
  assert.equal((await getSync(env,code)).state,'review');
  assert.equal(await nextJob(env),null,'a paid-state ambiguity must stop a queued remote release');
}));

test('provider payment waits for a new external verification before exposing a confirmed reservation',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  assert.equal((await notify(env,code,'4')).status,200);
  assert.equal((await getBooking(env,code)).status,'awaiting_payment');assert.equal((await getBooking(env,code)).payment_status,'paid_verifying');
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
  const statusResponse=await paymentStatus({request:new Request(ORIGIN+'/api/booking/payment-status?code='+code+'&t='+tokenFrom(data)),env});
  const status=await statusResponse.json();assert.equal(status.status,'paid_verifying');assert.equal(status.can_cancel,false);assert.equal(status.can_pay,false);
  assert.equal((await notify(env,code,'4')).status,200);
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_sync_jobs WHERE action='verify' AND state IN ('queued','leased')").get().n,1);
  const verify=await nextJob(env);assert.equal(verify.action,'verify');await done(env,verify);
  assert.equal((await getBooking(env,code)).status,'confirmed');assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,1);
  await notify(env,code,'4');assert.equal(await nextJob(env),null);
}));

test('external conflict found after payment holds the booking for review rather than confirming or releasing',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));await notify(env,code,'4');
  const verify=await nextJob(env);assert.equal(verify.action,'verify');
  assert.equal((await done(env,verify,{status:'review',proof:receipt(verify,{no_conflicts:false})})).status,200);
  assert.equal((await getSync(env,code)).state,'review');assert.notEqual((await getBooking(env,code)).status,'confirmed');
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);assert.equal(await nextJob(env),null);
  assert.equal((await create(env)).response.status,409);
}));

test('partial refund arriving during final verification preserves finalization and refunded amount',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));await notify(env,code,'4');
  const row=paymentRow(env,code);
  assert.equal((await notify(env,code,'70',{mul_no:'987655',orig_mul_no:row.mul_no,orig_price:String(row.amount),price:'1000'})).status,200);
  const verify=await nextJob(env);assert.equal(verify.action,'verify');await done(env,verify);
  const final=await getBooking(env,code);assert.equal(final.status,'confirmed');assert.equal(final.refund_amount,1000);
  assert.equal(final.payment_status,'refund_pending');assert.equal((await getSync(env,code)).state,'blocked');assert.equal(await nextJob(env),null);
}));

test('a verification job created before payment cannot confirm it even when the worker clock is ahead',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  env.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=? WHERE code=?').run(Date.now()-31000,code);
  assert.equal((await requestCheckout(env,code,tokenFrom(data))).status,202);
  const olderVerification=await nextJob(env);
  env.sqlite.prepare('UPDATE spacecloud_sync_jobs SET created_at=? WHERE id=?').run(Date.now()-1000,olderVerification.id);
  await notify(env,code,'4');
  await done(env,olderVerification,{proof:receipt(olderVerification,{observed_at:Date.now()+3000})});
  assert.equal((await getBooking(env,code)).payment_status,'paid_verifying');
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
  const freshVerification=await nextJob(env);assert.equal(freshVerification.action,'verify');await done(env,freshVerification);
  assert.equal((await getBooking(env,code)).status,'confirmed');
}));

test('booking notices wait for confirmation and approved copy, deduplicate concurrent jobs, and reflect refund outcomes', async t=>{
  const {runBookingNotifications}=await import('../functions/_lib/booking-notify.js');
  const {BOOKING_TEMPLATES}=await import('../functions/_lib/booking-templates.js');
  const {ensurePayappSchema}=await import('../functions/_lib/booking-payapp.js');
  const {kstTimestamp}=await import('../functions/_lib/booking.js');
  const e=Object.assign(fixture(),{
    BOOKING_NOTIFY_START:kstTimestamp(Date.now()-60000),
    BOOKING_NOTIFY_STAFF:'01011112222,01033334444',
    BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',ALIGO_API_KEY:'fake-key',
    ALIGO_USER_ID:'fake-user',ALIGO_SENDER_KEY:'fake-sender-key',ALIGO_SENDER:'021234567'
  });
  await prepareBookings(e);
  await ensurePayappSchema(e);
  const code='B261107-A1B2C3D4E5';
  const date=addDaysIso(kstToday(),12);
  e.sqlite.prepare(`INSERT INTO booking_requests (code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id,paid_at,updated_at)
    VALUES (?,?,'example','awaiting_payment','r1',?,1380,1500,8,'테스트','010-2222-3333','meeting',40000,1,'test','paid_verifying','5',?,?)`)
    .run(code,code,date,kstTimestamp(),kstTimestamp());
  e.sqlite.prepare(`INSERT INTO booking_payapp_requests (code,kind,label,amount,token,mul_no,status,paid_at)
    VALUES (?,'room','test',40000,'test-link-token','5','paid',?)`).run(code,kstTimestamp());

  const sends=[];
  let mismatch=true;
  let uncertain=false;
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const path=new URL(url).pathname;
    const form=options.body;
    if(path.includes('/template/list/')){
      const template=Object.values(BOOKING_TEMPLATES).find(value=>value.code===form.get('tpl_code'));
      return Response.json({code:0,list:[{templtCode:template.code,inspStatus:'APR',status:'A',
        templtContent:mismatch?'wrong text':template.text,buttons:template.buttons.button}]});
    }
    sends.push({path,form});
    if(path.includes('alimtalk'))return Response.json({code:0,info:{mid:100+sends.length,scnt:1,fcnt:0}});
    if(uncertain && form.get('receiver')==='01011112222')throw Error('timed out');
    return Response.json({result_code:1,msg_id:100+sends.length,success_cnt:1,error_cnt:0});
  });
  await runBookingNotifications(e);
  assert.equal(sends.length,0);
  e.sqlite.exec("UPDATE booking_requests SET status='confirmed',payment_status='paid'");
  await Promise.all([runBookingNotifications(e),runBookingNotifications(e)]);
  assert.equal(sends.length,2);
  assert.deepEqual(sends.map(item=>item.form.get('receiver')).sort(),['01011112222','01033334444']);
  assert.match(sends[0].form.get('msg'),/23:00~익일 01:00/);
  assert.match(sends[0].form.get('msg'),/40,000원/);
  assert.doesNotMatch(sends[0].form.get('msg'),/test-link-token|010-2222-3333/);
  assert.equal(e.sqlite.prepare("SELECT state FROM booking_notifications WHERE recipient='customer'").get().state,'queued');

  mismatch=false;
  // Another approved template has an independent approval cache key.
  e.sqlite.exec("UPDATE booking_requests SET payment_status='refund_pending',refund_amount=10000");
  e.sqlite.exec("UPDATE booking_payapp_requests SET status='partial_refund',refund_amount=10000");
  uncertain=true;
  await runBookingNotifications(e);
  await runBookingNotifications(e);
  assert.equal(sends.length,5);
  const partial=sends.find(item=>item.form.get('tpl_code')===BOOKING_TEMPLATES.partial.code).form;
  assert.equal(partial.get('receiver_1'),'01022223333');
  assert.equal(partial.get('failover'),'Y');
  assert.match(partial.get('fmessage_1'),/test-link-token/);
  assert.match(partial.get('message_1'),/예약은 유지됩니다/);
  assert.match(partial.get('message_1'),/10,000원/);
  assert.equal(e.sqlite.prepare("SELECT state FROM booking_notifications WHERE kind='partial' AND recipient='staff0'").get().state,'unknown');

  e.sqlite.exec("UPDATE booking_requests SET status='cancelled',payment_status='refunded',refund_amount=40000");
  e.sqlite.exec("UPDATE booking_payapp_requests SET status='refunded',refund_amount=40000");
  await runBookingNotifications(e);
  assert.equal(sends.length,8);
  const cancelled=sends.find(item=>item.form.get('tpl_code')===BOOKING_TEMPLATES.cancelled.code).form;
  assert.match(cancelled.get('message_1'),/예약이 취소되었습니다/);
  assert.match(cancelled.get('message_1'),/40,000원/);
  assert.equal(e.sqlite.prepare("SELECT state FROM booking_notifications WHERE kind='confirmed' AND recipient='customer'").get().state,'skipped');
});

function enableLifecycleNotices(env) {
  return Object.assign(env,{
    BOOKING_NOTIFY_START:kstTimestamp(Date.now()-60000),
    BOOKING_NOTIFY_CUSTOMER:'1',BOOKING_NOTIFY_LIVE:'1',BOOKING_NOTIFY_STAFF:'01011112222,01033334444',
    ALIGO_API_KEY:'mock-api-key',ALIGO_USER_ID:'mock-user',ALIGO_SENDER:'021234567',
    ALIGO_SENDER_KEY:'mock-booking-sender',
    BOOKING_ALIMTALK_RECEIVED:'mock-received',BOOKING_ALIMTALK_PAYMENT_READY:'mock-payment_ready',
    BOOKING_ALIMTALK_UNPAID_EXPIRED:'mock-unpaid_expired'
  });
}

test('customer gets one receipt, a verified payment link, then expiry only after the worker proves release',async()=>{
  const sms=[],alimtalk=[];
  await withProvider(async calls=>{
    const env=enableLifecycleNotices(fixture());
    const {data,input}=await create(env);
    assert.equal(alimtalk.length,1);
    assert.equal(alimtalk[0].get('receiver_1'),'01012345678');
    assert.match(alimtalk[0].get('message_1'),/신청이 접수되었습니다/);
    assert.equal(alimtalk[0].get('failover'),'Y');
    assert.doesNotMatch(alimtalk[0].get('fmessage_1'),new RegExp(tokenFrom(data)));
    assert.equal((await create(env,input)).data.duplicate,true);
    assert.equal(alimtalk.length,1);

    await done(env,await nextJob(env));
    assert.equal(alimtalk.length,1);
    assert.equal(sms.length,1);
    const payment=paymentRow(env,data.code);
    assert.equal(sms[0].get('msg_type'),'LMS');
    assert.equal(sms[0].get('receiver'),'01012345678');
    const message=sms[0].get('msg');
    assert.match(message,/결제 기한:/);
    assert.match(message,/현재 예약은 미확정입니다/);
    assert(message.endsWith('https://pf.kakao.com/_uTiFX/chat'));
    const link=message.match(/https:\/\/socialfactory\.co\.kr\/booking-status\?[^\s]+/)[0];
    assert.equal(new URL(link).searchParams.get('t'),payment.token);
    assert.doesNotMatch(message,/payapp\.kr/);

    env.sqlite.prepare("UPDATE booking_requests SET approved_at=datetime('now','+9 hours','-20 minutes'),payment_expires_at=datetime('now','+9 hours','-5 minutes') WHERE code=?").run(data.code);
    assert.equal((await requestCheckout(env,data.code,tokenFrom(data))).status,409);
    const release=await nextJob(env);
    assert.equal(release.action,'release');
    assert.deepEqual(calls.map(form=>form.get('cmd')),['payrequest','paycancel']);
    assert.equal(alimtalk.length,1);
    assert.equal(sms.length,1);
    const result=await done(env,release,{proof:receipt(release,{verified_released:true,verified_blocked:false})});
    assert.equal(result.status,200);
    assert.equal(alimtalk.length,2);
    assert.match(alimtalk[1].get('message_1'),/미납|결제가 확인되지 않아/);
    assert.equal(alimtalk[1].get('failover'),'Y');
    assert.equal((await getBooking(env,data.code)).status,'expired');
    const status=await paymentStatus({env,request:new Request(ORIGIN+data.status_url)});
    assert.equal((await status.json()).status,'expired');
    assert.equal((await done(env,release)).status,200);
    assert.equal(alimtalk.length,2);

    const response=await listBookings({env,request:new Request(ORIGIN+'/api/admin/booking-requests',{
      headers:{authorization:'Bearer '+env.ADMIN_KEY}
    })});
    const admin=await response.json();
    assert.deepEqual(admin.results[0].notifications.map(item=>item.kind).sort(),['payment_ready','received','unpaid_expired']);
    assert.equal(admin.recentNotifications.every(item=>item.state==='accepted' && item.last4==='5678'),true);
    assert.doesNotMatch(JSON.stringify(admin.recentNotifications),new RegExp(payment.token));
  },{sms,alimtalk});
});

test('paid verification sends staff a single delay notice, then alerts immediately on an explicit sync failure',async()=>{
  const sms=[];
  await withProvider(async()=>{
    const env=enableLifecycleNotices(fixture());
    const {data}=await create(env);
    await done(env,await nextJob(env));
    assert.equal(await (await notify(env,data.code,'4')).text(),'SUCCESS');
    assert.equal(sms.filter(form=>form.get('receiver')!=='01012345678').length,0);

    env.sqlite.prepare('UPDATE spacecloud_payment_checks SET after_ms=? WHERE code=?').run(Date.now()-121000,data.code);
    const maintenance=()=>completeWorker({env,request:post('/api/internal/spacecloud-sync',{action:'maintenance'},env.SPACECLOUD_WORKER_TOKEN)});
    assert.equal((await maintenance()).status,200);
    assert.equal((await maintenance()).status,200);
    const staffMessages=()=>sms.filter(form=>form.get('receiver')!=='01012345678');
    assert.equal(staffMessages().length,2);
    for(const message of staffMessages()) {
      assert.match(message.get('msg'),/예약 확정 지연/);
      assert.doesNotMatch(message.get('msg'),/01012345678|booking-status/);
    }
    const verification=await nextJob(env);
    assert.equal((await done(env,verification,{status:'review'})).status,200);
    assert.equal(staffMessages().length,4);
    assert.match(staffMessages()[2].get('msg'),/연동 확인 필요/);
    assert.equal((await done(env,verification,{status:'review'})).status,200);
    assert.equal(staffMessages().length,4);
    assert.equal(sms.filter(form=>form.get('receiver')==='01012345678').length,1);
  },{sms});
});

test('manual approval sends the customer a payment link and an expired link is closed by ready-only provider cancellation',async()=>{
  const sms=[],alimtalk=[];
  await withProvider(async calls=>{
    const env=enableLifecycleNotices(fixture());
    env.SPACECLOUD_SYNC_ENABLED='false';
    const {data}=await create(env);
    assert.equal(alimtalk.length,1);
    assert.doesNotMatch(alimtalk[0].get('message_1'),/booking-status/);
    const approved=await updateBooking({env,request:post('/api/admin/booking-requests',{
      action:'approve',code:data.code,external_checked:true
    },env.ADMIN_KEY)});
    assert.equal(approved.status,200);
    assert.equal(alimtalk.length,1);
    assert.equal(sms.length,1);
    assert.match(sms[0].get('msg'),/결제 기한:/);
    const {token}=paymentRow(env,data.code);
    assert.equal((await requestCheckout(env,data.code,token)).status,200);
    env.sqlite.prepare("UPDATE booking_requests SET payment_expires_at=NULL,expires_at=datetime('now','+9 hours','-1 minute') WHERE code=?").run(data.code);
    await sweepUnpaidBookings(env);
    assert.equal(calls.length,1);
    assert.equal((await requestCheckout(env,data.code,token)).status,200);
    env.sqlite.prepare("UPDATE booking_requests SET payment_expires_at=expires_at WHERE code=?").run(data.code);
    assert.equal((await requestCheckout(env,data.code,token)).status,409);
    await sweepUnpaidBookings(env);
    await runBookingNotifications(env,{code:data.code});
    assert.equal(calls[1].get('cancelmode'),'ready');
    assert.equal((await getBooking(env,data.code)).status,'expired');
    assert.equal(alimtalk.length,2);
    assert.match(alimtalk[1].get('message_1'),/만료되었습니다/);
  },{sms,alimtalk});
});

test('cloud readiness failures produce one staff incident notice until health recovers',async()=>{
  const sms=[];
  let cloudReady=false;
  await withProvider(async()=>{
    const env=enableLifecycleNotices(fixture());
    assert.equal((await create(env)).response.status,503);
    assert.equal((await create(env)).response.status,503);
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,2);
    assert(sms.every(form=>form.get('msg').includes('대관 연동 장애')));
    cloudReady=true;
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,4);
    assert(sms.slice(2).every(form=>form.get('msg').includes('대관 연동 복구 완료')));
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,4);
    cloudReady=false;
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,6);
    assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM booking_notifications WHERE kind='sync_outage' AND state='accepted'").get().n,4);
  },{sms,cloudStatus(data){data.login_saved=cloudReady;}});
});

test('authenticated host login signals notify only staff, reject a stale signal, and rearm only on verified health',async()=>{
  const sms=[],alimtalk=[];
  let hostSaved=true;
  await withProvider(async calls=>{
    const env=enableLifecycleNotices(fixture());
    await ensureBookingNotifications(env);
    env.sqlite.exec(`INSERT INTO booking_notifications(code,kind,version,recipient,last4)
      VALUES('B-UNRELATED','received',0,'customer','5678')`);
    const signal=(action,token=env.SPACECLOUD_WORKER_TOKEN)=>completeWorker({
      env,request:post('/api/internal/spacecloud-sync',{action},token)
    });
    const health=()=>env.sqlite.prepare('SELECT * FROM booking_integration_health').get();
    assert.equal((await signal('host-login-required','wrong-token')).status,401);
    assert.deepEqual(await (await signal('host-login-required')).json(),{ok:true,observed:false});
    assert.equal(sms.length,0);
    assert.equal(health(),undefined);

    hostSaved=false;
    const reports=await Promise.all([signal('host-login-required'),signal('host-login-required')]);
    assert(reports.every(report=>report.status===200));
    assert((await Promise.all(reports.map(report=>report.json()))).some(result=>result.observed===true));
    assert.equal(sms.length,2);
    assert(sms.every(form=>/호스트 로그인 확인이 필요합니다/.test(form.get('msg'))));
    assert.equal(health().reason,'host-login-required');
    const originalIncident=health().incident_at;
    assert.deepEqual(await (await signal('host-login-restored')).json(),{ok:true,observed:false});
    assert.equal(health().unavailable,1);
    assert.equal(health().incident_at,originalIncident);

    hostSaved=true;
    assert.deepEqual(await (await signal('host-login-restored')).json(),{ok:true,observed:true});
    assert.equal(health().unavailable,0);
    assert.equal(health().reason,null);
    assert.equal(sms.length,4);
    assert(sms.slice(2).every(form=>/대관 연동 복구 완료/.test(form.get('msg'))));
    await signal('host-login-restored');
    assert.equal(sms.length,4);
    await signal('host-login-required');
    assert.equal(sms.length,4);
    assert.equal(health().unavailable,0);

    hostSaved=false;
    await signal('host-login-required');
    assert.equal(sms.length,6);
    assert(health().incident_at>originalIncident);
    assert.deepEqual(calls,[]);
    assert.equal(alimtalk.length,0);
    assert.equal(env.sqlite.prepare("SELECT state FROM booking_notifications WHERE code='B-UNRELATED'").get().state,'queued');
  },{sms,alimtalk,cloudStatus(data){data.login_saved=hostSaved;}});
});

test('a previously sent generic incident remains deduplicated as the host cause becomes known',async()=>{
  const sms=[];
  let hostSaved=true,lockInReview=true;
  await withProvider(async()=>{
    const env=enableLifecycleNotices(fixture());
    // Production may already have the table from before outage reasons were stored.
    env.sqlite.exec(`CREATE TABLE booking_integration_health (
      id INTEGER PRIMARY KEY CHECK(id=1), unavailable INTEGER NOT NULL,
      incident_at INTEGER NOT NULL, checked_at INTEGER NOT NULL)`);
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,2);
    assert(sms.every(form=>!form.get('msg').includes('호스트')));
    const prior=env.sqlite.prepare('SELECT * FROM booking_integration_health').get();

    hostSaved=false;
    await completeWorker({env,request:post('/api/internal/spacecloud-sync',{action:'host-login-required'},env.SPACECLOUD_WORKER_TOKEN)});
    const classified=env.sqlite.prepare('SELECT * FROM booking_integration_health').get();
    assert.equal(classified.reason,'host-login-required');
    assert.equal(classified.incident_at,prior.incident_at);
    assert.equal(sms.length,2);

    hostSaved=true;lockInReview=false;
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,4);
    assert(sms.slice(2).every(form=>/대관 연동 복구 완료/.test(form.get('msg'))));
    hostSaved=false;
    await runBookingNotifications(env,{checkIntegration:true});
    assert.equal(sms.length,6);
    assert(sms.slice(4).every(form=>/호스트 로그인 확인이 필요합니다/.test(form.get('msg'))));
  },{sms,cloudStatus(data){data.login_saved=hostSaved;data.runner.review=lockInReview;}});
});

test('the host login outage response confirms durable recording while SMS delivery runs in the background',async()=>{
  const sms=[],background=[];
  let releaseSms;
  const smsCanFinish=new Promise(resolve=>{releaseSms=resolve;});
  await withProvider(async()=>{
    const env=enableLifecycleNotices(fixture());
    try {
      const response=await completeWorker({env,waitUntil:task=>background.push(task),
        request:post('/api/internal/spacecloud-sync',{action:'host-login-required'},env.SPACECLOUD_WORKER_TOKEN)});
      assert.deepEqual(await response.json(),{ok:true,observed:true});
      const health=env.sqlite.prepare('SELECT unavailable,reason FROM booking_integration_health').get();
      assert.equal(health.unavailable,1);
      assert.equal(health.reason,'host-login-required');
      assert.equal(background.length,1);
    }finally{
      releaseSms();
      await Promise.all(background);
    }
    assert.equal(sms.length,2);
  },{sms,onSms:()=>smsCanFinish,cloudStatus(data){data.login_saved=false;}});
});

test('unapproved customer templates remain queued without sending an SMS',async()=>{
  const sms=[],alimtalk=[];
  await withProvider(async()=>{
    const env=enableLifecycleNotices(fixture());
    env.BOOKING_ALIMTALK_RECEIVED='mock-unapproved-receipt';
    const {data}=await create(env);
    const notice=env.sqlite.prepare("SELECT state FROM booking_notifications WHERE code=? AND kind='received'").get(data.code);
    assert.equal(notice.state,'queued');
    assert.equal(sms.length,0);
    assert.equal(alimtalk.length,0);
  },{sms,alimtalk,unapproved:true});
});


async function recoveryFixture() {
  const env=enableLifecycleNotices(fixture());
  env.BOOKING_NOTIFY_START=kstTimestamp(Date.now()-10*86400000);
  await prepareBookings(env);await ensureBookingNotifications(env);
  const old=kstTimestamp(Date.now()-2*86400000),date=addDaysIso(kstToday(),12);
  for(const [index,code] of ['B-RECOVER-ONE','B-RECOVER-TWO'].entries()) {
    env.sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_id,paid_at,updated_at)
      VALUES(?,?,'recovery','confirmed',?, ?,600,720,1,'test','010-1234-5678','meeting',120000,1,'test','paid',?,?,?)`)
      .run(code,code,'r'+(index+1),date,String(8000+index),old,old);
    env.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,paid_at)
      VALUES(?,'room','recovery',120000,'private-token',?,'paid',?)`).run(code,String(8000+index),old);
  }
  return env;
}

test('explicit operator recovery reaches only one old paid booking and leaves all customer queues and financial records untouched',async t=>{
  const env=await recoveryFixture(),code='B-RECOVER-ONE',sends=[];
  env.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,created_at,updated_at)
    VALUES(?,'confirmed',0,'customer','5678','queued',datetime('now','+9 hours','-2 days'),datetime('now','+9 hours','-2 days'))`).run(code);
  env.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,created_at,updated_at)
    VALUES(?,'received',0,'customer','5678','sending',datetime('now','+9 hours','-2 days'),datetime('now','+9 hours','-20 minutes'))`).run(code);
  const customerBefore=env.sqlite.prepare("SELECT * FROM booking_notifications WHERE recipient='customer' ORDER BY kind").all();
  const bookingBefore=env.sqlite.prepare('SELECT * FROM booking_requests ORDER BY code').all(),paymentBefore=env.sqlite.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://apis.aligo.in/send/');const form=new URLSearchParams(options.body);sends.push(form);
    assert.match(form.get('msg'),/결제 완료 120,000원/);assert(!form.get('msg').includes('private-token'));
    return Response.json({result_code:1,msg_id:sends.length,success_cnt:1,error_cnt:0});
  });
  // The ordinary runner never accepts private recovery options from its callers.
  const normal=await runBookingNotifications(env,{code,staffOnly:true,recover:true});assert.equal(normal.accepted,0);assert.equal(sends.length,0);
  // Restore the preexisting customer queue states modified by the ordinary runner.
  env.sqlite.prepare("UPDATE booking_notifications SET state='queued',updated_at=? WHERE code=? AND kind='confirmed' AND recipient='customer'").run(customerBefore.find(row=>row.kind==='confirmed').updated_at,code);
  env.sqlite.prepare("UPDATE booking_notifications SET state='sending',updated_at=? WHERE code=? AND kind='received' AND recipient='customer'").run(customerBefore.find(row=>row.kind==='received').updated_at,code);
  const recovered=await recoverBookingOperatorNotices(env,code);assert.equal(recovered.accepted,2);assert.equal(sends.length,2);
  assert.deepEqual(sends.map(form=>form.get('receiver')).sort(),['01011112222','01033334444']);
  assert.deepEqual(env.sqlite.prepare("SELECT * FROM booking_notifications WHERE recipient='customer' ORDER BY kind").all(),customerBefore);
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM booking_notifications WHERE code='B-RECOVER-TWO'").get().n,0);
  assert.deepEqual(env.sqlite.prepare('SELECT * FROM booking_requests ORDER BY code').all(),bookingBefore);
  assert.deepEqual(env.sqlite.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all(),paymentBefore);
  assert.equal((await recoverBookingOperatorNotices(env,code)).accepted,0);assert.equal(sends.length,2);
});

test('operator recovery keeps start and readiness guards and never retries failed or uncertain SMS',async t=>{
  const env=await recoveryFixture(),code='B-RECOVER-ONE';let sends=0;
  t.mock.method(globalThis,'fetch',async()=>{sends++;throw Error('must-not-send');});
  for(const [index,state] of ['failed','unknown'].entries())env.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES(?,'confirmed',0,?,?,?)`)
    .run(code,'staff'+index,index?'4444':'2222',state);
  assert.equal((await recoverBookingOperatorNotices(env,code)).accepted,0);assert.equal(sends,0);
  assert.deepEqual(env.sqlite.prepare("SELECT state FROM booking_notifications WHERE recipient<>'customer' ORDER BY recipient").all().map(row=>row.state),['failed','unknown']);
  env.BOOKING_NOTIFY_START=kstTimestamp(Date.now()-60000);
  assert.equal((await recoverBookingOperatorNotices(env,'B-RECOVER-TWO')).accepted,0);assert.equal(sends,0);
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM booking_notifications WHERE code='B-RECOVER-TWO'").get().n,0);
  env.BOOKING_NOTIFY_START=kstTimestamp(Date.now()-10*86400000);env.BOOKING_NOTIFY_REQUIRE_SMS_TEST='1';
  const waiting=await recoverBookingOperatorNotices(env,'B-RECOVER-TWO');assert.equal(waiting.waitingForOperatorTest,true);assert.equal(sends,0);
  assert.equal(env.sqlite.prepare("SELECT COUNT(*) n FROM booking_notifications WHERE code='B-RECOVER-TWO'").get().n,0);
});

test('operator recovery requires an exact currently confirmed and fully paid booking',async t=>{
  const env=await recoveryFixture();t.mock.method(globalThis,'fetch',async()=>{throw Error('must-not-send');});
  for(const code of [null,'','%','B-RECOVER-ONE?other=1'])await assert.rejects(recoverBookingOperatorNotices(env,code),error=>error.code==='booking-notice-scope');
  assert.equal((await recoverBookingOperatorNotices(env,'B-NOT-FOUND')).reason,'not-confirmed-paid');
  env.sqlite.exec("UPDATE booking_payapp_requests SET refund_amount=1000 WHERE code='B-RECOVER-ONE'");
  assert.equal((await recoverBookingOperatorNotices(env,'B-RECOVER-ONE')).reason,'not-confirmed-paid');
  env.sqlite.exec("UPDATE booking_payapp_requests SET mul_no='unmatched' WHERE code='B-RECOVER-TWO'");
  assert.equal((await recoverBookingOperatorNotices(env,'B-RECOVER-TWO')).reason,'not-confirmed-paid');
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM booking_notifications').get().n,0);
});

test('operator recovery revives only a matching skipped confirmation that was never submitted',async t=>{
  const env=await recoveryFixture(),code='B-RECOVER-ONE',sends=[];
  for(const [recipient,last4] of [['staff0','2222'],['staff1','4444'],['customer','5678']])env.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,created_at,updated_at)
    VALUES(?,'confirmed',0,?,?,'queued',datetime('now','+9 hours','-2 days'),datetime('now','+9 hours','-2 days'))`).run(code,recipient,last4);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'https://apis.aligo.in/send/');sends.push(new URLSearchParams(options.body));
    return Response.json({result_code:1,msg_id:sends.length,success_cnt:1,error_cnt:0});
  });
  await runBookingNotifications(env,{code});assert.equal(sends.length,0);
  assert.deepEqual(env.sqlite.prepare('SELECT state FROM booking_notifications ORDER BY recipient').all().map(row=>row.state),['skipped','skipped','skipped']);
  env.sqlite.prepare("UPDATE booking_notifications SET message_id='earlier-submission' WHERE code=? AND recipient='staff1'").run(code);
  const customerBefore=env.sqlite.prepare("SELECT * FROM booking_notifications WHERE code=? AND recipient='customer'").get(code);
  assert.equal((await recoverBookingOperatorNotices(env,code)).accepted,1);assert.equal(sends.length,1);assert.equal(sends[0].get('receiver'),'01011112222');
  assert.equal(env.sqlite.prepare("SELECT state FROM booking_notifications WHERE code=? AND recipient='staff0'").get(code).state,'accepted');
  assert.equal(env.sqlite.prepare("SELECT state FROM booking_notifications WHERE code=? AND recipient='staff1'").get(code).state,'skipped');
  assert.equal(env.sqlite.prepare("SELECT message_id FROM booking_notifications WHERE code=? AND recipient='staff1'").get(code).message_id,'earlier-submission');
  assert.deepEqual(env.sqlite.prepare("SELECT * FROM booking_notifications WHERE code=? AND recipient='customer'").get(code),customerBefore);
  assert.equal((await recoverBookingOperatorNotices(env,code)).accepted,0);assert.equal(sends.length,1);
});

test('an operator can recheck an old unpaid hold once without issuing a payment before fresh proof',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code,initial=await nextJob(env);
  await done(env,initial,{status:'review'});
  env.sqlite.prepare('UPDATE booking_requests SET created_at=?,updated_at=? WHERE code=?').run(kstTimestamp(Date.now()-86400000),kstTimestamp(Date.now()-86400000),code);
  const request=(action,resume_payment=true,origin=ORIGIN)=>new Request(ORIGIN+'/api/admin/booking-requests',{method:'PATCH',headers:{authorization:'Bearer '+env.ADMIN_KEY,origin,'content-type':'application/json'},body:JSON.stringify({code,action,resume_payment})});
  assert.equal((await updateBooking({env,request:request('cancel')})).status,409);
  assert.equal((await getBooking(env,code)).payment_status,'sync_pending');
  assert.equal((await updateBooking({env,request:request('retry-sync',false)})).status,400);
  assert.equal((await updateBooking({env,request:request('retry-sync',true,'https://other.test')})).status,403);
  const twice=await Promise.all([1,2].map(()=>updateBooking({env,request:request('retry-sync')})));
  assert.deepEqual(twice.map(r=>r.status).sort(),[202,409]);
  assert.equal(calls.length,0);assert(!paymentRow(env,code));
  const retry=await nextJob(env);assert.equal(retry.action,'block');assert.equal(retry.code,code);
  assert.equal(retry.marker,initial.marker);assert.notEqual(retry.id,initial.id);
  assert.equal((await done(env,initial)).status,409);
  assert.equal((await done(env,retry)).status,200);
  assert.equal(calls.filter(call=>call.get('cmd')==='payrequest').length,1);
}));

test('a released expired invoice is replaced once, remains payable until use, and sends no new customer notice',async()=>{
  const sms=[],alimtalk=[];
  await withProvider(async calls=>{
    const env=enableLifecycleNotices(fixture());
    const {data,input}=await create(env,body({requests:'무료 대여 준비 요청'})),original=data.code;
    env.sqlite.prepare('UPDATE booking_requests SET options_json=?,requests=? WHERE code=?')
      .run('["microphone","mirror"]','[선택 옵션] 마이크 대여 · 전신거울 대여\n무료 대여 준비 요청',original);
    await done(env,await nextJob(env));
    env.sqlite.prepare("UPDATE booking_payapp_requests SET mul_no='987653' WHERE code=?").run(original);
    env.sqlite.prepare("UPDATE booking_requests SET payment_id='987653',approved_at=?1,payment_expires_at=?1 WHERE code=?2").run(kstTimestamp(Date.now()-3600000),original);
    await sweepUnpaidBookings(env);
    const release=await nextJob(env);
    assert.equal(release.action,'release');
    const action=()=>updateBooking({env,request:post('/api/admin/booking-requests',{code:original,action:'reissue-payment'},env.ADMIN_KEY)});
    assert.equal((await action()).status,409);
    assert.equal((await done(env,release,{proof:receipt(release,{verified_released:true})})).status,200);
    assert.equal((await getBooking(env,original)).status,'expired');
    env.sqlite.prepare("UPDATE booking_requests SET memo='재발급 시 보존할 메모' WHERE code=?").run(original);
    const noticeCount=sms.length+alimtalk.length;
    const results=await Promise.all([action(),action()]);
    assert.deepEqual(results.map(result=>result.status),[202,202]);
    const [first,second]=await Promise.all(results.map(result=>result.json()));
    const renewal=first.code;
    assert.equal(renewal,second.code);
    assert.notEqual(renewal,original);
    assert.equal(calls.filter(call=>call.get('cmd')==='payrequest').length,1);
    assert.equal(paymentRow(env,renewal),undefined);
    const job=await nextJob(env);
    assert.deepEqual([job.code,job.room,job.date,job.start_min,job.end_min],[renewal,input.room,input.date,input.start_min,input.end_min]);
    assert.equal((await done(env,job)).status,200);
    const replacement=await getBooking(env,renewal);
    assert.equal(replacement.reissued_from,original);
    assert.equal(replacement.payment_expires_at,`${input.date} 10:00:00`);
    assert.equal(replacement.amount,data.amount);
    assert.equal(replacement.options_json,'["microphone","mirror"]');
    assert.equal(replacement.requests,'[선택 옵션] 마이크 대여 · 전신거울 대여\n무료 대여 준비 요청');
    assert.equal(replacement.memo,'재발급 시 보존할 메모');
    assert.equal(paymentRow(env,original).status,'cancelled');
    assert.equal(calls.filter(call=>call.get('cmd')==='payrequest').length,2);
    assert.notEqual(paymentRow(env,original).token,paymentRow(env,renewal).token);
    env.sqlite.prepare('UPDATE booking_requests SET approved_at=? WHERE code=?').run(kstTimestamp(Date.now()-86400000),renewal);
    await sweepUnpaidBookings(env);
    const {token}=paymentRow(env,renewal);
    assert.equal((await requestCheckout(env,renewal,token)).status,200);
    assert.equal((await requestCheckout(env,original,paymentRow(env,original).token)).status,409);
    assert.equal(sms.length+alimtalk.length,noticeCount);
    env.sqlite.prepare('UPDATE booking_requests SET payment_expires_at=? WHERE code=?').run(kstTimestamp(Date.now()-1000),renewal);
    assert.equal((await requestCheckout(env,renewal,token)).status,409);
    await sweepUnpaidBookings(env);
    assert.equal(calls.at(-1).get('cmd'),'paycancel');
  },{sms,alimtalk});
});

test('a review with a recorded payment cannot be requeued as a new block',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env),code=data.code,initial=await nextJob(env);
  await done(env,initial);
  env.sqlite.prepare("UPDATE booking_requests SET payment_status='sync_pending',payment_id=NULL,payment_url=NULL WHERE code=?").run(code);
  env.sqlite.prepare("UPDATE spacecloud_sync_jobs SET state='review' WHERE id=?").run(initial.id);
  env.sqlite.prepare("UPDATE spacecloud_blocks SET state='review',verified_at=NULL WHERE code=?").run(code);
  const request=new Request(ORIGIN+'/api/admin/booking-requests',{method:'PATCH',headers:{authorization:'Bearer '+env.ADMIN_KEY,origin:ORIGIN,'content-type':'application/json'},body:JSON.stringify({code,action:'retry-sync',resume_payment:true})});
  assert.equal((await updateBooking({env,request})).status,409);
  assert.equal((await getSync(env,code)).state,'review');
  assert.equal(calls.filter(call=>call.get('cmd')==='payrequest').length,1);
}));

test('adding a laptop replaces only the unpaid invoice, tolerates its cancellation callbacks, and keeps the exact hold',async()=>{
  const sms=[],alimtalk=[];
  let env,code;
  await withProvider(async calls=>{
    env=enableLifecycleNotices(fixture());
    const {data}=await create(env);
    code=data.code;await done(env,await nextJob(env));
    env.sqlite.prepare("UPDATE booking_payapp_requests SET mul_no='987653' WHERE code=?").run(code);
    env.sqlite.prepare("UPDATE booking_requests SET payment_id='987653' WHERE code=?").run(code);
    const old=paymentRow(env,code),hold=await getSync(env,code),notices=sms.length+alimtalk.length;
    const add=(amount=data.amount)=>updateBooking({env,request:post('/api/admin/booking-requests',{code,action:'add-laptop',expected_amount:amount},env.ADMIN_KEY)});
    assert.equal((await add(data.amount+1)).status,409);
    assert.equal(calls.length,1);
    const attempts=await Promise.all([add(),add()]);
    const replaced=attempts.find(response=>response.status===200);
    assert(replaced);assert(attempts.every(response=>[200,409].includes(response.status)));
    const {item}=await replaced.json();
    assert.equal(item.amount,data.amount+10000);assert.equal(item.laptop_fee,10000);
    assert.equal(item.payment_status,'pending');assert.notEqual(new URL(item.payment_url).searchParams.get('t'),old.token);
    assert.equal(calls.length,3);assert.equal(calls[1].get('cancelmode'),'ready');
    assert.equal(calls[2].get('price'),String(data.amount+10000));assert.equal(calls[2].get('smsuse'),'n');
    assert.match(calls[2].get('goodname'),/노트북 1대/);
    assert.equal((await add()).status,200);assert.equal(calls.length,3);
    assert.deepEqual(await getSync(env,code),hold);
    assert.equal(await nextJob(env),null);
    const archived=env.sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE replaced_for=?').get(code);
    assert.deepEqual([archived.status,archived.token,archived.amount],['cancelled',old.token,data.amount]);
    const oldDetails=await paymentStatus({request:new Request(ORIGIN+'/api/booking/payment-status?code='+code+'&t='+old.token),env});
    assert.equal((await oldDetails.json()).status,'replaced');
    assert.equal((await requestCheckout(env,code,old.token)).status,409);
    assert.equal((await cancel({env,request:post('/api/booking/cancel',{code,t:old.token})})).status,404);
    const late=await notify(env,code,'8',{var2:old.token,mul_no:old.mul_no,price:String(old.amount),pay_date:''});
    assert.equal(await late.text(),'SUCCESS');
    assert.equal((await getBooking(env,code)).payment_status,'pending');
    assert.equal((await requestCheckout(env,code,paymentRow(env,code).token)).status,200);
    assert.equal(sms.length+alimtalk.length,notices);
    assert.equal((await notify(env,code,'4')).status,200);
    const verify=await nextJob(env);assert.equal(verify.action,'verify');
    await done(env,verify);
    const rows=env.sqlite.prepare('SELECT code,amount,memo FROM reservations WHERE code=?').all(code);
    assert.equal(rows.length,1);assert.equal(rows[0].amount,data.amount+10000);assert.match(rows[0].memo,/노트북 1대/);
  },{sms,alimtalk,onPayCancel:async()=>{
    assert.equal((await getBooking(env,code)).payment_status,'replacing');
    assert.equal(await (await notify(env,code,'8',{pay_date:''})).text(),'SUCCESS');
    assert.equal((await getSync(env,code)).state,'blocked');
  }});
});

test('a rejected ready-only cancellation cannot issue a new invoice or release the hold',async()=>withProvider(async calls=>{
  const env=fixture(),{data}=await create(env);await done(env,await nextJob(env));
  const response=await updateBooking({env,request:post('/api/admin/booking-requests',{code:data.code,action:'add-laptop',expected_amount:data.amount},env.ADMIN_KEY)});
  assert.equal(response.status,502);
  assert.equal(calls.filter(call=>call.get('cmd')==='payrequest').length,1);
  assert.equal((await getBooking(env,data.code)).payment_status,'review');
  assert.equal((await getSync(env,data.code)).state,'blocked');
  assert.equal(await nextJob(env),null);
},{onPayCancel:()=>new Response('state=0&errorMessage=denied')}));

test('transient pre-write failures space out retries and issue payment only after fresh verification',async t=>{
  const sms=[],alimtalk=[];
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  await withProvider(async calls=>{
    const env=enableLifecycleNotices(fixture());
    const {data}=await create(env),first=await nextJob(env);
    const attempted=await done(env,first,{status:'review',retryableRead:true});
    assert.equal((await attempted.json()).status,'retrying');
    assert.equal((await getSync(env,data.code)).state,'pending');
    assert.equal(sms.length,0);
    const second=await nextJob(env);
    assert.equal(second.id,first.id);
    assert.notEqual(second.lease_token,first.lease_token);
    assert.equal((await done(env,first)).status,409);
    clock+=60000;
    assert.equal((await (await done(env,second,{status:'review',retryableRead:true})).json()).status,'retrying');
    assert.equal((await getBooking(env,data.code)).updated_at,kstTimestamp(clock));
    assert.equal(calls.length,0);
    clock+=59000;
    assert.equal(await nextJob(env),null);
    clock+=1000;
    const third=await nextJob(env);
    assert.equal(third.id,first.id);
    assert.equal(third.marker,first.marker);
    assert.equal((await done(env,third)).status,200);
    assert.equal((await done(env,third)).status,200);
    assert.equal(calls.filter(form=>form.get('cmd')==='payrequest').length,1);
    assert.equal(sms.length,1);
    assert.match(sms[0].get('msg'),/예약은 미확정/);
  },{sms,alimtalk});
});

test('pre-write timeouts stop in review at the retry limit without issuing or notifying payment',async t=>{
  let clock=Date.now();
  t.mock.method(Date,'now',()=>clock);
  await withProvider(async calls=>{
    const env=fixture(),{data}=await create(env);
    for(const [index,delay] of [0,0,60000,120000].entries()) {
      clock+=delay;
      const job=await nextJob(env);
      assert(job);
      const result=await (await done(env,job,{status:'review',retryableRead:true})).json();
      assert.equal(result.status,index===3?'review':'retrying');
    }
    assert.equal(await nextJob(env),null);
    assert.equal((await getSync(env,data.code)).state,'review');
    assert.equal(calls.length,0);
  });
});

test('a paid verification acknowledged near the freshness limit is retried instead of leaving the booking unconfirmed',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  await notify(env,code,'4');
  const verify=await nextJob(env);assert.equal(verify.action,'verify');
  // The browser observed the calendar 29 seconds ago; the acknowledgement itself
  // is accepted, but finalizing a few seconds later sees a stale proof.
  const realNow=Date.now;let shift=0;Date.now=()=>realNow()+shift;
  const originalBatch=env.DB.batch;
  env.DB.batch=async function(statements){const result=await originalBatch.call(this,statements);shift=3000;return result;};
  try {await done(env,verify,{proof:receipt(verify,{observed_at:realNow()-29000})});}
  finally {Date.now=realNow;env.DB.batch=originalBatch;}
  assert.equal((await getBooking(env,code)).payment_status,'paid_verifying');
  const retry=await nextJob(env);assert.ok(retry,'a fresh verification must be queued');assert.equal(retry.action,'verify');
  await done(env,retry);
  assert.equal((await getBooking(env,code)).status,'confirmed');
}));

test('maintenance re-queues a stalled paid verification so a paid booking is never left unconfirmed',async()=>withProvider(async()=>{
  const env=fixture(),{data}=await create(env),code=data.code;await done(env,await nextJob(env));
  await notify(env,code,'4');
  // Simulate a verification job lost after payment (e.g. acknowledgement failed).
  env.sqlite.prepare("UPDATE spacecloud_sync_jobs SET state='succeeded',updated_at=? WHERE booking_code=? AND action='verify'").run(Date.now()-5*60000,code);
  assert.equal((await getBooking(env,code)).payment_status,'paid_verifying');
  const response=await completeWorker({request:post('/api/internal/spacecloud-sync',{action:'maintenance'},env.SPACECLOUD_WORKER_TOKEN),env});
  assert.equal(response.status,200);
  const retry=await nextJob(env);assert.ok(retry,'maintenance must queue a fresh verification');assert.equal(retry.action,'verify');
  await done(env,retry);
  assert.equal((await getBooking(env,code)).status,'confirmed');
}));

test('a laptop chosen on the booking form is in the first invoice, customer notices and confirmed reservation',async()=>{
  const sms=[],alimtalk=[];
  await withProvider(async calls=>{
    const env=enableLifecycleNotices(fixture());
    const plain=await create(env,body({laptop:false,start_min:900,end_min:1020}));
    assert.equal((await getBooking(env,plain.data.code)).laptop_fee,0);
    env.sqlite.prepare('DELETE FROM spacecloud_sync_jobs').run();
    const receiptId='receipt-'+crypto.randomUUID(),noticesBefore=alimtalk.length;
    const {data,input}=await create(env,body({laptop:true,laptop_fee:1,amount:1,submissionId:receiptId}));
    const code=data.code,rent=calculateBookingAmount(input);
    assert.equal(data.amount,rent+LAPTOP_FEE);
    const stored=await getBooking(env,code);assert.equal(stored.laptop_fee,LAPTOP_FEE);assert.equal(stored.amount,rent+LAPTOP_FEE);
    assert.equal((await create(env,input)).data.duplicate,true);
    assert.equal((await create(env,{...input,laptop:false})).response.status,409);
    assert.deepEqual((await create(env,{receiptId})).data.schedule.options,['laptop']);
    assert.equal(alimtalk.length,noticesBefore+1);assert.match(alimtalk.at(-1).get('message_1'),/노트북 1대\(10,000원\) 포함/);
    await done(env,await nextJob(env));
    assert.equal(calls.length,1);assert.equal(calls[0].get('price'),String(rent+LAPTOP_FEE));assert.match(calls[0].get('goodname'),/노트북 1대/);
    const ready=sms.filter(form=>/결제 기한:/.test(form.get('msg')));
    assert.equal(ready.length,1);assert(ready[0].get('msg').includes((rent+LAPTOP_FEE).toLocaleString('ko-KR')));
    assert.equal(await (await notify(env,code,'4')).text(),'SUCCESS');
    await done(env,await nextJob(env));
    const row=env.sqlite.prepare('SELECT amount,memo FROM reservations WHERE code=?').get(code);
    assert.equal(row.amount,rent+LAPTOP_FEE);assert.match(row.memo,/노트북 1대/);
  },{sms,alimtalk});
});

test('the laptop choice must be a boolean and its displayed price matches the server fee',async()=>withProvider(async()=>{
  const env=fixture();
  for(const laptop of ['true',1,2,null]) {
    const {response,data}=await create(env,body({laptop}));assert.equal(response.status,400);assert.equal(data.field,'laptop');
  }
  const page=readFileSync(new URL('../booking.html',import.meta.url),'utf8'),config=readFileSync(new URL('../js/site-config.js',import.meta.url),'utf8');
  assert.match(page,new RegExp('name="laptop"[^]*?\\+'+LAPTOP_FEE.toLocaleString('ko-KR')+'원'));
  assert.equal(Number(config.match(/key: "laptop",[^}]*price: (\d+)/)[1]),LAPTOP_FEE);
}));
