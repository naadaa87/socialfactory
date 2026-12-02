import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const read=path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
function harness() {
  const nodes=new Map();let created=0;
  const node=key=>{
    if(nodes.has(key))return nodes.get(key);
    const children=[],element={innerHTML:'',textContent:'',value:'',hidden:false,checked:false,disabled:false,dataset:{},children,
      clientWidth:1000,scrollWidth:1000,classList:{add(){},remove(){},toggle(){}},listeners:{},
      addEventListener(type,fn){this.listeners[type]=fn;},setAttribute(){},removeAttribute(){},add(){},focus(){},
      append(...items){children.push(...items);},appendChild(item){children.push(item);},
      querySelector:selector=>node(selector),querySelectorAll:()=>[],getBoundingClientRect:()=>({width:720,left:0})};
    Object.defineProperties(element,{firstChild:{get:()=>children[0]},lastChild:{get:()=>children.at(-1)},childElementCount:{get:()=>children.length}});
    nodes.set(key,element);return element;
  };
  const document={querySelector:node,querySelectorAll:()=>[],getElementById:id=>node('#'+id),addEventListener(){},
    createElement:tag=>node('created-'+tag+'-'+(++created)),body:node('body'),hidden:false};
  const window={SF_CONFIG:{pricing:{rooms:{r3:{max:15}}}},addEventListener(){},scrollTo(){}};
  const context=vm.createContext({window,document,sessionStorage:{removeItem(){}},location:{hash:'',pathname:'/admin',origin:'https://example.test'},
    history:{replaceState(){}},setTimeout(){},clearTimeout(){},setInterval(){},navigator:{},console,AbortController,URL,
    fetch:async()=>{throw Error('No network expected');},Option:function(text,value){this.text=text;this.value=value;}});
  let source=read('js/admin.js').replace(/  api\("\/api\/admin\/session"\)\.then\(showApp\)\.catch\([^\n]+\);/,'');
  source=source.replace(/\}\)\(\);\s*$/,'window.hooks={resRow,renderDetail,BD,drawDay,drawMonth,fitDayOptions,LS,drawList};})();');
  vm.runInContext(source,context);
  return {nodes,node,window,context,A:window.SF_ADMIN,hooks:window.hooks};
}
const row={code:'B-OPTIONS',status:'confirmed',space:'r3',date:'2026-12-04',start_min:600,end_min:780,customer_name:'테스트',
  phone:'',people:4,purpose:'회의',channel:'web',amount:35000,pay_method:'card_online',pay_status:'paid',refund_amount:0,
  memo:'[선택 옵션] 마이크 대여 · 전신거울 대여\n책상을 원형으로 배치해 주세요.'};

test('admin option evidence uses structured selections or the canonical note, never arbitrary positive or negative requests',()=>{
  const {A}=harness(),labels=r=>Array.from(A.selectedOptions(r));
  assert.deepEqual(labels(row),['마이크 대여','전신거울 대여']);
  assert.deepEqual(labels({options_json:'["microphone","mirror"]'}),['마이크 대여','전신거울 대여']);
  assert.deepEqual(labels({selected_options:[{id:'microphone',label:'마이크 대여',fee:0}],memo:'[선택 옵션] 다른 기록'}),['마이크 대여 (무료)']);
  assert.deepEqual(labels({selected_options:[],memo:'[선택 옵션] 마이크 대여'}),[]);
  assert.deepEqual(labels({options_json:'[]',memo:'[선택 옵션] 마이크 대여'}),[]);
  for(const requests of ['마이크 필요 없음 · 노트북 없음','마이크를 사용하고 싶어요','고객 메모\n[선택 옵션] 마이크 대여','[선택 옵션] 마이크 2개 요청','[선택 옵션] 마이크 필요 없음']) {
    assert.deepEqual(labels({requests}),[]);
    assert.match(A.requestNote({requests}),/reservation-note/);
    assert(A.requestNote({requests}).includes(requests));
  }
  assert.deepEqual(labels({laptop_fee:10000}),['노트북 1대 (10,000원)']);
  assert.deepEqual(labels({memo:'홈페이지 페이앱 결제 · 회사 · 요청 · 노트북 1대 10000원'}),['노트북 1대']);
  assert.deepEqual(labels({memo:'노트북 1대 10000원 필요 없음'}),[]);
  assert.deepEqual(labels({memo:'홈페이지 일괄 결제 G1234567890abcdef · 스피커 대여, 노트북 1대 10,000원'}),['스피커 대여','노트북 1대 10,000원']);
  assert.deepEqual(labels({memo:'홈페이지 일괄 결제 G1234567890abcdef · 스피커 대여 필요 없음'}),[]);
  assert.deepEqual(labels({memo:'노트북 요청\n홈페이지 일괄 결제 G1234567890abcdef · 스피커 대여'}),[]);
  assert.deepEqual(labels({external:true,memo:'[선택 옵션] 마이크 대여'}),[]);
  const markup=A.optionBadges({selected_options:[{label:'<img src=x onerror=alert(1)>',fee:0}]});
  assert(markup.includes('&lt;img'));assert(!markup.includes('<img'));
});

test('dashboard, upcoming and day list rows display option badges and the full separate request note',()=>{
  const {hooks}=harness();
  for(const options of [{},{withDate:true},{day:row.date,payBtn:true}]) {
    const markup=hooks.resRow(row,options);
    assert.match(markup,/class="option-badge">마이크 대여/);
    assert.match(markup,/class="option-badge">전신거울 대여/);
    assert.match(markup,/reservation-note/);assert(markup.includes('책상을 원형으로 배치해 주세요.'));
  }
});

