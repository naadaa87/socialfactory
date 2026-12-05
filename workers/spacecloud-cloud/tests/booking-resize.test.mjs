import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {executeBookingResizeJob} from '../booking-resize.mjs';
import {createRunner} from '../runner.mjs';
import {ensureStore,saveState} from '../store.mjs';
import {memoFor,overlaps} from '../../../integrations/spacecloud-worker/safety.mjs';

const day='2026-12-05',code='B261205-TEST123456',marker=`SFWEB:${code}`,room='r4';
const authState={cookies:[],origins:[{origin:'https://partner.spacecloud.kr',localStorage:[{
  name:'spacecloud__userInfo',value:JSON.stringify({accessToken:'worker-test'})
}]}]};
const range=(date,start_min,end_min)=>({date,start_min,end_min,marker});
const jobFor=(before=range(day,720,840),target=range(day,780,840))=>({kind:'booking-resize',id:'booking-resize-job',
  lease_token:'lease-booking-resize',phase:'planned',code,before:{room,...before},target:{room,...target}});
const owned=(id,segment)=>({id,...segment,title:marker,tel:'01012345678',memo:memoFor(segment)});
const timeFor=(date)=>Date.parse(date+'T00:00:00Z');
const dateFor=time=>new Date(time).toISOString().slice(0,10);
const dayMs=86400000;
const compact=date=>date.replaceAll('-','');

function fakeProvider(initial) {
  const records=structuredClone(initial),writes=[],checkpoints=[],paid=[];
  let loseResponse=false,staleHost=false,stalePublic=false,canWrite=false;
  function hostCalendar(month) {
    const first=timeFor(month+'-01'),last=new Date(first);
    last.setUTCMonth(last.getUTCMonth()+1);
    last.setUTCDate(0);
    const start=first-new Date(first).getUTCDay()*dayMs;
    const days=Math.ceil((last.getTime()-start+dayMs)/(7*dayMs))*7;
    return Array.from({length:days},(_,index)=>{
      const date=dateFor(start+index*dayMs);
      const hours=row=>({id:row.id,symd:compact(row.date),shour:row.start_min/60,ehour:row.end_min/60-1});
      return {reservations:paid.filter(row=>row.date===date).map(row=>({...hours(row),rsv_stat_cd:'RSCFM',user_info:{name:row.title}})),
        external_schedules:records.filter(row=>row.date===date).map(row=>({...hours(row),name:row.title,tel:row.tel,memo:row.memo}))};
    });
  }
  const fetcher=async(input,options)=>{
    const url=new URL(input),headers=new Headers(options.headers);
    assert.equal(url.origin,'https://api.spacecloud.kr');
    if(url.pathname==='/partner/reservations/calendar') {
      assert.equal(headers.get('authorization'),'worker-test');
      assert.equal(options.cache,'no-store');
      assert.equal(url.searchParams.get('product_id'),'140487');
      const month=`${url.searchParams.get('year')}-${url.searchParams.get('month')}`;
      return Response.json(hostCalendar(month),{headers:staleHost?{age:'30'}:{}});
    }
    if(url.pathname==='/products/140487/prices') {
      assert.equal(headers.get('authorization'),null);
      const year=Number(url.searchParams.get('year')),month=Number(url.searchParams.get('month'));
      const monthLast=new Date(Date.UTC(year,month,0)).getUTCDate();
      const events=stalePublic?initial:records;
      return Response.json({year,month,days:Array.from({length:monthLast},(_,index)=>{
        const date=[year,String(month).padStart(2,'0'),String(index+1).padStart(2,'0')].join('-');
        return {year,month,day:index+1,available:true,times:Array.from({length:24},(_,hour)=>({hour,available:
          ![...events,...paid].some(row=>overlaps(row,{date,start_min:hour*60,end_min:(hour+1)*60}))}))};
      })});
    }
    const id=/^\/partner\/products\/140487\/external_schedules\/(\d+)$/.exec(url.pathname)?.[1];
    assert(id);
    assert.equal(headers.get('authorization'),'worker-test');
    assert(canWrite,'must checkpoint and verify the source lease before writing');
    canWrite=false;
    const index=records.findIndex(record=>record.id===id),method=options.method;
    assert(index>=0);
    const body=options.body?JSON.parse(options.body):undefined;
    writes.push({id,method,body});
    if(method==='DELETE')records.splice(index,1);
    else {
      assert.equal(method,'PUT');
      assert.equal(body.SDATE,compact(records[index].date));
      assert.equal(body.EDATE,body.SDATE);
      assert.equal(body.REPEAT_TYPE,'-1');
      records[index]={...records[index],title:body.NAME,tel:body.TEL,memo:body.MEMO,start_min:Number(body.SHOUR)*60,end_min:(Number(body.EHOUR)+1)*60};
    }
    if(loseResponse){loseResponse=false;throw Error('response lost');}
    return Response.json({success:true});
  };
  return {records,writes,checkpoints,paid,fetcher,staleHost(){staleHost=true;},stalePublic(value){stalePublic=value;},loseResponse(){loseResponse=true;},armWrite(){canWrite=true;},
    async run(job,{checkpointError,errorAfter=0,now=()=>123}={}) {
      let journaled=job.phase==='writing';
      return executeBookingResizeJob(job,authState,{fetcher,now,beforeWrite:async()=>{
        assert(journaled);canWrite=true;
      },checkpoint:async body=>{checkpoints.push(body);if(checkpointError&&checkpoints.length>errorAfter)throw checkpointError;journaled=true;}});
    }};
}

