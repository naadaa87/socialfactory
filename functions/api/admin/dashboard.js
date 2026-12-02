import { useDateSQL,orderUseDateSQL,passUseSource,bundleUseSalesSource,unassignedSales } from '../../_lib/sales-basis.js';
import { ensureAutomation } from '../../_lib/parking-automation.js';
import { ensurePayapp, netOrderAmount } from "../../_lib/payapp.js";
import {ensurePayappSales,payappSource,payappTime} from '../../_lib/payapp-sales.js';
import { ensureSpacecloudSales, reservationRevenueSource, attachCalendarPayments } from "../../_lib/spacecloud-sales.js";
/**
 * GET /api/admin/dashboard — 관리자 첫 화면 '오늘 확인할 것'
 * 오늘 · 내일 예약, 앞으로 7일 예약, 결제 확인이 필요한 예약(결제 전), 답하지 않은 문의, 환불 요청 주문, 이번 달 매출(결제수단별),
 * 토스프론트 이용권(이용 중 · 오늘 만료 · 알림 실패)
 */
import { json } from "../../_lib/auth.js";
import { adminGate, PAY_METHODS, kstToday, addDaysIso } from "../../_lib/admin.js";
import { ensureTossSales, TOSS_SOURCE, PASS_SALES_SOURCE } from "../../_lib/toss-sales.js";
import { OFFICE_SALES_FROM, BUNDLE_SALES_FROM } from '../../_lib/booking-payapp.js';

import { loadSpacecloudForDisplay, filterExternal, mergeCalendarRows } from "../../_lib/spacecloud.js";

const RES = "code, status, space, space_note, date, start_min, end_min, customer_name, phone, people, purpose, channel, amount, pay_method, pay_status, paid_at, refund_amount, memo, inquiry_ref";

