/**
 * /api/admin/door — 출입문 비밀번호 (관리자 로그인)
 * GET : 현재 비밀번호 · 바꾼 시각 · 출입 안내 알림톡 4종의 승인 상태
 * PUT { code } : 비밀번호 바꾸기 (숫자 · * · # 4~16자리). 이미 보낸 알림톡 링크도 바로 새 비밀번호를 보여줍니다.
 */
import { json } from "../../_lib/auth.js";
import { adminGate } from "../../_lib/admin.js";
import { getDoorSetting, setDoorCode } from "../../_lib/door.js";
import { approvedWebsiteTemplate } from "../../_lib/aligo.js";
import { DOOR_TEMPLATES } from "../../_lib/notify.js";
import { BOOKING_DOOR_TEMPLATES, SPACECLOUD_DOOR_TEMPLATE } from "../../_lib/booking-templates.js";
import { spacecloudDoorSummary } from "../../_lib/spacecloud-door-notify.js";

const LABELS = [["토스프론트 이용권 구매 완료", DOOR_TEMPLATES.purchase], ["홈페이지 이용권 구매 완료", DOOR_TEMPLATES.website_purchase], ["공간대관 예약 확정", BOOKING_DOOR_TEMPLATES.confirmed],
  ["스페이스클라우드 예약 출입 안내", SPACECLOUD_DOOR_TEMPLATE, true]];

async function templates(env) {
  return Promise.all(LABELS.map(async ([label, t, only]) => {
    const code = String(env[t.env] || "").trim();
    const approved = code ? await approvedWebsiteTemplate(env, t) : false, old = t.previous;
    return { label, name: t.name, env: t.env, code, only: !!only, approved, previous: !approved && !!old && !!String(env[old.env] || "").trim() && await approvedWebsiteTemplate(env, old) };
  }));
}
const view = async (env, setting) => ({ ok: true, code: setting?.code || "", updatedAt: setting?.updated_at || "", secretReady: !!env.SESSION_SECRET, templates: await templates(env), spacecloud: await spacecloudDoorSummary(env) });

export async function onRequestGet({ request, env }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  return json(await view(env, await getDoorSetting(env)));
}
export async function onRequestPut({ request, env }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  let body; try { body = await request.json(); } catch { return json({ ok: false, error: "입력값을 확인해 주세요." }, 400); }
  try {
    return json(await view(env, await setDoorCode(env, String(body?.code ?? "").trim())));
  } catch (error) {
    return json({ ok: false, error: error.status === 400 ? error.message : "저장하지 못했습니다." }, error.status || 500);
  }
}
