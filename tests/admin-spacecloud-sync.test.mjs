import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {prepareBookings} from '../functions/_lib/booking.js';
import {reconcileAdminReservations,adminReservationSyncStatus} from '../functions/_lib/admin-spacecloud-sync.js';
import {claimSyncJob,finishSyncJob,getSync,bookingSegments,enqueueSync} from '../functions/_lib/booking-spacecloud-sync.js';
import {onRequestPost,onRequestPatch,onRequestDelete} from '../functions/api/admin/reservations.js';
import {CalendarReadError,executeJob,planJob,memoFor} from '../integrations/spacecloud-worker/safety.mjs';
import {SpacecloudUI} from '../integrations/spacecloud-worker/spacecloud-ui.mjs';

async function fixture() {
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  let tail=Promise.resolve();
  const DB={prepare(sql){
    let args=[];
    const stmt={bind(...values){args=values;return stmt;},
      async all(){return {results:sqlite.prepare(sql).all(...args)};},
      async first(){return sqlite.prepare(sql).get(...args)||null;},
      async run(){return {meta:sqlite.prepare(sql).run(...args)};}};
    return stmt;
  },batch(statements){
    const task=tail.then(async()=>{
      sqlite.exec('BEGIN');
      try{const results=[];for(const stmt of statements)results.push(await stmt.run());sqlite.exec('COMMIT');return results;}
      catch(error){sqlite.exec('ROLLBACK');throw error;}
    });
    tail=task.catch(()=>{});
    return task;
  }};
  const env={DB,sqlite,ADMIN_KEY:'test-admin',SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'test-worker-token-12345678901234567890'};
  await prepareBookings(env);
  return env;
}
const date=()=>new Date(Date.now()+20*86400000).toISOString().slice(0,10);
const dateToOffset=(value,days)=>new Date(Date.parse(value+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);
function insert(env,extra={}) {
  const row={code:'RADMIN01',space:'r3',date:date(),start_min:600,end_min:720,channel:'phone',status:'confirmed',...extra};
  env.sqlite.prepare(`INSERT INTO reservations(code,space,date,start_min,end_min,channel,status,customer_name,amount,pay_method,pay_status)
    VALUES(?,?,?,?,?,?,?,'운영 점검',0,'card_offline','unpaid')`).run(row.code,row.space,row.date,row.start_min,row.end_min,row.channel,row.status);
  return row;
}
const ack=async(env,job,status='succeeded')=>finishSyncJob(env,{job_id:job.id,lease_token:job.lease_token,status,
  receipt:{...job,observed_at:Date.now(),verified_blocked:job.action!=='release',verified_released:job.action==='release'||status==='conflict',no_conflicts:true}});
const links=env=>env.sqlite.prepare('SELECT l.*,b.state,b.cancel_requested FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code ORDER BY l.created_at,l.sync_code').all();
const request=(body,method='POST')=>new Request('https://example.test/api/admin/reservations',{method,headers:{authorization:'Bearer test-admin','content-type':'application/json'},body:JSON.stringify(body)});

test('backfill is idempotent and excludes SpaceCloud originals, paid website bookings and past reservations',async()=>{
  const env=await fixture();insert(env);
  insert(env,{code:'RIMPORT',channel:'spacecloud',start_min:780,end_min:900});
  insert(env,{code:'RPAST',date:'2020-01-01'});
  insert(env,{code:'RWEB',space:'r4'});
  env.sqlite.prepare(`INSERT INTO booking_requests(code,status,room,date,start_min,end_min,people,customer_name,phone,purpose,amount,submission_id,fingerprint,consent,notice_version)
    VALUES('RWEB','confirmed','r4',?,600,720,2,'운영 점검','01012345678','meeting',0,'submission','hash',1,'test')`).run(date());
  await Promise.all([reconcileAdminReservations(env),reconcileAdminReservations(env)]);
  assert.equal(links(env).length,1);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sync_jobs').get().n,1);
  const job=await claimSyncJob(env);
  assert.equal(job.action,'block');assert.match(job.code,/^BADM[a-f0-9]{32}$/);
  await ack(env,job);await reconcileAdminReservations(env);
  assert.equal(await claimSyncJob(env),null);
});

test('overlapping reschedule acquires the new version before releasing the old version',async()=>{
  const env=await fixture(),row=insert(env);
  await reconcileAdminReservations(env);
  const first=await claimSyncJob(env);await ack(env,first);
  env.sqlite.prepare('UPDATE reservations SET start_min=660,end_min=780 WHERE code=?').run(row.code);
  await reconcileAdminReservations(env);
  const next=await claimSyncJob(env);
  assert.equal(next.action,'block');
  assert.deepEqual(next.replaces,bookingSegments(first));
  assert.equal(links(env).find(l=>l.sync_code===first.code).state,'blocked');
  await ack(env,next);await reconcileAdminReservations(env);
  const release=await claimSyncJob(env);
  assert.equal(release.code,first.code);assert.equal(release.action,'release');
  await ack(env,release);await reconcileAdminReservations(env);
  assert.equal(await claimSyncJob(env),null);
  assert.equal((await adminReservationSyncStatus(env,[row]))[0].spacecloud_sync.state,'blocked');
});

test('cancel during a leased creation and delete preserve the immutable release target',async()=>{
  for(const remove of ['cancel','delete']) {
    const env=await fixture(),row=insert(env);
    await reconcileAdminReservations(env);const job=await claimSyncJob(env);
    env.sqlite.prepare(remove==='cancel'?"UPDATE reservations SET status='cancelled' WHERE code=?":'DELETE FROM reservations WHERE code=?').run(row.code);
    await reconcileAdminReservations(env);
    await ack(env,job);await reconcileAdminReservations(env);
    const release=await claimSyncJob(env);
    assert.equal(release.action,'release');assert.equal(release.code,job.code);
    await ack(env,release);await reconcileAdminReservations(env);
    assert.equal(links(env)[0].state,'released');assert.equal(await claimSyncJob(env),null);
  }
});

test('rapid edits coalesce unstarted versions and restoring a cancelled reservation gets a new marker',async()=>{
  const env=await fixture(),row=insert(env);
  await reconcileAdminReservations(env);const old=links(env)[0].sync_code;
  env.sqlite.prepare('UPDATE reservations SET start_min=780,end_min=840 WHERE code=?').run(row.code);
  await reconcileAdminReservations(env);
  const job=await claimSyncJob(env);
  assert.notEqual(job.code,old);assert.equal(links(env).find(l=>l.sync_code===old).state,'released');
  await ack(env,job);
  env.sqlite.prepare("UPDATE reservations SET status='cancelled' WHERE code=?").run(row.code);
  await reconcileAdminReservations(env);await ack(env,await claimSyncJob(env));
  env.sqlite.prepare("UPDATE reservations SET status='confirmed' WHERE code=?").run(row.code);
  await reconcileAdminReservations(env);
  const restored=await claimSyncJob(env);assert.notEqual(restored.code,job.code);
});

test('a conflicting new version retains the original external coverage and is visible for review',async()=>{
  const env=await fixture(),row=insert(env);
  await reconcileAdminReservations(env);const old=await claimSyncJob(env);await ack(env,old);
  env.sqlite.prepare('UPDATE reservations SET start_min=780,end_min=900 WHERE code=?').run(row.code);
  await reconcileAdminReservations(env);const next=await claimSyncJob(env);await ack(env,next,'conflict');
  await reconcileAdminReservations(env);
  assert.equal((await getSync(env,old.code)).state,'blocked');
  assert.equal(await claimSyncJob(env),null);
  assert.equal((await adminReservationSyncStatus(env,[row]))[0].spacecloud_sync.state,'review');
});

test('30-minute inputs retain their local times and conservatively cover enclosing full hours including 24h midnight spans',async()=>{
  const env=await fixture(),row=insert(env,{start_min:30,end_min:1470});
  await reconcileAdminReservations(env);const job=await claimSyncJob(env);
  assert.equal(job.start_min,0);assert.equal(job.end_min,1500);assert.equal(planJob(job).segments.length,2);
  assert.equal(env.sqlite.prepare('SELECT start_min FROM reservations').get().start_min,30);
  assert.equal((await adminReservationSyncStatus(env,[row]))[0].spacecloud_sync.rounded,true);
});

test('normal admin create, update, cancel and deletion entry points enqueue work without a second ledger row',async()=>{
  const env=await fixture();
  const body={space:'r3',date:date(),start_min:600,end_min:720,customer_name:'운영 점검',amount:0,pay_method:'card_offline',pay_status:'unpaid',channel:'phone'};
  const created=await (await onRequestPost({request:request(body),env})).json();
  assert.equal(created.ok,true);assert.equal(created.item.spacecloud_sync.state,'pending');
  const first=await claimSyncJob(env);await ack(env,first);
  const changed=await (await onRequestPatch({request:request({...body,code:created.code,action:'update',start_min:660,end_min:780},'PATCH'),env})).json();
  assert.equal(changed.ok,true);assert.equal(changed.item.start_min,660);
  const next=await claimSyncJob(env);await ack(env,next);await reconcileAdminReservations(env);await ack(env,await claimSyncJob(env));
  const cancelled=await (await onRequestPatch({request:request({code:created.code,action:'cancel'},'PATCH'),env})).json();
  assert.equal(cancelled.ok,true);
  await ack(env,await claimSyncJob(env));
  const deleted=await onRequestDelete({request:request({code:created.code},'DELETE'),env});
  assert.equal(deleted.status,200);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) n FROM reservations').get().n,0);
});

