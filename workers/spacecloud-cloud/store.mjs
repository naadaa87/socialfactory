import { browserTotalCeiling, isMeteredPlan } from '../../functions/_lib/cloud-budget-policy.js';
const encoder=new TextEncoder(),decoder=new TextDecoder();
export const schema=[
  `CREATE TABLE IF NOT EXISTS cloud_calendar_lock (id INTEGER PRIMARY KEY CHECK(id=1),token TEXT,expires_at INTEGER NOT NULL DEFAULT 0)`,
  `INSERT OR IGNORE INTO cloud_calendar_lock(id) VALUES(1)`,
  `CREATE TABLE IF NOT EXISTS cloud_session (id TEXT PRIMARY KEY, cipher TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cloud_host_login_rejection (id INTEGER PRIMARY KEY CHECK(id=1), session_updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cloud_host_login_events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
    reason TEXT NOT NULL, session_updated_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS cloud_host_watch (id INTEGER PRIMARY KEY CHECK(id=1), probe_version INTEGER,
    probe_after INTEGER NOT NULL DEFAULT 0, browser_version INTEGER, reported_unavailable INTEGER)`,
  `INSERT OR IGNORE INTO cloud_host_watch(id) VALUES(1)`,
  `CREATE TABLE IF NOT EXISTS cloud_budget (id INTEGER PRIMARY KEY CHECK(id=1), day TEXT NOT NULL DEFAULT '', month TEXT NOT NULL DEFAULT '',
    day_ms INTEGER NOT NULL DEFAULT 0, month_ms INTEGER NOT NULL DEFAULT 0,last_id TEXT)`,
  `INSERT OR IGNORE INTO cloud_budget(id) VALUES(1)`,
  `CREATE TABLE IF NOT EXISTS cloud_budget_reservations (id TEXT PRIMARY KEY, day TEXT NOT NULL, month TEXT NOT NULL,reserved_ms INTEGER NOT NULL,
    charged_ms INTEGER,started_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'reserved', closed_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_cloud_budget_started ON cloud_budget_reservations(started_at)`,
  `CREATE TABLE IF NOT EXISTS cloud_runner_lock (id INTEGER PRIMARY KEY CHECK(id=1), token TEXT, expires_at INTEGER NOT NULL DEFAULT 0, review INTEGER NOT NULL DEFAULT 0)`,
  `INSERT OR IGNORE INTO cloud_runner_lock(id) VALUES(1)`,
  `CREATE TABLE IF NOT EXISTS cloud_source_runs (lock_token TEXT PRIMARY KEY,expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cloud_login (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, lock_token TEXT NOT NULL,
    budget_id TEXT NOT NULL, started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'active')`,
  `CREATE TABLE IF NOT EXISTS cloud_guest_login (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, lock_token TEXT NOT NULL,
    budget_id TEXT NOT NULL, started_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'active')`,
  `CREATE TABLE IF NOT EXISTS cloud_auth_candidates (id TEXT PRIMARY KEY, version TEXT NOT NULL, cipher TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS cloud_browser_runs (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,lock_token TEXT NOT NULL,
    budget_id TEXT NOT NULL,started_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,state TEXT NOT NULL DEFAULT 'active')`
];
export async function lockCalendar(env,now=Date.now()){
 const token=crypto.randomUUID();
 const r=await env.STATE_DB.prepare('UPDATE cloud_calendar_lock SET token=?1,expires_at=?2 WHERE id=1 AND (token IS NULL OR expires_at<=?3)').bind(token,now+240000,now).run();
 return r.meta?.changes?token:null;
}
export async function unlockCalendar(env,token){await env.STATE_DB.prepare('UPDATE cloud_calendar_lock SET token=NULL,expires_at=0 WHERE id=1 AND token=?1').bind(token).run();}
const usableHostSession = `id='spacecloud' AND NOT EXISTS (
  SELECT 1 FROM cloud_host_login_rejection r WHERE r.session_updated_at=cloud_session.updated_at)`;
export const hostSessionStatus=env=>env.STATE_DB.prepare(`SELECT updated_at FROM cloud_session WHERE ${usableHostSession}`).first();

