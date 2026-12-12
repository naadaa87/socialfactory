/**
 * 소셜팩토리 커뮤니티 리더(모임장) 모집 — 공통 도구 · 공개 API (/api/leaders/*)
 * ------------------------------------------------------------------
 * GET  /api/leaders/config : 모집 상태 · 기수 · 마감일 · 단계별 리더 요율(관리자가 정한 값만) · 안내 문구
 * POST /api/leaders/apply  : 리더 지원서 저장 → 접수번호(LD-YYMMDD-XXXX) → 운영자 알림(NOTIFY_WEBHOOK, 선택)
 *
 * - 표(leader_applications · leader_settings)는 처음 쓸 때 자동으로 만듭니다.
 * - 로그인한 회원이 보낸 지원서는 member_id 로 연결합니다(로그인은 필수가 아님).
 * - 같은 제출값(submissionId)은 한 번만 저장하고, 같은 접속에서 10분에 5건 · 같은 연락처로 하루 3건까지 받습니다.
 * - 선정되지 않은 지원서(불합격 · 지원 취소)는 마지막 처리일로부터 1년 뒤 지웁니다.
 */
import { json, clean, getMember, sameOrigin, ipHashOf, phoneDigits, validEmail } from './auth.js';

/* ---------- 선택지 ---------- */
export const TRACKS = {
  club: '클럽 리더 · 정기 모임',
  social: '소셜 리더 · 원데이 모임',
  class: '클래스 리더 · 강의 · 워크숍',
  crew: '크루 리더 · 동아리 · 기존 모임'
};
export const CATEGORIES = {
  book: '독서 · 글쓰기', film: '영화 · 콘텐츠', study: '스터디 · 자격증', career: '커리어 · 창업', language: '외국어 · 언어교환',
  network: '네트워킹 · 친목', hobby: '취미 · 게임', art: '예술 · 공예', wellness: '마음 · 웰니스', etc: '기타'
};
export const CADENCES = { once: '한 번 여는 모임', weekly: '매주', biweekly: '격주', monthly: '월 1회', undecided: '아직 정하지 않음' };
export const PEOPLE = { s: '4~8명', m: '8~16명', l: '16~30명', xl: '30명 이상' };
export const DAYS = { mon: '월', tue: '화', wed: '수', thu: '목', fri: '금', sat: '토', sun: '일' };
export const TIMES = { wd_day: '평일 낮', wd_eve: '평일 저녁', we_day: '주말 낮', we_eve: '주말 저녁' };
export const FEES = { free: '무료', under10: '1만 원 미만', '10to30': '1만~3만 원', over30: '3만 원 이상', undecided: '아직 정하지 않음' };
export const EXPERIENCE = { first: '처음입니다', lt1: '1년 미만', y1to3: '1~3년', gt3: '3년 이상' };
export const INTERVIEWS = { online: '전화 · 화상', visit: '방문 (공간 둘러보기 겸)' };
export const REFERRALS = { search: '검색', instagram: '인스타그램', friend: '지인 소개', community: '커뮤니티 · 모임 플랫폼', visit: '소셜팩토리 이용 중', etc: '기타' };
export const STATUSES = { new: '새 지원', review: '검토 중', interview: '인터뷰', selected: '선정', hold: '보류', declined: '함께하지 않음', withdrawn: '지원 취소' };
export const STAGES = { starter: '스타터', regular: '레귤러', signature: '시그니처' };
export const NOTICE_VERSION = 'leaders-2026-12-13';

export const LIMITS = { title: 40, intro: 1500, experience: 800, link: 300, name: 40, email: 120, perIp10m: 5, perPhoneDay: 3 };
export const DEFAULT_SETTINGS = {
  open: true, cohort: '', deadline: '', notice: '',
  rateStarter: '', rateRegular: '', rateSignature: ''
};

