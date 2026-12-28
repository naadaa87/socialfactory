// GET /api/kiosk/idle — 프론트 첫 화면 문구 (단말기 토큰 필요)
import { readKioskIdle } from "../../_lib/kiosk-ui.js";
import { json } from "../../_lib/auth.js";
import { deviceGate } from "../../_lib/kiosk.js";

export async function onRequestGet({ request, env }) {
  const { deny } = await deviceGate(request, env); if (deny) return deny;
  try { return json({ ok: true, idle: await readKioskIdle(env) }); }
  catch { return json({ ok: false, error: "db-error" }, 500); }
}
