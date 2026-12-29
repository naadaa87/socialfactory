(function(){
  'use strict';
  var A=window.SF_ADMIN;if(!A)return;
  var $=A.$,esc=A.esc,api=A.api,rows=[],ready=false,syncEnabled=false,syncReady=false;
  var purposes={meeting:'회의',education:'교육·클래스',seminar:'세미나·강연',study:'스터디',workshop:'워크숍',shooting:'촬영',other:'기타'};
  var labels={requested:'확인 대기',awaiting_payment:'결제 대기',confirmed:'예약 확정',cancelled:'취소',expired:'신청 만료',payment_review:'결제 확인 필요',creating:'결제요청 중',requested_payment:'결제 대기',paid:'결제 완료',pending:'결제 대기',refunded:'환불 확인',partial_refund:'부분취소 확인 필요',review:'처리 확인 필요'};
  labels.unpaid='미결제';labels.failed='발급 실패';labels.refund_pending='부분환불 확인';
  labels.sync_pending='외부 일정 확인 중';labels.paid_verifying='결제 완료 · 최종 일정 확인 중';labels.cancelling='결제 취소 확인 중';labels.replacing='결제 링크 교체 중';labels.releasing='확보 시간 해제 중';
  var syncLabels={pending:'일정 확인 대기',blocking:'외부 시간 확보 중',blocked:'외부 시간 확보 완료',verifying:'최신 일정 확인 중',releasing:'확보 시간 해제 중',released:'확보 시간 해제 완료',review:'연동 확인 필요',conflict:'외부 예약 충돌'};
  function err(e){if(!A.guard(e))A.toast((e.data && e.data.message) || e.message);}
  function url(value){try{var u=new URL(value),canonical=new URL((window.SF_CONFIG || {}).siteUrl || location.origin).origin;return u.protocol==='https:' && (((u.origin===location.origin || u.origin===canonical) && u.pathname==='/booking-status') || u.hostname==='payapp.kr' || u.hostname.endsWith('.payapp.kr'))?u.href:'';}catch(e){return '';}}
  function paymentLink(value){var u=url(value);return u?'<div class="acts"><a class="btn btn-light btn-sm" href="'+esc(u)+'" target="_blank" rel="noopener noreferrer">결제 링크 열기</a><button class="btn btn-light btn-sm" type="button" data-copy-payment="'+esc(u)+'">링크 복사</button></div>':'';}
  function paymentFailureStatus(r,syncState){
    var messages={PAYAPP_REJECTED:'페이앱에서 발급이 거절되었습니다. 상세 사유 기록이 없습니다.',
      PAYAPP_NOT_CONFIGURED:'페이앱 연결 설정을 확인해 주세요. 결제 링크가 발급되지 않았습니다.',
      PAYAPP_UNCERTAIN:'판매자 결제내역을 확인하기 전에는 중복 발급하지 마세요.'};
    if(!Object.prototype.hasOwnProperty.call(messages,r.payment_failure))return '';
    var title=r.payment_failure==='PAYAPP_UNCERTAIN'?'결제 링크 발급 결과 확인 필요':'결제 링크 발급 실패';
    var code=/^\d{5}$/.test(r.payment_error_code || '')?' · 오류 코드 '+esc(r.payment_error_code):'';
    var released=syncState==='released'?' · 시간 해제 완료':'';
    return '<p class="small"><strong>'+title+'</strong>'+code+' · '+esc(r.payment_error_message || messages[r.payment_failure])+released+'</p>';
  }
  function hm(min){return (min>=1440?'익일 ':'')+String(Math.floor(min%1440/60)).padStart(2,'0')+':'+String(min%60).padStart(2,'0');}
  var shorteningLabels={queued:'시간 단축 대기',leased:'스페이스클라우드 일정 확인 중',review:'시간 단축 확인 필요',succeeded:'시간 단축 완료'};
  function shorteningSummary(change) {
    if(!change || !Object.prototype.hasOwnProperty.call(shorteningLabels,change.state))return '';
    return '<p class="small muted"><strong>'+shorteningLabels[change.state]+'</strong> · '+esc(change.target_date)+' '+esc(hm(change.target_start_min))+'–'+esc(hm(change.target_end_min))+'</p>';
  }
  function shorteningOptions(first,last) {
    var options='<option value="" selected disabled>선택</option>';
    for(var minute=first;minute<=last;minute+=30)options+='<option value="'+minute+'">'+esc(hm(minute))+'</option>';
    return options;
  }
  function shorteningControl(r) {
    if(r.shortening?.state==='review')return '<div class="mt"><p class="small muted">자동 반영을 멈췄습니다. 다시 확인하면 스페이스클라우드의 실제 확보 상태를 확인한 뒤 처리합니다.</p>'
      +'<button class="btn btn-light btn-sm" type="button" data-booking-action="retry-shorten-time" data-code="'+esc(r.code)+'">시간 단축 다시 확인</button></div>';
    if(!r.can_shorten_time || ['queued','leased'].includes(r.shortening?.state))return '';
    var start=Number(r.start_min),end=Number(r.end_min);
    return '<details class="mt" data-shortening-fields><summary>예약 시간 단축</summary>'
      +'<p class="small muted">고객이 이용할 시간을 선택해 주세요. 스페이스클라우드는 1시간 단위라 고객 이용 시간이 조금이라도 포함된 시간대는 계속 확보합니다.</p>'
      +'<div class="form"><div class="frow"><label class="f">이용할 시작 시간<select class="input" data-shortening-start>'+shorteningOptions(start,end-60)+'</select></label>'
      +'<label class="f">이용할 종료 시간<select class="input" data-shortening-end>'+shorteningOptions(start+60,end)+'</select></label></div></div>'
      +'<div class="acts mt"><button class="btn btn-light btn-sm" type="button" data-booking-action="shorten-time" data-code="'+esc(r.code)+'">선택 시간으로 단축</button></div></details>';
  }
  var noticeKinds={received:'신청 접수',payment_ready:'결제 링크 안내',unpaid_expired:'미결제 만료',confirmed:'예약 확정',cancelled:'예약 취소',
    partial:'부분환불',review:'결제 확인 필요',paid_delay:'결제 후 확정 지연',sync_issue:'연동 확인 필요',sync_outage:'대관 연동 장애',bundle_confirmed:'일괄대관 결제 완료',recovery_link:'복구 사과·결제 링크',payment_reminder_kakao:'결제 안내 다시 보내기',payment_reminder_sms:'결제 안내 다시 보내기'};
  var noticeStates={queued:'발송 대기',sending:'전송 중',accepted:'발송사 접수',failed:'접수 실패',unknown:'전송 결과 확인 필요',skipped:'발송 종료',test:'시험 요청'};
  function noticeRecipient(n){
    var staff=/^staff([01])$/.exec(n.recipient);
    if(staff)return '운영자 '+(Number(staff[1])+1)+' 문자';
    if(n.recipient!=='customer')return '운영자 문자';
    return ['payment_ready','recovery_link','payment_reminder_sms'].includes(n.kind)?'고객 문자':'고객 알림톡';
  }
  function notificationStatus(notices){
    return (notices || []).map(function(n){
      return '<p class="small muted">'+esc(noticeKinds[n.kind] || n.kind)+' · '+esc(noticeRecipient(n))+' · 끝번호 '+esc(n.last4)+' · '+esc(noticeStates[n.state] || n.state)+'</p>';
    }).join('');
  }
  function showNoticeSettings(settings){
    var status=$('#booking-notice-settings');
    if(!status || !settings)return;
    if(!settings.started){
      status.textContent='알림 발송 준비 중 · 시작 시각을 확인해 주세요.';
      return;
    }
    var customer=!settings.customer?'꺼짐':settings.lifecycleTemplatesConfigured<2?'켜짐 · 신규 템플릿 연결 '+settings.lifecycleTemplatesConfigured+'/2':'켜짐';
    status.textContent=(settings.live?'실발송':'시험 모드')+' · 고객 알림톡 '+customer+' · 결제 안내 문자 '+(settings.customer && settings.smsReady?'준비':'설정 확인 필요')+' · 운영자 문자 '+(settings.staffReady && settings.smsReady?settings.staffCount+'명 준비':'수신번호 또는 문자 시험 확인 필요');
  }
  function showRecentNotifications(notices){
    var list=$('#booking-recent-notices');
    if(!list)return;
    list.innerHTML=(notices || []).map(function(n){
      return '<tr><td>'+esc(n.updated_at)+'</td><td>'+esc(n.code==='spacecloud-system'?'전체 연동':n.code)+'</td><td>'+esc(noticeKinds[n.kind] || n.kind)+'</td><td>'+
        esc(noticeRecipient(n))+' · 끝번호 '+esc(n.last4)+'</td><td>'+esc(noticeStates[n.state] || n.state)+'</td></tr>';
    }).join('') || '<tr><td colspan="5">표시할 알림이 없습니다.</td></tr>';
  }
  function showRows(){
    var reissuedCodes=new Set(rows.map(function(r){return r.reissued_from;}));
    $('#booking-request-list').innerHTML=rows.length?rows.map(function(r){
      var pending=r.status==='requested',canCancel=(pending || r.status==='awaiting_payment') && ['creating','paid','paid_verifying','review','refund_pending','cancelling','replacing','releasing'].indexOf(r.payment_status)===-1,syncState=r.sync_state || (r.sync && r.sync.state) || '';
      var automatic=syncEnabled?'<p class="small muted">스페이스클라우드: '+esc(syncLabels[syncState] || '자동 일정 확인 준비 중')+'</p>':'';
      if(r.sync_coverage && syncState!=='released' && syncState!=='conflict')automatic+='<p class="small muted">스페이스클라우드 정시 단위 확보 범위 '+esc(hm(r.sync_coverage.start_min))+'–'+esc(hm(r.sync_coverage.end_min))+' · 고객 이용 시간과 결제 금액은 위 신청 기준</p>';
      if(r.sync_error)automatic+='<p class="small muted">'+esc(r.sync_error)+'</p>';
      var repair=syncEnabled&&r.can_repair_sync===true?'<details class="mt"><summary>기존 신청 연동 복구</summary>'
        +'<p class="small muted">새로 신청하지 않고 이 접수번호와 기존 일정·금액으로 시간 확보를 다시 준비합니다. 시간이 확보되면 결제 링크가 이곳에 표시됩니다. 링크는 직접 전달하며 이용 시작 전까지 결제할 수 있습니다. 신청 접수·결제 안내·미결제 만료 알림은 자동으로 보내지 않습니다. 결제 후 예약 확정 알림은 유지됩니다.</p>'
        +'<button class="btn btn-light btn-sm" type="button" data-booking-action="repair-sync" data-code="'+esc(r.code)+'" '+(!ready || !syncReady?'disabled':'')+'>기존 신청 연동 복구</button></details>':'';
      var canRetry=syncEnabled&&syncState==='review'&&r.status==='awaiting_payment'&&r.payment_status==='sync_pending'&&
        !r.payment_id&&!r.payment_url&&!r.paid_at&&!Number(r.refund_amount)&&Date.parse(r.date+'T00:00:00+09:00')+r.start_min*60000>Date.now();
      var retry=canRetry?'<details class="mt"><summary>연동 재확인 · 결제 안내 재개</summary>'
        +'<p class="small muted">스페이스클라우드 시간을 다시 확인합니다. '+(r.reissued_from?'시간이 확보되면 새 결제 링크를 여기서 확인할 수 있습니다.':'시간이 확보되면 고객에게 새 결제 링크를 자동 안내합니다.')+'</p>'
        +'<div class="acts"><button class="btn btn-light btn-sm" type="button" data-booking-action="retry-sync" data-code="'+esc(r.code)+'">결제 안내 재개 요청</button></div></details>':'';
      var canReissue=syncEnabled&&ready&&r.status==='expired'&&r.payment_status==='cancelled'&&syncState==='released'&&r.payment_id&&!r.paid_at&&!Number(r.refund_amount)&&!reissuedCodes.has(r.code)&&Date.parse(r.date+'T00:00:00+09:00')+r.start_min*60000>Date.now();
      var reissue=canReissue?'<details class="mt"><summary>만료된 결제 링크 재발급</summary><p class="small muted">같은 방과 시간, 금액으로 새 링크를 만듭니다. 결제 가능 시간은 이용 시작 전까지이며 링크는 어드민에서 복사할 수 있습니다. 신청 접수·결제 안내·미결제 만료 알림은 자동으로 보내지 않습니다.</p><button class="btn btn-light btn-sm" type="button" data-booking-action="reissue-payment" data-code="'+esc(r.code)+'">이용 시작 전까지 결제 링크 재발급</button></details>':'';
      var reissueInfo=r.reissued_from?'<p class="small muted">재발급 전 신청 번호 '+esc(r.reissued_from)+' · 결제 기한 '+esc(r.payment_expires_at)+' (한국 시간) · 신청 접수·결제 안내·미결제 만료 알림 자동 발송 없음</p>':'';
      var direct=r.payment_link_mode==='direct',canDirect=!direct&&!r.reissued_from&&r.status==='awaiting_payment'&&r.payment_status==='pending'&&r.payment_id&&url(r.payment_url)&&
        !r.paid_at&&!Number(r.refund_amount)&&(syncState==='blocked'||(!syncEnabled&&!syncState&&r.external_checked_at))&&Date.parse(r.date+'T00:00:00+09:00')+r.start_min*60000>Date.now();
      var directLink=canDirect?'<details class="mt"><summary>결제 링크만 전달 · 이용 시작 전까지</summary><p class="small muted">추가 청구 없이 현재 결제 링크와 확보 시간을 이용 시작 전까지 유지합니다. 신청 접수·결제 안내·미결제 만료 알림은 자동으로 보내지 않습니다. 전환 후 아래 링크를 복사하거나 결제 안내를 다시 보낼 수 있습니다. 결제 후 예약 확정 알림은 유지됩니다.</p><button class="btn btn-light btn-sm" type="button" data-booking-action="direct-payment-link" data-code="'+esc(r.code)+'" data-expected-payment-id="'+esc(r.payment_id)+'" data-expected-amount="'+esc(r.amount)+'">기존 링크를 직접 전달용으로 전환</button></details>':'';
      var directInfo=direct?'<p class="small"><strong>직접 전달용 결제 링크</strong> · 결제 기한 '+esc(r.payment_expires_at)+' (한국 시간)<br>신청 접수·결제 안내·미결제 만료 알림 자동 발송 없음 · 결제 후 예약 확정 알림 유지</p>':'';
      var regularDeadline=!direct&&!r.reissued_from&&r.payment_expires_at&&['awaiting_payment','expired'].includes(r.status)
        ?' · 결제 기한: '+esc(r.payment_expires_at)+' (한국 시간)':'';
      var recoveryDelivery=(r.notifications || []).find(function(n){return n.kind==='recovery_link'&&n.recipient==='customer';});
      var recoveryNotice=direct&&syncState==='blocked'&&r.status==='awaiting_payment'&&r.payment_status==='pending'&&r.payment_id&&url(r.payment_url)&&
        !r.paid_at&&!Number(r.refund_amount)&&!recoveryDelivery?'<details class="mt"><summary>사과·결제 링크 문자</summary>'
          +'<p class="small muted">기존 신청의 고객 번호로 고정된 사과문과 현재 결제 링크를 한 번 보냅니다. 신청 접수·결제 안내·미결제 만료 자동 알림은 추가 발송하지 않습니다.</p>'
          +'<button class="btn btn-light btn-sm" type="button" data-booking-action="notify-recovery" data-code="'+esc(r.code)+'" data-expected-payment-id="'+esc(r.payment_id)+'" data-expected-amount="'+esc(r.amount)+'">사과·결제 링크 문자 보내기</button></details>':'';
      var reminder=r.can_send_payment_reminder?'<div class="acts"><button class="btn btn-light btn-sm" type="button" data-booking-action="notify-payment" data-code="'+esc(r.code)+'" data-expected-payment-id="'+esc(r.payment_id)+'" data-expected-amount="'+esc(r.amount)+'">고객에게 결제 안내 다시 보내기</button></div>'
        +'<p class="small muted">현재 결제 링크를 승인된 알림톡으로 보냅니다. 결제 안내 템플릿의 승인이 확인되지 않으면 장문문자로 보냅니다.</p>':'';
      var canAddLaptop=ready&&syncState==='blocked'&&r.status==='awaiting_payment'&&!r.paid_at&&!Number(r.refund_amount)&&
        ((!r.laptop_fee&&r.payment_status==='pending'&&r.payment_id)||r.payment_status==='replacing'||
          (r.laptop_fee&&!r.payment_url&&['creating','pending'].indexOf(r.payment_status)!==-1));
      var baseAmount=r.amount-Number(r.laptop_fee||0);
      var laptop=canAddLaptop?'<details class="mt"><summary>노트북 대여비 추가 · 결제 링크 교체</summary><p class="small muted">노트북 1대 10,000원을 합산해 '+A.won(baseAmount+10000)+'으로 발급합니다. 기존 시간 차단과 결제 기한이 유지되며 새 링크는 어드민에서 복사할 수 있습니다.</p><button class="btn btn-light btn-sm" type="button" data-booking-action="add-laptop" data-code="'+esc(r.code)+'" data-expected-amount="'+esc(baseAmount)+'">노트북 포함 결제 링크 교체</button></details>':'';
      var approval=pending?(syncEnabled?(!syncState?'<div class="acts"><button type="button" class="btn btn-primary btn-sm" data-booking-action="approve" data-code="'+esc(r.code)+'" '+(!ready || !syncReady?'disabled':'')+'>일정 확인 · 결제 준비</button></div>':''):'<label><input type="checkbox" data-external-check="'+esc(r.code)+'"> 외부 채널 일정을 확인하고 해당 시간을 판매 중지했습니다.</label><div class="acts"><button type="button" class="btn btn-primary btn-sm" data-booking-action="approve" data-code="'+esc(r.code)+'" '+(!ready?'disabled':'')+'>승인 · 페이앱 링크 발급</button></div>'):'';
      var operatorNotice=r.status==='confirmed' && r.payment_status==='paid' && r.paid_at && !Number(r.refund_amount)?'<div class="acts"><button class="btn btn-light btn-sm" type="button" data-booking-action="notify-operators" data-code="'+esc(r.code)+'">운영자 결제 문자 보내기</button></div><p class="small muted">발송 기록이 없는 운영자에게만 결제 문자를 보냅니다.</p>':'';
      var customerDelivery=(r.notifications || []).find(function(n){return n.kind==='confirmed' && n.recipient==='customer';});
      var customerNotice=r.status==='confirmed' && r.payment_status==='paid' && r.paid_at && !Number(r.refund_amount) && (!customerDelivery || ['queued','skipped'].includes(customerDelivery.state))?'<div class="acts"><button class="btn btn-light btn-sm" type="button" data-booking-action="notify-customer" data-code="'+esc(r.code)+'">고객 예약 확정 알림톡 보내기</button></div>':'';
      var requestDisplay=syncState==='released' && r.memo==='결제요청 미발행: 외부 시간 해제 중'
        ? Object.assign({},r,{memo:'결제요청 미발행: 외부 시간 해제 완료'}) : r;
      return '<details class="card mt"><summary><b>'+esc(r.code)+' · '+esc(r.customer_name)+'</b> — '+esc(r.date)+' '+esc(hm(r.start_min))+'–'+esc(hm(r.end_min))+' · '+esc(r.room.replace('r',''))+'번룸 · '+esc(labels[r.status] || r.status)+paymentFailureStatus(r,syncState)+shorteningSummary(r.shortening)+A.optionBadges(r)+A.requestNote(requestDisplay)+'</summary><div class="mt"><p>'+esc(r.phone)+' · '+esc(r.company || '개인')+' · '+esc(r.people)+'명 · '+A.won(r.amount)+'</p><p>활용 목적: '+esc(purposes[r.purpose] || r.purpose)+' '+esc(r.purpose_detail || '')+'</p><p class="small muted">결제 상태: '+esc(labels[r.payment_status] || r.payment_status || '미결제')+(r.expires_at?' · 신청 확보 기한: '+esc(r.expires_at):'')+regularDeadline+'</p>'+
        automatic+shorteningControl(r)+repair+retry+reissue+reissueInfo+directInfo+directLink+recoveryNotice+(r.laptop_fee?'<p class="small muted">노트북 1대 '+A.won(r.laptop_fee)+' 포함</p>':'')+laptop+notificationStatus(r.notifications)+customerNotice+operatorNotice+approval+
        paymentLink(r.payment_url)+reminder+(canCancel&&syncState!=='review'?'<div class="acts"><button class="btn btn-light btn-sm" type="button" data-booking-action="cancel" data-code="'+esc(r.code)+'">'+(syncEnabled?'신청 취소 · 확보 시간 해제':'신청 취소 · 미결제 링크 닫기')+'</button></div>':'')+'</div></details>';
    }).join(''):A.emptyMsg('접수된 예약 신청이 없습니다.');
  }
  function load(){
    $('#booking-request-list').textContent='불러오는 중…';
    return Promise.all([api('/api/admin/booking-requests'),api('/api/admin/booking-payapp')]).then(function(results){
      var bookings=results[0],payments=results[1];rows=bookings.results || [];ready=!!payments.ready;syncEnabled=!!(bookings.sync && bookings.sync.enabled);syncReady=!!(bookings.sync && bookings.sync.ready);
      var sellerName=payments.account==='gu'?'지유공간개발':'블랭크';
      $('#payapp-ready').textContent=ready?'새 청구는 '+sellerName+' 계정으로 발급합니다. 기존 청구의 결제·환불은 발급 당시 계정으로 처리합니다.':sellerName+' 페이앱 연결 설정을 확인해 주세요. PAYAPP_ACTIVE_ACCOUNT와 해당 계정의 판매자 ID·연동 KEY/VALUE·결제 KEY, PAYAPP_SITE_URL이 필요합니다.';
      if($('#payapp-ready').classList)$('#payapp-ready').classList.toggle('bad',!ready||syncEnabled&&!syncReady);
      if(payments.account==='gu' && !payments.legacyConfigured)$('#payapp-ready').textContent+=' 기존 블랭크 거래의 결제·환불 처리를 위해 구 계정 설정도 유지해 주세요.';
      $('#office-invoice-submit').disabled=!ready;
      if(syncEnabled)$('#payapp-ready').textContent+=' '+(syncReady?'공간대관은 외부 시간 확보 후 결제 링크를 준비합니다.':'스페이스클라우드 자동 일정 확인 연결을 점검해 주세요. 확인 전에는 결제가 진행되지 않습니다.');
      var holdMinutes=Number((bookings.paymentPolicy || {}).holdMinutes);
      if(syncEnabled&&Number.isFinite(holdMinutes)&&holdMinutes>0)$('#payapp-ready').textContent+=' 일반 결제 링크는 발급 후 최대 '+holdMinutes+'분간 유효합니다.';
      $('#payapp-ready').textContent+=' 직접 전달용·만료 후 재발급 링크는 이용 시작 전까지 결제할 수 있습니다.';
      showRows();
      showRecentNotifications(bookings.recentNotifications);
      showNoticeSettings(bookings.notificationSettings);
      var selected=$('#office-inquiry').value;
      $('#office-inquiry').innerHTML='<option value="">상담 접수 내역 선택</option>'+(payments.inquiries || []).map(function(i){return '<option value="'+i.id+'">'+esc(i.receipt+' · '+i.name+' · '+i.phone+(i.company?' · '+i.company:''))+'</option>';}).join('');
      $('#office-inquiry').value=selected;
      $('#office-invoice-list').innerHTML=(payments.results || []).map(function(p){return '<div class="card mt"><b>'+esc(p.label)+'</b><p>'+esc(p.name || '')+' · '+esc(p.merchant_account==='gu'?'지유공간개발':'블랭크')+' · '+A.won(p.amount)+' · '+esc(p.status==='requested'?'결제 대기':labels[p.status] || p.status)+'</p><div class="row"><label class="small">이용 시작일 <input class="input" type="date" required data-office-use-date value="'+esc(p.use_date || '')+'"></label><button type="button" class="btn btn-light btn-sm" data-office-save-date="'+esc(p.code)+'">이용일 저장</button></div>'+(!p.use_date?'<p class="small muted">이용 시작일을 입력하면 이용일 기준 매출에 반영됩니다.</p>':'')+paymentLink(p.pay_url)+(['requested','pending','failed'].includes(p.status)?'<button type="button" class="btn btn-light btn-sm" data-office-cancel="'+esc(p.code)+'">미결제 청구 취소</button>':'')+'</div>';}).join('') || A.emptyMsg('독립사무실 청구 내역이 없습니다.');
    }).catch(function(e){$('#booking-request-list').textContent=(e.data && e.data.message) || e.message;err(e);});
  }
  $('#booking-test-sms')?.addEventListener('click',function(event){
    var button=event.currentTarget,message=$('#booking-test-sms-status');
    button.disabled=true;message.textContent='운영자 번호의 문자 연결을 확인하고 있습니다.';
    api('/api/admin/booking-requests',{method:'POST',body:{action:'test-operator-sms'}}).then(function(result){
      var states={accepted:'발송사 접수',failed:'접수 실패',unknown:'전송 결과 확인 필요',sending:'전송 중'};
      message.textContent=result.configured?result.results.map(function(row){
        return '끝번호 '+row.last4+' · '+(states[row.state] || row.state);
      }).join(' / '):'운영자 두 번호를 먼저 설정해 주세요.';
    }).catch(function(error){message.textContent='문자 시험 결과를 확인하지 못했습니다.';err(error);})
      .finally(function(){button.disabled=false;});
  });
  $('#booking-admin-reload').addEventListener('click',load);
  $('#view-booking').addEventListener('click',function(event){
    var copy=event.target.closest('[data-copy-payment]');
    if(copy){if(navigator.clipboard)navigator.clipboard.writeText(copy.dataset.copyPayment).then(function(){A.toast('결제 링크를 복사했습니다.');}).catch(function(){A.toast('결제 링크를 열어 주소를 복사해 주세요.');});return;}
    var b=event.target.closest('[data-booking-action]');
    if(b){var code=b.dataset.code,action=b.dataset.bookingAction,check=Array.from(document.querySelectorAll('[data-external-check]')).find(function(c){return c.dataset.externalCheck===code;});
      if(action==='approve' && !syncEnabled && (!check || !check.checked)){A.toast('외부 일정 확인과 판매 중지를 체크해 주세요.');return;}
      var change={code:code,action:action,external_checked:!!(check && check.checked),resume_payment:action==='retry-sync'};
      if(action==='shorten-time') {
        var booking=rows.find(function(row){return row.code===code;}),fields=b.closest('[data-shortening-fields]');
        if(!booking || !fields)return;
        var from=fields.querySelector('[data-shortening-start]').value,to=fields.querySelector('[data-shortening-end]').value;
        var start=Number(from),end=Number(to);
        if(!from || !to || !Number.isInteger(start) || !Number.isInteger(end) || start%30 || end%30
          || start<booking.start_min || end>booking.end_min || end-start<60
          || (start===booking.start_min && end===booking.end_min)) {
          A.toast('기존 시간 안에서 고객이 이용할 1시간 이상의 구간을 선택해 주세요.');return;
        }
        change={code:code,action:action,expected_date:booking.date,expected_start_min:booking.start_min,expected_end_min:booking.end_min,start_min:start,end_min:end};
      }
      if(action==='add-laptop')change.expected_amount=Number(b.dataset.expectedAmount);
      if(action==='notify-payment' && !window.confirm('현재 결제 링크를 예약 고객에게 다시 안내할까요? 승인된 알림톡을 확인할 수 없으면 장문문자로 발송합니다.'))return;
      if(action==='direct-payment-link'||action==='notify-recovery'||action==='notify-payment'){change.expected_payment_id=b.dataset.expectedPaymentId;change.expected_amount=Number(b.dataset.expectedAmount);}
      b.disabled=true;api('/api/admin/booking-requests',{method:'PATCH',body:change}).then(function(result){A.toast(result.message || (action==='approve'?(syncEnabled?'일정 확인 후 결제 링크를 준비합니다.':'승인했습니다. 공간대관 알림에서 결제 안내 문자 상태를 확인할 수 있습니다.'):(syncEnabled?'신청 취소와 외부 시간 해제를 처리합니다.':'신청을 취소했습니다.')));return load();}).catch(err).finally(function(){b.disabled=false;});return;
    }
    b=event.target.closest('[data-office-save-date]');if(b){var dateInput=b.closest('.card').querySelector('[data-office-use-date]');if(!dateInput.reportValidity())return;var saveButton=b;saveButton.disabled=true;api('/api/admin/booking-payapp',{method:'PATCH',body:{code:saveButton.dataset.officeSaveDate,use_date:dateInput.value}}).then(function(j){A.toast(j.message);return load();}).catch(err).finally(function(){saveButton.disabled=false;});return;}
    b=event.target.closest('[data-office-cancel]');if(b){b.disabled=true;api('/api/admin/booking-payapp',{method:'POST',body:{action:'cancel',code:b.dataset.officeCancel}}).then(load).catch(err).finally(function(){b.disabled=false;});}
  });
  $('#office-invoice-form').addEventListener('submit',function(event){
    event.preventDefault();var form=event.currentTarget;if(!form.reportValidity())return;
    var b=$('#office-invoice-submit'),msg=$('#office-invoice-message');b.disabled=true;msg.textContent='결제 링크를 만들고 있습니다…';
    api('/api/admin/booking-payapp',{method:'POST',body:{inquiry_id:Number(form.elements.inquiry_id.value),label:form.elements.label.value,amount:Number(form.elements.amount.value),use_date:form.elements.use_date.value,contract_confirmed:form.elements.contract_confirmed.checked}}).then(function(j){msg.textContent=j.message;form.elements.contract_confirmed.checked=false;return load();}).catch(function(e){msg.textContent=(e.data && e.data.message) || e.message;err(e);}).finally(function(){b.disabled=!ready;});
  });
  A.LOAD.booking=load;
})();
