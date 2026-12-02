// Staff-only formatting. Keep the existing SMS sender, OTP and customer flows unchanged.
export const staffSmsBytes=text=>[...text].reduce((count,char)=>count+(char.charCodeAt(0)<128?1:2),0);
function smsPrefix(text,limit) {
  let result='',bytes=0;
  for(const char of text) {const size=char.charCodeAt(0)<128?1:2;if(bytes+size>limit)break;result+=char;bytes+=size;}
  return result;
}
export function formatBookingStaffSms(base,{options=[],requests='',generatedPrefix=''}={}) {
  let note=typeof requests==='string'?requests.trim():'';
  if(generatedPrefix && (note===generatedPrefix || note.startsWith(generatedPrefix+'\n') || note.startsWith(generatedPrefix+'\r\n')))
    note=note.slice(generatedPrefix.length).replace(/^\r?\n/,'').trim();
  if(!options.length && !note)return base;
  const known=option=>Number.isSafeInteger(option.quantity) && option.quantity>0;
  // A missing quantity stays missing; the operator reads the customer's own note.
  const labels=[...options.filter(known),...options.filter(option=>!known(option))].map(option=>known(option)
    ?option.label+(option.unit?' '+option.quantity+option.unit:' × '+option.quantity)
    :option.label+(note?' (수량: 요청 메모 확인)':' (수량 미입력)'));
  let text=base.text+(labels.length?'\n선택 옵션: '+labels.join(' · '):'');
  const heading='\n요청 메모:\n';
  const omitted='\n[요청 메모 일부 생략]\n전체 요청: https://socialfactory.co.kr/admin#booking';
  // Never cut the selected option list to fit a message. Leave an oversized
  // structured payload for review rather than silently omitting equipment.
  if(staffSmsBytes(text)>2000)
    throw Object.assign(new Error('staff-options-too-long'),{confirmedFailure:true});
  if(note) {
    if(staffSmsBytes(text+heading+note)<=2000)text+=heading+note;
    else {
      const remaining=2000-staffSmsBytes(text+heading+omitted);
      if(remaining<0)throw Object.assign(new Error('staff-options-too-long'),{confirmedFailure:true});
      text+=heading+smsPrefix(note,remaining)+omitted;
    }
  }
  return {text,long:base.long || staffSmsBytes(text)>90};
}
