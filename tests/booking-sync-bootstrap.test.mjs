import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings,getBooking,kstTimestamp} from '../functions/_lib/booking.js';
import {addDaysIso,kstToday} from '../functions/_lib/admin.js';
import {startSynchronizedBooking} from '../functions/_lib/booking-checkout.js';
import {onRequestPost as submit} from '../functions/api/booking/requests.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';

const origin='https://example.test',code='B-ATOMIC-SYNC';
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  let tail=Promise.resolve();const hooks={};
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){await hooks.beforeRun?.(sql,args);return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){const task=tail.then(async()=>{sqlite.exec('BEGIN');try{const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'test-only-atomic-worker-token-longer-than-32',
    SPACECLOUD_RUNNER_URL:'https://runner.example.workers.dev',CLOUD_ADMIN_TOKEN:'test-only-atomic-admin-token-longer-than-32',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'atomic-merchant',PAYAPP_LINK_KEY:'mock-key',PAYAPP_LINK_VALUE:'mock-value',PAYAPP_REQUEST_KEY:'mock-request-key',PAYAPP_SITE_URL:origin};
  await prepareBookings(env);await ensureBookingNotifications(env);
  const date=addDaysIso(kstToday(),10);
  const seed=(status='requested')=>{
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,
      requests,options_json,amount,consent,notice_version,payment_status,expires_at,memo)
      VALUES(?,?, 'original-fingerprint',?,'r1',?,1020,1140,22,'예약자','010-1234-5678','meeting','마이크 2대 요청','["microphone"]',60000,1,'test',?,?, '운영자 메모')`)
      .run(code,code,status,date,status==='requested'?'unpaid':'sync_pending',status==='requested'?kstTimestamp(Date.now()+86400000):null);
  };
  const hold=()=>sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r1',?,1020,1140,?,'existing-access-token','pending',1,1)`).run(code,date,'SFWEB:'+code);
  return {env,sqlite,hooks,date,seed,hold};
}
function noExternalMutations(t) {
  const calls=[];t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push(String(url));
    if(String(url)==='https://runner.example.workers.dev/status')return Response.json({ok:true,enabled:true,allow_writes:true,login_saved:true,public_login_saved:true,
      runner:{busy:false,review:false},budget:{utc_day:new Date().toISOString().slice(0,10),utc_month:new Date().toISOString().slice(0,7),daily_limit_ms:2700000,daily_reserved_ms:0,
        monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});
    if(String(url)==='https://runner.example.workers.dev/run')return Response.json({ok:true,scheduled:true},{status:202});
    throw Error('No provider, message or external reservation request allowed');
  });return calls;
}
const body=date=>({submissionId:crypto.randomUUID(),room:'r1',date,start_min:1020,end_min:1140,people:22,name:'예약자',phone:'01012345678',purpose:'meeting',requests:'마이크 2대 요청',options:['microphone'],consent:true});
const send=async(env,input)=>{
  const response=await submit({env,request:new Request(origin+'/api/booking/requests',{method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify(input)})});
  return {response,body:await response.json()};
};
const counts=f=>['booking_requests','spacecloud_blocks','spacecloud_sync_jobs','booking_payapp_requests'].map(table=>f.sqlite.prepare('SELECT COUNT(*) AS n FROM '+table).get().n);

test('public initial submission commits one booking, one hold and one job together and a duplicate preserves their identities',async t=>{
  const f=await fixture(t),calls=noExternalMutations(t),input=body(f.date);
  const first=await send(f.env,input);assert.equal(first.response.status,200);assert.equal(first.body.status,'awaiting_payment');assert.deepEqual(counts(f),[1,1,1,0]);
  const booking=f.sqlite.prepare('SELECT * FROM booking_requests').get(),hold=f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get(),job=f.sqlite.prepare('SELECT * FROM spacecloud_sync_jobs').get();
  assert.equal(hold.code,booking.code);assert.equal(job.booking_code,booking.code);assert.equal(job.action,'block');assert.equal(job.state,'queued');
  const second=await send(f.env,input);assert.equal(second.response.status,200);assert.equal(second.body.duplicate,true);assert.equal(second.body.code,first.body.code);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_requests').get(),booking);assert.deepEqual(f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get(),hold);assert.deepEqual(f.sqlite.prepare('SELECT * FROM spacecloud_sync_jobs').get(),job);
  assert(calls.every(url=>url.startsWith('https://runner.example.workers.dev/')));
});

