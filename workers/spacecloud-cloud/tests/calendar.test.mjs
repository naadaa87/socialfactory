import test from 'node:test';
import assert from 'node:assert/strict';
import {parseHostMonth,collectHostCalendar,collectHostCalendarAPI} from '../calendar.mjs';
import {readCheckoutHold} from '../checkout-read.mjs';
const scope={space:'r2',month:'2026-11',product_id:'140235'};
const grid=()=>Array.from({length:35},()=>({reservations:[],external_schedules:[]}));
test('host API inclusive hours match the official calendar and only needed manual data is retained',()=>{
 const raw=grid();raw[12].external_schedules=[{id:55,symd:'20261113',shour:10,ehour:13,name:'고객',phone:'PRIVATE_PHONE',memo:'PRIVATE_MEMO'}];
 assert.deepEqual(parseHostMonth(raw,scope).events,[{id:'55',date:'2026-11-13',start_min:600,end_min:840,title:'고객'}]);
 raw[13].external_schedules=[{id:56,symd:'20261114',shour:23,ehour:0,name:'심야'}];
 assert.equal(parseHostMonth(raw,scope).events[1].end_min,1500);
 assert(!JSON.stringify(parseHostMonth(raw,scope)).includes('PRIVATE'));
});
test('incomplete grids, unexpected dates, invalid hours and non-array responses fail closed',()=>{
 for(const raw of [[],{},grid().slice(1)])assert.throws(()=>parseHostMonth(raw,scope));
 for(const extra of [{symd:'20261112'},{shour:24},{ehour:99},{id:'invalid'}]){
  const raw=grid();raw[12].external_schedules=[{id:55,symd:'20261113',shour:10,ehour:13,name:'고객',...extra}];assert.throws(()=>parseHostMonth(raw,scope));
 }
});
test('collector restores login via the official app and performs only scoped GET requests',async()=>{
 const requests=[],raw=grid();let predicate,closed=false;
 const context={newPage:async()=>({setDefaultTimeout(){},waitForResponse(check){predicate=check;return Promise.resolve({status:()=>200,request:()=>({headers:()=>({authorization:'PRIVATE_AUTH'})})});},async goto(url){assert(url.startsWith('https://partner.spacecloud.kr/reservation-calendar?'));}}),request:{async get(url,options){requests.push({url,options});return {status:()=>200,json:async()=>raw};}}};
 const result=await collectHostCalendar(context,{scopes:[scope]},()=>assert.equal(closed,false));
 assert.equal(result.length,1);assert.equal(requests.length,1);
 const r=requests[0];assert.equal(new URL(r.url).origin,'https://api.spacecloud.kr');assert.equal(new URL(r.url).searchParams.get('product_id'),'140235');assert.equal(r.options.maxRedirects,0);
 assert(predicate({url:()=>r.url,request:()=>({method:()=> 'GET'})}));assert(!predicate({url:()=>r.url.replace('api.spacecloud.kr','evil.test'),request:()=>({method:()=> 'GET'})}));
 assert(!JSON.stringify(result).includes('PRIVATE_AUTH'));
});

test('legacy API uppercase field names are normalized just as in the official host app',()=>{
 const raw=Array.from({length:35},()=>({RESERVATIONS:[],EXTERNAL_SCHEDULES:[]}));
 raw[12].EXTERNAL_SCHEDULES=[{ID:55,SYMD:'20261113',SHOUR:10,EHOUR:13,NAME:'최신 예약'}];
 assert.equal(parseHostMonth(raw,scope).events[0].end_min,840);
});

test('normal calendar reads use the saved server profile directly, refresh expired tokens once, and never send credentials outside the official API',async()=>{
 const saved={cookies:[{name:'host_auth',value:'PRIVATE_COOKIE',domain:'.spacecloud.kr',path:'/',expires:-1}],origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'EXPIRED_PRIVATE',refreshToken:'REFRESH_PRIVATE',name:'PRIVATE_PROFILE'})}]}]};
 const scopes=[scope,{...scope,space:'r1',product_id:'140236'}],calls=[];
 const result=await collectHostCalendarAPI(saved,{scopes},{fetcher:async(url,options)=>{
  const u=new URL(url);assert.equal(u.origin,'https://api.spacecloud.kr');assert.equal(options.method,'GET');assert.equal(options.redirect,'manual');assert.equal(options.headers.Cookie,'host_auth=PRIVATE_COOKIE');calls.push({path:u.pathname,auth:options.headers.Authorization});
  if(u.pathname.endsWith('/get_token')){assert.equal(options.headers.Authorization,'REFRESH_PRIVATE');return new Response(JSON.stringify({token:'ROTATED_PRIVATE'}));}
  return options.headers.Authorization==='EXPIRED_PRIVATE'?new Response('',{status:401}):new Response(JSON.stringify(grid()));
 }});
 assert.equal(result.snapshots.length,2);assert.equal(calls.filter(c=>c.path.endsWith('/get_token')).length,1);
 assert.equal(JSON.parse(result.state.origins[0].localStorage[0].value).accessToken,'ROTATED_PRIVATE');
 assert.equal(JSON.parse(saved.origins[0].localStorage[0].value).accessToken,'EXPIRED_PRIVATE');
 assert(!JSON.stringify(result.snapshots).includes('PRIVATE'));
 assert.equal(await collectHostCalendarAPI({origins:[]},{scopes}),null);
});

