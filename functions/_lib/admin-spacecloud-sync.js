import { ensureSyncSchema, syncEnabled } from './booking-spacecloud-sync.js';

// Immutable versions own separate markers. The saved source survives failed
// HTTP responses, concurrent edits and deletion during an external write.
const direct = a => `${a}.space IN ('r1','r2','r3','r4','r5')
  AND COALESCE(${a}.channel,'')<>'spacecloud' AND ${a}.code NOT LIKE 'SC%'
  AND NOT EXISTS(SELECT 1 FROM booking_requests w WHERE w.code=${a}.code)`;
const current = `EXISTS(SELECT 1 FROM reservations r WHERE r.code=l.reservation_code
  AND r.status='confirmed' AND ${direct('r')}
  AND r.space=l.room AND r.date=l.date AND r.start_min=l.original_start AND r.end_min=l.original_end)`;
// Must match the 'open-room', 'verify-public-available', 'create-unopened' and 'create-owned' stage
// labels in integrations/spacecloud-worker/safety.mjs.
const HOST_OPEN_FAILED='호스트 달력 열기 실패',PUBLIC_CHECK_FAILED='고객용 예약 가능 시간 조회 실패',UNOPENED_FAILED='아직 열리지 않은 날짜의 시간 미리 확보 실패',CREATE_FAILED='외부 시간 확보 요청 실패';
// D1 rejects LIKE patterns over 50 bytes (about 16 Korean letters), and one such error
// rolls back this whole batch and stops the queue. Compare the prefix without LIKE.
const failedWith=text=>`instr(COALESCE(b.error,''),'${text}')=1`;
// SpaceCloud opens dates about 90 days ahead. If the host refuses an earlier hold, try daily until then.
const BOOKING_WINDOW_MS=90*86400000,OPEN_RETRY_MS=30*60000,CLOSED_RETRY_MS=24*3600000;
const opensAt="((CAST(strftime('%s',l.date) AS INTEGER)-32400)*1000-"+BOOKING_WINDOW_MS+')';
// Allow for the date opening some time after midnight and for the first automatic retries.
const OPENING_GRACE_MS=2*3600000;
const kstDate=ms=>new Date(ms+9*3600000).toISOString().slice(0,10);
const koreanDay=date=>`${Number(date.slice(5,7))}월 ${Number(date.slice(8,10))}일`;
const waitingErrors=[PUBLIC_CHECK_FAILED,UNOPENED_FAILED,CREATE_FAILED,'기존 시간 확보 확인 실패'];
// A hold that only waits for SpaceCloud to open the date is not a fault. Conflicts,
// login problems and releases keep their normal warning.
export function unopenedWait({desired,date,state,error},now=Date.now()) {
  if(!desired || ['conflict','blocked','released'].includes(state) || !waitingErrors.some(text=>String(error || '').startsWith(text)))return null;
  const opens=Date.parse(date+'T00:00:00+09:00')-BOOKING_WINDOW_MS;
  if(!Number.isFinite(opens) || now>=opens+OPENING_GRACE_MS)return null;
  const opens_on=kstDate(opens),open_until=kstDate(now+BOOKING_WINDOW_MS);
  return {opens_on,open_until,message:`스페이스클라우드가 아직 예약을 열지 않은 날짜입니다. ${koreanDay(opens_on)}쯤 열리면 자동으로 외부 예약을 등록합니다. 오류가 아닙니다.`};
}
const mayRelease = `NOT EXISTS(SELECT 1 FROM spacecloud_admin_links n JOIN spacecloud_blocks b ON b.code=n.sync_code
  WHERE n.reservation_code=l.reservation_code AND n.desired=1 AND b.state<>'blocked')`;

