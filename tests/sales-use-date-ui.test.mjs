import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const tick = () => new Promise(setImmediate);
function report(query, extra = {}) {
  const basis = query.searchParams.get('basis') || 'use';
  return { ok:true,year:'2026',years:['2026'],basis,provider:query.searchParams.get('provider') || 'all',
    methods:[{key:'orders',label:'홈페이지 온라인 결제'}],
    months:[{ym:'2026-11',byMethod:{orders:100000},count:{orders:1},total:100000,n:1,refunds:0,unpaid:0}],
    total:100000,n:1,refunds:0,allTime:{total:107000,n:3},unpaid:{amount:0,n:0},
    thisMonth:{ym:'2026-12',total:0,n:0},lastMonth:{ym:'2026-11',total:100000,n:1},
    byMethod:{orders:100000},countBy:{orders:1},bySpace:{},byChannel:{},
    unassigned:basis === 'use' ? {n:2,amount:7000} : {n:0,amount:0},...extra };
}

// Execute the shipped administrator script with its session bootstrap removed.
// Tests exercise real controls and request parameters; the DOM adapter only records rendering.
function harness(handler = query => report(query)) {
  const html = readFileSync(new URL('../admin.html', import.meta.url), 'utf8');
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const nodes = new Map(), calls = [], downloads = [], blobs = [], documentEvents = new Map();
  let serial = 0;
  const node = key => {
    if (!nodes.has(key)) {
      const classes = new Set();
      const value = {innerHTML:'',textContent:'',value:'',hidden:true,checked:false,disabled:false,dataset:{},events:{},
        classList:{add:name=>classes.add(name),remove:name=>classes.delete(name),contains:name=>classes.has(name),
          toggle(name,on){if(on ?? !classes.has(name))classes.add(name);else classes.delete(name);}},
        addEventListener(type,fn){this.events[type]=fn;},setAttribute(name,value){this[name]=value;},
        querySelector:selector=>select(selector),querySelectorAll:()=>[],appendChild(){},focus(){},remove(){},
        click(){if(this.download)downloads.push({name:this.download,blob:blobs.at(-1)});},
        getBoundingClientRect:()=>({width:720,left:0}),clientWidth:1000,scrollWidth:1000};
      nodes.set(key,value);
    }
    return nodes.get(key);
  };
  const select = key => {
    if (/^#[\w-]+$/.test(key)) assert(ids.has(key.slice(1)),`${key} exists in admin.html`);
    return node(key);
  };
  const buttons = ['use','paid'].map(basis => {const button=node(`basis-${basis}`);button.dataset.basis=basis;return button;});
  const document = {querySelector:select,querySelectorAll:selector=>selector==='#sl-basis [data-basis]'?buttons:[],
    createElement:tag=>node(`created-${tag}-${++serial}`),
    addEventListener(type,fn){if(!documentEvents.has(type))documentEvents.set(type,[]);documentEvents.get(type).push(fn);},
    body:node('body'),hidden:false};
  const window = {SF_CONFIG:{},addEventListener(){},scrollTo(){}};
  let source = readFileSync(new URL('../js/admin.js',import.meta.url),'utf8');
  source = source.replace(/  api\("\/api\/admin\/session"\)\.then\(showApp\)\.catch\([^\n]+\);/,'');
  source = source.replace(/\}\)\(\);\s*$/, 'window.testHooks={SL,LOAD,go,loadSales,BD,drawDay,drawMonth};})();');
  vm.runInNewContext(source,{window,document,Blob,URL:{createObjectURL(blob){blobs.push(blob);return 'blob:test';}},
    sessionStorage:{removeItem(){}},location:{hash:'',pathname:'/admin'},history:{replaceState(){}},navigator:{},
    setTimeout(){return 1;},clearTimeout(){},setInterval(){},AbortController,console,
    async fetch(path){calls.push(path);const query=new URL(path,'https://example.test');
      const data=query.searchParams.get('part')==='spacecloud'?{ok:true,year:'2026',unrecordedSpacecloud:0}:await handler(query);
      return {ok:true,json:async()=>data};}});
  select('#sl-provider').value='all';select('#sl-orders').checked=true;
  const hooks=window.testHooks;hooks.SL.year='2026';
  return {hooks,calls,downloads,buttons,select,
    clickBoardSales(){const button={dataset:{go:"sales",boardSales:"1"}};const event={target:{closest:selector=>selector==="[data-go]"?button:null},preventDefault(){},stopPropagation(){}};for(const listener of documentEvents.get("click")||[])listener(event);},
    summaryCalls:()=>calls.filter(path=>path.includes('part=summary')),
    clickBasis(basis){select('#sl-basis').events.click({target:{closest:()=>buttons.find(button=>button.dataset.basis===basis)}});}};
}

