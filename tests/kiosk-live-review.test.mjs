import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('../toss-front-plugin/app.js',import.meta.url),'utf8');
const ui=readFileSync(new URL('../toss-front-plugin/ui.js',import.meta.url),'utf8');
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function fixture(opt={}) {
  const storage=new Map([['sf_kiosk_token','fixture-token'],...Object.entries(opt.initial||{})]);
  const pages=[],requests=[],toasts=[];
  let payments=0,cancels=0,paymentReads=0;
  const template={openToast(p){toasts.push(p)}};
  for(const m of ['renderIdlePage','renderInputPage','renderSelectPage','renderSelectGridPage','renderAgreementPage','renderOrderPage','renderResultPage','renderOnboardingPage']) template[m]=params=>pages.push({method:m,params});
  const sdk={template,storage:{
    async get({key}){if(opt.failRead===key)throw Error('bridge read failed');return {value:storage.get(key)||null}},
    async set({key,value}){if(opt.failWrite===key)throw Error('bridge write failed');storage.set(key,value)},
    async remove({key}){storage.delete(key)}
  },payment:{
    requestPayment(){payments++;if(opt.paymentThrows)throw Error('bridge lost');return Promise.resolve(opt.paymentResult||{type:'CANCELED'})},
    async getPayment(){paymentReads++;if(opt.recoveryError)throw opt.recoveryError;return opt.paymentRecovery||null},
    requestPaymentCancel(){cancels++;if(opt.cancelThrows)throw Error('bridge lost');return Promise.resolve(opt.cancelResult||{type:'TIMEOUT'})},
    async getPaymentCancel(){if(opt.cancelRecoveryError)throw opt.cancelRecoveryError;return opt.cancelRecovery||{type:'TIMEOUT'}}
  }};
  const window={TossFrontSDK:sdk,SF_PLUGIN:{apiBase:'https://fixture.invalid'}};
  vm.runInNewContext(ui+'\n'+source,{window,URL,AbortController,setTimeout,clearTimeout,console:{log(){},error(){}},location:{hostname:'fixture.invalid',href:'https://fixture.invalid/index.html'},fetch:async(url,opts)=>{
    const path=new URL(url).pathname,body=JSON.parse(opts?.body||'{}');requests.push({path,body});
    let data={ok:true},status=200;
    if(path.endsWith('/recovery')){
      if(body.action==='defer'&&opt.deferDenied){data={ok:false,error:'previous-payment-review',message:'이 번호의 이전 결제 확인 필요'};status=409}
      else if(body.action==='defer'&&opt.deferAllowed)data={ok:true,deferred:true};
      else if(opts.method==='GET')data={ok:true,entries:opt.deferredEntries||[]};
      else {if(opt.recoveryWait)await opt.recoveryWait;data=opt.serverRecovery||{ok:true,settled:false}}
    }
    if(path.endsWith('/products'))data={ok:true,products:[{id:'seat-2h',name:'2시간권',price:4000,category:'day'}],layout:{categoryLayout:'list',productLayout:'list'}};
    if(path.endsWith('/result')&&opt.failReport){data={ok:false,error:'bad-response'};status=400}
    if(path.endsWith('/intents'))data={ok:true,paymentKey:'NEW-KEY',amount:4000,productName:'2시간권',payment:{tax:363,supplyValue:3637},preview:{endsText:'10월 28일 20:54'}};
    if(path.endsWith('/staff'))data={ok:true,staffToken:'staff-fixture',payments:[{paymentKey:'CANCEL-KEY',productName:'2시간권',amount:4000,phoneMasked:'010-****-0000'}]};
    if(path.endsWith('/refund')){
      if(opt.staffExpired){data={ok:false,error:'staff-auth',message:'관리 화면에 다시 들어가 주세요.'};status=401}
      else data=body.stage==='start'?{ok:true,params:{paymentKey:body.paymentKey}}:{ok:true,status:'refunded'};
    }
    return new Response(JSON.stringify(data),{status});
  }});
  await tick();
  return {storage,pages,requests,toasts,get current(){return pages.at(-1)},get payments(){return payments},get cancels(){return cancels},get paymentReads(){return paymentReads},
    async toOrder(){this.current.params.primaryButton.onClick();await tick();this.current.params.options[0].onClick();this.current.params.options[0].onClick();this.current.params.onSubmit('01000000000');await this.current.params.onSubmit(['privacy'])},
    async toRefund(){this.current.params.primaryButton.onClick();await tick();this.current.params.navbarButton.onClick();await this.current.params.onSubmit('1234');this.current.params.options[0].onClick()},
    async submit(){this.current.params.onClick();await tick();await tick()},
    async cancel(){this.current.params.options[0].onClick();await tick();await tick()}
  };
}
for(const failure of ['failRead','failWrite']) test('결제 복구 저장소 '+failure+' 시 카드 요청 전 차단',async()=>{
  const h=await fixture({[failure]:'sf_kiosk_pending'});await h.toOrder();await h.submit();
  assert.equal(h.payments,0);assert.equal(h.current.params.title,'결제를 시작하지 않았어요');
  assert(!h.requests.some(r=>r.path.endsWith('/result')));
});
test('미확인 결제가 있으면 새 결제로 덮어쓰지 않음',async()=>{
  const pending=JSON.stringify({paymentKey:'OLD-KEY',at:Date.now()});
  const h=await fixture({initial:{sf_kiosk_pending:pending}});await h.toOrder();await h.submit();
  assert.equal(h.payments,0);assert.equal(h.storage.get('sf_kiosk_pending'),pending);assert.match(h.current.params.description,/이전 거래/);
});
test('SDK가 동기 예외로 응답을 잃어도 결제 복구 기록 유지',async()=>{
  const h=await fixture({paymentThrows:true});await h.toOrder();await h.submit();
  assert.equal(h.payments,1);assert(h.storage.has('sf_kiosk_pending'));assert.equal(h.current.params.status,'error');
  assert.equal(h.requests.find(r=>r.path.endsWith('/result')).body.type,'TIMEOUT');
});
test('명시적으로 닫은 결제는 복구 기록을 지우고 다음 구매 허용',async()=>{
  const h=await fixture();await h.toOrder();await h.submit();assert(!h.storage.has('sf_kiosk_pending'));
  h.current.params.buttons[0].onClick();await tick();await h.toOrder();await h.submit();assert.equal(h.payments,2);
});
test('취소 복구 정보 쓰기 실패 시 카드 취소창을 열지 않음',async()=>{
  const h=await fixture({failWrite:'sf_kiosk_pending_cancel'});await h.toRefund();await h.cancel();assert.equal(h.cancels,0);
});
for(const cancelThrows of [false,true]) test('취소 '+(cancelThrows?'예외':'TIMEOUT')+'는 기록 유지, 재진입해 미확인이면 중복 취소 차단',async()=>{
  const h=await fixture({cancelThrows});await h.toRefund();await h.cancel();
  assert.equal(h.storage.get('sf_kiosk_pending_cancel'),'CANCEL-KEY');assert.equal(h.current.params.title,'취소 결과를 확인하고 있어요');
  h.current.params.onTimeout();await tick();await h.toRefund();await h.cancel();
  assert.equal(h.cancels,1);assert.equal(h.storage.get('sf_kiosk_pending_cancel'),'CANCEL-KEY');
});
test('지난 취소 SUCCESS를 직원 인증 후 서버에 재전송하고 목록에서 제거',async()=>{
  const h=await fixture({initial:{sf_kiosk_pending_cancel:'CANCEL-KEY'},cancelRecovery:{type:'SUCCESS',response:{card:{approvalNumber:'FIXTURE'}}}});
  h.current.params.primaryButton.onClick();await tick();h.current.params.navbarButton.onClick();await h.current.params.onSubmit('1234');
  assert(!h.storage.has('sf_kiosk_pending_cancel'));assert.equal(h.current.params.options.length,0);
  assert.equal(h.requests.filter(r=>r.path.endsWith('/refund')&&r.body.stage==='result').length,1);assert.equal(h.cancels,0);
});
test('직원 토큰 만료는 PIN 재입력으로 처리하고 단말기 연결 유지',async()=>{
  const h=await fixture({staffExpired:true});await h.toRefund();await h.cancel();
  assert.equal(h.current.method,'renderInputPage');assert.equal(h.current.params.top.subtitle,'매장 직원 전용');
  assert.equal(h.storage.get('sf_kiosk_token'),'fixture-token');assert(!h.pages.some(p=>p.method==='renderOnboardingPage'));
});

