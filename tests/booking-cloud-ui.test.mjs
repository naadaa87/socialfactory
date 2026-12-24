import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const code = readFileSync(new URL('../js/booking.js', import.meta.url), 'utf8');
const pricing = {rooms:{r1:{max:36,wdEarly:15000,wdStd:20000,hdEarly:20000,hdStd:30000},r3:{max:16,wdEarly:10000,wdStd:15000,hdEarly:15000,hdStd:20000}}, holidays:['2026-12-25']};
function harness(fetcher = async () => ({ok:true,status:200,json:async()=>({ok:true,blocked:[]})}),search='',clock=Date.parse('2026-11-06T03:15:00Z'),historyState=null) {
  const nodes = new Map(),windowEvents={},documentEvents={},intervals=[];
  function node(key='') {
    if(nodes.has(key)) return nodes.get(key);
    const x={value:'',checked:false,hidden:false,disabled:false,required:false,textContent:'',options:[],children:[],events:{},attributes:{},max:'16',
      addEventListener(type,fn){this.events[type]=fn;},dispatchEvent(event){return this.events[event.type]?.(event);},click(){if(!this.disabled)this.events.click?.();},setAttribute(k,v){this.attributes[k]=v;},setCustomValidity(message){this.validationMessage=message;},appendChild(el){this.children.push(el);if(key==='start_min'||key==='end_min')this.options.push(el);},focus(){this.focused=true;},scrollIntoView(){},
      get selectedOptions(){return this.options.filter(o=>o.value===String(this.value));},
      set innerHTML(v){this._html=v;this.children=[];this.options=[];this.value='';},get innerHTML(){return this._html||'';}};
    Object.defineProperty(x,'value',{get(){return this._value||'';},set(v){this._value=String(v);},configurable:true});
    nodes.set(key,x);return x;
  }
  const keys=['date','start_min','end_min','people','name','phone','email','company','purpose','purpose_detail','requests','laptop','consent','conditions','website'];
  const fields=Object.fromEntries(keys.map(key=>[key,node(key)]));
  fields.purpose.options=['','meeting','education','seminar','study','workshop','shooting','other'].map(value=>({value}));
  fields.purpose_detail.maxLength=200;fields.requests.maxLength=1000;
  fields.people.value='1';fields.start_min.selectedOptions;
  const radios=['r1','r2','r3','r4','r5'].map(key=>({...node('radio-'+key),value:key,checked:key==='r3'}));
  const form=node('form');form.elements=fields;form.reportValidity=()=>true;
  form.querySelector=s=>s==='[name=room]:checked'?radios.find(r=>r.checked):radios.find(r=>s.includes('value="'+r.value+'"'));
  const fieldset=node('fieldset');
  const root={querySelector:s=>s==='[data-booking-form]'?form:node(s),querySelectorAll:s=>s==='[name=room]'?radios:s==='fieldset'?[fieldset]:[]};
  node('[data-booking-success]').hidden=true;
  node('[data-phone-error]').hidden=true;
  node('[data-booking-help]').hidden=true;
  node('[data-check-booking-receipt]').hidden=true;
  const document={hidden:false,addEventListener(type,fn){documentEvents[type]=fn;},querySelector:()=>root,createElement:tag=>{const x=node(Symbol(tag));x.value='';return x;}};
  const history={state:historyState,replaceState(state){this.state=state;}};
  const window={SF_CONFIG:{pricing},SF_BOOKING_RATES:pricing,location:{search},history,crypto:{randomUUID:()=>crypto.randomUUID()},addEventListener(type,fn){windowEvents[type]=fn;},setInterval(fn,ms){intervals.push({fn,ms});return intervals.length;}};
  const instrumented=code.replace(/\}\)\(\);\s*$/, 'window.hooks={quote,overlaps,dateIsReal,hm,dateTime,loadAvailability,selectedMinutes,availability,submitEvent:form.events};})();');
  const ClockDate=clock===undefined?Date:class extends Date {constructor(...args){super(...(args.length?args:[clock]));}static now(){return clock;}};
  vm.runInNewContext(instrumented,{window,document,fetch:fetcher,AbortController,URLSearchParams,Date:ClockDate,Event,console,setTimeout,clearTimeout});
  return {hooks:window.hooks,fields,nodes,form,fieldset,radios,windowEvents,documentEvents,intervals,document,history,advanceClock(ms){clock+=ms;}};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('pricing URL fills an available overnight interval once, preserves excess people, and never submits or accepts a URL amount',async()=>{
  const calls=[];
  const h=harness(async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})};},'?room=r3&date=2027-06-06&start_min=1380&end_min=1560&people=99&purpose=other&purpose_detail=%3Cb%3Etest%3C%2Fb%3E&requests='+encodeURIComponent('x'.repeat(1100))+'&amount=1&consent=true');
  await flush();assert.equal(h.fields.start_min.value,'1380');assert.equal(h.fields.end_min.value,'1560');assert.equal(h.fields.people.value,'99');
  assert.equal(h.nodes.get('[data-start-time-grid]').children.find(button=>button.value==='1380').attributes['aria-pressed'],'true');
  assert.equal(h.fields.purpose.value,'other');assert.equal(h.fields.purpose_detail.required,true);assert.equal(h.fields.purpose_detail.value,'<b>test</b>');assert.equal(h.fields.requests.value.length,1000);
  assert.equal(h.fields.consent.checked,false);assert.equal(h.nodes.get('[data-submit]').disabled,true);assert(h.nodes.get('[data-people-error]').textContent.includes('최대 16명'));assert(h.nodes.get('[data-people-error]').textContent.includes('여러 방'));assert.equal(h.fields.people.attributes['aria-invalid'],'true');
  assert.notEqual(h.nodes.get('[data-summary-amount]').textContent,'1원');assert(calls.every(call=>!call.options?.method));
  h.fields.start_min.value='600';h.fields.start_min.events.change();h.fields.end_min.value='720';await h.hooks.loadAvailability();
  assert.equal(h.fields.start_min.value,'600');assert.equal(h.fields.end_min.value,'720','initial interval must not overwrite later choices');
});

