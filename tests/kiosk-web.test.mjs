import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {onRequestPost as create} from '../functions/api/orders/index.js';
import {onRequestPost as feedback} from '../functions/api/pay/payapp/feedback.js';
import {onRequestGet as status} from '../functions/api/orders/status.js';
import {onRequestGet as passesApi} from '../functions/api/shop/passes.js';
import {sha256,orderToken} from '../functions/_lib/shop.js';
import {kstStamp} from '../functions/_lib/payapp.js';
import {getKioskProducts} from '../functions/_lib/kiosk-catalog.js';
import {kstNow} from '../functions/_lib/admin.js';
import {addDuration} from '../functions/_lib/kiosk.js';

const origin='https://socialfactory.test';
const buyer={productId:'k-seat-1d',qty:5,name:'모의 구매자',phone:'010-1234-5678',email:'',payMethod:'card',agreeTerms:true,agreePrivacy:true,agreeRefund:true,device:'mobile'};
function fixture(t){
 const db=new DatabaseSync(':memory:');db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>db.close());
 const DB={prepare(sql){let a=[];const q={bind(...args){a=args;return q},async first(){return db.prepare(sql).get(...a)||null},async all(){return {results:db.prepare(sql).all(...a)}},async run(){return {meta:{changes:Number(db.prepare(sql).run(...a).changes)}}}};return q},async batch(qs){db.exec('BEGIN');try{const result=[];for(const q of qs) result.push(await q.run());db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}}};
 const env={DB,ADMIN_KEY:'test-admin',SESSION_SECRET:'session-test-secret',SHOP_PAYMENT_PROVIDER:'payapp',PAYAPP_USERID:'test-seller',PAYAPP_LINKKEY:'test-link',PAYAPP_LINKVAL:'test-value',PAYAPP_REQUESTKEY:'test-request',PAYAPP_ENABLED:'1'};
 const req=(path,method='GET',body)=>new Request(origin+path,{method,headers:{origin,'content-type':path.endsWith('feedback')?'application/x-www-form-urlencoded':'application/json'},...(body===undefined?{}:{body:path.endsWith('feedback')?new URLSearchParams(body).toString():JSON.stringify(body)})});
 const order=()=>db.prepare('SELECT o.*,p.mul_no,p.nonce FROM orders o JOIN payapp_payments p ON o.oid=p.oid ORDER BY o.id DESC').get();
 const pay=async(o)=>{const responsedate=kstStamp();return feedback({env,request:req('/api/pay/payapp/feedback','POST',{userid:env.PAYAPP_USERID,linkkey:env.PAYAPP_LINKKEY,linkval:env.PAYAPP_LINKVAL,responsedate,hash:await sha256(env.PAYAPP_USERID+responsedate+env.PAYAPP_REQUESTKEY),var1:o.oid,var2:o.nonce,mul_no:o.mul_no,price:String(o.amount),pay_state:'4',pay_type:'1'})})};
 const buy=async(t,body)=>{t.mock.method(globalThis,'fetch',async()=>new Response('state=1&mul_no='+Math.floor(Math.random()*1e8)+'&payurl=https%3A%2F%2Fpayapp.kr%2Fsample'));const r=await create({env,request:req('/api/orders','POST',{requestId:crypto.randomUUID(),...body})});t.mock.restoreAll();return {r,j:await r.json()}};
 return {db,env,req,order,pay,buy};
}

// 반드시 첫 시험: ensureSchema는 한 번 준비하면 같은 실행 안에서 다시 표를 만들지 않습니다.
test('키오스크 표가 아직 없는 새 DB에서도 목록을 만들고 주문할 수 있음',async t=>{
 const f=fixture(t);
 for(const name of ['kiosk_products','kiosk_categories','kiosk_product_images','kiosk_catalog_deleted','kiosk_payment_terms'])f.db.exec('DROP TABLE IF EXISTS '+name);
 const r=await passesApi({env:f.env});const j=await r.json();
 assert.equal(r.status,200,JSON.stringify(j));assert(j.products.length>0);assert(!j.products.some(p=>p.id.includes('friend')));
 const {r:o}=await f.buy(t,{...buyer});assert.equal(o.status,200);
});

test('홈페이지 이용권 목록은 키오스크 상품과 같고 친구 동반 할인은 빠짐',async t=>{
 const f=fixture(t);const kiosk=await getKioskProducts(f.env);
 const j=await(await passesApi({env:f.env})).json();
 assert.equal(j.ok,true);assert.equal(j.ready,true);
 assert(kiosk.some(p=>p.friend),'키오스크에는 친구 동반 상품이 있어야 시험이 의미가 있음');
 assert.deepEqual(j.products.map(p=>p.id),kiosk.filter(p=>!p.friend).map(p=>'k-'+p.id));
 for(const p of j.products){const k=kiosk.find(x=>'k-'+x.id===p.id);assert.equal(p.price,k.price);assert.equal(p.name,k.name);}
 assert(!JSON.stringify(j).includes('PAYAPP'));
});

