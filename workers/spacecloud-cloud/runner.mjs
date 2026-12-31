import { enrichBoardNames } from './board-names.mjs';
import { isMeteredPlan, isMeteredBudget } from '../../functions/_lib/cloud-budget-policy.js';
import { QueueClient } from '../../integrations/spacecloud-worker/queue.mjs';
import { ROOMS, SpacecloudUI } from '../../integrations/spacecloud-worker/spacecloud-ui.mjs';
import { collectHostPayments, paymentRequest } from './payments.mjs';
import { collectHostCalendar, collectHostCalendarAPI, calendarRequest } from './calendar.mjs';
import { readCheckoutHold } from './checkout-read.mjs';
import { executeSourceJob,sourceRequest,retryableSourceError } from './source-sync.mjs';
import { executeBookingResizeJob } from './booking-resize.mjs';
import { executeJob } from '../../integrations/spacecloud-worker/safety.mjs';
import { ensureStore,problem,lockCalendar,unlockCalendar,hostSessionStatus,rejectHostSession,recordHostLoginLoss,hostLoginEvents,loadVersionedHostState,saveRefreshedHostState,loadState,saveState,loadPublicState,savePublicState,onlySpacecloudState,savePublicCandidate,loadPublicCandidate,promotePublicCandidate,publicCandidateStatus,lockRunner,lockSourceRunner,assertLock,unlockRunner,reserveBudget,settleBudget,budgetStatus,paidIncluded } from './store.mjs';

const HOME='https://partner.spacecloud.kr/reservation-calendar?product=140492&space=82026';
const GUEST_HOME='https://www.spacecloud.kr/auth/login?source=detail-page';
const LOGIN_MS=300000,CLEANUP_MS=60000,MOBILE_VIEWPORT={width:400,height:760},TYPE_KEYS=['Enter','Tab','Backspace'];
const HOST_CHECK_INTERVAL_MS=45000,HOST_REAUTH_RETRY_MS=5*60000,HOST_BROWSER_CHECK_MS=30000;
const HOST_AUTH_ROOM='r1';
const BROWSER_TABLES=['cloud_browser_runs','cloud_login','cloud_guest_login'];
const accountLabel=env=>env.SPACECLOUD_ACCOUNT_LABEL || '소셜팩토리 건대 (초특가)';
const response=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff'}});
function equal(a,b){if(typeof a!=='string' || typeof b!=='string')return false;let diff=a.length^b.length;for(let i=0;i<Math.max(a.length,b.length);i++)diff|=(a.charCodeAt(i)||0)^(b.charCodeAt(i)||0);return diff===0;}
function controlAllowed(request,env){const token=String(env.CLOUD_ADMIN_TOKEN || '');return token.length>=32 && equal(request.headers.get('authorization') || '','Bearer '+token);}
function wakeAllowed(request,env){const token=String(env.SPACECLOUD_WORKER_TOKEN || '');return token.length>=32 && equal(request.headers.get('authorization') || '','Bearer '+token);}
function availabilityMode(env){
  if(env.PUBLIC_AVAILABILITY_MODE===undefined || env.PUBLIC_AVAILABILITY_MODE==='')return 'guest-browser';
  if(env.PUBLIC_AVAILABILITY_MODE==='public-api-v1')return 'public-api-v1';
  throw problem('public-verification-mode','공개 예약 시간 확인 방식의 설정을 확인해 주세요.',503);
}
function verificationStatus(env,publicSaved){
  if(env.PUBLIC_AVAILABILITY_MODE==='public-api-v1')return {mode:'public-api-v1',configured:true};
  if(env.PUBLIC_AVAILABILITY_MODE===undefined || env.PUBLIC_AVAILABILITY_MODE==='')return {mode:'guest-browser',configured:!!publicSaved};
  return {mode:'unsupported',configured:false};
}
function guestDiagnostic(value) {
  const result={};
  for(const [key,allowed] of [['phase',['public-progress','request-readiness']],['step',['goto','ready','room','time','month','date','slots']],['type',['document','xhr','fetch']]])if(allowed.includes(value?.[key]))result[key]=value[key];
  const events=['layout','mismatch',...['navigate','settle','attached','checked','identity','label','layout','read','click','changed','candidates','visible','compare'].flatMap(name=>[name+'-before',name+'-after'])];
  if(events.includes(value?.event))result.event=value.event;
  for(const key of ['elapsed_ms','attempt','status','client_width','client_height','inner_width','inner_height','heading_count','index'])if(Number.isFinite(value?.[key]) && value[key]>=0 && value[key]<=1e9)result[key]=value[key];
  for(const key of ['matches','expected_disabled','actual_disabled','actual_selectable','prefetch','next_router_prefetch','rsc','navigation'])if(typeof value?.[key]==='boolean')result[key]=value[key];
  return result;
}
function configured(env){
  availabilityMode(env);
  if(!env.BROWSER)throw problem('browser-binding','클라우드 브라우저 연결이 필요합니다.',503);
  if(!(paidIncluded(env) || isMeteredPlan(env) || (!['paid-included','paid-metered'].includes(env.CLOUD_PLAN_MODE) && env.CLOUD_PLAN_CONFIRMED_FREE==='true')))
    throw problem('cost-not-confirmed','요금제와 포함 사용량 확인 전에는 클라우드 브라우저를 실행하지 않습니다.',503);
  if(env.LOGIN_CLEANUP_SCHEDULED!=='true')throw problem('cleanup-not-scheduled','브라우저 자동 종료 스케줄을 먼저 연결해야 합니다.',503);
  if(String(env.SESSION_ENCRYPTION_KEY || '').length<32)throw problem('encryption-key','로그인 암호화 키를 먼저 설정해야 합니다.',503);
}
function queueConfig(env){const origin=new URL(env.API_ORIGIN);if(origin.protocol!=='https:' || origin.origin!==env.API_ORIGIN || origin.username || origin.password)throw problem('api-origin','홈페이지 API 주소를 확인해 주세요.',503);if(String(env.SPACECLOUD_WORKER_TOKEN || '').length<32)throw problem('queue-token','홈페이지 연결 토큰을 먼저 설정해야 합니다.',503);return {origin:origin.origin,token:env.SPACECLOUD_WORKER_TOKEN};}
function reservationRow(row){return {id:row.budget_id,day:new Date(row.started_at).toISOString().slice(0,10),month:new Date(row.started_at).toISOString().slice(0,7),started_at:row.started_at,reserved_ms:row.reserved_ms};}
async function budgetFor(env,row){const budget=await env.STATE_DB.prepare('SELECT * FROM cloud_budget_reservations WHERE id=?1').bind(row.budget_id).first();if(!budget)throw problem('missing-budget','브라우저 사용량 기록을 확인해야 합니다.',503);return {...reservationRow(row),...budget};}