test('blocked, incomplete, short or invalid-step URL intervals clear both times without substituting another interval',async()=>{
  for(const query of ['start_min=600&end_min=840','start_min=600','start_min=600&end_min=630','start_min=630&end_min=750','start_min=NaN&end_min=720']){
    const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[{start_min:780,end_min:840}],step_minutes:60})}),'?room=r3&date=2027-06-06&'+query);
    await flush();assert.equal(h.fields.start_min.value,'',query);assert.equal(h.fields.end_min.value,'',query);assert(h.nodes.get('[data-schedule-error]').textContent.includes('다시 선택'),query);assert.equal(h.nodes.get('[data-submit]').disabled,true);
    assert(h.nodes.get('[data-start-time-grid]').children.every(button=>button.attributes['aria-pressed']==='false'));
  }
});

test('changing the date during the first availability request permanently discards URL time preferences',async()=>{
  const pending=[];
  const h=harness(()=>new Promise(resolve=>pending.push(resolve)),'?room=r3&date=2027-06-06&start_min=600&end_min=720');
  h.fields.date.value='2027-06-07';h.fields.date.events.change();
  pending[1]({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})});await flush();
  pending[0]({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})});await flush();
  assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');
  h.fields.date.value='2027-06-06';const back=h.hooks.loadAvailability();pending[2]({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})});await back;
  assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');
});

test('30-minute pricing handles midnight, weekend overnight rules, and holiday boundaries',()=>{
  const {hooks}=harness();
  assert.equal(hooks.quote(pricing,'r3','2026-11-06',690,750),12500,'11:30 crosses from morning to afternoon');
  assert.equal(hooks.quote(pricing,'r3','2026-11-06',1410,1470),12500,'Friday 23:30 to Saturday 00:30 uses weekday midnight');
  assert.equal(hooks.quote(pricing,'r3','2026-11-07',1410,1470),17500,'Saturday night and Sunday morning both use holiday rates');
  assert.equal(hooks.quote(pricing,'r3','2026-12-25',720,840),40000,'configured holiday uses holiday afternoon');
  assert.equal(hooks.quote(pricing,'r3','2026-02-30',600,720),null);
  assert.equal(hooks.dateTime('2026-11-06',1500),'2026.11.07 01:00');
});

test('overlap blocks overnight conflicts but permits adjacent boundaries',()=>{
  const {hooks}=harness();
  assert.equal(hooks.overlaps(1380,1500,[{start_min:1470,end_min:1560}]),true);
  assert.equal(hooks.overlaps(0,120,[{start_min:-30,end_min:30}]),true);
  assert.equal(hooks.overlaps(600,720,[{start_min:720,end_min:840}]),false);
  assert.equal(hooks.overlaps(720,840,[{start_min:600,end_min:720}]),false);
});

test('a slow prior availability response cannot replace the newly selected date',async()=>{
  const pending=[];
  const h=harness(()=>new Promise(resolve=>pending.push(resolve)));
  h.fields.date.value='2027-06-06';const first=h.hooks.loadAvailability();
  h.fields.date.value='2027-06-07';const second=h.hooks.loadAvailability();
  pending[1]({ok:true,json:async()=>({ok:true,blocked:[{start_min:600,end_min:720}],message:'new date'})});await second;
  pending[0]({ok:true,json:async()=>({ok:true,blocked:[{start_min:100,end_min:200}],message:'old date'})});await first;
  assert.equal(h.hooks.availability.blocked[0].start_min,600);
  assert.equal(h.nodes.get('[data-availability-message]').textContent,'new date');
});

test('availability failure keeps submission disabled and shows a retry action',async()=>{
  const h=harness(async()=>{throw new Error('network offline');});
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  assert.equal(h.nodes.get('[data-submit]').disabled,true);
  assert.equal(h.nodes.get('[data-retry-availability]').hidden,false);
  assert.equal(h.nodes.get('[data-booking-success]').hidden,true,'success is never opened by failure');
  assert.equal(h.form.hidden,false);
  assert.equal(h.nodes.get('[data-availability-contact]').hidden,false);
});

