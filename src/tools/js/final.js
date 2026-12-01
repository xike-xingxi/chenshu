// 最后一关：目录全量 + 正文 + 去广告
const fs=require('fs'),vm=require('vm'),path=require('path');
const https=require('https'),http=require('http'),zlib=require('zlib');const{URL}=require('url');
const UA='Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const MIN_GAP=2600,last={};
function dec(b){const h=b.slice(0,2048).toString('latin1');const m=/charset\s*=\s*["']?([\w-]+)/i.exec(h);
const t=[];if(m)t.push(m[1]);t.push('utf-8','gbk');for(const e of t){try{return new TextDecoder(e).decode(b)}catch(x){}}return b.toString('utf8')}
function f(u,ref,d){d=d||0;if(d>4)return Promise.resolve({ok:false,body:''});
return new Promise(res=>{const h=new URL(u).host,n=Date.now();const w=Math.max(0,(last[h]||0)+MIN_GAP-n);last[h]=n+w;
setTimeout(()=>{const mod=u.startsWith('https')?https:http;
const rq=mod.request(u,{headers:{'User-Agent':UA,'Accept':'text/html,*/*;q=0.8',...(ref?{Referer:ref}:{})},timeout:25000},r=>{
if(r.statusCode>=300&&r.statusCode<400&&r.headers.location){r.resume();return res(f(new URL(r.headers.location,u).toString(),u,d+1))}
const cs=[];r.on('data',c=>cs.push(c));r.on('end',()=>{let b=Buffer.concat(cs);
if((r.headers['content-encoding']||'').includes('gzip'))try{b=zlib.gunzipSync(b)}catch(e){}
res({ok:r.statusCode<400,code:r.statusCode,url:u,body:dec(b)})})});
rq.on('error',e=>res({ok:false,body:'',error:String(e)}));rq.on('timeout',()=>{rq.destroy();res({ok:false,body:'',error:'timeout'})});rq.end()},w)})}
const ctx={console,setTimeout,clearTimeout,Promise,JSON,encodeURIComponent,unescape,Date,Math};
ctx.window=ctx;ctx.global=ctx;
ctx.NativeBridge={fetch(a,id){const o=JSON.parse(a);f(o.url,o.referer).then(r=>ctx.__bridge(id,JSON.stringify(r)))}};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('app/assets/web/engine.js','utf8'),ctx);
const E=ctx.YuShuEngine;
(async()=>{
  const t0=Date.now();
  console.log('拉全量目录（24 页，限速 2.6s）…');
  const toc=await E.sources.bqg.toc('https://www.bpshu.cc/73917/',(p,t)=>{
    if(p%6===0) console.log(`  ${p}/${t}`);
  });
  console.log(`✓ 目录 ${toc.length} 章，耗时 ${((Date.now()-t0)/1000).toFixed(0)}s`);
  console.log('  首:',toc[0].title);
  console.log('  中:',toc[Math.floor(toc.length/2)].title);
  console.log('  尾:',toc[toc.length-1].title);
  // 顺序检查
  let bad=0;for(let i=1;i<toc.length;i++){if(toc[i].n<=toc[i-1].n)bad++;}
  console.log('  乱序处:',bad);

  console.log('\n抓 3 章正文验去广告…');
  let totalChars=0,totalAds=0;
  for(const idx of [0, Math.floor(toc.length/2), toc.length-1]){
    const lines=await E.sources.bqg.content(toc[idx].url);
    const ads=lines.filter(l=>E.isAd(l));
    const chars=lines.reduce((a,b)=>a+b.length,0);
    totalChars+=chars; totalAds+=ads.length;
    console.log(`  [${idx+1}] ${toc[idx].title} → ${lines.length}段 ${chars}字 广告${ads.length}`);
    console.log(`       ${lines[0]?lines[0].slice(0,50):'(空)'}`);
  }
  console.log(`\n合计 ${totalChars} 字，残留广告 ${totalAds} 行`);
  console.log(totalAds===0&&totalChars>2000?'\n✅ 全部通过':'\n⚠ 检查');
  process.exit(0);
})().catch(e=>{console.error('✗',e.message);process.exit(1)});
