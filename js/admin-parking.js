(function(){'use strict';const A=window.SF_ADMIN;if(!A)return;const {$,esc,api,guard}=A,form=$('#pk-admin-settings');let data,editing,loading=false,reloadPending=false,exportReady=false;const ST={pending:'결제 대기',paid:'결제 완료',refunded:'환불 완료',cancelled:'취소',refund_requested:'환불 요청',failed:'실패',used:'이용 완료'},EV={paid:'결제 완료',arrival:'입차 접수',applied:'등록 완료',refund:'취소·환불'},ES={queued:'발송 대기',sending:'전송 중',accepted:'발송 접수',failed:'요청 거절',unknown:'결과 미확인',cancelled:'중지',test:'시험 (실발송 없음)'};
function paymentLabel(p){return ST[p.paymentStatus]||p.paymentStatus;}
function registrationLabel(p){return p.registrationLabel||p.statusLabel;}
function orderRow(p){
 return '<tr><td><b>'+esc(p.plate)+'</b><small>'+esc(p.name)+' · '+esc(p.phone)+'</small></td>'
  +'<td><b>'+esc(p.date)+'</b><small>'+esc(p.ticketLabel)+'</small><small>차량 주문 '+esc(p.oid)+'</small>'
  +(p.paymentOid!==p.oid?'<small>통합 결제 '+esc(p.paymentOid)+'</small>':'')+'</td>'
  +'<td><b>'+esc(paymentLabel(p))+'</b><small>'+esc(p.paidAt||'결제 전')+'</small><small>차량 금액 '+formatMoney(p.amount)+'</small>'
  +(p.paymentOid!==p.oid?'<small>통합 결제 합계 '+formatMoney(p.paymentAmount)+'</small>':'')
  +(p.paymentRefundedAmount?'<small>결제 전체 환불 '+formatMoney(p.paymentRefundedAmount)+'</small>':'')+'</td>'
  +'<td><b>'+esc(registrationLabel(p))+'</b>'+(p.appliedAt?'<small>'+esc(p.appliedAt)+'</small>':'')
  +(p.arrivalAt&&!p.appliedAt?'<small>입차 접수 '+esc(p.arrivalAt)+'</small>':'')
  +(p.lastCorrection?'<small>차량번호 정정 이력 있음</small>':'')+'</td>'
  +'<td><button class="btn btn-light btn-sm" type="button" data-pk-edit="'+esc(p.oid)+'">처리 상세</button></td></tr>';
}
function formatMoney(amount){return Number(amount).toLocaleString('ko-KR')+'원';}
function markError(bad){for(const id of ['#pk-admin-status','#pk-admin-summary'])$(id).classList?.toggle('bad',bad);}
async function load(){if(loading){reloadPending=true;return;}loading=true;exportReady=false;$('#pk-admin-status').textContent='주차 주문과 알림톡 승인 상태를 확인하고 있습니다.';markError(false);try{const start=$('#pk-admin-start').value,end=$('#pk-admin-end').value;if(start&&end&&start>end)throw Error('시작일은 종료일보다 늦을 수 없습니다.');data=await api('/api/admin/parking?start='+encodeURIComponent(start)+'&end='+encodeURIComponent(end)+'&basis='+encodeURIComponent($('#pk-admin-date-basis').value)+'&filter='+encodeURIComponent($('#pk-admin-filter').value)+'&q='+encodeURIComponent($('#pk-admin-q').value));exportReady=true;const total=data.summary;for(const [id,value] of [['#pk-total-paid',total.paidAmount],['#pk-total-refunded',total.refundedAmount],['#pk-total-net',total.netAmount]])$(id).textContent=Number(value).toLocaleString('ko-KR')+'원';$('#pk-admin-summary').textContent=(data.period.basis==='visit'?'이용일':'결제일')+' 기준 · '+(data.period.start||'전체 시작')+' ~ '+(data.period.end||'전체 종료')+' · 결제 차량 '+Number(total.paidVehicles).toLocaleString('ko-KR')+'대 · 결제 '+Number(total.paymentCount).toLocaleString('ko-KR')+'건 · 결제금액 '+Number(total.paidAmount).toLocaleString('ko-KR')+'원'+(Number(total.selectedVehicleAmount)!==Number(total.paidAmount)?' (조회 차량 금액 '+Number(total.selectedVehicleAmount).toLocaleString('ko-KR')+'원 / 관련 통합 결제 전체 금액)':'')+' · 환불금액 '+Number(total.refundedAmount).toLocaleString('ko-KR')+'원 · 실매출 '+Number(total.netAmount).toLocaleString('ko-KR')+'원 · 검색 결과 '+Number(total.matchedVehicles).toLocaleString('ko-KR')+'대 / 목록 최대 200대. 금액은 조회된 차량과 연결된 결제 전체 기준이며 통합 결제·환불은 한 번만 집계합니다. 환불은 해당 결제의 현재 누적 환불액이며 실매출은 결제금액에서 환불을 차감한 금액입니다. 시험·미결제는 제외하고 동일 차량 재구매는 각각 집계합니다.';const s=data.settings;for(const k of ['enabled','confirmed'])form.elements[k].checked=s[k];form.elements.dailyEnabled.checked=s.daily_enabled;form.elements.process.value=s.process_minutes;form.elements.dailyDetails.value=s.daily_details;$('#pk-admin-status').textContent=(s.enabled?'온라인 판매 켜짐':'온라인 판매 꺼짐')+' · '+data.operation+'\n알림톡: '+data.templates.map(t=>t.name+' '+(t.approved?'승인 확인':'검수·연결 확인 필요')).join(' / ');$('#pk-admin-rows').innerHTML=data.results.map(orderRow).join('')||'<tr><td colspan="5">해당 주차 주문이 없습니다.</td></tr>';$('#pk-admin-events').innerHTML=data.events.map(e=>'<tr><td>'+esc(e.oid)+'</td><td>'+esc(EV[e.kind])+'</td><td>'+esc(ES[e.status]||e.status)+(e.last_error?'<small>'+esc(e.last_error)+'</small>':'')+'</td><td>'+esc(e.sent_at||e.created_at)+'<small>'+esc(e.message_id||'')+'</small></td></tr>').join('')||'<tr><td colspan="4">발송 이력이 없습니다.</td></tr>';}catch(e){if(!guard(e)){$('#pk-admin-status').textContent=e.message;$('#pk-admin-summary').textContent='조회 실패 · '+e.message;markError(true);['#pk-total-paid','#pk-total-refunded','#pk-total-net'].forEach(id=>$(id).textContent='—');}}finally{loading=false;if(reloadPending){reloadPending=false;load();}}}
function markPeriod(active){document.querySelectorAll('[data-pk-period]').forEach(b=>b.classList?.toggle('on',b===active));}
for(const id of ['#pk-admin-start','#pk-admin-end','#pk-admin-period-reset'])$(id)?.addEventListener(id.endsWith('reset')?'click':'change',()=>markPeriod(null));
document.querySelectorAll('[data-pk-period]').forEach(button=>button.addEventListener('click',()=>{markPeriod(button);const period=window.SF_PARKING_PERIODS(button.dataset.pkPeriod);$('#pk-admin-start').value=period.start;$('#pk-admin-end').value=period.end;load();}));
$('#pk-admin-export').addEventListener('click',async()=>{
 const button=$('#pk-admin-export');if(loading){$('#pk-admin-status').textContent='조회가 끝난 뒤 엑셀을 내려받아 주세요.';return;}
 if(!exportReady||!data?.period){$('#pk-admin-status').textContent='먼저 구매 내역을 조회해 주세요.';return;}
 // 다운로드 시점에 표시된 결과와 동일한 조회 조건을 사용합니다.
 const exportedPeriod={...data.period};const params=new URLSearchParams({export:'xlsx',start:exportedPeriod.start,end:exportedPeriod.end,basis:exportedPeriod.basis,filter:data.queryFilter||'all',q:data.queryText||''});
 button.disabled=true;button.textContent='엑셀 생성 중…';
 try{const r=await fetch('/api/admin/parking?'+params,{credentials:'same-origin'});if(!r.ok){const j=await r.json().catch(()=>({}));throw Object.assign(Error(j.message||'엑셀을 내려받지 못했습니다.'),{status:r.status});}if(!r.headers.get('content-type')?.includes('spreadsheetml'))throw Error('엑셀 응답을 확인할 수 없습니다. 다시 로그인해 주세요.');const url=URL.createObjectURL(await r.blob()),a=document.createElement('a');a.href=url;a.download='주차권_'+(exportedPeriod.start||'전체')+'_'+(exportedPeriod.end||'전체')+'.xlsx';document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),60000);}
 catch(e){if(!guard(e))$('#pk-admin-status').textContent=e.message;}
 finally{button.disabled=false;button.textContent='엑셀 다운로드';}
});
form.addEventListener('submit',async e=>{e.preventDefault();const b={action:'settings',enabled:form.elements.enabled.checked,confirmed:form.elements.confirmed.checked,dailyEnabled:form.elements.dailyEnabled.checked,dailyDetails:form.elements.dailyDetails.value,processMinutes:+form.elements.process.value};const button=form.querySelector('button[type="submit"]');button.disabled=true;try{await api('/api/admin/parking',{method:'POST',body:b});$('#pk-settings-message').textContent='운영 조건을 저장했습니다.';await load();}catch(err){if(!guard(err))$('#pk-settings-message').textContent=err.message;}finally{button.disabled=false;}});
function correctionFields(p){
 if(!p.canCorrectPlate)return '';
 return '<details id="pk-correction"><summary>차량번호 정정</summary>'
  +'<form id="pk-correction-form" data-pk-details>'
  +'<div class="pk-admin-grid pk-entry-fields">'
  +'<label class="f">실제 차량번호<input class="input" name="newPlate" maxlength="20" required placeholder="123가4567" autocomplete="off"></label>'
  +'<label class="f">실제 차량번호 다시 입력<input class="input" name="newPlateConfirm" maxlength="20" required autocomplete="off"></label></div>'
  +'<label class="f">정정 사유<input class="input" name="correctionReason" maxlength="300" required></label>'
  +'<label class="chk"><input type="checkbox" name="confirmCorrection" required> 고객의 실제 차량번호를 확인했고, 기존 번호와 실제 번호에 이 주문의 할인이 적용된 이력이 없음을 확인했습니다.</label>'
  +'<button class="btn btn-primary" type="submit">정정 저장 · 아마노 재확인</button>'
  +'</form></details>';
}
function entryFields(p,prefix=''){
 return '<div class="pk-admin-grid pk-entry-fields">'
  +'<label class="f">아마노 입차번호<input class="input" name="'+prefix+'entryId" maxlength="80" value="'+esc(p.entryId||'')+'"></label>'
  +'<label class="f">아마노 입차시각 (한국 시간)<input class="input" name="'+prefix+'entryAt" type="datetime-local" value="'+esc((p.entryAt||'').replace(' ','T').slice(0,16))+'"></label></div>';
}
function manualCompletionOptions(p){
 if(!p.canManualComplete)return '';
 return '<details><summary>입차 정보·알림톡 설정 (선택)</summary><div data-pk-details>'
  +entryFields(p,'manual-')
  +(!p.entryId&&!p.entryAt?'<label class="f">번호가 잘못 입력된 경우 실제 차량번호<input class="input" name="manual-plate" maxlength="20" autocomplete="off" placeholder="'+esc(p.plate)+'"></label>':'')
  +(p.registrationDateOpen?'<label class="chk"><input type="checkbox" name="notifyCustomer"> 고객에게 할인 적용 완료 알림톡 보내기</label>':'')
  +(p.ticket==='24h'&&p.registrationDateOpen?'<p class="small muted">24시간권의 안내 종료 시각은 입차시각으로 계산합니다.</p>':'')
  +'</div></details>';
}
function editor(p,message=''){
 editing=p;
 const paid=p.paymentStatus==='paid'&&!p.paymentRefundedAmount,box=$('#pk-admin-editor');
 const canStart=paid&&p.registrationDateOpen&&p.canManualComplete&&!p.entryId&&!p.entryAt&&['requested','issue'].includes(p.status);
 box.hidden=false;
 box.innerHTML='<h2>'+esc(p.plate)+' · '+esc(p.ticketLabel)+'</h2><p>'+esc(p.oid)+' · '+esc(p.date)+'</p>'
  +'<p><b>결제</b> '+esc(paymentLabel(p))+' · <b>아마노</b> '+esc(registrationLabel(p))+'</p>'
  +(p.requestReason?'<p class="note">취소·정정 문의: '+esc(p.requestReason)+'</p>':'')
  +(p.lastCorrection?'<p class="note">최근 차량번호 정정: '+esc(p.lastCorrection)+'</p>':'')
  +(p.manualCompletionNote?'<p class="note">수동 완료 기록: '+esc(p.manualCompletionNote)+'</p>':'')
  +correctionFields(p)
  +'<p id="pk-action-message" role="status" aria-live="polite">'+esc(message)+'</p>'
  +'<form id="pk-admin-action-form"><label class="f">운영 메모<textarea class="input" name="memo" maxlength="500" placeholder="예: 아마노에서 직접 할인 적용 확인">'+esc(p.memo||'')+'</textarea></label>'
  +'<div class="toolbar"><button class="btn btn-light btn-sm" type="button" data-pk-action="memo">메모 저장</button>'
  +(p.canManualComplete?'<button class="btn btn-primary btn-sm" type="button" data-pk-action="manual-complete">할인 확인 · 수동 완료</button>':'')+'</div>'
  +(p.canManualComplete?'<p class="small muted">아마노에서 할인을 적용한 뒤 수동 완료로 기록하세요.</p>':'')
  +manualCompletionOptions(p)
  +(canStart?'<details><summary>수동 등록 처리 시작</summary><div data-pk-details>'+entryFields(p)
   +'<label class="f">차량번호 다시 확인<input class="input" name="plateConfirm" placeholder="'+esc(p.plate)+'"></label>'
   +'<label class="chk"><input name="confirmEntry" type="checkbox"> 아마노 입차 기록과 차량번호·이용일을 확인했습니다.</label>'
   +'<div class="acts"><button class="btn btn-light btn-sm" type="button" data-pk-action="claim">등록 처리 시작</button></div></div></details>':'')
  +'<div class="toolbar pk-editor-footer">'
  +(paid&&p.status!=='applied'?'<button class="btn btn-light" type="button" data-pk-action="issue">확인 필요로 표시</button>':'')
  +(p.requestedAt&&!p.reviewedAt?'<button class="btn btn-light" type="button" data-pk-action="review">문의 확인 완료</button>':'')
  +'<a class="btn btn-light" href="https://seller.payapp.kr/" target="_blank" rel="noopener">페이앱에서 취소 처리</a>'
  +'<button class="btn btn-light" type="button" data-pk-close>닫기</button></div>'
  +'<p class="small muted">문의 확인 완료는 결제 취소가 아닙니다. 환불 이후에도 이미 적용한 아마노 할인은 자동 해제되지 않습니다.</p></form>';
 box.scrollIntoView({behavior:'smooth',block:'start'});
}
const editorBox=$('#pk-admin-editor');
async function saveAction(action,fields){
 if(!editing||editorBox.getAttribute('aria-busy')==='true')return;
 const target=editing,buttons=[...editorBox.querySelectorAll('button')];
 editorBox.setAttribute('aria-busy','true');
 buttons.forEach(button=>button.disabled=true);
 try{
  const result=await api('/api/admin/parking',{method:'POST',body:{action,oid:target.oid,expectedVersion:target.version,...fields}});
  const messages={'correct-plate':'차량번호를 정정했습니다.',memo:'운영 메모를 저장했습니다.','manual-complete':'아마노에서 적용한 할인을 수동 완료로 기록했습니다.'};
  const message=result.recheck?'차량번호를 정정했습니다. 아마노 입차 재확인을 요청했습니다.':messages[action]||'처리를 저장했습니다.';
  await load();
  const updated=data.results.find(p=>p.oid===target.oid);
  if(editing!==target)return;
  if(updated)editor(updated,message);
  else {editorBox.hidden=true;$('#pk-admin-status').textContent=message;}
 }catch(err){
  if(!guard(err)&&editing===target)$('#pk-action-message').textContent=err.message;
 }finally{
  editorBox.removeAttribute('aria-busy');
  buttons.forEach(button=>button.disabled=false);
 }
}
$('#pk-admin-rows').addEventListener('click',e=>{
 const button=e.target.closest('[data-pk-edit]');if(button)editor(data.results.find(p=>p.oid===button.dataset.pkEdit));
});
editorBox.addEventListener('click',e=>{
 if(e.target.closest('[data-pk-close]')){editorBox.hidden=true;editing=null;return;}
 const button=e.target.closest('[data-pk-action]');if(!button)return;
 const f=$('#pk-admin-action-form').elements;
 const fields={memo:f.memo.value};
 if(button.dataset.pkAction==='claim')Object.assign(fields,{entryId:f.entryId.value,entryAt:f.entryAt.value,
  plateConfirm:f.plateConfirm.value,confirmEntry:f.confirmEntry.checked});
 if(button.dataset.pkAction==='manual-complete')Object.assign(fields,{confirmApplied:true,entryId:f['manual-entryId'].value,
  entryAt:f['manual-entryAt'].value,plateConfirm:f['manual-plate']?.value,notifyCustomer:!!f.notifyCustomer?.checked});
 saveAction(button.dataset.pkAction,fields);
});
editorBox.addEventListener('submit',e=>{
 e.preventDefault();
 const f=e.target.elements;
 if(e.target.id==='pk-correction-form')saveAction('correct-plate',{newPlate:f.newPlate.value,newPlateConfirm:f.newPlateConfirm.value,
  correctionReason:f.correctionReason.value,confirmCorrection:f.confirmCorrection.checked});
});
$('#pk-admin-reload').addEventListener('click',load);$('#pk-admin-search').addEventListener('click',load);$('#pk-admin-filter').addEventListener('change',load);$('#pk-admin-q').addEventListener('keydown',e=>{if(e.key==='Enter')load();});['#pk-admin-start','#pk-admin-end','#pk-admin-date-basis'].forEach(id=>$(id).addEventListener('change',load));$('#pk-admin-period-reset').addEventListener('click',()=>{$('#pk-admin-start').value='';$('#pk-admin-end').value='';load();});A.LOAD.parking=load;
})();
