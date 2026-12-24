import { clean } from './auth.js';

// One laptop per booking. js/site-config.js shows the same price to customers.
export const LAPTOP_FEE=10000;
export const FREE_BOOKING_OPTIONS=Object.freeze([
  Object.freeze({id:'microphone',label:'마이크 대여',fee:0}),
  Object.freeze({id:'mirror',label:'전신거울 대여',fee:0})
]);
export function normalizeBookingOptions(value) {
  if(value===undefined)return [];
  if(!Array.isArray(value) || value.length>FREE_BOOKING_OPTIONS.length
    || value.some(id=>!FREE_BOOKING_OPTIONS.some(option=>option.id===id)))return null;
  return FREE_BOOKING_OPTIONS.filter(option=>value.includes(option.id)).map(option=>option.id);
}
export function selectedBookingOptions(booking) {
  let ids=[];
  try {ids=normalizeBookingOptions(JSON.parse(booking?.options_json||'[]'))||[];}catch{}
  return [...FREE_BOOKING_OPTIONS.filter(option=>ids.includes(option.id)),
    ...(Number(booking?.laptop_fee)>0?[{id:'laptop',label:'노트북 1대',fee:Number(booking.laptop_fee)}]:[])];
}
// Remove only the UI's exact generated first line. Custom option/quantity notes survive.
function withoutGeneratedPrefix(text) {
  while(text.startsWith('[선택 옵션] ')) {
    const first=text.split(/\r?\n/,1)[0],labels=first.slice('[선택 옵션] '.length).split(' · ');
    if(!labels.length || !labels.every(label=>FREE_BOOKING_OPTIONS.some(option=>option.label===label)))break;
    text=text.slice(first.length).replace(/^\r?\n/,'');
  }
  return text;
}
export function bookingOptionRequests(input,ids) {
  // The generated line must not consume the original 2,000-character note limit.
  const memo=clean(withoutGeneratedPrefix(clean(input,16000)),2000);
  const labels=FREE_BOOKING_OPTIONS.filter(option=>ids.includes(option.id)).map(option=>option.label);
  return (labels.length?'[선택 옵션] '+labels.join(' · ')+(memo?'\n':''):'')+memo;
}
export function bookingReservationMemo(booking) {
  const options=selectedBookingOptions(booking),prefix=options.length?'[선택 옵션] '+options.map(option=>option.label).join(' · ')+'\n':'';
  const requests=options.some(option=>option.id!=='laptop')?withoutGeneratedPrefix(booking.requests||''):booking.requests;
  const notes=['홈페이지 페이앱 결제',booking.company,requests,booking.memo,
    Number(booking.laptop_fee)>0?'노트북 1대 '+booking.laptop_fee+'원':''].filter(Boolean);
  return prefix+notes.join(' · ');
}