for(const type of ['CANCELED','FAILED']) test('복구 조회의 명시적 '+type+'는 서버 기록 후 정리',async()=>{
  const h=await fixture({initial:{sf_kiosk_pending:JSON.stringify({paymentKey:'OLD-KEY',at:Date.now()})},paymentRecovery:{type}});
  await tick();assert(!h.storage.has('sf_kiosk_pending'));
  assert.equal(h.requests.filter(r=>r.path.endsWith('/result')&&r.body.type===type).length,1);
  await h.toOrder();await h.submit();assert.equal(h.payments,1);
});
for(const recovery of [{type:'TIMEOUT'},null,{type:'UNRECOGNIZED'}]) test('미확인 복구 응답 '+JSON.stringify(recovery)+'는 차단 유지',async()=>{
  const pending=JSON.stringify({paymentKey:'OLD-KEY',at:1});
  const h=await fixture({initial:{sf_kiosk_pending:pending},paymentRecovery:recovery});
  await h.toOrder();await h.submit();assert.equal(h.payments,0);assert.equal(h.storage.get('sf_kiosk_pending'),pending);
  assert(h.requests.some(r=>r.path.endsWith('/logs')&&r.body.events.some(e=>e.paymentKey==='OLD-KEY')));
});
test('2분·14일 넘은 PAYMENT_NOT_FOUND도 미승인으로 간주해 삭제하지 않음',async()=>{
  const pending=JSON.stringify({paymentKey:'OLD-KEY',at:Date.now()-15*864e5});
  const h=await fixture({initial:{sf_kiosk_pending:pending},recoveryError:{code:'PAYMENT_NOT_FOUND'}});
  await h.toOrder();await h.submit();assert.equal(h.payments,0);assert.equal(h.storage.get('sf_kiosk_pending'),pending);
  assert(!h.requests.some(r=>r.path.endsWith('/result')));
});
test('서버 승인·발급 확정된 이전 거래는 SDK 캐시 없이 정리',async()=>{
  const h=await fixture({initial:{sf_kiosk_pending:JSON.stringify({paymentKey:'OLD-KEY',at:1})},serverRecovery:{ok:true,settled:true,status:'paid'}});
  await tick();assert(!h.storage.has('sf_kiosk_pending'));assert.equal(h.paymentReads,0);
  await h.toOrder();await h.submit();assert.equal(h.payments,1);
});
test('진행 중인 동일 복구를 기다려 새 결제 시작 — 복구 중복 실행 없음',async()=>{
  let release;const recoveryWait=new Promise(resolve=>{release=resolve});
  const h=await fixture({initial:{sf_kiosk_pending:JSON.stringify({paymentKey:'OLD-KEY',at:1})},recoveryWait,serverRecovery:{ok:true,settled:true,status:'paid'}});
  await h.toOrder();await h.submit();assert.equal(h.payments,0);
  assert.equal(h.requests.filter(r=>r.path.endsWith('/recovery')).length,1);
  release();await tick();await tick();assert.equal(h.payments,1);
});
for(const type of ['SUCCESS','CANCELED','FAILED']) test('직접 받은 '+type+' 결과는 보고 실패 뒤 재시작에도 보존·재전송',async()=>{
  const response={paymentMethod:'CARD',card:{approvalNumber:'FIXTURE',timestamp:123,maskedCardNumber:'1234',issuerName:'FIXTURE'}};
  const h=await fixture({paymentResult:{type,response},failReport:true});await h.toOrder();await h.submit();
  const pending=h.storage.get('sf_kiosk_pending');assert(pending);const saved=JSON.parse(pending);
  assert.equal(saved.result.type,type);assert(!pending.includes('maskedCardNumber'));
  const reboot=await fixture({initial:{sf_kiosk_pending:pending}});await tick();
  assert.equal(reboot.paymentReads,0);assert(!reboot.storage.has('sf_kiosk_pending'));assert.equal(reboot.payments,0);
  assert.equal(reboot.requests.find(r=>r.path.endsWith('/result')).body.type,type);
});
test('복구 보고 거절 시 원래 기록을 보존하고 새 카드 요청 차단',async()=>{
  const pending=JSON.stringify({paymentKey:'OLD-KEY',at:1});
  const h=await fixture({initial:{sf_kiosk_pending:pending},paymentRecovery:{type:'SUCCESS',response:{card:{approvalNumber:'FIXTURE'}}},failReport:true});
  await h.toOrder();await h.submit();assert.equal(h.payments,0);assert.equal(h.storage.get('sf_kiosk_pending'),pending);
});
test('손상된 복구 기록도 자동 폐기하지 않음',async()=>{
  const h=await fixture({initial:{sf_kiosk_pending:'broken-json'}});await h.toOrder();await h.submit();
  assert.equal(h.payments,0);assert.equal(h.storage.get('sf_kiosk_pending'),'broken-json');
});