export async function reconcileAdminReservations(env) {
  if (!syncEnabled(env)) return;
  await ensureSyncSchema(env);
  const now=Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE spacecloud_admin_links AS l SET desired=0 WHERE desired=1 AND NOT (${current})`),
    env.DB.prepare(`INSERT INTO spacecloud_admin_links
      (sync_code,reservation_code,room,date,original_start,original_end,desired,created_at)
      SELECT 'BADM'||lower(hex(randomblob(16))),r.code,r.space,r.date,r.start_min,r.end_min,1,?1
      FROM reservations r WHERE r.status='confirmed' AND ${direct('r')}
      AND (CAST(strftime('%s',r.date) AS INTEGER)-32400+r.end_min*60)*1000>?1
      AND NOT EXISTS(SELECT 1 FROM spacecloud_admin_links l WHERE l.reservation_code=r.code AND l.desired=1)`).bind(now),
    env.DB.prepare(`INSERT INTO spacecloud_blocks
      (code,room,date,start_min,end_min,marker,access_token,created_at,updated_at)
      SELECT l.sync_code,l.room,l.date,(l.original_start/60)*60,((l.original_end+59)/60)*60,
        'SFWEB:'||l.sync_code,lower(hex(randomblob(24))),?1,?1 FROM spacecloud_admin_links l
      WHERE NOT EXISTS(SELECT 1 FROM spacecloud_blocks b WHERE b.code=l.sync_code)`).bind(now),
    // Superseded, never-leased versions have no external side effects.
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?1
      WHERE state='queued' AND action IN ('block','verify') AND booking_code IN
      (SELECT l.sync_code FROM spacecloud_admin_links l WHERE l.desired=0)`).bind(now),
    env.DB.prepare(`UPDATE spacecloud_blocks SET state='released',cancel_requested=1,updated_at=?1
      WHERE state='pending' AND code IN(SELECT sync_code FROM spacecloud_admin_links WHERE desired=0)
      AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=spacecloud_blocks.code AND j.attempts>0)`).bind(now),
    // Verify a possibly accepted write twice. If both checks missed the hold,
    // allow a single reconciliation with the same marker and fresh preflight.
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?1
      WHERE state='review' AND action IN ('block','verify') AND booking_code IN
      (SELECT l.sync_code FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
       WHERE l.desired=1 AND b.state='review'
       AND (CAST(strftime('%s',l.date) AS INTEGER)-32400+l.original_end*60)*1000>?1
       AND ((SELECT COUNT(*) FROM spacecloud_sync_jobs v WHERE v.booking_code=l.sync_code AND v.action='verify')<2
         OR ((SELECT COUNT(*) FROM spacecloud_sync_jobs v WHERE v.booking_code=l.sync_code AND v.action='block')=1
           AND b.error='기존 시간 확보 확인 실패. 최신 일정을 다시 확인해 주세요.'
           AND EXISTS(SELECT 1 FROM spacecloud_sync_jobs v WHERE v.booking_code=l.sync_code AND v.action='verify'
             AND v.state='review'))))`).bind(now),
    // These failures happen before any write, so keep retrying instead of giving up.
    // A lost login or connection must not leave the hold stopped after it recovers.
    // A refused submission stays in review, but gets another try once the date opens:
    // the host calendar is read first, so an accepted hold is never duplicated.
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?1
      WHERE state='review' AND action IN ('block','verify') AND booking_code IN
      (SELECT l.sync_code FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
       WHERE l.desired=1 AND b.state='review' AND (${failedWith(HOST_OPEN_FAILED)} OR ${failedWith(PUBLIC_CHECK_FAILED)} OR ${failedWith(UNOPENED_FAILED)}
         OR (${failedWith(CREATE_FAILED)} AND b.updated_at<${opensAt} AND ${opensAt}<=?1))
       AND (SELECT COUNT(*) FROM spacecloud_sync_jobs v WHERE v.booking_code=l.sync_code AND v.action='verify')>=2
       AND (CAST(strftime('%s',l.date) AS INTEGER)-32400+l.original_end*60)*1000>?1
       AND b.updated_at<=?1-CASE WHEN ${failedWith(PUBLIC_CHECK_FAILED)} OR ${opensAt}<=?1
         THEN ${OPEN_RETRY_MS} ELSE ${CLOSED_RETRY_MS} END)`).bind(now),
    env.DB.prepare(`UPDATE spacecloud_blocks SET state='pending',verified_at=NULL,updated_at=?1
      WHERE state='review' AND code IN(SELECT sync_code FROM spacecloud_admin_links WHERE desired=1)
      AND EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=spacecloud_blocks.code
        AND j.action IN ('block','verify') AND j.state='cancelled' AND j.updated_at=?1)`).bind(now),
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT lower(hex(randomblob(18))),l.sync_code,l.room,'verify',?1,?1
      FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
      WHERE l.desired=1 AND b.state='pending' AND EXISTS
      (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=l.sync_code AND j.action IN ('block','verify')
        AND j.state='cancelled' AND j.updated_at=?1)
      AND (SELECT COUNT(*) FROM spacecloud_sync_jobs v WHERE v.booking_code=l.sync_code AND v.action='verify')<2
      AND NOT EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=l.sync_code AND j.state IN ('queued','leased','review'))`).bind(now),
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT lower(hex(randomblob(18))),l.sync_code,l.room,'block',?1,?1
      FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
      WHERE l.desired=1 AND b.state='pending' AND NOT EXISTS
      (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=l.sync_code AND j.state IN ('queued','leased','review'))`).bind(now),
    // Cancelling after an interrupted write still releases only the exact
    // owned marker. Bound recovery attempts, retaining uncertainty for review.
    env.DB.prepare(`UPDATE spacecloud_sync_jobs SET state='cancelled',updated_at=?1
      WHERE state='review' AND booking_code IN
      (SELECT l.sync_code FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
       WHERE l.desired=0 AND b.state='review' AND ${mayRelease}
       AND (SELECT COUNT(*) FROM spacecloud_sync_jobs j WHERE j.booking_code=l.sync_code AND j.action='release')<2)`).bind(now),
    env.DB.prepare(`UPDATE spacecloud_blocks SET state='releasing',cancel_requested=1,verified_at=NULL,updated_at=?1
      WHERE state='review' AND code IN(SELECT l.sync_code FROM spacecloud_admin_links l WHERE l.desired=0 AND ${mayRelease})
      AND EXISTS(SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=spacecloud_blocks.code
        AND j.state='cancelled' AND j.updated_at=?1)`).bind(now),
    // New coverage must be verified before old coverage can be released.
    env.DB.prepare(`UPDATE spacecloud_blocks SET cancel_requested=1,state='releasing',verified_at=NULL,updated_at=?1
      WHERE state IN ('pending','blocking','blocked') AND code IN
      (SELECT l.sync_code FROM spacecloud_admin_links l WHERE l.desired=0 AND ${mayRelease})`).bind(now),
    env.DB.prepare(`INSERT INTO spacecloud_sync_jobs(id,booking_code,room,action,created_at,updated_at)
      SELECT lower(hex(randomblob(18))),l.sync_code,l.room,'release',?1,?1
      FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
      WHERE l.desired=0 AND b.state='releasing' AND ${mayRelease} AND NOT EXISTS
      (SELECT 1 FROM spacecloud_sync_jobs j WHERE j.booking_code=l.sync_code AND j.action='release' AND j.state IN ('queued','leased','review'))`).bind(now)
  ]);
  const {results}=await env.DB.prepare(`SELECT l.reservation_code AS code,l.room,l.date,
    b.start_min,b.end_min,l.desired,b.state,b.error FROM spacecloud_admin_links l
    JOIN spacecloud_blocks b ON b.code=l.sync_code ORDER BY l.created_at,l.sync_code LIMIT 1000`).all();
  return results || [];
}

