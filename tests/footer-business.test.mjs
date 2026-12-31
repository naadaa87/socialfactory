import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';

const root=new URL('../',import.meta.url);
const read=path=>readFileSync(new URL(path,root),'utf8');

test('every public footer lists both companies with the same values as the site settings',()=>{
  const context={window:{}};vm.runInNewContext(read('js/site-config.js'),context);
  const config=context.window.SF_CONFIG;
  const pages=execFileSync('git',['ls-files','*.html'],{cwd:root,encoding:'utf8'}).split('\n').filter(path=>path&&read(path).includes('class="footer-biz"'));
  assert.ok(pages.length>100);
  for(const page of pages){
    const html=read(page),footer=html.slice(html.indexOf('class="footer-biz"'));
    for(const group of ['company','brandCompany'])for(const key of ['name','ceo','regNo','address','email'])
      assert.ok(footer.includes(`data-sf="${group}.${key}">${config[group][key]}<`),`${page}: ${group}.${key}`);
  }
});
