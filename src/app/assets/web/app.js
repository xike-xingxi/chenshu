/*
 * 沉书 · 应用层
 * 书架 / 搜索 / 详情 / 目录 / 阅读器 / 离线下载
 */
(function (global) {
    'use strict';

    var E = global.YuShuEngine;

    // 统一走引擎的桥调用：JS 侧只传 JSON + 回调，由 engine.js 管 id 与派发。
    // 千万别直接 NativeBridge.xxx(json, function(){}) —— @JavascriptInterface 的第二个参数
    // 是 String，传函数会被序列化成函数源码字符串，回调永远不回来。
    function callNative(method, args, cb) {
        if (E && E.callNative) { E.callNative(method, args, cb); return; }
        cb && cb({ ok: false, error: 'no bridge' });
    }

    // ─────────── 存储 ───────────
    var LS = {
        get: function (k, d) {
            try {
                var v = global.localStorage.getItem('ys_' + k);
                return v === null ? d : JSON.parse(v);
            } catch (e) { return d; }
        },
        set: function (k, v) {
            try {
                global.localStorage.setItem('ys_' + k, JSON.stringify(v));
                return true;
            } catch (e) {
                return false;   // 存不下（配额满）要让调用方知道
            }
        }
    };

    // ─────────── 状态 ───────────
    var S = {
        view: 'shelf',
        section: LS.get('section', 'novel'),   // 首页当前板块：novel=小说 comic=漫画
        // 各子页（历史/下载/追更/书架）各自记着自己看的是小说还是漫画
        subSect: LS.get('subSect', { history: 'novel', downloads: 'novel',
                                     updates: 'novel', bookshelf: 'novel' }),
        sectCtx: 'home',   // 头部页签当前作用在哪：'home' 或子页名，null=不显示
        shelf: LS.get('shelf', []),       // [{id,name,author,cover,source,url,intro,progress:{ci,scroll}}]
        // 下载任务表：bookId -> job。可同时跑多本，浮条显示合计进度。
        // （以前是单个 S.dlJob，下第二本直接弹「已经有一个任务在跑了」）
        dlJobs: {},
        results: [],
        book: null,                        // 当前详情
        toc: [],
        chapterIndex: 0,
        chapterLines: [],
        readingBookId: null,
        settings: LS.get('settings', {
            font: 18, line: 190, theme: 'xk',
            readMode: 'scroll'      // 阅读模式：scroll 滚动 / page 翻页
        }),
        user: LS.get('user', { name: '', avatar: '' }),
        history: LS.get('history', []),      // [{id,name,author,cover,source,url,ci,title,t}]
        searchHistory: LS.get('searchHistory', []),   // 最近搜过、搜到过东西的词
        updates: LS.get('updates', {}),      // {bookId: {lastTitle,lastCount,newCount,t}}
        rankPath: 'goodnum|1',
        downloadStop: false,
        dlJob: null,        // 后台下载任务（同时在跑的只有一个）

        // ── 漫画板自己的状态，和小说那边完全分开 ──
        comicRegion: 'all',             // 合并后的分类 key（cn/jp/kr/west/es/fr...）
        comicGroups: [],                // [{src,name,list}] 首页按源分组的结果，加载更多要往里追加
        // 当前打开这部漫画/这一话属于哪个源。用户不再手动选源，
        // 但详情→目录→阅读器这条链必须记住它是从哪来的，否则取错接口。
        comicSrc: 'gdm',
        comicRank: 'hots',
        comicPage: 1,                   // 地区页的页码
        comicLoading: false,
        comicList: [],                  // 当前榜单结果
        comicResults: [],               // 搜索结果
        comicSearchHistory: LS.get('comicSearchHistory', []),
        comic: null,                    // 当前漫画详情
        comicToc: [],
        comicIndex: 0,
        comicImgs: [],
        comicHistory: LS.get('comicHistory', []),  // [{src,slug,name,cover,url,ci,title,n,t}]
        // 漫画书架（加入书架/追更）：和小说书架分开存，两边互不干扰。
        // 小说那边是 S.shelf，这里叫 comicShelf，键名也不一样。
        comicShelf: LS.get('comicShelf', []),
        comicTocSeg: 0,
        novelTocSeg: 0,
        // 目录的顺序（正序/倒序）和分段。两个板块各记各的，切回来还是上次那样。
        tocAsc: LS.get('tocAsc', { novel: true, comic: true }),      // [{src,slug,name,cover,url,author,status}]
        comicUpdates: LS.get('comicUpdates', {})   // {slug: {lastCount,lastTitle,newCount,t}}
    };

    /** 合并后的分类条：国/日/韩/欧美/西语/法语… 一条全给，用户不用再选源 */
    function comicRegions() {
        var M = (window.YuShuEngine && window.YuShuEngine.manga) || null;
        if (!M) return [{ key: 'all', name: '全部' }];
        return M.regions || M.gdmRegions || [{ key: 'all', name: '全部' }];
    }

    /** 重画地区/语种那一条 */
    function renderComicRegions() {
        var box = $('comicRegion');
        if (!box) return;
        var list = comicRegions();
        // 换了源，之前选的分类可能不在这条里了，回到「全部」
        var ok = false;
        for (var i = 0; i < list.length; i++) if (list[i].key === S.comicRegion) ok = true;
        if (!ok) S.comicRegion = 'all';

        box.innerHTML = '';
        for (var j = 0; j < list.length; j++) {
            (function (item) {
                var b = el('button', 'rank-tab' + (item.key === S.comicRegion ? ' active' : ''), item.name);
                b.setAttribute('data-region', item.key);
                b.onclick = function () {
                    if (item.key === S.comicRegion) return;
                    S.comicRegion = item.key;
                    S.comicList = [];
                    S.comicPage = 1;
                    renderComicHome();
                };
                box.appendChild(b);
            })(list[j]);
        }
    }

    var HISTORY_MAX = 100;
    // 目录一屏铺多少行。50 是手机上一屏多的量，100 会略长但也好滑。
    // 几千话的漫画一次铺完会卡（DOM 节点太多），所以分段铺。
    var TOC_SEG_SIZE = 50;
    var SEARCH_HISTORY_MAX = 7;   // 宝宝要的：最近 7 条

    // ─────────── DOM ───────────
    function $(id) { return document.getElementById(id); }
    function el(tag, cls, text) {
        var e = document.createElement(tag);
        if (cls) e.className = cls;
        if (text !== undefined && text !== null) e.textContent = text;
        return e;
    }

    var views = ['shelf', 'comic', 'bookshelf', 'mine', 'search', 'detail', 'toc', 'read',
                 'history', 'downloads', 'updates', 'settings', 'storage',
                 'comic-search', 'comic-detail', 'comic-toc', 'comic-read'];

    // 各视图的标题与返回去向
    var VIEW_TITLE = {
        shelf: '沉书', bookshelf: '我的书架', mine: '我的',
        search: '搜索', detail: '书籍详情',
        toc: '目录', read: '阅读', history: '观看历史', comic: '漫画',
        downloads: '离线下载', updates: '追更', settings: '设置',
        storage: '存储',
        'comic-search': '搜漫画', 'comic-detail': '漫画详情',
        'comic-toc': '话目录', 'comic-read': '看漫画'
    };

    function showView(name) {
        var prevView = S.view;
        // 进目录页时记下来源 tab，让底部高亮跟着来源走而不是死认「书架」
        if (name === 'toc' || name === 'comic-toc') {
            if (DISCOVER_VIEWS[prevView]) TOC_TAB_SRC = 'discover';
            else if (prevView && prevView !== 'toc' && prevView !== 'comic-toc') {
                TOC_TAB_SRC = TAB_OF[prevView] || TOC_TAB_SRC || 'shelf';
            }
            // 从另一个目录页转过来（小说目录 ↔ 漫画目录）就保留原来的来源
        }
        S.view = name;
        // 切页面时把后台下载进度条的状态同步一下（它不随视图隐藏）
        try { renderDlBar(); } catch (e) {}
        // 换了页面就把滚动位置归零，否则从目录深滚处切回主页会停在半空
        if (prevView !== name) {
            try { document.body.scrollTop = 0; } catch (e) {}
        }
        for (var i = 0; i < views.length; i++) {
            var v = $('view-' + views[i]);
            // ⚠️ 这里是在整体重写 className，写漏的类会被抹掉。
            // 小说详情和漫画详情都需要 .detail-view（撑满一屏 + 纵向 flex，
            // 才能让上面内容滚、下面按钮条钉在屏幕最底），
            // 之前漏了 comic-detail，按钮条就跟着内容一起滚走了。
            if (v) v.className = 'view' + (views[i] === name ? ' active' : '') +
                (views[i] === 'read' ? ' reader theme-' + S.settings.theme : '') +
                (views[i] === 'comic-read' ? ' comic-reader' : '') +
                (views[i] === 'detail' || views[i] === 'comic-detail' ? ' detail-view' : '');
        }
        var showTop = name !== 'read' && name !== 'comic-read';
        // ⚠️ #topbar 永远保持显示，不能跟着 showTop 藏。
        // 它不是空白，是专门留给硬件合成层黑带的占位高度：
        // 藏掉之后阅读页自己的 .read-top 会顶进那块黑带里，返回键被盖住点不到。
        // 根页面不显示返回键：首页(小说/漫画) 和底部四个 tab 各自的第一页。
        // 这些页面上"返回"没有去处，给了按钮反而让人困惑。
        // 搜索页也隐藏：它自己的返回键已经嵌在搜索行里了，别再重复一个。
        var isRoot = (name === 'shelf' || name === 'comic' || name === 'bookshelf'
                   || name === 'downloads' || name === 'mine' || name === 'search');
        $('btnBack').style.display = isRoot ? 'none' : 'flex';
        // 头部条右边那条「小说 / 漫画」：
        //   首页 -> 切板块（换视图）
        //   历史/下载/追更/书架 -> 切这一页看哪边的内容（筛数据）
        //   其余页（详情/目录/阅读/设置…）没有分区概念，收起来
        var SECT_PAGES = { bookshelf: 'bookshelf', history: 'history',
                           downloads: 'downloads', updates: 'updates' };
        var isHome = (name === 'shelf' || name === 'comic');
        var subKey = SECT_PAGES[name] || null;
        S.sectCtx = isHome ? 'home' : (subKey || null);
        var st = $('sectTabs');
        if (st) st.style.display = (isHome || subKey) ? 'flex' : 'none';
        if (subKey) syncSubSect(subKey);
        else if (isHome) syncSectTabs();
        // 顶栏只是占位（那块是黑带），导航条才是真正显示标题+返回键的一行。
        // 占位必须一直在：它撑出来的高度正好让 .read-top 落在黑带下面。
        var tb = $('topbar');
        if (tb) tb.style.display = 'block';
        // 两种阅读页（小说 read / 漫画 comic-read）都算「阅读中」，
        // 它们各自有顶栏，不用再叠一条「沉书」。
        // ⚠️ 这里原来只判断 read，漫画阅读页就把导航条留着了。
        var isReading = (name === 'read' || name === 'comic-read');
        var nb = $('headBar');
        if (nb) nb.style.display = isReading ? 'none' : 'flex';
        // 阅读页要藏掉「沉书」那条导航条。inline style 被覆盖过一次，
        // 所以在 body 上挂个 in-read 类，由 CSS 用 !important 强杀。
        // 只杀 #headBar —— #topbar 是黑带占位，杀了返回键就没了。
        // ⚠️ 必须用 classList：原来整串赋回 document.body.className，
        // 会把 background 图那边挂的 has-bg 一起抹掉（每次翻页背景图都闪没）。
        if (document.body.classList) {
            // ⚠️ comic-read 也要算「阅读中」。
            // 原来只判断 read，漫画阅读页就留着 #topbar 那 50px 占位和
            // 「沉书」那条导航条 —— 正文顶上多出一段蓝带 + 一条黑栏，
            // 看着像页面没铺满。漫画阅读器的顶栏自己会吃 safe-top。
            if (name === 'read' || name === 'comic-read') document.body.classList.add('in-read');
            else document.body.classList.remove('in-read');
        }
        // 离开阅读页顺手把目录抽屉收掉，免得下次进来它还开着。
        // 小说和漫画各有一个抽屉，两个都要收。
        if (name !== 'read') {
            var _tr = $('rdTocTray'); if (_tr) _tr.className = 'rd-toc-tray';
            var _tm = $('rdTocMask'); if (_tm) _tm.className = 'rd-toc-mask';
        }
        if (name !== 'comic-read') {
            var _ctr = $('cRdTocTray'); if (_ctr) _ctr.className = 'rd-toc-tray';
            var _ctm = $('cRdTocMask'); if (_ctm) _ctm.className = 'rd-toc-mask';
        }
        // 阅读页是满屏自己一套上下栏的，全局底栏浮在上面会挡住「上一章/目录/下一章」。
        // ⚠️ 同样必须包含 comic-read —— 漏了它，漫画阅读页的「上一话/目录/下一话」
        // 就被浮起的 tabbar 压住，还会被挤出可视区（截图里那三颗按钮掉到下面）。
        var tabbarEl = $('tabbar');
        if (tabbarEl) tabbarEl.style.display = isReading ? 'none' : 'flex';
        var bd = $('btnDrawer'); if (bd) bd.style.display = 'none';
        if (VIEW_TITLE[name]) setTitle(VIEW_TITLE[name]);
        // 侧边栏高亮当前页
        var navs = document.querySelectorAll ? document.querySelectorAll('.drawer-item') : [];
        for (var n = 0; n < navs.length; n++) {
            var go = navs[n].getAttribute('data-go');
            navs[n].className = 'drawer-item' + (go === name ? ' active' : '');
        }
        syncTabs(name);
        rememberView(name);   // 记住停在哪一页，切后台被回收后能回到原位
    }

    // 底部 tab 高亮：把视图映射到 tab
    var TAB_OF = {
        shelf: 'discover', search: 'discover', detail: 'discover',
        comic: 'discover', 'comic-search': 'discover', 'comic-detail': 'discover',
        bookshelf: 'shelf',
        history: 'mine', updates: 'mine',
        downloads: 'local', settings: 'mine', mine: 'mine', storage: 'mine',
        read: null, 'comic-read': null
    };
    // 目录页（toc / comic-toc）不写死在 TAB_OF 里 ——
    // 它从哪儿进来就点亮哪个 tab：
    //   从「发现」的详情页点「看目录」→ 应该还是「发现」
    //   从「书架」点书 / 点「检查全部」→ 应该还是「书架」
    // 原来硬映射成 'shelf'，于是从简介点目录，底部「书架」莫名亮起，
    // 看起来像"目录页占用了书架"。
    var TOC_TAB_SRC = null;   // 记住进目录页时是从哪个 tab 来的
    // 这些都是「发现」板块里的页，从它们进目录就算发现来的
    var DISCOVER_VIEWS = {
        shelf: 1, search: 1, detail: 1,
        comic: 1, 'comic-search': 1, 'comic-detail': 1
    };
    function tabOfView(view) {
        if (view === 'toc' || view === 'comic-toc') {
            return TOC_TAB_SRC || 'shelf';
        }
        return TAB_OF[view];
    }
    function syncTabs(view) {
        var cur = tabOfView(view);
        var tabs = document.querySelectorAll ? document.querySelectorAll('#tabbar .tab') : [];
        for (var i = 0; tabs && i < tabs.length; i++) {
            var t = tabs[i].getAttribute('data-tab');
            tabs[i].className = 'tab' + (t === cur ? ' active' : '');
        }
        // 阅读页全屏，把 tab 藏掉
        var bar = $('tabbar');
        var hide = (view === 'read' || view === 'comic-read');
        if (bar) bar.style.display = hide ? 'none' : 'flex';
    }

    // ─────────── 侧边栏 ───────────
    // 侧边栏已经并进「我的」页，这两个函数只为兼容老调用点保留
    function openDrawer() { showView('mine'); }
    function closeDrawer() {}

    function renderDrawerCounts() {
        var el1 = $('mrShelf');
        if (el1) el1.textContent = S.shelf.length || '';

        var dl = 0;
        for (var i = 0; i < S.shelf.length; i++) if (S.shelf[i].offline) dl++;
        var el2 = $('mrDl');
        if (el2) el2.textContent = dl || '';

        // 「我的书架和追更」是小说+漫画共用一个入口，徽标要把两边加起来，
        // 不然加了漫画、这个数还一直是 0，看着像没加进去。
        var upd = 0;
        for (var k in S.updates) if (S.updates[k].newCount > 0) upd += S.updates[k].newCount;
        var cupd = 0;
        for (var ck in S.comicUpdates) {
            if (S.comicUpdates[ck] && S.comicUpdates[ck].newCount > 0) {
                cupd += S.comicUpdates[ck].newCount;
            }
        }
        var sumUpd = upd + cupd;
        var el3 = $('mrUpd');
        if (el3) el3.textContent = sumUpd > 0 ? sumUpd : '';

        // 观看历史条数（同样两个板块合起来算）
        var elH = $('mrHist');
        if (elH) {
            var sumHist = S.history.length + ((S.comicHistory && S.comicHistory.length) || 0);
            elH.textContent = sumHist > 0 ? sumHist : '';
        }


        var nmEl = $('mineThemeNow');
        if (nmEl) {
            nmEl.textContent = THEME_NAME[S.settings.theme] || '小可';
        }

        // 用户资料：名字在中间，两侧是小说/漫画各自的统计
        var name = S.user.name || '未登录';
        var un = $('mineName');
        if (un) un.textContent = name;

        // 左：小说。右：漫画。两边各两个数，数一样宽（tabular-nums）不跳。
        function putNum(id, n) {
            var e = $(id);
            if (e) e.textContent = n > 999 ? '999+' : String(n);
        }
        putNum('mhNovelShelf', S.shelf.length);
        putNum('mhNovelHist', S.history.length);
        // 漫画：历史 = 看过的；书架 = 加进书架的（S.comicShelf）
        var cHist = (S.comicHistory && S.comicHistory.length) || 0;
        putNum('mhComicShelf', (S.comicShelf && S.comicShelf.length) || 0);
        putNum('mhComicHist', cHist);
        var av = $('mineAvatar');
        if (!av) return;
        // 先清空（老 WebView 对 innerHTML='' 支持没问题，但要连 textContent 一起清）
        av.innerHTML = '';
        av.textContent = '';
        if (S.user.avatar) {
            var im = el('img');
            im.onerror = function () {
                // 图片挂了就退回文字头像
                av.innerHTML = '';
                av.textContent = name === '未登录' ? '沉' : name.charAt(0);
            };
            im.src = S.user.avatar;
            av.appendChild(im);
        } else {
            av.textContent = name === '未登录' ? '沉' : name.charAt(0);
        }
    }

    function setTitle(t) {
        // 标题显示在导航条里（#title 在顶栏，那块被黑带盖着，看不见）
        var nt = $('navTitle');
        if (nt) nt.textContent = t;
        var t2 = $('title');
        if (t2) t2.textContent = t;
    }

    var toastTimer = null;
    function toast(msg, ms) {
        var t = $('toast');
        t.textContent = msg;
        t.className = 'toast show';
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(function () { t.className = 'toast'; }, ms || 2200);
    }

    // ── 给所有异步链路套一个统一闹钟 ──
    // 和首页推荐同一个病：Promise 永远不 settle，遮罩就一直挂着，
    // 用户看到的是"转圈转到底"，其实根本没在等网络。
    // withTimeout 保证无论底层回不回，到点必定走 reject，界面一定能解开。
    function withTimeout(promise, ms, label) {
        ms = ms || 30000;
        return new Promise(function (resolve, reject) {
            var done = false;
            var timer = setTimeout(function () {
                if (done) return;
                done = true;
                var e = new Error((label || '请求') + '超时（' + Math.round(ms / 1000) + ' 秒没响应）');
                e.timeout = true;
                reject(e);
            }, ms);
            Promise.resolve(promise).then(function (v) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(v);
            }, function (e) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                reject(e);
            });
        });
    }

    /*
     * 统一的错误文案取值。
     * 以前各处写的是 (e && e.message ? e.message : e)，遇到桥返回的裸对象
     * 就 String(对象) → 「[object Object]」，用户完全看不出发生了什么。
     * 这里按几层兜：字符串 → message → error 字段 → HTTP 状态码 → 通用话术。
     */
    function errText(e) {
        if (!e) return '未知错误';
        if (typeof e === 'string') return e;
        if (e.message) return e.message;
        if (e.error) {
            // 桥的 error 字段常是内部代号，直接甩给用户等于没说
            if (e.error === 'network') return '网络请求失败';
            if (e.error === 'timeout') return '网络超时，请稍后重试';
            return e.error;
        }
        if (e.code) return 'HTTP ' + e.code;
        return '网络请求失败';
    }

    function loading(on, text) {
        var l = $('loading');
        l.style.display = on ? 'flex' : 'none';
        if (text) $('loadingText').textContent = text;
    }

    // ─────────── 书架 ───────────
    // 主页那块 #shelfSection 已经随改版移除（HTML 里 display:none 常驻隐藏），
    // 但 renderShelf() 每次启动还在往里建几十个 DOM 节点 —— 全是白干的。
    // 现在这里只做一件事：把书架页画出来。
    // 老的调用点（init、绑定、增删书）都不用改，行为完全一致。
    function renderShelf() {
        renderBookshelfPage();
    }

    // 独立的书架页（底部「书架」tab 进来）
    // 书架编辑态：进来后每本书上盖「置顶 / 删除」两个键，
    // 这段时间点封面不会进书，避免误触。
    var bsEditing = false;

    // 置顶的排前面，其余保持原顺序（稳定排序：只比较 top，不重排没标记的）
    function shelfOrdered() {
        var arr = S.shelf.slice();
        arr.sort(function (a, b) {
            var ta = a.top ? 1 : 0, tb = b.top ? 1 : 0;
            if (ta !== tb) return tb - ta;
            return 0;
        });
        return arr;
    }
    // 漫画书架同一个规则（字段名一样，都是 top）
    function comicShelfOrdered() {
        var arr = (S.comicShelf || []).slice();
        arr.sort(function (a, b) {
            var ta = a.top ? 1 : 0, tb = b.top ? 1 : 0;
            if (ta !== tb) return tb - ta;
            return 0;
        });
        return arr;
    }

    function renderBookshelfPage() {
        var list = $('bsList'), empty = $('bsEmpty'), cnt = $('bsCount');
        var eb = $('bsEdit');
        if (!list) return;
        list.innerHTML = '';
        if (cnt) cnt.textContent = S.shelf.length + ' 本';
        if (eb) {
            eb.textContent = bsEditing ? '完成' : '编辑';
            eb.className = 'bs-edit' + (bsEditing ? ' on' : '');
            // 空书架没什么可编辑的
            eb.style.display = S.shelf.length ? '' : 'none';
        }
        if (S.shelf.length === 0) {
            if (empty) empty.style.display = 'block';
            list.style.display = 'none';
            return;
        }
        if (empty) empty.style.display = 'none';
        list.style.display = 'grid';
        if (list.classList) list.classList.remove('comic-shelf');
        var ordered = shelfOrdered();
        for (var i = 0; i < ordered.length; i++) {
            (function (b) {
                var card = el('div', 'book-card' + (bsEditing ? ' editing' : ''));
                var cover = el('div', 'book-cover');
                var inner = el('div', 'cover-inner');
                if (b.cover) {
                    var img = el('img');
                    img.src = b.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        inner.textContent = b.name;
                    };
                    cover.appendChild(img);
                } else {
                    inner.textContent = b.name;
                    // 书架一渲染就顺手补封面，不用非得点进书里。
                    // 补到了会 renderBookshelfPage() 重绘，那时就走上面那条分支。
                    backfillCover(b, E.sources[b.source]);
                }
                cover.appendChild(inner);
                if (b.offline) card.appendChild(el('div', 'book-badge', '离线'));
                if (b.top) card.appendChild(el('div', 'book-pin', '置顶'));
                card.appendChild(cover);
                card.appendChild(el('div', 'book-name', b.name));
                var meta = b.progress ? ('读到 ' + (b.progress.ci + 1) + ' 章') : '未开始';
                card.appendChild(el('div', 'book-meta', meta));

                if (bsEditing) {
                    // 编辑态：封面盖一层操作条，点封面本身不触发进书
                    var ops = el('div', 'book-ops');
                    var pin = el('button', 'bop bop-pin', b.top ? '取消置顶' : '置顶');
                    pin.onclick = function (ev) {
                        if (ev && ev.stopPropagation) ev.stopPropagation();
                        b.top = b.top ? 0 : 1;
                        LS.set('shelf', S.shelf);
                        renderBookshelfPage();
                        toast(b.top ? '已置顶' : '已取消置顶');
                    };
                    var del = el('button', 'bop bop-del', '删除');
                    del.onclick = function (ev) {
                        if (ev && ev.stopPropagation) ev.stopPropagation();
                        if (!confirm('把《' + b.name + '》从书架移掉？')) return;
                        var idx = -1;
                        for (var k = 0; k < S.shelf.length; k++) {
                            if (S.shelf[k].id === b.id) { idx = k; break; }
                        }
                        if (idx >= 0) S.shelf.splice(idx, 1);
                        LS.set('shelf', S.shelf);
                        // 顺手把这本书的离线缓存也清掉，别留垃圾
                        try {
                            callNative('deleteBook', { bookId: b.id }, function () {
                                try { global.localStorage.removeItem('ys_offline_' + b.id); } catch (e) {}
                            });
                        } catch (e) {}
                        renderBookshelfPage();
                        renderDrawerCounts();
                        renderShelf();
                        toast('已移出书架');
                    };
                    ops.appendChild(pin);
                    ops.appendChild(del);
                    card.appendChild(ops);
                    card.onclick = function (ev) {
                        if (ev && ev.stopPropagation) ev.stopPropagation();
                    };
                } else {
                    card.onclick = function () { openBook(b); };
                }
                list.appendChild(card);
            })(ordered[i]);
        }
    }

    // 书架/离线/追更/预缓存四套数据的共同主键，必须稳定且不碰撞。
    // 取 url 末尾的书号当锚点；取不到就用整段路径末段 ——
    // 别用书名长度（同长度的不同书必撞）也别用 Date.now()（每次加都不一样）。
    //
    // 书号要求至少 3 位：/68803/ 、/book/12345.html 、abc_123 都算；
    // 而 /guzhenren2/ 这种只剩 1 位数字的，会落进路径锚点分支，稳定且唯一。
    // 少见的 1–2 位书号站点会走路径锚点（本来那类 URL 也会因为 'x'+长度 碰撞）。
    function bookIdOf(b) {
        if (!b) return '';
        var url = String(b.url || '');
        var m = url.match(/(\d{3,})(?:\.\w+)?\/?$/);
        if (m) return b.source + '_' + m[1];
        var seg = url.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
        seg = seg.replace(/\.\w+$/, '');        // 去掉 .html / .htm 后缀
        return b.source + '_s_' + (seg || 'x');
    }

    /**
     * 在书架里找这本书。
     *
     * ⚠️ 只按 url 找会漏：同一本书从不同入口进来时 url 可能是
     * 书籍页 / 章节页 / 带不带尾斜杠三种形态，findShelfBook 找不到
     * 就会 addToShelf 再插一条，于是同一本书在书架和下载列表里
     * 出现两遍（星稀反馈的「会显示两本书的下载文件」）。
     *
     * 所以除 url 外，再按几个维度兜底：
     *   1. 算出来的 bookId 相同
     *   2. 站点 + 书名 都相同
     * 命中任意一条就认为它是同一本，直接复用那条旧记录。
     */
    function findShelfBook(url, extra) {
        if (!url) return null;
        var i;
        // ① url 完全相同（原来的行为，最快）
        for (i = 0; i < S.shelf.length; i++) {
            if (S.shelf[i].url === url) return S.shelf[i];
        }
        var wantId = bookIdOf(extra && extra.url ? extra : { url: url, source: (extra && extra.source) || '' });
        // ② 去掉尾斜杠 / 查询串后相同
        var norm = function (u) {
            return String(u || '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();
        };
        var nUrl = norm(url);
        for (i = 0; i < S.shelf.length; i++) {
            if (norm(S.shelf[i].url) === nUrl) return S.shelf[i];
        }
        if (wantId) {
            // ③ 算出来的 id 相同
            for (i = 0; i < S.shelf.length; i++) {
                if (String(S.shelf[i].id) === String(wantId)) return S.shelf[i];
            }
        }
        // ④ 同站 + 同名 —— 这条是最后兜底：章节页 url 和书籍页 url
        //    算出来的 id 完全不同（一个是章节号），只能靠书名认。
        if (extra && extra.name && extra.source) {
            for (i = 0; i < S.shelf.length; i++) {
                var sb = S.shelf[i];
                if (sb.source === extra.source && sb.name === extra.name) return sb;
            }
        }
        return null;
    }

    function addToShelf(b) {
        var exist = findShelfBook(b.url, b);
        if (exist) return exist;
        var item = {
            id: bookIdOf(b),        // ← 和追更/历史/离线共用同一个算法，不自己算第二遍
            name: b.name, author: b.author || '', cover: b.cover || '',
            intro: b.intro || '', source: b.source, url: b.url,
            progress: null
        };
        S.shelf.unshift(item);
        LS.set('shelf', S.shelf);
        renderShelf();
        return item;
    }

    // 从书架移除一本。和漫画那边的 removeComicShelf 对称：
    // 只动书架，不碰阅读历史、不碰离线数据 —— 那是三份独立的东西。
    function removeFromShelf(url) {
        var out = [];
        for (var i = 0; i < S.shelf.length; i++) {
            if (S.shelf[i].url !== url) out.push(S.shelf[i]);
        }
        S.shelf = out;
        LS.set('shelf', out);
        renderShelf();
        renderDrawerCounts();
        try { renderUpdates(); } catch (e) {}
        try { renderDownloads(); } catch (e) {}
    }

    // ─────────── 主页推荐 ───────────

    // 同一个榜单路径，正在飞的那次请求复用，别重复发。
    // force=true（点「换一批」）时强制重新拉。
    var homeRankInflight = {};
    function loadHomeRank(force) {
        var key = S.rankPath || 'goodnum|1';
        if (!force && homeRankInflight[key]) return homeRankInflight[key];
        var p = E.getRank(key, force);
        homeRankInflight[key] = p;
        var clear = function () { delete homeRankInflight[key]; };
        p.then(clear, clear);
        return p;
    }

    // 首页书脊：拿榜单的书铺上去，只取前 N 本免得太多滑不动。
    // ⚠️ 书脊和推荐原来各自调一次 E.getRank()，同一个榜单请求发两遍，
    // 源站慢的时候等于白等两轮。现在合成一个 loadHomeRank()，一次请求两处共用。
    function renderRack(force) {
        Rack.init();
        loadHomeRank(force).then(function (list) {
            if (!list || !list.length) return;
            Rack.set(list.slice(0, 13));
        }).catch(function () {});
    }

    // 后台刷到新榜单时，如果当前看的正是那个榜，悄无声息换上去
    if (E && typeof E.onRankRefresh === 'function') {
        E.onRankRefresh(function (key, list) {
            if (key !== (S.rankPath || 'goodnum|1')) return;
            if (!list || !list.length) return;
            paintRank(list);
            Rack.set(list.slice(0, 13));
        });
    }

    // force=true 是用户点了「换一批」。
    // ⚠️ 这里绝不能先把列表清空写「正在加载…」：
    // 网络慢的时候那一行提示会一直挂着，看着就像卡死。
    // 正确做法是屏上原有的内容原样留着，后台换到了再整体替下去。
    function renderRank(force) {
        var hint = $('rankHint');
        var box = $('rankList');
        var hasContent = box.children.length > 0;

        if (!hasContent) hint.textContent = '正在加载推荐…';

        loadHomeRank(force).then(function (list) {
            if (!list.length) {
                if (!box.children.length) {
                    hint.textContent = '推荐加载失败，点「换一批」重试';
                }
                return;
            }
            hint.textContent = '';
            paintRank(list);
        }).catch(function (e) {
            if (!box.children.length) {
                hint.textContent = '推荐加载失败：' + errText(e);
            }
        });
    }

    // 把一批书铺成榜单行。抽出来是因为「首屏加载」和「后台刷新到新数据」
    // 都要走同一段渲染，不能各写一遍。
    function paintRank(list) {
        var box = $('rankList');
        if (!box) return;
        box.innerHTML = '';
        var frag = document.createDocumentFragment();
        for (var i = 0; i < list.length; i++) {
            (function (b, idx) {
                var row = el('div', 'rank-item');
                var no = el('div', 'rank-no' + (idx < 3 ? ' top' : ''), String(idx + 1));
                row.appendChild(no);

                var cov = el('div', 'rank-cover');
                // 占位文字必须包在 .rc-ph 里：封面盒子高度是 0（靠 padding 撑），
                // 直接把文字丢进去会缩在顶端一条，看起来像封面没对齐。
                function paintPlaceholder() {
                    cov.innerHTML = '';
                    cov.appendChild(el('div', 'rc-ph', b.name.substring(0, 4)));
                }
                if (b.cover) {
                    var img = el('img');
                    img.src = b.cover;
                    img.onerror = paintPlaceholder;
                    cov.appendChild(img);
                } else {
                    paintPlaceholder();
                }
                row.appendChild(cov);

                var info = el('div', 'rank-info');
                info.appendChild(el('div', 'rank-name', b.name));
                var meta = (b.author ? b.author : '') +
                           (b.cat ? (b.author ? ' · ' : '') + b.cat : '');
                info.appendChild(el('div', 'rank-meta', meta || '—'));
                row.appendChild(info);

                row.onclick = function () {
                    openDetail({
                        url: b.url, name: b.name, author: b.author,
                        source: b.source, sourceName: b.sourceName, cat: b.cat
                    });
                };
                frag.appendChild(row);
            })(list[i], i);
        }
        box.appendChild(frag);
    }

    // ─────────── 观看历史 ───────────
    function pushHistory(b, ci, chapterTitle) {
        if (!b) return;
        var id = bookIdOf(b);
        var out = [], found = null;
        for (var i = 0; i < S.history.length; i++) {
            if (S.history[i].id === id) { found = S.history[i]; continue; }
            out.push(S.history[i]);
        }
        var item = found || {
            id: id, name: b.name, author: b.author || '', cover: b.cover || '',
            source: b.source, url: b.url
        };
        item.ci = ci;
        item.title = chapterTitle || '';
        item.t = Date.now();
        out.unshift(item);
        if (out.length > HISTORY_MAX) out.length = HISTORY_MAX;
        S.history = out;
        LS.set('history', S.history);
    }

    function renderHistory() {
        var box = $('historyList'), hint = $('historyHint');
        box.innerHTML = '';
        if (!S.history.length) {
            hint.textContent = '还没有阅读记录';
            return;
        }
        hint.textContent = '共 ' + S.history.length + ' 条';

        var frag = document.createDocumentFragment();
        for (var i = 0; i < S.history.length; i++) {
            (function (h) {
                var row = el('div', 'list-row');
                var cov = el('div', 'list-cover');
                if (h.cover) {
                    var img = el('img');
                    img.src = h.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        cov.textContent = h.name.substring(0, 4);
                    };
                    cov.appendChild(img);
                } else {
                    cov.textContent = h.name.substring(0, 4);
                }
                row.appendChild(cov);

                var info = el('div', 'list-info');
                info.appendChild(el('div', 'list-name', h.name));
                var sub = '第 ' + (h.ci + 1) + ' 章';
                if (h.title) sub += ' · ' + h.title;
                info.appendChild(el('div', 'list-sub', sub));
                info.appendChild(el('div', 'list-sub', timeAgo(h.t)));
                row.appendChild(info);

                var act = el('button', 'list-act', '继续');
                act.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    resumeBook(h);
                };
                row.appendChild(act);

                // 历史页也要能删（跟漫画那边一致）。
                // 只删这一条记录，不碰书架、不碰离线数据 —— 那是两回事。
                var del = el('button', 'list-act danger', '删除');
                del.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    if (!confirm('从历史里删掉《' + h.name + '》？')) return;
                    var out = [];
                    for (var k = 0; k < S.history.length; k++) {
                        if (S.history[k].id !== h.id) out.push(S.history[k]);
                    }
                    S.history = out;
                    LS.set('history', S.history);
                    renderHistory();
                    renderDrawerCounts();
                    toast('已删除');
                };
                row.appendChild(del);

                row.onclick = function () { resumeBook(h); };
                frag.appendChild(row);
            })(S.history[i]);
        }
        box.appendChild(frag);
    }

    function resumeBook(h) {
        var src = E.sources[h.source];
        if (!src) { toast('书源已失效'); return; }
        var b = { name: h.name, author: h.author, cover: h.cover,
                  source: h.source, url: h.url };
        S.book = b;

        var off = loadOffline(h.id);
        // 这里要确认「上次那章的正文真的在离线数据里」才走离线续读。
        // 下载没下到那一章时 chapters[ci] 是 null，交给下面去拉目录再通过网络取。
        var offChapterOk = false;
        if (off && off.chapters) {
            var probe = off.chapters[h.ci || 0];
            offChapterOk = !!(probe && probe.length);
        }
        if (off && off.toc && offChapterOk) {
            S.toc = off.toc;
            S.readingBookId = h.id;
            showChapterFromData(b, h.ci || 0, off);
            return;
        }
        // 没离线 → 拉目录后跳到上次那章
        showView('toc');
        setTitle(b.name);
        var cached = getCache(b.url);
        if (cached) {
            S.toc = cached;
            renderToc(b);
            openChapter(b, h.ci || 0);
            return;
        }
        loading(true, '拉取目录…');
        withTimeout(src.toc(b.url, function (page, count) {
            loading(true, '拉取目录 第 ' + page + ' 页（已 ' + count + ' 章）');
        }), 60000, '拉取目录').then(function (list) {
            loading(false);
            S.toc = list;
            setCache(b.url, list);
            renderToc(b);
            openChapter(b, Math.min(h.ci || 0, list.length - 1));
        }).catch(function (e) {
            loading(false);
            $('tocHint').textContent = '目录失败：' + errText(e);
        });
    }

    function timeAgo(t) {
        if (!t) return '';
        var d = Date.now() - t;
        if (d < 60000) return '刚刚';
        if (d < 3600000) return Math.floor(d / 60000) + ' 分钟前';
        if (d < 86400000) return Math.floor(d / 3600000) + ' 小时前';
        if (d < 2592000000) return Math.floor(d / 86400000) + ' 天前';
        var dt = new Date(t);
        return (dt.getMonth() + 1) + '月' + dt.getDate() + '日';
    }

    // ─────────── 离线下载列表 ───────────
    // 本地页编辑态：平时只露「阅读」，进来后才露「置顶 / 删除」
    var dlEditing = false;

    // 上一个「翻回上一章」时要落到上一章的末尾而不是开头。
    // 只有「向上翻页翻到底」这一条路径会置 true，正常点目录进章节还是从开头看。
    var pendingChapterTail = false;

    function renderDownloads() {
        var box = $('dlList'), hint = $('dlHint');
        box.innerHTML = '';
        var list = [];
        for (var i = 0; i < S.shelf.length; i++) if (S.shelf[i].offline) list.push(S.shelf[i]);

        // 置顶的排前面
        list.sort(function (a, b) {
            var ta = a.top ? 1 : 0, tb = b.top ? 1 : 0;
            return tb - ta;
        });

        var eb = $('dlEdit');
        if (eb) {
            eb.textContent = dlEditing ? '完成' : '编辑';
            eb.className = 'bs-edit' + (dlEditing ? ' on' : '');
            eb.style.display = list.length ? '' : 'none';
        }

        if (!list.length) {
            hint.textContent = '还没有下载的书。打开一本书 → 右上角 Aa → 下载全本离线';
            return;
        }
        hint.textContent = '共 ' + list.length + ' 本已离线';

        var frag = document.createDocumentFragment();
        for (var j = 0; j < list.length; j++) {
            (function (b) {
                var off = loadOffline(b.id);
                var rows = off ? off.toc.length : 0;
                // ⚠️ rows 是「目录总章数」（1193），不是「已下载章数」。
                // 直接拿它显示会让人以为整本都下完了（星稀截图里那行
                // 「1193 章」就是这么来的）。真正的已下载数要数有正文的章节。
                var dlDone = 0;
                if (off && off.chapters) {
                    for (var di = 0; di < off.chapters.length; di++) {
                        if (off.chapters[di] && off.chapters[di].length) dlDone++;
                    }
                }
                var liveJ = (S.dlJobs && S.dlJobs[String(b.id)] &&
                             S.dlJobs[String(b.id)].running) ? S.dlJobs[String(b.id)] : null;
                if (liveJ) dlDone = liveJ.done - (liveJ.fail || 0);
                var row = el('div', 'list-row');
                var cov = el('div', 'list-cover');
                if (b.cover) {
                    var img = el('img');
                    img.src = b.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        cov.textContent = b.name.substring(0, 4);
                    };
                    cov.appendChild(img);
                } else {
                    cov.textContent = b.name.substring(0, 4);
                }
                row.appendChild(cov);

                var info = el('div', 'list-info');
                info.appendChild(el('div', 'list-name', b.name));

                // 副标题分两段：下载进度 + 阅读进度。
                // 以前只写「1193 章 · 作者」，既不是真实下载量、也看不到读到哪，
                // 星稀说「本地页面没有显示下载进度、观看进度」就是这个。
                var subParts = [];
                if (rows && dlDone < rows) {
                    var dpct = Math.round(dlDone / rows * 100);
                    subParts.push('下载 ' + dlDone + '/' + rows + ' 章 · ' + dpct + '%');
                } else if (rows) {
                    subParts.push('已下全 ' + rows + ' 章');
                }
                if (b.progress && typeof b.progress.ci === 'number' && b.progress.ci >= 0) {
                    subParts.push('读到第 ' + (b.progress.ci + 1) + ' 章');
                } else {
                    subParts.push('未开始读');
                }
                if (liveJ) subParts.push('下载中');
                info.appendChild(el('div', 'list-sub', subParts.join(' · ')));
                // 作者单独一行小的，避免副标题太长被挤掉
                if (b.author) info.appendChild(el('div', 'list-sub list-author', b.author));

                // 没下全的显示一条细进度条，一眼看得出还差多少
                if (rows && dlDone < rows) {
                    var pt = el('div', 'dlb-track row-track');
                    var pf = el('div', 'dlb-fill');
                    pf.style.width = Math.round(dlDone / rows * 100) + '%';
                    pt.appendChild(pf);
                    info.appendChild(pt);
                }
                row.appendChild(info);

                // 置顶标记挪到封面左上角（绝对定位）。
                // 原来它是行内 flex 子元素，夹在书名和「阅读」按钮中间，
                // 把这一行挤得形状很难看（星稀指的「UI 有点问题」就是这个）。
                if (b.top) cov.appendChild(el('div', 'dl-pin', '顶'));

                if (dlEditing) {
                    // 编辑态：置顶 / 删除
                    var pin = el('button', 'list-act', b.top ? '取消置顶' : '置顶');
                    pin.onclick = function (e) {
                        if (e && e.stopPropagation) e.stopPropagation();
                        b.top = b.top ? 0 : 1;
                        LS.set('shelf', S.shelf);
                        renderDownloads();
                        toast(b.top ? '已置顶' : '已取消置顶');
                    };
                    row.appendChild(pin);

                    var del = el('button', 'list-act danger', '删除');
                    del.onclick = function (e) {
                        if (e && e.stopPropagation) e.stopPropagation();
                        if (!confirm('删除《' + b.name + '》的离线数据？')) return;
                        callNative('deleteBook', { bookId: b.id }, function () {
                            try { global.localStorage.removeItem('ys_offline_' + b.id); } catch (er) {}
                            b.offline = false;
                            LS.set('shelf', S.shelf);
                            renderDownloads();
                            renderShelf();
                            renderDrawerCounts();
                            toast('已删除离线数据');
                        });
                    };
                    row.appendChild(del);
                    // 编辑态点整行不进书，免得误触
                    row.onclick = function (e) {
                        if (e && e.stopPropagation) e.stopPropagation();
                    };
                } else {
                    var act = el('button', 'list-act', '阅读');
                    act.onclick = function (e) {
                        if (e && e.stopPropagation) e.stopPropagation();
                        openBook(b);
                    };
                    row.appendChild(act);
                    row.onclick = function () { openBook(b); };
                }
                frag.appendChild(row);
            })(list[j]);
        }
        box.appendChild(frag);
    }

    // ─────────── 追更 ───────────
    function renderUpdates() {
        var box = $('updList'), hint = $('updHint');
        box.innerHTML = '';
        if (!S.shelf.length) {
            hint.textContent = '书架里还没有书';
            return;
        }
        hint.textContent = '书架共 ' + S.shelf.length + ' 本，点「检查全部」看有没有更新';

        var frag = document.createDocumentFragment();
        for (var i = 0; i < S.shelf.length; i++) {
            (function (b) {
                var u = S.updates[b.id] || {};
                var row = el('div', 'list-row');
                var cov = el('div', 'list-cover');
                if (b.cover) {
                    var img = el('img');
                    img.src = b.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        cov.textContent = b.name.substring(0, 4);
                    };
                    cov.appendChild(img);
                } else {
                    cov.textContent = b.name.substring(0, 4);
                }
                row.appendChild(cov);

                var info = el('div', 'list-info');
                var nameRow = el('div', 'list-name', b.name);
                if (u.newCount > 0) {
                    nameRow.appendChild(el('span', 'upd-new', '+' + u.newCount));
                }
                info.appendChild(nameRow);
                var sub;
                if (u.lastTitle) {
                    sub = u.newCount > 0 ? ('更新到：' + u.lastTitle) : ('已是最新：' + u.lastTitle);
                } else {
                    sub = '还没检查过';
                }
                info.appendChild(el('div', 'list-sub', sub));
                if (u.t) info.appendChild(el('div', 'list-sub', timeAgo(u.t) + '检查'));
                row.appendChild(info);

                var act = el('button', 'list-act', u.newCount > 0 ? '读新章' : '检查');
                act.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    checkOne(b, true);
                };
                row.appendChild(act);

                row.onclick = function () { openBook(b); };
                frag.appendChild(row);
            })(S.shelf[i]);
        }
        box.appendChild(frag);
    }

    // ─────────── 漫画追更 ───────────
    // 和小说追更同一套：列表渲染 + 单本检查 + 全部检查。
    // 数据源是 S.comicShelf（读者在漫画详情页点「加入书架」收进来的），
    // 检查结果存在 S.comicUpdates[slug] 里，结构和小说的 S.updates 对齐。
    function renderComicUpdates() {
        var box = $('updList'), hint = $('updHint');
        if (!box) return;
        // 只有头部条切到「漫画」时才画漫画书架；
        // 切回小说由 rerenderSectPage 走 renderUpdates，这里不用管。
        box.innerHTML = '';
        var list = S.comicShelf || [];
        if (!list.length) {
            if (hint) hint.textContent = '书架还是空的，去漫画详情页点「加入书架」';
            return;
        }
        if (hint) hint.textContent = '书架共 ' + list.length + ' 部，点「检查全部」看有没有更新';

        var frag = document.createDocumentFragment();
        for (var i = 0; i < list.length; i++) {
            (function (c) {
                var u = (S.comicUpdates && S.comicUpdates[c.slug || c.url]) || {};
                var row = el('div', 'list-row');
                var cov = el('div', 'list-cover');
                if (c.cover) {
                    var img = el('img');
                    img.src = c.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        cov.textContent = (c.name || '?').substring(0, 2);
                    };
                    cov.appendChild(img);
                } else {
                    cov.textContent = (c.name || '?').substring(0, 2);
                }
                row.appendChild(cov);

                var info = el('div', 'list-info');
                var nameRow = el('div', 'list-name', c.name || '');
                if (u.newCount > 0) nameRow.appendChild(el('span', 'upd-new', '+' + u.newCount));
                info.appendChild(nameRow);
                var sub;
                if (u.lastTitle) {
                    sub = u.newCount > 0 ? ('更新到：' + u.lastTitle) : ('已是最新：' + u.lastTitle);
                } else {
                    sub = '还没检查过';
                }
                info.appendChild(el('div', 'list-sub', sub));
                if (u.t) info.appendChild(el('div', 'list-sub', timeAgo(u.t) + '检查'));
                row.appendChild(info);

                var act = el('button', 'list-act', u.newCount > 0 ? '读新章' : '检查');
                act.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    checkOneComic(c, true);
                };
                row.appendChild(act);

                row.onclick = function () {
                    openComicDetail({
                        source: c.src, sourceName: c.src === 'md' ? 'MangaDex' : 'G站漫画',
                        url: c.url, name: c.name, cover: c.cover, slug: c.slug
                    });
                };
                frag.appendChild(row);
            })(list[i]);
        }
        box.appendChild(frag);
    }

    function checkOneComic(c, jump) {
        var src = c.src === 'md' ? 'md' : 'gdm';
        var key = c.slug || c.url;
        return withTimeout(CM.toc(src, c.url), 60000, '检查《' + (c.name || '') + '》').then(function (list) {
            var u = (S.comicUpdates && S.comicUpdates[key]) || {};
            var prev = u.lastCount || 0;
            var lastTitle = list.length ? list[list.length - 1].title : (u.lastTitle || '');
            if (prev && list.length > prev) {
                u.newCount = list.length - prev;
            } else if (!prev) {
                u.newCount = 0;   // 第一次只记基线
            }
            u.lastCount = list.length;
            u.lastTitle = lastTitle;
            u.t = Date.now();
            if (!S.comicUpdates) S.comicUpdates = {};
            S.comicUpdates[key] = u;
            LS.set('comicUpdates', S.comicUpdates);
            // 写盘之后立刻重渲：否则列表那行还停在「还没检查过」，
            // 用户以为按钮没反应会反复点。目标容器不存在时不能打断检查流程，
            // 所以和 removeFromShelf 一样用 try 包住。
            try { renderComicUpdates(); } catch (e) {}
            if (jump) {
                if (u.newCount > 0) {
                    // 新章节直接跳到最后一话（更新总是在末尾）
                    openComicChapter(c, list.length - 1);
                    u.newCount = 0;
                    LS.set('comicUpdates', S.comicUpdates);
                } else {
                    toast('《' + (c.name || '') + '》共 ' + list.length + ' 话，没有更新');
                }
            }
            return list;
        }).catch(function (e) {
            toast('《' + (c.name || '') + '》检查失败：' + errText(e));
        });
    }

    function checkAllComic() {
        var list = S.comicShelf || [];
        if (!list.length) { toast('书架里还没有漫画'); return; }
        var i = 0, totalNew = 0;
        function next() {
            if (i >= list.length) {
                loading(false);
                renderComicUpdates();
                toast(totalNew > 0 ? ('发现 ' + totalNew + ' 话更新') : '全部已是最新', 3000);
                return;
            }
            var c = list[i++];
            var key = c.slug || c.url;
            withTimeout(CM.toc(c.src === 'md' ? 'md' : 'gdm', c.url), 60000, '检查').then(function (toc) {
                var u = (S.comicUpdates && S.comicUpdates[key]) || {};
                var prev = u.lastCount || 0;
                if (prev && toc.length > prev) {
                    u.newCount = toc.length - prev;
                    totalNew += u.newCount;
                } else if (!prev) {
                    u.newCount = 0;
                }
                u.lastCount = toc.length;
                u.lastTitle = toc.length ? toc[toc.length - 1].title : '';
                u.t = Date.now();
                if (!S.comicUpdates) S.comicUpdates = {};
                S.comicUpdates[key] = u;
                LS.set('comicUpdates', S.comicUpdates);
            }).catch(function () {}).then(next);
        }
        loading(true, '正在检查漫画更新…');
        next();
    }

    function checkOne(b, jump) {
        var src = E.sources[b.source];
        if (!src) { toast('书源已失效'); return Promise.resolve(); }
        return withTimeout(src.toc(b.url, function (page, count) {
            loading(true, '检查《' + b.name + '》第 ' + page + ' 页（' + count + ' 章）');
        }), 90000, '检查《' + b.name + '》').then(function (list) {
            loading(false);
            var u = S.updates[b.id] || {};
            var prevCount = u.lastCount || 0;
            var lastTitle = list.length ? list[list.length - 1].title : (u.lastTitle || '');
            if (prevCount && list.length > prevCount) {
                u.newCount = list.length - prevCount;
            } else if (!prevCount) {
                u.newCount = 0;   // 第一次检查只记基线，不报更新
            }
            u.lastCount = list.length;
            u.lastTitle = lastTitle;
            u.t = Date.now();
            S.updates[b.id] = u;
            LS.set('updates', S.updates);
            setCache(b.url, list);   // 顺手刷新缓存
            // 同上：真值已经更新，渲染必须跟上，且要在 if (jump) 之前
            // —— jump 且无更新时用户还停在追更页，这时必须已经重渲过。
            try { renderUpdates(); } catch (e) {}
            try { renderDrawerCounts(); } catch (e) {}

            if (jump) {
                if (u.newCount > 0) {
                    S.toc = list;
                    S.book = b;
                    openChapter(b, list.length - 1);
                    u.newCount = 0;
                    LS.set('updates', S.updates);
                } else {
                    toast('《' + b.name + '》共 ' + list.length + ' 章，没有更新');
                }
            }
            return list;
        }).catch(function (e) {
            loading(false);
            toast('《' + b.name + '》检查失败：' + errText(e));
        });
    }

    function checkAll() {
        if (!S.shelf.length) { toast('书架是空的'); return; }
        var i = 0, totalNew = 0;
        function next() {
            if (i >= S.shelf.length) {
                loading(false);
                renderUpdates();
                renderDrawerCounts();
                toast(totalNew > 0 ? ('发现 ' + totalNew + ' 章更新') : '全部已是最新', 3000);
                return;
            }
            var b = S.shelf[i++];
            loading(true, '检查 ' + i + '/' + S.shelf.length + '：' + b.name);
            // 单本失败（超时/源挂了）也要继续检查下一本，
            // 否则一本书卡住，后面所有书都不检查了，进度条永远停在那个数
            checkOne(b, false).then(function () {
                var u = S.updates[b.id];
                if (u && u.newCount > 0) totalNew += u.newCount;
                next();
            }).catch(function () {
                next();
            });
        }
        next();
    }

    // ─────────── 设置页 ───────────
    function renderSettings() {
        // setTheme 下拉已从设置页移除（外观统一收在「我的」页），判空防抛错
        var f = $('setFont'), l = $('setLine');
        if (f) f.value = S.settings.font;
        if (l) l.value = S.settings.line;
        var nv = $('setNameVal'), av = $('setAvatarVal');
        if (nv) nv.textContent = S.user.name || '未设置';
        if (av) av.textContent = S.user.avatar ? '已设置' : '默认';
    }

    // ─────────── 搜索 ───────────
    // ─────── 最近搜索 ───────
    function pushSearchHistory(kw) {
        kw = (kw || '').replace(/^\s+|\s+$/g, '');
        if (!kw) return;
        var out = [];
        for (var i = 0; i < S.searchHistory.length; i++) {
            // 忽略大小写去重
            if (S.searchHistory[i].toLowerCase() === kw.toLowerCase()) continue;
            out.push(S.searchHistory[i]);
        }
        out.unshift(kw);
        if (out.length > SEARCH_HISTORY_MAX) out.length = SEARCH_HISTORY_MAX;
        S.searchHistory = out;
        LS.set('searchHistory', S.searchHistory);
        renderSearchHistory();
    }

    function renderSearchHistory() {
        var box = $('qsHistory'), list = $('qsHistoryList');
        if (!box || !list) return;
        list.innerHTML = '';
        if (!S.searchHistory.length) {
            box.style.display = 'none';
            return;
        }
        // flex 而不是 block：这一行是「标题 + 标签 + 清空」横排走的
        box.style.display = 'flex';
        for (var i = 0; i < S.searchHistory.length; i++) {
            (function (kw) {
                var tag = el('div', 'qs-tag', kw);
                tag.onclick = function () {
                    $('qsInput').value = kw;
                    $('qsClear').style.display = 'block';
                    quickSearch();
                };
                list.appendChild(tag);
            })(S.searchHistory[i]);
        }
    }

    function clearSearchHistory() {
        if (!S.searchHistory.length) { toast('还没有搜索记录'); return; }
        if (!confirm('清空最近搜索？')) return;
        S.searchHistory = [];
        LS.set('searchHistory', S.searchHistory);
        renderSearchHistory();
        toast('已清空');
    }

    // 首页快捷搜索：把词填进搜索页的输入框，切过去并立刻搜
    function quickSearch() {
        var v = ($('qsInput').value || '').replace(/^\s+|\s+$/g, '');
        if (!v) {
            toast('输入书名或作者');
            return;
        }
        $('q').value = v;
        showView('search');
        setTitle('搜索');
        doSearch();
    }

    function doSearch() {
        var kw = $('q').value.trim();
        if (!kw) { toast('输入书名'); return; }
        loading(true, '正在搜索各书源…');
        $('searchHint').textContent = '';
        $('searchList').innerHTML = '';
        var hitAny = false;

        function paint(list, final) {
            S.results = list;
            var box = $('searchList');
            if (!list.length) {
                if (final) $('searchHint').textContent = '没搜到，换个词试试（也可以直接搜书名全称）';
                return;
            }
            hitAny = true;
            $('searchHint').textContent = '共 ' + list.length + ' 条结果' + (final ? '' : '（还在搜…）');
            box.innerHTML = '';
            for (var i = 0; i < list.length; i++) {
                (function (r) {
                    var item = el('div', 'result-item');
                    var info = el('div', 'result-info');
                    info.appendChild(el('div', 'result-name', r.name));
                    var sub = (r.author ? r.author : (r.cat || ''));
                    info.appendChild(el('div', 'result-sub', sub));
                    item.appendChild(info);
                    item.appendChild(el('div', 'src-tag', r.sourceName));
                    item.onclick = function () { openDetail(r); };
                    box.appendChild(item);
                })(list[i]);
            }
        }

        // 流式：哪个源先回来就先显示，不再等最慢的那个
        if (E && typeof E.searchStream === 'function') {
            E.searchStream(kw, function (fresh, all, done, total) {
                loading(false);
                paint(all.slice(), false);
            }, function (all) {
                loading(false);
                paint(all, true);
                if (hitAny) pushSearchHistory(kw);
            });
            return;
        }

        // 老引擎兜底
        E.searchAll(kw).then(function (list) {
            loading(false);
            paint(list, true);
            if (hitAny) pushSearchHistory(kw);
        });
    }

    // ─────────── 详情 ───────────
    function openDetail(r) {
        // 记住从哪一页点进来的，返回时回到原处（书架/搜索/历史都不同）
        S.detailFrom = S.view || 'shelf';
        showView('detail');
        setTitle('书籍详情');
        loading(true, '读取详情…');

        var src = E.sources[r.source];
        var dPromise = src && src.detail ? src.detail(r.url) : Promise.resolve({});

        withTimeout(dPromise, 25000, '读取详情').then(function (d) {
            loading(false);
            var b = {
                name: d.name || r.name,
                author: d.author || r.author || '',
                cover: d.cover || '',
                intro: d.intro || '',
                status: d.status || '',
                source: r.source,
                url: r.url,
                sourceName: r.sourceName || (src ? src.name : '')
            };
            S.book = b;
            // ── 老书补封面 ──
            // 早期必去小说的 detail 是写死的 cover:''，那批书已经进书架了，
            // 光修 source 不会让它们自己长出封面。这里在详情页拿到封面后
            // 顺手写回书架那条记录，下次打开书架就补上了。
            // 只补空的那几本，不覆盖已有封面。
            if (b.cover) {
                var shelfHit = findShelfBook(b.url, b);
                if (shelfHit && !shelfHit.cover) {
                    shelfHit.cover = b.cover;
                    LS.set('shelf', S.shelf);
                    try { renderShelf(); } catch (e) {}
                }
            }
            renderDetail(b);
        }).catch(function (e) {
            loading(false);
            toast('详情读取失败：' + errText(e));
            S.book = { name: r.name, author: '', cover: '', intro: '',
                       source: r.source, url: r.url, sourceName: r.sourceName };
            renderDetail(S.book);
        });
    }

    function renderDetail(b) {
        var box = $('detailBox');
        box.innerHTML = '';

        // 书信息包成一张毛玻璃卡
        var headCard = el('div', 'd-card');
        var head = el('div', 'd-head');
        var cov = el('div', 'd-cover');
        if (b.cover) {
            var img = el('img');
            img.src = b.cover;
            img.onerror = function () { cov.innerHTML = ''; cov.textContent = b.name; };
            cov.appendChild(img);
        } else {
            cov.textContent = b.name;
        }
        head.appendChild(cov);

        var meta = el('div', 'd-meta');
        meta.appendChild(el('div', 'd-name', b.name));
        if (b.author) meta.appendChild(el('div', 'd-line', '作者：' + b.author));
        if (b.status) meta.appendChild(el('div', 'd-line', '状态：' + b.status));
        if (b.sourceName) meta.appendChild(el('div', 'd-line', '来源：' + b.sourceName));
        head.appendChild(meta);
        headCard.appendChild(head);
        box.appendChild(headCard);

        // 简介单独一张卡，文字压在自己的浅底上才看得清
        if (b.intro) {
            var introCard = el('div', 'd-card');
            introCard.appendChild(el('div', 'd-intro', b.intro));
            box.appendChild(introCard);
        }

        // 操作按钮不放在滚动内容里，交给底部固定那一条 #detailActs。
        // 这样简介再长也不用往下拖才够得着按钮，简介短也不会空一块。
        var acts = $('detailActs');
        if (acts) {
            acts.innerHTML = '';
            // 读过的话第一颗就叫「继续阅读」，比「开始阅读」诚实
            var _bid = bookIdOf(b);
            var _his = null;
            for (var _i = 0; _i < S.history.length; _i++) {
                if (S.history[_i].id === _bid) { _his = S.history[_i]; break; }
            }
            var btnRead = el('button', 'btn primary',
                (_his && typeof _his.ci === 'number' && _his.ci >= 0) ? '继续阅读' : '开始阅读');
            btnRead.onclick = function () { openToc(b); };
            // 「看目录」和漫画详情页对齐：点了直接进目录页，不先跳第一章。
            // 书荒的时候主要是想看有多少章、目录长什么样，不一定要马上读。
            var btnCat = el('button', 'btn', '看目录');
            btnCat.onclick = function () { openToc(b); };
            // 已在书架时按钮换成高亮态（.in-shelf），一眼看出这本已经收进去了
            var _inS = inShelf(b.url);
            var btnShelf = el('button', 'btn' + (_inS ? ' in-shelf' : ''), _inS ? '已在书架' : '加入书架');
            // 可切换：已在书架就移出，不在就加入。
            // 之前这里只判断了「已在书架 → 提示一下」，没有移除分支，
            // 导致加入容易、反悔只能去书架页删 —— 和漫画详情页不一致。
            btnShelf.onclick = function () {
                if (inShelf(b.url)) {
                    removeFromShelf(b.url);
                    btnShelf.textContent = '加入书架';
                    btnShelf.className = 'btn';
                    toast('已移出书架');
                } else {
                    addToShelf(b);
                    btnShelf.textContent = '已在书架';
                    btnShelf.className = 'btn in-shelf';
                    toast('已加入书架');
                }
            };
            acts.appendChild(btnRead);
            acts.appendChild(btnCat);
            acts.appendChild(btnShelf);
        }
    }

    function inShelf(url) {
        for (var i = 0; i < S.shelf.length; i++) {
            if (S.shelf[i].url === url) return true;
        }
        return false;
    }

    // ─────────── 目录 ───────────
    function openToc(b) {
        showView('toc');
        setTitle(b.name);
        var src = E.sources[b.source];
        // openBook 在有离线数据时已经把那份目录塞进 S.toc 了
        // （它比网络目录更该信：下载时用的就是它，章号才对得上）。
        // 这里如果发现 S.toc 就是这本书的离线目录，别再拉一遍网络目录覆盖它。
        var offNow = loadOffline(b.id);
        if (offNow && offNow.toc && offNow.toc.length &&
            S.toc && S.toc.length === offNow.toc.length &&
            String(S.toc[0] && S.toc[0].url) === String(offNow.toc[0] && offNow.toc[0].url)) {
            renderToc(b);
            return;
        }
        var cached = getCache(b.url);
        if (cached) {
            S.toc = cached;
            renderToc(b);
            return;
        }
        loading(true, '拉取目录…');
        $('tocHint').textContent = '';

        src.toc(b.url, function (page, count) {
            loading(true, '拉取目录 第 ' + page + ' 页（已 ' + count + ' 章）');
        }).then(function (list) {
            loading(false);
            S.toc = list;
            setCache(b.url, list);
            renderToc(b);
        }).catch(function (e) {
            loading(false);
            $('tocHint').textContent = '目录失败：' + errText(e);
        });
    }

    function renderToc(b) {
        S.tocBook = b;
        // 直接打开目录时，自动定位到「上次读到的那一章」所在的分段。
        // 不然一本两千章的书，进来永远停在第一章那一段，还得自己翻。
        var sb = findShelfBook(b.url, b);
        var rci = sb && sb.progress ? sb.progress.ci : -1;
        S.novelTocSeg = (rci > 0) ? Math.floor(rci / TOC_SEG_SIZE) : 0;
        renderNovelToc();
    }

    /**
     * 画小说目录。
     * 改成分段（和漫画目录同一套）：一次 50 条，下拉直接跳到某一段。
     * 原来的做法是「滚到底再续 60 条」，滑到第 2000 章要一路滑几百次；
     * 现在有分段下拉，想去中间直接选，而且一屏的 DOM 数量固定，不卡。
     */
    function renderNovelToc() {
        var box = $('tocList');
        if (!box) return;
        var b = S.tocBook;
        box.innerHTML = '';

        var total = S.toc.length;
        if (!total) {
            var hit = $('tocHint');
            if (hit) hit.textContent = '这个源没返回目录，换个源试试';
            fillTocTools('novel', 0);
            return;
        }

        var shelfBook = findShelfBook(b.url, b);
        var readCi = shelfBook && shelfBook.progress ? shelfBook.progress.ci : -1;
        var asc = S.tocAsc.novel !== false;
        var seg = S.novelTocSeg || 0;
        var from = seg * TOC_SEG_SIZE;
        var to = Math.min(from + TOC_SEG_SIZE, total);
        if (from >= total) { from = 0; to = Math.min(TOC_SEG_SIZE, total); S.novelTocSeg = 0; }

        fillTocTools('novel', total);
        var hit2 = $('tocHint');
        if (hit2) hit2.textContent = '共 ' + total + ' 章';

        var frag = document.createDocumentFragment();
        var idxs = [];
        if (asc) {
            for (var i = from; i < to; i++) idxs.push(i);
        } else {
            var hi = total - 1 - from;
            var lo = Math.max(0, total - to);
            for (var j = hi; j >= lo; j--) idxs.push(j);
        }

        for (var n = 0; n < idxs.length; n++) {
            (function (idx) {
                var c = S.toc[idx];
                var item = el('div', 'toc-item');
                if (idx === readCi) item.className += ' read';
                item.appendChild(el('span', 'tnum', String(idx + 1)));
                item.appendChild(el('span', 'ttitle', c.title));
                item.onclick = function () { openChapter(b, idx); };
                frag.appendChild(item);
            })(idxs[n]);
        }
        box.appendChild(frag);
    }

    // ─────────── 阅读器 ───────────
    function openBook(b) {
        // 从书架点书：一律先进目录，不要直接跳正文。
        //
        // ⚠️ 原来这里「有离线数据就直接 showChapterFromData 进阅读器」，
        // 后果是：下载下到一半（saveTick 每 30 章落一次盘）也有数据，
        // 于是点书架直接跳进正文，还停在没下到的那章上显示「本章未下载」，
        // 想回目录/看简介都没入口。星稀反馈的就是这个。
        // 离线数据只在「阅读某一章时」当正文来源用，不再决定进不进目录。
        var src = E.sources[b.source];
        if (!src) { toast('书源已失效'); return; }

        // ⚠️ 进来的 b 不一定带 id —— 搜索结果 / 榜单 / 详情页给的对象只有
        // name/author/url/source，id 是 undefined。直接 loadOffline(b.id)
        // 会静默拿到 null，于是「明明下载过却还是去网上抓一遍」。
        // 所以先把它补成书架里那条的记录（或者按 bookIdOf 现算一个）。
        if (!b.id) {
            var sb0 = findShelfBook(b.url, b);
            if (sb0) { b.id = sb0.id; }
            else {
                var calcId = bookIdOf(b);
                if (calcId) b.id = calcId;
            }
        }

        // 有离线数据的话，用它的目录（那份最全、且下载时用的就是它），
        // 但依然走 openToc 让用户自己选章节。
        var offline = loadOffline(b.id);
        if (offline && offline.toc && offline.toc.length) {
            S.book = b;
            S.toc = offline.toc;
            S.readingBookId = b.id;
            openToc(b);
            backfillCover(b, src);
            return;
        }
        openToc(b);
        backfillCover(b, src);
    }

    /**
     * 补封面。
     *
     * ⚠️ 上一版我把这段逻辑写在 openDetail 里，但书架点书走的是 openBook
     * （直接进目录），根本不经过 openDetail —— 所以那两本书永远补不上。
     * 现在挂在 openBook 上，从书架进来的路径才算真覆盖到。
     *
     * 只在封面为空时才去抓，已有封面的一次网络请求都不发。
     */
    var _coverFilling = {};
    /** 按 URL 猜它属于哪个源（老记录 source 字段可能是旧 key） */
    function guessSource(url) {
        if (!url) return null;
        var k;
        for (k in E.sources) {
            if (!E.sources.hasOwnProperty(k)) continue;
            var one = E.sources[k];
            if (!one || !one.detail) continue;
            // host 命中就算（www.biqusk.info / biqusk.info 都算）
            var h = (one.host || '').replace(/^https?:\/\//, '').replace(/^www\./, '');
            if (h && url.indexOf(h) >= 0) return one;
        }
        return null;
    }

    // 补封面失败次数。书架每次渲染都会尝试补，失败反复重试会一直发请求，
    // 所以给个上限：失败 3 次就不再试了（这本书大概率真没封面）。
    var _coverFailCount = {};

    function backfillCover(b, src) {
        if (!b || b.cover) return;
        // src 可能是 undefined（老记录 source 字段失效了），
        // 这时候按 URL 反推一个，不要直接放弃 ——
        // 之前这里 `if (!src) return`，正好把星稀那三本老书全挡掉了。
        if (!src || !src.detail) src = guessSource(b.url);
        if (!src || !src.detail) return;
        var key = String(b.id || b.url || '');
        if (!key || _coverFilling[key]) return;
        if ((_coverFailCount[key] || 0) >= 3) return;
        _coverFilling[key] = true;
        try {
            Promise.resolve(src.detail(b.url)).then(function (d) {
                delete _coverFilling[key];
                if (!d || !d.cover) return;
                // 以书架里的记录为准（b 可能就是那条对象本身）
                var hit = findShelfBook(b.url, b) || b;
                if (!hit.cover) {
                    hit.cover = d.cover;
                    delete _coverFailCount[key];
                    LS.set('shelf', S.shelf);
                    renderBookshelfPage();
                }
            }).catch(function () {
                delete _coverFilling[key];
                _coverFailCount[key] = (_coverFailCount[key] || 0) + 1;
            });
        } catch (e) {
            delete _coverFilling[key];
            _coverFailCount[key] = (_coverFailCount[key] || 0) + 1;
        }
    }

    function openChapter(b, idx) {
        var src = E.sources[b.source];
        if (!src) { toast('书源已失效'); return; }
        var c = S.toc[idx];
        if (!c) return;

        showView('read');
        S.book = b;
        S.chapterIndex = idx;
        // 同样补 id：从搜索 / 榜单进来的 b 没 id，
        // 这里要是拿到 undefined，离线章节就永远读不到，每次都得联网。
        S.readingBookId = (findShelfBook(b.url, b) || {}).id || b.id || bookIdOf(b);
        applyReaderStyle();
        // 进页面时顶底栏就显示着 —— 它们现在有内容（书名 + 章节名），
        // 不再是一条空横栏，而且返回键得看得见才好退出去。
        // 想沉浸就点屏幕中间收起来。
        showReaderBars(true);
        // 顶栏两行：上面书名，下面章节名。
        // 原来这里只塞了章节名，而且 .read-title 是个空 div 时顶上就是一条空横栏。
        $('readTitle').textContent = b.name || '';
        var subEl = $('readSub');
        if (subEl) subEl.textContent = c.title || '';
        $('readBody').innerHTML = '<p style="text-align:center;color:#888">载入中…</p>';
        $('btnPrev').disabled = idx <= 0;
        $('btnNext').disabled = idx >= S.toc.length - 1;

        // 离线优先（整本下载的那份最全）
        // ⚠️ 只有真拿到正文数组才算命中。下载没下到的那章在 chapters 里是 null，
        // 原来 `if (off)` 对 null 也判 false、但数组里可能是 [null] 之类残缺值，
        // 现在明确要求是非空数组，否则老老实实去网上抓。
        var off = S.readingBookId ? loadOfflineChapter(S.readingBookId, idx) : null;
        if (off && off.length) {
            renderChapter(c.title, off);
            preCacheAhead(b, idx);
            return;
        }

        // 其次是自动预缓存（后 3 章那份）：命中就秒开，不用等网络
        var preId = S.readingBookId || ('tmp_' + (b.url || ''));
        var pre = preGet(preId, idx);
        if (pre) {
            renderChapter(c.title, pre);
            preCacheAhead(b, idx);
            return;
        }

        loading(true, '抓取正文…');
        // ⚠️ src.content(...) 是当场求值的：如果它内部同步抛错（源没写好、
        // url 为空、正则炸了），异常会从 withTimeout 外面飞出去，
        // 下面的 .catch 根本接不到，loading 遮罩就一直挂在屏幕上 ——
        // 表现就是永远停在「抓取正文…」。先包成一个 Promise 再交给 withTimeout。
        var contentJob;
        try {
            contentJob = Promise.resolve(src.content(c.url));
        } catch (e) {
            contentJob = Promise.reject(e);
        }

        withTimeout(contentJob, 45000, '抓取正文').then(function (lines) {
            loading(false);
            // 空正文也当异常处理，别让用户对着白屏发呆
            if (!lines || !lines.length) {
                showChapterUnavailable(c.title, '这一章源站没有返回内容');
                return;
            }
            renderChapter(c.title, lines);
            // 当前章到手了，再把后面几章铺到缓存里
            preSave(preId, idx, lines, c.title);
            preCacheAhead(b, idx);
        }).catch(function (e) {
            loading(false);
            if (e && e.locked) {
                showChapterUnavailable(c.title, '源站把这本书下架了（审核未通过 / 需要权限）');
                return;
            }
            $('readBody').innerHTML = '';
            var srcName = (src && src.name) || b.source || '未知源';
            var p = el('p', '', '正文抓取失败（' + srcName + '）：' +
                              errText(e));
            p.style.textAlign = 'center';
            p.style.color = '#c66';
            $('readBody').appendChild(p);
            var tip = el('p', '', '可能是源站限流或验证拦截，等几秒点「下一章」再回来试试');
            tip.style.textAlign = 'center';
            tip.style.color = '#888';
            tip.style.fontSize = '14px';
            $('readBody').appendChild(tip);
        });
    }

    // 这一章读不出来时给个明白话 + 出路，而不是一片空白
    function showChapterUnavailable(title, why) {
        var body = $('readBody');
        body.innerHTML = '';
        var h = el('p', 'ch-title', title);
        body.appendChild(h);

        var p1 = el('p', '', why || '这一章暂时读不到');
        p1.style.textAlign = 'center';
        p1.style.marginTop = '28px';
        body.appendChild(p1);

        var p2 = el('p', '', '换一章试试，或者回书架点「换源」找别的书源');
        p2.style.textAlign = 'center';
        p2.style.fontSize = '14px';
        p2.style.opacity = '.72';
        body.appendChild(p2);

        var p3 = el('p', '', '轻小说的热门书常被源站下架，冷门书反而全');
        p3.style.textAlign = 'center';
        p3.style.fontSize = '13px';
        p3.style.opacity = '.55';
        body.appendChild(p3);
    }

    function showChapterFromData(b, idx, offline) {
        var c = offline.toc[idx];
        if (!c) { toast('章节不存在'); return; }
        showView('read');
        S.chapterIndex = idx;
        applyReaderStyle();
        $('readTitle').textContent = (offline.name || b.name || '');
        var subEl2 = $('readSub');
        if (subEl2) subEl2.textContent = c.title || '';
        $('btnPrev').disabled = idx <= 0;
        $('btnNext').disabled = idx >= offline.toc.length - 1;

        var lines = offline.chapters ? offline.chapters[idx] : null;
        if (lines && lines.length) {
            renderChapter(c.title, lines);
            return;
        }
        // 这章没下到（下载没走完，或者中途失败）：
        // 不要去显示「本章未下载」就完事 —— 用户点进来是要看内容的。
        // 落回正常抓取链路，让 openChapter 走「预缓存 → 网络」。
        if (b) { openChapter(b, idx); return; }
        renderChapter(c.title, ['（本章尚未下载）']);
    }

    function renderChapter(title, lines) {
        S.chapterLines = lines;
        var body = $('readBody');
        body.innerHTML = '';
        var frag = document.createDocumentFragment();
        var h = el('p', 'ch-title', title);
        frag.appendChild(h);
        for (var i = 0; i < lines.length; i++) {
            frag.appendChild(el('p', '', lines[i]));
        }
        body.appendChild(frag);
        body.scrollTop = 0;
        $('view-read').scrollTop = 0;
        // 正文区现在由 .read-scroll 承载滚动（顶底栏都在文档流里了）
        var rs = document.querySelector('.read-scroll');
        if (rs) rs.scrollTop = 0;

        // 从「上一章末尾翻回来」的情况：落到最后一屏。
        // 必须等一帧让内容量出来（scrollHeight 在这时候还没算好）。
        if (pendingChapterTail) {
            pendingChapterTail = false;
            requestAnimationFrame(function () {
                var box = document.querySelector('.read-scroll');
                if (!box) return;
                var h = box.clientHeight;
                if (h <= 0) return;
                var max = box.scrollHeight - h;
                if (max <= 0) return;
                // 直接落最底端 —— 这才保证上一章的结尾一定看得见。
                // （先想落到「最后一个整屏」，但 ceil 算出来会差一屏，
                //   末尾那段就露不出来，等于没回到末尾。）
                box.scrollTop = max;
            });
        }

        // 记进度 + 写观看历史
        var b = S.book;
        if (b) {
            var sb = findShelfBook(b.url, b);
            if (sb) {
                // P1-7：同章重进时保留已存的滚动比例，渲染后恢复（见下面）
                var prevRatio = (sb.progress && sb.progress.ci === S.chapterIndex
                        && typeof sb.progress.scrollRatio === 'number')
                        ? sb.progress.scrollRatio : 0;
                sb.progress = { ci: S.chapterIndex, t: Date.now(), scrollRatio: prevRatio };
                LS.set('shelf', S.shelf);
                if (prevRatio > 0 && !pendingChapterTail) {
                    requestAnimationFrame(function () {
                        var box2 = document.querySelector('.read-scroll');
                        if (!box2) return;
                        var max2 = box2.scrollHeight - box2.clientHeight;
                        if (max2 > 0) box2.scrollTop = Math.round(prevRatio * max2);
                    });
                }
            }
            pushHistory(b, S.chapterIndex, title);
        }
    }

    // P1-7：滚动时把当前位置按比例记进 progress（节流，避免逐像素写 storage）
    var _scrollSaveAt = 0;
    function saveScrollProgress() {
        var now = Date.now();
        if (now - _scrollSaveAt < 400) return;
        _scrollSaveAt = now;
        try {
            var box = document.querySelector('.read-scroll');
            if (!box || !S.book) return;
            var max = box.scrollHeight - box.clientHeight;
            if (max <= 0) return;
            var sb2 = findShelfBook(S.book.url, S.book);
            if (!sb2) return;
            sb2.progress = { ci: S.chapterIndex, t: Date.now(),
                             scrollRatio: box.scrollTop / max };
            LS.set('shelf', S.shelf);
        } catch (e) {}
    }

    // 老 WebView 不支持 CSS 变量，主题/字号直接写内联样式
    // 主题是整套皮肤，不只是阅读器。
    // bg/bg2/bg3 对应页面/卡片/控件三层，fg 正文，dim 次要文字，line 分隔线。
    var THEMES = {
        dark: {
            // 深灰分层 + 淡蓝鲸鱼娘主色（照轻小说文库那套改的）
            bg: '#1F1F1F', bg2: '#2A2A2A', bg3: '#333333',
            fg: '#EDEDED', dim: '#8A8A8A',
            accent: '#8FC7E8', accent2: '#B9DCF0', line: '#3A3A3A',
            bar: 'rgba(31,31,31,.94)', barSolid: '#2A2A2A', safe: 'dark'
        },
        sepia: {
            bg: '#F3E9D2', bg2: '#EADFC4', bg3: '#DFD2B4',
            fg: '#3B3226', dim: '#7A6A52',
            accent: '#9A6B2F', accent2: '#B8863F', line: '#CDBD9C',
            bar: 'rgba(243,233,210,.95)', barSolid: '#EADFC4', safe: 'light'
        },
        green: {
            bg: '#C8DCC0', bg2: '#BBD3B2', bg3: '#AEC9A4',
            fg: '#24301F', dim: '#5A6B52',
            accent: '#4A7C3F', accent2: '#5F9450', line: '#A2BC97',
            bar: 'rgba(200,220,192,.95)', barSolid: '#BBD3B2', safe: 'light'
        },
        light: {
            bg: '#FFFFFF', bg2: '#F5F6F8', bg3: '#E9EBF0',
            fg: '#1A1A1A', dim: '#767C8C',
            accent: '#4A63D8', accent2: '#6B7EE8', line: '#DCDFE6',
            bar: 'rgba(255,255,255,.96)', barSolid: '#F5F6F8', safe: 'light'
        },
        // 小可 —— 鲸鱼娘配色。深海蓝底 + 淡蓝鳍光 + 一点珊瑚粉，
        // 深水里的鲸鱼，尾巴扫过的地方泛着冷光。
        xk: {
            // 透亮天蓝：亮度从 73 提到 136 上下，像白天的天空而不是傍晚的海
            bg: '#5AA9F0', bg2: '#67B4F5', bg3: '#7BC2FA',
            grad: 'linear-gradient(178deg, #74BDF7 0%, #5AA9F0 42%, #4E9EEA 100%)',
            fg: '#FFFFFF', dim: '#DCF1FF',
            accent: '#C2F3FF', accent2: '#EAFBFF', line: '#7BC2FA',
            // 顶栏/底栏跟着透明，别在天蓝上压一块深色板
            bar: 'rgba(116,189,247,.62)', barSolid: '#67B4F5', safe: 'dark',
            // 原生状态栏色：取渐变最顶上那一档（#74BDF7），
            // 不取 barSolid —— 顶栏透明后，状态栏再压 #67B4F5 会差出一格色。
            statusBar: '#74BDF7'
        }
    };

    // 配色名与顺序（「我的」页和设置页共用）
    var THEME_NAME = {
        xk: '小可', dark: '深灰', sepia: '羊皮纸', green: '护眼绿', light: '白昼'
    };
    var THEME_ORDER = ['xk', 'dark', 'sepia', 'green', 'light'];

    // 配色选择：每套带真实色块预览，点一下立刻应用
    var THEME_DESC = {
        xk: '深海蓝 · 鲸鱼娘',
        dark: '中性深灰',
        sepia: '米黄羊皮纸',
        green: '低饱和护眼绿',
        light: '纯白明亮'
    };
    function pickTheme() {
        var box = $('themePicker'), list = $('tpList');
        if (!box || !list) return;
        list.innerHTML = '';
        for (var i = 0; i < THEME_ORDER.length; i++) {
            (function (key) {
                var th = THEMES[key];
                var row = el('div', 'tp-item');

                var sw = el('div', 'tp-swatch');
                sw.style.background = th.bg;
                var bar = document.createElement('i');
                bar.style.background = th.accent;
                sw.appendChild(bar);
                row.appendChild(sw);

                var nm = el('div', 'tp-name', THEME_NAME[key] || key);
                var sub = el('div', 'tp-sub', THEME_DESC[key] || '');
                var txt = el('div', '');
                txt.appendChild(nm); txt.appendChild(sub);
                row.appendChild(txt);

                var ck = el('div', 'tp-check',
                    S.settings.theme === key ? '✓' : '');
                row.appendChild(ck);

                row.onclick = function () {
                    S.settings.theme = key;
                    syncSettings();
                    box.style.display = 'none';
                    toast('配色：' + (THEME_NAME[key] || key));
                };
                list.appendChild(row);
            })(THEME_ORDER[i]);
        }
        box.style.display = 'block';
    }

    // ─────────── 自定义背景图 ───────────
    // 只作用于「发现 / 书架 / 我的 / 详情 / 搜索」，
    // 目录和阅读页保持主题纯色 —— 那两处是拿来读字的，背景会伤眼。
    var BG_PRESETS = [
        { id: 'none', name: '不设置' },
        { id: 'p1',  name: '深海',   url: '' },
        { id: 'p2',  name: '星夜',   url: '' },
        { id: 'p3',  name: '雾林',   url: '' }
    ];

    function currentBg() {
        return (S.settings && S.settings.bg) || '';
    }

    function applyAppBg() {
        var url = currentBg();
        var b = document.body;
        if (b) {
            if (url) {
                b.style.setProperty('--bg-img', 'url("' + url + '")');
                b.classList.add('has-bg');
                // 关键：主题在启动时先把渐变写成了内联 background，
                // 内联优先级比 body.has-bg 的 CSS 规则高，不删掉图永远被盖住。
                b.style.background = '';
                b.style.backgroundAttachment = '';
            } else {
                b.classList.remove('has-bg');
                b.style.removeProperty('--bg-img');
                // 恢复主题的渐变底
                try { applyAppTheme(); } catch (e) {}
            }
        }
        var now = $('mineBgNow');
        if (now) now.textContent = url ? '自定义' : '未设置';
    }

    // 选相册里的图：优先用原生选图，退了就用 <input type=file>
    function chooseBgFromAlbum() {
        // 1) 走引擎的 callNative：它会分配回调 id 并在 __bridge 里分发。
        //    之前直接调 NativeBridge.pickImage('{}','__onPickImage') 是错的——
        //    第二个参数要的是回调 id，不是函数名，所以永远等不到回调 → 一直转圈。
        if (E && typeof E.callNative === 'function' &&
            typeof NativeBridge !== 'undefined' && NativeBridge &&
            typeof NativeBridge.pickImage === 'function') {
            loading(true, '打开相册…');
            var done = false;
            // 兜底：原生万一没回调（异常/被杀），60 秒后自己把转圈关掉
            var guard = setTimeout(function () {
                if (done) return;
                done = true;
                loading(false);
                toast('选图超时，再试一次');
            }, 60000);
            E.callNative('pickImage', {}, function (r) {
                if (done) return;
                done = true;
                clearTimeout(guard);
                loading(false);
                if (r && r.ok && r.dataUri) {
                    // 原生已缩到 1.5MB 内，再压一道确保存得下
                    shrinkImage(r.dataUri, 1440, 0.85, setBg);
                } else if (r && !r.canceled) {
                    toast('没能读到图片');
                }
            });
            return;
        }
        // 2) 退路：网页自己的文件选择
        var inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'image/*';
        inp.onchange = function () {
            var f = inp.files && inp.files[0];
            if (!f) return;
            var fr = new FileReader();
            fr.onload = function () {
                // 大图压一下再存，不然 localStorage 装不下
                shrinkImage(fr.result, 1080, 0.82, setBg);
            };
            fr.readAsDataURL(f);
        };
        inp.click();
    }

    // 把图缩到指定长边再转 dataURL，避免 localStorage 爆掉
    function shrinkImage(src, maxEdge, quality, cb) {
        var img = new Image();
        img.onload = function () {
            var w = img.width, h = img.height;
            var scale = Math.min(1, maxEdge / Math.max(w, h));
            var cw = Math.round(w * scale), chh = Math.round(h * scale);
            var cv = document.createElement('canvas');
            cv.width = cw; cv.height = chh;
            var cx = cv.getContext('2d');
            cx.drawImage(img, 0, 0, cw, chh);
            var out;
            try { out = cv.toDataURL('image/jpeg', quality); }
            catch (e) { out = src; }
            cb(out);
        };
        img.onerror = function () { cb(src); };
        img.src = src;
    }

    function setBg(url) {
        S.settings.bg = url || '';
        var ok = LS.set('settings', S.settings);
        applyAppBg();
        closeBgPicker();
        if (!ok) {
            // 存不下：本次照样生效，但如实告诉用户下次启动会丢
            toast('图片太大，本次生效，重启后可能丢失');
        }
    }

    function closeBgPicker() {
        var box = $('bgPicker');
        if (box) box.style.display = 'none';
    }

    // ─────────── 书源管理 ───────────
    // 影视APP那套的对应物：把书源列出来，能开能关。
    // 开关只影响「搜索时用哪些源」，已缓存的目录/正文不受影响 ——
    // 不然关掉一个源，书架里那本书就再也打不开了，太狠。
    function enabledSources() {
        var v = LS.get('srcOff', null);
        return v && typeof v === 'object' ? v : {};
    }

    function isSrcOn(key) {
        return !enabledSources()[key];
    }

    function setSrcOn(key, on) {
        var m = enabledSources();
        if (on) delete m[key];
        else m[key] = 1;
        LS.set('srcOff', m);
    }

    /** 数某个板块开着几个源。不传 = 小说（保持原来的默认行为） */
    function countSrcOn(sect) {
        var wantManga = (sect === 'comic');
        var n = 0;
        for (var k in E.sources) {
            if (!!E.sources[k].manga !== wantManga) continue;
            if (isSrcOn(k)) n++;
        }
        return n;
    }

    // ─────────── 从文件加载书源 ───────────
    // 和影视APP一个路子：用户把 json 丢进 /可APP/沉书APP/书源/，
    // App 启动时（以及点「重新读取」时）读进来注册成源。
    // 好处是不用改代码就能加源，也不用重新打包。
    function loadFileSources(done) {
        if (typeof NativeBridge === 'undefined' || !NativeBridge ||
            typeof NativeBridge.readSourceFiles !== 'function') {
            if (done) done(0, '这个功能要在 App 里用');
            return;
        }
        var raw = '';
        try { raw = NativeBridge.readSourceFiles() || '[]'; } catch (e) { raw = '[]'; }
        var files = [];
        try { files = JSON.parse(raw); } catch (e) { files = []; }

        var list = [], bad = 0;
        for (var i = 0; i < files.length; i++) {
            var cfg;
            try {
                cfg = JSON.parse(files[i].text);
            } catch (e) { bad++; continue; }
            // 支持两种写法：单个对象，或者一个数组
            if (Object.prototype.toString.call(cfg) === '[object Array]') {
                for (var j = 0; j < cfg.length; j++) {
                    if (cfg[j] && cfg[j].key) list.push(cfg[j]);
                }
            } else if (cfg && cfg.key) {
                list.push(cfg);
            } else {
                bad++;
            }
        }

        if (E && typeof E.registerRuleSources === 'function') {
            E.registerRuleSources(list);
        }
        // 记下来，面板里标一句「来自文件」
        var marks = LS.get('fileSrcKeys', []);
        var keys = [];
        for (var k = 0; k < list.length; k++) keys.push(list[k].key);
        LS.set('fileSrcKeys', keys);
        LS.set('fileSrcMarks', marks);   // 兼容占位，不用也没关系

        if (done) done(list.length, bad ? (bad + ' 个文件格式不对') : '');
    }

    function isFileSource(key) {
        var ks = LS.get('fileSrcKeys', []);
        for (var i = 0; i < ks.length; i++) if (ks[i] === key) return true;
        return false;
    }

    function openSrcDir() {
        if (typeof NativeBridge === 'undefined' || !NativeBridge) {
            toast('这个要在 App 里用');
            return;
        }
        var p = '';
        try { p = NativeBridge.sourceDirPath() || ''; } catch (e) { p = ''; }
        if (!p) { toast('拿不到书源目录'); return; }
        // 先写一份示例，用户打开目录就能看到照着改
        try { NativeBridge.writeSampleSource(function () {}); } catch (e) {}
        toast('书源目录：' + p, 5000);
        if (typeof NativeBridge.openFolder === 'function') {
            try { NativeBridge.openFolder(p); } catch (e) {}
        }
    }

    // 需要登录/验证的源，统一在这里定义。
    // 它们不走开关 —— 开关对这类源没意义，真正要的是「去验证 / 去登录」。
    var LOGIN_SOURCES = {
        bl:  { label: '哔哩轻小说', btn: '去验证',
               url: 'https://www.linovelib.com/S6/', cookie: '',
               okText: '验证过了，30 分钟内搜索免验证' },
        wk8: { label: '轻小说文库', btn: '去登录',
               url: 'https://www.wenku8.net/login.php', cookie: 'jieqiUserInfo',
               okText: '登录上了，现在能搜文库' }
    };

    function runWebLogin(key, cb) {
        var cfg = LOGIN_SOURCES[key];
        if (!cfg) return;
        if (typeof NativeBridge === 'undefined' || !NativeBridge ||
            typeof NativeBridge.webLogin !== 'function') {
            toast('这个要在 App 里用');
            return;
        }
        try {
            E.callNative('webLogin', { url: cfg.url, cookie: cfg.cookie }, function (r) {
                if (r && r.ok) {
                    try { E.dropCookieCache(); } catch (e) {}
                    toast(cfg.okText);
                    if (cb) cb(true);
                } else {
                    toast('还没成功，再试一次');
                    if (cb) cb(false);
                }
            });
        } catch (e) { toast('打不开页面'); }
    }

    // sect 现在只用得上 'novel'（漫画源还没接），留着参数以后接漫画源好用
    function openSrcSheet(sect) {
        var box = $('srcSheet'), list = $('srcList');
        if (!box || !list) return;
        sect = sect || 'novel';
        list.innerHTML = '';

        // 按板块分源：小说只看非漫画源，漫画只看 manga 源。
        // 以前这里是硬编码 if (src.manga) continue —— 等于漫画源永远进不了这张表，
        // 「我的 → 资源 → 漫画」只能显示「暂无源」。
        var wantManga = (sect === 'comic');
        var rows = [];
        for (var k in E.sources) {
            var src = E.sources[k];
            if (!!src.manga !== wantManga) continue;
            rows.push({ key: k, src: src });
        }

        // 表头告诉用户这是在管哪个板块的源
        var cap = el('div', 'src-row', '');
        cap.className = 'src-cap';
        cap.textContent = wantManga ? ('漫画源 · ' + rows.length + ' 个')
                                    : ('小说源 · ' + rows.length + ' 个');
        list.appendChild(cap);
        // 能搜索的排前面，方便一眼看到有哪些搜索源
        rows.sort(function (a, b) {
            var d = (b.src.canSearch ? 1 : 0) - (a.src.canSearch ? 1 : 0);
            if (d !== 0) return d;
            return (a.src.name || '').localeCompare(b.src.name || '');
        });

        for (var i = 0; i < rows.length; i++) {
            (function (r) {
                var on = isSrcOn(r.key);
                var row = el('div', 'src-row' + (on ? '' : ' is-off'));

                var main = el('div', 'sr-main');
                var nameWrap = el('div', 'sr-name');
                nameWrap.appendChild(document.createTextNode(r.src.name || r.key));
                if (!r.src.canSearch) {
                    nameWrap.appendChild(el('span', 'src-tagline', '仅目录/正文'));
                }
                main.appendChild(nameWrap);

                var sub;
                if (LOGIN_SOURCES[r.key]) sub = '需要先' + LOGIN_SOURCES[r.key].btn.replace('去', '');
                else if (isFileSource(r.key)) sub = '来自书源文件';
                else if (r.src.rule) sub = '内置规则源';
                else sub = r.src.canSearch ? '内置源' : '内置源 · 不支持搜索';
                main.appendChild(el('div', 'sr-sub', sub));
                row.appendChild(main);

                // 需要登录/验证的源：不给开关，给「去验证 / 去登录」按钮。
                // 开关对它们是没意义的 —— 关掉了也还是要登录才能用。
                if (LOGIN_SOURCES[r.key]) {
                    var cfg2 = LOGIN_SOURCES[r.key];
                    var goBtn = el('button', 'src-gobtn', cfg2.btn);
                    goBtn.onclick = function (e) {
                        if (e && e.stopPropagation) e.stopPropagation();
                        runWebLogin(r.key, function (ok) {
                            if (ok) openSrcSheet(sect);   // 重画，状态才更新
                        });
                    };
                    row.appendChild(goBtn);
                    list.appendChild(row);
                    return;
                }

                var sw = el('div', 'src-sw' + (on ? ' on' : ''));
                sw.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    var now = !isSrcOn(r.key);
                    setSrcOn(r.key, now);
                    if (now) sw.className = 'src-sw on';
                    else sw.className = 'src-sw';
                    row.className = 'src-row' + (now ? '' : ' is-off');
                    refreshSrcBadge();
                    toast(now ? ('已启用「' + r.src.name + '」')
                              : ('已停用「' + r.src.name + '」'));
                };
                row.appendChild(sw);

                list.appendChild(row);
            })(rows[i]);
        }

        box.style.display = 'block';
        refreshSrcBadge();
    }

    function closeSrcSheet() {
        var box = $('srcSheet');
        if (box) box.style.display = 'none';
    }

    function refreshSrcBadge() {
        // 书源管理那一行已经并入「资源 → 小说」，徽标跟着挪过去
        var b = $('mineNovelSrc');
        if (b) b.textContent = countSrcOn('novel') + ' 个源';
        // 漫画那边以前写死「暂无源」，现在真的有源了，跟着实际数量走
        var c = $('mineComicSrc');
        if (c) {
            var n = countSrcOn('comic');
            c.textContent = n ? (n + ' 个源') : '暂无源';
        }
    }


    function pickBg() {
        var box = $('bgPicker'), list = $('bgList');
        if (!box || !list) return;
        list.innerHTML = '';

        // 「不设置」
        var none = el('div', 'bg-item none-bg');
        if (!currentBg()) none.className += ' on';
        var nt = el('div', 'bg-thumb', '默认');
        none.appendChild(nt);
        none.appendChild(el('div', 'bg-name', '不设置'));
        none.onclick = function () { setBg(''); };
        list.appendChild(none);

        // 已选的自定义图（缩略）
        var cur = currentBg();
        if (cur) {
            var own = el('div', 'bg-item on');
            var ot = el('div', 'bg-thumb');
            ot.style.backgroundImage = 'url("' + cur + '")';
            own.appendChild(ot);
            own.appendChild(el('div', 'bg-name', '当前'));
            own.onclick = function () { closeBgPicker(); };
            list.appendChild(own);
        }

        // 从相册选
        var add = el('div', 'bg-item add');
        add.appendChild(el('div', 'bg-thumb', '＋'));
        add.appendChild(el('div', 'bg-name', '从相册选'));
        add.onclick = chooseBgFromAlbum;
        list.appendChild(add);

        box.style.display = 'block';
    }

    // 设置变更后的统一收尾：存盘 + 重新上色 + 刷新设置页控件
    // 注意：必须放在模块级，pickTheme / 我的页 都要能调到它。
    // 版本号只有这一个来源：改版本只改这里（和 build.sh 的 VERSION_NAME 同步）
    // 榜单最多翻到第几页。源站每页 30 本，第 4 页往后内容开始重复，
    // 翻到这儿就绕回第一页。
    var RANK_MAX_PAGE = 3;

    var APP_VER = '1.0.32';

    // 老版本存下来的设置里没有 readMode / readMode 之类的新字段，
    // 这里补上默认值，不然面板打开时没有任何一项是选中的。
    if (S.settings.readMode !== 'page') S.settings.readMode = 'scroll';

    function syncSettings() {
        // 主题一换，背景图那层纱也要跟着换色，重刷一遍
        try { applyAppBg(); } catch (e) {}
        LS.set('settings', S.settings);
        applyReaderStyle();
        renderSettings();
        var a = $('setFont');
        if (a) a.value = S.settings.font;
        var c = $('setLine');
        if (c) c.value = S.settings.line;
        var e1 = $('setTheme');
        if (e1) e1.value = S.settings.theme;
        syncReaderPanel();
        var mine = $('mineThemeNow');
        if (mine) mine.textContent = THEME_NAME[S.settings.theme] || '小可';
        renderDrawerCounts();
        // 设置页底部那行版本号别再写死在 HTML 里，跟着 APP_VER 走
        var sf = document.querySelector ? document.querySelector('.set-foot') : null;
        if (sf) sf.textContent = '沉书 v' + APP_VER;
        var mf = $('mineVer');
        if (mf) mf.textContent = '沉书 v' + APP_VER;
    }

    // 把主题铺到整个 App（顶栏、抽屉、列表、设置页……），不只是阅读器
    // 关于对话框
    // ─────────── 关于沉书 ───────────
    // 毛玻璃弹窗。站点列表不写死 —— 直接从引擎的真实源表读，
    // 这样加减源不用再回来改这段文案（上一版就是手写的，早就和实际对不上了）。
    var abSect = 'novel';

    // 从 host 里剥出纯域名，和「（linovelib.com）」那种写法一致
    function abHostOf(src) {
        // siteLabel 优先：有些源的 host 是 API 域名（api.mangadex.org），
        // 展示给用户看的应该是主站域名。
        if (src.siteLabel) return src.siteLabel;
        var h = src.host || src.site || '';
        if (!h) return '';
        return h.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    }

    function abCollect(sect) {
        var wantManga = sect === 'comic';
        var rows = [];
        if (!E || !E.sources) return rows;
        for (var k in E.sources) {
            if (!E.sources.hasOwnProperty(k)) continue;
            var src = E.sources[k];
            if (!src || !src.name) continue;
            if (!!src.manga !== wantManga) continue;
            // 同一个域名只留一条（笔趣阁规则版和信息版都是 bpshu.cc，
            // 列表里没必要出现两遍）
            var host = abHostOf(src);
            var dup = false;
            for (var i = 0; i < rows.length; i++) {
                if (rows[i].host && rows[i].host === host) { dup = true; break; }
            }
            if (dup) continue;
            rows.push({ name: src.name, host: host });
        }
        return rows;
    }

    function renderAboutSites() {
        var box = $('abSites');
        if (!box) return;
        var rows = abCollect(abSect);
        box.innerHTML = '';
        if (!rows.length) {
            box.innerHTML = '<div class="ab-empty">' +
                (abSect === 'comic' ? '漫画源还没接上' : '暂无可用书源') +
                '</div>';
            return;
        }
        for (var i = 0; i < rows.length; i++) {
            var d = document.createElement('div');
            d.className = 'ab-site';
            var n = document.createElement('span');
            n.className = 'ab-site-name';
            n.textContent = rows[i].name;
            var u = document.createElement('span');
            u.className = 'ab-site-url';
            u.textContent = rows[i].host ? ('（' + rows[i].host + '）') : '';
            d.appendChild(n);
            d.appendChild(u);
            box.appendChild(d);
        }
    }

    function syncAboutTabs() {
        var tabs = document.querySelectorAll('#aboutSheet .ab-tab');
        for (var i = 0; i < tabs.length; i++) {
            var on = tabs[i].getAttribute('data-ab') === abSect;
            tabs[i].className = 'ab-tab' + (on ? ' active' : '');
        }
    }

    function openAbout() {
        var box = $('aboutSheet');
        if (!box) return;
        var v = $('abVer');
        if (v) v.textContent = '沉书 v' + APP_VER;
        abSect = 'novel';          // 每次打开都从「小说」开始
        syncAboutTabs();
        renderAboutSites();
        renderAboutStore();
        box.className = 'about-sheet show';
    }

    /** 把离线文件的真实位置写进「关于沉书」。
        星稀问过「下载的小说存放路径在哪」，与其口头解释，不如直接摆在面板上。 */
    function renderAboutStore() {
        var box = $('abStore');
        if (!box) return;
        var info = null;
        try {
            if (typeof NativeBridge !== 'undefined' && NativeBridge &&
                NativeBridge.storageInfo) {
                info = JSON.parse(NativeBridge.storageInfo());
            }
        } catch (e) { info = null; }
        if (!info || !info.ok) {
            box.innerHTML = '';
            box.style.display = 'none';
            return;
        }
        box.style.display = '';
        box.innerHTML = '';

        // 1.0.31 改成「有权限就存 可APP/沉书APP/下载/，没权限就存 App 私有目录」。
        // 所以这里分两种说法，别让人以为自己哪里配错了。
        // 想存到沉书APP文件夹里的话，「所有文件访问」是唯一的路，
        // 直接给一条可点的入口，别让他自己去设置里翻。
        if (!info.public) {
            var warn = el('div', 'ab-dim',
                '现在存在 App 自己的目录里——不需要任何权限，装上就能用。' +
                '想让它和沉书APP文件夹放一起（文件管理器能看见、卸载也不丢），' +
                '授权「所有文件访问」后就会自动改存过去：');
            warn.style.color = '#FFD9A0';
            box.appendChild(warn);
            var grant = el('button', 'btn', '去授权（所有文件访问）');
            grant.style.marginTop = '10px';
            grant.onclick = function () {
                try {
                    if (NativeBridge && NativeBridge.requestAllFilesAccess) {
                        NativeBridge.requestAllFilesAccess();
                        toast('请在设置里打开「允许访问所有文件」，回来重进这个页面即可');
                    }
                } catch (e) {}
            };
            box.appendChild(grant);
            var hr = el('div', 'ab-dim', '');
            hr.style.height = '1px';
            hr.style.background = 'rgba(255,255,255,.12)';
            hr.style.margin = '12px 0';
            box.appendChild(hr);
        }

        // 给一个「找回旧数据」入口。
        // 1.0.26 换存储路径时漏了迁移，升级后老书全读不到；
        // 虽然 Bridge 启动时会自动搬，但万一没搬成，用户不该只能干看着。
        var fixRow = el('button', 'btn', '找回旧版本下载的书');
        fixRow.style.marginBottom = '10px';
        fixRow.onclick = function () {
            try {
                if (!(NativeBridge && NativeBridge.migrateNow)) { toast('当前版本不支持'); return; }
                var r = JSON.parse(NativeBridge.migrateNow());
                if (!r.ok) { toast('迁移失败：' + (r.error || '未知')); return; }
                if (r.moved > 0) {
                    toast('已找回 ' + r.moved + ' 本，共 ' + r.total + ' 本');
                } else if (r.total > 0) {
                    toast('没有需要搬的，当前共 ' + r.total + ' 本');
                } else if (!r.legacyExists) {
                    toast('旧目录里也没有数据');
                } else {
                    toast('旧目录有数据但搬迁失败，可能需要「所有文件访问」授权');
                }
                // 迁移完重新读一遍书架和统计
                try { refreshCacheStats(); } catch (e) {}
                try { renderDownloads(); } catch (e) {}
                try { renderShelf(); } catch (e) {}
                openAbout();
            } catch (e) {
                toast('操作失败：' + (e && e.message ? e.message : e));
            }
        };
        box.appendChild(fixRow);

        box.appendChild(el('div', 'ab-dim',
            '离线内容：' + (info.count || 0) + ' 本 · ' + fmtSize(info.bytes || 0)));
        box.appendChild(el('div', 'ab-dim',
            info.public ? '小说正文存放在（文件管理器可直接查看、拷贝，卸载不丢）'
                        : '小说正文存放位置（App 私有目录，卸载会清空）'));
        var pth = el('div', 'ab-path', info.books || '');
        box.appendChild(pth);

        // 书源目录路径也常驻显示，别只靠 openSrcDir 的 5 秒 toast，
        // 用户照着这个路径放 .json 书源文件即可（路径与 sourceDir() 一致，
        // 这里只拼路径字符串、不调 sourceDirPath()，避免打开关于页就建空目录）
        box.appendChild(el('div', 'ab-dim', '书源文件放在（把 .json 书源放进这个目录）'));
        box.appendChild(el('div', 'ab-path',
            '/storage/emulated/0/可APP/沉书APP/书源'));

        // 老位置还有东西就摆出来 —— 升级后数据「消失」时，
        // 至少能一眼看到它是不是还躺在旧目录里，不用瞎猜。
        if (info.legacyCount > 0) {
            var lg = el('div', 'ab-dim',
                '旧版本位置还有 ' + info.legacyCount + ' 本没搬过来：');
            lg.style.color = '#FFD9A0';
            lg.style.marginTop = '8px';
            box.appendChild(lg);
            box.appendChild(el('div', 'ab-path', info.legacyPath || ''));
        }
    }

    function closeAbout() {
        var box = $('aboutSheet');
        if (box) box.className = 'about-sheet';
    }

    function bindAbout() {
        var tabs = document.querySelectorAll('#aboutSheet .ab-tab');
        for (var i = 0; i < tabs.length; i++) {
            tabs[i].onclick = function () {
                abSect = this.getAttribute('data-ab') || 'novel';
                syncAboutTabs();
                renderAboutSites();
                // 列表要滚回顶部，否则切到源多的那一栏会停在下半截
                var box = $('abSites');
                if (box) box.scrollTop = 0;
            };
        }
        var ok = $('abOk');
        if (ok) ok.onclick = closeAbout;
        var mask = $('abMask');
        if (mask) mask.onclick = closeAbout;
    }

    // 老的入口保留这个名字，别的地方要是还有调用就不会 undefined
    function aboutDialog() { openAbout(); }


    function applyAppTheme() {
        var th = THEMES[S.settings.theme] || THEMES.xk;
        var root = document.documentElement;
        if (!root || !root.style) return;
        var vars = {
            '--bg': th.bg, '--bg2': th.bg2, '--bg3': th.bg3,
            '--fg': th.fg, '--dim': th.dim,
            '--accent': th.accent, '--accent2': th.accent2, '--line': th.line,
            // 这两个以前漏了：顶栏/底栏一直吃 CSS 里的深灰兜底
            '--bar': th.bar || th.bg2,
            '--card': th.card || th.bg2
        };
        for (var k in vars) {
            if (vars.hasOwnProperty(k)) {
                try { root.style.setProperty(k, vars[k]); } catch (e) {}
            }
        }
        // 老 WebView 不支持 CSS 变量的兜底：直接刷关键元素的背景
        var bodyEl = document.body;
        if (bodyEl) {
            // 设了自定义背景图时，body 的背景由 applyAppBg 管，
            // 这里不能再写 style.background —— 一写就把图冲掉了。
            if (bodyEl.classList.contains('has-bg')) {
                // 只更新那层纱的颜色，图保留
                bodyEl.style.color = th.fg;
            } else if (th.grad) {
                bodyEl.style.background = th.grad;
                // 不用 fixed 附着：body 是滚动容器，fixed 背景会另开合成层，
                // 顶上那条黑带有一部分就是这么来的。scroll 一样好看。
                bodyEl.style.backgroundAttachment = 'scroll';
            } else {
                bodyEl.style.background = th.bg;
            }
            bodyEl.style.color = th.fg;
        }
        var bar = $('topbar');
        if (bar) {
            // 顶栏是 relative（不是 fixed），所以可以安全地保持透明：
            // 它会直接露出下面 body/背景图，不需要自己再画一遍背景，
            // 也就不会踩到 fixed 合成黑板的坑。这里必须清空，
            // 别写任何 background，否则又盖出一块色。
            bar.style.background = '';
            bar.style.backgroundImage = '';
            bar.style.backgroundAttachment = '';
            bar.style.borderBottomColor = 'transparent';
        }
        try { root.style.setProperty('--barSolid', th.barSolid || th.bg2); } catch (e) {}
        var dr = $('drawer');
        if (dr) dr.style.background = th.barSolid;
        // 通知原生状态栏跟着变（见 MainActivity 的 setStatusTheme）
        notifyStatusBar(th.safe);
    }

    var lastSafe = null;   // null = 还没同步过，首次一定要推给原生
    function notifyStatusBar(safe) {
        try {
            if (typeof NativeBridge === 'undefined' || !NativeBridge) return;
            var th = THEMES[S.settings.theme] || THEMES.xk;
            // 优先把真实底色推给原生，让它自己算图标黑白。
            // 顶栏现在是透明的，状态栏要跟着页面渐变的最上面那一档走，
            // 所以主题里给了 statusBar 就用它，没给的退回 barSolid。
            var sc = th && (th.statusBar || th.barSolid);
            // 去重按真实要推的颜色，不能按 safe 去重 ——
            // xk 和 dark 的 safe 都是 'dark'，按 safe 去重会导致切主题不刷新。
            if (sc && sc === lastSafe) return;
            lastSafe = sc || safe;
            if (typeof NativeBridge.setStatusThemeBar === 'function' && sc) {
                NativeBridge.setStatusThemeBar(sc);
                return;
            }
            if (typeof NativeBridge.setStatusTheme === 'function') {
                NativeBridge.setStatusTheme(safe);
            }
        } catch (e) {}
    }

    function applyReaderStyle() {
        applyAppTheme();
        var st = S.settings;
        var th = THEMES[st.theme] || THEMES.dark;
        var r = $('view-read');
        // 只换主题 class，不能硬加 active —— 否则在设置页改个字号，
        // 阅读器会叠到设置页上面（两个 view 同时 display:block）。
        var active = (S.view === 'read') ? ' active' : '';
        r.className = 'view' + active + ' reader theme-' + st.theme;
        r.style.background = th.bg;

        var body = $('readBody');
        body.style.fontSize = st.font + 'px';
        body.style.lineHeight = (st.line / 100).toFixed(2);
        body.style.color = th.fg;

        var title = $('readTitle');
        title.style.color = th.fg;

        // 阅读页的上下栏必须用**实色**，别用 th.bar（那是半透明的）：
        // 这台 WebView 上 fixed + 半透明 + blur 会合成出一整块黑板，
        // 就是阅读页顶上那条去不掉的黑色横幅。用阅读页自己的底色最稳，
        // 顺带和正文背景连成一片，看不出有一条栏。
        var tops = $('readTop'), bar = $('readBar');
        var solidBg = th.bg;   // 跟 r.style.background 完全一致，栏和正文才连成一片
        tops.style.background = solidBg;
        bar.style.background = solidBg;
        tops.style.borderBottomColor = 'transparent';
        bar.style.borderTopColor = 'transparent';

        var btns = tops.getElementsByTagName('button');
        for (var i = 0; i < btns.length; i++) btns[i].style.color = th.fg;
        var b2 = bar.getElementsByTagName('button');
        for (var j = 0; j < b2.length; j++) b2[j].style.color = th.fg;

        // 顶栏副标题（章节名）跟着主题走，否则白昼主题下看不清
        var sub = $('readSub');
        if (sub) sub.style.color = th.fg;

        // 翻页模式下正文禁止自己滚（改由我们按屏推进），
        // 滚动模式恢复原生滚动。
        var sc = document.querySelector('.read-scroll');
        if (sc) {
            sc.style.overflowY = (st.readMode === 'page') ? 'hidden' : 'auto';
        }
    }

    // ─────────── 阅读器点击分区 ───────────
    // 小说 App 的通用手感：点在左边三分之一翻上一页，右边三分之一翻下一页，
    // 点中间呼出/收起菜单。原来是「点哪都只是收起顶底栏」，翻页还得点底部按钮。
    function isMenuOpen() {
        var top = $('readTop');
        return top && top.className.indexOf('hidden') < 0;
    }

    // ─────────── 阅读页目录抽屉 ───────────
    // 就地弹出，不离开当前章节。滚到当前章并高亮，点章节直接跳过去。
    //
    // ⚠️ 抽屉里的目录改成「按段显示」了，和阅读页外面那个目录页一致：
    // 几千章一次性铺出来既慢又没法翻。这里复用同一套 TOC_SEG_SIZE 分段，
    // 段号和正序倒序状态也用 S.novelTocSeg / S.tocAsc.novel —— 两处看到的是同一份状态，
    // 在抽屉里跳了段，退出去再看目录页也是那一段。
    function openReaderToc() {
        var tray = $('rdTocTray'), mask = $('rdTocMask');
        if (!tray) return;
        var b = S.book;
        if (!b || !S.toc || !S.toc.length) { toast('目录还没加载好'); return; }

        $('rdTocName').textContent = b.name || '目录';
        $('rdTocCount').textContent = '共 ' + S.toc.length + ' 章';

        // 打开时把当前看到的那一章所在段对齐过去
        var cur0 = S.chapterIndex || 0;
        S.novelTocSeg = Math.floor(cur0 / TOC_SEG_SIZE);

        renderReaderToc();

        tray.className = 'rd-toc-tray show';
        if (mask) mask.className = 'rd-toc-mask show';
        // ⚠️ 这里不能再调用 showReaderBars(false) 了。
        // 之前这么做，抽屉关掉后底栏「上一章/目录/下一章」就一起消失，
        // 因为关抽屉那条路径只收抽屉、不负责把栏加回来。
        // 抽屉自己有遮罩，底栏被盖住就够，不用真去隐藏。
    }

    /** 只铺当前这一段（最多 TOC_SEG_SIZE 章），并把工具行刷成当前状态 */
    function renderReaderToc() {
        var box = $('rdTocList');
        if (!box) return;
        var b = S.book;
        if (!b || !S.toc || !S.toc.length) return;

        var total = S.toc.length;
        var asc = S.tocAsc.novel !== false;
        var segs = Math.max(1, Math.ceil(total / TOC_SEG_SIZE));
        var seg = S.novelTocSeg || 0;
        if (seg < 0) seg = 0;
        if (seg >= segs) seg = segs - 1;

        // 工具行：跳段按钮的文字 + 正序/倒序
        var jb = $('rdTocJump'), ob = $('rdTocOrder');
        if (jb) {
            if (total > TOC_SEG_SIZE) {
                jb.style.display = '';
                jb.textContent = tocSegLabel('novel', seg, total);
            } else {
                jb.style.display = 'none';     // 只有一段，没什么可选
            }
        }
        if (ob) ob.textContent = asc ? '正序' : '倒序';

        // 算这一段要铺哪些下标：正序取 [from,to)，倒序从末尾往前数
        var from = seg * TOC_SEG_SIZE;
        var to = Math.min(from + TOC_SEG_SIZE, total);
        var idxs = [];
        if (asc) {
            for (var i = from; i < to; i++) idxs.push(i);
        } else {
            var hi = total - 1 - from;
            var lo = Math.max(0, total - to);
            for (var j = hi; j >= lo; j--) idxs.push(j);
        }

        var cur = S.chapterIndex || 0;
        box.innerHTML = '';
        var frag = document.createDocumentFragment();
        for (var n = 0; n < idxs.length; n++) {
            (function (idx) {
                var it = el('div', 'rd-toc-item' + (idx === cur ? ' read' : ''));
                it.appendChild(el('span', 'tnum', String(idx + 1)));
                it.appendChild(el('span', 'ttitle', S.toc[idx].title || ('第 ' + (idx + 1) + ' 章')));
                it.onclick = function () {
                    closeReaderToc();
                    if (idx !== S.chapterIndex) openChapter(b, idx);
                };
                frag.appendChild(it);
            })(idxs[n]);
        }
        box.appendChild(frag);

        // 等高亮那章渲染完再滚过去，否则 scrollTop 落到 0
        setTimeout(function () {
            var hit = box.querySelector('.rd-toc-item.read');
            if (hit) {
                var top = hit.offsetTop - box.clientHeight / 2 + hit.clientHeight / 2;
                box.scrollTop = top > 0 ? top : 0;
            }
        }, 30);
    }

    function closeReaderToc() {
        var tray = $('rdTocTray'), mask = $('rdTocMask');
        if (tray) tray.className = 'rd-toc-tray';
        if (mask) mask.className = 'rd-toc-mask';
        // 收抽屉后把顶底栏确保带回来：万一之前被收起过（点正文中间那种情况），
        // 用户选完章节回来看到底栏没了会很懵。
        if (S.view === 'read') showReaderBars(true);
    }

    /**
     * 漫画阅读器的话目录抽屉 —— 和小说那边同一套交互：
     * 就地弹出、在当前位置换话、点右边那条缝或 ✕ 收回，读完还在原地。
     * 原来点「目录」是 showView('comic-toc') 直接跳走整个页面，
     * 回来得一路退，看一半就断了。
     */
    function openComicReaderToc() {
        var tray = $('cRdTocTray'), mask = $('cRdTocMask');
        if (!tray) return;
        var c = S.comic;
        if (!c || !S.comicToc || !S.comicToc.length) { toast('目录还没加载好'); return; }

        if ($('cRdTocName')) $('cRdTocName').textContent = c.name || '目录';
        if ($('cRdTocCount')) $('cRdTocCount').textContent = '共 ' + S.comicToc.length + ' 话';

        // 打开时把当前这一话所在段对齐过去（和阅读页外的目录页共用段号）
        var _h0 = findComicHistory(c.slug || c.url || '');
        var cur0 = _h0 ? (_h0.ci || 0) : 0;
        S.comicTocSeg = Math.floor(cur0 / TOC_SEG_SIZE);

        renderComicReaderToc();

        tray.className = 'rd-toc-tray show';
        if (mask) mask.className = 'rd-toc-mask show';
    }

    /** 只铺当前这一段（最多 TOC_SEG_SIZE 话），并刷新工具行 */
    function renderComicReaderToc() {
        var box = $('cRdTocList');
        if (!box) return;
        var c = S.comic;
        if (!c || !S.comicToc || !S.comicToc.length) return;

        var total = S.comicToc.length;
        var asc = S.tocAsc.comic !== false;
        var segs = Math.max(1, Math.ceil(total / TOC_SEG_SIZE));
        var seg = S.comicTocSeg || 0;
        if (seg < 0) seg = 0;
        if (seg >= segs) seg = segs - 1;

        var jb = $('cRdTocJump'), ob = $('cRdTocOrder');
        if (jb) {
            if (total > TOC_SEG_SIZE) {
                jb.style.display = '';
                jb.textContent = tocSegLabel('comic', seg, total);
            } else {
                jb.style.display = 'none';
            }
        }
        if (ob) ob.textContent = asc ? '正序' : '倒序';

        var from = seg * TOC_SEG_SIZE;
        var to = Math.min(from + TOC_SEG_SIZE, total);
        var idxs = [];
        if (asc) {
            for (var i = from; i < to; i++) idxs.push(i);
        } else {
            var hi = total - 1 - from;
            var lo = Math.max(0, total - to);
            for (var j = hi; j >= lo; j--) idxs.push(j);
        }

        // 当前看到第几话：和目录页一样从观看记录里取（不另存一份状态）
        var _h = findComicHistory(c.slug || c.url || '');
        var cur = _h ? (_h.ci || 0) : 0;

        box.innerHTML = '';
        var frag = document.createDocumentFragment();
        for (var n = 0; n < idxs.length; n++) {
            (function (idx) {
                var it = el('div', 'rd-toc-item' + (idx === cur ? ' read' : ''));
                it.appendChild(el('span', 'tnum', String(idx + 1)));
                it.appendChild(el('span', 'ttitle',
                    S.comicToc[idx].title || ('第 ' + (idx + 1) + ' 话')));
                it.onclick = function () {
                    closeComicReaderToc();
                    if (idx !== cur) openComicChapter(c, idx);
                };
                frag.appendChild(it);
            })(idxs[n]);
        }
        box.appendChild(frag);

        setTimeout(function () {
            var hit = box.querySelector('.rd-toc-item.read');
            if (hit) {
                var top = hit.offsetTop - box.clientHeight / 2 + hit.clientHeight / 2;
                box.scrollTop = top > 0 ? top : 0;
            }
        }, 30);
    }

    function closeComicReaderToc() {
        var tray = $('cRdTocTray'), mask = $('cRdTocMask');
        if (tray) tray.className = 'rd-toc-tray';
        if (mask) mask.className = 'rd-toc-mask';
    }

    function showReaderBars(on) {
        var top = $('readTop'), bar = $('readBar');
        if (top) top.className = 'read-top' + (on ? '' : ' hidden');
        if (bar) bar.className = 'read-bar' + (on ? '' : ' hidden');
        if (!on) closeReaderPanel();
    }

    function bindReaderTaps() {
        var body = $('readBody');
        if (!body) return;
        // P1-7：滚动时持续保存 scrollRatio（只挂一次）
        try {
            var scEl = document.querySelector('.read-scroll');
            if (scEl && !scEl.__scrollSaveBound) {
                scEl.__scrollSaveBound = true;
                scEl.addEventListener('scroll', saveScrollProgress);
            }
        } catch (e) {}
        body.onclick = function (e) {
            // 菜单开着的时候，点正文只负责收起来。
            // ⚠️ 不能只看顶栏是否 hidden —— 进阅读页时顶栏默认是显示的，
            // 但那时候菜单是收起的。判定要以「设置面板开着没」为准。
            var pm = $('panel');
            if (pm && pm.className.indexOf('show') >= 0) {
                // 菜单开着时点正文：只收面板和顶底栏。
                // 顶底栏留着太压视线，一起收掉才是沉浸阅读。
                closeReaderPanel();
                showReaderBars(false);
                return;
            }

            var rect = this.getBoundingClientRect();
            var x = (e && e.clientX ? e.clientX : rect.width / 2) - rect.left;
            var ratio = rect.width ? (x / rect.width) : 0.5;

            if (S.settings.readMode === 'page') {
                // 翻页模式：左三分之一回上一页，右三分之一下一屏，中间呼出菜单
                if (ratio < 0.33) { readerScrollPage(-1); return; }
                if (ratio > 0.67) { readerScrollPage(1); return; }
                showReaderBars(true);
                openReaderPanel();
                return;
            }
            // 滚动模式：左右轻点也能翻章（很多人习惯点边翻章），中间呼出菜单
            if (ratio < 0.22) { prevChapter(); return; }
            if (ratio > 0.78) { nextChapter(); return; }
            // 点中间：顶底栏 + 设置面板一起出来，这是小说 App 的标准手感
            showReaderBars(true);
            openReaderPanel();
        };
    }

    // 翻页模式：整屏推进，到底了自动进下一章
    //
    // ⚠️ 原来 step = 视口高 - 60，想「留点重叠别切掉尾巴」，结果正好相反：
    // 视口是 overflow:hidden，一次只推进 h-60，那 60px 就永远停在屏幕下方
    // 之外没人看见 —— 每翻一屏丢一行，翻两下上面又对不齐。
    // 星稀反馈的「上边的字或下边的字被吞」就是这个。
    // 现在改成整屏推进（按 h 走），既不丢字也不会和上一屏重叠错位。
    // 真实行高：字号 × 行距倍数。applyReaderStyle 里就是这么写进 readBody 的，
    // 直接从元素上读 computed 值，不自己拿设置再算一遍（两边会漂）。
    function readerLineHeight() {
        var b = $('readBody');
        if (!b) return 0;
        var lh = parseFloat(getComputedStyle(b).lineHeight);
        if (!lh || isNaN(lh)) {
            // 老 WebView 可能返回 'normal'，退回自己算
            var fs = parseFloat(getComputedStyle(b).fontSize) || 18;
            lh = fs * ((S.settings.line || 180) / 100);
        }
        return lh;
    }

    function readerScrollPage(dir) {
        var sc = document.querySelector('.read-scroll');
        if (!sc) return;
        var h = sc.clientHeight;
        if (h <= 0) return;
        var before = sc.scrollTop;
        var max = sc.scrollHeight - sc.clientHeight;

        if (dir > 0 && before >= max - 4) { nextChapter(); return; }
        if (dir < 0 && before <= 2) { prevChapterAtEnd(); return; }

        // ⚠️ 以前是 step = clientHeight，正好一整屏。
        // 但正文行高不是屏幕高度的整数倍，整屏翻页后上一屏的最后一行
        // 会被视口上沿切成半截 —— 就是"翻页吞上下字"。
        // 现在让落点吸附到行网格上：正文第一行从 padding-top 开始，
        // 所以对齐基准是「padTop + k×行高」，不是行高的整数倍。
        var lh = readerLineHeight();
        var target = before + dir * h;
        if (lh > 1) {
            var padTop = parseFloat(getComputedStyle($('readBody')).paddingTop) || 0;
            // ⚠️ 必须 floor 不能 round。
            // round 在「小数部分 > 0.5」时会越过目标位置，落点跑到下一屏之后，
            // 中间那几像素的缝隙就把某些行彻底跳过了 —— 那才是真的吞字。
            // floor 保证落点永远 <= 目标，两屏之间有重叠，一行都不会漏。
            var k = Math.floor((target - padTop) / lh);
            if (k < 0) k = 0;
            target = padTop + k * lh;
            // 落点不能越过内容末尾，也不能往回倒退太多
            if (dir > 0 && target <= before) target = before + h;
            if (dir < 0 && target >= before) target = before - h;
        }
        sc.scrollTop = target;
    }

    // 往上翻到底、要退到上一章时，应该停在上一章的**末尾**（最后一屏），
    // 而不是像 prevChapter 那样回到上一章开头。
    function prevChapterAtEnd() {
        if (S.chapterIndex <= 0) { toast('已经是第一章'); return; }
        pendingChapterTail = true;
        openChapter(S.book, S.chapterIndex - 1);
    }

    // ─────────── 阅读设置面板 ───────────
    function openReaderPanel() {
        $('panel').className = 'panel show';
        syncReaderPanel();
    }
    function closeReaderPanel() {
        var p = $('panel');
        if (p) p.className = 'panel';
    }

    // 面板上的选中态跟当前设置对齐
    function syncReaderPanel() {
        var fv = $('rdFontVal');
        if (fv) fv.textContent = S.settings.font;

        // 行距：存的是百分比（150/180/215…），面板上显示成 1.5 / 1.8 这种倍数
        var lvv = $('rdLineVal');
        if (lvv) lvv.textContent = ((S.settings.line || 180) / 100).toFixed(1);
        var modeChips = document.querySelectorAll('#rdModeChips .rd-chip');
        for (var j = 0; j < modeChips.length; j++) {
            var mv = modeChips[j].getAttribute('data-mode');
            modeChips[j].className = 'rd-chip' + (mv === (S.settings.readMode || 'scroll') ? ' on' : '');
        }
        var thChips = document.querySelectorAll('#rdThemeChips .rd-chip');
        for (var k = 0; k < thChips.length; k++) {
            var tv = thChips[k].getAttribute('data-theme');
            thChips[k].className = 'rd-chip' + (tv === S.settings.theme ? ' on' : '');
        }
    }

    function bindReaderPanel() {
        var pm = $('panel');
        if (!pm) return;
        // 点遮罩收起
        pm.onclick = function (e) {
            if (e && e.target === pm) closeReaderPanel();
        };

        var minus = $('rdFontMinus'), plus = $('rdFontPlus');
        if (minus) minus.onclick = function () {
            S.settings.font = Math.max(14, (S.settings.font || 18) - 1);
            syncSettings();
        };
        if (plus) plus.onclick = function () {
            S.settings.font = Math.min(30, (S.settings.font || 18) + 1);
            syncSettings();
        };

        function bindChips(sel, attr, apply) {
            var chips = document.querySelectorAll(sel + ' .rd-chip');
            for (var i = 0; i < chips.length; i++) {
                (function (chip) {
                    chip.onclick = function () {
                        apply(chip.getAttribute(attr));
                        syncSettings();
                    };
                })(chips[i]);
            }
        }
        // 行距加减：跟字号一样一格一格走，步进 10（也就是 0.1 倍），
        // 范围 1.2 ~ 2.6 倍。比原来只给「紧凑/标准/宽松」三档自由得多。
        var lm = $('rdLineMinus'), lp = $('rdLinePlus');
        if (lm) lm.onclick = function () {
            S.settings.line = Math.max(120, (S.settings.line || 180) - 10);
            syncSettings();
        };
        if (lp) lp.onclick = function () {
            S.settings.line = Math.min(260, (S.settings.line || 180) + 10);
            syncSettings();
        };
        bindChips('#rdModeChips', 'data-mode', function (v) {
            S.settings.readMode = v;
            // 模式一换，overflow 跟着变，布局要下一帧才稳定；
            // 当场写 scrollTop 会被旧布局的计算结果覆盖回去，
            // 表现就是「翻页↔滚动」切换后上下对不齐、字被切掉。
            // 所以延一帧再归零，让新模式的布局先落定。
            requestAnimationFrame(function () {
                var sc = document.querySelector('.read-scroll');
                if (sc) sc.scrollTop = 0;
            });
        });
        bindChips('#rdThemeChips', 'data-theme', function (v) {
            S.settings.theme = v;
        });

        var dl = $('btnDownload'), ex = $('btnExport'), cl = $('btnClosePanel');
        if (dl) dl.onclick = function () { downloadAll(); };
        if (ex) ex.onclick = function () { exportTxt(); };
        if (cl) cl.onclick = function () { closeReaderPanel(); };
    }

    function nextChapter() {
        if (S.chapterIndex >= S.toc.length - 1) { toast('已经是最后一章'); return; }
        openChapter(S.book, S.chapterIndex + 1);
    }
    function prevChapter() {
        if (S.chapterIndex <= 0) { toast('已经是第一章'); return; }
        openChapter(S.book, S.chapterIndex - 1);
    }

    // ─────────── 离线缓存 ───────────
    var CACHE_KEY = 'toc_cache';
    var CACHE_VER = 'v2';   // 改动目录解析就 +1，让旧缓存失效
    function getCache(url) {
        var all = LS.get(CACHE_KEY, {});
        // 缓存带版本：解析逻辑一改（比如章节排序修了），旧缓存必须作废
        var it = all[CACHE_VER + '|' + url];
        if (!it) return null;
        if (Date.now() - it.t > 6 * 3600 * 1000) return null;   // 6 小时过期
        return it.list;
    }
    // P1-14：LS.set 失败（配额满）时淘汰最旧一条重试一次，仍失败留日志痕迹，
    // 不能再静默吞掉——否则表现为目录每次重拉、预缓存永不命中却查不出原因。
    function lsSetWithRetry(key, all) {
        if (LS.set(key, all)) return true;
        var keys = Object.keys(all);
        if (keys.length) {
            keys.sort(function (a, b) {
                var ta = (all[a] && all[a].t) || 0, tb2 = (all[b] && all[b].t) || 0;
                return ta - tb2;
            });
            delete all[keys[0]];
            if (LS.set(key, all)) return true;
        }
        try { console.log('[chenshu] cache write failed, quota full: ' + key); } catch (e) {}
        return false;
    }
    function setCache(url, list) {
        var all = LS.get(CACHE_KEY, {});
        all[CACHE_VER + '|' + url] = { t: Date.now(), list: list };
        // 只留最近 10 本
        var keys = Object.keys(all);
        if (keys.length > 10) {
            keys.sort(function (a, b) { return all[a].t - all[b].t; });
            for (var i = 0; i < keys.length - 10; i++) delete all[keys[i]];
        }
        lsSetWithRetry(CACHE_KEY, all);
    }

    // 离线整本存在原生文件系统
    function nativeSaveBook(bookId, data, cb) {
        callNative('saveBook', { bookId: bookId, json: JSON.stringify(data) }, function (r) {
            if (r && r.ok) {
                // 写盘成功了就把内存缓存换成这份新数据，
                // 否则下次 loadOffline 会读到旧的那份
                try { offlineCachePut(bookId, data); } catch (e) {}
                cb && cb(r); return;
            }
            // 原生存不下时退到 localStorage（小书够用）
            try {
                global.localStorage.setItem('ys_offline_' + bookId, JSON.stringify(data));
                cb && cb({ ok: true, fallback: true });
            } catch (e) {
                cb && cb({ ok: false, error: '存储空间不足，这本书太大了' });
            }
        });
    }

    // ── 离线整本的内存缓存 ──
    //
    // ⚠️ loadOffline 原来每次都 NativeBridge.loadBook + JSON.parse 整本书。
    // 一本 1500 章的书 json 有几 MB，解析要几百毫秒 ——
    // 而 openChapter 每翻一章都要调 loadOfflineChapter → loadOffline，
    // renderDownloads 逐本也要调一次。星稀说的「巨卡顿」这是第二大来源。
    //
    // 现在按 bookId 缓存解析后的对象。写盘时（nativeSaveBook）同步更新，
    // 所以缓存不会过期。只留最近 3 本，避免几百 MB 全压在内存里。
    var _offlineCache = {};       // bookId -> { data, t }
    var _offlineCacheOrder = [];  // 最近使用的 bookId（尾部最新）
    var OFFLINE_CACHE_MAX = 3;

    function offlineCachePut(bookId, data) {
        var k = String(bookId);
        _offlineCache[k] = { data: data, t: Date.now() };
        var at = _offlineCacheOrder.indexOf(k);
        if (at >= 0) _offlineCacheOrder.splice(at, 1);
        _offlineCacheOrder.push(k);
        while (_offlineCacheOrder.length > OFFLINE_CACHE_MAX) {
            var drop = _offlineCacheOrder.shift();
            delete _offlineCache[drop];
        }
    }
    function offlineCacheDrop(bookId) {
        var k = String(bookId);
        delete _offlineCache[k];
        var at = _offlineCacheOrder.indexOf(k);
        if (at >= 0) _offlineCacheOrder.splice(at, 1);
    }

    function loadOffline(bookId) {
        if (!bookId) return null;
        var k = String(bookId);
        // 命中缓存直接返回（同一个对象，调用方只读不写）
        if (_offlineCache[k]) {
            var at = _offlineCacheOrder.indexOf(k);
            if (at >= 0 && at !== _offlineCacheOrder.length - 1) {
                _offlineCacheOrder.splice(at, 1);
                _offlineCacheOrder.push(k);
            }
            return _offlineCache[k].data;
        }
        try {
            var parsed = null;
            if (typeof NativeBridge !== 'undefined' && NativeBridge.loadBook) {
                var s = NativeBridge.loadBook(k);
                if (s && s.length > 2) parsed = JSON.parse(s);
            }
            if (!parsed) {
                var v = global.localStorage.getItem('ys_offline_' + k);
                parsed = v ? JSON.parse(v) : null;
            }
            if (parsed) offlineCachePut(k, parsed);
            return parsed;
        } catch (e) { return null; }
    }

    function loadOfflineChapter(bookId, idx) {
        var off = loadOffline(bookId);
        if (!off || !off.chapters) return null;
        return off.chapters[idx] || null;
    }

    // 刷新「我的 → 系统 → 缓存」那四个数
    function refreshCacheStats() {
        var pre = preCacheSize();
        var toc = tocCacheSize();      // 目录缓存（这块占用最大，以前漏算了）
        var dl = offlineSize();
        var cm = comicCacheSize();
        var put = function (id, v) { var e = $(id); if (e) e.textContent = v; };
        var cdl = comicDlSize();
        // 「缓存 · 小说」= 预缓存 + 目录缓存：两者都是自动产生的，
        // 标签本来就叫「缓存」不是「预缓存」，合并才符合字面。
        put('ckNovelPreVal', fmtSize(pre.bytes + toc.bytes));
        put('ckComicPreVal', fmtSize(cm.bytes));
        put('ckNovelDlVal', fmtSize(dl.bytes));
        put('ckComicDlVal', fmtSize(cdl.bytes));
        // 那一行右侧的总量
        var total = pre.bytes + toc.bytes + dl.bytes + cm.bytes + cdl.bytes;
        put('mineCacheTotal', fmtSize(total));
    }

    /** 漫画整本下载的实际占用（按已存张数估） */
    function comicDlSize() {
        var total = 0, books = 0, imgs = 0;
        try {
            var dca = dlComicAll();
            for (var id in dca) {
                if (!dca.hasOwnProperty(id)) continue;
                var one = dca[id];
                var files = one.imgFiles || {};
                var n = 0;
                for (var chi in files) {
                    if (!files.hasOwnProperty(chi)) continue;
                    n += files[chi].length;
                }
                if (!n) continue;
                books++;
                imgs += n;
                total += n * 180 * 1024;   // 一张约 180KB
            }
        } catch (e) {}
        return { bytes: total, books: books, imgs: imgs };
    }

    // ─────────── 自动预缓存（后 3 章） ───────────
    //
    // 星稀要的：看这一章的时候，后台把后面 3 章也抓下来存着。
    // 这样往后翻基本是秒开，网络一断也还能接着看。
    //
    // 存的是一份「轻量缓存」：只留正文行，不带目录，和整本下载的
    // 数据结构分开（那边是 ys_offline_<id>，这边是 ys_pre_<id>）。
    // 用 localStorage 就够 —— 3 章 × 几千字，几十 KB。
    var PRE_KEY = 'pre_cache';
    var PRE_AHEAD = 3;                 // 往后预抓几章
    var PRE_CHARS_KEEP = 12;           // 每本最多留多少章（滚太远就淘汰）

    function preCacheAll() {
        try { return LS.get(PRE_KEY, {}) || {}; } catch (e) { return {}; }
    }
    function preCacheOf(bookId) {
        var all = preCacheAll();
        return all[bookId] || {};
    }
    function preSave(bookId, idx, lines, title) {
        if (!bookId || !lines || !lines.length) return;
        try {
            var all = preCacheAll();
            var one = all[bookId] || {};
            one[idx] = { t: Date.now(), title: title || '', lines: lines };
            // 只保留最近读的若干章，别把 localStorage 塞爆
            var keys = Object.keys(one).map(Number).sort(function (a, b) { return a - b; });
            if (keys.length > PRE_CHARS_KEEP) {
                var drop = keys.slice(0, keys.length - PRE_CHARS_KEEP);
                for (var i = 0; i < drop.length; i++) delete one[drop[i]];
            }
            all[bookId] = one;
            lsSetWithRetry(PRE_KEY, all);
        } catch (e) {}
    }
    function preGet(bookId, idx) {
        var one = preCacheOf(bookId);
        var it = one[idx];
        return (it && it.lines && it.lines.length) ? it.lines : null;
    }

    // 正在预抓的章节，避免同一章被重复请求
    var preInflight = {};

    /**
     * 后台预抓 idx 之后 PRE_AHEAD 章。
     * 只在「当前章已经渲染完成」之后调，不抢占当前章的带宽。
     */
    function preCacheAhead(b, idx) {
        if (!b || !S.toc || !S.toc.length) return;
        var src = E.sources[b.source];
        if (!src || !src.content) return;
        var bookId = S.readingBookId || ('tmp_' + (b.url || ''));
        for (var k = 1; k <= PRE_AHEAD; k++) {
            (function (target) {
                if (target >= S.toc.length) return;
                // 已经有缓存、或者整本离线里已有，就跳过
                if (preGet(bookId, target)) return;
                var offCh = S.readingBookId ? loadOfflineChapter(S.readingBookId, target) : null;
                if (offCh) return;
                var tag = bookId + '@' + target;
                if (preInflight[tag]) return;
                var ch = S.toc[target];
                if (!ch || !ch.url) return;
                preInflight[tag] = true;
                var job;
                try { job = Promise.resolve(src.content(ch.url)); }
                catch (e) { preInflight[tag] = false; return; }
                job.then(function (lines) {
                    delete preInflight[tag];
                    if (lines && lines.length) preSave(bookId, target, lines, ch.title);
                }).catch(function () {
                    delete preInflight[tag];
                    // 预抓失败不打扰用户 —— 真正翻到那一章时会再抓一次
                });
            })(idx + k);
        }
    }

    // ─────────── 缓存占用统计（给「我的 → 系统 → 缓存」用） ───────────
    function bytesOfJson(obj) {
        try { return JSON.stringify(obj).length * 2; } catch (e) { return 0; }   // UTF-16
    }
    function fmtSize(bytes) {
        if (!bytes || bytes < 0) return '0 B';
        if (bytes < 1024) return bytes + ' B';
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
        if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
        return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB';
    }
    // 目录缓存：{ 'v2|<url>': { t, list: [{title,url},...] } }，最多留 10 本。
    // 一本 2400 章的书大约 360 KB —— 比预缓存还大，是唯一之前没被统计的一块。
    function tocCacheSize() {
        var total = 0, books = 0;
        try {
            var all = LS.get(CACHE_KEY, {}) || {};
            for (var k in all) {
                if (!all.hasOwnProperty(k)) continue;
                var one = all[k];
                if (!one || !one.list) continue;
                total += bytesOfJson(one.list);
                books++;
            }
        } catch (e) {}
        return { bytes: total, books: books };
    }
    // 预缓存（小说）：所有书的预抓章节加起来
    function preCacheSize() {
        var all = preCacheAll();
        var total = 0, chapters = 0;
        for (var id in all) {
            if (!all.hasOwnProperty(id)) continue;
            var one = all[id];
            for (var i in one) {
                if (!one.hasOwnProperty(i)) continue;
                total += bytesOfJson(one[i].lines || []);
                chapters++;
            }
        }
        return { bytes: total, chapters: chapters };
    }
    // 整本下载（小说离线）：按负载估算
    // ⚠️ 只量字符串长度，不 JSON.parse 整本书 —— 一本书 1000 章的时候
    // 全量解析要几百毫秒，点在「缓存」那一下会明显卡一下。
    // 原生 loadBook 返回的就是 JSON 串，直接取 length 最省。
    function offlineSize() {
        var total = 0, books = 0;
        for (var i = 0; i < S.shelf.length; i++) {
            var b = S.shelf[i];
            if (!b.offline) continue;
            var raw = null;
            try {
                if (typeof NativeBridge !== 'undefined' && NativeBridge.loadBook) {
                    raw = NativeBridge.loadBook(b.id);
                }
            } catch (e) { raw = null; }
            if (!raw || raw.length <= 2) {
                try { raw = global.localStorage.getItem('ys_offline_' + b.id); } catch (e) { raw = null; }
            }
            if (!raw || raw.length <= 2) continue;
            books++;
            total += raw.length * 2;   // UTF-16
        }
        return { bytes: total, books: books };
    }
    // 漫画缓存（图片以 dataURL 存在 bs_ 里，暂按条数估）
    function comicCacheSize() {
        // 漫画目前没有独立缓存目录，图片交给 WebView 的 HTTP 缓存，
        // 这里统计我们在 localStorage 里主动存的漫画预抓记录（如果有）。
        var total = 0, items = 0;
        try {
            var all = LS.get('comic_pre', {}) || {};
            for (var id in all) {
                if (!all.hasOwnProperty(id)) continue;
                var one = all[id];
                for (var i in one) {
                    if (!one.hasOwnProperty(i)) continue;
                    total += bytesOfJson(one[i]);
                    items++;
                }
            }
        } catch (e) {}
        return { bytes: total, items: items };
    }

    // ── 漫画预缓存 ──
    // 漫画的「缓存」和小说不一样：真正占空间的是图片本身，
    // 那部分交给 WebView 的图片缓存（原生已经做了 disk cache）。
    // 我们这边只存「这一话有哪些图」这份清单（几十条 URL，很小），
    // 加上主动把后面几话的图片预热到浏览器缓存里，翻过去就不用等。
    function comicPreSave(c, idx, images) {
        if (!c || !images || !images.length) return;
        try {
            var all = LS.get('comic_pre', {}) || {};
            var key = c.slug || c.url || '';
            if (!key) return;
            var one = all[key] || {};
            one[idx] = { t: Date.now(), images: images };
            var keys = Object.keys(one).map(Number).sort(function (a, b) { return a - b; });
            if (keys.length > PRE_CHARS_KEEP) {
                var drop = keys.slice(0, keys.length - PRE_CHARS_KEEP);
                for (var i = 0; i < drop.length; i++) delete one[drop[i]];
            }
            all[key] = one;
            LS.set('comic_pre', all);
        } catch (e) {}
    }

    var comicPreInflight = {};
    function comicPreCacheAhead(c, idx) {
        if (!comicReady() || !c || !S.comicToc) return;
        for (var k = 1; k <= PRE_AHEAD; k++) {
            (function (target) {
                if (target >= S.comicToc.length) return;
                var ch = S.comicToc[target];
                if (!ch || !ch.url) return;
                var tag = (c.slug || c.url || '') + '@' + target;
                if (comicPreInflight[tag]) return;
                comicPreInflight[tag] = true;
                var job;
                try { job = Promise.resolve(CM.images(S.comicSrc, ch.url)); }
                catch (e) { comicPreInflight[tag] = false; return; }
                job.then(function (r) {
                    delete comicPreInflight[tag];
                    if (r && r.images) {
                        comicPreSave(c, target, r.images);
                        // 把这些图塞进浏览器缓存：只是预取，不插进页面
                        for (var i = 0; i < Math.min(r.images.length, 12); i++) {
                            var im = new Image();
                            im.src = r.images[i];
                        }
                    }
                }).catch(function () { delete comicPreInflight[tag]; });
            })(idx + k);
        }
    }

    // ═══════════════════════════════════════════════════════════
    // 存储详情页：缓存 / 下载 × 小说 / 漫画 四种，共用一个视图
    // ═══════════════════════════════════════════════════════════
    //  漫画整本下载
    //  ───────────────────────────────────────────────────────
    //  和「缓存 · 漫画」（comic_pre，只记图片 URL 不存图）不是一回事：
    //  这里是真把每一话的每张图抓到本地文件里，断网也能翻。
    //
    //  图存哪儿：getExternalFilesDir/books/<bookId>/img/<chIdx>_<imgIdx>.jpg
    //  为什么不进 localStorage：5MB 配额，一本就爆；而且 base64 膨胀 33%，
    //  还要把整张图读进 JS 内存，手机扛不住。
    //
    //  一本书的下载状态记在 dl_comic: { bookId: {...} } 里，
    //  真正的图在文件系统上，两边各自量化，互不干扰。
    // ═══════════════════════════════════════════════════════════

    var DL_KEY = 'dl_comic';
    var dlComicRunning = {};   // bookId -> true，防重复点

    function dlComicAll() {
        try { return LS.get(DL_KEY, {}) || {}; } catch (e) { return {}; }
    }
    function dlComicSave(all) {
        try { LS.set(DL_KEY, all); } catch (e) {}
    }
    function dlComicGet(bookId) {
        var all = dlComicAll();
        return all[String(bookId)] || null;
    }

    /** 这本书的图片是不是已经下到本地了 */
    function dlComicReady(bookId) {
        var one = dlComicGet(bookId);
        return !!(one && one.done);
    }

    /**
     * 本地图片的 file:// 前缀。
     * ⚠️ 有些平台的 imgDir 已经把 file:// 带上了，无脑前面再加一层
     * 会拼成 file://file:///…，图片全挂。所以先看一眼已经有没前缀。
     */
    function dlImgPrefix(bookId) {
        try {
            if (typeof NativeBridge === 'undefined' || !NativeBridge.imgDir) return '';
            var d = String(NativeBridge.imgDir(String(bookId)) || '');
            if (!d) return '';
            if (d.indexOf('file://') === 0) return d + '/';
            return 'file://' + d + '/';
        } catch (e) { return ''; }
    }

    /**
     * 下一话的图（带重试）。
     * 漫画源偶尔抽风一话，直接失败会让整本卡住，所以给两次机会。
     */
    function dlFetchImages(source, url, retry) {
        retry = (retry === undefined) ? 1 : retry;
        return CM.images(source, url).catch(function (e) {
            if (retry <= 0) throw e;
            return new Promise(function (res, rej) {
                setTimeout(function () {
                    dlFetchImages(source, url, retry - 1).then(res).catch(rej);
                }, 900);
            });
        });
    }

    /**
     * 抓一张图落盘。
     * 一页失败不致命 —— 记下来继续下一张，最后统一汇报哪几页缺。
     */
    function dlSaveOne(bookId, chIdx, imgIdx, imgUrl) {
        return new Promise(function (res) {
            if (typeof NativeBridge === 'undefined' || !NativeBridge.saveImg) {
                res({ ok: false }); return;
            }
            var args = {
                url: imgUrl,
                bookId: String(bookId),
                chIdx: chIdx,
                imgIdx: imgIdx,
                referer: S.comic && S.comic.url ? S.comic.url : ''
            };
            var done = false;
            var timer = setTimeout(function () {
                if (!done) { done = true; res({ ok: false, error: 'timeout' }); }
            }, 30000);
            try {
                callNative('saveImg', args, function (r) {
                    if (done) return;
                    done = true;
                    clearTimeout(timer);
                    var o = r || null;
                    // callNative 回调已是对象；兼容字符串返回值
                    if (typeof o === 'string') {
                        try { o = JSON.parse(o); } catch (e) { o = null; }
                    }
                    if (o && o.ok && o.path) {
                        // 只留文件名，路径是固定的，回读时重新拼
                        var parts = String(o.path).split('/');
                        o.file = parts[parts.length - 1];
                    }
                    res(o || { ok: false });
                });
            } catch (e) {
                if (!done) { done = true; clearTimeout(timer); res({ ok: false }); }
            }
        });
    }

    /**
     * 下载整本漫画。
     * 一次一话、一话内一次一张，串行跑 —— 并发抓图会被源站掐，
     * 而且手机内存也扛不住几十张同时进来。
     */
    function downloadComicAll(c, opts) {
        opts = opts || {};
        if (!comicReady() || !c) return;
        var bookId = c.slug || c.url || '';
        if (!bookId) { toast('这本书认不出来，先打开一次'); return; }
        if (dlComicRunning[bookId]) { toast('正在下载中…'); return; }
        if (!S.comicToc || !S.comicToc.length) { toast('目录还没加载好'); return; }

        var total = S.comicToc.length;
        var to = opts.to !== undefined ? opts.to : total - 1;
        if (to > total - 1) to = total - 1;

        dlComicRunning[bookId] = true;
        var state = {
            bookId: String(bookId),
            name: c.name || '',
            cover: c.cover || '',
            source: c.source || S.comicSrc || '',
            url: c.url || '',
            totalCh: total,
            curCh: 0,
            done: false,
            failedChs: [],
            startedAt: Date.now()
        };
        var all = dlComicAll();
        all[String(bookId)] = state;
        dlComicSave(all);

        // ── 把漫画也接进统一任务表 ──
        // 漫画原来只有 dlComicRunning 这个独立标记，浮条看不到它、
        // 队列也管不到它，所以「一起下」对漫画无效。
        // 这里造一个和小说同构的 job 挂进 S.dlJobs：
        //   done/total 用 curCh/totalCh 映射，kind='comic'。
        // job 上的 done 是 getter，跟着 state.curCh 自动走，不用两边同步。
        var cjob = {
            running: true,
            stop: false,
            book: { name: c.name || '漫画', url: c.url || '' },
            bookId: String(bookId),
            total: total,
            done: 0,
            fail: 0,
            failMsgs: [],
            t0: Date.now(),
            kind: 'comic',
            seq: Date.now() + Math.random(),
            queued: false
        };
        // 用 getter 让 job.done 永远等于 state.curCh
        try {
            Object.defineProperty(cjob, 'done', {
                get: function () { return state.curCh || 0; },
                configurable: true
            });
            Object.defineProperty(cjob, 'fail', {
                get: function () { return (failed && failed.length) || 0; },
                configurable: true
            });
        } catch (e) {
            cjob.done = 0; cjob.fail = 0;
        }
        S.dlJobs = S.dlJobs || {};
        S.dlJobs[String(bookId)] = cjob;

        // 漫画下载以前完全没接保活和通知 —— 切到后台就被系统冻住，
        // 通知栏也看不到任何东西。这里跟小说走同一套。
        try { if (NativeBridge && NativeBridge.keepAwake) NativeBridge.keepAwake(true); } catch (e) {}
        try {
            if (NativeBridge && NativeBridge.keepProcessAlive) NativeBridge.keepProcessAlive(true);
        } catch (e) {}

        function comicNotice() {
            try {
                if (typeof NativeBridge === 'undefined' || !NativeBridge ||
                    !NativeBridge.updateDownloadNotice) return;
                var doneN = state.curCh || 0;
                var pctN = total ? Math.round(doneN / total * 100) : 0;
                var sig = 'COMIC|' + state.name + '|' + doneN + '/' + total;
                if (sig === _lastNotice) return;
                _lastNotice = sig;
                NativeBridge.updateDownloadNotice(JSON.stringify({
                    active: true,
                    title: (state.name || '漫画') + '（漫画）',
                    text: doneN + '/' + total + ' 话 · ' + pctN + '%' +
                          (failed.length ? ' · 失败' + failed.length : '')
                }));
            } catch (e) {}
        }
        function comicNoticeOff() {
            try {
                if (typeof NativeBridge !== 'undefined' && NativeBridge &&
                    NativeBridge.updateDownloadNotice) {
                    NativeBridge.updateDownloadNotice('{"active":false}');
                    _lastNotice = '';
                }
            } catch (e) {}
            try { if (NativeBridge && NativeBridge.keepAwake) NativeBridge.keepAwake(false); } catch (e) {}
            try {
                if (NativeBridge && NativeBridge.keepProcessAlive) NativeBridge.keepProcessAlive(false);
            } catch (e) {}
        }

        var failed = [];

        function saveState() {
            var a2 = dlComicAll();
            state.failedChs = failed.slice();
            a2[String(bookId)] = state;
            dlComicSave(a2);
        }
        function report() {
            saveState();
            comicNotice();
            if (opts.onProgress) opts.onProgress(state);
            if (S.view === 'comic-detail' && S.comic && (S.comic.slug || S.comic.url) === bookId) {
                renderComicDetailActs && renderComicDetailActs();
            }
        }

        function doChapter(idx) {
            if (idx > to) return Promise.resolve();
            var ch = S.comicToc[idx];
            if (!ch || !ch.url) { state.curCh = idx + 1; report(); return doChapter(idx + 1); }
            state.curCh = idx + 1;
            report();

            return dlFetchImages(state.source, ch.url, 1).then(function (r) {
                var imgs = (r && r.images) || [];
                if (!imgs.length) { failed.push(idx); return; }
                // 一话内串行存图，边存边记文件名
                var got = [];
                var p = Promise.resolve();
                imgs.forEach(function (u, n) {
                    p = p.then(function () {
                        return dlSaveOne(bookId, idx, n, u).then(function (r2) {
                            if (r2 && r2.ok && r2.file) got.push(r2.file);
                        });
                    });
                });
                return p.then(function () {
                    if (got.length) {
                        if (!state.imgFiles) state.imgFiles = {};
                        state.imgFiles[idx] = got;
                    }
                    return doChapter(idx + 1);
                });
            }).catch(function () {
                failed.push(idx);
                return doChapter(idx + 1);
            });
        }

        return doChapter(0).then(function () {
            // P2-5：区分完整/部分完成，不能缺话也无条件标 done=true
            state.failedChs = failed.slice();
            state.partial = failed.length > 0;
            state.done = failed.length === 0;
            state.curCh = total;
            state.finishedAt = Date.now();
            delete dlComicRunning[bookId];
            // 从统一任务表注销（浮条/队列要跟着更新）
            if (S.dlJobs) { cjob.running = false; delete S.dlJobs[String(bookId)]; }
            pumpQueue();               // 腾位置给排队的
            saveState();
            comicNoticeOff();          // 下完了就把通知清掉，别一直挂「下载中」
            if (opts.onProgress) opts.onProgress(state);
            renderShelf && renderShelf();
            renderDrawerCounts && renderDrawerCounts();
            if (opts.onDone) opts.onDone(state);
        }).catch(function (e) {
            // 出错也要把通知撤掉、保活关掉，否则会一直挂着「下载中」
            comicNoticeOff();
            delete dlComicRunning[bookId];
            if (S.dlJobs) { cjob.running = false; delete S.dlJobs[String(bookId)]; }
            pumpQueue();
            throw e;
        });
    }

        // ═══════════════════════════════════════════════════════════
    //
    // 星稀要的：点「我的 → 系统 → 缓存」下面那四个子项，跳到对应页面，
    // 页面里一条一本，显示名字 + 占多少，各自能清理。
    // 清理下载的，离线下载页（导航栏「本地」）里那条也得跟着消失。
    var stKind = 'pre-novel';   // pre-novel | pre-comic | dl-novel | dl-comic

    var ST_TITLE = {
        'pre-novel': '缓存 · 小说',
        'pre-comic': '缓存 · 漫画',
        'dl-novel': '下载 · 小说',
        'dl-comic': '下载 · 漫画'
    };

    /**
     * 把某种类型的数据摊平成 [{ key, name, sub, bytes, ref }]
     * ref 留着给清理用，别在外部重新查一遍。
     */
    function stRows(kind) {
        var out = [];

        if (kind === 'pre-novel') {
            // pre_cache: { bookId: { idx: {t,title,lines} } }
            var all = preCacheAll();
            for (var id in all) {
                if (!all.hasOwnProperty(id)) continue;
                var one = all[id], bytes = 0, chs = 0;
                for (var i in one) {
                    if (!one.hasOwnProperty(i)) continue;
                    bytes += bytesOfJson(one[i].lines || []);
                    chs++;
                }
                if (!chs) continue;
                // 找书架里对应的书名
                var nm = '', au = '';
                for (var k = 0; k < S.shelf.length; k++) {
                    if (String(S.shelf[k].id) === String(id)) {
                        nm = S.shelf[k].name; au = S.shelf[k].author || '';
                        break;
                    }
                }
                out.push({
                    key: id,
                    name: nm || ('书 ' + id),
                    sub: chs + ' 章' + (au ? ' · ' + au : ''),
                    bytes: bytes,
                    ref: one
                });
            }
            return out;
        }

        if (kind === 'dl-novel') {
            // 走书架里 offline 标记那批
            for (var m = 0; m < S.shelf.length; m++) {
                var b = S.shelf[m];
                if (!b.offline) continue;
                var raw = null;
                try {
                    if (typeof NativeBridge !== 'undefined' && NativeBridge.loadBook) {
                        raw = NativeBridge.loadBook(b.id);
                    }
                } catch (e) { raw = null; }
                if (!raw || raw.length <= 2) {
                    try { raw = global.localStorage.getItem('ys_offline_' + b.id); }
                    catch (e) { raw = null; }
                }
                var nCh = 0, missing = false, totalCh = 0;
                if (raw && raw.length > 2) {
                    try {
                        var obj = JSON.parse(raw);
                        var arr = obj.chapters || [];
                        totalCh = arr.length;
                        // ⚠️ 别拿 arr.length 当「已下载章数」。
                        // 那个数组是按整本目录的长度建的空位，下载时是稀疏写入的，
                        // 没下到的位置是 null / undefined，但 length 仍然是 1193。
                        // 以前直接把 length 显示出来，看着像「1193 章全下完了」，
                        // 实际可能只下了 65 章（星稀说的「会产生幻觉」就是这个）。
                        for (var ci = 0; ci < arr.length; ci++) {
                            if (arr[ci] && arr[ci].length) nCh++;
                        }
                        if (!nCh) missing = true;
                    } catch (e) { nCh = 0; missing = true; }
                } else {
                    // 标了 offline 却读不出内容：文件被系统清了、或者存储出错。
                    // 如实标出来，别显示成「0 章」让人以为书是空的 ——
                    // 这种残留记录正好可以在这里清掉。
                    missing = true;
                }
                // 正在下这本的话，以任务里的实时进度为准（比数文件更准，
                // 因为 saveTick 是每 30 章才落一次盘）
                var liveJob = (S.dlJobs && S.dlJobs[String(b.id)] &&
                               S.dlJobs[String(b.id)].running) ? S.dlJobs[String(b.id)] : null;
                if (liveJob) nCh = liveJob.done - (liveJob.fail || 0);

                var subTxt;
                if (missing && !liveJob) {
                    // ⚠️ 别急着说「数据缺失」 —— 1.0.26 改存储路径时没迁移，
                    // 旧书全变成了这个状态，看着像文件没了，其实还在老目录里。
                    // 现在 Bridge 启动时会把老数据搬过来，但万一还没搬完、
                    // 或者用户刚升级就点进这个页面，先把话说清楚，
                    // 并给一个「找回」的提示，不要让人以为要重下。
                    subTxt = '未读到（可能还在旧目录，重启 App 会自动迁移）' +
                             (b.author ? ' · ' + b.author : '');
                } else if (totalCh && nCh < totalCh) {
                    // 没下全 —— 必须把「65/1193」写清楚，不能只写「1193 章」
                    var pctCh = Math.round(nCh / totalCh * 100);
                    subTxt = nCh + '/' + totalCh + ' 章 · ' + pctCh + '%' +
                             (liveJob ? ' · 下载中' : ' · 未下完');
                } else if (!totalCh) {
                    // 存了正文但没存目录（早期版本或中途存的）：
                    // 这时候不知道总章数，不能显示成「212 章」让人以为下全了。
                    subTxt = nCh + ' 章 · 目录缺失，点继续补全' +
                             (b.author ? ' · ' + b.author : '');
                } else {
                    subTxt = nCh + ' 章' + (b.author ? ' · ' + b.author : '');
                }
                out.push({
                    key: String(b.id),
                    name: b.name || ('书 ' + b.id),
                    sub: subTxt,
                    bytes: (raw ? raw.length * 2 : 0),
                    ref: b,
                    live: liveJob || null,      // 这本书正在下的任务（没有就是 null）
                    // 给「继续」按钮用：还差多少、目录、已下多少
                    done: nCh,
                    total: totalCh,
                    tocData: (function () {
                        try {
                            var o = JSON.parse(raw);
                            return o && o.toc && o.toc.length ? o.toc : null;
                        } catch (e) { return null; }
                    })()
                });
            }
            return out;
        }

        if (kind === 'pre-comic') {
            // comic_pre: { key: { idx: {t, images:[url...]} } }
            var cp = {};
            try { cp = LS.get('comic_pre', {}) || {}; } catch (e) { cp = {}; }
            for (var ck in cp) {
                if (!cp.hasOwnProperty(ck)) continue;
                var cone = cp[ck], cb = 0, cc = 0;
                for (var ci in cone) {
                    if (!cone.hasOwnProperty(ci)) continue;
                    cb += bytesOfJson(cone[ci].images || []);
                    cc++;
                }
                if (!cc) continue;
                // 漫画书名从 comicShelf 里找
                var cname = '';
                for (var cs = 0; cs < (S.comicShelf || []).length; cs++) {
                    var sc = S.comicShelf[cs];
                    if ((sc.slug || sc.url || '') === ck) { cname = sc.name || ''; break; }
                }
                out.push({
                    key: ck,
                    name: cname || ('漫画 ' + String(ck).substring(0, 12)),
                    sub: cc + ' 话',
                    bytes: cb,
                    ref: cone
                });
            }
            return out;
        }

        if (kind === 'dl-comic') {
            // 整本下载过的漫画。真正的图在文件系统里，
            // 这里只报「几话 + 占多少」，占用按已存图片张数估。
            var dca = dlComicAll();
            for (var cbid in dca) {
                if (!dca.hasOwnProperty(cbid)) continue;
                var cone = dca[cbid];
                var files = cone.imgFiles || {};
                var nImg = 0, nCh = 0;
                for (var chi in files) {
                    if (!files.hasOwnProperty(chi)) continue;
                    nImg += files[chi].length;
                    nCh++;
                }
                if (!nCh && !cone.done) {
                    // 刚建了任务还没拿到图，或者中途断了
                    out.push({
                        key: cbid,
                        name: cone.name || ('漫画 ' + cbid),
                        sub: '未完成 ' + (cone.curCh || 0) + '/' + (cone.totalCh || 0),
                        bytes: 0,
                        ref: cone
                    });
                    continue;
                }
                if (!nCh) continue;
                // 一张漫画图按 180KB 估 —— 比逐张 stat 快，够用来排序和显示
                var est = nImg * 180 * 1024;
                var sub2 = nCh + ' 话 · ' + nImg + ' 张'
                         + (cone.failedChs && cone.failedChs.length
                            ? ' · 缺 ' + cone.failedChs.length + ' 话' : '');
                out.push({
                    key: cbid,
                    name: cone.name || ('漫画 ' + cbid),
                    sub: sub2,
                    bytes: est,
                    ref: cone
                });
            }
            return out;
        }

        return out;
    }

    function openStorage(kind) {
        stKind = kind || 'pre-novel';
        showView('storage');
        renderStorage();
    }

    /**
     * 不重建 DOM，只把每一行的进度文字和进度条宽度刷新一下。
     *
     * ⚠️ 为什么必须这么写：
     * 原来是每 1.2 秒调一次 renderStorage()，而它第一句就是
     * box.innerHTML = '' 然后整表重建。结果你手指刚按下某个按钮，
     * 那个按钮对象已经被销毁换成新的了，click 落到空气上 ——
     * 表现就是「点不动 / 要连点好几下」。多任务同时跑的时候
     * 每 1.2 秒必炸一次，所以特别明显。
     *
     * 现在列表只在「结构变化」时重建（任务开始/结束/清理），
     * 平时只改 textContent 和 style.width，元素还是同一个，点得准。
     */
    function updateStorageProgress() {
        var box = $('stList');
        if (!box) return;
        var changed = false;
        var rows = box.children;
        for (var i = 0; i < rows.length; i++) {
            var row = rows[i];
            if (!row._stKey) continue;
            var j = S.dlJobs && S.dlJobs[String(row._stKey)];
            var nowLive = !!(j && j.running);
            // 状态从「没在下」变成「正在下」（或反过来）→ 需要重建
            if (nowLive !== !!row._stLive) { changed = true; break; }
            if (!nowLive) continue;

            var pct = j.total ? Math.round(j.done / j.total * 100) : 0;
            var left = j.total - j.done;
            var el2 = (Date.now() - j.t0) / 1000;
            var eta = j.done > 0 ? Math.round(el2 / j.done * left) : 0;
            var etaTxt = eta > 60 ? Math.floor(eta / 60) + '分' + (eta % 60) + '秒'
                                  : (eta > 0 ? eta + '秒' : '…');
            if (row._stSub) {
                row._stSub.textContent = j.done + '/' + j.total + ' 章 · ' + pct +
                                         '% · 剩 ' + etaTxt +
                                         (j.fail ? ' · 失败' + j.fail : '');
            }
            if (row._stFill) row._stFill.style.width = pct + '%';
        }
        // 有结构变化才整表重绘（此时没有正在进行的点击），否则什么都不做
        if (changed) renderStorage();
    }

    function renderStorage() {
        var box = $('stList'), hint = $('stHint');
        if (!box) return;
        box.innerHTML = '';
        var rows = stRows(stKind);
        var total = 0;
        for (var i = 0; i < rows.length; i++) total += rows[i].bytes;

        if (hint) {
            hint.textContent = rows.length
                ? ST_TITLE[stKind] + ' · ' + rows.length + ' 本 · 共 ' + fmtSize(total)
                : ST_TITLE[stKind] + ' · 还没有内容';
        }

        // 顶栏标题跟着类型走（走 setTitle，它同时管 #navTitle 和 #title）
        setTitle(ST_TITLE[stKind] || '存储');

        // ── 正在下载的任务排最上面 ──
        // 浮条会挡住页面内容（星稀说书籍详情页底部那排按钮点不到），
        // 所以这里给下载一个固定的落脚点：进「我的 → 系统 → 下载·小说」
        // 就能看到正在下的书和实时进度，浮条可以收起来不看。
        // ⚠️ 这里原来给每个进行中的任务另插一行「（下载中）」，
        // 但 stRows 已经把这本书列出来了（b.offline 在第一章落盘时就置 true），
        // 结果是同一本书出现两遍。现在不再另插行 —— 进度直接画在
        // stRows 那一行里（见下面 r.live 的处理）。
        // 列表只在结构变化时重建，进度用就地更新，不再整表重绘（见 renderStorage 尾部）。

        var ca = $('stClearAll');
        if (ca) ca.style.display = rows.length ? '' : 'none';

        // 有任务在跑的时候，列表里已经有那一行了，别再提示「还没有内容」
        var hasRunning = (stKind === 'dl-novel') && activeJobs().length > 0;
        if (!rows.length && !hasRunning) {
            var empty = el('div', 'hint', '这里还没有内容。');
            if (stKind === 'dl-comic') {
                empty.textContent = '还没下载过整本漫画。进漫画详情页点「下载全本」，下完这里就有了。';
            } else if (stKind === 'pre-comic' || stKind === 'pre-novel') {
                empty.textContent = '看过的章节会自动缓存后面 3 章，看上几章这里就有了。';
            }
            box.appendChild(empty);
            return;
        }

        var frag = document.createDocumentFragment();
        rows.forEach(function (r) {
            var row = el('div', 'list-row');
            var ico = el('div', 'list-cover st-ico',
                stKind.indexOf('comic') >= 0 ? '漫' : '书');
            row.appendChild(ico);

            var info = el('div', 'list-info');
            info.appendChild(el('div', 'list-name', r.name));
            var subEl = el('div', 'list-sub', r.sub);
            info.appendChild(subEl);

            // 正在下这本：把进度条直接画在这一行里（不再另插一行）
            var trackEl = null, fillEl = null;
            if (r.live) {
                var lpct = r.live.total ? Math.round(r.live.done / r.live.total * 100) : 0;
                trackEl = el('div', 'dlb-track st-dling-track');
                fillEl = el('div', 'dlb-fill');
                fillEl.style.width = lpct + '%';
                trackEl.appendChild(fillEl);
                info.appendChild(trackEl);
                row.classList.add('st-dling');
            }
            row.appendChild(info);

            var sz = el('div', 'st-size', fmtSize(r.bytes));
            row.appendChild(sz);

            // 把元素挂到 row 上，供就地更新用（整表重绘会打断点击）
            row._stSub = subEl;
            row._stFill = fillEl;
            row._stLive = r.live;
            row._stKey = r.key;

            // ── 下载类列表给一个「继续」──
            // 星稀的要求：不要每次都从头下，要从断的地方接着下，
            // 顺带把前面失败的那些空洞补上。
            // downloadAll 的续传逻辑本来就是「跳过已有、补空位」，
            // 只是以前只能从目录页触发，这里给它一个入口。
            var thisRunning = S.dlJobs && S.dlJobs[String(r.key)] && S.dlJobs[String(r.key)].running;
            var queuedThis = S.dlJobs && S.dlJobs[String(r.key)] && S.dlJobs[String(r.key)].queued;

            // 正在下 / 排队中：给「停止」，不给「继续」
            if (stKind === 'dl-novel' && (thisRunning || queuedThis)) {
                var stopBtn2 = el('button', 'list-act danger', queuedThis ? '取消排队' : '停止');
                stopBtn2.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    var jj = S.dlJobs[String(r.key)];
                    if (jj) {
                        jj.stop = true;
                        if (queuedThis) {              // 排队的直接摘掉，不用等
                            jj.queued = false;
                            delete S.dlJobs[String(r.key)];
                            renderStorage();
                        }
                    }
                };
                row.appendChild(stopBtn2);
            } else if (stKind === 'dl-novel' && r.ref && (!r.total || r.done < r.total)) {
                var cont = el('button', 'list-act', '继续');
                cont.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    // 目录优先用离线存下的那份（下载时用的就是它，章号对得上）；
                    // 万一早期版本没存目录，再退回网络目录。
                    var toc = r.tocData;
                    if (!toc || !toc.length) {
                        // 离线数据里没目录：现场去网上拉一次再开始下，
                        // 比让用户自己点进书里再回来更直接。
                        var s2 = E.sources[r.ref.source];
                        if (!s2 || !s2.toc) { toast('书源已失效'); return; }
                        toast('正在读取目录…');
                        withTimeout(s2.toc(r.ref.url), 25000, '读取目录').then(function (list) {
                            if (!list || !list.length) { toast('没取到目录'); return; }
                            downloadAll({ book: r.ref, toc: list, quiet: true });
                        }).catch(function (e) {
                            toast('目录读取失败：' + errText(e));
                        });
                        return;
                    }
                    downloadAll({ book: r.ref, toc: toc, quiet: true });
                };
                row.appendChild(cont);
            }

            var del = el('button', 'list-act danger', '清理');
            del.onclick = function (e) {
                if (e && e.stopPropagation) e.stopPropagation();
                if (!confirm('清理《' + r.name + '》的' +
                             (stKind.indexOf('pre') === 0 ? '缓存' : '下载') + '？')) return;
                stClearOne(stKind, r.key);
                renderStorage();
                refreshCacheStats();
            };
            row.appendChild(del);

            row.onclick = function () {
                // 点整行跳到那本书/那部漫画
                stJumpTo(r);
            };
            frag.appendChild(row);
        });
        box.appendChild(frag);

        // 有任务在跑才排刷新。只更新文字/宽度，不重建 DOM —— 保住点击。
        if (stKind === 'dl-novel' && activeJobs().length) scheduleStorageTick();
    }

    /**
     * 每秒就地刷一次进度。
     * 用单例定时器，反复调不会叠出一堆定时器。
     */
    function scheduleStorageTick() {
        if (renderStorage._t) return;
        renderStorage._t = setTimeout(function () {
            renderStorage._t = null;
            var v = $('view-storage');
            // 页面不在了、或者没任务了，就停掉，不在后台空跑
            if (!v || !v.classList.contains('active')) return;
            if (!activeJobs().length) return;
            updateStorageProgress();
            scheduleStorageTick();
        }, 1000);
    }

    /** 清理单独一条 */
    function stClearOne(kind, key) {
        if (kind === 'pre-novel') {
            var all = preCacheAll();
            delete all[key];
            LS.set(PRE_KEY, all);
            return;
        }
        if (kind === 'pre-comic') {
            var cp = {};
            try { cp = LS.get('comic_pre', {}) || {}; } catch (e) { cp = {}; }
            delete cp[key];
            LS.set('comic_pre', cp);
            return;
        }
        if (kind === 'dl-novel') {
            // 和离线下载页的「删除」走同一条路：清原生文件 + 撤 offline 标记，
            // 这样导航栏「本地」里那条也会跟着消失。
            var book = null;
            for (var i = 0; i < S.shelf.length; i++) {
                if (String(S.shelf[i].id) === String(key)) { book = S.shelf[i]; break; }
            }
            if (!book) return;
            callNative('deleteBook', { bookId: book.id }, function () {
                try { global.localStorage.removeItem('ys_offline_' + book.id); } catch (e) {}
                offlineCacheDrop(book.id);      // 内存缓存一起丢掉
                book.offline = false;
                LS.set('shelf', S.shelf);
                renderShelf();
                renderDownloads();
                renderDrawerCounts();
                toast('已清理《' + book.name + '》的下载');
            });
            return;
        }
        if (kind === 'dl-comic') {
            // 真删文件，同时撤掉记录
            var all2 = dlComicAll();
            var one2 = all2[String(key)];
            if (!one2) return;
            try {
                if (typeof NativeBridge !== 'undefined' && NativeBridge.deleteImgs) {
                    NativeBridge.deleteImgs(String(key));
                }
            } catch (e) {}
            delete all2[String(key)];
            dlComicSave(all2);
            toast('已清理《' + (one2.name || '这本') + '》的下载');
            return;
        }
    }

    /** 全部清理 */
    function stClearAll() {
        var rows = stRows(stKind);
        if (!rows.length) return;
        if (!confirm('把「' + ST_TITLE[stKind] + '」里的 ' + rows.length + ' 项全部清理？')) return;
        var keys = rows.map(function (r) { return r.key; });

        if (stKind === 'pre-novel') {
            var all = preCacheAll();
            for (var i = 0; i < keys.length; i++) delete all[keys[i]];
            LS.set(PRE_KEY, all);
        } else if (stKind === 'pre-comic') {
            var cp = {};
            try { cp = LS.get('comic_pre', {}) || {}; } catch (e) { cp = {}; }
            for (var j = 0; j < keys.length; j++) delete cp[keys[j]];
            LS.set('comic_pre', cp);
        } else if (stKind === 'dl-novel') {
            var pending = keys.length;
            keys.forEach(function (k) {
                var book = null;
                for (var m = 0; m < S.shelf.length; m++) {
                    if (String(S.shelf[m].id) === String(k)) { book = S.shelf[m]; break; }
                }
                if (!book) { pending--; return; }
                callNative('deleteBook', { bookId: book.id }, function () {
                    try { global.localStorage.removeItem('ys_offline_' + book.id); } catch (e) {}
                    book.offline = false;
                    LS.set('shelf', S.shelf);
                    if (--pending <= 0) {
                        renderShelf(); renderDownloads(); renderDrawerCounts();
                        toast('已全部清理');
                    }
                });
            });
            renderStorage();
            refreshCacheStats();
            return;
        } else if (stKind === 'dl-comic') {
            var dca2 = dlComicAll();
            for (var q = 0; q < keys.length; q++) {
                try {
                    if (typeof NativeBridge !== 'undefined' && NativeBridge.deleteImgs) {
                        NativeBridge.deleteImgs(String(keys[q]));
                    }
                } catch (e) {}
                delete dca2[String(keys[q])];
            }
            dlComicSave(dca2);
            renderStorage();
            refreshCacheStats();
            toast('已全部清理');
            return;
        }
        renderStorage();
        refreshCacheStats();
        toast('已全部清理');
    }

    /** 点整行跳过去 */
    function stJumpTo(r) {
        if (stKind === 'pre-novel' || stKind === 'dl-novel') {
            for (var i = 0; i < S.shelf.length; i++) {
                if (String(S.shelf[i].id) === String(r.key)) { openBook(S.shelf[i]); return; }
            }
            return;
        }
        if (stKind === 'pre-comic') {
            for (var j = 0; j < (S.comicShelf || []).length; j++) {
                var c = S.comicShelf[j];
                if ((c.slug || c.url || '') === r.key) {
                    openComicDetail({
                        source: c.src, sourceName: c.src === 'md' ? 'MangaDex' : 'G站漫画',
                        url: c.url, name: c.name, cover: c.cover, slug: c.slug
                    });
                    return;
                }
            }
        }
    }

    // ─────────── 整本下载 ───────────
    /**
     * 下载整本。
     *
     * @param opts {book, toc, silent} 全部可选：
     *   · book —— 指定要下哪本（下载列表点「继续」时用，那时不在目录页，
     *             S.book / S.tocBook 都是空的）
     *   · toc  —— 指定目录（同上；离线数据里存过一份，直接拿来用）
     *   · quiet —— 跳过确认框（「继续」按钮已经是明确意图，不必再问一遍）
     */
    function downloadAll(opts) {
        opts = opts || {};
        // 从阅读器里点是 S.book；从目录页点的时候 S.book 还没设，
        // 那本书存在 S.tocBook 里（renderToc 设的）。两边都认。
        // 从下载列表点「继续」时两个都没有，用 opts.book 顶上来。
        var b = opts.book || S.book || S.tocBook;
        var tocSrc = opts.toc && opts.toc.length ? opts.toc : S.toc;
        if (!b || !tocSrc || !tocSrc.length) { toast('目录还没加载完'); return; }
        // 以前这里是「有一个任务在跑就拒绝」，所以下第二本必被挡。
        // 现在允许并行，只挡「同一本重复点」。
        S.dlJobs = S.dlJobs || {};

        // 确保在书架里（传完整 b，让它能按 id / 书名兜底匹配，
        // 不然从章节页进来会多插一条，下载列表里就出现两本）
        var sb = findShelfBook(b.url, b);
        if (!sb) sb = addToShelf(b);
        var bookId = sb.id;

        // 先数一下已下多少章，提示里说清楚是「续传」还是「从头」
        var prevPre = loadOffline(bookId);
        var preHave = 0;
        if (prevPre && prevPre.chapters) {
            for (var qi = 0; qi < prevPre.chapters.length; qi++) {
                var qc = prevPre.chapters[qi];
                if (qc && qc.length) preHave++;
            }
        }
        var leftCh = tocSrc.length - preHave;
        var title;
        if (preHave > 0 && leftCh > 0) {
            title = '继续下载《' + b.name + '》？\n' +
                    '已下 ' + preHave + ' 章，还剩 ' + leftCh + ' 章（不会重下已有的）。\n';
        } else if (preHave >= tocSrc.length) {
            title = '《' + b.name + '》已经全部下载完了（' + preHave + ' 章）。\n' +
                    '要重新下一遍吗？\n';
        } else {
            title = '下载《' + b.name + '》全 ' + tocSrc.length + ' 章？\n';
        }
        // 提示按「最快」估：原生层是自适应限速，正常站点每章约 0.25 秒，
        // 只有被源站拦过才会抬到 2.6 秒。
        // quiet：从「继续」按钮进来时不再问一遍 —— 点那个按钮本身就是明确意图，
        // 而且它已经在下载列表里显示了「还差多少章」，再弹框只是多一步。
        if (!opts.quiet && !confirm(title +
                     '正常约需 ' + Math.max(1, Math.ceil(Math.max(1, leftCh) * 0.3 / 60)) + ' 分钟。\n' +
                     '下载会转到后台跑，你可以继续用 App；\n' +
                     '在导航栏「本地」能看到进度，也能随时停。')) {
            return;
        }

        // ── 断点续传：先把已经下到的章节读回来 ──
        // 原来这里一律 new Array(total)，等于每次点下载都从第 1 章重来，
        // 之前下的全白费（星稀反馈的「又是从头下载」）。
        // saveTick 每 30 章就落一次盘，数据其实一直在，只是没人去读它。
        var prev = loadOffline(bookId);
        var chapters = new Array(tocSrc.length);
        var already = 0;
        if (prev && prev.chapters) {
            for (var pi = 0; pi < tocSrc.length; pi++) {
                var pc = prev.chapters[pi];
                // 只认真正有正文的章；null / 空数组算没下到，要重下
                if (pc && pc.length) { chapters[pi] = pc; already++; }
            }
        }

        // ⚠️ 这里不再挂全屏 loading 遮罩。
        // 原来每次 downloadAll 都 loading(true)，那层 .loading 是 fixed 盖满屏幕
        // 的 z-index:200 遮罩，整本书下完之前 App 完全点不动 ——
        // 星稀反馈的「下载时 App 用不了」就是这个。
        // 现在下载在后台跑，只留一个可以点进去看的进度条。
        var job = {
            running: true,
            stop: false,
            book: b,
            bookId: bookId,
            total: tocSrc.length,
            done: already,
            fail: 0,
            failMsgs: [],
            chapters: chapters,
            src: E.sources[b.source],
            t0: Date.now(),
            resumed: already,
            kind: 'novel',         // 通知栏要标出是小说还是漫画
            seq: Date.now() + Math.random(),   // 排队顺序（先点先下）
            queued: false
        };
        // 同书守卫：这本书已经在下了就别重复开一个
        if (S.dlJobs[String(bookId)] && S.dlJobs[String(bookId)].running) {
            toast('《' + b.name + '》正在下载中');
            return;
        }
        // 注册进任务表（多本可以同时下，但超过 DL_PARALLEL 要排队）
        S.dlJobs[String(bookId)] = job;
        S.dlJob = job;          // 兼容旧引用：最后启动的那个
        S.downloadStop = false;

        // 跑满了就先排队。⚠️ 这里不能 return ——
        // 泵和闭包都在下面才建立，提前退出会把它们丢掉，队列拉起时无泵可跑。
        // 改成让泵自己等着（见 pump 里的 job.queued 判断）。
        //
        // ⚠️ 判据要排除自己：job 已经进表了，activeJobs() 会把它算进去，
        // 直接比 >DL_PARALLEL 会多放一本进去（实测第 4 本也能启动）。
        // 所以拿「除了我以外还有几个在跑」来比。
        var othersRunning = 0;
        for (var ok in S.dlJobs) {
            if (!S.dlJobs.hasOwnProperty(ok)) continue;
            if (ok === String(bookId)) continue;
            if (S.dlJobs[ok] && S.dlJobs[ok].running) othersRunning++;
        }
        if (othersRunning >= DL_PARALLEL) {
            job.running = false;
            job.queued = true;
            toast('《' + b.name + '》已排队（同时下 ' + DL_PARALLEL + ' 本，下完自动开始）');
        }

        // 持住 CPU：切后台/熄屏也能继续下
        try { if (NativeBridge && NativeBridge.keepAwake) NativeBridge.keepAwake(true); } catch (e) {}
        // 把进程包成前台服务：光有 WakeLock 不够 —— App 切到后台后
        // 进程优先级会被系统压低，WebView 里的 JS（下载和解析都在 JS 里）就被冻住，
        // 表现就是「一切后台全失败」。这个前台服务把优先级钉住。
        try {
            if (NativeBridge && NativeBridge.keepProcessAlive) NativeBridge.keepProcessAlive(true);
        } catch (e) {}

        renderDlBar();

        // ⚠️ 开跑前先落一次盘。
        // saveTick 是「每 30 章」才写的，如果下载刚开始就切走 / 被系统杀掉，
        // 一个字节都没保存过，「下载·小说」就一直显示 0 B。
        // 这里先把目录和已有章节写下去，文件存在了，统计就有数了。
        try {
            nativeSaveBook(job.bookId, { name: b.name, author: b.author, url: b.url,
                source: b.source, toc: tocSrc, chapters: job.chapters, t: Date.now() },
                function () { try { refreshCacheStats(); } catch (e) {} });
        } catch (e) {}

        function save() {
            var data = { name: b.name, author: b.author, url: b.url,
                         source: b.source, toc: tocSrc, chapters: job.chapters, t: Date.now() };
            nativeSaveBook(job.bookId, data, function () {
                try { if (NativeBridge && NativeBridge.keepAwake) NativeBridge.keepAwake(false); } catch (e) {}
                try {
                    if (NativeBridge && NativeBridge.updateDownloadNotice) {
                        NativeBridge.updateDownloadNotice('{"active":false}');
                        _lastNotice = '';
                    }
                } catch (e) {}
                try {
                    if (NativeBridge && NativeBridge.keepProcessAlive) NativeBridge.keepProcessAlive(false);
                } catch (e) {}
                job.running = false;
                job.queued = false;
                delete S.dlJobs[String(bookId)];
                if (S.dlJob === job) S.dlJob = activeJobs()[0] || null;
                pumpQueue();      // 腾出一个位置，把排队的拉起来
                sb.offline = true;
                // P2-6：区分完整/部分失败，不能失败了也标成完整完成
                sb.offlineComplete = (job.fail === 0);
                sb.offlinePartial = (job.fail > 0);
                LS.set('shelf', S.shelf);
                renderShelf();
                renderDownloads();
                renderDrawerCounts();
                renderDlBar();
                var msg = '《' + b.name + '》' + (job.fail ? '下载结束（部分失败）' : '下载完成')
                        + '：成功 ' + (job.done - job.fail) + ' 章';
                if (job.fail) {
                    msg += '，失败 ' + job.fail + ' 章';
                    // 全失败 / 大面积失败时，把真实原因带出来。
                    // 原来这些错误被空 catch 直接吞掉，只能看到「失败35」不知道为啥。
                    if (job.failMsgs.length) msg += '\n' + job.failMsgs[0].substring(0, 60);
                }
                toast(msg, 5000);
            });
        }

        // 并发 4。
        //
        // ⚠️ 这个数字不代表「同时有 4 条请求打到源站」——
        // Bridge 那边 poolFor(host) 用的是 newSingleThreadExecutor，
        // 每个 host 只有一条线程，JS 这边的 4 个并发实际上是排进同一个队列。
        // 真正的节流在 Java 层按 host 记（slowDown/speedUp + 最小间隔），
        // 所以多开几本书也不会把某个站打爆，不需要在这里再降档。
        //
        // 曾经想「多任务时压到 2」是算错了：那只拖慢自己，不改变对站的压力。
        var CONC = 4;
        // 续传时别从 0 开始扫 —— 已下到的章节直接跳过，
        // 否则会把下过的再下一遍，进度条也会来回跳。
        var next = 0, running = 0;
        function skipDone() {
            while (next < job.total && job.chapters[next] && job.chapters[next].length) next++;
        }
        skipDone();

        /**
         * 定期把已下的章节落盘。
         *
         * 原来判据是「job.done % 30 === 0」——按章数走。
         * 问题是 save 要把整本 chapters（1500 章、几 MB）JSON.stringify 一遍，
         * 在主线程上跑几百毫秒，正好撞在翻页/点击的时候就是一次明显卡顿。
         *
         * 改成按时间：最快 8 秒落一次。丢的章数最多 8 秒的量（几十章），
         * 中途被杀进程也只是少存一点，下次续传会补回来。
         */
        var _lastSaveAt = 0;
        function saveTick() {
            if (job.done <= 0) return;
            var now = Date.now();
            if (now - _lastSaveAt < 8000) return;
            _lastSaveAt = now;
            nativeSaveBook(job.bookId, { name: b.name, author: b.author, url: b.url,
                source: b.source, toc: tocSrc, chapters: job.chapters, t: Date.now() },
                function () {});
        }

        /**
         * 只要有章节落地，就把这本书标成「有离线内容」并刷新两个列表。
         *
         * 原来 offline 标记只在全部下完的 save() 里设，中途停掉/断了的话：
         *   · 导航栏「本地」筛 b.offline → 看不到这本书
         *   · 系统 → 下载·小说 也筛 b.offline → 同样是空的
         * 可数据其实已经躺在盘里了（saveTick 落的），于是就出现
         * 「下了一半、缓存里有字节、两个列表都查不到」这种状态。
         * 现在改成：下到第一章就标上，中途断了也看得见、点得进去。
         */
        /**
         * 让这本书出现在「本地」和「下载·小说」里。
         *
         * ⚠️ 这个函数原来每下一章调一次，里面干的全是重活：
         *   · 遍历整本 chapters（1500 章）数已下多少
         *   · renderDownloads() 整个下载列表重建
         *   · refreshCacheStats() 遍历全部书架 + NativeBridge.loadBook 读文件
         * 1500 章就是 1500 次全量重绘 + 1500 次读盘 ——
         * 星稀说的「APP 巨卡顿」主要就是这个。
         *
         * 现在拆两件事：
         *   · 第一次拿到正文时立刻标 offline（这个必须及时，否则「本地」里看不到书）
         *   · 其余的重活节流到 3 秒一次，下载过程中不再逐章重绘
         */
        var _markAt = 0;
        var _markFirstDone = false;
        function markOffline() {
            // 第一次：只做最轻的那一件事（置标记 + 让书架/本地能看到），
            // 数章节和重绘都留到下面的节流里
            if (!_markFirstDone) {
                _markFirstDone = true;
                if (!sb.offline) {
                    sb.offline = true;
                    LS.set('shelf', S.shelf);
                    renderShelf();
                }
                _markAt = Date.now();
                renderDownloads();
                renderDrawerCounts();
                try { refreshCacheStats(); } catch (e) {}
                return;
            }
            // 之后 3 秒内不再重复这些重活
            if (Date.now() - _markAt < 3000) return;
            _markAt = Date.now();
            renderDownloads();
            renderDrawerCounts();
            try { refreshCacheStats(); } catch (e) {}
        }

        function finishEarly() {
            job.running = false;
            job.queued = false;
            delete S.dlJobs[String(bookId)];
            if (S.dlJob === job) S.dlJob = activeJobs()[0] || null;
            pumpQueue();          // 排队的那本接手
            try { if (NativeBridge && NativeBridge.keepAwake) NativeBridge.keepAwake(false); } catch (e) {}
            try {
                if (NativeBridge && NativeBridge.updateDownloadNotice) {
                    NativeBridge.updateDownloadNotice('{"active":false}');
                    _lastNotice = '';
                }
            } catch (e) {}
            try {
                if (NativeBridge && NativeBridge.keepProcessAlive) NativeBridge.keepProcessAlive(false);
            } catch (e) {}
            // 手动停之前先把已有进度落盘：不落的话最后那几十章（不够一个
            // saveTick 周期）就白下了，下次还得重来。
            var has = 0;
            for (var i = 0; i < job.chapters.length; i++) {
                if (job.chapters[i] && job.chapters[i].length) has++;
            }
            if (has > 0) {
                nativeSaveBook(job.bookId, { name: b.name, author: b.author, url: b.url,
                    source: b.source, toc: tocSrc, chapters: job.chapters, t: Date.now() },
                    function () {});
                markOffline();
            }
            renderDlBar(true);      // 停了必须立刻反映，不能等节流
            toast('已停止下载，已保存 ' + (job.done - job.fail) + ' 章；' +
                  '再点下载会从断的地方继续', 4500);
        }

        function pump() {
            if (job.stop) { finishEarly(); return; }
            // 排着队就停在这里，等 pumpQueue 把我拉起来（它会调 _resume）
            if (job.queued) return;
            while (running < CONC && next < job.total) {
                skipDone();
                if (next >= job.total) break;
                (function (i) {
                    running++;
                    var job2;
                    try { job2 = Promise.resolve(job.src.content(tocSrc[i].url)); }
                    catch (e) { job2 = Promise.reject(e); }
                    job2.then(function (lines) {
                        job.chapters[i] = lines; job.done++;
                    }).catch(function (err) {
                        job.chapters[i] = null; job.fail++; job.done++;
                        // 记下真实原因，别像原来那样吞掉 —— 全失败的时候
                        // 只有能看到原因才知道是被拦了还是源站挂了
                        if (job.failMsgs.length < 3) {
                            job.failMsgs.push(errText(err));
                        }
                    }).then(function () {
                        running--;
                        saveTick();
                        // 下到内容就立刻让它出现在「本地」和「下载·小说」里，
                        // 不用等整本下完（中途停掉也要能看到已下部分）
                        if (job.chapters[i] && job.chapters[i].length) markOffline();
                        // 进度条每次都刷（只改文字，很轻），不再是全屏遮罩
                        renderDlBar();
                        if (job.done >= job.total) { save(); }
                        else { skipDone(); pump(); }
                    });
                })(next++);
            }
        }
        // 队列要用：被拉起来时从这里继续
        job._resume = function () {
            job.queued = false;
            job.running = true;
            pump();
        };
        // 排队中的先别启动（_resume 会负责）；否则直接开跑
        if (!job.queued) pump();
    }

    // ─────────── 后台下载进度条 ───────────
    // 挂在底栏上方的一条细条，不挡任何操作。点它能回书架/看详情。
    var _lastNotice = '';
    /**
     * 把下载进度推到系统通知栏。
     * 内容变化才推（去重），格式由 DownloadKeepAlive 那边解析百分比画进度条。
     */
    function pushNotice(job, pct, etaTxt) {
        try {
            if (typeof NativeBridge === 'undefined' || !NativeBridge) return;
            if (!NativeBridge.updateDownloadNotice) return;
            var kind = job.kind === 'comic' ? '漫画' : '小说';
            var txt = job.done + '/' + job.total + ' 章 · ' + pct + '% · 剩 ' + etaTxt +
                      (job.fail ? ' · 失败' + job.fail : '');
            var sig = job.book.name + '|' + txt;
            if (sig === _lastNotice) return;   // 没变就别推
            _lastNotice = sig;
            NativeBridge.updateDownloadNotice(JSON.stringify({
                active: true,
                title: job.book.name + '（' + kind + '）',
                text: txt
            }));
        } catch (e) {}
    }

    // ══════════════ 多任务下载 ══════════════
    //
    // 原来是单任务：S.dlJob 只能挂一本，第二本点下载直接弹
    // 「已经有一个下载任务在跑了」（星稀截图里那条 toast）。
    // 但两本书其实是各下各的，没有任何互斥理由，纯粹是结构限制。
    //
    // 现在改成 S.dlJobs = { bookId: job }，可同时跑多本。
    // 浮条显示「合计进度」：总章数 / 已完成 / 在下的本数。
    // 单本时还按原来的样子写书名，多本时写「N 本 · x/y 章」。

    /** 当前所有在跑的任务 */
    function activeJobs() {
        var out = [];
        var jobs = S.dlJobs || {};
        for (var k in jobs) {
            if (!jobs.hasOwnProperty(k)) continue;
            if (jobs[k] && jobs[k].running) out.push(jobs[k]);
        }
        return out;
    }

    // ── 下载队列 ──
    //
    // 星稀问「如果我要下载的很多怎么办」。答案是排队，不是一起抢。
    //
    // 为什么要限：每个源站的线程池是单线程的（Bridge.poolFor），
    // 同时开 20 本 = 20 个任务各占一条 JS 微任务链 + 20 份内存里的 chapters 数组，
    // 手机内存扛不住，而且进度全是 0.1% 那种蠕动，看着像卡死。
    // 限 3 本并行：前 3 本正常速度跑，其余排队，下完一本自动补一本上去。
    var DL_PARALLEL = 3;

    /** 排队中的任务（已点下载但还没轮到） */
    function queuedJobs() {
        var out = [];
        var jobs = S.dlJobs || {};
        for (var k in jobs) {
            if (!jobs.hasOwnProperty(k)) continue;
            if (jobs[k] && jobs[k].queued) out.push(jobs[k]);
        }
        // 按加入顺序排，先点先下
        out.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
        return out;
    }

    /**
     * 有空位就把队列里最早的拉起来。
     * 每本下完 / 停掉之后都要调一次。
     */
    function pumpQueue() {
        var running = activeJobs().length;
        var q = queuedJobs();
        while (running < DL_PARALLEL && q.length) {
            var next = q.shift();
            if (!next || next.stop) continue;
            next.queued = false;
            next.running = true;
            // 每本的泵是自己那个闭包，得让它重新转起来
            try { if (next._resume) next._resume(); } catch (e) {}
            running++;
        }
        renderDlBar(true);
    }

    /** 聚合进度：多本一起看 */
    function aggProgress(jobs) {
        var done = 0, total = 0, fail = 0;
        for (var i = 0; i < jobs.length; i++) {
            done += jobs[i].done || 0;
            total += jobs[i].total || 0;
            fail += jobs[i].fail || 0;
        }
        return { done: done, total: total, fail: fail,
                 pct: total ? Math.round(done / total * 100) : 0 };
    }

    /**
     * 多任务版通知。单本写书名，多本写「N 本 · 合计进度」。
     */
    function pushNoticeMulti(jobs, agg, etaTxt) {
        try {
            if (typeof NativeBridge === 'undefined' || !NativeBridge) return;
            if (!NativeBridge.updateDownloadNotice) return;
            var title, text;
            if (jobs.length === 1) {
                var j = jobs[0];
                title = j.book.name + '（' + (j.kind === 'comic' ? '漫画' : '小说') + '）';
                text = j.done + '/' + j.total + (j.kind === 'comic' ? ' 话' : ' 章') +
                       ' · ' + agg.pct + '% · 剩 ' + etaTxt +
                       (j.fail ? ' · 失败' + j.fail : '');
            } else {
                var names = [];
                for (var i = 0; i < jobs.length && i < 3; i++) names.push(jobs[i].book.name);
                title = jobs.length + ' 本同时下载：' + names.join('、') +
                        (jobs.length > 3 ? ' 等' : '');
                text = '合计 ' + agg.done + '/' + agg.total + ' 章 · ' + agg.pct +
                       '% · 剩 ' + etaTxt;
            }
            var sig = title + '|' + text;
            if (sig === _lastNotice) return;
            _lastNotice = sig;
            NativeBridge.updateDownloadNotice(JSON.stringify({
                active: true, title: title, text: text
            }));
        } catch (e) {}
    }

    /**
     * 浮条显示时给页面留出等高的底部空间。
     * 光靠浮条自己收起不够 —— 铺满宽度的时候，页面最后那几个按钮
     * 正好被它压住，看得见点不到（星稀反馈的交互问题之一）。
     */
    function syncDlBarSpacing(show, mini) {
        try {
            var b = document.body;
            if (!b) return;
            if (show) b.classList.add('has-dlbar');
            else b.classList.remove('has-dlbar');
            if (mini) b.classList.add('mini-dlbar');
            else b.classList.remove('mini-dlbar');
        } catch (e) {}
    }

    /**
     * 刷浮条。
     *
     * ⚠️ 下载循环里每下一章都会调它一次 —— 建 DOM、算 ETA、读写 textContent。
     * 1500 章就是 1500 次，本身不算致命但叠在别的重活上就成了卡顿。
     * 这里限制最快 250ms 一次：肉眼看不出差别，调用次数降一个数量级。
     * force=true 时跳过限制（停止/完成那种必须立刻反映的时刻用）。
     */
    var _dlBarAt = 0;
    function renderDlBar(force) {
        var now = Date.now();
        if (!force && now - _dlBarAt < 250) return;
        _dlBarAt = now;
        var bar = $('dlBar');
        if (!bar) return;
        var jobs = activeJobs();
        var qn = queuedJobs().length;
        // 只有排队、没在跑的时候也要露出来，否则点了下载看不到任何反应
        if (!jobs.length && !qn) {
            bar.style.display = 'none';
            syncDlBarSpacing(false, false);
            return;
        }
        if (!jobs.length && qn) {
            bar.style.display = 'flex';
            var qfill = $('dlBarFill');
            if (qfill) qfill.style.width = '0%';
            var qtxt = $('dlBarText');
            if (qtxt) qtxt.textContent = qn + ' 本排队中，等待前面的下完…';
            var qmini = LS.get('dlbar_mini', false) === true;
            if (qmini) bar.classList.add('mini'); else bar.classList.remove('mini');
            syncDlBarSpacing(true, qmini);
            return;
        }

        bar.style.display = 'flex';
        var agg = aggProgress(jobs);
        var pct = agg.pct;
        var fill = $('dlBarFill');
        if (fill) fill.style.width = pct + '%';
        var txt = $('dlBarText');
        if (txt) {
            // 剩余时间按总体吞吐估
            var t0 = jobs[0].t0, i;
            for (i = 1; i < jobs.length; i++) if (jobs[i].t0 < t0) t0 = jobs[i].t0;
            var left = agg.total - agg.done;
            var elapsed = (Date.now() - t0) / 1000;
            var eta = agg.done > 0 ? Math.round(elapsed / agg.done * left) : 0;
            var etaTxt = eta > 60 ? Math.floor(eta / 60) + '分' + (eta % 60) + '秒'
                                  : (eta > 0 ? eta + '秒' : '…');

            // 单本写书名，多本写「N 本」；单位跟着类型走（小说=章，漫画=话）
            var anyComic = false, i2;
            for (i2 = 0; i2 < jobs.length; i2++) if (jobs[i2].kind === 'comic') anyComic = true;
            var unit = anyComic ? '话' : '章';

            // 多本时把「每本各自到哪了」单列，免得一行挤成一坨看不清。
            // 单本还是原来那句，不再多占行。
            if (jobs.length === 1) {
                txt.textContent = jobs[0].book.name + '  ' + agg.done + '/' + agg.total +
                                  ' ' + unit + '  剩 ' + etaTxt +
                                  (agg.fail ? '  失败' + agg.fail : '');
            } else {
                var parts = [];
                for (i2 = 0; i2 < jobs.length && i2 < 3; i2++) {
                    var jj2 = jobs[i2];
                    var pp = jj2.total ? Math.round(jj2.done / jj2.total * 100) : 0;
                    parts.push(jj2.book.name.substring(0, 6) + ' ' + pp + '%');
                }
                var moreTxt = jobs.length > 3 ? ' +' + (jobs.length - 3) : '';
                txt.textContent = jobs.length + ' 本 · ' + agg.done + '/' + agg.total +
                                  ' ' + unit + ' · ' + agg.pct + '%' +
                                  '\n' + parts.join(' / ') + moreTxt;
            }

            // 把当前进度推给通知栏。
            // 以前通知只写死「正在后台下载」，看不出下的是哪本、
            // 是小说还是漫画、进度多少（星稀反馈的）。
            // 这里只在文字真的变了才推，避免每 800ms 白调一次原生。
            pushNoticeMulti(jobs, agg, etaTxt);
        }
        var stopBtn = $('dlBarStop');
        if (stopBtn) {
            stopBtn.onclick = function (e) {
                if (e && e.stopPropagation) e.stopPropagation();
                // 有多个任务时提示一下再全停，免得误触把几本一起掐了
                var list = activeJobs();
                if (list.length > 1 && !confirm('停掉全部 ' + list.length + ' 个下载任务？')) return;
                for (var si = 0; si < list.length; si++) list[si].stop = true;
                S.downloadStop = true;
            };
        }

        // ── 收起 / 展开 ──
        // 浮条铺满宽度时会把页面底部那排按钮压住（书籍详情页的
        // 「开始阅读 / 看目录 / 加入书架」就是这样点不到的）。
        // 收起后只在右下角留一个小胶囊，几乎不占位置。
        var mini = LS.get('dlbar_mini', false) === true;
        applyMini();

        function applyMini() {
            if (mini) bar.classList.add('mini');
            else bar.classList.remove('mini');
            syncDlBarSpacing(true, mini);
            var minBtn = $('dlBarMin');
            if (minBtn) {
                minBtn.textContent = mini ? '⌃' : '⌄';
                minBtn.setAttribute('aria-label', mini ? '展开' : '收起');
            }
        }

        var minBtn = $('dlBarMin');
        if (minBtn) {
            minBtn.onclick = function (e) {
                if (e && e.stopPropagation) e.stopPropagation();
                mini = !mini;
                LS.set('dlbar_mini', mini);
                applyMini();
            };
        }
        // 收起状态下点条本身也能展开（胶囊太小，光靠箭头不好点）
        // ⚠️ 监听器只绑一次，所以里面不能引用当次 renderDlBar 的 mini 变量
        // （那个闭包是旧的，改它不影响后续渲染）。这里一律以 localStorage
        // 为准，谁点都算数。
        if (!bar._miniBound) {
            bar._miniBound = true;
            bar.addEventListener('click', function () {
                if (bar.classList.contains('mini')) {
                    LS.set('dlbar_mini', false);
                    bar.classList.remove('mini');
                    syncDlBarSpacing(true, false);
                    var mb = $('dlBarMin');
                    if (mb) { mb.textContent = '⌄'; mb.setAttribute('aria-label', '收起'); }
                }
            });
        }
        // 进度条自己重绘：下载跑得快的时候别等下一个 chunk
        if (activeJobs().length) {
            setTimeout(function () { if (activeJobs().length) renderDlBar(); }, 800);
        }
    }

    function exportTxt() {
        var b = S.book;
        if (!b) { toast('先打开一本书'); return; }
        var bookId = (findShelfBook(b.url, b) || {}).id;
        var off = bookId ? loadOffline(bookId) : null;
        if (!off) { toast('先下载全本才能导出'); return; }

        var parts = [b.name + (b.author ? '（' + b.author + '）' : ''), ''];
        for (var i = 0; i < off.toc.length; i++) {
            parts.push('');
            parts.push(off.toc[i].title);
            parts.push('');
            var lines = off.chapters[i] || ['（缺失）'];
            for (var j = 0; j < lines.length; j++) parts.push('　　' + lines[j]);
        }
        var content = parts.join('\n');

        toast('正在导出…');
        callNative('exportTxt', { name: b.name, content: content }, function (r) {
            if (r && r.ok) {
                toast('已导出到：' + (r.path || '你选的位置'), 4000);
            } else if (r && r.canceled) {
                toast('没有选保存位置，书没导出。想再试就重按一次「导出」');
            } else {
                toast('导出失败：' + ((r && r.error) || '未知'));
            }
        });
    }

    // ─────────── 返回键（必须在 bind 之前定义，bind 里要绑它）───────────
    function goBack() {
        var dw = $('drawer');
        if (dw && dw.className.indexOf('show') >= 0) { closeDrawer(); return true; }

        // 浮层面板先关，别一按返回就退到上一页
        var ss = $('srcSheet');
        if (ss && ss.style.display === 'block') { closeSrcSheet(); return true; }
        var tp = $('themePicker');
        if (tp && tp.style.display === 'block') { tp.style.display = 'none'; return true; }

        // 阅读页的目录抽屉：开着就先收抽屉，别一按返回直接退到目录/详情页
        var trt = $('rdTocTray');
        if (trt && trt.className.indexOf('show') >= 0) { closeReaderToc(); return true; }

        // ── 漫画板：阅读器 → 话目录 → 详情 → 漫画首页 ──
        if (S.view === 'comic-read') {
            showView('comic-toc');
            setTitle(S.comic ? S.comic.name : '话目录');
            return true;
        }
        if (S.view === 'comic-toc') {
            if (S.comic) { showView('comic-detail'); setTitle('漫画详情'); }
            else { showView('comic'); setTitle('漫画'); }
            return true;
        }
        if (S.view === 'comic-detail') { showView('comic'); setTitle('漫画'); return true; }
        if (S.view === 'comic-search') { showView('comic'); setTitle('漫画'); return true; }

        if (S.view === 'read') {
            showView('toc'); setTitle(S.book ? S.book.name : '目录'); return true;
        }
        if (S.view === 'toc') {
            showView(S.book ? 'detail' : 'shelf');
            setTitle(S.book ? '书籍详情' : '沉书'); return true;
        }
        if (S.view === 'detail') {
            // 从「我的」或书架进来的详情，退回去应该回原处，别一律扔回首页
            showView(S.detailFrom || 'shelf');
            return true;
        }
        // 这些页都是从「我的」进去的，退回「我的」才自然
        if (S.view === 'history' || S.view === 'updates' || S.view === 'settings'
            || S.view === 'storage') {
            showView('mine'); return true;
        }
        if (S.view === 'search' || S.view === 'downloads') {
            showView('shelf'); return true;
        }
        // 「我的」本身退回首页
        if (S.view === 'mine') {
            showView(VIEW_OF_SECT[S.section] || 'shelf');
            return true;
        }
        return false;
    }
    global.__onBack = goBack;

    // ─────────── 事件绑定 ───────────
    function bind() {
        var tabs = document.querySelectorAll ? document.querySelectorAll('#tabbar .tab') : [];
        for (var ti = 0; tabs && ti < tabs.length; ti++) {
            tabs[ti].onclick = function () {
                var t = this.getAttribute('data-tab');
                if (t === 'discover') {
                    // ⚠️ 这里以前写死 showView('shelf')，不管当前在小说还是漫画，
                    // 点「发现」都把你扔回小说板 —— 漫画板块下切出去再回来就"变回小说"。
                    // 应该回到「这个板块对应的首页」。
                    var homeView = VIEW_OF_SECT[S.section] || 'shelf';
                    showView(homeView);
                    setTitle(SECT_TITLE[S.section] || '小说');
                    if (S.section === 'comic') renderComicHome();
                }
                else if (t === 'shelf') { showView('bookshelf'); }
                else if (t === 'local') { showView('downloads'); }
                else if (t === 'mine') {
                    // ⚠️ 进「我的」必须先算一遍徽标再显示。
                    // 原来这里只有 showView，数字一直是上次渲染时的旧值：
                    // 加了漫画再进来，书架数还是 0，看着像没加进去。
                    renderDrawerCounts();
                    showView('mine');
                }
            };
        }
        // 侧边栏
        // 「我的」页的入口行
        var mrows = document.querySelectorAll ? document.querySelectorAll('.mine-row[data-go]') : [];
        for (var mi = 0; mrows && mi < mrows.length; mi++) {
            (function (row) {
                row.onclick = function () {
                    var go = row.getAttribute('data-go');
                    // 必须走 goView：它除了切视图，还会触发对应的 render。
                    // 只调 showView 会切到一个空白页（历史4条却一条不显示就是这个）。
                    goView(go);
                };
            })(mrows[mi]);
        }
        // 哔哩轻小说：目录和正文本来就能直接抓，只有搜索要过一次图形验证码。
        // 过完 cookie 存在 WebView 里，原生请求自动带上，30 分钟内免验证。
        var mBl = $('mineBlRow');
        if (mBl) {
            mBl.onclick = function () {
                if (typeof NativeBridge === 'undefined' || !NativeBridge ||
                    typeof NativeBridge.webLogin !== 'function') {
                    toast('这个要在 App 里用');
                    return;
                }
                try {
                    E.callNative('webLogin',
                        { url: 'https://www.linovelib.com/S6/', cookie: '' },
                        function (r) {
                            if (r && r.ok) {
                                try { E.dropCookieCache(); } catch (e) {}
                                var bad = $('mineBlNow');
                                if (bad) bad.textContent = '已验证';
                                toast('验证过了，30 分钟内搜索免验证');
                            } else {
                                toast('还没验证成功，再试一次');
                            }
                        });
                } catch (e) { toast('打不开验证页'); }
            };
        }

        // 轻小说文库登录：搜索和书架是登录功能，登录态存在 WebView 的
        // CookieManager 里，抓取器直接用得上。
        var mWk8 = $('mineWk8Row');
        if (mWk8) {
            mWk8.onclick = function () {
                if (typeof NativeBridge === 'undefined' || !NativeBridge ||
                    typeof NativeBridge.webLogin !== 'function') {
                    toast('这个要在 App 里用');
                    return;
                }
                try {
                    E.callNative('webLogin',
                        { url: 'https://www.wenku8.net/login.php', cookie: 'jieqiUserInfo' },
                        function (r) {
                            if (r && r.ok) toast('登录上了，现在能搜文库');
                            else toast('还没登录上，再来一次');
                        });
                } catch (e) { toast('打不开登录页'); }
            };
        }

        // ── 个人中心编辑：头像 + 昵称 ──
        // 从原来的「设置 → 账号」拎出来，放到「我的」页头像右边的铅笔上。
        var profSheet = $('profSheet');
        function openProf() {
            if (!profSheet) return;
            var pa = $('profAvatar');
            if (pa) {
                pa.innerHTML = '';
                pa.textContent = '';
                if (S.user.avatar) {
                    var im = el('img');
                    im.onerror = function () {
                        pa.innerHTML = '';
                        pa.textContent = (S.user.name || '沉').charAt(0);
                    };
                    im.src = S.user.avatar;
                    pa.appendChild(im);
                } else {
                    pa.textContent = (S.user.name || '沉').charAt(0);
                }
            }
            var pn = $('profName');
            if (pn) pn.value = S.user.name || '';
            profSheet.style.display = 'flex';
        }
        function closeProf() {
            if (profSheet) profSheet.style.display = 'none';
        }
        // 头像就是编辑入口（星稀：下方那个「编辑」按钮多余，删了）。
        // 名字也一起可点，反正它是同一块。
        var mMid = document.querySelector && document.querySelector('.mh-mid');
        if (mMid) {
            mMid.onclick = openProf;
            mMid.style.cursor = 'pointer';
        }

        var profMask = $('profMask'), profCancel = $('profCancel');
        if (profMask) profMask.onclick = closeProf;
        if (profCancel) profCancel.onclick = closeProf;

        var profPick = $('profPick');
        if (profPick) {
            // chooseAvatar 内部已经处理了选图 / 保存 / 刷新整条链，
            // 这里只要在它跑完之后把预览也刷一下。
            profPick.onclick = function () {
                var before = S.user.avatar;
                chooseAvatar();
                // 选图是异步的，轮询等它落盘再刷预览（最多等 30 秒）
                var waited = 0;
                var iv = setInterval(function () {
                    waited += 400;
                    if (S.user.avatar !== before || waited > 30000) {
                        clearInterval(iv);
                        if (S.user.avatar !== before) openProf();
                    }
                }, 400);
            };
        }
        var profSave = $('profSave');
        if (profSave) {
            profSave.onclick = function () {
                var pn = $('profName');
                var v = pn ? String(pn.value || '').replace(/^\s+|\s+$/g, '') : '';
                S.user.name = v;
                LS.set('user', S.user);
                renderDrawerCounts();
                closeProf();
                toast(v ? ('你好，' + v) : '昵称已清空');
            };
        }

        // ── 资源：点「小说」打开小说的书源列表（原来的书源管理搬到这里）。
        // 注意这不是跳首页 —— 要去首页有底部 tab「发现」。
        var mNovel = $('mineSectNovel');
        if (mNovel) {
            mNovel.onclick = function () { openSrcSheet('novel'); };
        }
        // 漫画源：和小说一样打开源列表，只是表里只列 manga 源
        var mComic = $('mineSectComic');
        if (mComic) {
            mComic.onclick = function () { openSrcSheet('comic'); };
        }

        var mAbout = $('mineAbout');
        if (mAbout) mAbout.onclick = function () { openAbout(); };
        bindAbout();   // 弹窗里的小说/漫画切换和「确定」

        // ── 系统 → 缓存（下拉展开 + 四项占用）──
        var cacheRow = $('mineCacheRow');
        var cacheSub = $('cacheSub');
        if (cacheRow && cacheSub) {
            cacheRow.onclick = function () {
                var on = cacheSub.className.indexOf('show') >= 0;
                cacheSub.className = 'cache-sub' + (on ? '' : ' show');
                cacheRow.className = 'mine-row' + (on ? '' : ' open');
                if (!on) refreshCacheStats();
            };
        }
        // 四个子项各跳各的详情页
        var ckMap = { ckNovelPre: 'pre-novel', ckComicPre: 'pre-comic',
                      ckNovelDl: 'dl-novel', ckComicDl: 'dl-comic' };
        Object.keys(ckMap).forEach(function (id) {
            var e = $(id);
            if (e) e.onclick = function (ev) {
                if (ev && ev.stopPropagation) ev.stopPropagation();
                openStorage(ckMap[id]);
            };
        });

        // 详情页的「全部清理」
        var stAll = $('stClearAll');
        if (stAll) stAll.onclick = function () { stClearAll(); };

        refreshCacheStats();

        // 我的页配色：点开选，能看能挑，不是盲轮换
        var mTheme = $('mineThemeRow');
        if (mTheme) {
            mTheme.onclick = function () { pickTheme(); };
        }
        var tpMask = $('tpMask'), tpCancel = $('tpCancel');
        if (tpMask) tpMask.onclick = function () { $('themePicker').style.display = 'none'; };
        if (tpCancel) tpCancel.onclick = function () { $('themePicker').style.display = 'none'; };

        // 背景图
        var mBg = $('mineBgRow');
        if (mBg) mBg.onclick = function () { pickBg(); };

        var mSrc = $('mineSrcRow');
        if (mSrc) mSrc.onclick = function () { openSrcSheet(); };
        var srcMask = $('srcMask'), srcClose = $('srcClose');
        if (srcMask) srcMask.onclick = closeSrcSheet;
        if (srcClose) srcClose.onclick = closeSrcSheet;
        var srcOD = $('srcOpenDir'), srcRL = $('srcReload');
        if (srcOD) srcOD.onclick = function () { openSrcDir(); };
        if (srcRL) srcRL.onclick = function () {
            loadFileSources(function (n, msg) {
                refreshSrcBadge();
                openSrcSheet();
                toast(n ? ('已加载 ' + n + ' 个书源') : (msg || '没有新的书源文件'));
            });
        };
        refreshSrcBadge();

        // 启动时读一次书源文件（异步，不挡首屏）
        setTimeout(function () {
            loadFileSources(function (n) {
                if (n) refreshSrcBadge();
            });
        }, 300);
        // 把开关键到引擎上。没有这一步，「书源管理」里的开关就是摆设 ——
        // 界面能点，搜索照样用全部源。放在 init 里执行，保证 E 已经就绪。
        if (E && typeof E.setSourceFilter === 'function') {
            E.setSourceFilter(function (key) { return isSrcOn(key); });
        }
        var bgMask = $('bgMask'), bgCancel = $('bgCancel');
        if (bgMask) bgMask.onclick = closeBgPicker;
        if (bgCancel) bgCancel.onclick = closeBgPicker;
        applyAppBg();



        // ── 漫画板 ──
        var cqs = $('cqsInput'), cqsClr = $('cqsClear');
        if (cqs) {
            cqs.oninput = function () {
                if (cqsClr) cqsClr.style.display = cqs.value ? 'block' : 'none';
            };
            cqs.onkeydown = function (e) {
                if ((e.keyCode || e.which) === 13) {
                    cqs.blur();
                    doComicSearch(cqs.value);
                }
            };
        }
        if (cqsClr) cqsClr.onclick = function () {
            cqs.value = '';
            cqsClr.style.display = 'none';
            cqs.focus();
        };
        var cqsHC = $('cqsHistoryClear');
        if (cqsHC) cqsHC.onclick = function () {
            S.comicSearchHistory = [];
            LS.set('comicSearchHistory', []);
            renderComicSearchHistory();
        };
        var cRefresh = $('comicRefresh');
        if (cRefresh) cRefresh.onclick = function () {
            S.comicList = [];
            renderComicHome();
        };
        var cMore = $('comicMore');
        if (cMore) cMore.onclick = function () { loadMoreComic(); };

        // 地区分类（按钮是动态生成的，绑定在 renderComicRegions 里）
        var cTabs = $('comicTabs');
        if (cTabs) {
            var cbs = cTabs.getElementsByTagName('button');
            for (var cti = 0; cti < cbs.length; cti++) {
                (function (btn) {
                    btn.onclick = function () {
                        var v = btn.getAttribute('data-path') || 'hots';
                        if (v === S.comicRank && S.comicPage === 1) return;
                        S.comicRank = v;
                        S.comicList = [];
                        renderComicHome();
                    };
                })(cbs[cti]);
            }
        }
        // 漫画搜索页
        var cq = $('cq'), btnCS = $('btnComicSearch');
        if (btnCS) btnCS.onclick = function () { doComicSearch(cq ? cq.value : ''); };
        if (cq) {
            cq.onkeydown = function (e) {
                if ((e.keyCode || e.which) === 13) { cq.blur(); doComicSearch(cq.value); }
            };
        }
        // 搜索页里的返回键：退回漫画首页（原来只能点顶部导航）
        var cbSB = $('btnComicSearchBack');
        if (cbSB) cbSB.onclick = function () { goBack(); };

        // 漫画阅读器
        var cBack = $('btnCReadBack');
        if (cBack) cBack.onclick = function () {
            showView('comic-toc');
            setTitle(S.comic ? S.comic.name : '话目录');
        };
        var cSheet = $('btnCReadSheet');
        if (cSheet) cSheet.onclick = function () {
            showView('comic-toc');
            setTitle(S.comic ? S.comic.name : '话目录');
        };
        var cPrev = $('btnCPrev'), cNext = $('btnCNext'), cCat = $('btnCCat');
        if (cPrev) cPrev.onclick = function () { comicStep(-1); };
        if (cNext) cNext.onclick = function () { comicStep(1); };
        // 「目录」就地弹抽屉，不再跳走整页 —— 和小说阅读器一致
        if (cCat) cCat.onclick = function () { openComicReaderToc(); };

        $('btnBack').onclick = goBack;
        var sBack = $('btnSearchBack');
        if (sBack) sBack.onclick = goBack;

        // #shelfMore 已随主页书架区一起移除，这里的绑定没有意义（元素恒为空），已删。
        // 「换一批」= 翻到同一个榜的下一页。
        // 以前这里只是重新拉第 1 页，数据一模一样，看起来就像"点了没反应"。
        // 源站榜单是分页的（第 1 页和第 2 页零重复），所以翻页才是真的换一批。
        $('rankRefresh').onclick = function () {
            var parts = (S.rankPath || 'goodnum|1').split('|');
            var which = parts[0] || 'goodnum';
            var page = parseInt(parts[1], 10) || 1;
            page = page >= RANK_MAX_PAGE ? 1 : page + 1;   // 翻到底了回第一页
            S.rankPath = which + '|' + page;
            renderRank(true);
        };

        var tabs = $('rankTabs').getElementsByTagName('button');
        for (var t = 0; t < tabs.length; t++) {
            (function (btn) {
                btn.onclick = function () {
                    // 换榜时一律回第 1 页：翻页状态属于「上一个榜」，
                    // 带着它换榜会变成「新榜的第3页」，莫名其妙
                    var path = (btn.getAttribute('data-path') || 'goodnum|1').split('|')[0] + '|1';
                    S.rankPath = path;
                    for (var q = 0; q < tabs.length; q++) {
                        tabs[q].className = 'rank-tab' + (tabs[q] === btn ? ' active' : '');
                    }
                    renderRank(false);
                };
            })(tabs[t]);
            if (tabs[t].getAttribute('data-path') === S.rankPath) {
                tabs[t].className = 'rank-tab active';
            }
        }

        // 首页快捷搜索
        var qs = $('qsInput');
        if (qs) {
            qs.onkeydown = function (e) {
                if (e.keyCode === 13) {
                    e.preventDefault();
                    quickSearch();
                }
            };
            qs.oninput = function () {
                // 有内容才显示清除按钮
                var has = this.value.length > 0;
                $('qsClear').style.display = has ? 'block' : 'none';
            };
        }
        var qh = $('qsHistoryClear');
        if (qh) qh.onclick = clearSearchHistory;

        var qsc = $('qsClear');
        if (qsc) {
            qsc.onclick = function () {
                $('qsInput').value = '';
                qsc.style.display = 'none';
                $('qsInput').focus();
            };
        }

        // 搜索
        $('btnSearch').onclick = doSearch;
        $('q').onkeydown = function (e) {
            if (e.keyCode === 13) { e.preventDefault(); doSearch(); }
        };

        // 阅读器
        $('btnReadBack').onclick = function () {
            showView('toc');
            setTitle(S.book ? S.book.name : '目录');
        };
        // 点正文中间呼出菜单（三段式：左翻页 / 中菜单 / 右翻页）
        bindReaderTaps();
        bindReaderPanel();

        // 右上角原来是 Aa，看着像调字号，实际是菜单，很容易误点。
        // 换成下载图标，点它直接下全本离线 —— 所见即所得。
        var dlTop = $('btnDownloadTop');
        if (dlTop) dlTop.onclick = function () { downloadAll(); };

        // 阅读页的顶底栏按钮
        // 底栏「上一章/目录/下一章」。
        // 目录要顺手把顶底栏和面板收起来，不然回到阅读页还是一堆栏盖着。
        $('btnPrev').onclick = prevChapter;
        $('btnNext').onclick = nextChapter;
        // 目录改成在阅读页里就地弹出抽屉，不再整页跳走。
        // （以前跳走以后要再点两次才能回到刚才那一章，等于丢了进度）
        $('btnCat').onclick = function () { openReaderToc(); };
        var tc = $('rdTocClose');
        if (tc) tc.onclick = function () { closeReaderToc(); };
        var tm = $('rdTocMask');
        if (tm) tm.onclick = function () { closeReaderToc(); };

        // 漫画话目录抽屉：同一套关法（✕ 或点右边那条缝）
        var ctc = $('cRdTocClose');
        if (ctc) ctc.onclick = function () { closeComicReaderToc(); };
        var ctm = $('cRdTocMask');
        if (ctm) ctm.onclick = function () { closeComicReaderToc(); };

        // ── 两个抽屉里的「选段 / 正序倒序」──
        // 和阅读页外的目录页共用同一个选段面板 (#segSheet) 与同一份状态，
        // 在抽屉里跳了段，退出去看目录页也是那一段。
        if ($('rdTocJump')) $('rdTocJump').onclick = function () {
            openSegSheet('novel', (S.toc && S.toc.length) || 0);
        };
        if ($('rdTocOrder')) $('rdTocOrder').onclick = function () {
            S.tocAsc.novel = !(S.tocAsc.novel !== false);
            LS.set('tocAsc', S.tocAsc);
            S.novelTocSeg = 0;
            renderReaderToc();
        };
        if ($('cRdTocJump')) $('cRdTocJump').onclick = function () {
            openSegSheet('comic', (S.comicToc && S.comicToc.length) || 0);
        };
        if ($('cRdTocOrder')) $('cRdTocOrder').onclick = function () {
            S.tocAsc.comic = !(S.tocAsc.comic !== false);
            LS.set('tocAsc', S.tocAsc);
            S.comicTocSeg = 0;
            renderComicReaderToc();
        };

        // 追更
        // 「检查全部」看当前停在哪一半：漫画板走漫画，小说板走小说。
        // 原来只认 S.shelf，漫画这边点了会提示「书架是空的」。
        // ── 目录头控件（小说 + 漫画共用同一套行为）──
        // 分段下拉：切到对应那一段，回到顶部重新铺
        function bindTocTools(sect) {
            var isComic = (sect === 'comic');
            var jumpBtn = $(isComic ? 'comicTocJumpBtn' : 'tocJumpBtn');
            var ord = $(isComic ? 'comicTocOrder' : 'tocOrder');

            // 点胶囊按钮 → 弹出自己画的选段面板（原生 select 已藏起来）
            if (jumpBtn) {
                jumpBtn.onclick = function () {
                    var total = S['_tocTotal_' + sect] || 0;
                    openSegSheet(sect, total);
                };
            }

            if (ord) {
                ord.onclick = function () {
                    var now = !(S.tocAsc[sect] !== false);
                    S.tocAsc[sect] = now;
                    LS.set('tocAsc', S.tocAsc);
                    // 换顺序就从第一段重新看
                    if (isComic) { S.comicTocSeg = 0; renderComicToc(); }
                    else { S.novelTocSeg = 0; renderNovelToc(); }
                };
            }
        }
        bindTocTools('comic');
        bindTocTools('novel');

        // 选段面板：点遮罩 / 点 × 都退出去。
        // 面板只占下面 62vh，上面那一大片空白同样是遮罩，点哪儿都能关。
        if ($('segMask')) $('segMask').onclick = closeSegSheet;
        if ($('segClose')) $('segClose').onclick = closeSegSheet;

        $('btnCheckAll').onclick = function () {
            var cur = (S.sectCtx && S.subSect && S.subSect[S.sectCtx]) || 'novel';
            if (cur === 'comic') checkAllComic();
            else checkAll();
        };


        // 阅读设置面板改成了按钮式（在 openReaderMenu 里绑），
        // 这里只剩设置页里那三个原生控件。
        var fontEls = [$('setFont')];
        var lineEls = [$('setLine')];
        var themeEls = [$('setTheme')];

        for (var f = 0; f < fontEls.length; f++) {
            if (!fontEls[f]) continue;
            fontEls[f].oninput = function () {
                S.settings.font = parseInt(this.value, 10);
                syncSettings();
            };
        }
        for (var l = 0; l < lineEls.length; l++) {
            if (!lineEls[l]) continue;
            lineEls[l].oninput = function () {
                S.settings.line = parseInt(this.value, 10);
                syncSettings();
            };
        }
        for (var th = 0; th < themeEls.length; th++) {
            if (!themeEls[th]) continue;
            themeEls[th].onchange = function () {
                S.settings.theme = this.value;
                syncSettings();
            };
        }

        // 账号那块已经从设置页搬去「我的」页的铅笔了，
        // 这里不能再按 id 硬取（元素不存在会抛 TypeError，把后面全卡死）。

        // 数据
        $('rowClearCache').onclick = function () {
            if (!confirm('清空目录缓存？下次打开书会重新拉目录（较慢）。')) return;
            // 这里原来还多写了一句 LS.set('cache_' + 'toc', {})，
            // 拼出来是 ys_cache_toc —— 一个不存在的键，纯无效操作。
            // 真正生效的是下面这句删 ys_toc_cache，现在走 setCache 同一条路，风格统一。
            try { LS.set(CACHE_KEY, {}); } catch (e) {}
            try { global.localStorage.removeItem('ys_' + CACHE_KEY); } catch (e) {}
            refreshCacheStats();   // 数字立刻跟着变小，别等下次进页面
            toast('目录缓存已清空');
        };
        $('rowClearAll').onclick = function () {
            if (!confirm('清空全部数据？书架、历史、离线数据都会删除，不可恢复。')) return;
            if (!confirm('真的确定？')) return;
            var keys = ['shelf', 'history', 'updates', 'settings', 'user', 'toc_cache'];
            for (var i = 0; i < keys.length; i++) {
                try { global.localStorage.removeItem('ys_' + keys[i]); } catch (e) {}
            }
            callNative('deleteBook', { bookId: '__avatar' }, function () {});
            for (var j = 0; j < S.shelf.length; j++) {
                (function (id) {
                    callNative('deleteBook', { bookId: id }, function () {
                        try { global.localStorage.removeItem('ys_offline_' + id); } catch (e) {}
                    });
                })(S.shelf[j].id);
            }
            S.shelf = []; S.history = []; S.updates = {};
            S.settings = { font: 18, line: 190, theme: 'xk', bg: '' };
            S.user = { name: '', avatar: '' };
            LS.set('shelf', S.shelf);
            LS.set('history', S.history);
            LS.set('updates', S.updates);
            LS.set('settings', S.settings);
            LS.set('user', S.user);
            renderShelf(); renderHistory(); renderUpdates();
            renderDownloads(); renderDrawerCounts(); renderSettings();
            toast('全部数据已清空');
        };

        var btnAbout = $('btnAbout');
        if (btnAbout) btnAbout.onclick = function () { aboutDialog(); };

        // ── 目录页的下载入口 ──
        // 「下载全本」原来只在阅读器的 Aa 面板里，正文打不开就进不去，
        // 于是「没正文 → 没法下载 → 还是没有正文」死循环。目录页也放一个。
        var tocDl = $('tocDownload');
        if (tocDl) {
            tocDl.onclick = function () {
                if (!S.book || !S.toc || !S.toc.length) { toast('目录还没加载完'); return; }
                downloadAll();
            };
        }

        // ── 本地页编辑 ──
        var dlEditBtn = $('dlEdit');
        if (dlEditBtn) {
            dlEditBtn.onclick = function () {
                dlEditing = !dlEditing;
                renderDownloads();
                toast(dlEditing ? '点行尾的按钮置顶或删除' : '已退出编辑');
            };
        }

        // ── 书架编辑 ──
        var bsEditBtn = $('bsEdit');
        if (bsEditBtn) {
            bsEditBtn.onclick = function () {
                bsEditing = !bsEditing;
                // 漫画板块画漫画书架，小说板块画小说书架
                if (S.section === 'comic') { renderComicBookshelf(); }
                else { renderBookshelfPage(); }
                toast(bsEditing ? '点封面上的按钮置顶或删除' : '已退出编辑');
            };
        }

        // 点正文的交互已经搬到 bindReaderTaps()（三段式：左翻章 / 中菜单 / 右翻章）。
        // 这里原来还有一段「点一下就切顶底栏」的绑定，会把它整个覆盖掉，已删。

    }

    // 选头像：优先调系统图库，选不到再让人贴网址
    function chooseAvatar() {
        var hasPick = (typeof NativeBridge !== 'undefined') && NativeBridge &&
                      typeof NativeBridge.pickImage === 'function';
        if (!hasPick) {
            // 网页环境：只能填网址
            var v = prompt('贴一个图片网址当头像（留空恢复默认）', S.user.avatar || '');
            if (v === null) return;
            applyAvatar(v.trim());
            return;
        }
        toast('打开图库…', 1500);
        var done = false;
        // 原生万一没回调（Activity 被回收等），30 秒后自己解开
        var timer = setTimeout(function () {
            if (done) return;
            done = true;
            toast('选图没有响应，请重试', 3000);
        }, 30000);

        callNative('pickImage', {}, function (r) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (r && r.ok && r.dataUri) {
                applyAvatar(r.dataUri);
                toast('头像已更新');
                return;
            }
            if (r && r.canceled) return;    // 用户自己取消，不提示
            // 选图失败 → 退回贴网址
            var v = prompt('选图失败（' + ((r && r.error) || '未知') + '）。也可以贴图片网址：',
                           S.user.avatar && S.user.avatar.indexOf('data:') !== 0 ? S.user.avatar : '');
            if (v === null) return;
            applyAvatar(v.trim());
        });
    }

    function applyAvatar(url) {
        S.user.avatar = url || '';
        if (url && url.indexOf('data:') === 0) {
            // base64 图片可能几百 KB，localStorage 只有 5MB，塞这里迟早爆。
            // 交给原生文件系统存，localStorage 只留一个标记。
            callNative('saveBook', { bookId: '__avatar', json: JSON.stringify({ uri: url }) },
                function (r) {
                    if (r && r.ok) {
                        // 保存成功：内存里留一份用于显示，同时标记存在原生文件里
                        S.user.avatarFile = true;
                        S.user.avatar = url;
                        try {
                            LS.set('user', { name: S.user.name, avatar: '', avatarFile: true });
                        } catch (e) {}
                        renderSettings();
                        renderDrawerCounts();
                        toast('头像已更新');
                    } else {
                        // 原生存不了就退回 localStorage（小图还行）
                        try {
                            LS.set('user', S.user);
                        } catch (e) {
                            toast('图片太大存不下，这次先用着，重启会丢', 3500);
                        }
                        renderSettings();
                        renderDrawerCounts();
                    }
                });
        } else {
            LS.set('user', S.user);
            renderSettings();
            renderDrawerCounts();
            if (!url) toast('头像已恢复默认');
        }
    }

    // 启动时把存在原生里的头像读回来
    // 注意：loadBook 返回的是文件里的原始内容（就是 saveBook 存进去的那串 JSON），
    // 没有 {ok, data} 外层包装 —— 直接 parse 就能拿到 {uri:...}。
    function loadAvatarFromFile() {
        if (typeof NativeBridge === 'undefined' || !NativeBridge.loadBook) return;
        try {
            var raw = NativeBridge.loadBook('__avatar');
            if (!raw) return;
            var obj = JSON.parse(raw);
            if (obj && obj.uri) {
                S.user.avatar = obj.uri;
                S.user.avatarFile = true;
                renderDrawerCounts();
                renderSettings();
            }
        } catch (e) {
            console.warn('[沉书] 头像读取失败', e);
        }
    }

    // 侧边栏跳转
    function goView(name) {
        if (name === 'shelf') {
            showView('shelf');
        } else if (name === 'bookshelf') {
            S.subSect['bookshelf'] = (S.section === 'comic') ? 'comic' : 'novel';
            LS.set('subSect', S.subSect);
            showView('bookshelf');
            // 进书架先退出编辑态，免得上次的编辑状态带过来
            bsEditing = false;
            renderBookshelfPage();
        } else if (name === 'history') {
            // 从哪个板块点的「观看历史」，就先看哪个板块的历史。
            // 以前 subSect 是各子页自己记的（默认 novel），
            // 所以在漫画板下点进来还是小说的历史，得手动切页签才看得到漫画。
            S.subSect['history'] = (S.section === 'comic') ? 'comic' : 'novel';
            LS.set('subSect', S.subSect);
            showView('history');
            rerenderSectPage('history');
        } else if (name === 'downloads') {
            S.subSect['downloads'] = (S.section === 'comic') ? 'comic' : 'novel';
            LS.set('subSect', S.subSect);
            showView('downloads');
            renderDownloads();
        } else if (name === 'updates') {
            S.subSect['updates'] = (S.section === 'comic') ? 'comic' : 'novel';
            LS.set('subSect', S.subSect);
            showView('updates');
            // ⚠️ 和 history 一样要分板块。
            // 原来这里写死 renderUpdates()（小说的），
            // 于是在漫画板块下点「我的书架和追更」，看到的是小说的追更列表，
            // 漫画那边的条目永远不出现。
            rerenderSectPage('updates');
        } else if (name === 'settings') {
            showView('settings');
            renderSettings();
        } else if (name === 'search') {
            showView('search');
        }
    }

    // ─────────── 启动 ───────────
    // ═══════════════════════════════════════════════════════════
    //  漫画板
    //
    //  和小说板是两套并行流程，共用视图框架但不共用数据：
    //    view-comic        首页（搜索 + 排行榜网格）
    //    view-comic-search 搜索结果
    //    view-comic-detail 详情
    //    view-comic-toc    话目录
    //    view-comic-read   阅读器（竖排图片）
    //
    //  数据全从 E.manga 来（engine.js 里的 G站漫画源）。
    // ═══════════════════════════════════════════════════════════

    var CM = window.YuShuEngine ? window.YuShuEngine.manga : null;

    function comicReady() {
        if (!CM) { toast('漫画模块没加载'); return false; }
        return true;
    }

    /** 封面卡片：封面 + 标题，点进详情 */
    function comicCard(item, cls) {
        var card = el('div', 'comic-card' + (cls ? ' ' + cls : ''));
        var box = el('div', 'cc-cover');
        if (item.cover) {
            var img = el('img');
            // ⚠️ 不能设 loading="lazy"。
            // 封面容器是 height:0 + padding-top 撑出来的，实际内容高度是 0，
            // 浏览器算「是否进入视口」时会判定它永远不可见 —— 于是懒加载
            // 一次都不触发，屏上就只剩那块渐变底色（一串空方块）。
            // 反正封面我们要预热缓存，直接 eager 加载。
            img.loading = 'eager';
            img.src = item.cover;
            img.onerror = function () {
                if (img.parentNode) img.parentNode.removeChild(img);
                box.textContent = (item.name || '?').substring(0, 2);
                box.className = 'cc-cover cc-fallback';
            };
            box.appendChild(img);
        } else {
            box.textContent = (item.name || '?').substring(0, 2);
            box.className = 'cc-cover cc-fallback';
        }
        card.appendChild(box);
        card.appendChild(el('div', 'cc-name', item.name || ''));
        card.onclick = function () { openComicDetail(item); };
        return card;
    }

    /** 网格填充；空列表给一句人话 */
    function fillComicGrid(box, list, emptyText) {
        if (!box) return;
        box.innerHTML = '';
        if (!list || !list.length) {
            box.appendChild(el('div', 'sect-empty', emptyText || '没找到漫画'));
            return;
        }
        var frag = document.createDocumentFragment();
        for (var i = 0; i < list.length; i++) frag.appendChild(comicCard(list[i]));
        box.appendChild(frag);
    }

    /** 往已有网格里追加一批卡片（搜索结果要按源分组，不能每次清空） */
    function fillComicGridAppend(box, list) {
        if (!box || !list || !list.length) return;
        var frag = document.createDocumentFragment();
        for (var i = 0; i < list.length; i++) frag.appendChild(comicCard(list[i]));
        box.appendChild(frag);
    }

    // ── 首页 ──
    function renderComicHome() {
        if (!comicReady()) return;
        var box = $('comicGrid'), hint = $('comicHint');
        if (!box) return;
        box.innerHTML = '';
        S.comicPage = 1;
        S.comicLoading = true;
        S.comicGroups = [];
        if (hint) hint.textContent = '载入中…';
        renderComicRegions();
        syncComicTabs();

        // ⚠️ 先把打包时抓好的预置数据铺上去，再让网络在后台刷。
        // 以前这里是「只等网络」：一进漫画板先空白转圈几秒，
        // 弱网下更惨，甚至超时报错。现在第一帧就有图，
        // 网络回来了再悄悄替换掉，用户不会看到中间那段空白。
        var seeded = CM.seedMerged ? CM.seedMerged(S.comicRegion, 1, S.comicRank) : null;
        var hasSeed = false;
        if (seeded && seeded.length) {
            hasSeed = true;
            S.comicGroups = seeded;
            drawComicGroups(box, S.comicGroups, '这一栏暂时没有内容');
            var st = 0;
            for (var si = 0; si < S.comicGroups.length; si++) st += S.comicGroups[si].list.length;
            if (hint) hint.textContent = st ? ('共 ' + st + ' 部') : '';
            // 预置数据已经出来了，转圈状态就别再占着
            S.comicLoading = false;
            syncComicMore();
            warmComicCovers(S.comicGroups);
        }

        withTimeout(CM.listMerged(S.comicRegion, 1, S.comicRank), 45000, '拉取漫画').then(function (groups) {
            S.comicLoading = false;
            var alive = (groups || []).filter(function (g) { return g.list && g.list.length; });
            // 网络失败/空结果时，别把已经铺好的预置数据擦掉
            if (!alive.length && hasSeed) return;
            S.comicGroups = alive;
            drawComicGroups(box, S.comicGroups, '这一栏暂时没有内容');
            var total = 0;
            for (var i = 0; i < S.comicGroups.length; i++) total += S.comicGroups[i].list.length;
            if (hint) hint.textContent = total ? ('共 ' + total + ' 部') : '';
            syncComicMore();
        }).catch(function (e) {
            S.comicLoading = false;
            // 有预置数据就留着，只把错误咽下去 —— 报错横幅比旧内容更碍事
            if (hasSeed) return;
            if (hint) hint.textContent = '';
            fillComicGrid(box, [], '拉不到内容：' + errText(e));
            syncComicMore();
        });

        renderComicSearchHistory();
    }

    /**
     * 把这一屏的封面 URL 递给原生，让它在后台并发抓进磁盘缓存。
     * 网页这边不管结果 —— 抓到了下次渲染就是本地的，抓不到也就是慢一次。
     * 一次最多递 60 个，铺满两屏够了，多了只会互相抢带宽。
     */
    function warmComicCovers(groups) {
        try {
            var nb = window.NativeBridge;
            if (!nb || !nb.warmImages) return;
            var urls = [], seen = {};
            for (var i = 0; i < groups.length && urls.length < 60; i++) {
                var list = groups[i].list || [];
                for (var j = 0; j < list.length && urls.length < 60; j++) {
                    var c = list[j].cover;
                    if (!c || seen[c]) continue;
                    seen[c] = 1;
                    urls.push(c);
                }
            }
            if (urls.length) nb.warmImages(JSON.stringify(urls));
        } catch (e) {}
    }

    /**
     * 按源分组铺卡片（首页和搜索结果共用）。
     * 分组标题只在真的有多个源时出现，只有一个源就不必浪费一行。
     */
    function drawComicGroups(box, groups, emptyText) {
        if (!box) return;
        box.innerHTML = '';
        var alive = [];
        for (var i = 0; i < groups.length; i++) {
            if (groups[i] && groups[i].list && groups[i].list.length) alive.push(groups[i]);
        }
        if (!alive.length) {
            box.appendChild(el('div', 'sect-empty', emptyText || '没找到漫画'));
            return;
        }
        var multi = alive.length > 1;
        for (var g = 0; g < alive.length; g++) {
            if (multi) {
                var head = el('div', 'comic-grp', alive[g].name + ' · ' + alive[g].list.length);
                head.setAttribute('data-src', alive[g].src);
                box.appendChild(head);
            }
            fillComicGridAppend(box, alive[g].list);
        }
    }

    /**
     * 再加一页。
     * 两个源各自翻各自的页，谁没页了就记下来不再问它 ——
     * 所以第 N 页里只有还有内容的那个源会继续变长。
     */
    function loadMoreComic() {
        if (S.comicLoading) return;
        if (S.comicRegion === 'all') { toast('榜单只有这一页'); return; }
        var btn = $('comicMore');
        if (btn) { btn.disabled = true; btn.textContent = '加载中…'; }
        S.comicLoading = true;
        var next = S.comicPage + 1;

        // 只找还愿意给下一页的源
        var srcs = { gdm: false, md: false };
        for (var g = 0; g < S.comicGroups.length; g++) {
            if (S.comicGroups[g].more) srcs[S.comicGroups[g].src] = true;
        }
        if (!srcs.gdm && !srcs.md) {
            S.comicLoading = false;
            toast('没有更多了');
            S.comicPage = 999;
            syncComicMore();
            return;
        }

        CM.listMerged(S.comicRegion, next, S.comicRank, srcs).then(function (fresh) {
            try { if (fresh && fresh.length) warmComicCovers(fresh); } catch (e) {}
            S.comicLoading = false;
            var added = 0;
            fresh = fresh || [];
            for (var i = 0; i < fresh.length; i++) {
                var f = fresh[i];
                var target = null;
                for (var j = 0; j < S.comicGroups.length; j++) {
                    if (S.comicGroups[j].src === f.src) { target = S.comicGroups[j]; break; }
                }
                if (!target) { target = { src: f.src, name: f.name, list: [], more: false }; S.comicGroups.push(target); }
                // 同一个源内按 slug 去重，翻页偶尔会串
                var seen = {};
                for (var k = 0; k < target.list.length; k++) seen[target.list[k].slug] = 1;
                for (var m = 0; m < f.list.length; m++) {
                    if (seen[f.list[m].slug]) continue;
                    seen[f.list[m].slug] = 1;
                    target.list.push(f.list[m]);
                    added++;
                }
                target.more = f.more && f.list.length > 0;
            }
            if (!added) {
                toast('没有更多了');
                S.comicPage = 999;
                syncComicMore();
                return;
            }
            if (next > S.comicPage) S.comicPage = next;

            var box = $('comicGrid');
            if (box) box.innerHTML = '';
            // 追加模式下所有分组都算「有多个源」，标题该出现
            drawComicGroups(box, S.comicGroups, '没有内容');
            var total = 0;
            for (var t = 0; t < S.comicGroups.length; t++) total += S.comicGroups[t].list.length;
            var hint = $('comicHint');
            if (hint) hint.textContent = '共 ' + total + ' 部';
            syncComicMore();
        }).catch(function (e) {
            S.comicLoading = false;
            toast('加载失败：' + errText(e));
            syncComicMore();
        });
    }

    /**
     * 「加载更多」按钮的可见性。
     * 看「全部」时 G站 是固定榜单没有下一页，MangaDex 还有，所以照样能翻；
     * 有分类时两边都能翻。只要还有源愿意给下一页就显示。
     */
    function syncComicMore() {
        var wrap = document.querySelector ? document.querySelector('.comic-more') : null;
        var btn = $('comicMore');
        if (!wrap || !btn) return;
        var hasMore = false;
        for (var i = 0; i < S.comicGroups.length; i++) {
            if (S.comicGroups[i].more) hasMore = true;
        }
        if (S.comicRegion === 'all' && !S.comicGroups.length) hasMore = false;
        if (S.comicPage >= 999) hasMore = false;
        wrap.style.display = hasMore ? 'block' : 'none';
        btn.disabled = false;
        btn.textContent = '加载更多';
    }

    /** 地区条 / 榜单条的高亮与显隐（源条已经去掉了） */
    function syncComicTabs() {
        var reg = document.querySelectorAll ? document.querySelectorAll('#comicRegion .rank-tab') : [];
        for (var i = 0; reg && i < reg.length; i++) {
            var r = reg[i].getAttribute('data-region');
            reg[i].className = 'rank-tab' + (r === S.comicRegion ? ' active' : '');
        }
        // 「人气/热门更新/最新上架」只有看全部时才用得上 ——
        // 选了语种就不再是这个维度了，整条收起
        var tabs = $('comicTabs');
        var showRank = (S.comicRegion === 'all');
        if (tabs) tabs.style.display = showRank ? 'flex' : 'none';
        var rank = document.querySelectorAll ? document.querySelectorAll('#comicTabs .rank-tab') : [];
        for (var j = 0; rank && j < rank.length; j++) {
            var p = rank[j].getAttribute('data-path');
            rank[j].className = 'rank-tab' + (p === S.comicRank ? ' active' : '');
        }
    }

    function resumeComic(h) {
        if (!h || !h.url) return;
        // 直接进目录再跳章：目录不一定在手，走目录最稳
        S.comicSrc = h.src || 'gdm';       // 历史里记了是从哪个源看的
        S.comic = { name: h.name, cover: h.cover, url: h.url, slug: h.slug,
                    source: S.comicSrc, sourceName: (S.comicSrc === 'md' ? 'MangaDex' : 'G站漫画') };
        openComicToc(S.comic, h.ci || 0);
    }

    // ── 搜索 ──
    // 和小说首页的 renderSearchHistory 保持一模一样的行为：
    // 横排（flex）、点标签同时把词写回输入框并亮出清除键。
    // 两边不一样的话，切板块时会觉得「历史这一行怎么突然换了排版」。
    function renderComicSearchHistory() {
        var wrap = $('cqsHistory'), list = $('cqsHistoryList');
        if (!wrap || !list) return;
        list.innerHTML = '';
        if (!S.comicSearchHistory.length) {
            wrap.style.display = 'none';
            return;
        }
        wrap.style.display = 'flex';
        for (var i = 0; i < S.comicSearchHistory.length; i++) {
            (function (kw) {
                var chip = el('div', 'qs-tag', kw);
                chip.onclick = function () {
                    if ($('cqsInput')) $('cqsInput').value = kw;
                    if ($('cqsClear')) $('cqsClear').style.display = 'block';
                    doComicSearch(kw);
                };
                list.appendChild(chip);
            })(S.comicSearchHistory[i]);
        }
    }

    function pushComicSearchHistory(kw) {
        kw = String(kw || '').trim();
        if (!kw) return;
        var out = [kw];
        for (var i = 0; i < S.comicSearchHistory.length; i++) {
            if (S.comicSearchHistory[i] !== kw) out.push(S.comicSearchHistory[i]);
        }
        if (out.length > SEARCH_HISTORY_MAX) out.length = SEARCH_HISTORY_MAX;
        S.comicSearchHistory = out;
        LS.set('comicSearchHistory', out);
    }

    function doComicSearch(kw) {
        if (!comicReady()) return;
        kw = String(kw || '').trim();
        if (!kw) { toast('先打个词'); return; }
        pushComicSearchHistory(kw);
        showView('comic-search');
        setTitle('搜漫画');

        // 搜索框里留住这个词：原来切过去就空了，想改一个字都得重打
        var cq = $('cq');
        if (cq) cq.value = kw;

        var hint = $('comicSearchHint'), box = $('comicSearchList');

        // ══════ 第一步：本地秒搜，同一个 tick 就出结果 ══════
        // 包里带着 898 部漫画，先在本地匹配名字。点搜索立刻看到东西，
        // 不用等网络 —— 这是「摸鱼两分钟也能刷」的前提。
        var localRaw = CM.seedSearch(kw) || [];
        var localBySrc = {};
        for (var li = 0; li < localRaw.length; li++) {
            var it0 = localRaw[li];
            var sk = it0.source || 'gdm';
            if (!localBySrc[sk]) localBySrc[sk] = [];
            localBySrc[sk].push(it0);
        }
        var localGroups = [];
        if (localBySrc.gdm && localBySrc.gdm.length) {
            localGroups.push({ src: 'gdm', name: 'G站漫画', list: localBySrc.gdm, local: true });
        }
        if (localBySrc.md && localBySrc.md.length) {
            localGroups.push({ src: 'md', name: 'MangaDex', list: localBySrc.md, local: true });
        }

        function paintGroups(groups, tag) {
            var all = [], alive = [];
            for (var i = 0; i < groups.length; i++) {
                if (!groups[i].list || !groups[i].list.length) continue;
                alive.push(groups[i]);
                for (var j = 0; j < groups[i].list.length; j++) {
                    groups[i].list[j].source = groups[i].src;
                    all.push(groups[i].list[j]);
                }
            }
            S.comicResults = all;
            if (hint) {
                var parts = [];
                for (var k = 0; k < alive.length; k++) {
                    parts.push(alive[k].name + ' ' + alive[k].list.length + ' 部');
                }
                hint.textContent = all.length
                    ? ((tag ? tag + ' · ' : '') + '找到 ' + all.length + ' 部（' + parts.join(' · ') + '）')
                    : '没搜到，换个词试试';
            }
            drawComicGroups(box, alive, '没搜到「' + kw + '」');
        }

        if (localGroups.length) {
            // 本地有货：立刻铺上去，并注明「本地」让用户知道这是秒出的
            paintGroups(localGroups, '本地');
        } else {
            if (hint) hint.textContent = '搜索「' + kw + '」…';
            if (box) box.innerHTML = '<div class="sect-empty">搜索中…</div>';
        }

        // ══════ 第二步：网络两路并发，谁先回就先合并进来 ══════
        // 本地已经有结果时，网络结果回来会替换成更全的那一份；
        // 本地没有时，第一个回来的源立刻让屏幕有东西，不用等另一个。
        var netArrived = {};
        function mergeNet() {
            var merged = [], seenKey = {};
            // 网络结果优先（更新更全），同名的去重
            var order = ['gdm', 'md'];
            for (var oi = 0; oi < order.length; oi++) {
                var sk2 = order[oi];
                var bucket = [];
                var fromLocal = localBySrc[sk2] || [];
                var fromNet = netArrived[sk2] || [];
                for (var a = 0; a < fromNet.length; a++) {
                    var nk = 'n|' + (fromNet[a].slug || fromNet[a].url || fromNet[a].name);
                    if (seenKey[nk]) continue;
                    seenKey[nk] = 1;
                    bucket.push(fromNet[a]);
                }
                for (var b = 0; b < fromLocal.length; b++) {
                    var lk = 'l|' + (fromLocal[b].slug || fromLocal[b].url || fromLocal[b].name);
                    if (seenKey[lk]) continue;
                    // 本地已经出现的同名作品，被网络那份顶替后就不再重复放
                    var dup = false;
                    for (var c = 0; c < bucket.length; c++) {
                        if ((bucket[c].name || '') === (fromLocal[b].name || '')) { dup = true; break; }
                    }
                    if (dup) continue;
                    seenKey[lk] = 1;
                    bucket.push(fromLocal[b]);
                }
                if (bucket.length) {
                    merged.push({
                        src: sk2,
                        name: sk2 === 'gdm' ? 'G站漫画' : 'MangaDex',
                        list: bucket
                    });
                }
            }
            paintGroups(merged, '');
        }

        CM.search(kw, function (groupsSoFar, justArrived) {
            if (justArrived && justArrived.src) {
                netArrived[justArrived.src] = justArrived.list || [];
            }
            mergeNet();
        }).then(function (groups) {
            groups = groups || [];
            for (var i = 0; i < groups.length; i++) {
                netArrived[groups[i].src] = groups[i].list || [];
            }
            mergeNet();
        }).catch(function (e) {
            // 网络全挂了：本地有结果就继续用本地的，别把已经看到的擦掉
            if (localGroups.length) {
                paintGroups(localGroups, '本地');
            } else {
                if (hint) hint.textContent = '';
                fillComicGrid(box, [], '搜索失败：' + errText(e));
            }
        });
    }

    // ── 详情 ──
    /**
     * 三颗按钮：续看/开始看 · 看目录 · 加入书架。
     * 单独抽出来是为了「提前建」—— 点进详情页就立刻有按钮可点，
     * 不必等详情接口（G站 抽风时能拖到 20 秒）。
     * 传进来的 c 只要有 name/slug/url 就够，详情回来后用完整对象再建一次。
     */
    function _comicActs(c, fallbackName) {
        // ⚠️ 直接返回三颗按钮，不要再包一层 div：
        // .detail-acts 的子元素靠 flex:1 平分宽度，中间多一层
        // 那层会变成唯一的 flex 项，按钮全挤成一坨。
        var btns = [];
        var key = c.slug || c.url || '';
        var h = findComicHistory(key);

        var b1 = el('button', 'btn primary',
            h ? ('续看 ' + (h.title || ('第 ' + ((h.ci || 0) + 1) + ' 话'))) : '开始看');
        b1.onclick = function () { openComicToc(c, h ? (h.ci || 0) : 0); };
        btns.push(b1);

        var b2 = el('button', 'btn', '看目录');
        b2.onclick = function () { openComicToc(c); };
        btns.push(b2);

        // 加入书架/追更：漫画也能收进书架，追更页才有东西可查
        var inCs = inComicShelf(key);
        // 「加入书架」而不是「订阅」—— 小说和漫画用同一个说法，
        // 底下那个书架页也是同一个入口，没必要让读者学两个词。
        // 已在书架时按钮走高亮态（.in-shelf），和小说详情页一致
        var b3 = el('button', 'btn' + (inCs ? ' in-shelf' : ''), inCs ? '已在书架' : '加入书架');
        b3.onclick = function () {
            if (inComicShelf(key)) {
                removeComicShelf(key);
                b3.textContent = '加入书架';
                b3.className = 'btn';
                toast('已移出书架');
            } else {
                var rec = { slug: c.slug || '', name: c.name || fallbackName || '',
                            url: c.url || '', cover: c.cover || '',
                            source: c.source || S.comicSrc };
                addComicShelf(rec);
                b3.textContent = '已在书架';
                b3.className = 'btn in-shelf';
                toast('已加入书架');
            }
        };
        btns.push(b3);

        // 第四颗：整本下载。已完成就显示占用，下载中显示进度，随时能停。
        var dlOne = dlComicGet(key);
        if (dlOne && (dlOne.done || dlOne.partial)) {
            var b4 = el('button', 'btn dl-done', '已下载' + (dlOne.failedChs && dlOne.failedChs.length
                ? '（缺' + dlOne.failedChs.length + '）' : ''));
            b4.onclick = function () {
                toast(dlOne.partial ? ('下载完成，但缺 ' + (dlOne.failedChs ? dlOne.failedChs.length : 0) + ' 话，可重新下载补齐')
                                    : '已经全部下好了，断网也能看');
            };
            btns.push(b4);
        } else if (dlOne && !dlOne.done) {
            var b4b = el('button', 'btn dl-ing',
                '下载中 ' + dlOne.curCh + '/' + dlOne.totalCh);
            b4b.onclick = function () { toast('正在下载，退出这个页面也会继续'); };
            btns.push(b4b);
        } else {
            var b4c = el('button', 'btn', '下载全本');
            b4c.onclick = function () { startComicDownload(c, fallbackName, b4c); };
            btns.push(b4c);
        }
        return btns;
    }

    /**
     * 点「下载全本」后的确认 + 启动。
     * 一本书几百话，必须让宝宝先知道要下多少、多大，再决定。
     */
    function startComicDownload(c, fallbackName, btn) {
        if (!S.comicToc || !S.comicToc.length) { toast('目录还没加载好，稍等一下'); return; }
        var n = S.comicToc.length;

        // 话数太多的时候问一句，别一上来就把几百话全撸下来
        var to = n - 1;
        var msg = '这本书一共 ' + n + ' 话。\n\n'
                + '全下到手机上，断网也能看。图片较多，建议连 Wi-Fi。\n\n开始下载？';
        if (!confirm(msg)) return;

        btn.textContent = '下载中 0/' + n;
        btn.className = 'btn dl-ing';
        toast('开始下载，可以退出去干别的');

        downloadComicAll(c, {
            to: to,
            onProgress: function (st) {
                // 详情页还停在这本书上就更新按钮文字
                if (S.view === 'comic-detail' && btn.parentNode) {
                    btn.textContent = '下载中 ' + st.curCh + '/' + st.totalCh;
                }
            },
            onDone: function (st) {
                var miss = st.failedChs ? st.failedChs.length : 0;
                if (miss) toast('下完了，有 ' + miss + ' 话没拿到');
                else toast('全部下载完成');
                if (S.view === 'comic-detail') refreshComicActs();
            }
        });
    }

    /** 重新画一遍详情页底部那排按钮（下载状态变了要刷） */
    function renderComicDetailActs() {
        if (S.view !== 'comic-detail' || !S.comic) return;
        refreshComicActs();
    }
    function refreshComicActs() {
        var actBox = $('comicDetailActs');
        if (!actBox || !S.comic) return;
        // 记住每一颗现在的宽度，避免刷新时闪一下
        var old = actBox.children.length;
        actBox.innerHTML = '';
        var list = _comicActs(S.comic, S.comic.name || '');
        for (var i = 0; i < list.length; i++) actBox.appendChild(list[i]);
        // 从 3 颗变 4 颗（或反过来）时正常重建，不用做动画
    }

    function openComicDetail(item) {
        if (!comicReady() || !item) return;
        // 卡片自己知道自己是哪个源的（首页是两源混排的）
        S.comicSrc = item.source === 'md' ? 'md' : 'gdm';
        showView('comic-detail');
        setTitle('漫画详情');
        var box = $('comicDetailBox');
        var actBox = $('comicDetailActs');
        box.innerHTML = '';
        if (actBox) actBox.innerHTML = '';

        // 结构和小说的 renderDetail 完全一致：
        // 信息一张毛玻璃卡、简介一张卡、按钮一排。
        // 这样两边的观感是同一套，不会一个飘在背景图上一个没有。
        var headCard = el('div', 'd-card');
        var head = el('div', 'd-head');
        var cov = el('div', 'd-cover');
        cov.textContent = (item.name || '?').substring(0, 2);
        head.appendChild(cov);

        var meta = el('div', 'd-meta');
        meta.appendChild(el('div', 'd-name', item.name || ''));
        var subLine = el('div', 'd-line', '载入中…');
        meta.appendChild(subLine);
        head.appendChild(meta);
        headCard.appendChild(head);
        box.appendChild(headCard);

        var introCard = el('div', 'd-card');
        box.appendChild(introCard);

        // 按钮区不在滚动流里了：直接建到详情页底部那条固定栏上。
        // ⚠️ 不能再套一层 div —— .detail-acts 的子元素靠 flex:1 平分宽度，
        // 中间多一层的话那层会变成唯一的 flex 项，按钮全挤成一坨。
        var acts = actBox || el('div', 'd-actions');
        if (!actBox) box.appendChild(acts);

        // ⚠️ 按钮必须「立刻」建出来，不能等详情请求回来再建。
        // 详情页要 1~20 秒（G站 抽风时），用户这时候看到的就是一片
        // 「载入中…」加一个空按钮栏，感觉整个页面死了、点哪都没反应。
        // 现在先拿卡片上已有的信息把三颗按钮立起来，用户随时能点进目录。
        var early = _comicActs(item, item.name || '');
        for (var ei = 0; ei < early.length; ei++) acts.appendChild(early[ei]);

        if (item.cover) {
            cov.innerHTML = '';
            var ci = el('img');
            ci.src = item.cover;
            ci.onerror = function () {
                cov.innerHTML = '';
                cov.textContent = (item.name || '?').substring(0, 2);
            };
            cov.appendChild(ci);
        }

        CM.detail(S.comicSrc, item.url).then(function (d) {
            var full = {
                name: d.name || item.name,
                author: d.author || '',
                status: d.status || '',
                cover: d.cover || item.cover,
                intro: d.intro || '',
                cat: d.cat || '',
                mid: d.mid || '',
                slug: d.slug || item.slug,
                url: item.url,
                // 源以详情返回的为准，它自己知道自己是哪个源；
                // 兜底再看卡片上带的（搜索结果是两源混排的）
                source: d.source || item.source || S.comicSrc,
                sourceName: d.sourceName || item.sourceName ||
                            (S.comicSrc === 'md' ? 'MangaDex' : 'G站漫画')
            };
            S.comic = full;
            setTitle(full.name);

            // 换成高清封面
            if (full.cover) {
                cov.innerHTML = '';
                var i2 = el('img');
                i2.src = full.cover;
                i2.onerror = function () {
                    cov.innerHTML = '';
                    cov.textContent = (full.name || '?').substring(0, 2);
                };
                cov.appendChild(i2);
            }

            // 作者 / 状态 / 类型 / 来源，一行一条，和小说详情一样的写法
            meta.innerHTML = '';
            meta.appendChild(el('div', 'd-name', full.name));
            if (full.author) meta.appendChild(el('div', 'd-line', '作者：' + full.author));
            if (full.status) meta.appendChild(el('div', 'd-line', '状态：' + full.status));
            if (full.cat) meta.appendChild(el('div', 'd-line', '类型：' + full.cat));
            meta.appendChild(el('div', 'd-line', '来源：' + full.sourceName));

            // 简介卡
            introCard.innerHTML = '';
            introCard.appendChild(el('div', 'd-intro', full.intro || '这部没有简介'));

            // 按钮：已经提前建过一模一样的了，这里重建一遍是为了
            // 把「续看 第N话」换成详情回来后的准确标题
            acts.innerHTML = '';
            var early2 = _comicActs(full, full.name || '');
            for (var e2 = 0; e2 < early2.length; e2++) acts.appendChild(early2[e2]);
        }).catch(function (e) {
            meta.innerHTML = '';
            meta.appendChild(el('div', 'd-name', item.name || ''));
            meta.appendChild(el('div', 'd-line', '详情拉不到：' + errText(e)));
            introCard.innerHTML = '';
            introCard.appendChild(el('div', 'd-intro', '先直接进目录看吧，简介稍后再试。'));
            // ⚠️ 这里不要再 acts.innerHTML='' 再塞一颗按钮。
            // 原来那么写，等于详情一失败就把「看目录 / 加入书架」一起删掉，
            // 只剩一颗「直接看目录」—— 刚点了加入书架，按钮突然全变了，
            // 看着像点了之后界面坏掉。现在保留已经建好的那三颗。
            if (!acts.children.length) {
                var bb = el('button', 'btn primary', '直接看目录');
                bb.onclick = function () { openComicToc(item, 0); };
                acts.appendChild(bb);
            }
        });
    }

    // ─────── 漫画书架 ───────
    function inComicShelf(key) {
        if (!key) return false;
        for (var i = 0; i < S.comicShelf.length; i++) {
            if ((S.comicShelf[i].slug || S.comicShelf[i].url) === key) return true;
        }
        return false;
    }

    function addComicShelf(c) {
        if (!c) return;
        var key = c.slug || c.url;
        if (!key || inComicShelf(key)) return;
        S.comicShelf.push({
            src: c.source === 'md' ? 'md' : 'gdm',
            slug: c.slug || '',
            name: c.name || '',
            cover: c.cover || '',
            url: c.url || '',
            author: c.author || '',
            status: c.status || ''
        });
        LS.set('comicShelf', S.comicShelf);
        try { renderComicUpdates(); } catch (e) {}
    }

    function removeComicShelf(key) {
        var out = [];
        for (var i = 0; i < S.comicShelf.length; i++) {
            if ((S.comicShelf[i].slug || S.comicShelf[i].url) !== key) out.push(S.comicShelf[i]);
        }
        S.comicShelf = out;
        LS.set('comicShelf', out);
        try { renderComicUpdates(); } catch (e) {}
    }

    function findComicHistory(key) {
        if (!key) return null;
        for (var i = 0; i < S.comicHistory.length; i++) {
            var h = S.comicHistory[i];
            if (h.slug === key || h.url === key) return h;
        }
        return null;
    }

    function pushComicHistory(c, ci, title) {
        if (!c) return;
        var key = c.slug || c.url;
        var out = [], found = null;
        for (var i = 0; i < S.comicHistory.length; i++) {
            if ((S.comicHistory[i].slug || S.comicHistory[i].url) === key) {
                found = S.comicHistory[i];
                continue;
            }
            out.push(S.comicHistory[i]);
        }
        var item = found || {
            slug: c.slug || '', name: c.name || '', cover: c.cover || '', url: c.url || ''
        };
        item.ci = ci;
        item.title = title || '';
        item.src = c.source === 'md' ? 'md' : 'gdm';   // 记住从哪个源看的，续看才不会串
        item.t = Date.now();
        out.unshift(item);
        if (out.length > HISTORY_MAX) out.length = HISTORY_MAX;
        S.comicHistory = out;
        LS.set('comicHistory', S.comicHistory);
    }

    // ── 目录 ──
    function openComicToc(c, jumpIdx) {
        if (!comicReady() || !c) return;
        S.comic = c;
        showView('comic-toc');
        setTitle(c.name || '话目录');
        var hint = $('comicTocHint'), box = $('comicTocList');
        box.innerHTML = '';
        hint.textContent = '载入目录…';

        CM.toc(S.comicSrc, c.url).then(function (list) {
            S.comicToc = list || [];
            // 和小说一样：自动停到上次看到的那一话所在的分段
            var hc = findComicHistory((c.slug || c.url) || '');
            S.comicTocSeg = (hc && hc.ci > 0) ? Math.floor(hc.ci / TOC_SEG_SIZE) : 0;
            hint.textContent = S.comicToc.length ? ('共 ' + S.comicToc.length + ' 话') : '这部还没有话';
            renderComicToc();
            if (jumpIdx !== undefined && jumpIdx !== null && S.comicToc.length) {
                openComicChapter(c, Math.min(jumpIdx, S.comicToc.length - 1));
            }
        }).catch(function (e) {
            hint.textContent = '';
            box.innerHTML = '';
            box.appendChild(el('div', 'sect-empty', '目录拉不到：' + errText(e)));
        });
    }

    /**
     * 画漫画目录。
     * 分段（S.comicTocSeg）是为了几千话的漫画：一次只铺 50/100 行，
     * 既不会让 DOM 里塞几千个节点卡住，也能靠下拉直接跳到中间那一段。
     * 注意数据本身永远是「正序」的 S.comicToc，倒序只是显示时反过来，
     * 这样 openComicChapter 的 idx 不用跟着变，上一话/下一话也不会错。
     */
    /**
     * 填目录头的两个控件：分段下拉 + 正序/倒序。
     * 两个板块共用，sect 传 'comic' 或 'novel'。
     */
    /**
     * 算出每一段的显示文字，正序倒序各自从哪到哪。
     * 单独抽出来是因为「按钮上的当前值」和「面板里的列表」都要用它。
     */
    function tocSegLabel(sect, i, total) {
        var asc = S.tocAsc[sect] !== false;
        var a, b;
        if (asc) {
            a = i * TOC_SEG_SIZE + 1;
            b = Math.min((i + 1) * TOC_SEG_SIZE, total);
        } else {
            // 倒序时第 0 段是最后那 50 话，编号也跟着反过来写
            b = total - i * TOC_SEG_SIZE;
            a = Math.max(1, total - (i + 1) * TOC_SEG_SIZE + 1);
        }
        return a + ' - ' + b;
    }

    /** 当前选段的显示文字，给按钮上用（原生 select 已经藏起来了） */
    function tocSegCurLabel(sect, total) {
        var curSeg = (sect === 'comic') ? (S.comicTocSeg || 0) : (S.novelTocSeg || 0);
        var segs = Math.ceil(total / TOC_SEG_SIZE);
        if (curSeg < 0) curSeg = 0;
        if (curSeg >= segs) curSeg = 0;
        return tocSegLabel(sect, curSeg, total);
    }

    /**
     * 打开选段面板。
     * 点遮罩 / 点右上角 × / 点任意一段都会关掉它；
     * 面板本身只占下面 62vh，上面那一大片就是「空白处」，点哪儿都能退。
     */
    var segCtx = null;   // { sect, total }
    function openSegSheet(sect, total) {
        var sheet = $('segSheet'), list = $('segList'), title = $('segTitle');
        if (!sheet || !list) return;
        if (total <= TOC_SEG_SIZE) return;      // 只有一段就没什么可选

        segCtx = { sect: sect, total: total };
        var asc = S.tocAsc[sect] !== false;
        var segs = Math.ceil(total / TOC_SEG_SIZE);
        var curSeg = (sect === 'comic') ? (S.comicTocSeg || 0) : (S.novelTocSeg || 0);

        if (title) {
            title.textContent = '共 ' + total + (sect === 'comic' ? ' 话 · ' : ' 章 · ')
                              + (asc ? '正序' : '倒序');
        }

        list.innerHTML = '';
        for (var i = 0; i < segs; i++) {
            (function (idx) {
                var row = el('div', 'seg-item' + (idx === curSeg ? ' cur' : ''));
                row.appendChild(el('span', 'seg-dot'));
                row.appendChild(el('span', '', tocSegLabel(sect, idx, total)));
                row.onclick = function () {
                    if (sect === 'comic') S.comicTocSeg = idx;
                    else S.novelTocSeg = idx;
                    closeSegSheet();
                    if (sect === 'comic') {
                        renderComicToc();
                        // 阅读页里的抽屉可能正开着，也要跟着换段
                        if ($('cRdTocTray') && $('cRdTocTray').className.indexOf('show') >= 0) {
                            renderComicReaderToc();
                        }
                    } else {
                        renderNovelToc();
                        if ($('rdTocTray') && $('rdTocTray').className.indexOf('show') >= 0) {
                            renderReaderToc();
                        }
                    }
                    // 选完自动滚到这一段的开头，符合「跳过去」的预期
                    var box = $(sect === 'comic' ? 'comicTocList' : 'tocList');
                    if (box && box.firstChild) {
                        try { box.firstChild.scrollIntoView(true); } catch (e) {}
                    }
                };
                list.appendChild(row);
            })(i);
        }

        // 打开的瞬间把当前段滚到面板中间，不用自己往下翻
        sheet.classList.add('open');
        setTimeout(function () {
            var cur = list.querySelector('.seg-item.cur');
            if (cur) {
                try { cur.scrollIntoView({ block: 'center' }); } catch (e) {}
            }
        }, 20);
    }

    function closeSegSheet() {
        var sheet = $('segSheet');
        if (sheet) sheet.classList.remove('open');
        segCtx = null;
    }

    function fillTocTools(sect, total) {
        var isComic = (sect === 'comic');
        var btn = $(isComic ? 'comicTocOrder' : 'tocOrder');
        // 那个原生 select 只当「值」的容器，界面上藏掉 —— 真正点的是旁边的
        // #tocJumpBtn / #comicTocJumpBtn，点开弹出自己画的面板。
        var sel = $(isComic ? 'comicTocJump' : 'tocJump');
        var jumpBtn = $(isComic ? 'comicTocJumpBtn' : 'tocJumpBtn');

        if (sel) {
            sel.innerHTML = '';
            if (total > TOC_SEG_SIZE) {
                var segs = Math.ceil(total / TOC_SEG_SIZE);
                var curSeg = isComic ? (S.comicTocSeg || 0) : (S.novelTocSeg || 0);
                for (var i = 0; i < segs; i++) {
                    var o = document.createElement('option');
                    o.value = String(i);
                    o.textContent = tocSegLabel(sect, i, total);
                    if (i === curSeg) o.selected = true;
                    sel.appendChild(o);
                }
            }
        }
        if (jumpBtn) {
            if (total > TOC_SEG_SIZE) {
                jumpBtn.style.display = '';
                jumpBtn.textContent = tocSegCurLabel(sect, total);
            } else {
                // 不到一屏的目录不需要这个控件，藏起来别占地方
                jumpBtn.style.display = 'none';
            }
        }
        if (btn) {
            btn.textContent = (S.tocAsc[sect] !== false) ? '正序' : '倒序';
        }
        // 把总段数记下来，点按钮时才知道该列多少段
        S['_tocTotal_' + sect] = total;
    }

    function renderComicToc() {
        var box = $('comicTocList');
        if (!box) return;
        box.innerHTML = '';
        var total = S.comicToc.length;
        if (!total) { fillTocTools('comic', 0); return; }

        var asc = S.tocAsc.comic !== false;
        var seg = S.comicTocSeg || 0;
        var from = seg * TOC_SEG_SIZE;
        var to = Math.min(from + TOC_SEG_SIZE, total);
        if (from >= total) { from = 0; to = Math.min(TOC_SEG_SIZE, total); S.comicTocSeg = 0; }

        fillTocTools('comic', total);

        var h = findComicHistory((S.comic && (S.comic.slug || S.comic.url)) || '');
        var cur = h ? h.ci : -1;
        var frag = document.createDocumentFragment();

        // 正序：这一段就是 from..to；倒序：这一段是倒着数的那一段
        // （倒序时第一屏应该是最新的话，也就是数据的末尾）
        var idxs = [];
        if (asc) {
            for (var i = from; i < to; i++) idxs.push(i);
        } else {
            var hi = total - 1 - from;
            var lo = Math.max(0, total - to);
            for (var j = hi; j >= lo; j--) idxs.push(j);
        }

        for (var n = 0; n < idxs.length; n++) {
            (function (idx) {
                var c = S.comicToc[idx];
                var row = el('div', 'ctoc-row' + (idx === cur ? ' cur' : ''));
                row.appendChild(el('span', 'ctoc-n', String(idx + 1)));
                row.appendChild(el('span', 'ctoc-t', c.title || ('第 ' + (idx + 1) + ' 话')));
                if (idx === cur) row.appendChild(el('span', 'ctoc-tag', '看到这'));
                row.onclick = function () { openComicChapter(S.comic, idx); };
                frag.appendChild(row);
            })(idxs[n]);
        }
        box.appendChild(frag);
    }

    // ── 阅读器 ──
    /**
     * 已下载的话直接读本地文件，返回 true 表示「已接手」。
     *
     * 不做扩展名探测 —— 下载时原生就把真实文件名回给 JS 了，
     * 记在 state.imgFiles[idx] = ['0.jpg','1.webp',...]，
     * 这里直接拿来拼 file:// 路径。探针那套要建一堆临时 <img>
     * 挨个试 onerror，又慢又容易卡住，不划算。
     */
    function tryOpenLocalComicChapter(c, idx, ch) {
        var bookId = c.slug || c.url || '';
        if (!bookId || !dlComicReady(bookId)) return false;
        var one = dlComicGet(bookId);
        if (!one || !one.imgFiles) return false;

        var files = one.imgFiles[idx];
        if (!files || !files.length) return false;

        var prefix = dlImgPrefix(bookId);
        if (!prefix) return false;

        var list = [];
        for (var i = 0; i < files.length; i++) list.push(prefix + files[i]);
        if (!list.length) return false;

        var body = $('cReadBody'), foot = $('cReadFoot');
        S.comicImgs = list;
        renderComicPages(list);
        pushComicHistory(c, idx, ch.title);
        var sc = $('cReadScroll');
        if (sc) sc.scrollTop = 0;
        foot.innerHTML = '';
        foot.appendChild(el('div', 'c-loading dim', '📥 已下载 · 不耗流量'));
        return true;
    }

    // ── 阅读器 ──
    function openComicChapter(c, idx) {
        if (!comicReady() || !c) return;
        var ch = S.comicToc[idx];
        if (!ch) { toast('这一话没了'); return; }

        S.comic = c;
        S.comicIndex = idx;
        showView('comic-read');
        applyComicTheme();
        $('cReadTitle').textContent = ch.title || ('第 ' + (idx + 1) + ' 话');
        $('btnCPrev').disabled = idx <= 0;
        $('btnCNext').disabled = idx >= S.comicToc.length - 1;

        var body = $('cReadBody'), foot = $('cReadFoot');
        body.innerHTML = '';
        foot.innerHTML = '';
        body.appendChild(el('div', 'c-loading', '载入图片…'));

        // 先看这一话是不是已经下到本地了 —— 下过就直接读文件，
        // 一个网络请求都不发。断网、源站抽风都不影响。
        if (tryOpenLocalComicChapter(c, idx, ch)) return;

        CM.images(S.comicSrc, ch.url).then(function (r) {
            S.comicImgs = r.images || [];
            $('cReadTitle').textContent = r.title || ch.title || ('第 ' + (idx + 1) + ' 话');
            renderComicPages(r.images);
            pushComicHistory(c, idx, r.title || ch.title);
            // 记下来，回详情页时能看到进度
            var sc = $('cReadScroll');
            if (sc) sc.scrollTop = 0;
            // 这一话的图片列表存下来 + 顺手预取后面 3 话的图
            comicPreSave(c, idx, r.images);
            comicPreCacheAhead(c, idx);
        }).catch(function (e) {
            body.innerHTML = '';
            var msg = (e && e.message) ? e.message : '网络没返回内容';
            var p = el('div', 'c-loading', '这一话打不开：' + msg);
            body.appendChild(p);
            var tip = el('div', 'c-loading dim', '换一话试试，或者回目录点别的');
            body.appendChild(tip);
        });
    }

    /** 竖排图片：一张一张懒加载，先撑好占位高度防跳动 */
    function renderComicPages(images) {
        var body = $('cReadBody');
        body.innerHTML = '';
        if (!images || !images.length) {
            body.appendChild(el('div', 'c-loading', '这一话没图'));
            return;
        }
        var frag = document.createDocumentFragment();
        for (var i = 0; i < images.length; i++) {
            (function (src, n) {
                var wrap = el('div', 'c-page');
                // 先给个占位高度，图到了再交还给图片自己 —— 不然整列从 0 长起来会抖
                wrap.style.minHeight = '320px';

                var img = el('img');
                img.alt = '第 ' + (n + 1) + ' 页';
                img.loading = 'lazy';
                img.onload = function () {
                    wrap.style.minHeight = '';
                };
                img.onerror = function () {
                    wrap.className = 'c-page c-page-err';
                    wrap.style.minHeight = '120px';
                    wrap.textContent = '第 ' + (n + 1) + ' 页加载失败，点一下重试';
                    wrap.onclick = function () {
                        wrap.onclick = null;
                        wrap.className = 'c-page';
                        wrap.style.minHeight = '320px';
                        wrap.textContent = '';
                        wrap.appendChild(img);
                        // 加个时间戳绕开 WebView 的失败缓存
                        img.src = src + (src.indexOf('?') >= 0 ? '&' : '?') + '_r=' + Date.now();
                    };
                };
                img.src = src;
                wrap.appendChild(img);
                frag.appendChild(wrap);
            })(images[i], i);
        }
        body.appendChild(frag);

        var foot = $('cReadFoot');
        foot.innerHTML = '';
        var n2 = S.comicIndex, total = S.comicToc.length;
        foot.appendChild(el('div', 'c-foot-info',
            '共 ' + images.length + ' 页 · 第 ' + (n2 + 1) + '/' + total + ' 话'));
        var bar = el('div', 'c-foot-btns');
        var pv = el('button', 'btn', '上一话');
        pv.disabled = n2 <= 0;
        pv.onclick = function () { comicStep(-1); };
        bar.appendChild(pv);
        var nx = el('button', 'btn primary', '下一话');
        nx.disabled = n2 >= total - 1;
        nx.onclick = function () { comicStep(1); };
        bar.appendChild(nx);
        foot.appendChild(bar);
    }

    function comicStep(d) {
        var i = S.comicIndex + d;
        if (i < 0 || i >= S.comicToc.length) { toast(d < 0 ? '已经第一话了' : '已经最后一话了'); return; }
        openComicChapter(S.comic, i);
    }

    function applyComicTheme() {
        var v = $('view-comic-read');
        if (!v) return;
        v.className = 'view active comic-reader theme-' + S.settings.theme;
    }

    // ── 看漫历史（历史页漫画板）──
    function renderComicHistory() {
        var box = $('historyList'), hint = $('historyHint');
        if (!box) return;
        box.innerHTML = '';
        if (!S.comicHistory.length) {
            if (hint) hint.textContent = '还没看过漫画';
            return;
        }
        if (hint) hint.textContent = '共 ' + S.comicHistory.length + ' 条';

        var frag = document.createDocumentFragment();
        for (var i = 0; i < S.comicHistory.length; i++) {
            (function (h) {
                var row = el('div', 'list-row');
                var cov = el('div', 'list-cover');
                if (h.cover) {
                    var img = el('img');
                    img.src = h.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        cov.textContent = (h.name || '?').substring(0, 2);
                    };
                    cov.appendChild(img);
                } else {
                    cov.textContent = (h.name || '?').substring(0, 2);
                }
                row.appendChild(cov);

                var info = el('div', 'list-info');
                info.appendChild(el('div', 'list-name', h.name || ''));
                var sub = h.title || ('第 ' + ((h.ci || 0) + 1) + ' 话');
                info.appendChild(el('div', 'list-sub', sub));
                info.appendChild(el('div', 'list-sub', timeAgo(h.t)));
                row.appendChild(info);

                var act = el('button', 'list-act', '继续');
                act.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    resumeComic(h);
                };
                row.appendChild(act);

                var del = el('button', 'list-act danger', '删除');
                del.onclick = function (e) {
                    if (e && e.stopPropagation) e.stopPropagation();
                    delComicHistory(h);
                };
                row.appendChild(del);

                row.onclick = function () { resumeComic(h); };
                frag.appendChild(row);
            })(S.comicHistory[i]);
        }
        box.appendChild(frag);
    }

    function delComicHistory(h) {
        var key = h.slug || h.url;
        var out = [];
        for (var i = 0; i < S.comicHistory.length; i++) {
            var c = S.comicHistory[i];
            if ((c.slug || c.url) === key) continue;
            out.push(c);
        }
        S.comicHistory = out;
        LS.set('comicHistory', out);
        renderComicHistory();
        toast('已删掉这条记录');
    }

    // ═══ 漫画板结束 ═══

    // ─────────── 板块切换：小说 / 漫画 ───────────
    // 以后要加新板块，先在 index.html 的 #sectTabs 里多放一个
    // <button class="sect-tab" data-sect="xxx">，再到 VIEW_OF_SECT 里登记。
    var VIEW_OF_SECT = { novel: 'shelf', comic: 'comic' };
    // 首页左上角显示的就是这个：小说板显示「小说」，漫画板显示「漫画」
    var SECT_TITLE = { novel: '小说', comic: '漫画' };

    function switchSect(name) {
        if (!VIEW_OF_SECT[name]) return;
        S.section = name;
        LS.set('section', name);
        showView(VIEW_OF_SECT[name]);
        setTitle(SECT_TITLE[name] || '沉书');
        syncSectTabs();
        // 切到漫画板就顺手把内容拉起来（只拉一次，之后靠「换一批」刷新）
        if (name === 'comic' && !S.comicList.length) renderComicHome();
    }

    function syncSectTabs() {
        var tabs = document.querySelectorAll
            ? document.querySelectorAll('#sectTabs .sect-tab') : [];
        for (var i = 0; tabs && i < tabs.length; i++) {
            var v = tabs[i].getAttribute('data-sect');
            tabs[i].className = 'sect-tab' + (v === S.section ? ' active' : '');
        }
    }

    function bindSectTabs() {
        // 顶部只有一条页签，行为跟着当前页面走：
        //   首页 -> switchSect（换视图）
        //   子页 -> 只筛这一页的内容，不换视图
        var tabs = document.querySelectorAll
            ? document.querySelectorAll('#sectTabs .sect-tab') : [];
        for (var i = 0; tabs && i < tabs.length; i++) {
            (function (btn) {
                btn.onclick = function () {
                    var want = btn.getAttribute('data-sect');
                    if (S.sectCtx === 'home') {
                        switchSect(want);
                    } else if (S.sectCtx) {
                        S.subSect[S.sectCtx] = want;
                        LS.set('subSect', S.subSect);
                        syncSubSect(S.sectCtx);
                        rerenderSectPage(S.sectCtx);
                    }
                };
            })(tabs[i]);
        }
    }

    // 子页的高亮：页签只有一条，值取 S.subSect[当前子页]
    function syncSubSect(key) {
        var cur = (S.subSect && S.subSect[key]) || 'novel';
        var bs = document.querySelectorAll
            ? document.querySelectorAll('#sectTabs .sect-tab') : [];
        for (var i = 0; bs && i < bs.length; i++) {
            var v = bs[i].getAttribute('data-sect');
            bs[i].className = 'sect-tab' + (v === cur ? ' active' : '');
        }
    }

    // 各子页的内容容器（必须是那一页自己的，别串到首页的同名区域）
    var SECT_BOX = {
        history: 'historyList',
        downloads: 'dlList',
        updates: 'updList',
        bookshelf: 'bsList'
    };

    // 切了子页板块之后重画那一页。
    // 漫画这边目前没有数据源，先只留一句提示。
    function rerenderSectPage(key) {
        var cur = S.subSect[key] || 'novel';
        var box = $(SECT_BOX[key]);
        if (!box) return;

        if (cur === 'novel') {
            // 小说：交给各自的渲染函数。
            // 书架页要注意：renderShelf 画的是首页那块，书架页要用
            // renderBookshelfPage —— 之前这里调错了，切板块等于没反应。
            if (key === 'history') renderHistory();
            else if (key === 'downloads') renderDownloads();
            else if (key === 'updates') renderUpdates();
            else if (key === 'bookshelf') renderBookshelfPage();
            // 切回小说时，书架页的计数跟着恢复（renderBookshelfPage 自己会写，
            // 但空态元素刚被隐藏过，这里补一次，免得空书架看不见提示）
            if (key === 'bookshelf') {
                var emp2 = $('bsEmpty');
                if (emp2) emp2.style.display = (S.shelf.length === 0) ? 'flex' : 'none';
            }
            return;
        }

        // 漫画分支：历史、追更、书架三页都有真实内容了。
        // 原来除历史外全是一句「漫画这边还没有内容」—— 因为那时候还没有书架。
        if (key === 'history') { renderComicHistory(); return; }
        if (key === 'updates') { renderComicUpdates(); return; }
        if (key === 'bookshelf') { renderComicBookshelf(); return; }

        box.innerHTML = '';
        box.appendChild(el('div', 'sect-empty', '漫画这边还没有内容'));
        if (key === 'downloads') { var d = $('dlHint'); if (d) d.textContent = ''; }
    }

    // 漫画书架页：和小说书架页同一个骨架（书脊列表 + 本数），
    // 只是数据来自 S.comicShelf。
    function renderComicBookshelf() {
        var box = $(SECT_BOX['bookshelf'] || 'bsList');
        var cnt = $('bsCount'), emp = $('bsEmpty');
        if (!box) return;
        box.innerHTML = '';
        // 编辑按钮两边通用（小说/漫画各有各的编辑态）
        var eb = $('bsEdit');
        if (eb) {
            eb.textContent = bsEditing ? '完成' : '编辑';
            eb.className = 'bs-edit' + (bsEditing ? ' on' : '');
            eb.style.display = (S.comicShelf && S.comicShelf.length) ? '' : 'none';
        }
        // 书架容器固定带 .shelf（96px 网格，和小说一致），
        // 额外挂个 comic-shelf 只是标记来源，别去动 grid。
        if (box.classList) box.classList.add('comic-shelf');
        var list = comicShelfOrdered();
        if (cnt) cnt.textContent = list.length + ' 部';
        if (emp) emp.style.display = list.length ? 'none' : 'flex';
        if (!list.length) return;

        var frag = document.createDocumentFragment();
        for (var i = 0; i < list.length; i++) {
            (function (c) {
                var card = el('div', 'shelf-item' + (bsEditing ? ' editing' : ''));
                var cov = el('div', 'shelf-cover');
                if (c.cover) {
                    var img = el('img');
                    img.src = c.cover;
                    img.onerror = function () {
                        if (img.parentNode) img.parentNode.removeChild(img);
                        cov.textContent = (c.name || '?').substring(0, 2);
                    };
                    cov.appendChild(img);
                } else {
                    cov.textContent = (c.name || '?').substring(0, 2);
                }
                if (c.top) card.appendChild(el('div', 'book-pin', '置顶'));
                card.appendChild(cov);
                card.appendChild(el('div', 'shelf-name', c.name || ''));
                if (c.author) card.appendChild(el('div', 'shelf-sub', c.author));

                if (bsEditing) {
                    // 和小说书架同一套操作条：置顶 / 删除
                    var ops = el('div', 'book-ops');
                    var pin = el('button', 'bop bop-pin', c.top ? '取消置顶' : '置顶');
                    pin.onclick = function (ev) {
                        if (ev && ev.stopPropagation) ev.stopPropagation();
                        c.top = c.top ? 0 : 1;
                        LS.set('comicShelf', S.comicShelf);
                        renderComicBookshelf();
                        toast(c.top ? '已置顶' : '已取消置顶');
                    };
                    var del = el('button', 'bop bop-del', '删除');
                    del.onclick = function (ev) {
                        if (ev && ev.stopPropagation) ev.stopPropagation();
                        if (!confirm('把《' + (c.name || '这本') + '》从书架移掉？')) return;
                        var key = c.slug || c.url;
                        if (typeof removeComicShelf === 'function') {
                            removeComicShelf(key);
                        } else {
                            S.comicShelf = S.comicShelf.filter(function (x) {
                                return (x.slug || x.url) !== key;
                            });
                            LS.set('comicShelf', S.comicShelf);
                        }
                        renderComicBookshelf();
                        renderDrawerCounts();
                        toast('已移出书架');
                    };
                    ops.appendChild(pin);
                    ops.appendChild(del);
                    card.appendChild(ops);
                    card.onclick = function (ev) {
                        if (ev && ev.stopPropagation) ev.stopPropagation();
                    };
                } else {
                    card.onclick = function () {
                        openComicDetail({
                            source: c.src, sourceName: c.src === 'md' ? 'MangaDex' : 'G站漫画',
                            url: c.url, name: c.name, cover: c.cover, slug: c.slug
                        });
                    };
                }
                frag.appendChild(card);
            })(list[i]);
        }
        box.appendChild(frag);
    }

    // ── 记住/恢复上次停留的页面 ──
    // 切后台几秒后系统可能回收 WebView，回来时页面整个重建、跑一遍 init()，
    // 于是被扔回首页。把「上次在哪一页」存下来，重建后回到原位。
    // 只恢复「能自己站住」的页面：详情/阅读这种需要书对象的页不恢复，
    // 因为对象没了，硬跳过去只会是个空白页。
    var RESTORABLE = {
        shelf: 1, comic: 1, bookshelf: 1, downloads: 1, mine: 1,
        history: 1, updates: 1, settings: 1
    };

    function rememberView(name) {
        try {
            if (RESTORABLE[name]) LS.set('lastView', name);
        } catch (e) {}
    }

    function restoreView(last) {
        if (!last || !RESTORABLE[last]) return;
        if (last === 'shelf' || last === 'comic') return;   // 首页本来就在这儿
        showView(last);
        var t = VIEW_TITLE[last];
        if (t) setTitle(t);
        try { LS.set('lastView', last); } catch (e) {}
    }

    /**
     * 旧版本的 id 算法会碰撞（同字数的不同书算出同一个 id，比如
     * 蛊真人 /guzhenren/ 和 鬼吹灯 /guichuideng/ 旧算法都是 gd_x3），
     * id 又是追更/离线/预缓存/历史四套数据的共同主键，撞了就是串数据。
     * 这里按新算法重算一次，把能搬的附属数据一起搬过来。
     *
     * 离线文件（原生 loadBook(旧id)）没法安全改名 —— 迁移时只搬内存里的
     * 引用，磁盘上的旧文件保留不删，用户重新下载一次即可，不丢数据。
     */
    function migrateBookIds() {
        if (!S.shelf || !S.shelf.length) return;

        // 第一步：先只算「每个书架条目应该叫什么」，同时记下
        // 旧 id → 新 id 列表 的映射。旧 id 撞了的时候一个旧 id 会对多个新 id，
        // 所以这里用数组，后面不是简单覆盖。
        var renamed = [];      // [{book, oldId, newId}]
        var oldToNew = {};     // oldId -> [newId, ...]
        for (var i = 0; i < S.shelf.length; i++) {
            var b = S.shelf[i];
            if (!b || !b.url) continue;
            var nid = bookIdOf(b);
            if (!nid) continue;
            var oid = b.id;
            renamed.push({ book: b, oldId: oid, newId: nid });
            if (oid && oid !== nid) {
                if (!oldToNew[oid]) oldToNew[oid] = [];
                oldToNew[oid].push(nid);
            }
        }
        if (!renamed.length) return;

        // 第二步：挪附属数据。
        var changed = false;

        // 追更记录：旧 id 撞过的话那份数据本来就被多本书共用，
        // 复制给每个新 id 比只留给其中一本安全（宁可多一份，也别让别的书丢掉基线）。
        for (var oid in oldToNew) {
            if (!oldToNew.hasOwnProperty(oid)) continue;
            if (!S.updates || !S.updates[oid]) continue;
            var rec = S.updates[oid];
            for (var k = 0; k < oldToNew[oid].length; k++) {
                var target = oldToNew[oid][k];
                if (!S.updates[target]) S.updates[target] = rec;
            }
            delete S.updates[oid];
            changed = true;
        }

        // 观看历史：★ 按 url 对齐，不能按 id。
        // 旧 id 撞了以后两条历史记录挂着同一个 id，按 id 改会把两条都改成
        // 同一个新 id，等于把 A 的阅读进度写到 B 头上。
        for (var h = 0; h < (S.history || []).length; h++) {
            var it = S.history[h];
            if (!it || !it.url) continue;
            var hit = null;
            for (var r = 0; r < renamed.length; r++) {
                if (renamed[r].book.url === it.url) { hit = renamed[r]; break; }
            }
            if (hit && it.id !== hit.newId) {
                it.id = hit.newId;
                changed = true;
            }
        }

        // 书架条目自身
        for (var r2 = 0; r2 < renamed.length; r2++) {
            var one = renamed[r2];
            if (one.book.id === one.newId) continue;
            if (one.book.progress && one.book.progress.bookId) {
                one.book.progress.bookId = one.newId;
            }
            one.book.id = one.newId;
            changed = true;
        }

        if (changed) {
            try { LS.set('shelf', S.shelf); } catch (e) {}
            try { LS.set('updates', S.updates); } catch (e) {}
            try { LS.set('history', S.history); } catch (e) {}
        }
    }

    function init() {
        // ⚠️ 先把「上次停在哪一页」抢下来。
        // init 里后面会 showView('shelf')，那一句会把记录改写成 shelf，
        // 等末尾 restoreLastView() 再读时早就没了 —— 必须在任何 showView 之前取。
        var resumeView = null;
        try { resumeView = LS.get('lastView', ''); } catch (e) { resumeView = ''; }

        // 先把主题铺上，否则启动时永远是默认深色，
        // 要进设置页改一次才生效（这就是"背景又变回黑色"的原因）。
        applyReaderStyle();
        bind();
        // 旧 id 算法会碰撞，先把存量的 id 迁移到新算法，
        // 否则老用户的追更记录/历史会和书架对不上号（必须在任何渲染之前）。
        try { migrateBookIds(); } catch (e) {}
        renderShelf();
        showView('shelf');
        setTitle('沉书');
        renderDrawerCounts();
        syncSettings();          // 版本号/滑块等控件跟着状态走
        loadAvatarFromFile();    // 头像存在原生文件里
        renderSearchHistory();   // 最近搜索
        renderRank(false);       // 主页推荐
        renderRack(false);       // 首页 3D 书脊
        window.openDetail = openDetail;   // 书脊点击要用
        bindSectTabs();                // 首页 + 各子页的板块切换
        // 首页标题跟着当前板块走（小说板显示「小说」，漫画板显示「漫画」）
        setTitle(SECT_TITLE[S.section] || '小说');
        // 上次停在漫画板块就回漫画板块
        if (S.section && S.section !== 'novel' && VIEW_OF_SECT[S.section]) {
            showView(VIEW_OF_SECT[S.section]);
            setTitle(SECT_TITLE[S.section] || '漫画');
            // 开机直接落在漫画板时，内容也得起来
            if (S.section === 'comic') renderComicHome();
        }
        syncSectTabs();
        // 切后台被系统回收后，页面会整个重建。把上次停在哪一页恢复回来，
        // 否则一回前台就被打回首页，看着像"自动退出去了"。
        restoreView(resumeView);
        if (!E.hasNative) {
            console.warn('[沉书] 未检测到原生桥，跨域抓取会失败');
        }
    }


    // ═══════════════════════════════════════════════════
    //  首页 3D 书脊选书
    //  一排书脊弧线排开：中间那本最大最前，两侧后退压扁，
    //  点左右两本或左右滑，整排会滚过去（对应录屏里的手感）。
    // ═══════════════════════════════════════════════════
    var Rack = {
        books: [],
        cur: 0,
        el: null,
        caption: null,
        GAP: 58,          // 书脊间距
        ARC: 0.05,        // 弧线弯曲强度

        init: function () {
            this.el = $('bookRack');
            this.caption = $('bookCaption');
            if (!this.el) return;
            var self = this;
            // 左右滑动
            var sx = 0, sy = 0, moved = false;
            this.el.addEventListener('touchstart', function (e) {
                sx = e.touches[0].clientX; sy = e.touches[0].clientY; moved = false;
            }, { passive: true });
            this.el.addEventListener('touchmove', function (e) {
                if (Math.abs(e.touches[0].clientX - sx) > 12) moved = true;
            }, { passive: true });
            this.el.addEventListener('touchend', function (e) {
                if (!moved) return;
                var dx = e.changedTouches[0].clientX - sx;
                if (Math.abs(dx) > 40) self.go(dx < 0 ? 1 : -1);
            }, { passive: true });
        },

        set: function (books) {
            this.books = books || [];
            this.cur = Math.min(1, Math.max(0, this.books.length - 1)) || 0;
            if (!this.el) this.init();
            if (!this.el) return;
            this.el.innerHTML = '';
            if (!this.books.length) {
                if (this.caption) this.caption.innerHTML = '';
                return;
            }
            var self = this;
            for (var i = 0; i < this.books.length; i++) {
                (function (idx) {
                    var bk = self.books[idx];
                    var b = document.createElement('div');
                    b.className = 'bk';
                    // 书脊底色：有封面就淡染一层封面色，别一水儿灰板子。
                    // ⚠️ 这层渐变原来是 .28→.42 的近黑，等于在每张封面上又糊了层灰。
                    // 书脊本来就只有 62px 宽，压暗后整排看过去发黑。
                    // 现在只留很轻的一点，够压住两侧高光就行。
                    if (bk.cover) {
                        b.style.backgroundImage =
                            'linear-gradient(105deg,' +
                            'rgba(6,14,24,.10) 0%, rgba(6,14,24,.02) 46%,' +
                            'rgba(6,14,24,.04) 58%, rgba(6,14,24,.16) 100%),' +
                            'url("' + bk.cover + '")';
                        b.style.backgroundSize = 'cover, 220% auto';
                        b.style.backgroundPosition = 'center, center';
                    }
                    var t = document.createElement('div');
                    t.className = 'bk-t';
                    t.textContent = bk.name || '';
                    b.appendChild(t);
                    // 首轮靠前的那几本先载入封面缩略，其余等滑动时再进
                    if (bk.cover && Math.abs(idx - self.cur) <= 4) {
                        var im = document.createElement('img');
                        im.className = 'bk-cover';
                        im.src = bk.cover;
                        im.onerror = function () {
                            if (im.parentNode) im.parentNode.removeChild(im);
                        };
                        b.appendChild(im);
                    }
                    b.addEventListener('click', function () {
                        if (idx === self.cur) { self.open(); return; }
                        self.cur = idx; self.layout();
                    });
                    self.el.appendChild(b);
                })(i);
            }
            this.layout();
        },

        go: function (d) {
            var n = this.cur + d;
            if (n < 0) n = 0;
            if (n > this.books.length - 1) n = this.books.length - 1;
            if (n === this.cur) return;
            this.cur = n;
            this.layout();
        },

        open: function () {
            var b = this.books[this.cur];
            if (!b) return;
            if (window.openDetail) window.openDetail(b);
        },

        // 每本书按它与选中项的距离，算角度/深浅/缩放
        layout: function () {
            var kids = this.el.children, cur = this.cur;
            for (var i = 0; i < kids.length; i++) {
                var d = i - cur;
                var ad = Math.abs(d);
                var x = d * this.GAP;
                // 越远：后退、下沉、压扁、变暗
                var z = -ad * 46;
                var y = ad * ad * this.ARC * 26;
                var rotY = d === 0 ? 0 : (d > 0 ? -26 : 26);
                var sc = d === 0 ? 1 : Math.max(0.62, 1 - ad * 0.13);
                var op = d === 0 ? 1 : Math.max(0.3, 1 - ad * 0.2);
                var k = kids[i];
                k.style.transform = 'translate3d(' + x + 'px,' + y + 'px,' + z +
                    'px) rotateY(' + rotY + 'deg) scale(' + sc + ')';
                k.style.opacity = op;
                k.style.zIndex = 100 - ad;
                if (d === 0) k.className = 'bk on'; else k.className = 'bk';
            }
            this.caption && this.renderCaption();
        },

        renderCaption: function () {
            var b = this.books[this.cur];
            if (!b) { this.caption.innerHTML = ''; return; }
            this.caption.innerHTML = '';
            var n = document.createElement('div');
            n.className = 'bc-name'; n.textContent = b.name || '';
            var m = document.createElement('div');
            m.className = 'bc-meta';
            m.textContent = [b.author, b.cat, b.sourceName].filter(Boolean).join(' · ');
            // 「开始阅读」那一行去掉了：点书封本身就能进，按钮多余还占高度。
            // 书名和作者那两行点一下同样能进。
            var self = this;
            n.onclick = function () { self.open(); };
            m.onclick = function () { self.open(); };
            this.caption.appendChild(n);
            this.caption.appendChild(m);
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

})(window);
