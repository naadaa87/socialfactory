import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,getBooking,kstTimestamp} from '../functions/_lib/booking.js';
import {recoverCompletedBookingSync,onSyncCompleted} from '../functions/_lib/booking-checkout.js';
import {claimSyncJob,finishSyncJob,bookingSegments} from '../functions/_lib/booking-spacecloud-sync.js';
import {onRequestPost as maintenance} from '../functions/api/internal/spacecloud-sync.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';

const now=Date.parse('2026-12-04T18:00:00+09:00'),code='B-COMPLETED-RECOVERY';
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  t.mock.method(Date,'now',()=>now);let tail=Promise.resolve();const hooks={},calls=[],logs=[];
  t.mock.method(console,'error',(...args)=>logs.push(args.join(' ')));
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){await hooks.beforeRun?.(sql,args);return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    batch(statements){const task=tail.then(async()=>{sqlite.exec('BEGIN');try{const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'test-worker-token-more-than-thirty-two-characters',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'test-admin-token-more-than-thirty-two-characters',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-merchant',PAYAPP_LINK_KEY:'test-key',PAYAPP_LINK_VALUE:'test-value',PAYAPP_REQUEST_KEY:'test-request',PAYAPP_SITE_URL:'https://example.test'};
  await prepareBookings(env);
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(String(url)==='https://runner.example.workers.dev/status') {
      await hooks.onAdmission?.();return Response.json({ok:true,enabled:true,allow_writes:true,login_saved:hooks.ready!==false,public_login_saved:true,
        runner:{busy:false,review:false},budget:{utc_day:'2026-12-04',utc_month:'2026-12',daily_limit_ms:2700000,daily_reserved_ms:0,
          monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
    }
    assert.equal(String(url),'https://api.payapp.kr/oapi/v2');const fields=new URLSearchParams(options.body);assert.equal(fields.get('cmd'),'payrequest');
    calls.push(fields);return new Response('state=1&mul_no='+String(123456+calls.length)+'&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-payment');
  });
  const seed=({id=code,day='2026-12-22',age=2,proofAge=1000}={})=>{
    const timestamp=kstTimestamp(now-age*60000),created=now-(age+1)*60000,observed=now-proofAge;
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,
      requests,options_json,amount,consent,notice_version,payment_status,created_at,updated_at,memo)
      VALUES(?,?,'test','awaiting_payment','r2',?,600,1080,40,'테스트','01012345678','meeting','마이크 2대 요청','["microphone"]',220000,1,'test','sync_pending',?,?,'보존할 메모')`)
      .run(id,id,day,timestamp,timestamp);
    const scope={code:id,room:'r2',date:day,start_min:600,end_min:1080};
    const proof={...scope,marker:'SFWEB:'+id,segments:bookingSegments(scope),no_conflicts:true,verified_blocked:true,observed_at:observed,job_created_at:created};
    sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,receipt_json,verified_at,created_at,updated_at)
      VALUES(?,'r2',?,600,1080,?,'private-access-token','blocked',?,?,?,?)`).run(id,day,'SFWEB:'+id,JSON.stringify(proof),observed,created,observed);
    sqlite.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,attempts,created_at,updated_at)
      VALUES(?,?,'r2','block','succeeded',1,?,?)`).run('completed-'+id,id,created,observed);
  };
  const snapshot=()=>({bookings:sqlite.prepare('SELECT * FROM booking_requests ORDER BY code').all(),holds:sqlite.prepare('SELECT * FROM spacecloud_blocks ORDER BY code').all(),
    jobs:sqlite.prepare('SELECT * FROM spacecloud_sync_jobs ORDER BY id').all(),payments:sqlite.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all(),reservations:sqlite.prepare('SELECT * FROM reservations ORDER BY code').all()});
  const addPayment=(status='creating')=>sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status)
    VALUES(?,'room','test',220000,'private-provider-token',?)`).run(code,status);
  return {env,sqlite,hooks,calls,logs,seed,snapshot,addPayment};
}

test('a lost follow-up after a durable successful block resumes exactly one first invoice, including concurrent maintenance',async t=>{
  const f=await fixture(t);f.seed();const original=f.snapshot();
  const results=await Promise.all([recoverCompletedBookingSync(f.env),recoverCompletedBookingSync(f.env)]);
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].get('price'),'220000');
  assert(results.some(result=>result.resumed===1));assert.equal((await recoverCompletedBookingSync(f.env)).checked,0);
  const current=f.snapshot();assert.equal(current.bookings[0].payment_status,'pending');assert.equal(current.bookings[0].payment_expires_at,'2026-12-04 19:00:00');
  for(const field of ['requests','options_json','amount','memo','payment_link_mode'])assert.equal(current.bookings[0][field],original.bookings[0][field]);
  assert.deepEqual(current.holds,original.holds);assert.deepEqual(current.jobs,original.jobs);assert.equal(current.reservations.length,0);
});