const owned=s=>({...s,name:s.marker,memo:memoFor(s),manual:true});
test('worker reschedules only independently verified old ownership and preserves unrelated conflicts',async()=>{
  const marker='SFWEB:BADM'+'a'.repeat(32);
  const old={date:date(),start_min:600,end_min:720,marker};
  const job={id:'admin-job',lease_token:'lease',action:'block',code:'BADM'+'b'.repeat(32),marker:'SFWEB:BADM'+'b'.repeat(32),room:'r3',date:date(),start_min:660,end_min:780,replaces:[old]};
  for(const impostor of [false,true]){
    const driver={records:[{...owned(old),memo:impostor?'다른 메모':memoFor(old)}],created:0,
      async openRoom(){},async recordsFor(){return [...this.records];},
      async createSegment(s){this.created++;this.records.push(owned(s));},async verifyPublic(){}};
    const result=await executeJob(job,driver,async()=>{});
    assert.equal(result.status,impostor?'conflict':'succeeded');assert.equal(driver.created,impostor?0:1);
  }
});
test('public preflight tolerates only verified old coverage while new hours must be free',async()=>{
  const ui=new SpacecloudUI(null,{}),segment={date:date(),start_min:660,end_min:780};
  const hours=Array(24).fill(true);hours[11]=false;
  ui.readPublicAvailability=async()=>({day_available:true,hours});
  ui.managedRecords=[owned({date:date(),start_min:600,end_min:720,marker:'old'})];
  await ui.assertPublicAvailable(segment);
  hours[12]=false;await assert.rejects(ui.assertPublicAvailable(segment));
});
test('a slow post-write result gets a bounded read-only check without recreating its marker',async()=>{
  const env=await fixture();insert(env);
  await reconcileAdminReservations(env);
  const first=await claimSyncJob(env);await ack(env,first,'review');
  await reconcileAdminReservations(env);
  const check=await claimSyncJob(env);
  assert.equal(check.action,'verify');assert.equal(check.code,first.code);
  await ack(env,check);await reconcileAdminReservations(env);
  assert.equal(links(env).length,1);
  assert.equal(await claimSyncJob(env),null);
});

