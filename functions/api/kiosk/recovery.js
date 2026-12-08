/** 원 단말기의 복구 조회, 그리고 확인이 필요한 거래를 어드민 원장으로 넘깁니다. */
import { json, clean } from "../../_lib/auth.js";
import { deviceGate } from "../../_lib/kiosk.js";
import { openKioskReview, kioskReviewMessage } from "../../_lib/kiosk-review.js";

const KEY = /^SFK[A-Z0-9]{8,40}$/;

export async function onRequestGet({ request, env }) {
  const { deny, device } = await deviceGate(request, env); if (deny) return deny;
  const { results } = await env.DB.prepare(`SELECT pp.payment_key AS paymentKey
    FROM kiosk_payment_reviews kr JOIN pass_payments pp ON pp.id = kr.payment_id
    WHERE pp.device_id = ?1 AND pp.channel = 'toss_front' AND kr.resolved_at IS NULL
      AND pp.created_at > datetime('now', '+9 hours', '-14 days')
    ORDER BY kr.deferred_at DESC LIMIT 3`).bind(device.id).all();
  return json({ ok: true, entries: results });
}

export async function onRequestPost({ request, env }) {
  const { deny, device } = await deviceGate(request, env); if (deny) return deny;
  let b;
  try { b = await request.json(); } catch { return json({ ok: false, error: "bad-json" }, 400); }
  const key = clean(b && b.paymentKey, 64);
  if (!KEY.test(key)) return json({ ok: false, error: "invalid" }, 400);
  const row = await env.DB.prepare(
    `SELECT pp.id, pp.status, pp.approval_number, pp.paid_at, pp.refunded_at,
       p.id AS pass_id, p.status AS pass_status, kr.resolved_at, kr.resolution_note
     FROM pass_payments pp LEFT JOIN passes p ON p.payment_id = pp.id
     LEFT JOIN kiosk_payment_reviews kr ON kr.payment_id = pp.id
     WHERE pp.payment_key = ?1 AND pp.device_id = ?2 AND pp.channel = 'toss_front'`
  ).bind(key, device.id).first();
  if (!row) return json({ ok: false, error: "not-found" }, 404);
  // pending/timeout/failed/canceled는 승인 확정이 아닙니다. 서버 저장·발급까지 끝난 건만 정리합니다.
  const closedAsNoCharge = !!(row.resolved_at && row.resolution_note && !row.approval_number && !row.paid_at && !row.pass_id);
  const settled = closedAsNoCharge || !!(row.approval_number && row.paid_at && row.pass_id &&
    ((row.status === "paid" && row.pass_status !== "cancelled") ||
      (row.status === "refunded" && row.refunded_at && row.pass_status === "cancelled")));
  if (b.action === "defer") {
    const nextKey = clean(b.nextPaymentKey, 64);
    if (!KEY.test(nextKey) || nextKey === key) return json({ ok: false, error: "invalid" }, 400);
    // 원거래를 삭제하거나 결제 결과를 바꾸지 않습니다. 새 거래는 같은 단말기에서 준비한 건만 사용합니다.
    // 결과 수신 시점에 이미 확인 목록에 등록된 경우에도 같은 대기 시간을 적용합니다.
    const [, next] = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO kiosk_payment_reviews (payment_id)
        SELECT id FROM pass_payments WHERE id = ?1 AND status IN ('pending', 'canceled', 'timeout', 'failed')
          AND COALESCE(approval_number, '') = '' AND paid_at IS NULL
          AND COALESCE(updated_at, created_at) <= datetime('now', '+9 hours', '-2 minutes')
          AND NOT EXISTS (SELECT 1 FROM passes WHERE payment_id = ?1)
          AND EXISTS (SELECT 1 FROM pass_payments WHERE payment_key = ?2 AND device_id = ?3
            AND channel = 'toss_front' AND status = 'pending')`).bind(row.id, nextKey, device.id),
      env.DB.prepare(`SELECT n.customer_id, EXISTS (
        SELECT 1 FROM kiosk_payment_reviews kr JOIN pass_payments pp ON pp.id = kr.payment_id
        WHERE kr.payment_id = ?3 AND (kr.resolved_at IS NOT NULL
          OR COALESCE(pp.updated_at, pp.created_at) <= datetime('now', '+9 hours', '-2 minutes'))
      ) AS deferred
        FROM pass_payments n WHERE n.payment_key = ?1 AND n.device_id = ?2 AND n.channel = 'toss_front' AND n.status = 'pending'`).bind(nextKey, device.id, row.id)
    ]);
    const target = next.results?.[0];
    if (!target) return json({ ok: false, error: "not-found" }, 404);
    if (await env.DB.prepare(`SELECT 1 ${openKioskReview} LIMIT 1`).bind(target.customer_id).first()) {
      return json({ ok: false, error: "previous-payment-review", message: kioskReviewMessage }, 409);
    }
    return json({ ok: true, settled, deferred: !!target.deferred });
  }
  return json({ ok: true, settled, status: row.status });
}
