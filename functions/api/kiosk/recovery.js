/** 단말기에 남은 거래를 서버 원장과 대조. 조회만 하며 승인·환불·이용권을 생성하지 않습니다. */
import { json, clean } from "../../_lib/auth.js";
import { deviceGate } from "../../_lib/kiosk.js";

export async function onRequestPost({ request, env }) {
  const { deny, device } = await deviceGate(request, env); if (deny) return deny;
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "bad-json" }, 400); }
  const key = clean(b && b.paymentKey, 64);
  if (!/^SFK[A-Z0-9]{8,40}$/.test(key)) return json({ ok: false, error: "invalid" }, 400);
  const row = await env.DB.prepare(
    `SELECT pp.status, pp.approval_number, pp.paid_at, pp.refunded_at,
       p.id AS pass_id, p.status AS pass_status
     FROM pass_payments pp LEFT JOIN passes p ON p.payment_id = pp.id
     WHERE pp.payment_key = ?1 AND pp.device_id = ?2 AND pp.channel = 'toss_front'`
  ).bind(key, device.id).first();
  if (!row) return json({ ok: false, error: "not-found" }, 404);
  // pending/timeout/failed/canceled는 승인 확정이 아닙니다. 서버 저장·발급까지 끝난 건만 정리합니다.
  const settled = !!(row.approval_number && row.paid_at && row.pass_id &&
    ((row.status === "paid" && row.pass_status !== "cancelled") ||
      (row.status === "refunded" && row.refunded_at && row.pass_status === "cancelled")));
  return json({ ok: true, settled, status: row.status });
}
