import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

function estimate() {
  const nodes=new Map(),noop=()=>{},classList={toggle:noop,remove:noop,add:noop};
  function node(key) {
    if(nodes.has(key))return nodes.get(key);
    const value={value:'',checked:false,hidden:false,dataset:{},validity:{valid:true},classList,events:{},
      addEventListener(type,fn){this.events[type]=fn;},setAttribute:noop,removeAttribute:noop,hasAttribute:()=>false,
      querySelector:selector=>node(selector),querySelectorAll:()=>[]};nodes.set(key,value);return value;
  }
  const form=node('.est-form'),action=node('[data-es-action]');
  form.elements=Object.fromEntries(['date','start','hours','holiday','people','type','opt-laptop','opt-microphone','opt-mirror','opt-cafe'].map(key=>[key,node(key)]));
  Object.assign(form.elements.date,{value:'2027-06-07'});form.elements.start.value='10';form.elements.hours.value='2';form.elements.people.value='4';form.elements.type.value='회의 · 면접';
  form.querySelector=()=>({value:'r3'});
  const root={querySelector:selector=>node(selector),querySelectorAll:selector=>selector==='[data-es-action]'?[action]:[]};
  const document={querySelector:()=>root,querySelectorAll:()=>[],body:{classList},documentElement:{classList}};
  const window={location:{search:'',hash:''}};
  const context={window,document,location:window.location,Date,URLSearchParams,setTimeout,clearTimeout,console,navigator:{}};
  vm.runInNewContext(readFileSync(new URL('../js/site-config.js',import.meta.url),'utf8'),context);
  vm.runInNewContext(readFileSync(new URL('../js/estimate.js',import.meta.url),'utf8'),context);
  return {window,fields:form.elements,nodes,url:()=>new URL(action.href,'https://example.test'),render:()=>window.SF_ESTIMATE.render()};
}

test('estimate carries each selected free option into booking with paid requests preserved and no trusted price',()=>{
  const h=estimate();h.fields['opt-microphone'].checked=true;h.fields['opt-mirror'].checked=true;h.fields['opt-laptop'].value='2';h.fields['opt-cafe'].checked=true;h.render();
  const target=h.url();assert.equal(target.pathname,'/booking');assert.deepEqual(target.searchParams.getAll('options'),['microphone','mirror']);
  assert(target.searchParams.get('requests').includes('노트북 대여 2대'));assert(target.searchParams.get('requests').includes('음료 · 다과'));
  assert.equal(target.searchParams.has('amount'),false);assert.equal(target.searchParams.has('laptop_fee'),false);
  assert(h.nodes.get('[data-es-lines]').innerHTML.includes('마이크 대여(무료)'));
  assert.equal(h.nodes.get('[data-es-total]').textContent,'40,000원');
  h.fields['opt-microphone'].checked=false;h.fields['opt-mirror'].checked=false;h.render();
  assert.deepEqual(h.url().searchParams.getAll('options'),[]);assert(h.url().searchParams.get('requests').includes('노트북 대여 2대'));
});

test('free options add zero to the estimate while microphone uses its canonical public name',()=>{
  const h=estimate(),base=h.nodes.get('[data-es-total]').textContent;
  h.fields['opt-microphone'].checked=true;h.fields['opt-mirror'].checked=true;h.render();
  assert.equal(h.nodes.get('[data-es-total]').textContent,base);assert.equal(h.url().searchParams.has('requests'),false);
  const pricing=readFileSync(new URL('../pricing.html',import.meta.url),'utf8');assert(pricing.includes('name="opt-microphone"'));assert(!pricing.includes('opt-speaker'));assert(pricing.includes('마이크 대여(무료)'));
});
