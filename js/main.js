/* 소셜팩토리 홈페이지 공통 스크립트 */
(function () {
  "use strict";
  var CFG = window.SF_CONFIG || {};
  var $ = function (sel, root) { return (root || document).querySelector(sel); };
  var $$ = function (sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); };
  var get = function (path) {
    return path.split(".").reduce(function (o, k) { return (o && o[k] !== undefined && o[k] !== null) ? o[k] : ""; }, CFG);
  };
  var text = function (v) {
    if (v === undefined || v === null || typeof v === "object" || typeof v === "boolean") return "";
    if (typeof v === "number") return Math.round(v).toLocaleString("ko-KR");   // 요금 숫자는 쉼표를 붙여 보여 준다
    return String(v).trim();
  };

  /* ---------- 헤더 ---------- */
  var header = $(".site-header");
  var onScroll = function () { if (header) header.classList.toggle("is-scrolled", window.scrollY > 8); };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  var toggle = $(".nav-toggle");
  var links = $(".nav-links");
  var closeNav = function () {
    if (!links || !toggle) return;
    links.classList.remove("is-open");
    toggle.setAttribute("aria-expanded", "false");
    toggle.setAttribute("aria-label", "메뉴 열기");
  };
  if (toggle && links) {
    toggle.addEventListener("click", function () {
      var open = links.classList.toggle("is-open");
      toggle.setAttribute("aria-expanded", open ? "true" : "false");
      toggle.setAttribute("aria-label", open ? "메뉴 닫기" : "메뉴 열기");
      if (open) { var first = $("a", links); if (first) first.focus(); }
    });
    $$("a", links).forEach(function (a) { a.addEventListener("click", closeNav); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && links.classList.contains("is-open")) { closeNav(); toggle.focus(); }
    });
  }

  /* 공통 메뉴를 한 줄로 정리하되 계정 링크와 예약·구매 진입점은 그대로 사용한다. */
  var desktop = $(".nav-desktop"), utility = $(".top-util"), reservation = $(".nav-reserve");
  var spaceMenu = $(".nav-work-panel"), allMenu = $(".nav-all-panel");
  if (header && desktop && utility && spaceMenu && allMenu && reservation && toggle && links) {
    var navLink = function (path, label, cls) {
      var a = document.createElement("a");
      a.href = path; a.textContent = label;
      if (cls) a.className = cls;
      return a;
    };
    var spaceEntry = function (path, label) {
      var item = document.createElement("li");
      item.appendChild(navLink(path, label));
      return item;
    };
    var roomLink = $('a[href="/space#rooms"]', desktop);
    if (roomLink) {
      var item = document.createElement("li");
      roomLink.classList.remove("nav-desktop-link");
      item.appendChild(roomLink);
      spaceMenu.prepend(spaceEntry("/space", "전체 공간"), item);
      spaceMenu.append(spaceEntry("/space#floorplan", "4층 배치도"), spaceEntry("/tour", "3D 투어"));
      $("summary", spaceMenu.parentNode).firstChild.textContent = "공간 안내";
    }
    [["/community","커뮤니티"],["/guide","이용 안내"],["/guide#location","오시는 길"],["/parking","주차 안내"]].forEach(function (pair) {
      desktop.insertBefore(navLink(pair[0],pair[1],"nav-desktop-link sf-direct"),reservation);
    });
    var contact = navLink("/contact", "문의하기", "nav-desktop-link sf-contact");
    contact.insertAdjacentHTML("afterbegin", '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M21.5 11.3c0 5-4.3 8.8-9.5 8.8a11 11 0 0 1-4.5-1L3 21l1.3-4.6a8.2 8.2 0 0 1-1.8-5.1C2.5 6.6 6.8 3 12 3s9.5 3.6 9.5 8.3Z"/><path d="M8 11.6h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.3"/></svg>');
    desktop.insertBefore(contact, reservation);
    var groups = $$("ul", allMenu);
    if (groups.length === 2) {
      groups[0].append(spaceEntry("/tour", "3D 투어"), spaceEntry("/guide#location", "오시는 길"));
      groups[1].append(spaceEntry("/magazine", "매거진"), spaceEntry("/play", "모임 도구"));
    }
    utility.setAttribute("role","group");
    allMenu.appendChild(utility);
    var more = document.createElement("div");
    more.className = "sf-quick";
    more.append(navLink("/magazine","매거진"),navLink("/play","모임 도구"),navLink("/guide#location","오시는 길"));
    links.insertBefore(more, $(".nav-cta",links));
    var mobileReserve = reservation.cloneNode(true);
    mobileReserve.className = "btn btn-primary sf-mob-reserve";
    mobileReserve.textContent = "예약하기";
    toggle.before(mobileReserve);
    header.classList.add("sf-navigation");
    document.addEventListener("click", function (event) {
      if (links.classList.contains("is-open") && !header.contains(event.target)) closeNav();
    });
    var screenQuery = window.matchMedia && window.matchMedia("(min-width: 961px)");
    if (screenQuery && screenQuery.addEventListener) screenQuery.addEventListener("change", closeNav);
  }

  var desktopMenus = $$(".nav-desktop .nav-disclosure");
  if (desktopMenus.length) {
    var closeOutside = function (e) {
      desktopMenus.forEach(function (menu) { if (menu.open && !menu.contains(e.target)) menu.open = false; });
    };
    document.addEventListener("click", closeOutside);
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      var menu = desktopMenus.find(function (item) { return item.open && item.contains(e.target); });
      if (menu) {
        e.preventDefault();
        menu.open = false;
        $("summary", menu).focus();
      }
    });
  }

  /* 현재 페이지 표시 (+ 공간 페이지 안에서는 보고 있는 구역 표시) */
  // 주소는 /space 처럼 .html 없이 쓰지만, 내려받아 열었을 때(/space.html)도 같은 페이지로 본다
  var norm = function (p) {
    p = (p || "/").split("?")[0].replace(/\.html$/, "");
    p = "/" + p.split("/").filter(Boolean).pop();
    return (p === "/undefined" || p === "/index") ? "/" : p;
  };
  var file = norm(location.pathname);
  var navLinks = $$(".nav-links a, .nav-desktop a, .top-util .tu-guest").filter(function (a) { return !a.closest(".nav-cta"); });
  var hrefKey = function (a) { var h = (a.getAttribute("href") || "").split("#"); return norm(h[0]) + (h[1] ? "#" + h[1] : ""); };
  var setCurrent = function (target) {
    navLinks.forEach(function (a) {
      var key = hrefKey(a);
      var same = key === target || key.split("#")[0] === target;
      if (same) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    });
  };
  var samePageLinks = navLinks.filter(function (a) { return hrefKey(a).split("#")[0] === file; });
  var ids = Array.from(new Set(samePageLinks.map(function (a) { return hrefKey(a).split("#")[1]; }).filter(Boolean)));
  var sections = ids.map(function (id) { return document.getElementById(id); }).filter(Boolean);
  if (sections.length > 1 && "IntersectionObserver" in window) {
    var current = location.hash && ids.indexOf(location.hash.slice(1)) >= 0 ? file + location.hash : file + "#" + ids[0];
    setCurrent(current);
    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) { if (e.isIntersecting) setCurrent(file + "#" + e.target.id); });
    }, { rootMargin: "-30% 0px -55% 0px", threshold: 0 });
    sections.forEach(function (s) { spy.observe(s); });
  } else {
    setCurrent(file);
  }

  /* ---------- 등장 애니메이션 (JS가 있을 때만 적용) ---------- */
  var reveals = $$(".reveal");
  if (document.documentElement.classList.contains("js") && "IntersectionObserver" in window && reveals.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add("is-in"); io.unobserve(e.target); } });
    }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });
    reveals.forEach(function (el) { io.observe(el); });
  } else {
    reveals.forEach(function (el) { el.classList.add("is-in"); });
  }

  /* ---------- 설정값 반영 ---------- */
  // <span data-sf="pricing.rooms.r1" data-sf-empty="확정 후 안내">  → 값이 있으면 값, 없으면 대체 문구(흐리게)
  $$("[data-sf]").forEach(function (el) {
    var v = text(get(el.getAttribute("data-sf")));
    if (v) { el.textContent = v; el.classList.remove("is-empty"); }
    else if (el.hasAttribute("data-sf-empty")) { el.textContent = el.getAttribute("data-sf-empty"); el.classList.add("is-empty"); }
    else if (el.hasAttribute("data-sf-hide")) {
      var wrap = el.closest(el.getAttribute("data-sf-hide") || "li") || el;
      wrap.hidden = true;
    }
  });
  // 요금에서 계산하는 값: 1인당 시간 요금(data-pp="r1"), 독립사무실 장기 계약 월 요금(data-office="0:6")
  var r10 = function (v) { return Math.round(v / 10) * 10; };
  $$("[data-pp]").forEach(function (el) {
    var p = get("pricing.rooms." + el.getAttribute("data-pp"));
    if (!p || !p.max) return;
    var lo = Math.min(+p.wdEarly || 0, +p.hdEarly || 0) / p.max, hi = Math.max(+p.wdStd || 0, +p.hdStd || 0) / p.max;
    el.textContent = "약 " + r10(lo).toLocaleString("ko-KR") + "~" + r10(hi).toLocaleString("ko-KR") + "원";
  });
  $$("[data-office]").forEach(function (el) {
    var a = el.getAttribute("data-office").split(":");
    var o = (get("pricing.officeRooms") || [])[+a[0]];
    var d = (get("pricing.officeDiscounts") || []).filter(function (x) { return x.months === +a[1]; })[0];
    if (o && d) el.textContent = Math.round(o.monthly * (100 - d.rate) / 100).toLocaleString("ko-KR");
  });
  // 사업자 연락처 전화 링크: <a data-tel-link><span data-sf="company.phone"> — 번호가 없으면 링크를 뗀다
  $$("[data-tel-link]").forEach(function (a) {
    var v = text(get("company.phone"));
    if (v) a.href = "tel:" + v.replace(/[^0-9+]/g, ""); else a.removeAttribute("href");
  });
  // 값이 하나도 없으면 감추는 상자: <div data-hide-if-empty> ... <span data-sf> ... </div>
  $$("[data-hide-if-empty]").forEach(function (box) {
    var any = $$("[data-sf]", box).some(function (el) { return text(get(el.getAttribute("data-sf"))); });
    box.hidden = !any;
  });

  // 운영 상태 배너
  var status = CFG.status || {};
  $$("[data-status-text]").forEach(function (el) {
    var t = text(status.text) || (status.mode === "open" ? "소셜팩토리 건대 이용 안내" : "오픈 준비 중");
    el.textContent = t;
  });
  $$("[data-status-tag]").forEach(function (el) { el.textContent = status.mode === "open" ? "OPEN" : "COMING SOON"; });
  document.documentElement.setAttribute("data-status", status.mode === "open" ? "open" : "preparing");
  $$("[data-if-open]").forEach(function (el) { el.hidden = status.mode !== "open"; });
  $$("[data-if-preparing]").forEach(function (el) { el.hidden = status.mode === "open"; });

  // 채널 버튼: <a data-channel="kakao">
  // 카카오톡 채널 주소(pf.kakao.com/_xxxx)는 1:1 채팅방 바로 열기 주소로 바꿔 연결한다
  var kakaoChat = function (v) { v = String(v || "").trim(); return /^https?:\/\/pf\.kakao\.com\/_[A-Za-z0-9]+\/?$/.test(v) ? v.replace(/\/?$/, "/chat") : v; };
  window.SF_KAKAO_CHAT = kakaoChat;
  var channelHref = {
    phone: function (v) { return "tel:" + v.replace(/[^0-9+]/g, ""); },
    email: function (v) { return "mailto:" + v; },
    kakao: kakaoChat
  };
  var visibleChannels = 0;
  var channelList = [];
  $$("[data-channel]").forEach(function (a) {
    var key = a.getAttribute("data-channel");
    var v = text(get("contact." + key));
    if (v) {
      a.href = channelHref[key] ? channelHref[key](v) : v;
      if (key !== "phone" && key !== "email") { a.target = "_blank"; a.rel = "noopener"; }
      var valEl = $("[data-channel-value]", a);
      if (valEl) valEl.textContent = v;
      a.hidden = false;
      visibleChannels++;
    } else {
      a.hidden = true;
    }
  });
  ["kakao", "naver", "spacecloud", "instagram", "phone", "email"].forEach(function (k) { if (text(get("contact." + k))) channelList.push(k); });
  $$(".channels-empty").forEach(function (el) { el.hidden = visibleChannels > 0; });
  $$("[data-channel-qr]").forEach(function (el) { el.hidden = !text(get("contact." + el.getAttribute("data-channel-qr"))); });
  $$("[data-if-channels]").forEach(function (el) { el.hidden = visibleChannels === 0; });
  var hasKakao = !!text(get("contact.kakao"));
  $$("[data-if-kakao]").forEach(function (el) { el.hidden = !hasKakao; });

  // 화면 오른쪽 아래 카카오톡 문의 버튼 — 첫 화면을 조금 내려간 뒤에 나타난다
  var fab = $(".kakao-fab");
  if (fab && hasKakao) {
    var fabTick = false;
    var fabSync = function () {
      fabTick = false;
      fab.classList.toggle("is-on", (window.scrollY || window.pageYOffset) > Math.min(480, window.innerHeight * 0.5));
    };
    window.addEventListener("scroll", function () { if (!fabTick) { fabTick = true; requestAnimationFrame(fabSync); } }, { passive: true });
    fabSync();
  }

  /* ---------- 패밀리 브랜드 (site-config.js 의 family) ----------
     주소 · 이름 · 소개를 설정 파일에서 고치면 푸터 · 패밀리 페이지 · 본문 링크에 바로 반영된다. 주소를 비우면 숨긴다. */
  var FAM = {};
  (CFG.family || []).forEach(function (f) { if (f && f.key) FAM[f.key] = f; });
  var famDomain = function (u) { return String(u || "").replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""); };
  var famEsc = function (v) { return String(v == null ? "" : v).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  $$("[data-family-link]").forEach(function (a) {
    var f = FAM[a.getAttribute("data-family-link")];
    if (f && f.url) { a.href = f.url; a.target = "_blank"; a.rel = "noopener"; }
    else { a.removeAttribute("href"); a.removeAttribute("target"); }
  });
  $$("[data-family]").forEach(function (box) {
    var f = FAM[box.getAttribute("data-family")];
    if (!f || !f.url) { box.hidden = true; return; }
    $$("[data-ff]", box).forEach(function (el) {
      var k = el.getAttribute("data-ff");
      if (k === "domain") el.textContent = famDomain(f.url);
      else if (k === "uses") { if (f.uses && f.uses.length) el.innerHTML = f.uses.map(function (u) { return "<li>" + famEsc(u) + "</li>"; }).join(""); }
      else if (f[k] != null && f[k] !== "") el.textContent = f[k];
    });
  });
  window.SF_FAMILY = FAM;

  // 신규 회원 메뉴 설정과 별개로 기존 로그인 회원은 마이페이지로 돌아갈 수 있다.
  // sf_m 은 화면 표시용이며 실제 조회 권한은 서버 로그인 세션에서 확인한다.
  var memberCfg = CFG.members || {};
  var loggedIn = /(?:^|;\s*)sf_m=1/.test(document.cookie);
  $$("[data-member-link]").forEach(function (a) {
    a.hidden = !memberCfg.enabled && !loggedIn;
    if (loggedIn) { a.textContent = "마이페이지"; a.href = "/mypage"; }
  });
  $$("[data-member-note]").forEach(function (el) {
    el.hidden = !memberCfg.enabled && !loggedIn;
    if (!memberCfg.enabled && !loggedIn) return;
    el.innerHTML = loggedIn
      ? "로그인한 상태입니다. 이 문의의 처리 상태는 <a href=\"/mypage\">마이페이지</a>에서 확인할 수 있습니다."
      : "<a href=\"/login?next=%2Fcontact%23inquiry\">로그인</a>하고 문의하면 마이페이지에서 처리 상태를 확인할 수 있습니다. 회원가입 없이도 문의할 수 있습니다.";
  });

  // 대표 예약 채널 버튼: <a data-booking data-space="r1">
  $$("[data-booking]").forEach(function (a) {
    var space = a.getAttribute("data-space") || "";
    a.href = "/booking" + (/^r[1-5]$/.test(space) ? "?room=" + space : "");
    a.removeAttribute('target'); a.removeAttribute('rel'); a.hidden = false;
    a.textContent = '날짜·시간 선택하고 예약 신청';
  });

  // 머리말 · 첫 화면의 로그인 · 회원가입 (2026-11-23) — 위 회원 메뉴 설정(members.enabled)과 상관없이 늘 보인다.
  // 로그인한 사람에게는 '마이페이지 · 로그아웃'으로 바꿔 보여 준다. 로그인하면 보던 페이지로 돌아온다.
  var accPath = location.pathname.replace(/\.html$/, "");
  var accNext = /^\/(login|signup|mypage)$/.test(accPath) ? "" : "?next=" + encodeURIComponent(location.pathname + location.search);
  var accSet = function (el, label, href) { ($("[data-acc-t]", el) || el).textContent = label; el.href = href; };
  $$("[data-acc]").forEach(function (el) {
    var k = el.getAttribute("data-acc");
    if (!loggedIn) { if (k === "in" && accNext) el.href = "/login" + accNext; return; }
    if (k === "in" || k === "hero") { accSet(el, "마이페이지", "/mypage"); return; }
    if (k !== "up") return;
    accSet(el, "로그아웃", "/mypage");
    el.classList.add("is-out");
    el.addEventListener("click", function (e) {
      e.preventDefault();
      var done = function () { if (accPath === "/mypage") location.href = "/"; else location.reload(); };
      fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" }).then(done, done);
    });
  });

  // 지도 링크
  var addr = text(get("address"));
  $$("[data-map]").forEach(function (a) {
    var q = encodeURIComponent(addr || "한아름건물 화양동 10-1");
    a.href = a.getAttribute("data-map") === "kakao" ? "https://map.kakao.com/?q=" + q : "https://map.naver.com/p/search/" + q;
    a.target = "_blank"; a.rel = "noopener";
  });

  // 푸터 문의 목적에 따라 이메일을 분리합니다.
  $$("[data-footer-email]").forEach(function (a) {
    var address = text(get(a.getAttribute("data-footer-email") === "inquiry" ? "contact.inquiryEmail" : "company.email"));
    if (address) { a.href = "mailto:" + address; a.textContent = address; }
  });

  // 푸터 회사 정보
  var comp = CFG.company || {};
  var compLine = [comp.name, comp.ceo, comp.regNo, comp.address].map(text).filter(Boolean).join(" · ");
  $$("[data-company-line]").forEach(function (el) { el.textContent = compLine; });
  $$("[data-year]").forEach(function (el) { el.textContent = new Date().getFullYear(); });

  // 구조화 데이터 보강 (전화번호 · 이메일이 설정된 경우)
  var ld = $("#sf-ldjson");
  if (ld) {
    try {
      var data = JSON.parse(ld.textContent);
      var node = (data["@graph"] || [data]).filter(function (n) { return n["@type"] === "LocalBusiness"; })[0];
      if (node) {
        var tel = text(get("contact.phone"));
        if (tel) node.telephone = tel;
        var mail = text(get("contact.email"));
        if (mail) node.email = mail;
        ld.textContent = JSON.stringify(data);
      }
    } catch (e) { /* 무시 */ }
  }

  /* ---------- 룸 고르기 (인원 · 용도) ---------- */
  $$("[data-picker]").forEach(function (picker) {
    var listSel = picker.getAttribute("data-picker");
    var list = listSel ? $(listSel) : null;
    if (!list) return;
    var cards = $$("[data-room-card]", list);
    var selPeople = $("select[name=people]", picker);
    var selUse = $("select[name=use]", picker);
    var result = $("[data-picker-result]", picker);
    var more = $("[data-picker-more]", list.parentNode);
    var alternatives = $("[data-picker-alternatives]", more);
    var apply = function () {
      var p = selPeople ? parseInt(selPeople.value, 10) : 0;
      var u = selUse ? selUse.value : "";
      var active = !!(p || u);
      var matched = [], other = [];
      cards.forEach(function (c) {
        var min = parseInt(c.getAttribute("data-min"), 10) || 0;
        var max = parseInt(c.getAttribute("data-max"), 10) || 999;
        var uses = (c.getAttribute("data-uses") || "").split(" ");
        var ok = true;
        if (p) ok = ok && p <= max && p >= Math.max(1, min - 10);
        if (u) ok = ok && uses.indexOf(u) >= 0;
        var strong = ok && (!p || (p >= min && p <= max));
        c.classList.toggle("is-strong", strong && active);
        (ok ? matched : other).push(c);
      });
      matched.forEach(function (c) { list.appendChild(c); });
      other.forEach(function (c) { alternatives.appendChild(c); });
      list.hidden = !matched.length;
      list.classList.toggle("picker-matches", active);
      more.hidden = !other.length;
      more.open = false;
      if (result) {
        if (!p && !u) result.textContent = "인원이나 진행 방식을 고르면 맞는 룸을 앞으로 모아 보여 드립니다.";
        else if (!matched.length && p > 48) {
          var mega = FAM.megaspot;
          result.innerHTML = "48명이 넘는 모임은 여러 룸을 함께 쓰거나 층 전체를 쓰는 방법을 상담해 드립니다." +
            (mega && mega.url ? " 한 공간에 모두 모여야 한다면 같은 건물 2층의 190평 대형 행사장 <a href=\"" + famEsc(mega.url) + "\" target=\"_blank\" rel=\"noopener\">" + famEsc(mega.name || "메가스팟") + "</a>(최대 200명)을 확인해 보세요." : " 일자 · 시간 · 인원 · 모임 유형을 문의로 남겨 주세요.");
        }
        else if (!matched.length) result.textContent = "조건에 맞는 룸이 없습니다. 인원을 나누어 진행하거나 문의 폼에 조건을 남겨 주세요.";
        else {
          var criteria = [];
          if (p) criteria.push(selPeople.selectedOptions[0].textContent);
          if (u) criteria.push(selUse.selectedOptions[0].textContent);
          result.textContent = criteria.join(" · ") + "에 맞는 방 " + matched.length + "개";
        }
      }
    };
    [selPeople, selUse].forEach(function (s) { if (s) s.addEventListener("change", apply); });
    var reset = $("[data-picker-reset]", picker);
    if (reset) reset.addEventListener("click", function () { if (selPeople) selPeople.value = ""; if (selUse) selUse.value = ""; apply(); });
    apply();
  });

  /* ---------- 문의 폼 ---------- */
  var form = $("#inquiry-form");
  if (form) {
    var inquiry = CFG.inquiry || {};
    var formWrap = form.closest("[data-form-wrap]") || form.parentNode;
    var disabledNote = $("[data-form-disabled]");
    if (inquiry.enabled === false) {
      form.hidden = true;
      if (disabledNote) disabledNote.hidden = false;
    } else {
      var statusEl = $(".form-status", form);
      var btn = $("button[type=submit]", form);
      var btnLabel = btn ? btn.textContent : "문의 보내기";
      var purposeSel = $("select[name=purpose]", form);
      var spaceSel = $("select[name=space]", form);
      var subId = $("input[name=submissionId]", form);
      var doneBox = $("[data-form-done]");
      var failBox = $("[data-form-fail]");
      var newId = function () {
        var id = "";
        if (window.crypto && crypto.randomUUID) id = crypto.randomUUID().replace(/-/g, "");
        else { for (var i = 0; i < 24; i++) id += Math.floor(Math.random() * 36).toString(36); }
        return id;
      };
      if (subId && !subId.value) subId.value = newId();

      // 보유 기간 · 안내문 버전
      $$("[data-retention]", form).forEach(function (el) { el.textContent = text(inquiry.retention) || "문의 처리 완료 후 6개월"; });
      $$("[data-notice-version]", form).forEach(function (el) { el.textContent = text(inquiry.noticeVersion) || ""; });

      // 주소의 ?purpose=rental&space=r1 로 미리 선택
      var params = {};
      location.search.replace(/^\?/, "").split("&").forEach(function (kv) {
        if (!kv) return; var p = kv.split("="); params[decodeURIComponent(p[0])] = decodeURIComponent((p[1] || "").replace(/\+/g, " "));
      });
      if (params.purpose && purposeSel && $$("option", purposeSel).some(function (o) { return o.value === params.purpose; })) purposeSel.value = params.purpose;
      if (params.space && spaceSel && $$("option", spaceSel).some(function (o) { return o.value === params.space; })) spaceSel.value = params.space;
      // 예상 금액 계산기에서 넘어온 값 (일시 · 인원 · 모임 유형 · 계산 내용)
      var typeSel = form.elements.meetingType;
      if (params.when && form.elements.when && !form.elements.when.value) form.elements.when.value = params.when.slice(0, 160);
      if (params.people && form.elements.people && !form.elements.people.value) form.elements.people.value = params.people.slice(0, 40);
      if (params.type && typeSel) {
        if (!$$("option", typeSel).some(function (o) { return o.value === params.type; })) { var op = document.createElement("option"); op.value = op.textContent = params.type.slice(0, 40); typeSel.appendChild(op); }
        typeSel.value = params.type.slice(0, 40);
      }
      if (params.msg && form.elements.message && !form.elements.message.value) {
        form.elements.message.value = params.msg.slice(0, 2000) + "\n\n(추가로 알려 주실 내용을 적어 주세요)\n";
        var prefillNote = $("[data-prefill-note]");
        if (prefillNote) prefillNote.hidden = false;
      }

      // 목적에 따라 보이는 항목
      var syncPurpose = function () {
        var p = purposeSel ? purposeSel.value : "";
        $$("[data-when-purpose]", form).forEach(function (el) {
          var list = (el.getAttribute("data-when-purpose") || "").split(/[ ,]+/);
          var show = list.indexOf(p) >= 0;
          el.hidden = !show;
          $$("input, textarea, select", el).forEach(function (f) { if (!show) f.removeAttribute("aria-invalid"); });
        });
        var emailReq = $("[data-email-required]", form);
        if (emailReq) emailReq.hidden = p !== "business";
        var spaceField = spaceSel ? spaceSel.closest(".field") : null;
        if (spaceField) spaceField.hidden = ["coworking", "office", "proposal"].indexOf(p) >= 0;
        var hint = $("[data-purpose-hint]", form);
        if (hint) {
          var hints = {
            rental: "예: 20명 교육, 토요일 오후 2시간, 노트북 화면 연결 필요",
            regular: "예: 매주 화요일 19~21시, 12명 독서모임, 3개월 이상 · 레지던트 호스트 희망",
            business: "예: 신입 교육 30명, 10월 셋째 주 평일 하루, 견적서 필요",
            coworking: "예: 2시간권·24시간권·월 이용권 문의, 야간 이용 위주, 통화 가능 구역 여부",
            office: "예: 2인, 월 단위 이용, 희망 입주 시기, 화상회의 위주",
            partner: "예: 원데이 클래스 월 2회, 8~10명, 토요일 오후 · 공동 기획·홍보 희망",
            proposal: "예: ○○동 2층 60평, 공실 기간, 임대 조건 협의 가능",
            other: "궁금한 내용을 적어 주세요"
          };
          hint.textContent = hints[p] || hints.other;
        }
      };
      if (purposeSel) purposeSel.addEventListener("change", syncPurpose);
      syncPurpose();

      var setStatus = function (msg, cls) { if (statusEl) { statusEl.textContent = msg; statusEl.className = "form-status " + (cls || ""); } };
      var fieldError = function (name, msg) {
        var input = form.elements[name]; if (!input) return;
        var field = input.closest ? input.closest(".field") : null;
        var err = field ? $(".field-error", field) : null;
        if (msg) { input.setAttribute("aria-invalid", "true"); if (err) { err.textContent = msg; err.hidden = false; } }
        else { input.removeAttribute("aria-invalid"); if (err) { err.textContent = ""; err.hidden = true; } }
      };
      var collect = function () {
        var data = {};
        new FormData(form).forEach(function (v, k) { data[k] = String(v).trim(); });
        data.consent = !!form.elements.consent.checked;
        data.noticeVersion = text(inquiry.noticeVersion);
        data.page = location.href;
        return data;
      };
      var validate = function (data) {
        var first = null;
        var mark = function (name, msg) { fieldError(name, msg); if (msg && !first) first = form.elements[name]; };
        mark("name", data.name ? "" : "이름 또는 단체명을 적어 주세요.");
        var digits = (data.phone || "").replace(/[^0-9]/g, "");
        mark("phone", digits.length >= 9 && digits.length <= 15 ? "" : "연락 가능한 전화번호를 적어 주세요.");
        var emailOk = !data.email || /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(data.email);
        if (data.purpose === "business" && !data.email) mark("email", "기업·단체 문의는 견적을 받을 이메일이 필요합니다.");
        else mark("email", emailOk ? "" : "이메일 형식을 확인해 주세요.");
        mark("message", data.message ? "" : "문의 내용을 적어 주세요.");
        mark("consent", data.consent ? "" : "문의 접수를 위한 개인정보 수집·이용 안내를 확인해 주세요.");
        if (first) {
          setStatus(first.name === "consent" ? "문의 접수를 위한 개인정보 수집·이용 안내를 확인해 주세요." : "이름과 연락처, 문의 내용을 확인해 주세요.", "err");
          first.focus();
          return false;
        }
        return true;
      };
      ["name", "phone", "email", "message"].forEach(function (n) {
        var el = form.elements[n]; if (el) el.addEventListener("input", function () { fieldError(n, ""); });
      });
      if (form.elements.consent) form.elements.consent.addEventListener("change", function () { fieldError("consent", ""); });

      var summaryText = function (data) {
        var purposeLabel = purposeSel ? purposeSel.options[purposeSel.selectedIndex].text : data.purpose;
        var spaceLabel = spaceSel && !spaceSel.closest(".field").hidden ? spaceSel.options[spaceSel.selectedIndex].text : "";
        return [
          "[소셜팩토리 문의] " + purposeLabel + (spaceLabel ? " · " + spaceLabel : ""),
          "이름: " + data.name, "연락처: " + data.phone, "이메일: " + (data.email || "-"),
          data.company ? "회사·단체: " + data.company : null,
          "희망 일시: " + (data.when || "-"), "인원: " + (data.people || "-"),
          data.meetingType ? "모임 유형: " + data.meetingType : null,
          data.schedule ? "정기 일정: " + data.schedule : null,
          "", data.message
        ].filter(function (l) { return l !== null; }).join("\n");
      };

      var showFail = function (data, msg) {
        setStatus(msg || "문의가 접수되지 않았습니다. 작성 내용은 남아 있습니다. 다시 보내거나 아래 상담 채널로 연락해 주세요.", "err");
        if (btn) { btn.disabled = false; btn.textContent = "다시 보내기"; }
        if (!failBox) return;
        failBox.hidden = false;
        var email = text(get("contact.email"));
        var mailBtn = $("[data-fail-mail]", failBox);
        var copyBtn = $("[data-fail-copy]", failBox);
        var manual = $("[data-fail-manual]", failBox);
        var copyStatus = $("[data-fail-status]", failBox);
        var channels = $("[data-fail-channels]", failBox);
        var none = $("[data-fail-none]", failBox);
        var body = summaryText(data);
        if (channels) channels.hidden = visibleChannels === 0;
        if (none) none.hidden = visibleChannels > 0 || !!email;
        if (mailBtn) {
          mailBtn.hidden = !email;
          mailBtn.href = email ? "mailto:" + email + "?subject=" + encodeURIComponent(body.split("\n")[0]) + "&body=" + encodeURIComponent(body) : "#";
          mailBtn.onclick = function () { if (copyStatus) { copyStatus.textContent = "메일 작성 화면이 열립니다. 메일을 보내야 문의가 전달됩니다."; copyStatus.className = "form-status warn"; } };
        }
        if (copyBtn) {
          copyBtn.hidden = channelList.length === 0;
          copyBtn.onclick = function () {
            var ok = function () { if (copyStatus) { copyStatus.textContent = "문의 내용을 복사했습니다. 아래 상담 채널에 붙여넣어 보내주세요."; copyStatus.className = "form-status ok"; } };
            var fail = function () {
              if (copyStatus) { copyStatus.textContent = "자동 복사가 되지 않았습니다. 아래 내용을 선택해 복사하거나 상담 채널로 연락해 주세요."; copyStatus.className = "form-status warn"; }
              if (manual) { manual.hidden = false; manual.value = body; manual.focus(); manual.select(); }
            };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(body).then(ok, fail); else fail();
          };
        }
        if (manual) { manual.hidden = true; manual.value = body; }
        failBox.scrollIntoView({ behavior: "smooth", block: "nearest" });
      };

      var showDone = function (receipt) {
        if (failBox) failBox.hidden = true;
        form.hidden = true;
        if (doneBox) {
          doneBox.hidden = false;
          var r = $("[data-receipt]", doneBox); if (r) r.textContent = receipt || "";
          var note = $("[data-reply-note]", doneBox); if (note) { note.textContent = text(inquiry.replyNote); note.hidden = !text(inquiry.replyNote); }
          doneBox.scrollIntoView({ behavior: "smooth", block: "start" });
          var again = $("[data-form-again]", doneBox);
          if (again) again.onclick = function () {
            form.reset(); if (subId) subId.value = newId(); syncPurpose(); setStatus("", "");
            doneBox.hidden = true; form.hidden = false; if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
            form.elements.name.focus();
          };
        }
      };

      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var data = collect();
        if (data.website) { showDone("SF-000000-0000"); return; } // 스팸 봇
        if (!validate(data)) return;
        if (btn) { btn.disabled = true; }
        setStatus("문의를 보내고 있습니다.", "");
        if (failBox) failBox.hidden = true;
        var timer = setTimeout(function () { }, 0);
        var ctrl = ("AbortController" in window) ? new AbortController() : null;
        if (ctrl) timer = setTimeout(function () { ctrl.abort(); }, 15000);
        // 모임 유형은 서버에 따로 칸이 없어 문의 내용 맨 앞에 붙여 보낸다
        var payload = {};
        Object.keys(data).forEach(function (k) { payload[k] = data[k]; });
        if (payload.meetingType) payload.message = "[모임 유형] " + payload.meetingType + "\n" + payload.message;
        delete payload.meetingType;
        fetch("/api/inquiry", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: ctrl ? ctrl.signal : undefined })
          .then(function (r) { return r.json().then(function (j) { return { status: r.status, j: j || {} }; }, function () { return { status: r.status, j: {} }; }); })
          .then(function (res) {
            clearTimeout(timer);
            if (res.j && res.j.ok && res.j.receipt) { showDone(res.j.receipt); return; }
            if (res.status === 400 && res.j && res.j.error === "invalid") {
              var map = { name: "이름 또는 단체명을 적어 주세요.", phone: "연락 가능한 전화번호를 적어 주세요.", email: "이메일을 확인해 주세요.", message: "문의 내용을 적어 주세요.", consent: "문의 접수를 위한 개인정보 수집·이용 안내를 확인해 주세요." };
              (res.j.fields || []).forEach(function (f) { if (map[f]) fieldError(f, map[f]); });
              setStatus("입력 내용을 확인해 주세요.", "err");
              if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
              return;
            }
            if (res.status === 429) { setStatus("짧은 시간에 여러 번 보내셨습니다. 잠시 후 다시 시도해 주세요.", "err"); if (btn) { btn.disabled = false; btn.textContent = btnLabel; } return; }
            showFail(data);
          })
          .catch(function () { clearTimeout(timer); showFail(data); });
      });
    }
  }

  /* ---------- 평면도 ---------- */
  $$(".floorplan .zone[data-target]").forEach(function (z) {
    var go = function () {
      var t = document.getElementById(z.getAttribute("data-target"));
      if (!t) return;
      t.scrollIntoView({ behavior: "smooth", block: "start" });
      $$(".is-target").forEach(function (e) { e.classList.remove("is-target"); });
      t.classList.add("is-target");
      setTimeout(function () { t.classList.remove("is-target"); }, 2400);
    };
    z.addEventListener("click", go);
    z.addEventListener("keydown", function (e) { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); go(); } });
    var title = document.createElementNS("http://www.w3.org/2000/svg", "title");
    var name = z.querySelector(".z-name"); title.textContent = (name ? name.textContent : "") + " 안내로 이동";
    z.appendChild(title);
  });

  /* ---------- 활용 예시 필터 ---------- */
  var chips = $$(".chips .chip");
  if (chips.length) {
    var scenes = $$(".scenes .scene");
    var moreBtn = $("[data-scenes-more]");
    var LIMIT = 6, expanded = false, currentF = "all";
    var applyF = function () {
      var shown = 0;
      scenes.forEach(function (s) {
        var tags = (s.getAttribute("data-tags") || "").split(" ");
        var ok = currentF === "all" || tags.indexOf(currentF) >= 0;
        if (ok && !expanded && shown >= LIMIT) ok = false;
        s.hidden = !ok; if (ok) shown++;
      });
      var total = scenes.filter(function (s) { var t = (s.getAttribute("data-tags") || "").split(" "); return currentF === "all" || t.indexOf(currentF) >= 0; }).length;
      if (moreBtn) { moreBtn.hidden = expanded || total <= LIMIT; moreBtn.textContent = "활용 예시 " + (total - LIMIT) + "개 더 보기"; }
    };
    chips.forEach(function (c) {
      c.setAttribute("aria-pressed", c.classList.contains("is-on") ? "true" : "false");
      c.addEventListener("click", function () {
        chips.forEach(function (x) { x.classList.remove("is-on"); x.setAttribute("aria-pressed", "false"); });
        c.classList.add("is-on"); c.setAttribute("aria-pressed", "true");
        currentF = c.getAttribute("data-filter") || "all"; expanded = false; applyF();
      });
    });
    if (moreBtn) moreBtn.addEventListener("click", function () { expanded = true; applyF(); });
    applyF();
  }

  /* ---------- 라이트박스 (초점 이동 · 복귀) ---------- */
  var lbLinks = $$("[data-lightbox]");
  if (lbLinks.length) {
    var lb = document.createElement("div");
    lb.className = "lightbox"; lb.setAttribute("role", "dialog"); lb.setAttribute("aria-modal", "true"); lb.setAttribute("aria-label", "이미지 크게 보기"); lb.hidden = true;
    lb.innerHTML = '<button class="lb-close" type="button" aria-label="닫기">×</button><button class="lb-nav lb-prev" type="button" aria-label="이전 이미지">‹</button><img alt=""><button class="lb-nav lb-next" type="button" aria-label="다음 이미지">›</button><div class="lb-cap"></div>';
    document.body.appendChild(lb);
    var lbImg = $("img", lb), lbCap = $(".lb-cap", lb), idx = 0, opener = null;
    var visible = function () { return lbLinks.filter(function (a) { return a.offsetParent !== null; }); };
    var list = lbLinks;
    var show = function (i) {
      idx = (i + list.length) % list.length;
      var a = list[idx], im = a.querySelector("img");
      var alt = im ? im.alt : (a.getAttribute("data-alt") || "");
      lbImg.src = a.getAttribute("href"); lbImg.alt = alt;
      var tag = a.getAttribute("data-img-tag") || (a.closest("[data-img-tag]") ? a.closest("[data-img-tag]").getAttribute("data-img-tag") : "");
      lbCap.textContent = [alt, tag].filter(Boolean).join(" · ");
    };
    var open = function (a) {
      opener = a; list = visible(); if (!list.length) list = lbLinks;
      show(Math.max(0, list.indexOf(a)));
      lb.hidden = false;
      document.body.classList.add("lb-locked");
      requestAnimationFrame(function () { lb.classList.add("is-open"); setTimeout(function () { $(".lb-close", lb).focus(); }, 30); });
    };
    var close = function () {
      lb.classList.remove("is-open"); lb.hidden = true; document.body.classList.remove("lb-locked"); lbImg.src = "";
      if (opener && opener.focus) opener.focus();
    };
    lbLinks.forEach(function (a) { a.addEventListener("click", function (e) { e.preventDefault(); open(a); }); });
    $(".lb-close", lb).addEventListener("click", close);
    $(".lb-prev", lb).addEventListener("click", function () { show(idx - 1); });
    $(".lb-next", lb).addEventListener("click", function () { show(idx + 1); });
    lb.addEventListener("click", function (e) { if (e.target === lb) close(); });
    document.addEventListener("keydown", function (e) {
      if (lb.hidden) return;
      if (e.key === "Escape") { close(); return; }
      if (e.key === "ArrowLeft") show(idx - 1);
      else if (e.key === "ArrowRight") show(idx + 1);
      else if (e.key === "Tab") {
        var focusables = $$("button", lb);
        var first = focusables[0], last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
  }

  /* ---------- 3D 둘러보기 인라인 임베드 ---------- */
  var embed = $("#tour-embed");
  if (embed) {
    var frame = $("iframe", embed);
    $$("[data-tour-embed]").forEach(function (b) {
      b.addEventListener("click", function () {
        if (!frame.getAttribute("src")) frame.setAttribute("src", frame.getAttribute("data-src"));
        embed.hidden = false;
        embed.scrollIntoView({ behavior: "smooth", block: "start" });
        var closeBtn = $("[data-tour-close]", embed); if (closeBtn) closeBtn.focus();
      });
    });
    $$("[data-tour-close]").forEach(function (b) {
      b.addEventListener("click", function () {
        embed.hidden = true; frame.removeAttribute("src");
        var openBtn = $("[data-tour-embed]"); if (openBtn) openBtn.focus();
      });
    });
  }

  /* ---------- 메인 소개 영상 (화면에 보일 때만 재생 · 동작 줄이기 설정 존중) ---------- */
  $$(".hv-film").forEach(function (film) {
    var v = $("video", film), btn = $("[data-video-toggle]", film);
    if (!v) return;
    var mm = function (q) { return window.matchMedia && window.matchMedia(q).matches; };
    var saveData = navigator.connection && navigator.connection.saveData;
    var userPaused = mm("(prefers-reduced-motion: reduce)") || !!saveData;
    var loaded = false;
    var setState = function (paused) {
      film.classList.toggle("is-paused", paused);
      if (btn) btn.setAttribute("aria-label", paused ? "소개 영상 재생" : "소개 영상 일시정지");
    };
    var play = function () {
      if (!loaded) {
        loaded = true;
        var sm = mm("(max-width: 700px)");
        var mp4 = v.canPlayType && v.canPlayType('video/mp4; codecs="avc1.640028"');
        var webm = v.canPlayType && v.canPlayType('video/webm; codecs="vp9"');
        var key = (!mp4 && webm) ? (sm ? "data-webm-sm" : "data-webm") : (sm ? "data-src-sm" : "data-src");
        v.src = v.getAttribute(key);
      }
      var p = v.play();
      if (p && p.catch) p.catch(function () { setState(true); });
    };
    v.addEventListener("playing", function () { film.classList.add("is-playing"); setState(false); });
    v.addEventListener("pause", function () { setState(true); });
    v.addEventListener("error", function () { film.classList.remove("is-playing"); if (btn) btn.hidden = true; });
    setState(userPaused);
    if (btn) {
      btn.hidden = false;
      btn.addEventListener("click", function () {
        if (v.paused) { userPaused = false; play(); } else { userPaused = true; v.pause(); }
      });
    }
    if ("IntersectionObserver" in window) {
      new IntersectionObserver(function (entries) {
        entries.forEach(function (e) {
          if (e.isIntersecting) { if (!userPaused) play(); }
          else if (!v.paused) v.pause();
        });
      }, { threshold: 0.2 }).observe(film);
    } else if (!userPaused) play();
  });

  /* ---------- 조감도: 번호와 목록을 함께 강조 ---------- */
  $$(".aerial-map").forEach(function (map) {
    $$("[data-am]", map).forEach(function (el) {
      var k = el.getAttribute("data-am");
      function set(on) { $$('[data-am="' + k + '"]', map).forEach(function (x) { x.classList.toggle("is-hot", on); }); }
      el.addEventListener("mouseenter", function () { set(true); });
      el.addEventListener("mouseleave", function () { set(false); });
      el.addEventListener("focus", function () { set(true); });
      el.addEventListener("blur", function () { set(false); });
    });
  });

  /* ---------- 방문 통계 (관리자 KPI) — js/visit.js 를 늦게 불러와 화면 표시를 막지 않습니다 ---------- */
  (function () {
    if (window.__sfVisitLoader) return;
    window.__sfVisitLoader = true;
    var s = document.createElement("script");
    s.src = "/js/visit.js?v=20261116"; s.async = true; s.defer = true;
    (document.head || document.documentElement).appendChild(s);
  })();
})();
