/* 커뮤니티 리더 모집 (/leaders)
   - 모집 상태 · 기수 · 마감일 · 단계별 리더 요율을 /api/leaders/config 에서 받아 화면에 반영합니다(관리자가 정한 값만 보임).
   - 커뮤니티 '추천 모임'이 있으면 '소셜팩토리에서 열리고 있는 모임' 칸을 보여 줍니다.
   - 지원서를 /api/leaders/apply 로 보냅니다. 서버 · 연결 오류 때는 입력값을 그대로 두고 다시 보낼 수 있게 합니다. */
(function () {
  "use strict";
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); };
  var form = $("#leader-form");
  if (!form) return;

  function newId() {
    var a = new Uint8Array(16);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }
  form.elements.submissionId.value = newId();

  /* ---------- 모집 설정 ---------- */
  function kdate(iso) { var p = iso.split("-"); return +p[1] + "월 " + +p[2] + "일"; }
  function applyConfig(c) {
    var badge = $("[data-ld-state]");
    if (!c.open) {
      badge.textContent = "모집 마감"; badge.classList.add("is-closed");
      $("[data-ld-closed]").hidden = false; form.classList.add("is-closed");
      $$("input, select, textarea, button", form).forEach(function (el) { el.disabled = true; });
    } else badge.textContent = c.deadline ? "모집 중" : "상시 모집";
    if (c.cohort) { var co = $("[data-ld-cohort]"); co.textContent = c.cohort; co.hidden = false; }
    $("[data-ld-deadline]").textContent = c.deadline ? kdate(c.deadline) + "까지" : (c.open ? "상시 모집" : "다음 모집 때 안내");
    if (c.notice) { var n = $("[data-ld-notice]"); n.textContent = c.notice; n.hidden = false; }
    var r = c.rates || {}, labels = { starter: "스타터", regular: "레귤러", signature: "시그니처" }, set = [];
    Object.keys(labels).forEach(function (k) {
      var el = $('[data-ld-rate="' + k + '"]');
      if (r[k] && el) { el.textContent = "리더 요율 · 대관료 " + r[k]; el.classList.add("is-set"); set.push(labels[k] + " " + r[k]); }
    });
    if (set.length) {
      var line = $("[data-ld-rates]"); line.textContent = set.join(" · "); line.hidden = false;
      var faq = $("[data-ld-rate-faq]");
      if (faq) faq.textContent = "지금 기준으로 대관료가 " + set.join(", ") + "입니다. 정기 시간대를 시즌 단위로 잡는 경우에는 그 조건을 함께 안내합니다.";
    }
  }
  fetch("/api/leaders/config", { credentials: "same-origin" }).then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) { if (j && j.ok) applyConfig(j); }).catch(function () {});

  /* ---------- 추천 모임 ---------- */
  var groups = $("[data-ld-groups]");
  if (groups) fetch("/api/community/posts?board=groups&featured=1&size=3", { credentials: "same-origin" })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (j) {
      var list = j && j.posts || [];
      if (!list.length) return;
      $("[data-ld-groups-list]").innerHTML = list.map(function (p) {
        var info = p.info || {};
        var meta = [info.schedule, info.roomName].filter(Boolean).join(" · ");
        return '<a class="ld-group" href="' + esc(p.url) + '"><div class="ld-group-media">' + (p.cover ? '<img src="' + esc(p.cover) + '" alt="" loading="lazy" decoding="async">' : "") + "</div>"
          + '<div class="ld-group-body"><span class="ld-group-cat">' + esc(p.categoryName) + (p.recruitName ? " · " + esc(p.recruitName) : "") + "</span><h3>" + esc(p.title) + "</h3><p>" + esc(p.excerpt) + "</p>"
          + (meta ? "<small>" + esc(meta) + "</small>" : "") + "</div></a>";
      }).join("");
      groups.hidden = false;
    }).catch(function () {});

  /* ---------- 주소로 유형 미리 고르기 (/leaders?track=club#apply) ---------- */
  var want = new URLSearchParams(location.search).get("track");
  if (want) { var radio = form.querySelector('input[name="track"][value="' + want.replace(/[^a-z]/g, "") + '"]'); if (radio) radio.checked = true; }

  /* ---------- 글자 수 ---------- */
  $$("[data-count-for]").forEach(function (out) {
    var input = document.getElementById(out.getAttribute("data-count-for"));
    var paint = function () { out.textContent = input.value.length.toLocaleString("ko-KR"); };
    input.addEventListener("input", paint); paint();
  });

  /* ---------- 입력 확인 ---------- */
  var MSG = {
    track: "어떤 리더로 지원하는지 골라 주세요.", category: "모임 분야를 골라 주세요.", title: "모임 이름(가제)을 2자 이상 적어 주세요.",
    intro: "어떤 모임인지 20자 이상 적어 주세요.", cadence: "모임 주기를 골라 주세요.", people: "예상 인원을 골라 주세요.",
    times: "희망 시간대를 하나 이상 골라 주세요.", fee: "참가비 계획을 골라 주세요.", experienceLevel: "모임 운영 경험을 골라 주세요.",
    name: "이름을 적어 주세요.", phone: "연락받을 휴대폰 번호를 확인해 주세요.", email: "이메일 주소를 확인해 주세요.",
    link: "링크는 http:// 나 https:// 로 시작하는 주소로 적어 주세요.", interview: "인터뷰 방식을 골라 주세요.", consent: "개인정보 수집 · 이용에 동의해 주세요."
  };
  var checked = function (name) { return $$('input[name="' + name + '"]:checked', form).map(function (i) { return i.value; }); };
  function collect() {
    var f = form.elements;
    return {
      submissionId: f.submissionId.value, website: f.website.value,
      track: (checked("track")[0] || ""), category: f.category.value, title: f.title.value.trim(), intro: f.intro.value.trim(),
      cadence: f.cadence.value, people: f.people.value, times: checked("times"), days: checked("days"), fee: f.fee.value,
      experienceLevel: f.experienceLevel.value, experience: f.experience.value.trim(), link: f.link.value.trim(),
      name: f.name.value.trim(), phone: f.phone.value.trim(), email: f.email.value.trim(), interview: f.interview.value,
      referral: f.referral.value, consent: f.consent.checked
    };
  }
  function check(d) {
    var e = {};
    ["track", "category", "cadence", "people", "fee", "experienceLevel", "interview"].forEach(function (k) { if (!d[k]) e[k] = MSG[k]; });
    if (d.title.length < 2) e.title = MSG.title;
    if (d.intro.length < 20) e.intro = MSG.intro;
    if (!d.times.length) e.times = MSG.times;
    if (!d.name) e.name = MSG.name;
    var digits = d.phone.replace(/\D/g, "");
    if (!/^01[016789]\d{7,8}$/.test(digits) && !(digits.length >= 9 && digits.length <= 11 && digits.charAt(0) === "0")) e.phone = MSG.phone;
    if (d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email)) e.email = MSG.email;
    if (d.link && /\s/.test(d.link)) e.link = MSG.link;
    if (!d.consent) e.consent = MSG.consent;
    return e;
  }
  function inputsFor(key) {
    var map = { experienceLevel: "experienceLevel" };
    return $$('[name="' + (map[key] || key) + '"]', form);
  }
  function showErrors(errors) {
    $$("[data-err]", form).forEach(function (p) { p.hidden = true; p.textContent = ""; });
    $$('[aria-invalid="true"]', form).forEach(function (el) { el.removeAttribute("aria-invalid"); });
    var first = null;
    Object.keys(errors).forEach(function (k) {
      var p = $('[data-err="' + k + '"]', form);
      if (p) { p.textContent = errors[k]; p.hidden = false; }
      inputsFor(k).forEach(function (el) { if (el.type !== "radio" && el.type !== "checkbox" || k === "consent") el.setAttribute("aria-invalid", "true"); });
      if (!first) first = inputsFor(k)[0] || p;
    });
    if (first) { (first.closest(".field") || first).scrollIntoView({ behavior: "smooth", block: "center" }); try { first.focus({ preventScroll: true }); } catch (x) { first.focus(); } }
  }
  form.addEventListener("change", function (e) {
    var name = e.target.name; if (!name) return;
    var p = $('[data-err="' + name + '"]', form);
    if (p && !p.hidden) { p.hidden = true; inputsFor(name).forEach(function (el) { el.removeAttribute("aria-invalid"); }); }
  });

  /* ---------- 보내기 ---------- */
  var status = $("[data-ld-status]"), btn = form.querySelector('button[type="submit"]');
  function say(msg, kind) { status.textContent = msg; status.className = "form-status " + (kind || ""); status.hidden = !msg; }
  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var d = collect(), errors = check(d);
    if (Object.keys(errors).length) { showErrors(errors); say("빠진 항목을 확인해 주세요.", "err"); return; }
    showErrors({}); say("보내는 중입니다…"); btn.disabled = true;
    fetch("/api/leaders/apply", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(d) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { status: r.status, j: j }; }); })
      .then(function (r) {
        btn.disabled = false;
        if (r.status === 200 && r.j.ok) {
          form.hidden = true; say("");
          var done = $("[data-ld-done]"); $("[data-ld-receipt]").textContent = r.j.receipt; done.hidden = false;
          done.scrollIntoView({ behavior: "smooth", block: "center" }); done.focus({ preventScroll: true });
          return;
        }
        if (r.j.fields) showErrors(r.j.fields);
        say(r.j.message || "보내지 못했습니다. 잠시 뒤 다시 시도해 주세요.", "err");
      })
      .catch(function () { btn.disabled = false; say("서버에 연결하지 못했습니다. 인터넷 연결을 확인하고 다시 보내 주세요. 적어 주신 내용은 그대로 남아 있습니다.", "err"); });
  });
})();
