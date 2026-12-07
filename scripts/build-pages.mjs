import {readdir,rm,mkdir,copyFile,cp,readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve,join,extname} from 'node:path';
const root=resolve(import.meta.dirname,'..'),out=join(root,'.pages-dist');
await rm(out,{recursive:true,force:true});await mkdir(out,{recursive:true});
const folders=new Set(['css','fonts','images','js','magazine','product','rooms','for','video','toss-front-plugin','spacecloud-collector']);
for(const entry of await readdir(root,{withFileTypes:true})){
 if(entry.isDirectory() && folders.has(entry.name))await cp(join(root,entry.name),join(out,entry.name),{recursive:true,filter:p=>!/(?:^|\/)(?:node_modules|\.profile|\.env|\.dev.vars)(?:$|\/)/.test(p)});
 else if(entry.isFile() && (/\.(html|xml|ico|svg|png|webmanifest)$/.test(entry.name)||['robots.txt','llms.txt','_headers','_redirects','_routes.json'].includes(entry.name)||/^[0-9a-f]{32}\.txt$/.test(entry.name)))await copyFile(join(root,entry.name),join(out,entry.name));
}

// CDN이 쿼리 문자열을 무시해도 헤더 HTML과 CSS·JS가 같은 버전을 쓰게 합니다.
const headerAssets = new Map();
for (const path of ['css/style.css', 'js/main.js', 'js/community.js']) {
  const content = await readFile(join(out, path));
  const hash = createHash('sha256').update(content).digest('hex').slice(0, 16);
  const extension = extname(path);
  const versionedPath = `${path.slice(0, -extension.length)}.${hash}${extension}`;
  await writeFile(join(out, versionedPath), content);
  headerAssets.set(path, versionedPath);
}
const pages = (await readdir(out, { recursive: true })).filter(name => name.endsWith('.html'));
for (const page of pages) {
  const file = join(out, page);
  const html = await readFile(file, 'utf8');
  const updated = html.replace(/(\b(?:href|src)="\/?)(css\/style\.css|js\/(?:main|community)\.js)(?:\?[^"]*)?(?=")/g,
    (_match, prefix, path) => prefix + headerAssets.get(path));
  if (updated !== html) await writeFile(file, updated);
}

// 사이트맵 수정일: 본문이 바뀐 페이지만 배포일로 고칩니다 (scripts/seo.mjs). 실패해도 배포는 그대로 진행합니다.
try{
 const {stampSitemap,loadMemory}=await import('./seo.mjs');const {existsSync,readFileSync}=await import('node:fs');
 const src=await readFile(join(root,'sitemap.xml'),'utf8');
 const r=stampSitemap(src,{read:rel=>existsSync(join(root,rel))?readFileSync(join(root,rel),'utf8'):null,memory:loadMemory()});
 if(r.xml!==src)await writeFile(join(out,'sitemap.xml'),r.xml);
 console.log(`Sitemap lastmod refreshed for ${r.changed.length} page(s).`);
}catch(e){console.warn('Sitemap lastmod step skipped:',e&&e.message);}
console.log('Pages static assets prepared; server source and private runtime files excluded.');
