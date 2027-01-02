/* 건대 홈 · 조건 검색, 시간대별 요금 비교와 기존 예약 양식으로 연결 */
(() => {
  'use strict';
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));
  const modal = $('#sf-finder');
  if (!modal) return;
  const pricing = window.SF_CONFIG?.pricing;
  const config = window.SF_BOOKING_RATES;
  if (!config?.rooms || !pricing?.coworkingPasses || !pricing.officeRooms) return;
  const rates = config.rooms;
  const money = (n) => n.toLocaleString('ko-KR') + '원',
    pad = (n) => String(n).padStart(2, '0');
  const dayMS = 86400000,
    parseDay = (day) => Date.parse(day + 'T00:00:00Z'),
    dayAt = (ms) => new Date(ms).toISOString().slice(0, 10),
    addDay = (day, n) => dayAt(parseDay(day) + n * dayMS);
  function seoul() {
    const d = new Date(Date.now() + 9 * 3600000);
    return { day: dayAt(+d), minute: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }
  const weekday = (day) => new Date(parseDay(day)).getUTCDay(),
    isRed = (day) => [0, 6].includes(weekday(day)) || SF_BOOKING_RATES.holidays.includes(day);
  const shownDay = (day) =>
    Number(day.slice(5, 7)) + '월 ' + Number(day.slice(8)) + '일 (' + '일월화수목금토'[weekday(day)] + ')';
  const hm = (m) => pad(Math.floor(m / 60) % 24) + ':' + pad(m % 60),
    duration = (m) => (Math.floor(m / 60) ? Math.floor(m / 60) + '시간' : '') + (m % 60 ? ' 30분' : '');
  const icons = {
    pin: '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2.7"/>',
    chat: '<path d="M21.5 11.3c0 5-4.3 8.8-9.5 8.8a11 11 0 0 1-4.5-1L3 21l1.3-4.6a8.2 8.2 0 0 1-1.8-5.1C2.5 6.6 6.8 3 12 3s9.5 3.6 9.5 8.3Z"/><path d="M8 11.6h.1m3.9 0h.1m3.9 0h.1" stroke-width="2.3"/>',
    down: '<path d="m6 9 6 6 6-6"/>',
    left: '<path d="m15 5-7 7 7 7"/>',
    right: '<path d="m9 5 7 7-7 7"/>',
    menu: '<path d="M3 5h18M3 12h18M3 19h18"/>',
    plan: '<path d="M3 3h18v18H3zM3 10h7v4m0 3v4m0-11V3m4 10h7"/>',
    cube: '<path d="m12 2 9 5v10l-9 5-9-5V7Z M3 7l9 5 9-5m-9 5v10"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2.5"/><path d="M7 3v4m10-4v4M3 10h18"/>',
    clock: '<circle cx="12" cy="12" r="9.3"/><path d="M12 6.5v6l4 2"/>',
    users:
      '<circle cx="9" cy="8" r="3.5"/><path d="M2 20c0-3.7 2.5-6 7-6s7 2.3 7 6M16 4.7c3.4.4 3.9 5.7 0 6.6m2.2 3.1C21 15 22 17 22 20"/>',
    door: '<path d="M3 21h18M5 21V3h11v18m0-14h3v14m-7-9v1"/>',
    search: '<circle cx="10.8" cy="10.6" r="7.6"/><path d="m16.3 16 5.2 5.2"/>',
    calculator:
      '<rect x="4" y="2" width="16" height="20" rx="2"/><path d="M8 7h8M8 12h.1m3.9 0h.1m3.9 0h.1M8 16.5h.1m3.9 0h.1m3.9 0h.1"/>',
    parking: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M10 17V7h3a3 3 0 0 1 0 6h-3"/>',
    copy: '<rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V3H5a2 2 0 0 0-2 2v10h2"/>',
    close: '<path d="m5 5 14 14M19 5 5 19"/>',
    plus: '<path d="M12 4v16M4 12h16"/>',
    minus: '<path d="M4 12h16"/>',
    check: '<path d="m4 12 5 5 11-11"/>',
    gallery:
      '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="m3 17 5-5 5 5 3-3 5 5"/><circle cx="15.5" cy="8.5" r="1.5"/>',
  };
  const icon = (i, cl = '') =>
    `<svg class="icon ${cl}" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[i]}</svg>`;
  $$('[data-i]').forEach((el) => (el.outerHTML = icon(el.dataset.i)));

  const act = (task, label, val = '', cl = '', aria = '') =>
    `<button type="button" data-do="${task}" data-val="${val}" class="${cl}" ${aria ? 'aria-label="' + aria + '"' : ''}>${label}</button>`;
  const mini = (t) => `<p class="note">${t}</p>`;
  const primary = (task, label, val = '') => act(task, label, val, 'primary fill');
  const passes = pricing.coworkingPasses;
  const passNames = passes.map((item) => item.name.replace(' (24시간)', '').replace('월간 정기권', '월간권'));
  const passFees = passes.map((item) => item.price);
  const terms = [{ months: 1, rate: 0 }, ...pricing.officeDiscounts];
  const monthNames = terms.map((term) => term.months + '개월');
  const types = { room: '모임룸', cow: '코워킹', office: '독립사무실' };
  const officeFee = () =>
    Math.round(pricing.officeRooms[q.unit === 'small' ? 1 : 0].monthly * (1 - terms[q.months].rate / 100));
  const initial = () => ({
    type: 'room',
    day: null,
    start: null,
    len: 120,
    guests: 0,
    pass: 0,
    months: 0,
    unit: 'small',
  });
  let q = initial(),
    slide = 0,
    draft = {},
    field = '',
    opener = null,
    fromResults = false;
  const heroCopy = [
    ['모이면,', '만들어진다.', '건대입구역에서 24시간.<br class="mobile"> 모임룸, 코워킹, 독립사무실까지.'],
    [
      '오늘은,',
      '우리의 강의실.',
      '소규모 클래스부터 48명 세미나까지.<br class="mobile"> 모임에 맞춰 고르는 다섯 개의 방.',
    ],
    [
      '오롯이,',
      '내 일에 집중.',
      '잠깐의 몰입부터 매일의 루틴까지.<br class="mobile"> 24시간 열려 있는 코워킹.',
    ],
  ];
  function setSlide(delta) {
    slide = (slide + delta + 3) % 3;
    $$('.slide').forEach((el, i) => {
      el.classList.toggle('active', slide === i);
      el.setAttribute('aria-hidden', slide !== i);
    });
    $('#slideCount').textContent = pad(slide + 1);
    $('.track span').style.width = ((slide + 1) * 100) / 3 + '%';
    $('#line1').textContent = heroCopy[slide][0];
    $('#line2').textContent = heroCopy[slide][1];
    $('#hero-desc').innerHTML = heroCopy[slide][2];
  }
  function swipe(el, cb) {
    let first;
    el.ontouchstart = (e) => {
      first = e.touches[0];
    };
    el.ontouchend = (e) => {
      if (!first) return;
      let p = e.changedTouches[0],
        x = p.clientX - first.clientX,
        y = p.clientY - first.clientY;
      if (Math.abs(x) > 55 && Math.abs(x) > Math.abs(y) * 1.8) cb(x < 0 ? 1 : -1);
      first = null;
    };
  }
  swipe($('.sf-hero'), setSlide);
  const days = () => q.day || addDay(seoul().day, 1);
  const hasTime = () => q.start !== null;
  const start = () => (hasTime() ? q.start : 600);
  const validTime = (day, time) => {
    const n = seoul();
    return day > n.day || (day === n.day && time > n.minute);
  };
  function finder() {
    const field = (key, label, value, symbol, down = false) =>
      act(
        'field',
        `<span class="label">${label}</span><span class="data ${value.length > 7 ? 'tight' : ''}">${icon(symbol)}${value}${down ? icon('down', 'chev') : ''}</span>`,
        key,
        'search-field',
      );
    let html = field('type', '공간 유형', types[q.type], 'door', true);
    if (q.type === 'room')
      html +=
        field('day', '이용 날짜', q.day ? shownDay(q.day).split(' (')[0] : '날짜 선택', 'calendar') +
        field('time', '이용 시간', hasTime() ? hm(q.start) + ' · ' + duration(q.len) : '시간 선택', 'clock') +
        field('guests', '이용 인원', q.guests ? q.guests + '명' : '인원 선택', 'users');
    if (q.type === 'cow')
      html +=
        field('pass', '이용권', passNames[q.pass], 'clock', true) +
        field('pass', '1인 이용료', money(passFees[q.pass]), 'calculator') +
        field('cowguide', '이용 방법', '현장 결제', 'door');
    if (q.type === 'office')
      html +=
        field('unit', '사용 인원', q.unit === 'small' ? '1~2인' : '2~3인', 'users', true) +
        field('months', '계약 기간', monthNames[q.months], 'calendar', true) +
        field('months', '월세 · VAT 별도', money(officeFee()), 'calculator');
    $('#finder').innerHTML =
      html +
      act('find', icon('search') + (q.type === 'room' ? '공간 찾기' : '상세 보기'), '', 'primary searchGo');
  }

  const images = [
    'room-1-03-lecture-front',
    'room-2-01-lecture-angle',
    'room-3-01-main-20261118',
    'room-4-01-lecture-angle',
    'room-5-03-lecture',
  ];
  const roomCards = $$('#rooms [data-room-card]')
    .sort((a, b) =>
      a.querySelector('.rc-media').pathname.localeCompare(b.querySelector('.rc-media').pathname),
    )
    .map((card, i) => ({
      id: 'r' + (i + 1),
      name: card.querySelector('h3').textContent,
      info: card.querySelector('.rc-use').textContent.split(' · ')[0],
      equipment: card.querySelector('.rc-meta span').textContent,
      url: card.querySelector('.rc-media').getAttribute('href'),
      img: '/images/space/' + images[i] + '.webp',
      ...rates['r' + (i + 1)],
    }));
  function compare(i) {
    const room = roomCards[i];
    $$('#sf-choices button').forEach((button, k) => button.setAttribute('aria-pressed', k === i));
    $('#sf-room').innerHTML =
      `<a href="${room.url}" class="room-pic"><img loading="lazy" src="${room.img}" alt="${room.name} 배치 예시"><span class="tag">${icon('gallery')} 사진 보기</span></a>
 <div class="room-bar"><div><strong>${room.name} · 시간당 ${money(room.wdEarly)}부터</strong><p>${room.equipment}</p></div><a class="btn btn-primary" href="${room.url}">상세 보기</a></div>`;
  }
  $('#sf-choices').innerHTML = roomCards
    .map((room, i) =>
      act(
        'compare',
        `<strong>${room.name}</strong><span>${room.info}</span><b>최대 ${room.max}명</b>${icon('right')}`,
        i,
        'row',
      ),
    )
    .join('');
  compare(0);
  $('.sf-comparison').hidden = false;
  const revealPicker = () => {
    if (['#room-list', '#pk-people', '#pk-use'].includes(location.hash)) $('.sf-detailed').open = true;
  };
  revealPicker();
  window.addEventListener('hashchange', revealPicker);
  if (typeof modal.showModal !== 'function') return;

  function shell(title, content, foot = '', cls = '') {
    modal.className = cls;
    modal.innerHTML = `<div class="panel-head"><h2 id="sf-finder-title" tabindex="-1">${title}</h2>${act('close', icon('close'), '', 'plain', '닫기')}</div>
 <div class="body">${content}<p class="error" role="alert"></p></div>${foot ? '<div class="bar">' + foot + '</div>' : ''}`;
    if (!modal.open) {
      modal.showModal();
      document.documentElement.classList.add('sf-locked');
    }
    $('#sf-finder-title').focus({ preventScroll: true });
  }
  function toast(str) {
    $('#sf-finder .error').textContent = str;
  }
  modal.addEventListener('close', () => {
    document.documentElement.classList.remove('sf-locked');
    if (opener) opener.focus({ preventScroll: true });
    opener = null;
  });
  modal.addEventListener('click', (event) => {
    if (event.target !== modal) return;
    const r = modal.getBoundingClientRect();
    if (
      event.clientX < r.left ||
      event.clientX > r.right ||
      event.clientY < r.top ||
      event.clientY > r.bottom
    )
      modal.close();
  });
  function back() {
    finder();
    opener = $('#finder [data-val="' + field + '"]') || $('#finder .searchGo');
    if (fromResults) results();
    else modal.close();
  }
  function openField(key) {
    if (key === 'cowguide') {
      location.assign('/coworking');
      return;
    }
    const now = seoul();
    let day = days(),
      s = start();
    if (!validTime(day, s)) {
      if (day === now.day && now.minute < 1410) s = 30 * (Math.floor(now.minute / 30) + 1);
      else day = addDay(now.day, 1);
    }
    draft = { day, month: day.slice(0, 7) + '-01', time: s, len: q.len, guests: q.guests || 1 };
    field = key;
    fieldPage(key);
  }
  function fieldPage(key) {
    const opts = {
      type: [
        '공간 유형',
        [
          ['room', '모임룸', '세미나와 모임을 위한 시간제 대관'],
          ['cow', '코워킹', '24시간 자유석 · 현장 결제'],
          ['office', '독립사무실', '1~3인 전용 공간 · 월 계약'],
        ],
      ],
      pass: ['코워킹 이용권', passNames.map((p, i) => [i, p, money(passFees[i])])],
      months: [
        '계약 기간',
        monthNames.map((p, i) => [
          i,
          p,
          terms[i].rate ? '월 이용료 ' + terms[i].rate + '% 할인' : '기본 월 이용료',
        ]),
      ],
      unit: [
        '사용 인원',
        [
          ['small', '1~2인', 'B · C · D호'],
          ['large', '2~3인', 'A호'],
        ],
      ],
    };
    if (opts[key]) {
      const [title, items] = opts[key];
      shell(
        title,
        items
          .map(([value, label, note]) =>
            act(
              'pick',
              `<span>${label}<small>${note}</small></span>${q[key] === value ? icon('check') : ''}`,
              value,
              'choice ' + (q[key] === value ? 'on' : ''),
            ),
          )
          .join(''),
        '',
        'compact',
      );
      return;
    }
    if (key === 'day') {
      const today = seoul().day,
        last = addDay(today, 365),
        first = draft.month;
      const shift = (n) => {
        const d = new Date(parseDay(first));
        d.setUTCMonth(d.getUTCMonth() + n);
        return dayAt(+d);
      };
      const nav = (n) =>
        `<button class="plain" data-do="month" data-val="${shift(n)}" aria-label="${n < 0 ? '이전' : '다음'} 달" ${n < 0 ? (shift(1) <= today || first <= today ? 'disabled' : '') : shift(1) > last ? 'disabled' : ''}>${icon(n < 0 ? 'left' : 'right')}</button>`;
      let html = `<div class="calendar-nav">${nav(-1)}<b>${first.slice(0, 4)}년 ${+first.slice(5, 7)}월</b>${nav(1)}</div><div class="cal">${[...'일월화수목금토'].map((s) => '<span>' + s + '</span>').join('')}${'<span></span>'.repeat(weekday(first))}`;
      for (let d = first; d < shift(1); d = addDay(d, 1)) {
        const disable = d < today || d > last || (d === today && seoul().minute >= 1410);
        html += `<button class="${isRed(d) ? 'red' : ''} ${d === draft.day ? 'on' : ''}" data-do="date" data-val="${d}" ${disable ? 'disabled' : ''} aria-label="${shownDay(d)}" aria-pressed="${d === draft.day}">${+d.slice(8)}</button>`;
      }
      shell(
        '이용 날짜',
        html + '</div>' + mini('오늘부터 365일 이내 · 한국 시간 기준'),
        primary('apply', shownDay(draft.day) + ' 선택'),
        'compact',
      );
      return;
    }
    if (key === 'time') {
      const selector = (name, label, arr, format, sel) =>
        `<label class="selectfield">${label}<span><select id="${name}">${arr.map((t) => `<option ${sel === t ? 'selected' : ''} value="${t}">${format(t)}</option>`).join('')}</select>${icon('down')}</span></label>`;
      const slots = Array.from({ length: 48 }, (_, i) => 30 * i).filter((t) => validTime(draft.day, t));
      if (!slots.length) {
        draft.day = addDay(seoul().day, 1);
        draft.time = 600;
        return fieldPage(key);
      }
      if (!slots.includes(draft.time)) draft.time = slots[0];
      shell(
        '이용 시간',
        `<p class="lead">${shownDay(draft.day)}</p>${selector('sTime', '시작 시간', slots, hm, draft.time)}${selector(
          'sLen',
          '이용 시간',
          Array.from({ length: 47 }, (_, i) => 60 + 30 * i),
          duration,
          draft.len,
        )}<p class="box" id="endTime"></p>` +
          mini(
            '최소 1시간, 30분 단위로 최대 24시간까지 선택할 수 있습니다. 준비와 정리 시간도 포함해 주세요.',
          ),
        primary('apply', '시간 선택'),
        'compact',
      );
      const update = () => {
        draft.time = +$('#sTime').value;
        draft.len = +$('#sLen').value;
        const t = draft.time + draft.len;
        $('#endTime').textContent = '종료 시간 　' + (t >= 1440 ? '다음 날 ' : '') + hm(t);
      };
      $('#sTime').onchange = $('#sLen').onchange = update;
      update();
      return;
    }
    shell(
      '이용 인원',
      `<div class="stepper">${act('step', icon('minus'), -1, 'plain', '한 명 줄이기')}<label><input type="number" min="1" max="999" inputmode="numeric" value="${draft.guests}" id="nGuests" aria-label="참석 인원">명</label>${act('step', icon('plus'), 1, 'plain', '한 명 늘리기')}</div><div class="chips">${[5, 10, 20, 30, 40, 48].map((n) => act('guest', n + '명', n, 'chip')).join('')}</div>` +
        mini(
          '룸별 최대 인원 안에서는 추가 요금이 없습니다. 49명 이상은 여러 방을 함께 쓰는 방법을 안내해 드립니다.',
        ),
      primary('apply', '인원 선택'),
      'compact',
    );
    $('#nGuests').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') applyField();
    });
  }
  function applyField() {
    const key = field;
    if (key === 'day') {
      if (draft.day < seoul().day || (draft.day === seoul().day && seoul().minute >= 1410)) {
        toast('다음 날부터 선택해 주세요.');
        return;
      }
      q.day = draft.day;
      if (hasTime() && !validTime(q.day, q.start)) q.start = null;
    }
    if (key === 'time') {
      if (!validTime(draft.day, draft.time)) {
        toast('지금보다 늦은 시간을 골라 주세요.');
        return;
      }
      q.day = draft.day;
      q.start = draft.time;
      q.len = draft.len;
    }
    if (key === 'guests') {
      const n = +$('#nGuests').value;
      if (!Number.isInteger(n) || n < 1 || n > 999) {
        toast('1명부터 999명까지 입력해 주세요.');
        return;
      }
      q.guests = n;
    }
    back();
  }

  // 실제 예약에서 사용하는 서울 날짜, 자정 경계, 평일·휴일 요금과 동일한 기준으로 안내한다.
  function totalFor(room) {
    let total = 0;
    for (let t = q.start; t < q.start + q.len; t += 30) {
      const local = t % 1440,
        day = addDay(q.day, Math.floor(t / 1440));
      const holiday = isRed(day) && (local >= 420 || isRed(addDay(day, -1)));
      total += room[(holiday ? 'hd' : 'wd') + (local < 720 ? 'Early' : 'Std')] / 2;
    }
    return Math.round(total);
  }
  function bookingUrl(id) {
    const p = new URLSearchParams({ room: id });
    if (q.day) p.set('date', q.day);
    if (hasTime()) {
      p.set('start_min', q.start);
      p.set('end_min', q.start + q.len);
    }
    if (q.guests) p.set('people', q.guests);
    return '/booking?' + p;
  }
  function results() {
    if (q.type === 'cow' || q.type === 'office') {
      const cow = q.type === 'cow';
      const description = cow
        ? passNames[q.pass] + ' · ' + money(passFees[q.pass])
        : (q.unit === 'small' ? 'B·C·D호' : 'A호') +
          ' · ' +
          monthNames[q.months] +
          ' 계약 시 월 ' +
          money(officeFee()) +
          ' (VAT 별도)';
      shell(
        types[q.type],
        `<img src="/images/space/${cow ? '36-cowork-green-brick' : '25-office-double-navy'}.webp" alt="${types[q.type]} 공간 예시"><h3>${description}</h3>` +
          mini(
            cow
              ? '예약 없이 4층 키오스크에서 이용권을 결제하고 빈 좌석을 이용하세요.'
              : '계약 전 입주 가능한 호실과 날짜를 문의해 주세요.',
          ),
        `<a class="primary fill" href="/${cow ? 'coworking' : 'office'}">공간 상세 보기</a>` +
          (cow ? '' : '<a class="outline fill" href="/contact?purpose=office">입주 문의</a>'),
        'compact',
      );
      return;
    }
    if (q.day && (q.day < seoul().day || (hasTime() && !validTime(q.day, q.start)))) {
      q.start = null;
      q.day = null;
      finder();
      openField('day');
      toast('이미 지난 시간입니다. 일정을 다시 선택해 주세요.');
      return;
    }
    const matches = roomCards.filter((room) => room.max >= q.guests);
    const filters =
      act('field', icon('calendar') + (q.day ? shownDay(q.day) : '날짜 선택'), 'day', 'chip') +
      act(
        'field',
        icon('clock') + (hasTime() ? hm(q.start) + ' · ' + duration(q.len) : '시간 선택'),
        'time',
        'chip',
      ) +
      act('field', icon('users') + (q.guests ? q.guests + '명' : '인원 선택'), 'guests', 'chip');
    const note = hasTime()
      ? '부가세를 포함한 예상 대관료입니다. 예약 가능 여부와 최종 금액은 예약 화면에서 확인하세요.'
      : '날짜와 시간을 선택하면 예상 대관료를 비교할 수 있어요. 지금은 시간당 최저 요금을 표시합니다.';
    const roomList = matches
      .map(
        (room) => `<article class="sf-match">
 <a href="${room.url}"><img src="${room.img}" alt="${room.name} 사진과 이용 조건"></a>
 <div><a href="${room.url}"><b>${room.name}</b> · 최대 ${room.max}명</a><small>${room.equipment}</small>
 <strong>${hasTime() ? money(totalFor(room)) : '시간당 ' + money(room.wdEarly) + '부터'}</strong></div>
 <a class="primary" href="${bookingUrl(room.id)}" aria-label="${room.name} 예약 일정 확인">일정 확인</a></article>`,
      )
      .join('');
    const inquiry =
      '<p class="box">한 방에 최대 48명까지 모일 수 있어요. 두 개 이상의 방이나 층 전체가 필요하시면 대관 문의를 남겨 주세요.</p>';
    const link = matches.length
      ? '<a class="primary" href="/pricing#estimate">상세 견적 계산</a>'
      : '<a class="primary" href="/contact?purpose=rental">대관 문의</a>';
    shell(
      matches.length ? '인원에 맞는 모임룸 ' + matches.length + '개' : '단체 대관 안내',
      `<div class="selections">${filters}</div>` + (matches.length ? mini(note) + roomList : inquiry),
      act('reset', '조건 초기화', '', 'plain-text') + link,
      'wide',
    );
  }
  function handle(event) {
    const el = event.target.closest('button[data-do]');
    if (!el) return;
    const { do: action, val } = el.dataset;
    switch (action) {
      case 'slide':
        setSlide(+val);
        break;
      case 'compare':
        compare(+val);
        break;
      case 'find':
        opener = el;
        fromResults = false;
        results();
        break;
      case 'close':
        modal.close();
        break;
      case 'field':
        fromResults = modal.open;
        if (!modal.open) opener = el;
        openField(val);
        break;
      case 'pick':
        q[field] = ['pass', 'months'].includes(field) ? +val : val;
        back();
        break;
      case 'month':
        const previous = val < draft.month;
        draft.month = val;
        fieldPage('day');
        modal
          .querySelector(previous ? '.calendar-nav button:first-child' : '.calendar-nav button:last-child')
          ?.focus();
        break;
      case 'date':
        draft.day = val;
        fieldPage('day');
        modal.querySelector('[aria-pressed=true]')?.focus();
        break;
      case 'guest':
        $('#nGuests').value = val;
        break;
      case 'step':
        $('#nGuests').value = Math.max(
          1,
          Math.min(999, (parseInt($('#nGuests').value, 10) || 0) + Number(val)),
        );
        break;
      case 'apply':
        applyField();
        break;
      case 'reset':
        q = initial();
        finder();
        results();
        opener = $('#finder .searchGo');
        break;
    }
  }
  $('.sf-home').addEventListener('click', handle);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && modal.open) document.documentElement.classList.add('sf-locked');
  });
  $('.sf-comparison').addEventListener('click', handle);
  finder();
})();

/* 휴대폰 메인: 길게 늘어진 하단 메뉴를 눌러서 펼치게 합니다 (PC에서는 버튼이 보이지 않고 늘 펼쳐져 있음) */
(() => {
  const fold = (heading, label) => {
    if (!heading) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'foot-fold';
    button.textContent = label;
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') !== 'true'));
    });
    heading.after(button);
  };
  fold(document.querySelector('.site-footer .footer-grid > div:nth-child(2) > h4'), '전체 메뉴');
  fold(document.querySelector('.site-footer .ff-head > h4'), '패밀리 사이트');
})();
