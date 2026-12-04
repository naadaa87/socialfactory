import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,kstTimestamp} from '../functions/_lib/booking.js';
import {bookingSyncRecoveryCandidate,bookingSyncOrphanPredicate,recoverBookingSyncOrphans} from '../functions/_lib/booking-sync-recovery.js';
import {onRequestGet as pollWorker,onRequestPost as maintain} from '../functions/api/internal/spacecloud-sync.js';
import {ensureBookingNotifications,runBookingNotifications} from '../functions/_lib/booking-notify.js';

const initial=Date.parse('2026-12-04T18:00:00+09:00'),code='B-ORPHAN-RECOVERY';
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  t.mock.method(Date,'now',()=>initial);let tail=Promise.resolve();const hooks={};
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){await hooks.beforeRun?.(sql,args);return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    batch(statements){const task=tail.then(async()=>{sqlite.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'test-worker-token-more-than-thirty-two-characters',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'test-cloud-admin-token-more-than-thirty-two-characters',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-merchant',PAYAPP_LINK_KEY:'test-link',PAYAPP_LINK_VALUE:'test-value',PAYAPP_REQUEST_KEY:'test-request',PAYAPP_SITE_URL:'https://example.test'};
  await prepareBookings(env);const requests=[];let ready=true;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(String(url),'https://runner.example.workers.dev/status','recovery may only read admission status');
    assert.equal(options.method,'GET');requests.push(String(url));
    await hooks.onAdmission?.();
    return Response.json({ok:true,enabled:true,allow_writes:true,login_saved:ready,public_login_saved:true,
      runner:{busy:false,review:false},budget:{utc_day:'2026-12-04',utc_month:'2026-12',daily_limit_ms:2700000,daily_reserved_ms:0,
        monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
  });
  const seed=({id=code,day='2026-12-22',pending=false,age=20}={})=>{
    const timestamp=kstTimestamp(initial-age*60000);
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
      customer_name,phone,purpose,requests,options_json,amount,consent,notice_version,payment_status,created_at,updated_at,memo)
      VALUES(?,?,'test','awaiting_payment','r2',?,600,1080,40,'테스트','01012345678','meeting',
        '마이크 2대 요청','["microphone"]',220000,1,'test','sync_pending',?,?,'보존할 내부 메모')`).run(id,id,day,timestamp,timestamp);
    if(pending)sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,created_at,updated_at)
      VALUES(?,'r2',?,600,1080,?,'private-hold-token',?,?)`).run(id,day,'SFWEB:'+id,initial-age*60000,initial-age*60000);
  };
  const snapshot=()=>({bookings:sqlite.prepare('SELECT * FROM booking_requests ORDER BY code').all(),payments:sqlite.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all(),
    holds:sqlite.prepare('SELECT * FROM spacecloud_blocks ORDER BY code').all(),jobs:sqlite.prepare('SELECT * FROM spacecloud_sync_jobs ORDER BY id').all()});
  return {env,sqlite,seed,hooks,requests,snapshot,notReady:()=>ready=false};
}

test('only exact future initial-stage orphans are candidates, with a narrower missing-hold projection for administrators',async t=>{
  const f=await fixture(t);f.seed();assert((await bookingSyncRecoveryCandidate(f.env,code))?.code===code);
  f.sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,created_at,updated_at)
    VALUES(?,'r2','2026-12-22',600,1080,?,'private-token',?,?)`).run(code,'SFWEB:'+code,initial,initial);
  assert((await bookingSyncRecoveryCandidate(f.env,code))?.code===code);
  assert.equal(await bookingSyncRecoveryCandidate(f.env,code,{missingOnly:true}),null);
  assert.equal(f.requests.length,0);
});

test('money, issuance, external proof, cancelled states and any job history make automatic recovery ineligible',async t=>{
  for(const sql of [
    "UPDATE booking_requests SET status='cancelled'","UPDATE booking_requests SET status='expired'",
    "UPDATE booking_requests SET status='confirmed',payment_status='paid'","UPDATE booking_requests SET payment_status='creating'",
    "UPDATE booking_requests SET payment_status='review'","UPDATE booking_requests SET payment_id='123'",
    "UPDATE booking_requests SET payment_url='https://example.test/payment'","UPDATE booking_requests SET paid_at='2026-12-04 17:00:00'",
    'UPDATE booking_requests SET refund_amount=1',"UPDATE booking_requests SET expiry_requested_at='2026-12-04 17:00:00'",
    "UPDATE booking_requests SET payment_expires_at='2026-12-04 17:59:59'",
    "UPDATE booking_requests SET approved_at='2026-12-04 17:00:00'","UPDATE booking_requests SET external_checked_at='2026-12-04 17:00:00'",
    "UPDATE booking_requests SET date='2026-12-03'",
    `INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status) VALUES('${code}','room','test',220000,'private-token','failed')`,
    `INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status,replaced_for) VALUES('VOID-123','room','test',220000,'private-token','cancelled','${code}')`,
    `INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES('123','${code}',1)`,
    `INSERT INTO spacecloud_payment_checks(code,after_ms) VALUES('${code}',1)`,
    ...['verify','release'].map(action=>`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at) VALUES('old-job','${code}','r2','${action}','cancelled',1,1)`),
    ...['queued','leased','succeeded','conflict','review','cancelled'].map(state=>`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at) VALUES('old-job','${code}','r2','block','${state}',1,1)`)
  ])await t.test(sql,async t=>{
    const f=await fixture(t);f.seed();f.sqlite.exec(sql);const before=f.snapshot();
    assert.equal(await bookingSyncRecoveryCandidate(f.env,code),null);assert.deepEqual(f.snapshot(),before);assert.equal(f.requests.length,0);
  });
});

test('a pending hold with a mismatched scope or external processing evidence remains untouched',async t=>{
  for(const sql of ["UPDATE spacecloud_blocks SET room='r1'","UPDATE spacecloud_blocks SET state='blocking'",
    "UPDATE spacecloud_blocks SET state='blocked'","UPDATE spacecloud_blocks SET state='review'","UPDATE spacecloud_blocks SET state='released'",
    'UPDATE spacecloud_blocks SET cancel_requested=1','UPDATE spacecloud_blocks SET verified_at=1',
    "UPDATE spacecloud_blocks SET receipt_json='{}'","UPDATE spacecloud_blocks SET error='uncertain'",
    "UPDATE spacecloud_blocks SET marker='FOREIGN'",'UPDATE spacecloud_blocks SET start_min=660'])await t.test(sql,async t=>{
    const f=await fixture(t);f.seed({pending:true});f.sqlite.exec(sql);const before=f.snapshot();
    assert.equal(await bookingSyncRecoveryCandidate(f.env,code),null);assert.deepEqual(f.snapshot(),before);
  });
});

test('the shared initial predicate also admits a fresh requested booking but never an expired request',async t=>{
  const f=await fixture(t);f.seed();f.sqlite.prepare("UPDATE booking_requests SET status='requested',payment_status='unpaid',expires_at=?").run('2026-12-05 18:00:00');
  const eligible=()=>f.env.DB.prepare(`SELECT b.code FROM booking_requests b LEFT JOIN spacecloud_blocks s ON s.code=b.code
    WHERE ${bookingSyncOrphanPredicate('b','s',{initial:true})}`).bind(kstTimestamp()).first();
  assert.equal((await eligible()).code,code);assert.equal(await bookingSyncRecoveryCandidate(f.env,code),null);
  f.sqlite.exec("UPDATE booking_requests SET expires_at='2026-12-04 17:59:59'");assert.equal(await eligible(),null);
});

test('repeated and concurrent recovery creates exactly one pending hold and one job without provider or metadata changes',async t=>{
  for(const pending of [false,true])await t.test(String(pending),async t=>{
    const f=await fixture(t);f.seed({pending});const original=f.snapshot().bookings[0];
    const results=await Promise.all([recoverBookingSyncOrphans(f.env),recoverBookingSyncOrphans(f.env)]);
    assert.equal(results.reduce((sum,result)=>sum+result.recovered,0),1);
    assert.equal((await recoverBookingSyncOrphans(f.env)).checked,0);
    const current=f.snapshot();assert.equal(current.holds.length,1);assert.equal(current.jobs.length,1);
    assert.equal(current.holds[0].state,'pending');assert.equal(current.jobs[0].action,'block');assert.equal(current.jobs[0].state,'queued');
    assert.equal(current.jobs[0].attempts,0);assert.equal(current.jobs[0].lease_token,null);assert.equal(current.payments.length,0);
    assert.equal(current.bookings[0].updated_at,kstTimestamp());
    for(const field of Object.keys(original).filter(field=>field!=='updated_at'))assert.equal(current.bookings[0][field],original[field],field);
  });
});

test('a half-hour orphan is restored at the same booking time with full hourly external coverage',async t=>{
  const f=await fixture(t);f.seed();f.sqlite.exec('UPDATE booking_requests SET start_min=630,end_min=1050');
  assert.equal((await recoverBookingSyncOrphans(f.env)).recovered,1);
  const current=f.snapshot();
  assert.deepEqual([current.bookings[0].start_min,current.bookings[0].end_min],[630,1050]);
  assert.deepEqual([current.holds[0].start_min,current.holds[0].end_min],[600,1080]);
  assert.equal(current.payments.length,0);
});

test('admission or merchant readiness failure preserves the orphan and cannot issue a payment',async t=>{
  for(const cause of ['cloud','merchant'])await t.test(cause,async t=>{
    const f=await fixture(t);f.seed({pending:true});const original=f.snapshot();
    if(cause==='cloud')f.notReady();else f.env.PAYAPP_ENABLED='0';
    const result=await recoverBookingSyncOrphans(f.env);assert.equal(result.checked,1);assert.equal(result.recovered,0);assert.equal(result.failed,1);
    assert.deepEqual(f.snapshot(),original);assert.equal(result.errors[0].error,cause==='cloud'?'cloud-admission-unavailable':'payapp-not-ready');
  });
});

test('a current payment, refund or cancel transition winning during the admission read invalidates the recovery claim',async t=>{
  for(const cause of ['paid','cancelled','provider','refund'])await t.test(cause,async t=>{
    const f=await fixture(t);f.seed();f.hooks.onAdmission=()=>{
      if(cause==='paid')f.sqlite.prepare("UPDATE booking_requests SET paid_at=?,payment_status='paid_verifying',payment_id='123'").run(kstTimestamp());
      else if(cause==='cancelled')f.sqlite.exec("UPDATE booking_requests SET status='cancelled',payment_status='cancelled'");
      else if(cause==='provider')f.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status)
        VALUES(?,'room','test',220000,'private-token','requested')`).run(code);
      else f.sqlite.prepare('INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES(?,?,1)').run('123',code);
    };
    await recoverBookingSyncOrphans(f.env);const current=f.snapshot();
    assert.equal(current.holds.length,0);assert.equal(current.jobs.length,0);assert.equal(current.payments.length,cause==='provider'?1:0);
    assert.equal(current.bookings[0].payment_status,cause==='paid'?'paid_verifying':cause==='cancelled'?'cancelled':'sync_pending');
  });
});

