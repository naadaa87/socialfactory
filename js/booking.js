/* 소셜팩토리 — 공간대관 신청과 일정 확인. 예약 확정은 결제 통보 후 진행합니다. */
(function () {
  "use strict";
  var pad = function (n) { return String(n).padStart(2, "0"); };
  var dateIsReal = function (s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s; };
  var addDays = function (s, n) { return new Date(Date.parse(s + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10); };
  var kstNow = function () { var d = new Date(Date.now() + 9 * 3600000); return { date: d.toISOString().slice(0, 10), minute: d.getUTCHours() * 60 + d.getUTCMinutes() }; };
  var hm = function (n) { var d = Math.floor(n / 1440), m = ((n % 1440) + 1440) % 1440; return (d === 1 ? "다음 날 " : d === -1 ? "전날 " : d ? d + "일 뒤 " : "") + pad(Math.floor(m / 60)) + ":" + pad(m % 60); };
  var duration = function (minutes) { var hours = Math.floor(minutes / 60), rest = minutes % 60; return (hours ? hours + "시간" : "") + (rest ? (hours ? " " : "") + rest + "분" : ""); };
  var overlaps = function (s, e, blocked) { return blocked.some(function (b) { return s < b.end_min && b.start_min < e; }); };
  var money = function (v) { return Math.round(v).toLocaleString("ko-KR") + "원"; };
  var DOW = ["일", "월", "화", "수", "목", "금", "토"];
  var md = function (date) { var d = new Date(date + "T00:00:00Z"); return (d.getUTCMonth() + 1) + "월 " + d.getUTCDate() + "일 (" + DOW[d.getUTCDay()] + ")"; };
  var dateTime = function (date, minute) { return addDays(date, Math.floor(minute / 1440)).replace(/-/g, ".") + " " + hm(minute % 1440); };
  var quote = function (pricing, room, date, start, end) {
    if (!dateIsReal(date) || !pricing.rooms || !pricing.rooms[room] || !Number.isFinite(start) || !Number.isFinite(end) || end <= start || start % 30 || end % 30) return null;
    var hol = pricing.holidays || [], rates = pricing.rooms[room], total = 0;
    var isHol = function (day) { var dow = new Date(day + "T00:00:00Z").getUTCDay(); return dow === 0 || dow === 6 || hol.indexOf(day) !== -1; };
    for (var t = start; t < end; t += 30) {
      var day = addDays(date, Math.floor(t / 1440)), hour = (t % 1440) / 60, key;
      if (hour >= 7) key = (isHol(day) ? "hd" : "wd") + (hour < 12 ? "Early" : "Std");
      else key = isHol(addDays(day, -1)) && isHol(day) ? "hdEarly" : "wdEarly";
      if (!Number.isFinite(+rates[key]) || +rates[key] < 0) return null;
      total += +rates[key] / 2;
    }
    return Math.round(total);
  };
  var root = document.querySelector("[data-booking-app]");
  if (!root) return;
  var $ = function (s) { return root.querySelector(s); }, $$ = function (s) { return Array.prototype.slice.call(root.querySelectorAll(s)); };
  var form = $("[data-booking-form]"), fields = form.elements, cfg = window.SF_CONFIG || {};
  var pricing = window.SF_BOOKING_RATES || cfg.pricing || {};
  var roomNames = { r1: "1번룸", r2: "2번룸", r3: "3번룸", r4: "4번룸", r5: "5번룸" };
  var availability = { ready: false, loading: false, blocked: [], step: 30, holdStep: 30, minimum: pricing.min_minutes || 60, serial: 0, controller: null };
  var busy = false, finished = false, submissionId = null;
  var initialTimePreference = null;
  var retryTimePreference = null;
  var startGrid = $("[data-start-time-grid]"), timeButtons = [];
  var nextGrid = $("[data-next-time-grid]"), nextTimePicker = $("[data-next-time-picker]"), timeGridNote = $("[data-time-grid-note]");
  var inlineTotal = $("[data-inline-total]");
  var submit = $("[data-submit]"), scheduleError = $("[data-schedule-error]"), submitError = $("[data-submit-error]"), phoneError = $("[data-phone-error]");
  var bookingHelp=$("[data-booking-help]"),availabilityContact=$("[data-availability-contact]");
  var availabilityRetry = $("[data-retry-availability]");
  var timeArea = $("[data-time-area]"), earlyToggle = $("[data-early-toggle]"), peopleError = $("[data-people-error]");
  var bar = $("[data-booking-bar]"), showEarly = false;
  var DAWN_END = 420, NOON = 720;
  var bookingClosedMessage = "온라인 예약을 준비 중입니다. 잠시 후 다시 확인하거나 담당자에게 문의해 주세요.";
  var room = function () { return (form.querySelector("[name=room]:checked") || {}).value || "r3"; };
  var hasRoom = function () { return !!form.querySelector("[name=room]:checked"); };
  var capacity = function () { return +((pricing.rooms || {})[room()] || {}).max || { r1: 36, r2: 40, r3: 16, r4: 48, r5: 30 }[room()]; };
  var val = function (key) { return String(fields[key].value || "").trim(); };
  var freeOptionLabels = { microphone: "마이크 대여", mirror: "전신거울 대여" };
  var laptopOption = ((cfg.pricing || {}).options || []).find(function (item) { return item.key === "laptop"; });
  var laptopFee = (laptopOption && +laptopOption.price) || 10000;
  var laptopLabel = "노트북 대여 1대 (" + money(laptopFee) + ")";
  var selectedMinutes = function () { return { start: val("start_min") === "" ? NaN : +val("start_min"), end: val("end_min") === "" ? NaN : +val("end_min") }; };
  var setError = function (node, message) { node.textContent = message || ""; node.hidden = !message; };
  var phoneErrorMessage = "휴대전화번호를 확인해 주세요. 010 번호는 11자리입니다.";
  var setPhoneError = function (message) {
    setError(phoneError, message);
    fields.phone.setAttribute("aria-invalid", message ? "true" : "false");
    fields.phone.setCustomValidity(message || "");
  };
  var validatePhone = function () {
    var raw = val("phone"), digits = raw.replace(/\D/g, "");
    var valid = /^[0-9+()\s-]{9,20}$/.test(raw) && /^(?:010\d{8}|01[16789]\d{7,8})$/.test(digits);
    setPhoneError(valid ? "" : phoneErrorMessage);
    return valid;
  };
  var syncDateBounds = function (now) { fields.date.min = now.date; fields.date.max = addDays(now.date, 365); };
  var pastStartReason = function (start, now) {
    if (val("date") !== now.date) return "";
    if (start <= now.minute) return "지난 시간";
    if (availability.holdStep === 60 && Math.floor(start / 60) * 60 <= now.minute) return "외부 확보 시간 경과";
    return "";
  };
  var externalStartMessage = "스페이스클라우드에서 확보할 시작 시간이 지났습니다. 다음 정시 이후의 시작 시간을 골라 주세요.";
  var startTimeReason = function (start, now) {
    if (!dateIsReal(val("date"))) return "날짜 선택 후";
    if (val("date") < now.date) return "지난 시간";
    if (val("date") > fields.date.max) return "이용 날짜 확인";
    if (availability.loading) return "확인 중";
    if (!availability.ready) return "일정 확인 필요";
    if (availability.open === false) return "예약 준비 중";
    var pastReason = pastStartReason(start, now);
    if (pastReason) return pastReason;
    if (overlaps(start, start + availability.step, availability.blocked)) return "예약 마감";
    if (overlaps(start, start + availability.minimum, availability.blocked)) return duration(availability.minimum) + " 확보 불가";
    return "선택 가능";
  };
  var refreshStartOptions = function (now) {
    syncDateBounds(now);
    Array.prototype.forEach.call(fields.start_min.options, function (item) {
      if (item.value === "") return;
      var reason = startTimeReason(+item.value, now);
      item.bookingReason = reason; item.disabled = reason !== "선택 가능";
      item.textContent = hm(+item.value) + (item.disabled ? " · " + reason : "");
    });
    fields.start_min.disabled = !availability.ready || availability.loading || availability.open === false || !dateIsReal(val("date")) || val("date") < fields.date.min || val("date") > fields.date.max;
    var selected = fields.start_min.selectedOptions[0];
    if (fields.start_min.value !== "" && (!selected || selected.disabled || fields.start_min.disabled)) {
      fields.start_min.value = ""; fields.end_min.value = ""; fields.end_min.disabled = true;
      var reason = selected && selected.bookingReason;
      var message = reason === "외부 확보 시간 경과" ? externalStartMessage
        : reason === "지난 시간" ? "선택한 시작 시간이 지났습니다. 시작·종료 시간을 다시 골라 주세요."
        : "선택한 시작 시간을 현재 이용할 수 없습니다. 시작·종료 시간을 다시 골라 주세요.";
      setError(scheduleError, message);
    }
  };
  var isHoliday = function (day) { var dow = new Date(day + "T00:00:00Z").getUTCDay(); return dow === 0 || dow === 6 || (pricing.holidays || []).indexOf(day) !== -1; };
  var bandLabels = function () {
    var date = val("date"), rates = (pricing.rooms || {})[room()] || {}, labels = { 0: "새벽 00~07시", 420: "오전 07~12시", 720: "오후·저녁 12~24시" };
    if (!dateIsReal(date) || !hasRoom()) return labels;
    var hol = isHoliday(date), keys = { 0: isHoliday(addDays(date, -1)) && hol ? "hdEarly" : "wdEarly", 420: (hol ? "hd" : "wd") + "Early", 720: (hol ? "hd" : "wd") + "Std" };
    Object.keys(labels).forEach(function (key) { if (Number.isFinite(+rates[keys[key]])) labels[key] += " · 시간당 " + money(+rates[keys[key]]); });
    return labels;
  };
  var syncTimeGrid = function () {
    refreshStartOptions(kstNow());
    var s = selectedMinutes(), hasStart = Number.isFinite(s.start), choosingEnd = hasStart && !Number.isFinite(s.end);
    var gridDisabled = busy || finished || fields.start_min.disabled;
    var dateReady = dateIsReal(val("date")) && val("date") >= fields.date.min && val("date") <= fields.date.max;
    if (timeArea) timeArea.hidden = !(hasRoom() && dateReady);
    if (hasStart && s.start < DAWN_END) showEarly = true;
    if (startGrid) startGrid.setAttribute("data-show-early", showEarly ? "true" : "false");
    if (earlyToggle) { earlyToggle.setAttribute("aria-expanded", showEarly ? "true" : "false"); earlyToggle.textContent = showEarly ? "새벽 시간 접기" : "새벽 00:00~07:00도 보기"; }
    var labels = bandLabels();
    var endOptions = new Map(Array.from(fields.end_min.options).map(function (item) { return [+item.value, item]; }));
    var showNextDay = false, hasSameDayEnd = false;
    timeButtons.forEach(function (item) {
      var minute = item.minute, nextDay = !item.startOption;
      var endChoice = hasStart && minute > s.start;
      var endOption = endOptions.get(minute);
      var selected = Number.isFinite(s.start) && (minute === s.start || minute > s.start && minute <= s.end);
      var reason, disabled;
      if (endChoice) {
        disabled = !endOption || endOption.disabled;
        reason = !endOption ? "최소 " + duration(availability.minimum) : disabled ? "예약 마감" : "종료 가능";
        if (!nextDay && !disabled) hasSameDayEnd = true;
      } else {
        disabled = nextDay || item.startOption.disabled;
        reason = nextDay ? "" : item.startOption.bookingReason;
      }
      if (nextDay) {
        item.button.hidden = !(selected || endChoice && endOption && !endOption.disabled);
        if (!item.button.hidden) showNextDay = true;
      }
      item.button.disabled = gridDisabled || disabled;
      var isStart = hasStart && minute === s.start, isEnd = Number.isFinite(s.end) && minute === s.end;
      item.button.className = "booking-time" + (selected ? " is-selected" : "") + (isStart ? " is-start" : "") + (isEnd ? " is-end" : "")
        + (selected && !isStart && !isEnd ? " is-range" : "") + (choosingEnd && endChoice && !item.button.disabled ? " is-end-option" : "")
        + (!selected && reason === "예약 마감" ? " is-full" : "");
      if (item.band !== undefined) item.button.setAttribute("data-band", labels[item.band]);
      item.button.setAttribute("aria-pressed", selected ? "true" : "false");
      var status = selected ? minute === s.start ? "시작" : minute === s.end ? "종료" : "선택됨" : reason;
      item.button.setAttribute("aria-label", hm(minute) + " · " + status + (hasStart && minute === s.start ? " · 다시 누르면 초기화" : ""));
      item.status.textContent = status;
    });
    if (nextTimePicker) {
      nextTimePicker.hidden = !showNextDay;
      if (!showNextDay) nextTimePicker.open = false;
      else if (choosingEnd ? !hasSameDayEnd : s.end >= 1440) nextTimePicker.open = true;
    }
    if (timeGridNote) {
      var hint = choosingEnd ? "이제 끝나는 시간을 눌러 주세요. 시작 시간을 다시 누르면 취소됩니다."
        : Number.isFinite(s.end) ? "다른 시간을 누르면 끝나는 시간만 바뀝니다. 처음부터 다시 고르려면 시작 시간을 한 번 더 누르세요."
        : "시작 시간을 누른 뒤 끝나는 시간을 누르세요.";
      if (timeGridNote.textContent !== hint) timeGridNote.textContent = hint;
    }
  };
  var addTimeButton = function (grid, minute, startOption) {
    var button = document.createElement("button"), label = document.createElement("span"), status = document.createElement("span");
    button.type = "button"; button.value = minute; label.className = "booking-time-label"; label.textContent = hm(minute % 1440); status.className = "booking-time-status";
    button.appendChild(label); button.appendChild(status);
    var band;
    if (startOption) {
      button.setAttribute("data-period", minute < DAWN_END ? "dawn" : minute < NOON ? "morning" : "day");
      if (minute === 0 || minute === DAWN_END || minute === NOON) band = minute;
    }
    button.addEventListener("click", function () {
      syncTimeGrid();
      if (button.disabled || button.hidden) return;
      var s = selectedMinutes();
      if (Number.isFinite(s.start) && minute > s.start) {
        fields.end_min.value = String(minute);
        fields.end_min.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
      setError(scheduleError, "");
      fields.start_min.value = Number.isFinite(s.start) && minute === s.start ? "" : String(minute);
      buildEndTimes("");
    });
    grid.appendChild(button); timeButtons.push({ button: button, minute: minute, startOption: startOption, status: status, band: band });
  };
  var renderTimeGrid = function () {
    if (!startGrid) return;
    startGrid.innerHTML = ""; timeButtons = [];
    Array.prototype.forEach.call(fields.start_min.options, function (item) {
      if (item.value !== "") addTimeButton(startGrid, +item.value, item);
    });
    if (nextGrid) {
      nextGrid.innerHTML = "";
      for (var minute = 1440; minute < 2880; minute += availability.step) addTimeButton(nextGrid, minute);
    }
    syncTimeGrid();
  };
  var biggerRooms = function (people) {
    return Object.keys(roomNames).filter(function (key) { return key !== room() && +(((pricing.rooms || {})[key] || {}).max) >= people; })
      .sort(function (a, b) { return pricing.rooms[a].max - pricing.rooms[b].max; });
  };
  var peopleProblem = function () {
    var raw = val("people");
    if (raw === "") return "";
    if (!/^\d+$/.test(raw) || +raw < 1) return "이용 인원을 숫자로 적어 주세요.";
    if (+raw <= capacity()) return "";
    var bigger = biggerRooms(+raw);
    return roomNames[room()] + "은 최대 " + capacity() + "명입니다. " + (bigger.length ? bigger.slice(0, 2).map(function (key) { return roomNames[key] + "(최대 " + pricing.rooms[key].max + "명)"; }).join(", ") + "으로 바꾸거나 인원을 확인해 주세요." : "여러 방을 함께 쓰는 방법은 카카오톡으로 상담해 드립니다.");
  };
  var setPeopleError = function (message) {
    setError(peopleError, message);
    fields.people.setAttribute("aria-invalid", message ? "true" : "false");
  };
  var syncPeople = function () { setPeopleError(peopleProblem()); };
  var scheduleProblem = function () { return timeProblem() || peopleProblem(); };
  var timeProblem = function () {
    var s = selectedMinutes(), date = val("date"), now = kstNow();
    if (!hasRoom()) return "방을 먼저 골라 주세요.";
    if (availability.open === false) return bookingClosedMessage;
    if (!availability.ready || availability.loading) return "이용 가능한 일정을 먼저 확인해 주세요.";
    if (!dateIsReal(date) || date < now.date) return "이용 날짜를 확인해 주세요.";
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) return "시작 시간과 종료 시간을 골라 주세요.";
    var pastReason = pastStartReason(s.start, now);
    if (pastReason) return pastReason === "외부 확보 시간 경과" ? externalStartMessage : "이미 지난 시간은 신청할 수 없습니다. 시작 시간을 다시 골라 주세요.";
    if (s.start < 0 || s.start >= 1440 || s.start % availability.step || s.end % availability.step || s.end - s.start < availability.minimum || s.end - s.start > 1440) return "최소 " + duration(availability.minimum) + "부터 최대 24시간까지, " + availability.step + "분 단위로 선택해 주세요.";
    if (overlaps(s.start, s.end, availability.blocked)) return "선택하신 시간에 다른 신청 또는 예약이 있습니다. 다른 시간을 골라 주세요.";
    return "";
  };
  var renderSummary = function () {
    syncTimeGrid();
    var s = selectedMinutes(), validTimes = dateIsReal(val("date")) && Number.isFinite(s.start) && Number.isFinite(s.end) && s.end > s.start;
    var roomText = hasRoom() ? roomNames[room()] + " · 최대 " + capacity() + "명" : "방을 골라 주세요";
    var hasDate = dateIsReal(val("date"));
    var whenText = validTimes ? md(val("date")) + " " + hm(s.start) + " ~ " + hm(s.end) : hasDate ? md(val("date")) + " · 시간을 골라 주세요" : "날짜·시간을 골라 주세요";
    $("[data-summary-room]").textContent = roomText;
    $("[data-summary-people]").textContent = val("people") ? val("people") + "명" : "예약 정보에서 입력";
    $("[data-summary-time]").textContent = whenText;
    $("[data-summary-duration]").textContent = validTimes ? duration(s.end - s.start) : "—";
    var amount = validTimes && hasRoom() ? quote(pricing, room(), val("date"), s.start, s.end) : null;
    var payable = amount === null ? null : amount + (fields.laptop.checked ? laptopFee : 0);
    $("[data-summary-options]").textContent = fields.laptop.checked ? laptopLabel : "선택 없음";
    $("[data-summary-amount]").textContent = payable === null ? "—" : money(payable);
    var inlineText = amount !== null ? hm(s.start) + " ~ " + hm(s.end) + " · " + duration(s.end - s.start) + " · 예상 대관료 " + money(amount)
      : Number.isFinite(s.start) ? "시작 " + hm(s.start) + " · 끝나는 시간을 골라 주세요" : "";
    if (inlineTotal.textContent !== inlineText) inlineTotal.textContent = inlineText;
    var problem = scheduleProblem();
    submit.disabled = busy || finished || !!problem;
    var infoDone = val("name") && val("phone") && val("people") && val("purpose");
    var next = !hasRoom() ? ["#booking-room", "방 고르기"] : !hasDate ? ["#booking-when", "날짜 고르기"] : !validTimes ? ["#booking-time", "시간 고르기"]
      : !infoDone ? ["#booking-info", "예약 정보 입력"] : ["#booking-confirm", "확인하고 신청하기"];
    $$("[data-next-step]").forEach(function (link) { link.setAttribute("href", next[0]); if (link.textContent !== next[1]) link.textContent = next[1]; });
    if (bar) {
      var barText = (hasRoom() ? roomNames[room()] : "방 선택 전") + " · " + (validTimes ? md(val("date")).replace(/ \(/, "(") + " " + hm(s.start) + "~" + hm(s.end) : hasDate ? "시간 선택 전" : "날짜 선택 전");
      var barLabel = $("[data-bar-label]"), barAmount = $("[data-bar-amount]");
      if (barLabel.textContent !== barText) barLabel.textContent = barText;
      barAmount.textContent = payable === null ? "예상 결제금액 —" : "예상 " + money(payable);
    }
  };
  var option = function (select, value, label, disabled) { var o = document.createElement("option"); o.value = value; o.textContent = label; o.disabled = !!disabled; select.appendChild(o); return o; };
  var buildEndTimes = function (preferred) {
    var start = +fields.start_min.value, list = fields.end_min;
    var canChooseEnd = availability.ready && availability.open !== false && fields.start_min.value !== ""
      && fields.start_min.selectedOptions[0] && !fields.start_min.selectedOptions[0].disabled;
    list.innerHTML = "";
    option(list, "", canChooseEnd ? "종료 시간을 골라 주세요" : "시작 시간을 먼저 골라 주세요");
    list.disabled = !canChooseEnd;
    if (!canChooseEnd) { renderSummary(); return; }
    for (var end = start + availability.minimum; end <= start + 1440; end += availability.step) {
      var blocked = overlaps(start, end, availability.blocked);
      option(list, end, hm(end) + (blocked ? " · 예약 마감" : ""), blocked);
    }
    var wanted = preferred !== undefined ? String(preferred) : "";
    var found = Array.prototype.find.call(list.options, function (o) { return o.value === wanted && !o.disabled; });
    list.value = found ? wanted : "";
    renderSummary();
  };
  var buildTimes = function (preferredStart, preferredEnd) {
    var list = fields.start_min, now = kstNow(); syncDateBounds(now); list.innerHTML = "";
    option(list, "", availability.ready ? "시작 시간을 골라 주세요" : "일정 확인 후 선택할 수 있습니다");
    list.disabled = !availability.ready || availability.open === false;
    for (var start = 0; start < 1440; start += availability.step) {
      var reason = startTimeReason(start, now), blocked = reason !== "선택 가능";
      var item = option(list, start, hm(start) + (blocked ? " · " + reason : ""), blocked);
      item.bookingReason = reason;
    }
    if (preferredStart !== undefined && Array.prototype.some.call(list.options, function (o) { return o.value === String(preferredStart) && !o.disabled; })) list.value = String(preferredStart);
    renderTimeGrid();
    buildEndTimes(preferredEnd);
  };
  var loadAvailability = async function () {
    var serial = ++availability.serial, date = val("date"), selectedRoom = room(), s = selectedMinutes();
    if (initialTimePreference && (initialTimePreference.room !== selectedRoom || initialTimePreference.date !== date)) initialTimePreference = null;
    if (availability.room !== selectedRoom || availability.date !== date) retryTimePreference = null;
    else if (Number.isFinite(s.start)) retryTimePreference = s;
    availability.room = selectedRoom; availability.date = date;
    if (availability.controller) availability.controller.abort();
    availability.ready = false; availability.loading = false; availability.blocked = [];
    setError(scheduleError, ""); setError(submitError, "");
    $("[data-blocked-times]").textContent = ""; availabilityRetry.hidden = true;
    if(availabilityContact)availabilityContact.hidden=true;
    buildTimes();
    if (!dateIsReal(date) || date < fields.date.min || date > fields.date.max) { $("[data-availability-message]").textContent = date ? "오늘부터 1년 이내의 이용 날짜를 골라 주세요." : hasRoom() ? "달력에서 날짜를 고르면 예약할 수 있는 시간이 바로 나옵니다." : "방과 날짜를 고르면 예약할 수 있는 시간이 바로 나옵니다."; $("[data-availability-panel]").setAttribute("aria-busy", "false"); return; }
    if (!hasRoom()) { $("[data-availability-message]").textContent = "위에서 방을 고르면 이 날짜에 예약할 수 있는 시간을 바로 확인합니다."; $("[data-availability-panel]").setAttribute("aria-busy", "false"); return; }
    availability.loading = true;
    syncTimeGrid();
    $("[data-availability-panel]").setAttribute("aria-busy", "true"); $("[data-availability-message]").textContent = "신청 가능한 시간을 확인하고 있습니다…";
    var controller = new AbortController(); availability.controller = controller;
    var timer = setTimeout(function () { controller.abort(); }, 15000);
    try {
      var response = await fetch("/api/booking/availability?room=" + encodeURIComponent(selectedRoom) + "&date=" + encodeURIComponent(date), { credentials: "same-origin", cache: "no-store", signal: controller.signal });
      var data = await response.json();
      if (serial !== availability.serial) return;
      if (!response.ok || !data.ok || !Array.isArray(data.blocked)) { var failure = new Error("availability"); failure.bookingMessage = data.message || "일정을 불러오지 못했습니다. 잠시 후 다시 확인해 주세요."; throw failure; }
      availability.blocked = data.blocked.filter(function (b) { return Number.isFinite(+b.start_min) && Number.isFinite(+b.end_min) && +b.end_min > +b.start_min; }).map(function (b) { return { start_min: +b.start_min, end_min: +b.end_min }; });
      availability.step = data.step_minutes === 60 ? 60 : 30;
      availability.holdStep = data.hold_step_minutes === 60 ? 60 : 30;
      if (Number.isInteger(data.min_minutes) && data.min_minutes >= 60 && data.min_minutes <= 1440 && data.min_minutes % availability.step === 0) availability.minimum = data.min_minutes;
      $("[data-time-step]").textContent = "최소 " + duration(availability.minimum) + " · " + (availability.step === 60 ? "1시간" : "30분") + " 단위 · 1회 최대 24시간. 준비와 정리 시간까지 포함해 선택해 주세요. 모든 시간은 한국 시간 기준입니다.";
      availability.ready = true; availability.loading = false; availability.open = data.booking_open !== false;
      if (!availability.open) {
        $("[data-availability-message]").textContent = bookingClosedMessage;
        availabilityRetry.hidden = false;
        if (availabilityContact) availabilityContact.hidden = false;
        buildTimes();
        return;
      }
      $("[data-availability-message]").textContent = (data.external && data.external.message) || data.message || "신청 가능한 시간입니다. 외부 예약을 포함한 최종 일정은 운영자가 확인합니다.";
      var blockedNode = $("[data-blocked-times]");
      availability.blocked.forEach(function (b) { if (b.end_min <= 0 || b.start_min >= 2880) return; var tag = document.createElement("span"); tag.textContent = hm(Math.max(0, b.start_min)) + "–" + hm(Math.min(2880, b.end_min)) + " 신청 불가"; blockedNode.appendChild(tag); });
      if (initialTimePreference && initialTimePreference.room === room() && initialTimePreference.date === val("date")) {
        var preference = initialTimePreference; initialTimePreference = null;
        var validPreference = Number.isInteger(preference.start) && Number.isInteger(preference.end)
          && preference.start >= 0 && preference.start < 1440 && preference.start % availability.step === 0 && preference.end % availability.step === 0
          && preference.end - preference.start >= availability.minimum && preference.end - preference.start <= 1440;
        if (validPreference) buildTimes(preference.start, preference.end);
        if (!validPreference || val("start_min") !== String(preference.start) || val("end_min") !== String(preference.end)) {
          buildTimes();
          setError(scheduleError, "요금 계산기에서 고른 시간은 현재 예약할 수 없거나 이용 기준에 맞지 않습니다. 시작·종료 시간을 다시 선택해 주세요.");
        }
      } else if (retryTimePreference) {
        var previous = retryTimePreference;
        buildTimes(previous.start, previous.end);
        if (val("start_min") !== String(previous.start)) {
          setError(scheduleError, "선택한 시작 시간을 현재 이용할 수 없습니다. 시작·종료 시간을 다시 골라 주세요.");
        } else if (Number.isFinite(previous.end) && val("end_min") !== String(previous.end)) {
          setError(scheduleError, "선택한 종료 시간을 현재 이용할 수 없습니다. 종료 시간을 다시 골라 주세요.");
        }
      } else buildTimes();
      retryTimePreference = null;
      syncPeople();
    } catch (error) {
      if (serial !== availability.serial) return;
      availability.loading = false; availability.ready = false;
      $("[data-availability-message]").textContent = error.name === "AbortError" ? "일정 확인이 지연되고 있습니다. 다시 확인하거나 문의해 주세요." : error.bookingMessage || "일정을 확인할 수 없습니다. 잠시 후 다시 확인하거나 문의해 주세요.";
      availabilityRetry.hidden = false;
      if(availabilityContact)availabilityContact.hidden=false;
      buildTimes();
    } finally { clearTimeout(timer); if (serial === availability.serial) { availability.loading = false; $("[data-availability-panel]").setAttribute("aria-busy", "false"); renderSummary(); } }
  };
  var syncRoom = function () {
    fields.people.max = capacity();
    $("[data-capacity-note]").textContent = hasRoom() ? roomNames[room()] + " 최대 " + capacity() + "명 · 인원 추가요금 없음" : "방마다 최대 인원이 다릅니다 · 인원 추가요금 없음";
    if (val("people")) syncPeople();
    loadAvailability();
  };
  var receiptCheck = $("[data-check-booking-receipt]");
  var receiptIdPattern = /^receipt-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  var requestId = function () { return window.crypto && window.crypto.randomUUID ? "receipt-" + window.crypto.randomUUID() : "booking-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 15); };
  var rememberReceipt = function (id) {
    if (!window.history) return;
    try { window.history.replaceState(Object.assign({}, window.history.state, { bookingReceiptId: id }), ""); } catch { /* Keep the identifier in this page if history is unavailable. */ }
  };
  var requestPayload = function () {
    var s = selectedMinutes();
    return { room: room(), date: val("date"), start_min: s.start, end_min: s.end, people: +val("people"), name: val("name"), phone: val("phone"), company: val("company"), email: val("email"), purpose: val("purpose"), purpose_detail: val("purpose_detail"), requests: val("requests"), laptop: fields.laptop.checked, consent: fields.consent.checked && fields.conditions.checked, website: val("website") };
  };
  var showSuccess = function (data, payload, recovered) {
    finished = true; form.hidden = true; if (bar) bar.hidden = true;
    var success = $("[data-booking-success]"); success.hidden = false;
    $("[data-receipt]").textContent = "접수번호 " + data.code;
    var summary = $("[data-success-summary]"); summary.textContent = "";
    var automatic = !!data.status_url;
    var rows = [["공간", roomNames[payload.room]], ["일시", dateTime(payload.date, payload.start_min) + " ~ " + dateTime(payload.date, payload.end_min)], ["인원", payload.people + "명"], ["예상 결제금액", Number.isFinite(+data.amount) ? money(+data.amount) + " · 추가 요청 별도" : "확인 후 안내"]];
    if (!recovered) rows.push(["접수 상태", automatic ? "스페이스클라우드 일정 확인 중" : "운영자 확인 대기"]);
    var pastOptions = (payload.options || []).filter(function (id) { return Object.hasOwn(freeOptionLabels, id); });
    if (pastOptions.length) rows.splice(3, 0, ["무료 옵션", pastOptions.map(function (id) { return freeOptionLabels[id] + "(무료)"; }).join(" · ")]);
    if (payload.laptop || (payload.options || []).indexOf("laptop") !== -1) rows.splice(3, 0, ["선택 옵션", laptopLabel]);
    rows.forEach(function (row) { var wrap = document.createElement("div"), term = document.createElement("dt"), detail = document.createElement("dd"); term.textContent = row[0]; detail.textContent = row[1]; wrap.appendChild(term); wrap.appendChild(detail); summary.appendChild(wrap); });
    $("[data-success-message]").textContent = automatic ? "신청한 시간을 스페이스클라우드에서도 확보한 뒤 결제를 안내합니다. 아래에서 진행 상태를 확인하고 페이앱 결제까지 완료해 주세요. 결제 전에는 예약이 확정되지 않습니다." : "아직 예약이 확정된 상태는 아닙니다. 신청하신 일정과 요청사항을 확인한 뒤 연락드리며, 페이앱 결제 확인 후 최종 확정됩니다.";
    if (recovered) $("[data-success-message]").textContent = automatic ? "이전에 접수한 신청입니다. 아래에서 최신 예약·결제 상태를 확인해 주세요." : "이전에 접수한 신청입니다. 진행 상태가 궁금하면 접수번호를 알려 주세요.";
    var statusLink = $("[data-booking-status-link]"); statusLink.hidden = true;
    if (typeof data.status_url === "string" && /^\/booking-status\?/.test(data.status_url) && !/[\r\n]/.test(data.status_url)) { statusLink.href = data.status_url; statusLink.hidden = false; }
    success.focus(); success.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  var checkReceipt = async function () {
    var controller = new AbortController(), timer = setTimeout(function () { controller.abort(); }, 8000);
    try {
      var response = await fetch("/api/booking/requests", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ receiptId: submissionId }), signal: controller.signal });
      var data = await response.json();
      if (response.ok && data.ok && data.code && data.schedule) {
        showSuccess(data, data.schedule, true);
        return;
      }
      setError(submitError, response.status === 404 ? "아직 접수 내역이 확인되지 않습니다. 같은 일정으로 신청을 다시 시도할 수 있습니다." : "접수 내역을 확인하지 못했습니다. 잠시 후 다시 확인해 주세요.");
    } catch {
      setError(submitError, "접수 내역을 확인하지 못했습니다. 잠시 후 다시 확인해 주세요.");
    } finally {
      clearTimeout(timer);
      if (!finished && bookingHelp) bookingHelp.hidden = false;
      receiptCheck.hidden = finished;
    }
  };
  var recoverReceipt = async function () {
    if (busy || finished || !receiptIdPattern.test(submissionId || "")) return;
    busy = true; receiptCheck.disabled = true;
    setError(submitError, "이전 접수 내역을 확인하고 있습니다…"); renderSummary();
    try { await checkReceipt(); }
    finally { busy = false; receiptCheck.disabled = false; renderSummary(); }
  };
  receiptCheck.addEventListener("click", recoverReceipt);
  $("[data-new-booking]").addEventListener("click", function () { rememberReceipt(null); });
  form.addEventListener("submit", async function (event) {
    event.preventDefault(); if (busy || finished) return;
    setError(submitError, ""); setError(scheduleError, "");
    if(bookingHelp)bookingHelp.hidden=true;
    var phoneValid = validatePhone();
    if (!form.reportValidity()) return;
    if (!phoneValid) { fields.phone.focus(); return; }
    var problem = timeProblem();
    if (problem) { setError(scheduleError, problem); fields.start_min.focus(); return; }
    var crowd = peopleProblem();
    if (crowd) { setPeopleError(crowd); fields.people.focus(); return; }
    var payload = requestPayload();
    if (!submissionId) {
      submissionId = requestId();
      if (receiptIdPattern.test(submissionId)) rememberReceipt(submissionId);
    }
    payload.submissionId = submissionId;
    busy = true; $$("fieldset").forEach(function (fieldset) { fieldset.disabled = true; }); syncTimeGrid(); submit.disabled = true; submit.textContent = "예약 신청을 접수하고 있습니다…"; form.setAttribute("aria-busy", "true");
    var controller = new AbortController(), timer = setTimeout(function () { controller.abort(); }, 20000);
    var invalidField = null;
    try {
      var response = await fetch("/api/booking/requests", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: controller.signal });
      var data = await response.json();
      if (!response.ok || !data.ok || !data.code) {
        if (receiptIdPattern.test(submissionId) && data.error === "submission-reused") { await checkReceipt(); return; }
        if (response.status === 409 && data.error === "conflict") { await loadAvailability(); setError(submitError, data.message || "선택하신 시간이 먼저 신청되었습니다. 다른 시간을 골라 주세요."); }
        else if (data.field === "phone") setPhoneError(data.message || phoneErrorMessage);
        else setError(submitError, data.message || (response.status === 429 ? "신청이 많아 잠시 접수를 제한하고 있습니다. 잠시 후 다시 시도해 주세요." : "신청을 접수하지 못했습니다. 입력 내용을 확인하거나 잠시 후 다시 시도해 주세요."));
        invalidField = fields[data.field];
        if(bookingHelp)bookingHelp.hidden=data.field==='phone';
        if (response.status >= 500 && receiptIdPattern.test(submissionId)) receiptCheck.hidden = false;
        return;
      }
      showSuccess(data, payload);
    } catch (error) {
      setError(submitError, error.name === "AbortError" ? "응답이 지연되고 있습니다. 접수 내역을 확인하거나 같은 내용으로 다시 시도해 주세요." : "서버 연결을 확인하지 못했습니다. 같은 내용으로 다시 시도하거나 문의해 주세요.");
      if (bookingHelp) bookingHelp.hidden = false;
      if (receiptIdPattern.test(submissionId)) receiptCheck.hidden = false;
    }
    finally {
      clearTimeout(timer); busy = false; $$("fieldset").forEach(function (fieldset) { fieldset.disabled = false; });
      submit.textContent = "예약 신청하기 →"; form.setAttribute("aria-busy", "false"); renderSummary();
      if (invalidField && !invalidField.disabled && typeof invalidField.focus === "function") invalidField.focus();
    }
  });
  var clearSelectedTimes = function () { retryTimePreference = null; fields.start_min.value = ""; fields.end_min.value = ""; };
  $$("[name=room]").forEach(function (input) { input.addEventListener("change", function () { initialTimePreference = null; clearSelectedTimes(); syncRoom(); }); });
  fields.date.addEventListener("change", function () { initialTimePreference = null; clearSelectedTimes(); loadAvailability(); });
  fields.start_min.addEventListener("change", function () { setError(scheduleError, ""); refreshStartOptions(kstNow()); buildEndTimes(); });
  fields.end_min.addEventListener("change", function () { setError(scheduleError, timeProblem()); renderSummary(); });
  fields.people.addEventListener("input", function () { syncPeople(); renderSummary(); });
  ["name", "phone", "purpose"].forEach(function (key) { fields[key].addEventListener("input", function () { renderSummary(); }); });
  if (earlyToggle) earlyToggle.addEventListener("click", function () {
    var s = selectedMinutes();
    showEarly = !showEarly || (Number.isFinite(s.start) && s.start < DAWN_END);
    syncTimeGrid();
  });
  fields.phone.addEventListener("invalid", validatePhone);
  fields.phone.addEventListener("blur", function () { if (val("phone")) validatePhone(); });
  fields.phone.addEventListener("input", function () { if (!phoneError.hidden) validatePhone(); });
  fields.phone.addEventListener("change", validatePhone);
  fields.purpose.addEventListener("change", function () { var other = val("purpose") === "other"; fields.purpose_detail.required = other; $("[data-purpose-detail-note]").textContent = other ? "기타 선택 시 필수" : "선택"; });
  fields.laptop.addEventListener("change", renderSummary);
  availabilityRetry.addEventListener("click", loadAvailability);
  var params = new URLSearchParams(window.location.search), initialRoom = params.get("room");
  var initialRoomInput = $$("[name=room]").find(function (input) { return input.value === initialRoom; });
  if (initialRoomInput) initialRoomInput.checked = true;
  syncDateBounds(kstNow());
  var initialDate = params.get("date"); if (dateIsReal(initialDate) && initialDate >= fields.date.min && initialDate <= fields.date.max) fields.date.value = initialDate;
  var initialPeople = params.get("people");
  if (/^\d{1,9}$/.test(initialPeople || "") && +initialPeople > 0) fields.people.value = String(+initialPeople);
  var initialPurpose = params.get("purpose");
  if (Array.prototype.some.call(fields.purpose.options, function (item) { return item.value === initialPurpose && item.value !== ""; })) fields.purpose.value = initialPurpose;
  ["purpose_detail", "requests"].forEach(function (key) {
    var value = params.get(key), limit = fields[key].maxLength > 0 ? fields[key].maxLength : key === "purpose_detail" ? 500 : 2000;
    if (value !== null) fields[key].value = value.slice(0, limit);
  });
  if (params.get("laptop") === "1") fields.laptop.checked = true;
  fields.purpose_detail.required = val("purpose") === "other";
  $("[data-purpose-detail-note]").textContent = fields.purpose_detail.required ? "기타 선택 시 필수" : "선택";
  if (params.has("start_min") || params.has("end_min")) {
    var urlMinute = function (key) { var value = params.get(key); return /^\d{1,4}$/.test(value || "") ? +value : NaN; };
    initialTimePreference = { room: room(), date: val("date"), start: urlMinute("start_min"), end: urlMinute("end_min") };
  }
  syncRoom();
  var savedReceipt = window.history && window.history.state && window.history.state.bookingReceiptId;
  if (typeof savedReceipt === "string" && receiptIdPattern.test(savedReceipt)) {
    submissionId = savedReceipt;
    recoverReceipt();
  }
  var refreshClock = function () { if (!finished) renderSummary(); };
  if (typeof window.addEventListener === "function") { window.addEventListener("focus", refreshClock); window.addEventListener("pageshow", refreshClock); }
  if (typeof document.addEventListener === "function") document.addEventListener("visibilitychange", function () { if (!document.hidden) refreshClock(); });
  if (typeof window.setInterval === "function") window.setInterval(function () { if (!document.hidden) refreshClock(); }, 60000);
})();
