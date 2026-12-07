import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,getBooking,kstTimestamp} from '../functions/_lib/booking.js';
import {recoverCompletedBookingSync,onSyncCompleted,cancelBookingRequest,sweepUnpaidBookings} from '../functions/_lib/booking-checkout.js';
import {claimSyncJob,finishSyncJob,bookingSegments} from '../functions/_lib/booking-spacecloud-sync.js';
import {onRequestPost as maintenance} from '../functions/api/internal/spacecloud-sync.js';
import {onRequestGet as paymentStatus,onRequestPost as startCheckout} from '../functions/api/booking/payment-status.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';

const now=Date.parse('2026-12-04T18:00:00+09:00'),code='B-COMPLETED-RECOVERY';
const liveClock=Date.now;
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
        runner:{busy:false,review:false},budget:{utc_day:new Date(Date.now()).toISOString().slice(0,10),utc_month:new Date(Date.now()).toISOString().slice(0,7),daily_limit_ms:2700000,daily_reserved_ms:0,
          monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
    }
    if(String(url)==='https://runner.example.workers.dev/checkout-verify') {
      return Response.json({ok:true,receipt:await hooks.onCheckoutRead?.(JSON.parse(options.body)) || null});
    }
    if(String(url)==='https://runner.example.workers.dev/run')return Response.json({ok:true,scheduled:true},{status:202});
    assert.equal(String(url),'https://api.payapp.kr/oapi/v2');const fields=new URLSearchParams(options.body);
    calls.push(fields);
    if(hooks.onPayappRequest)return hooks.onPayappRequest(fields);
    assert.equal(fields.get('cmd'),'payrequest');
    return new Response('state=1&mul_no='+String(123456+calls.length)+'&payurl=https%3A%2F%2Fpayapp.kr%2Ftest-payment');
  });
  const seed=({id=code,day='2026-12-22',age=2,proofAge=1000,start=600,end=1080,amount=220000}={})=>{
    const clock=Date.now();
    const timestamp=kstTimestamp(clock-age*60000),created=clock-(age+1)*60000,observed=clock-proofAge;
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,
      requests,options_json,amount,consent,notice_version,payment_status,created_at,updated_at,memo)
      VALUES(?,?,'test','awaiting_payment','r2',?,?,?,40,'테스트','01012345678','meeting','마이크 2대 요청','["microphone"]',?,1,'test','sync_pending',?,?,'보존할 메모')`)
      .run(id,id,day,start,end,amount,timestamp,timestamp);
    const scope={code:id,room:'r2',date:day,start_min:Math.floor(start/60)*60,end_min:Math.ceil(end/60)*60};
    const proof={...scope,marker:'SFWEB:'+id,segments:bookingSegments(scope),no_conflicts:true,verified_blocked:true,observed_at:observed,job_created_at:created};
    sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,receipt_json,verified_at,created_at,updated_at)
      VALUES(?,'r2',?,?,?,?, 'private-access-token','blocked',?,?,?,?)`)
      .run(id,day,scope.start_min,scope.end_min,'SFWEB:'+id,JSON.stringify(proof),observed,created,observed);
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

const customerStatus=env=>paymentStatus({env,request:new Request(`https://example.test/api/booking/payment-status?code=${code}&t=private-access-token`)});
const customerCheckout=(env,body={},origin='https://example.test')=>startCheckout({env,request:new Request('https://example.test/api/booking/payment-status',{
  method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({code,t:'private-access-token',consent:true,...body})})});
const inlineProof=scope=>({...scope,segments:bookingSegments(scope),observed_at:Date.now(),verified_blocked:true,no_conflicts:true});

