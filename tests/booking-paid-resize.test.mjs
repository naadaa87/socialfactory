import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { prepareBookings, applyBookingPayment } from '../functions/_lib/booking.js';
import { bookingHoldScope } from '../functions/_lib/booking-hold-scope.js';
import { bookingSegments, claimSyncJob } from '../functions/_lib/booking-spacecloud-sync.js';
import { releaseAfterPayment, sweepPaidResizeReleases } from '../functions/_lib/booking-checkout.js';
import { onRequestPost as sourceControl } from '../functions/api/internal/spacecloud-source.js';
import {
  queuePaidBookingShortening, claimPaidBookingShortening, updatePaidBookingShortening,
  paidBookingShorteningRows, retryPaidBookingShortening, eligiblePaidBookingShorteningCodes
} from '../functions/_lib/booking-paid-resize.js';

const code='B261222-PAIDRESIZE',date='2026-12-22',marker='SFWEB:'+code;
async function fixture(t,{start=810,end=930,partial=true}={}) {
  let now=Date.parse('2026-12-05T10:00:00+09:00');
  t.mock.method(Date,'now',()=>now);
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>sqlite.close());
  let tail=Promise.resolve();
  const DB={prepare(sql){let args=[];const statement={bind(...values){args=values;return statement;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return statement;},batch(statements){
      const task=tail.then(async()=>{sqlite.exec('BEGIN');try {const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results;}
        catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;
    }};
  const env={DB,SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_WORKER_TOKEN:'test-resize-worker-token-at-least-thirty-two-characters'};
  await prepareBookings(env);
  const seededRefund=partial?45000:0, paymentStatus=partial?'refund_pending':'paid', reservationStatus=partial?'refunded':'paid';
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,purpose,
    amount,consent,notice_version,payment_status,payment_id,paid_at,refund_amount) VALUES(?,?,'test','confirmed','r4',?,?,?,5,'테스트','01012345678',
    'meeting',90000,1,'test',?,'120072911','2026-12-05 05:00:00',?)`).run(code,code,date,start,end,paymentStatus,seededRefund);
  sqlite.prepare(`INSERT INTO reservations(code,status,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at,refund_amount)
    VALUES(?,'confirmed','r4',?,?,?,'테스트','web',90000,'card_online',?,'2026-12-05',?)`)
    .run(code,date,start,end,reservationStatus,seededRefund);
  sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,amount,label,token,mul_no,paid_at,status,refund_amount)
    VALUES(?,'room',90000,'테스트','provider-test-token','120072911','2026-12-05 05:00:00',?,?)`)
    .run(code,partial?'partial_refund':'paid',seededRefund);
  const hold=bookingHoldScope({code,date,start_min:start,end_min:end,room:'r4',marker});
  sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r4',?,?,?,?,'hold-test-token','blocked',?,?)`).run(code,date,hold.start_min,hold.end_min,marker,now,now);
  const get=table=>sqlite.prepare('SELECT * FROM '+table+' WHERE code=?').get(code);
  const request=(start_min,end_min)=>queuePaidBookingShortening(env,code,{expected_date:date,expected_start_min:start,
    expected_end_min:end,start_min,end_min});
  const action=(job,fields)=>updatePaidBookingShortening(env,{id:job.id,lease_token:job.lease_token,kind:'booking-resize',...fields});
  const checkpoint=job=>action(job,{action:'checkpoint',phase:'writing'});
  const finish=(job,receipt)=>action(job,{action:'complete',state:'succeeded',receipt});
  const verified=(target,released_segments)=>({...target,segments:bookingSegments(target),released_segments,
    observed_at:Date.now(),shortened:true,verified_blocked:true,no_conflicts:true});
  return {env,sqlite,get,request,action,checkpoint,finish,verified,advance:ms=>{now+=ms;}};
}

test('confirmed partial-refund booking releases only discarded hours and keeps financial history',async t=>{
  const f=await fixture(t);const oldInvoice=f.get('booking_payapp_requests');
  const own={date,start_min:780,end_min:960,marker},foreign={date,start_min:1080,end_min:1200,marker:'SFWEB:BFOREIGN'};
  f.sqlite.prepare('INSERT INTO spacecloud_worker_calendar(room,date,events_json,checked_at) VALUES(?,?,?,?)')
    .run('r4',date,JSON.stringify([own,foreign]),Date.now());
  assert.deepEqual([...await eligiblePaidBookingShorteningCodes(f.env,[code])],[code]);
  const [first,duplicate]=await Promise.all([f.request(870,930),f.request(870,930)]);
  assert.equal(first.id,duplicate.id);
  await assert.rejects(f.request(810,900),{code:'resize-state'});
  const job=await claimPaidBookingShortening(f.env);assert.equal(job.kind,'booking-resize');assert.equal(job.before.start_min,780);assert.equal(job.target.start_min,840);
  assert.equal(f.get('reservations').start_min,810,'local reservation stays at the old times until provider proof');
  await f.checkpoint(job);await f.checkpoint(job);
  await assert.rejects(f.finish(job,f.verified(job.target,[])),{code:'resize-proof'});
  const verified=f.verified(job.target,[{date,start_min:780,end_min:840,marker}]);
  assert.equal((await f.finish(job,verified)).state,'succeeded');
  assert.equal((await f.finish(job,verified)).state,'succeeded');
  const booking=f.get('booking_requests'),reservation=f.get('reservations'),hold=f.get('spacecloud_blocks');
  assert.deepEqual([booking.start_min,booking.end_min,booking.amount,booking.refund_amount,booking.status],[870,930,90000,45000,'confirmed']);
  assert.deepEqual([reservation.start_min,reservation.end_min,reservation.amount,reservation.refund_amount],[870,930,90000,45000]);
  assert.deepEqual([hold.start_min,hold.end_min,hold.state,hold.marker],[840,960,'blocked',marker]);
  assert.deepEqual(f.get('booking_payapp_requests'),oldInvoice);
  assert.deepEqual(JSON.parse(f.sqlite.prepare('SELECT events_json FROM spacecloud_worker_calendar').get().events_json),[foreign]);
  const latest=(await paidBookingShorteningRows(f.env,[code]))[0];assert.equal(latest.state,'succeeded');assert.equal(latest.target_start_min,870);
});

test('a time change after midnight updates both dates without moving the payment date',async t=>{
  const f=await fixture(t,{start:1410,end:1560,partial:false});
  await f.request(1440,1500);
  const job=await claimPaidBookingShortening(f.env);await f.checkpoint(job);
  assert.equal(job.target.date,'2026-12-23');
  const receipt=f.verified(job.target,[{date,start_min:1380,end_min:1440,marker},{date:'2026-12-23',start_min:60,end_min:120,marker}]);
  await f.finish(job,receipt);
  const reservation=f.get('reservations');
  assert.deepEqual([reservation.date,reservation.start_min,reservation.end_min,reservation.paid_at],['2026-12-23',0,60,'2026-12-05']);
  assert.equal(f.get('spacecloud_blocks').date,reservation.date);
});

test('unchecked or stale work keeps the full local occupancy and can be explicitly retried',async t=>{
  const f=await fixture(t);await f.request(870,930);
  const first=await claimPaidBookingShortening(f.env);await f.checkpoint(first);
  const proof=f.verified(first.target,[{date,start_min:780,end_min:840,marker}]);
  f.advance(31000);await assert.rejects(f.finish(first,proof),{code:'resize-proof'});
  await f.action(first,{action:'complete',state:'review'});
  assert.deepEqual([f.get('reservations').start_min,f.get('spacecloud_blocks').start_min],[810,780]);
  assert.equal((await paidBookingShorteningRows(f.env,[code]))[0].state,'review');
  await retryPaidBookingShortening(f.env,code);
  const again=await claimPaidBookingShortening(f.env);assert.equal(again.phase,'writing');assert.equal(again.id,first.id);
  assert.notEqual(again.lease_token,first.lease_token);await assert.rejects(f.checkpoint(first),{code:'resize-state'});
});

test('a full refund during an in-flight shortening releases only the new verified hold',async t=>{
  const f=await fixture(t);await f.request(870,930);
  const job=await claimPaidBookingShortening(f.env);await f.checkpoint(job);
  const refunded=await applyBookingPayment(f.env,{code,id:'120072911',state:'refunded',refund_amount:90000});assert.equal(refunded.ok,true);
  f.sqlite.prepare("UPDATE booking_payapp_requests SET status='refunded',refund_amount=90000 WHERE code=?").run(code);
  assert.equal(await releaseAfterPayment(f.env,code),undefined);assert.equal(await claimSyncJob(f.env),null);
  await f.finish(job,f.verified(job.target,[{date,start_min:780,end_min:840,marker}]));
  await sweepPaidResizeReleases(f.env);await sweepPaidResizeReleases(f.env);
  const release=await claimSyncJob(f.env);assert.equal(release.action,'release');
  assert.deepEqual([release.start_min,release.end_min],[840,960]);assert.equal(f.get('reservations').refund_amount,90000);
});

test('a full refund abandons an edit before any external write and maintenance releases the original hold',async t=>{
  const f=await fixture(t);await f.request(870,930);
  const job=await claimPaidBookingShortening(f.env);
  await applyBookingPayment(f.env,{code,id:'120072911',state:'refunded',refund_amount:90000});
  f.sqlite.prepare("UPDATE booking_payapp_requests SET status='refunded',refund_amount=90000 WHERE code=?").run(code);
  await assert.rejects(f.checkpoint(job),{code:'resize-state'});
  await f.action(job,{action:'complete',state:'review'});
  await sweepPaidResizeReleases(f.env);
  assert.equal((await paidBookingShorteningRows(f.env,[code]))[0].state,'abandoned');
  const release=await claimSyncJob(f.env);assert.equal(release.action,'release');
  assert.deepEqual([release.start_min,release.end_min],[780,960]);
});

test('a partial-cancellation notice reaching gross does not strand a resize already in progress',async t=>{
  const f=await fixture(t);await f.request(870,930);
  const job=await claimPaidBookingShortening(f.env);await f.checkpoint(job);
  await applyBookingPayment(f.env,{code,id:'120072911',state:'refund_pending',refund_amount:90000});
  f.sqlite.prepare('UPDATE booking_payapp_requests SET refund_amount=90000 WHERE code=?').run(code);
  await f.finish(job,f.verified(job.target,[{date,start_min:780,end_min:840,marker}]));
  assert.equal(f.get('reservations').status,'confirmed');
  assert.equal(f.get('reservations').refund_amount,90000);
  assert.equal(await claimSyncJob(f.env),null);
});

test('the source worker can claim and commit a resize only through its authenticated control route',async t=>{
  const f=await fixture(t),background=[];
  await f.request(870,930);
  const call=(body,token=f.env.SPACECLOUD_WORKER_TOKEN)=>sourceControl({env:f.env,waitUntil:task=>background.push(task),
    request:new Request('https://socialfactory.co.kr/api/internal/spacecloud-source',{method:'POST',
      headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)})});
  assert.equal((await call({action:'claim'},'invalid')).status,401);
  const {job}=await (await call({action:'claim'})).json();
  const leased={kind:job.kind,id:job.id,lease_token:job.lease_token};
  const receipt=f.verified(job.target,[{date,start_min:780,end_min:840,marker}]);
  assert.equal((await call({...leased,action:'complete',state:'succeeded',receipt})).status,409);
  assert.equal((await call({...leased,action:'checkpoint',phase:'writing'})).status,200);
  assert.equal((await call({...leased,action:'complete',state:'succeeded',receipt})).status,200);
  await Promise.all(background);
  assert.equal(f.get('reservations').start_min,870);
});

test('already changed, misaligned, extended, and under-one-hour requests cannot enqueue',async t=>{
  const f=await fixture(t);
  for(const values of [[810,930],[780,930],[811,930],[870,900],[810,960]])await assert.rejects(f.request(...values),{code:'resize-scope'});
  f.sqlite.prepare('UPDATE reservations SET refund_amount=40000 WHERE code=?').run(code);
  assert.deepEqual([...await eligiblePaidBookingShorteningCodes(f.env,[code])],[]);
  await assert.rejects(f.request(870,930),{code:'resize-state'});
  assert.equal(await claimPaidBookingShortening(f.env),null);
});
