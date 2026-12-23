import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {onRequestGet,onRequestPatch} from '../functions/api/inquiry.js';
import {readFileSync} from 'node:fs';

// 메모 칸이 없던 기존 운영 표에서 시작해, 관리자 요청 때 자동으로 칸이 추가되는지까지 확인합니다.
const db=new DatabaseSync(':memory:');
db.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
db.exec('ALTER TABLE inquiries DROP COLUMN admin_memo');
db.exec("INSERT INTO inquiries(receipt,submission_id,purpose,name,phone,message,consent) VALUES ('SF-1','s1','rental','고객','010','문의',1)");
const prepare=sql=>{let args=[];return {
 bind(...v){args=v;return this;},
 async first(){return db.prepare(sql).get(...args)||null;},
 async all(){return {results:db.prepare(sql).all(...args)};},
 async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}
};};
const env={ADMIN_KEY:'test-key',DB:{prepare,async batch(list){for(const s of list)await s.run();}}};
const call=(fn,init={},key='test-key')=>fn({env,request:new Request('https://socialfactory.test/api/inquiry',{...init,headers:{authorization:`Bearer ${key}`}})});
const patch=(body,key)=>call(onRequestPatch,{method:'PATCH',body:JSON.stringify(body)},key);
const row=()=>db.prepare('SELECT status,admin_memo FROM inquiries WHERE id=1').get();

test('운영 메모는 기존 표에도 저장되고 상태와 서로 덮어쓰지 않는다',async()=>{
 const memo='12/23 14:00 통화\n홍길동이 5번룸 요금 안내';
 assert.equal((await patch({id:1,memo})).status,200);
 assert.deepEqual({...row()},{status:'new',admin_memo:memo});
 assert.equal((await patch({id:1,status:'done'})).status,200);
 assert.deepEqual({...row()},{status:'done',admin_memo:memo});
 assert.equal((await (await call(onRequestGet)).json()).results[0].admin_memo,memo);
 assert.equal((await patch({id:1,memo:''})).status,200);assert.equal(row().admin_memo,'');
});
test('잘못된 요청과 비로그인 요청은 메모를 바꾸지 못한다',async()=>{
 for(const body of [{id:1},{id:1,memo:3},{id:1,status:'x',memo:'a'},{memo:'a'}])assert.equal((await patch(body)).status,400);
 assert.equal((await patch({id:1,memo:'a'},'wrong')).status,401);assert.equal(row().admin_memo,'');
});
test('회원 마이페이지 조회에는 운영 메모가 들어가지 않는다',()=>{
 assert.doesNotMatch(readFileSync(new URL('../functions/api/member/inquiries.js',import.meta.url),'utf8'),/admin_memo|SELECT \*/);
});
