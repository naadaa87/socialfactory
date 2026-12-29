/* 소셜팩토리 토스프론트 플러그인 — 이용권 선택 → 휴대폰 번호 → 개인정보 안내 동의 → 금액 확인 → 카드 결제 → 완료
   화면은 모두 토스 SDK Template API(renderIdlePage · renderSelectPage · renderInputPage · renderAgreementPage · renderOrderPage · renderResultPage)로 그립니다.
   결제는 sdk.payment.requestPayment, 응답 유실 복구는 sdk.payment.getPayment, 단말기 토큰 · 진행 중 결제는 sdk.storage 를 씁니다.
   직원용 카드 결제 취소는 sdk.payment.requestPaymentCancel · getPaymentCancel 을 씁니다 (이용권 고르기 화면의 '관리').

   결제 순서
   1) 서버(/api/kiosk/intents)가 고객을 찾고 금액 · 부가세 · 결제 식별자(paymentKey)를 정해 줍니다.
   2) paymentKey 를 단말기 저장소에 적어 둔 뒤 requestPayment 를 부릅니다.
   3) 결과를 서버(/api/kiosk/result)에 보고합니다. 서버가 이용권을 1장만 발급합니다 (같은 보고가 여러 번 가도 안전).
   4) 보고가 실패하면 저장소에 남겨 두고, 대기 화면으로 돌아올 때마다 getPayment 로 다시 확인해 보고합니다. */
