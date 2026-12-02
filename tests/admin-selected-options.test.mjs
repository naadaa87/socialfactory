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
      addEventListener(type,fn){this.listeners[type]=fn;},setAttribute(){},removeAttribute(){},add(item){children.push(item);},focus(){},
      replaceChildren(...items){children.splice(0,children.length,...items);},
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
  source=source.replace(/\}\)\(\);\s*$/,'window.hooks={resRow,renderDetail,renderExternalDetail,BD,drawDay,drawMonth,fitDayBlocks,LS,drawList};})();');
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
  h.context.document.querySelectorAll=selector=>selector==='#bd-day .tl-row'?[selectedRow]:[normalRow];
  track.querySelectorAll=()=>blocks;
  h.hooks.fitDayBlocks();assert.equal(track.style.height,'250px');
  assert(blocks.every(block=>block.style.height==='' && block.style.bottom===''));
  blocks[0].naturalHeight=282;h.hooks.fitDayBlocks();assert.equal(track.style.height,'296px');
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
  const inquiries=[{id:17,name:'대관 담당자',phone_last4:'9876',receipt:'SF-TEST',created_at:'2026-12-02 11:00:00'}];
  h.A.LOAD.booking=()=>{};h.A.api=async()=>({results,inquiries});
  vm.runInContext(read('js/admin-booking-bundles.js'),h.context);await h.A.LOAD.booking();
  const options=h.node('bundle-field-inquiry_id').children;
  assert.equal(options[0].value,'');
  assert.equal(options[1].value,'17');
  assert.equal(options[1].text,'대관 담당자 · 끝번호 9876 · SF-TEST · 2026-12-02');
  const markup=h.node('#bundle-history').innerHTML,summaries=[...markup.matchAll(/<summary>([\s\S]*?)<\/summary>/g)].map(match=>match[1]);
  assert.match(summaries[0],/스피커 대여 \(무료\)/);assert(!summaries[0].includes('마이크'));
  assert.match(summaries[1],/마이크 대여 \(무료\)/);assert.equal(results[0].bundle.options[0].label,'스피커 대여');
});

const externalRow={...row,code:'SC1-123',external:true,channel:'spacecloud',pay_method:'spacecloud',pay_status:'unknown',amount:null,
  memo:'운영자 메모',selected_options:[{label:'노트북 대여',quantity:1},{label:'전신거울',quantity:2},{label:'스피커',quantity:1}],
  requests:'먼저 책상을 배치해 주세요. <img src=x> 뒤쪽에 장비를 놓아 주세요.',details_state:'ready',source_url:'https://partner.spacecloud.kr/reservation/123'};

test('external selections display only proven original labels and explicit positive quantities, with no inferred price or gear',()=>{
  const {A}=harness(),labels=value=>Array.from(A.selectedOptions(value));
  assert.deepEqual(labels(externalRow),['노트북 대여 × 1','전신거울 × 2','스피커 × 1']);
  assert.deepEqual(labels({...externalRow,selected_options:[{label:'스피커',quantity:1,fee:0},{label:'노트북 대여',quantity:2,fee:10000}]}),['스피커 × 1','노트북 대여 × 2']);
  assert.deepEqual(labels({...externalRow,selected_options:[{label:'수량 미제공'},...[-1,0,1.5,'invalid',true,{}].map(quantity=>({label:'선택 아님',quantity}))]}),['수량 미제공']);
  for(const value of [{external:true},{channel:'spacecloud'},{details_state:'ready',channel:'other'}]) {
    assert.deepEqual(labels({...value,memo:'[선택 옵션] 마이크 대여',requests:'노트북 없음',options_json:'["microphone"]',options:[{label:'마이크 대여'}],laptop_fee:10000}),[]);
    assert.deepEqual(labels({...value,selected_options:[],memo:'[선택 옵션] 마이크 대여'}),[]);
  }
  const markup=A.optionBadges({...externalRow,selected_options:[{label:'<img src=x onerror=alert(1)>',quantity:2}]});
  assert.match(markup,/&lt;img src=x onerror=alert\(1\)&gt; × 2/);assert(!markup.includes('<img'));
  assert(A.requestNote({...externalRow,requests:'[선택 옵션] 마이크 대여'}).includes('[선택 옵션] 마이크 대여'));
});

