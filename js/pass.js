/* 코워킹 이용권 온라인 구매 (/pass) — 상품·가격은 서버(토스프론트 상품표)에서 받고, 금액은 서버가 다시 계산합니다. */
(function () {
  var $ = function (s, r) { return (r || document).querySelector(s); };
  var $$ = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var esc = function (s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); };
  var won = function (n) { return Number(n || 0).toLocaleString("ko-KR"); };
  var form = $("[data-pass-form]"), status = $("[data-pass-status]");
  if (!form) return;
  var wanted = new URLSearchParams(location.search).get("p") || "";
  var products = [];
  var MSG = {
    "pay-off": "지금은 온라인 결제를 잠시 쓸 수 없습니다. 아래 이용권은 4층 현장 키오스크에서 같은 가격으로 바로 구매할 수 있습니다.",
    "rate-limit": "잠시 후 다시 시도해 주세요.",
    "request-conflict": "주문 내용이 바뀌었습니다. 화면을 새로고침한 뒤 다시 시도해 주세요.",
    "pay-rejected": "결제 요청이 거절되었습니다. 잠시 후 다시 시도해 주세요.",
    "pay-account-not-configured": "결제 연결을 확인하고 있습니다. 카카오톡으로 문의해 주세요.",
    "default": "결제를 시작하지 못했습니다. 잠시 후 다시 시도하거나 카카오톡으로 문의해 주세요."
  };
  var err = function (key, text) { var el = $('[data-err="' + key + '"]', form); if (el) { el.textContent = text || ""; el.hidden = !text; } };
  var notice = function (text) { var el = $("[data-pass-notice]"); el.textContent = text || ""; el.hidden = !text; };
  var selected = function () { var r = $('input[name="productId"]:checked', form); return r ? products.filter(function (p) { return p.id === r.value; })[0] : null; };
  var total = function () { var p = selected(); $("[data-pass-total]").textContent = won(p ? p.price : 0); };

  fetch("/api/shop/passes", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
    products = (j && j.products) || [];
    if (!j || !j.ok || !products.length) { status.textContent = "이용권 목록을 불러오지 못했습니다. 4층 현장 키오스크에서 구매하거나 카카오톡으로 문의해 주세요."; return; }
    var groups = [];
    products.forEach(function (p) { var g = groups.filter(function (x) { return x.name === p.category; })[0]; if (!g) groups.push(g = { name: p.category, items: [] }); g.items.push(p); });
    $("[data-pass-list]").innerHTML = groups.map(function (g) {
      return '<p class="pass-group-title">' + esc(g.name) + "</p>" + g.items.map(function (p) {
        return '<label class="pass-option"><input type="radio" name="productId" value="' + esc(p.id) + '"><span class="po-body"><span class="po-name">' + esc(p.name) + '</span><span class="po-short">' + esc(p.short || p.duration) + '</span></span><span class="po-price">' + (p.listPrice && p.listPrice > p.price ? "<s>" + won(p.listPrice) + "원</s>" : "") + won(p.price) + "원</span></label>";
      }).join("");
    }).join("");
    var first = $$('input[name="productId"]', form).filter(function (r) { return r.value === wanted; })[0] || $('input[name="productId"]', form);
    if (first) first.checked = true;
    $$('input[name="productId"]', form).forEach(function (r) { r.addEventListener("change", function () { err("productId", ""); total(); }); });
    total();
    form.hidden = false;
    // 결제가 꺼져 있으면 목록과 가격만 보여 주고 현장 키오스크로 안내합니다.
    if (!j.ready) { status.textContent = MSG["pay-off"]; form.classList.add("is-off"); $$('input[name="productId"]', form).forEach(function (r) { r.disabled = true; }); return; }
    status.hidden = true;
  }).catch(function () { status.textContent = "이용권 목록을 불러오지 못했습니다. 잠시 후 다시 열거나, 4층 현장 키오스크에서 구매해 주세요."; });

  var reqs = ["agreeTerms", "agreePrivacy", "agreeRefund"].map(function (n) { return form.elements[n]; });
  var all = $("[data-agree-all]", form);
  all.addEventListener("change", function () { reqs.forEach(function (c) { c.checked = all.checked; }); err("agree", ""); });
  reqs.forEach(function (c) { c.addEventListener("change", function () { all.checked = reqs.every(function (x) { return x.checked; }); if (all.checked) err("agree", ""); }); });
  ["name", "phone"].forEach(function (k) { form.elements[k].addEventListener("input", function () { err(k, ""); }); });

  var attempt = null;
  form.addEventListener("submit", function (e) {
    e.preventDefault(); notice("");
    if (form.classList.contains("is-off")) return;
    var el = form.elements, ok = true, p = selected();
    if (!p) { err("productId", "이용권을 골라 주세요."); ok = false; }
    if (!el.name.value.trim()) { err("name", "이름을 적어 주세요."); ok = false; }
    if (!/^01[016789]\d{7,8}$/.test(el.phone.value.replace(/[^0-9]/g, ""))) { err("phone", "휴대폰 번호를 확인해 주세요."); ok = false; }
    if (!reqs.every(function (c) { return c.checked; })) { err("agree", "필수 항목에 모두 동의해 주세요."); ok = false; }
    if (!ok) { var bad = $(".field-err:not([hidden])", form); if (bad) bad.scrollIntoView({ block: "center", behavior: "smooth" }); return; }
    var payload = { productId: p.id, qty: 1, name: el.name.value.trim(), phone: el.phone.value.trim(), email: "", memo: "", payMethod: "card",
      device: /Mobi|Android|iPhone/i.test(navigator.userAgent) ? "mobile" : "pc", agreeTerms: true, agreePrivacy: true, agreeRefund: true, website: el.website.value };
    // 같은 내용으로 다시 누르면 같은 결제 요청을 이어서 엽니다 (이중 결제 방지).
    var fingerprint = JSON.stringify(payload);
    try { attempt = JSON.parse(sessionStorage.getItem("sf_pass_attempt") || "null") || attempt; } catch (x) {}
    if (!attempt || attempt.fingerprint !== fingerprint) attempt = { fingerprint: fingerprint, id: crypto.randomUUID() };
    try { sessionStorage.setItem("sf_pass_attempt", JSON.stringify(attempt)); } catch (x) {}
    payload.requestId = attempt.id;
    var btn = $("[data-pass-submit]"); btn.disabled = true;
    fetch("/api/orders", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (j) {
        if (!j.ok) {
          btn.disabled = false;
          if (j.error === "pay-rejected") { attempt = null; try { sessionStorage.removeItem("sf_pass_attempt"); } catch (x) {} }
          if (j.error === "invalid" && j.fields) {
            if (j.fields.productId) notice("이용권 정보가 바뀌었습니다. 화면을 새로고침한 뒤 다시 골라 주세요.");
            if (j.fields.name) err("name", "이름을 적어 주세요.");
            if (j.fields.phone) err("phone", "휴대폰 번호를 확인해 주세요.");
            if (j.fields.agree) err("agree", "필수 항목에 모두 동의해 주세요.");
            if (!j.fields.productId && !j.fields.name && !j.fields.phone && !j.fields.agree) notice(MSG["default"]);
          } else notice(MSG[j.error] || MSG["default"]);
          return;
        }
        try { sessionStorage.setItem("sf_last_order", JSON.stringify({ oid: j.oid, t: j.token })); } catch (x) {}
        try {
          var dest = new URL(j.pay && j.pay.url);
          var payapp = dest.hostname === "payapp.kr" || /\.payapp\.kr$/.test(dest.hostname);
          if (j.pay.mode !== "payapp" || dest.protocol !== "https:" || dest.username || dest.password || dest.port || !(payapp || (dest.origin === location.origin && dest.pathname === "/order-complete"))) throw new Error("payment-url");
          location.assign(dest.href);
        } catch (x) { btn.disabled = false; notice("결제창 주소를 확인하지 못했습니다. 카카오톡으로 문의해 주세요."); }
      })
      .catch(function () { btn.disabled = false; notice("연결이 원활하지 않습니다. 이미 결제했다면 다시 결제하지 말고 비회원 주문 조회에서 확인해 주세요."); });
  });
})();