test('availability retries restore the selected interval only where renewed availability permits it',async()=>{
  let offline=false,blocked=[];
  const h=harness(async()=>{
    if(offline)throw new Error('network offline');
    return {ok:true,json:async()=>({ok:true,blocked,step_minutes:30})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=780');
  await flush();
  const retry=h.nodes.get('[data-retry-availability]');
  offline=true;await h.hooks.loadAvailability();
  assert.equal(h.nodes.get('[data-submit]').disabled,true);
  offline=false;await retry.events.click();
  assert.equal(h.fields.start_min.value,'600');
  assert.equal(h.fields.end_min.value,'780');
  assert.equal(h.nodes.get('[data-submit]').disabled,false);

  offline=true;await h.hooks.loadAvailability();
  offline=false;blocked=[{start_min:720,end_min:780}];await retry.events.click();
  assert.equal(h.fields.start_min.value,'600');
  assert.equal(h.fields.end_min.value,'');
  assert.match(h.nodes.get('[data-schedule-error]').textContent,/종료 시간을 다시/);
  assert.equal(h.nodes.get('[data-submit]').disabled,true);
});

test('automatic synchronization offers whole-hour times and keeps half-hour conflicts blocked',async()=>{
  const h=harness(async()=>({ok:true,status:200,json:async()=>({ok:true,step_minutes:60,blocked:[{start_min:630,end_min:690}]})}));
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  const times=h.fields.start_min.options.filter(o=>o.value!=='');
  assert.equal(times.length,24);assert(times.every(o=>Number(o.value)%60===0));
  assert.equal(times.find(o=>o.value==='600').disabled,true,'an upstream half-hour event still blocks overlapping whole-hour requests');
  h.fields.start_min.value='720';h.fields.start_min.events.change();
  assert.equal(h.fields.end_min.value,'','selecting a start leaves the end time for the customer to choose');
  assert.equal(h.fields.end_min.options.find(option=>option.value==='840').textContent,'14:00');
  assert(h.fields.end_min.options.filter(o=>o.value!=='').every(o=>Number(o.value)%60===0));
  assert(h.nodes.get('[data-time-step]').textContent.includes('1시간 단위'));
});

test('the visible time grid disables occupied and too-short starts and synchronizes both controls and summary',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[{start_min:600,end_min:720}],step_minutes:60,min_minutes:120})}));
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  const buttons=h.nodes.get('[data-start-time-grid]').children,at=minute=>buttons.find(button=>button.value===String(minute)),status=minute=>at(minute).children[1].textContent;
  assert.equal(buttons.length,24);assert(buttons.every(button=>button.type==='button'));
  assert.equal(at(600).disabled,true);assert.equal(status(600),'예약 마감');assert.equal(at(660).disabled,true);
  assert.equal(at(540).disabled,true);assert.equal(status(540),'2시간 확보 불가');assert.equal(at(480).disabled,false);
  at(600).click();assert.equal(h.fields.start_min.value,'');
  at(480).click();assert.equal(h.fields.start_min.value,'480');assert.equal(h.fields.end_min.value,'');
  assert.equal(h.nodes.get('[data-submit]').disabled,true);
  assert.equal(at(540).disabled,true,'the minimum duration is enforced');
  assert.equal(at(660).disabled,true,'the selected range cannot cross a reservation');
  at(660).click();assert.equal(h.fields.end_min.value,'');
  assert.equal(at(600).disabled,false,'a reservation may end when the next one begins');
  at(600).click();assert.equal(h.fields.end_min.value,'600');
  assert.deepEqual(buttons.filter(button=>button.attributes['aria-pressed']==='true').map(button=>button.value),['480','540','600']);
  assert.equal(status(480),'시작');assert.equal(status(600),'종료');
  assert(h.nodes.get('[data-summary-time]').textContent.includes('08:00'));assert(h.nodes.get('[data-summary-time]').textContent.includes('10:00'));
  const blockedEnd=h.fields.end_min.options.find(option=>option.value==='660');assert(blockedEnd.disabled);assert.equal(blockedEnd.textContent,'11:00 · 예약 마감');
  at(720).click();assert.equal(h.fields.start_min.value,'480');assert.equal(h.fields.end_min.value,'600','editing the end cannot cross an occupied interval');
  at(480).click();assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');
  at(720).click();assert.equal(h.fields.start_min.value,'720');assert.equal(h.fields.end_min.value,'');assert.equal(at(480).attributes['aria-pressed'],'false');
  at(720).click();assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');
});

test('half-hour grids and next-day collisions use full interval values without rounding or wrapping',async()=>{
  let blocked=[];const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked,step_minutes:30})}));
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  const grid=()=>h.nodes.get('[data-start-time-grid]').children;
  assert.equal(grid().length,48);grid().find(button=>button.value==='1380').click();
  const nextDay=h.nodes.get('[data-next-time-picker]'),nextGrid=h.nodes.get('[data-next-time-grid]').children;
  assert.equal(nextDay.hidden,false);assert.equal(nextDay.open,true);assert.equal(h.fields.end_min.value,'');
  nextGrid.find(button=>button.value==='1500').click();
  assert.equal(h.fields.end_min.value,'1500');assert.equal(h.fields.end_min.selectedOptions[0].textContent,'다음 날 01:00');
  assert.deepEqual(nextGrid.filter(button=>button.attributes['aria-pressed']==='true').map(button=>button.value),['1440','1470','1500']);
  nextGrid.find(button=>button.value==='1560').click();assert.equal(h.fields.start_min.value,'1380');assert.equal(h.fields.end_min.value,'1560');
  nextGrid.find(button=>button.value==='1500').click();assert.equal(h.fields.start_min.value,'1380');assert.equal(h.fields.end_min.value,'1500');
  blocked=[{start_min:1410,end_min:1560}];await h.hooks.loadAvailability();
  const late=grid().find(button=>button.value==='1380');assert.equal(late.disabled,true);assert.equal(late.children[1].textContent,'1시간 확보 불가');assert.equal(h.fields.start_min.value,'');
});

test('half-hour starts and lengths retain exact prices and the twenty-four-hour limit',async()=>{
  const calls=[],h=harness(async(url,options)=>{calls.push({url,options});return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:30})};},
    '?room=r3&date=2027-06-07&start_min=630&end_min=780&options=microphone');
  await flush();assert.equal(h.fields.start_min.value,'630');assert.equal(h.fields.end_min.value,'780');
  assert.match(h.nodes.get('[data-summary-time]').textContent,/10:30/);assert.match(h.nodes.get('[data-summary-time]').textContent,/13:00/);
  assert.match(h.nodes.get('[data-summary-duration]').textContent,/2시간 30분/);assert.equal(h.nodes.get('[data-summary-amount]').textContent,'30,000원');
  assert.match(h.nodes.get('[data-time-step]').textContent,/30분/);assert.equal(h.nodes.get('[data-start-time-grid]').children.length,48);
  assert.equal(h.fields.end_min.options.filter(option=>option.value!=='').at(-1).value,'2070');
  const grid=h.nodes.get('[data-start-time-grid]').children;
  grid.find(button=>button.value==='1410').click();
  // A later time edits the selected end. Reset first to choose a new start.
  grid.find(button=>button.value==='630').click();grid.find(button=>button.value==='1410').click();
  assert.equal(h.fields.start_min.value,'1410');
  const ends=h.fields.end_min.options.filter(option=>option.value!=='');
  assert.equal(ends[0].value,'1470');assert.equal(ends.at(-1).value,'2850');
  h.nodes.get('[data-next-time-grid]').children.find(button=>button.value==='2850').click();
  assert.equal(h.fields.end_min.value,'2850');assert.match(h.nodes.get('[data-summary-duration]').textContent,/24시간/);
  assert(calls.every(call=>!call.options?.method));
});

test('half-hour choices respect the server-provided enclosing hourly block without rounding the charged interval',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[{start_min:600,end_min:780}],step_minutes:30})}));
  h.fields.date.value='2027-06-07';await h.hooks.loadAvailability();
  const grid=h.nodes.get('[data-start-time-grid]').children,at=minute=>grid.find(button=>button.value===String(minute));
  assert.equal(at(630).disabled,true);assert.equal(at(750).disabled,true);assert.equal(at(570).disabled,true);
  at(480).click();at(600).click();assert.equal(h.fields.start_min.value,'480');assert.equal(h.fields.end_min.value,'600');
  at(480).click();at(810).click();at(960).click();
  assert.equal(h.fields.start_min.value,'810');assert.equal(h.fields.end_min.value,'960');
  assert.match(h.nodes.get('[data-summary-duration]').textContent,/2시간 30분/);assert.equal(h.nodes.get('[data-summary-amount]').textContent,'37,500원');
});

