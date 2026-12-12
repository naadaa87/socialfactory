import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { handlePublic, purgeOld, staffText, readApplication, recruitState, kstDate } from '../functions/_lib/leaders.js';
import { handleAdmin } from '../functions/_lib/leaders-admin.js';

const SITE = 'https://socialfactory.co.kr';
const read = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
function setup(extra = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(read('schema.sql'));
  const DB = { prepare(sql) {
    let args = [];
    const st = { bind(...v) { args = v; return st; }, async all() { return { results: sqlite.prepare(sql).all(...args) }; },
      async first() { return sqlite.prepare(sql).get(...args) || null; }, async run() { return { meta: sqlite.prepare(sql).run(...args) }; } };
    return st;
  } };
  return { DB, sqlite, ADMIN_KEY: 'leader-admin-key', IP_SALT: 'salt', ...extra };
}
async function call(env, method, path, { body, admin, headers = {}, ip = '203.0.113.9' } = {}) {
  const h = { origin: SITE, 'content-type': 'application/json', 'cf-connecting-ip': ip, ...headers };
  if (admin) h.authorization = 'Bearer ' + env.ADMIN_KEY;
  const request = new Request(SITE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await (path.startsWith('/api/admin/') ? handleAdmin : handlePublic)({ request, env });
  return { status: res.status, data: await res.json() };
}
let seq = 0;
const form = (over = {}) => ({
  submissionId: 'sub-' + String(++seq).padStart(10, '0'), track: 'club', category: 'book', title: '화요일 밤 고전 읽기',
  intro: '고전 소설을 한 달에 한 권 읽고 두 시간 동안 이야기합니다. 처음 오는 분도 따라올 수 있게 질문을 미리 보냅니다.',
  cadence: 'monthly', people: 'm', times: ['wd_eve'], days: ['tue'], fee: '10to30', experienceLevel: 'lt1', experience: '회사 독서모임 1년',
  link: 'instagram.com/bookclub', name: '김리더', phone: '010-1234-5678', email: 'leader@example.com', interview: 'visit', referral: 'search', consent: true,
  ...over
});

test('모집 설정 기본값: 상시 모집, 리더 요율은 비어 있음, 선택지 목록 포함', async () => {
  const env = setup();
  const r = await call(env, 'GET', '/api/leaders/config');
  assert.equal(r.status, 200);
  assert.equal(r.data.open, true);
  assert.equal(r.data.deadline, '');
  assert.deepEqual(r.data.rates, { starter: '', regular: '', signature: '' });
  assert.equal(r.data.choices.tracks.crew, '크루 리더 · 동아리 · 기존 모임');
});

test('지원서 접수 → 접수번호, 같은 제출값은 한 번만 저장', async () => {
  const env = setup();
  const body = form();
  const r = await call(env, 'POST', '/api/leaders/apply', { body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.match(r.data.receipt, /^LD-\d{6}-[2-9A-HJ-NP-Z]{4}$/);
  assert.equal(r.data.notified, false);
  const again = await call(env, 'POST', '/api/leaders/apply', { body });
  assert.equal(again.data.receipt, r.data.receipt);
  assert.equal(again.data.duplicate, true);
  const row = env.sqlite.prepare('SELECT * FROM leader_applications').all();
  assert.equal(row.length, 1);
  assert.equal(row[0].phone_digits, '01012345678');
  assert.equal(row[0].link, 'https://instagram.com/bookclub');
  assert.equal(row[0].days, '["tue"]');
  assert.equal(row[0].notify_status, 'skipped');
  assert.equal(row[0].status, 'new');
});

test('입력 확인: 빠진 항목은 칸별 메시지, 잘못된 값은 거절', async () => {
  const env = setup();
  const r = await call(env, 'POST', '/api/leaders/apply', { body: form({ track: 'boss', intro: '짧음', times: [], phone: '123', consent: false, link: 'javascript:alert(1)' }) });
  assert.equal(r.status, 400);
  for (const k of ['track', 'intro', 'times', 'phone', 'consent', 'link']) assert.ok(r.data.fields[k], k);
  const { errors } = readApplication(form({ email: 'nope' }));
  assert.ok(errors.email);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) AS n FROM leader_applications').get().n, 0);
});

test('봇 칸 · 다른 사이트 요청 · 잘못된 제출값은 저장하지 않습니다', async () => {
  const env = setup();
  const spam = await call(env, 'POST', '/api/leaders/apply', { body: form({ website: 'http://spam' }) });
  assert.equal(spam.status, 200); assert.equal(spam.data.spam, true);
  const foreign = await call(env, 'POST', '/api/leaders/apply', { body: form(), headers: { origin: 'https://evil.example' } });
  assert.equal(foreign.status, 403);
  const badId = await call(env, 'POST', '/api/leaders/apply', { body: form({ submissionId: 'x' }) });
  assert.equal(badId.status, 400);
  assert.equal(env.sqlite.prepare('SELECT COUNT(*) AS n FROM leader_applications').get().n, 0);
});

test('같은 연락처는 하루 3건, 같은 접속은 10분 5건까지 받습니다', async () => {
  const env = setup();
  for (let i = 0; i < 3; i++) assert.equal((await call(env, 'POST', '/api/leaders/apply', { body: form(), ip: '198.51.100.' + i })).status, 200);
  const fourth = await call(env, 'POST', '/api/leaders/apply', { body: form(), ip: '198.51.100.9' });
  assert.equal(fourth.status, 429);
  for (let i = 0; i < 5; i++) assert.equal((await call(env, 'POST', '/api/leaders/apply', { body: form({ phone: '010-2222-33' + String(i).padStart(2, '0') }), ip: '192.0.2.1' })).status, 200);
  assert.equal((await call(env, 'POST', '/api/leaders/apply', { body: form({ phone: '010-9999-0000' }), ip: '192.0.2.1' })).status, 429);
});

test('운영자 알림: 알림 주소가 있으면 접수 내용과 관리자 링크를 보냅니다', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return new Response('ok'); };
  try {
    const env = setup({ NOTIFY_WEBHOOK: 'https://hooks.example/leader' });
    const r = await call(env, 'POST', '/api/leaders/apply', { body: form() });
    assert.equal(r.data.notified, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].body.kind, 'leader-application');
    assert.ok(sent[0].body.text.includes(r.data.receipt));
    assert.ok(sent[0].body.text.includes('https://socialfactory.co.kr/admin#leaders'));
    assert.equal(env.sqlite.prepare('SELECT notify_status FROM leader_applications').get().notify_status, 'sent');
  } finally { globalThis.fetch = realFetch; }
  const text = staffText('LD-261213-ABCD', readApplication(form()).v, null);
  assert.ok(text.includes('클럽 리더') && text.includes('화 / 평일 저녁'));
});

