import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {prepareBookings} from '../functions/_lib/booking.js';
import {kstToday,addDaysIso} from '../functions/_lib/admin.js';
import {ensureBookingNotifications} from '../functions/_lib/booking-notify.js';
import {onRequestGet,onRequestPatch} from '../functions/api/admin/booking-requests.js';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const origin='https://booking-recovery.test',runner='https://runner.example.workers.dev',code='B261204-ORPHAN01';
const cloudStatus=()=>({ok:true,enabled:true,allow_writes:true,login_saved:true,public_login_saved:true,
  runner:{busy:false,review:false},budget:{utc_day:new Date().toISOString().slice(0,10),utc_month:new Date().toISOString().slice(0,7),
    daily_limit_ms:5400000,daily_reserved_ms:0,monthly_limit_ms:7200000,monthly_reserved_ms:0,rolling_32d_limit_ms:7200000,rolling_32d_reserved_ms:0}});

async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(read('schema.sql'));t.after(()=>sqlite.close());
  const hooks={};let tail=Promise.resolve();
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async run(){await hooks.beforeRun?.(sql,args);return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){const task=tail.then(async()=>{await hooks.beforeBatch?.();sqlite.exec('BEGIN');try{
      const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;
    }catch(error){sqlite.exec('ROLLBACK');throw error;}});tail=task.catch(()=>{});return task;}};
  const env={DB,ADMIN_KEY:'test-only-recovery-admin',SPACECLOUD_SYNC_ENABLED:'true',SPACECLOUD_RUNNER_URL:runner,
    CLOUD_ADMIN_TOKEN:'test-only-cloud-private-admission-token-123456',SPACECLOUD_WORKER_TOKEN:'test-only-cloud-worker-private-token-123456',
    PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-only-merchant',PAYAPP_LINKKEY:'test-only-link',PAYAPP_LINKVAL:'test-only-value',
    PAYAPP_REQUESTKEY:'test-only-request',PAYAPP_SITE_URL:origin};
  await prepareBookings(env);await ensureBookingNotifications(env);
  const date=addDaysIso(kstToday(),10);
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
    customer_name,phone,purpose,requests,options_json,amount,consent,notice_version,payment_status,memo)
    VALUES(?,?,'original-fingerprint','awaiting_payment','r3',?,600,720,8,
      '예약자','010-1234-5678','meeting','원문 고객 요청','["microphone"]',50000,1,'original-notice','sync_pending','기존 운영자 메모')`)
    .run(code,'original-submission',date);
  const request=(admin=true,site=origin)=>new Request(origin+'/api/admin/booking-requests',{method:'PATCH',
    headers:{origin:site,'content-type':'application/json',...(admin?{authorization:'Bearer '+env.ADMIN_KEY}:{})},
    body:JSON.stringify({action:'repair-sync',code,payment_link_mode:'automatic',expected_amount:1})});
  const repair=async(admin=true,site=origin)=>{const response=await onRequestPatch({env,request:request(admin,site)});return {response,body:await response.json()};};
  const list=async()=>{const response=await onRequestGet({env,request:new Request(origin+'/api/admin/booking-requests',{
    headers:{authorization:'Bearer '+env.ADMIN_KEY}})});return {response,body:await response.json()};};
  const row=()=>sqlite.prepare('SELECT * FROM booking_requests WHERE code=?').get(code);
  const addNotice=(kind,state='queued',recipient='customer',id=null)=>sqlite.prepare(`INSERT INTO booking_notifications
    (code,kind,version,recipient,last4,state,message_id) VALUES(?,?,0,?,'5678',?,?)`).run(code,kind,recipient,state,id);
  const addBlock=(state='pending')=>sqlite.prepare(`INSERT INTO spacecloud_blocks
    (code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r3',?,600,720,?,'PRIVATE_HOLD_TOKEN',?,1,1)`).run(code,date,'SFWEB:'+code,state);
  const addProvider=()=>sqlite.prepare(`INSERT INTO booking_payapp_requests
    (code,kind,label,amount,token,status,merchant_account,merchant_userid)
    VALUES(?,'room','원래 청구',50000,'PRIVATE_PROVIDER_TOKEN','creating','blank','original-merchant')`).run(code);
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url:String(url),method:options?.method});
    if(String(url)===runner+'/status'){await hooks.onStatus?.();return Response.json(cloudStatus());}
    if(String(url)===runner+'/run')return Response.json({ok:true,scheduled:true});
    throw Error('Payment, messages and browser operations are forbidden in this test');
  });
  return {sqlite,env,hooks,date,row,list,repair,addNotice,addBlock,addProvider,calls};
}

