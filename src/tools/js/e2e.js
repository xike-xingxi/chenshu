// 端到端：真实网络 + app.js 的完整流程（搜索→详情→书架→正文）
const fs=require('fs'), vm=require('vm'), path=require('path');
const https=require('https'), http=require('http'), zlib=require('zlib');
const {URL}=require('url');
const UA='Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';
const MIN_GAP=2600, last={};
function decode(buf){const h=buf.slice(0,2048).toString('latin1');const m=/charset\s*=\s*["']?([\w-]+)/i.exec(h);
  const t=[];if(m)t.push(m[1]);t.push('utf-8','gbk');
  for(const e of t){try{return new TextDecoder(e).decode(buf)}catch(x){}}return buf.toString('utf8')}
function doFetch(u,ref,depth){
  depth=depth||0;
  if(depth>4)return Promise.resolve({ok:false,code:0,error:'redirects',body:''});
  return new Promise(res=>{
    const h=new URL(u).host, now=Date.now();
    const w=Math.max(0,(last[h]||0)+MIN_GAP-now); last[h]=now+w;
    setTimeout(()=>{
      const mod=u.startsWith('https')?https:http;
      const req=mod.request(u,{headers:{'User-Agent':UA,'Accept':'text/html,*/*;q=0.8',
        'Accept-Language':'zh-CN,zh;q=0.9',...(ref?{Referer:ref}:{})},timeout:25000},r=>{
        if(r.statusCode>=300&&r.statusCode<400&&r.headers.location){
          r.resume(); return res(doFetch(new URL(r.headers.location,u).toString(),u,depth+1));
        }
        const cs=[];r.on('data',c=>cs.push(c));
        r.on('end',()=>{let b=Buffer.concat(cs);
          if((r.headers['content-encoding']||'').includes('gzip'))try{b=zlib.gunzipSync(b)}catch(e){}
          res({ok:r.statusCode>=200&&r.statusCode<400,code:r.statusCode,url:u,body:decode(b)})});
      });
      req.on('error',e=>res({ok:false,code:0,error:String(e),body:''}));
      req.on('timeout',()=>{req.destroy();res({ok:false,code:0,error:'timeout',body:''})});
      req.end();
    },w);
  });
}

// DOM 桩
function mkEl(tag){
  const e={tagName:tag.toUpperCase(),children:[],style:{setProperty(){}},_cls:'',_text:'',
    innerHTML:'',src:'',value:'',disabled:false,className:'',onclick:null,oninput:null,
    onchange:null,onerror:null,oncontextmenu:null,onkeydown:null,
    offsetTop:0,offsetHeight:0,clientHeight:600,
    appendChild(c){this.children.push(c);return c},
    removeChild(c){const i=this.children.indexOf(c);if(i>=0)this.children.splice(i,1)},
    setAttribute(){},getAttribute(){return null},addEventListener(){},focus(){},scrollIntoView(){},
    getElementsByTagName(){return []},
    get textContent(){return this._text},set textContent(v){this._text=v},
    get className(){return this._cls},set className(v){this._cls=v},
    get parentNode(){return null}};
  return e;
}
const store={}, _els={};
const els=new Proxy(_els,{
  get(t,k){ if(typeof k!=='string') return t[k]; if(!t[k]) t[k]=mkEl('div'); return t[k]; },
  has(){return true},
  set(t,k,v){t[k]=v;return true}
});
const document={readyState:'complete',
  getElementById(id){return els[id]},
  createElement:mkEl, createDocumentFragment(){return mkEl('fragment')}, addEventListener(){}};

const win={document,console,setTimeout,clearTimeout,Promise,JSON,Date,Math,parseInt,isNaN,
  localStorage:{getItem:k=>store[k]===undefined?null:store[k],setItem:(k,v)=>{store[k]=String(v)},removeItem:k=>{delete store[k]}},
  confirm:()=>true,alert:()=>{},encodeURIComponent,unescape};
win.window=win;win.global=win;win.self=win;

// 原生桥（真实网络）
const cbs={};
win.NativeBridge={fetch(a,id){const o=JSON.parse(a);doFetch(o.url,o.referer).then(r=>{if(cbs[id])cbs[id](JSON.stringify(r))})}};
win.__bridge=function(id,payload){const c=cbs[id];if(c){delete cbs[id];c(payload)}};

const ctx=vm.createContext(win);
vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/assets/web/engine.js'),'utf8'),ctx);
// 劫持 pending 注册：engine.js 内部 pending 是闭包，__bridge 由它定义
vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/assets/web/app.js'),'utf8'),ctx);

// 让 engine 的 __bridge 能工作：它把回调存内部 pending，通过 window.__bridge 派发
// 我们的 NativeBridge.fetch 收到 id 后需要调用 engine 的 __bridge
// 重新接线：engine.js 定义 window.__bridge 时把原函数保存下来
const realBridge = win.__bridge;
win.NativeBridge.fetch=function(a,id){
  const o=JSON.parse(a);
  doFetch(o.url,o.referer).then(r=>{ realBridge(id, JSON.stringify(r)); });
};

(async()=>{
  console.log('=== 1. 搜索 ===');
  els['q'].value='蛊真人';
  els['btnSearch'].onclick();
  // 等结果
  for(let i=0;i<40&&!els['searchList'].children.length;i++) await new Promise(r=>setTimeout(r,500));
  const items=els['searchList'].children;
  console.log('结果条数:',items.length);
  console.log('提示:',els['searchHint'].textContent);
  if(!items.length){console.log('✗ 搜索无结果');process.exit(1)}

  console.log('\n=== 2. 点第一条进详情 ===');
  // 找「蛊真人」精确匹配那条
  let target=null;
  for(const it of items){
    const info=it.children[0];
    const nm=info&&info.children[0]&&info.children[0].textContent;
    if(nm==='蛊真人'){target=it;break}
  }
  if(!target) target=items[0];
  console.log('选中:',target.children[0].children[0].textContent);
  target.onclick();
  for(let i=0;i<40&&!els['detailBox'].children.length;i++) await new Promise(r=>setTimeout(r,500));
  const db=els['detailBox'];
  console.log('detailBox 子节点数:', db.children.length);
  const dump=function(e,d){
    if(!e||d>3) return;
    console.log('  '.repeat(d)+'- '+e.className+' ['+(e.textContent||'').slice(0,40)+']');
    (e.children||[]).forEach(function(c){dump(c,d+1)});
  };
  db.children.forEach(function(c){dump(c,1)});

  // 找操作按钮组
  let acts=null;
  db.children.forEach(function(c){ if(c.className==='d-actions') acts=c; });
  if(!acts){ console.log('✗ 没找到按钮组'); process.exit(1); }
  console.log('操作按钮:', acts.children.map(function(b){return b.textContent}));

  console.log('\n=== 3. 加入书架 ===');
  acts.children[1].onclick();
  console.log('书架数量:',els['shelfList'].children.length);
  console.log('toast:',els['toast'].textContent);

  console.log('\n=== 4. 开始阅读 → 拉目录（只验前 2 页，全量太慢）===');
  // 直接调引擎抓目录第一页验证结构
  const E=ctx.YuShuEngine;
  const toc1=await E.sources.bqg.toc('https://www.bpshu.cc/73917/');
  console.log('目录章数:',toc1.length);
  console.log('  首:',toc1[0].title);
  console.log('  尾:',toc1[toc1.length-1].title);

  console.log('\n=== 5. 抓正文 ===');
  const lines=await E.sources.bqg.content(toc1[9].url);
  console.log('章:',toc1[9].title);
  console.log('段数:',lines.length,'字数:',lines.reduce((a,b)=>a+b.length,0));
  console.log('前2段:');
  lines.slice(0,2).forEach(l=>console.log('   >',l.slice(0,60)));

  console.log('\n=== 6. 全部通过 ===');
  process.exit(0);
})().catch(e=>{console.error('✗',e.message);console.error(e.stack.split('\n').slice(0,4).join('\n'));process.exit(1)});