export async function rejectHostSession(env,version) {
 await env.STATE_DB.prepare(`INSERT INTO cloud_host_login_rejection(id,session_updated_at)
   SELECT 1,updated_at FROM cloud_session WHERE id='spacecloud' AND cipher=?1
   ON CONFLICT(id) DO UPDATE SET session_updated_at=excluded.session_updated_at`).bind(version).run();
}

// Why a saved host login stopped working. Reasons are fixed codes only: no
// cookies, URLs, names or passwords are ever written here.
export const HOST_LOGIN_LOSS_REASONS=['api-login-check-failed','browser-login-page','job-login-required'];
export async function recordHostLoginLoss(env,reason,version,{now=Date.now()}={}) {
 if(!HOST_LOGIN_LOSS_REASONS.includes(reason))return;
 await env.STATE_DB.batch([
  env.STATE_DB.prepare(`INSERT INTO cloud_host_login_events(at,reason,session_updated_at)
    SELECT ?1,?2,(SELECT updated_at FROM cloud_session WHERE id='spacecloud' AND cipher=?3)`).bind(now,reason,version),
  env.STATE_DB.prepare('DELETE FROM cloud_host_login_events WHERE id NOT IN (SELECT id FROM cloud_host_login_events ORDER BY id DESC LIMIT 20)')]);
}
export async function hostLoginEvents(env) {
 const {results}=await env.STATE_DB.prepare('SELECT at,reason,session_updated_at FROM cloud_host_login_events ORDER BY id DESC LIMIT 10').all();
 return (results||[]).map(row=>({at:row.at,reason:row.reason,session_updated_at:row.session_updated_at ?? null}));
}
export async function loadVersionedHostState(env,{includeRejected=false}={}){
 const row=await env.STATE_DB.prepare(`SELECT cipher,updated_at,NOT (${usableHostSession}) AS rejected
   FROM cloud_session WHERE id='spacecloud' AND (?1=1 OR (${usableHostSession}))`).bind(includeRejected?1:0).first();
 return row?{state:await decryptState(row.cipher,env.SESSION_ENCRYPTION_KEY),version:row.cipher,updatedAt:row.updated_at,rejected:!!row.rejected}:null;
}
export async function saveRefreshedHostState(env,state,version,{guard=()=>{},verifiedRecovery=false}={}){
 guard();const cipher=await encryptState(onlySpacecloudState(state),env.SESSION_ENCRYPTION_KEY);guard();
 const r=await env.STATE_DB.prepare(`UPDATE cloud_session SET cipher=?1,updated_at=MAX(?2,updated_at+1)
   WHERE id='spacecloud' AND cipher=?3 AND (?4=1 OR (${usableHostSession}))`).bind(cipher,Date.now(),version,verifiedRecovery?1:0).run();
 return !!r.meta?.changes;
}
const initialized=new WeakMap();
export async function ensureStore(env) {
  if(!env.STATE_DB)throw problem('state-db','클라우드 저장소 연결이 필요합니다.',503);
  if(!initialized.has(env.STATE_DB)){const task=env.STATE_DB.batch(schema.map(sql=>env.STATE_DB.prepare(sql)));initialized.set(env.STATE_DB,task);task.catch(()=>initialized.delete(env.STATE_DB));}
  await initialized.get(env.STATE_DB);
}
export const problem=(code,message,status=409)=>Object.assign(new Error(message),{code,status});
const b64=bytes=>{let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));return btoa(binary);};
const unb64=text=>Uint8Array.from(atob(text),x=>x.charCodeAt(0));
async function keyFor(secret){if(typeof secret!=='string' || secret.length<32)throw problem('encryption-key','로그인 암호화 키를 설정해야 합니다.',503);return crypto.subtle.importKey('raw',await crypto.subtle.digest('SHA-256',encoder.encode(secret)),{name:'AES-GCM'},false,['encrypt','decrypt']);}
export async function encryptState(value,secret){const iv=crypto.getRandomValues(new Uint8Array(12)),key=await keyFor(secret),plain=encoder.encode(JSON.stringify(value));if(plain.length>1500000)throw problem('state-size','로그인 상태 크기를 확인해야 합니다.',503);const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode('SF-SC-CLOUD-v1')},key,plain);return JSON.stringify({v:1,iv:b64(iv),data:b64(new Uint8Array(data))});}
export async function decryptState(cipher,secret){try{const value=JSON.parse(cipher);if(value.v!==1)throw Error();const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(value.iv),additionalData:encoder.encode('SF-SC-CLOUD-v1')},await keyFor(secret),unb64(value.data));return JSON.parse(decoder.decode(plain));}catch{throw problem('session-unreadable','저장된 클라우드 로그인 상태를 확인해야 합니다.',503);}}
async function loadStoredState(env,id){const row=await env.STATE_DB.prepare('SELECT cipher FROM cloud_session WHERE id=?1').bind(id).first();return row?decryptState(row.cipher,env.SESSION_ENCRYPTION_KEY):null;}
export const loadState=async env=>(await loadVersionedHostState(env))?.state || null;
export const loadPublicState=env=>loadStoredState(env,'spacecloud_public');
const spacecloudHost=host=>{const clean=String(host || '').replace(/^\./,'').toLowerCase();return clean==='spacecloud.kr' || clean.endsWith('.spacecloud.kr');};
export function onlySpacecloudState(state){return {cookies:(state?.cookies || []).filter(cookie=>spacecloudHost(cookie.domain)),origins:(state?.origins || []).filter(origin=>{try{const url=new URL(origin.origin);return url.protocol==='https:' && spacecloudHost(url.hostname);}catch{return false;}})};}
async function saveStoredState(env,id,state,{guard=()=>{}}={}){guard();const cipher=await encryptState(onlySpacecloudState(state),env.SESSION_ENCRYPTION_KEY);guard();await env.STATE_DB.prepare(`INSERT INTO cloud_session(id,cipher,updated_at) VALUES(?1,?2,?3) ON CONFLICT(id) DO UPDATE SET cipher=excluded.cipher,updated_at=MAX(excluded.updated_at,cloud_session.updated_at+1)`).bind(id,cipher,Date.now()).run();}
export const saveState=(env,state,options)=>saveStoredState(env,'spacecloud',state,options);
export const savePublicState=(env,state,options)=>saveStoredState(env,'spacecloud_public',state,options);
const candidateId='spacecloud_public_candidate';
export async function savePublicCandidate(env,state,{now=Date.now(),guard=()=>{}}={}){
  guard();
  const version=crypto.randomUUID(),expires_at=now+30*60000;
  const cipher=await encryptState({version,state:onlySpacecloudState(state)},env.SESSION_ENCRYPTION_KEY);
  guard();
  await env.STATE_DB.prepare(`INSERT INTO cloud_auth_candidates(id,version,cipher,created_at,expires_at) VALUES(?1,?2,?3,?4,?5)
    ON CONFLICT(id) DO UPDATE SET version=excluded.version,cipher=excluded.cipher,created_at=excluded.created_at,expires_at=excluded.expires_at`)
    .bind(candidateId,version,cipher,now,expires_at).run();
  return {version,state:onlySpacecloudState(state),created_at:now,expires_at};
}
export async function publicCandidateStatus(env,{now=Date.now()}={}){
  const row=await env.STATE_DB.prepare('SELECT created_at,expires_at FROM cloud_auth_candidates WHERE id=?1 AND expires_at>?2').bind(candidateId,now).first();
  return {public_candidate_saved:!!row,public_candidate_updated_at:row?.created_at || null,public_candidate_expires_at:row?.expires_at || null};
}
export async function loadPublicCandidate(env,{now=Date.now()}={}){
  const row=await env.STATE_DB.prepare('SELECT version,cipher,created_at,expires_at FROM cloud_auth_candidates WHERE id=?1 AND expires_at>?2').bind(candidateId,now).first();
  if(!row)return null;
  const value=await decryptState(row.cipher,env.SESSION_ENCRYPTION_KEY);
  if(value.version!==row.version || !value.state || !Array.isArray(value.state.cookies) || !Array.isArray(value.state.origins))throw problem('guest-candidate-unverified','저장된 고객 로그인 후보를 확인해야 합니다. 운영용 로그인은 변경하지 않았습니다.',409);
  return {version:row.version,state:value.state,created_at:row.created_at,expires_at:row.expires_at};
}
export async function promotePublicCandidate(env,candidate,state,{now=Date.now(),guard=()=>{}}={}){
  guard();
  const cipher=await encryptState(onlySpacecloudState(state),env.SESSION_ENCRYPTION_KEY);
  guard();
  const result=await env.STATE_DB.batch([
    env.STATE_DB.prepare(`INSERT INTO cloud_session(id,cipher,updated_at)
      SELECT 'spacecloud_public',?1,?2 WHERE EXISTS(SELECT 1 FROM cloud_auth_candidates WHERE id=?3 AND version=?4 AND expires_at>?2)
      ON CONFLICT(id) DO UPDATE SET cipher=excluded.cipher,updated_at=excluded.updated_at`).bind(cipher,now,candidateId,candidate.version),
    env.STATE_DB.prepare('DELETE FROM cloud_auth_candidates WHERE id=?1 AND version=?2 AND expires_at>?3').bind(candidateId,candidate.version,now)
  ]);
  if(!Number(result[0]?.meta?.changes))throw problem('guest-candidate-unverified','로그인 후보가 만료되었거나 변경되었습니다. 운영용 로그인은 변경하지 않았습니다.',409);
}
export const paidIncluded=env=>env.CLOUD_PLAN_MODE==='paid-included' && env.INCLUDED_BUDGET_CONFIRMED==='true';
const configuredNumber=(value,fallback)=>value!==undefined && value!=='' && Number.isFinite(Number(value))?Number(value):fallback;
export const dailyLimit=env=>isMeteredPlan(env)?null:Math.max(0,Math.min(paidIncluded(env)?5400000:540000,configuredNumber(env.DAILY_BROWSER_BUDGET_MS,paidIncluded(env)?5400000:540000)));
export const monthlyLimit=env=>isMeteredPlan(env)?null:Math.max(0,Math.min(browserTotalCeiling(env),configuredNumber(env.MONTHLY_BROWSER_BUDGET_MS,7200000)));
export const rollingLimit=env=>isMeteredPlan(env)?null:Math.max(0,Math.min(browserTotalCeiling(env),configuredNumber(env.ROLLING_32D_BROWSER_BUDGET_MS,7200000)));
export async function lockRunner(env,{duration=120000,now=Date.now()}={}){
  const token=crypto.randomUUID();
  const result=await env.STATE_DB.prepare(`UPDATE cloud_runner_lock SET token=?1,expires_at=?2 WHERE id=1 AND review=0 AND token IS NULL`).bind(token,now+duration).run();
  return Number(result.meta?.changes)?token:null;
}
export async function lockSourceRunner(env,{duration=120000,now=Date.now()}={}) {
 const token=crypto.randomUUID();
 const results=await env.STATE_DB.batch([
  env.STATE_DB.prepare('UPDATE cloud_runner_lock SET token=?1,expires_at=?2 WHERE id=1 AND review=0 AND token IS NULL').bind(token,now+duration),
  env.STATE_DB.prepare('INSERT INTO cloud_source_runs(lock_token,expires_at) SELECT token,expires_at FROM cloud_runner_lock WHERE id=1 AND token=?1').bind(token)
 ]);
 return results[0].meta?.changes?token:null;
}
export async function assertLock(env,token,now=Date.now()){const row=await env.STATE_DB.prepare('SELECT token,expires_at,review FROM cloud_runner_lock WHERE id=1').first();if(!row || row.token!==token || row.review || row.expires_at<=now)throw problem('runner-lock','클라우드 작업 잠금이 만료되었습니다. 추가 변경을 중단합니다.');}
export async function unlockRunner(env,token,{review=false}={}){await env.STATE_DB.prepare(`UPDATE cloud_runner_lock SET token=NULL,expires_at=0,review=?2 WHERE id=1 AND token=?1`).bind(token,review?1:0).run();}
export async function reserveBudget(env,milliseconds,{now=Date.now()}={}){
  const amount=Math.ceil(milliseconds),day=new Date(now).toISOString().slice(0,10),month=day.slice(0,7),id=crypto.randomUUID(),metered=isMeteredPlan(env);
  // Continuous paid operation has no cumulative cutoff, but every acquisition
  // still has a deadline (at most five-minute login plus one-minute cleanup).
  if(metered && (!Number.isSafeInteger(amount) || amount<1 || amount>360000))throw problem('browser-duration','브라우저 한 작업의 실행 제한 시간을 확인해 주세요.',429);
  if(!metered && (!Number.isSafeInteger(amount) || amount<1 || amount>dailyLimit(env)))throw problem('daily-budget','오늘의 무료 브라우저 사용 예산이 부족합니다.',429);
  if(!metered && new Date(now+amount+5000).toISOString().slice(0,10)!==day)throw problem('budget-window','사용량 집계 날짜가 바뀌는 시간입니다. 잠시 후 다시 진행해 주세요.',429);
  const update=metered
    ?env.STATE_DB.prepare(`UPDATE cloud_budget SET day=?1,month=?2,
      day_ms=CASE WHEN day=?1 THEN day_ms ELSE 0 END+?3,
      month_ms=CASE WHEN month=?2 THEN month_ms ELSE 0 END+?3,last_id=?4 WHERE id=1`).bind(day,month,amount,id)
    :env.STATE_DB.prepare(`UPDATE cloud_budget SET day=?1,month=?2,
      day_ms=CASE WHEN day=?1 THEN day_ms ELSE 0 END+?3,
      month_ms=CASE WHEN month=?2 THEN month_ms ELSE 0 END+?3,last_id=?4
      WHERE id=1 AND (CASE WHEN day=?1 THEN day_ms ELSE 0 END)+?3<=?5
        AND (CASE WHEN month=?2 THEN month_ms ELSE 0 END)+?3<=?6
        AND (SELECT COALESCE(SUM(COALESCE(charged_ms,reserved_ms)),0) FROM cloud_budget_reservations WHERE started_at>=?7)+?3<=?8`)
      .bind(day,month,amount,id,dailyLimit(env),monthlyLimit(env),now-32*86400000,rollingLimit(env));
  const result=await env.STATE_DB.batch([
    update,
    env.STATE_DB.prepare(`INSERT INTO cloud_budget_reservations(id,day,month,reserved_ms,started_at)
      SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM cloud_budget WHERE id=1 AND last_id=?1)`).bind(id,day,month,amount,now)
  ]);
  if(!Number(result[1]?.meta?.changes))throw problem('daily-budget','오늘의 무료 브라우저 사용 예산을 모두 사용했습니다. 새 결제를 열지 않습니다.',429);
  return {id,day,month,reserved_ms:amount,started_at:now};
}
// Only an explicit remote-closed acknowledgement permits unused budget to be credited.
export async function settleBudget(env,reservation,{closed=true,notStarted=false,now=Date.now()}={}){
  const charged=notStarted?0:closed?Math.min(reservation.reserved_ms,Math.max(0,now-reservation.started_at)+5000):reservation.reserved_ms;
  const refund=reservation.reserved_ms-charged;
  await env.STATE_DB.batch([
    env.STATE_DB.prepare(`UPDATE cloud_budget SET day_ms=MAX(0,day_ms-CASE WHEN day=?2 THEN ?4 ELSE 0 END),
      month_ms=MAX(0,month_ms-CASE WHEN month=?3 THEN ?4 ELSE 0 END)
      WHERE id=1 AND EXISTS(SELECT 1 FROM cloud_budget_reservations WHERE id=?1 AND state='reserved')`).bind(reservation.id,reservation.day,reservation.month,refund),
    env.STATE_DB.prepare(`UPDATE cloud_budget_reservations SET state=?2,charged_ms=?3,closed_at=?4 WHERE id=?1 AND state='reserved'`).bind(reservation.id,closed?'closed':'review',charged,closed?now:null)
  ]);
}
export async function budgetStatus(env,{now=Date.now()}={}){const day=new Date(now).toISOString().slice(0,10),month=day.slice(0,7),row=await env.STATE_DB.prepare('SELECT * FROM cloud_budget WHERE id=1').first(),rolling=await env.STATE_DB.prepare('SELECT COALESCE(SUM(COALESCE(charged_ms,reserved_ms)),0) used_ms FROM cloud_budget_reservations WHERE started_at>=?1').bind(now-32*86400000).first();return {mode:isMeteredPlan(env)?'metered':'capped',utc_day:day,utc_month:month,daily_limit_ms:dailyLimit(env),monthly_limit_ms:monthlyLimit(env),rolling_32d_limit_ms:rollingLimit(env),rolling_32d_reserved_ms:Number(rolling?.used_ms || 0),daily_reserved_ms:row?.day===day?Number(row.day_ms):0,monthly_reserved_ms:row?.month===month?Number(row.month_ms):0};}
