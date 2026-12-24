import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {calculateBookingAmount} from '../functions/_lib/booking.js';

function estimate() {
  const nodes=new Map(),noop=()=>{},classList={toggle:noop,remove:noop,add:noop};
  function node(key) {
    if(nodes.has(key))return nodes.get(key);
    const value={value:'',checked:false,hidden:false,dataset:{},validity:{valid:true},classList,events:{},attributes:{},
      addEventListener(type,fn){this.events[type]=fn;},setAttribute(name,text){this.attributes[name]=text;},removeAttribute(name){delete this.attributes[name];delete this[name];},hasAttribute(name){return Object.hasOwn(this.attributes,name);},
      querySelector:selector=>node(selector),querySelectorAll:()=>[]};nodes.set(key,value);return value;
  }
  const form=node('.est-form'),action=node('[data-es-action]');
  form.elements=Object.fromEntries(['date','start','end','holiday','people','type','opt-laptop','opt-cafe'].map(key=>[key,node(key)]));
  Object.assign(form.elements.date,{value:'2027-06-07'});form.elements.start.value='10';form.elements.end.value='12';form.elements.people.value='4';form.elements.type.value='회의 · 면접';
  form.querySelector=()=>({value:'r3'});
  const root={querySelector:selector=>node(selector),querySelectorAll:selector=>selector==='[data-es-action]'?[action]:[]};
  const document={querySelector:()=>root,querySelectorAll:()=>[],body:{classList},documentElement:{classList}};
  const window={location:{search:'',hash:''}};
  const context={window,document,location:window.location,Date,URLSearchParams,setTimeout,clearTimeout,console,navigator:{}};
  vm.runInNewContext(readFileSync(new URL('../js/site-config.js',import.meta.url),'utf8'),context);
  vm.runInNewContext(readFileSync(new URL('../js/estimate.js',import.meta.url),'utf8'),context);
  return {window,fields:form.elements,nodes,url:()=>new URL(action.href,'https://example.test'),render:()=>window.SF_ESTIMATE.render()};
}

test('estimate carries laptop and catering requests without retired options or a trusted amount',()=>{
  const h=estimate();h.fields['opt-laptop'].value='2';h.fields['opt-cafe'].checked=true;h.render();
  const target=h.url();assert.equal(target.pathname,'/booking');assert.deepEqual(target.searchParams.getAll('options'),[]);
  assert(target.searchParams.get('requests').includes('노트북 대여 2대'));assert(target.searchParams.get('requests').includes('음료 · 다과'));
  assert.equal(target.searchParams.has('amount'),false);assert.equal(target.searchParams.has('laptop_fee'),false);assert.equal(target.searchParams.get('laptop'),'1');
  assert.equal(h.nodes.get('[data-es-total]').textContent,'40,000원');
  const pricing=readFileSync(new URL('../pricing.html',import.meta.url),'utf8');
  assert(!/opt-(?:microphone|mirror|speaker)|마이크 대여|전신거울/.test(pricing));
});

test('half-hour estimates match the server rate calculation across noon, midnight, weekends and holidays',()=>{
  const h=estimate(),calculator=h.window.SF_ESTIMATE;
  for(const [room,date,start,hours] of [
    ['r3','2026-11-06',11.5,1],['r3','2026-11-06',11.5,2.5],['r3','2026-11-06',23.5,2.5],['r3','2026-11-07',23.5,2.5],
    ['r3','2026-12-25',11.5,2.5],['r1','2026-11-06',23.5,24],['r5','2026-11-07',6.5,2]
  ]){
    const amount=calculator.calcRoom({room,date:calculator.parse(date),start,hours,holiday:false});
    assert.equal(amount.rent,calculateBookingAmount({room,date,start_min:start*60,end_min:(start+hours)*60}),[room,date,start,hours].join(' '));
    assert.equal(amount.groups.reduce((sum,group)=>sum+group.n,0),hours);
  }
});

