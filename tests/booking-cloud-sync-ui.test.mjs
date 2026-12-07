import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const code=readFileSync(new URL('../js/booking-status.js',import.meta.url),'utf8');
const response=(j,status=200)=>({ok:status>=200 && status<300,status,json:async()=>j});
const pending={ok:true,code:'BTEST',kind:'room',label:'소셜팩토리 3번룸',amount:20000,status:'pending',booking:{room:'r3',date:'2099-11-06',start_min:600,end_min:720,people:3,status:'awaiting_payment'},sync:{state:'blocked',fresh:false},can_start_payment:true,can_pay:false,can_cancel:true};
function harness(fetcher,{blockedNavigation=false,clipboard,search='?code=BTEST&t=private-token'}={}){
  const nodes=new Map(),timers=new Map(),navigations=[],windowEvents={};let serial=0;
  function node(id){
    if(!nodes.has(id))nodes.set(id,{textContent:id==='payment-open'?'페이앱으로 결제하기':'',hidden:id==='payment-fallback',disabled:false,checked:false,value:'',children:[],events:{},addEventListener(type,fn){this.events[type]=fn;},append(...els){this.children.push(...els);},replaceChildren(...els){this.children=[...els];},removeAttribute(name){delete this[name];},reportValidity(){return node('payment-agree').checked && ['payment-booker','payment-phone'].every(id=>{const field=node(id);return field.disabled || !field.required || Boolean(field.value);});}});
    return nodes.get(id);
  }
  const context={document:{getElementById:node,createElement:()=>node(Symbol())},window:{confirm:()=>true,addEventListener(type,fn){windowEvents[type]=fn;}},navigator:{clipboard},location:{search,assign(value){if(blockedNavigation)throw new Error('Navigation blocked');navigations.push(value);}},URLSearchParams,URL,AbortController,fetch:fetcher,setTimeout:(fn,ms)=>{const id=++serial;timers.set(id,{fn,ms});return id;},clearTimeout:id=>timers.delete(id),console};
  vm.runInNewContext(code,context);
  return {nodes,navigations,timers,context,node,windowEvents,async flush(){await new Promise(resolve=>setImmediate(resolve));},async poll(ms=2000){const task=[...timers].find(([,t])=>t.ms===ms);assert(task,`poll scheduled after ${ms}ms`);timers.delete(task[0]);task[1].fn();await this.flush();}};
}