test('모집을 닫거나 마감일이 지나면 지원서를 받지 않습니다', async () => {
  const env = setup();
  assert.equal((await call(env, 'PUT', '/api/admin/leaders/settings', { admin: true, body: { open: false } })).status, 200);
  let r = await call(env, 'POST', '/api/leaders/apply', { body: form() });
  assert.equal(r.status, 409);
  const yesterday = kstDate(Date.now() - 86400e3);
  await call(env, 'PUT', '/api/admin/leaders/settings', { admin: true, body: { open: true, deadline: yesterday } });
  assert.equal((await call(env, 'GET', '/api/leaders/config')).data.open, false);
  r = await call(env, 'POST', '/api/leaders/apply', { body: form() });
  assert.equal(r.status, 409);
  assert.deepEqual(recruitState({ open: true, deadline: kstDate() }), { open: true, closedByDate: false });
});

test('관리자: 로그인 없으면 401, 설정 저장이 공개 설정에 바로 반영', async () => {
  const env = setup();
  assert.equal((await call(env, 'GET', '/api/admin/leaders/summary')).status, 401);
  const put = await call(env, 'PUT', '/api/admin/leaders/settings', { admin: true, body: { cohort: '2027 겨울 1기', notice: '평일 저녁 모임 먼저', rateStarter: '15% 할인', rateRegular: '20% 할인', deadline: 'not-a-date' } });
  assert.equal(put.status, 200);
  assert.equal(put.data.settings.deadline, '');
  const pub = await call(env, 'GET', '/api/leaders/config');
  assert.equal(pub.data.cohort, '2027 겨울 1기');
  assert.equal(pub.data.rates.starter, '15% 할인');
  assert.equal(pub.data.rates.signature, '');
});