/* ---------- 표 ---------- */
export const LEADER_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS leader_applications (
    id INTEGER PRIMARY KEY AUTOINCREMENT, receipt TEXT NOT NULL UNIQUE, submission_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'new', stage TEXT,
    track TEXT NOT NULL, category TEXT NOT NULL, title TEXT NOT NULL, intro TEXT NOT NULL,
    cadence TEXT NOT NULL, people TEXT NOT NULL, days TEXT NOT NULL DEFAULT '[]', times TEXT NOT NULL DEFAULT '[]',
    fee TEXT NOT NULL, experience_level TEXT NOT NULL, experience TEXT, link TEXT, interview TEXT NOT NULL, referral TEXT,
    name TEXT NOT NULL, phone TEXT NOT NULL, phone_digits TEXT NOT NULL, email TEXT, member_id INTEGER,
    consent INTEGER NOT NULL DEFAULT 0, notice_version TEXT, ip_hash TEXT, admin_memo TEXT, notify_status TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now', '+9 hours')), updated_at TEXT, decided_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_la_status ON leader_applications (status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_la_phone ON leader_applications (phone_digits, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_la_ip ON leader_applications (ip_hash, created_at)`,
  `CREATE TABLE IF NOT EXISTS leader_settings (id INTEGER PRIMARY KEY CHECK (id = 1), value TEXT NOT NULL, updated_at TEXT)`
];
const ready = new WeakMap();
export async function ensureLeaderSchema(env) {
  if (!env.DB) throw new Error('no-db');
  if (!ready.has(env.DB)) {
    const task = (async () => { for (const sql of LEADER_SCHEMA) await env.DB.prepare(sql).run(); })();
    ready.set(env.DB, task); task.catch(() => ready.delete(env.DB));
  }
  await ready.get(env.DB);
}

/* ---------- 작은 도구 ---------- */
export const NOW_SQL = "datetime('now', '+9 hours')";
export const one = (v, max) => clean(typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ') : '', max);
export const lines = (v, max) => (typeof v === 'string' ? v.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\n{4,}/g, '\n\n\n').trim().slice(0, max) : '');
export const parseJson = (s, d) => { try { const v = JSON.parse(s); return v == null ? d : v; } catch { return d; } };
export const isIsoDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + 'T00:00:00Z'));
export const kstDate = (ms = Date.now()) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
export function safeUrl(v) {
  const s = one(v, LIMITS.link);
  if (!s) return '';
  try { const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : null; } catch { return null; }
}
const bad = (message, status = 400, error = 'invalid', extra = {}) => json({ ok: false, error, message, ...extra }, status);
const pickList = (v, dict) => (Array.isArray(v) ? [...new Set(v.filter((x) => typeof x === 'string' && dict[x]))] : []);

export function makeReceipt(ms = Date.now()) {
  const d = new Date(ms + 9 * 3600e3);
  const ymd = String(d.getUTCFullYear()).slice(2) + String(d.getUTCMonth() + 1).padStart(2, '0') + String(d.getUTCDate()).padStart(2, '0');
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (const b of crypto.getRandomValues(new Uint8Array(4))) code += alphabet[b % alphabet.length];
  return `LD-${ymd}-${code}`;
}