test('opening a ready status page never starts checkout without explicit consent and submit',async()=>{
  let posts=0;const h=harness(async(url,options)=>{if(options.method==='POST')posts++;return response({...pending,can_pay:true});});
  await h.flush();
  assert.equal(h.node('payment-consent').hidden,false);assert.equal(h.node('booking-cancel').hidden,false);assert.equal(posts,0);assert.deepEqual(h.navigations,[]);
  assert.equal(h.node('payment-help').hidden,true);assert.equal(h.node('payment-contact').hidden,false);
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

test('a consented first invoice continues once as soon as it is issued, including when calendar proof still needs refreshing',async()=>{
  const preparation={...pending,status:'payment_preparing',can_prepare_payment:true,booking:{...pending.booking,payment_status:'sync_pending'}};
  const checkoutBodies=[];let status=preparation;
  const h=harness(async(_url,options)=>{
    if(options.method!=='POST')return response(status);
    checkoutBodies.push(JSON.parse(options.body));
    return response(checkoutBodies.length<3?{ok:true,pending:true}:{ok:true,url:'https://payapp.kr/issued-checkout'});
  });
  await h.flush();
  assert.equal(h.node('payment-consent').hidden,false);
  assert.match(h.node('payment-message').textContent,/페이앱으로 결제하기를 눌러 주세요/);
  await h.poll();assert.equal(checkoutBodies.length,0);assert.deepEqual(h.navigations,[]);
  h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  assert.match(h.node('payment-open').textContent,/결제 링크 준비 중/);
  await h.poll();assert.equal(checkoutBodies.length,1);assert.deepEqual(h.navigations,[]);
  status={...pending,can_prepare_payment:false};
  await h.poll();assert.equal(checkoutBodies.length,2);assert.deepEqual(h.navigations,[]);
  await h.poll();assert.equal(checkoutBodies.length,2,'an issued invoice gets only one continuation without a fresh receipt');
  status={...status,can_pay:true};
  await h.poll();assert.equal(checkoutBodies.length,3);
  assert(checkoutBodies.every(body=>body.code==='BTEST' && body.t==='private-token' && body.consent===true));
  assert.deepEqual(h.navigations,['https://payapp.kr/issued-checkout']);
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

test('a cancelled, reviewed or invalid link status stops an explicitly pending checkout',async()=>{
  for(const ending of ['cancelled','sync_review','invalid-link']){
    let end=false,posts=0;
    const h=harness(async(_url,options)=>{
      if(options.method==='POST'){posts++;return response({ok:true,pending:true});}
      if(end && ending==='invalid-link')return response({ok:false},404);
      return response(end?{...pending,status:ending,can_pay:false,can_start_payment:false,can_cancel:false,sync:{state:ending==='sync_review'?'review':'released'}}:pending);
    });
    await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
    end=true;await h.poll();assert.equal(posts,1);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-consent').hidden,true);
    assert.equal([...h.timers.values()].some(timer=>timer.ms===2000),false);
  }
});

test('transient status errors retry with backoff and recover without starting checkout',async()=>{
  let gets=0,posts=0;
  const h=harness(async(_url,options)=>{
    if(options.method==='POST')posts++;
    switch(++gets){
      case 1: throw new Error('offline');
      case 2: return response({ok:false},429);
      case 3: return {ok:false,status:502,json:async()=>{throw new SyntaxError('private intermediary response');}};
      case 4: return response({ok:false},408);
      default: return response({...pending,can_pay:true});
    }
  });
  await h.flush();
  for(const delay of [2000,4000,8000,16000]){
    assert.equal(h.node('payment-consent').hidden,true);
    assert.equal(h.node('payment-help').hidden,false);
    assert.match(h.node('payment-message').textContent,/다시 확인하고 있습니다/);
    await h.poll(delay);
  }
  assert.equal(gets,5);assert.equal(posts,0);assert.equal(h.node('payment-consent').hidden,false);
  assert.equal(h.timers.size,0);
});

test('a sustained status failure stops retrying and leaves manual refresh and help available',async()=>{
  let gets=0;const h=harness(async()=>{gets++;return response({ok:false},503);});
  await h.flush();
  for(const delay of [2000,4000,8000,16000])await h.poll(delay);
  assert.equal(gets,5);assert.equal(h.timers.size,0);
  assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('payment-help').hidden,false);
  assert.equal(h.node('payment-reload').disabled,false);
  assert.match(h.node('payment-title').textContent,/확인하지 못했습니다/);
});

test('a transient read during an accepted checkout keeps its consent until verification recovers',async()=>{
  let gets=0,posts=0;
  const h=harness(async(_url,options)=>{
    if(options.method==='POST')return ++posts===1
      ? response({ok:true,pending:true},202)
      : response({ok:true,url:'https://payapp.kr/recovered-checkout'});
    if(++gets===2)throw new Error('offline');
    return response({...pending,can_pay:gets>=3});
  });
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  await h.poll();assert.equal(posts,1);assert.equal(h.node('payment-consent').hidden,true);assert.deepEqual(h.navigations,[]);
  await h.poll();assert.equal(posts,2);assert.deepEqual(h.navigations,['https://payapp.kr/recovered-checkout']);
});

test('accepted pending checkout responses cannot cause unlimited automatic POSTs',async()=>{
  let posts=0;const h=harness(async(_url,options)=>options.method==='POST'
    ? (posts++,response({ok:true,pending:true},202))
    : response({...pending,can_pay:true}));
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  for(let i=0;i<3;i++)await h.poll();
  assert.equal(posts,3);assert.equal(h.node('payment-open').disabled,false);assert.equal(h.timers.size,0);
  assert.match(h.node('payment-feedback').textContent,/결제 연결을 마치지 못했습니다/);
});

test('a checkout cannot race an in-flight status read or submit while it is already pending',async()=>{
  let gets=0,posts=0,settle;
  const h=harness(async(_url,options)=>{
    if(options.method==='POST'){posts++;return response({ok:true,pending:true},202);}
    if(++gets===2)return new Promise(resolve=>{settle=resolve;});
    return response({...pending,can_pay:true});
  });
  await h.flush();h.node('payment-agree').checked=true;
  const submit=()=>h.node('payment-consent').events.submit({preventDefault(){}});
  h.node('payment-reload').events.click();
  assert.equal(h.node('payment-open').disabled,true);
  submit();assert.equal(posts,0);
  settle(response({...pending,can_pay:true}));await h.flush();
  assert.equal(h.node('payment-open').disabled,false);
  submit();await h.flush();
  submit();await h.flush();assert.equal(posts,1);
});

test('an uncertain checkout POST recovers by reading status and requires a fresh click even when payment is ready',async()=>{
  let posts=0,gets=0;
  const h=harness(async(_url,options)=>{
    if(options.method==='POST'){
      if(++posts===1)return response({ok:true,pending:true},202);
      if(posts===2)throw new Error('the server response was lost');
      return response({ok:true,url:'https://payapp.kr/manual-retry'});
    }
    if(++gets===3)return response({ok:false},503);
    return response({...pending,can_pay:gets>1});
  });
  await h.flush();h.node('payment-agree').checked=true;
  const submit=()=>h.node('payment-consent').events.submit({preventDefault(){}});
  submit();await h.flush();await h.poll();
  assert.equal(posts,2);assert.equal(gets,3);assert.equal(h.node('payment-consent').hidden,true);
  submit();assert.equal(posts,2);
  await h.poll();assert.equal(posts,2);assert.equal(gets,4);assert.deepEqual(h.navigations,[]);
  assert.equal(h.node('payment-open').disabled,false);assert.match(h.node('payment-feedback').textContent,/이미 결제했다면/);
  submit();await h.flush();
  assert.equal(posts,3);assert.deepEqual(h.navigations,['https://payapp.kr/manual-retry']);
});

test('a checkout conflict or temporary error rechecks and displays an already verified payment',async()=>{
  for(const status of [409,503]){
    let posts=0,gets=0;
    const h=harness(async(_url,options)=>{
      if(options.method==='POST'){posts++;return response({ok:false},status);}
      return response(++gets===1
        ? {...pending,can_pay:true}
        : {...pending,status:'paid',booking:{...pending.booking,status:'confirmed'},can_pay:false,can_start_payment:false,can_cancel:false});
    });
    await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
    assert.equal(posts,1);assert.equal(gets,2);assert.deepEqual(h.navigations,[]);
    assert.equal(h.node('payment-title').textContent,'예약이 확정되었습니다');
    assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('booking-cancel').hidden,true);
    assert.equal(h.node('payment-feedback').textContent,'');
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
  assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-open').disabled,false);
  assert.equal(h.node('payment-fallback').hidden,true);assert.match(h.node('payment-feedback').textContent,/결제 연결/);
});

test('verified payment waits for the final calendar check without offering another payment or cancellation',async()=>{
  let checks=0,posts=0;
  const h=harness(async(url,options)=>{
    if(options.method==='POST')posts++;
    if(++checks===2)return response({ok:false},503);
    return response(checks===1?{...pending,status:'paid_verifying',booking:{...pending.booking,payment_status:'paid_verifying'},can_pay:false,can_start_payment:false,can_cancel:false,sync:{state:'blocked'}}:{...pending,status:'paid',booking:{...pending.booking,status:'confirmed'},can_pay:false,can_start_payment:false,can_cancel:false});
  });
  await h.flush();assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('booking-cancel').hidden,true);
  assert(h.node('payment-title').textContent.includes('최종 일정을 확인'));assert(!h.node('payment-title').textContent.includes('예약이 확정되었습니다'));
  await h.poll();assert.match(h.node('payment-message').textContent,/결제는 확인되었습니다/);
  assert.equal(h.node('payment-consent').hidden,true);assert.equal(h.node('booking-cancel').hidden,true);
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

test('unopenable, failed, expired and uncertain payment states expose nearby Kakao help without another checkout',async()=>{
  for(const status of ['failed','expired','cancelled','replaced','review','sync_review','sync_conflict','payment_unavailable']) {
    let posts=0;const h=harness(async(_url,options)=>{if(options.method==='POST')posts++;return response({...pending,status,can_pay:false,can_start_payment:false,can_cancel:false,sync:{state:status==='sync_review'?'review':'released'}});});
    await h.flush();assert.equal(h.node('payment-help').hidden,false,status);assert.equal(h.node('payment-consent').hidden,true,status);
    assert.match(h.node('payment-help-message').textContent,/새로 신청하거나 추가 결제하지/);assert.match(h.node('payment-help-code').textContent,/BTEST/);assert.equal(posts,0);
    assert(!h.node('payment-help-code').textContent.includes('private-token'));
  }
  const h=harness(async()=>{throw Error('PRIVATE_INTERNAL_ERROR');});await h.flush();assert.equal(h.node('payment-help').hidden,false);
  assert(!h.node('payment-message').textContent.includes('PRIVATE_INTERNAL_ERROR'));
});

test('Kakao support copies only the receipt on explicit request and keeps the number visible if clipboard access fails',async()=>{
  const copied=[],h=harness(async()=>response({...pending,status:'failed',can_pay:false,can_start_payment:false}),{clipboard:{writeText:async text=>copied.push(text)}});
  await h.flush();assert.deepEqual(copied,[]);h.node('payment-copy-code').events.click();await h.flush();assert.deepEqual(copied,['BTEST']);
  assert.match(h.node('payment-copy-feedback').textContent,/접수번호만 복사/);
  for(const clipboard of [undefined,{writeText:async()=>{throw Error('permission denied');}}]) {
    const denied=harness(async()=>response({...pending,status:'failed'}),{clipboard});await denied.flush();denied.node('payment-copy-code').events.click();await denied.flush();
    assert.match(denied.node('payment-copy-feedback').textContent,/직접 복사/);assert.match(denied.node('payment-help-code').textContent,/BTEST/);
  }
  const missing=harness(async()=>{throw Error('no request expected');},{search:'?code=%3Cscript%3E&t=private-token'});await missing.flush();
  assert.equal(missing.node('payment-copy-code').hidden,true);assert.equal(missing.node('payment-help-code').textContent,'');
});

test('pending verification and a long status delay keep help available while settled successes stay compact',async()=>{
  let posts=0;const h=harness(async(_url,options)=>{if(options.method==='POST')posts++;return response({...pending,status:'paid_verifying',can_pay:false,can_start_payment:false,booking:{...pending.booking,payment_status:'paid_verifying'}});});
  await h.flush();assert.equal(h.node('payment-help').hidden,false);assert.match(h.node('payment-help-message').textContent,/추가 결제 없이/);
  for(let i=0;i<60;i++)await h.poll();assert.equal(posts,0);assert.equal(h.node('payment-help').hidden,false);assert.match(h.node('payment-message').textContent,/지연/);
  for(const data of [
    {...pending,status:'paid',booking:{...pending.booking,status:'confirmed'},can_pay:false,can_start_payment:false},
    {...pending,kind:'office',status:'paid',booking:null,sync:null,can_pay:false,can_start_payment:false},
    {...pending,kind:'room_bundle',status:'paid',booking:null,sync:null,bundle:{room:'r3',people:4,options:[],sessions:[]},confirmation_state:'confirmed',can_pay:false,can_start_payment:false}
  ]) {
    const done=harness(async()=>response(data));await done.flush();assert.equal(done.node('payment-help').hidden,true);assert.equal(done.node('payment-consent').hidden,true);
  }
});

test('back-forward restoration discards a verified fallback, refreshes by GET and never repeats checkout automatically',async()=>{
  const calls=[],h=harness(async(_url,options)=>{calls.push(options.method||'GET');return response(options.method==='POST'?{ok:true,url:'https://payapp.kr/old-approved-link'}:{...pending,can_pay:true});},{blockedNavigation:true});
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  assert.equal(h.node('payment-fallback').hidden,false);assert.equal(h.node('payment-help').hidden,false);
  h.windowEvents.pagehide();assert.equal(h.node('payment-fallback').hidden,true);assert.equal(h.node('payment-fallback').href,undefined);
  h.windowEvents.pageshow({persisted:true});await h.flush();assert.equal(calls.filter(method=>method==='POST').length,1);assert.equal(calls.at(-1),'GET');
  assert.equal(h.node('payment-fallback').hidden,true);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-open').disabled,false);
});

test('an old checkout response arriving after return cannot resurrect its PayApp link or override current state',async()=>{
  let settle,posts=0,paid=false;const h=harness(async(_url,options)=>{
    if(options.method==='POST'){posts++;return new Promise(resolve=>{settle=resolve;});}
    return response(paid?{...pending,status:'paid',can_pay:false,can_start_payment:false,booking:{...pending.booking,status:'confirmed'}}:{...pending,can_pay:true});
  });
  await h.flush();h.node('payment-agree').checked=true;h.node('payment-consent').events.submit({preventDefault(){}});await h.flush();
  h.windowEvents.pagehide();paid=true;h.windowEvents.pageshow({persisted:true});await h.flush();
  settle(response({ok:true,url:'https://payapp.kr/stale-return-link'}));await h.flush();
  assert.equal(posts,1);assert.deepEqual(h.navigations,[]);assert.equal(h.node('payment-fallback').href,undefined);assert.equal(h.node('payment-help').hidden,true);
  assert.equal(h.node('payment-title').textContent,'예약이 확정되었습니다');
});

test('customer support links open only the official chat without embedding payment tokens, phone numbers or automatic messages',()=>{
  const html=readFileSync(new URL('../booking-status.html',import.meta.url),'utf8');
  const chatLinks=[...html.matchAll(/<a[^>]*href="([^"]*pf\.kakao\.com[^"]*)"[^>]*>/g)];
  assert.equal(chatLinks.length,2);assert(chatLinks.every(link=>link[1]==='https://pf.kakao.com/_uTiFX/chat'));
  assert(html.indexOf('id="payment-help"')>html.indexOf('id="payment-message"'));
  assert(html.indexOf('id="payment-help"')<html.indexOf('id="payment-detail"'));
  assert.match(html,/결제창 직접 열기/);assert.match(html,/checkout-status-recovery-20261207/);
});

test('an owned blocked hold awaiting issuance explains link preparation rather than waiting for a nonexistent payment',async()=>{
  let posts=0;const h=harness(async(_url,options)=>{if(options.method==='POST')posts++;return response({...pending,status:'payment_preparing',can_pay:false,can_start_payment:false,can_cancel:false,booking:{...pending.booking,payment_status:'creating'}});});
  await h.flush();assert.equal(h.node('payment-title').textContent,'결제 링크를 준비하고 있습니다');assert.match(h.node('payment-message').textContent,/예약 시간을 확보했습니다/);
  assert.equal(h.node('payment-help').hidden,false);assert.equal(h.node('payment-consent').hidden,true);assert.equal(posts,0);
  await h.poll();assert.equal(posts,0);
});