test('stale successful proof queues one verification without extending the original window or issuing until a fresh worker completion',async t=>{
  const f=await fixture(t);f.seed({proofAge:61000});const before=f.snapshot();
  const results=await Promise.all([recoverCompletedBookingSync(f.env),recoverCompletedBookingSync(f.env)]);
  assert.equal(results.reduce((sum,result)=>sum+result.verifying,0),1);assert.equal(f.calls.length,0);
  assert.deepEqual(f.snapshot().bookings,before.bookings);assert.equal(f.snapshot().holds[0].verified_at,null);
  assert.equal(f.snapshot().jobs.filter(job=>job.state==='queued'&&job.action==='verify').length,1);
  assert.equal((await recoverCompletedBookingSync(f.env)).checked,0);
  const job=await claimSyncJob(f.env);assert.equal(job.action,'verify');
  await finishSyncJob(f.env,{job_id:job.id,lease_token:job.lease_token,status:'succeeded',receipt:{...job,segments:job.segments,
    no_conflicts:true,verified_blocked:true,observed_at:now}});
  await onSyncCompleted(f.env,code);assert.equal(f.calls.length,1);assert.equal((await getBooking(f.env,code)).payment_status,'pending');
});

test('any provider claim, even an uncertain creating row, excludes automatic issuance',async t=>{
  for(const status of ['creating','requested','pending','paid','review','failed','cancelled','partial_refund'])await t.test(status,async t=>{
    const f=await fixture(t);f.seed();f.addPayment(status);const before=f.snapshot();assert.equal((await recoverCompletedBookingSync(f.env)).checked,0);
    assert.equal(f.calls.length,0);assert.deepEqual(f.snapshot(),before);
  });
});

test('a successful recheck that finishes after the original preparation window cannot issue a first invoice',async t=>{
  const f=await fixture(t);f.seed({proofAge:61000});
  f.sqlite.exec("UPDATE booking_requests SET updated_at='2026-12-04 17:45:01'");
  assert.equal((await recoverCompletedBookingSync(f.env)).verifying,1);
  const job=await claimSyncJob(f.env);assert.equal(job.action,'verify');
  Date.now.mock.mockImplementation(()=>now+2000);
  await finishSyncJob(f.env,{job_id:job.id,lease_token:job.lease_token,status:'succeeded',receipt:{...job,segments:job.segments,
    no_conflicts:true,verified_blocked:true,observed_at:Date.now()}});
  await onSyncCompleted(f.env,code);
  assert.equal(f.calls.length,0);assert.equal((await getBooking(f.env,code)).payment_status,'sync_pending');
});

test('expired windows, money, cancellation, uncertain history and missing or malformed completion evidence remain unchanged',async t=>{
  for(const sql of [
    "UPDATE booking_requests SET updated_at='2026-12-04 17:45:00'","UPDATE booking_requests SET payment_expires_at='2026-12-04 17:59:59'",
    "UPDATE booking_requests SET date='2026-12-03'","UPDATE booking_requests SET payment_status='creating'","UPDATE booking_requests SET payment_status='paid_verifying',paid_at='2026-12-04 17:00:00'",
    "UPDATE booking_requests SET status='cancelled',payment_status='cancelled'","UPDATE booking_requests SET payment_id='123'",
    "UPDATE booking_requests SET payment_url='https://example.test/old'",'UPDATE booking_requests SET refund_amount=1',
    "UPDATE booking_requests SET expiry_requested_at='2026-12-04 17:00:00'","UPDATE spacecloud_blocks SET state='review'",
    'UPDATE spacecloud_blocks SET cancel_requested=1','UPDATE spacecloud_blocks SET verified_at=1',
    `UPDATE spacecloud_blocks SET verified_at=${now+1}`,
    "UPDATE spacecloud_blocks SET receipt_json='not-json'","UPDATE spacecloud_blocks SET receipt_json=json_set(receipt_json,'$.segments',json('[]'))",
    "UPDATE spacecloud_blocks SET receipt_json=json_set(receipt_json,'$.observed_at',0)",
    "UPDATE spacecloud_blocks SET receipt_json=json_set(receipt_json,'$.job_created_at',1)",
    "UPDATE spacecloud_blocks SET receipt_json=json_set(receipt_json,'$.room','r1')",
    "UPDATE spacecloud_sync_jobs SET state='review'","UPDATE spacecloud_sync_jobs SET action='verify'",
    `INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,attempts,created_at,updated_at) VALUES('uncertain','${code}','r2','verify','leased',1,1,1)`,
    `INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at) VALUES('release','${code}','r2','release','cancelled',1,1)`,
    `INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES('123','${code}',1)`
  ])await t.test(sql,async t=>{
    const f=await fixture(t);f.seed();f.sqlite.exec(sql);const before=f.snapshot();await recoverCompletedBookingSync(f.env);
    assert.equal(f.calls.length,0);assert.deepEqual(f.snapshot(),before);
  });
});

