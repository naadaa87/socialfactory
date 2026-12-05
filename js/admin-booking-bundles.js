(function () {
  'use strict';

  var admin = window.SF_ADMIN;
  if (!admin) return;
  var $ = admin.$;
  var form = $('#bundle-invoice-form');
  if (!form) return;
  var dates = $('#bundle-dates'), add = $('#bundle-add-date'), check = $('#bundle-preview'), issue = $('#bundle-issue');
  var inquiry = form.elements.inquiry_id;
  var result = $('#bundle-result'), message = $('#bundle-message'), history = $('#bundle-history');
  var endpoint = '/api/admin/booking-bundles', quote, quotedSchedule, busy = false, issued = false;
  var historyRows = [];
  var confirmations = {awaiting_payment:'결제 대기',paid:'결제 완료 · 예약 등록 대기',registering:'예약 등록 중',sync_pending:'결제 완료 · 일정 확보 중',confirmed:'결제 완료 · 예약 확정',review:'결제 완료 · 일정 확인 필요',refunded:'환불 완료 · 예약 취소'};
  var notices = {queued:'발송 대기',sending:'전송 중',accepted:'발송사 접수',failed:'접수 실패',unknown:'전송 결과 확인 필요',skipped:'발송 종료',test:'시험 요청'};
  var confirmationErrors = {BUNDLE_CALENDAR_UNAVAILABLE:'외부 일정 조회가 지연되어 자동으로 다시 확인합니다.',BUNDLE_CONFLICT:'일부 날짜가 기존 예약과 겹칩니다. 해당 일정을 확인해 주세요.',BUNDLE_PAST:'이미 시작한 일정이 있어 등록 내역을 확인해야 합니다.',BUNDLE_REGISTRATION:'일정 충돌 또는 등록 상태를 확인해 주세요.',BUNDLE_SESSION_REVIEW:'등록된 회차의 일정과 결제 연결을 확인해 주세요.','sync-disabled':'외부 일정 연동 설정을 확인해 주세요.','hold-review':'시간 확보 결과를 확인해 주세요.','payment-not-settled':'결제·환불 상태를 확인해 주세요.'};
  var availability = {
    available:'예약 가능', admin_conflict:'기존 예약과 겹침', spacecloud_conflict:'스페이스클라우드 예약 불가', unverified:'외부 일정 확인 필요'
  };
  var statuses = {
    awaiting_payer:'결제 대기', requested:'결제 대기', pending:'결제 대기', paid:'결제 완료 · 일정 확인 필요', cancelled:'청구 취소', refunded:'환불 완료',
    partial_refund:'부분환불', refund_pending:'환불 확인 중', review:'페이앱 내역 확인 필요', creating:'발급 결과 확인 중',
    failed:'발급 실패', expired:'링크 만료'
  };
  var today = new Date(Date.now() + 9 * 3600000).toISOString().slice(0,10);
  var maxDate = new Date(Date.parse(today + 'T00:00:00Z') + 365 * 864e5).toISOString().slice(0,10);

  function time(m) {
    return String(Math.floor(m / 60)).padStart(2,'0') + ':' + String(m % 60).padStart(2,'0');
  }
  function options(select, first, last, selected) {
    for (var m = first; m <= last; m += 30) select.add(new Option(time(m), String(m), false, m === selected));
  }
  var minimum = (window.SF_BOOKING_RATES || {}).min_minutes || 60;
  options(form.elements.start_min, 0, 1440 - minimum, 600);
  options(form.elements.end_min, minimum, 1440, 780);

  function controls() {
    check.disabled = busy;
    add.disabled = busy || dates.childElementCount >= 31;
    issue.disabled = busy || issued || !quote || !quote.can_issue;
    inquiry.disabled = busy || issued;
  }

  function reset() {
    quote = null;
    issued = false;
    result.hidden = true;
    inquiry.value = '';
    $('#bundle-created').hidden = true;
    message.textContent = '';
    controls();
  }

  function addDate() {
    var row = document.createElement('div');
    row.className = 'acts';
    var input = document.createElement('input');
    input.type = 'date';
    input.className = 'input';
    input.required = true;
    input.min = today;
    input.max = maxDate;
    var remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'btn btn-light btn-sm';
    remove.textContent = '삭제';
    remove.addEventListener('click', function () {
      if (busy) return;
      row.remove();
      labelDates();
      reset();
    });
    row.append(input, remove);
    dates.append(row);
    labelDates();
    controls();
    return input;
  }

  function labelDates() {
    Array.from(dates.children).forEach(function (row, index) {
      var label = '이용일 ' + (index + 1);
      row.firstChild.setAttribute('aria-label',label);
      row.lastChild.setAttribute('aria-label',label + ' 삭제');
      row.lastChild.hidden = dates.childElementCount === 1;
    });
  }

  function schedule() {
    return {
      room:form.elements.room.value,
      dates:Array.from(dates.querySelectorAll('input')).map(function (input) { return input.value; }),
      start_min:Number(form.elements.start_min.value),
      end_min:Number(form.elements.end_min.value),
      people:Number(form.elements.people.value),
      laptop:form.elements.laptop.checked,
      speaker:form.elements.speaker.checked,
      mirror:form.elements.mirror.checked,
      cafe_amount:Number(form.elements.cafe_amount.value)
    };
  }

  function displayPreview(data, scheduleKey) {
    quote = data;
    quotedSchedule = scheduleKey;
    var list = $('#bundle-preview-rows');
    list.replaceChildren();
    data.sessions.forEach(function (session) {
      var row = list.insertRow();
      row.insertCell().textContent = session.date;
      var cell = row.insertCell();
      cell.textContent = availability[session.availability];
      if (session.availability !== 'available') cell.className = 'warn';
      row.insertCell().textContent = admin.won(session.amount);
    });
    $('#bundle-total').textContent = '합계 ' + admin.won(data.total);
    result.hidden = false;
  }

  function showError(error) {
    if (admin.guard(error)) return;
    message.textContent = (error.data && error.data.message) || error.message;
  }

  function update(action) {
    if (busy || !form.reportValidity()) return;
    var payload = schedule();
    var scheduleKey = JSON.stringify(payload);
    if (action === 'issue') {
      if (!quote || !quote.can_issue || issued || scheduleKey !== quotedSchedule) {
        reset();
        message.textContent = '일정이 바뀌었습니다. 예약 가능 여부와 금액을 다시 확인해 주세요.';
        return;
      }
      payload.name = form.elements.name.value.trim();
      if (inquiry.value) payload.inquiry_id = Number(inquiry.value);
      payload.total = quote.total;
    }
    busy = true;
    controls();
    payload.action = action;
    message.textContent = action === 'issue' ? '일정을 다시 확인하고 링크를 만들고 있습니다…' : '날짜별 예약 가능 여부를 확인하고 있습니다…';
    admin.api(endpoint,{ method:'POST', body:payload, timeoutMs:15000 }).then(function (response) {
      if (JSON.stringify(schedule()) === scheduleKey) displayPreview(response.preview,scheduleKey);
      if (action === 'issue') {
        issued = true;
        $('#bundle-open-created').href = response.url;
        $('#bundle-copy-created').dataset.copyPayment = response.url;
        $('#bundle-created').hidden = false;
        message.textContent = '결제 링크가 생성되었습니다. (' + response.code + ')';
        loadHistory();
      } else {
        message.textContent = response.preview.can_issue ? '모든 날짜 예약 가능' : '표에서 확인이 필요한 날짜를 확인해 주세요.';
      }
    }).catch(function (error) {
      if (error.data && error.data.preview && JSON.stringify(schedule()) === scheduleKey) displayPreview(error.data.preview,scheduleKey);
      showError(error);
    }).finally(function () {
      busy = false;
      controls();
    });
  }

  function loadHistory() {
    return admin.api(endpoint).then(function (data) {
      var esc = admin.esc;
      var selectedInquiry = inquiry.value;
      inquiry.replaceChildren(new Option('연결 안 함',''));
      (data.inquiries || []).forEach(function (row) {
        var label = [row.name, row.phone_last4 && '끝번호 '+row.phone_last4,
          row.receipt, row.when_text || row.created_at.slice(0,10)].filter(Boolean).join(' · ');
        inquiry.add(new Option(label, String(row.id), false, String(row.id) === selectedInquiry));
      });
      historyRows = data.results || [];
      history.innerHTML = '<h3>일괄 결제 · 예약 확정 내역</h3>' + (historyRows.map(function (row) {
        var bundle = row.bundle;
        var days = bundle.sessions.map(function (session) { return session.date; }).join(' · ');
        var info = row.code + (row.name ? ' · ' + row.name : '') + ' · ' + admin.won(row.total) + ' · ' + (row.status==='paid' ? confirmations[row.confirmation_state] || statuses.paid : statuses[row.status] || row.status);
        var link = row.url ? '<a class="btn btn-light btn-sm" href="' + esc(row.url) + '" target="_blank" rel="noopener noreferrer">결제 링크 열기</a>'
          + '<button class="btn btn-light btn-sm" type="button" data-copy-payment="' + esc(row.url) + '">링크 복사</button>' : '';
        var cancel = ['awaiting_payer','requested','pending','expired'].includes(row.status)
          ? '<button class="btn btn-light btn-sm" type="button" data-bundle-cancel="' + esc(row.code) + '">미결제 링크 취소</button>' : '';
        var paid = row.status==='paid' && !Number(row.refund_amount), registered = Number(row.registered_sessions || 0), verified = Number(row.verified_sessions || 0);
        var progress = paid ? '<p class="small">예약현황 등록 '+registered+'/'+bundle.sessions.length+'회 · 일정 확보 '+verified+'/'+bundle.sessions.length+'회</p>' : '';
        if(row.notification_state)progress+='<p class="small">고객 예약 확정 알림톡 · 끝번호 '+esc(row.payer_last4 || '확인 필요')+' · '+esc(notices[row.notification_state] || row.notification_state)+'</p>';
        if(row.confirmation_error)progress+='<p class="small warn">'+esc(confirmationErrors[row.confirmation_error] || '처리 상태를 확인해 주세요.')+'</p>';
        var verify = paid && !row.payer_verified ? '<fieldset class="mt" data-bundle-payer="'+esc(row.code)+'"><legend>기존 결제 고객번호 확인</legend><label class="f">페이앱 결제요청번호<input class="input" name="mul_no" value="'+esc(row.mul_no || '')+'" inputmode="numeric"></label><label class="f">페이앱에서 확인한 고객 휴대폰<input class="input" name="phone" type="tel" autocomplete="off"></label><label class="chk"><input type="checkbox" name="payer_verified"> 이 결제 건의 페이앱 구매자 번호와 대조했습니다.</label><button class="btn btn-light btn-sm" type="button" data-bundle-action="verify-payer" data-code="'+esc(row.code)+'">고객번호 저장 · 예약 처리</button></fieldset>' : '';
        var reconcile = paid && row.payer_verified && row.confirmation_state!=='confirmed' ? '<button class="btn btn-primary btn-sm" type="button" data-bundle-action="reconcile" data-code="'+esc(row.code)+'">예약 등록 · 확정 확인</button>' : '';
        var notify = paid && row.confirmation_state==='confirmed' && (!row.notification_state || ['queued','skipped'].includes(row.notification_state)) ? '<button class="btn btn-primary btn-sm" type="button" data-bundle-action="notify-customer" data-code="'+esc(row.code)+'">고객 예약 확정 알림톡 보내기</button>' : '';
        var rename = paid && row.confirmation_state==='confirmed' && registered===bundle.sessions.length
          ? '<form class="mt" data-bundle-rename="'+esc(row.code)+'"><fieldset class="fs"><legend>예약자명 일괄 변경</legend>'
            + '<label class="f">예약자 이름<input class="input" name="reservation_name" maxlength="40" required value="'+esc(row.name || '')+'"></label>'
            + '<div class="acts"><button class="btn btn-light btn-sm" type="submit">예약자명 저장</button></div></fieldset></form>' : '';
        return '<details class="card mt"'+(paid?' open':'')+'><summary>' + esc(info) + admin.optionBadges(bundle) + '</summary><p class="small">'
          + esc(bundle.room.slice(1) + '번룸 · ' + time(bundle.start_min) + '–' + time(bundle.end_min) + ' · ' + bundle.people + '명')
          + '</p><p class="small">' + esc(days) + '</p><p class="small">결제 '+esc(row.paid_at || '대기')+(row.mul_no?' · 페이앱 '+esc(row.mul_no):'')+'</p>'+progress+verify+'<div class="acts">'+reconcile+notify+link+cancel+(registered?'<a class="btn btn-light btn-sm" href="/admin#board">예약현황 보기</a>':'')+'</div>'+rename+'<p class="small" role="status" data-bundle-result="'+esc(row.code)+'"></p></details>';
      }).join('') || '<p class="muted">발급한 일괄 결제 링크가 없습니다.</p>');
    }).catch(function (error) {
      if (!admin.guard(error)) history.textContent = '발급 내역을 불러오지 못했습니다. 새로고침해 주세요.';
    });
  }

  form.elements.room.addEventListener('change', function () {
    var config = window.SF_BOOKING_RATES.rooms[form.elements.room.value];
    if (config) form.elements.people.max = config.max;
    else form.elements.people.removeAttribute('max');
  });
  form.addEventListener('input', function (event) {
    if (!['name','inquiry_id'].includes(event.target.name)) reset();
  });
  form.addEventListener('submit', function (event) { event.preventDefault(); update('preview'); });
  issue.addEventListener('click', function () { update('issue'); });
  add.addEventListener('click', function () { reset(); addDate().focus(); });
  history.addEventListener('submit', function (event) {
    var editor = event.target.closest('[data-bundle-rename]');
    if (!editor) return;
    event.preventDefault();
    var button = editor.querySelector('[type="submit"]');
    if (button.disabled) return;
    var code = editor.dataset.bundleRename, name = editor.elements.reservation_name.value.trim();
    var note = editor.parentElement.querySelector('[data-bundle-result]');
    if (!name) { note.textContent = '예약자 이름을 입력해 주세요.'; return; }
    button.disabled = true;
    note.textContent = '연결된 예약의 이름을 저장하고 있습니다.';
    admin.api(endpoint,{method:'POST',body:{action:'rename',code:code,name:name},timeoutMs:12000})
      .then(function(response){admin.toast(response.message);return loadHistory();})
      .catch(function(error){if(!admin.guard(error))note.textContent=error.data && error.data.message || error.message;})
      .finally(function(){button.disabled=false;});
  });
  history.addEventListener('click', function (event) {
    var actionButton = event.target.closest('[data-bundle-action]');
    if(actionButton) {
      var action=actionButton.dataset.bundleAction,code=actionButton.dataset.code,payload={action:action,code:code};
      var note=Array.from(history.querySelectorAll('[data-bundle-result]')).find(function(node){return node.dataset.bundleResult===code;});
      if(action==='verify-payer') {
        var fields=Array.from(history.querySelectorAll('[data-bundle-payer]')).find(function(node){return node.dataset.bundlePayer===code;});
        payload.phone=fields.querySelector('[name="phone"]').value.trim();
        payload.mul_no=fields.querySelector('[name="mul_no"]').value.trim();
        payload.payer_verified=fields.querySelector('[name="payer_verified"]').checked;
        if(!/^01\d{8,9}$/.test(payload.phone.replace(/\D/g,'')) || !payload.mul_no || !payload.payer_verified){note.textContent='페이앱 결제요청번호와 고객 휴대폰을 대조한 뒤 체크해 주세요.';return;}
      }
      actionButton.disabled=true;note.textContent=action==='notify-customer'?'고객 알림톡 발송 결과를 확인하고 있습니다.':'결제와 회차별 예약 상태를 확인하고 있습니다.';
      admin.api(endpoint,{method:'POST',body:payload,timeoutMs:30000}).then(function(response){
        if(action==='verify-payer')return admin.api(endpoint,{method:'POST',body:{action:'reconcile',code:code},timeoutMs:30000});
        return response;
      }).then(function(response){admin.toast(response.message || '처리 결과를 일괄 결제 내역에서 확인해 주세요.');return loadHistory();})
        .catch(function(error){if(!admin.guard(error))note.textContent=error.data && error.data.message || error.message;})
        .finally(function(){actionButton.disabled=false;});
      return;
    }
    var button = event.target.closest('[data-bundle-cancel]');
    if (!button || !window.confirm('이 미결제 링크를 취소할까요?')) return;
    button.disabled = true;
    admin.api(endpoint,{ method:'POST', body:{ action:'cancel', code:button.dataset.bundleCancel } })
      .then(loadHistory).catch(showError).finally(function () { button.disabled = false; });
  });
  var loadBooking = admin.LOAD.booking;
  admin.LOAD.booking = function () {
    loadBooking();
    return loadHistory();
  };
  $('#booking-admin-reload').addEventListener('click',loadHistory);
  addDate();
})();
