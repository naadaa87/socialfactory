import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { doorKey, readDoorKey, doorAccess, setDoorCode, DOOR_NOTICE, DOOR_NOTICE_V2 } from '../functions/_lib/door.js';
import { runQueue, DOOR_TEMPLATES, TEMPLATES } from '../functions/_lib/notify.js';
import { BOOKING_TEMPLATES, BOOKING_DOOR_TEMPLATES, bookingDeliveryTemplate, usesDoorKey } from '../functions/_lib/booking-templates.js';
import { onRequestGet as doorApi } from '../functions/api/door.js';
import { onRequestGet as adminGet, onRequestPut as adminPut } from '../functions/api/admin/door.js';

function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const DB = { prepare(sql) {
    let args = [];
    return { bind(...values) { args = values; return this; },
      async first() { return sqlite.prepare(sql).get(...args) || null; },
      async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async run() { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
    };
  }, async batch(statements) { const out = []; for (const s of statements) out.push(await s.run()); return out; } };
  sqlite.prepare("INSERT INTO customers (phone, name) VALUES ('01012345678', '테스트')").run();
  sqlite.prepare("INSERT INTO pass_payments (payment_key, customer_id, product_id, product_name, amount, status, pay_method) VALUES ('K1', 1, 'seat-2h', '2시간권', 4000, 'paid', 'CARD')").run();
  sqlite.prepare("INSERT INTO passes (code, payment_id, customer_id, product_id, product_name, starts_at, ends_at) VALUES ('P1', 1, 1, 'seat-2h', '2시간권', '2026-12-23 19:00:00', '2026-12-23 21:00:00')").run();
  const env = { DB, SESSION_SECRET: 'test-only-session-secret', ADMIN_KEY: 'test-only-admin-key' };
  return { sqlite, env };
}

test('출입키는 서버 비밀값으로 서명되어 바꾸거나 다른 비밀값으로 읽을 수 없음', async () => {
  const env = { SESSION_SECRET: 'test-only-session-secret' };
  const key = await doorKey(env, 'p', 12);
  assert.match(key, /^p12\.[A-Za-z0-9_-]{22}$/);
  assert.deepEqual(await readDoorKey(env, key), { type: 'p', id: '12' });
  assert.equal(await readDoorKey(env, key.replace('p12.', 'p13.')), null);
  assert.equal(await readDoorKey({ SESSION_SECRET: 'other-secret' }, key), null);
  assert.equal(await readDoorKey(env, key.slice(0, -1) + (key.endsWith('A') ? 'B' : 'A')), null);
  assert.equal(await doorKey({}, 'p', 12), '');
  assert.equal(await doorKey(env, 'x', 12), '');
});

test('이용권: 시작 1시간 전부터 종료 시각까지만 비밀번호를 보여줌', async t => {
  const { sqlite, env } = fixture(t);
  const key = await doorKey(env, 'p', 1);
  assert.equal((await doorAccess(env, key, '2026-12-23 17:59:00')).state, 'early');
  assert.equal((await doorAccess(env, key, '2026-12-23 17:59:00')).opensAt, '12월 23일 18:00');
  assert.equal((await doorAccess(env, key, '2026-12-23 18:00:00')).state, 'unset');
  assert.equal((await doorAccess(env, key, '2026-12-23 18:30:00')).state, 'unset');
  await assert.rejects(setDoorCode(env, '12a4'));
  await setDoorCode(env, '2580*');
  const ok = await doorAccess(env, key, '2026-12-23 18:30:00');
  assert.equal(ok.state, 'ok'); assert.equal(ok.code, '2580*'); assert.equal(ok.until, '12월 23일 21:00');
  assert.equal((await doorAccess(env, key, '2026-12-23 21:00:00')).state, 'ended');
  // 연장으로 이어 붙인 이용권은 처음 링크로 마지막 종료 시각까지 확인
  sqlite.prepare("INSERT INTO pass_payments (payment_key, customer_id, product_id, product_name, amount, status, pay_method) VALUES ('K2', 1, 'seat-2h', '2시간권', 4000, 'paid', 'CARD')").run();
  sqlite.prepare("INSERT INTO passes (code, payment_id, customer_id, product_id, product_name, starts_at, ends_at) VALUES ('P2', 2, 1, 'seat-2h', '2시간권', '2026-12-23 21:00:00', '2026-12-23 23:00:00')").run();
  assert.equal((await doorAccess(env, key, '2026-12-23 19:00:00')).until, '12월 23일 23:00');
  assert.equal((await doorAccess(env, key, '2026-12-23 22:00:00')).state, 'ok');
  // 취소·시험 결제는 보여주지 않음
  sqlite.prepare("UPDATE passes SET status='cancelled' WHERE id=1").run();
  assert.equal((await doorAccess(env, key, '2026-12-23 19:00:00')).state, 'invalid');
  sqlite.prepare("UPDATE passes SET status='active' WHERE id=1").run();
  sqlite.prepare("UPDATE pass_payments SET test_mode=1 WHERE id=1").run();
  assert.equal((await doorAccess(env, key, '2026-12-23 19:00:00')).state, 'invalid');
  assert.equal((await doorAccess(env, 'p1.' + 'A'.repeat(22), '2026-12-23 19:00:00')).state, 'invalid');
});