test('recovery is bounded to five rows and a row-level database failure does not block later reservations or leak raw errors',async t=>{
  const f=await fixture(t);
  for(let i=1;i<=7;i++)f.seed({id:'B-ORPHAN-000'+i,day:'2026-12-'+(10+i)});
  f.sqlite.exec(`CREATE TRIGGER fail_first_recovery BEFORE INSERT ON spacecloud_sync_jobs WHEN NEW.booking_code='B-ORPHAN-0001'
    BEGIN SELECT RAISE(ABORT,'private-key raw-phone-01012345678 token-secret'); END`);
  const result=await recoverBookingSyncOrphans(f.env);assert.equal(result.checked,5);assert.equal(result.recovered,4);assert.equal(result.failed,1);
  assert.deepEqual(result.errors,[{code:'B-ORPHAN-0001',error:'sync-recovery-unavailable'}]);
  assert.doesNotMatch(JSON.stringify(result),/private-key|raw-phone|01012345678|token-secret/);
  assert.equal(f.snapshot().holds.length,4);assert.equal(f.snapshot().jobs.length,4);assert.equal(f.snapshot().payments.length,0);
  assert(!f.snapshot().holds.some(row=>['B-ORPHAN-0001','B-ORPHAN-0006','B-ORPHAN-0007'].includes(row.code)));
});