export function createRunner({launch,connect,Queue=QueueClient,Driver=SpacecloudUI,execute=executeJob,collectPayments=collectHostPayments,requestPayments=paymentRequest,collectCalendar=collectHostCalendar,collectCalendarAPI=collectHostCalendarAPI,requestCalendar=calendarRequest,requestSource=sourceRequest,executeSource=executeSourceJob,executeResize=executeBookingResizeJob,now=()=>Date.now(),pause=ms=>new Promise(resolve=>setTimeout(resolve,ms)),setDeadline=setTimeout,clearDeadline=clearTimeout}={}) {
  const bounded=(promise,ms=5000)=>new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(problem('remote-timeout','클라우드 브라우저 응답을 확인하지 못했습니다.',503)),ms);Promise.resolve(promise).then(resolve,reject).finally(()=>clearTimeout(timer));});
  async function closeRemote(env,sessionId,browser) {
    let closed=false;
    try {
      // connect().close() only disconnects; the typed binding explicitly terminates the remote Chrome.
      await bounded(env.BROWSER.closeSession(sessionId));
    } catch {}
    try {if(browser)await bounded(browser.close(),2000);}catch{}
    for(let attempt=0;attempt<4;attempt++){
      try {const remaining=await bounded(env.BROWSER.getSession(sessionId),2000);if(!remaining || remaining.status==='closed'){closed=true;break;}}
      catch(error){if(error?.status===404 || error?.statusCode===404 || /^BrowserBindingError: Session not found \(status=404\)$/.test(String(error?.message || ''))){closed=true;break;}}
      if(attempt<3)await new Promise(resolve=>setTimeout(resolve,200));
    }
    return closed;
  }
  async function finishRecorded(env,table,row,{browser,state='closed'}={}) {
    const closed=await closeRemote(env,row.session_id,browser),budget=await budgetFor(env,row);
    await settleBudget(env,budget,{closed,now:now()});
    await env.STATE_DB.prepare(`UPDATE ${table} SET state=?2 WHERE id=?1 AND state='active'`).bind(row.id,closed?state:'review').run();
    await unlockRunner(env,row.lock_token,{review:!closed});
    return closed;
  }
  async function maintenance(env) {
    await ensureStore(env);
    await env.STATE_DB.prepare('DELETE FROM cloud_auth_candidates WHERE expires_at<=?1').bind(now()).run();
    for(const table of ['cloud_login','cloud_guest_login','cloud_browser_runs']){
      const {results}=await env.STATE_DB.prepare(`SELECT * FROM ${table} WHERE state='active' AND expires_at<=?1 LIMIT 5`).bind(now()).all();
      for(const row of results || [])await finishRecorded(env,table,row,{state:'expired'});
    }
    // Native source operations never launch a browser and have a shorter HTTP
    // deadline than their lease. Their durable write checkpoint is recovered by
    // the next source claim; retain the existing quarantine for actual browsers.
    await env.STATE_DB.batch([
      env.STATE_DB.prepare(`UPDATE cloud_runner_lock SET token=NULL,expires_at=0,review=0 WHERE expires_at<=?1
        AND token IN(SELECT lock_token FROM cloud_source_runs WHERE expires_at<=?1)
        AND NOT EXISTS(SELECT 1 FROM cloud_browser_runs b WHERE b.lock_token=cloud_runner_lock.token AND b.state='active')
        AND NOT EXISTS(SELECT 1 FROM cloud_login b WHERE b.lock_token=cloud_runner_lock.token AND b.state='active')
        AND NOT EXISTS(SELECT 1 FROM cloud_guest_login b WHERE b.lock_token=cloud_runner_lock.token AND b.state='active')`).bind(now()),
      env.STATE_DB.prepare('DELETE FROM cloud_source_runs WHERE expires_at<=?1').bind(now())
    ]);
    // An orphaned expired browser lock is uncertain; never silently start another browser.
    await env.STATE_DB.prepare("UPDATE cloud_runner_lock SET review=1 WHERE id=1 AND token IS NOT NULL AND expires_at<=?1").bind(now()).run();
  }
  // A browser whose closure was not acknowledged keeps the runner quarantined.
  // Ask the provider again on later Cron runs: only its explicit closed/missing
  // answer for every recorded uncertain session releases the quarantine. An
  // uncertain acquisition without a recorded session still waits for a person.
  async function recoverUnconfirmedClosures(env,{limit=2}={}) {
    await ensureStore(env);
    const lock=await env.STATE_DB.prepare('SELECT token,review FROM cloud_runner_lock WHERE id=1').first();
    if(!lock?.review || lock.token!==null)return {released:false,confirmed:0};
    let confirmed=0;
    for(const table of BROWSER_TABLES){
      const {results}=await env.STATE_DB.prepare(`SELECT id,session_id,budget_id FROM ${table} WHERE state='review' ORDER BY started_at LIMIT ?1`).bind(limit).all();
      for(const row of results || []){
        if(!await closeRemote(env,row.session_id))return {released:false,confirmed};
        // The full reserved allowance stays charged; only the uncertainty is resolved.
        await env.STATE_DB.batch([
          env.STATE_DB.prepare(`UPDATE ${table} SET state='closed' WHERE id=?1 AND state='review'`).bind(row.id),
          env.STATE_DB.prepare(`UPDATE cloud_budget_reservations SET state='closed',closed_at=?2 WHERE id=?1 AND state='review'`).bind(row.budget_id,now())
        ]);
        confirmed++;
      }
    }
    // An uncertain reservation whose recorded session was already closed counts as confirmed too.
    const resolved=BROWSER_TABLES.map(table=>`SELECT 1 FROM ${table} b WHERE b.budget_id=cloud_budget_reservations.id AND b.state NOT IN ('active','review')`).join(' UNION ALL ');
    const settled=await env.STATE_DB.prepare(`UPDATE cloud_budget_reservations SET state='closed',closed_at=?1 WHERE state='review' AND EXISTS(${resolved})`).bind(now()).run();
    confirmed+=Number(settled.meta?.changes) || 0;
    // A quarantine with no confirmed closure behind it is never released here.
    if(!confirmed)return {released:false,confirmed};
    const result=await env.STATE_DB.prepare(`UPDATE cloud_runner_lock SET review=0 WHERE id=1 AND review=1 AND token IS NULL
      ${BROWSER_TABLES.map(table=>`AND NOT EXISTS(SELECT 1 FROM ${table} WHERE state='review')`).join(' ')}
      AND NOT EXISTS(SELECT 1 FROM cloud_budget_reservations WHERE state='review')`).run();
    const released=!!Number(result.meta?.changes);
    if(released)console.log('spacecloud-cloud','runner-review-released',confirmed);
    return {released,confirmed};
  }
  async function runBrowser(env,{kind='run',job,queue,storageState,hostVersion,publicStorageState,candidate,publicAvailabilityMode='guest-browser',token,budget,activeMs,sales,calendar}={}) {
    let browser,context,sessionId,closed=false,recorded=false,timer,leaseTimer,deadlineReached=false,launchAttempted=false,leaseLost=false,beating=false;
    const started=budget.started_at,expires=started+activeMs;
    const live=()=>{if(leaseLost || deadlineReached || now()>=expires)throw problem('browser-deadline','안전 실행시간이나 작업 임대를 넘겨 추가 변경을 중단했습니다.');};
    const heartbeat=async()=>{live();await assertLock(env,token,now());live();if(job){await queue.heartbeat(job);live();}};
    const timeout=new Promise((_,reject)=>{timer=setDeadline(()=>{deadlineReached=true;if(sessionId)void closeRemote(env,sessionId,browser);reject(problem('browser-deadline','클라우드 브라우저 실행시간을 넘겨 자동 종료합니다.'));},Math.max(1,expires-now()));});
    try {
      // The deadline already exists before the first browser acquisition or initialization await.
      const work=(async()=>{
        live();launchAttempted=true;browser=await launch(env.BROWSER,{keep_alive:60000});sessionId=browser.sessionId();
        if(!sessionId)throw problem('session-id','클라우드 브라우저 식별자를 확인하지 못했습니다.',503);
        if(deadlineReached || now()>=expires){await closeRemote(env,sessionId,browser);throw problem('browser-deadline','늦게 도착한 클라우드 브라우저를 종료했습니다.');}
        live();
        await env.STATE_DB.prepare(`INSERT INTO cloud_browser_runs(id,session_id,lock_token,budget_id,started_at,expires_at) VALUES(?1,?2,?3,?1,?4,?5)`)
          .bind(budget.id,sessionId,token,started,expires).run();recorded=true;
        live();context=await browser.newContext({storageState,locale:'ko-KR',timezoneId:'Asia/Seoul',viewport:{width:1600,height:1100}});
        live();
        if(kind==='calendar'){
          const snapshots=await collectCalendar(context,calendar.plan,live);
          await heartbeat();await saveRefreshedHostState(env,await context.storageState({indexedDB:true}),hostVersion,{guard:live});
          await heartbeat();
          return requestCalendar(calendar.config,{action:'sync',complete:true,observed_at:calendar.plan.observed_at,snapshots,transport:'browser'});
        }
        if(kind==='sales'){
          const rows=await collectPayments(context,sales.plan,live);
          await heartbeat();
          await saveRefreshedHostState(env,await context.storageState({indexedDB:true}),hostVersion,{guard:live});
          await heartbeat();
          return requestPayments(sales.config,{action:'sync',complete:true,observed_at:sales.plan.observed_at,rows});
        }
        if(job)leaseTimer=setInterval(async()=>{if(beating || leaseLost)return;beating=true;try{await heartbeat();}catch{leaseLost=true;}finally{beating=false;}},20000);
        // Customer login is a separately saved profile, never the host profile.
        const publicContext=kind==='run' && publicAvailabilityMode!=='public-api-v1'?await browser.newContext({storageState:publicStorageState,locale:'ko-KR',timezoneId:'Asia/Seoul',viewport:{width:1600,height:1100}}):undefined;
        live();
        const driver=new Driver(context,{allowWrites:kind==='run' && env.ALLOW_WRITES==='true',accountLabel:accountLabel(env),publicContext:kind==='guestcheck'?context:publicContext,publicAvailabilityMode});
        driver.reportReview=diagnostic=>console.error('spacecloud-cloud',kind==='guestcheck'?'guest-revalidate':'job-review',kind==='guestcheck'?guestDiagnostic(diagnostic):diagnostic);
        await driver.initialize();live();
        if(kind==='guestcheck'){
          await heartbeat();const verified=await driver.verifyGuestLogin();live();
          if(verified?.guest_ready!==true)throw problem('guest-candidate-unverified','새 브라우저에서 고객 달력 로그인을 확인하지 못했습니다.',409);
          const state=await context.storageState({indexedDB:true});await heartbeat();
          if(candidate)await promotePublicCandidate(env,candidate,state,{now:now(),guard:live});else await savePublicState(env,state,{guard:live});
          live();return {ok:true,purpose:'guest',saved:true,message:'새 클라우드 브라우저에서 고객 달력 로그인을 확인했습니다.'};
        }
        if(kind==='hostcheck'){
          await heartbeat();await driver.openRoom(HOST_AUTH_ROOM);live();await driver.hostMonth();
          const state=await context.storageState({indexedDB:true});
          await heartbeat();
          return {restored:await saveRefreshedHostState(env,state,hostVersion,{verifiedRecovery:true,guard:live})};
        }
        if(kind==='check'){
          const rooms=[];for(const room of ['r1','r2','r3','r4','r5']){await heartbeat();await driver.openRoom(room);live();await driver.hostMonth();rooms.push(room);}
          await saveRefreshedHostState(env,await context.storageState({indexedDB:true}),hostVersion,{guard:live});return {ok:true,read_only:true,rooms};
        }
        const result=await execute(job,driver,heartbeat);live();
        if(result.host_login_required){await rejectHostSession(env,hostVersion);await noteLoss(env,'job-login-required',hostVersion);}
        if(result.status==='succeeded')await saveRefreshedHostState(env,await context.storageState({indexedDB:true}),hostVersion,{guard:live});
        live();
        if(result.status==='succeeded' && publicContext){
          await savePublicState(env,await publicContext.storageState({indexedDB:true}));live();
        }
        await queue.complete(job,result);
        return {ok:true,code:job.code,status:result.status};
      })();
      return await Promise.race([work,timeout]);
    } catch(error) {
      if(hostVersion && error?.code==='login-required') {
        try {await rejectHostSession(env,hostVersion);await noteLoss(env,'browser-login-page',hostVersion);}catch{console.error('spacecloud-host-auth','record-login-failure');}
      }
      if(job){try{await queue.complete(job,{status:'review',message:'클라우드 처리 결과 확인이 필요합니다. 외부 시간 확보를 유지합니다.'});}catch{}}
      throw error;
    } finally {
      clearDeadline(timer);clearInterval(leaseTimer);
      if(sessionId)closed=await closeRemote(env,sessionId,browser);
      else if(!launchAttempted)closed=true;
      if(recorded)await env.STATE_DB.prepare("UPDATE cloud_browser_runs SET state=?2 WHERE id=?1 AND state='active'").bind(budget.id,closed?'closed':'review').run();
      await settleBudget(env,budget,{closed,notStarted:!launchAttempted,now:now()});
      await unlockRunner(env,token,{review:!closed});
      if(kind==='guestcheck' && !closed)throw problem('close-unconfirmed','클라우드 브라우저 종료 확인이 필요합니다. 새 예약 접수를 보류해 주세요.',503);
    }
  }
  async function runOne(env,{check=false}={}) {
    await ensureStore(env);await maintenance(env);configured(env);
    if(!check && (env.ENABLED!=='true' || env.ALLOW_WRITES!=='true'))throw problem('runner-disabled','자동 연동은 아직 활성화하지 않았습니다.',503);
    const saved=await loadVersionedHostState(env),storageState=saved?.state;if(!storageState)throw problem('login-required','클라우드 전용 브라우저에 먼저 로그인해 주세요.',503);
    const publicAvailabilityMode=availabilityMode(env);
    const publicStorageState=check || publicAvailabilityMode==='public-api-v1'?null:await loadPublicState(env);
    if(!check && publicAvailabilityMode!=='public-api-v1' && !publicStorageState)throw problem('guest-login-required','고객 예약 화면을 확인하려면 클라우드 게스트 로그인을 먼저 연결해 주세요.',503);
    const qconfig=check?null:queueConfig(env),token=await lockRunner(env,{duration:240000,now:now()});
    if(!token)throw problem('runner-busy','다른 클라우드 작업을 처리하고 있습니다.');
    const activeMs=Math.max(30000,Math.min(120000,Number(env.RUN_BUDGET_MS)||90000));
    let budget,job,delegated=false;
    try {
      budget=await reserveBudget(env,activeMs+CLEANUP_MS,{now:now()});
      // Do not lease a website booking before login and budget are known to be ready.
      const queue=check?null:new Queue(qconfig);
      if(!check){job=await queue.claim();if(!job){await settleBudget(env,budget,{closed:true,notStarted:true,now:now()});await unlockRunner(env,token);return {ok:true,idle:true};}}
      delegated=true;return await runBrowser(env,{kind:check?'check':'run',job,queue,storageState,hostVersion:saved.version,publicStorageState,publicAvailabilityMode,token,budget,activeMs});
    } catch(error) {
      // Delegation is explicit. Missing metadata never proves a browser was not acquired.
      if(!delegated){if(budget)await settleBudget(env,budget,{closed:true,notStarted:true,now:now()});await unlockRunner(env,token);}
      throw error;
    }
  }
  async function runSales(env,{retry=false}={}) {
    if(env.SPACECLOUD_CLOUD_SALES!=='true')throw problem('sales-disabled','클라우드 결제 수집 설정을 확인해 주세요.',503);
    await ensureStore(env);
    const config=queueConfig(env),token=await lockRunner(env,{duration:240000,now:now()});
    if(!token)return {ok:true,busy:true};
    let plan,budget,delegated=false;
    try {
      ({plan}=await requestPayments(config,{action:'begin',retry}));
      if(!plan)return {ok:true,idle:true};
      configured(env);
      const saved=await loadVersionedHostState(env),storageState=saved?.state;
      if(!storageState)throw problem('login-required','클라우드 호스트 로그인이 필요합니다.',503);
      const activeMs=120000;
      budget=await reserveBudget(env,activeMs+CLEANUP_MS,{now:now()});
      delegated=true;
      return await runBrowser(env,{kind:'sales',storageState,hostVersion:saved.version,token,budget,activeMs,sales:{plan,config}});
    } catch(error) {
      if(plan)try{await requestPayments(config,{action:'error',observed_at:plan.observed_at,error:error.code || 'collection-error'});}catch{}
      throw error;
    } finally {
      if(!delegated){
        if(budget)await settleBudget(env,budget,{closed:true,notStarted:true,now:now()});
        await unlockRunner(env,token);
      }
    }
  }
  async function runSource(env) {
    if(env.SPACECLOUD_SOURCE_WRITES!=='true'||env.ALLOW_WRITES!=='true')return {ok:true,idle:true};
    const config=queueConfig(env);let job;
    await ensureStore(env);const token=await lockSourceRunner(env,{duration:120000,now:now()});
    if(!token)return {ok:true,busy:true};
    try {
      ({job}=await requestSource(config,{action:'claim'}));if(!job)return {ok:true,idle:true};
      const deadline=now()+90000,live=()=>{if(now()>=deadline)throw problem('source-deadline','원본 변경 확인 시간이 초과됐습니다.');};
      const resizing=job.kind==='booking-resize';
      const reference={id:job.id,lease_token:job.lease_token,...(resizing?{kind:job.kind}:{})};
      const completion=resizing?'complete':'finish';
      const checkpoint=body=>requestSource(config,{...body,...reference});
      try {
        const saved=await loadVersionedHostState(env);if(!saved?.state)throw Object.assign(problem('source-login','클라우드 호스트 로그인이 필요합니다.'),{retry:true});
        const executor=resizing?executeResize:executeSource;
        const result=await executor(job,saved.state,{live,checkpoint,now,beforeWrite:()=>assertLock(env,token,now()),
          onState:state=>saveRefreshedHostState(env,state,saved.version,{guard:live})});
        await requestSource(config,{action:completion,...reference,state:result.state,...(resizing?{receipt:result.receipt}:{})});
        return {ok:true,completed:true};
      }catch(error) {
        // Checkpoints survive a response loss and remain in effect for the next lease.
        const retry=retryableSourceError(error);
        try {await requestSource(config,{action:completion,...reference,
          state:retry?'retry':'review',retry_after_ms:error.retry_after_ms,error:error.code});}catch{}
        console.error('spacecloud-source',error.code||'source-review');
        return {ok:false,...(retry?{retrying:true}:{review:true})};
      }
    }finally {await unlockRunner(env,token);await env.STATE_DB.prepare('DELETE FROM cloud_source_runs WHERE lock_token=?1').bind(token).run();}
  }
  async function runCalendar(env) {
    if(env.SPACECLOUD_CLOUD_CALENDAR!=='true')throw problem('calendar-disabled','원본 캘린더 수집 설정을 확인해 주세요.',503);
    await ensureStore(env);
    const config=queueConfig(env),readToken=await lockCalendar(env,now());
    if(!readToken)return {ok:true,busy:true};
    let token,plan,door_contact_ids,budget,delegated=false;
    try {
      ({plan,door_contact_ids}=await requestCalendar(config,{action:'begin'}));
      if(!plan)return {ok:true,idle:true};
      const saved=await loadVersionedHostState(env),storageState=saved?.state;
      if(!storageState)throw problem('login-required','클라우드 호스트 로그인이 필요합니다.',503);
      const deadline=now()+110000,live=()=>{if(now()>=deadline)throw problem('browser-deadline','캘린더 조회 제한 시간을 넘었습니다.',503);};
      let direct;
      try {direct=await collectCalendarAPI(storageState,plan,{live});}
      catch(error){if(error.code!=='host-calendar-login')throw error;}
      if(direct){
        live();
        const door_contacts=[],admin_names=await enrichBoardNames(env,direct.snapshots,direct.state,{now:now(),live,contacts:door_contacts,
          contactIds:Array.isArray(door_contact_ids)?door_contact_ids:[]});
        live();
        if(direct.changed)await saveRefreshedHostState(env,direct.state,saved.version,{guard:live});
        live();
        return await requestCalendar(config,{action:'sync',complete:true,observed_at:plan.observed_at,snapshots:direct.snapshots,admin_names,...(door_contacts.length?{door_contacts}:{}),transport:'api'});
      }
      live();configured(env);
      token=await lockRunner(env,{duration:240000,now:now()});
      if(!token){await pause(250);token=await lockRunner(env,{duration:240000,now:now()});}
      if(!token)throw problem('runner-busy','다른 예약 작업 후 인증 복원을 재시도합니다.',409);
      const activeMs=120000;
      budget=await reserveBudget(env,activeMs+CLEANUP_MS,{now:now()});
      delegated=true;
      return await runBrowser(env,{kind:'calendar',storageState,hostVersion:saved.version,token,budget,activeMs,calendar:{plan,config}});
    } catch(error) {
      if(plan)try{await requestCalendar(config,{action:'error',observed_at:plan.observed_at,error:error.code||'collection-error',retry_after_ms:error.retry_after_ms});}catch{}
      throw error;
    } finally {
      if(!delegated){if(budget)await settleBudget(env,budget,{closed:true,notStarted:true,now:now()});if(token)await unlockRunner(env,token);}
      await unlockCalendar(env,readToken);
    }
  }
  async function reportHostWatchStatus(env) {
    const unavailable=!(await hostSessionStatus(env));
    const watch=await env.STATE_DB.prepare('SELECT reported_unavailable FROM cloud_host_watch WHERE id=1').first();
    if(watch.reported_unavailable===Number(unavailable) || (watch.reported_unavailable===null && !unavailable))return;
    const action=unavailable?'host-login-required':'host-login-restored';
    const report=await new Queue(queueConfig(env)).request({action});
    if(report.observed===true)
      await env.STATE_DB.prepare('UPDATE cloud_host_watch SET reported_unavailable=?1 WHERE id=1').bind(Number(unavailable)).run();
  }

  async function restoreHostInBrowser(env,saved) {
    const token=await lockRunner(env,{duration:HOST_BROWSER_CHECK_MS+CLEANUP_MS+30000,now:now()});
    if(!token)return {busy:true};
    let budget,delegated=false;
    try {
      // A confirmed manual reconnect wins over the last observed rejected session.
      const current=await loadVersionedHostState(env,{includeRejected:true});
      if(current?.version!==saved.version || !current.rejected)return {changed:true};
      configured(env);
      budget=await reserveBudget(env,HOST_BROWSER_CHECK_MS+CLEANUP_MS,{now:now()});
      await env.STATE_DB.prepare('UPDATE cloud_host_watch SET browser_version=?1 WHERE id=1').bind(saved.updatedAt).run();
      delegated=true;
      return await runBrowser(env,{kind:'hostcheck',storageState:saved.state,hostVersion:saved.version,token,budget,
        activeMs:HOST_BROWSER_CHECK_MS,publicAvailabilityMode:'public-api-v1'});
    }finally{
      if(!delegated){
        if(budget)await settleBudget(env,budget,{closed:true,notStarted:true,now:now()});
        await unlockRunner(env,token);
      }
    }
  }

  async function verifyHostSession(env) {
    const saved=await loadVersionedHostState(env,{includeRejected:true});
    if(!saved)return;
    const watch=await env.STATE_DB.prepare('SELECT probe_version,probe_after,browser_version FROM cloud_host_watch WHERE id=1').first();
    if(watch.probe_version===saved.updatedAt && watch.probe_after>now())return;
    const defer=delay=>env.STATE_DB.prepare('UPDATE cloud_host_watch SET probe_version=?1,probe_after=?2 WHERE id=1')
      .bind(saved.updatedAt,now()+delay).run();
    await defer(HOST_CHECK_INTERVAL_MS);
    const month=new Date(now()+9*3600000).toISOString().slice(0,7);
    const scope={space:HOST_AUTH_ROOM,month,product_id:String(ROOMS[HOST_AUTH_ROOM].product)};
    const deadline=now()+HOST_CHECK_INTERVAL_MS;
    const live=()=>{if(now()>=deadline)throw problem('host-watch-deadline','호스트 인증 점검의 확인 시간이 지났습니다.');};
    let proof;
    try {proof=await collectCalendarAPI(saved.state,{scopes:[scope]},{live});live();}
    catch(error){
      if(error?.code!=='host-calendar-login'){
        const delay=Math.min(86400000,Math.max(HOST_CHECK_INTERVAL_MS,Number(error?.retry_after_ms)||0,
          saved.rejected?HOST_REAUTH_RETRY_MS:0));
        await defer(delay);
        console.info('spacecloud-host-watch','verification-deferred');
        return;
      }
      proof=null;
    }
    if(proof?.snapshots?.length===1){
      if(saved.rejected || proof.changed)
        await saveRefreshedHostState(env,proof.state,saved.version,{verifiedRecovery:true,guard:live});
      return;
    }
    if(proof!==null)return;
    await rejectHostSession(env,saved.version);
    if(!saved.rejected)await noteLoss(env,'api-login-check-failed',saved.version);
    if(watch.browser_version===saved.updatedAt){
      await defer(HOST_REAUTH_RETRY_MS);
      return;
    }
    try {
      const recovery=await restoreHostInBrowser(env,saved);
      if(!recovery.busy)await defer(HOST_REAUTH_RETRY_MS);
    }catch{
      await defer(HOST_REAUTH_RETRY_MS);
      console.info('spacecloud-host-watch','browser-recovery-unavailable');
    }
  }

  async function runHostWatchdog(env) {
    if(env.SPACECLOUD_HOST_AUTH_WATCHDOG!=='true' || env.ENABLED!=='true' || env.ALLOW_WRITES!=='true')return;
    await ensureStore(env);
    const readToken=await lockCalendar(env,now());
    if(readToken){
      try {await verifyHostSession(env);}
      catch {console.error('spacecloud-host-watch','verification-unavailable');}
      finally {await unlockCalendar(env,readToken);}
    }
    await reportHostWatchStatus(env);
  }

  async function revalidateGuest(env) {
    await ensureStore(env);await maintenance(env);configured(env);
    const candidate=await loadPublicCandidate(env,{now:now()}),state=candidate?.state || await loadPublicState(env);
    if(!state)throw problem('guest-candidate-unverified','저장된 고객 로그인 후보나 운영용 로그인이 없습니다.',409);
    const token=await lockRunner(env,{duration:120000,now:now()});
    if(!token)throw problem('runner-busy','현재 로그인이나 다른 클라우드 작업이 끝난 뒤 다시 확인해 주세요.');
    let budget,delegated=false;
    try {
      budget=await reserveBudget(env,30000+CLEANUP_MS,{now:now()});
      delegated=true;
      return await runBrowser(env,{kind:'guestcheck',storageState:state,candidate,token,budget,activeMs:30000});
    }catch(error){
      if(!delegated){if(budget)await settleBudget(env,budget,{closed:true,notStarted:true,now:now()});await unlockRunner(env,token);throw error;}
      if(error?.code==='close-unconfirmed')throw error;
      throw problem('guest-candidate-unverified','새 브라우저에서 고객 달력 로그인을 확인하지 못했습니다. 저장된 인증 후보와 운영용 로그인은 유지했습니다.',409);
    }
  }
  // A failed diagnostic write must never change how a job or login check ends.
  async function noteLoss(env,reason,version){try{await recordHostLoginLoss(env,reason,version,{now:now()});}catch{console.error('spacecloud-host-auth','record-login-loss');}}
  async function startLogin(env,{guest=false,provider,mobile=false}={}) {
    if(provider!==undefined && (!guest || provider!=='kakao'))throw problem('login-provider','지원하는 게스트 로그인 방식을 선택해 주세요.',400);
    const table=guest?'cloud_guest_login':'cloud_login';
    await ensureStore(env);await maintenance(env);configured(env);
    const usage=await budgetStatus(env,{now:now()});
    const remaining=isMeteredBudget(usage)?Infinity:Math.min(usage.daily_limit_ms-usage.daily_reserved_ms,usage.monthly_limit_ms-usage.monthly_reserved_ms,usage.rolling_32d_limit_ms-usage.rolling_32d_reserved_ms);
    const loginMs=Math.min(LOGIN_MS,Math.floor((remaining-CLEANUP_MS-5000)/1000)*1000);
    if(loginMs<60000)throw problem('daily-budget','로그인과 종료에 필요한 사용 시간이 부족합니다. 한도 안에서 연결을 보류합니다.',429);
    const token=await lockRunner(env,{duration:loginMs+CLEANUP_MS+60000,now:now()});if(!token)throw problem('runner-busy','진행 중인 클라우드 작업이나 로그인을 먼저 완료해 주세요.');
    let budget,browser,sessionId,id,recorded=false,acquireAttempted=false,timer,deadlineReached=false;
    try {
      budget=await reserveBudget(env,loginMs+CLEANUP_MS,{now:now()});
      const expires=budget.started_at+loginMs;
      const setupExpires=budget.started_at+30000;
      const live=()=>{if(deadlineReached || now()>=setupExpires)throw problem('login-expired','로그인 화면 준비시간이 지났습니다. 다시 진행해 주세요.');};
      const timeout=new Promise((_,reject)=>{timer=setDeadline(()=>{deadlineReached=true;if(sessionId)void closeRemote(env,sessionId,browser);reject(problem('login-expired','로그인 화면 준비시간을 넘겨 자동 종료합니다.'));},Math.max(1,setupExpires-now()));});
      const work=(async()=>{
        live();acquireAttempted=true;
        // Setup and idle expiry together stay inside the reserved login plus cleanup time.
        const session=await env.BROWSER.acquire({keepAlive:Math.min(240000,loginMs),targets:true});sessionId=session.sessionId;
        if(!sessionId)throw problem('session-id','클라우드 로그인 화면을 열지 못했습니다.',503);
        if(deadlineReached || now()>=setupExpires){await closeRemote(env,sessionId,browser);throw problem('login-expired','늦게 도착한 로그인 브라우저를 종료했습니다.');}
        live();id=crypto.randomUUID();
        await env.STATE_DB.prepare(`INSERT INTO ${table}(id,session_id,lock_token,budget_id,started_at,expires_at) VALUES(?1,?2,?3,?4,?5,?6)`)
          .bind(id,sessionId,token,budget.id,budget.started_at,expires).run();recorded=true;
        live();browser=await connect(env.BROWSER,sessionId);live();
        const context=browser.contexts()[0];
        if(!context)throw problem('persistent-context','유지되는 클라우드 로그인 화면을 확인하지 못했습니다.',503);
        live();const page=await context.newPage();
        // Phones show the remote screen as an image: a phone-sized page stays readable.
        if(mobile && !guest)await page.setViewportSize(MOBILE_VIEWPORT);
        await page.goto(guest?GUEST_HOME:HOME,{waitUntil:'domcontentloaded'});live();
        let viewPage=page;
        if(guest && provider==='kakao'){
          const link=page.getByText('카카오로 로그인',{exact:true}).filter({visible:true});
          await link.waitFor({state:'visible',timeout:10000});live();
          if(await link.count()!==1)throw problem('login-provider','스페이스클라우드의 카카오 로그인 화면을 확인하지 못했습니다.',503);
          const [popup]=await Promise.all([context.waitForEvent('page',{timeout:15000}),link.click({timeout:10000})]);live();
          await popup.waitForURL(url=>url.protocol==='https:' && ['accounts.kakao.com','kauth.kakao.com'].includes(url.hostname)
            && !url.username && !url.password && !url.port,{waitUntil:'domcontentloaded',timeout:15000});live();
          viewPage=popup;
        }
        // OAuth providers use a separate window; show that exact popup while the
        // original Spacecloud page remains alive to receive its login callback.
        const cdp=await context.newCDPSession(viewPage);
        const liveView=await cdp.send('Cloudflare.getLiveView',{mode:'tab',expiresInMs:Math.max(60000,expires-now())});live();
        if(typeof liveView.devtoolsFrontendUrl!=='string' || !liveView.devtoolsFrontendUrl.startsWith('https://live.browser.run/'))throw problem('login-view','로그인 화면 연결을 확인하지 못했습니다.',503);
        await browser.close();browser=null;
        return {ok:true,purpose:guest?'guest':'host',...(provider?{provider}:{}),login_id:id,sessionId,expires_at:expires,live_view_url:liveView.devtoolsFrontendUrl,
          instructions:guest?'새 창에서 스페이스클라우드 게스트 계정에 로그인한 뒤 로그인 저장을 눌러 주세요. 비밀번호를 채팅에 보내지 마세요.':'새 창에서 스페이스클라우드 호스트 계정에 로그인한 뒤 로그인 저장을 눌러 주세요. 비밀번호를 채팅에 보내지 마세요.'};
      })();
      return await Promise.race([work,timeout]);
    } catch(error) {
      const closed=sessionId?await closeRemote(env,sessionId,browser):!acquireAttempted;
      if(recorded)await env.STATE_DB.prepare(`UPDATE ${table} SET state=?2 WHERE id=?1`).bind(id,closed?'failed':'review').run();
      if(budget)await settleBudget(env,budget,{closed,notStarted:!acquireAttempted,now:now()});
      await unlockRunner(env,token,{review:!closed});throw error;
    } finally {clearDeadline(timer);}
  }
  // Phones cannot raise a keyboard inside the Live View image. The operator
  // types in the admin page instead and the text is inserted into the field
  // focused in the remote host login page. The text is never stored or logged.
  async function typeLogin(env,id,{text,key}={}) {
    await ensureStore(env);configured(env);
    const hasText=typeof text==='string' && text.length>0;
    if(hasText===(key!==undefined) || (hasText && (text.length>200 || /[\u0000-\u001f\u007f]/.test(text))) || (key!==undefined && !TYPE_KEYS.includes(key)))
      throw problem('type-invalid','입력할 글자나 키를 확인해 주세요.',400);
    const row=await env.STATE_DB.prepare("SELECT session_id,lock_token,expires_at FROM cloud_login WHERE id=?1 AND state='active'").bind(id).first();
    if(!row || row.expires_at<=now()+3000)throw problem('login-session','유효한 클라우드 로그인 화면이 없습니다.');
    await assertLock(env,row.lock_token,now());
    let browser;
    try {
      browser=await bounded(connect(env.BROWSER,row.session_id),5000);
      const context=browser.contexts()[0],pages=context?.pages() || [];
      const page=pages.find(page=>page.url().startsWith('https://partner.spacecloud.kr/') || page.url().startsWith('https://www.spacecloud.kr/')) || pages[pages.length-1];
      if(!page)throw problem('login-view','로그인 화면을 확인하지 못했습니다.',503);
      if(hasText)await bounded(page.keyboard.insertText(text),5000);else await bounded(page.keyboard.press(key),5000);
      return {ok:true,typed:true};
    } finally {
      // connect().close() only detaches; the login browser itself stays open.
      if(browser)try{await bounded(browser.close(),2000);}catch{}
    }
  }
  async function saveLogin(env,id,{cancel=false,guest=false}={}) {
    await ensureStore(env);configured(env);
    const table=guest?'cloud_guest_login':'cloud_login';
    const row=await env.STATE_DB.prepare(`SELECT * FROM ${table} WHERE id=?1 AND state='active'`).bind(id).first();
    if(!row)throw problem('login-session','유효한 클라우드 로그인 화면이 없습니다.');
    let browser,saved=false,timer,deadlineReached=false,preserved=false,originalPage,originalContext,expires,phase='callback';
    try {
      if(row.expires_at<=now())throw problem('login-expired','로그인 화면의 유효시간이 지났습니다. 다시 열어 주세요.');
      await assertLock(env,row.lock_token,now());
      if(cancel)return {ok:true,purpose:guest?'guest':'host',cancelled:true};
      expires=Math.min(row.expires_at,now()+30000);
      const live=()=>{if(guest && (deadlineReached || now()>=expires))throw problem('login-expired','게스트 로그인 확인시간을 넘겼습니다. 다시 연결해 주세요.');};
      const work=async()=>{
        live();browser=await connect(env.BROWSER,row.session_id);
        if(guest && (deadlineReached || now()>=expires)){try{await browser.close();}catch{}live();}
        const prefix=guest?'https://www.spacecloud.kr/':'https://partner.spacecloud.kr/';
        const contexts=browser.contexts(),context=guest?contexts[0]:contexts.find(c=>c.pages().some(p=>p.url().startsWith(prefix)));
        if(!context)throw problem(guest?'guest-login-required':'login-required',guest?'스페이스클라우드 게스트 로그인을 완료해 주세요.':'스페이스클라우드 호스트 로그인을 완료해 주세요.');
        if(!guest){
          const driver=new Driver(context,{allowWrites:false,accountLabel:accountLabel(env)});await driver.initialize();
          await driver.openRoom('r5');await driver.hostMonth();await saveState(env,await context.storageState({indexedDB:true}));
          saved=true;return {ok:true,purpose:'host',saved:true,message:'클라우드 로그인 상태를 암호화하여 저장했습니다.'};
        }
        originalContext=context;originalPage=context.pages().find(page=>page.url().startsWith(prefix));
        if(!originalPage)throw problem('guest-login-required','원래 스페이스클라우드 로그인 화면을 확인하지 못했습니다.',409);
        await originalPage.waitForURL(url=>url.origin==='https://www.spacecloud.kr' && !/^\/auth(?:\/|$)/.test(url.pathname),{waitUntil:'domcontentloaded',timeout:8000});live();
        phase='original-calendar';
        const original=new Driver(context,{allowWrites:false,accountLabel:accountLabel(env),publicContext:context,publicPage:originalPage});
        original.reportReview=diagnostic=>console.error('spacecloud-cloud','guest-login-source',guestDiagnostic(diagnostic));
        await original.initialize();live();
        const sourceProof=await original.verifyGuestLogin();live();
        if(sourceProof?.guest_ready!==true)throw problem('guest-login-required','원래 화면의 고객 달력 로그인을 확인하지 못했습니다.',409);
        await assertLock(env,row.lock_token,now());live();
        phase='candidate-capture';
        const captured=onlySpacecloudState(await context.storageState({indexedDB:true}));live();
        const candidate=await savePublicCandidate(env,captured,{now:now(),guard:live});live();
        phase='isolated-calendar';
        const verificationContext=await browser.newContext({storageState:captured,locale:'ko-KR',timezoneId:'Asia/Seoul',viewport:{width:1600,height:1100}});live();
        const driver=new Driver(verificationContext,{allowWrites:false,accountLabel:accountLabel(env),publicContext:verificationContext});
        driver.reportReview=diagnostic=>console.error('spacecloud-cloud','guest-login-review',guestDiagnostic(diagnostic));
        await driver.initialize();live();const verified=await driver.verifyGuestLogin();live();
        if(verified?.guest_ready!==true)throw problem('guest-login-required','복원한 고객 달력 로그인을 확인하지 못했습니다.',409);
        phase='promotion';const state=await verificationContext.storageState({indexedDB:true});await assertLock(env,row.lock_token,now());live();
        await promotePublicCandidate(env,candidate,state,{now:now(),guard:live});
        live();saved=true;
        return {ok:true,purpose:'guest',saved:true,message:'원래 화면과 복원한 고객 달력 로그인을 확인하여 별도로 저장했습니다.'};
      };
      if(!guest)return await work();
      const timeout=new Promise((_,reject)=>{timer=setDeadline(()=>{deadlineReached=true;reject(problem('login-expired','게스트 로그인 확인시간을 넘겼습니다. 원래 로그인은 기존 만료 시각까지 유지합니다.'));},Math.max(1,expires-now()));});
      return await Promise.race([work(),timeout]);
    } catch(error) {
      if(guest && !cancel && !saved && row.expires_at>now()){
        preserved=true;
        const retry=problem(phase==='callback'?'guest-login-incomplete':'guest-login-validation','고객 로그인 검증을 마치지 못했습니다. 원래 로그인 화면을 기존 만료 시각까지 유지했습니다. 같은 화면에서 다시 확인해 주세요.',409);
        Object.assign(retry,{retryable:true,resumable:true,purpose:'guest',login_id:id,expires_at:row.expires_at,phase});
        console.error('spacecloud-cloud','guest-login-resumable',{phase,kind:['TimeoutError','ReviewRequired'].includes(error?.name)?error.name:'Error'});
        if(browser && originalPage && row.expires_at-now()>=65000 && expires-now()>=3500){
          try{
            const cdp=await bounded(originalContext.newCDPSession(originalPage),1000);
            const view=await bounded(cdp.send('Cloudflare.getLiveView',{mode:'tab',expiresInMs:row.expires_at-now()-5000}),1500);
            if(typeof view.devtoolsFrontendUrl==='string' && view.devtoolsFrontendUrl.startsWith('https://live.browser.run/'))retry.recovery_view_url=view.devtoolsFrontendUrl;
          }catch{}
        }
        throw retry;
      }
      throw error;
    } finally {
      clearDeadline(timer);
      if(preserved){if(browser)try{await bounded(browser.close(),2000);}catch{}}
      else {
        const closed=await finishRecorded(env,table,row,{browser,state:cancel?'cancelled':saved?'saved':'failed'});
        if(!closed)throw problem('close-unconfirmed','클라우드 브라우저 종료를 확인하지 못했습니다. 새 작업을 보류합니다.',503);
      }
    }
  }
  async function viewGuestLogin(env,id) {
    await ensureStore(env);configured(env);
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))throw problem('login-session','유효한 클라우드 로그인 화면이 없습니다.');
    const row=await env.STATE_DB.prepare("SELECT * FROM cloud_guest_login WHERE id=?1 AND state='active'").bind(id).first();
    if(!row)throw problem('login-session','유효한 클라우드 게스트 로그인 화면이 없습니다.');
    const live=async()=>{
      // Cloudflare requires a minimum 60-second connection deadline. Never renew
      // this login or issue a link extending its existing browser reservation.
      if(row.expires_at-now()<65000)throw problem('login-expired','기존 로그인 화면의 유효시간이 얼마 남지 않았습니다. 열려 있는 화면에서 로그인을 완료해 주세요.');
      await assertLock(env,row.lock_token,now());
    };
    let browser;
    try {
      await live();browser=await bounded(connect(env.BROWSER,row.session_id),5000);await live();
      const context=browser.contexts()[0],pages=context?.pages() || [];
      const page=pages.find(page=>page.url().startsWith('https://www.spacecloud.kr/')) || pages[0];
      if(!context || !page)throw problem('login-view','기존 게스트 로그인 화면을 확인하지 못했습니다.',503);
      const cdp=await bounded(context.newCDPSession(page),5000);await live();
      const view=await bounded(cdp.send('Cloudflare.getLiveView',{mode:'full',expiresInMs:row.expires_at-now()-5000}),5000);await live();
      if(typeof view.devtoolsFrontendUrl!=='string' || !view.devtoolsFrontendUrl.startsWith('https://live.browser.run/'))throw problem('login-view','로그인 화면 연결을 확인하지 못했습니다.',503);
      return {ok:true,purpose:'guest',login_id:id,expires_at:row.expires_at,live_view_url:view.devtoolsFrontendUrl};
    } finally {
      // Persistent connect().close() only detaches this transport. The user's
      // existing login, browser, lock and budget reservation remain untouched.
      if(browser)try{await bounded(browser.close(),2000);}catch{}
    }
  }
  async function status(env){await ensureStore(env);const session=await hostSessionStatus(env),publicSession=await env.STATE_DB.prepare("SELECT updated_at FROM cloud_session WHERE id='spacecloud_public'").first(),lock=await env.STATE_DB.prepare('SELECT expires_at,review FROM cloud_runner_lock WHERE id=1').first();return {ok:true,enabled:env.ENABLED==='true',allow_writes:env.ALLOW_WRITES==='true',login_saved:!!session,session_updated_at:session?.updated_at || null,public_login_saved:!!publicSession,public_session_updated_at:publicSession?.updated_at || null,host_login_events:await hostLoginEvents(env),public_verification:verificationStatus(env,!!publicSession),...await publicCandidateStatus(env,{now:now()}),budget:await budgetStatus(env),runner:{busy:lock.expires_at>now(),review:!!lock.review}};}
  async function providerStatus(env){
    await ensureStore(env);
    const row=await env.STATE_DB.prepare('SELECT state,expires_at,session_id FROM cloud_login ORDER BY started_at DESC,rowid DESC LIMIT 1').first();
    if(!row)return {ok:true,state:null,expires_at:null,provider_exists:false,status:null,provider_keys:[]};
    try {
      const session=await env.BROWSER.getSession(row.session_id);
      return {ok:true,state:row.state,expires_at:row.expires_at,provider_exists:!!session,
        status:session?.status ? String(session.status).slice(0,80) : null,provider_keys:session && typeof session==='object'?Object.keys(session):[]};
    }catch(error){return {ok:true,state:row.state,expires_at:row.expires_at,provider_exists:null,status:null,provider_keys:[],
      error:{name:String(error?.name || 'Error').slice(0,80),status:error?.status || error?.statusCode || null,code:String(error?.code || '').slice(0,80),message:String(error?.message || '').slice(0,200)}};}
  }
  return {
    maintenance,recoverUnconfirmedClosures,runOne,runSource,runCalendar,runHostWatchdog,startLogin,saveLogin,status,
    startGuestLogin:(env,options={})=>startLogin(env,{...options,guest:true}),
    saveGuestLogin:(env,id,options={})=>saveLogin(env,id,{...options,guest:true}),
    viewGuestLogin,revalidateGuest,
    async fetch(request,env){
      const url=new URL(request.url);
      if(url.pathname==='/health' && request.method==='GET')return response({ok:true,service:'spacecloud-cloud',enabled:env.ENABLED==='true'});
      if(!controlAllowed(request,env) && !(['/run','/checkout-verify'].includes(url.pathname) && wakeAllowed(request,env)))return response({ok:false,error:'unauthorized'},401);
      const origin=request.headers.get('origin');if(origin && origin!==url.origin)return response({ok:false,error:'origin'},403);
      try {
        if(url.pathname==='/status' && request.method==='GET')return response(await status(env));
        if(url.pathname==='/sales/status' && request.method==='GET')return response(await requestPayments(queueConfig(env),{action:'status'}));
        if(url.pathname==='/login/provider' && request.method==='GET')return response(await providerStatus(env));
        if(request.method!=='POST')return response({ok:false,error:'method'},405);
        let body={};const text=await request.text();if(text.length>4096)return response({ok:false,error:'too-large'},413);if(text)body=JSON.parse(text);
        if(url.pathname==='/checkout-verify'){
          if(env.ENABLED!=='true' || env.ALLOW_WRITES!=='true' || availabilityMode(env)!=='public-api-v1')return response({ok:true,receipt:null});
          await ensureStore(env);
          const state=await loadState(env);
          const receipt=state ? await readCheckoutHold(state,body,{now}) : null;
          return response({ok:true,receipt});
        }
        // A Pages request may disconnect quickly. Only Cron performs browser writes.
        if(url.pathname==='/run'){
          if(env.ENABLED!=='true' || env.ALLOW_WRITES!=='true')throw problem('runner-disabled','자동 연동은 아직 활성화하지 않았습니다.',503);
          configured(env);await ensureStore(env);
          if(!await loadState(env))throw problem('login-required','클라우드 전용 브라우저에 먼저 로그인해 주세요.',503);
          if(availabilityMode(env)!=='public-api-v1' && !await loadPublicState(env))throw problem('guest-login-required','고객 예약 화면을 확인하려면 클라우드 게스트 로그인을 먼저 연결해 주세요.',503);
          return response({ok:true,scheduled:true,message:'상시 클라우드 스케줄에서 예약 작업을 처리합니다.'},202);
        }
        if(url.pathname==='/check')return response(await runOne(env,{check:true}));
        if(url.pathname==='/sales/check')return response(await runSales(env,{retry:true}));
        if(url.pathname==='/calendar/check')return response(await runCalendar(env));
        if(url.pathname==='/login/start')return response(await startLogin(env,{provider:body?.provider,mobile:body?.mobile===true}));
        if(url.pathname==='/login/type')return response(await typeLogin(env,String(body?.login_id || ''),{text:body?.text,key:body?.key}));
        if(['/login/save','/login/cancel'].includes(url.pathname))return response(await saveLogin(env,String(body?.login_id || ''),{cancel:url.pathname==='/login/cancel'}));
        if(url.pathname==='/guest-login/start')return response(await startLogin(env,{guest:true,provider:body?.provider}));
        if(url.pathname==='/guest-login/view')return response(await viewGuestLogin(env,String(body?.login_id || '')));
        if(url.pathname==='/guest-login/revalidate')return response(await revalidateGuest(env));
        if(['/guest-login/save','/guest-login/cancel'].includes(url.pathname))return response(await saveLogin(env,String(body?.login_id || ''),{cancel:url.pathname==='/guest-login/cancel',guest:true}));
        if(url.pathname==='/maintenance'){await maintenance(env);return response({ok:true,closure:await recoverUnconfirmedClosures(env)});}
        return response({ok:false,error:'not-found'},404);
      } catch(error){return response({ok:false,error:error.code || 'cloud-error',message:error.code?error.message:'클라우드 작업을 완료하지 못했습니다. 새 결제를 보류하고 연결을 확인해 주세요.',
        ...(error.retryable===true?{retryable:true,resumable:true,purpose:'guest',login_id:error.login_id,expires_at:error.expires_at,phase:error.phase,...(error.recovery_view_url?{recovery_view_url:error.recovery_view_url}:{})}:{})},error.status || 503);}
    },
    async scheduled(env,scheduledTime=now()){
      // Never tie unpaid PayApp expiry to Chrome login, browser locks or budget.
      // This authenticated website action cannot lease work or launch a browser.
      try {await new Queue(queueConfig(env)).maintenance();}
      catch(error){console.error('spacecloud-cloud','website-maintenance',error.code || 'operation-failed');}
      try {await maintenance(env);}
      catch(error){console.error('spacecloud-cloud','browser-maintenance',error.code || 'operation-failed');return;}
      try {await recoverUnconfirmedClosures(env);}
      catch(error){console.error('spacecloud-cloud','closure-recovery',error.code || 'operation-failed');}
      const hostWatch=runHostWatchdog(env).catch(()=>console.error('spacecloud-host-watch','notification-retry'));
      const bookingWork=(async()=>{
        if(env.ENABLED==='true' && env.ALLOW_WRITES==='true')try{await runOne(env);}catch(error){console.error('spacecloud-cloud',error.code||'operation-failed');}
        if(env.SPACECLOUD_CLOUD_SALES==='true' && new Date(scheduledTime).getUTCMinutes()%5===0)try{await runSales(env);}catch(error){console.error('spacecloud-cloud','sales',error.code||'operation-failed');}
      })();
      const calendarWork=(async()=>{if(env.SPACECLOUD_CLOUD_CALENDAR==='true'||env.SPACECLOUD_SOURCE_WRITES==='true'){
        const deadline=now()+55000,fast=env.SPACECLOUD_CALENDAR_FAST_POLL==='true';
        for(let pass=0;pass<(fast?6:1);pass++){
          if(pass){
            if(now()+10000>=deadline)break;
            await pause(10000);
          }
          if(now()>=deadline)break;
          try{await runSource(env);}catch(error){console.error('spacecloud-source',error.code||'operation-failed');}
          if(env.SPACECLOUD_CLOUD_CALENDAR==='true')try{await runCalendar(env);}catch(error){console.error('spacecloud-cloud','calendar',error.code||'operation-failed');}
        }
      }})();
      await Promise.all([hostWatch,bookingWork,calendarWork]);
    }
  };
}
