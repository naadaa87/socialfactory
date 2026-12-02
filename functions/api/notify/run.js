import {wakeParkingServer} from '../../_lib/parking-automation.js';
import {sweepUnpaidBookings} from '../../_lib/booking-checkout.js';
import {prepareBookings} from '../../_lib/booking.js';
import {runBookingBundleConfirmations} from '../../_lib/booking-bundle-notify.js';
import {runBookingNotifications} from '../../_lib/booking-notify.js';
import {runParkingQueue} from '../../_lib/parking-notify.js';
import {ensureParking,syncParkingOrder} from '../../_lib/parking.js';
/**
 * POST /api/notify/run — 알림 대기열에서 보낼 때가 된 알림을 보냅니다.
 * - 5분마다 도는 Cloudflare Worker(workers/notify-cron)가 X-Cron-Key: CRON_KEY 헤더로 부릅니다.
 * - 관리자 화면의 '지금 보내기' 버튼도 같은 주소를 씁니다 (관리자 로그인).
 */
import { json, safeEqual } from "../../_lib/auth.js";
import { adminOk, ensureSchema } from "../../_lib/admin.js";
import {cleanupGuest} from "../../_lib/guest-orders.js";
import { runQueue } from "../../_lib/notify.js";
import { pingIndexNow } from "../../_lib/indexnow.js";

export async function onRequestPost({ request, env, waitUntil }) {
  const key = request.headers.get("x-cron-key") || "";
  const byCron = !!env.CRON_KEY && key.length > 0 && safeEqual(key, env.CRON_KEY);
  if (!byCron && !(await adminOk(request, env))) return json({ ok: false, error: "unauthorized" }, 401);
  if (!env.DB) return json({ ok: false, error: "no-db" }, 503);
  await ensureSchema(env);
  // 새 글 · 바뀐 페이지를 검색엔진에 알립니다 (30분에 한 번, 정식 주소에서만). 알림 발송과 무관하게 뒤에서 돌고, 실패해도 영향이 없습니다.
  try { const seo = pingIndexNow(env, new URL(request.url).origin).catch(() => null); if (typeof waitUntil === "function") waitUntil(seo); } catch { /* 무시 */ }
  const bundleTask=runBookingBundleConfirmations(env).catch(()=>({error:'bundle-queue-unavailable'}));
  const paidAdminTask=wakeParkingServer(env,'paid-notices');
  const bookingTask=(async()=>{
    await prepareBookings(env);
    await sweepUnpaidBookings(env);
    return runBookingNotifications(env,{checkIntegration:byCron});
  })().catch(()=>{
    console.error('booking-notifications: queue unavailable');
    return {error:'queue-unavailable'};
  });
  await cleanupGuest(env).catch(()=>{});
  await ensureParking(env);
  // 누락 여부는 차량마다 검사하고, 같은 통합 결제는 한 번만 복구합니다.
  const {results}=await env.DB.prepare("SELECT p.payment_oid AS oid FROM parking_orders p JOIN orders o ON o.oid=p.payment_oid JOIN payapp_payments pg ON pg.oid=p.payment_oid WHERE (o.status='paid' AND pg.refunded_amount=0 AND NOT EXISTS(SELECT 1 FROM parking_events e WHERE e.oid=p.oid AND e.kind='paid')) OR (pg.refunded_amount>0 AND (p.vehicle_price=o.amount OR pg.refunded_amount>=o.amount) AND NOT EXISTS(SELECT 1 FROM parking_events e WHERE e.oid=p.oid AND e.kind='refund' AND e.refund_amount=pg.refunded_amount)) GROUP BY p.payment_oid ORDER BY MIN(p.created_at) LIMIT 100").all();
  for(const p of results)await syncParkingOrder(env,p.oid);
  const normal=await runQueue(env, { limit: 50 });
  return json({...normal,paidAdmin:await paidAdminTask,parking:await runParkingQueue(env),booking:await bookingTask,bundles:await bundleTask});
}
