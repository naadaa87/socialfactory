import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {onRequestGet as status,onRequestPost as change} from '../functions/api/admin/booking-cloud.js';
import {schema,recordHostLoginLoss,hostLoginEvents} from '../workers/spacecloud-cloud/store.mjs';

const origin='https://socialfactory.test',runner='https://spacecloud.socialfactory.workers.dev',secret='test-only-cloud-admin-token-more-than-thirty-two-characters';
const env={ADMIN_KEY:'local-test-admin',SPACECLOUD_RUNNER_URL:runner,CLOUD_ADMIN_TOKEN:secret,SPACECLOUD_SYNC_ENABLED:'false'};
const id='a4a0fd92-0722-49c5-a995-64db762ac3aa';
const request=body=>new Request(origin+'/api/admin/booking-cloud',{method:body===undefined?'GET':'POST',headers:{authorization:'Bearer '+env.ADMIN_KEY,origin,'content-type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});

test('typed login text is forwarded only for a host login and only as text or an allowed key',async t=>{
  const sent=[];
  t.mock.method(globalThis,'fetch',async(url,init)=>{sent.push({url,body:JSON.parse(init.body)});return Response.json({ok:true,typed:true});});
  let r=await change({request:request({action:'type',login_id:id,text:'pa ss워드'}),env});
  assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:true,purpose:'host',typed:true});
  assert.equal(sent[0].url,runner+'/login/type');assert.deepEqual(sent[0].body,{login_id:id,text:'pa ss워드'});
  r=await change({request:request({action:'type',login_id:id,key:'Enter'}),env});assert.equal(r.status,200);
  assert.deepEqual(sent[1].body,{login_id:id,key:'Enter'});
  for(const bad of [{action:'type',login_id:id},{action:'type',login_id:id,text:'a',key:'Tab'},{action:'type',login_id:id,key:'Escape'},
    {action:'type',login_id:id,text:'x'.repeat(201)},{action:'type',login_id:id,text:'a\nb'},{action:'type',login_id:'nope',text:'a'},
    {action:'type',purpose:'guest',login_id:id,text:'a'},{action:'start',purpose:'guest',mobile:true}]){
    const res=await change({request:request(bad),env});assert.equal(res.status,400,JSON.stringify(bad));
  }
  assert.equal(sent.length,2);
});

test('a phone start asks the worker for a phone-sized login page',async t=>{
  let body;
  t.mock.method(globalThis,'fetch',async(url,init)=>{body=JSON.parse(init.body);return Response.json({ok:true,purpose:'host',login_id:id,live_view_url:'https://live.browser.run/ui/view?x=1',expires_at:Date.now()+200000});});
  const r=await change({request:request({action:'start',purpose:'host',mobile:true}),env});
  assert.equal(r.status,200);assert.deepEqual(body,{mobile:true});
});

test('login loss history is kept as fixed reason codes and passed through status',async t=>{
  const db=new DatabaseSync(':memory:');
  const D1={prepare:sql=>{const st={args:[],bind:(...a)=>{st.args=a;return st;},
    run:async()=>db.prepare(sql).run(...st.args),first:async()=>db.prepare(sql).get(...st.args) ?? null,all:async()=>({results:db.prepare(sql).all(...st.args)})};return st;},
    batch:async list=>{for(const st of list)await st.run();}};
  for(const sql of schema)db.exec(sql);
  db.prepare("INSERT INTO cloud_session(id,cipher,updated_at) VALUES('spacecloud','C1',1000)").run();
  const store={STATE_DB:D1};
  await recordHostLoginLoss(store,'api-login-check-failed','C1',{now:3601000});
  await recordHostLoginLoss(store,'made-up-reason','C1',{now:5000});
  for(let i=0;i<25;i++)await recordHostLoginLoss(store,'job-login-required','OTHER',{now:4000000+i});
  const events=await hostLoginEvents(store);
  assert.equal(events.length,10);assert.equal(events[0].at,4000024);assert.equal(events[0].session_updated_at,null);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM cloud_host_login_events').get().n,20);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM cloud_host_login_events WHERE reason='made-up-reason'").get().n,0);

  t.mock.method(globalThis,'fetch',async()=>Response.json({ok:true,enabled:true,allow_writes:true,login_saved:false,session_updated_at:null,runner:{busy:false,review:false},
    budget:{utc_day:'2026-12-16',utc_month:'2026-12',daily_limit_ms:5400000,monthly_limit_ms:7200000,rolling_32d_limit_ms:7200000,daily_reserved_ms:0,monthly_reserved_ms:0,rolling_32d_reserved_ms:0},
    host_login_events:[{at:3601000,reason:'api-login-check-failed',session_updated_at:1000,cookie:'SECRET'},{at:1,reason:'<script>',session_updated_at:null}]}));
  const j=await (await status({request:request(),env})).json();
  assert.deepEqual(j.host_login_events,[{at:3601000,reason:'api-login-check-failed',session_updated_at:1000}]);
});