test('관리자: 목록 · 상세 · 상태 · 단계 · 메모 · 삭제', async () => {
  const env = setup();
  await call(env, 'POST', '/api/leaders/apply', { body: form() });
  await call(env, 'POST', '/api/leaders/apply', { body: form({ track: 'social', title: '토요 보드게임', phone: '010-5555-6666' }) });
  const sum = await call(env, 'GET', '/api/admin/leaders/summary', { admin: true });
  assert.equal(sum.data.summary.byStatus.new, 2);
  assert.equal(sum.data.summary.todo, 2);
  const list = await call(env, 'GET', '/api/admin/leaders/applications?status=todo&track=social', { admin: true });
  assert.equal(list.data.applications.length, 1);
  const id = list.data.applications[0].id;
  assert.equal(list.data.applications[0].intro, undefined, '목록에는 소개 전문을 싣지 않습니다');
  const search = await call(env, 'GET', '/api/admin/leaders/applications?status=&q=' + encodeURIComponent('보드게임'), { admin: true });
  assert.equal(search.data.applications.length, 1);

  const noStage = await call(env, 'PATCH', '/api/admin/leaders/applications/' + id, { admin: true, body: { stage: 'regular' } });
  assert.equal(noStage.status, 400);
  const sel = await call(env, 'PATCH', '/api/admin/leaders/applications/' + id, { admin: true, body: { status: 'selected' } });
  assert.equal(sel.data.application.status, 'selected');
  assert.equal(sel.data.application.stage, 'starter');
  assert.ok(sel.data.application.decidedAt);
  const up = await call(env, 'PATCH', '/api/admin/leaders/applications/' + id, { admin: true, body: { stage: 'regular', memo: '1/14 방문 인터뷰' } });
  assert.equal(up.data.application.stageName, '레귤러');
  assert.equal(up.data.application.memo, '1/14 방문 인터뷰');
  const back = await call(env, 'PATCH', '/api/admin/leaders/applications/' + id, { admin: true, body: { status: 'review' } });
  assert.equal(back.data.application.stage, '');
  assert.equal(back.data.application.decidedAt, '');
  assert.equal((await call(env, 'PATCH', '/api/admin/leaders/applications/' + id, { admin: true, body: { status: 'boss' } })).status, 400);
  assert.equal((await call(env, 'GET', '/api/admin/leaders/applications/9999', { admin: true })).status, 404);
  assert.equal((await call(env, 'DELETE', '/api/admin/leaders/applications/' + id, { admin: true })).status, 200);
  assert.equal((await call(env, 'GET', '/api/admin/leaders/applications?status=', { admin: true })).data.applications.length, 1);
});

test('선정되지 않은 지원서는 1년 뒤 지웁니다', async () => {
  const env = setup();
  await call(env, 'POST', '/api/leaders/apply', { body: form() });
  await call(env, 'POST', '/api/leaders/apply', { body: form({ phone: '010-7777-8888' }) });
  env.sqlite.exec("UPDATE leader_applications SET status = 'declined', decided_at = datetime('now', '+9 hours', '-400 days') WHERE id = 1");
  env.sqlite.exec("UPDATE leader_applications SET status = 'selected', decided_at = datetime('now', '+9 hours', '-400 days') WHERE id = 2");
  await purgeOld(env);
  assert.deepEqual(env.sqlite.prepare('SELECT id FROM leader_applications').all().map((r) => r.id), [2]);
});

test('모집 페이지: 지원서 칸 이름이 서버와 같고, 모든 페이지가 리더 모집으로 연결됩니다', () => {
  const html = read('leaders.html');
  assert.equal((html.match(/<h1[\s>]/g) || []).length, 1);
  assert.ok(html.includes('<link rel="canonical" href="https://socialfactory.co.kr/leaders">'));
  for (const name of ['submissionId', 'track', 'category', 'title', 'intro', 'cadence', 'people', 'times', 'days', 'fee', 'experienceLevel', 'experience', 'link', 'name', 'phone', 'email', 'interview', 'referral', 'website', 'consent'])
    assert.ok(html.includes(`name="${name}"`), name);
  for (const id of ['why', 'tracks', 'benefits', 'path', 'role', 'process', 'apply', 'faq']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('/js/leaders.js?v=') && html.includes('/css/leaders.css?v='));
  const main = html.slice(html.indexOf('<main'), html.indexOf('</main>'));
  for (const banned of ['업계 1위', '국내 최초', '최고의', '페이앱', '스페이스클라우드']) assert.ok(!main.includes(banned), banned);
  assert.ok(read('sitemap.xml').includes('<loc>https://socialfactory.co.kr/leaders</loc>'));
  assert.ok(read('llms.txt').includes('https://socialfactory.co.kr/leaders'));
  const pages = readdirSync(new URL('../', import.meta.url)).filter((f) => f.endsWith('.html'));
  for (const f of pages) {
    const h = read(f);
    if (!h.includes('class="site-footer"')) continue;
    assert.ok(h.includes('<li><a href="/leaders">커뮤니티 리더 모집</a></li>'), `${f}: 바닥글`);
    if (h.includes('class="nav-links"')) assert.ok(h.includes('<a href="/leaders">리더 모집</a>'), `${f}: 머리글`);
  }
  const admin = read('admin.html');
  assert.ok(admin.includes('data-view="leaders"') && admin.includes('id="view-leaders"') && admin.includes('/js/admin-leaders.js?v='));
  assert.ok(read('privacy.html').includes('커뮤니티 리더 지원'));
});
