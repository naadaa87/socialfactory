import { reservationBoardName, spacecloudAdminName, validBoardName } from '../../functions/_lib/reservation-board-name.js';
import { ROOMS } from '../../integrations/spacecloud-worker/spacecloud-ui.mjs';
import { hostAPIHeaders } from './host-auth.mjs';
import { DETAILS_TABLE,matchingReservationDetail,reservationDetails } from './reservation-details.mjs';
const API='https://api.spacecloud.kr',HOST='https://partner.spacecloud.kr';
const TABLE=`CREATE TABLE IF NOT EXISTS cloud_board_names (reservation_id TEXT PRIMARY KEY, board_name TEXT, checked_at INTEGER NOT NULL, retry_at INTEGER NOT NULL)`;
const diagnostic=(code,detail={})=>console.info('spacecloud-board-names',code,detail);
const DAY=86400000,TTL=10000,FUTURE_TTL=300000,ARCHIVE_TTL=3600000,FAILURE_TTL=60000,LIMIT=6;

export async function enrichBoardNames(env,snapshots,state,{fetcher=fetch,now=Date.now(),live=()=>{},contactIds=[],contacts=[]}={}) {
  // contacts receives only the numbers the site asked for, only for completed
  // payments. They stay in memory for this run and are never cached or logged.
  const wanted=new Set(contactIds),confirmed=new Set(snapshots.flatMap(scope=>scope.confirmed_ids||[]));
  // The shared snapshots/cache remain masked. Return verified full names
  // separately for the signed ingestion endpoint and authenticated admin UI.
  const privateNames=[];
  try {
    const entry=state?.origins?.find(x=>x.origin===HOST)?.localStorage?.find(x=>x.name==='spacecloud__userInfo');
    const user=JSON.parse(entry?.value||'null');
    if(!user?.accessToken){diagnostic('host-auth-unavailable');return privateNames;}
    const today=new Date(now+9*3600000).toISOString().slice(0,10);
    const yesterday=new Date(now+9*3600000-DAY).toISOString().slice(0,10);
    const until=new Date(now+9*3600000+7*DAY).toISOString().slice(0,10);
    const onBoard=event=>event.date===today || event.date===yesterday && event.end_min>1440;
    const nearby=event=>onBoard(event) || (event.date>=today && event.date<=until);
    const ttl=event=>onBoard(event)?TTL:nearby(event)?FUTURE_TTL:ARCHIVE_TTL;
    const candidates=new Map(),ambiguous=new Set();
    for(const scope of snapshots)for(const event of scope.events||[]) {
      if(event.kind!=='reservation' || !/^[0-9]{1,20}$/.test(event.id) || !ROOMS[scope.space] || ambiguous.has(event.id))continue;
      const product_id=String(ROOMS[scope.space].product);
      if(scope.product_id!==undefined && scope.product_id!==product_id)continue;
      if(candidates.has(event.id) && candidates.get(event.id).space!==scope.space){candidates.delete(event.id);ambiguous.add(event.id);continue;}
      candidates.set(event.id,{...event,space:scope.space,product_id});
    }
    if(!candidates.size)return privateNames;
    await env.STATE_DB.prepare(TABLE).run();
    await env.STATE_DB.prepare(DETAILS_TABLE).run();
    const cached=new Map(),details=new Map();
    const ids=[...candidates.keys()];
    for(let offset=0;offset<ids.length;offset+=90) {
      const chunk=ids.slice(offset,offset+90);
      const rows=await env.STATE_DB.prepare(`SELECT reservation_id,board_name,checked_at,retry_at FROM cloud_board_names WHERE reservation_id IN (${chunk.map(()=>'?').join(',')})`).bind(...chunk).all();
      for(const row of rows.results||[])cached.set(row.reservation_id,row);
      const metadata=await env.STATE_DB.prepare(`SELECT * FROM cloud_reservation_details WHERE reservation_id IN (${chunk.map(()=>'?').join(',')})`).bind(...chunk).all();
      for(const row of metadata.results||[]) {
        const event=candidates.get(row.reservation_id);
        if(event?.space===row.space && event.product_id===row.product_id)details.set(row.reservation_id,row);
      }
    }
    await env.STATE_DB.prepare('CREATE TABLE IF NOT EXISTS cloud_board_name_backoff (id INTEGER PRIMARY KEY CHECK(id=1), retry_at INTEGER NOT NULL)').run();
    const backoff=await env.STATE_DB.prepare('SELECT retry_at FROM cloud_board_name_backoff WHERE id=1').first();
    const deadline=Date.now()+20000;
    const refreshAt=id=>{
      const row=cached.get(id);if(!row)return 0;
      const interval=row.retry_at-row.checked_at;
      // Expire legacy 24-hour successes immediately under the new policy, and
      // shorten an upcoming booking's cache when its day begins. Failed lookups
      // retain their independent retry deadline, even when an old name survives.
      return [DAY,FUTURE_TTL,ARCHIVE_TTL].includes(interval)
        ? Math.min(row.retry_at,row.checked_at+ttl(candidates.get(id))) : row.retry_at;
    };
    const metadataTTL=event=>nearby(event)?FUTURE_TTL:event.date>=today?3600000:DAY;
    const allowed=backoff?.retry_at>now?[]:ids;
    const currentPriority=(a,b)=>Number(onBoard(candidates.get(b)))-Number(onBoard(candidates.get(a)))
      || Number(nearby(candidates.get(b)))-Number(nearby(candidates.get(a)))
      || (cached.get(a)?.checked_at||0)-(cached.get(b)?.checked_at||0) || a.localeCompare(b);
    const namesDue=allowed.filter(id=>refreshAt(id)<=now).sort((a,b)=>Number(wanted.has(b))-Number(wanted.has(a)) || currentPriority(a,b));
    const metadataDue=allowed.filter(id=>(details.get(id)?.retry_at||0)<=now)
      .sort((a,b)=>(details.get(a)?.attempted_at||0)-(details.get(b)?.attempted_at||0) || currentPriority(a,b));
    // Four slots keep board names responsive. Two independently scheduled slots
    // always advance the oldest due metadata across the entire calendar plan.
    const pending=namesDue.slice(0,LIMIT-2);
    for(const id of [...metadataDue,...namesDue]) {
      if(pending.length===LIMIT)break;
      if(!pending.includes(id))pending.push(id);
    }
    let cursor=0,stopped=false;
    await Promise.all(Array.from({length:Math.min(2,pending.length)},async()=>{
      while(cursor<pending.length && !stopped && Date.now()<deadline) {
        const id=pending[cursor++],event=candidates.get(id);let name=null,fullName=null,metadata=null,retryAt=now+FAILURE_TTL;
        try {
          live();
          const response=await fetcher(API+'/partner/reservations/'+id,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(5000),headers:hostAPIHeaders(state,'/partner/reservations/'+id,user.accessToken)});
          if(response.status===429||response.status===401){
            diagnostic('lookup-paused',{status:response.status});
            stopped=true;
            const raw=response.headers.get('retry-after'),seconds=Number(raw);
            const delay=response.status===429 && raw?(Number.isFinite(seconds)?seconds*1000:Date.parse(raw)-now):FAILURE_TTL;
            const retryAt=now+Math.max(FAILURE_TTL,Number.isFinite(delay)?delay:FAILURE_TTL);
            await env.STATE_DB.prepare('INSERT INTO cloud_board_name_backoff(id,retry_at) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET retry_at=MAX(retry_at,excluded.retry_at)').bind(retryAt).run();
            continue;
          }
          if(response.status===200) {
            const detail=matchingReservationDetail(await response.json(),event,env.SPACECLOUD_ACCOUNT_LABEL||'소셜팩토리 건대 (초특가)');live();
            if(detail) {
              name=reservationBoardName(detail.user_info?.name);
              fullName=spacecloudAdminName(detail.user_info?.name);
              if(fullName)privateNames.push({space:event.space,reservation_id:id,name:fullName});
              metadata=reservationDetails(detail);
              const phone=String(detail.user_info?.phone||'').replace(/[\s-]/g,'');
              if(wanted.has(id) && confirmed.has(id) && /^01[016789]\d{7,8}$/.test(phone))contacts.push({space:event.space,reservation_id:id,phone});
            }
            if(name || fullName)retryAt=now+ttl(event);
            else diagnostic('detail-name-unavailable',{identity_matches:!!detail});
          }
          else diagnostic('detail-http',{status:response.status});
        } catch(error) { diagnostic('detail-unavailable',{type:error?.name==='TimeoutError'?'timeout':'lookup'}); }
        const previous=cached.get(id)?.board_name;
        const boardName=name || (validBoardName(previous)?previous:null);
        await env.STATE_DB.prepare(`INSERT INTO cloud_board_names(reservation_id,board_name,checked_at,retry_at) VALUES(?1,?2,?3,?4)
          ON CONFLICT(reservation_id) DO UPDATE SET board_name=excluded.board_name,checked_at=excluded.checked_at,retry_at=excluded.retry_at`).bind(id,boardName,now,retryAt).run();
        cached.set(id,{board_name:boardName,checked_at:now,retry_at:retryAt});
        const old=details.get(id),saved=metadata?JSON.stringify(metadata):old?.payload||null;
        const successAt=metadata?now:old?.success_at??null,metadataRetry=now+(metadata?metadataTTL(event):FAILURE_TTL);
        await env.STATE_DB.prepare(`INSERT INTO cloud_reservation_details(reservation_id,space,product_id,payload,success_at,attempted_at,retry_at)
          VALUES(?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(reservation_id,space,product_id) DO UPDATE SET
          payload=excluded.payload,success_at=excluded.success_at,attempted_at=excluded.attempted_at,retry_at=excluded.retry_at`)
          .bind(id,event.space,event.product_id,saved,successAt,now,metadataRetry).run();
        details.set(id,{space:event.space,product_id:event.product_id,payload:saved,success_at:successAt,attempted_at:now,retry_at:metadataRetry});
      }
    }));
    for(const scope of snapshots)for(const event of scope.events||[]) {
      const name=cached.get(event.id)?.board_name;
      const candidate=candidates.get(event.id);
      if(event.kind!=='reservation' || candidate?.space!==scope.space)continue;
      if(validBoardName(name))event.board_name=name;
      const row=details.get(event.id);
      if(row?.payload && Number.isFinite(row.success_at)) {
        let saved;try{saved=JSON.parse(row.payload);}catch{continue;}
        const metadata=reservationDetails({options:saved.selected_options?.map(option=>({name:option.label,count:option.quantity})),note:saved.requests});
        if(metadata)Object.assign(event,metadata,{details_checked_at:row.success_at,
          details_state:stopped || backoff?.retry_at>now || row.attempted_at>row.success_at || now-row.success_at>=metadataTTL(candidate)?'stale':'ready'});
      }
    }
    if(pending.length)diagnostic('lookup-complete',{requested:pending.length,available:[...cached.values()].filter(x=>validBoardName(x.board_name)).length});
    await env.STATE_DB.prepare('DELETE FROM cloud_board_names WHERE checked_at<?1').bind(now-32*DAY).run();
    await env.STATE_DB.prepare('DELETE FROM cloud_reservation_details WHERE attempted_at<?1').bind(now-90*DAY).run();
  } catch { diagnostic('cache-unavailable'); }
  return privateNames;
}
