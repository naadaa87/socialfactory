// Customer option/note metadata is private admin data, separate from occupancy
// and the financial ledger. Missing fields mean unverified, not an empty choice.
export function normalizedReservationDetails(value,{now=Date.now(),defaultCheckedAt}={}) {
  if(!Array.isArray(value?.selected_options) || value.selected_options.length>50
    || typeof value.requests!=='string' || value.requests.length>4000
    || value.details_state!==undefined && !['ready','stale'].includes(value.details_state))return null;
  const options=[];
  for(const option of value.selected_options) {
    if(!option || typeof option.label!=='string' || !option.label.trim() || option.label.length>200
      || /[\u0000-\u001f\u007f]/.test(option.label) || !Number.isSafeInteger(option.quantity)
      || option.quantity<1 || option.quantity>10000)return null;
    options.push({label:option.label.normalize('NFC').trim(),quantity:option.quantity});
  }
  const checked=value.details_checked_at??defaultCheckedAt;
  if(!Number.isSafeInteger(checked) || checked<=0 || checked>now+300000)return null;
  return {selected_options:options,requests:value.requests.replace(/\u0000/g,''),
    details_state:value.details_state==='stale'?'stale':'ready',details_checked_at:checked};
}
export function reservationDetails(value) {
  return normalizedReservationDetails(value)||{details_state:'unknown'};
}
