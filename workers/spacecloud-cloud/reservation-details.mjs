import { ROOMS } from '../../integrations/spacecloud-worker/spacecloud-ui.mjs';
import { hostKeys } from './calendar.mjs';

export const DETAILS_TABLE=`CREATE TABLE IF NOT EXISTS cloud_reservation_details (
  reservation_id TEXT NOT NULL, space TEXT NOT NULL, product_id TEXT NOT NULL,
  payload TEXT, success_at INTEGER, attempted_at INTEGER NOT NULL, retry_at INTEGER NOT NULL,
  PRIMARY KEY(reservation_id,space,product_id))`;

export function matchingReservationDetail(raw,event,venue) {
  const detail=hostKeys(raw),product=ROOMS[event.space]?.product,space=detail?.space;
  if(!product || String(detail?.id)!==event.id || space?.space_name!==venue
    || typeof space.product_name!=='string' || !space.product_name.startsWith(Number(event.space.slice(1))+'번룸 ')
    || event.product_id!==String(product))return null;
  // The calendar's product scope is already pinned. Reject a conflicting numeric
  // identity whenever the reservation detail also supplies one.
  if([detail.product_id,space.product_id].some(id=>id!==undefined && String(id)!==String(product)))return null;
  return detail;
}

// The official reservation detail view reads these fields directly from GET
// /partner/reservations/{id}: options[].name/count and note. No price inference.
export function reservationDetails(detail) {
  if(!Array.isArray(detail?.options) || detail.options.length>50 || !Object.hasOwn(detail,'note')
    || (detail.note!==null && typeof detail.note!=='string'))return null;
  const requests=(detail.note||'').replace(/\u0000/g,'').normalize('NFC').trim();
  if(requests.length>4000)return null;
  const selected_options=[];
  for(const option of detail.options) {
    if(typeof option?.name!=='string')return null;
    const sourceLabel=option.name.replace(/\u0000/g,'');
    if(/[\u0000-\u001f\u007f]/.test(sourceLabel))return null;
    const label=sourceLabel.normalize('NFC').trim();
    const quantity=typeof option.count==='number'?option.count:
      typeof option.count==='string' && /^\d{1,5}$/.test(option.count)?Number(option.count):NaN;
    if(!label || label.length>200 || !Number.isInteger(quantity) || quantity<1 || quantity>10000)return null;
    selected_options.push({label,quantity});
  }
  return {selected_options,requests};
}