test('a review in one day does not stall another day in the same room',async()=>{
  const env=await fixture(),row=insert(env);
  await reconcileAdminReservations(env);
  const first=await claimSyncJob(env);await ack(env,first,'review');
  const later=dateToOffset(row.date,7);
  insert(env,{code:'RADMIN02',date:later,start_min:630,end_min:810});
  await reconcileAdminReservations(env);
  const next=await claimSyncJob(env);
  assert.equal(next.action,'verify');
  assert.equal(next.code,first.code);
  await ack(env,next,'review');
  await enqueueSync(env,{code:'B202612-SAMEHOUR',room:row.space,date:row.date,start_min:600,end_min:720});
  const following=await claimSyncJob(env);
  assert.equal(following.date,later);
  assert.deepEqual([following.start_min,following.end_min],[600,840]);
  await ack(env,following);
  assert.equal(await claimSyncJob(env),null);
});

test('an uncertain website release stalls its room only until the reserved time has passed',async t=>{
  let clock=Date.parse('2026-12-20T16:59:00+09:00');t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();
  await enqueueSync(env,{code:'B261220-STUCK01',room:'r1',date:'2026-12-20',start_min:810,end_min:1020},'release');
  await ack(env,await claimSyncJob(env),'review');
  const dates=['2027-02-15','2027-02-22'];
  dates.forEach((date,i)=>insert(env,{code:'RADMIN0'+i,space:'r1',date,start_min:840,end_min:960}));
  await reconcileAdminReservations(env);
  assert.equal(await claimSyncJob(env),null);
  clock=Date.parse('2026-12-20T17:01:00+09:00');
  const claimed=[];
  for(let i=0;i<dates.length;i++){const job=await claimSyncJob(env);assert.equal(job.action,'block');claimed.push(job.date);await ack(env,job);}
  assert.deepEqual(claimed.sort(),dates);
  assert.equal(await claimSyncJob(env),null);
  assert(links(env).every(link=>link.state==='blocked'));
  assert.equal((await getSync(env,'B261220-STUCK01')).state,'review');
});

