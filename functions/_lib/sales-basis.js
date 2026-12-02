import { BUNDLE_SALES_FROM } from './booking-payapp.js';

export const salesBasis = value => value === 'paid' ? 'paid' : 'use';
export function useDateSQL(column) {
  const day = `substr(${column},1,10)`;
  return `CASE WHEN ${day} GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(${day},'+0 days')=${day} THEN ${day} END`;
}
export function orderUseDateSQL(alias = 'orders') {
  const visit = `(SELECT CASE WHEN MIN(visit_date)=MAX(visit_date) THEN MIN(visit_date) END FROM parking_orders WHERE payment_oid=${alias}.oid)`;
  return `CASE WHEN EXISTS(SELECT 1 FROM parking_orders WHERE payment_oid=${alias}.oid) THEN ${useDateSQL(visit)} ELSE ${useDateSQL(alias+'.start_date')} END`;
}
export const passUseSource = source => `(SELECT sales.*,p.starts_at FROM ${source} sales LEFT JOIN passes p ON p.payment_id=sales.id)`;
// A bundle can span months. Allocate its refund over the actual sessions, preserving every won.
export function bundleUseSalesSource() {
  return `FROM (WITH invoices AS (SELECT * ${BUNDLE_SALES_FROM}), sessions AS (
    SELECT s.*,SUM(amount) OVER(PARTITION BY bundle_code ORDER BY date,reservation_code ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running,
      SUM(amount) OVER(PARTITION BY bundle_code) AS gross FROM booking_bundle_sessions s)
    SELECT i.code,i.room,i.paid_kst,
      CASE WHEN s.gross=i.amount THEN s.date END AS use_date,
      CASE WHEN s.gross=i.amount THEN s.amount ELSE i.amount END AS amount,
      CASE WHEN s.gross=i.amount THEN CAST(i.refund_amount*s.running/i.amount AS INTEGER)-CAST(i.refund_amount*(s.running-s.amount)/i.amount AS INTEGER) ELSE i.refund_amount END AS refund_amount
    FROM invoices i LEFT JOIN sessions s ON s.bundle_code=i.code AND s.gross=i.amount) WHERE 1=1`;
}
export async function unassignedSales(one, sources) {
  const result = { n:0,amount:0 };
  for (const { date,amount,source } of sources) {
    const row = await one(`SELECT COUNT(*) n,COALESCE(SUM(${amount}),0) s ${source} AND (${date}) IS NULL`);
    result.n += Number(row.n)||0; result.amount += Number(row.s)||0;
  }
  return result;
}
