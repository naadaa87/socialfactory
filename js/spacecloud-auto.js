(function(){
 'use strict';const $=id=>document.getElementById(id);if(!$('sc-cloud-sales-status'))return;
 async function api(action){const r=await fetch('/api/admin/spacecloud-sync',{method:action?'POST':'GET',credentials:'same-origin',headers:action?{'Content-Type':'application/json'}:{},...(action?{body:JSON.stringify({action})}:{})});const j=await r.json();if(!r.ok)throw Error(j.message||'관리자 로그인과 연결 상태를 확인해 주세요.');return j;}
 const time=t=>t?new Date(t).toLocaleString('ko-KR',{timeZone:'Asia/Seoul'}):'아직 없음';
 function renderCloud(cloud,now){
  const status=$('sc-cloud-sales-status'),times=$('sc-cloud-sales-times'),totals=$('sc-cloud-sales-counts');
  if(!cloud){status.textContent='클라우드 결제 수집 첫 실행 대기';times.textContent='';totals.textContent='';return;}
  const stale=cloud.last_success&&now-cloud.last_success>cloud.interval_ms+45*60000;
  status.textContent=(cloud.message||'클라우드 결제 수집 대기')+(stale?' · 마지막 확인이 지연되고 있습니다.':'');
  status.classList.toggle('sc-warning',cloud.status==='error'||!!stale);
  times.textContent='클라우드 마지막 성공: '+time(cloud.last_success)+(cloud.through_date?' · 결제일 '+cloud.through_date+'까지 확인':'');
  let counts;try{counts=JSON.parse(cloud.counts||'null');}catch{}
  totals.textContent=counts?'최근 클라우드 확인 '+(counts.added+counts.refunded+counts.unchanged+counts.review+counts.stale)+'건 · 신규 '+counts.added+'건 · 환불 갱신 '+counts.refunded+'건 · 확인 필요 '+counts.review+'건':'';
 }
 async function refresh(){try{
  const j=await api(),d=j.device;renderCloud(j.cloud,j.now);
  // 크롬 도구는 더 쓰지 않습니다. 예전 연결이 살아 있을 때만 상태와 해제 버튼을 보여 줍니다.
  $('sc-auto-old').hidden=!(d&&d.enabled);
  if(d&&d.enabled){
  const stale=(!d.last_success||j.now-d.last_success>45*60000);
  $('sc-auto-status').textContent=(d.message||d.status||'연결 대기')+(stale?' · 최근 45분 내 성공 기록 없음 — PC·크롬·로그인을 확인해 주세요.':'');
  $('sc-auto-times').textContent='마지막 시도: '+time(d.last_attempt)+' · 마지막 성공: '+time(d.last_success)+' · 연결 만료: '+time(d.token_until);
  let counts;try{counts=JSON.parse(d.counts||'null');}catch{}
  $('sc-auto-counts').textContent=counts?'최근 처리: 신규 '+counts.added+'건 · 환불 갱신 '+counts.refunded+'건 · 중복 '+counts.unchanged+'건 · 확인 필요 '+counts.review+'건':'';}
  const box=$('sc-auto-review');box.replaceChildren();if(j.review.length){const title=document.createElement('strong');title.textContent='확인이 필요한 최근 기록';box.append(title);j.review.forEach(x=>{const p=document.createElement('p');p.textContent='예약 '+x.reservation_id+' · '+x.reason;box.append(p);});}
 }catch(e){$('sc-cloud-sales-status').textContent=e.message;}}
 $('sc-auto-revoke').addEventListener('click',async()=>{try{await api('revoke');await refresh();}catch(e){$('sc-auto-status').textContent=e.message;}});
 refresh();setInterval(()=>{if(!document.hidden)refresh();},60000);
})();
