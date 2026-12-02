import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const code=readFileSync(new URL('../js/booking-status.js',import.meta.url),'utf8');
const response=j=>({ok:true,status:200,json:async()=>j});
const pending={ok:true,code:'BTEST',kind:'room',label:'소셜팩토리 3번룸',amount:20000,status:'pending',booking:{room:'r3',date:'2099-11-06',start_min:600,end_min:720,people:3,status:'awaiting_payment'},sync:{state:'blocked',fresh:false},can_start_payment:true,can_pay:false,can_cancel:true};
function harness(fetcher,{blockedNavigation=false}={}){
  const nodes=new Map(),timers=new Map(),navigations=[];let serial=0;
  function node(id){
    if(!nodes.has(id))nodes.set(id,{textContent:id==='payment-open'?'페이앱으로 결제하기':'',hidden:id==='payment-fallback',disabled:false,checked:false,value:'',children:[],events:{},addEventListener(type,fn){this.events[type]=fn;},append(...els){this.children.push(...els);},replaceChildren(...els){this.children=[...els];},removeAttribute(name){delete this[name];},reportValidity(){return node('payment-agree').checked && ['payment-booker','payment-phone'].every(id=>{const field=node(id);return field.disabled || !field.required || Boolean(field.value);});}});
    return nodes.get(id);
  }
  const context={document:{getElementById:node,createElement:()=>node(Symbol())},window:{confirm:()=>true},location:{search:'?code=BTEST&t=private-token',assign(value){if(blockedNavigation)throw new Error('Navigation blocked');navigations.push(value);}},URLSearchParams,URL,AbortController,fetch:fetcher,setTimeout:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),console};
  vm.runInNewContext(code,context);
  return {nodes,navigations,timers,context,node,async flush(){await new Promise(resolve=>setImmediate(resolve));},async poll(){const task=[...timers].find(([,t])=>t.ms===2000);assert(task,'poll scheduled');timers.delete(task[0]);task[1].fn();await this.flush();}};
}

test('opening a ready status page never starts checkout without explicit consent and submit',async()=>{
  let posts=0;const h=harness(async(url,options)=>{if(options.method==='POST')posts++;return response({...pending,can_pay:true});});
  await h.flush();
  assert.equal(h.node('payment-consent').hidden,false);assert.equal(h.node('booking-cancel').hidden,false);assert.equal(posts,0);assert.deepEqual(h.navigations,[]);
});

test('an unpaid bundle collects the booking name and phone before going to PayApp',async()=>{
  const posts=[];
  const h=harness(async(url,options)=>{
    if(options.method==='POST'){
      posts.push(JSON.parse(options.body));
      return response({ok:true,url:'https://payapp.kr/bundle-checkout'});
    }
    return response({...pending,booking:null,sync:null,bundle:{room:'r3',people:4,options:[],sessions:[]},
      needs_booker_name:true,needs_phone:true,can_pay:true,can_cancel:false});
  });
  await h.flush();
  const name=h.node('payment-booker'),phone=h.node('payment-phone');
  assert.equal(name.required,true);assert.equal(phone.required,true);
  h.node('payment-agree').checked=true;
  name.value='예약 대표';phone.value='010-1234-5678';
  h.node('payment-consent').events.submit({preventDefault(){}});
  await h.flush();
  assert.equal(posts[0].name,'예약 대표');assert.equal(posts[0].phone,'010-1234-5678');
  assert.deepEqual(h.navigations,['https://payapp.kr/bundle-checkout']);
});

test('retry after the PayApp handoff times out reuses contact without asking again',async()=>{
  const posts=[];
  const h=harness(async(_url,options)=>{
    if(options.method==='POST'){
      posts.push(JSON.parse(options.body));
      return response({ok:true,url:'https://payapp.kr/bundle-checkout'});
    }
    return response({...pending,kind:'room_bundle',booking:null,sync:null,bundle:{room:'r3',people:4,options:[],sessions:[]},
      needs_booker_name:true,needs_phone:true,can_pay:true,can_cancel:false});
  },{blockedNavigation:true});
  await h.flush();
  const name=h.node('payment-booker'),phone=h.node('payment-phone');
  h.node('payment-agree').checked=true;
  name.value='예약 대표';phone.value='010-1234-5678';
  const submit=()=>h.node('payment-consent').events.submit({preventDefault(){}});
  submit();
  await h.flush();
  const handoff=[...h.timers.values()].find(timer=>timer.ms===15000);
  assert(handoff);
  handoff.fn();
  assert.equal(name.required,false);
  assert.equal(name.disabled,true);
  assert.equal(phone.required,false);
  assert.equal(phone.disabled,true);
  assert.equal(name.value,'');
  assert.equal(phone.value,'');
  submit();
  await h.flush();
  assert.equal(posts.length,2);
  assert.deepEqual(posts[1],{code:'BTEST',t:'private-token',consent:true});
  assert.equal(h.node('payment-fallback').hidden,false);
});