test('a date SpaceCloud has not opened yet keeps being probed and is held once it opens',async t=>{
  let clock=Date.parse('2026-12-24T16:00:00+09:00');t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();insert(env,{space:'r1',date:'2027-03-29',start_min:840,end_min:960});
  let open=false,records=[],created=0;
  const driver={config:{publicAvailabilityMode:'public-api-v1'},async openRoom(){},async recordsFor(){return [...records];},
    async assertPublicAvailable(){},async verifyPublic(){},
    async createSegment(segment){if(!open)throw Object.assign(new Error('date not selectable'),{notSubmitted:true});created++;records.push(owned(segment));}};
  const step=async()=>{
    await reconcileAdminReservations(env);const job=await claimSyncJob(env);if(!job)return null;
    const result=await executeJob(job,driver,async()=>{});
    await finishSyncJob(env,{...result,job_id:job.id,lease_token:job.lease_token});return job.action;
  };
  const actions=[];for(let action;(action=await step());)actions.push(action);
  assert.deepEqual(actions,['block','verify','verify','block']);assert.equal(created,0);
  assert.match(links(env)[0].state,/review/);
  // Beyond the window: at most one probe a day.
  clock+=23*3600000;assert.equal(await step(),null);
  clock+=3600000;assert.equal(await step(),'block');assert.equal(await step(),null);
  // The date enters the 90-day window on 2026-12-29 KST.
  clock=Date.parse('2026-12-28T20:00:00+09:00');assert.equal(await step(),'block');
  clock=Date.parse('2026-12-28T23:59:00+09:00');assert.equal(await step(),null);
  // Inside the window a failed pre-check is probed again every 30 minutes.
  clock=Date.parse('2026-12-29T00:01:00+09:00');assert.equal(await step(),'block');
  clock+=29*60000;assert.equal(await step(),null);
  open=true;clock+=60000;assert.equal(await step(),'block');
  assert.equal(created,1);assert.equal(links(env)[0].state,'blocked');
  clock+=2*86400000;assert.equal(await step(),null);
});
test('a refused early submission gets one more try when the date opens',async t=>{
  let clock=Date.parse('2026-12-24T18:00:00+09:00');t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();insert(env,{space:'r1',date:'2027-04-05',start_min:840,end_min:960});
  const fail=async()=>{await reconcileAdminReservations(env);const job=await claimSyncJob(env);if(!job)return false;
    await finishSyncJob(env,{job_id:job.id,lease_token:job.lease_token,status:'review',message:job.action==='verify'
      ?'기존 시간 확보 확인 실패. 최신 일정을 다시 확인해 주세요.':'외부 시간 확보 요청 실패. 변경 반영 여부를 확인해 주세요.'});return job.action;};
  const actions=[];for(let action;(action=await fail());)actions.push(action);
  assert.deepEqual(actions,['block','verify','verify','block']);
  clock=Date.parse('2027-01-04T23:59:00+09:00');assert.equal(await fail(),false);
  clock=Date.parse('2027-01-05T00:01:00+09:00');assert.equal(await fail(),'block');
  clock+=3*86400000;assert.equal(await fail(),false);
});
test('a failed public check is probed again after 30 minutes even for a far date',async t=>{
  let clock=Date.parse('2026-12-24T18:00:00+09:00');t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();insert(env,{space:'r1',date:'2027-04-05',start_min:840,end_min:960});
  const fail=async()=>{await reconcileAdminReservations(env);const job=await claimSyncJob(env);if(!job)return false;
    await finishSyncJob(env,{job_id:job.id,lease_token:job.lease_token,status:'review',message:job.action==='verify'
      ?'기존 시간 확보 확인 실패. 최신 일정을 다시 확인해 주세요.':'고객용 예약 가능 시간 조회 실패. 최신 일정을 다시 확인해 주세요.'});return job.action;};
  while(await fail());
  clock+=29*60000;assert.equal(await fail(),false);clock+=60000;assert.equal(await fail(),'block');
});
test('a lost host login is retried daily, then every 30 minutes once the date opens, without duplicating a hold',async t=>{
  let clock=Date.parse('2026-12-25T15:47:00+09:00');t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();insert(env,{space:'r1',date:'2027-04-05',start_min:840,end_min:960});
  let login=false,records=[],created=0;
  const driver={config:{publicAvailabilityMode:'public-api-v1'},async openRoom(){if(!login)throw new CalendarReadError('login','login required');},
    async recordsFor(){return [...records];},async assertPublicAvailable(){},async verifyPublic(){},
    async createSegment(segment){created++;records.push(owned(segment));}};
  const step=async()=>{
    await reconcileAdminReservations(env);const job=await claimSyncJob(env);if(!job)return null;
    const result=await executeJob(job,driver,async()=>{});
    await finishSyncJob(env,{...result,job_id:job.id,lease_token:job.lease_token});return job.action;
  };
  while(await step());
  assert.match(env.sqlite.prepare('SELECT error FROM spacecloud_blocks').get().error,/^호스트 달력 열기 실패/);
  clock+=23*3600000;assert.equal(await step(),null);
  clock+=3600000;assert.equal(await step(),'block');assert.equal(await step(),null);
  // The date enters the 90-day window on 2027-01-05 KST.
  clock=Date.parse('2027-01-05T00:01:00+09:00');assert.equal(await step(),'block');
  clock+=29*60000;assert.equal(await step(),null);
  // An operator may have accepted the same marker meanwhile: read it back, never create it again.
  const {marker}=env.sqlite.prepare('SELECT marker FROM spacecloud_blocks').get();
  records=[owned({marker,date:'2027-04-05',start_min:840,end_min:960})];
  login=true;clock+=60000;assert.equal(await step(),'block');
  assert.equal(created,0);assert.equal(links(env)[0].state,'blocked');
  clock+=2*86400000;assert.equal(await step(),null);
});
test('an uncertain write is never retried by the unopened-date probe',async t=>{
  let clock=Date.parse('2026-12-24T16:00:00+09:00');t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();insert(env,{space:'r1',date:'2027-02-15',start_min:840,end_min:960});
  for(;;){await reconcileAdminReservations(env);const job=await claimSyncJob(env);if(!job)break;
    await finishSyncJob(env,{job_id:job.id,lease_token:job.lease_token,status:'review',message:'외부 시간 확보 요청 실패. 변경 반영 여부를 확인해 주세요.'});}
  clock+=3*86400000;await reconcileAdminReservations(env);assert.equal(await claimSyncJob(env),null);
});

