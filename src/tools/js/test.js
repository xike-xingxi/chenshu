const path=require('path');
const fs=require('fs'), https=require('https'), http=require('http'), zlib=require('zlib');
const {URL}=require('url');
const UA='Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const MIN_GAP=2600; const last={};
function decode(buf){
  const head=buf.slice(0,2048).toString('latin1');
  const m=/charset\s*=\s*["']?([\w-]+)/i.exec(head);
  const trys=[]; if(m) trys.push(m[1]); trys.push('utf-8','gbk');
  for(const enc of trys){ try{ return new TextDecoder(enc).decode(buf); }catch(e){} }
  return buf.toString('utf8');
}
function doFetch(url, referer, depth){
  depth=depth||0;
  if(depth>4) return Promise.resolve({ok:false,code:0,error:'too many redirects',body:''});
  return new Promise((resolve)=>{
    const host=new URL(url).host; const now=Date.now();
    const wait=Math.max(0,(last[host]||0)+MIN_GAP-now); last[host]=now+wait;
    setTimeout(()=>{
      const mod=url.startsWith('https')?https:http;
      const req=mod.request(url,{headers:{'User-Agent':UA,'Accept':'text/html,*/*;q=0.8',
        'Accept-Language':'zh-CN,zh;q=0.9',...(referer?{'Referer':referer}:{})},timeout:25000},(res)=>{
        if(res.statusCode>=300&&res.statusCode<400&&res.headers.location){
          const nxt=new URL(res.headers.location,url).toString();
          res.resume();
          return resolve(doFetch(nxt,url,depth+1));
        }
        const cs=[]; res.on('data',c=>cs.push(c));
        res.on('end',()=>{
          let buf=Buffer.concat(cs);
          if((res.headers['content-encoding']||'').includes('gzip')){try{buf=zlib.gunzipSync(buf);}catch(e){}}
          resolve({ok:res.statusCode>=200&&res.statusCode<400,code:res.statusCode,url,body:decode(buf)});
        });
      });
      req.on('error',e=>resolve({ok:false,code:0,error:String(e),body:''}));
      req.on('timeout',()=>{req.destroy();resolve({ok:false,code:0,error:'timeout',body:''});});
      req.end();
    }, wait);
  });
}
const vm=require('vm');
const ctx={console,setTimeout,clearTimeout,Promise,JSON,encodeURIComponent,unescape,Date,Math};
ctx.window=ctx; ctx.global=ctx;
// 提供 NativeBridge，引擎会调 NativeBridge.fetch(argsJson, id)，回调走 window.__bridge
ctx.NativeBridge={
  fetch(argsJson, id){
    const a=JSON.parse(argsJson);
    doFetch(a.url,a.referer).then(r=>{ ctx.__bridge(id, JSON.stringify(r)); });
  }
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/assets/web/engine.js'),'utf8'), ctx);
const E=ctx.YuShuEngine;
console.log('源:',Object.keys(E.sources));

(async()=>{
  console.log('\n=== 搜索 蛊真人 ===');
  const t0=Date.now();
  const res=await E.searchAll('蛊真人');
  console.log('结果',res.length,'条 耗时',((Date.now()-t0)/1000).toFixed(1)+'s');
  res.forEach((r,i)=>console.log(`  [${i}] ${r.sourceName} ${r.name} ${r.url}`));

  const target=res.find(r=>r.name==='蛊真人'&&r.source==='bqg')||res.find(r=>r.name==='蛊真人')||res[0];
  console.log('\n=== 详情 ===');
  const d=await E.sources[target.source].detail(target.url);
  console.log(JSON.stringify(d,null,1));

  console.log('\n=== 正文（第10章）===');
  // 为了快，不拉全目录，直接抓已知章节
  const known={bqg:'https://www.ibiquge.cc/73917/1089366.html',
               pt:'https://www.ptwxz.net/64898136783/4651.html'};
  for(const k of ['bqg','pt']){
    try{
      const lines=await E.sources[k].content(known[k]);
      console.log(`[${k}] ${lines.length} 段 ${lines.reduce((a,b)=>a+b.length,0)} 字`);
      lines.slice(0,3).forEach(l=>console.log('   >',l.slice(0,65)));
      const ads=lines.filter(l=>E.isAd(l));
      console.log('   残留广告:',ads.length, ads.slice(0,3));
    }catch(e){ console.log(`[${k}] 失败:`,e.message); }
  }
  process.exit(0);
})();