test('repair requires same-origin administrator access before any runner request or booking mutation',async t=>{
  const f=await fixture(t),before=f.row();
  assert.equal((await f.repair(false)).response.status,401);
  assert.equal((await f.repair(true,'https://other.test')).response.status,403);
  assert.deepEqual(f.row(),before);assert.deepEqual(f.calls,[]);
});

test('an orphan is recovered under its original receipt with direct-link policy and no provider or message calls',async t=>{
  const f=await fixture(t),before=f.row();
  for(const kind of ['received','payment_ready','unpaid_expired'])f.addNotice(kind);
  f.addNotice('confirmed','queued','staff0');
  f.sqlite.prepare(`INSERT INTO booking_notifications(code,kind,version,recipient,last4,state,message_id)
    VALUES(?,'received',1,'customer','5678','accepted','old-delivery'),(?,'received',2,'customer','5678','unknown',NULL)`).run(code,code);
  const listed=await f.list();assert.equal(listed.response.status,200);assert.equal(listed.body.results[0].can_repair_sync,true);
  const {response,body}=await f.repair();assert.equal(response.status,202);assert.equal(body.ok,true);
  const after=f.row();assert.equal(after.payment_link_mode,'direct');assert.equal(after.payment_expires_at,f.date+' 10:00:00');
  for(const field of Object.keys(before).filter(key=>!['payment_link_mode','payment_expires_at','updated_at','expires_at'].includes(key)))
    assert.equal(after[field],before[field],field);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_requests').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM booking_payapp_requests').get().n,0);
  const block=f.sqlite.prepare('SELECT * FROM spacecloud_blocks').get();
  assert.equal(block.code,code);assert.equal(block.state,'pending');assert.equal(block.date,before.date);
  assert.equal(block.start_min,before.start_min);assert.equal(block.end_min,before.end_min);
  assert.equal(f.sqlite.prepare("SELECT COUNT(*) n FROM spacecloud_sync_jobs WHERE booking_code=? AND action='block' AND state='queued'").get(code).n,1);
  for(const kind of ['received','payment_ready','unpaid_expired'])assert.equal(f.sqlite.prepare('SELECT state FROM booking_notifications WHERE kind=? AND version=0').get(kind).state,'skipped');
  assert.deepEqual(f.sqlite.prepare("SELECT state,message_id FROM booking_notifications WHERE kind='received' AND version>0 ORDER BY version").all()
    .map(row=>[row.state,row.message_id]),[['accepted','old-delivery'],['unknown',null]]);
  assert.equal(f.sqlite.prepare("SELECT state FROM booking_notifications WHERE recipient='staff0'").get().state,'queued');
  assert.deepEqual(f.calls.map(call=>call.url),[runner+'/status',runner+'/run']);
  assert(!JSON.stringify(body).includes('PRIVATE_'));assert(!JSON.stringify(body).includes('access_token'));
  assert.equal((await f.list()).body.results[0].can_repair_sync,false);
  assert.equal((await f.repair()).response.status,409);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sync_jobs').get().n,1);
});