export async function adminReservationSyncStatus(env, rows) {
  if (!rows.length || !syncEnabled(env)) return rows;
  await ensureSyncSchema(env);
  const {results}=await env.DB.prepare(`SELECT l.*,b.state,b.error,b.start_min,b.end_min
    FROM spacecloud_admin_links l JOIN spacecloud_blocks b ON b.code=l.sync_code
    WHERE l.reservation_code IN (SELECT value FROM json_each(?1)) ORDER BY l.created_at,l.sync_code`)
    .bind(JSON.stringify(rows.map(row=>row.code))).all();
  const groups=new Map();
  for(const link of results || []) {
    if(!groups.has(link.reservation_code))groups.set(link.reservation_code,[]);
    groups.get(link.reservation_code).push(link);
  }
  return rows.map(row=>{
    const links=groups.get(row.code);
    if(!links)return row;
    const active=links.find(link=>link.desired);
    const unfinished=links.filter(link=>!['released','conflict'].includes(link.state));
    const problem=links.find(link=>link.state==='review' || (link.desired && link.state==='conflict'));
    const pending=unfinished.some(link=>!link.desired || link.state!=='blocked');
    const state=problem?'review':pending?'pending':active?.state==='blocked'?'blocked':'released';
    const rounded=!!active && (active.original_start!==active.start_min || active.original_end!==active.end_min);
    const waiting=problem && links.filter(link=>['review','conflict'].includes(link.state)).length===1
      ? unopenedWait(problem) : null;
    // The state stays 'review' for payment checks; only the operator's wording changes.
    return {...row,spacecloud_sync:{state,rounded,...(waiting?{waiting_open:true}:{}),message:waiting?waiting.message:problem
      ? '스페이스클라우드 일정 확인 필요. '+(problem.error || '다른 예약과 겹치는지 확인해 주세요.')
      :state==='pending'?'스페이스클라우드 시간 변경·차단·해제를 처리 중입니다.'
      :state==='blocked'?'스페이스클라우드 시간 확보 완료'+(rounded?' · 30분 단위 예약은 앞뒤 정시까지 확보합니다.':'')
      :'스페이스클라우드 시간 해제 완료'}};
  });
}
