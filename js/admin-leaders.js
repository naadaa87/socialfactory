/* 관리자 — 커뮤니티 리더 지원
   지원서 목록 · 상세 · 상태(검토 → 인터뷰 → 선정/보류/함께하지 않음) · 리더 단계 · 운영 메모 · 삭제 · CSV,
   모집 설정(열고 닫기 · 기수 · 마감일 · 안내 한 줄 · 단계별 리더 요율)
   서버: /api/admin/leaders/* (functions/_lib/leaders-admin.js) */
(function () {
  "use strict";
  var A = window.SF_ADMIN;
  if (!A || !document.getElementById("view-leaders")) return;
  var $ = A.$, $$ = A.$$, esc = A.esc, api = A.api;
  var TAB = "apps", CUR = null, LIST = [];
  var STATUS = { "new": ["새 지원", "blue"], review: ["검토 중", "warn"], interview: ["인터뷰", "warn"], selected: ["선정", "ok"], hold: ["보류", "gray"], declined: ["함께하지 않음", "gray"], withdrawn: ["지원 취소", "gray"] };
  var STAGES = { starter: "스타터", regular: "레귤러", signature: "시그니처" };
  var TRACK_SHORT = { club: "클럽 리더", social: "소셜 리더", "class": "클래스 리더", crew: "크루 리더" };
  var num = function (v) { return (+v || 0).toLocaleString("ko-KR"); };
  var day = function (s) { return s ? String(s).slice(0, 16).replace("T", " ") : ""; };
  var stBadge = function (st) { var s = STATUS[st] || [st, ""]; return '<span class="st ' + s[1] + '">' + esc(s[0]) + "</span>"; };
  function badge(n) { $$('[data-count="leaders"]').forEach(function (em) { em.textContent = n > 99 ? "99+" : String(n || ""); em.hidden = !n; em.classList.add("warn"); }); }

  /* ---------- 요약 ---------- */
  function summary() {
    return api("/api/admin/leaders/summary").then(function (d) {
      var s = d.summary, b = s.byStatus, g = s.byStage;
      badge(b["new"]);
      $("#ld-tiles").innerHTML = [
        ["모집", s.recruiting ? "받는 중" : "닫힘", s.recruiting ? "모집 페이지에서 지원 가능" : "모집 설정에서 열 수 있음"],
        ["새 지원", num(b["new"]) + "건", "최근 7일 " + num(s.week) + "건"],
        ["검토 · 인터뷰", num(b.review + b.interview) + "건", "검토 " + num(b.review) + " · 인터뷰 " + num(b.interview)],
        ["선정 리더", num(b.selected) + "명", "스타터 " + num(g.starter) + " · 레귤러 " + num(g.regular) + " · 시그니처 " + num(g.signature)],
        ["보류", num(b.hold) + "건", "다음 시즌에 다시 연락"],
        ["전체 지원서", num(s.total) + "건", "함께하지 않음 " + num(b.declined) + " · 취소 " + num(b.withdrawn)]
      ].map(function (t) { return '<div class="cmm-tile"><span>' + esc(t[0]) + "</span><b>" + esc(t[1]) + "</b><small>" + esc(t[2]) + "</small></div>"; }).join("");
    }).catch(function (e) { if (!A.guard(e)) $("#ld-tiles").innerHTML = A.emptyMsg(e.message); });
  }

  /* ---------- 탭 ---------- */
  function tab(t) {
    TAB = t;
    $$("#ld-tabs [data-ld-tab]").forEach(function (b) { b.classList.toggle("on", b.dataset.ldTab === t); });
    $$(".ld-pane").forEach(function (p) { p.hidden = p.id !== "ld-pane-" + t; });
    (t === "apps" ? loadList : loadSettings)();
  }
  $("#ld-tabs").addEventListener("click", function (e) { var b = e.target.closest("[data-ld-tab]"); if (b) tab(b.dataset.ldTab); });

  /* ---------- 목록 ---------- */
  function query(extra) {
    var q = new URLSearchParams({ status: $("#ld-status").value, track: $("#ld-track").value, q: $("#ld-q").value.trim() });
    if (extra) Object.keys(extra).forEach(function (k) { q.set(k, extra[k]); });
    return q;
  }
  function loadList() {
    var rows = $("#ld-rows");
    rows.innerHTML = '<tr><td colspan="6">' + A.emptyMsg("불러오는 중…") + "</td></tr>";
    api("/api/admin/leaders/applications?" + query()).then(function (d) {
      LIST = d.applications || [];
      $("#ld-count").textContent = LIST.length ? "지원서 " + LIST.length + "건" : "";
      if (!LIST.length) { rows.innerHTML = '<tr><td colspan="6">' + A.emptyMsg($("#ld-q").value.trim() ? "찾는 지원서가 없습니다." : "이 조건의 지원서가 없습니다. /leaders 페이지에서 지원서가 들어오면 여기에 쌓입니다.") + "</td></tr>"; return; }
      rows.innerHTML = LIST.map(function (a) {
        return '<tr class="ld-row" data-ld-id="' + a.id + '" tabindex="0"><td><b>' + esc(a.receipt) + "</b><small>" + esc(day(a.createdAt)) + "</small></td>"
          + "<td><b>" + esc(a.title) + "</b><small>" + esc(a.name) + " · " + esc(A.fmtPhone ? A.fmtPhone(a.phone) : a.phone) + "</small></td>"
          + "<td><b>" + esc(TRACK_SHORT[a.track] || a.trackName) + "</b><small>" + esc(a.categoryName) + "</small></td>"
          + "<td><b>" + esc(a.cadenceName) + " · " + esc(a.peopleName) + "</b><small>" + esc([a.timesName, a.daysName].filter(Boolean).join(" / ")) + "</small></td>"
          + "<td>" + stBadge(a.status) + (a.stageName ? '<small>' + esc(a.stageName) + " 리더</small>" : "") + (a.memo ? '<small title="' + esc(a.memo) + '">메모 있음</small>' : "") + "</td>"
          + '<td class="ld-acts"><button type="button" class="btn btn-light btn-sm" data-ld-open="' + a.id + '">보기</button></td></tr>';
      }).join("");
    }).catch(function (e) { if (!A.guard(e)) rows.innerHTML = '<tr><td colspan="6">' + A.emptyMsg(e.message) + "</td></tr>"; });
  }
  $("#ld-go").addEventListener("click", loadList);
  $("#ld-status").addEventListener("change", loadList);
  $("#ld-track").addEventListener("change", loadList);
  $("#ld-q").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); loadList(); } });
  $("#ld-rows").addEventListener("click", function (e) { var r = e.target.closest("[data-ld-id]"); if (r) openApp(+r.dataset.ldId); });
  $("#ld-rows").addEventListener("keydown", function (e) { if (e.key === "Enter") { var r = e.target.closest("[data-ld-id]"); if (r) openApp(+r.dataset.ldId); } });
  $("#ld-reload").addEventListener("click", function () { summary(); tab(TAB); });

  $("#ld-csv").addEventListener("click", function () {
    api("/api/admin/leaders/applications?" + query({ full: "1" })).then(function (d) {
      var list = d.applications || [];
      if (!list.length) { A.toast("내려받을 지원서가 없습니다."); return; }
      A.csvDownload("leader-applications-" + new Date().toISOString().slice(0, 10) + ".csv",
        ["접수번호", "접수 시각", "상태", "단계", "유형", "분야", "모임 이름", "소개", "주기", "인원", "희망 시간대", "희망 요일", "참가비", "경험", "경험 설명", "링크", "인터뷰", "알게 된 경로", "이름", "연락처", "이메일", "운영 메모"],
        list.map(function (a) { return [a.receipt, a.createdAt, a.statusName, a.stageName, a.trackName, a.categoryName, a.title, a.intro, a.cadenceName, a.peopleName, a.timesName, a.daysName, a.feeName, a.experienceLevelName, a.experience, a.link, a.interviewName, a.referralName, a.name, a.phone, a.email, a.memo]; }));
    }).catch(function (e) { if (!A.guard(e)) A.toast(e.message); });
  });

  /* ---------- 상세 ---------- */
  function openApp(id) {
    var body = $("#ld-v-body"); body.innerHTML = A.emptyMsg("불러오는 중…"); A.openDrawer("#dr-ld-view");
    api("/api/admin/leaders/applications/" + id).then(function (d) { CUR = d; render(); }).catch(function (e) { if (!A.guard(e)) body.innerHTML = A.emptyMsg(e.message); });
  }
  function render() {
    var a = CUR.application, others = CUR.others || [];
    var phone = A.fmtPhone ? A.fmtPhone(a.phone) : a.phone;
    var tel = String(a.phone).replace(/[^0-9]/g, "");
    var dl = [
      ["접수", a.receipt + " · " + day(a.createdAt)],
      ["유형 · 분야", a.trackName + " · " + a.categoryName],
      ["운영 계획", a.cadenceName + " · " + a.peopleName + " · 참가비 " + a.feeName],
      ["희망 시간", [a.timesName, a.daysName].filter(Boolean).join(" / ") || "-"],
      ["운영 경험", a.experienceLevelName],
      ["인터뷰", a.interviewName],
      ["알게 된 경로", a.referralName || "-"],
      ["회원", a.memberId ? "회원번호 " + a.memberId : "비회원으로 지원"],
      ["알림", a.notifyStatus === "sent" ? "보냄" : a.notifyStatus === "skipped" ? "알림 주소 없음" : (a.notifyStatus || "-")]
    ];
    var html = '<div class="ld-head"><p>' + stBadge(a.status) + (a.stageName ? ' <span class="st blue">' + esc(a.stageName) + " 리더</span>" : "") + "</p><h3>" + esc(a.title) + "</h3>"
      + '<p><b>' + esc(a.name) + "</b> · <a href=\"tel:" + esc(tel) + '">' + esc(phone) + "</a>" + (a.email ? ' · <a href="mailto:' + esc(a.email) + '">' + esc(a.email) + "</a>" : "") + "</p></div>"
      + '<h4 class="ld-sub">어떤 모임인가요</h4><p class="ld-intro">' + esc(a.intro) + "</p>"
      + (a.experience ? '<h4 class="ld-sub">운영해 본 모임 · 경험</h4><p class="ld-intro">' + esc(a.experience) + "</p>" : "")
      + '<dl class="ld-dl">' + dl.map(function (r) { return "<dt>" + esc(r[0]) + "</dt><dd>" + esc(r[1]) + "</dd>"; }).join("")
      + (a.link ? '<dt>참고 링크</dt><dd><a href="' + esc(a.link) + '" target="_blank" rel="noopener noreferrer">' + esc(a.link) + "</a></dd>" : "") + "</dl>"
      + '<h4 class="ld-sub">상태 바꾸기</h4><div class="ld-status-btns">' + Object.keys(STATUS).map(function (k) { return '<button type="button" class="btn btn-light btn-sm' + (a.status === k ? " on" : "") + '" data-ld-status="' + k + '">' + esc(STATUS[k][0]) + "</button>"; }).join("") + "</div>"
      + (a.status === "selected" ? '<h4 class="ld-sub">리더 단계</h4><div class="ld-stage-btns">' + Object.keys(STAGES).map(function (k) { return '<button type="button" class="btn btn-light btn-sm' + (a.stage === k ? " on" : "") + '" data-ld-stage="' + k + '">' + esc(STAGES[k]) + "</button>"; }).join("") + "</div>" : "")
      + '<form class="f" id="ld-memo-f"><label for="ld-memo">운영 메모 (관리자만 봄)</label><textarea class="input" id="ld-memo" rows="4" maxlength="1000" placeholder="인터뷰 일정, 확인한 내용, 다음에 할 일">' + esc(a.memo) + "</textarea>"
      + '<p class="form-note" id="ld-memo-msg" role="status" hidden></p><div class="drawer-actions"><button class="btn btn-primary btn-sm" type="submit">메모 저장</button></div></form>'
      + (others.length ? '<h4 class="ld-sub">같은 연락처의 다른 지원서</h4><ul class="ld-others">' + others.map(function (o) { return "<li>" + esc(o.receipt) + " · " + esc(o.title) + " · " + esc(o.statusName) + " · " + esc(day(o.createdAt)) + "</li>"; }).join("") + "</ul>" : "")
      + '<div class="drawer-actions mt"><a class="btn btn-light btn-sm" href="sms:' + esc(tel) + '">문자 보내기</a><button type="button" class="btn btn-light btn-sm" data-ld-copy>연락처 복사</button><button type="button" class="btn btn-light btn-sm ld-bad" data-ld-del>지원서 지우기</button></div>';
    $("#ld-v-body").innerHTML = html;
    $("#ld-v-title").textContent = "지원서 " + a.receipt;
  }
  function save(body, msg) {
    return api("/api/admin/leaders/applications/" + CUR.application.id, { method: "PATCH", body: body })
      .then(function (d) { CUR = d; render(); A.toast(msg); summary(); loadList(); })
      .catch(function (er) { if (!A.guard(er)) A.toast(er.message); });
  }
  $("#ld-v-body").addEventListener("click", function (e) {
    var s = e.target.closest("[data-ld-status]");
    if (s) { if (s.dataset.ldStatus !== CUR.application.status) save({ status: s.dataset.ldStatus }, "상태를 '" + STATUS[s.dataset.ldStatus][0] + "'(으)로 바꿨습니다."); return; }
    var g = e.target.closest("[data-ld-stage]");
    if (g) { if (g.dataset.ldStage !== CUR.application.stage) save({ stage: g.dataset.ldStage }, STAGES[g.dataset.ldStage] + " 리더로 정했습니다."); return; }
    if (e.target.closest("[data-ld-copy]")) {
      var t = CUR.application.phone;
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(t).then(function () { A.toast("연락처를 복사했습니다."); }, function () { window.prompt("복사해 주세요.", t); });
      else window.prompt("복사해 주세요.", t);
      return;
    }
    if (e.target.closest("[data-ld-del]")) {
      if (!window.confirm("이 지원서를 지울까요? 지운 지원서는 되돌릴 수 없습니다.")) return;
      api("/api/admin/leaders/applications/" + CUR.application.id, { method: "DELETE" })
        .then(function () { A.toast("지원서를 지웠습니다."); A.closeDrawer($("#dr-ld-view")); CUR = null; summary(); loadList(); })
        .catch(function (er) { if (!A.guard(er)) A.toast(er.message); });
    }
  });
  $("#ld-v-body").addEventListener("submit", function (e) {
    if (e.target.id !== "ld-memo-f") return;
    e.preventDefault();
    save({ memo: $("#ld-memo").value }, "메모를 저장했습니다.");
  });

  /* ---------- 모집 설정 ---------- */
  function paint(s) {
    $("#ld-s-open").checked = !!s.open; $("#ld-s-cohort").value = s.cohort || ""; $("#ld-s-deadline").value = s.deadline || "";
    $("#ld-s-notice").value = s.notice || ""; $("#ld-s-r1").value = s.rateStarter || ""; $("#ld-s-r2").value = s.rateRegular || ""; $("#ld-s-r3").value = s.rateSignature || "";
  }
  function loadSettings() {
    api("/api/admin/leaders/settings").then(function (d) { paint(d.settings); }).catch(function (e) { if (!A.guard(e)) A.toast(e.message); });
  }
  $("#ld-set").addEventListener("submit", function (e) {
    e.preventDefault();
    var msg = $("#ld-s-msg");
    api("/api/admin/leaders/settings", { method: "PUT", body: {
      open: $("#ld-s-open").checked, cohort: $("#ld-s-cohort").value, deadline: $("#ld-s-deadline").value, notice: $("#ld-s-notice").value,
      rateStarter: $("#ld-s-r1").value, rateRegular: $("#ld-s-r2").value, rateSignature: $("#ld-s-r3").value
    } }).then(function (d) {
      paint(d.settings); msg.hidden = true;
      A.toast(d.preview.open ? "저장했습니다. 모집 페이지에 바로 반영됩니다." : "저장했습니다. 지금은 모집 페이지에 '모집 마감'으로 보입니다.");
      summary();
    }).catch(function (er) { if (A.guard(er)) return; msg.hidden = false; msg.textContent = er.message; });
  });

  A.LOAD.leaders = function () { summary(); tab(TAB); };
  // 관리자 화면을 처음 열었을 때 왼쪽 메뉴에 새 지원서 수를 표시합니다(로그인 전이면 조용히 넘어감).
  setTimeout(function () { api("/api/admin/leaders/summary").then(function (d) { badge(d.summary.byStatus["new"]); }).catch(function () {}); }, 1200);
})();
