/**
 * 관리자 — 커뮤니티 리더 지원 (/api/admin/leaders/*)
 * 지원서 목록 · 상세 · 상태(검토 → 인터뷰 → 선정/보류/함께하지 않음) · 리더 단계 · 운영 메모 · 삭제, 모집 설정을 다룹니다.
 */
import { json } from './auth.js';
import { adminGate } from './admin.js';
import {
  STATUSES, STAGES, TRACKS, NOW_SQL, ensureLeaderSchema, getSettings, saveSettings, normalizeSettings, publicConfig, recruitState,
  shapeApplication, purgeOld, one, lines
} from './leaders.js';

const bad = (message, status = 400, error = 'invalid', extra = {}) => json({ ok: false, error, message, ...extra }, status);
async function readBody(request) { try { const b = await request.json(); return b && typeof b === 'object' && !Array.isArray(b) ? b : {}; } catch { return null; } }
const DECIDED = ['selected', 'declined', 'withdrawn'];

export async function handleAdmin(context) {
  const { request, env } = context;
  const deny = await adminGate(request, env); if (deny) return deny;
  const url = new URL(request.url);
  const [a, b, c] = url.pathname.replace(/^\/api\/admin\/leaders\/?/, '').split('/').filter(Boolean);
  const method = request.method.toUpperCase();
  try {
    await ensureLeaderSchema(env);
    const id = /^\d+$/.test(b || '') ? Number(b) : 0;
    if (a === 'summary' && method === 'GET') return summary(env);
    if (a === 'applications' && !b && method === 'GET') return list(env, url.searchParams);
    if (a === 'applications' && id && !c && method === 'GET') return detail(env, id);
    if (a === 'applications' && id && !c && method === 'PATCH') return patch(request, env, id);
    if (a === 'applications' && id && !c && method === 'DELETE') return remove(env, id);
    if (a === 'settings' && !b && method === 'GET') return settings(env);
    if (a === 'settings' && !b && method === 'PUT') return putSettings(request, env);
    return bad('찾을 수 없는 주소입니다.', 404, 'not-found');
  } catch (e) {
    console.error('admin-leaders', e && e.message);
    return bad('처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.', 500, 'server');
  }
}

async function summary(env) {
  purgeOld(env).catch(() => {});
  const rows = await env.DB.prepare('SELECT status, COUNT(*) AS n FROM leader_applications GROUP BY status').all();
  const byStatus = Object.fromEntries(Object.keys(STATUSES).map((k) => [k, 0]));
  for (const r of rows.results || []) byStatus[r.status] = Number(r.n) || 0;
  const week = await env.DB.prepare(`SELECT COUNT(*) AS n FROM leader_applications WHERE created_at > datetime('now', '+9 hours', '-7 days')`).first();
  const stages = await env.DB.prepare(`SELECT stage, COUNT(*) AS n FROM leader_applications WHERE status = 'selected' GROUP BY stage`).all();
  const byStage = Object.fromEntries(Object.keys(STAGES).map((k) => [k, 0]));
  for (const r of stages.results || []) if (r.stage) byStage[r.stage] = Number(r.n) || 0;
  const s = await getSettings(env);
  return json({ ok: true, summary: {
    byStatus, byStage, week: Number(week?.n) || 0,
    total: Object.values(byStatus).reduce((x, y) => x + y, 0),
    todo: byStatus.new + byStatus.review + byStatus.interview,
    recruiting: recruitState(s).open
  } });
}

async function list(env, q) {
  const where = [], args = [];
  const status = q.get('status') || '';
  if (status === 'todo') where.push("status IN ('new', 'review', 'interview')");
  else if (STATUSES[status]) { args.push(status); where.push(`status = ?${args.length}`); }
  const track = q.get('track') || '';
  if (TRACKS[track]) { args.push(track); where.push(`track = ?${args.length}`); }
  const text = one(q.get('q') || '', 40);
  if (text) {
    args.push('%' + text.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%'); const k = '?' + args.length;
    where.push(`(name LIKE ${k} ESCAPE '\\' OR title LIKE ${k} ESCAPE '\\' OR phone LIKE ${k} ESCAPE '\\' OR receipt LIKE ${k} ESCAPE '\\' OR intro LIKE ${k} ESCAPE '\\' OR admin_memo LIKE ${k} ESCAPE '\\')`);
  }
  const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = await env.DB.prepare(`SELECT * FROM leader_applications ${W} ORDER BY id DESC LIMIT 500`).bind(...args).all();
  const full = q.get('full') === '1';
  return json({ ok: true, applications: (rows.results || []).map((r) => shapeApplication(r, { full })) });
}

async function load(env, id) { return env.DB.prepare('SELECT * FROM leader_applications WHERE id = ?1').bind(id).first(); }
async function detail(env, id) {
  const r = await load(env, id);
  if (!r) return bad('지원서를 찾을 수 없습니다.', 404, 'not-found');
  const others = await env.DB.prepare('SELECT id, receipt, title, status, created_at FROM leader_applications WHERE phone_digits = ?1 AND id != ?2 ORDER BY id DESC LIMIT 10').bind(r.phone_digits, id).all();
  return json({ ok: true, application: shapeApplication(r, { full: true }),
    others: (others.results || []).map((o) => ({ id: o.id, receipt: o.receipt, title: o.title, status: o.status, statusName: STATUSES[o.status] || o.status, createdAt: o.created_at })) });
}

async function patch(request, env, id) {
  const r = await load(env, id);
  if (!r) return bad('지원서를 찾을 수 없습니다.', 404, 'not-found');
  const b = await readBody(request); if (!b) return bad('요청을 읽지 못했습니다.');
  const sets = [], args = [];
  const put = (col, val) => { args.push(val); sets.push(`${col} = ?${args.length}`); };
  let status = r.status;
  if (b.status !== undefined) {
    if (!STATUSES[b.status]) return bad('상태를 확인해 주세요.');
    status = b.status; put('status', status);
    if (status !== r.status) sets.push(DECIDED.includes(status) ? `decided_at = ${NOW_SQL}` : 'decided_at = NULL');
  }
  if (b.stage !== undefined) {
    if (b.stage && !STAGES[b.stage]) return bad('리더 단계를 확인해 주세요.');
    if (b.stage && status !== 'selected') return bad('리더 단계는 선정된 지원서에만 정할 수 있습니다.');
    put('stage', b.stage || null);
  } else if (b.status !== undefined && status === 'selected' && !r.stage) put('stage', 'starter');
  else if (b.status !== undefined && status !== 'selected' && r.stage) put('stage', null);
  if (b.memo !== undefined) put('admin_memo', lines(b.memo, 1000) || null);
  if (!sets.length) return bad('바꿀 내용이 없습니다.');
  args.push(id);
  await env.DB.prepare(`UPDATE leader_applications SET ${sets.join(', ')}, updated_at = ${NOW_SQL} WHERE id = ?${args.length}`).bind(...args).run();
  return detail(env, id);
}

async function remove(env, id) {
  await env.DB.prepare('DELETE FROM leader_applications WHERE id = ?1').bind(id).run();
  return json({ ok: true });
}

async function settings(env) {
  const s = await getSettings(env);
  return json({ ok: true, settings: s, preview: publicConfig(s) });
}
async function putSettings(request, env) {
  const b = await readBody(request); if (!b) return bad('요청을 읽지 못했습니다.');
  const next = normalizeSettings(b, await getSettings(env));
  await saveSettings(env, next);
  return json({ ok: true, settings: next, preview: publicConfig(next) });
}
