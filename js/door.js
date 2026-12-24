/* 출입 안내 (/door) — 알림톡·결제 완료 화면의 [출입 비밀번호 보기] 링크와 출입문 QR이 여는 화면 */
(function () {
  var key = new URLSearchParams(location.search).get("k") || "";
  var $ = function (id) { return document.getElementById(id); };
  var say = function (title, message) { $("door-title").textContent = title; $("door-message").textContent = message; };
  // 구매 안내에 키오스크와 같은 이용권 목록·가격을 보여 줍니다 (QR로 들어온 경우와 만료·잘못된 링크).
  fetch("/api/shop/passes", { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (j) {
    var list = $("door-passes");
    if (!list || !j || !j.ok || !j.ready) return;
    list.innerHTML = (j.products || []).map(function (p) {
      var name = String(p.name).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; });
      return '<li><a href="/pass?p=' + encodeURIComponent(p.id) + '">' + name + "</a><b>" + Number(p.price).toLocaleString("ko-KR") + "원</b></li>";
    }).join("");
  }).catch(function () {});
  if (!key) return;   // QR로 들어온 경우: 출입 시간과 구매·조회 안내만 보여 줍니다.
  say("출입 정보를 확인하고 있습니다", "잠시만 기다려 주세요.");
  fetch("/api/door?k=" + encodeURIComponent(key), { cache: "no-store", credentials: "omit" })
    .then(function (r) { return r.json(); })
    .then(function (j) {
      var label = j.label ? j.label + " · " : "";
      if (j.state === "ok") {
        $("door-guest").hidden = true;
        $("door-code").hidden = false;
        $("door-code-value").textContent = j.code;
        $("door-code-until").textContent = j.until + "까지 이용";
        say("출입 비밀번호", label + "18:00 이후에는 아래 비밀번호를 출입문에 입력하고 입장해 주세요. 다른 분께 알려 주지 마세요.");
      } else if (j.state === "early") {
        $("door-guest").hidden = true;
        say("이용 시작 전입니다", label + "비밀번호는 " + j.opensAt + "부터 이 화면에서 확인할 수 있습니다.");
      } else if (j.state === "ended") {
        say("이용이 종료되었습니다", label + "이용 기간이 끝나 비밀번호를 안내하지 않습니다. 다시 이용하시려면 이용권을 구매해 주세요.");
      } else if (j.state === "unset") {
        $("door-guest").hidden = true;
        say("비밀번호를 준비하고 있습니다", label + "출입 비밀번호가 아직 등록되지 않았습니다. 카카오톡으로 문의해 주세요.");
      } else if (j.state === "invalid") {
        say("확인할 수 없는 링크입니다", "취소되었거나 잘못된 링크입니다. 이용권을 구매했다면 구매·예약 내역에서 다시 확인해 주세요.");
      } else {
        throw new Error("unavailable");
      }
    })
    .catch(function () { say("연결을 확인해 주세요", "출입 정보를 불러오지 못했습니다. 잠시 후 다시 열거나 카카오톡으로 문의해 주세요."); });
})();
