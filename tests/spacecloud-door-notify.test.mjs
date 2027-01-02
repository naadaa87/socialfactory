import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { doorContactIds, sendSpacecloudDoorNotices, spacecloudDoorSummary } from '../functions/_lib/spacecloud-door-notify.js';
import { ensureHostCalendar } from '../functions/_lib/spacecloud-host-calendar.js';
import { doorAccess, setDoorCode, DOOR_NOTICE } from '../functions/_lib/door.js';
import { SPACECLOUD_DOOR_TEMPLATE as template } from '../functions/_lib/booking-templates.js';
import { onRequestPost as calendarApi } from '../functions/api/internal/spacecloud-calendar.js';

const at = text => Date.parse(text.replace(' ', 'T') + ':00+09:00');
let serial = 0;
async function fixture(t, { approved = true, reply } = {}) {
  const sqlite = new DatabaseSync(':memory:'); t.after(() => sqlite.close());
  const DB = { prepare(sql) { let args = []; return { bind(...v) { args = v; return this; },
    async first() { return sqlite.prepare(sql).get(...args) || null; }, async all() { return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }; } }; },
    async batch(list) { const out = []; for (const s of list) out.push(await s.run()); return out; } };
  const env = { DB, SESSION_SECRET: 'test-only-session-secret', BOOKING_NOTIFY_LIVE: '1', BOOKING_NOTIFY_CUSTOMER: '1', BOOKING_ALIMTALK_SPACECLOUD_DOOR: 'TEST_SC',
    ALIGO_API_KEY: 'k', ALIGO_USER_ID: 'u', ALIGO_SENDER_KEY: 'sender-' + (++serial), ALIGO_SENDER: '0212345678' };
  await ensureHostCalendar(env); await setDoorCode(env, '2580');
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (url, o) => {
    if (String(url).includes('template/list')) return Response.json({ code: 0, list: approved ? [{ templtCode: 'TEST_SC', inspStatus: 'APR', status: 'A', templtContent: template.text, buttons: template.buttons.button }] : [] });
    sent.push(new URLSearchParams(o.body));
    return reply ? reply() : Response.json({ code: 0, info: { mid: 'm' + sent.length, scnt: 1, fcnt: 0 } });
  });
  const calendar = events => sqlite.prepare("INSERT OR REPLACE INTO spacecloud_host_calendars VALUES('r2','2027-01','h',1,?)").run(JSON.stringify(events));
  return { env, sqlite, sent, calendar };
}
const booking = (extra = {}) => ({ id: '77', reservation_id: '77', date: '2027-01-05', start_min: 1140, end_min: 1320, title: '김**', ...extra });
const contact = { space: 'r2', reservation_id: '77', phone: '01012345678' };

test('이용 전날 10시부터 종료 전까지, 스페이스클라우드 예약만 연락처를 요청', async t => {
  const { env, calendar } = await fixture(t);
  calendar([booking(), { id: '9', date: '2027-01-05', start_min: 1140, end_min: 1200, title: '직접 등록' }]);
  assert.deepEqual(await doorContactIds(env, at('2027-01-04 09:59')), []);
  assert.deepEqual(await doorContactIds(env, at('2027-01-04 10:00')), ['77']);
  assert.deepEqual(await doorContactIds(env, at('2027-01-05 21:59')), ['77']);
  assert.deepEqual(await doorContactIds(env, at('2027-01-05 22:00')), []);
});

test('승인 코드·승인본·실발송 설정·비밀번호 중 하나라도 없으면 연락처를 요청하지도 보내지도 않음', async t => {
  const now = at('2027-01-05 12:00');
  for (const change of [e => { delete e.BOOKING_ALIMTALK_SPACECLOUD_DOOR; }, e => { e.BOOKING_NOTIFY_LIVE = '0'; }, e => { e.BOOKING_NOTIFY_CUSTOMER = '0'; }, e => { e.SESSION_SECRET = ''; }, (e, s) => { s.exec('DELETE FROM door_settings'); }]) {
    const { env, sqlite, sent, calendar } = await fixture(t); calendar([booking()]); change(env, sqlite);
    assert.deepEqual(await doorContactIds(env, now), []);
    await sendSpacecloudDoorNotices(env, [contact], now); assert.equal(sent.length, 0);
    t.mock.restoreAll();
  }
  const { env, sent, calendar } = await fixture(t, { approved: false }); calendar([booking()]);
  assert.deepEqual(await doorContactIds(env, now), []);
  await sendSpacecloudDoorNotices(env, [contact], now); assert.equal(sent.length, 0);
});