(function () {
  "use strict";
  var sdk = window.TossFrontSDK;
  var CFG = window.SF_PLUGIN || {};
  var UI = window.SF_KIOSK_UI;
  var API = String(CFG.apiBase || "").replace(/\/+$/, "");
  var K_TOKEN = "sf_kiosk_token", K_PENDING = "sf_kiosk_pending", K_CANCEL = "sf_kiosk_pending_cancel", K_LOGS = "sf_kiosk_error_logs";
  var isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);

  // 이 PC 브라우저에서 시험할 때만: 토스 예제(sdk.js)와 같은 방식으로 단말기 · 매장 정보를 흉내 냅니다.
  if (isLocal && sdk && typeof sdk.overrides === "function") {
    sdk.overrides({ serialNumber: "000000000000000", merchant: { id: 0, name: "테스트 매장", businessNumber: "0000000000" } });
  }

  var won = function (n) { return Number(n || 0).toLocaleString("ko-KR") + "원"; };
  var digits = function (v) { return String(v || "").replace(/[^0-9]/g, ""); };
  var imageUrl = function (name) { return name ? new URL("images/" + name, location.href).href : undefined; };
  var toast = function (message, icon) { try { sdk.template.openToast(icon ? { message: message, icon: icon } : { message: message }); } catch (e) { console.log(message); } };

  var screenVersion = 0, selectedGroup = null, inactivityTimer = null, privateScreen = false;
  function renewInactivity() {
    clearTimeout(inactivityTimer); inactivityTimer = null;
    if (!privateScreen || typeof document === "undefined") return;
    inactivityTimer = setTimeout(function () { if (!paying) renderIdle(); }, 120000);
  }
  function render(method, params) {
    var version = ++screenVersion;
    // 고객 번호와 직원 결제 목록을 두고 떠나면 2분 뒤 지웁니다. 카드 승인·보고 중에는 적용하지 않습니다.
    privateScreen = method === "renderInputPage" || method === "renderAgreementPage" || method === "renderOrderPage" ||
      ((method === "renderSelectPage" || method === "renderSelectGridPage") && params.options && params.options.length > 0);
    renewInactivity();
    sdk.template[method](params);
    return version;
  }
  function waiting(title, subtitle, onBack) {
    return render("renderSelectPage", { title: title, subtitle: subtitle, options: [], onBack: onBack });
  }
  function returnToCategories() {
    if (PRODUCTS.length) showCategories(PRODUCTS); else startPurchase();
  }

  /* ---------- 터치 피드백 ---------- */
  var touchFeedbackReady = false, idleTapAction = null, idleTapTimer = null;
  function finishIdleTap() {
    var action = idleTapAction;
    idleTapAction = null; clearTimeout(idleTapTimer); idleTapTimer = null;
    if (action) action();
  }
  function afterIdleTap(action, fallbackMs) {
    return function () {
      if (!touchFeedbackReady) return action();
      if (idleTapAction) return;
      // 대기 화면은 pointerup에서 콜백을 부릅니다. 뒤따르는 click이 끝난 뒤
      // 화면을 바꿔 같은 터치가 새 전화번호 키패드의 0으로 이어지지 않게 합니다.
      idleTapAction = action;
      idleTapTimer = setTimeout(finishIdleTap, fallbackMs || 40);
    };
  }
  function installTouchFeedback() {
    if (typeof document === "undefined" || !document.addEventListener) return;
    var app = document.getElementById("app"), lastControl = null, lastSoundAt = 0;
    if (!app) return;
    touchFeedbackReady = true;
    var gestureControl = null;
    document.addEventListener("pointerdown", function (event) {
      renewInactivity();
      var target = event.target && event.target.closest ? event.target : null;
      gestureControl = target && app.contains(target) ? target.closest("button, [role='button']") : null;
    }, true);
    document.addEventListener("pointercancel", function () { gestureControl = null; }, true);
    document.addEventListener("click", function (event) {
      var target = event.target && (event.target.closest ? event.target : event.target.parentElement);
      if (!target || !app.contains(target)) { gestureControl = null; return; }
      renewInactivity();
      var clickedControl = target.closest("button, [role='button']");
      if (event.detail > 0 && gestureControl && gestureControl.isConnected === false && clickedControl !== gestureControl) {
        // 이전 화면에서 시작한 터치가 새 키패드에 숫자를 넣는 것을 막습니다.
        gestureControl = null; event.preventDefault(); event.stopPropagation(); return;
      }
      gestureControl = null;
      if (idleTapAction) {
        clearTimeout(idleTapTimer);
        idleTapTimer = setTimeout(finishIdleTap, 0);
      }
      var control = target.closest("button, [role='button'], [role='checkbox'], input[type='checkbox']");
      if (!control || control.disabled || control.getAttribute("aria-disabled") === "true") return;
      // 기본 전화번호·숫자 키패드는 숫자 키에서 이미 SDK 터치음을 냅니다.
      // 지우기·화면 이동·선택·확인 등 소리가 없는 버튼만 보완합니다.
      if (control.tagName === "TD" && /^\d$/.test(control.getAttribute("aria-label") || "")) return;
      var now = Date.now();
      if (control === lastControl && now - lastSoundAt < 30) return;
      lastControl = control; lastSoundAt = now;
      if (sdk.app && typeof sdk.app.playTouchSound === "function") {
        try { Promise.resolve(sdk.app.playTouchSound()).catch(function () {}); } catch (_) {}
      }
    }, true);
  }

  /* ---------- 저장소 (sdk.storage: 문자열만 저장) ---------- */
  var storedValues = {}, storageReads = {}, storageVersions = {};
  function cacheStorage(key) { return key === K_PENDING || key === K_CANCEL || key === K_LOGS; }
  function storageError() { var e = new Error("단말기 저장소를 확인하지 못했어요.\n재시작 후 다시 시도해 주세요."); e.code = "STORAGE_UNAVAILABLE"; return e; }
  function sget(key, required) {
    if (cacheStorage(key) && Object.prototype.hasOwnProperty.call(storedValues, key)) return Promise.resolve(storedValues[key]);
    if (cacheStorage(key) && storageReads[key]) return required ? storageReads[key].then(function () { return sget(key, true); }) : storageReads[key];
    var version = storageVersions[key] || 0;
    var read = sdk.storage.get({ key: key }).then(function (r) {
      var value = r && r.value != null ? r.value : null;
      if (cacheStorage(key) && version === (storageVersions[key] || 0)) storedValues[key] = value;
      return value;
    }).catch(function () { if (required) throw storageError(); return null; }).finally(function () { if (storageReads[key] === read) delete storageReads[key]; });
    if (cacheStorage(key)) storageReads[key] = read;
    return read;
  }
  function changeStored(key, value, remove, required) {
    var version = storageVersions[key] = (storageVersions[key] || 0) + 1;
    delete storedValues[key]; delete storageReads[key];
    var write = remove ? sdk.storage.remove({ key: key }) : sdk.storage.set({ key: key, value: value });
    return write.then(function () {
      if (cacheStorage(key) && version === storageVersions[key]) storedValues[key] = value;
    }).catch(function (e) {
      if (version === storageVersions[key]) delete storedValues[key];
      if (!remove) console.error("storage.set", e);
      if (required) throw storageError();
    });
  }
  function sset(key, value, required) { return changeStored(key, value, false, required); }
  function sdel(key, required) { return changeStored(key, null, true, required); }
  // 복구가 끝나지 않은 거래를 다음 거래로 덮지 않습니다. 저장 확인 전에는 카드창을 열지 않습니다.
  function reserveRecovery(key, value) {
    return sget(key, true).then(function (previous) {
      // 대기 화면에서 시작한 복구와 경쟁하지 않고 같은 복구 완료를 기다립니다.
      return (previous && key === K_PENDING ? recoverPending(true) : Promise.resolve()).then(function (canDefer) {
        return sget(key, true).then(function (remaining) { return { remaining: remaining, canDefer: canDefer }; });
      }).then(function (state) {
        var remaining = state.remaining;
        if (remaining) {
          var e = new Error("이전 거래를 확인하고 있어요.\n다시 결제하지 말고\n직원에게 문의해 주세요."); e.code = "RECOVERY_PENDING";
          if (key === K_PENDING) {
            var old; try { old = JSON.parse(remaining); } catch (_) {}
            if (old && old.paymentKey) {
              if (state.canDefer) {
                var next = JSON.parse(value);
                // 서버에 원거래가 보존되고 새 구매 번호가 안전하다고 확인받은 뒤 교체합니다.
                return api("/api/kiosk/recovery", { action: "defer", paymentKey: old.paymentKey, nextPaymentKey: next.paymentKey }, { timeoutMs: 3000 }).then(function (j) {
                  if (j.deferred !== true && j.settled !== true) throw e;
                  return sset(key, value, true);
                });
              }
              logFailure("PAYMENT_RECOVERY_FAILED", old.paymentKey, e);
            }
          }
          throw e;
        }
        return sset(key, value, true);
      });
    });
  }

  /* ---------- 서버 ---------- */
  var token = null;
  function api(path, body, opt) {
    opt = opt || {};
    var ctrl = typeof AbortController === "function" ? new AbortController() : null;
    var t = ctrl ? setTimeout(function () { ctrl.abort(); }, opt.timeoutMs || 15000) : null;
    var headers = { "Content-Type": "application/json" };
    if (token && !opt.noAuth) headers.Authorization = "Bearer " + token;
    return fetch(API + path, { method: body === undefined ? "GET" : "POST", headers: headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctrl ? ctrl.signal : undefined })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (r.ok && j.ok !== false) return j;
          var e = new Error(j.message || j.error || ("HTTP " + r.status)); e.status = r.status; e.code = j.code || j.error || ""; throw e;
        });
      }, function () { var e = new Error("서버에 연결하지 못했어요"); e.code = "NETWORK"; throw e; })
      .finally(function () { if (t) clearTimeout(t); });
  }
  // 장애 기록에는 전화번호·SDK 응답·PIN·토큰을 넣지 않습니다. paymentKey는 결제 대조를 위해 원문 보관합니다.
  var logSending = false;
  function errorCode(e) {
    var message = typeof e === "string" ? e : e && e.message;
    var known = /\b(PAYMENT_NOT_FOUND|INVALID_PARAMS)\b/.exec(String(message || ""));
    var code = String(e && e.code || (e && e.status ? "HTTP_" + e.status : known ? known[1] : "UNKNOWN")).toUpperCase();
    return /^[A-Z0-9_-]{1,40}$/.test(code) ? code : "SDK_ERROR";
  }
  function flushLogs() {
    if (logSending || !token) return Promise.resolve();
    logSending = true;
    return sget(K_LOGS).then(function (raw) {
      var queue; try { queue = JSON.parse(raw || "[]"); } catch (_) { queue = []; }
      if (!Array.isArray(queue) || !queue.length) return;
      var batch = queue.slice(0, 10), ids = batch.map(function (x) { return x.eventId; });
      return api("/api/kiosk/logs", { events: batch }).then(function () {
        return sget(K_LOGS).then(function (latest) {
          var all; try { all = JSON.parse(latest || "[]"); } catch (_) { all = []; }
          return sset(K_LOGS, JSON.stringify(all.filter(function (x) { return ids.indexOf(x.eventId) < 0; })));
        });
      }).catch(function () { /* 서버 장애 중에는 단말기 저장소에 남겨 다음 접속 때 전송 */ });
    }).finally(function () { logSending = false; });
  }
  function logFailure(kind, paymentKey, e) {
    if (!paymentKey || !token) return Promise.resolve();
    var item = {
      eventId: "K" + Date.now().toString(36) + Math.random().toString(36).slice(2, 12),
      kind: kind, paymentKey: paymentKey, code: errorCode(e),
      httpStatus: Number(e && e.status) || 0
    };
    return sget(K_LOGS).then(function (raw) {
      var queue; try { queue = JSON.parse(raw || "[]"); } catch (_) { queue = []; }
      if (!Array.isArray(queue)) queue = [];
      queue.push(item);
      return sset(K_LOGS, JSON.stringify(queue.slice(-50))).then(flushLogs);
    });
  }
  // 결제 결과 보고는 네트워크가 잠깐 끊겨도 몇 번 더 시도합니다.
  function report(paymentKey, result) {
    var body = { paymentKey: paymentKey, type: result.type };
    if (result.type === "SUCCESS") body.response = result.response;
    if (result.message) body.message = String(result.message).slice(0, 200);
    var tries = 0;
    function once() {
      tries++;
      return api("/api/kiosk/result", body).catch(function (e) {
        if (tries < 4 && (e.code === "NETWORK" || e.status >= 500)) return new Promise(function (res) { setTimeout(res, 800 * tries); }).then(once);
        throw e;
      });
    }
    return once();
  }
  function onAuthError(e) {
    if (e && e.code === "staff-auth") { staffToken = null; toast("관리 화면에 다시 들어가 주세요.", "error"); startStaff(); return true; }
    if (e && (e.status === 401 || e.code === "DEVICE_AUTH")) { token = null; sdel(K_TOKEN); toast("단말기 연결이 해제됐어요. 다시 연결해 주세요.", "error"); renderPair(); return true; }
    return false;
  }

  /* ---------- 단말기 연결 (처음 한 번) ---------- */
  function renderPair() {
    render("renderOnboardingPage", {
      title: "단말기를 연결해 주세요",
      inputs: { code: { label: "연결 코드 (8자리)", type: "text", placeholder: "관리자에서 만든 연결 코드" } },
      onSubmit: function (values) {
        var code = String((values && values.code) || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
        if (code.length !== 8) { toast("연결 코드 8자리를 확인해 주세요.", "error"); return; }
        return sdk.app.getSerialNumber().catch(function () { return {}; }).then(function (sn) {
          return api("/api/kiosk/pair", { code: code, serialNumber: (sn && sn.serialNumber) || "" }, { noAuth: true });
        }).then(function (j) {
          return sset(K_TOKEN, j.token, true).then(function () { token = j.token; toast("단말기를 연결했어요.", "success"); renderIdle(); });
        }).catch(function (e) {
          toast(e.code === "bad-code" ? "연결 코드가 맞지 않거나 시간이 지났어요." : e.code === "too-many" ? "잠시 뒤 다시 시도해 주세요." : (e.message || "연결하지 못했어요."), "error");
        });
      }
    });
  }

  /* ---------- 대기 화면 ---------- */
  var idleText = null, idleVersion = -1, idleLoading = false;
  function drawIdle() {
    idleVersion = render("renderIdlePage", UI.idlePage(idleText, afterIdleTap(startPurchase, 40), afterIdleTap(startLookup)));
  }
  // 어드민에서 저장한 첫 화면 문구를 읽습니다. 실패하면 마지막 문구로 계속 영업합니다.
  function refreshIdle() {
    if (!token || idleLoading || idleVersion !== screenVersion) return;
    idleLoading = true;
    api("/api/kiosk/idle").then(function (j) {
      var next = UI.normalizeIdle(j.idle);
      if (JSON.stringify(next) === JSON.stringify(UI.normalizeIdle(idleText))) return;
      idleText = next;
      // 손님이 이미 버튼을 눌렀거나 다른 화면이면 다음에 첫 화면으로 돌아올 때 적용합니다.
      if (idleVersion === screenVersion && !idleTapAction) drawIdle();
    }).catch(function () {}).finally(function () { idleLoading = false; });
  }
  function renderIdle() {
    staffToken = null;
    flushLogs();
    drawIdle();
    refreshIdle();
    recoverPending();
  }

  /* ---------- 1. 이용권 선택 ---------- */
  var PRODUCTS = [], CATEGORIES = null, PRIVACY_URL = "", LAYOUT = UI ? UI.normalize() : { categoryLayout: "list", productLayout: "list" };
  function loadProducts() {
    // 매번 최신 값을 읽습니다. 화면을 떠난 뒤 도착한 응답은 적용하지 않습니다.
    return api("/api/kiosk/products");
  }
  function supportedLayout(layout) { return layout === "grid" && typeof sdk.template.renderSelectGridPage === "function" ? "grid" : "list"; }
  // 상품 종류부터 고르면 한 화면에서 비교하는 항목이 2~3개로 줄어듭니다.
  function startPurchase() {
    // 최신 설정을 읽는 동안에도 버튼이 눌렸음을 즉시 보여 줍니다.
    var version = render("renderSelectPage", {
      title: "이용권을 불러오고 있어요", subtitle: "잠시만 기다려 주세요",
      options: [], onBack: renderIdle
    });
    loadProducts().then(function (j) {
      if (version !== screenVersion) return;
      PRIVACY_URL = j.privacyUrl || "";
      CATEGORIES = j.categories || null;
      LAYOUT = UI.normalize(j.layout);
      PRODUCTS = j.products || [];
      if (!PRODUCTS.length) { toast("현재 판매 중인 이용권이 없어요.", "error"); renderIdle(); return; }
      showCategories(PRODUCTS);
    }).catch(function (e) {
      if (version !== screenVersion) return;
      if (!onAuthError(e)) { toast("이용권을 불러오지 못했어요. 다시 시도해 주세요.", "error"); renderIdle(); }
    });
  }
  function showCategories(list) {
    selectedGroup = null;
    var page = UI.categoryPage(supportedLayout(LAYOUT.categoryLayout), function (group) { showProducts(list, group); }, imageUrl, CATEGORIES, list);
    page.params.navbarButton = { label: "직원 관리", onClick: startStaff };
    page.params.onBack = renderIdle;
    render(page.method, page.params);
  }
  function productLabel(p) {
    return UI.productLabel(p);
  }
  function showProducts(list, group) {
    selectedGroup = group;
    var page = UI.productPage(list, group, supportedLayout(LAYOUT.productLayout), askPhone, imageUrl, CATEGORIES);
    page.params.onBack = function () { showCategories(list); };
    render(page.method, page.params);
  }

  /* ---------- 2. 휴대폰 번호 ---------- */
  function askPhone(p) {
    render("renderInputPage", {
      type: "phone",
      top: { title: "휴대폰 번호를 입력해 주세요", subtitle: productLabel(p) + " · " + won(p.price) },
      input: { placeholder: "010-" },
      disclaimer: "이 번호로 이용권을 등록해요",
      onSubmit: function (value) {
        var d = digits(value);
        if (!/^01[016789]\d{7,8}$/.test(d)) { toast("휴대폰 번호를 다시 확인해 주세요.", "error"); return; }
        askAgreement(p, d);
      },
      onBack: function () { if (selectedGroup) showProducts(PRODUCTS, selectedGroup); else returnToCategories(); }
    });
  }

  /* ---------- 3. 개인정보 수집 · 이용 안내 동의 ---------- */
  function askAgreement(p, phone) {
    var submitting = false;
    render("renderAgreementPage", {
      title: "개인정보 이용에 동의해 주세요",
      subtitle: "등록 번호 " + phone.replace(/^(\d{3})(\d{4})(\d{4})$/, "$1-$2-$3"),
      agreements: { required: [{ id: "privacy", title: "개인정보 수집 · 이용 동의 (필수)", href: PRIVACY_URL || (API + "/privacy") }], optional: [] },
      onSubmit: function (ids) {
        if (!ids || ids.indexOf("privacy") < 0) { toast("필수 항목에 동의해 주세요.", "error"); return; }
        if (submitting) return;
        submitting = true;
        return prepare(p, phone);
      },
      onBack: function () { askPhone(p); }
    });
  }

  /* ---------- 4. 결제 준비 · 금액 확인 ---------- */
  function prepare(p, phone) {
    var version = waiting("결제 정보를 확인하고 있어요", "잠시만 기다려 주세요", function () { askAgreement(p, phone); });
    return api("/api/kiosk/intents", { productId: p.id, phone: phone, agreePrivacy: true }).then(function (it) {
      if (version !== screenVersion) return;
      var discount = it.listPrice ? it.listPrice - it.amount : 0;
      var used = false;
      render("renderOrderPage", {
        localeCode: "ko",
        order: {
          items: [{ label: productLabel(p), value: it.listPrice || it.amount, quantity: 1, imageUrl: p.imageUrl || imageUrl(p.image),
            options: [{ type: "option", label: "등록 번호 " + phone.replace(/^(\d{3})(\d{4})(\d{4})$/, "$1-$2-$3"), value: 0 }] }],
          discounts: discount ? [{ label: (p.friend ? "친구 동반 " : "상품 ") + Math.round(discount / it.listPrice * 100) + "% 할인", value: discount }] : [],
          summary: {
            totalAmount: it.amount,
            discountAmount: discount || undefined,
            earned: { label: it.preview.extends ? "연장 후 종료" : "이용 종료", value: it.preview.endsText }
          }
        },
        onClick: function () { if (used || paying) return; used = true; pay(it); },
        navbarButton: { label: "번호 수정", onClick: function () { askPhone(p); } },
        onBack: function () { askAgreement(p, phone); }
      });
    }).catch(function (e) {
      if (version !== screenVersion) return;
      if (e.code === "previous-payment-review") { showPurchaseReview(e.message); return; }
      if (!onAuthError(e)) { toast(e.message && e.status === 400 ? e.message : "결제를 준비하지 못했어요. 다시 시도해 주세요.", "error"); askAgreement(p, phone); }
    });
  }

  /* ---------- 5. 결제 · 결과 보고 ---------- */
  var paying = false;
  function pay(it) {
    if (paying) return; paying = true;
    // 카드 결제창이 닫혀도 이전 금액 확인 화면이 다시 드러나지 않게 합니다.
    render("renderSelectPage", {
      title: "결제를 진행하고 있어요", subtitle: "결제창의 안내를 따라 주세요", options: []
    });
    var paymentStarted = false;
    var pending = JSON.stringify({ paymentKey: it.paymentKey, productName: it.productName, at: Date.now() });
    reserveRecovery(K_PENDING, pending).then(function () {
      return Promise.resolve().then(function () { paymentStarted = true; return sdk.payment.requestPayment({
        paymentKey: it.paymentKey, tax: it.payment.tax, supplyValue: it.payment.supplyValue,
        taxExemptValue: 0, tip: 0, localeCode: "ko", timeoutMs: 60000,
        excludePaymentTypes: ["CASH"]          // 무인 매장이라 현금은 받지 않습니다
      }); }).catch(function (e) { logFailure("PAYMENT_RECOVERY_FAILED", it.paymentKey, e); return { type: "TIMEOUT", message: "결제 응답 확인 필요" }; });
    }).then(function (result) {
      result = result || { type: "TIMEOUT", message: "결제 결과 없음" };
      if (result.type === "SUCCESS") showDone(it.productName, null, true);
      // 명시적 결과를 단말기에 먼저 남깁니다. 서버 보고/삭제가 실패해도 SDK 캐시에만 의존하지 않습니다.
      // 고객 전화번호·카드번호는 저장하지 않습니다.
      return rememberPaymentResult(it, result).then(function () { return finishPayment(it, result); });
    }).catch(function (e) {
      if (e.code === "previous-payment-review") { showPurchaseReview(e.message); return; }
      var recovery = e.code === "RECOVERY_PENDING";
      render("renderResultPage", { type: "image", status: "error", title: paymentStarted ? "거래 결과를 확인해 주세요" : "결제를 시작하지 않았어요", description: recovery || e.code === "STORAGE_UNAVAILABLE" ? e.message : "다시 결제하지 말고\n직원에게 문의해 주세요.", timerMs: 10000, onTimeout: renderIdle, localeCode: "ko", buttons: [{ label: recovery ? "이전 거래 다시 확인" : "처음으로", onClick: recovery ? retryRecovery : renderIdle, closeOnClick: true }] });
    }).finally(function () { paying = false; });
  }
  function showPurchaseReview(message) {
    render("renderResultPage", {
      type: "image", status: "error", title: "이 번호의 이전 결제를 확인해 주세요",
      description: message, timerMs: 15000, onTimeout: renderIdle, localeCode: "ko",
      buttons: [{ label: "처음으로", onClick: renderIdle, closeOnClick: true }]
    });
  }
  function finishPayment(it, result) {
    if (result.type === "SUCCESS") {
      // 승인 성공 직후 완료 안내로 바꾸고, 서버 저장 뒤 확정 종료 시각을 표시합니다.
      return report(it.paymentKey, result).then(function (j) {
        return sdel(K_PENDING).then(function () { showDone(j.pass.productName, j.pass.endsText); });
      }, function (e) {
        // 결제는 됐지만 서버 보고가 안 된 경우: 저장소에 남겨 두고 대기 화면에서 다시 보고합니다.
        logFailure("PAYMENT_RESULT_REPORT_FAILED", it.paymentKey, e);
        console.error("report", e);
        showDone(it.productName);
      });
    }
    // 시간 초과는 실제로 승인됐을 수도 있어 저장소에 남겨 두고 나중에 getPayment 로 확인합니다.
    if (["CANCELED", "FAILED", "TIMEOUT"].indexOf(result.type) < 0) result = { type: "TIMEOUT", message: "알 수 없는 결제 응답" };
    var reporting = report(it.paymentKey, result).then(function () {
      if (result.type === "CANCELED" || result.type === "FAILED") return sdel(K_PENDING);
    }).catch(function (e) { logFailure("PAYMENT_RESULT_REPORT_FAILED", it.paymentKey, e); console.error("report", e); });
    render("renderResultPage", {
      type: "image", status: "error",
      title: result.type === "CANCELED" ? "결제를 취소했어요" : result.type === "TIMEOUT" ? "결제 시간이 지났어요" : "결제하지 못했어요",
      description: result.type === "TIMEOUT" ? "승인 여부를 확인하고 있어요.\n다시 결제하지 말고\n직원에게 문의해 주세요." : "처음 화면으로 돌아가요",
      timerMs: 5000, onTimeout: renderIdle, localeCode: "ko",
      buttons: [{ label: "처음으로", onClick: renderIdle, closeOnClick: true }]
    });
    return reporting;
  }
  // text 타입은 짧은 대기번호용 초대형 글자라 날짜가 겹칩니다.
  // 중앙 정렬되는 기본 성공 화면에서 날짜·시간을 두 줄로 구분합니다.
  function passEndTitle(endsText) {
    return String(endsText).trim().replace(/\s+(\d{1,2}:\d{2})$/, "\n$1") + "까지 이용";
  }
  function showDone(name, endsText, registering) {
    if (registering) {
      // 저장 중에는 닫힘 타이머·확정 종료 시각 없이 승인 완료 사실만 안내합니다.
      render("renderSelectPage", {
        title: "결제가 완료됐어요", subtitle: "이용권을 등록하고 있어요", options: []
      });
      return;
    }
    render("renderResultPage", {
      type: "image", status: "success",
      title: endsText ? passEndTitle(endsText) : "결제는 완료됐어요",
      description: endsText ? productLabel({ name: name }) + " · 구매 완료" : "이용권 등록을 확인하고 있어요",
      timerMs: 10000, onTimeout: renderIdle, localeCode: "ko",
      buttons: [{ label: "확인", onClick: renderIdle, closeOnClick: true }]
    });
  }

  /* ---------- 응답 유실 복구 (대기 화면으로 돌아올 때마다) ---------- */
  var recoveryTask = null;
  var nextDeferredLookup = 0;
  function retrievePayment(key) {
    var timer;
    var deadline = new Promise(function (_, reject) {
      timer = setTimeout(function () { var e = new Error("조회 응답 없음"); e.code = "RECOVERY_LOOKUP_TIMEOUT"; reject(e); }, 4000);
    });
    var lookup = Promise.resolve().then(function () { return sdk.payment.getPayment({ paymentKey: key }); });
    return Promise.race([lookup, deadline]).finally(function () { clearTimeout(timer); });
  }
  function retryDeferredPayments() {
    if (Date.now() < nextDeferredLookup) return;
    nextDeferredLookup = Date.now() + 60000;
    api("/api/kiosk/recovery", undefined, { timeoutMs: 3000 }).then(function (j) {
      // 보류 건이 있어도 신규 결제 화면의 응답을 기다리게 하지 않습니다.
      return (j.entries || []).reduce(function (chain, entry) {
        return chain.then(function () {
          if (paying || !token) return;
          return retrievePayment(entry.paymentKey).then(function (res) {
            if (res && res.type === "SUCCESS") return report(entry.paymentKey, res);
          }).catch(function () { /* 확인은 어드민에 계속 남습니다. */ });
        });
      }, Promise.resolve());
    }).catch(function () { /* 다음 대기 화면에서 다시 확인합니다. */ });
  }
  function recoveryResult(result) {
    if (!result || ["SUCCESS", "CANCELED", "FAILED"].indexOf(result.type) < 0) return null;
    var saved = { type: result.type };
    if (result.type === "SUCCESS") {
      var r = result.response || {}, d = r.card || r.barcode || {};
      // 취소에 필요한 승인 정보만 보존합니다. 카드번호·전화번호·SDK 원문은 넣지 않습니다.
      saved.response = { paymentMethod: r.paymentMethod, tid: r.tid, vanTransactionKey: r.vanTransactionKey };
      if (r.card || r.barcode) {
        var item = {};
        ["approvalNumber", "timestamp", "issuerName", "installment", "van"].forEach(function (k) { if (d[k] != null) item[k] = d[k]; });
        saved.response[r.card ? "card" : "barcode"] = item;
      }
      if (r.extraData && r.extraData.vanTransactionManagementId) saved.response.extraData = { vanTransactionManagementId: r.extraData.vanTransactionManagementId };
    }
    return saved;
  }
  function rememberPaymentResult(it, result) {
    var saved = recoveryResult(result);
    if (!saved) return Promise.resolve();
    return sset(K_PENDING, JSON.stringify({ paymentKey: it.paymentKey, productName: it.productName, at: Date.now(), result: saved }), true)
      .catch(function (e) { logFailure("PAYMENT_RECOVERY_FAILED", it.paymentKey, e); });
  }
  function recoverPending(duringPayment) {
    if (recoveryTask) return recoveryTask;
    if ((paying && !duringPayment) || !token) return Promise.resolve();
    var recoveryKey = "";
    recoveryTask = sget(K_PENDING, true).then(function (raw) {
      if (!raw) { if (!duringPayment) retryDeferredPayments(); return; }
      var p;
      try { p = JSON.parse(raw); } catch (_) { throw storageError(); }
      if (!p || !p.paymentKey) throw storageError();
      recoveryKey = p.paymentKey;
      function clear() { return sdel(K_PENDING, true); }
      function recovered(res) {
        if (res && ["SUCCESS", "CANCELED", "FAILED"].indexOf(res.type) >= 0) {
          return report(p.paymentKey, res).then(clear);
        }
        var e = new Error("승인 결과 확인 필요"); e.code = "RECOVERY_UNRESOLVED";
        logFailure("PAYMENT_RECOVERY_FAILED", p.paymentKey, e);
        return !p.result;
      }
      // 이미 서버 보고·이용권 발급까지 끝났으면 SDK 캐시 만료/삭제 실패에도 안전하게 정리합니다.
      return api("/api/kiosk/recovery", { paymentKey: p.paymentKey }, { timeoutMs: 3000 }).catch(function () { return null; }).then(function (j) {
        if (j && j.settled === true) return clear();
        if (p.result) return recovered(p.result);
        return retrievePayment(p.paymentKey).then(recovered, function (e) {
          logFailure("PAYMENT_RECOVERY_FAILED", p.paymentKey, e);
          return true;
        });
      });
    }).catch(function (e) {
      // PAYMENT_NOT_FOUND는 미승인 확정이 아닙니다. 2분 경과·TIMEOUT·빈 응답만으로 기록을 지우지 않습니다.
      logFailure("PAYMENT_RECOVERY_FAILED", recoveryKey, e); console.error("recover", e);
    }).finally(function () { recoveryTask = null; });
    return recoveryTask;
  }
  function retryRecovery() {
    var version = waiting("이전 거래를 확인하고 있어요", "잠시만 기다려 주세요");
    return recoverPending().then(function () { return sget(K_PENDING, true); }).then(function (raw) {
      if (version !== screenVersion) return;
      if (!raw) { renderIdle(); return; }
      var p; try { p = JSON.parse(raw); } catch (_) {}
      render("renderResultPage", { type: "image", status: "error", title: "직원의 거래 확인이 필요해요",
        description: "다시 결제하지 마세요\n거래번호 " + (p && p.paymentKey || "확인 불가") + "\nVAN 승인 내역과 어드민 결제를 대조해 주세요",
        timerMs: 30000, onTimeout: renderIdle, localeCode: "ko",
        buttons: [{ label: "처음으로", onClick: renderIdle, closeOnClick: true }] });
    }).catch(function (e) { if (version === screenVersion) { toast(e.message, "error"); renderIdle(); } });
  }

  /* ---------- 관리 (직원): 카드 결제 취소 ----------
     플러그인 결제는 토스 POS 에 남지 않아 POS 에서 취소할 수 없으므로, 결제한 이 단말기에서 취소합니다.
     이용권 고르기 화면 오른쪽 위 '관리' → 관리 비밀번호(KIOSK_STAFF_PIN) → 최근 결제 → 취소 확인 → requestPaymentCancel */
  var staffToken = null;
  function startStaff() {
    sget(K_CANCEL);
    var submitting = false;
    render("renderInputPage", {
      type: "number",
      top: { title: "관리 비밀번호를 입력해 주세요", subtitle: "매장 직원 전용" },
      input: { placeholder: "비밀번호", type: "password", maxLength: 8 },
      button: { label: "확인" },
      onSubmit: function (value) {
        if (submitting) return;
        submitting = true;
        var version = waiting("직원 정보를 확인하고 있어요", "잠시만 기다려 주세요", startStaff);
        return api("/api/kiosk/staff", { pin: digits(value) }).then(function (j) {
          if (version !== screenVersion) return;
          staffToken = j.staffToken;
          return recoverCancel().then(function (recoveredKey) {
            if (version === screenVersion) showRefundList((j.payments || []).filter(function (x) { return x.paymentKey !== recoveredKey; }));
          });
        }).catch(function (e) {
          if (version !== screenVersion) return;
          if (!onAuthError(e)) { toast(e.code === "too-many" ? "잠시 뒤 다시 시도해 주세요." : (e.message || "확인하지 못했어요."), "error"); startStaff(); }
        });
      },
      onBack: returnToCategories
    });
  }
  function showRefundList(list) {
    render("renderSelectPage", {
      title: list.length ? "취소할 결제를 골라 주세요" : "취소할 결제가 없어요",
      subtitle: "이 단말기의 최근 30일 결제",
      options: list.map(function (x) {
        return { title: productLabel({ name: x.productName }), subtitle: won(x.amount) + " · " + x.phoneMasked, description: x.paidText, onClick: function () { confirmRefund(x, function () { showRefundList(list); }); } };
      }),
      onBack: returnToCategories
    });
  }
  function confirmRefund(x, onBack) {
    onBack = onBack || returnToCategories;
    render("renderSelectPage", {
      title: "이 결제를 전액 취소할까요?",
      subtitle: productLabel({ name: x.productName }) + " · " + won(x.amount),
      options: [
        { title: "전액 취소하기", subtitle: x.phoneMasked, description: "이용권도 함께 취소돼요", onClick: function () { doRefund(x); } },
        { title: "결제 유지하기", onClick: onBack }
      ],
      onBack: onBack
    });
  }
  function doRefund(x) {
    if (paying) return; paying = true;
    waiting("취소를 준비하고 있어요", "잠시만 기다려 주세요");
    api("/api/kiosk/refund", { staffToken: staffToken, paymentKey: x.paymentKey, stage: "start" }).then(function (j) {
      return reserveRecovery(K_CANCEL, x.paymentKey).then(function () {
        return Promise.resolve().then(function () { return sdk.payment.requestPaymentCancel(j.params); }).catch(function (e) { logFailure("CANCEL_RECOVERY_FAILED", x.paymentKey, e); return { type: "TIMEOUT" }; });
      });
    }).then(function (result) {
      result = result || { type: "TIMEOUT" };
      if (result.type !== "SUCCESS") {
        var confirmedFailure = result.type === "CANCELED" || result.type === "FAILED";
        if (confirmedFailure) sdel(K_CANCEL);
        render("renderResultPage", { type: "image", status: "error", title: confirmedFailure ? "결제를 취소하지 못했어요" : "취소 결과를 확인하고 있어요", description: confirmedFailure ? "취소 화면을 닫았거나\n승인되지 않았어요" : "다시 취소하지 말고\n직원 관리에서 결과를 확인해 주세요", timerMs: 10000, onTimeout: renderIdle, localeCode: "ko" });
        return;
      }
      waiting("카드 취소가 완료됐어요", "이용권 취소 내역을 저장하고 있어요");
      return api("/api/kiosk/refund", { staffToken: staffToken, paymentKey: x.paymentKey, stage: "result", type: "SUCCESS", response: result.response }).then(function () {
        sdel(K_CANCEL);
        render("renderResultPage", { type: "image", status: "success", title: "결제를 취소했어요", description: x.productName + " · " + won(x.amount) + "\n이용권도 취소했어요", timerMs: 8000, onTimeout: renderIdle, localeCode: "ko" });
      }, function (e) {
        logFailure("CANCEL_RECOVERY_FAILED", x.paymentKey, e);
        render("renderResultPage", { type: "image", status: "success", title: "카드 취소는 됐어요", description: "직원 관리에 다시 들어가면\n서버 기록을 다시 확인해요", timerMs: 8000, onTimeout: renderIdle, localeCode: "ko" });
      });
    }).catch(function (e) {
      if (!onAuthError(e)) { toast(e.message || "취소를 준비하지 못했어요.", "error"); renderIdle(); }
    }).finally(function () { paying = false; });
  }
  // 취소 응답이 서버에 못 갔던 건: 관리 화면에 들어올 때 getPaymentCancel 로 확인해 다시 보고합니다.
  function recoverCancel() {
    var recoveryKey = "";
    return sget(K_CANCEL).then(function (key) {
      if (!key) return;
      recoveryKey = key;
      return api("/api/kiosk/recovery", { paymentKey: key }, { timeoutMs: 3000 }).catch(function () { return null; }).then(function (j) {
        if (j && j.settled === true && j.status === "refunded") return sdel(K_CANCEL, true).then(function () { return key; });
        return sdk.payment.getPaymentCancel({ paymentKey: key }).then(function (res) {
          if (res && res.type === "SUCCESS") return api("/api/kiosk/refund", { staffToken: staffToken, paymentKey: key, stage: "result", type: "SUCCESS", response: res.response }).then(function () { toast("지난 결제 취소를 기록했어요.", "success"); return sdel(K_CANCEL).then(function () { return key; }); });
          if (res && (res.type === "CANCELED" || res.type === "FAILED")) return sdel(K_CANCEL);
        }, function (e) {
          // 캐시 없음은 취소 실패 확정이 아닙니다. 중복 취소를 막기 위해 그대로 남깁니다.
          logFailure("CANCEL_RECOVERY_FAILED", key, e);
        });
      });
    }).catch(function (e) { logFailure("CANCEL_RECOVERY_FAILED", recoveryKey, e); console.error("recover-cancel", e); });
  }

  /* ---------- 남은 시간 확인 ---------- */
  function startLookup() {
    var submitting = false;
    render("renderInputPage", {
      type: "phone",
      top: { title: "휴대폰 번호를 입력해 주세요", subtitle: "이용 종료 시각을 확인해요" },
      input: { placeholder: "010-" },
      onSubmit: function (value) {
        var d = digits(value);
        if (!/^01[016789]\d{7,8}$/.test(d)) { toast("휴대폰 번호를 다시 확인해 주세요.", "error"); return; }
        if (submitting) return;
        submitting = true;
        var version = waiting("이용권을 확인하고 있어요", "잠시만 기다려 주세요", startLookup);
        return api("/api/kiosk/lookup", { phone: d }).then(function (j) {
          if (version !== screenVersion) return;
          if (j.active) render("renderResultPage", { type: "image", status: "success", title: passEndTitle(j.endsText), description: j.phoneMasked + " · 이용 종료 안내", timerMs: 8000, onTimeout: renderIdle, localeCode: "ko", buttons: [{ label: "확인", onClick: renderIdle, closeOnClick: true }] });
          else render("renderResultPage", { type: "image", status: "error", title: "이용 중인 이용권이 없어요", description: j.phoneMasked, timerMs: 6000, onTimeout: renderIdle, localeCode: "ko", buttons: [{ label: "이용권 구매", onClick: startPurchase, closeOnClick: true }] });
        }).catch(function (e) {
          if (version !== screenVersion) return;
          if (!onAuthError(e)) { toast("확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.", "error"); startLookup(); }
        });
      },
      onBack: renderIdle
    });
  }

  /* ---------- 시작 ---------- */
  if (!sdk || !UI) { document.getElementById("app").textContent = "화면을 불러오지 못했어요. 플러그인 파일을 확인해 주세요."; return; }
  installTouchFeedback();
  // 손님 없이 첫 화면에 머물러 있어도 바뀐 문구를 5분 안에 반영합니다.
  if (typeof setInterval === "function") setInterval(refreshIdle, 300000);
  sget(K_TOKEN).then(function (t) { token = t; if (token) renderIdle(); else renderPair(); });
})();
