import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {prepareBookings} from '../functions/_lib/booking.js';
import {onRequestGet} from '../functions/api/booking/payment-status.js';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const now=Date.parse('2026-12-04T12:00:00+09:00'),origin='https://example.test',code='B-DEADLINE';
async function fixture(t,{block=true,mode='automatic',approved='2026-12-04 11:40:00',expires=null,reissued=null}={}) {
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{throw Error('Status reads must not issue requests to payment or calendar providers');});
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(read('schema.sql'));t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){sqlite.exec('BEGIN');try{const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const env={DB,BOOKING_PAYMENT_HOLD_MINUTES:'60',PAYAPP_ENABLED:'1',PAYAPP_SITE_URL:origin,
    PAYAPP_USERID:'test-seller',PAYAPP_LINKKEY:'test-key',PAYAPP_LINKVAL:'test-value',PAYAPP_REQUESTKEY:'test-request'};
  await prepareBookings(env);
  sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,customer_name,phone,
    purpose,amount,consent,notice_version,payment_status,payment_id,approved_at,payment_expires_at,payment_link_mode,reissued_from)
    VALUES(?,'deadline-test','test','awaiting_payment','r3','2026-12-06',600,720,4,'테스트','01012345678','meeting',30000,1,'test','pending','123456',?,?,?,?)`)
    .run(code,approved,expires,mode,reissued);
  sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,pay_url,status,merchant_account,merchant_userid)
    VALUES(?,'room','대관',30000,'current-private-token','123456','https://payapp.kr/existing','requested','blank','test-seller')`).run(code);
  if(block)sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
    VALUES(?,'r3','2026-12-06',600,720,?,'block-private-token','blocked',?,?)`).run(code,'SFWEB:'+code,now,now);
  const get=async(token='current-private-token',id=code)=>{
    const response=await onRequestGet({env,request:new Request(origin+'/api/booking/payment-status?code='+encodeURIComponent(id)+'&t='+encodeURIComponent(token))});
    return {response,body:await response.json()};
  };
  return {env,sqlite,get};
}

test('the authenticated status exposes the exact shared sixty-minute deadline in Korean time without issuing or replacing an invoice',async t=>{
  const f=await fixture(t),before=f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all();
  const {response,body}=await f.get();assert.equal(response.status,200);
  assert.equal(body.payment_deadline,'2026-12-04T12:40:00+09:00');assert.equal(body.payment_deadline_elapsed,false);
  assert.equal(body.can_start_payment,true);assert.equal(body.can_pay,false);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all(),before);
  assert(!JSON.stringify(body).includes('current-private-token'));
  const denied=await f.get('wrong-token');assert.equal(denied.response.status,404);assert.equal(denied.body.payment_deadline,undefined);
});

test('deadline expiry is visible before the background sweep changes the pending invoice state',async t=>{
  const f=await fixture(t,{approved:'2026-12-04 10:30:00'}),{body}=await f.get();
  assert.equal(body.status,'requested');assert.equal(body.payment_deadline,'2026-12-04T11:30:00+09:00');
  assert.equal(body.payment_deadline_elapsed,true);assert.equal(body.can_start_payment,false);assert.equal(body.can_pay,false);
  assert.equal(f.sqlite.prepare('SELECT status FROM booking_requests WHERE code=?').get(code).status,'awaiting_payment');
});

test('legacy expired bookings with no recorded deadline never display a time recomputed under a newer policy',async t=>{
  const f=await fixture(t,{approved:'2026-12-04 10:30:00'});
  f.sqlite.prepare("UPDATE booking_requests SET status='expired',payment_status='cancelled' WHERE code=?").run(code);
  f.sqlite.prepare("UPDATE booking_payapp_requests SET status='cancelled' WHERE code=?").run(code);
  f.sqlite.prepare("UPDATE spacecloud_blocks SET state='released' WHERE code=?").run(code);
  const {body}=await f.get();assert.equal(body.status,'expired');assert.equal(body.payment_deadline,null);assert.equal(body.payment_deadline_elapsed,false);
  f.sqlite.prepare('UPDATE booking_requests SET payment_expires_at=? WHERE code=?').run('2026-12-04 10:45:00',code);
  const recorded=await f.get();assert.equal(recorded.body.payment_deadline,'2026-12-04T10:45:00+09:00');assert.equal(recorded.body.payment_deadline_elapsed,true);
});

test('a recorded original deadline stays accurate when the current automatic hold policy changes',async t=>{
  const f=await fixture(t,{approved:'2026-12-04 11:40:00',expires:'2026-12-04 11:55:00'}),{body}=await f.get();
  assert.equal(body.payment_deadline,'2026-12-04T11:55:00+09:00');assert.equal(body.payment_deadline_elapsed,true);assert.equal(body.can_start_payment,false);
});

test('direct, reissued and nonsynchronized invoices show their actual persisted deadline capped at the use start',async t=>{
  for(const variant of [{mode:'direct'},{reissued:'B-ORIGINAL'},{block:false}])await t.test(JSON.stringify(variant),async sub=>{
    const f=await fixture(sub,{approved:'2026-12-03 10:00:00',expires:'2026-12-07 10:00:00',...variant}),{body}=await f.get();
    assert.equal(body.payment_deadline,'2026-12-06T10:00:00+09:00');assert.equal(body.payment_deadline_elapsed,false);assert.equal(body.can_start_payment,true);
  });
});

test('archived tokens and non-room invoices expose no unrelated booking deadline, and nonfinite deadlines serialize as null',async t=>{
  const f=await fixture(t,{block:false,expires:'not-a-date'}),{body}=await f.get();
  assert.equal(body.payment_deadline,null);assert.equal(body.payment_deadline_elapsed,false);
  f.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,replaced_for,merchant_account,merchant_userid)
    VALUES('VOID-OLD','room','교체 전',20000,'archived-private-token','123455','cancelled',?,'blank','test-seller')`).run(code);
  const archived=await f.get('archived-private-token');assert.equal(archived.body.status,'replaced');
  assert.equal(archived.body.payment_deadline,null);assert.equal(archived.body.payment_deadline_elapsed,false);assert.equal(archived.body.booking,undefined);
  f.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,status,merchant_account,merchant_userid)
    VALUES('OFFICE-TEST','office','사무실',30000,'office-private-token','123457','requested','blank','test-seller')`).run();
  const office=await f.get('office-private-token','OFFICE-TEST');assert.equal(office.body.kind,'office');assert.equal(office.body.payment_deadline,null);
});

const pending={ok:true,code,kind:'room',label:'공간대관',amount:30000,status:'requested',
  booking:{room:'r3',date:'2026-12-06',start_min:600,end_min:720,people:4,status:'awaiting_payment',payment_status:'pending'},
  sync:{state:'blocked'},payment_deadline:'2026-12-04T12:40:35+09:00',payment_deadline_elapsed:false,
  can_start_payment:true,can_pay:true,can_cancel:true};
const response=body=>({ok:true,json:async()=>body});
function screen(fetcher) {
  const nodes=new Map(),timers=new Map(),navigations=[];let serial=0;
  const node=id=>{
    if(!nodes.has(id))nodes.set(id,{textContent:id==='payment-open'?'페이앱으로 결제하기':'',hidden:id==='payment-fallback',disabled:false,checked:false,value:'',children:[],events:{},
      addEventListener(type,fn){this.events[type]=fn;},append(...items){this.children.push(...items);},replaceChildren(...items){this.children=items;},removeAttribute(name){delete this[name];},reportValidity(){return true;}});
    return nodes.get(id);
  };
  // A wrong client clock must not decide whether a server-approved link expires.
  class WrongClock extends Date {static now(){return Date.parse('2099-01-01T00:00:00Z');}}
  vm.runInNewContext(read('js/booking-status.js'),{document:{getElementById:node,createElement:()=>node(Symbol())},window:{confirm:()=>true},Date:WrongClock,
    location:{search:'?code='+code+'&t=test-token',assign:url=>navigations.push(url)},URLSearchParams,URL,AbortController,fetch:fetcher,
    setTimeout(fn,ms){const id=++serial;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),console});
  return {node,timers,navigations,async flush(){await new Promise(resolve=>setImmediate(resolve));},async poll(){const timer=[...timers].find(([,value])=>value.ms===2000);assert(timer);timers.delete(timer[0]);timer[1].fn();await this.flush();}};
}

test('customer status displays the precise Korean deadline using the server expiry decision rather than the client clock',async()=>{
  let posts=0;const h=screen(async(_url,options)=>{if(options.method==='POST')posts++;return response(pending);});await h.flush();
  const detail=h.node('payment-detail').children.map(child=>child.textContent).join('|');
  assert(detail.includes('결제 기한 (한국시간)|2026-12-04 12:40:35'));
  assert.equal(h.node('payment-consent').hidden,false);assert.equal(posts,0);assert.deepEqual(h.navigations,[]);
});

test('a server-expired pending invoice stops checkout before sweep without claiming payment is merely delayed',async()=>{
  let gets=0,posts=0;const h=screen(async(_url,options)=>{
    if(options.method==='POST'){posts++;return response({ok:true,pending:true});}
    gets++;return response({...pending,can_pay:false,...(gets>1?{payment_deadline_elapsed:true,can_start_payment:false}:{})});
  });
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();await h.poll();
  assert.equal(posts,1);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('payment-fallback').hidden,true);
  assert.equal(h.node('payment-title').textContent,'결제 기한이 지났습니다');assert.match(h.node('payment-message').textContent,/기존 예약/);
  assert(!h.node('payment-message').textContent.includes('결과가 반영'));
  assert(![...h.timers.values()].some(timer=>timer.ms===2000));
});

test('expired, failed and replaced screens point to the original receipt for help instead of another application',async()=>{
  for(const status of ['expired','failed','replaced']) {
    const h=screen(async()=>response({...pending,status,can_start_payment:false,can_pay:false,can_cancel:false}));await h.flush();
    assert.match(h.node('payment-message').textContent,/접수·청구번호/);assert.match(h.node('payment-message').textContent,/결제 링크 재발급/);
    assert.match(h.node('payment-message').textContent,/새로 신청하지 마시고/);assert(!h.node('payment-message').textContent.includes('예약 페이지에서 다시 신청'));
    assert.equal(h.node('payment-consent').hidden,true);assert.deepEqual(h.navigations,[]);
  }
});

test('payment, refund and review terminal states take precedence over a past payment deadline',async()=>{
  for(const [status,booking,wanted] of [['paid',{...pending.booking,status:'confirmed',payment_status:'paid'},'예약이 확정'],
    ['paid_verifying',{...pending.booking,payment_status:'paid_verifying'},'결제가 확인'],['refunded',pending.booking,'결제 취소'],
    ['partial_refund',{...pending.booking,status:'confirmed'},'부분환불'],['review',pending.booking,'결제 상태를 확인']]) {
    const h=screen(async()=>response({...pending,status,booking,payment_deadline_elapsed:true,can_start_payment:false,can_pay:false}));await h.flush();
    assert(h.node('payment-title').textContent.includes(wanted));assert(!h.node('payment-title').textContent.includes('기한이 지났'));
    assert(!h.node('payment-message').textContent.includes('재발급 가능 여부'));
    if(status!=='review')assert(!h.node('payment-detail').children.some(child=>child.textContent==='결제 기한 (한국시간)'));
  }
});
