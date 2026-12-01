// 在 Node 里跑网页层引擎：把 NativeBridge.fetch 用 Node 的 http 实现，验证规则与 Python 版一致
const fs=require('fs'), path=require('path'), https=require('https'), http=require('http'), zlib=require('zlib');
const {URL}=require('url');

const UA='Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const MIN_GAP=2600; const last={};

function decode(buf, headers){
  const head=buf.slice(0,2048).toString('latin1');
  const m=/charset\s*=\s*["']?([\w-]+)/i.exec(head);
  const trys=[]; if(m) trys.push(m[1]); trys.push('utf-8','gbk');
  for(const enc of trys){
    try{ return new TextDecoder(enc).decode(buf); }catch(e){}
  }
  return buf.toString('utf8');
}

function doFetch(url, referer){
  return new Promise((resolve)=>{
    const host=new URL(url).host;
    const now=Date.now();
    const wait=Math.max(0, (last[host]||0)+MIN_GAP-now);
    last[host]=now+wait;
    setTimeout(()=>{
      const mod=url.startsWith('https')?https:http;
      const req=mod.request(url,{headers:{
        'User-Agent':UA,
        'Accept':'text/html,application/xhtml+xml,*/*;q=0.8',
        'Accept-Language':'zh-CN,zh;q=0.9',
        ...(referer?{'Referer':referer}:{})
      }, timeout:25000},(res)=>{
        const chunks=[];
        res.on('data',c=>chunks.push(c));
        res.on('end',()=>{
          let buf=Buffer.concat(chunks);
          if((res.headers['content-encoding']||'').includes('gzip')){
            try{buf=zlib.gunzipSync(buf);}catch(e){}
          }
          resolve({ok:res.statusCode>=200&&res.statusCode<400, code:res.statusCode, url, body:decode(buf)});
        });
      });
      req.on('error',e=>resolve({ok:false,code:0,error:String(e),body:''}));
      req.on('timeout',()=>{req.destroy();resolve({ok:false,code:0,error:'timeout',body:''});});
      req.end();
    }, wait);
  });
}

// 假 DOM
const callbacks={}; let seq=0;
global.window={};
global.NativeBridge={
  fetch(argsJson, cb){
    const a=JSON.parse(argsJson);
    doFetch(a.url,a.referer).then(r=>{
      if(callbacks[cb]) callbacks[cb](JSON.stringify(r));
    });
  }
};
global.window.NativeBridge=global.NativeBridge;
global.__bridge=function(id,payload){
  const cb=callbacks[id];
  if(cb){ delete callbacks[id]; cb(payload); }
};
// 让 engine.js 的 pending 机制生效：劫持 pending 注册
const origSet=Object.prototype;
// engine.js 会把 pending[id] 存起来，__bridge 由它自己定义，所以我们需要反过来
// 直接加载 engine.js，它会覆盖 window.__bridge
const src=fs.readFileSync(path.join(__dirname,'../../app/assets/web/engine.js'),'utf8');
const vm=require('vm');
const ctx={window:global.window, console, setTimeout, clearTimeout, Promise, JSON, encodeURIComponent, unescape, Date, Math};
ctx.window=ctx;
ctx.global=ctx;
vm.createContext(ctx);
vm.runInContext(src, ctx);
const E=ctx.window.YuShuEngine;
console.log('引擎加载:', !!E, '| 源:', Object.keys(E.sources||{}));

module.exports={E, doFetch};
