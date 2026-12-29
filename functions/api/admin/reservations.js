import { prepareBookings } from '../../_lib/booking.js';
import { syncEnabled } from '../../_lib/booking-spacecloud-sync.js';
import { reconcileAdminReservations,adminReservationSyncStatus } from '../../_lib/admin-spacecloud-sync.js';
import { ensureSpacecloudSales, attachCalendarPayments, calendarReservationId } from "../../_lib/spacecloud-sales.js";
/**
 * /api/admin/reservations — 관리자 예약 등록 · 조회 · 변경 (로그인 쿠키 또는 Authorization: Bearer ADMIN_KEY)
 *
 * GET    ?from=2026-10-01&to=2026-10-31&status=&space=&pay=&pstatus=&q=   예약 목록 (이용일 순, 최대 3000건)
 * POST   { space, date, start_min, end_min, customer_name, phone, people, purpose, channel,
 *          amount, list_amount, amount_note, pay_method, pay_status, paid_at, memo, inquiry_ref, force }
 * PATCH  { code, action: "update" | "rename" | "pay" | "unpay" | "cancel" | "restore", ... }
 * DELETE { code }   잘못 등록한 예약을 지웁니다 (매출에서도 빠짐)
 *
 * 시간은 이용일 0시부터 센 분(30분 단위)입니다. 14:00 = 840, 다음 날 01:00 = 1500. 한 예약은 최대 24시간.
 * 1~5번룸은 같은 룸 · 같은 시간에 예약이 겹치면 409(conflict)로 알려 주고, force: true 면 그래도 저장합니다.
 * 매출: 결제 완료 · 환불 건의 (금액 − 환불 금액). 결제 전 건은 미수금으로 따로 셉니다.
 */
import { json, clean, formatPhone, sameOrigin } from "../../_lib/auth.js";
import { adminGate, PAY_METHODS, SPACES, ROOM_KEYS, CHANNELS, kstToday, isIsoDate, addDaysIso, dayIndex, makeResCode, hm } from "../../_lib/admin.js";

import { loadSpacecloud, websiteHoldCalendarCodes, filterExternal, mergeCalendarRows } from "../../_lib/spacecloud.js";
import { isCalendarLinked } from "../../_lib/spacecloud-links.js";
import { loadCalendarDisplay, refreshCalendarDisplay } from '../../_lib/spacecloud-display.js';
import { ensureBookingSchema } from '../../_lib/booking-schema.js';
import { attachSourceSync,guardImportedScheduleChange,guardSourcePaymentRegistration } from '../../_lib/spacecloud-source-sync.js';
import { renameBookingBundle } from '../../_lib/booking-bundle-notify.js';

const COLS = "id, code, created_at, updated_at, status, space, space_note, date, start_min, end_min, customer_name, phone, people, purpose, channel, amount, list_amount, amount_note, pay_method, pay_status, paid_at, refund_amount, refunded_at, cancel_reason, cancelled_at, inquiry_ref, memo";
const int = (v) => { const n = typeof v === "number" ? v : parseInt(String(v == null ? "" : v).replace(/[^0-9-]/g, ""), 10); return Number.isFinite(n) ? Math.round(n) : null; };
const bad = (field, msg) => json({ ok: false, error: "invalid", field, message: msg }, 400);
async function bookingLinked(env,code) {
  const exists=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='booking_requests'").first();
  const booking=exists && await env.DB.prepare('SELECT purpose_detail FROM booking_requests WHERE code=?1').bind(code).first();
  if(booking)return {kind:'single',count:1,purpose_detail:booking.purpose_detail};
  const bundles=await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='booking_bundle_sessions'").first();
  if(!bundles)return null;
  const bundle=await env.DB.prepare(`SELECT s.bundle_code,
    (SELECT COUNT(*) FROM booking_bundle_sessions WHERE bundle_code=s.bundle_code) AS count
    FROM booking_bundle_sessions s WHERE s.reservation_code=?1`).bind(code).first();
  return bundle && {...bundle,kind:'bundle'};
}
const bookingProtection=()=>json({ok:false,error:'booking-payment-linked',message:'홈페이지 결제 예약입니다. 예약 신청·페이앱 화면에서 결제·시간 해제를 함께 처리해 주세요.'},409);