test('관리자가 키오스크 가격을 바꾸거나 판매를 멈추면 홈페이지도 같이 바뀜',async t=>{
 const f=fixture(t);await getKioskProducts(f.env);
 f.db.prepare("UPDATE kiosk_products SET price=7000 WHERE id='seat-1d'").run();
 f.db.prepare("UPDATE kiosk_products SET active=0 WHERE id='seat-2h'").run();
 const j=await(await passesApi({env:f.env})).json();
 assert.equal(j.products.find(p=>p.id==='k-seat-1d').price,7000);assert(!j.products.some(p=>p.id==='k-seat-2h'));
 const {r,j:o}=await f.buy(t,{...buyer});assert.equal(r.status,200,JSON.stringify(o));assert.equal(f.order().amount,7000);
 const off=await f.buy(t,{...buyer,productId:'k-seat-2h'});assert.equal(off.r.status,400);assert(off.j.fields.productId);
});

test('친구 동반 할인권과 없는 상품은 홈페이지에서 살 수 없음',async t=>{
 const f=fixture(t);const friend=(await getKioskProducts(f.env)).find(p=>p.friend);
 for(const productId of ['k-'+friend.id,'k-nope','k-']){const {r,j}=await f.buy(t,{...buyer,productId});assert.equal(r.status,400,productId);assert(j.fields.productId);}
 assert.equal(f.db.prepare('SELECT COUNT(*) n FROM orders').get().n,0);
});

test('결제하면 결제 시각부터 키오스크와 같은 기간으로 1장 발급되고, 남은 이용권 뒤에 이어 붙음',async t=>{
 const f=fixture(t);
 const first=await f.buy(t,{...buyer});assert.equal(first.r.status,200,JSON.stringify(first.j));
 const o1=f.order();assert.equal(o1.qty,1,'수량은 항상 1장');assert.equal(o1.amount,6000);
 assert.equal((await f.pay(o1)).status,200);
 const p1=f.db.prepare("SELECT * FROM passes WHERE product_id='seat-1d'").get();
 assert(p1,'키오스크 상품번호로 발급');assert.equal(p1.status,'active');assert.equal(p1.source,'website');
 assert.equal(p1.ends_at,addDuration(p1.starts_at,{hours:24}));
 assert(p1.starts_at<=kstNow());
 const job1=f.db.prepare("SELECT kind FROM notification_jobs WHERE pass_id=? AND dedupe_key LIKE 'purchase:%'").get(p1.id);assert.equal(job1.kind,'purchase');
 // 같은 결제 통보가 또 와도 한 장만, 시작 시각도 그대로
 await f.pay(o1);assert.equal(f.db.prepare('SELECT COUNT(*) n FROM passes').get().n,1);
 assert.equal(f.db.prepare('SELECT starts_at FROM passes WHERE id=?').get(p1.id).starts_at,p1.starts_at);
 // 두 번째 구매는 첫 이용권이 끝나는 시각부터 (키오스크 연장과 같음)
 const second=await f.buy(t,{...buyer,productId:'k-seat-2h'});assert.equal(second.r.status,200);
 const o2=f.order();await f.pay(o2);
 const p2=f.db.prepare("SELECT * FROM passes WHERE product_id='seat-2h'").get();
 assert.equal(p2.starts_at,p1.ends_at);assert.equal(p2.ends_at,addDuration(p1.ends_at,{hours:2}));
 assert.equal(f.db.prepare("SELECT kind FROM notification_jobs WHERE pass_id=? AND dedupe_key LIKE 'purchase:%'").get(p2.id).kind,'renewal');
 // 결제 완료 화면: 키오스크 상품 표시와 출입 비밀번호 링크
 const s=await(await status({env:f.env,request:f.req('/api/orders/status?oid='+o2.oid+'&t='+await orderToken(f.env,o2.oid))})).json();
 assert.equal(s.order.kioskPass,true);assert.equal(s.order.passes.length,1);assert(s.order.passes[0].door_key);
});

test('주문 당시 조건을 저장해 결제 뒤 상품을 바꿔도 이미 산 이용권은 그대로',async t=>{
 const f=fixture(t);await f.buy(t,{...buyer});const o=f.order();
 f.db.prepare("UPDATE kiosk_products SET duration_value=48, price=9000 WHERE id='seat-1d'").run();
 await f.pay(o);
 const p=f.db.prepare("SELECT * FROM passes WHERE product_id='seat-1d'").get();
 assert.equal(p.ends_at,addDuration(p.starts_at,{hours:24}));
 assert.equal(f.db.prepare('SELECT amount FROM pass_payments WHERE id=?').get(p.payment_id).amount,6000);
});

test('구매 화면과 QR 안내가 이용권 구매로 이어짐',()=>{
 const page=readFileSync(new URL('../pass.html',import.meta.url),'utf8'),door=readFileSync(new URL('../door.html',import.meta.url),'utf8'),terms=readFileSync(new URL('../terms.html',import.meta.url),'utf8');
 assert(page.includes('data-pass-form'));assert(page.includes('/terms#refund-pass'));assert(page.includes('js/pass.js'));
 assert(door.includes('href="/pass"'));assert(door.includes('id="door-passes"'));
 assert(terms.includes('id="refund-pass"'));
});