/* ---------- 설정 ---------- */
const rateText = (v) => one(v, 20);
export function normalizeSettings(input = {}, base = DEFAULT_SETTINGS) {
  const v = { ...DEFAULT_SETTINGS, ...base };
  if (input.open !== undefined) v.open = input.open === true || input.open === 'true' || input.open === 1;
  if (input.cohort !== undefined) v.cohort = one(input.cohort, 24);
  if (input.deadline !== undefined) v.deadline = isIsoDate(input.deadline) ? input.deadline : '';
  if (input.notice !== undefined) v.notice = one(input.notice, 160);
  for (const k of ['rateStarter', 'rateRegular', 'rateSignature']) if (input[k] !== undefined) v[k] = rateText(input[k]);
  return v;
}
export async function getSettings(env) {
  const row = await env.DB.prepare('SELECT value FROM leader_settings WHERE id = 1').first().catch(() => null);
  return normalizeSettings(row ? parseJson(row.value, {}) : {});
}
export async function saveSettings(env, value) {
  await env.DB.prepare(`INSERT INTO leader_settings (id, value, updated_at) VALUES (1, ?1, ${NOW_SQL})
    ON CONFLICT(id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).bind(JSON.stringify(value)).run();
}
/** 마감일이 지났으면 모집 중이어도 닫힌 것으로 봅니다. */
export function recruitState(s, today = kstDate()) {
  const closedByDate = !!(s.deadline && s.deadline < today);
  return { open: !!s.open && !closedByDate, closedByDate };
}
export function publicConfig(s, today = kstDate()) {
  const st = recruitState(s, today);
  return {
    open: st.open, cohort: s.cohort, deadline: s.deadline, notice: s.notice,
    rates: { starter: s.rateStarter, regular: s.rateRegular, signature: s.rateSignature },
    choices: { tracks: TRACKS, categories: CATEGORIES, cadences: CADENCES, people: PEOPLE, days: DAYS, times: TIMES, fees: FEES, experience: EXPERIENCE, interviews: INTERVIEWS, referrals: REFERRALS }
  };
}

/* ---------- 지원서 읽기 ---------- */
export function readApplication(b) {
  const errors = {};
  const pick = (key, dict, msg) => { const x = typeof b[key] === 'string' && dict[b[key]] ? b[key] : ''; if (!x) errors[key] = msg; return x; };
  const v = {
    track: pick('track', TRACKS, '어떤 리더로 지원하는지 골라 주세요.'),
    category: pick('category', CATEGORIES, '모임 분야를 골라 주세요.'),
    title: one(b.title, LIMITS.title),
    intro: lines(b.intro, LIMITS.intro),
    cadence: pick('cadence', CADENCES, '모임 주기를 골라 주세요.'),
    people: pick('people', PEOPLE, '예상 인원을 골라 주세요.'),
    days: pickList(b.days, DAYS),
    times: pickList(b.times, TIMES),
    fee: pick('fee', FEES, '참가비 계획을 골라 주세요.'),
    experience_level: pick('experienceLevel', EXPERIENCE, '모임 운영 경험을 골라 주세요.'),
    experience: lines(b.experience, LIMITS.experience),
    interview: pick('interview', INTERVIEWS, '인터뷰 방식을 골라 주세요.'),
    referral: typeof b.referral === 'string' && REFERRALS[b.referral] ? b.referral : '',
    name: one(b.name, LIMITS.name),
    phone: one(b.phone, 40),
    email: one(b.email, LIMITS.email).toLowerCase(),
    consent: b.consent === true || b.consent === 'true' || b.consent === 1 ? 1 : 0
  };
  const link = safeUrl(b.link);
  if (link === null) errors.link = '링크는 http:// 나 https:// 로 시작하는 주소로 적어 주세요.';
  v.link = link || '';
  if (v.title.length < 2) errors.title = '모임 이름(가제)을 2자 이상 적어 주세요.';
  if (v.intro.length < 20) errors.intro = '어떤 모임인지 20자 이상 적어 주세요.';
  if (!v.times.length) errors.times = '희망 시간대를 하나 이상 골라 주세요.';
  if (!v.name) errors.name = '이름을 적어 주세요.';
  const digits = phoneDigits(v.phone);
  if (!/^01[016789]\d{7,8}$/.test(digits) && !(digits.length >= 9 && digits.length <= 11 && digits.startsWith('0'))) errors.phone = '연락받을 휴대폰 번호를 확인해 주세요.';
  v.phone_digits = digits;
  if (v.email && !validEmail(v.email)) errors.email = '이메일 주소를 확인해 주세요.';
  if (!v.consent) errors.consent = '개인정보 수집 · 이용에 동의해 주세요.';
  return { v, errors };
}

/* ---------- 공개 API ---------- */
export async function handlePublic(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const [a, b] = url.pathname.replace(/^\/api\/leaders\/?/, '').split('/').filter(Boolean);
  const method = request.method.toUpperCase();
  if (!env.DB) return bad('지금은 지원서를 받을 수 없습니다. 카카오톡 문의채널로 알려 주세요.', 503, 'no-db');
  try {
    await ensureLeaderSchema(env);
    if (a === 'config' && !b && method === 'GET') return json({ ok: true, ...publicConfig(await getSettings(env)) });
    if (a === 'apply' && !b && method === 'POST') return apply(request, env);
    return bad('찾을 수 없는 주소입니다.', 404, 'not-found');
  } catch (e) {
    console.error('leaders', e && e.message);
    return bad('처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.', 500, 'server');
  }
}

async function apply(request, env) {
  if (!sameOrigin(request)) return bad('잘못된 요청입니다.', 403, 'forbidden');
  let body;
  try { body = await request.json(); } catch { return bad('요청을 읽지 못했습니다.'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('요청을 읽지 못했습니다.');
  // 자동 입력 칸(사람에게는 보이지 않음)에 값이 있으면 저장하지 않고 받은 것처럼 답합니다.
  if (one(body.website, 100)) return json({ ok: true, receipt: 'LD-000000-0000', spam: true });

  const submissionId = one(body.submissionId, 64);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(submissionId)) return bad('새로고침한 뒤 다시 보내 주세요.', 400, 'invalid', { fields: { submissionId: '제출 정보가 올바르지 않습니다.' } });

  const settings = await getSettings(env);
  if (!recruitState(settings).open) return bad('지금은 리더 지원을 받지 않습니다. 다음 모집 소식은 카카오톡 문의채널로 알려 드립니다.', 409, 'closed');

  const dup = await env.DB.prepare('SELECT receipt FROM leader_applications WHERE submission_id = ?1').bind(submissionId).first();
  if (dup) return json({ ok: true, receipt: dup.receipt, duplicate: true });

  const { v, errors } = readApplication(body);
  if (Object.keys(errors).length) return bad(Object.values(errors)[0], 400, 'invalid', { fields: errors });

  const ipHash = await ipHashOf(request, env);
  if (ipHash) {
    const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leader_applications WHERE ip_hash = ?1 AND created_at > datetime('now', '+9 hours', '-10 minutes')`).bind(ipHash).first();
    if (Number(r?.n) >= LIMITS.perIp10m) return bad('잠시 뒤 다시 보내 주세요.', 429, 'too-many');
  }
  const p = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leader_applications WHERE phone_digits = ?1 AND created_at > datetime('now', '+9 hours', '-1 day')`).bind(v.phone_digits).first();
  if (Number(p?.n) >= LIMITS.perPhoneDay) return bad('같은 연락처로 오늘 이미 여러 번 지원했습니다. 고칠 내용은 카카오톡 문의채널로 알려 주세요.', 429, 'too-many');

  const member = await getMember(request, env).catch(() => null);
  let receipt = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    receipt = makeReceipt();
    try {
      await env.DB.prepare(`INSERT INTO leader_applications (receipt, submission_id, track, category, title, intro, cadence, people, days, times, fee,
          experience_level, experience, link, interview, referral, name, phone, phone_digits, email, member_id, consent, notice_version, ip_hash)
        VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)`)
        .bind(receipt, submissionId, v.track, v.category, v.title, v.intro, v.cadence, v.people, JSON.stringify(v.days), JSON.stringify(v.times), v.fee,
          v.experience_level, v.experience || null, v.link || null, v.interview, v.referral || null, v.name, v.phone, v.phone_digits, v.email || null,
          member ? member.id : null, v.consent, NOTICE_VERSION, ipHash || null).run();
      break;
    } catch (e) {
      const msg = String(e && e.message || e);
      if (/UNIQUE/i.test(msg) && /submission_id/i.test(msg)) {
        const again = await env.DB.prepare('SELECT receipt FROM leader_applications WHERE submission_id = ?1').bind(submissionId).first();
        if (again) return json({ ok: true, receipt: again.receipt, duplicate: true });
      }
      if (/UNIQUE/i.test(msg) && /receipt/i.test(msg) && attempt < 2) continue;
      throw e;
    }
  }
  purgeOld(env).catch(() => {});
  const notified = await notifyStaff(env, receipt, v, member);
  return json({ ok: true, receipt, notified });
}

export function staffText(receipt, v, member) {
  const when = [v.days.map((d) => DAYS[d]).join(' · '), v.times.map((t) => TIMES[t]).join(' · ')].filter(Boolean).join(' / ');
  return [
    `[소셜팩토리 리더 지원 ${receipt}] ${TRACKS[v.track]}`,
    `모임: ${v.title} (${CATEGORIES[v.category]})`,
    `이름: ${v.name} · 연락처: ${v.phone}${v.email ? ' · ' + v.email : ''}`,
    member ? `회원: ${member.email || '회원'} (회원번호 ${member.id})` : null,
    `주기: ${CADENCES[v.cadence]} · 인원: ${PEOPLE[v.people]} · 참가비: ${FEES[v.fee]}`,
    `희망: ${when || '-'}`,
    `경험: ${EXPERIENCE[v.experience_level]} · 인터뷰: ${INTERVIEWS[v.interview]}`,
    v.link ? `링크: ${v.link}` : null,
    '', v.intro,
    '', '관리자: https://socialfactory.co.kr/admin#leaders'
  ].filter((l) => l !== null).join('\n');
}

async function notifyStaff(env, receipt, v, member) {
  let status = 'skipped';
  if (env.NOTIFY_WEBHOOK) {
    const text = staffText(receipt, v, member);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const res = await fetch(env.NOTIFY_WEBHOOK, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctrl.signal,
        body: JSON.stringify({ text, content: text, kind: 'leader-application', receipt, track: v.track, title: v.title, name: v.name, phone: v.phone, email: v.email })
      });
      status = res.ok ? 'sent' : `failed:${res.status}`;
    } catch (e) {
      status = 'failed:' + (e && e.name === 'AbortError' ? 'timeout' : 'network');
    } finally { clearTimeout(timer); }
  }
  await env.DB.prepare('UPDATE leader_applications SET notify_status = ?1 WHERE receipt = ?2').bind(status, receipt).run().catch(() => {});
  return status === 'sent';
}

/** 선정되지 않은 지원서는 마지막 처리일로부터 1년이 지나면 지웁니다. */
export async function purgeOld(env) {
  await env.DB.prepare(`DELETE FROM leader_applications WHERE status IN ('declined', 'withdrawn')
    AND COALESCE(decided_at, updated_at, created_at) < datetime('now', '+9 hours', '-365 days')`).run();
}

/* ---------- 관리자 화면용 모양 ---------- */
export function shapeApplication(r, { full = false } = {}) {
  const days = parseJson(r.days, []), times = parseJson(r.times, []);
  const out = {
    id: r.id, receipt: r.receipt, status: r.status, statusName: STATUSES[r.status] || r.status, stage: r.stage || '', stageName: STAGES[r.stage] || '',
    track: r.track, trackName: TRACKS[r.track] || r.track, category: r.category, categoryName: CATEGORIES[r.category] || r.category,
    title: r.title, name: r.name, phone: r.phone, email: r.email || '', memberId: r.member_id || null,
    cadence: r.cadence, cadenceName: CADENCES[r.cadence] || r.cadence, people: r.people, peopleName: PEOPLE[r.people] || r.people,
    fee: r.fee, feeName: FEES[r.fee] || r.fee, interview: r.interview, interviewName: INTERVIEWS[r.interview] || r.interview,
    days, daysName: days.map((d) => DAYS[d]).filter(Boolean).join(' · '), times, timesName: times.map((t) => TIMES[t]).filter(Boolean).join(' · '),
    memo: r.admin_memo || '', createdAt: r.created_at, updatedAt: r.updated_at || '', decidedAt: r.decided_at || ''
  };
  if (full) Object.assign(out, {
    intro: r.intro, experienceLevel: r.experience_level, experienceLevelName: EXPERIENCE[r.experience_level] || r.experience_level,
    experience: r.experience || '', link: r.link || '', referral: r.referral || '', referralName: REFERRALS[r.referral] || '',
    notifyStatus: r.notify_status || '', noticeVersion: r.notice_version || ''
  });
  return out;
}
