import {processBookingFeedback} from '../../_lib/booking-feedback.js';

const reply=(text,status=200)=>new Response(text,{status,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
export async function onRequestPost({request,env,waitUntil}) {
  if(Number(request.headers.get('content-length') || 0)>65536) return reply('INVALID',413);
  try {
    const body=await request.text();
    if(body.length>65536) return reply('INVALID',413);
    const params=new URLSearchParams(body);
    for(const key of params.keys())if(params.getAll(key).length!==1)return reply('INVALID',400);
    const result=await processBookingFeedback(env,Object.fromEntries(params),{waitUntil});
    return result.ok ? reply('SUCCESS') : reply('RETRY',result.status || 503);
  } catch(error) {
    console.error('payapp-feedback',error.code || 'processing-error');
    return reply('RETRY',error.status || 503);
  }
}