test('editing the selected end extends and shortens the range while keeping the start, summary and pricing in sync',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})}));
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  const grid=h.nodes.get('[data-start-time-grid]').children,at=m=>grid.find(b=>b.value===String(m));
  at(540).click();at(780).click();
  const initial=h.nodes.get('[data-summary-amount]').textContent;
  at(900).click();assert.equal(h.fields.start_min.value,'540');assert.equal(h.fields.end_min.value,'900');
  assert(h.nodes.get('[data-summary-duration]').textContent.includes('6시간'));
  assert.notEqual(h.nodes.get('[data-summary-amount]').textContent,initial);
  at(720).click();assert.equal(h.fields.start_min.value,'540');assert.equal(h.fields.end_min.value,'720');
  assert(h.nodes.get('[data-summary-duration]').textContent.includes('3시간'));
  assert.deepEqual(grid.filter(b=>b.attributes['aria-pressed']==='true').map(b=>b.value),['540','600','660','720']);
  at(600).click();assert.equal(h.fields.end_min.value,'600','an existing selection can be shortened to one hour');
  at(540).click();assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');
});

test('loading, failed and closed booking states never leave an active time button',async()=>{
  const pending=[];const h=harness(()=>new Promise((resolve,reject)=>pending.push({resolve,reject})));
  h.fields.date.value='2027-06-06';const loading=h.hooks.loadAvailability();
  let buttons=h.nodes.get('[data-start-time-grid]').children;assert(buttons.length);assert(buttons.every(button=>button.disabled));buttons[0].click();assert.equal(h.fields.start_min.value,'');
  pending[0].reject(new Error('offline'));await loading;assert(h.nodes.get('[data-start-time-grid]').children.every(button=>button.disabled));
  const retry=h.hooks.loadAvailability();pending[1].resolve({ok:true,json:async()=>({ok:true,booking_open:false,blocked:[],step_minutes:60})});await retry;
  buttons=h.nodes.get('[data-start-time-grid]').children;assert.equal(buttons.length,24);assert(buttons.every(button=>button.disabled && button.children[1].textContent==='예약 준비 중'));assert.equal(h.fields.start_min.disabled,true);
  assert.match(h.nodes.get('[data-availability-message]').textContent,/온라인 예약을 준비 중/);
  assert.equal(h.nodes.get('[data-availability-contact]').hidden,false);
  assert.equal(h.nodes.get('[data-retry-availability]').hidden,false);
  const reopened=h.nodes.get('[data-retry-availability]').events.click();
  pending[2].resolve({ok:true,json:async()=>({ok:true,booking_open:true,blocked:[],step_minutes:60})});await reopened;
  assert(h.nodes.get('[data-start-time-grid]').children.some(button=>!button.disabled));
  assert.equal(h.nodes.get('[data-retry-availability]').hidden,true);
});

test('today labels past starts and room/date changes clear previous choices immediately',async()=>{
  const fixed=Date.parse('2026-11-06T03:15:00Z'),h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})})),today=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})}),'',fixed);
  today.fields.date.value='2026-11-06';await today.hooks.loadAvailability();
  const past=today.nodes.get('[data-start-time-grid]').children.find(button=>button.value==='720');assert.equal(past.disabled,true);assert.equal(past.children[1].textContent,'지난 시간');
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();h.nodes.get('[data-start-time-grid]').children.find(button=>button.value==='600').click();
  h.fields.date.value='2027-06-07';h.fields.date.events.change();assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');await flush();assert.equal(h.fields.start_min.value,'');
  h.nodes.get('[data-start-time-grid]').children.find(button=>button.value==='600').click();h.radios.forEach(radio=>radio.checked=radio.value==='r1');h.radios[0].events.change();
  assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');await flush();assert(h.nodes.get('[data-start-time-grid]').children.every(button=>button.attributes['aria-pressed']==='false'));
});

test('a newly past grid or native start cannot be selected before any minute refresh',async()=>{
  let reads=0;const h=harness(async()=>{reads++;return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})};},'',Date.parse('2026-11-06T03:59:00Z'));
  h.fields.date.value='2026-11-06';await h.hooks.loadAvailability();
  const button=h.nodes.get('[data-start-time-grid]').children.find(item=>item.value==='780');assert.equal(button.disabled,false);
  h.advanceClock(120000);button.click();assert.equal(button.disabled,true);assert.equal(button.children[1].textContent,'지난 시간');assert.equal(h.fields.start_min.value,'');
  h.fields.start_min.value='780';h.fields.start_min.events.change();assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');assert.equal(h.fields.end_min.disabled,true);assert.equal(reads,1);
});

test('an open calendar closes half-hour starts whose required external hold hour has elapsed',async()=>{
  for(const holdStep of [60,30]){
    let reads=0;
    const h=harness(async()=>{
      reads++;
      return {ok:true,json:async()=>({ok:true,blocked:[{start_min:0,end_min:780}],step_minutes:30,hold_step_minutes:holdStep})};
    },'?room=r3&date=2026-11-06',Date.parse('2026-11-06T03:59:00Z'));
    await flush();
    const grid=h.nodes.get('[data-start-time-grid]').children,at=minute=>grid.find(button=>button.value===String(minute));
    assert.equal(at(810).disabled,false);
    h.advanceClock(6*60000);
    at(810).click();
    assert.equal(at(810).disabled,holdStep===60);
    assert.equal(h.fields.start_min.value,holdStep===60?'':'810');
    assert.equal(h.fields.start_min.options.find(option=>option.value==='840').disabled,false);
    assert.equal(reads,1);
  }
});