test('failure at the hold, job or booking transition rolls back the original public insert as well',async t=>{
  for(const point of ['spacecloud_blocks','spacecloud_sync_jobs','booking_transition'])await t.test(point,async t=>{
    const f=await fixture(t);noExternalMutations(t);
    f.hooks.beforeRun=sql=>{
      if(point==='booking_transition'?sql.startsWith("UPDATE booking_requests SET status='awaiting_payment'"):sql.startsWith('INSERT INTO '+point+'('))throw Error('mock bootstrap failure at '+point);
    };
    const result=await send(f.env,body(f.date));assert.equal(result.response.status,503);assert.deepEqual(counts(f),[0,0,0,0]);
  });
});

test('a conditional claim losing eligibility inside the initial batch cannot commit a booking without its hold/job',async t=>{
  const f=await fixture(t);noExternalMutations(t);let changed=false;
  f.hooks.beforeRun=sql=>{if(!changed&&sql.startsWith('INSERT INTO spacecloud_sync_jobs(')){changed=true;f.sqlite.exec("UPDATE booking_requests SET payment_id='999'");}};
  assert.equal((await send(f.env,body(f.date))).response.status,503);assert.equal(changed,true);assert.deepEqual(counts(f),[0,0,0,0]);
});

test('existing requested rows remain unchanged when any bootstrap write fails',async t=>{
  for(const point of ['spacecloud_blocks','spacecloud_sync_jobs','booking_transition'])await t.test(point,async t=>{
    const f=await fixture(t);f.seed();const old=f.sqlite.prepare('SELECT * FROM booking_requests').get();
    f.hooks.beforeRun=sql=>{if(point==='booking_transition'?sql.startsWith("UPDATE booking_requests SET status='awaiting_payment'"):sql.startsWith('INSERT INTO '+point+'('))throw Error('mock rollback');};
    await assert.rejects(startSynchronizedBooking(f.env,await getBooking(f.env,code)),/mock rollback/);
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_requests').get(),old);assert.deepEqual(counts(f),[1,0,0,0]);
  });
});

