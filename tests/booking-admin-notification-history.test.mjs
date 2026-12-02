import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {prepareBookings} from '../functions/_lib/booking.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';
import {onRequestGet} from '../functions/api/admin/booking-requests.js';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(read('schema.sql'));t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){sqlite.exec('BEGIN');try{const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const env={DB,ADMIN_KEY:'test-notification-admin'};await prepareBookings(env);await ensureBookingNotifications(env);
  const list=async()=>{const response=await onRequestGet({env,request:new Request('https://example.test/api/admin/booking-requests',{headers:{authorization:'Bearer '+env.ADMIN_KEY}})});return {response,body:await response.json()};};
  return {sqlite,env,list};
}

test('notification history keeps the ordinary list available before the bundle operator table exists',async t=>{
  const f=await fixture(t);
  // Reproduce a pre-migration database using this isolated in-memory fixture.
  f.sqlite.exec('DROP TABLE booking_bundle_operator_notices; DROP TABLE booking_bundle_operator_events; DROP TABLE booking_bundle_operator_policy;');
  f.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,updated_at)
    VALUES('B-ORDINARY','confirmed',0,'staff0','1234','accepted','2026-12-02 12:00:00')`).run();
  const {response,body}=await f.list();assert.equal(response.status,200);assert.equal(body.ok,true);
  assert.deepEqual(body.recentNotifications.map(n=>[n.code,n.kind,n.recipient,n.state]),[['B-ORDINARY','confirmed','staff0','accepted']]);
  for(const name of ['booking_bundle_operator_notices','booking_bundle_operator_events','booking_bundle_operator_policy'])
    assert.equal(f.sqlite.prepare('SELECT name FROM sqlite_master WHERE name=?').get(name),undefined);
});

test('the combined recent history includes both bundle operators in the newest forty entries without touching customer deliveries',async t=>{
  const f=await fixture(t);
  // Use the current schema while keeping notification policy activation empty.
  const policyBefore=f.sqlite.prepare('SELECT * FROM booking_bundle_operator_policy').all();
  for(let i=0;i<40;i++)f.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,created_at,updated_at)
    VALUES(?,'confirmed',0,'staff0','1234','accepted',?,?)`).run('B-'+String(i).padStart(2,'0'),'2026-12-02 12:00:'+String(i).padStart(2,'0'),'2026-12-02 12:00:'+String(i).padStart(2,'0'));
  f.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,updated_at)
    VALUES('operator-test','test',0,'staff0','1234','accepted','2026-12-02 15:00:00')`).run();
  for(const [recipient,last4,state,time] of [['staff0','1234','accepted','2026-12-02 13:00:01'],['staff1','5678','unknown','2026-12-02 13:00:00']])
    f.sqlite.prepare(`INSERT INTO booking_bundle_operator_notices(code,kind,version,recipient,recipient_hash,last4,state,message_id,confirmation_hash,created_at,updated_at)
      VALUES('G-BUNDLE','bundle_confirmed',0,?,'PRIVATE_RECIPIENT_HASH',?,?,'PRIVATE_MESSAGE_ID','PRIVATE_CONFIRMATION_HASH',?,?)`).run(recipient,last4,state,time,time);
  f.sqlite.prepare(`INSERT INTO booking_bundle_notifications(code,recipient_hash,last4,confirmation_hash,state)
    VALUES('G-BUNDLE','PRIVATE_CUSTOMER_HASH','9876','PRIVATE_CUSTOMER_CONFIRMATION','queued')`).run();
  const customerBefore=f.sqlite.prepare('SELECT * FROM booking_bundle_notifications').all();
  const {response,body}=await f.list();assert.equal(response.status,200);assert.equal(body.recentNotifications.length,40);
  assert.deepEqual(body.recentNotifications.slice(0,2).map(n=>[n.code,n.kind,n.recipient,n.last4,n.state]),
    [['G-BUNDLE','bundle_confirmed','staff0','1234','accepted'],['G-BUNDLE','bundle_confirmed','staff1','5678','unknown']]);
  assert.equal(body.recentNotifications[2].code,'B-39');assert.equal(body.recentNotifications.at(-1).code,'B-02');
  assert(!body.recentNotifications.some(n=>n.code==='operator-test'||n.recipient==='customer'));
  for(const notice of body.recentNotifications)assert.deepEqual(Object.keys(notice).sort(),['code','kind','last4','recipient','state','updated_at']);
  assert(!JSON.stringify(body).includes('PRIVATE_'));
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_bundle_notifications').all(),customerBefore);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_bundle_operator_notices').get().n,2);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_bundle_operator_policy').all(),policyBefore);
});

test('notification history UI distinguishes both bundle operators and preserves ordinary customer labels with escaped values',async()=>{
  const nodes=new Map(),node=key=>{if(!nodes.has(key))nodes.set(key,{innerHTML:'',textContent:'',value:'',addEventListener(){}});return nodes.get(key);};
  const notices=[
    {code:'G-BUNDLE',kind:'bundle_confirmed',recipient:'staff0',last4:'1234',state:'accepted',updated_at:'2026-12-02 12:03:00'},
    {code:'G-BUNDLE',kind:'bundle_confirmed',recipient:'staff1',last4:'5678',state:'unknown',updated_at:'2026-12-02 12:02:00'},
    {code:'B-ROOM',kind:'payment_ready',recipient:'customer',last4:'9876',state:'queued',updated_at:'2026-12-02 12:01:00'},
    {code:'<img src=x>',kind:'confirmed',recipient:'customer',last4:'9876',state:'skipped',updated_at:'2026-12-02 12:00:00'}
  ];
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const A={$:node,esc,won:n=>n+'원',LOAD:{},guard:()=>false,toast(){},emptyMsg:message=>message,
    api:async path=>path==='/api/admin/booking-requests'?{results:[],recentNotifications:notices}:{ready:true,results:[],inquiries:[]}};
  vm.runInNewContext(read('js/admin-bookings.js'),{window:{SF_ADMIN:A},URL,Set,console});await A.LOAD.booking();
  const markup=node('#booking-recent-notices').innerHTML;
  assert.match(markup,/일괄대관 결제 완료/);assert.match(markup,/운영자 1 문자 · 끝번호 1234/);assert.match(markup,/운영자 2 문자 · 끝번호 5678/);
  assert.match(markup,/발송사 접수/);assert.match(markup,/전송 결과 확인 필요/);assert.match(markup,/고객 문자/);assert.match(markup,/고객 알림톡/);
  assert.match(markup,/&lt;img src=x&gt;/);assert(!markup.includes('<img'));
});