test('a missing manual hold is reconciled once with its original marker after two read-only checks',async t=>{
  let clock=Date.now();t.mock.method(Date,'now',()=>++clock);
  const env=await fixture();insert(env,{start_min:630,end_min:810});
  await reconcileAdminReservations(env);
  const first=await claimSyncJob(env);await ack(env,first,'review');
  for(let tries=0;tries<2;tries++){
    await reconcileAdminReservations(env);
    const check=await claimSyncJob(env);assert.equal(check.action,'verify');
    const driver={async openRoom(){},async recordsFor(){return [];},async createSegment(){assert.fail('verify must not write');}};
    const result=await executeJob(check,driver,async()=>{});
    assert.equal(result.status,'review');
    await finishSyncJob(env,{...result,job_id:check.id,lease_token:check.lease_token});
  }
  await reconcileAdminReservations(env);
  const repair=await claimSyncJob(env);
  assert.equal(repair.action,'block');assert.equal(repair.marker,first.marker);
  await ack(env,repair,'review');await reconcileAdminReservations(env);
  assert.equal(await claimSyncJob(env),null);
});

test('a transient prewrite failure retries the desired admin hold once before read-back recovery',async()=>{
  const env=await fixture();insert(env);
  await reconcileAdminReservations(env);
  const first=await claimSyncJob(env);
  const fail=job=>finishSyncJob(env,{job_id:job.id,lease_token:job.lease_token,status:'review',retryable_read:true});
  assert.equal((await fail(first)).status,'retrying');
  const retry=await claimSyncJob(env);assert.equal(retry.id,first.id);
  assert.equal((await fail(retry)).status,'review');
  await reconcileAdminReservations(env);
  assert.equal((await claimSyncJob(env)).action,'verify');
});
test('cancellation after an uncertain creation queues an exact owned release and bounds repeated failures',async t=>{
  let clock=Date.now();t.mock.method(Date,'now',()=>++clock);
  const env=await fixture(),row=insert(env);
  await reconcileAdminReservations(env);
  const first=await claimSyncJob(env);await ack(env,first,'review');
  env.sqlite.prepare("UPDATE reservations SET status='cancelled' WHERE code=?").run(row.code);
  await reconcileAdminReservations(env);
  const release=await claimSyncJob(env);
  assert.equal(release.action,'release');assert.equal(release.code,first.code);
  assert.deepEqual(release.replaces,[]);
  await ack(env,release,'review');await reconcileAdminReservations(env);
  const retry=await claimSyncJob(env);assert.equal(retry.action,'release');
  await ack(env,retry,'review');await reconcileAdminReservations(env);
  assert.equal(await claimSyncJob(env),null);
  assert.equal(links(env)[0].state,'review');
});