test('checkout waits for a fresh verification, then continues only the submitted checkout',async()=>{
  const calls=[];let gets=0,posts=0;
  const h=harness(async(url,options)=>{
    calls.push({url,body:options.body && JSON.parse(options.body)});
    if(options.method==='POST')return response(++posts===1?{ok:true,pending:true,message:'최신 일정 확인 중'}:{ok:true,url:'https://payapp.kr/verified-checkout'});
    return response({...pending,can_pay:++gets>1});
  });
  await h.flush();h.node('payment-agree').checked=true;
  h.node('payment-consent').events.submit({preventDefault(){}});
  assert.match(h.node('payment-open').textContent,/연결 확인 중/);
  await h.flush();
  assert.equal(posts,1);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-open').disabled,true);
  assert.match(h.node('payment-open').textContent,/예약 시간 확인 중/);
  assert.match(h.node('payment-feedback').textContent,/이 화면을 열어 두세요/);
  await h.poll();
  assert.equal(posts,2);assert.deepEqual(h.navigations,['https://payapp.kr/verified-checkout']);
  assert.equal(calls.filter(c=>c.body).every(c=>c.body.code==='BTEST' && c.body.t==='private-token' && c.body.consent===true),true);
});

test('blocked automatic navigation offers a temporary direct link after verification',async()=>{
  const verifiedUrl='https://payapp.kr/verified-checkout';
  const h=harness(async(_url,options)=>response(options.method==='POST'?{ok:true,url:verifiedUrl}:{...pending,can_pay:true}),{blockedNavigation:true});
  await h.flush();h.node('payment-agree').checked=true;
  h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  assert.deepEqual(h.navigations,[]);
  assert.equal(h.node('payment-fallback').hidden,false);
  assert.equal(h.node('payment-fallback').href,verifiedUrl);
  const handoff=[...h.timers.values()].find(t=>t.ms===15000);
  assert(handoff);
  handoff.fn();
  assert.equal(h.node('payment-fallback').hidden,true);
  assert.equal(h.node('payment-fallback').href,undefined);
  assert.equal(h.node('payment-open').disabled,false);
});

test('an in-flight checkout cannot navigate after consent is withdrawn',async()=>{
  let settle;
  const h=harness(async(_url,options)=>options.method==='POST'?new Promise(resolve=>{settle=resolve;}):response({...pending,can_pay:true}));
  await h.flush();h.node('payment-agree').checked=true;
  h.node('payment-consent').events.submit({preventDefault(){}});
  h.node('payment-agree').checked=false;h.node('payment-agree').events.change();
  settle(response({ok:true,url:'https://payapp.kr/verified-checkout'}));await h.flush();
  assert.deepEqual(h.navigations,[]);
  assert.equal(h.node('payment-fallback').hidden,true);
  assert.equal(h.node('payment-open').disabled,false);
});

test('checkout keeps polling through a full Cron delay without repeating POSTs before a fresh receipt',async()=>{
  let ready=false,posts=0;
  const h=harness(async(_url,options)=>{
    if(options.method==='POST')return response(++posts===1?{ok:true,pending:true}:{ok:true,url:'https://payapp.kr/after-cron-check'});
    return response({...pending,can_pay:ready,can_start_payment:true});
  });
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  for(let poll=0;poll<30;poll++){
    await h.poll();assert.equal(posts,1);assert.equal(h.node('payment-open').disabled,true);assert.deepEqual(h.navigations,[]);
    assert([...h.timers.values()].some(timer=>timer.ms===2000),'a later Cron verification must still have another status poll');
  }
  ready=true;await h.poll();assert.equal(posts,2);assert.deepEqual(h.navigations,['https://payapp.kr/after-cron-check']);
});

test('a cancelled, reviewed or failed status check stops an explicitly pending checkout',async()=>{
  for(const ending of ['cancelled','sync_review','network-error']){
    let end=false,posts=0;
    const h=harness(async(_url,options)=>{
      if(options.method==='POST'){posts++;return response({ok:true,pending:true});}
      if(end && ending==='network-error')throw new Error('offline');
      return response(end?{...pending,status:ending,can_pay:false,can_start_payment:false,can_cancel:false,sync:{state:ending==='sync_review'?'review':'released'}}:pending);
    });
    await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
    end=true;await h.poll();assert.equal(posts,1);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-consent').hidden,true);
    assert.equal([...h.timers.values()].some(timer=>timer.ms===2000),false);
  }
});