test('취소 캐시 PAYMENT_NOT_FOUND도 미확인 취소 기록 보존',async()=>{
  const h=await fixture({initial:{sf_kiosk_pending_cancel:'CANCEL-KEY'},cancelRecoveryError:{code:'PAYMENT_NOT_FOUND'}});
  await h.toRefund();assert.equal(h.storage.get('sf_kiosk_pending_cancel'),'CANCEL-KEY');
  await h.cancel();assert.equal(h.cancels,0);
});
test('서버 전액 환불·이용권 취소 확정이면 남은 취소 기록 정리',async()=>{
  const h=await fixture({initial:{sf_kiosk_pending_cancel:'CANCEL-KEY'},serverRecovery:{ok:true,settled:true,status:'refunded'}});
  h.current.params.primaryButton.onClick();await tick();h.current.params.navbarButton.onClick();await h.current.params.onSubmit('1234');
  assert(!h.storage.has('sf_kiosk_pending_cancel'));assert.equal(h.current.params.options.length,0);assert.equal(h.cancels,0);
});
test('버전 14의 남은 거래는 보류가 서버에 저장된 뒤 새 번호 결제를 허용',async()=>{
  const old=JSON.stringify({paymentKey:'OLD-KEY',at:1});
  const h=await fixture({initial:{sf_kiosk_pending:old},recoveryError:new Error('lookup failed'),deferAllowed:true});
  await h.toOrder();await h.submit();
  const calls=h.requests.filter(r=>r.body.action==='defer');
  assert.deepEqual(calls.map(r=>r.body),[{action:'defer',paymentKey:'OLD-KEY',nextPaymentKey:'NEW-KEY'}]);
  assert.equal(h.payments,1);
  assert.equal(h.requests.some(r=>r.path.endsWith('/result')&&r.body.paymentKey==='OLD-KEY'),false);
});
test('같은 번호 재결제 거절 시 카드창을 열지 않고 원거래를 보존',async()=>{
  const old=JSON.stringify({paymentKey:'OLD-KEY',at:1});
  const h=await fixture({initial:{sf_kiosk_pending:old},deferDenied:true});
  await h.toOrder();await h.submit();
  assert.equal(h.payments,0);assert.equal(h.storage.get('sf_kiosk_pending'),old);
  assert.match(h.current.params.title,/이 번호/);
});
test('별도 보류 중이던 승인 결과가 돌아오면 원거래에만 보고',async()=>{
  const response={paymentMethod:'CARD',card:{approvalNumber:'FIXTURE'}};
  const h=await fixture({deferredEntries:[{paymentKey:'OLD-KEY'}],paymentRecovery:{type:'SUCCESS',response}});
  await tick();
  assert.equal(h.payments,0);
  assert.deepEqual(h.requests.find(r=>r.path.endsWith('/result')).body,{paymentKey:'OLD-KEY',type:'SUCCESS',response});
});