async function renameLinkedReservation(env,code,body) {
  const name=clean(body.customer_name,40);
  if(!name)return bad('customer_name','예약자 이름을 입력해 주세요.');
  try {
    const link=await bookingLinked(env,code);
    if(!link || body.expected_count!==link.count)return json({ok:false,error:'booking-link-changed',message:'예약 연결이나 회차 수가 변경되었습니다. 예약 상세를 다시 열어 주세요.'},409);
    if(link.kind==='bundle') {
      await renameBookingBundle(env,{code:link.bundle_code,name,expectedCount:link.count});
    } else {
      const results=await env.DB.batch([
        env.DB.prepare(`UPDATE booking_requests SET customer_name=?2,updated_at=datetime('now','+9 hours')
          WHERE code=?1 AND EXISTS(SELECT 1 FROM reservations WHERE code=?1)`).bind(code,name),
        env.DB.prepare(`UPDATE reservations SET customer_name=?2,updated_at=datetime('now','+9 hours')
          WHERE code=?1 AND EXISTS(SELECT 1 FROM booking_requests WHERE code=?1)`).bind(code,name)
      ]);
      if(results.some(result=>Number(result.meta?.changes)!==1))return json({ok:false,error:'not-found',message:'연결된 예약을 찾을 수 없습니다.'},404);
    }
    return json({ok:true,count:link.count});
  } catch(error) {
    if(error.status)return json({ok:false,error:error.code,message:error.message},error.status);
    console.error('admin-reservation-rename',error?.code || 'db-error');
    return json({ok:false,error:'db-error',message:'예약자명을 저장하지 못했습니다. 잠시 후 다시 시도해 주세요.'},500);
  }
}

async function savedReservation(env,row) {
  if (isCalendarLinked(row)) {
    // Reconcile the moved paid copy after saving it, before the prepared view
    // can reuse an earlier "source removed" result from its original room.
    try { await refreshCalendarDisplay(env,{cacheOnly:true,afterSourceSync:true}); }
    catch { console.error('admin-reservation-display-refresh'); }
  }
  if(!syncEnabled(env))return row;
  try {
    await reconcileAdminReservations(env);
    return (await adminReservationSyncStatus(env,[row]))[0];
  } catch(error) {
    console.error('admin-reservation-sync',error?.code || 'queue-error');
    return {...row,spacecloud_sync:{state:'pending',message:'예약은 저장됐습니다. 서버에서 스페이스클라우드 연동을 재시도합니다.'}};
  }
}

/** 등록 · 수정 입력값 검사 — 문제가 있으면 { error } */
function readFields(b, prev) {
  const v = {};
  v.space = clean(b.space, 20); if (!SPACES[v.space]) return { error: ["space", "공간을 골라 주세요."] };
  v.space_note = clean(b.space_note, 40);
  v.date = clean(b.date, 10); if (!isIsoDate(v.date)) return { error: ["date", "이용일을 골라 주세요."] };
  v.start_min = int(b.start_min); v.end_min = int(b.end_min);
  if (v.start_min === null || v.start_min < 0 || v.start_min > 1410 || v.start_min % 30) return { error: ["start_min", "시작 시각은 30분 단위로 골라 주세요."] };
  if (v.end_min === null || v.end_min % 30 || v.end_min <= v.start_min) return { error: ["end_min", "끝나는 시각은 시작보다 늦어야 합니다."] };
  if (v.end_min - v.start_min > 1440) return { error: ["end_min", "한 번에 최대 24시간까지 등록할 수 있습니다. 더 길면 나눠서 등록해 주세요."] };
  v.customer_name = clean(b.customer_name, 40); if (!v.customer_name) return { error: ["customer_name", "예약자 이름을 적어 주세요."] };
  v.phone = b.phone ? formatPhone(b.phone).slice(0, 20) : "";
  v.people = b.people === "" || b.people == null ? null : int(b.people);
  if (v.people !== null && (v.people < 0 || v.people > 500)) return { error: ["people", "인원을 확인해 주세요."] };
  v.purpose = clean(b.purpose, 40);
  v.channel = CHANNELS[clean(b.channel, 20)] ? clean(b.channel, 20) : "";
  v.amount = int(b.amount); if (v.amount === null || v.amount < 0 || v.amount > 100000000) return { error: ["amount", "결제 금액을 숫자로 적어 주세요. (무료면 0)"] };
  v.list_amount = b.list_amount === "" || b.list_amount == null ? null : int(b.list_amount);
  v.amount_note = clean(b.amount_note, 200);
  v.pay_method = clean(b.pay_method, 20); if (!PAY_METHODS[v.pay_method]) return { error: ["pay_method", "결제수단을 골라 주세요."] };
  const ps = clean(b.pay_status, 10);
  v.pay_status = prev && prev.pay_status === "refunded" ? "refunded" : (ps === "unpaid" ? "unpaid" : "paid");
  if (v.pay_status === "unpaid") v.paid_at = null;
  else { const pa = clean(b.paid_at, 10); v.paid_at = isIsoDate(pa) ? pa : (prev && prev.paid_at) || kstToday(); }
  v.memo = clean(b.memo, 1000);
  v.inquiry_ref = clean(b.inquiry_ref, 40);
  return { v };
}

