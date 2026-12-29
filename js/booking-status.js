(function(){
  'use strict';
  var title=document.getElementById('payment-title'),message=document.getElementById('payment-message'),detail=document.getElementById('payment-detail'),button=document.getElementById('payment-reload'),form=document.getElementById('payment-consent');
  var pay=document.getElementById('payment-open'),agree=document.getElementById('payment-agree'),cancel=document.getElementById('booking-cancel');
  var feedback=document.getElementById('payment-feedback'),fallback=document.getElementById('payment-fallback'),paymentLabel=pay.textContent;
  var phone=document.getElementById('payment-phone'),phoneField=document.getElementById('payment-phone-field');
  var booker=document.getElementById('payment-booker'),bookerField=document.getElementById('payment-booker-field');
  var help=document.getElementById('payment-help'),helpMessage=document.getElementById('payment-help-message'),helpCode=document.getElementById('payment-help-code');
  var copyCode=document.getElementById('payment-copy-code'),copyFeedback=document.getElementById('payment-copy-feedback'),contact=document.getElementById('payment-contact');
  var params=new URLSearchParams(location.search),code=params.get('code') || '',token=params.get('t') || '';
  var timer,handoffTimer,polls=0,checking=false,posting=false,cancelling=false,checkoutRequested=false,waitingForInvoice=false,latest=null,pageGeneration=0;
  var statusRetryDelays=[2000,4000,8000,16000],statusFailures=0,checkoutContinuations=0,recoveryMessage='';
  var receipt=/^[A-Za-z0-9_-]{4,64}$/.test(code)?code:'';
  var reissueMessage='새로 신청하지 마시고, 위 접수·청구번호로 담당자에게 기존 예약의 결제 링크 재발급 가능 여부를 문의해 주세요.';
  function support(visible,text){
    if(help)help.hidden=!visible;
    if(contact)contact.hidden=!!visible;
    if(helpMessage)helpMessage.textContent=text || '새로 신청하거나 추가 결제하지 마시고, 접수번호로 기존 예약을 확인해 주세요.';
    if(helpCode){helpCode.hidden=!receipt;helpCode.textContent=receipt?'접수·청구번호: '+receipt:'';}
    if(copyCode)copyCode.hidden=!receipt;
  }
  function item(label,value){var dt=document.createElement('dt'),dd=document.createElement('dd');dt.textContent=label;dd.textContent=value;detail.append(dt,dd);}
  function deadlineText(value){
    return typeof value==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?\+09:00$/.test(value) && Number.isFinite(Date.parse(value))
      ?value.slice(0,19).replace('T',' '):'';
  }
  function showTime(n){return(n===1440?'24:00':(n>1440?'익일 ':'')+String(Math.floor(n%1440/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0'));}
  function paymentIsVerifying(status){
    return !!(status && (status.status==='paid_verifying' || (status.booking && status.booking.payment_status==='paid_verifying')));
  }
  async function readResponse(response){
    var data=await response.json().catch(function(){return null;});
    if(response.ok && data && data.ok===true)return data;
    var error=new Error();
    if(!response.ok)error.httpStatus=response.status;
    if(data && typeof data.message==='string')error.paymentMessage=data.message;
    throw error;
  }
  function retryable(error){return !error.httpStatus || error.httpStatus===408 || error.httpStatus===429 || error.httpStatus>=500;}
  function request(url,options){
    var controller=new AbortController(),timeout=setTimeout(function(){controller.abort();},25000);
    return fetch(url,Object.assign({credentials:'same-origin',cache:'no-store',signal:controller.signal},options || {})).then(readResponse).finally(function(){clearTimeout(timeout);});
  }
  function controls(){
    button.disabled=checking || posting || cancelling;
    pay.disabled=checking || posting || cancelling || checkoutRequested;
    cancel.disabled=checking || posting || cancelling;
  }
  function stopCheckout(text){
    checkoutRequested=false;
    waitingForInvoice=false;
    checkoutContinuations=0;
    clearTimeout(handoffTimer);
    fallback.hidden=true;
    fallback.removeAttribute('href');
    pay.textContent=paymentLabel;
    feedback.textContent=text || '';
    if(help && !help.hidden)support(true);
    controls();
  }
  function poll(){
    clearTimeout(timer);
    if(polls++<60) timer=setTimeout(check,2000);
    else {
      if(checkoutRequested)stopCheckout('예약 시간 확인이 지연되고 있습니다. 잠시 후 결제 버튼을 다시 눌러 주세요.');
      message.textContent=paymentIsVerifying(latest)?'결제는 확인되었지만 최종 일정 확인이 지연되고 있습니다. 추가 결제 없이 다시 확인을 누르거나 접수번호로 담당자에게 문의해 주세요.':'일정 또는 결제 확인이 지연되고 있습니다. 다시 확인을 눌러 주세요. 이미 결제했다면 추가 결제하지 않고 담당자에게 문의해 주세요.';
      support(true,'진행이 지연되고 있습니다. 새로 신청하거나 추가 결제하지 마시고, 접수번호로 카카오톡 문의해 주세요.');
    }
  }
  function contactField(input,label,required) {
    if (!input || !label) return;
    label.hidden=!required || form.hidden;
    input.disabled=label.hidden;
    input.required=!input.disabled;
    if (input.disabled) input.value='';
  }
  function show(j){
    latest=j;detail.replaceChildren();item('접수·청구번호',j.code);item('결제 항목',j.label || '소셜팩토리 공간대관');item('청구금액',Number(j.amount).toLocaleString('ko-KR')+'원');detail.hidden=false;
    if(j.sellerName)item('판매자',j.sellerName);
    if(j.refund_amount>0)item('환불금액',Number(j.refund_amount).toLocaleString('ko-KR')+'원');
    var paid=j.status==='paid',confirmed=j.booking && j.booking.status==='confirmed',sync=j.sync || {};
    var paidVerifying=paymentIsVerifying(j);
    var hasPayment=paid || paidVerifying || confirmed || ['refunded','partial_refund'].indexOf(j.status)!==-1
      || (j.booking && ['paid','refund_pending','refunded'].indexOf(j.booking.payment_status)!==-1);
    var deadline=deadlineText(j.payment_deadline);
    if(deadline && !hasPayment)item('결제 기한 (한국시간)',deadline);
    var deadlineElapsed=j.payment_deadline_elapsed===true && j.kind==='room' && !hasPayment;
    var terminal=deadlineElapsed || paid || paidVerifying || ['cancelled','replaced','refunded','expired','failed','review','partial_refund','sync_review','sync_conflict','payment_unavailable'].indexOf(j.status)!==-1 || ['review','conflict','released'].indexOf(sync.state)!==-1 || (j.booking && j.booking.status==='payment_review');
    var interrupted=terminal && checkoutRequested;
    if(interrupted)stopCheckout();
    form.hidden=terminal || !(j.can_pay || j.can_start_payment || checkoutRequested);
    cancel.hidden=deadlineElapsed || paidVerifying || !j.can_cancel;
    contactField(booker,bookerField,j.needs_booker_name);
    contactField(phone,phoneField,j.needs_phone);
    if(j.booking){
      item('이용일',j.booking.date);item('예약 인원',j.booking.people+'명');
      item('예약 시간',showTime(j.booking.start_min)+' → '+showTime(j.booking.end_min));
      var selectedOptions=Array.isArray(j.selected_options)?j.selected_options.filter(function(option){return option && typeof option.label==='string';}):[];
      if(selectedOptions.length)item('선택 옵션',selectedOptions.map(function(option){
        var fee=Number(option.fee);
        return option.label+(Number.isFinite(fee) && fee>0?' ('+fee.toLocaleString('ko-KR')+'원 · 청구금액 포함)':' (무료)');
      }).join(' · '));
    }
    if (j.bundle) {
      var bundle=j.bundle, list=document.createElement('ul'), days=document.createElement('dd'), heading=document.createElement('dt');
      item('대관 공간','소셜팩토리 건대 '+bundle.room.slice(1)+'번룸');
      item('이용 인원',bundle.people+'명');
      if(bundle.options.length)item('회차별 옵션',bundle.options.map(function(option){
        return option.label + (option.fee ? ' (+'+Number(option.fee).toLocaleString('ko-KR')+'원)' : ' (무료)');
      }).join(' · '));
      heading.textContent='이용 일정 ('+bundle.sessions.length+'회)';
      list.className='payment-session-list';
      bundle.sessions.forEach(function(session){
        var row=document.createElement('li'), period=document.createElement('span'), amount=document.createElement('span');
        period.textContent=session.date+' '+showTime(session.start_min===undefined?bundle.start_min:session.start_min)+'–'+showTime(session.end_min===undefined?bundle.end_min:session.end_min);
        amount.textContent=Number(session.amount).toLocaleString('ko-KR')+'원';
        row.append(period,amount);list.append(row);
      });
      days.append(list);detail.append(heading,days);
    }
    if(paid && j.bundle){
      var bundleConfirmed=j.confirmation_state==='confirmed';
      title.textContent=bundleConfirmed?'모든 일정의 예약이 확정되었습니다':'일괄 결제가 확인되었습니다';
      message.textContent=bundleConfirmed?'아래 일정으로 예약되었습니다. 예약 확정 알림톡과 예약 상세에서 이용 내용을 확인해 주세요.':j.confirmation_state==='review'?'담당자가 예약 일정을 확인하고 있습니다. 추가 결제 없이 아래 청구번호로 문의해 주세요.':'회차별 예약을 등록하고 모든 일정을 확보하고 있습니다. 완료되면 예약 확정 알림톡을 보내 드립니다.';
      if(!bundleConfirmed && j.confirmation_state!=='review')poll();
    }else if(paid && (j.kind==='office' || confirmed)){
      title.textContent=j.kind==='room'?'예약이 확정되었습니다':'결제가 확인되었습니다';
      message.textContent=j.kind==='room'?'예약하신 시간에 이용해 주세요. 입실과 이용 안내는 담당자가 전달해 드립니다.':'독립사무실 이용료 결제가 확인되었습니다. 상담한 입주 조건과 이용 안내를 확인해 주세요.';
    }else if(paidVerifying){
      title.textContent='결제가 확인되었습니다. 최종 일정을 확인하고 있습니다';message.textContent='스페이스클라우드의 최신 일정을 확인한 뒤 예약 확정을 안내합니다. 추가 결제 없이 잠시 기다려 주세요.';poll();
    }else if(j.status==='releasing' || sync.state==='releasing'){
      title.textContent='예약 신청 취소를 처리하고 있습니다';message.textContent=sync.message || '결제 내역을 확인하고 확보했던 시간을 해제하고 있습니다. 완료될 때까지 잠시 기다려 주세요.';poll();
    }else if(j.status==='expired'){
      title.textContent=j.bundle?'첫 이용시간이 지나 결제 링크가 만료되었습니다':'예약 신청의 결제 기한이 지났습니다';message.textContent=reissueMessage;
    }else if(j.status==='replaced'){
      title.textContent='이전 결제 링크가 교체되었습니다';message.textContent='담당자가 안내한 새 결제 링크를 이용해 주세요. 새 링크가 없다면 '+reissueMessage;
    }else if(j.status==='cancelled' || j.status==='refunded'){
      title.textContent=j.status==='refunded'?'결제 취소가 확인되었습니다':'예약·결제요청이 취소되었습니다';message.textContent='변경이나 재예약은 담당자에게 문의해 주세요. 환불 입금 시점은 결제수단에 따라 다를 수 있습니다.';
    }else if(j.status==='sync_conflict' || sync.state==='conflict'){
      title.textContent='선택한 시간에 다른 예약이 있습니다';message.textContent=sync.message || '결제는 진행할 수 없습니다. 다른 일정을 선택하거나 담당자에게 문의해 주세요.';
    }else if(j.status==='sync_review' || sync.state==='review'){
      title.textContent='담당자가 예약 일정을 확인하고 있습니다';message.textContent=sync.message || '일정 확보 여부를 확인하고 있습니다. 추가 신청이나 결제 없이 접수번호로 문의해 주세요.';
    }else if(j.status==='partial_refund' && confirmed){
      title.textContent='부분환불이 처리되었습니다';message.textContent='아래 일정의 예약은 유지됩니다. 실제 환급 시점은 결제수단에 따라 다를 수 있습니다.';
    }else if(j.status==='review' || j.status==='partial_refund' || (j.booking && j.booking.status==='payment_review')){
      title.textContent='담당자가 결제 상태를 확인하고 있습니다';message.textContent='추가 결제 없이 담당자에게 접수번호를 알려 주세요.';
    }else if(j.status==='failed'){
      title.textContent='결제요청을 만들지 못했습니다';message.textContent='결제요청 처리와 일정 해제 상태를 확인해야 합니다. '+reissueMessage;
    }else if(j.status==='payment_unavailable'){
      title.textContent='현재 결제 링크를 열 수 없습니다';message.textContent='담당자가 기존 청구 상태를 확인해야 합니다. 새로 신청하거나 추가 결제하지 마시고, 접수번호로 카카오톡 문의해 주세요.';
    }else if(deadlineElapsed){
      title.textContent='결제 기한이 지났습니다';message.textContent='기존 결제 링크로는 현재 결제를 진행할 수 없습니다. '+reissueMessage;
    }else if(j.status==='payment_preparing'){
      title.textContent='결제 링크를 준비하고 있습니다';
      message.textContent=j.can_prepare_payment && !checkoutRequested
        ?'예약 시간을 확보했습니다. 아래 예약 내용을 확인한 뒤 페이앱으로 결제하기를 눌러 주세요.'
        :'예약 시간을 확보했습니다. 페이앱 결제 링크를 준비하고 있으니 잠시 기다려 주세요. 진행이 멈추면 새로 신청하지 마시고 카카오톡으로 문의해 주세요.';poll();
    }else if(j.status==='sync_pending' || ['pending','blocking','verifying'].indexOf(sync.state)!==-1){
      title.textContent='스페이스클라우드 일정을 확인하고 있습니다';message.textContent=sync.message || '신청한 시간을 다른 예약 채널에서도 확보한 뒤 결제할 수 있습니다. 잠시 기다려 주세요.';poll();
    }else{
      title.textContent=checkoutRequested?'결제 직전 일정을 다시 확인하고 있습니다':(j.can_pay || j.can_start_payment)?'예약·청구 내용을 확인해 주세요':paid?'예약 확정을 확인하고 있습니다':'결제 완료 확인을 기다리고 있습니다';
      message.textContent=checkoutRequested?'스페이스클라우드의 최신 일정을 확인한 뒤 페이앱으로 연결합니다.':(j.can_pay || j.can_start_payment)?'아래 내용과 조건을 확인한 뒤 페이앱으로 결제해 주세요. 이미 결제했다면 다시 확인을 눌러 주세요.':'결제 결과가 반영되는 데 시간이 걸릴 수 있습니다. 이미 결제했다면 다시 결제하지 않고 잠시 후 확인해 주세요.';
      if(j.bundle && !checkoutRequested && (j.can_pay || j.can_start_payment))message.textContent='아래 일정과 요금을 확인해 주세요. 페이앱으로 이동하기 직전에 예약 가능 여부를 다시 확인합니다. 결제 후 예약 확정은 담당자가 안내합니다.';
      if(!j.can_pay && (checkoutRequested || !j.can_start_payment))poll();
    }
    var complete=(paid && (j.kind==='office' || confirmed || (j.bundle && j.confirmation_state==='confirmed')))
      || j.status==='refunded' || (j.status==='partial_refund' && confirmed);
    var door=document.getElementById('payment-door');
    if(door){door.hidden=!j.door_key;if(j.door_key)document.getElementById('payment-door-link').href='/door?k='+encodeURIComponent(j.door_key);}
    var needsHelp=!complete && (terminal || !(j.can_pay || j.can_start_payment) || checkoutRequested || j.status==='releasing' || sync.state==='releasing');
    support(needsHelp,hasPayment?'결제는 확인되었습니다. 추가 결제 없이 상태를 다시 확인하거나, 접수번호로 카카오톡 문의해 주세요.':undefined);
    if(interrupted)feedback.textContent=message.textContent;
    controls();
  }
  function openPayment(){
    if(checking || posting || cancelling)return Promise.resolve();
    if(!agree.checked){stopCheckout();return Promise.resolve();}
    if(booker && !booker.disabled && !booker.value.trim()){
      stopCheckout('예약자 이름을 입력해 주세요.');booker.focus();return Promise.resolve();
    }
    if(phone && !phone.disabled && !/^01[016789]\d{7,8}$/.test(phone.value.replace(/\D/g,''))){
      stopCheckout('결제자 휴대폰 번호를 확인해 주세요.');phone.focus();return Promise.resolve();
    }
    var generation=pageGeneration,preparingInvoice=latest && latest.can_prepare_payment===true,refreshStatus=false;
    clearTimeout(timer);recoveryMessage='';posting=true;checkoutRequested=true;controls();
    pay.textContent='페이앱 연결 확인 중…';
    feedback.textContent='결제 가능 상태를 확인하고 있습니다.';
    return request('/api/booking/payment-status',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:code,t:token,consent:agree.checked,...(booker && !booker.disabled ? {name:booker.value.trim()} : {}),...(phone && !phone.disabled ? {phone:phone.value} : {})})}).then(function(j){
      if(generation!==pageGeneration || !checkoutRequested || !agree.checked)return;
      if(j.pending){
        preparingInvoice=preparingInvoice || j.preparing_payment===true;
        waitingForInvoice=preparingInvoice;
        title.textContent=preparingInvoice?'결제 링크를 준비하고 있습니다':'결제 직전 일정을 다시 확인하고 있습니다';
        message.textContent=j.message || '스페이스클라우드 최신 일정을 확인하고 있습니다.';
        pay.textContent=preparingInvoice?'결제 링크 준비 중…':'예약 시간 확인 중…';
        feedback.textContent=preparingInvoice?'이 화면을 열어 두세요. 결제 링크가 준비되면 최신 일정을 확인한 뒤 페이앱으로 이동합니다.':'이 화면을 열어 두세요. 시간 확인이 끝나면 페이앱으로 이동합니다.';
        support(true,'최신 예약 시간을 확인하고 있습니다. 진행이 멈추면 새로 신청하지 마시고 접수번호로 카카오톡 문의해 주세요.');
        poll();return;
      }
      var u=new URL(j.url);
      if(u.protocol!=='https:' || !(u.hostname==='payapp.kr' || u.hostname.endsWith('.payapp.kr')) || u.username || u.password)throw new Error();
      contactField(booker,bookerField,false);
      contactField(phone,phoneField,false);
      pay.textContent='페이앱으로 이동 중…';
      feedback.textContent='화면이 이동하지 않으면 아래 링크를 눌러 주세요.';
      support(true,'결제창이 열리지 않으면 아래의 결제창 직접 열기를 이용해 주세요. 계속 열리지 않거나 이미 결제했다면 추가 결제 없이 카카오톡 문의해 주세요.');
      fallback.href=u.href;
      fallback.hidden=false;
      handoffTimer=setTimeout(function(){stopCheckout('결제 버튼을 누르면 최신 일정을 확인하고 다시 연결합니다.');},15000);
      try{location.assign(u.href);}catch(e){/* Keep the verified link available for a direct tap. */}
    }).catch(function(e){
      if(generation!==pageGeneration)return;
      if(retryable(e) || e.httpStatus===409){
        refreshStatus=true;
        recoveryMessage=e.paymentMessage || '페이앱 결제 연결 결과를 확인하지 못했습니다. 이미 결제했다면 다시 결제하지 마세요.';
        stopCheckout();
        form.hidden=true;cancel.hidden=true;
        title.textContent='예약·결제 상태를 다시 확인하고 있습니다';
        message.textContent=recoveryMessage;
        support(true);
        return;
      }
      if(!checkoutRequested)return;
      message.textContent=(e.paymentMessage || '결제 연결을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요.')+' 문제가 계속되면 '+reissueMessage;
      stopCheckout(message.textContent);
      support(true);
    }).finally(function(){
      if(generation!==pageGeneration)return;
      posting=false;controls();
      if(refreshStatus)return check();
    });
  }
  function check(){
    if(checking || posting || cancelling)return Promise.resolve();
    clearTimeout(timer);
    if(!code || !token){form.hidden=true;cancel.hidden=true;title.textContent='확인 링크가 필요합니다';message.textContent='예약 신청 후 받은 진행 상태 링크로 다시 접속하거나 카카오톡으로 기존 예약을 문의해 주세요.';support(true);controls();return Promise.resolve();}
    var generation=pageGeneration;
    checking=true;controls();
    return request('/api/booking/payment-status?code='+encodeURIComponent(code)+'&t='+encodeURIComponent(token)).then(function(j){
      if(generation!==pageGeneration)return;
      if(!checkoutRequested)feedback.textContent='';
      show(j);
      statusFailures=0;
      if(recoveryMessage){
        if(!form.hidden){
          feedback.textContent=recoveryMessage;
          support(true);
        }
        recoveryMessage='';
      }
      // A newly issued invoice gets one continuation through the server's checkout check.
      // Subsequent pending responses wait for a fresh calendar receipt.
      var invoiceReady=checkoutContinuations===0 && waitingForInvoice && j.can_start_payment && !j.can_prepare_payment;
      if(checkoutRequested && (j.can_pay || invoiceReady) && !j.needs_phone && !j.needs_booker_name && agree.checked){
        if(checkoutContinuations<2)return true;
        clearTimeout(timer);
        stopCheckout('결제 연결을 마치지 못했습니다. 아래에서 다시 시도하거나 카카오톡으로 문의해 주세요.');
        show(j);
        support(true);
      }
    }).catch(function(e){
      if(generation!==pageGeneration)return;
      var verifying=paymentIsVerifying(latest);
      form.hidden=true;cancel.hidden=true;
      if(retryable(e) && statusFailures<statusRetryDelays.length){
        if(!latest)title.textContent='예약·결제 상태를 확인하고 있습니다';
        message.textContent=verifying
          ?'결제는 확인되었습니다. 서버 연결이 지연되어 최종 일정을 다시 확인하고 있습니다.'
          :'서버 연결이 지연되어 예약·결제 상태를 다시 확인하고 있습니다. 이미 결제했다면 추가 결제 없이 기다려 주세요.';
        support(true);
        timer=setTimeout(check,statusRetryDelays[statusFailures++]);
        return;
      }
      title.textContent=verifying?'결제는 확인되었습니다. 최종 일정 확인이 지연되고 있습니다':'예약·결제 상태를 확인하지 못했습니다';
      message.textContent=verifying
        ?'추가 결제 없이 상태를 다시 확인하거나, 접수번호로 카카오톡에 문의해 주세요.'
        :(e.paymentMessage || '서버 연결을 확인하고 잠시 후 다시 시도해 주세요.')+' 이미 결제했다면 추가 결제 없이 다시 확인해 주세요.';
      if(checkoutRequested)stopCheckout(message.textContent);
      support(true);
    }).finally(function(){if(generation===pageGeneration){checking=false;controls();}}).then(function(continueCheckout){
      if(generation!==pageGeneration || !continueCheckout || !checkoutRequested || !agree.checked)return;
      checkoutContinuations++;
      waitingForInvoice=false;
      return openPayment();
    });
  }
  form.addEventListener('submit',function(e){e.preventDefault();if(form.hidden || checking || posting || cancelling || checkoutRequested || !form.reportValidity())return;polls=0;openPayment();});
  agree.addEventListener('change',function(){if(!agree.checked)stopCheckout();});
  cancel.addEventListener('click',function(){
    if(cancel.hidden || checking || cancelling || posting || !latest || !latest.can_cancel)return;
    if(!window.confirm('예약 신청을 취소할까요? 결제 내역과 확보한 시간의 해제를 확인한 뒤 처리됩니다.'))return;
    clearTimeout(timer);cancelling=true;stopCheckout();var queued=false,generation=pageGeneration;
    request('/api/booking/cancel',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code:code,t:token})}).then(function(j){if(generation!==pageGeneration)return;queued=true;polls=0;message.textContent=j.message || '예약 신청 취소를 처리하고 있습니다.';}).catch(function(e){if(generation!==pageGeneration)return;message.textContent=e.paymentMessage || '취소 결과를 확인하지 못했습니다. 다시 확인하거나 담당자에게 문의해 주세요.';support(true);}).finally(function(){if(generation!==pageGeneration)return;cancelling=false;controls();if(queued)check();});
  });
  button.addEventListener('click',function(){if(!fallback.hidden)stopCheckout();polls=0;statusFailures=0;check();});check();
  if(copyCode)copyCode.addEventListener('click',function(){
    if(!receipt)return;
    function failed(){if(copyFeedback)copyFeedback.textContent='복사하지 못했습니다. 위 접수·청구번호를 직접 복사해 주세요: '+receipt;}
    if(typeof navigator==='undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText!=='function'){failed();return;}
    Promise.resolve().then(function(){return navigator.clipboard.writeText(receipt);}).then(function(){if(copyFeedback)copyFeedback.textContent='접수번호만 복사했습니다. 카카오톡 채팅창에 직접 붙여 넣어 주세요.';},failed);
  });
  if(typeof window.addEventListener==='function') {
    window.addEventListener('pagehide',function(){pageGeneration++;clearTimeout(timer);stopCheckout();});
    window.addEventListener('pageshow',function(event){
      if(!event.persisted)return;
      pageGeneration++;checking=false;posting=false;cancelling=false;clearTimeout(timer);stopCheckout();
      form.hidden=true;cancel.hidden=true;polls=0;statusFailures=0;recoveryMessage='';check();
    });
  }
})();
