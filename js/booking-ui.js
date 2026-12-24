/* 소셜팩토리 — 공간대관 화면 보조: 달력으로 날짜 고르기, 모바일 하단 요약 막대.
   예약 규칙과 일정 확인은 js/booking.js 가 맡고, 이 파일은 날짜 입력값만 바꿉니다. */
(function () {
  "use strict";
  var root = document.querySelector("[data-booking-app]");
  if (!root) return;
  var form = root.querySelector("[data-booking-form]");
  var input = form && form.elements.date, cal = root.querySelector("[data-calendar]");
  var picked = root.querySelector("[data-date-picked]");
  var DOW = ["일", "월", "화", "수", "목", "금", "토"];
  var holidays = ((window.SF_BOOKING_RATES || {}).holidays) || [];
  var pad = function (n) { return String(n).padStart(2, "0"); };
  var iso = function (y, m, d) { return y + "-" + pad(m + 1) + "-" + pad(d); };
  var todayIso = function () { return new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10); };
  var parts = function (s) { return { y: +s.slice(0, 4), m: +s.slice(5, 7) - 1, d: +s.slice(8, 10) }; };
  var dow = function (s) { return new Date(s + "T00:00:00Z").getUTCDay(); };
  var shift = function (s, days) { return new Date(Date.parse(s + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10); };
  var isHoliday = function (s) { return holidays.indexOf(s) !== -1; };
  var narrow = function () { return window.matchMedia && window.matchMedia("(max-width: 800px)").matches; };
  var calmScroll = function (node) {
    if (!node || !narrow()) return;
    var top = node.getBoundingClientRect().top;
    if (top > window.innerHeight * 0.6 || top < 0) node.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  };

  if (input && cal) {
    var view = null, lastToday = todayIso(), focusDay = null;
    var bounds = function () { return { min: input.min || todayIso(), max: input.max || shift(todayIso(), 365) }; };
    var rateNote = function (s) { return isHoliday(s) ? "공휴일 요금" : dow(s) === 0 || dow(s) === 6 ? "주말 요금" : "평일 요금"; };
    var describe = function (s) { var p = parts(s); return (p.m + 1) + "월 " + p.d + "일 " + DOW[dow(s)] + "요일"; };
    var showPicked = function () {
      if (!picked) return;
      var s = input.value;
      picked.textContent = /^\d{4}-\d{2}-\d{2}$/.test(s) ? "선택한 날짜 " + describe(s) + " · " + rateNote(s) : "";
    };
    var render = function (focusAfter) {
      var b = bounds(), sel = input.value, today = todayIso();
      if (!view) { var base = sel && sel >= b.min && sel <= b.max ? sel : b.min; view = parts(base); }
      var first = iso(view.y, view.m, 1), days = new Date(Date.UTC(view.y, view.m + 1, 0)).getUTCDate();
      var minP = parts(b.min), maxP = parts(b.max);
      var canPrev = view.y > minP.y || (view.y === minP.y && view.m > minP.m);
      var canNext = view.y < maxP.y || (view.y === maxP.y && view.m < maxP.m);
      if (!focusDay || focusDay.slice(0, 7) !== first.slice(0, 7)) {
        focusDay = sel && sel.slice(0, 7) === first.slice(0, 7) ? sel : today.slice(0, 7) === first.slice(0, 7) ? today : first;
        if (focusDay < b.min) focusDay = b.min;
      }
      var html = '<div class="cal-head"><button type="button" class="cal-nav" data-cal-move="-1" aria-label="이전 달"' + (canPrev ? "" : " disabled") + '>‹</button>'
        + '<p class="cal-title" aria-live="polite">' + view.y + "년 " + (view.m + 1) + "월</p>"
        + '<button type="button" class="cal-nav" data-cal-move="1" aria-label="다음 달"' + (canNext ? "" : " disabled") + ">›</button></div>"
        + '<div class="cal-week" aria-hidden="true">' + DOW.map(function (d, i) { return '<span class="' + (i === 0 ? "is-sun" : i === 6 ? "is-sat" : "") + '">' + d + "</span>"; }).join("") + "</div>"
        + '<div class="cal-days">';
      for (var blank = 0; blank < dow(first); blank++) html += '<span class="cal-blank" aria-hidden="true"></span>';
      for (var d = 1; d <= days; d++) {
        var s = iso(view.y, view.m, d), off = s < b.min || s > b.max, w = dow(s);
        var cls = "cal-day" + (w === 0 || isHoliday(s) ? " is-sun" : w === 6 ? " is-sat" : "") + (s === today ? " is-today" : "") + (s === sel ? " is-picked" : "");
        var label = describe(s) + (s === today ? ", 오늘" : "") + (isHoliday(s) ? ", 공휴일" : "") + (off ? ", 선택할 수 없음" : "");
        html += '<button type="button" class="' + cls + '" data-day="' + s + '" aria-label="' + label + '" aria-pressed="' + (s === sel) + '"'
          + (s === today ? ' aria-current="date"' : "") + ' tabindex="' + (s === focusDay ? "0" : "-1") + '"' + (off ? " disabled" : "") + ">"
          + "<span>" + d + "</span>" + (s === today ? "<small>오늘</small>" : "") + "</button>";
      }
      cal.innerHTML = html + "</div>";
      if (focusAfter) { var target = cal.querySelector('[data-day="' + focusDay + '"]'); if (target && !target.disabled) target.focus(); }
      showPicked();
    };
    var moveMonth = function (step) { var y = view.y, m = view.m + step; view = { y: y + Math.floor(m / 12), m: ((m % 12) + 12) % 12 }; focusDay = null; render(); };
    cal.addEventListener("click", function (event) {
      var nav = event.target.closest("[data-cal-move]");
      if (nav && !nav.disabled) { moveMonth(+nav.getAttribute("data-cal-move")); return; }
      var day = event.target.closest("[data-day]");
      if (!day || day.disabled) return;
      focusDay = day.getAttribute("data-day");
      if (input.value !== focusDay) {
        input.value = focusDay;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
      render(true);
      calmScroll(root.querySelector("#booking-time"));
    });
    cal.addEventListener("keydown", function (event) {
      var day = event.target.closest && event.target.closest("[data-day]");
      if (!day) return;
      var steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }, b = bounds(), next = null;
      if (steps[event.key]) next = shift(day.getAttribute("data-day"), steps[event.key]);
      else if (event.key === "PageUp" || event.key === "PageDown") { event.preventDefault(); moveMonth(event.key === "PageUp" ? -1 : 1); return; }
      if (!next) return;
      event.preventDefault();
      if (next < b.min || next > b.max) return;
      focusDay = next; view = parts(next); render(true);
    });
    input.addEventListener("change", function () { if (input.value) { view = parts(input.value); focusDay = input.value; } render(); });
    var refresh = function () { if (todayIso() !== lastToday) { lastToday = todayIso(); render(); } };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", function () { if (!document.hidden) refresh(); });
    window.setInterval(refresh, 60000);
    render();
    root.classList.add("has-calendar");
  }

  Array.prototype.forEach.call(root.querySelectorAll("[name=room]"), function (radio) {
    radio.addEventListener("change", function () { if (!input || !input.value) calmScroll(root.querySelector("#booking-when")); });
  });

  var bar = root.querySelector("[data-booking-bar]"), confirm = root.querySelector("#booking-confirm"), rooms = root.querySelector("#booking-room");
  if (bar && "IntersectionObserver" in window) {
    var seen = { confirm: false, rooms: true };
    var sync = function () { bar.classList.toggle("is-away", seen.confirm || seen.rooms && !(form.querySelector("[name=room]:checked"))); };
    if (confirm) new IntersectionObserver(function (entries) { entries.forEach(function (e) { seen.confirm = e.isIntersecting; }); sync(); }, { threshold: 0.05 }).observe(confirm);
    if (rooms) new IntersectionObserver(function (entries) { entries.forEach(function (e) { seen.rooms = e.isIntersecting; }); sync(); }, { threshold: 0 }).observe(rooms);
    form.addEventListener("change", sync);
  } else if (bar) bar.classList.remove("is-away");
})();
