/**
 * 출입문 비밀번호 안내
 * ------------------------------------------------------------------
 *  - 평일 10:00~18:00에는 출입문이 열려 있고, 그 외 시간과 주말·공휴일에는 비밀번호로 입장합니다.
 *  - 비밀번호는 관리자 화면(고객 · 이용권 › 알림톡)에서 바꾸며 D1 door_settings 한 줄에만 둡니다.
 *  - 알림톡에는 비밀번호를 넣지 않고 /door?k=출입키 링크만 넣습니다.
 *    출입키는 이용권·예약마다 서버 비밀값(SESSION_SECRET)으로 서명한 값이라 추측하거나 바꿔 쓸 수 없습니다.
 *  - 링크를 열면 결제가 유지된 이용권·예약이고, 이용 시작 1시간 전 ~ 이용 종료 사이일 때만 비밀번호를 보여줍니다.
 */
import { kstNow } from "./admin.js";
import { toMs, fromMs } from "./kiosk.js";

export const DOOR_HOURS = { open: "10:00", close: "18:00" };   // 평일에 문이 열려 있는 시간
export const DOOR_EARLY_MINUTES = 60;
export const DOOR_URL = "https://socialfactory.co.kr/door?k=#{출입키}";
export const DOOR_BUTTON = { name: "출입 비밀번호 보기", linkType: "WL", linkMo: DOOR_URL, linkPc: DOOR_URL };
// 알림톡 본문에 들어가는 고정 안내 (변수 없음). 카카오 승인본과 글자 하나까지 같아야 합니다.
export const DOOR_NOTICE = "■ 출입 안내\n평일 10:00~18:00에는 출입문이 열려 있어 자유롭게 입장하실 수 있습니다.\n\n그 외 시간과 주말·공휴일에는 아래 [출입 비밀번호 보기]에서 비밀번호를 확인하고 입장해 주세요.\n\n비밀번호는 이용 시작 1시간 전부터 이용 종료 시각까지 확인하실 수 있습니다.";
// 2026-12-31 승인본(v2)의 안내. 새 문구가 승인될 때까지 이어서 쓰는 용도이며 새로 신청하지 않습니다.
export const DOOR_NOTICE_V2 = "■ 출입 안내\n10:00~18:00에는 출입문이 열려 있어 자유롭게 입장하실 수 있습니다.\n\n그 외 시간(18:00~다음 날 10:00)에는 아래 [출입 비밀번호 보기]에서 비밀번호를 확인하고 입장해 주세요.\n\n비밀번호는 이용 시작 1시간 전부터 이용 종료 시각까지 확인하실 수 있습니다.";

/** 새 안내(V3)와, 승인 전까지 이어서 쓸 이전 승인본(V2)을 한 문구에서 만듭니다. */
export function doorTemplate(base, text) {
  return { ...base, env: base.env + "_V3", name: base.name + "_v3", text: text(DOOR_NOTICE),
    previous: { ...base, name: base.name + "_v2", text: text(DOOR_NOTICE_V2) } };
}
/** 승인된 출입 안내 템플릿: V3 → V2 순서. 코드가 없거나 본문·버튼이 승인본과 다르면 건너뜁니다. */
export async function approvedDoor(env, template, approved) {
  if (!template || !String(env.SESSION_SECRET || "")) return null;
  for (const t of [template, template.previous]) if (t && String(env[t.env] || "").trim() && await approved(env, t)) return t;
  return null;
}

const CODE_PATTERN = /^[0-9*#]{4,16}$/;
const KEY_PATTERN = /^([pqbs])([A-Za-z0-9-]{1,40})\.([A-Za-z0-9_-]{22})$/;
const SCHEMA = "CREATE TABLE IF NOT EXISTS door_settings (id INTEGER PRIMARY KEY CHECK(id=1), code TEXT NOT NULL, updated_at TEXT NOT NULL)";

export async function ensureDoor(env) {
  await env.DB.prepare(SCHEMA).run();
}
export function validDoorCode(value) {
  return CODE_PATTERN.test(String(value || ""));
}
export async function getDoorSetting(env) {
  await ensureDoor(env);
  return (await env.DB.prepare("SELECT code, updated_at FROM door_settings WHERE id=1").first()) || null;
}
export async function setDoorCode(env, code) {
  if (!validDoorCode(code)) throw Object.assign(new Error("비밀번호는 숫자(* · # 포함) 4~16자리로 입력해 주세요."), { status: 400 });
  await ensureDoor(env);
  await env.DB.prepare(`INSERT INTO door_settings(id, code, updated_at) VALUES(1, ?1, datetime('now','+9 hours'))
    ON CONFLICT(id) DO UPDATE SET code=excluded.code, updated_at=excluded.updated_at`).bind(String(code)).run();
  return getDoorSetting(env);
}

function doorSecret(env) {
  return String(env.SESSION_SECRET || "");
}
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function sign(env, type, id) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(doorSecret(env)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("door|" + type + "|" + id)));
  return b64url(mac.slice(0, 16));
}

/** 이용권(p) · 공간대관(q) · 일괄 대관(b) · 스페이스클라우드 예약(s)의 출입키. 서버 비밀값이 없으면 빈 값 → 출입 안내 템플릿을 쓰지 않습니다. */
export async function doorKey(env, type, id) {
  const value = String(id ?? "");
  if (!doorSecret(env) || !["p", "q", "b", "s"].includes(type) || !/^[A-Za-z0-9-]{1,40}$/.test(value)) return "";
  return type + value + "." + await sign(env, type, value);
}
export async function readDoorKey(env, key) {
  const m = KEY_PATTERN.exec(String(key || ""));
  if (!m || !doorSecret(env)) return null;
  const expected = await sign(env, m[1], m[2]);
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ m[3].charCodeAt(i);
  return diff === 0 ? { type: m[1], id: m[2] } : null;
}