async function interruptInvoiceLink(f) {
  let interrupted=false;
  f.hooks.beforeRun=sql=>{
    if(!interrupted && sql.includes('SET payment_id=?3,payment_url=?4')) {
      interrupted=true;
      throw new Error('one-shot local booking write failure');
    }
  };
  assert.equal((await recoverCompletedBookingSync(f.env)).failed,1);
  const stored=f.snapshot();
  assert.equal(stored.bookings[0].payment_status,'creating');
  assert.equal(stored.bookings[0].payment_url,null);
  assert.equal(stored.payments[0].status,'requested');
  assert.equal(f.calls.length,1);
  f.hooks.beforeRun=null;
  return stored;
}

test('maintenance links the same durable PayApp invoice after its booking write fails',async t=>{
  const f=await fixture(t);
  Date.now.mock.mockImplementation(liveClock);
  f.seed({day:kstTimestamp(liveClock()+7*86400000).slice(0,10),start:810,end:960,amount:37500});
  const stored=await interruptInvoiceLink(f);
  const first=await maintenance({env:f.env,request:new Request('https://example.test/api/internal/spacecloud-sync',{method:'POST',
    headers:{authorization:'Bearer '+f.env.SPACECLOUD_WORKER_TOKEN,'content-type':'application/json'},body:JSON.stringify({action:'maintenance'})})});
  assert.equal(first.status,200);
  assert.equal((await first.json()).completed_sync.relinked,1);
  assert.equal((await recoverCompletedBookingSync(f.env)).relinked,0);
  const recovered=f.snapshot();
  assert.equal(recovered.bookings[0].payment_status,'pending');
  assert.equal(recovered.bookings[0].payment_id,stored.payments[0].mul_no);
  assert.equal(recovered.bookings[0].payment_expires_at,stored.bookings[0].payment_expires_at);
  assert.equal(recovered.bookings[0].payment_url,
    'https://example.test/booking-status?code='+code+'&t='+stored.payments[0].token);
  assert.deepEqual(recovered.payments,stored.payments);
  assert.deepEqual(recovered.holds,stored.holds);
  assert.deepEqual(recovered.reservations,[]);

  f.sqlite.prepare('UPDATE spacecloud_blocks SET verified_at=?').run(Date.now()-61000);
  const pending=await customerCheckout(f.env);
  assert.equal(pending.status,202);
  assert.equal((await pending.json()).url,undefined);
  f.hooks.onCheckoutRead=scope=>inlineProof(scope);
  const opened=await customerCheckout(f.env);
  assert.equal(opened.status,200);
  assert.deepEqual(await opened.json(),{ok:true,url:stored.payments[0].pay_url});
  assert.equal(f.calls.length,1);
});

test('a valid customer receipt can repair a legacy interrupted write or pending callback before the next maintenance run',async t=>{
  const legacyStates=[
    "payment_status='review',memo='결제요청 결과 확인 필요. 외부 시간 확보 유지.'",
    "payment_status='pending',payment_id='123457'"
  ];
  for(const state of legacyStates)await t.test(state,async t=>{
    const f=await fixture(t);f.seed();const stored=await interruptInvoiceLink(f);
    f.sqlite.exec(`UPDATE booking_requests SET ${state}`);
    const denied=await paymentStatus({env:f.env,request:new Request('https://example.test/api/booking/payment-status?code='+code+'&t=wrong-token')});
    assert.equal(denied.status,404);
    assert.equal(f.snapshot().bookings[0].payment_url,null);
    const response=await customerStatus(f.env);
    assert.equal(response.status,200);
    assert.equal((await response.json()).can_start_payment,true);
    const recovered=f.snapshot();
    assert.equal(recovered.bookings[0].payment_id,stored.payments[0].mul_no);
    assert.equal(recovered.bookings[0].payment_status,'pending');
    assert.deepEqual(recovered.payments,stored.payments);
    assert.equal(f.calls.length,1);
  });
});

