// 极简 DOM 桩：验证 app.js 能初始化、渲染书架、不抛异常
const fs=require('fs'), vm=require('vm'), path=require('path');

function mkEl(tag){
  const e={
    tagName:tag.toUpperCase(), children:[], style:{setProperty(){}, },
    _cls:'', _text:'', innerHTML:'', src:'', value:'', disabled:false,
    className:'', onclick:null, oninput:null, onchange:null, onerror:null,
    oncontextmenu:null, onkeydown:null, offsetTop:0, offsetHeight:0, clientHeight:600,
    appendChild(c){ this.children.push(c); return c; },
    removeChild(c){ const i=this.children.indexOf(c); if(i>=0)this.children.splice(i,1); },
    setAttribute(){}, getAttribute(){return null;},
    addEventListener(){}, focus(){}, scrollIntoView(){},
    getElementsByTagName(){ return []; },
    get textContent(){return this._text;}, set textContent(v){this._text=v;},
    get className(){return this._cls;}, set className(v){this._cls=v;},
    get parentNode(){return null;}
  };
  return e;
}

const store={};
const els={};
const document={
  readyState:'complete',
  getElementById(id){ if(!els[id]) els[id]=mkEl('div'); return els[id]; },
  createElement:mkEl,
  createDocumentFragment(){ return mkEl('fragment'); },
  addEventListener(){}
};
const win={
  document, console, setTimeout, clearTimeout, Promise, JSON, Date, Math, parseInt, isNaN,
  localStorage:{ getItem:k=>store[k]===undefined?null:store[k], setItem:(k,v)=>{store[k]=String(v)}, removeItem:k=>{delete store[k]} },
  confirm:()=>true, alert:()=>{}, encodeURIComponent, unescape
};
win.window=win; win.global=win; win.self=win;

const ctx=vm.createContext(win);
try{
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/assets/web/engine.js'),'utf8'), ctx);
  console.log('engine.js 载入 OK, 源:', Object.keys(ctx.YuShuEngine.sources));
  vm.runInContext(fs.readFileSync(path.join(__dirname,'../../app/assets/web/app.js'),'utf8'), ctx);
  console.log('app.js 载入 OK（init 已执行）');
  console.log('书架渲染: shelfEmpty.display =', els['shelfEmpty'] && els['shelfEmpty'].style.display);
  console.log('标题:', els['title'] && els['title'].textContent);
  // 试试 __onBack
  console.log('__onBack 存在:', typeof ctx.__onBack);
  console.log('__onBack() 在书架页返回:', ctx.__onBack());
  // 试 doSearch 的空输入分支
  els['q'].value='';
  els['btnSearch'].onclick && els['btnSearch'].onclick();
  console.log('空搜索 toast:', els['toast'] && els['toast'].textContent);
}catch(e){
  console.error('✗ 崩溃:', e.message);
  console.error(e.stack.split('\n').slice(0,5).join('\n'));
  process.exit(1);
}
