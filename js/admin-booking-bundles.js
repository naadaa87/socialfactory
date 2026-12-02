(function () {
  'use strict';

  var admin = window.SF_ADMIN;
  if (!admin) return;
  var $ = admin.$;
  var form = $('#bundle-invoice-form');
  if (!form) return;
  var dates = $('#bundle-dates'), add = $('#bundle-add-date'), check = $('#bundle-preview'), issue = $('#bundle-issue');
  var result = $('#bundle-result'), message = $('#bundle-message'), history = $('#bundle-history');
  var endpoint = '/api/admin/booking-bundles', quote, quotedSchedule, busy = false, issued = false;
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
  options(form.elements.start_min, 0, 1320, 600);
  options(form.elements.end_min, 120, 1440, 780);

  function controls() {
    check.disabled = busy;
    add.disabled = busy || dates.childElementCount >= 31;
    issue.disabled = busy || issued || !quote || !quote.can_issue;
  }

  function reset() {
    quote = null;
    issued = false;
    result.hidden = true;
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
      history.innerHTML = '<h3>발급 내역</h3>' + (data.results.map(function (row) {
        var bundle = row.bundle;
        var days = bundle.sessions.map(function (session) { return session.date; }).join(' · ');
        var info = row.code + (row.name ? ' · ' + row.name : '') + ' · ' + admin.won(row.total) + ' · ' + (statuses[row.status] || row.status);
        var link = row.url ? '<a class="btn btn-light btn-sm" href="' + esc(row.url) + '" target="_blank" rel="noopener noreferrer">결제 링크 열기</a>'
          + '<button class="btn btn-light btn-sm" type="button" data-copy-payment="' + esc(row.url) + '">링크 복사</button>' : '';
        var cancel = ['awaiting_payer','requested','pending','expired'].includes(row.status)
          ? '<button class="btn btn-light btn-sm" type="button" data-bundle-cancel="' + esc(row.code) + '">미결제 링크 취소</button>' : '';
        return '<details class="mt"><summary>' + esc(info) + '</summary><p class="small">'
          + esc(bundle.room.slice(1) + '번룸 · ' + time(bundle.start_min) + '–' + time(bundle.end_min) + ' · ' + bundle.people + '명' + (bundle.options.length ? ' · ' + bundle.options.map(function(option) { return option.label; }).join(', ') : ''))
          + '</p><p class="small">' + esc(days) + '</p><div class="acts">' + link + cancel + '</div></details>';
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
    if (event.target.name !== 'name') reset();
  });
  form.addEventListener('submit', function (event) { event.preventDefault(); update('preview'); });
  issue.addEventListener('click', function () { update('issue'); });
  add.addEventListener('click', function () { reset(); addDate().focus(); });
  history.addEventListener('click', function (event) {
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