test('a homepage hold is shortened in place with the exact native ID, without deleting kept time',async()=>{
  const job=jobFor(),provider=fakeProvider([owned('77',job.before)]);
  // Provider committed the write, although the worker never received the response.
  provider.loseResponse();
  const result=await provider.run(job);
  assert.deepEqual(provider.checkpoints,Array(2).fill({action:'checkpoint',phase:'writing'}));
  assert.deepEqual(provider.writes.map(write=>[write.method,write.id]),[['PUT','77']]);
  assert.equal(provider.writes[0].body.TEL,'01012345678');
  assert.equal(provider.writes[0].body.MEMO,memoFor(job.before));
  assert.deepEqual(result,{state:'succeeded',receipt:{...job.target,segments:[range(day,780,840)],observed_at:123,
    verified_blocked:true,no_conflicts:true,shortened:true,released_segments:[range(day,720,780)]}});
  assert.deepEqual(await provider.run({...job,phase:'writing'}),result);
  assert.equal(provider.writes.length,1);
});

test('when the hourly envelope is unchanged, only availability and ownership are verified',async()=>{
  const job=jobFor(range(day,720,840),range(day,720,840)),provider=fakeProvider([owned('77',job.before)]);
  const result=await provider.run(job);
  assert.deepEqual(result.receipt.released_segments,[]);
  assert.deepEqual(provider.writes,[]);
});

test('a midnight shrink can remove an entire day after shortening the retained day',async()=>{
  const prior='2026-12-31',next='2027-01-01';
  const job=jobFor(range(prior,1320,1560),range(next,0,60));
  const provider=fakeProvider([owned('77',range(prior,1320,1440)),owned('78',range(next,0,120))]);
  const result=await provider.run(job);
  assert.deepEqual(provider.writes.map(write=>[write.method,write.id]),[['PUT','78'],['DELETE','77']]);
  assert.deepEqual(result.receipt.released_segments,[range(prior,1320,1440),range(next,60,120)]);
  assert.deepEqual(await provider.run({...job,phase:'writing'}),result);
  assert.equal(provider.writes.length,2);
  await assert.rejects(provider.run(job),{code:'source-resize-ownership'});
});

test('foreign occupancy in released hours is preserved and may still block the public calendar',async()=>{
  const job=jobFor(),other=owned('99',range(day,720,780));
  const provider=fakeProvider([owned('77',job.before),{...other,title:'운영자 일정',memo:'별도 일정'}]);
  const result=await provider.run(job);
  assert.deepEqual(result.receipt.released_segments,[range(day,720,780)]);
  assert.deepEqual(provider.records.map(row=>row.id),['77','99']);
  assert.equal(provider.writes.length,1);
});

