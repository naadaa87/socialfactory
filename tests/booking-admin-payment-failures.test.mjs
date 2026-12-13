import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {prepareBookings} from '../functions/_lib/booking.js';
import {onRequestGet,onRequestPatch} from '../functions/api/admin/booking-requests.js';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const origin='https://example.test';
async function fixture(t) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(read('schema.sql'));t.after(()=>sqlite.close());
  const DB={prepare(sql){let args=[];const q={bind(...values){args=values;return q;},async first(){return sqlite.prepare(sql).get(...args)||null;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return q;},
    async batch(statements){sqlite.exec('BEGIN');try{const results=[];for(const q of statements)results.push(await q.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const env={DB,ADMIN_KEY:'test-payment-failure-admin'};await prepareBookings(env);let index=0;
  const add=(code,{kind='room',status='failed',failure='PAYAPP_REJECTED',providerCode=null,message='PRIVATE_RAW_PROVIDER_MESSAGE',paymentUrl=null,account='blank',seller=null}={})=>{
    const date='2099-12-'+String(++index).padStart(2,'0');
    sqlite.prepare(`INSERT INTO booking_requests(code,submission_id,fingerprint,status,room,date,start_min,end_min,people,
      customer_name,phone,purpose,amount,consent,notice_version,payment_status,payment_url,memo)
      VALUES(?,?,?,'cancelled','r2',?,600,1080,40,'예약자','010-1234-5678','meeting',220000,1,'test','cancelled',?,'결제요청 미발행: 외부 시간 해제 중')`)
      .run(code,code,'test-'+code,date,paymentUrl);
    sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,status,failure,provider_error_code,provider_error_message,merchant_account,merchant_userid)
      VALUES(?,?,'테스트 청구',220000,'PRIVATE_CHECKOUT_TOKEN',?,?,?,?,?,?)`).run(code,kind,status,failure,providerCode,message,account,seller);
    sqlite.prepare(`INSERT INTO spacecloud_blocks(code,room,date,start_min,end_min,marker,access_token,state,created_at,updated_at)
      VALUES(?,'r2',?,600,1080,?,'PRIVATE_BLOCK_TOKEN','released',1,2)`).run(code,date,'marker-'+code);
  };
  const list=async(admin=true)=>{
    const response=await onRequestGet({env,request:new Request(origin+'/api/admin/booking-requests',{headers:admin?{authorization:'Bearer '+env.ADMIN_KEY}:{}})});
    return {response,body:await response.json()};
  };
  return {sqlite,env,add,list};
}

test('admin failure diagnostics use exact room invoices and fixed messages without exposing provider prose or secrets',async t=>{
  const f=await fixture(t);
  f.add('B-LEGACY');
  f.add('B-KNOWN',{providerCode:'40018',message:'PRIVATE_KEY=secret phone=01012345678 <img src=x onerror=alert(1)>'});
  f.add('B-UNKNOWN',{providerCode:'54321'});
  f.add('B-BADCODE',{providerCode:'70010&PRIVATE_KEY=secret'});
  f.add('B-OTHERKIND',{kind:'office',providerCode:'40018'});
  f.add('B-BADFAILURE',{failure:'<script>PRIVATE_KEY</script>',providerCode:'40018'});
  f.add('B-UNCERTAIN',{status:'review',failure:'PAYAPP_UNCERTAIN',providerCode:'40018'});
  const before=f.sqlite.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all();
  const {response,body}=await f.list();assert.equal(response.status,200);
  const rows=new Map(body.results.map(row=>[row.code,row]));
  assert.equal(rows.get('B-LEGACY').payment_failure,'PAYAPP_REJECTED');
  assert.equal(rows.get('B-LEGACY').payment_error_code,null);
  assert.equal(rows.get('B-LEGACY').payment_error_message,'페이앱에서 발급이 거절되었습니다. 상세 사유 기록이 없습니다.');
  assert(!rows.get('B-LEGACY').payment_error_message.includes('휴대전화'));
  assert.equal(rows.get('B-KNOWN').payment_error_code,'40018');
  assert.equal(rows.get('B-KNOWN').payment_error_message,'결제요청 수신 휴대전화번호를 확인해 주세요.');
  assert.equal(rows.get('B-UNKNOWN').payment_error_code,'54321');
  assert.equal(rows.get('B-UNKNOWN').payment_error_message,'페이앱에서 결제요청을 거절했습니다. 판매자 결제내역을 확인해 주세요.');
  assert.equal(rows.get('B-BADCODE').payment_error_code,null);
  for(const code of ['B-OTHERKIND','B-BADFAILURE']) {
    assert.equal(rows.get(code).payment_failure,null);assert.equal(rows.get(code).payment_error_message,null);
  }
  assert.equal(rows.get('B-UNCERTAIN').payment_failure,'PAYAPP_UNCERTAIN');
  assert.equal(rows.get('B-UNCERTAIN').payment_error_code,null);
  assert.match(rows.get('B-UNCERTAIN').payment_error_message,/중복 발급하지 마세요/);
  assert(!JSON.stringify(body).includes('PRIVATE_'));assert(!JSON.stringify(body).includes('<img'));
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_requests ORDER BY code').all(),before);
  assert.equal(rows.get('B-LEGACY').memo,'결제요청 미발행: 외부 시간 해제 중');
  const denied=await f.list(false);assert.equal(denied.response.status,401);assert(!JSON.stringify(denied.body).includes('B-LEGACY'));
});

test('successful or active invoices do not display stale failures and retain existing payment links',async t=>{
  const f=await fixture(t),paymentUrl=origin+'/booking-status?code=B-ACTIVE&t=current-checkout';
  for(const status of ['creating','requested','pending','paid','partial_refund','refunded'])
    f.add('B-'+status.toUpperCase(),{status,providerCode:'40018',paymentUrl});
  const {response,body}=await f.list();assert.equal(response.status,200);
  for(const row of body.results) {
    assert.equal(row.payment_failure,null);assert.equal(row.payment_error_code,null);assert.equal(row.payment_error_message,null);
    assert.equal(row.payment_url,paymentUrl);
  }
});

test('shortening requires same-origin admin access and queues one job for the exact partially refunded paid room',async t=>{
  const f=await fixture(t),code='B261205-TESTRESIZE',paidAt='2026-12-05 10:00:00';
  f.env.SPACECLOUD_SYNC_ENABLED='true';
  f.add(code,{status:'partial_refund',failure:null,message:null,account:'gu',seller:'guspacedev'});
  f.sqlite.prepare(`UPDATE booking_requests SET status='confirmed',payment_status='refund_pending',payment_id='123456',
    paid_at=?,start_min=720,end_min=840,amount=90000,refund_amount=45000 WHERE code=?`).run(paidAt,code);
  f.sqlite.prepare(`UPDATE booking_payapp_requests SET mul_no='123456',paid_at=?,amount=90000,refund_amount=45000 WHERE code=?`).run(paidAt,code);
  f.sqlite.prepare(`UPDATE spacecloud_blocks SET state='blocked',start_min=720,end_min=840,marker=? WHERE code=?`).run('SFWEB:'+code,code);
  const {date}=f.sqlite.prepare('SELECT date FROM booking_requests WHERE code=?').get(code);
  f.sqlite.prepare(`INSERT INTO reservations(code,space,date,start_min,end_min,customer_name,channel,amount,pay_method,pay_status,paid_at,refund_amount)
     VALUES(?,'r2',?,720,840,'예약자','web',90000,'card_online','refunded',?,45000)`).run(code,date,paidAt.slice(0,10));
  const financial=f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all();
  const original=f.sqlite.prepare('SELECT * FROM reservations WHERE code=?').get(code);
  const request={code,action:'shorten-time',expected_date:date,expected_start_min:720,expected_end_min:840,start_min:720,end_min:780};
  const patch=(body=request,requestOrigin=origin,authorized=true)=>onRequestPatch({env:f.env,
    request:new Request(origin+'/api/admin/booking-requests',{method:'PATCH',body:JSON.stringify(body),
      headers:{origin:requestOrigin,'content-type':'application/json',...(authorized?{authorization:'Bearer '+f.env.ADMIN_KEY}:{})}})});
  const item=async()=>(await f.list()).body.results.find(row=>row.code===code);
  assert.equal((await item()).can_shorten_time,true);
  f.sqlite.prepare('UPDATE reservations SET refund_amount=1 WHERE code=?').run(code);
  assert.equal((await item()).can_shorten_time,false);
  assert.equal((await patch()).status,409);
  f.sqlite.prepare('UPDATE reservations SET refund_amount=45000 WHERE code=?').run(code);
  assert.equal((await patch(request,origin,false)).status,401);
  assert.equal((await patch(request,'https://another.example')).status,403);
  assert.equal((await patch({...request,expected_end_min:870})).status,409);
  assert.equal((await patch({...request,end_min:750})).status,400);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_paid_resizes').get().n,0);

  const accepted=await patch();assert.equal(accepted.status,202);
  const {shortening}=await accepted.json();assert.equal(shortening.state,'queued');
  const duplicate=await patch();assert.equal(duplicate.status,202);assert.equal((await duplicate.json()).shortening.id,shortening.id);
  const queued=await item();assert.equal(queued.can_shorten_time,false);assert.equal(queued.shortening.target_end_min,780);
  assert.equal(queued.start_min,720);assert.equal(queued.end_min,840);

  f.sqlite.prepare("UPDATE booking_paid_resizes SET state='review' WHERE id=?").run(shortening.id);
  assert.equal((await item()).shortening.state,'review');
  const retry=await patch({code,action:'retry-shorten-time'});assert.equal(retry.status,202);
  assert.equal((await retry.json()).shortening.state,'queued');
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_paid_resizes').get().n,1);
  assert.equal(f.sqlite.prepare('SELECT COUNT(*) AS n FROM booking_notifications').get().n,0);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_requests').all(),financial);
  assert.deepEqual(f.sqlite.prepare('SELECT * FROM reservations WHERE code=?').get(code),original);
});

function uiHarness(rows,{holdMinutes,onChange,automaticSync=true}={}) {
  const nodes=new Map();let created=0;
  const node=key=>{
    if(nodes.has(key))return nodes.get(key);
    const children=[],element={innerHTML:'',textContent:'',value:'',hidden:false,checked:false,disabled:false,dataset:{},children,
      clientWidth:1000,scrollWidth:1000,classList:{add(){},remove(){},toggle(){}},listeners:{},
      addEventListener(type,fn){this.listeners[type]=fn;},setAttribute(){},removeAttribute(){},add(item){children.push(item);},focus(){},
      replaceChildren(...items){children.splice(0,children.length,...items);},append(...items){children.push(...items);},appendChild(item){children.push(item);},
      querySelector:selector=>node(selector),querySelectorAll:()=>[],getBoundingClientRect:()=>({width:720,left:0})};
    Object.defineProperties(element,{firstChild:{get:()=>children[0]},lastChild:{get:()=>children.at(-1)},childElementCount:{get:()=>children.length}});
    nodes.set(key,element);return element;
  };
  const document={querySelector:node,querySelectorAll:()=>[],getElementById:id=>node('#'+id),addEventListener(){},
    createElement:tag=>node('created-'+tag+'-'+(++created)),body:node('body'),hidden:false};
  const window={SF_CONFIG:{siteUrl:origin},addEventListener(){},scrollTo(){}};
  const context=vm.createContext({window,document,sessionStorage:{removeItem(){}},location:{hash:'',pathname:'/admin',origin},
    history:{replaceState(){}},setTimeout(){},clearTimeout(){},setInterval(){},navigator:{},console,AbortController,URL,
    fetch:async()=>{throw Error('No network expected');},Option:function(text,value){this.text=text;this.value=value;}});
  // Use the actual shared requestNote fallback rather than a rendering stub.
  vm.runInContext(read('js/admin.js').replace(/  api\("\/api\/admin\/session"\)\.then\(showApp\)\.catch\([^\n]+\);/,''),context);
  const A=window.SF_ADMIN;
  A.api=async(path,options)=>options?onChange?.(path,options)||{message:'처리 완료'}
    :path==='/api/admin/booking-requests'?{results:rows,sync:{enabled:automaticSync,ready:true},paymentPolicy:{holdMinutes}}:{ready:true,results:[],inquiries:[]};
  vm.runInContext(read('js/admin-bookings.js'),context);
  return {A,node};
}
const uiRow={code:'B-FAILURE',customer_name:'예약자',date:'2099-12-22',start_min:600,end_min:1080,room:'r2',people:40,
  status:'cancelled',payment_status:'cancelled',amount:220000,phone:'010-1234-5678',purpose:'meeting',sync_state:'released',
  memo:'결제요청 미발행: 외부 시간 해제 중',payment_failure:'PAYAPP_REJECTED',payment_error_code:null,
  payment_error_message:'페이앱에서 발급이 거절되었습니다. 상세 사유 기록이 없습니다.'};

test('collapsed admin summaries distinguish failed issuance, completed release and uncertain results while preserving the current link',async()=>{
  const activeUrl=origin+'/booking-status?code=B-ACTIVE&t=normal';
  const h=uiHarness([uiRow,{...uiRow,code:'B-KNOWN',payment_error_code:'40018',payment_error_message:'결제요청 수신 휴대전화번호를 확인해 주세요.'},
    {...uiRow,code:'B-REVIEW',status:'payment_review',payment_status:'review',sync_state:'blocked',payment_failure:'PAYAPP_UNCERTAIN',payment_error_message:'판매자 결제내역 확인 전 중복 발급하지 마세요.'},
    {...uiRow,code:'B-ACTIVE',status:'awaiting_payment',payment_status:'pending',sync_state:'blocked',payment_failure:null,payment_error_message:null,payment_url:activeUrl}]);
  await h.A.LOAD.booking();const markup=h.node('#booking-request-list').innerHTML;
  const summaries=[...markup.matchAll(/<details class="card mt"><summary>([\s\S]*?)<\/summary>/g)].map(match=>match[1]);
  assert.match(summaries[0],/결제 링크 발급 실패/);assert.match(summaries[0],/상세 사유 기록이 없습니다/);assert.match(summaries[0],/시간 해제 완료/);
  assert(!summaries[0].includes('해제 중'));assert(!summaries[0].includes('휴대전화'));
  assert.match(summaries[1],/오류 코드 40018/);assert.match(summaries[1],/수신 휴대전화번호/);
  assert.match(summaries[2],/결제 링크 발급 결과 확인 필요/);assert(!summaries[2].includes('발급 실패'));assert(!summaries[2].includes('시간 해제 완료'));
  assert(!summaries[3].includes('발급 실패'));assert(!summaries[3].includes('상세 사유'));
  assert.match(markup,/결제 링크 열기/);assert(markup.includes('href="'+activeUrl.replace('&','&amp;')+'"'));
});

test('admin failure markup escapes injected values and ignores unsupported failure identifiers',async()=>{
  const h=uiHarness([{...uiRow,payment_error_code:'<script>1</script>',payment_error_message:'<img src=x onerror=alert(1)>'},
    {...uiRow,code:'B-UNSUPPORTED',payment_failure:'<svg onload=alert(1)>',payment_error_message:'DO_NOT_RENDER'}]);
  await h.A.LOAD.booking();const markup=h.node('#booking-request-list').innerHTML;
  assert.match(markup,/&lt;img src=x onerror=alert\(1\)&gt;/);assert(!markup.includes('<img'));assert(!markup.includes('<script>'));assert(!markup.includes('<svg'));
  assert(!markup.includes('DO_NOT_RENDER'));
  assert.match(read('admin.html'),/admin-bookings\.js\?v=booking-payment-reminder-20261213/);
});

test('only the exact released system memo is corrected for display while original rows and customer requests remain unchanged',async()=>{
  const rows=[
    {...uiRow,code:'B-RELEASED'},
    {...uiRow,code:'B-RELEASING',sync_state:'releasing'},
    {...uiRow,code:'B-CUSTOM-MEMO',memo:uiRow.memo+' · 운영자 확인 필요'},
    {...uiRow,code:'B-CUSTOMER',requests:'고객 요청: <마이크 2대> 준비 여부를 알려 주세요.'}
  ].map(Object.freeze),before=structuredClone(rows),h=uiHarness(rows);
  await h.A.LOAD.booking();
  const summaries=[...h.node('#booking-request-list').innerHTML.matchAll(/<details class="card mt"><summary>([\s\S]*?)<\/summary>/g)].map(match=>match[1]);
  assert.match(summaries[0],/요청·메모<\/b> 결제요청 미발행: 외부 시간 해제 완료/);assert(!summaries[0].includes('해제 중'));
  assert.match(summaries[1],/요청·메모<\/b> 결제요청 미발행: 외부 시간 해제 중/);assert(!summaries[1].includes('시간 해제 완료'));
  assert.match(summaries[2],/요청·메모<\/b> 결제요청 미발행: 외부 시간 해제 중 · 운영자 확인 필요/);
  assert.match(summaries[3],/고객 요청: &lt;마이크 2대&gt; 준비 여부를 알려 주세요/);assert(!summaries[3].includes('결제요청 미발행:'));
  assert.deepEqual(rows,before);
});

test('admin direct-link controls describe the unchanged charge, quiet delivery and actual deadline, and submit the current invoice identity',async()=>{
  const active={...uiRow,code:'B-ACTIVE',status:'awaiting_payment',payment_status:'pending',sync_state:'blocked',payment_failure:null,
    payment_error_message:null,memo:'메모 보존',payment_id:'123456',payment_url:origin+'/booking-status?code=B-ACTIVE&t=private',payment_link_mode:'automatic'};
  const changes=[],h=uiHarness([active,{...active,code:'B-DIRECT',payment_link_mode:'direct',payment_expires_at:'2099-12-22 10:00:00'},
    {...active,code:'B-EXPIRED',status:'expired',payment_status:'cancelled',sync_state:'released'},
    {...active,code:'B-PREPARING',payment_status:'sync_pending',sync_state:'blocking',payment_id:null,payment_url:null},
    {...active,code:'B-PAID',status:'confirmed',payment_status:'paid',paid_at:'2026-12-04 12:00:00'}],
    {holdMinutes:60,onChange:(path,options)=>{changes.push({path,options});return {message:'전환 완료'};}});
  await h.A.LOAD.booking();const cards=h.node('#booking-request-list').innerHTML.split('<details class="card mt">').slice(1);
  assert.match(cards[0],/결제 링크만 전달 · 이용 시작 전까지/);assert.match(cards[0],/추가 청구 없이 현재 결제 링크/);
  assert.match(cards[0],/신청 접수·결제 안내·미결제 만료 알림은 자동으로 보내지 않습니다/);
  assert.match(cards[0],/data-expected-payment-id="123456"/);assert.match(cards[0],/data-expected-amount="220000"/);
  assert.match(cards[1],/직접 전달용 결제 링크/);assert.match(cards[1],/2099-12-22 10:00:00/);
  for(const card of cards.slice(1))assert(!card.includes('data-booking-action="direct-payment-link"'));
  assert.match(cards[2],/이용 시작 전까지 결제 링크 재발급/);assert.match(cards[2],/자동으로 보내지 않습니다/);
  assert.match(h.node('#payapp-ready').textContent,/발급 후 최대 60분간 유효/);
  const button={dataset:{bookingAction:'direct-payment-link',code:'B-ACTIVE',expectedPaymentId:'123456',expectedAmount:'220000'},disabled:false};
  h.node('#view-booking').listeners.click({target:{closest:selector=>selector==='[data-booking-action]'?button:null}});
  assert.equal(changes.length,1);assert.equal(changes[0].path,'/api/admin/booking-requests');
  assert.equal(changes[0].options.method,'PATCH');assert.equal(changes[0].options.body.action,'direct-payment-link');
  assert.equal(changes[0].options.body.expected_payment_id,'123456');assert.equal(changes[0].options.body.expected_amount,220000);
  const overridden=uiHarness([],{holdMinutes:15});await overridden.A.LOAD.booking();assert.match(overridden.node('#payapp-ready').textContent,/발급 후 최대 15분간 유효/);
  const manual=uiHarness([],{holdMinutes:60,automaticSync:false});await manual.A.LOAD.booking();assert(!manual.node('#payapp-ready').textContent.includes('60분'));
  assert.match(manual.node('#payapp-ready').textContent,/직접 전달용·만료 후 재발급 링크는 이용 시작 전까지/);
});

test('paid and partially refunded rooms can select a shorter time, keeping the original schedule visible until verification',async()=>{
  const paid={...uiRow,code:'B-ROOM-SHORTEN',status:'confirmed',payment_status:'refund_pending',sync_state:'blocked',
    payment_failure:null,payment_error_message:null,refund_amount:45000,amount:90000,start_min:1380,end_min:1560,
    can_shorten_time:true,paid_at:'2026-12-05 05:05:39'};
  const state=(code,state)=>({...paid,code,shortening:{state,target_date:'2099-12-23',target_start_min:0,target_end_min:60}});
  const rows=[paid,state('B-QUEUED','queued'),state('B-LEASED','leased'),state('B-REVIEW','review'),
    {...state('B-DONE','succeeded'),can_shorten_time:false},
    {...paid,code:'B-UNPAID',status:'awaiting_payment',can_shorten_time:false}];
  const changes=[],h=uiHarness(rows,{onChange:(path,options)=>{changes.push({path,options});return {message:'시간 단축 접수'};}});
  await h.A.LOAD.booking();
  const cards=h.node('#booking-request-list').innerHTML.split('<details class="card mt">').slice(1);
  assert.match(cards[0],/예약 시간 단축/);
  assert.match(cards[0],/data-shortening-start>.*1380.*익일 00:00/);
  assert.match(cards[0],/data-shortening-end>.*1470.*익일 02:00/);
  assert.match(cards[1],/23:00–익일 02:00.*시간 단축 대기.*2099-12-23 00:00–01:00/);
  assert.match(cards[2],/스페이스클라우드 일정 확인 중/);
  assert.match(cards[3],/시간 단축 확인 필요.*시간 단축 다시 확인/);
  assert.match(cards[4],/시간 단축 완료/);
  for(const card of cards.slice(1))assert(!card.includes('data-booking-action="shorten-time"'));
  const selections=h.node('shortening-fields');
  const button={dataset:{bookingAction:'shorten-time',code:paid.code},disabled:false,
    closest:selector=>selector==='[data-shortening-fields]'?selections:null};
  const click=()=>h.node('#view-booking').listeners.click({target:{closest:selector=>selector==='[data-booking-action]'?button:null}});
  click();assert.equal(changes.length,0);
  h.node('[data-shortening-start]').value='1440';h.node('[data-shortening-end]').value='1470';
  click();assert.equal(changes.length,0);
  h.node('[data-shortening-end]').value='1500';click();
  assert.equal(changes.length,1);
  assert.equal(changes[0].path,'/api/admin/booking-requests');assert.equal(changes[0].options.method,'PATCH');
  assert.deepEqual(JSON.parse(JSON.stringify(changes[0].options.body)),{
    code:paid.code,action:'shorten-time',expected_date:paid.date,expected_start_min:1380,expected_end_min:1560,
    start_min:1440,end_min:1500
  });
});