test('visible minute and focus updates clear expired selections without requests or replacing focused buttons',async()=>{
  let reads=0;const h=harness(async()=>{reads++;return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})};},'',Date.parse('2026-11-06T03:59:00Z'));
  h.fields.date.value='2026-11-06';await h.hooks.loadAvailability();
  const grid=h.nodes.get('[data-start-time-grid]'),button=grid.children.find(item=>item.value==='780');button.click();assert.equal(h.fields.start_min.value,'780');
  h.advanceClock(120000);assert.equal(h.intervals.length,1);assert.equal(h.intervals[0].ms,60000);h.intervals[0].fn();
  assert.equal(grid.children.find(item=>item.value==='780'),button);assert.equal(button.disabled,true);assert.equal(button.attributes['aria-pressed'],'false');assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');
  assert(h.nodes.get('[data-summary-time]').textContent.includes('시간을 골라'));assert(!h.nodes.get('[data-summary-time]').textContent.includes('13:00'));assert(h.nodes.get('[data-schedule-error]').textContent.includes('지났습니다'));
  grid.children.find(item=>item.value==='840').click();h.advanceClock(3600000);h.windowEvents.focus();assert.equal(h.fields.start_min.value,'');assert.equal(reads,1);
});

test('Korean midnight updates date bounds and discards an expired next-day selection on visibility return',async()=>{
  let reads=0;const h=harness(async()=>{reads++;return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})};},'?room=r3&date=2026-11-07&start_min=0&end_min=120',Date.parse('2026-11-06T14:59:00Z'));
  await flush();assert.equal(h.fields.start_min.value,'0');assert.equal(h.fields.date.min,'2026-11-06');assert.equal(h.fields.date.max,'2027-11-06');
  h.document.hidden=true;h.advanceClock(120000);h.intervals[0].fn();assert.equal(h.fields.start_min.value,'0');
  h.document.hidden=false;h.documentEvents.visibilitychange();assert.equal(h.fields.date.min,'2026-11-07');assert.equal(h.fields.date.max,'2027-11-07');
  assert.equal(h.fields.start_min.value,'');assert.equal(h.fields.end_min.value,'');assert.equal(reads,1);
});

test('date bounds match the server 365-day horizon and out-of-range URL dates never start a request',async()=>{
  let reads=0;const h=harness(async()=>{reads++;return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})};},'?room=r3&date=2027-11-07&start_min=600&end_min=720');
  await flush();assert.equal(h.fields.date.min,'2026-11-06');assert.equal(h.fields.date.max,'2027-11-06');assert.equal(h.fields.date.value,'');assert.equal(reads,0);
  h.fields.date.value='2027-11-07';await h.hooks.loadAvailability();assert.equal(reads,0);assert(h.nodes.get('[data-availability-message]').textContent.includes('1년 이내'));assert(h.nodes.get('[data-start-time-grid]').children.every(button=>button.disabled));
  h.fields.date.value='2027-11-06';h.fields.date.events.change();await flush();assert.equal(reads,1);assert.equal(h.fields.start_min.value,'');
  const leap=harness(undefined,'',Date.parse('2028-02-28T15:30:00Z'));assert.equal(leap.fields.date.min,'2028-02-29');assert.equal(leap.fields.date.max,'2029-02-28');
});

test('non-JSON upstream failures show a customer message without parser or network details',async()=>{
  const h=harness(async()=>({ok:false,status:404,json:async()=>{throw new SyntaxError('Unexpected token < API html internal error');}}));
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  const text=h.nodes.get('[data-availability-message]').textContent;
  assert(text.includes('일정을 확인할 수 없습니다'));assert(!text.includes('Unexpected'));assert(!text.includes('internal'));
  assert.equal(h.nodes.get('[data-submit]').disabled,true);
});

test('uncertain network submission reuses its identifier on retry and never invents success',async()=>{
  const posts=[];
  const h=harness(async(url,options)=>{
    if(options?.method==='POST'){posts.push(JSON.parse(options.body));throw new Error('offline');}
    return {ok:true,status:200,json:async()=>({ok:true,blocked:[]})};
  });
  h.fields.date.value='2027-06-06';await h.hooks.loadAvailability();
  h.fields.start_min.value='600';h.fields.start_min.events.change();h.fields.end_min.value='720';
  Object.assign(h.fields.name,{value:'테스트'});h.fields.phone.value='010-1234-5678';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  await h.form.events.submit({preventDefault(){}});await flush();
  await h.form.events.submit({preventDefault(){}});
  assert.equal(posts.length,2);assert.equal(posts[0].submissionId,posts[1].submissionId);
  assert.equal(h.form.hidden,false);assert.equal(h.nodes.get('[data-submit-error]').hidden,false);
  assert(h.nodes.get('[data-submit-error]').textContent.includes('같은 내용'));
});

test('reload and explicit receipt check restore a committed submission without creating a second booking',async()=>{
  const posts=[],statusUrl='/booking-status?code=B-RECOVER&t=original-token';
  const fetcher=async (_url,options)=>{
    if(options?.method!=='POST')return {ok:true,json:async()=>({ok:true,blocked:[]})};
    const body=JSON.parse(options.body);posts.push(body);
    if(!body.receiptId)throw new Error('response lost');
    return {ok:true,json:async()=>({ok:true,code:'B-RECOVER',amount:20000,status_url:statusUrl,schedule:{room:'r3',date:'2027-06-06',start_min:600,end_min:720,people:2,options:[]}})};
  };
  const h=harness(fetcher,'?date=2027-06-06&start_min=600&end_min=720');
  await flush();
  h.fields.name.value='테스트 고객';h.fields.phone.value='01012345678';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  await h.form.events.submit({preventDefault(){}});
  assert.equal(h.nodes.get('[data-check-booking-receipt]').hidden,false);
  assert.deepEqual({...h.history.state},{bookingReceiptId:posts[0].submissionId});

  const reloaded=harness(fetcher,'',undefined,h.history.state);
  await flush();
  assert.deepEqual(posts[1],{receiptId:posts[0].submissionId});
  assert.equal(reloaded.form.hidden,true);
  assert.equal(reloaded.nodes.get('[data-booking-status-link]').href,statusUrl);
  await h.nodes.get('[data-check-booking-receipt]').events.click();
  assert.deepEqual(posts[2],posts[1]);
  assert.equal(h.nodes.get('[data-receipt]').textContent,'접수번호 B-RECOVER');
  reloaded.nodes.get('[data-new-booking]').click();
  assert.equal(reloaded.history.state.bookingReceiptId,null);
  assert.equal(posts.filter(post=>post.submissionId).length,1);
});