test('queue SQL stays within the 50-byte LIKE pattern limit of D1',async()=>{
  // node:sqlite allows far longer patterns, so production alone would fail here.
  const env=await fixture(),seen=[],prepare=env.DB.prepare;
  env.DB.prepare=sql=>{seen.push(sql);return prepare(sql);};
  insert(env);await reconcileAdminReservations(env);await claimSyncJob(env);
  const patterns=seen.flatMap(sql=>[...sql.matchAll(/\b(?:LIKE|GLOB)\s+'((?:[^']|'')*)'/gi)].map(match=>match[1]));
  assert.ok(patterns.length);
  for(const pattern of patterns)assert.ok(Buffer.byteLength(pattern)<=50,pattern);
});

test('dates guests can already book are held before unopened dates registered earlier',async()=>{
  const env=await fixture(),day=n=>new Date(Date.now()+9*3600000+n*86400000).toISOString().slice(0,10);
  insert(env,{code:'RFAR0001',date:day(120)});await reconcileAdminReservations(env);
  env.sqlite.exec("UPDATE spacecloud_sync_jobs SET created_at=created_at-600000,action='verify'");
  insert(env,{code:'RNEAR002',date:day(30)});insert(env,{code:'RNEAR001',date:day(7)});await reconcileAdminReservations(env);
  const order=[];
  for(let i=0;i<3;i++){const job=await claimSyncJob(env);order.push(job.date);await ack(env,job);}
  assert.deepEqual(order,[day(7),day(30),day(120)]);
  // Releasing time that guests are waiting for still comes first.
  env.sqlite.exec("UPDATE reservations SET status='cancelled' WHERE code='RFAR0001'");insert(env,{code:'RNEAR003',date:day(9)});
  await reconcileAdminReservations(env);
  const next=await claimSyncJob(env);assert.equal(next.action,'release');assert.equal(next.date,day(120));
});
