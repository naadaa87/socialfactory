import { collectHostCalendarAPI, hostKeys } from './calendar.mjs';
import { externalScheduleBody, writeExternalSchedule } from './source-sync.mjs';
import { readPublicAvailability } from '../../integrations/spacecloud-worker/public-availability.mjs';
import { memoFor, nextDate, overlaps, samePeriod } from '../../integrations/spacecloud-worker/safety.mjs';
import { ROOMS } from '../../integrations/spacecloud-worker/spacecloud-ui.mjs';

const problem=(code,retry=false)=>Object.assign(new Error(code),{code,retry});
const dayMilliseconds=86400000;
const dateStart=date=>Date.parse(date+'T00:00:00Z');
const validDate=date=>typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)
  &&Number.isFinite(dateStart(date))&&new Date(dateStart(date)).toISOString().slice(0,10)===date;
const absolute=(scope,minute)=>dateStart(scope.date)/60000+minute;
const validIdentifier=id=>typeof id==='string'&&/^\d{1,20}$/.test(id);

function segmentsFor(scope,code) {
  if(!scope||!Object.hasOwn(ROOMS,scope.room)||scope.marker!=='SFWEB:'+code||!validDate(scope.date)
    ||!Number.isInteger(scope.start_min)||!Number.isInteger(scope.end_min)||scope.start_min<0||scope.start_min>=1440
    ||scope.start_min%60||scope.end_min%60||scope.end_min-scope.start_min<60||scope.end_min-scope.start_min>1500)
    throw problem('source-resize-plan');
  const {date,start_min,end_min,marker}=scope;
  const segments=[{date,start_min,end_min:Math.min(1440,end_min),marker}];
  if(end_min>1440)segments.push({date:nextDate(date),start_min:0,end_min:end_min-1440,marker});
  return segments;
}

function planResize(job) {
  if(job?.kind!=='booking-resize'||!/^B[A-Za-z0-9_-]{6,40}$/.test(job.code||'')||/^BADM[a-f0-9]{32}$/.test(job.code)
    ||!/^[A-Za-z0-9_-]{16,64}$/.test(job.id||'')||typeof job.lease_token!=='string'||!job.lease_token
    ||!['planned','writing'].includes(job.phase))throw problem('source-resize-plan');
  const {before,target,code}=job;
  const original=segmentsFor(before,code),retained=segmentsFor(target,code);
  if(target.room!==before.room||absolute(target,target.start_min)<absolute(before,before.start_min)
    ||absolute(target,target.end_min)>absolute(before,before.end_min))throw problem('source-resize-plan');
  const sameDate=new Map(retained.map(segment=>[segment.date,segment]));
  const changes=original.map(segment=>({segment,remaining:sameDate.get(segment.date)}));
  const released=changes.flatMap(({segment,remaining})=>{
    if(!remaining)return [segment];
    const ranges=[];
    if(segment.start_min<remaining.start_min)ranges.push({...segment,end_min:remaining.start_min});
    if(remaining.end_min<segment.end_min)ranges.push({...segment,start_min:remaining.end_min});
    return ranges;
  });
  return {changes,retained,released};
}

function inspect(events,changes,marker,phase) {
  const marked=events.filter(event=>event.title===marker||event.memo?.includes(marker));
  const allowedDates=new Set(changes.map(({segment})=>segment.date));
  if(marked.some(event=>event.kind==='reservation'||!allowedDates.has(event.date)||!validIdentifier(event.id)))throw problem('source-resize-ownership');
  const ownership=new Map();
  for(const {segment,remaining} of changes) {
    const sameDay=marked.filter(event=>event.date===segment.date);
    if(sameDay.length>1)throw problem('source-resize-ownership');
    const [event]=sameDay;
    if(!event) {
      if(phase!=='writing'||remaining)throw problem('source-resize-ownership');
      continue;
    }
    if(event.title!==marker||event.memo!==memoFor(segment)
      ||!(samePeriod(event,segment)||(phase==='writing'&&remaining&&samePeriod(event,remaining))))
      throw problem('source-resize-ownership');
    if(remaining&&events.some(candidate=>candidate!==event&&overlaps(candidate,remaining)))throw problem('source-resize-conflict');
    ownership.set(segment.date,event);
  }
  return ownership;
}