test('issued invoice recovery respects current money, merchant, scope, expiry, replacement and cancellation state',async t=>{
  const changes=[
    "UPDATE booking_requests SET payment_status='review',memo='별도 환불 확인 필요'",
    "UPDATE booking_requests SET payment_status='paid_verifying',paid_at='2026-12-04 17:59:00'",
    "UPDATE booking_requests SET payment_expires_at='2026-12-04 17:59:00'",
    "UPDATE booking_requests SET expiry_requested_at='2026-12-04 17:59:00'",
    "UPDATE booking_requests SET payment_id='777'",
    'UPDATE booking_requests SET amount=12345',
    'UPDATE spacecloud_blocks SET cancel_requested=1',
    "UPDATE spacecloud_blocks SET room='r3'",
    "UPDATE spacecloud_blocks SET marker='SFWEB:other'",
    "UPDATE booking_payapp_requests SET status='review'",
    "UPDATE booking_payapp_requests SET pay_url='https://payapp.kr.example.test/invalid'",
    "UPDATE booking_payapp_requests SET replaced_for='other-booking'",
    `INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,replaced_for)
      VALUES('VOID-1000','room','old',210000,'old-token','1000','review','${code}')`,
    `INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at)
      VALUES('release','${code}','r2','release','queued',1,1)`
  ];
  for(const sql of changes)await t.test(sql,async t=>{
    const f=await fixture(t);f.seed();await interruptInvoiceLink(f);
    f.sqlite.exec(sql);
    const before=f.snapshot();
    assert.equal((await recoverCompletedBookingSync(f.env)).relinked,0);
    await customerStatus(f.env);
    assert.deepEqual(f.snapshot(),before);
    assert.equal(f.calls.length,1);
  });
});

test('an issued invoice is left untouched when its original merchant credentials do not match',async t=>{
  const f=await fixture(t);f.seed();const stored=await interruptInvoiceLink(f);
  f.env.PAYAPP_USERID='new-merchant';
  assert.equal((await recoverCompletedBookingSync(f.env)).relinked,0);
  assert.equal((await(await customerStatus(f.env)).json()).can_start_payment,false);
  assert.deepEqual(f.snapshot(),stored);
  assert.equal(f.calls.length,1);
});

function interruptFirstReleaseWrite(f) {
  let interrupted=false;
  f.hooks.beforeRun=sql=>{
    if(!interrupted && sql.includes('UPDATE spacecloud_blocks SET cancel_requested=1')) {
      interrupted=true;
      throw new Error('one-shot release enqueue failure');
    }
  };
  return ()=>assert.equal(interrupted,true);
}

async function seedRejectedInvoiceWithInterruptedRelease(f) {
  f.seed();
  f.hooks.onPayappRequest=fields=>{
    assert.equal(fields.get('cmd'),'payrequest');
    return new Response('state=0&errno=30051');
  };
  const wasInterrupted=interruptFirstReleaseWrite(f);
  assert.equal((await recoverCompletedBookingSync(f.env)).failed,1);
  wasInterrupted();
  f.hooks.beforeRun=null;
  const stored=f.snapshot();
  assert.equal(stored.bookings[0].payment_status,'releasing');
  assert.equal(stored.holds[0].cancel_requested,0);
  assert.equal(stored.holds[0].state,'blocked');
  assert.equal(stored.payments[0].status,'failed');
  assert.equal(stored.jobs.some(job=>job.action==='release'),false);
  return stored;
}