test('the browser calendar probe reports an unproved login separately from a session rejection',async t=>{
 for(const [name,status,authorization,code] of [
  ['an initial server error',503,'PRIVATE_AUTH','host-calendar-http'],
  ['an initial authentication response during the app restore',401,'PRIVATE_AUTH','host-calendar-http'],
  ['an unexpected auth header shape',200,undefined,'host-calendar-auth-shape']
 ])await t.test(name,async()=>{
  const context={newPage:async()=>({
   setDefaultTimeout(){},async goto(){},
   async waitForResponse(){return {status:()=>status,request:()=>({headers:()=>({authorization})})};}
  })};
  await assert.rejects(()=>collectHostCalendar(context,{scopes:[scope]}),{code});
 });
});

test('only a confirmed rejection of the official host refresh or refreshed credential is a login failure',async t=>{
 const state={origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'EXPIRED',refreshToken:'REFRESH'})}]}]};
 const status=(code,headers)=>()=>new Response('',{status:code,headers});
 const unauthorized=status(401),forbidden=status(403),edgeChallenge=status(403,{'cf-mitigated':'challenge'});
 const refreshed=()=>Response.json({token:'ROTATED'});
 const cases=[
  ['initial 403', [forbidden], 'host-calendar-http', 0],
  ['initial challenge', [edgeChallenge], 'host-calendar-http', 0],
  ['refresh 401', [unauthorized,unauthorized], 'host-calendar-login', 1],
  ['refresh 403', [unauthorized,forbidden], 'host-calendar-login', 1],
  ['refresh WAF challenge', [unauthorized,edgeChallenge], 'host-calendar-http', 1],
  ['refresh 502', [unauthorized,status(502)], 'host-calendar-http', 1],
  ['refresh redirect', [unauthorized,status(302)], 'host-calendar-http', 1],
  ['refresh rate limit', [unauthorized,status(429,{'Retry-After':'120'})], 'host-calendar-rate-limit', 1],
  ['refresh network failure', [unauthorized,()=>{throw new TypeError('fetch failed');}], 'host-calendar-network', 1],
  ['refresh response is not JSON', [unauthorized,()=>new Response('<html>')], 'host-calendar-auth-shape', 1],
  ['refresh response is JSON null', [unauthorized,()=>Response.json(null)], 'host-calendar-auth-shape', 1],
  ['refresh response lacks a token', [unauthorized,()=>Response.json({})], 'host-calendar-auth-shape', 1],
  ['refresh response has a blank token', [unauthorized,()=>Response.json({token:'  '})], 'host-calendar-auth-shape', 1],
  ['401 after refresh', [unauthorized,refreshed,unauthorized], 'host-calendar-login', 1],
  ['403 after refresh', [unauthorized,refreshed,forbidden], 'host-calendar-login', 1],
  ['403 challenge after refresh', [unauthorized,refreshed,edgeChallenge], 'host-calendar-http', 1],
  ['503 after refresh', [unauthorized,refreshed,status(503)], 'host-calendar-http', 1],
  ['invalid calendar shape after refresh', [unauthorized,refreshed,()=>Response.json({})], 'host-calendar-shape', 1]
 ];
 for(const [name,responses,code,refreshes] of cases)await t.test(name,async()=>{
  const paths=[];
  const fetcher=async url=>{
   const response=responses[paths.length];
   assert(response,'unexpected extra request');
   paths.push(new URL(url).pathname);
   return response();
  };
  await assert.rejects(()=>collectHostCalendarAPI(state,{scopes:[scope]},{fetcher}),err=>err.code===code &&
   (code!=='host-calendar-rate-limit' || err.retry_after_ms===120000));
  assert.equal(paths.length,responses.length);
  assert.equal(paths.filter(path=>path==='/partner/users/get_token').length,refreshes);
 });
});

test('normal paid reservations use host status and ID so cancelled copies cannot survive stale iCal',()=>{
 const raw=grid();raw[12].reservations=[
  {id:123,symd:'20261113',shour:10,ehour:12,rsv_stat_cd:'RSCMP',user_info:{name:'예약자*',phone:'PRIVATE_PHONE'}},
  {id:124,symd:'20261113',shour:14,ehour:15,rsv_stat_cd:'CANCELLED',user_info:{name:'취소'}},
  {id:125,symd:'20261113',eymd:'20261120',shour:9,ehour:17,rsv_stat_cd:'RSCMP',user_info:{name:'여러 날'}}
 ];
 const snapshot=parseHostMonth(raw,scope);
 assert.deepEqual(snapshot.paid_ids,['123','125']);
 assert(snapshot.confirmed_ids.includes('123'));
 assert.deepEqual(snapshot.events,[{id:'123',date:'2026-11-13',start_min:600,end_min:780,title:'예약자*',kind:'reservation'}]);
 assert(!JSON.stringify(snapshot).includes('PRIVATE_PHONE'));
});