/** 같은 룸에 시간이 겹치는 예약 (취소 제외). 한 예약은 24시간 이하라 앞뒤 하루만 보면 됩니다. */
async function conflicts(env, v, exceptCode) {
  if (!ROOM_KEYS.includes(v.space)) return [];
  const { results } = await env.DB.prepare(
    `SELECT code, status, space, channel, date, start_min, end_min, customer_name, people FROM reservations
     WHERE status = 'confirmed' AND space = ?1 AND date BETWEEN ?2 AND ?3 AND code <> ?4`
  ).bind(v.space, addDaysIso(v.date, -1), addDaysIso(v.date, 1), exceptCode || "").all();
  const base = dayIndex(v.date) * 1440, s = base + v.start_min, e = base + v.end_min;
  const external = await loadSpacecloud(env);
  let externalRows=external.results;
  // A source moved to another room retains its event identity, but its SC room
  // prefix changes. Exclude that one source only after the original disappears;
  // identical simultaneous bookings in both rooms must still conflict.
  if (/^SC[1-5]-[a-f0-9]{16}$/.test(exceptCode || '') && !externalRows.some(row=>row.code===exceptCode))
    externalRows=externalRows.filter(row=>!/^SC[1-5]-[a-f0-9]{16}$/.test(row.code) || row.code.slice(4)!==exceptCode.slice(4));
  if(exceptCode && syncEnabled(env)) {
    const copies=await websiteHoldCalendarCodes(env,externalRows);
    const {results:owned}=await env.DB.prepare('SELECT sync_code FROM spacecloud_admin_links WHERE reservation_code=?1').bind(exceptCode).all();
    const markers=(owned || []).map(row=>'SFWEB:'+row.sync_code);
    externalRows=externalRows.filter(row=>!copies.has(row.code) || !markers.some(marker=>row.customer_name?.includes(marker)));
  }
  return mergeCalendarRows(results || [], externalRows, { info: external.info }).filter((r) => r.code !== exceptCode && r.space === v.space).filter((r) => { const b0 = dayIndex(r.date) * 1440; return b0 + r.start_min < e && s < b0 + r.end_min; })
    .map((r) => ({ code: r.code, date: r.date, time: hm(r.start_min) + "–" + hm(r.end_min), name: r.customer_name, people: r.people }));
}