test('공간대관: 결제 확정된 예약의 이용 시간에만 보여주고 다음 날로 넘어가는 시간도 계산', async t => {
  const { sqlite, env } = fixture(t);
  await setDoorCode(env, '1234');
  sqlite.prepare(`INSERT INTO booking_requests (code, submission_id, fingerprint, status, room, date, start_min, end_min, people, customer_name, phone, purpose, amount, consent, notice_version, paid_at)
    VALUES ('B261223-TEST', 's1', 'f1', 'confirmed', 'r3', '2026-12-23', 1320, 1500, 4, '테스트', '01012345678', '회의', 50000, 1, 'v1', '2026-12-20 10:00:00')`).run();
  const key = await doorKey(env, 'q', 'B261223-TEST');
  assert.equal((await doorAccess(env, key, '2026-12-23 20:59:00')).state, 'early');
  const ok = await doorAccess(env, key, '2026-12-24 00:30:00');
  assert.equal(ok.state, 'ok'); assert.equal(ok.label, '3번룸 공간대관'); assert.equal(ok.until, '12월 24일 01:00');
  assert.equal((await doorAccess(env, key, '2026-12-24 01:00:00')).state, 'ended');
  sqlite.prepare("UPDATE booking_requests SET status='cancelled'").run();
  assert.equal((await doorAccess(env, key, '2026-12-24 00:30:00')).state, 'invalid');
  // 일괄 대관 표가 없는 환경에서도 오류 대신 잘못된 링크로 처리
  sqlite.exec('DROP TABLE booking_bundle_sessions');
  assert.equal((await doorAccess(env, await doorKey(env, 'b', 'X1'), '2026-12-24 00:30:00')).state, 'invalid');
});

test('공개 API는 비밀번호를 이용 시간 안에서만 돌려주고 저장하지 않게 응답', async t => {
  const { env } = fixture(t);
  await setDoorCode(env, '9876');
  const key = await doorKey(env, 'p', 1);
  t.mock.method(Date, 'now', () => Date.parse('2026-12-23T10:30:00Z'));   // KST 19:30
  const res = await doorApi({ request: new Request('https://socialfactory.co.kr/api/door?k=' + key), env });
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.state, 'ok'); assert.equal(body.code, '9876');
  const bad = await (await doorApi({ request: new Request('https://socialfactory.co.kr/api/door?k=nope'), env })).json();
  assert.equal(bad.state, 'invalid'); assert.equal(bad.code, undefined);
});

test('관리자 비밀번호 저장은 로그인과 형식을 확인', async t => {
  const { env } = fixture(t);
  const req = (method, body, auth = true) => new Request('https://socialfactory.co.kr/api/admin/door', { method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { 'x-admin-key': env.ADMIN_KEY } : {}) }, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await adminPut({ request: req('PUT', { code: '1234' }, false), env })).status, 401);
  assert.equal((await adminPut({ request: req('PUT', { code: '12' }), env })).status, 400);
  const saved = await (await adminPut({ request: req('PUT', { code: '1234#' }), env })).json();
  assert.equal(saved.code, '1234#');
  const got = await (await adminGet({ request: req('GET'), env })).json();
  assert.equal(got.code, '1234#'); assert.equal(got.templates.length, 4);
  assert(got.templates.every(x => x.approved === false && x.code === ''));
});

test('출입 안내 템플릿은 기존 승인본에 고정 안내와 [출입 비밀번호 보기] 버튼만 더함', () => {
  assert(DOOR_TEMPLATES.purchase.text.includes(DOOR_NOTICE));
  assert.equal(DOOR_TEMPLATES.purchase.text.replace('\n\n' + DOOR_NOTICE, ''), TEMPLATES.purchase.text);
  assert.equal(DOOR_TEMPLATES.website_purchase.text.replace('\n\n' + DOOR_NOTICE, ''), TEMPLATES.website_purchase.text);
  assert.equal(BOOKING_DOOR_TEMPLATES.confirmed.text.replace('\n\n' + DOOR_NOTICE, ''), BOOKING_TEMPLATES.confirmed.text);
  for (const t of [DOOR_TEMPLATES.purchase, DOOR_TEMPLATES.website_purchase, BOOKING_DOOR_TEMPLATES.confirmed]) {
    assert(t.buttons.button.some(b => b.name === '출입 비밀번호 보기' && b.linkMo === 'https://socialfactory.co.kr/door?k=#{출입키}'));
    assert.equal(t.code, '');
    assert(t.text.length < 1000);
  }
});