test('accepted, unknown and sending customer receipts survive recovery and are never enqueued again',async t=>{
  for(const state of ['accepted','unknown','sending'])await t.test(state,async t=>{
    const f=await fixture(t);f.seed();await ensureBookingNotifications(f.env);
    f.env.BOOKING_NOTIFY_START=kstTimestamp(initial-60*60000);f.env.BOOKING_NOTIFY_CUSTOMER='1';f.env.BOOKING_NOTIFY_LIVE='1';
    const noticeTime=f.sqlite.prepare("SELECT datetime('now','+9 hours') value").get().value;
    f.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,message_id,created_at,updated_at)
      VALUES(?,'received',0,'customer','5678',?,'original-receipt',?,?)`).run(code,state,noticeTime,noticeTime);
    const before=f.sqlite.prepare('SELECT * FROM booking_notifications').all();
    assert.equal((await recoverBookingSyncOrphans(f.env)).recovered,1);assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_notifications').all(),before);
    await runBookingNotifications(f.env);
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_notifications').all(),before);assert.equal(f.requests.length,1);
  });
});

test('worker maintenance repairs without leasing or provider issuance, while authenticated polling may lease the reconstructed job',async t=>{
  for(const action of ['maintenance','poll'])await t.test(action,async t=>{
    const f=await fixture(t);f.seed({pending:true});
    const request=new Request('https://example.test/api/internal/spacecloud-sync',{method:action==='poll'?'GET':'POST',
      headers:{authorization:'Bearer '+f.env.SPACECLOUD_WORKER_TOKEN,'content-type':'application/json'},
      ...(action==='maintenance'?{body:JSON.stringify({action})}:{})});
    const response=await (action==='poll'?pollWorker:maintain)({request,env:f.env});assert.equal(response.status,200);const body=await response.json();
    assert.equal(body.orphan_sync.recovered,1);assert.equal(f.snapshot().payments.length,0);assert.equal(f.snapshot().jobs.length,1);
    assert.equal(f.snapshot().jobs[0].state,action==='poll'?'leased':'queued');
    if(action==='poll')assert.equal(body.job.code,code);else assert(!('job' in body));
  });
});

test('unauthorized and disabled worker requests cannot trigger recovery or any status read',async t=>{
  const f=await fixture(t);f.seed();const before=f.snapshot();
  for(const action of ['maintenance','poll']) {
    const request=new Request('https://example.test/api/internal/spacecloud-sync',{method:action==='poll'?'GET':'POST',
      ...(action==='maintenance'?{body:JSON.stringify({action})}:{})});
    const response=await (action==='poll'?pollWorker:maintain)({request,env:f.env});assert.equal(response.status,401);
  }
  f.env.SPACECLOUD_SYNC_ENABLED='false';assert.equal((await recoverBookingSyncOrphans(f.env)).checked,0);
  assert.deepEqual(f.snapshot(),before);assert.equal(f.requests.length,0);
});