test('sales starts with use dates and keeps the selected basis during a reload',async()=>{
  const h=harness();await h.hooks.loadSales();
  assert.match(h.summaryCalls().at(-1),/basis=use/);
  assert.match(h.select('#sl-year-label').textContent,/이용일 기준/);
  assert.equal(h.buttons[0].classList.contains('on'),true);
  h.clickBasis('paid');await tick();await h.hooks.loadSales();
  assert.match(h.summaryCalls().at(-1),/basis=paid/);
  assert.equal(h.buttons[1].classList.contains('on'),true);
});

test('the PayApp-only view supports either date basis and labels the requested basis consistently',async()=>{
  const h=harness();h.select('#sl-provider').value='payapp';await h.hooks.loadSales();
  assert.match(h.summaryCalls().at(-1),/basis=use.*provider=payapp/);
  assert(h.buttons.every(button=>!button.disabled));assert.equal(h.select('#sl-orders').disabled,true);
  assert.match(h.select('#sl-table-help').textContent,/이용일 기준/);
  assert.match(h.select('#sl-channel-note').textContent,/이용일 기준/);
  assert(!h.calls.some(path=>path.includes('part=spacecloud')));
  h.clickBasis('paid');await tick();
  assert.match(h.summaryCalls().at(-1),/basis=paid.*provider=payapp/);
  assert.match(h.select('#sl-table-help').textContent,/결제일 기준/);
  assert.match(h.select('#sl-channel-note').textContent,/결제일 기준/);
});

test('returning from another administrator view resets sales to use dates',async()=>{
  const h=harness();h.hooks.go('sales');await tick();h.clickBasis('paid');await tick();
  assert.equal(h.hooks.SL.basis,'paid');
  h.hooks.LOAD.inq=()=>{};h.hooks.go('inq');h.hooks.go('sales');await tick();
  assert.equal(h.hooks.SL.basis,'use');assert.match(h.summaryCalls().at(-1),/basis=use/);
});

test('undated revenue is explained separately and the notice clears in the payment-date view',async()=>{
  const h=harness();await h.hooks.loadSales();
  const note=h.select('#sl-unassigned');assert.equal(note.hidden,false);
  assert.match(note.innerHTML,/전체 기간 2건.*7,000원/);
  assert.match(note.innerHTML,/월별·연도별 매출에서 제외/);assert.match(note.innerHTML,/누적 총매출에는 포함/);
  assert.match(note.innerHTML,/data-go="ord"/);assert.match(note.innerHTML,/data-go="booking"/);
  assert.match(h.select('#sl-table').innerHTML,/100,000/);assert(!h.select('#sl-table').innerHTML.includes('107,000'));
  h.clickBasis('paid');await tick();assert.equal(note.hidden,true);assert.equal(note.innerHTML,'');
});

test('the sales CSV includes undated revenue as a separate aligned row without changing the annual total',async()=>{
  const h=harness();await h.hooks.loadSales();h.select('#sl-csv').events.click();
  const downloaded=h.downloads.at(-1);assert.match(downloaded.name,/2026_이용일기준\.csv$/);
  const csv=await downloaded.blob.text();
  assert.match(csv,/2026 합계,100000,100000,1,0,0/);
  assert.match(csv,/이용일 미등록 \(전체 기간·월별 합계 제외\),,7000,2,,/);
  h.clickBasis('paid');await tick();h.select('#sl-csv').events.click();
  assert.match(h.downloads.at(-1).name,/2026_결제일기준\.csv$/);
  assert(!(await h.downloads.at(-1).blob.text()).includes('이용일 미등록'));
});