test('repair never changes an issued invoice or a financial, terminal, cancelled or already linked booking',async t=>{
  const changes=[
    f=>f.addProvider(),
    f=>f.sqlite.exec("UPDATE booking_requests SET payment_id='123456'"),
    f=>f.sqlite.exec("UPDATE booking_requests SET payment_url='https://example.test/original'"),
    f=>f.sqlite.exec("UPDATE booking_requests SET paid_at='2026-12-04 10:00:00'"),
    f=>f.sqlite.exec('UPDATE booking_requests SET refund_amount=1'),
    f=>f.sqlite.exec("UPDATE booking_requests SET status='cancelled',payment_status='cancelled'"),
    f=>f.sqlite.exec("UPDATE booking_requests SET status='confirmed',payment_status='paid'"),
    f=>f.sqlite.exec("UPDATE booking_requests SET payment_status='creating'"),
    f=>f.sqlite.exec("UPDATE booking_requests SET expiry_requested_at='2026-12-04 10:00:00'"),
    f=>f.sqlite.exec("UPDATE booking_requests SET date='2000-01-01'"),
    f=>f.sqlite.prepare('INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES(?,?,1)').run('123456',code),
    f=>f.addBlock('pending'),f=>f.addBlock('blocked'),f=>f.addBlock('review'),f=>f.addBlock('released'),
    f=>f.sqlite.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,state,created_at,updated_at)
      VALUES('old-job',?,'r3','release','cancelled',1,1)`).run(code)
  ];
  for(const change of changes){const f=await fixture(t);change(f);const before=f.row();
    const provider=f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all();
    assert.equal((await f.list()).body.results[0].can_repair_sync,false);
    assert.equal((await f.repair()).response.status,409);assert.deepEqual(f.row(),before);
    assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all(),provider);
  }
});

test('a claimed customer lifecycle message blocks repair and leaves its history untouched',async t=>{
  const f=await fixture(t);f.addNotice('payment_ready','sending');f.addNotice('received');
  const before=f.sqlite.prepare('SELECT * FROM booking_notifications ORDER BY kind').all();
  assert.equal((await f.list()).body.results[0].can_repair_sync,false);
  assert.equal((await f.repair()).response.status,409);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_notifications ORDER BY kind').all(),before);
  assert.equal(f.row().payment_link_mode,'automatic');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_blocks').get().n,0);
});

test('atomic recovery rechecks financial and sending changes after the admission check',async t=>{
  for(const change of [f=>f.addProvider(),f=>f.addNotice('payment_ready','sending')]){
    const f=await fixture(t),before=f.row();let changed=false;
    f.hooks.onStatus=()=>{if(!changed){changed=true;change(f);}};
    assert.equal((await f.repair()).response.status,409);assert.equal(changed,true);
    assert.deepEqual(f.row(),before);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_blocks').get().n,0);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sync_jobs').get().n,0);
    assert.equal(f.calls.filter(call=>call.url===runner+'/run').length,0);
  }
});

test('a durable queue write failure rolls back mode, deadline, hold and unsent notice changes together',async t=>{
  const f=await fixture(t);f.addNotice('received');const before=f.row();let failed=false;
  f.hooks.beforeRun=sql=>{
    if(/INSERT(?: OR IGNORE)? INTO spacecloud_sync_jobs/.test(sql)){
      failed=true;throw Error('test durable queue failure');
    }
  };
  assert.equal((await f.repair()).response.status,500);assert.equal(failed,true);assert.deepEqual(f.row(),before);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_blocks').get().n,0);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sync_jobs').get().n,0);
  assert.equal(f.sqlite.prepare('SELECT state FROM booking_notifications').get().state,'queued');
  assert.equal(f.calls.filter(call=>call.url===runner+'/run').length,0);
});

test('repair fails closed when merchant, synchronization or cloud admission is unavailable',async t=>{
  for(const mutate of [f=>delete f.env.PAYAPP_REQUESTKEY,f=>f.env.SPACECLOUD_SYNC_ENABLED='false',
    f=>delete f.env.CLOUD_ADMIN_TOKEN,f=>delete f.env.SPACECLOUD_WORKER_TOKEN]){
    const f=await fixture(t);mutate(f);const before=f.row();const result=await f.repair();
    assert.equal(result.response.status,503);assert.deepEqual(f.row(),before);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_blocks').get().n,0);
    assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM spacecloud_sync_jobs').get().n,0);
  }
});

test('recovery-message hook requires same-origin admin access and a bounded current payment identity',async t=>{
  const f=await fixture(t),before=f.row();
  const notify=(extra={},headers={})=>onRequestPatch({env:f.env,request:new Request(origin+'/api/admin/booking-requests',{
    method:'PATCH',headers:{origin,authorization:'Bearer '+f.env.ADMIN_KEY,'content-type':'application/json',...headers},
    body:JSON.stringify({code,action:'notify-recovery',expected_payment_id:'123456',expected_amount:50000,...extra})})});
  assert.equal((await notify({},{authorization:''})).status,401);
  assert.equal((await notify({},{origin:'https://other.test'})).status,403);
  for(const extra of [{expected_payment_id:''},{expected_payment_id:'not-a-payment'},{expected_amount:'50000'},
    {expected_amount:999},{expected_amount:1.5},{expected_amount:Number.MAX_SAFE_INTEGER+1}])
    assert.equal((await notify(extra)).status,400);
  assert.deepEqual(f.row(),before);assert.deepEqual(f.calls,[]);
});

function uiHarness(rows,{ready=true,syncReady=true,enabled=true,confirm=()=>true}={}) {
  const nodes=new Map(),calls=[];
  const node=key=>{if(!nodes.has(key))nodes.set(key,{innerHTML:'',textContent:'',value:'',disabled:false,listeners:{},
    addEventListener(name,fn){this.listeners[name]=fn;}});return nodes.get(key);};
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const A={$:node,esc,guard:()=>false,won:n=>n+'원',emptyMsg:text=>text,err(){},toast(){},LOAD:{},
    optionBadges:()=>'',requestNote:()=>'',
    api:async(path,options)=>{if(options){calls.push({path,options});return {message:'복구 요청 완료'};}
      return path==='/api/admin/booking-requests'?{results:rows,sync:{enabled,ready:syncReady}}:{ready,results:[],inquiries:[]};}};
  vm.runInNewContext(read('js/admin-bookings.js'),{window:{SF_ADMIN:A,confirm},location:{origin},document:{querySelectorAll:()=>[]},navigator:{},URL,Date,console});
  return {A,node,calls};
}

test('admin shows only server-approved recovery, describes quiet existing-receipt recovery, and submits no payment issuance fields',async()=>{
  const base={code,customer_name:'기존 예약자',date:'2099-12-22',start_min:600,end_min:720,room:'r3',people:8,amount:50000,
    phone:'010-1234-5678',purpose:'meeting',status:'awaiting_payment',payment_status:'sync_pending',can_repair_sync:true};
  const h=uiHarness([base,{...base,code:'B-HIDDEN',can_repair_sync:false},{...base,code:'B-OLD',can_repair_sync:undefined}]);
  await h.A.LOAD.booking();const cards=h.node('#booking-request-list').innerHTML.split('<details class="card mt">').slice(1);
  assert.match(cards[0],/기존 신청 연동 복구/);assert.match(cards[0],/이 접수번호와 기존 일정·금액/);
  assert.match(cards[0],/신청 접수·결제 안내·미결제 만료 알림은 자동으로 보내지 않습니다/);
  assert.match(cards[0],/이용 시작 전까지/);assert.match(cards[0],/결제 후 예약 확정 알림은 유지/);
  for(const card of cards.slice(1))assert(!card.includes('data-booking-action="repair-sync"'));
  const button={dataset:{bookingAction:'repair-sync',code},disabled:false};
  h.node('#view-booking').listeners.click({target:{closest:selector=>selector==='[data-booking-action]'?button:null}});
  assert.equal(h.calls.length,1);assert.equal(h.calls[0].options.method,'PATCH');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[0].options.body)),{code,action:'repair-sync',external_checked:false,resume_payment:false});
  assert.match(read('admin.html'),/admin-bookings\.js\?v=booking-payment-reminder-20261213/);
  for(const config of [{ready:false},{syncReady:false}]){const unavailable=uiHarness([base],config);await unavailable.A.LOAD.booking();
    assert.match(unavailable.node('#booking-request-list').innerHTML,/data-booking-action="repair-sync"[^>]+disabled/);}
  const disabled=uiHarness([base],{enabled:false});await disabled.A.LOAD.booking();
  assert(!disabled.node('#booking-request-list').innerHTML.includes('data-booking-action="repair-sync"'));
});

test('recovery-message UI offers a single fixed-purpose send for a direct blocked unpaid link and preserves receipt states',async()=>{
  const base={code,customer_name:'기존 예약자',date:'2099-12-22',start_min:600,end_min:720,room:'r3',people:8,amount:50000,
    phone:'010-1234-5678',purpose:'meeting',status:'awaiting_payment',payment_status:'pending',payment_link_mode:'direct',
    payment_id:'123456',payment_url:origin+'/booking-status?code='+code+'&t=original',sync_state:'blocked',notifications:[]};
  const hidden=['accepted','sending','unknown','failed','queued','skipped'].map((state,index)=>({...base,code:'B-SENT-'+index,
    notifications:[{kind:'recovery_link',recipient:'customer',last4:'5678',state}]}));
  const h=uiHarness([base,...hidden,{...base,code:'B-AUTO',payment_link_mode:'automatic'},
    {...base,code:'B-UNSYNCED',sync_state:'pending'},{...base,code:'B-NO-INVOICE',payment_id:null},
    {...base,code:'B-PAID',status:'confirmed',payment_status:'paid',paid_at:'2026-12-04 12:00:00'}]);
  await h.A.LOAD.booking();const cards=h.node('#booking-request-list').innerHTML.split('<details class="card mt">').slice(1);
  assert.match(cards[0],/사과·결제 링크 문자 보내기/);assert.match(cards[0],/기존 신청의 고객 번호로 고정된 사과문/);
  assert.match(cards[0],/한 번 보냅니다/);assert.match(cards[0],/미결제 만료 자동 알림은 추가 발송하지 않습니다/);
  for(const card of cards.slice(1))assert(!card.includes('data-booking-action="notify-recovery"'));
  for(const card of cards.slice(1,hidden.length+1)){assert.match(card,/복구 사과·결제 링크/);assert.match(card,/고객 문자/);}
  const button={dataset:{bookingAction:'notify-recovery',code,expectedPaymentId:'123456',expectedAmount:'50000'},disabled:false};
  h.node('#view-booking').listeners.click({target:{closest:selector=>selector==='[data-booking-action]'?button:null}});
  assert.equal(h.calls.length,1);const body=JSON.parse(JSON.stringify(h.calls[0].options.body));
  assert.equal(body.action,'notify-recovery');assert.equal(body.expected_payment_id,'123456');assert.equal(body.expected_amount,50000);
  assert(!('phone' in body));assert(!('message' in body));assert(!('url' in body));
});

test('the reissued booking card offers the reminder, confirms the send and submits only the displayed invoice',async()=>{
  const row={code,customer_name:'고객',date:'2099-12-22',start_min:600,end_min:720,room:'r3',people:8,amount:50000,
    status:'awaiting_payment',payment_status:'pending',payment_id:'123456',payment_expires_at:'2099-12-22 10:00:00',
    payment_url:origin+'/booking-status?code='+code+'&t=original',reissued_from:'B-OLD',can_send_payment_reminder:true};
  let allow=false;
  const h=uiHarness([row,{...row,code:'B-DONE',can_send_payment_reminder:false}],{confirm:()=>allow});
  await h.A.LOAD.booking();
  const cards=h.node('#booking-request-list').innerHTML.split('<details class="card mt">').slice(1);
  assert.match(cards[0],/고객에게 결제 안내 다시 보내기/);assert.match(cards[0],/장문문자로 보냅니다/);
  assert.doesNotMatch(cards[1],/data-booking-action="notify-payment"/);
  const button={dataset:{bookingAction:'notify-payment',code,expectedPaymentId:'123456',expectedAmount:'50000'},disabled:false};
  const click=()=>h.node('#view-booking').listeners.click({target:{closest:selector=>selector==='[data-booking-action]'?button:null}});
  click();assert.equal(h.calls.length,0);
  allow=true;click();assert.equal(h.calls.length,1);
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls[0].options.body)),{code,action:'notify-payment',expected_payment_id:'123456',expected_amount:50000,external_checked:false,resume_payment:false});
});
