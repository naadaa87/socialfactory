/* 주차 안내: 사진 확대, 주소 복사, 링크 공유 */
(function () {
  'use strict';
  var status = document.getElementById('parking-status');
  var url = 'https://socialfactory.co.kr/parking';
  var photoDialog = document.getElementById('parking-photo-dialog');

  if (photoDialog && typeof photoDialog.showModal === 'function') {
    var enlargedPhoto = photoDialog.querySelector('img');
    document.querySelectorAll('[data-parking-photo]').forEach(function (link) {
      link.addEventListener('click', function (event) {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        enlargedPhoto.src = link.href;
        enlargedPhoto.alt = link.querySelector('img').alt;
        photoDialog.showModal();
      });
    });
    photoDialog.addEventListener('click', function (event) {
      if (event.target === photoDialog) photoDialog.close();
    });
  }

  function say(text) { status.textContent = text; }
  async function copy(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return true; } catch (_) { /* 수동 복사 대안 */ }
    }
    var field = document.createElement('textarea');
    field.value = text; field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;left:-9999px;top:0';
    document.body.appendChild(field); field.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (_) { /* 아래에서 안내 */ }
    field.remove(); return ok;
  }
  document.querySelectorAll('[data-copy-address]').forEach(function (button) {
    button.addEventListener('click', async function () {
      var address = button.dataset.copyAddress;
      say(await copy(address) ? '주소를 복사했어요. 지도나 메시지에 붙여 넣으세요.' : '자동 복사가 안 돼요. 화면에 표시된 주소를 길게 눌러 복사해 주세요.');
    });
  });
  document.getElementById('parking-share').addEventListener('click', async function () {
    if (navigator.share) {
      try { await navigator.share({ title: '소셜팩토리 건대 주차 안내', text: '주차장 진입 사진과 소셜팩토리 4층 가는 길을 확인하세요.', url: url }); say('공유를 완료했어요.'); return; }
      catch (error) { if (error.name === 'AbortError') return; }
    }
    if (await copy(url)) { say('주차 안내 링크를 복사했어요. 참석자에게 보내 주세요.'); return; }
    document.getElementById('parking-share-fallback').hidden = false;
    document.getElementById('parking-share-url').select();
    say('아래 링크를 직접 복사해 주세요.');
  });
})();