test('orphan repair is atomic, reuses the original code/options/notes, quiets only queued customer notices and deduplicates concurrent recovery',async t=>{
  const f=await fixture(t);f.seed('awaiting_payment');const original=await getBooking(f.env,code),before=f.sqlite.prepare('SELECT * FROM booking_requests').get();
  for(const [kind,state,version,recipient,id] of [['received','accepted',0,'customer','old-receipt'],['received','unknown',1,'customer',null],
    ['payment_ready','queued',0,'customer',null],['unpaid_expired','queued',0,'customer',null],['confirmed','queued',0,'staff0',null]])
    f.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,message_id) VALUES(?,?,?,?,'5678',?,?)`).run(code,kind,version,recipient,state,id);
  const attempts=await Promise.all([startSynchronizedBooking(f.env,original,{repairOrphan:true}),startSynchronizedBooking(f.env,original,{repairOrphan:true})]);
  assert.equal(attempts.filter(row=>row.repaired).length,1);assert.equal(attempts[0].access_token,attempts[1].access_token);assert.deepEqual(counts(f),[1,1,1,0]);
  const current=await getBooking(f.env,code);assert.equal(current.payment_link_mode,'direct');assert.equal(current.payment_expires_at,f.date+' 17:00:00');
  const after=f.sqlite.prepare('SELECT * FROM booking_requests').get();
  for(const field of ['code','submission_id','fingerprint','amount','phone','requests','options_json','memo'])assert.equal(after[field],before[field]);
  assert.equal(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE kind='payment_ready'").get().state,'skipped');
  assert.equal(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE kind='unpaid_expired'").get().state,'skipped');
  assert.deepEqual(f.sqlite.prepare("SELECT state,message_id FROM booking_notifications WHERE kind='received' ORDER BY version").all().map(row=>[row.state,row.message_id]),[['accepted','old-receipt'],['unknown',null]]);
  assert.equal(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE recipient='staff0'").get().state,'queued');
});

test('a pending hold without job keeps its access token while bootstrap rollback preserves every old field',async t=>{
  const f=await fixture(t);f.seed('awaiting_payment');f.hold();
  const before=f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get(),booking=await getBooking(f.env,code);
  f.hooks.beforeRun=sql=>{if(sql.startsWith("UPDATE booking_requests SET status='awaiting_payment'"))throw Error('mock final transition failure');};
  await assert.rejects(startSynchronizedBooking(f.env,booking,{repairOrphan:true}),/mock final transition/);assert.deepEqual(counts(f),[1,1,0,0]);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get(),before);assert.equal((await getBooking(f.env,code)).payment_link_mode,'automatic');
  f.hooks.beforeRun=null;const result=await startSynchronizedBooking(f.env,booking,{repairOrphan:true});assert.equal(result.repaired,true);assert.equal(result.access_token,before.access_token);assert.equal(result.created_at,before.created_at);
});

test('stale scope and a concurrent payment, cancellation or outgoing notice cannot create synchronization work',async t=>{
  for(const change of ["UPDATE booking_requests SET status='cancelled',payment_status='cancelled'","UPDATE booking_requests SET payment_id='777'",
    "UPDATE booking_requests SET paid_at='2026-12-04 12:00:00'","UPDATE booking_requests SET payment_status='creating'",
    "INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status) VALUES('B-ATOMIC-SYNC','room','test',60000,'private','creating')",
    "INSERT INTO booking_notifications(code,kind,version,recipient,last4,state) VALUES('B-ATOMIC-SYNC','payment_ready',0,'customer','5678','sending')"]) {
    const f=await fixture(t);f.seed('awaiting_payment');const stale=await getBooking(f.env,code);f.sqlite.exec(change);
    await assert.rejects(startSynchronizedBooking(f.env,stale,{repairOrphan:true}),{code:'sync-start-state'});
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_blocks').get().n,0,change);assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM spacecloud_sync_jobs').get().n,0,change);
  }
  const f=await fixture(t);f.seed('awaiting_payment');
  await assert.rejects(startSynchronizedBooking(f.env,{...await getBooking(f.env,code),start_min:960},{repairOrphan:true}),{code:'sync-start-state'});assert.deepEqual(counts(f),[1,0,0,0]);
});

test('normal existing synchronization states are never reset and manual booking submission remains separate',async t=>{
  for(const state of ['blocked','blocking','review','releasing','released','conflict']) {
    const f=await fixture(t);f.seed('awaiting_payment');f.hold();f.sqlite.prepare('UPDATE spacecloud_blocks SET state=?').run(state);
    const before=f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get();
    if(state==='review')await assert.rejects(startSynchronizedBooking(f.env,await getBooking(f.env,code)),{code:'sync-review'});
    else assert.equal((await startSynchronizedBooking(f.env,await getBooking(f.env,code))).repaired,false);
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get(),before);assert.deepEqual(counts(f),[1,1,0,0]);
  }
  const f=await fixture(t);f.env.SPACECLOUD_SYNC_ENABLED='false';noExternalMutations(t);
  const result=await send(f.env,body(f.date));assert.equal(result.response.status,200);assert.equal(result.body.status,'requested');assert.deepEqual(counts(f),[1,0,0,0]);
});