// Mutate only SC external schedules previously put there by this homepage. In
// writing phase an earlier lease can have performed one or all exact mutations.
export async function executeBookingResizeJob(job,savedState,{fetcher=fetch,checkpoint,live=()=>{},beforeWrite=async()=>{},onState=async()=>{},now=Date.now}={}) {
  const {changes,retained,released}=planResize(job);
  if(typeof checkpoint!=='function')throw problem('source-resize-plan');
  const {room,marker}=job.before;
  const months=new Set(changes.flatMap(({segment})=>[segment.date,new Date(dateStart(segment.date)-dayMilliseconds).toISOString().slice(0,10)]).map(date=>date.slice(0,7)));
  const scopes=[...months].map(month=>({space:room,month,product_id:String(ROOMS[room].product)}));
  let state=savedState,phase=job.phase;
  const read=async()=>{
    live();
    const observed_at=Math.floor(now()),details=new Map();
    const timeout=AbortSignal.timeout(10000);
    const host=await collectHostCalendarAPI(state,{scopes},{checkoutMarker:marker,live,fetcher:async(url,options)=>{
      const calendar=new URL(url).pathname==='/partner/reservations/calendar';
      if(calendar) {
        const headers=new Headers(options.headers);
        headers.set('Cache-Control','no-cache, no-store');
        headers.set('Pragma','no-cache');
        options={...options,headers,cache:'no-store'};
      }
      let response;
      try {response=await fetcher(url,{...options,signal:AbortSignal.any([options.signal,timeout])});}
      catch {throw problem('source-network',true);}
      if(response.ok&&calendar) {
        const age=response.headers.get('age'),warning=response.headers.get('warning')||'',cache=response.headers.get('cf-cache-status')||'';
        if(response.redirected||(response.url&&response.url!==url)||(age!==null&&(!/^\d+$/.test(age)||Number(age)>0))
          ||/\b11[01]\b/.test(warning)||/^(STALE|UPDATING)$/i.test(cache))throw problem('source-resize-host-unverified',true);
        for(const cell of hostKeys(await response.clone().json()))for(const row of cell.external_schedules||[]) {
          if(row.name!==marker)continue;
          const key=String(row.id)+'|'+String(row.symd).replaceAll('-','');
          const earlier=details.get(key);
          if(earlier&&(earlier.tel!==row.tel||earlier.memo!==row.memo))throw problem('source-resize-ownership');
          details.set(key,{tel:row.tel,memo:row.memo});
        }
      }
      return response;
    }});
    if(!host)throw problem('source-login',true);
    state=host.state;
    if(host.changed)await onState(state);
    const events=host.snapshots.flatMap(snapshot=>snapshot.events);
    const ownership=inspect(events,changes,marker,phase);
    for(const [date,event] of ownership) {
      const native=details.get(event.id+'|'+date.replaceAll('-',''));
      if(native?.memo!==memoFor({date,marker}))throw problem('source-resize-ownership');
      event.tel=native.tel;
    }
    return {observed_at,events,ownership};
  };

  let snapshot=await read();
  const confirmWriting=()=>checkpoint({action:'checkpoint',phase:'writing'});
  if(phase==='planned') {
    await confirmWriting();
    phase='writing';live();
  }
  // Tighten retained records before deleting a wholly removed day. Never remove
  // the record that covers the retained time, even when a component call fails.
  const ordered=changes.filter(change=>change.remaining).concat(changes.filter(change=>!change.remaining));
  for(const {segment,remaining} of ordered) {
    if(remaining&&samePeriod(segment,remaining))continue;
    snapshot=await read();
    const event=snapshot.ownership.get(segment.date);
    if(!event||(remaining&&samePeriod(event,remaining)))continue;
    const body=remaining?externalScheduleBody({...remaining,title:marker},{tel:event.tel,memo:event.memo}):undefined;
    await writeExternalSchedule(state,{space:room,id:event.id,method:remaining?'PUT':'DELETE',body},{fetcher,live,
      beforeWrite:async()=>{await beforeWrite();await confirmWriting();}});
  }
  snapshot=await read();
  for(const {segment,remaining} of changes) {
    const event=snapshot.ownership.get(segment.date);
    if(remaining?!event||!samePeriod(event,remaining):event)throw problem('source-write-unverified',true);
  }
  const checkedAt=now();
  const publicChecks=changes.flatMap(({segment,remaining})=>{
    const {date}=segment,midnight=Date.parse(date+'T00:00:00+09:00'),slots=[];
    for(let start=segment.start_min;start<segment.end_min;start+=60) {
      const slot={date,start_min:start,end_min:start+60};
      // Elapsed released slots can already be closed to customers. The host
      // proof above still verifies removal, and retained slots are always checked.
      if((remaining&&overlaps(remaining,slot))||midnight+start*60000>checkedAt)slots.push(slot);
    }
    return slots.length?[{date,slots}]:[];
  });
  await Promise.all(publicChecks.map(async({date,slots})=>{
    let day;
    try {day=await readPublicAvailability({room,date},{fetcher,timeoutMs:5500});}
    catch {throw problem('source-resize-public-unverified',true);}
    for(const slot of slots) {
      // A separate provider booking may fill a released hour before verification.
      const expectedClosed=snapshot.events.some(event=>overlaps(event,slot));
      const observedClosed=!(day.day_available&&day.hours[slot.start_min/60]);
      if(observedClosed!==expectedClosed)throw problem('source-resize-public-unverified',true);
    }
  }));
  live();
  if(Math.floor(now())-snapshot.observed_at>=20000)throw problem('source-resize-host-unverified',true);
  return {state:'succeeded',receipt:{...job.target,segments:retained,observed_at:snapshot.observed_at,
    verified_blocked:true,no_conflicts:true,shortened:true,released_segments:released}};
}