export async function onRequestGet({ request, env }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  await ensurePayapp(env);
  await ensurePayappSales(env);
  await ensureSpacecloudSales(env);
  await ensureTossSales(env);
  await ensureAutomation(env);
  const SALES_SOURCE=await reservationRevenueSource(env);
  const today = kstToday(), tomorrow = addDaysIso(today, 1), in7 = addDaysIso(today, 7), ym = today.slice(0, 7);
  const all = async (sql, ...a) => { try { return (await env.DB.prepare(sql).bind(...a).all()).results || []; } catch (e) { console.error("dash", e && e.message); return []; } };
  const one = async (sql, ...a) => { try { return (await env.DB.prepare(sql).bind(...a).first()) || {}; } catch (e) { console.error("dash", e && e.message); return {}; } };
  const NET = "MAX(amount - refund_amount, 0)";
  const roomDate=useDateSQL("date"),orderDate=orderUseDateSQL(),invoiceDate=useDateSQL("use_date"),kioskDate=useDateSQL("starts_at"),BUNDLE=bundleUseSalesSource();
  const KIOSK=`FROM ${passUseSource(PASS_SALES_SOURCE)} WHERE channel <> 'website' AND status IN ('paid','refunded') AND test_mode=0 AND paid_at IS NOT NULL`;

  // 전날 밤에 시작해 오늘 새벽까지 이어지는 예약도 '오늘'에 함께 보여 줍니다.
  const external = await loadSpacecloudForDisplay(env);
  const near = await attachCalendarPayments(env, mergeCalendarRows(await all(`SELECT ${RES} FROM reservations WHERE status = 'confirmed' AND date BETWEEN ?1 AND ?2 ORDER BY date, start_min`, addDaysIso(today, -1), in7), filterExternal(external.results, new URLSearchParams({ from: addDaysIso(today, -1), to: in7 })), { info: external.info, sourceRows: external.results }),{adminSourceRows:external.results,sourceRows:external.results});
  const todayList = near.filter((r) => r.date === today || (r.date === addDaysIso(today, -1) && r.end_min > 1440));
  const tomorrowList = near.filter((r) => r.date === tomorrow);
  const upcoming = near.filter((r) => r.date > tomorrow);
  const unpaid = await all(`SELECT ${RES} FROM reservations WHERE status = 'confirmed' AND pay_status = 'unpaid' ORDER BY date, start_min LIMIT 20`);
  const unpaidSum = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount), 0) AS s FROM reservations WHERE status = 'confirmed' AND pay_status = 'unpaid'");
  const newInq = await all("SELECT id, receipt, created_at, purpose, space, name, phone, when_text, people FROM inquiries WHERE status = 'new' ORDER BY id ASC LIMIT 12");
  const newInqN = await one("SELECT COUNT(*) AS n FROM inquiries WHERE status = 'new'");
  const refundReq = await one("SELECT COUNT(*) AS n FROM orders WHERE status = 'refund_requested'");

  const byMethod = {}; Object.keys(PAY_METHODS).forEach((k) => { byMethod[k] = 0; });
  let resTotal = 0, resN = 0;
  for (const r of await all(`SELECT pay_method AS k, COUNT(*) AS n, SUM(${NET}) AS s FROM ${SALES_SOURCE} WHERE pay_status IN ('paid', 'refunded') AND substr(${roomDate}, 1, 7) = ?1 GROUP BY pay_method`, ym)) {
    if (r.k in byMethod) { byMethod[r.k] = Number(r.s) || 0; resTotal += byMethod[r.k]; resN += Number(r.n) || 0; }
  }
  const ord = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(${netOrderAmount}), 0) AS s FROM orders WHERE status IN ('paid', 'used', 'refund_requested') AND test_mode = 0 AND substr(${orderDate}, 1, 7) = ?1`, ym);
  const office=await one(`SELECT COUNT(*) n,COALESCE(SUM(MAX(amount-refund_amount,0)),0) s,COALESCE(SUM(amount),0) gross,COALESCE(SUM(refund_amount),0) refunds ${OFFICE_SALES_FROM} AND substr(${invoiceDate},1,7)=?1`,ym);
  const bundle=await one(`SELECT COUNT(DISTINCT code) n,COALESCE(SUM(MAX(amount-refund_amount,0)),0) s ${BUNDLE} AND substr(${invoiceDate},1,7)=?1`,ym);
  const byChannel = {};
  for (const r of await all(`SELECT COALESCE(NULLIF(channel,''),'none') AS k, COUNT(*) AS n, SUM(${NET}) AS s FROM ${SALES_SOURCE} WHERE pay_status IN ('paid','refunded') AND substr(${roomDate},1,7) = ?1 GROUP BY k`, ym)) {
    byChannel[r.k] = { amount: Number(r.s) || 0, n: Number(r.n) || 0 };
  }
  if (!byChannel.web) byChannel.web = { amount: 0, n: 0 };
  byChannel.web.amount += Number(ord.s) || 0; byChannel.web.n += Number(ord.n) || 0;
  byChannel.web.amount+=Number(office.s)||0;byChannel.web.n+=Number(office.n)||0;
  byMethod.office_payapp=Number(office.s)||0;
  byMethod.room_bundle=Number(bundle.s)||0;
  byChannel.web.amount+=byMethod.room_bundle;byChannel.web.n+=Number(bundle.n)||0;
  // 토스프론트 이용권 매출은 '토스프론트' 채널로 따로 보여 줍니다 (kio 는 아래에서 계산)
  const resMonth = await one("SELECT COUNT(*) AS n, COALESCE(SUM(end_min - start_min), 0) AS mins FROM reservations WHERE status = 'confirmed' AND substr(date, 1, 7) = ?1", ym);
  const kio = await one(`SELECT COUNT(*) AS n, COALESCE(SUM(MAX(amount - sales_refund, 0)), 0) AS s ${KIOSK} AND substr(${kioskDate}, 1, 7) = ?1`, ym);
  const terminal=await one(`SELECT COUNT(*) AS n,COALESCE(SUM(amount-refund_amount),0) AS s FROM ${TOSS_SOURCE} WHERE substr(NULL,1,7)=?1`,ym);
  const payapp=await one(`SELECT COUNT(*) n,COALESCE(SUM(amount-refund_amount),0) s FROM ${payappSource(env)} WHERE substr(NULL,1,7)=?1`,ym);
  byMethod.payapp_direct=Number(payapp.s)||0;
  byChannel.payapp_direct={amount:Number(payapp.s)||0,n:Number(payapp.n)||0};
  byChannel.toss_terminal={amount:Number(terminal.s)||0,n:Number(terminal.n)||0};
  if (Number(kio.n)) byChannel.kiosk = { amount: Number(kio.s) || 0, n: Number(kio.n) || 0 };
  const unassigned=await unassignedSales(one,[
    {date:useDateSQL('date'),amount:NET,source:`FROM ${SALES_SOURCE} WHERE pay_status IN ('paid','refunded')`},
    {date:orderDate,amount:netOrderAmount,source:"FROM orders WHERE status IN ('paid','used','refund_requested') AND test_mode=0"},
    {date:kioskDate,amount:'MAX(amount-sales_refund,0)',source:KIOSK},
    {date:invoiceDate,amount:'MAX(amount-refund_amount,0)',source:OFFICE_SALES_FROM},
    {date:invoiceDate,amount:'MAX(amount-refund_amount,0)',source:BUNDLE},
    {date:'NULL',amount:'amount-refund_amount',source:`FROM ${TOSS_SOURCE} WHERE 1=1`},
    {date:'NULL',amount:'amount-refund_amount',source:`FROM ${payappSource(env)} WHERE 1=1`}]);
  // 토스프론트 이용권: 지금 이용 중 · 오늘 만료 · 알림 발송 실패 (표가 아직 없으면 0)
  const nowTs = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 19).replace("T", " ");
  const passNow = await one("SELECT COUNT(DISTINCT customer_id) AS n FROM passes WHERE status = 'active' AND starts_at <= ?1 AND ends_at > ?1", nowTs);
  const passToday = await one("SELECT COUNT(DISTINCT customer_id) AS n FROM passes WHERE status = 'active' AND ends_at > ?1 AND substr(ends_at, 1, 10) = ?2", nowTs, today);
  const jobFail = await one("SELECT COUNT(*) AS n FROM notification_jobs WHERE status = 'failed'");
  const legacyRecent = await all("SELECT id, oid, created_at, status, product_name, amount, buyer_name, test_mode, paid_at FROM orders WHERE status <> 'pending' ORDER BY id DESC LIMIT 5");
  const hasBookingRequests=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='booking_requests'").first();
  const bookingRecent=await all(`SELECT p.code AS oid,${hasBookingRequests?"COALESCE(r.customer_name,b.name,'')":"COALESCE(b.name,'')"} AS buyer_name,p.label AS product_name,
    p.status,p.amount,p.paid_at,p.created_at,0 AS test_mode,'booking' AS kind
    FROM booking_payapp_requests p ${hasBookingRequests?'LEFT JOIN booking_requests r ON r.code=p.code':''}
    LEFT JOIN booking_bundles b ON b.code=p.code
    WHERE p.kind IN ('room','room_bundle') AND p.status IN ('paid','partial_refund','refunded') AND p.paid_at IS NOT NULL
    ORDER BY COALESCE(p.paid_at,p.created_at) DESC,p.code DESC LIMIT 5`);
  const ordersRecent=[...legacyRecent,...bookingRecent].sort((a,b)=>(payappTime(b.paid_at||b.created_at)||'').localeCompare(payappTime(a.paid_at||a.created_at)||'')).slice(0,10);

  return json({
    ok: true, today, tomorrow, basis:"use",unassigned,spacecloud: external.info,
    counts: { today: todayList.length, tomorrow: tomorrowList.length, upcoming: upcoming.length, unpaid: Number(unpaidSum.n) || 0, unpaidAmount: Number(unpaidSum.s) || 0, newInquiries: Number(newInqN.n) || 0, refundRequests: Number(refundReq.n) || 0,
      passInUse: Number(passNow.n) || 0, passEndsToday: Number(passToday.n) || 0, notifyFailed: Number(jobFail.n) || 0 },
    todayList, tomorrowList, upcoming, unpaid, newInquiries: newInq, ordersRecent,
    month: { ym, reservations: resTotal, reservationsN: resN, orders: Number(ord.s) || 0, ordersN: Number(ord.n) || 0, kiosk: Number(kio.s) || 0, kioskN: Number(kio.n) || 0, terminal:Number(terminal.s)||0,terminalN:Number(terminal.n)||0,payapp:Number(payapp.s)||0,office:Number(office.s)||0,officeN:Number(office.n)||0,officeGross:Number(office.gross)||0,officeRefunds:Number(office.refunds)||0, total: resTotal + (Number(ord.s) || 0) + (Number(kio.s) || 0)+(Number(terminal.s)||0)+(Number(payapp.s)||0)+(Number(office.s)||0)+byMethod.room_bundle, byMethod, byChannel, booked: Number(resMonth.n) || 0, bookedMinutes: Number(resMonth.mins) || 0 }
  });
}