test('day blocks and month cells retain visible options even beyond the first four calendar entries',()=>{
  const {hooks,nodes}=harness();hooks.BD.date=row.date;
  const plain=Array.from({length:4},(_,i)=>({...row,code:'B-PLAIN-'+i,start_min:i*120,end_min:i*120+120,memo:''}));
  hooks.BD.items=[...plain,row,{...row,code:'B-HIDDEN',start_min:1200,end_min:1320,memo:''}];hooks.drawDay();
  const day=nodes.get('#bd-day').innerHTML;
  assert.match(day,/tl-row has-options/);
  assert.match(day,/data-blk="B-OPTIONS"[^>]*>[\s\S]*?class="option-badge">마이크 대여/);
  assert.match(nodes.get('#bd-list').innerHTML,/class="option-badge">마이크 대여/);
  hooks.drawMonth();const month=nodes.get('#bd-month').innerHTML;
  assert.match(month,/class="ev option-overflow" data-ev="B-OPTIONS"/);
  assert.match(month,/class="option-badge">마이크 대여/);
  assert.match(month,/\+1건 더/);
});

test('reservation detail exposes options and requests before customer and payment sections',()=>{
  const {hooks,nodes}=harness();hooks.renderDetail(row);const markup=nodes.get('#dt-body').innerHTML;
  assert(markup.indexOf('class="option-badges"')<markup.indexOf('<h3>예약자</h3>'));
  assert(markup.indexOf('책상을 원형으로 배치해 주세요.')<markup.indexOf('<h3>예약자</h3>'));
});

test('short timeline blocks reserve for every option and fit the tallest natural content again after width changes',()=>{
  const h=harness(),bundleOptions=[{label:'마이크 대여',fee:0},{label:'전신거울 대여',fee:0},{label:'노트북 1대',fee:10000},{label:'음료·다과',fee:10000000}];
  h.hooks.BD.date=row.date;h.hooks.BD.items=[{...row,end_min:720,selected_options:bundleOptions}];h.hooks.drawDay();
  assert.match(h.node('#bd-day').innerHTML,/class="tl-row has-options" style="--timeline-option-count:4"/);
  const track={style:{},getBoundingClientRect:()=>({width:910})},blocks=[{style:{},naturalHeight:236},{style:{},naturalHeight:100}];
  for(const block of blocks)Object.defineProperty(block,'scrollHeight',{get(){assert.equal(block.style.height,'auto');assert.equal(block.style.bottom,'auto');return block.naturalHeight;}});
  const selectedRow={querySelector:()=>track},normalRow={style:{}};
  h.context.document.querySelectorAll=selector=>selector==='#bd-day .tl-row.has-options'?[selectedRow]:[normalRow];
  track.querySelectorAll=()=>blocks;
  h.hooks.fitDayOptions();assert.equal(track.style.height,'250px');
  assert(blocks.every(block=>block.style.height==='' && block.style.bottom===''));
  blocks[0].naturalHeight=282;h.hooks.fitDayOptions();assert.equal(track.style.height,'296px');
  assert.equal(normalRow.style.height,undefined);
});

test('a collapsed booking request exposes explicit free and paid options alongside escaped customer notes',async()=>{
  const h=harness(),request={...row,room:'r3',options_json:'["microphone"]',selected_options:[{id:'microphone',label:'마이크 대여',fee:0},{id:'laptop',label:'노트북 1대',fee:10000}],
    laptop_fee:10000,payment_status:'paid',paid_at:'2026-12-02 12:00:00',requests:'[선택 옵션] 마이크 대여\n<img src=x> 장비 준비 확인'};
  h.A.api=async path=>path==='/api/admin/booking-requests'?{results:[request]}:{ready:true,results:[],inquiries:[]};
  vm.runInContext(read('js/admin-bookings.js'),h.context);await h.A.LOAD.booking();
  const markup=h.node('#booking-request-list').innerHTML,summary=markup.match(/<summary>([\s\S]*?)<\/summary>/)[1];
  assert.match(summary,/마이크 대여 \(무료\)/);assert.match(summary,/노트북 1대 \(10,000원\)/);
  assert.match(summary,/reservation-note/);assert.match(summary,/&lt;img src=x&gt;/);assert(!summary.includes('<img'));
});

test('bundle history badges preserve old stored speaker labels and expose new microphone options in collapsed summaries',async()=>{
  const h=harness();h.node('#bundle-invoice-form').elements=new Proxy({},{get:(_target,key)=>h.node('bundle-field-'+String(key))});
  const bundle={room:'r3',start_min:600,end_min:780,people:4,sessions:[{date:row.date,amount:35000}],options:[{label:'스피커 대여',fee:0},{label:'노트북 1대',fee:10000}]};
  const results=[{code:'G-OLD',status:'requested',name:'옛 기록',total:35000,bundle},
    {code:'G-NEW',status:'requested',name:'새 기록',total:35000,bundle:{...bundle,options:[{label:'마이크 대여',fee:0}]}}];
  h.A.LOAD.booking=()=>{};h.A.api=async()=>({results});
  vm.runInContext(read('js/admin-booking-bundles.js'),h.context);await h.A.LOAD.booking();
  const markup=h.node('#bundle-history').innerHTML,summaries=[...markup.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map(match=>match[1]);
  assert.match(summaries[0],/스피커 대여 \(무료\)/);assert(!summaries[0].includes('마이크'));
  assert.match(summaries[1],/마이크 대여 \(무료\)/);assert.equal(results[0].bundle.options[0].label,'스피커 대여');
});