test('short 010 numbers, landlines and unsupported prefixes never submit and show a phone-field error',async()=>{
  const posts=[],h=harness(async(url,options)=>{
    if(options?.method==='POST')posts.push(JSON.parse(options.body));
    return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=720');
  await flush();h.fields.name.value='테스트';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  for(const phone of ['0101234567','010-123-4567','010123456789','02-123-4567','01212345678','01512345678','010abc12345678']) {
    h.fields.phone.value=phone;await h.form.events.submit({preventDefault(){}});
    assert.equal(posts.length,0,phone);assert.equal(h.form.hidden,false);
    assert.equal(h.nodes.get('[data-phone-error]').hidden,false);
    assert.equal(h.nodes.get('[data-phone-error]').textContent,'휴대전화번호를 확인해 주세요. 010 번호는 11자리입니다.');
    assert.equal(h.fields.phone.attributes['aria-invalid'],'true');assert.equal(h.fields.phone.focused,true);
  }
});

test('correcting a phone-field error clears native validity on input and preserves the memo and status link',async()=>{
  let sent;const statusUrl='/booking-status?code=B-PHONE&t=existing-status-token';
  const h=harness(async(url,options)=>{
    if(options?.method==='POST'){sent=JSON.parse(options.body);return {ok:true,json:async()=>({ok:true,code:'B-PHONE',amount:30000,status_url:statusUrl})};}
    return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=720&options=mirror&requests='+encodeURIComponent('전신거울 2개 요청'));
  await flush();h.fields.name.value='테스트';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  const memo=h.fields.requests.value,amount=h.nodes.get('[data-summary-amount]').textContent;
  h.fields.phone.value='0101234567';h.fields.phone.events.blur();
  assert.equal(h.nodes.get('[data-phone-error]').hidden,false);assert(h.fields.phone.validationMessage);
  h.fields.phone.value='010 1234 5678';h.fields.phone.events.input();
  assert.equal(h.nodes.get('[data-phone-error]').hidden,true);assert.equal(h.fields.phone.validationMessage,'');
  assert.equal(h.fields.phone.attributes['aria-invalid'],'false');assert.equal(h.fields.requests.value,memo);
  assert.equal(h.nodes.get('[data-summary-amount]').textContent,amount);
  await h.form.events.submit({preventDefault(){}});
  assert.equal(sent.phone,'010 1234 5678');assert.equal(sent.options,undefined);assert.equal(sent.requests,memo);
  assert.equal(sent.amount,undefined);assert.equal(h.nodes.get('[data-booking-status-link]').href,statusUrl);
});

test('formatted eleven-digit 010 numbers and ten- or eleven-digit legacy mobile numbers keep their existing submission format',async()=>{
  const posts=[],h=harness(async(url,options)=>{
    if(options?.method==='POST'){posts.push(JSON.parse(options.body));return {ok:false,status:503,json:async()=>({ok:false,message:'시험 응답'})};}
    return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=720');
  await flush();h.fields.name.value='테스트';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  const phones=['01012345678','010-1234-5678',' 010 1234 5678 ',...['011','016','017','018','019'].flatMap(prefix=>[prefix+'1234567',prefix+'12345678'])];
  for(const phone of phones) {
    h.fields.phone.value=phone;await h.form.events.submit({preventDefault(){}});
    assert.equal(h.nodes.get('[data-phone-error]').hidden,true,phone);assert.equal(h.fields.phone.validationMessage,'');
  }
  assert.deepEqual(posts.map(payload=>payload.phone),phones.map(phone=>phone.trim()));
});

test('server phone validation errors stay beside the input and can be cleared by editing',async()=>{
  const message='휴대전화번호를 확인해 주세요. 010 번호는 11자리입니다.';
  const h=harness(async(url,options)=>options?.method==='POST'?{ok:false,status:400,json:async()=>({ok:false,field:'phone',message})}:{ok:true,json:async()=>({ok:true,blocked:[]})},
    '?room=r3&date=2027-06-06&start_min=600&end_min=720');
  await flush();h.fields.name.value='테스트';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;h.fields.phone.value='01012345678';
  await h.form.events.submit({preventDefault(){}});
  assert.equal(h.nodes.get('[data-phone-error]').textContent,message);assert.equal(h.fields.phone.attributes['aria-invalid'],'true');
  assert.equal(h.nodes.get('[data-submit-error]').hidden,true);
  h.fields.phone.value='010-8765-4321';h.fields.phone.events.input();
  assert.equal(h.nodes.get('[data-phone-error]').hidden,true);assert.equal(h.fields.phone.validationMessage,'');
});

test('previous option links do not select rentals for a new submission and preserve the customer memo',async()=>{
  let sent;
  const memo='[선택 옵션] 내 장비 이름\n노트북 대여 1대 / 배치 요청';
  const h=harness(async(url,options)=>{
    if(options?.method==='POST'){sent=JSON.parse(options.body);return {ok:true,json:async()=>({ok:true,code:'B-OPTIONS-RETIRED',amount:30000})};}
    return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=720&options=microphone&options=mirror&amount=1&requests='+encodeURIComponent(memo));
  await flush();h.fields.phone.value='01012345678';h.fields.name.value='테스트';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  await h.form.events.submit({preventDefault(){}});
  assert.equal(sent.options,undefined);assert.equal(sent.requests,memo);
  assert.equal(sent.amount,undefined);assert.equal(sent.laptop_fee,undefined);
  assert(!h.nodes.get('[data-success-summary]').children.some(row=>row.children[0].textContent==='무료 옵션'));
});

test('new public pages provide complete input and communicate the actual approval process',()=>{
  const booking=readFileSync(new URL('../booking.html',import.meta.url),'utf8');
  const shop=readFileSync(new URL('../shop.html',import.meta.url),'utf8');
  for(const name of ['room','date','start_min','end_min','people','name','phone','company','email','purpose','purpose_detail','requests','consent','conditions']) assert(booking.includes(`name="${name}"`),name);
  assert(booking.includes('<option value="meeting">회의</option>'));assert(!booking.includes('</option value='));
  assert(booking.includes('예약 신청 단계'));assert(booking.includes('페이앱 결제'));assert(booking.includes('data-submit'));
  assert(!booking.includes('data-booking-option'));assert(!booking.includes('마이크 대여'));assert(!booking.includes('전신거울'));
  assert(booking.includes('aria-describedby="booking-phone-help booking-phone-error"'));assert(booking.includes('data-phone-error role="alert" hidden'));
  assert(!shop.includes('/product/locker-month'));assert(!shop.includes('js/shop.js'));assert(shop.includes('현장 무인 키오스크 결제'));assert(shop.includes('id="policy"'));assert(shop.includes('/booking'));
});

test('an uncertain submission offers direct Kakao support while preserving the original form and retry identity without another automatic request',async()=>{
  const posts=[],h=harness(async(url,options)=>{
    if(options?.method==='POST'){posts.push(JSON.parse(options.body));throw Error('PRIVATE_NETWORK_DETAILS');}
    return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=720&options=mirror&requests='+encodeURIComponent('전신거울 2대 준비 부탁드립니다.'));
  await flush();h.fields.name.value='예약자';h.fields.phone.value='01012345678';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  const memo=h.fields.requests.value;await h.form.events.submit({preventDefault(){}});
  assert.equal(h.nodes.get('[data-booking-help]').hidden,false);assert.equal(h.form.hidden,false);assert.equal(h.fields.requests.value,memo);
  assert.equal(h.nodes.get('[data-booking-success]').hidden,true);assert.equal(posts.length,1);
  assert(!h.nodes.get('[data-submit-error]').textContent.includes('PRIVATE_NETWORK_DETAILS'));
  await flush();assert.equal(posts.length,1,'help does not retry or send anything');
  await h.form.events.submit({preventDefault(){}});assert.equal(posts.length,2);assert.equal(posts[1].submissionId,posts[0].submissionId);
});

test('availability and server failures expose local help, while an editable phone error stays at the phone field',async()=>{
  let offline=true,phoneError=false;
  const h=harness(async(_url,options)=>{
    if(options?.method==='POST')return {ok:false,status:phoneError?400:503,json:async()=>phoneError?{ok:false,field:'phone',message:'휴대전화번호를 확인해 주세요.'}:{ok:false,message:'일정 확인을 준비하고 있습니다.'}};
    if(offline)throw Error('offline');return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06');
  await flush();assert.equal(h.nodes.get('[data-availability-contact]').hidden,false);
  offline=false;await h.hooks.loadAvailability();assert.equal(h.nodes.get('[data-availability-contact]').hidden,true);
  h.fields.start_min.value='600';h.fields.start_min.events.change();h.fields.end_min.value='720';h.fields.end_min.events.change();
  h.fields.name.value='예약자';h.fields.phone.value='01012345678';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  await h.form.events.submit({preventDefault(){}});assert.equal(h.nodes.get('[data-booking-help]').hidden,false);
  h.fields.phone.focus=()=>{assert.equal(h.fieldset.disabled,false);h.fields.phone.focused=true;};
  phoneError=true;await h.form.events.submit({preventDefault(){}});assert.equal(h.nodes.get('[data-booking-help]').hidden,true);assert.equal(h.nodes.get('[data-phone-error]').hidden,false);
  assert.equal(h.fields.phone.focused,true);
});

test('only an availability conflict refreshes the calendar after a rejected submission',async()=>{
  let reads=0,error='submission-reused';
  const h=harness(async(_url,options)=>{
    if(options?.method==='POST')return {ok:false,status:409,json:async()=>({ok:false,error,message:'다시 확인해 주세요.'})};
    reads++;
    return {ok:true,json:async()=>({ok:true,blocked:[]})};
  },'?room=r3&date=2027-06-06&start_min=600&end_min=720');
  await flush();
  h.fields.name.value='예약자';h.fields.phone.value='01012345678';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  await h.form.events.submit({preventDefault(){}});
  assert.equal(reads,1);
  assert.equal(h.fields.start_min.value,'600');
  assert.equal(h.fields.end_min.value,'720');
  error='conflict';
  await h.form.events.submit({preventDefault(){}});
  assert.equal(reads,2);
});

test('request failure help uses the official chat directly and does not encode customer input or an automatic message',()=>{
  const html=readFileSync(new URL('../booking.html',import.meta.url),'utf8');
  for(const marker of ['data-availability-contact','data-booking-help']) {
    const start=html.indexOf(marker),snippet=html.slice(start,html.indexOf('</a>',start));
    assert(snippet.includes('href="https://pf.kakao.com/_uTiFX/chat"'));assert(snippet.includes('rel="noopener noreferrer"'));
    assert(!snippet.includes('onclick='));assert(!snippet.includes('chat?'));
  }
  assert.match(html,/현재 화면을 유지한 채 카카오톡/);assert.match(html,/booking-ux-20261224/);
});


test('one-hour availability permits a 30-minute start and rejects a thirty-minute duration',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:30,min_minutes:60})}),
    '?room=r3&date=2027-06-07&start_min=690&end_min=750');
  await flush();
  assert.equal(h.fields.start_min.value,'690');assert.equal(h.fields.end_min.value,'750');
  assert.equal(h.nodes.get('[data-summary-duration]').textContent,'1시간');
  assert.equal(h.nodes.get('[data-summary-amount]').textContent,'12,500원');
  const grid=h.nodes.get('[data-start-time-grid]').children;
  assert.equal(grid.find(button=>button.value==='720').disabled,true);
  assert.equal(grid.find(button=>button.value==='750').disabled,false);
  assert.match(h.nodes.get('[data-time-step]').textContent,/최소 1시간 · 30분 단위/);
});

test('the laptop option adds its listed price to the total, is submitted as a flag and appears on the receipt',async()=>{
  let sent;const h=harness(async(url,options)=>{
    if(options?.method==='POST'){sent=JSON.parse(options.body);return {ok:true,status:200,json:async()=>({ok:true,code:'B-LAPTOP',amount:35000})};}
    return {ok:true,status:200,json:async()=>({ok:true,blocked:[],step_minutes:30})};
  },'?room=r3&date=2027-06-07&start_min=600&end_min=720&laptop=1');
  await flush();await flush();
  const text=key=>h.nodes.get(key).textContent;
  assert.equal(h.fields.laptop.checked,true);assert.match(text('[data-summary-options]'),/노트북 대여 1대 \(10,000원\)/);
  const withLaptop=text('[data-summary-amount]');
  h.fields.laptop.checked=false;h.fields.laptop.events.change();
  assert.equal(text('[data-summary-options]'),'선택 없음');
  const won=value=>Number(value.replace(/\D/g,''));assert.equal(won(withLaptop)-won(text('[data-summary-amount]')),10000);
  h.fields.laptop.checked=true;h.fields.laptop.events.change();
  h.fields.name.value='고객';h.fields.phone.value='01012345678';h.fields.purpose.value='meeting';h.fields.consent.checked=true;h.fields.conditions.checked=true;
  await h.form.events.submit({preventDefault(){}});
  assert.equal(sent.laptop,true);assert.equal(sent.amount,undefined);
  assert(h.nodes.get('[data-success-summary]').children.some(row=>row.children[0].textContent==='선택 옵션'&&/노트북 대여 1대/.test(row.children[1].textContent)));
});

test('rooms come first without a preselection, and times appear only after both a room and a date are chosen',async()=>{
  const html=readFileSync(new URL('../booking.html',import.meta.url),'utf8');
  assert(!/name="room" value="r\d" checked/.test(html),'no room is chosen for the customer');
  for(const n of [1,2,3,4,5]) assert(html.includes(`<strong class="booking-room-no">${n}번룸</strong>`),n);
  assert(!html.includes('data-room-picker'));assert(!html.includes('name="hours"'));
  assert(html.indexOf('name="room"')<html.indexOf('name="date"'));assert(html.indexOf('name="end_min"')<html.indexOf('name="people"'),'people is asked with the contact details, not before the schedule');
  assert(html.includes('data-calendar'));assert(html.includes('js/booking-ui.js?v=booking-ux-20261224'));
  let reads=0;const h=harness(async()=>{reads++;return {ok:true,json:async()=>({ok:true,blocked:[],step_minutes:30})};});
  h.radios.forEach(radio=>radio.checked=false);h.fields.date.value='2027-06-07';await h.hooks.loadAvailability();
  assert.equal(reads,0);assert.equal(h.nodes.get('[data-time-area]').hidden,true);
  assert.match(h.nodes.get('[data-availability-message]').textContent,/방을 고르면/);
  assert.equal(h.nodes.get('[data-summary-room]').textContent,'방을 골라 주세요');assert.equal(h.nodes.get('[data-submit]').disabled,true);
  h.radios[0].checked=true;h.radios[0].events.change();await flush();
  assert.equal(reads,1);assert.equal(h.nodes.get('[data-time-area]').hidden,false);
  assert.equal(h.nodes.get('[data-summary-room]').textContent,'1번룸 · 최대 36명');
  const grid=h.nodes.get('[data-start-time-grid]').children,at=minute=>grid.find(button=>button.value===String(minute));
  assert.equal(at(0).attributes['data-band'],'새벽 00~07시 · 시간당 15,000원');
  assert.equal(at(420).attributes['data-band'],'오전 07~12시 · 시간당 15,000원');
  assert.equal(at(720).attributes['data-band'],'오후·저녁 12~24시 · 시간당 20,000원');
  assert.equal(at(60).attributes['data-period'],'dawn');assert.equal(at(450).attributes['data-band'],undefined);
  at(840).click();at(1080).click();
  assert.match(at(840).className,/is-start/);assert.match(at(1080).className,/is-end/);assert.match(at(900).className,/is-range/);
  assert.equal(h.nodes.get('[data-inline-total]').textContent,'14:00 ~ 18:00 · 4시간 · 예상 대관료 80,000원');
  assert.equal(h.nodes.get('[data-summary-time]').textContent,'6월 7일 (월) 14:00 ~ 18:00');
  assert.equal(h.nodes.get('[data-bar-amount]').textContent,'예상 80,000원');assert.equal(h.nodes.get('[data-bar-label]').textContent,'1번룸 · 6월 7일(월) 14:00~18:00');
});

test('dawn hours stay folded until asked for or needed, and a selected dawn start keeps them open',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[],step_minutes:60})}));
  h.fields.date.value='2027-06-07';await h.hooks.loadAvailability();
  const grid=h.nodes.get('[data-start-time-grid]'),toggle=h.nodes.get('[data-early-toggle]');
  assert.equal(grid.attributes['data-show-early'],'false');assert.equal(toggle.attributes['aria-expanded'],'false');
  toggle.events.click();assert.equal(grid.attributes['data-show-early'],'true');assert.equal(toggle.textContent,'새벽 시간 접기');
  grid.children.find(button=>button.value==='120').click();assert.equal(h.fields.start_min.value,'120');
  toggle.events.click();assert.equal(grid.attributes['data-show-early'],'true','a chosen dawn start is never hidden');
  grid.children.find(button=>button.value==='120').click();toggle.events.click();assert.equal(grid.attributes['data-show-early'],'false');
});

test('a group larger than the room is told at the people field which rooms fit, and the message clears after switching rooms',async()=>{
  const h=harness(async()=>({ok:true,json:async()=>({ok:true,blocked:[]})}),'?room=r3&date=2027-06-06&start_min=600&end_min=720');
  await flush();
  h.fields.people.value='20';h.fields.people.events.input();
  const error=h.nodes.get('[data-people-error]');
  assert.equal(error.hidden,false);assert.match(error.textContent,/3번룸은 최대 16명입니다\. 1번룸\(최대 36명\)으로 바꾸거나/);
  assert.equal(h.nodes.get('[data-schedule-error]').hidden,true,'the schedule area stays free of people messages');
  assert.equal(h.nodes.get('[data-submit]').disabled,true);
  h.radios.forEach(radio=>radio.checked=radio.value==='r1');h.radios[0].events.change();await flush();
  assert.equal(error.hidden,true);assert.equal(h.fields.people.attributes['aria-invalid'],'false');
});
