/**
 * GET /api/door?k=출입키 — 알림톡 [출입 비밀번호 보기] 링크가 부르는 곳 (로그인 없음)
 * 이용 시간(시작 1시간 전 ~ 종료) 안의 유효한 이용권·예약일 때만 비밀번호를 돌려줍니다.
 */
import { json } from "../_lib/auth.js";
import { doorAccess, DOOR_HOURS } from "../_lib/door.js";

export async function onRequestGet({ request, env }) {
  if (!env.DB) return json({ ok: false, state: "unavailable", hours: DOOR_HOURS }, 503);
  const key = new URL(request.url).searchParams.get("k") || "";
  try {
    const result = await doorAccess(env, key.slice(0, 80));
    return json({ ok: true, hours: DOOR_HOURS, ...result }, 200, { "Referrer-Policy": "no-referrer" });
  } catch (error) {
    console.error("door", error && error.message);
    return json({ ok: false, state: "unavailable", hours: DOOR_HOURS }, 503);
  }
}
