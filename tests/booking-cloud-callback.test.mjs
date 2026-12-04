import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {applyBookingPayment,getBooking,kstTimestamp,prepareBookings} from '../functions/_lib/booking.js';
import {cancelBookingRequest,startSynchronizedBooking} from '../functions/_lib/booking-checkout.js';
import {claimSyncJob,enqueueSync,finishSyncJob} from '../functions/_lib/booking-spacecloud-sync.js';
import {onRequestPost as complete} from '../functions/api/internal/spacecloud-sync.js';

const origin='https://example.test',code='B-CALLBACK-TEST';
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>sqlite.close());
  let batchTail=Promise.resolve(),adminReconciliations=0;
  const DB={
    prepare(sql){
      let args=[];
      const query={bind(...values){args=values;return query;},async first(){return sqlite.prepare(sql).get(...args)||null;},
        async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){
          if(sql.startsWith('UPDATE spacecloud_admin_links AS l SET desired=0'))adminReconciliations++;
          return {meta:sqlite.prepare(sql).run(...args)};
        }};
      return query;
    },
    batch(statements){
      const task=batchTail.then(async()=>{
        sqlite.exec('BEGIN');
        try {const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results;}
        catch(error){sqlite.exec('ROLLBACK');throw error;}
      });
      batchTail=task.catch(()=>{});
      return task;
    }
  };
  const env={DB,SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'fixture-worker-token-at-least-thirty-two-characters',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'fixture-admin-token-at-least-thirty-two-characters',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'fixture-merchant',PAYAPP_LINK_KEY:'fixture-key',PAYAPP_LINK_VALUE:'fixture-value',
    PAYAPP_REQUEST_KEY:'fixture-request-key',PAYAPP_SITE_URL:origin};
  await prepareBookings(env);
  const date=kstTimestamp(Date.now()+14*86400000).slice(0,10);
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,consent,notice_version)
    VALUES(?,?,'fixture','r3',?,810,960,2,'Fixture','01012345678','meeting',37500,1,'fixture')`).run(code,code,date);
  await startSynchronizedBooking(env,await getBooking(env,code));
  const log=[],providerCalls=[],hooks={};
  t.mock.method(console,'error',(...values)=>log.push(values.join(' ')));
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url)==='https://runner.example.workers.dev/status'){
      await hooks.admission?.();
      const day=new Date().toISOString().slice(0,10);
      return Response.json({ok:true,enabled:true,allow_writes:true,login_saved:true,public_login_saved:true,runner:{busy:true,review:false},
        budget:{utc_day:day,utc_month:day.slice(0,7),daily_limit_ms:2700000,daily_reserved_ms:0,monthly_limit_ms:7200000,monthly_reserved_ms:0,
          rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
    }
    assert.equal(String(url),'https://api.payapp.kr/oapi/v2');
    const fields=new URLSearchParams(options.body);
    assert.equal(fields.get('cmd'),'payrequest');
    providerCalls.push(fields);
    await hooks.provider?.();
    return new Response('state=1&mul_no=123456&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-payment');
  });
  const payapp=()=>sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(code);
  const savedJob=job=>sqlite.prepare('SELECT state,updated_at,result_json FROM spacecloud_sync_jobs WHERE id=?').get(job.id);
  return {env,sqlite,log,providerCalls,hooks,payapp,savedJob,adminReconciliations:()=>adminReconciliations};
}

const resultFor=(job,fields={})=>({action:'complete',job_id:job.id,lease_token:job.lease_token,status:'succeeded',
  receipt:{...job,verified_blocked:true,no_conflicts:true,observed_at:Date.now(),...fields}});
const callback=(env,body,waitUntil)=>complete({env,waitUntil,request:new Request(origin+'/api/internal/spacecloud-sync',{method:'POST',
  headers:{authorization:'Bearer '+env.SPACECLOUD_WORKER_TOKEN,'content-type':'application/json'},body:JSON.stringify(body)})});

for(const action of ['block','verify'])test(`unpaid ${action} completion acknowledges the durable hold before PayApp responds and replay issues once`,{timeout:4000},async t=>{
  const f=await fixture(t);
  if(action==='verify'){
    const original=await claimSyncJob(f.env);
    await finishSyncJob(f.env,resultFor(original));
    await enqueueSync(f.env,await getBooking(f.env,code),'verify');
  }
  const entered=Promise.withResolvers(),proceed=Promise.withResolvers(),background=[];
  t.after(()=>proceed.resolve());
  f.hooks.provider=()=>{entered.resolve();return proceed.promise;};
  const job=await claimSyncJob(f.env),body=resultFor(job);
  assert.equal(job.action,action);
  assert.deepEqual([job.start_min,job.end_min],[780,960]);
  const response=await callback(f.env,body,task=>background.push(task));
  assert.equal(response.status,200);
  assert.equal((await response.json()).state,'blocked');
  assert.equal(f.savedJob(job).state,'succeeded');
  assert.equal(f.adminReconciliations(),0,'first-invoice ACK does not wait for unrelated admin reconciliation');
  await entered.promise;
  assert.equal((await getBooking(f.env,code)).payment_status,'creating');
  assert.equal(f.payapp().pay_url,null);
  const replay=await callback(f.env,body,task=>background.push(task));
  assert.equal(replay.status,200);
  assert.equal((await replay.json()).already,true);
  proceed.resolve();
  await Promise.all(background);
  assert(f.adminReconciliations()>0,'background first-invoice processing still reconciles admin reservations');
  assert.equal(f.providerCalls.length,1);
  assert.equal(f.providerCalls[0].get('price'),'37500');
  assert.equal((await getBooking(f.env,code)).payment_status,'pending');
  assert.match(f.payapp().pay_url,/^https:\/\/payapp\.kr\//);
});

test('a failed deferred admission keeps the completed proof and stores only the safe failure code',async t=>{
  const f=await fixture(t),background=[];
  f.hooks.admission=()=>{throw new Error('private +82-10-1234-5678 test-secret');};
  const job=await claimSyncJob(f.env);
  const response=await callback(f.env,resultFor(job),task=>background.push(task));
  assert.equal(response.status,200);
  assert.equal((await response.json()).state,'blocked');
  const before=f.savedJob(job);
  await Promise.all(background);
  const after=f.savedJob(job),diagnostic=JSON.parse(after.result_json);
  assert.equal(diagnostic.status,'succeeded');
  assert.equal(diagnostic.first_invoice_error,'cloud-admission-unavailable');
  assert.equal(typeof diagnostic.first_invoice_error_at,'number');
  assert.equal(after.updated_at,before.updated_at,'diagnostic does not replace the proof completion timestamp');
  assert.doesNotMatch(after.result_json+f.log.join(' '),/1234-5678|test-secret/);
  assert.equal((await getBooking(f.env,code)).payment_status,'sync_pending');
  assert.equal(f.providerCalls.length,0);
});

test('release and verification of a paid reservation still settle before acknowledging with waitUntil',async t=>{
  await t.test('release',async t=>{
    const f=await fixture(t),background=[];
    await finishSyncJob(f.env,resultFor(await claimSyncJob(f.env)));
    await cancelBookingRequest(f.env,await getBooking(f.env,code));
    const job=await claimSyncJob(f.env);
    assert.equal(job.action,'release');
    const response=await callback(f.env,resultFor(job,{verified_released:true}),task=>background.push(task));
    assert.equal(response.status,200);
    assert.equal((await response.json()).state,'released');
    assert.equal((await getBooking(f.env,code)).status,'cancelled');
    assert.equal(f.providerCalls.length,0);
    await Promise.all(background);
  });
  await t.test('paid verification',async t=>{
    const f=await fixture(t),background=[];
    // The no-waitUntil callback also retains synchronous direct semantics.
    const initial=await callback(f.env,resultFor(await claimSyncJob(f.env)));
    assert.equal(initial.status,200);
    assert.equal((await getBooking(f.env,code)).payment_status,'pending');
    const paidAt=kstTimestamp();
    f.sqlite.prepare("UPDATE booking_payapp_requests SET status='paid',paid_at=? WHERE code=?").run(paidAt,code);
    const payment=await applyBookingPayment(f.env,{code,id:'123456',state:'paid',paid_at:paidAt});
    assert.equal(payment.pending,true);
    const job=await claimSyncJob(f.env);
    assert.equal(job.action,'verify');
    const response=await callback(f.env,resultFor(job),task=>background.push(task));
    assert.equal(response.status,200);
    assert.equal((await getBooking(f.env,code)).status,'confirmed');
    assert.equal(f.sqlite.prepare('SELECT pay_status FROM reservations WHERE code=?').get(code).pay_status,'paid');
    assert.equal(f.providerCalls.length,1);
    await Promise.all(background);
  });
});