test('a delayed use-date response cannot replace the selected payment-date result',async()=>{
  let release;
  const h=harness(query=>query.searchParams.get('basis')==='use'?new Promise(resolve=>{release=()=>resolve(report(query));}):report(query));
  const pending=h.hooks.loadSales();h.clickBasis('paid');await tick();
  assert.match(h.select('#sl-year-label').textContent,/결제일 기준/);
  release();await pending;
  assert.match(h.select('#sl-year-label').textContent,/결제일 기준/);
  assert.equal(h.select('#sl-unassigned').hidden,true);
});

function calendarRow(code, extra = {}) {
  return {code,space:'r1',date:'2026-11-01',start_min:600,end_min:720,customer_name:'테스트',
    status:'confirmed',pay_status:'paid',pay_method:'card_online',amount:10000,refund_amount:0,...extra};
}
function calendarRows() {
  return [calendarRow('PAID'),
    calendarRow('PARTIAL',{status:'cancelled',pay_status:'refunded',amount:100000,refund_amount:80000}),
    calendarRow('FULL',{status:'cancelled',pay_status:'refunded',amount:100000,refund_amount:100000}),
    calendarRow('UNPAID',{pay_status:'unpaid',amount:50000}),
    calendarRow('PREVIOUS-MONTH',{date:'2026-10-31',start_min:1380,end_min:1500,amount:50000}),
    calendarRow('NOVEMBER-OVERNIGHT',{date:'2026-11-30',start_min:1380,end_min:1500,amount:45000}),
    calendarRow('DECEMBER',{date:'2026-12-01',amount:70000})];
}

test('day calendar footer keeps reservation counts and unpaid amounts without a partial revenue total or another request',async()=>{
  const h=harness();h.hooks.BD.items=calendarRows();h.hooks.BD.date='2026-11-01';
  h.select('#bd-cancel').checked=false;h.hooks.drawDay();
  assert.equal(h.select('#bd-sum').textContent,'예약 2건 · 결제 전 50,000원');
  assert.doesNotMatch(h.select('#bd-sum').textContent,/매출|합계/);
  assert.match(h.select('#bd-sum').textContent,/결제 전 50,000원/);
  assert(!h.select('#bd-day').innerHTML.includes('data-blk="PARTIAL"'));
  assert(h.select('#bd-day').innerHTML.includes('data-blk="PREVIOUS-MONTH"'),'previous-month continuation remains visible');
  const summary=h.select('#bd-sum').textContent;
  h.select('#bd-cancel').checked=true;h.hooks.drawDay();
  assert(h.select('#bd-day').innerHTML.includes('data-blk="PARTIAL"'));
  assert(h.select('#bd-day').innerHTML.includes('data-blk="FULL"'));
  assert.equal(h.select('#bd-sum').textContent,summary);
  h.hooks.BD.date='2026-12-01';h.hooks.drawDay();
  assert(h.select('#bd-day').innerHTML.includes('data-blk="NOVEMBER-OVERNIGHT"'));
  assert.equal(h.select('#bd-sum').textContent,'예약 1건 · 결제 전 0원','a continuation remains visible without increasing the new day reservation count');
  await tick();
  assert.deepEqual(h.calls,[],'rendering already loaded calendar rows does not fetch annual or daily sales');
});

test('month calendar footer keeps reservation counts without any revenue amount or another request',async()=>{
  const h=harness();h.hooks.BD.items=calendarRows();h.hooks.BD.date='2026-11-01';
  h.select('#bd-cancel').checked=false;h.hooks.drawMonth();
  assert.equal(h.select('#bd-sum').textContent,'예약 3건');
  assert.doesNotMatch(h.select('#bd-sum').textContent,/매출|합계|원/);
  assert(!h.select('#bd-month').innerHTML.includes('data-ev="PARTIAL"'));
  assert(!h.select('#bd-month').innerHTML.includes('data-ev="PREVIOUS-MONTH"'));
  assert(!h.select('#bd-month').innerHTML.includes('data-ev="DECEMBER"'));
  const summary=h.select('#bd-sum').textContent;
  h.select('#bd-cancel').checked=true;h.hooks.drawMonth();
  assert(h.select('#bd-month').innerHTML.includes('data-ev="PARTIAL"'));
  assert(h.select('#bd-month').innerHTML.includes('data-ev="FULL"'));
  assert.equal(h.select('#bd-sum').textContent,summary);
  await tick();
  assert.deepEqual(h.calls,[],'month rendering and the cancelled-row filter do not request a sales report');
});