test('bad ownership, foreign overlap with kept hours, stale data or an unconfirmed checkpoint cannot write',async()=>{
  const job=jobFor(),original=owned('77',job.before);
  const cases=[
    {provider:fakeProvider([]),code:'source-resize-ownership'},
    {provider:fakeProvider([{...original,memo:original.memo+' '}]),code:'source-resize-ownership'},
    {provider:fakeProvider([original,{...original,id:'78'}]),code:'source-resize-ownership'},
    {provider:fakeProvider([original,{...owned('78',job.target),title:'별도 운영자 일정',memo:'별도 일정'}]),code:'source-resize-conflict'},
    {provider:fakeProvider([original]),code:'source-resize-host-unverified',setup:provider=>provider.staleHost()},
    {provider:fakeProvider([original]),code:'test-checkpoint',options:{checkpointError:Object.assign(Error('not confirmed'),{code:'test-checkpoint'})}},
    {provider:fakeProvider([original]),code:'test-write-checkpoint',options:{errorAfter:1,checkpointError:Object.assign(Error('changed while writing'),{code:'test-write-checkpoint'})}}
  ];
  for(const entry of cases) {
    entry.setup?.(entry.provider);
    await assert.rejects(entry.provider.run(job,entry.options),{code:entry.code});
    assert.equal(entry.provider.writes.length,0,entry.code);
  }
});

test('a delayed public update triggers a safe retry without applying a second native write',async()=>{
  const job=jobFor(),provider=fakeProvider([owned('77',job.before)]);
  provider.stalePublic(true);
  await assert.rejects(provider.run(job),{code:'source-resize-public-unverified',retry:true});
  provider.stalePublic(false);
  assert.equal((await provider.run({...job,phase:'writing'})).state,'succeeded');
  assert.equal(provider.writes.length,1);
});


test('the public calendar may keep released elapsed hours closed but not a released future hour',async()=>{
  const now=()=>Date.parse(day+'T13:30:00+09:00');
  const job=jobFor(range(day,720,900),range(day,840,900)),provider=fakeProvider([owned('77',job.before)]);
  provider.stalePublic(true);
  const result=await provider.run(job,{now});
  assert.deepEqual(result.receipt.released_segments,[range(day,720,840)]);
  assert.equal(provider.writes.length,1);

  const futureTail=jobFor(range(day,720,960),range(day,840,900));
  const stillClosed=fakeProvider([owned('77',futureTail.before)]);
  stillClosed.stalePublic(true);
  await assert.rejects(stillClosed.run(futureTail,{now}),{code:'source-resize-public-unverified',retry:true});
});


test('the source runner forwards the resize kind and proof under the existing source lease',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  const STATE_DB={prepare(sql){
    let params=[];
    const query={bind(...input){params=input;return query;},async first(){return sqlite.prepare(sql).get(...params)||null;},
      async run(){return {meta:sqlite.prepare(sql).run(...params)};}};
    return query;
  },async batch(statements){
    const results=[];
    for(const query of statements)results.push(await query.run());
    return results;
  }};
  const env={STATE_DB,ALLOW_WRITES:'true',SPACECLOUD_SOURCE_WRITES:'true',API_ORIGIN:'https://example.test',
    SPACECLOUD_WORKER_TOKEN:'source-test-token-32-characters-minimum',SESSION_ENCRYPTION_KEY:'session-test-key-32-characters-minimum'};
  await ensureStore(env);
  await saveState(env,authState);
  const job=jobFor(),provider=fakeProvider([owned('77',job.before)]),calls=[];
  const runner=createRunner({now:()=>123,launch:()=>assert.fail('browser must remain idle'),executeSource:()=>assert.fail('ordinary job path'),
    requestSource:async(config,body)=>{
      calls.push(body);
      return body.action==='claim'?{ok:true,job}:{ok:true};
    },executeResize:async(claim,state,options)=>{
      assert.deepEqual(state,authState);
      return executeBookingResizeJob(claim,state,{...options,fetcher:provider.fetcher,
        beforeWrite:async()=>{await options.beforeWrite();provider.armWrite();}});
    }});
  assert.deepEqual(await runner.runSource(env),{ok:true,completed:true});
  const reference={kind:job.kind,id:job.id,lease_token:job.lease_token};
  assert.deepEqual(calls.slice(0,3),[{action:'claim'},...Array(2).fill({action:'checkpoint',...reference,phase:'writing'})]);
  assert.deepEqual(calls[3],{action:'complete',...reference,state:'succeeded',receipt:{...job.target,segments:[range(day,780,840)],
    observed_at:123,verified_blocked:true,no_conflicts:true,shortened:true,released_segments:[range(day,720,780)]}});
});