test('a current paid, cancel, amount, provider or proof change after discovery wins before the provider claim',async t=>{
  for(const sql of ["UPDATE booking_requests SET status='cancelled',payment_status='cancelled'",
    "UPDATE booking_requests SET payment_status='paid_verifying',paid_at='2026-12-04 17:59:00'",'UPDATE booking_requests SET amount=230000',
    'UPDATE spacecloud_blocks SET cancel_requested=1',"UPDATE spacecloud_blocks SET state='review'",`UPDATE spacecloud_blocks SET verified_at=${now-31000}`,
    `INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status) VALUES('${code}','room','test',220000,'private','creating')`,
    `INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at) VALUES('release','${code}','r2','release','queued',1,1)`
  ])await t.test(sql,async t=>{
    const f=await fixture(t);f.seed();let changed=false;f.hooks.onAdmission=()=>{if(!changed){changed=true;f.sqlite.exec(sql);}};
    await recoverCompletedBookingSync(f.env);assert.equal(changed,true);assert.equal(f.calls.length,0);
    assert.notEqual(f.snapshot().bookings[0].payment_status,'creating','no recovery claim may overwrite the winning change');
  });
});

test('recovery is bounded to five, isolates each failure, and never logs raw database or provider prose',async t=>{
  const f=await fixture(t);for(let i=1;i<=7;i++)f.seed({id:'B-COMPLETED-000'+i,day:'2026-12-'+(10+i),proofAge:i===1?1000:61000});
  f.sqlite.exec(`CREATE TRIGGER fail_recovery BEFORE UPDATE ON booking_requests WHEN NEW.code='B-COMPLETED-0001' AND NEW.payment_status='creating'
    BEGIN SELECT RAISE(ABORT,'private-phone-01012345678 secret-token'); END`);
  const result=await recoverCompletedBookingSync(f.env);assert.equal(result.checked,5);assert.equal(result.failed,1);assert.equal(result.verifying,4);assert.equal(f.calls.length,0);
  assert.doesNotMatch(f.logs.join(' '),/01012345678|secret-token/);assert.equal(f.snapshot().payments.length,0);
});

test('at most one first-invoice attempt runs per pass, even when all five selected completions are fresh',async t=>{
  const f=await fixture(t);for(let i=1;i<=6;i++)f.seed({id:'B-COMPLETED-000'+i,day:'2026-12-'+(10+i)});
  const result=await recoverCompletedBookingSync(f.env);assert.equal(result.checked,5);assert.equal(result.resumed,1);assert.equal(result.skipped,4);
  assert.equal(f.calls.length,1);assert.equal(f.snapshot().payments.length,1);
});

test('admission failure retains both fresh and stale completed states without any new job or provider request',async t=>{
  for(const proofAge of [1000,61000])await t.test(String(proofAge),async t=>{
    const f=await fixture(t);f.seed({proofAge});f.hooks.ready=false;const before=f.snapshot();assert.equal((await recoverCompletedBookingSync(f.env)).failed,1);
    assert.deepEqual(f.snapshot(),before);assert.equal(f.calls.length,0);
  });
});

test('a disabled merchant keeps the completed hold without a provider request or a release',async t=>{
  const f=await fixture(t);f.seed();f.env.PAYAPP_ENABLED='0';const before=f.snapshot();
  assert.equal((await recoverCompletedBookingSync(f.env)).checked,0);
  assert.deepEqual(f.snapshot(),before);
});

test('maintenance invokes completed recovery while accepted customer receipts remain intact',async t=>{
  const f=await fixture(t);f.seed();await ensureBookingNotifications(f.env);
  f.sqlite.prepare("INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,message_id) VALUES(?,'received',0,'customer','5678','accepted','original-receipt')").run(code);
  const notice=f.sqlite.prepare('SELECT * FROM booking_notifications').all();
  const run=()=>maintenance({env:f.env,request:new Request('https://example.test/api/internal/spacecloud-sync',{method:'POST',
    headers:{authorization:'Bearer '+f.env.SPACECLOUD_WORKER_TOKEN,'content-type':'application/json'},body:JSON.stringify({action:'maintenance'})})});
  const response=await run();assert.equal(response.status,200);assert.equal((await response.json()).completed_sync.resumed,1);
  await run();assert.equal(f.calls.length,1);assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_notifications').all(),notice);
});

test('Pages maintenance returns while the provider follow-up is still in progress',async t=>{
  const f=await fixture(t);f.seed();const pending=[];
  let reachAdmission,releaseAdmission;
  const entered=new Promise(resolve=>reachAdmission=resolve),resume=new Promise(resolve=>releaseAdmission=resolve);
  f.hooks.onAdmission=async()=>{reachAdmission();await resume;};
  const response=await maintenance({env:f.env,request:new Request('https://example.test/api/internal/spacecloud-sync',{method:'POST',
    headers:{authorization:'Bearer '+f.env.SPACECLOUD_WORKER_TOKEN,'content-type':'application/json'},body:JSON.stringify({action:'maintenance'})}),
    waitUntil:work=>pending.push(work)});
  assert.equal(response.status,200);assert.deepEqual((await response.json()).completed_sync,{scheduled:true});
  await entered;assert.equal(f.calls.length,0);releaseAdmission();await Promise.all(pending);
  assert.equal(f.calls.length,1);
});