test('maintenance finishes an interrupted release after a definite PayApp rejection',async t=>{
  const f=await fixture(t);const stored=await seedRejectedInvoiceWithInterruptedRelease(f);
  const run=()=>maintenance({env:f.env,request:new Request('https://example.test/api/internal/spacecloud-sync',{method:'POST',
    headers:{authorization:'Bearer '+f.env.SPACECLOUD_WORKER_TOKEN,'content-type':'application/json'},body:JSON.stringify({action:'maintenance'})})});
  const responses=await Promise.all([run(),run()]);
  assert(responses.every(response=>response.status===200));
  const queued=f.snapshot();
  assert.equal(queued.jobs.filter(job=>job.action==='release').length,1);
  assert.equal(queued.holds[0].state,'releasing');
  assert.equal(queued.holds[0].cancel_requested,1);
  assert.deepEqual(queued.payments,stored.payments);
  assert.equal(f.calls.length,1);

  const job=await claimSyncJob(f.env);
  assert.equal(job.action,'release');
  for(const field of ['code','room','date','start_min','end_min','marker'])assert.equal(job[field],stored.holds[0][field]);
  await finishSyncJob(f.env,{job_id:job.id,lease_token:job.lease_token,status:'succeeded',receipt:{...job,verified_released:true}});
  await onSyncCompleted(f.env,code);
  assert.equal((await getBooking(f.env,code)).status,'cancelled');
  assert.equal(f.snapshot().holds[0].state,'released');
});

test('recovery preserves expiry intent after the existing invoice is cancelled and also handles bookings with no invoice',async t=>{
  for(const hasInvoice of [true,false])await t.test(String(hasInvoice),async t=>{
    const f=await fixture(t);f.seed();
    if(hasInvoice) {
      assert.equal((await recoverCompletedBookingSync(f.env)).resumed,1);
      f.hooks.onPayappRequest=fields=>{
        assert.equal(fields.get('cmd'),'paycancel');
        assert.equal(fields.get('cancelmode'),'ready');
        return new Response('state=1');
      };
    }
    f.sqlite.exec(hasInvoice?"UPDATE booking_requests SET payment_expires_at='2026-12-04 17:59:00'":
      "UPDATE booking_requests SET updated_at='2026-12-04 17:40:00'");
    const wasInterrupted=interruptFirstReleaseWrite(f);
    await assert.rejects(cancelBookingRequest(f.env,await getBooking(f.env,code),{expired:true}),/one-shot release enqueue failure/);
    wasInterrupted();
    f.hooks.beforeRun=null;
    const stored=f.snapshot();
    assert.equal(stored.bookings[0].expiry_requested_at,kstTimestamp(now));
    assert.equal(stored.payments[0]?.status,hasInvoice?'cancelled':undefined);
    await sweepUnpaidBookings(f.env);
    const job=await claimSyncJob(f.env);
    assert.equal(job.action,'release');
    await finishSyncJob(f.env,{job_id:job.id,lease_token:job.lease_token,status:'succeeded',receipt:{...job,verified_released:true}});
    await onSyncCompleted(f.env,code);
    assert.equal((await getBooking(f.env,code)).status,'expired');
    assert.equal(f.calls.length,hasInvoice?2:0);
  });
});

test('release recovery excludes uncertain payment, changed hold, or prior release, and rechecks at queue insertion',async t=>{
  const disallowed=[
    "UPDATE booking_payapp_requests SET status='review'",
    "UPDATE booking_payapp_requests SET status='failed',failure='PAYAPP_UNCERTAIN'",
    "UPDATE booking_payapp_requests SET status='paid',paid_at='2026-12-04 18:00:00'",
    'UPDATE booking_payapp_requests SET refund_amount=1',
    "UPDATE spacecloud_blocks SET marker='SFWEB:wrong'",
    'UPDATE spacecloud_blocks SET cancel_requested=1',
    `INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at)
      VALUES('previous-release','${code}','r2','release','review',1,1)`
  ];
  for(const sql of disallowed)await t.test(sql,async t=>{
    const f=await fixture(t);await seedRejectedInvoiceWithInterruptedRelease(f);
    f.sqlite.exec(sql);const before=f.snapshot();
    await sweepUnpaidBookings(f.env);
    assert.deepEqual(f.snapshot(),before);
    assert.equal(f.calls.length,1);
  });
  const f=await fixture(t);await seedRejectedInvoiceWithInterruptedRelease(f);
  let raced=false;
  f.hooks.beforeRun=sql=>{
    if(!raced && sql.includes("s.room,'release'")) {
      raced=true;
      f.sqlite.exec("UPDATE booking_payapp_requests SET status='paid',paid_at='2026-12-04 18:00:00'");
    }
  };
  await sweepUnpaidBookings(f.env);
  assert.equal(raced,true);
  const current=f.snapshot();
  assert.equal(current.jobs.some(job=>job.action==='release'),false);
  assert.equal(current.holds[0].state,'blocked');
  assert.equal(f.calls.length,1);
});