test('rate limits retain the provider retry delay instead of initiating browser restoration',async()=>{
 const state={origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'private'})}]}]};
 await assert.rejects(()=>collectHostCalendarAPI(state,{scopes:[scope]},{fetcher:async()=>new Response('',{status:429,headers:{'Retry-After':'120'}})}),e=>e.code==='host-calendar-rate-limit'&&e.retry_after_ms===120000);
});

test('checkout verifies one-hour and longer host holds with public closure and GET-only requests',async t=>{
 for(const endHour of [11,14])await t.test(String(endHour-10)+' hour hold',async()=>{
   const booking={code:'B261113-TESTCHECK',marker:'SFWEB:B261113-TESTCHECK',date:'2026-11-13',room:'r2',start_min:600,end_min:endHour*60};
   const state={origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'PRIVATE'})}]}]};
   const verify=async(mode)=>readCheckoutHold(state,booking,{fetcher:async(url,options)=>{
    assert.equal(options.method,'GET');assert.equal(options.cache,'no-store');
    assert.equal(new URL(url).origin,'https://api.spacecloud.kr');
    if(url.includes('/partner/')){
     assert.equal(options.headers.get('authorization'),'PRIVATE');
     const raw=grid();
     raw[12].external_schedules=[{id:55,symd:'20261113',shour:10,ehour:endHour-1,name:booking.marker,
      memo:mode==='foreign'?'다른 일정':`홈페이지 예약 연동 · ${booking.marker} · ${booking.date}`}];
     if(mode==='overlap')raw[12].reservations=[{id:13,symd:'20261113',shour:10,ehour:10,rsv_stat_cd:'RSCFM'}];
     if(mode==='unknown-hours')raw[12].reservations=[{id:13,symd:'20261113',rsv_stat_cd:'RSCFM'}];
     return Response.json(raw,mode==='stale'?{headers:{Age:'2'}}:{});
    }
    assert.equal(options.headers.get('authorization'),null);
    return Response.json({year:2026,month:11,days:[{year:2026,month:11,day:13,available:true,
     times:Array.from({length:24},(_,hour)=>({hour,available:mode==='open'||hour<10||hour>=endHour}))}]});
   }});
   const proof=await verify('valid');
   assert.equal(proof.verified_blocked,true);
   assert.equal(proof.no_conflicts,true);
   assert.deepEqual(proof.segments,[{date:booking.date,start_min:600,end_min:endHour*60,marker:booking.marker}]);
   assert(!JSON.stringify(proof).includes('PRIVATE'));
   for(const mode of ['overlap','open'])assert.equal(await verify(mode),null);
   for(const mode of ['foreign','unknown-hours','stale'])await assert.rejects(()=>verify(mode));
 });
});

test('twenty-five-hour checkout reads require original booking proof and validate both hourly day segments using GET only',async()=>{
 const booking={code:'B261113-PADDED24H',marker:'SFWEB:B261113-PADDED24H',date:'2026-11-13',room:'r2',start_min:600,end_min:2100};
 const state={origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'PRIVATE'})}]}]};
 let requests=0;
 const fetcher=async(url,options)=>{
  requests++;assert.equal(options.method,'GET');
  if(url.includes('/partner/')) {
   const raw=grid();
   for(const [index,date,shour,ehour] of [[12,'20261113',10,23],[13,'20261114',0,10]])raw[index].external_schedules=[{
    id:index,symd:date,shour,ehour,name:booking.marker,memo:`홈페이지 예약 연동 · ${booking.marker} · ${date.replace(/(\d{4})(\d{2})(\d{2})/,'$1-$2-$3')}`}];
   return Response.json(raw);
  }
  return Response.json({year:2026,month:11,days:[13,14].map(day=>({year:2026,month:11,day,available:true,
   times:Array.from({length:24},(_,hour)=>({hour,available:day===13?hour<10:hour>=11}))}))});
 };
 await assert.rejects(()=>readCheckoutHold(state,booking,{fetcher}));assert.equal(requests,0);
 const proof=await readCheckoutHold(state,{...booking,booking_start_min:630,booking_end_min:2070},{fetcher});
 assert.equal(proof.verified_blocked,true);assert.equal(proof.segments.length,2);
 assert.deepEqual(proof.segments.map(segment=>[segment.date,segment.start_min,segment.end_min]),[['2026-11-13',600,1440],['2026-11-14',0,660]]);
 assert.equal(requests,3);assert(!JSON.stringify(proof).includes('PRIVATE'));
});