function aligoEnv(env, senderKey) {
  return Object.assign(env, { ALIMTALK_ENABLED: '1', ALIMTALK_PROVIDER: 'aligo', ALIGO_API_KEY: 'test-only-api-key', ALIGO_USER_ID: 'test-user',
    ALIGO_SENDER_KEY: senderKey, ALIGO_SENDER: '0212345678', ALIMTALK_TPL_PURCHASE: 'UM_9903' });
}
function mockAligo(t, approved) {
  const sent = [], lookups = [];
  t.mock.method(globalThis, 'fetch', async (url, o) => {
    const form = new URLSearchParams(o.body);
    if (String(url).includes('template/list')) {
      const code = form.get('tpl_code'); lookups.push(code);
      const tpl = Object.values({ ...DOOR_TEMPLATES, ...BOOKING_DOOR_TEMPLATES }).flatMap(x => [x, x.previous]).find(x => o && approved[code] === x.env) || null;
      return Response.json({ code: 0, list: tpl ? [{ templtCode: code, inspStatus: 'APR', status: 'A', templtContent: tpl.text, buttons: tpl.buttons.button }] : [] });
    }
    sent.push(form);
    return Response.json({ code: 0, info: { mid: 'mid-' + sent.length, scnt: 1, fcnt: 0 } });
  });
  return { sent, lookups };
}
function queuePurchase(sqlite) {
  sqlite.prepare(`INSERT INTO notification_jobs (dedupe_key, kind, customer_id, pass_id, phone, vars, send_after)
    VALUES ('purchase:1', 'purchase', 1, 1, '01012345678', ?, '2000-01-01 00:00:00')`).run(JSON.stringify({ 이용권: '2시간권', 금액: '4,000', 시작: '12월 23일 19:00', 만료: '12월 23일 21:00' }));
}

test('출입 안내 템플릿 코드가 없으면 승인 조회 없이 기존 승인본(UM_9903)으로 보냄', async t => {
  const { sqlite, env } = fixture(t);
  aligoEnv(env, 'door-none');
  const { sent, lookups } = mockAligo(t, {});
  queuePurchase(sqlite);
  const out = await runQueue(env);
  assert.equal(out.sent, 1); assert.deepEqual(lookups, []);
  assert.equal(sent[0].get('tpl_code'), 'UM_9903');
  assert(!sent[0].get('message_1').includes('출입 안내'));
});

test('승인된 출입 안내 템플릿이 있으면 서명된 출입 링크와 함께 보냄', async t => {
  const { sqlite, env } = fixture(t);
  aligoEnv(env, 'door-approved');
  env.ALIMTALK_TPL_PURCHASE_DOOR_V3 = 'UN_DOOR1';
  const { sent } = mockAligo(t, { UN_DOOR1: 'ALIMTALK_TPL_PURCHASE_DOOR_V3' });
  queuePurchase(sqlite);
  assert.equal((await runQueue(env)).sent, 1);
  const form = sent[0];
  assert.equal(form.get('tpl_code'), 'UN_DOOR1');
  assert(form.get('message_1').includes(DOOR_NOTICE));
  const button = JSON.parse(form.get('button_1')).button.find(b => b.name === '출입 비밀번호 보기');
  const key = new URL(button.linkMo).searchParams.get('k');
  assert.deepEqual(await readDoorKey(env, key), { type: 'p', id: '1' });
  assert(form.get('fmessage_1').includes('/door?k=' + key));
  assert(!form.get('message_1').includes('#{'));
});

test('새 안내(V3)가 승인되기 전에는 이전 출입 안내판(V2)을 이어서 보냄', async t => {
  const { sqlite, env } = fixture(t);
  aligoEnv(env, 'door-v2');
  Object.assign(env, { ALIMTALK_TPL_PURCHASE_DOOR: 'UN_OLD', ALIMTALK_TPL_PURCHASE_DOOR_V3: 'UN_NEW' });
  const { sent } = mockAligo(t, { UN_OLD: 'ALIMTALK_TPL_PURCHASE_DOOR' });
  queuePurchase(sqlite);
  assert.equal((await runQueue(env)).sent, 1);
  assert.equal(sent[0].get('tpl_code'), 'UN_OLD');
  assert(sent[0].get('message_1').includes(DOOR_NOTICE_V2)); assert(!sent[0].get('message_1').includes('#{'));
  const booking = { SESSION_SECRET: 's', ALIGO_SENDER_KEY: 'door-v2-booking', BOOKING_ALIMTALK_CONFIRMED_DOOR: 'UN_OLD_B' };
  t.mock.restoreAll(); mockAligo(t, { UN_OLD_B: 'BOOKING_ALIMTALK_CONFIRMED_DOOR' });
  const chosen = await bookingDeliveryTemplate(booking, 'confirmed');
  assert.equal(chosen, BOOKING_DOOR_TEMPLATES.confirmed.previous); assert(usesDoorKey(chosen)); assert(!usesDoorKey(BOOKING_TEMPLATES.confirmed));
});