test('a stranded half-hour checkout uses its existing hold and creates exactly one invoice before opening PayApp',async t=>{
  const f=await fixture(t);
  Date.now.mock.mockImplementation(liveClock);
  const day=kstTimestamp(liveClock()+7*86400000).slice(0,10);
  f.seed({day,start:810,end:960,amount:37500,proofAge:61000});
  const original=f.snapshot();const scopes=[];
  f.hooks.onCheckoutRead=scope=>{scopes.push(scope);return inlineProof(scope);};
  const ready=await(await customerStatus(f.env)).json();
  assert.equal(ready.can_prepare_payment,true);assert.equal(ready.can_start_payment,true);assert.equal(ready.can_pay,false);
  assert.equal(ready.booking.start_min,810);assert.equal(ready.booking.end_min,960);assert.equal(f.calls.length,0);
  assert.equal((await customerCheckout(f.env,{t:'wrong-token'})).status,404);
  assert.equal((await customerCheckout(f.env,{consent:false})).status,400);
  assert.equal((await customerCheckout(f.env,{},'https://another.test')).status,403);
  assert.equal(f.calls.length,0);
  const first=await Promise.all([customerCheckout(f.env,{amount:1,start_min:780}),customerCheckout(f.env)]);
  assert(first.some(response=>response.status===202));assert.equal(f.calls.length,1);assert.equal(f.calls[0].get('price'),'37500');
  const issued=await(await customerStatus(f.env)).json();assert.equal(issued.can_prepare_payment,false);assert.equal(issued.can_start_payment,true);
  const opened=await customerCheckout(f.env);
  const checkoutData=await opened.json();
  assert.equal(opened.status,200,checkoutData.message);assert.deepEqual(checkoutData,{ok:true,url:'https://payapp.kr/test-payment'});
  assert.equal(f.calls.length,1);assert(scopes.every(scope=>scope.start_min===780&&scope.end_min===960&&scope.marker==='SFWEB:'+code));
  const final=f.snapshot();assert.deepEqual(final.holds,original.holds);assert.deepEqual(final.jobs,original.jobs);
  assert.equal(final.payments.length,1);assert.equal(final.payments[0].amount,37500);assert.equal(final.reservations.length,0);
});

test('customer retries without current external proof queue only one existing-hold check and issue nothing',async t=>{
  const f=await fixture(t);f.seed({start:810,end:960,amount:37500,proofAge:61000});
  const result=await Promise.all([customerCheckout(f.env),customerCheckout(f.env)]);
  assert(result.every(response=>response.status===202));
  assert.equal(f.calls.length,0);assert.equal(f.snapshot().jobs.filter(job=>job.action==='verify'&&job.state==='queued').length,1);
  assert.equal(f.snapshot().holds[0].verified_at,null);
});

test('first-invoice checkout preserves a concurrent cancellation or amount change while reading the original hold',async t=>{
  for(const sql of ["UPDATE booking_requests SET status='cancelled',payment_status='cancelled'",'UPDATE spacecloud_blocks SET cancel_requested=1','UPDATE booking_requests SET amount=15000'])await t.test(sql,async t=>{
    const f=await fixture(t);f.seed({start:810,end:960,amount:37500,proofAge:61000});
    f.hooks.onCheckoutRead=scope=>{f.sqlite.exec(sql);return inlineProof(scope);};
    const result=await customerCheckout(f.env);assert.equal(result.status,202);assert.equal(f.calls.length,0);assert.equal(f.snapshot().payments.length,0);
  });
});