test('the reservation footer links to the full sales view',()=>{
  const html=readFileSync(new URL('../admin.html',import.meta.url),'utf8');
  const footer=html.slice(html.indexOf('id="bd-sum-card"'));
  const header=footer.slice(0,footer.indexOf('</h2>'));
  assert.match(header,/data-go="sales"/);
  assert.match(header,/data-board-sales="1"/);
  assert.match(header,/전체\s*매출\s*보기/);
});


test('the full-sales button opens the board year with use dates and restores all provider and order filters',async()=>{
  const h=harness(query=>report(query,{year:query.searchParams.get('year'),years:[query.searchParams.get('year')]}));
  h.hooks.LOAD.board=()=>{};h.hooks.go('board');
  h.hooks.BD.date='2025-11-15';h.hooks.SL.year='2026';h.hooks.SL.basis='paid';
  h.select('#sl-provider').value='payapp';h.select('#sl-orders').checked=false;
  h.clickBoardSales();await tick();
  const query=new URL(h.summaryCalls().at(-1),'https://example.test');
  assert.equal(query.searchParams.get('year'),'2025');
  assert.equal(query.searchParams.get('basis'),'use');
  assert.equal(query.searchParams.get('provider'),'all');
  assert.equal(query.searchParams.get('orders'),'1');
  assert.equal(h.hooks.SL.basis,'use');
  assert.equal(h.select('#sl-provider').value,'all');
  assert.equal(h.select('#sl-orders').checked,true);
});

test('sales cards show space booking counts beside total counts only when provided',async()=>{
  let h=harness(query=>report(query,{bookings:{allTime:2,annual:1,thisMonth:0,lastMonth:1}}));await h.hooks.loadSales();
  const html=h.select('#sl-kpis').innerHTML;
  assert.match(html,/전체 기간 3건 · <span class="nw">공간 예약 2건<\/span>/);
  assert.match(html,/1건 · <span class="nw">공간 예약 1건<\/span>/);
  assert.match(html,/0건 · <span class="nw">공간 예약 0건<\/span>/);
  const both=harness(query=>report(query,{bookings:{allTime:2,annual:1,thisMonth:0,lastMonth:1},studyCafe:{allTime:5,annual:4,thisMonth:3,lastMonth:1}}));await both.hooks.loadSales();
  assert.match(both.select('#sl-kpis').innerHTML,/전체 기간 3건 · <span class="nw">공간 예약 2건<\/span> · <span class="nw">스터디카페 5건<\/span>/);
  assert.match(both.select('#sl-kpis').innerHTML,/공간 예약 0건<\/span> · <span class="nw">스터디카페 3건<\/span>/);
  h=harness();await h.hooks.loadSales();
  assert(!h.select('#sl-kpis').innerHTML.includes('공간 예약'));assert(!h.select('#sl-kpis').innerHTML.includes('스터디카페'));
});

test('the cumulative total breakdown lists years and undated sources with escaping',async()=>{
  const h=harness(query=>report(query,{allTimeBreakdown:{years:[{year:'2026',amount:100000},{year:'2025',amount:0}],undated:[{label:'토스 <b>단말기',amount:7000}]}}));
  await h.hooks.loadSales();
  const box=h.select('#sl-breakdown');assert.equal(box.hidden,false);
  assert.match(box.innerHTML,/2026년 \(선택한 연도\)/);assert.match(box.innerHTML,/날짜 없는 결제/);
  assert(box.innerHTML.includes('토스 &lt;b&gt;단말기'));assert.match(box.innerHTML,/이용일 기준에서는/);
  const none=harness();await none.hooks.loadSales();assert.equal(none.select('#sl-breakdown').hidden,true);
});