test('half-hour estimates display exact times and duration, preserve selected options and pass exact minutes without a trusted amount',()=>{
  const h=estimate();h.fields.date.value='2026-11-06';h.fields.start.value='11.5';h.fields.end.value='14';
  h.fields['opt-laptop'].value='2';h.render();
  assert.match(h.nodes.get('[data-when]').textContent,/11:30 ~ 14:00/);
  assert.match(h.nodes.get('[data-when]').textContent,/2시간 30분/);
  assert.match(h.nodes.get('[data-es-lines]').innerHTML,/평일 오전·심야 시간당 10,000원 × 30분/);
  assert.match(h.nodes.get('[data-es-lines]').innerHTML,/평일 오후·저녁 시간당 15,000원 × 2시간/);
  assert.equal(h.nodes.get('[data-es-total]').textContent,'55,000원');
  assert.equal(h.url().searchParams.get('start_min'),'690');assert.equal(h.url().searchParams.get('end_min'),'840');
  assert.deepEqual(h.url().searchParams.getAll('options'),[]);
  assert.match(h.url().searchParams.get('requests'),/노트북 대여 2대/);assert.equal(h.url().searchParams.has('amount'),false);
  h.fields.start.value='23.5';h.fields.end.value='47.5';h.render();
  assert.match(h.nodes.get('[data-when]').textContent,/23:30 ~ 11월 7일\(토\) 23:30/);
  assert.equal(h.url().searchParams.get('start_min'),'1410');assert.equal(h.url().searchParams.get('end_min'),'2850');
  assert(!h.nodes.get('[data-when]').textContent.includes('23.5'));
});

test('estimate rejects fractional non-half-hour values and durations outside one to twenty-four hours',()=>{
  const h=estimate(),calculator=h.window.SF_ESTIMATE,date=calculator.parse('2027-06-07');
  for(const [start,hours] of [[10.25,2],[10,2.25],[10,0.5],[10,24.5],[24,2],[NaN,2],[10,Infinity]]){
    assert.equal(calculator.calcRoom({room:'r3',date,start,hours,holiday:false}),null);
    h.fields.start.value=String(start);h.fields.end.value=String(start+hours);h.render();
    assert.equal(h.nodes.get('[data-es-action]').href,undefined);
    assert.equal(h.nodes.get('[data-es-action]').attributes['aria-disabled'],'true');
  }
});

test('pricing controls offer every half-hour start and an end time from one to twenty-four hours later',()=>{
  const html=readFileSync(new URL('../pricing.html',import.meta.url),'utf8');
  const values=name=>[...html.match(new RegExp('<select name="'+name+'">([\\s\\S]*?)</select>'))[1]
    .matchAll(/<option value="([\d.]+)"[^>]*>([^<]+)<\/option>/g)].map(match=>({value:Number(match[1]),label:match[2]}));
  const starts=values('start'),ends=values('end');
  assert.equal(starts.length,48);assert.equal(starts[1].label,'00:30');assert.equal(starts.at(-1).label,'23:30');
  assert.equal(ends.length,47);assert.equal(ends[0].value,15);assert.equal(ends[0].label,'15:00');assert.equal(ends[1].label,'15:30');
  assert.equal(ends.at(-1).value,38);assert.equal(ends.at(-1).label,'다음 날 14:00');
  assert(starts.every((option,index)=>option.value===index/2));assert(ends.every((option,index)=>option.value===15+index/2));
  assert(!/<select name="hours">/.test(html));assert.match(html,/<option value="16" selected>16:00<\/option>/);
  assert.match(html,/estimate\.js\?v=start-end-estimate-20261224/);
});

test('moving the start time keeps the chosen length and rebuilds end choices up to twenty-four hours',()=>{
  const h=estimate();
  h.fields.start.value='14';h.window.SF_ESTIMATE.syncEnd();assert.equal(h.fields.end.value,'16','the initial two-hour length moves with the start');
  h.fields.end.value='17';
  h.fields.start.value='20.5';h.window.SF_ESTIMATE.syncEnd();
  assert.equal(h.fields.end.value,'23.5');
  assert.match(h.fields.end.innerHTML,/<option value="21.5">21:30<\/option>/);
  assert.match(h.fields.end.innerHTML,/<option value="44.5">다음 날 20:30<\/option>/);
  assert(!h.fields.end.innerHTML.includes('value="45"'));
  h.render();assert.match(h.nodes.get('[data-when]').textContent,/20:30 ~ 23:30/);assert.equal(h.url().searchParams.get('end_min'),'1410');
});