test('external and linked-local details prominently expose full escaped options and customer notes',()=>{
  const h=harness();h.hooks.renderExternalDetail(externalRow);
  let markup=h.node('#dt-body').innerHTML;
  assert(markup.indexOf('스피커 × 1')<markup.indexOf('<h3>스페이스클라우드</h3>'));
  assert(markup.indexOf('고객 요청')<markup.indexOf('<h3>스페이스클라우드</h3>'));
  assert(markup.includes('뒤쪽에 장비를 놓아 주세요.'));assert(markup.includes('&lt;img src=x&gt;'));assert(!markup.includes('<img'));
  h.hooks.renderDetail({...externalRow,code:'R-LOCAL-LINK',external:false,amount:35000,pay_status:'paid'});
  markup=h.node('#dt-body').innerHTML;assert.match(markup,/스피커 × 1/);assert.match(markup,/고객 요청/);assert.match(markup,/운영자 메모/);
  const list=h.hooks.resRow(externalRow,{withDate:true});assert.match(list,/전신거울 × 2/);assert(list.includes('뒤쪽에 장비를 놓아 주세요.'));
});

test('full administrator booker labels coexist with quantity badges and requests in every calendar view',()=>{
  const h=harness(),value={...externalRow,customer_name:'김**',admin_name:'예약 담당 김아무개 <확인>',requests:'거울을 미리 준비해 주세요.'};
  const verify=markup=>{assert(markup.includes('예약 담당 김아무개 &lt;확인&gt;'));assert(markup.includes('전신거울 × 2'));assert(markup.includes('거울을 미리 준비해 주세요.'));};
  verify(h.hooks.resRow(value,{withDate:true}));
  h.hooks.BD.date=value.date;h.hooks.BD.items=[value];h.hooks.drawDay();verify(h.node('#bd-day').innerHTML);
  h.hooks.drawMonth();verify(h.node('#bd-month').innerHTML);
  h.hooks.renderExternalDetail(value);verify(h.node('#dt-body').innerHTML);
});

test('external detail distinguishes unverified, stale and explicitly empty option snapshots',()=>{
  const h=harness();
  const unknown={...externalRow,selected_options:undefined,requests:undefined,details_state:'unknown',memo:''};
  h.hooks.renderExternalDetail(unknown);let markup=h.node('#dt-body').innerHTML;
  assert.match(markup,/선택 옵션·고객 요청 확인 중/);assert(!markup.includes('선택 옵션 없음'));
  h.hooks.renderExternalDetail({...externalRow,details_state:'stale',details_checked_at:Date.parse('2026-12-02T01:00:00Z')});markup=h.node('#dt-body').innerHTML;
  assert.match(markup,/재확인 중 \(이전 확인 정보\)/);assert.match(markup,/마지막 확인/);assert.match(markup,/스피커 × 1/);
  h.hooks.renderExternalDetail({...externalRow,selected_options:[],requests:'',details_state:'ready',memo:''});markup=h.node('#dt-body').innerHTML;
  assert.match(markup,/선택 옵션 없음 · 고객 요청 없음/);assert(!markup.includes('class="option-badge"'));
});

test('request-only external reservations stay visible beyond month previews and receive natural timeline height fitting',()=>{
  const h=harness(),requests='고객 요청을 확인해 주세요. '.repeat(8),requestOnly={...externalRow,selected_options:[],requests};
  h.hooks.BD.date=row.date;h.hooks.BD.items=[requestOnly];h.hooks.drawDay();let markup=h.node('#bd-day').innerHTML;
  assert.match(markup,/class="tl-row has-requests" style="--timeline-option-count:0"/);
  assert(markup.includes('title="'+requests.trim()+'"'));assert(markup.includes(requests.trim().slice(0,32)+'…'));
  assert.match(markup,/<b>고객 요청<\/b>/);assert(!markup.includes('class="option-badge"'));
  assert(h.node('#bd-list').innerHTML.includes(requests.trim()));
  const plain=Array.from({length:4},(_,index)=>({...row,code:'PLAIN-'+index,start_min:index*120,end_min:index*120+120,memo:''}));
  h.hooks.BD.items=[...plain,requestOnly];h.hooks.drawMonth();markup=h.node('#bd-month').innerHTML;
  assert.match(markup,/class="ev option-overflow" data-ev="SC1-123"/);assert.match(markup,/<b>고객 요청<\/b>/);
  assert(!markup.includes('+1건 더'));
  const track={style:{},getBoundingClientRect:()=>({width:910})},block={style:{},scrollHeight:238};
  h.context.document.querySelectorAll=selector=>selector==='#bd-day .tl-row'?[{querySelector:()=>track}]:[];
  track.querySelectorAll=()=>[block];h.hooks.fitDayBlocks();assert.equal(track.style.height,'252px');
});