test('새 안내는 평일 낮만 열려 있다고 알리고, 이전 승인본 문구는 그대로 보존', () => {
  assert.match(DOOR_NOTICE, /평일 10:00~18:00에는 출입문이 열려 있어/); assert.match(DOOR_NOTICE, /그 외 시간과 주말·공휴일에는/);
  const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
  // 2026-12-29 카카오에 신청해 승인받은 본문의 해시. 바뀌면 지금 나가는 출입 안내가 멈춥니다.
  assert.equal(hash(DOOR_TEMPLATES.website_purchase.previous.text), 'f5c3d48a4e4462be');
  assert.equal(hash(DOOR_TEMPLATES.purchase.previous.text), 'af398877011a448c');
  assert.equal(hash(BOOKING_DOOR_TEMPLATES.confirmed.previous.text), 'd543320bfb4acf9d');
});

test('승인 대기·본문 불일치면 기존 템플릿을 유지', async t => {
  const { sqlite, env } = fixture(t);
  aligoEnv(env, 'door-pending');
  env.ALIMTALK_TPL_PURCHASE_DOOR = 'UN_DOOR2';
  const { sent, lookups } = mockAligo(t, {});
  queuePurchase(sqlite);
  assert.equal((await runQueue(env)).sent, 1);
  assert.deepEqual(lookups, ['UN_DOOR2']);
  assert.equal(sent[0].get('tpl_code'), 'UM_9903');
});

test('공간대관 확정은 출입 안내판 승인 후에만 바꾸고, 아니면 기존 UN_4601', async t => {
  const env = { SESSION_SECRET: 'test-only-session-secret', ALIGO_SENDER_KEY: 'door-booking', BOOKING_ALIMTALK_CONFIRMED_DOOR_V3: 'UN_DOOR3' };
  let approveDoor = false;
  t.mock.method(globalThis, 'fetch', async (_url, o) => {
    const code = new URLSearchParams(o.body).get('tpl_code');
    const tpl = code === 'UN_DOOR3' ? (approveDoor ? BOOKING_DOOR_TEMPLATES.confirmed : null) : Object.values(BOOKING_TEMPLATES).find(x => x.code === code);
    return Response.json({ code: 0, list: tpl ? [{ templtCode: code, inspStatus: 'APR', status: 'A', templtContent: tpl.text, buttons: tpl.buttons.button }] : [] });
  });
  assert.equal(await bookingDeliveryTemplate(env, 'confirmed'), BOOKING_TEMPLATES.confirmed);
  approveDoor = true;
  assert.equal(await bookingDeliveryTemplate({ ...env, ALIGO_SENDER_KEY: 'door-booking-2' }, 'confirmed'), BOOKING_DOOR_TEMPLATES.confirmed);
  assert.equal(await bookingDeliveryTemplate({ ...env, ALIGO_SENDER_KEY: 'door-booking-3', SESSION_SECRET: '' }, 'confirmed'), BOOKING_TEMPLATES.confirmed);
  assert.equal(await bookingDeliveryTemplate({ ...env, ALIGO_SENDER_KEY: 'door-booking-4' }, 'received'), BOOKING_TEMPLATES.received);
});

test('공간대관 출입 안내판은 예약번호로 서명한 출입키를 버튼과 대체문자에 넣음', async () => {
  const { bookingCustomerNotice } = await import('../functions/_lib/booking-notify.js');
  const env = { SESSION_SECRET: 'test-only-session-secret' };
  const booking = { code: 'B261223-TEST', checkout_token: 'tok', room: 'r2', laptop_fee: 0, date: '2026-12-23', start_min: 1140, end_min: 1260, people: 3, amount: 30000, refund_amount: 0,
    door_key: await doorKey(env, 'q', 'B261223-TEST') };
  const message = bookingCustomerNotice(env, booking, 'confirmed', BOOKING_DOOR_TEMPLATES.confirmed);
  const door = message.buttons.button.find(b => b.name === '출입 비밀번호 보기');
  assert.equal(door.linkMo, 'https://socialfactory.co.kr/door?k=' + booking.door_key);
  assert(message.fallbackText.includes(door.linkMo));
  assert(message.text.includes('2번룸') && message.text.includes(DOOR_NOTICE));
});
