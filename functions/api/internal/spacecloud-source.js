import {json} from '../../_lib/auth.js';
import {workerAuthorized,syncEnabled} from '../../_lib/booking-spacecloud-sync.js';
import {claimSourceSync,checkpointSourceSync} from '../../_lib/spacecloud-source-sync.js';
import {claimPaidBookingShortening,updatePaidBookingShortening} from '../../_lib/booking-paid-resize.js';
import {releaseAfterPayment} from '../../_lib/booking-checkout.js';
import {refreshCalendarDisplay} from '../../_lib/spacecloud-display.js';
import {wakeCloudRunner} from '../../_lib/spacecloud-runner.js';
export async function onRequestPost({request,env,waitUntil}) {
 if(!workerAuthorized(request,env))return json({ok:false,error:'unauthorized'},401);
 if(!syncEnabled(env))return json({ok:false,error:'sync-disabled'},503);
 try {
  const raw=await request.text();if(raw.length>8000)return json({ok:false,error:'too-large'},413);
  const body=JSON.parse(raw);
  if(body.action==='claim')return json({ok:true,job:await claimPaidBookingShortening(env) || await claimSourceSync(env)});
  if(body.kind!=='booking-resize')return json(await checkpointSourceSync(env,body));
  const result=await updatePaidBookingShortening(env,body);
  if(result.state==='succeeded') {
    const refresh=refreshCalendarDisplay(env,{force:true,afterSourceSync:true}).catch(()=>console.error('booking-resize-calendar-refresh','retry-on-maintenance'));
    if(typeof waitUntil==='function')waitUntil(refresh);
    else await refresh;
    try {if(await releaseAfterPayment(env,result.code))await wakeCloudRunner(env,{waitUntil});}
    catch {console.error('booking-resize-refund-release','retry-on-maintenance');}
  }
  return json(result);
 }catch(error){return json({ok:false,error:error.code||'source-error'},error.status||503);}
}