export async function onRequestGet({ request, env, waitUntil }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  // Expiry/payment maintenance runs independently on the worker, not on calendar reads.
  const u = new URL(request.url), p = (k, n = 40) => clean(u.searchParams.get(k) || "", n);
  const where = [], args = [];
  const add = (sql, val) => { args.push(val); where.push(sql.replace("?", "?" + args.length)); };
  const code = p("code", 20);
  if (code) add("code = ?", code);
  const from = p("from", 10), to = p("to", 10);
  if (isIsoDate(from)) {
    args.push(from);
    const firstDay = `?${args.length}`;
    where.push(`(date >= ${firstDay} OR (channel='web' AND status='confirmed' AND date=date(${firstDay},'-1 day') AND end_min>1440))`);
  }
  if (isIsoDate(to)) add("date <= ?", to);
  const st = p("status", 12);
  if (st === "confirmed" || st === "cancelled") add("status = ?", st);
  const space = p("space", 20); if (SPACES[space]) add("space = ?", space);
  const pay = p("pay", 20); if (PAY_METHODS[pay]) add("pay_method = ?", pay);
  const ps = p("pstatus", 10); if (["paid", "unpaid", "refunded"].includes(ps)) add("pay_status = ?", ps);
  const q = p("q", 60).replace(/-/g, "");
  if (q) { args.push("%" + q + "%"); const n = args.length; where.push(`(customer_name LIKE ?${n} OR REPLACE(phone, '-', '') LIKE ?${n} OR REPLACE(code, '-', '') LIKE ?${n} OR memo LIKE ?${n} OR inquiry_ref LIKE ?${n})`); }
  const sql = `SELECT ${COLS} FROM reservations` + (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY date ASC, start_min ASC, id ASC LIMIT 3000";
  let step;
  const read = async () => {
    step='예약 표 준비';
    if(syncEnabled(env))await ensureBookingSchema(env);
    step='예약 목록';
    const {results}=await env.DB.prepare(sql).bind(...args).all();
    step='외부 일정';
    const external=code && !/^SC[1-5]-[a-f0-9]{16}$/.test(code) && !(results||[]).some(row=>row.channel==='spacecloud')
      ?null:await loadCalendarDisplay(env,{from:isIsoDate(from)?from:undefined,to:isIsoDate(to)?to:undefined,waitUntil});
    const rows = mergeCalendarRows(results || [], external ? filterExternal(external.results, u.searchParams) : [],
      { info: external?.info, sourceRows: external?.results || [] });
    const sourceRows = external?.results || [];
    step='결제 연결';
    const payments = await attachCalendarPayments(env,rows,{adminSourceRows:sourceRows,sourceRows});
    step='연동 상태';
    const linked = await attachSourceSync(env,await adminReservationSyncStatus(env,payments),sourceRows);
    if(code && linked[0] && !linked[0].external)linked[0]={...linked[0],booking_link:await bookingLinked(env,code)};
    return json({ ok: true, today: kstToday(), results: linked, spacecloud: external && external.info });
  };
  // The first read on a new server also prepares every table. Reading is repeatable,
  // so one brief database error must not blank the calendar.
  for (let attempt = 1; ; attempt++) {
    try { return await read(); }
    catch (e) {
      console.error("res-get", step, e && e.message);
      if (attempt < 2) { await new Promise(resolve => setTimeout(resolve, 300)); continue; }
      return json({ ok: false, error: "db-error", step, message: `예약을 불러오지 못했습니다. 잠시 뒤 다시 불러와 주세요. (확인 단계: ${step})` }, 500);
    }
  }
}

export async function onRequestPost({ request, env }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  if(syncEnabled(env))await prepareBookings(env);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "bad-json" }, 400); }
  let source = null;
  const sourceCode = clean(b && b.sourceCode, 20);
  if (sourceCode) {
    if (!/^SC[1-5]-[a-f0-9]{16}$/.test(sourceCode)) return bad("sourceCode", "외부 일정 번호를 확인해 주세요.");
    const existing = await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code = ?1`).bind(sourceCode).first();
    if (existing) return json({ ok: true, code: existing.code, item: existing, already: true });
    try {await guardSourcePaymentRegistration(env,sourceCode);}
    catch(error){return json({ok:false,error:error.code,message:error.message},error.status||409);}
    const external = await loadSpacecloud(env);
    source = external.results.find(x => x.code === sourceCode);
    if (!source) return bad("sourceCode", "외부 일정을 찾지 못했습니다. 일정을 새로고침해 주세요.");
    if ((await websiteHoldCalendarCodes(env, [source])).has(sourceCode)) return bookingProtection();
    // Legacy iCal hashes can differ from the stable calendar code. Recognize a
    // previously paid copy by its verified slot before creating another ledger row.
    const copies = (await env.DB.prepare(`SELECT ${COLS} FROM reservations
      WHERE channel='spacecloud' AND status='confirmed' AND space=?1 AND date=?2
      AND start_min=?3 AND end_min=?4 AND customer_name=?5 LIMIT 2`)
      .bind(source.space, source.date, source.start_min, source.end_min, source.customer_name).all()).results || [];
    if (copies.length === 1) return json({ ok:true, code:copies[0].code, item:copies[0], already:true });
    if (copies.length > 1) return bad('amount', '같은 일정의 결제 기록이 여러 건 있습니다. 기존 기록을 먼저 확인해 주세요.');
    const reservationId = calendarReservationId(source.source_url);
    if (reservationId) {
      await ensureSpacecloudSales(env);
      if (await env.DB.prepare('SELECT reservation_id FROM spacecloud_sales WHERE reservation_id = ?1').bind(reservationId).first())
        return bad('amount', '이미 자동 수집된 결제내역입니다. 예약 상세에서 금액을 확인해 주세요.');
    }
    if (source.source_start + 9 * 3600e3 < Date.parse(source.date + "T00:00:00Z") || source.source_end + 9 * 3600e3 > Date.parse(source.date + "T00:00:00Z") + 864e5)
      return bad("sourceCode", "여러 날짜에 걸친 예약은 날짜별 배분 금액을 확인해 직접 예약으로 등록해 주세요.");
    if (typeof b.amount !== "number" || !Number.isSafeInteger(b.amount) || b.amount < 0) return bad("amount", "실제 결제 금액을 정수로 입력해 주세요.");
    if (!isIsoDate(b.paid_at)) return bad("paid_at", "실제 결제일을 입력해 주세요.");
    b = { ...b, space: source.space, date: source.date, start_min: source.start_min, end_min: source.end_min,
      customer_name: source.customer_name || "스페이스클라우드 예약", channel: "spacecloud", pay_method: "spacecloud", pay_status: "paid",
      amount_note: "스페이스클라우드 실제 결제금액 수기 확인", memo: "외부 일정 연결: " + sourceCode, force: false };
  }
  const r = readFields(b || {}); if (r.error) return bad(...r.error);
  const v = r.v;
  await ensureSpacecloudSales(env);
  // A source-verified booking has already been checked against its own imported
  // payment above. Unrelated bookings on the same day must not block its amount.
  if (v.channel === 'spacecloud' && !source) {
    const imported = await env.DB.prepare("SELECT reservation_id FROM spacecloud_sales WHERE use_date <= ?1 AND end_date >= ?1 LIMIT 1").bind(v.date).first();
    if (imported) return bad('amount', '해당 이용일에 엑셀로 가져온 매출이 있습니다. 중복 합산을 막기 위해 먼저 매출 기록을 확인해 주세요.');
  }
  const clash = await conflicts(env, v, sourceCode);
  if (clash.length && !b.force) return json({ ok: false, error: "conflict", conflicts: clash }, 409);
  for (let i = 0; i < 5; i++) {
    const code = sourceCode || makeResCode(v.date);
    try {
      await env.DB.prepare(
        `INSERT INTO reservations (code, status, space, space_note, date, start_min, end_min, customer_name, phone, people, purpose, channel, amount, list_amount, amount_note, pay_method, pay_status, paid_at, memo, inquiry_ref)
         VALUES (?1, 'confirmed', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)`
      ).bind(code, v.space, v.space_note, v.date, v.start_min, v.end_min, v.customer_name, v.phone, v.people, v.purpose, v.channel, v.amount, v.list_amount, v.amount_note, v.pay_method, v.pay_status, v.paid_at, v.memo, v.inquiry_ref).run();
      const row = await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code = ?1`).bind(code).first();
      return json({ ok: true, code, item: await savedReservation(env,row), overlapped: clash.length });
    } catch (e) {
      if (sourceCode && /UNIQUE/i.test(String(e && e.message))) {
        const row = await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code = ?1`).bind(sourceCode).first();
        if (row) return json({ ok: true, code: row.code, item: row, already: true });
      }
      if (/booking-conflict/.test(String(e && e.message))) return json({ok:false,error:"conflict",message:"홈페이지 예약이 확보한 시간과 겹칩니다."},409);
      if (!/UNIQUE/i.test(String(e && e.message))) { console.error("res-post", e && e.message); return json({ ok: false, error: "db-error" }, 500); }
    }
  }
  return json({ ok: false, error: "db-error" }, 500);
}

export async function onRequestPatch({ request, env }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "bad-json" }, 400); }
  const code = clean(b && b.code, 20);
  const action = clean(b?.action || "update", 12);
  if(action==='rename') {
    if(!sameOrigin(request))return json({ok:false,error:'origin'},403);
    return renameLinkedReservation(env,code,b);
  }
  if(syncEnabled(env))await prepareBookings(env);
  const prev = code && await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code = ?1`).bind(code).first();
  if (!prev) return json({ ok: false, error: "not-found" }, 404);
  if (await bookingLinked(env,code)) return bookingProtection();
  await ensureSpacecloudSales(env);
  const importedLink = await env.DB.prepare("SELECT reservation_id FROM spacecloud_sales WHERE linked_code = ?1").bind(code).first();
  if (importedLink && action !== 'update')
    return bad('amount', '정산 엑셀과 연결된 예약입니다. 결제/환불 변경은 가져오기 기록과 함께 확인해야 합니다.');
  try {if(action!=='update')await guardImportedScheduleChange(env,prev,{...b,action});}
  catch(error){return json({ok:false,error:error.code,message:error.message},error.status||409);}
  let stmt;
  if (action === "update") {
    const r = readFields(b, prev); if (r.error) return bad(...r.error);
    const v = r.v;
    // Reassigning an existing booking is not a new sale. Keep imported payment
    // protections for financial edits, without blocking a free room change.
    const samePayment = v.amount === prev.amount && v.channel === prev.channel
      && v.pay_method === prev.pay_method && v.pay_status === prev.pay_status
      && v.paid_at === (prev.paid_at || null) && v.date === prev.date;
    if (importedLink && !samePayment) return bad('amount', '이 예약의 매출은 정산 엑셀 기록으로 관리됩니다. 원본 결제/취소 내역을 먼저 확인해 주세요.');
    const sameCalendarSlot = isCalendarLinked(prev) && v.space === prev.space && v.date === prev.date
      && v.start_min === prev.start_min && v.end_min === prev.end_min;
    if (!samePayment && v.channel === 'spacecloud' && sameCalendarSlot) {
      const external = await loadSpacecloud(env);
      const match = external.results.find(e => e.space === prev.space && e.date === prev.date
        && e.start_min === prev.start_min && e.end_min === prev.end_min && e.customer_name === prev.customer_name);
      const importedId = match && calendarReservationId(match.source_url);
      if (importedId && await env.DB.prepare('SELECT reservation_id FROM spacecloud_sales WHERE reservation_id=?1').bind(importedId).first())
        return bad('amount', '이 일정은 자동 수집된 결제내역이 있습니다. 수집 기록에서 확인해 주세요.');
    }
    if (!samePayment && v.channel === 'spacecloud' && !sameCalendarSlot) {
      const imported = await env.DB.prepare("SELECT reservation_id FROM spacecloud_sales WHERE use_date <= ?1 AND end_date >= ?1 LIMIT 1").bind(v.date).first();
      if (imported) return bad('amount', '해당 이용일에 엑셀 매출이 있어 중복 여부 확인이 필요합니다.');
    }
    try {await guardImportedScheduleChange(env,prev,{...v,action});}
    catch(error){return json({ok:false,error:error.code,message:error.message},error.status||409);}
    if (prev.status === "confirmed") {
      const clash = await conflicts(env, v, code);
      if (clash.length && !b.force) return json({ ok: false, error: "conflict", conflicts: clash }, 409);
    }
    stmt = env.DB.prepare(
      `UPDATE reservations SET space = ?2, space_note = ?3, date = ?4, start_min = ?5, end_min = ?6, customer_name = ?7, phone = ?8, people = ?9, purpose = ?10, channel = ?11,
       amount = ?12, list_amount = ?13, amount_note = ?14, pay_method = ?15, pay_status = ?16, paid_at = ?17, memo = ?18, inquiry_ref = ?19, updated_at = datetime('now', '+9 hours') WHERE code = ?1`
    ).bind(code, v.space, v.space_note, v.date, v.start_min, v.end_min, v.customer_name, v.phone, v.people, v.purpose, v.channel, v.amount, v.list_amount, v.amount_note, v.pay_method, v.pay_status, v.paid_at, v.memo, v.inquiry_ref);
  } else if (action === "pay") {
    const pa = clean(b.paid_at, 10), pm = clean(b.pay_method, 20);
    stmt = env.DB.prepare("UPDATE reservations SET pay_status = 'paid', paid_at = ?2, pay_method = ?3, updated_at = datetime('now', '+9 hours') WHERE code = ?1")
      .bind(code, isIsoDate(pa) ? pa : kstToday(), PAY_METHODS[pm] ? pm : prev.pay_method);
  } else if (action === "unpay") {
    if (prev.pay_status === "refunded") return json({ ok: false, error: "invalid", message: "환불한 예약은 결제 전으로 바꿀 수 없습니다." }, 400);
    stmt = env.DB.prepare("UPDATE reservations SET pay_status = 'unpaid', paid_at = NULL, updated_at = datetime('now', '+9 hours') WHERE code = ?1").bind(code);
  } else if (action === "cancel") {
    if (prev.status === "cancelled") return json({ ok: true, already: true });
    const refund = Math.max(0, Math.min(prev.amount, int(b.refund_amount) || 0));
    const reason = clean(b.cancel_reason, 200);
    if (prev.pay_status === "unpaid" || refund === 0) {
      stmt = env.DB.prepare("UPDATE reservations SET status = 'cancelled', cancelled_at = datetime('now', '+9 hours'), cancel_reason = ?2, updated_at = datetime('now', '+9 hours') WHERE code = ?1").bind(code, reason);
    } else {
      stmt = env.DB.prepare("UPDATE reservations SET status = 'cancelled', cancelled_at = datetime('now', '+9 hours'), cancel_reason = ?2, pay_status = 'refunded', refund_amount = ?3, refunded_at = ?4, updated_at = datetime('now', '+9 hours') WHERE code = ?1")
        .bind(code, reason, refund, kstToday());
    }
  } else if (action === "restore") {
    if (prev.status !== "cancelled") return json({ ok: true, already: true });
    const clash = await conflicts(env, prev, code);
    if (clash.length && !b.force) return json({ ok: false, error: "conflict", conflicts: clash }, 409);
    stmt = env.DB.prepare(
      `UPDATE reservations SET status = 'confirmed', cancelled_at = NULL, cancel_reason = NULL,
       pay_status = CASE WHEN pay_status = 'refunded' THEN 'paid' ELSE pay_status END, refund_amount = 0, refunded_at = NULL, updated_at = datetime('now', '+9 hours') WHERE code = ?1`
    ).bind(code);
  } else return json({ ok: false, error: "invalid" }, 400);
  try {
    await stmt.run();
    const row = await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code = ?1`).bind(code).first();
    return json({ ok: true, item: await savedReservation(env,row) });
  } catch (e) { if (/booking-conflict/.test(String(e && e.message))) return json({ok:false,error:"conflict",message:"홈페이지 예약이 확보한 시간과 겹칩니다."},409); console.error("res-patch", e && e.message); return json({ ok: false, error: "db-error" }, 500); }
}

export async function onRequestDelete({ request, env }) {
  const deny = await adminGate(request, env); if (deny) return deny;
  if(syncEnabled(env))await prepareBookings(env);
  let b; try { b = await request.json(); } catch { return json({ ok: false, error: "bad-json" }, 400); }
  const code = clean(b && b.code, 20);
  const original=code && await env.DB.prepare(`SELECT ${COLS} FROM reservations WHERE code=?1`).bind(code).first();
  try {if(original)await guardImportedScheduleChange(env,original,{action:'delete'});}
  catch(error){return json({ok:false,error:error.code,message:error.message},error.status||409);}
  if (!code) return json({ ok: false, error: "invalid" }, 400);
  try {
    if (await bookingLinked(env,code)) return bookingProtection();
    const r = await env.DB.prepare("DELETE FROM reservations WHERE code = ?1").bind(code).run();
    if(syncEnabled(env))await savedReservation(env,{code,status:'cancelled'});
    return json({ ok: true, deleted: (r && r.meta && r.meta.changes) || 0 });
  } catch (e) { console.error("res-del", e && e.message); return json({ ok: false, error: "db-error" }, 500); }
}