const MINUTE = 60000;
const slotMs = (date, minutes) => toMs(date + " 00:00:00") + minutes * MINUTE;
export const doorTimeText = ts => (+ts.slice(5, 7)) + "월 " + (+ts.slice(8, 10)) + "일 " + ts.slice(11, 16);

async function passWindows(env, id) {
  const p = await env.DB.prepare(`SELECT p.id, p.customer_id, p.pass_group, p.product_name, p.status FROM passes p JOIN pass_payments pp ON pp.id = p.payment_id
    WHERE p.id = ?1 AND p.status IN ('active','ready') AND pp.status = 'paid' AND COALESCE(pp.test_mode, 0) = 0`).bind(Number(id)).first();
  if (!p) return null;
  // 연장해서 이어 붙인 이용권도 처음 받은 링크로 확인할 수 있게 같은 그룹의 유효한 이용권을 함께 봅니다.
  const { results } = await env.DB.prepare(`SELECT p.starts_at, p.ends_at, p.status FROM passes p JOIN pass_payments pp ON pp.id = p.payment_id
    WHERE p.customer_id = ?1 AND p.pass_group = ?2 AND p.status IN ('active','ready') AND pp.status = 'paid' AND COALESCE(pp.test_mode, 0) = 0
    ORDER BY p.starts_at`).bind(p.customer_id, p.pass_group).all();
  return { label: p.product_name, windows: results.map(r => ({ from: r.status === "ready" ? 0 : toMs(r.starts_at), to: toMs(r.ends_at) })) };
}
async function bookingWindows(env, code) {
  const b = await env.DB.prepare(`SELECT room, date, start_min, end_min FROM booking_requests
    WHERE code = ?1 AND status = 'confirmed' AND paid_at IS NOT NULL`).bind(code).first();
  if (!b) return null;
  return { label: b.room.slice(1) + "번룸 공간대관", windows: [{ from: slotMs(b.date, b.start_min), to: slotMs(b.date, b.end_min) }] };
}
async function bundleWindows(env, code) {
  const bundle = await env.DB.prepare("SELECT room FROM booking_bundles WHERE code = ?1 AND voided = 0 AND confirmation_state = 'confirmed'").bind(code).first();
  if (!bundle) return null;
  const { results } = await env.DB.prepare(`SELECT r.date, r.start_min, r.end_min FROM booking_bundle_sessions s JOIN reservations r ON r.code = s.reservation_code
    WHERE s.bundle_code = ?1 AND r.status = 'confirmed' ORDER BY r.date`).bind(code).all();
  if (!results.length) return null;
  return { label: bundle.room.slice(1) + "번룸 공간대관", windows: results.map(r => ({ from: slotMs(r.date, r.start_min), to: slotMs(r.date, r.end_min) })) };
}

// 최근 호스트 달력에 남아 있는 예약만 유효합니다. 취소되면 달력에서 빠지고, 시간이 바뀌면 바뀐 시간을 따릅니다.
async function spacecloudWindows(env, id) {
  if (!/^\d{1,20}$/.test(id)) return null;
  const { results } = await env.DB.prepare("SELECT space, events_json FROM spacecloud_host_calendars WHERE instr(events_json, ?1) > 0")
    .bind('"reservation_id":"' + id + '"').all();
  const found = results.flatMap(row => JSON.parse(row.events_json).filter(e => e.reservation_id === id).map(e => ({ ...e, space: row.space })));
  if (!found.length) return null;
  return { label: found[0].space.slice(1) + "번룸 공간대관", windows: found.map(e => ({ from: slotMs(e.date, e.start_min), to: slotMs(e.date, e.end_min) })) };
}

/**
 * 출입키로 지금 비밀번호를 보여줘도 되는지 판단합니다.
 * state: ok(비밀번호 표시) · early(아직 이름) · ended(이용 종료) · invalid(잘못된 링크·취소) · unset(비밀번호 미등록)
 */
export async function doorAccess(env, key, now = kstNow()) {
  const parsed = await readDoorKey(env, key);
  if (!parsed) return { state: "invalid" };
  let found = null;
  try {
    found = parsed.type === "p" ? await passWindows(env, parsed.id)
      : parsed.type === "q" ? await bookingWindows(env, parsed.id)
      : parsed.type === "s" ? await spacecloudWindows(env, parsed.id)
      : await bundleWindows(env, parsed.id);
  } catch { found = null; }   // 아직 표가 없는 환경(대관 기능 미사용 등)
  if (!found || !found.windows.length) return { state: "invalid" };
  const at = toMs(now), early = DOOR_EARLY_MINUTES * MINUTE;
  const current = found.windows.find(w => w.from - early <= at && at < w.to);
  const base = { label: found.label, hours: DOOR_HOURS };
  if (!current) {
    const next = found.windows.filter(w => w.from - early > at).sort((a, b) => a.from - b.from)[0];
    return next ? { ...base, state: "early", opensAt: doorTimeText(fromMs(next.from - early)) } : { ...base, state: "ended" };
  }
  // 이어지는 이용 기간이 있으면 마지막 종료 시각까지 안내합니다.
  let to = current.to;
  for (const w of [...found.windows].sort((a, b) => a.from - b.from)) if (w.from <= to && w.to > to) to = w.to;
  const setting = await getDoorSetting(env);
  if (!setting || !validDoorCode(setting.code)) return { ...base, state: "unset" };
  return { ...base, state: "ok", code: setting.code, until: doorTimeText(fromMs(to)) };
}
