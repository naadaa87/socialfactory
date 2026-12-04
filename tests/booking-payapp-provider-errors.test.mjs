import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createPayment,ensurePayappSchema,cancelBookingPayment,payappProviderFailure} from '../functions/_lib/booking-payapp.js';

function fixture(t,{legacy=false}={}) {
  const sqlite=new DatabaseSync(':memory:');sqlite.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));t.after(()=>sqlite.close());
  if(legacy)sqlite.exec('ALTER TABLE booking_payapp_requests DROP COLUMN provider_error_code; ALTER TABLE booking_payapp_requests DROP COLUMN provider_error_message;');
  const DB={prepare(sql){let args=[];const statement={bind(...values){args=values;return statement;},
    async first(){return sqlite.prepare(sql).get(...args)||null;},async all(){return {results:sqlite.prepare(sql).all(...args)};},async run(){return {meta:sqlite.prepare(sql).run(...args)};}};return statement;},
    async batch(statements){sqlite.exec('BEGIN');try{const out=[];for(const statement of statements)out.push(await statement.run());sqlite.exec('COMMIT');return out;}catch(error){sqlite.exec('ROLLBACK');throw error;}}};
  const env={DB,PAYAPP_ENABLED:'1',PAYAPP_USERID:'test-merchant',PAYAPP_LINKKEY:'PRIVATE_LINK_KEY',PAYAPP_LINKVAL:'PRIVATE_LINK_VALUE',PAYAPP_REQUESTKEY:'PRIVATE_REQUEST_KEY',PAYAPP_SITE_URL:'https://example.test'};
  const input={code:'B-TEST-PROVIDER-ERROR',kind:'room',label:'소셜팩토리 2번룸 2026-12-22',amount:220000,phone:'01012345678'};
  return {env,sqlite,input,row:()=>sqlite.prepare('SELECT * FROM booking_payapp_requests WHERE code=?').get(input.code)};
}

test('known PayApp rejection codes retain the existing failure class and fixed safe explanations without leaking provider prose',async t=>{
  for(const [errno,word] of [['40018','휴대전화번호'],['70010','연동 KEY'],['70060','결제 권한'],['70020','파라미터'],['70080','결제통보']])await t.test(errno,async t=>{
    const f=fixture(t),secrets=['PRIVATE_LINK_KEY','PRIVATE_LINK_VALUE','PRIVATE_REQUEST_KEY','01012345678','private-checkout-token'];let calls=0,caught;
    const raw='원문 오류 '+secrets.join(' / ');const logs=[];t.mock.method(console,'error',(...args)=>logs.push(args));
    t.mock.method(globalThis,'fetch',async(url,options)=>{calls++;assert.equal(url,'https://api.payapp.kr/oapi/v2');assert.equal(options.redirect,'manual');return new Response(new URLSearchParams({state:'0',errno,errorMessage:raw}));});
    await assert.rejects(createPayment(f.env,f.input),error=>{caught=error;return error.code==='PAYAPP_REJECTED'&&error.status===502;});
    const row=f.row();assert.equal(row.failure,'PAYAPP_REJECTED');assert.equal(row.status,'failed');assert.equal(row.provider_error_code,errno);assert(row.provider_error_message.includes(word));
    assert.equal(caught.providerCode,errno);assert.equal(caught.providerMessage,row.provider_error_message);
    const retained=JSON.stringify({message:caught.message,providerCode:caught.providerCode,providerMessage:caught.providerMessage,failure:row.failure,provider_error_code:row.provider_error_code,provider_error_message:row.provider_error_message,logs});
    for(const secret of secrets)assert(!retained.includes(secret));assert(!retained.includes('원문 오류'));
    await assert.rejects(createPayment(f.env,f.input),error=>error.code==='PAYAPP_REVIEW');assert.equal(calls,1);
    await cancelBookingPayment(f.env,{booking:{code:f.input.code}});assert.equal(f.row().status,'cancelled');assert.equal(f.row().provider_error_code,errno);assert.equal(calls,1);
  });
});

test('unknown numeric codes are retained for diagnosis while malformed or missing codes and raw messages cannot become stored explanations',async t=>{
  for(const errno of ['98765',' 40018 ',undefined,'','40018-private-secret','<script>','01012345678','4001','４００１８','70010\nPRIVATE_LINK_KEY'])await t.test(String(errno),async t=>{
    const f=fixture(t),form=new URLSearchParams({state:'0',errorMessage:'PRIVATE_LINK_KEY 01012345678 private-checkout-token'});
    if(errno!==undefined)form.set('errno',errno);
    t.mock.method(globalThis,'fetch',async()=>new Response(form));
    await assert.rejects(createPayment(f.env,f.input),error=>error.code==='PAYAPP_REJECTED');
    const normalized=typeof errno==='string' && /^[0-9]{5}$/.test(errno.trim())?errno.trim():null;
    assert.equal(f.row().provider_error_code,normalized);assert.equal(f.row().provider_error_message,payappProviderFailure(errno).message);
    assert(!f.row().provider_error_message.includes('PRIVATE_LINK_KEY'));assert(!f.row().provider_error_message.includes('01012345678'));assert(!f.row().provider_error_message.includes('private-checkout-token'));
    if(normalized!=='40018')assert.equal(f.row().provider_error_message,'페이앱에서 결제요청을 거절했습니다. 판매자 결제내역을 확인해 주세요.');
  });
});

test('transport uncertainty keeps review semantics without inventing a provider rejection code',async t=>{
  for(const kind of ['network','http','malformed'])await t.test(kind,async t=>{
    const f=fixture(t);t.mock.method(globalThis,'fetch',async()=>{if(kind==='network')throw Error('PRIVATE_LINK_KEY');return kind==='http'?new Response('state=0&errno=40018',{status:502}):new Response('PRIVATE_LINK_KEY');});
    await assert.rejects(createPayment(f.env,f.input),error=>error.code==='PAYAPP_UNCERTAIN');
    assert.equal(f.row().status,'review');assert.equal(f.row().failure,'PAYAPP_UNCERTAIN');assert.equal(f.row().provider_error_code,null);assert.equal(f.row().provider_error_message,null);
  });
});

test('the additive runtime migration preserves an existing paid invoice and its ownership, amount, token and refund records',async t=>{
  const f=fixture(t,{legacy:true});
  f.sqlite.prepare(`INSERT INTO booking_payapp_requests(code,kind,label,amount,token,mul_no,pay_url,status,paid_at,refund_amount,merchant_account,merchant_userid)
    VALUES(?,'room','기존 승인',220000,'legacy-private-token','123456','https://payapp.kr/legacy','paid','2026-12-02 12:00:00',0,'blank','test-merchant')`).run(f.input.code);
  f.sqlite.prepare("INSERT INTO booking_payapp_refunds(mul_no,code,amount) VALUES('123457',?,10000)").run(f.input.code);
  const before=f.row(),refund=f.sqlite.prepare('SELECT * FROM booking_payapp_refunds').all();
  t.mock.method(globalThis,'fetch',async()=>{throw Error('must-not-issue-again');});
  await ensurePayappSchema(f.env);await ensurePayappSchema(f.env);
  const after=f.row(),{provider_error_code,provider_error_message,...preserved}=after;
  assert.equal(provider_error_code,null);assert.equal(provider_error_message,null);
  assert.deepEqual(preserved,{...before,replaced_for:null});assert.deepEqual(f.sqlite.prepare('SELECT * FROM booking_payapp_refunds').all(),refund);
  const result=await createPayment(f.env,f.input);assert.equal(result.id,'123456');assert(result.url.startsWith('https://example.test/booking-status?'));
});