test('한 예약에 한 번만 보내고 전체 번호는 저장하지 않으며 링크로 이용 시간에만 비밀번호를 확인', async t => {
  const { env, sqlite, sent, calendar } = await fixture(t), now = at('2027-01-04 10:00');
  calendar([booking()]);
  assert.deepEqual(await sendSpacecloudDoorNotices(env, [contact], now), { accepted: 1, failed: 0, unknown: 0 });
  await sendSpacecloudDoorNotices(env, [contact], now);
  assert.equal(sent.length, 1); assert.equal(sent[0].get('receiver_1'), '01012345678'); assert.equal(sent[0].get('testMode'), 'N');
  const text = sent[0].get('message_1');
  assert(text.includes('예약번호: 77\n공간: 2번룸\n이용 일시: 2027-01-05 19:00~22:00')); assert(text.includes(DOOR_NOTICE)); assert(!text.includes('#{')); assert(!text.includes('2580'));
  assert(!JSON.stringify(sqlite.prepare('SELECT * FROM spacecloud_door_notices').all()).includes('01012345678'));
  assert.deepEqual(await doorContactIds(env, now), []);
  const key = new URL(JSON.parse(sent[0].get('button_1')).button[0].linkMo).searchParams.get('k');
  assert.equal((await doorAccess(env, key, '2027-01-05 17:59:00')).state, 'early');
  const ok = await doorAccess(env, key, '2027-01-05 18:00:00'); assert.equal(ok.code, '2580'); assert.equal(ok.label, '2번룸 공간대관');
  assert.equal((await doorAccess(env, key, '2027-01-05 22:00:00')).state, 'ended');
  calendar([booking({ start_min: 1200 })]); assert.equal((await doorAccess(env, key, '2027-01-05 18:30:00')).state, 'early');
  calendar([]); assert.equal((await doorAccess(env, key, '2027-01-05 19:30:00')).state, 'invalid');
});

test('달력에 없거나 다른 룸·잘못된 번호는 보내지 않고, 거절은 3번까지·불확실은 재발송하지 않음', async t => {
  const now = at('2027-01-05 12:00');
  const f = await fixture(t, { reply: () => Response.json({ code: -99 }) }); f.calendar([booking()]);
  for (const bad of [{ ...contact, space: 'r1' }, { ...contact, reservation_id: '78' }, { ...contact, phone: '010****5678' }]) await sendSpacecloudDoorNotices(f.env, [bad], now);
  assert.equal(f.sent.length, 0);
  for (let i = 0; i < 5; i++) await sendSpacecloudDoorNotices(f.env, [contact], now);
  assert.equal(f.sent.length, 3); assert.equal((await spacecloudDoorSummary(f.env, now)).failed, 1);
  t.mock.restoreAll();
  const g = await fixture(t, { reply: () => { throw new Error('timeout'); } }); g.calendar([booking()]);
  for (let i = 0; i < 2; i++) await sendSpacecloudDoorNotices(g.env, [contact], now);
  assert.equal(g.sent.length, 1); assert.equal((await spacecloudDoorSummary(g.env, now)).unknown, 1);
});

test('이용 종료 7일이 지난 발송 기록은 지움', async t => {
  const { env, sqlite, calendar } = await fixture(t); calendar([booking()]);
  await sendSpacecloudDoorNotices(env, [contact], at('2027-01-05 12:00'));
  calendar([booking({ id: '88', reservation_id: '88', date: '2027-01-13' })]);
  await sendSpacecloudDoorNotices(env, [{ ...contact, reservation_id: '88' }], at('2027-01-13 12:00'));
  assert.deepEqual(sqlite.prepare('SELECT reservation_id FROM spacecloud_door_notices').all().map(r => r.reservation_id), ['88']);
});

test('승인 문구에는 홍보·홈페이지 예약 유도가 없고 버튼은 출입 비밀번호 하나', () => {
  assert.deepEqual(template.buttons.button.map(b => b.name), ['출입 비밀번호 보기']);
  assert.doesNotMatch(template.text, /할인|혜택|이벤트|홈페이지|후기/); assert(template.text.length < 1000);
});

test('수집 API: 실행기 인증이 없으면 연락처를 받지 않음', async t => {
  const { env, sent } = await fixture(t);
  const res = await calendarApi({ env, request: new Request('https://example.test/', { method: 'POST', body: JSON.stringify({ action: 'sync', door_contacts: [contact] }) }) });
  assert.equal(res.status, 401); assert.equal(sent.length, 0);
});