test('withdrawing consent during verification prevents automatic checkout',async()=>{
  let posts=0,gets=0;
  const h=harness(async(url,options)=>options.method==='POST'?(posts++,response({ok:true,pending:true})):response({...pending,can_pay:++gets>1}));
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  h.node('payment-agree').checked=false;h.node('payment-agree').events.change();
  await h.poll();assert.equal(posts,1);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-open').disabled,false);
});

test('an explicit unpaid cancellation waits for external time release instead of claiming completion',async()=>{
  let cancelled=false;const requests=[];
  const h=harness(async(url,options)=>{
    requests.push({url,body:options.body && JSON.parse(options.body)});
    if(url==='/api/booking/cancel'){cancelled=true;return response({ok:true,pending:true});}
    return response(cancelled?{...pending,status:'releasing',can_start_payment:false,can_cancel:false,sync:{state:'releasing'}}:pending);
  });
  await h.flush();h.node('booking-cancel').events.click();await h.flush();
  assert.equal(cancelled,true);assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('booking-cancel').hidden,true);
  assert(h.node('payment-title').textContent.includes('처리하고 있습니다'));assert(!h.node('payment-title').textContent.includes('취소되었습니다'));
  const sent=requests.find(r=>r.url==='/api/booking/cancel').body;assert.deepEqual(sent,{code:'BTEST',t:'private-token'});
});

test('uncertain sync results hide payment, and errors never expose parser details',async()=>{
  const h=harness(async()=>response({...pending,status:'sync_review',can_pay:false,can_start_payment:false,can_cancel:false,sync:{state:'review'}}));
  await h.flush();assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('booking-cancel').hidden,true);assert.equal([...h.timers.values()].some(t=>t.ms===2000),false);
  h.context.fetch=async()=>({ok:false,json:async()=>{throw new SyntaxError('Unexpected token INTERNAL');}});h.node('payment-reload').events.click();await h.flush();
  assert(!h.node('payment-message').textContent.includes('INTERNAL'));assert(h.node('payment-message').textContent.includes('추가 결제 없이'));
});

test('checkout refuses an unexpected payment origin even after the user submits',async()=>{
  const h=harness(async(url,options)=>options.method==='POST'?response({ok:true,url:'https://payapp.kr.evil.test/checkout'}):response({...pending,can_pay:true}));
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-open').disabled,false);assert(h.node('payment-message').textContent.includes('결제 연결'));
});

test('verified payment waits for the final calendar check without offering another payment or cancellation',async()=>{
  let checks=0,posts=0;
  const h=harness(async(url,options)=>{
    if(options.method==='POST')posts++;
    return response(++checks===1?{...pending,status:'paid_verifying',booking:{...pending.booking,payment_status:'paid_verifying'},can_pay:false,can_start_payment:false,can_cancel:false,sync:{state:'blocked'}}:{...pending,status:'paid',booking:{...pending.booking,status:'confirmed'},can_pay:false,can_start_payment:false,can_cancel:false});
  });
  await h.flush();assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('booking-cancel').hidden,true);
  assert(h.node('payment-title').textContent.includes('최종 일정을 확인'));assert(!h.node('payment-title').textContent.includes('예약이 확정되었습니다'));
  await h.poll();assert.equal(h.node('payment-title').textContent,'예약이 확정되었습니다');assert.equal(posts,0);assert.deepEqual(h.navigations,[]);
});

test('the authenticated standard booking status shows free options and a paid laptop without exposing a private memo',async()=>{
  const h=harness(async()=>response({...pending,status:'paid',booking:{...pending.booking,status:'confirmed'},selected_options:[{id:'microphone',label:'마이크 대여',fee:0},{id:'mirror',label:'전신거울 대여',fee:0},{id:'laptop',label:'노트북 대여',fee:10000}],admin_memo:'PRIVATE STAFF NOTE',requests:'CUSTOMER MEMO',can_pay:false,can_start_payment:false,can_cancel:false}));
  await h.flush();
  const rows=h.node('payment-detail').children.map(n=>n.textContent);
  assert(rows.includes('선택 옵션'));assert(rows.includes('마이크 대여 (무료) · 전신거울 대여 (무료) · 노트북 대여 (10,000원 · 청구금액 포함)'));
  assert(!rows.includes('PRIVATE STAFF NOTE'));assert(!rows.includes('CUSTOMER MEMO'));assert.deepEqual(h.navigations,[]);
});

test('a rejected private status response never renders its option fields',async()=>{
  const h=harness(async()=>({ok:false,status:403,json:async()=>({ok:false,selected_options:[{id:'microphone',label:'PRIVATE OPTION',fee:0}]})}));
  await h.flush();assert(!h.node('payment-detail').children.some(n=>n.textContent.includes('PRIVATE OPTION')));assert.equal(h.node('payment-consent').hidden,true);
});
