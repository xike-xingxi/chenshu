/*
 * 沉书 · 书源引擎（网页层）
 *
 * 为什么抓取要走原生桥：
 *   小说站不返回 Access-Control-Allow-Origin，浏览器里 fetch 会被 CORS 直接掐死。
 *   原生层发请求没有这个限制，所以所有 HTTP 都走 NativeBridge.fetch()。
 *
 * 限速为什么必须做：
 *   飘天文学连打 20 次全被 Cloudflare 拦成 403，间隔 3 秒则 100% 成功。
 *   限速放在原生层做（同域串行排队），网页层只管发。
 */
(function (global) {
    'use strict';

    // ─────────── 原生桥适配：Android 用 NativeBridge，iOS 用 webkit.messageHandlers ───────────
    var pending = {};
    var seq = 0;
    var hasAndroid = typeof NativeBridge !== 'undefined' && NativeBridge && NativeBridge.fetch;
    var hasIOS = !!(global.webkit && global.webkit.messageHandlers && global.webkit.messageHandlers.yushu);

    // 原生回调入口
    global.__bridge = function (id, payload) {
        var cb = pending[id];
        if (!cb) return;
        delete pending[id];
        var data;
        try { data = typeof payload === 'string' ? JSON.parse(payload) : payload; }
        catch (e) { data = { ok: false, error: 'bad json', body: '' }; }
        cb(data);
    };

    // ⚠️ 原生回调有可能永远不回来（HttpClient 卡住、WebView 被系统回收、
    // 请求抛出未捕获异常）。那样 pending[id] 会一直挂着，Promise 永远不 settle，
    // 界面就永远停在「正在加载推荐…」——不是慢，是死等。
    // 这里给每个 bridge 调用上闹钟，到点强制按失败回调，链路一定能往下走。
    // 原生那边 connectTimeout 20s + readTimeout 30s，最坏 50 秒才放弃。
    // 这里却只等 25 秒就判超时 —— 结果是：明明网络还在跑，JS 先认定失败，
    // 然后触发重试（再各等 25 秒），正文页就长时间卡在「抓取正文…」。
    // 调到 55 秒，比原生最坏情况多留一点余量，让原生自己先给结果。
    var BRIDGE_TIMEOUT_MS = 55000;

    function bridgeCall(method, args, cb) {
        var id = 'c' + (++seq);
        var fired = false;
        var timer = null;

        function finish(data) {
            if (fired) return;
            fired = true;
            if (timer) { clearTimeout(timer); timer = null; }
            delete pending[id];
            if (cb) cb(data);
        }

        pending[id] = finish;
        timer = setTimeout(function () {
            finish({ ok: false, error: 'timeout', code: 0, body: '' });
        }, BRIDGE_TIMEOUT_MS);

        if (hasAndroid && typeof NativeBridge[method] === 'function') {
            // Android 侧方法签名统一为 (argsJson, cbName)，返回值走 __bridge
            try {
                NativeBridge[method](JSON.stringify(args), id);
            } catch (e) {
                finish({ ok: false, error: String(e && e.message || e), code: 0, body: '' });
            }
            return;
        }
        if (hasIOS) {
            try {
                global.webkit.messageHandlers.yushu.postMessage({
                    method: method, args: args, cb: id
                });
            } catch (e) {
                finish({ ok: false, error: String(e && e.message || e), code: 0, body: '' });
            }
            return;
        }
        // 浏览器里跑（调试用）：只能抓同源，跨域会失败
        if (method === 'fetch') {
            fetch(args.url).then(function (r) { return r.text(); }).then(function (t) {
                finish({ ok: true, code: 200, url: args.url, body: t });
            }).catch(function (e) {
                finish({ ok: false, code: 0, error: String(e), body: '' });
            });
            return;
        }
        finish({ ok: false, error: 'no native bridge' });
    }

    // ─────────── HTTP（带重试 + 同域限速由原生保证） ───────────
    // ── 站点 cookie：用户过验证码/登录后，WebView 里有了通行证，
    // 取出来让原生 HttpClient 也带上，搜索/正文才不会被拦。
    var cookieCache = {};
    function cookieFor(url) {
        try {
            if (typeof NativeBridge === 'undefined' || !NativeBridge ||
                typeof NativeBridge.getCookie !== 'function') return '';
            var m = String(url || '').match(/^https?:\/\/[^\/]+/);
            if (!m) return '';
            var root = m[0];
            var c = cookieCache[root];
            if (c && (Date.now() - c.t) < 180000) return c.v;   // 3 分钟缓存
            var v = '';
            try { v = NativeBridge.getCookie(root + '/') || ''; } catch (e) { v = ''; }
            if (!v) { try { v = NativeBridge.getCookie(root) || ''; } catch (e) {} }
            cookieCache[root] = { v: v, t: Date.now() };
            return v;
        } catch (e) { return ''; }
    }
    // 用户过了验证之后立刻失效缓存，下一次请求就带上
    function dropCookieCache() { cookieCache = {}; }

    /*
     * 桥返回的是 {ok, code, error, body} 这样的裸对象。
     * 直接 reject 出去，上层按 e.message 取文案就会拿到 [object Object]
     * （对象没有 message，走 String(对象) 分支）。
     * 统一包成 Error，同时把原始信息留在 .net 上，需要 code 时还能读。
     */
    function netError(r) {
        var o = r || {};
        var raw = o.error || '';
        // 桥的 error 常是内部代号（network/timeout/...），
        // 原样当 message 甩给用户等于没说，这里换成能看懂的话。
        var msg;
        if (raw === 'network') msg = '网络请求失败，请检查网络后重试';
        else if (raw === 'timeout') msg = '网络超时，请稍后重试';
        else if (raw) msg = raw;
        else if (o.code) msg = 'HTTP ' + o.code;
        else msg = '网络请求失败';
        var e = new Error(msg);
        e.net = o;
        e.code = o.code;
        return e;
    }

    function http(url, referer, cb, retries) {
        retries = (retries === undefined) ? 2 : retries;
        bridgeCall('fetch', { url: url, referer: referer || '', cookie: cookieFor(url) }, function (r) {
            if (r && r.ok && r.body) { cb(null, r.body, r); return; }
            // 源站偶发 500 / 验证页 → 退避重试
            if (retries > 0) {
                setTimeout(function () {
                    http(url, referer, cb, retries - 1);
                }, 1200 + Math.random() * 800);
                return;
            }
            cb(netError(r), (r && r.body) || '', r);
        });
    }

    // POST（少数站搜索只收 POST，比如哔哩轻小说）
    function httpPost(url, data, referer, cb, retries) {
        retries = (retries === undefined) ? 1 : retries;
        bridgeCall('fetch', { url: url, referer: referer || '', data: data || '', cookie: cookieFor(url) }, function (r) {
            if (r && r.ok && r.body) { cb(null, r.body, r); return; }
            if (retries > 0) {
                setTimeout(function () { httpPost(url, data, referer, cb, retries - 1); }, 1500);
                return;
            }
            cb(netError(r), (r && r.body) || '', r);
        });
    }
    function httpPostP(url, data, referer) {
        return new Promise(function (resolve, reject) {
            httpPost(url, data, referer, function (err, body, r) {
                if (err && (!body || body.length < 50)) reject(err);
                else resolve(body || '');
            });
        });
    }

    function httpP(url, referer, retries) {
        return new Promise(function (resolve, reject) {
            // retries 只在搜索时传 0：搜索要的是快，慢源重试只会把整轮拖长。
            // 正文/目录那种一次性的请求仍然用默认的 2 次退避重试。
            http(url, referer, function (err, body, r) {
                if (err && (!body || body.length < 50)) reject(err);
                else resolve(body || '');
            }, retries);
        });
    }
    // 搜索专用：不重试，失败就当没结果
    function httpQuick(url, referer) { return httpP(url, referer, 0); }

    // 规则引擎专用：带自定义 UA 的 POST（原生只认 ua/referer/cookie 三项，够用）
    function httpPostUaP(url, data, ua, referer, retries) {
        retries = (retries === undefined) ? 1 : retries;
        return new Promise(function (resolve, reject) {
            var args = {
                url: url, referer: referer || '',
                data: data || '', cookie: cookieFor(url), ua: ua || ''
            };
            bridgeCall('fetch', args, function (r) {
                if (r && r.ok && r.body) { resolve(r.body); return; }
                if (retries > 0) {
                    setTimeout(function () {
                        httpPostUaP(url, data, ua, referer, retries - 1).then(resolve, reject);
                    }, 1200);
                    return;
                }
                if (r && r.body && r.body.length >= 50) { resolve(r.body); return; }
                reject(netError(r));
            });
        });
    }

    /*
     * 带自定义 UA 的 GET。
     * MangaDex 的 API 明确拒绝浏览器 UA（会返回一张 JS 挑战页），
     * 要求 User-Agent 里带项目标识。原生 Bridge 默认发的是浏览器 UA，
     * 所以这里把 ua 一路透传到 Bridge.fetch 的 args.ua 上。
     */
    function httpUaP(url, ua, referer, retries) {
        retries = (retries === undefined) ? 1 : retries;
        return new Promise(function (resolve, reject) {
            var args = { url: url, referer: referer || '', cookie: cookieFor(url), ua: ua };
            bridgeCall('fetch', args, function (r) {
                if (r && r.ok && r.body) { resolve(r.body); return; }
                if (retries > 0) {
                    setTimeout(function () {
                        httpUaP(url, ua, referer, retries - 1).then(resolve, reject);
                    }, 1200);
                    return;
                }
                reject(netError(r));
            });
        });
    }

    // ─────────── 文本清洗 ───────────
    // 与原生 AdFilter.java 互为镜像，改一处必须同步另一处（见 AdFilter 注释）
    var AD_RE = [
        /天才一秒记住/, /请记住本书首发/, /首发域名/, /最新章节.{0,8}(地址|域名)/,
        /手机.{0,4}阅读网址/, /无弹窗.{0,6}免费阅读/, /本章未完/, /请收藏本站/,
        /收藏本站/, /章节错误/, /微信公众号/, /版权声明/, /猜你喜欢/,
        /加入书签/, /求月票/, /请退出.{0,6}阅读模式/,
        /本站所有收录/, /^网站地图$/, /^语言选择$/, /当前浏览器/, /转码失败/,
        /^\s*(飘天文学|笔趣阁|新笔趣阁|顶点小说|书趣阁|笔下文学)\s*$/,
        /^\s*www\./i, /^\s*https?:\/\//i,
        /^第?\(?\d+\s*\/\s*\d+\)?页$/,
        /^👉.*$/,
        /^\s*[（(【\[]?\s*(飘天文学|笔趣阁)\s*[)）】\]]?\s*$/
    ];

    function isAd(line) {
        var t = line.replace(/[\s\u3000]+/g, ' ').trim();
        if (!t) return true;
        for (var i = 0; i < AD_RE.length; i++) {
            if (AD_RE[i].test(t)) return true;
        }
        if (t.indexOf('http://') >= 0 || t.indexOf('https://') >= 0 || t.indexOf('www.') >= 0) {
            var cn = 0;
            for (var j = 0; j < t.length; j++) {
                var c = t.charCodeAt(j);
                if (c >= 0x4e00 && c <= 0x9fff) cn++;
            }
            if (cn < 8) return true;
        }
        return false;
    }

    function html2text(s) {
        s = s.replace(/<script[\s\S]*?<\/script>/gi, '');
        s = s.replace(/<style[\s\S]*?<\/style>/gi, '');
        s = s.replace(/<br\s*\/?>/gi, '\n');
        s = s.replace(/<\/p>|<\/div>|<\/li>/gi, '\n');
        s = s.replace(/<[^>]+>/g, '');
        return unescapeHtml(s);
    }

    function unescapeHtml(s) {
        return s.replace(/&nbsp;/g, ' ')
                .replace(/&lt;/g, '<')
                .replace(/&gt;/g, '>')
                .replace(/&quot;/g, '"')
                .replace(/&#39;/g, "'")
                .replace(/&amp;/g, '&')
                .replace(/&#(\d+);/g, function (m, d) { return String.fromCharCode(parseInt(d, 10)); });
    }

    /** 把一段 HTML 变成纯文本单行（用于简介这类短字段） */
    function liteText(h) {
        if (!h) return '';
        var t = String(h).replace(/<[^>]+>/g, ' ');
        t = unescapeHtml(t).replace(/\s+/g, ' ').trim();
        return t;
    }

    // 行内广告：正文段落里嵌着的推广网址/站名，把那一小段抠掉而不是整行丢
    var INLINE_AD_RE = [
        /https?:\/\/[\w.-]+\.[a-z]{2,}[^\s\u4e00-\u9fff]*/gi,
        /(?:请记住|记住)本书[^。\n]{0,30}/g,
        /本书首发[^。\n]{0,20}/g,
        /手机版阅读网址[:：]?[^\s。]*/g,
        /最新网址[:：]?[^\s。]*/g,
        /无弹窗[^。\n]{0,20}/g,
        /[（(【\[]?www\.[\w.-]+\.[a-z]{2,}[)）】\]]?/gi
    ];
    function stripInlineAd(s) {
        var t = s;
        for (var i = 0; i < INLINE_AD_RE.length; i++) {
            t = t.replace(INLINE_AD_RE[i], '');
        }
        return t.replace(/\s{2,}/g, ' ').trim();
    }

    function cleanLines(raw, title) {
        var out = [], lines = raw.split('\n');
        var tt = title ? title.replace(/\s+/g, '') : '';
        for (var i = 0; i < lines.length; i++) {
            var t = lines[i].replace(/\u3000/g, ' ').replace(/\s+/g, ' ').trim();
            t = stripInlineAd(t);
            if (!t || isAd(t)) continue;
            // 正文第一行常常是重复的章节名，掐掉
            if (tt && i < 3 && t.replace(/\s+/g, '') === tt) continue;
            out.push(t);
        }
        return out;
    }

    // 站内拼音替换乱码：春秋 → chūn秋、日 → rì
    var PY_FIX = {
        'chūn': '春', 'xià': '夏', 'qiū': '秋', 'dōng': '冬',
        'rì': '日', 'yuè': '月', 'xīng': '星', 'yún': '云',
        'xìng': '性', 'mìng': '命', 'shēn': '身', 'xīn': '心',
        'shén': '神', 'mó': '魔', 'dào': '道', 'xiān': '仙',
        'gǔ': '蛊', 'shī': '师', 'zūn': '尊', 'zhàn': '战',
        'tiān': '天', 'dì': '地', 'rén': '人', 'lóng': '龙',
        'hǔ': '虎', 'fēng': '风', 'yǔ': '雨', 'léi': '雷',
        'diàn': '电', 'guāng': '光', 'àn': '暗', 'huǒ': '火',
        'shuǐ': '水', 'mù': '木', 'jīn': '金', 'tǔ': '土',
        'lì': '力', 'qì': '气', 'xuè': '血', 'gǔ': '骨'
    };
    function fixMojibake(s) {
        return s.replace(/([a-züāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]{1,8})(?=[\u4e00-\u9fff])/g,
            function (m, w) { return PY_FIX[w] || w; });
    }

    // ══════════════════════════════════════════════════════════════
    // 配置驱动的书源引擎
    // ══════════════════════════════════════════════════════════════
    //
    // 为什么要有这一层：
    //   上面那些 SOURCES.xxx 每个源都手写一套正则，加一个源就要写一坨 JS，
    //   源站一改版就得动代码。这套引擎把"怎么抓"抽成 JSON 规则，
    //   加源只是往 RULE_SOURCES 里贴一段配置，不用改任何代码。
    //
    // 规则能力（够覆盖国内绝大多数小说站）：
    //   请求：GET / POST、自定义 header、编码转换
    //   提取：CSS 选择器（走 DOMParser）+ 属性/文本、正则兜底
    //   字段：列表项里取 名字/链接/作者/封面/分类/最新章节
    //   分页：目录翻页（{p} 占位）、正文翻页（跟随"下一章"链接）
    //
    // 解析全程不 eval、不依赖页面 DOM，拿到的 HTML 在内存里解析。

    var ruleParserDoc = null;

    /** 拿一个可复用的 DOMParser 文档容器（每次解析完会被覆盖，别跨次持有引用） */
    function parseHTML(html) {
        try {
            if (!ruleParserDoc) ruleParserDoc = new DOMParser();
            return ruleParserDoc.parseFromString(String(html || ''), 'text/html');
        } catch (e) {
            return null;
        }
    }

    /** 把 URL 片段拼成绝对地址 */
    function absURL(href, host) {
        if (!href) return '';
        var h = String(href).trim();
        if (/^https?:\/\//i.test(h)) return h;
        if (h.indexOf('//') === 0) return 'https:' + h;
        if (h.charAt(0) === '/') return host + h;
        return host + '/' + h;
    }

    // ── 取值器：规则里一个字段可以写成几种简单形态 ──
    //   "@href"      取属性
    //   "@text"      取纯文本
    //   "@html"      取内层 HTML
    //   普通字符串    当作属性名取（"title" / "data-src"）
    //   正则字符串    "/xxx/i" 这种写法，在后面单独处理
    function pickFrom(node, spec) {
        if (!node || spec === undefined || spec === null) return '';
        if (typeof spec !== 'string') return '';
        if (spec === '@text') return (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (spec === '@html') return node.innerHTML || '';
        if (spec === '@href' || spec.charAt(0) === '@') {
            return node.getAttribute(spec.slice(1)) || '';
        }
        return node.getAttribute(spec) || '';
    }

    /** 在节点上按「选择器 + 取值」拿一个字段 */
    function queryField(node, selector, spec) {
        if (!node || !selector) return '';
        var t = null;
        try { t = node.querySelector(selector); } catch (e) { t = null; }
        if (!t) return '';
        return pickFrom(t, spec || '@text');
    }

    /** 用正则从整段 HTML 里兜底取一个值（选择器抓不到时用） */
    function regexField(html, pattern, group) {
        if (!pattern) return '';
        try {
            var re = new RegExp(pattern, 'i');
            var m = re.exec(String(html || ''));
            if (!m) return '';
            var g = (group === undefined || group === null) ? 1 : group;
            return m[g] === undefined ? '' : String(m[g]);
        } catch (e) {
            return '';
        }
    }

    /**
     * 按「一条列表规则」把整页解析成条目数组。
     * cfg = { list, name, url, author, cover, cat, lastChapter, intro, skip }
     */
    function parseList(html, cfg, src) {
        var out = [];
        if (!cfg || !cfg.list) return out;
        var doc = parseHTML(html);
        if (!doc) return out;

        var nodes = [];
        try { nodes = doc.querySelectorAll(cfg.list); } catch (e) { nodes = []; }
        if (!nodes || !nodes.length) return out;

        var seen = {};
        var limit = cfg.limit || 60;
        for (var i = 0; i < nodes.length && out.length < limit; i++) {
            var n = nodes[i];

            var name = queryField(n, cfg.name || 'a', '@text');
            if (!name) continue;
            name = unescapeHtml(name).replace(/\s+/g, ' ').trim();
            if (cfg.skip && new RegExp(cfg.skip).test(name)) continue;

            var href = queryField(n, cfg.linkSelector || cfg.url || 'a', '@href');
            if (!href) continue;
            var full = absURL(href, src.host);
            if (seen[full]) continue;
            seen[full] = 1;

            var cover = '';
            if (cfg.cover) {
                cover = queryField(n, cfg.cover, '@data-original') ||
                        queryField(n, cfg.cover, '@data-src') ||
                        queryField(n, cfg.cover, '@src');
                if (!cover) cover = queryField(n, cfg.cover, 'src');
                // 有些站（bqg.info）封面不放在 <img src> 里，
                // 而是给元素一个 background-image:url(...)，只能从 style 里挖。
                if (!cover && cfg.coverBg) {
                    var node = null;
                    try { node = n.querySelector(cfg.cover); } catch (e) { node = null; }
                    if (node) {
                        var st = node.getAttribute('style') || '';
                        var m = st.match(/url\(\s*['"]?([^'")]+)['"]?\s*\)/i);
                        if (m) cover = m[1];
                    }
                }
                cover = absURL(cover, src.host);
            }

            var author = cfg.author ? unescapeHtml(queryField(n, cfg.author, '@text')) : '';
            author = author.replace(/^作\s*者[：:]\s*/, '').trim();

            out.push({
                url: full,
                name: name,
                author: author,
                cover: cover,
                cat: cfg.cat ? queryField(n, cfg.cat, '@text').trim() : (cfg.catText || ''),
                lastChapter: cfg.lastChapter ? queryField(n, cfg.lastChapter, '@text').trim() : '',
                intro: cfg.intro ? liteText(queryField(n, cfg.intro, '@html')) : '',
                source: src.key,
                sourceName: src.name
            });
        }
        return out;
    }

    /** 按字段规则解析详情页 */
    function parseDetail(html, cfg, url) {
        var doc = parseHTML(html);
        var r = cfg || {};
        var pick = function (sel, spec) {
            if (!sel) return '';
            if (doc) {
                var v = queryField(doc, sel, spec || '@text');
                if (v) return v;
            }
            return '';
        };
        var out = {
            name: unescapeHtml(pick(r.name, '@text')).trim(),
            author: liteText(pick(r.author)).replace(/^作\s*者[：:]\s*/, '').trim(),
            cover: absURL(pick(r.cover, '@content') || pick(r.cover, '@data-original') ||
                          pick(r.cover, '@src'), ''),
            intro: liteText(pick(r.intro, '@html') || pick(r.intro, '@content')),
            status: liteText(pick(r.status)),
            cat: liteText(pick(r.cat)) || (r.catText || '')
        };
        // 选择器没抓到的字段，用正则兜底
        if (!out.name) out.name = unescapeHtml(regexField(html, r.nameRe || '<h1[^>]*>([^<]+)'));
        if (!out.author) out.author = unescapeHtml(regexField(html, r.authorRe));
        if (!out.intro) out.intro = unescapeHtml(regexField(html, r.introRe)).substring(0, 500);
        if (!out.cover) out.cover = absURL(regexField(html, r.coverRe, 1), '');
        if (r.cleanIntro) {
            try { out.intro = out.intro.replace(new RegExp(r.cleanIntro, 'g'), '').trim(); } catch (e) {}
        }
        out.intro = String(out.intro || '').substring(0, 500);
        return out;
    }

    /** 按规则解析目录页 */
    function parseToc(html, cfg, host) {
        var out = [], seen = {};
        var doc = parseHTML(html);
        var sel = cfg && cfg.list;
        if (!doc || !sel) return out;

        var nodes = [];
        try { nodes = doc.querySelectorAll(sel); } catch (e) { nodes = []; }
        var titleSpec = cfg.title || '@text';
        for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            var href = pickFrom(n, cfg.url || '@href');
            if (!href) continue;
            var full = absURL(href, host);
            if (seen[full]) continue;
            seen[full] = 1;
            var title = unescapeHtml(pickFrom(n, titleSpec) || n.textContent || '')
                .replace(/\s+/g, ' ').trim();
            if (!title) continue;
            if (cfg.skip && new RegExp(cfg.skip).test(title)) continue;
            out.push({ title: title, url: full });
        }
        return out;
    }

    /** 按规则从正文页抽出段落（返回行数组） */
    function parseContent(html, cfg) {
        if (!cfg) return [];
        var raw = '';
        if (cfg.body) {
            var doc = parseHTML(html);
            if (doc) {
                var node = null;
                try { node = doc.querySelector(cfg.body); } catch (e) { node = null; }
                if (node) raw = node.innerHTML || node.textContent || '';
            }
            if (!raw) raw = regexField(html, cfg.bodyRe, 1);
        }
        if (!raw && cfg.bodyRe) raw = regexField(html, cfg.bodyRe, 1);
        if (!raw) return [];
        // 先保住换行，再转纯文本
        var t = String(raw)
            .replace(/<script[\s\S]*?<\/script>/gi, '')
            .replace(/<style[\s\S]*?<\/style>/gi, '')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/p>|<\/div>/gi, '\n');
        t = html2text(t);
        var lines = cleanLines(t);
        if (cfg.dropRe) {
            try {
                var dr = new RegExp(cfg.dropRe);
                lines = lines.filter(function (l) { return !dr.test(l); });
            } catch (e) {}
        }
        return lines;
    }

    // ── 规则型书源工厂：把一段 JSON 配置变成标准 source 对象 ──
    function makeRuleSource(rule) {
        var src = {
            key: rule.key,
            name: rule.name,
            host: (rule.host || '').replace(/\/+$/, ''),
            canSearch: rule.search ? true : false,
            rule: rule
        };

        var hdr = rule.headers || {};
        var UA = rule.ua || '';
        function referer(u) { return rule.referer || u || (src.host + '/'); }

        // 统一出口：有 UA 就走 UA 版，没有就走默认版
        function get(url, ref) {
            return UA ? httpUaP(url, UA, ref, 1) : httpP(url, ref);
        }
        function post(url, data, ref) {
            return UA ? httpPostUaP(url, data, UA, ref, 1) : httpPostP(url, data, ref);
        }

        src.search = function (kw) {
            var sc = rule.search;
            if (!sc) return Promise.resolve([]);
            var url = sc.url
                .replace(/\{kw\}/g, encodeURIComponent(kw))
                .replace(/\{kwRaw\}/g, kw);
            var full = /^https?:\/\//.test(url) ? url : src.host + url;
            var req = (sc.method || 'GET').toUpperCase() === 'POST'
                ? post(full, (sc.body || 'kw={kw}').replace(/\{kw\}/g, encodeURIComponent(kw)), referer(full))
                : get(full, referer(full));
            return req.then(function (s) {
                if (sc.noResultRe && new RegExp(sc.noResultRe).test(s)) return [];
                return parseList(s, sc, src);
            });
        };

        src.detail = function (url) {
            if (!rule.detail) return Promise.resolve({});
            return get(url, referer(url)).then(function (s) {
                return parseDetail(s, rule.detail, url);
            });
        };

        src.toc = function (url, onProgress) {
            var tc = rule.toc;
            if (!tc) return Promise.resolve([]);
            var first = tc.url
                ? absURL(tc.url.replace(/\{id\}/g, (url.match(rule.idRe ? new RegExp(rule.idRe) : /\/(\d+)/) || [])[1] || ''), src.host)
                : url;

            // 没有分页规则：单页搞定
            if (!tc.page) {
                return get(first, referer(url)).then(function (s) {
                    return parseToc(s, tc, src.host);
                });
            }

            // 有分页：按 {p} 递增翻，某页没新章节就停
            var all = [], seen = {};
            var maxPage = tc.maxPage || 30;
            var pageUrlTpl = tc.page;   // 例如 "/book/{id}/index_{p}.html"

            function grabPage(p) {
                var u = absURL(pageUrlTpl
                    .replace(/\{id\}/g, (url.match(rule.idRe ? new RegExp(rule.idRe) : /\/(\d+)/) || [])[1] || '')
                    .replace(/\{p\}/g, p), src.host);
                return get(u, referer(first)).then(function (s) {
                    var got = parseToc(s, tc, src.host);
                    var fresh = 0;
                    for (var i = 0; i < got.length; i++) {
                        if (seen[got[i].url]) continue;
                        seen[got[i].url] = 1;
                        all.push(got[i]);
                        fresh++;
                    }
                    if (onProgress) onProgress(p, all.length);
                    if (!fresh || p >= maxPage) return;
                    return grabPage(p + 1);
                }).catch(function () {});
            }

            return get(first, referer(url)).then(function (s) {
                var got = parseToc(s, tc, src.host);
                for (var i = 0; i < got.length; i++) {
                    if (seen[got[i].url]) continue;
                    seen[got[i].url] = 1;
                    all.push(got[i]);
                }
                return grabPage(2).then(function () { return all; });
            }).catch(function () { return all; });
        };

        src.content = function (url, page, acc) {
            var cc = rule.content;
            if (!cc) return Promise.resolve([]);
            page = page || 1;
            acc = acc || [];

            return get(url, referer(url)).then(function (s) {
                var lines = parseContent(s, cc);
                acc = acc.concat(lines);
                if (!cc.next || page >= (cc.maxPage || 12) || !lines.length) return acc;
                // 跟随「下一章/下一页」链接
                var nxt = '';
                if (cc.nextSel) {
                    var doc = parseHTML(s);
                    if (doc) {
                        var a = null;
                        try { a = doc.querySelector(cc.nextSel); } catch (e) {}
                        if (a) nxt = a.getAttribute('href') || '';
                    }
                }
                if (!nxt) nxt = regexField(s, cc.next, 1);
                if (!nxt) return acc;
                var full = absURL(nxt, src.host);
                if (cc.nextMustRe && !new RegExp(cc.nextMustRe).test(full)) return acc;
                var seenFlag = cc.seen = cc.seen || {};
                if (seenFlag[full]) return acc;
                seenFlag[full] = 1;
                return src.content(full, page + 1, acc);
            }).catch(function () { return acc; });
        };

        return src;
    }

    // ── 规则文件：加书源只往这里贴配置 ──
    // 字段说明见 makeRuleSource 上方注释；下面这个示例源留作模板，
    // 换成真实可用的站只要改 URL 和选择器。
    var RULE_SOURCES = [

        // ── 演示源：笔趣阁 bpshu.cc ──
        // 这个站和上面硬编码的 SOURCES.bqg 是同一个站，
        // 故意用规则写一遍，用来证明"规则写出来的效果跟手写正则一致"。
        // key 不同所以两个源并存，互不影响。
        {
            key: 'bqg2',
            name: '笔趣阁·规则',
            host: 'https://www.bpshu.cc',
            type: 'html',

            // 搜索：GET /search.php?q=关键词
            search: {
                url: '/search.php?q={kw}',
                list: 'dl',
                name: 'dd h3 a',
                linkSelector: 'dd h3 a',
                author: 'dd.book_other',
                cover: 'dt img',
                cat: 'dd h3 a',
                lastChapter: 'dd.book_other:last-child a',
                skip: '^\[?(公告|通知|说明)'
            },

            // 详情：og 元标签最稳，选择器取不到再用正则兜底
            detail: {
                name: 'meta[property="og:novel:book_name"]',
                nameRe: '<h1[^>]*>([^<]+)</h1>',
                author: 'meta[property="og:novel:author"]',
                authorRe: 'og:novel:author"\\s+content="([^"]+)"',
                cover: 'meta[property="og:image"]',
                coverRe: 'og:image"\\s+content="([^"]+)"',
                intro: 'meta[name="description"]',
                introRe: 'name="description" content="([^"]*)"',
                status: 'meta[property="og:novel:status"]',
                catText: '玄幻',
                cleanIntro: '^.*?目录最新章节由网友提供[，,]?|笔趣阁小说网.*$'
            },

            // 目录：第一页在详情页，后续 index_2.html、index_3.html …
            toc: {
                list: '.book_list li a',
                title: '@text',
                page: '/{id}/index_{p}.html',
                maxPage: 30,
                skip: '^(上一页|下一页|首页|末页)$'
            },

            // 正文：在 <article> 里，多页跟随 id="next1"
            content: {
                body: 'article',
                bodyRe: '<article[^>]*>([\\s\\S]*?)</article>',
                nextSel: '#next1',
                next: 'id="next1"[^>]*href="([^"]+)"',
                nextMustRe: '_\\d+\\.html$',
                maxPage: 12
            }
        },

        // ── 笔趣阁 info ──
        // 实测全链路可用（搜索命中 34 条 / 目录 224 章 / 正文 3000+ 字）。
        // 这个站的正文在 #booktxt 里，用 <p> 分段，所以 body 取 #booktxt 就能直接
        // 吃到段落结构；广告行靠 filterRe 剔掉。
        {
            key: 'bqgi',
            name: '笔趣阁info',
            host: 'https://www.bqg.info',
            type: 'html',

            search: {
                url: '/search/?searchkey={kw}',
                // 每条结果在 .book-coverlist 里：h4 > a 是书名+链接，
                // 封面藏在 a.thumbnail 的 background-image 里
                list: '.book-coverlist',
                name: 'h4 a',
                linkSelector: 'h4 a',
                cover: 'a.thumbnail',
                coverBg: true,
                skip: '^\[?(公告|通知)'
            },

            detail: {
                name: 'meta[property="og:novel:book_name"]',
                author: 'meta[property="og:novel:author"]',
                cover: 'meta[property="og:image"]',
                intro: 'meta[property="og:description"]',
                status: 'meta[property="og:novel:status"]'
            },

            toc: {
                list: '.panel-chapterlist dd a',
                title: '@text'
            },

            content: {
                body: '#booktxt',
                bodyRe: '<div[^>]*id="booktxt"[^>]*>([\\s\\S]*?)</div>',
                dropRe: '笔趣阁信息|bqg\\.info'
            }
        }
    ];

    /** 注册一批规则源（内部用） */
    function registerRuleSources(list) {
        for (var i = 0; list && i < list.length; i++) {
            var r = list[i];
            if (!r || !r.key || SOURCES[r.key]) continue;
            try {
                SOURCES[r.key] = makeRuleSource(r);
                if (SRC_RANK[r.key] === undefined) SRC_RANK[r.key] = 8;
            } catch (e) { /* 单条配置写错不影响其它源 */ }
        }
    }

    // ─────────── 源定义 ───────────
    var SOURCES = {};

    // 源权重（数字小的排前面）：收录完整、正文干净、限速宽松的站靠前
    var SRC_RANK = { wk8: 0, gd: 1, bl: 2, bqs: 3, ln: 4, qb5: 5, bqg: 6, pt: 7 };

    // 源 1：笔趣阁 ibiquge.cc
    SOURCES.bqg = {
        key: 'bqg',
        name: '笔趣阁',
        host: 'https://www.bpshu.cc',
        canSearch: true,

        search: function (kw) {
            var self = this;
            return httpQuick(self.host + '/search.php?q=' + encodeURIComponent(kw), self.host + '/')
                .then(function (s) {
                    var out = [], re = /<dd><h3><a href="(\/\d+\/)"[^>]*>(?:\[([^\]]*)\])?([^<]+)<\/a>/g, m;
                    while ((m = re.exec(s))) {
                        out.push({
                            url: self.host + m[1],
                            name: m[3].replace(/\s+/g, ' ').trim(),
                            cat: (m[2] || '').trim(),
                            source: self.key,
                            sourceName: self.name
                        });
                    }
                    return out;
                });
        },

        detail: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var pick = function (re) { var m = s.match(re); return m ? m[1].trim() : ''; };
                var intro = unescapeHtml(pick(/<meta name="description" content="([^"]*)"/));
                intro = intro.replace(/^.*?目录最新章节由网友提供[，,]?/, '')
                             .replace(/笔趣阁小说网.*$/, '')
                             .trim();
                var cover = pick(/og:image"\s+content="([^"]+)"/) ||
                            pick(/<img src="(\/images\/[^"]+)"/);
                if (cover && cover.indexOf('//') === 0) cover = 'https:' + cover;
                else if (cover && cover.indexOf('/') === 0) cover = self.host + cover;
                return {
                    name: pick(/og:novel:book_name"\s+content="([^"]+)"/) || pick(/<h1[^>]*>([^<]+)/),
                    author: pick(/og:novel:author"\s+content="([^"]+)"/),
                    status: pick(/og:novel:status"\s+content="([^"]+)"/),
                    cover: cover,
                    intro: intro.substring(0, 300)
                };
            });
        },

        // 目录分 24 页，每页 113 章，且页面顶部「最新章节」区块会污染结果
        toc: function (url, onProgress) {
            var self = this, base = url.replace(/\/+$/, '');
            var chapters = [], seen = {};

            function grab(s) {
                var i = s.indexOf('class="book_list');
                var block = i >= 0 ? s.substring(i) : s;
                var k = block.indexOf('class="pages"');
                if (k > 0) block = block.substring(0, k);
                var out = [], re = /<a href="(\/\d+\/(\d+)\.html)"[^>]*>([^<]{1,80})<\/a>/g, m;
                while ((m = re.exec(block))) {
                    out.push({ href: m[1], n: parseInt(m[2], 10), title: m[3].trim() });
                }
                return out;
            }

            return httpP(base + '/', self.host + '/').then(function (s0) {
                var items = grab(s0);
                var seenHref = {};
                for (var k = 0; k < items.length; k++) seenHref[items[k].href] = 1;

                // 分页里有个「末页」链接 index_99999.html，不能拿它当页数上限。
                // 顺序往下翻，某页没带来新章节就停。
                var MAX_PAGES = 200;

                function fetchPage(page) {
                    if (page > MAX_PAGES) return Promise.resolve();
                    return httpP(base + '/index_' + page + '.html', base + '/')
                        .then(function (s) {
                            var got = grab(s), fresh = 0;
                            for (var i = 0; i < got.length; i++) {
                                if (!seenHref[got[i].href]) {
                                    seenHref[got[i].href] = 1;
                                    items.push(got[i]);
                                    fresh++;
                                }
                            }
                            if (onProgress) onProgress(page, items.length);
                            if (fresh === 0) return;   // 到底了
                            return fetchPage(page + 1);
                        })
                        .catch(function () { /* 单页失败就收工，不把已拿到的丢掉 */ });
                }

                return fetchPage(2).then(function () {
                    for (var i = 0; i < items.length; i++) {
                        var it = items[i];
                        if (seen[it.href]) continue;
                        seen[it.href] = 1;
                        chapters.push({ url: self.host + it.href, title: it.title, n: it.n });
                    }
                    chapters.sort(function (a, b) { return a.n - b.n; });
                    return chapters;
                });
            });
        },

        // 排行榜：首页推荐用真实数据，不写死书名
        // /top/ 全榜、/full/ 完本、/listN/ 分类
        rank: function (path) {
            var self = this;
            var url = self.host + (path || '/top/');
            return httpP(url, self.host + '/').then(function (s) {
                var out = [];
                // 只取 box hot 区块，页面其它地方的书籍链接不要
                var i = s.indexOf('class="box hot');
                var block = i >= 0 ? s.substring(i) : s;
                var stop = block.indexOf('class="pages"');
                if (stop > 0) block = block.substring(0, stop);

                var re = /<dl>([\s\S]*?)<\/dl>/g, m;
                while ((m = re.exec(block))) {
                    var d = m[1];
                    var href = (d.match(/<dd><h3>\s*<a href="(\/\d+\/)"/) || [])[1];
                    if (!href) continue;
                    var nameM = d.match(/<dd><h3>\s*<a href="\/\d+\/"[^>]*>(?:\[([^\]]*)\])?([^<]+)<\/a>/);
                    var authorM = d.match(/作者：<span><a[^>]*>([^<]+)<\/a>/);
                    var statusM = d.match(/状态：([^<\s]{1,10})/);
                    var coverM = d.match(/<img src="(\/images\/[^"]+)"/);
                    var lastM = d.match(/最新章节：<a href="[^"]*"\s*>([^<]*)<\/a>/);
                    out.push({
                        url: self.host + href,
                        name: nameM ? nameM[2].trim() : '',
                        cat: nameM && nameM[1] ? nameM[1].trim() : '',
                        author: authorM ? authorM[1].trim() : '',
                        status: statusM ? statusM[1] : '',
                        cover: coverM ? self.host + coverM[1] : '',
                        lastChapter: lastM ? lastM[1].trim() : '',
                        source: self.key,
                        sourceName: self.name
                    });
                }
                return out;
            });
        },

        // 正文分 3 页，跟 id="next1" 走，直到 URL 不带 _N
        content: function (url) {
            var self = this, pages = [], seen = {};

            function step(cur, depth) {
                if (depth > 12 || seen[cur]) return Promise.resolve();
                seen[cur] = 1;
                return httpP(cur, self.host + '/').then(function (s) {
                    var m = s.match(/<article[^>]*>([\s\S]*?)<\/article>/);
                    if (!m) return;
                    pages.push(html2text(m[1]));
                    var nx = s.match(/id="next1"[^>]*href="([^"]+)"/);
                    if (!nx) return;
                    var nxt = nx[1];
                    if (!/_\d+\.html$/.test(nxt)) return;
                    var full = nxt.charAt(0) === '/' ? self.host + nxt : nxt;
                    return step(full, depth + 1);
                });
            }
            return step(url, 0).then(function () {
                return cleanLines(pages.join('\n'));
            });
        }
    };

    // 源 2：飘天文学 ptwxz.net


    // ───────────────────────── 源：鬼吹灯包 gdbzkz ─────────────────────────
    // 这个源是专门收「全集/合集」的站：鬼吹灯全集在这一页里
    // 1506 章、八卷齐全（精绝古城/龙岭迷窟/云南虫谷/昆仑神宫/黄皮子坟/
    // 南海归墟/怒晴湘西/巫峡棺山），还带谜踪之国、贼猫、牧野诡事等。
    // 搜索走 s.php，目录一次全给（不用翻页），正文在 #content.showtxt。
    SOURCES.gd = {
        key: 'gd',
        name: '鬼吹灯包',
        host: 'http://www.gdbzkz.la',   // 原 .org 已 301 到 .la（站点改域名）
        // 正文域名和站域名不同（.la），单独记一份
        cdn: 'http://www.gdbzkz.la',
        canSearch: true,

        search: function (kw) {
            var self = this;
            return httpQuick(self.host + '/s.php?ie=utf-8&q=' + encodeURIComponent(kw), self.host + '/')
                .then(function (s) {
                    var out = [], seen = {};
                    var re = /<div class="bookbox">([\s\S]*?)(?=<div class="bookbox">|$)/g, m;
                    while ((m = re.exec(s))) {
                        var box = m[1];
                        var a = box.match(/<h4 class="bookname"><a href="([^"]+)"[^>]*>([^<]+)<\/a>/);
                        if (!a) continue;
                        var url = a[1].indexOf('http') === 0 ? a[1] : self.host + a[1];
                        if (seen[url]) continue;
                        seen[url] = 1;
                        var au = box.match(/<div class="author">作者：([^<]*)<\/div>/);
                        var ct = box.match(/<div class="cat">分类：([^<]*)<\/div>/);
                        var up = box.match(/<div class="update">[\s\S]*?<a href="[^"]*">([^<]*)<\/a>/);
                        out.push({
                            url: url,
                            name: unescapeHtml(a[2]).trim(),
                            author: (/^鬼吹灯(?:II|Ⅲ|III)?$/i.test(unescapeHtml(a[2]).trim()) ? '天下霸唱' : (au ? unescapeHtml(au[1]).trim() : '')),
                            cat: ct ? unescapeHtml(ct[1]).trim() : '',
                            intro: '',
                            last: up ? unescapeHtml(up[1]).trim() : '',
                            source: self.key,
                            sourceName: self.name
                        });
                    }
                    return out;
                });
        },

        detail: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var pick = function (re) { var m = s.match(re); return m ? m[1] : ''; };
                var name = unescapeHtml(pick(/<title>([^<]*)<\/title>/) || '').split(/[-_]/)[0].trim();
                var im = s.match(/class="intro"[^>]*>([\s\S]*?)<\/div>/);
                var intro = im ? liteText(im[1]) : '';
                if (!intro) {
                    var em = s.match(/name="description"\s+content="([^"]*)"/);
                    if (em) intro = unescapeHtml(em[1]);
                }
                var au = s.match(/作\s*者[：:]\s*([^<\r\n]{2,20})/);
                return {
                    name: name,
                    author: au ? unescapeHtml(au[1]).trim() : '',
                    cover: '',
                    intro: intro.replace(/无弹窗.*$/, '').trim(),
                    status: /完结|全集/.test(name) ? '完结' : '',
                    cat: ''
                };
            });
        },

        // 目录：整本一次性列出（含卷名），直接抓全
        toc: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var out = [], seen = {};
                var re = /<dd><a\s+href\s*=\s*"([^"]+)"[^>]*>([^<]+)<\/a><\/dd>/g, m;
                while ((m = re.exec(s))) {
                    var u = m[1];
                    if (u.indexOf('http') !== 0) {
                        u = (u.charAt(0) === '/' ? self.cdn : self.cdn + '/') + u;
                    }
                    u = u.replace(self.host, self.cdn);
                    if (seen[u]) continue;
                    seen[u] = 1;
                    out.push({
                        title: unescapeHtml(m[2]).replace(/\s+/g, ' ').trim(),
                        url: u
                    });
                }
                return out;
            });
        },

        content: function (url) {
            var self = this;
            return httpP(url, self.cdn + '/').then(function (s) {
                var m = s.match(/<div\s+id="content"[^>]*>([\s\S]*?)<\/div>/);
                if (!m) return [];
                var t = m[1].replace(/<script[\s\S]*?<\/script>/gi, '');
                t = t.replace(/<br\s*\/?>/gi, '\n');
                t = t.replace(/<\/p>/gi, '\n');
                // 这站的段落分隔就是 4 个 &nbsp;，没换行标签，先转成换行
                t = t.replace(/(?:&nbsp;){2,}/gi, '\n');
                t = t.replace(/(?:\u00a0){2,}/g, '\n');
                var txt = html2text(t);
                var h1 = s.match(/<h1[^>]*>([^<]*)<\/h1>/);
                var title = h1 ? unescapeHtml(h1[1]).trim() : '';
                return cleanLines(txt, title);
            });
        }
    };

    // ───────────────────────── 源：全本小说网 qb5 ─────────────────────────
    // 这个源的价值：老牌经典收录完整（鬼吹灯 822 章全文、作者是正主），
    // 结构极简，正文干净。限速宽松，下载快。
    SOURCES.qb5 = {
        key: 'qb5',
        name: '全本小说',
        host: 'https://www.qb5.io',
        canSearch: true,

        search: function (kw) {
            var self = this;
            return httpQuick(self.host + '/?c=xs&a=sou&q=' + encodeURIComponent(kw) + '&page=1', self.host + '/')
                .then(function (s) {
                    var out = [];
                    var hot = s.match(/<dl class="hot">([\s\S]*?)<\/dl>/);
                    if (!hot) return out;
                    var re = /<h4><a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g, m;
                    while ((m = re.exec(hot[1]))) {
                        var ddr = new RegExp('<dd>(?:(?!<\\/dd>)[\\s\\S])*?' +
                            m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                        var dd = hot[1].match(ddr);
                        var au = dd ? (dd[0].match(/作者:\s*<span>([^<]*)<\/span>/) || [])[1] : '';
                        var it = dd ? (dd[0].match(/<p>([^<]{10,})<\/p>/) || [])[1] : '';
                        out.push({
                            url: self.host + '/' + m[1],
                            name: unescapeHtml(m[2]).replace(/\s+/g, ' ').trim(),
                            author: unescapeHtml(au || '').trim(),
                            intro: liteText(it || ''),
                            cat: '',
                            source: self.key,
                            sourceName: self.name
                        });
                    }
                    return out;
                });
        },

        detail: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var pick = function (re) { var m = s.match(re); return m ? m[1].trim() : ''; };
                var h1 = unescapeHtml(pick(/<h1[^>]*>([^<]*)<\/h1>/));
                var meta = pick(/作者:([^<]{0,40})/);
                var author = meta.split(/[,，]/)[0].trim();
                var intro = '';
                var dm = s.match(/class="description[^"]*"[^>]*>([\s\S]*?)<\/div>/);
                if (dm) intro = liteText(dm[1]);
                if (!intro) {
                    var em = s.match(/name="description"\s+content="([^"]*)"/);
                    if (em) intro = unescapeHtml(em[1]);
                }
                return {
                    name: h1, author: author, cover: '',
                    intro: intro.length > 400 ? intro.substring(0, 400) + '…' : intro,
                    status: /完结/.test(s) ? '完结' : '',
                    cat: '灵异悬疑'
                };
            });
        },

        // 目录：这站的「展开完整列表」是 AJAX，但章节号是连续的 du-1..du-N，
        // 所以直接拿目录页的最新章号，反推总数按编号遍历，不依赖那个接口。
        toc: function (url) {
            var self = this;
            var bookId = (url.match(/\/(xs-\d+)/) || [])[1];
            if (!bookId) return Promise.reject(new Error('书号解析失败'));
            var tocUrl = self.host + '/' + bookId + '/';
            return httpP(tocUrl, self.host + '/' + bookId + '.html').then(function (s) {
                // 目录页的最后一章决定总章数
                var nums = [], re = /\/du-(\d+)\.html/g, m;
                while ((m = re.exec(s))) nums.push(parseInt(m[1], 10));
                var maxN = 0;
                for (var i = 0; i < nums.length; i++) if (nums[i] > maxN) maxN = nums[i];
                if (!maxN) return [];

                // 已知的章节标题表（页面里能拿到的先建起来）
                var known = {};
                var re2 = /<a href="[^"]*?du-(\d+)\.html"[^>]*>([^<]+)<\/a>/g, m2;
                while ((m2 = re2.exec(s))) known[m2[1]] = unescapeHtml(m2[2]).replace(/\s+/g, ' ').trim();

                var list = [];
                for (var n = 1; n <= maxN; n++) {
                    list.push({
                        title: known[String(n)] || ('第 ' + n + ' 章'),
                        url: self.host + '/' + bookId + '/du-' + n + '.html'
                    });
                }
                return list;
            });
        },

        content: function (url) {
            var self = this;
            var go = function (cur, depth, acc) {
                if (depth > 6) return Promise.resolve(acc);
                return httpP(cur, self.host + '/').then(function (s) {
                    var m = s.match(/<div[^>]*id="content"[^>]*>([\s\S]*?)<\/div>/);
                    var body = m ? html2text(m[1]) : '';
                    // 去掉正文开头重复的章节名
                    var t = s.match(/<h1[^>]*>([^<]*)<\/h1>/);
                    var title = t ? unescapeHtml(t[1]).trim() : '';
                    var lines = cleanLines(body, title);

                    // 这站导航写的是「上一页 / 下一页」，不是「上一章 / 下一章」，
                    // 原来只匹配「下一[章节]」，永远匹配不到，所以正文只出第一页。
                    var nx = s.match(/<a[^>]*href="([^"]*du-\d+\.html)"[^>]*>\s*下一[章节页]?\s*<\/a>/);
                    if (!nx) return Promise.resolve(acc.concat(lines));
                    var nextUrl = nx[1].indexOf('http') === 0 ? nx[1] : self.host + nx[1];
                    // 只在「同书同章」的分页里继续；这站每章是独立页，正文通常够长
                    if (lines.join('').length > 900) return Promise.resolve(acc.concat(lines));
                    return go(nextUrl, depth + 1, acc.concat(lines));
                });
            };
            return go(url, 0, []);
        }
    };




    // ───────────────────────── 源：哔哩轻小说 linovelib ─────────────────────────
    // 搜索有图片验证码（30 分钟免验证），所以默认走「榜单书库」翻书，不依赖搜索：
    //   /top/<榜单>/<页码>.html   —— 12 个榜单，每页 30 本，静态可取，不用验证
    // 目录在 /novel/<id>/catalog，正文在 #TextContent 且会分页（_2 _3 …）。
    SOURCES.bl = {
        key: 'bl',
        name: '哔哩轻小说',
        host: 'https://www.linovelib.com',
        canSearch: true,

        // 榜单列表：首页选书 / 「发现」页的数据源
        RANKS: [
            { id: 'goodnum', name: '收藏榜' },
            { id: 'monthvisit', name: '月点击' },
            { id: 'weekvisit', name: '周点击' },
            { id: 'monthvote', name: '月推荐' },
            { id: 'weekvote', name: '周推荐' },
            { id: 'monthflower', name: '月鲜花' },
            { id: 'postdate', name: '最新入库' },
            { id: 'lastupdate', name: '最近更新' },
            { id: 'newhot', name: '新书榜' }
        ],

        // 取某个榜单第 n 页的书
        rank: function (which, page) {
            var self = this;
            var id = which || 'goodnum';
            var pg = page || 1;
            return httpP(self.host + '/top/' + id + '/' + pg + '.html', self.host + '/')
                .then(function (s) {
                    var out = [];
                    var re = /<div class="rank_d_list[^"]*">([\s\S]*?)(?=<div class="rank_d_list|$)/g, m;
                    while ((m = re.exec(s))) {
                        var b = m[1];
                        var nm = b.match(/class="rank_d_b_name"[^>]*>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>/);
                        if (!nm) continue;
                        var au = b.match(/class="rank_d_b_cate"[^>]*title="([^"]*)"/);
                        var cv = b.match(/data-original="([^"]+)"/);
                        out.push({
                            url: self.host + nm[1],
                            name: unescapeHtml(nm[2]).trim(),
                            author: au ? unescapeHtml(au[1]).trim() : '',
                            cover: cv ? cv[1] : '',
                            cat: '轻小说',
                            intro: '',
                            source: self.key,
                            sourceName: self.name
                        });
                    }
                    return out;
                });
        },

        // 搜索：能搜就搜，撞验证码就返回空（UI 会提示去「发现」翻榜单）
        search: function (kw) {
            var self = this;
            return httpPostP(self.host + '/S6/', 'searchkey=' + encodeURIComponent(kw), self.host + '/')
                .then(function (s) {
                    if (/搜索验证|captcha/i.test(s)) return [];
                    var out = [], seen = {};
                    var re = /<div class="bookbox"[^>]*>([\s\S]*?)(?=<div class="bookbox"|$)/g, m;
                    while ((m = re.exec(s))) {
                        var b = m[1];
                        var a = b.match(/<a[^>]+href="(\/novel\/\d+\.html)"[^>]*>([^<]+)<\/a>/);
                        if (!a) continue;
                        if (seen[a[1]]) continue;
                        seen[a[1]] = 1;
                        var au = b.match(/class="author"[^>]*>([^<]*)</);
                        var cv = b.match(/<img[^>]+(?:data-original|src)="([^"]+)"/);
                        out.push({
                            url: self.host + a[1],
                            name: unescapeHtml(a[2]).trim(),
                            author: au ? liteText(au[1]).replace(/作者[：:]/, '').trim() : '',
                            cover: cv ? cv[1] : '',
                            cat: '轻小说', intro: '',
                            source: self.key, sourceName: self.name
                        });
                    }
                    return out;
                });
        },

        detail: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var title = (s.match(/<title>([^<]*)<\/title>/) || ['', ''])[1];
                var name = unescapeHtml(title).split('_')[0].trim();
                var au = (s.match(/<meta property="og:novel:author" content="([^"]+)"/) || [])[1]
                    || (s.match(/作者[：:]\s*([^<\r\n|]{1,30})/) || [])[1] || '';
                var im = s.match(/<meta property="og:description" content="([^"]*)"/);
                var intro = im ? unescapeHtml(im[1]) : '';
                if (!intro) {
                    var dm = s.match(/class="book-dec"[^>]*>([\s\S]*?)<\/div>/);
                    if (dm) intro = liteText(dm[1]);
                }
                var cv = (s.match(/<meta property="og:image" content="([^"]+)"/) || [])[1] || '';
                return {
                    name: name, author: liteText(au).trim(), cover: cv,
                    intro: intro.replace(/^哔哩轻小说提供了.*?在线阅读[：:]?/, '').trim().substring(0, 500),
                    status: /完结/.test(s) ? '完结' : '',
                    cat: '轻小说'
                };
            });
        },

        // 目录在单独页 /novel/<id>/catalog
        toc: function (url) {
            var self = this;
            var bid = (url.match(/\/novel\/(\d+)/) || [])[1] || '';
            var cat = self.host + '/novel/' + bid + '/catalog';
            return httpP(cat, url).then(function (s) {
                var out = [], seen = {};
                var re = new RegExp('/novel/' + bid + '/(\\d+)\\.html"[^>]*>([^<]{1,60})', 'g'), m;
                while ((m = re.exec(s))) {
                    var u = self.host + '/novel/' + bid + '/' + m[1] + '.html';
                    if (seen[u]) continue;
                    seen[u] = 1;
                    out.push({ title: unescapeHtml(m[2]).replace(/\s+/g, ' ').trim(), url: u });
                }
                // 顺序就是目录页里的出现顺序，别按 cid 排：
                // 「插图」那类条目的 cid 是 1147xx（比正文的 18xx 大得多），
                // 一排序就被顶到最前面，章节于是全乱。
                return out;
            });
        },

        // 正文分页：1843.html → 1843_2.html → 1843_3.html …
        content: function (url, page, acc) {
            var self = this;
            page = page || 1;
            acc = acc || [];
            var base = url.replace(/_(\d+)\.html$/, '.html');
            var cur = (page === 1) ? base : base.replace(/\.html$/, '_' + page + '.html');
            if (page > 12) return Promise.resolve(acc);   // 防跑飞
            return httpP(cur, self.host + '/').then(function (s) {
                var m = s.match(/id="TextContent"[^>]*>([\s\S]*?)<\/div>/);
                var got = [];
                if (m) {
                    // 源站把这本书下架/限权时，正文块里只有一句
                    // 「沒有可閱讀的章節…」，不能当成正文显示。
                    if (/沒有可閱讀|没有可阅读|審核未通過|审核未通过/.test(m[1])) {
                        var e = new Error('LOCKED');
                        e.locked = true;
                        throw e;
                    }
                    var t = m[1].replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n');
                    got = cleanLines(html2text(t));
                }
                acc = acc.concat(got);
                // 还有下一页就继续；抓不到内容也停，避免死循环
                var hasNext = new RegExp('/novel/' + (url.match(/\/novel\/(\d+)/) || [])[1] +
                    '/' + (base.match(/\/(\d+)\.html$/) || [])[1] + '_' + (page + 1) + '\\.html')
                    .test(s);
                if (hasNext && got.length) {
                    return self.content(url, page + 1, acc);
                }
                return acc;
            });
        }
    };

    // ───────────────────────── 源：轻之文库 linovel ─────────────────────────
    // 日系轻小说 / 国产轻小说。搜索 GET，详情、目录、正文都是静态 HTML。
    // 正文在 <article> 里，目录在 /book/<id>/<cid>.html。
    SOURCES.ln = {
        key: 'ln',
        name: '轻之文库',
        host: 'https://www.linovel.net',
        canSearch: true,

        search: function (kw) {
            var self = this;
            return httpQuick(self.host + '/search/?kw=' + encodeURIComponent(kw) + '&page=1', self.host + '/')
                .then(function (s) {
                    var out = [];
                    var re = /<a href="(\/book\/\d+\.html)" class="search-book">([\s\S]*?)<\/a>/g, m;
                    while ((m = re.exec(s))) {
                        var box = m[2];
                        var nt = box.match(/class="book-title">([\s\S]*?)<\/div>/);
                        var au = box.match(/class="author">([^<]*?)<\//);
                        var it = box.match(/class="intro">([\s\S]*?)<\/p>/);
                        var name = nt ? liteText(nt[1]) : '';
                        if (!name) continue;
                        out.push({
                            url: self.host + m[1],
                            name: name,
                            author: au ? liteText(au[1]).replace(/\/\s*著$/, '').trim() : '',
                            intro: it ? liteText(it[1]).substring(0, 120) : '',
                            cat: '轻小说',
                            source: self.key,
                            sourceName: self.name
                        });
                    }
                    return out;
                });
        },

        detail: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var pick = function (re) { var m = s.match(re); return m ? liteText(m[1]) : ''; };
                var title = pick(/<title>([^<]*)<\/title>/);
                var parts = title.split('_');
                var name = parts[0] || '';
                var au = pick(/作者[：:]\s*([^<\r\n丨]{1,30})/);
                if (!au) {
                    var am = s.match(/class="author">([^<]*?)<\//);
                    if (am) au = liteText(am[1]).replace(/\/\s*著$/, '');
                }
                var im = s.match(/class="book-intro"[^>]*>([\s\S]*?)<\/div>/);
                var intro = im ? liteText(im[1]) : '';
                if (!intro) {
                    var dm = s.match(/name="description"[^>]*content="([^"]*)"/);
                    if (dm) intro = unescapeHtml(dm[1]);
                }
                return {
                    name: name, author: au, cover: '',
                    intro: intro.replace(/\s+/g, ' ').trim().substring(0, 500),
                    status: /完结|已完结/.test(s) ? '完结' : '',
                    cat: '轻小说'
                };
            });
        },

        toc: function (url) {
            var self = this;
            var bid = (url.match(/\/book\/(\d+)/) || [])[1] || '';
            return httpP(url, self.host + '/').then(function (s) {
                var out = [], seen = {};
                var re = new RegExp('/book/' + bid + '/(\\d+)\\.html"[^>]*>([^<]{1,60})', 'g'), m;
                while ((m = re.exec(s))) {
                    var u = self.host + '/book/' + bid + '/' + m[1] + '.html';
                    if (seen[u]) continue;
                    seen[u] = 1;
                    var t = unescapeHtml(m[2]).replace(/\s+/g, ' ').trim();
                    if (!t || /^开始阅读$/.test(t)) continue;
                    out.push({ title: t, url: u });
                }
                out.reverse();
                return out;
            });
        },

        content: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var m = s.match(/<article[^>]*>([\s\S]*?)<\/article>/);
                if (!m) return [];
                var t = m[1].replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n');
                var title = (s.match(/<title>([^<]*)<\/title>/) || ['',''])[1];
                title = unescapeHtml(title).split('_')[0].trim();
                return cleanLines(html2text(t), title);
            });
        }
    };

    // ───────────────────────── 源：必去小说 biqusk ─────────────────────────
    // 独立于 bpshu 的老书源，经典书目录和正文都能正常取到。
    SOURCES.bqs = {
        key: 'bqs',
        name: '必去小说',
        host: 'http://www.biqusk.info',   // 原 .com 已 301 到 .info（站点改域名）
        contentHost: 'http://www.biqusk.info',
        canSearch: true,
        search: function (kw) {
            var self = this;
            return httpQuick(self.host + '/s.php?q=' + encodeURIComponent(kw), self.host + '/')
                .then(function (s) {
                    var out = [], re = /<tr[^>]*id="nr"[^>]*>([\s\S]*?)<\/tr>/gi, m;
                    while ((m = re.exec(s))) {
                        var row = m[1];
                        var a = row.match(/<td[^>]*class="odd"[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/i);
                        if (!a) continue;
                        var cells = row.match(/<td[^>]*>([\s\S]*?)<\/td>/gi) || [];
                        var author = cells.length > 2 ? liteText(cells[2]) : '';
                        var last = cells.length > 1 ? liteText(cells[1]) : '';
                        out.push({
                            url: a[1], name: unescapeHtml(a[2]).replace(/\s+/g, ' ').trim(),
                            author: (/^鬼吹灯(?:II|Ⅲ|III)?$/i.test(unescapeHtml(a[2]).trim()) ? '天下霸唱' : author), last: last, cat: '', intro: '',
                            source: self.key, sourceName: self.name
                        });
                    }
                    return out;
                });
        },
        detail: function (url) {
            var self = this;
            return httpP(url, self.contentHost + '/').then(function (s) {
                var pick = function (r) { var m = s.match(r); return m ? unescapeHtml(m[1]).trim() : ''; };
                var name = pick(/<h1[^>]*>([^<]+)<\/h1>/) || pick(/<title>([^<]+)<\/title>/).split(/[-_]/)[0];
                var au = pick(/作者[：:]\s*([^<\r\n]+)/);
                // 没标「作者：」的站，名字藏在 description「由网友XXX提供」
                if (!au) au = pick(/由网友([^提<，,\s]{2,12})提供/);
                var im = s.match(/<meta[^>]+name="description"[^>]+content="([^"]+)"/i);
                // ── 封面 ──
                // 上一版这里是写死的 cover: ''，所以必去小说的书进了书架
                // 全是空白蓝块（星稀截图里《神通者》《十日终焉》都是）。
                // 这站其实有封面，两条路都能取到，优先 og:image（最干净），
                // 退一步抓正文那个 <img alt="书名" src=".../161488s.jpg">。
                var cv = '';
                var og = s.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
                if (og && og[1]) {
                    cv = og[1];
                } else {
                    var im2 = s.match(/<img[^>]+src=["']([^"']*article\/image[^"']+)["']/i);
                    if (im2 && im2[1]) cv = im2[1];
                }
                // 站内相对路径补成绝对地址（照抄 absURL 的用法）
                if (cv) cv = absURL(cv, self.contentHost);
                return { name: name, author: au, cover: cv, intro: im ? unescapeHtml(im[1]) : '', status: /完结/.test(s) ? '完结' : '' };
            });
        },
        toc: function (url) {
            var self = this;
            return httpP(url, self.contentHost + '/').then(function (s) {
                var out = [], m;
                // 这个站的 href 用的是单引号，老正则只认双引号 → 一章都抓不到
                var re = /<dd[^>]*>\s*<a[^>]*href=(?:"([^"]+)"|'([^']+)')[^>]*>([^<]+)<\/a>/g;
                while ((m = re.exec(s))) {
                    var href = m[1] || m[2], txt = m[3];
                    if (!href || !txt) continue;
                    var title = unescapeHtml(txt).replace(/\s+/g, ' ').trim();
                    // 公告/占位条目（「欢迎收藏」「正在手打中」之类）不是正文，别混进目录
                    if (/^(?:欢迎收藏|作品相关|公告|请假|感言|上架|求票|求月票|新书|书友群)/.test(title)) continue;
                    out.push({
                        title: title,
                        url: href.indexOf('http') === 0 ? href : self.contentHost + href
                    });
                }
                return out;
            });
        },
        content: function (url) {
            return httpP(url, this.contentHost + '/').then(function (s) {
                var m = s.match(/<div[^>]*id="content"[^>]*>([\s\S]*?)<\/div>/i);
                if (!m) return [];
                var t = m[1].replace(/(?:&nbsp;|\u00a0){2,}/gi, '\n').replace(/<br\s*\/?>/gi, '\n');
                return cleanLines(html2text(t));
            });
        }
    };

    SOURCES.pt = {
        key: 'pt',
        name: '飘天文学',
        host: 'https://www.ptwxz.net',
        canSearch: false,   // 搜索被「访问验证」页挡死，只能按书号直连

        detail: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                var pick = function (re) { var m = s.match(re); return m ? m[1].trim() : ''; };
                var intro = unescapeHtml(pick(/name="description"\s+content="([^"]*)"/));
                if (intro.length > 300) intro = intro.substring(0, 300) + '…';
                return {
                    name: pick(/<h1[^>]*>([^<]+)/),
                    author: pick(/og:novel:author"\s+content="([^"]+)"/),
                    status: pick(/og:novel:status"\s+content="([^"]+)"/),
                    cover: pick(/og:image"\s+content="([^"]+)"/),
                    intro: intro
                };
            });
        },

        // 目录页 2381 条链接，顺序乱、有重复 → 按「第N节/章」排序去重
        toc: function (url) {
            var self = this, base = url.replace(/\/+$/, '');
            return httpP(base + '/index.html', base + '/').then(function (s) {
                var out = [], seen = {}, seenN = {};
                var re = /<a href="(\/(\d+)\/(\d+)\.html)"[^>]*>([^<]{1,120})<\/a>/g, m;
                while ((m = re.exec(s))) {
                    var href = m[1];
                    if (seen[href]) continue;
                    seen[href] = 1;
                    var t = m[4].replace(/\s+\d{4}-\d{2}-\d{2}[\s\S]*$/, '').trim();
                    if (!t || t.indexOf('http') === 0) continue;
                    var mm = t.match(/第\s*(\d+)\s*[节章回]/);
                    var n = mm ? parseInt(mm[1], 10) : 999999999;
                    if (seenN[n]) continue;
                    seenN[n] = 1;
                    out.push({ url: self.host + href, title: t, n: n });
                }
                out.sort(function (a, b) { return a.n - b.n; });
                return out;
            });
        },

        content: function (url) {
            var self = this;
            return httpP(url, self.host + '/').then(function (s) {
                if (s.indexOf('访问验证') >= 0 || s.indexOf('Just a moment') >= 0) {
                    throw new Error('源站验证拦截，稍后再试');
                }
                var ps = [], re = /<p[^>]*>([\s\S]*?)<\/p>/g, m;
                while ((m = re.exec(s))) ps.push(html2text(m[1]));
                return cleanLines(fixMojibake(ps.join('\n')));
            });
        }
    };

    // 已知书号兜底：搜索挂了的源靠这个直接进
    var KNOWN = {
        '蛊真人': [
            { source: 'pt', url: 'https://www.ptwxz.net/64898136783/', name: '蛊真人' },
            { source: 'bqg', url: 'https://www.bpshu.cc/73917/', name: '蛊真人' }
        ],
        '凡人修仙传': [
            { source: 'pt', url: 'https://www.ptwxz.net/85446022178/', name: '凡人修仙传' }
        ],
        '赤心巡天': [
            { source: 'pt', url: 'https://www.ptwxz.net/3181095122543/', name: '赤心巡天' }
        ]
    };

    // ─────────── 聚合搜索 ───────────
    // 单个源最多等这么久，超时就当它没结果。多个源并发，慢的不能拖住快的。
    // ⚠️ 这个值直接决定「点搜索后多久能凑齐」：实测最慢的那个源
    // （bpshu，搜索页要现查 906 条）单次要 18 秒以上，拖满整个上限。
    // 5 秒够正常源全部返回（实测 0.4~2.6 秒），慢的那个就让它掉队 ——
    // 少一路结果，比让用户干等十几秒强得多。
    var SEARCH_TIMEOUT_MS = 5000;
    // 记录每个源上一次超时的时刻，用来做短时降级
    var slowSrc = {};

    // 流式搜索：哪个源先回来就先交出去，不用等最慢的那个。
    // 原来用 Promise.all，慢源（比如要过验证的）把整页拖住，
    // 明明前几个源一秒就回来了，用户却要干等十几秒看结果。
    // 源开关：app.js 会注入一个判定函数进来。
    // 引擎自己不读 localStorage —— 那是界面层的事，这里只留一个钩子。
    var S_sourceFilter = null;
    function setSourceFilter(fn) { S_sourceFilter = fn; }
    function sourceEnabled(key) {
        if (!S_sourceFilter) return true;
        try { return !!S_sourceFilter(key); } catch (e) { return true; }
    }

    /**
     * 小说本地秒搜：从打包的 rank-seed.js 里直接匹配书名/作者。
     * 立刻有结果，不用等十个源各自去联网（那要好几秒到十几秒）。
     */
    function seedSearchNovel(kw) {
        kw = String(kw || '').trim().toLowerCase();
        if (!kw) return [];
        var seed = global.__RANK_SEED;
        if (!seed) return [];
        var seen = {}, out = [];
        for (var k in seed) {
            if (!seed[k] || !seed[k].length) continue;
            for (var i = 0; i < seed[k].length; i++) {
                var it = seed[k][i];
                if (!it || !it.name) continue;
                var nm = String(it.name).toLowerCase();
                var au = String(it.author || '').toLowerCase();
                if (nm.indexOf(kw) < 0 && au.indexOf(kw) < 0) continue;
                var key = (it.source || '') + '|' + (it.url || it.name);
                if (seen[key]) continue;
                seen[key] = 1;
                out.push(it);
                if (out.length >= 40) break;
            }
            if (out.length >= 40) break;
        }
        return out;
    }

    function searchStream(kw, onSource, onDone) {
        var jobs = [], got = 0, total = 0, all = [], seen = {};

        // ══════ 先铺本地那份：同一 tick 就有东西看 ══════
        var local = seedSearchNovel(kw);
        if (local.length) {
            for (var li = 0; li < local.length; li++) {
                var lr = local[li];
                var lkey = (lr.source || '') + '|' + (lr.url || lr.name);
                if (seen[lkey]) continue;
                seen[lkey] = 1;
                all.push(lr);
            }
            // onSource(fresh, all, done, total) —— 给一个 total-1 表示「还在搜」
            if (onSource) onSource(local.slice(), all.slice(), 0, Math.max(1, 99));
        }

        var keys = [];
        for (var k in SOURCES) {
            if (!SOURCES[k].canSearch) continue;
            if (SOURCES[k].manga) continue;
            if (!sourceEnabled(k)) continue;   // 用户关掉的源不参与搜索
            keys.push(k);
        }
        total = keys.length;
        if (!total) { if (onDone) onDone([]); return; }

        function rank(it) {
            var n = it.name || '';
            if (n === kw) return 0;
            if (n.indexOf(kw) === 0) return 1;
            return 2;
        }

        function settle() {
            got++;
            if (got < total) return;
            all.sort(function (a, b) {
                var d = rank(a) - rank(b);
                if (d !== 0) return d;
                return (a.name || '').length - (b.name || '').length;
            });
            if (onDone) onDone(all);
        }

        keys.forEach(function (k) {
            var src = SOURCES[k];
            var done = false;

            // 慢源降级：某个源刚超时过，5 分钟内先不叫它。
            // 不然每次都白等满 5 秒，用户体感就是「搜索一直慢」。
            // 5 分钟后再试一次，它好了就自动恢复。
            var cool = slowSrc[k];
            if (cool && Date.now() - cool < 5 * 60 * 1000) {
                settle();
                return;
            }

            // ⚠️ 硬超时：某个源卡住（挂掉、被墙、验证页）时不能拖死整轮搜索。
            // 到期直接当它没结果，让已回来的结果先显示。
            var timer = setTimeout(function () {
                if (done) return;
                done = true;
                slowSrc[k] = Date.now();   // 记一笔，下次先跳过它
                settle();
            }, SEARCH_TIMEOUT_MS);

            src.search(kw).then(function (list) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                var fresh = [];
                for (var j = 0; j < (list || []).length; j++) {
                    var r = list[j];
                    var key = r.source + '|' + r.url;
                    if (seen[key]) continue;
                    seen[key] = 1;
                    all.push(r);
                    fresh.push(r);
                }
                // 先把这个源的几条交出去，让界面立刻有东西看
                if (fresh.length && onSource) onSource(fresh, all, got, total);
                settle();
            }).catch(function (e) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                // P2-12：硬失败（403/429/500）也纳入慢源降级，和超时一样 5 分钟内先跳过，
                // 免得持续拦截的源每轮搜索都全量参与拖时间
                try {
                    var ec = e && e.code, em = (e && e.message) || '';
                    if (ec === 403 || ec === 429 || ec === 500
                            || /HTTP (403|429|500)/.test(em)) {
                        slowSrc[k] = Date.now();
                    }
                } catch (e2) {}
                settle();
            });
        });
    }

    function searchAll(kw) {
        var jobs = [];
        for (var k in SOURCES) {
            if (!SOURCES[k].canSearch) continue;
            // 漫画源不混进小说搜索结果（板块是分开的）
            if (SOURCES[k].manga) continue;
            if (!sourceEnabled(k)) continue;   // 用户关掉的源不参与搜索
            (function (src) {
                jobs.push(
                    src.search(kw).catch(function () { return []; })
                );
            })(SOURCES[k]);
        }
        return Promise.all(jobs).then(function (lists) {
            var out = [], seen = {};
            for (var i = 0; i < lists.length; i++) {
                for (var j = 0; j < lists[i].length; j++) {
                    var r = lists[i][j];
                    var key = r.source + '|' + r.url;
                    if (seen[key]) continue;
                    seen[key] = 1;
                    out.push(r);
                }
            }
            // ── 排序：让"正版原书"排前面，别被同人/衍生挤掉 ──
            // 0 = 名字就是搜索词（或只多了个括号注释，如「鬼吹灯（盗墓者的经历）」）
            // 1 = 搜索词开头，但后面接的是「之/：/，」这类衍生标志
            // 2 = 后面是别的词（「鬼吹灯，鸡鸣枕」这种同人）
            // 3 = 只是包含搜索词
            function rank(it) {
                var n = it.name || '';
                if (n === kw) return 0;
                // 「鬼吹灯（盗墓者的经历）」这种：主体就是原名，括号是副标题
                var noParen = n.replace(/[（(【\[].*?[)）】\]]/g, '').replace(/\s+/g, '');
                if (noParen === kw || noParen === kw.replace(/\s+/g, '')) return 0;
                if (n.indexOf(kw) === 0) {
                    var rest = n.slice(kw.length);
                    // 紧跟「之」「：」「，」「,」= 衍生 / 同人
                    if (/^\s*[之：:，,、·—-]|^\s*[续外番后前]\d*/.test(rest)) return 2;
                    return 1;
                }
                return 3;
            }
            out.sort(function (a, b) {
                var ea = rank(a), eb = rank(b);
                if (ea !== eb) return ea - eb;
                // 同一档里，收录更全的源排前面
                var sa = (SRC_RANK[a.source] === undefined) ? 9 : SRC_RANK[a.source];
                var sb = (SRC_RANK[b.source] === undefined) ? 9 : SRC_RANK[b.source];
                return sa - sb;
            });
            var known = KNOWN[kw] || [];
            for (var q = 0; q < known.length; q++) {
                var kn = known[q];
                var dup = false;
                for (var w = 0; w < out.length; w++) {
                    if (out[w].url === kn.url) { dup = true; break; }
                }
                if (!dup && SOURCES[kn.source]) {
                    out.push({
                        url: kn.url, name: kn.name, cat: '',
                        source: kn.source, sourceName: SOURCES[kn.source].name
                    });
                }
            }
            return out;
        });
    }

    // 首页推荐：从有 rank 的源拉，缓存 1 小时（排行榜变动不快，别每次都抓）
    var rankCache = {};

    // 榜单：优先哔哩轻小说（轻小说书库，封面全），取不到再退回笔趣阁
    // key 支持两种写法：
    //   'goodnum|2'  —— 榜单名|页码（哔哩轻小说）
    //   '/top/'      —— 老的笔趣阁路径，一律当默认榜单第 1 页
    // ── 预置榜单 ──
    // 打包时抓好的 6 个榜单数据跟着 APK 一起装进手机（rank-seed.js）。
    // 进 APP 立刻有内容可看，网络那头在后台慢慢刷；刷到了再换上去。
    // 这样「打开就空白转圈」彻底不会发生，最差也是看到昨天的榜。
    function seedRank(which, page) {
        var seed = global.__RANK_SEED;
        if (!seed) return null;
        var list = seed[which + '|' + page];
        return (list && list.length) ? list : null;
    }

    function getRank(path, force) {
        var raw = path || 'goodnum|1';
        var which = 'goodnum', page = 1;
        if (raw.indexOf('|') > 0) {
            var parts = raw.split('|');
            which = parts[0] || 'goodnum';
            page = parseInt(parts[1], 10) || 1;
        }
        var key = which + '|' + page;
        var c = rankCache[key];
        if (!force && c && (Date.now() - c.t) < 3600 * 1000) {
            return Promise.resolve(c.list);
        }

        // 预置数据命中：立刻返回，同时后台悄悄刷新，刷到了覆盖缓存。
        // ⚠️ force=true（点「换一批」）也必须走这条路：
        // 以前 force 会完全跳过预置和缓存、只能干等网络，网络一不回就一直转圈。
        // 现在强制刷新也是「先给你手头有的一批，再在后台换新的」，
        // 点下去立刻有反应，永远不会转圈。
        var fallback = seedRank(which, page) || (c && c.list) || null;
        if (fallback) {
            refreshRankBg(which, page, key, force);
            return Promise.resolve(fallback);
        }

        return fetchRank(which, page, key, c);
    }

    // 后台刷新：不阻塞界面，失败就静默留着旧数据，绝不弹错
    function refreshRankBg(which, page, key, force) {
        var have = !!rankCache[key];
        var age = have ? (Date.now() - rankCache[key].t) : Infinity;
        // 用户主动点「换一批」时无视"刚刷过"的节流，但仍然在后台跑
        if (!force && have && age < 10 * 60 * 1000) return;
        fetchRank(which, page, key, rankCache[key]).then(function (l) {
            if (l && l.length && S_rankListener) S_rankListener(key, l);
        }).catch(function () {});
    }
    var S_rankListener = null;
    function onRankRefresh(fn) { S_rankListener = fn; }

    function fetchRank(which, page, key, c) {
        var bl = SOURCES.bl;
        var primary = (bl && bl.rank)
            ? bl.rank(which, page)
            : Promise.resolve([]);

        return primary.then(function (list) {
            if (list && list.length) {
                rankCache[key] = { t: Date.now(), list: list };
                return list;
            }
            var bqg = SOURCES.bqg;
            if (!bqg || !bqg.rank) return [];
            return bqg.rank('/top/').then(function (l2) {
                rankCache[key] = { t: Date.now(), list: l2 };
                return l2;
            });
        }).catch(function () {
            return c ? c.list : (seedRank(which, page) || []);
        });
    }

    // ═══════════ 源：轻小说文库 wenku8 ═══════════
    // 这站挂了 Cloudflare 的 JS 质询，普通 HTTP 抓到的永远是 403 质询页，
    // 必须让真 WebView 把质询跑完（原生 webFetch）。同一个 WebView 会复用
    // cf_clearance cookie，所以第一次慢、后面就顺了。
    // 已验证：详情页 / 目录页 / 正文页游客都能读；搜索和排行榜要登录。
    var WK8_HOST = 'https://www.wenku8.net';

    function wk8Fetch(url, sel) {
        return new Promise(function (resolve, reject) {
            var cb = function (r) {
                if (r && r.ok && r.body) resolve(r.body);
                else reject(new Error((r && r.error) || '抓取失败'));
            };
            try {
                bridgeCall('webFetch', { url: url, sel: sel || '' }, cb);
            } catch (e) { reject(e); }
        });
    }

    // 去掉标签、还原常见实体，顺带收拾多余空行
    function wk8Txt(s) {
        return String(s || '')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;/g, ' ')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/[ \t\u00a0]+/g, ' ')
            .replace(/\n[ \t]+/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
    }

    // 从各种形式的输入里抠出书号
    function wk8Aid(url) {
        var u = String(url || '').trim();
        if (/^\d{2,7}$/.test(u)) return u;
        var m = u.match(/\/book\/(\d+)\.htm/) ||
                u.match(/\/novel\/\d+\/(\d+)(?:\/|$|\?)/) ||
                u.match(/articleinfo\.php\?id=(\d+)/) ||
                u.match(/\/(\d{2,7})\.html?$/);
        return m ? m[1] : '';
    }

    SOURCES.wk8 = {
        key: 'wk8',
        name: '轻小说文库',
        host: WK8_HOST,
        canSearch: true,

        // 搜索两条路：
        //   1) 输入是书号 / 链接 → 直接开这本书（不用登录）
        //   2) 输入是书名 → 走站内 search.php（这功能要登录，没登录会返回空）
        // 站内搜索要 GBK 编码，JS 只有 UTF-8，所以编码交给原生的 gbkEncode。
        search: function (kw) {
            var self = this;
            var q = String(kw || '').trim();
            if (!q) return Promise.resolve([]);

            var aid0 = wk8Aid(q);
            var looksLikeId = /^\d{2,7}$/.test(q) || /wenku8\.|\/book\/|\/novel\//.test(q);
            if (aid0 && looksLikeId) {
                var u0 = self.host + '/book/' + aid0 + '.htm';
                return self.detail(u0).then(function (d) {
                    return [{ url: u0, name: d.name, author: d.author || '',
                              cover: d.cover || '', source: self.key,
                              sourceName: self.name, cat: '轻小说' }];
                }).catch(function () { return []; });
            }

            var enc = q;
            try {
                if (typeof NativeBridge !== 'undefined' && NativeBridge &&
                    typeof NativeBridge.gbkEncode === 'function') {
                    enc = NativeBridge.gbkEncode(q);
                }
            } catch (e) {}

            var surl = self.host + '/modules/article/search.php?searchtype=articlename&searchkey=' + enc;
            return wk8Fetch(surl).then(function (h) {
                // 没登录会被踢回登录页，标题里没有结果，直接返回空
                var out = [], seen = {};
                var re = /<a[^>]+href="(?:https?:\/\/[^"]*)?\/book\/(\d+)\.htm"[^>]*>([\s\S]*?)<\/a>/g, m;
                while ((m = re.exec(h))) {
                    var aid = m[1], nm = wk8Txt(m[2]);
                    if (!nm || nm.length < 1 || nm.length > 60) continue;
                    if (seen[aid]) continue;
                    seen[aid] = 1;
                    out.push({
                        url: self.host + '/book/' + aid + '.htm',
                        name: nm,
                        author: '',
                        cover: 'https://img.wenku8.com/image/' + (aid.length > 3 ? aid.substr(0, aid.length - 3) : '0') + '/' + aid + '/' + aid + 's.jpg',
                        source: self.key,
                        sourceName: self.name,
                        cat: '轻小说'
                    });
                    if (out.length >= 30) break;
                }
                return out;
            }).catch(function () { return []; });
        },

        // 详情：/book/{aid}.htm 一个页面里就把书名、作者、简介、封面、目录
        // 全给了（比自己拼 index.htm 省一次请求）。书名作者在 #title / #info。
        detail: function (url) {
            var self = this;
            var aid = wk8Aid(url);
            if (!aid) return Promise.reject(new Error('看不清书号'));
            return wk8Fetch(self.host + '/book/' + aid + '.htm').then(function (h) {
                var name = wk8Txt((h.match(/<div id="title"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
                var info = wk8Txt((h.match(/<div id="info"[^>]*>([\s\S]*?)<\/div>/) || [])[1] || '');
                var author = (info.match(/作者[：:]\s*([^\n]+)/) || [])[1] || '';

                // 简介夹在「内容简介：」后面那个 span 里
                var im = h.match(/内容简介[：:]<\/span>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>/);
                var intro = im ? wk8Txt(im[1]) : '';

                var st = h.match(/文章状态[：:]\s*([^<\t\n]{1,6})/);
                var len = h.match(/全文长度[：:]\s*(\d+)/);
                var cm = h.match(/(?:src|data-src)="(https?:\/\/img\.wenku8\.com\/[^"]+)"/);

                return {
                    name: name || (document && document.title) || ('书号 ' + aid),
                    author: author.trim(),
                    status: st ? st[1].trim() : '',
                    cover: cm ? cm[1] : '',
                    intro: (intro || '').slice(0, 400),
                    words: len ? len[1] : ''
                };
            });
        },

        // 目录：/book/{aid}.htm 里已经带完整目录表，不用再拉 index.htm。
        // 解析 td.vcss（卷名）和 td.ccss（章节）。
        // 顺序就是页面顺序，绝不排序 —— 4 列排版本身就是阅读顺序。
        // 章节是相对链接（如 87651.htm），要按 /novel/<分类>/<书号>/ 补全。
        toc: function (url) {
            var self = this;
            var aid = wk8Aid(url);
            if (!aid) return Promise.reject(new Error('看不清书号'));
            var durl = self.host + '/book/' + aid + '.htm';
            return wk8Fetch(durl).then(function (h) {
                // 章节是纯文件名（87651.htm），必须知道它所在的目录。
                // 页面里任何一条 /novel/<分类>/<书号>/xxx.htm 都能定出这个目录
                // —— 分类号不一定是 2，绝不能自己猜。
                var m = h.match(/href="(\/novel\/\d+\/\d+\/\d+\.htm)"/) ||
                        h.match(/href="(\/novel\/\d+\/\d+\/index\.htm)"/) ||
                        h.match(/['"](\/novel\/\d+\/\d+\/)['"]/);
                if (!m) throw new Error('这本书没有目录');
                // 砍掉文件名，留下 …/novel/<分类>/<书号>/
                var base = self.host + m[1].replace(/[^\/]*$/, '');
                return { html: h, base: base };
            }).then(function (o) {
                var out = [], vol = '', seen = {};
                var re = /<td class="(vcss|ccss)"[^>]*>([\s\S]*?)<\/td>/g, m;
                while ((m = re.exec(o.html))) {
                    var cls = m[1], inner = m[2];
                    if (cls === 'vcss') {
                        vol = wk8Txt(inner);
                        continue;
                    }
                    var a = inner.match(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
                    if (!a) continue;
                    var href = a[1];
                    if (!/\.htm/.test(href) || /index\.htm/.test(href)) continue;
                    var full;
                    if (href.indexOf('http') === 0) full = href;
                    else if (href.charAt(0) === '/') full = self.host + href;
                    else full = o.base + href;   // o.base 已带尾部斜杠
                    if (seen[full]) continue;
                    seen[full] = 1;
                    out.push({
                        name: wk8Txt(a[2]),
                        url: full,
                        vol: vol,
                        source: self.key
                    });
                }
                return out;
            });
        },

        // 正文：让抓取器直接用 #content 取纯文本，省掉再解一遍 HTML。
        // 页首那几行「台版 转自 XXX／图源／录入」是录入组署名，留着无妨。
        content: function (url) {
            var self = this;
            return wk8Fetch(url, '#content').then(function (t) {
                var txt = String(t || '')
                    .replace(/\u00a0/g, ' ')
                    .replace(/[ \t\u3000]+/g, ' ')
                    .trim();
                if (!txt) throw new Error('这一章没有正文');
                return cleanLines(txt.split('\n'));
            });
        }
    };

    // ═══════════════════════════════════════════════════════════
    //  漫画源
    //
    //  走的是 G站漫畫（godamh.com）背后那套 API：v2.apikk.top。
    //  页面上的搜索 / 目录 / 章节图片全用它的接口，所以这里也直连，
    //  省掉解析 HTML 的不确定性。
    //
    //  ⚠️ 图片地址是加密的：章节接口给的是一整串密文，得先用
    //  mdec.js（原站 chapter-decoder.js 的包装）解成相对路径，
    //  再拼 CDN 前缀。没 Referer 或 Referer 不是 godamh 会拿到
    //  728x728 的占位图，所以看图时必须带 Referer。
    // ═══════════════════════════════════════════════════════════

    var MH = {
        site: 'https://godamh.com',
        api: 'https://v2.apikk.top',
        cdn: 'https://c-nd3-1.6wm.top',        // 默认线路（page 2 用 c-nd2）
        cdn2: 'https://c-nd2-1.6wm.top',
        ref: 'https://godamh.com/'
    };

    function mhGet(url, referer) {
        return httpP(url, referer || MH.ref);
    }

    /**
     * 带超时的抓取。
     * ⚠️ 目录接口偶尔会挂住不回（实测最长拖到 29 秒），
     * 那时用户看到的就是「点进去一直转圈、以为死掉了」。
     * 给个硬上限：到点就抛错，让上层给一句人话，而不是无限等。
     */
    function mhTimed(url, ms) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var t = setTimeout(function () {
                if (done) return;
                done = true;
                // ⚠️ 超时之后迟到的响应不能再 resolve —— 否则外层拿到的是
                // 一个已经过期的值，还可能在已经 pop 掉的页面上乱改 DOM。
                reject(new Error('请求超时，网络有点慢，再试一次'));
            }, ms || 15000);
            mhGet(url).then(function (v) {
                if (done) return;
                done = true;
                clearTimeout(t);
                resolve(v);
            }, function (e) {
                if (done) return;
                done = true;
                clearTimeout(t);
                reject(e);
            });
        });
    }

    /** 详情页拿 mid（接口要数字 id，页面 slug 不行） */
    /**
     * 拿漫画的数字 mid（目录接口必须用它）。
     * ⚠️ 这里必须带缓存：详情页刚刚已经抓过同一个页面、同一个 mid 了，
     * 目录要是再抓一次，等于同一部漫画进目录要付两次 ~1s 的详情页代价。
     * 详情页那边把 mid 存在 cachedCall('d:'+slug) 里，这里直接复用。
     */
    function mhMidOf(slug) {
        // 先看详情缓存里有没有现成的 mid
        var c = _dcCache['d:' + slug];
        if (c && c.v && c.v.mid) return Promise.resolve(String(c.v.mid));
        var url = MH.site + '/manga/' + slug;
        return cachedCall('mid:' + slug, 10 * 60 * 1000, function () {
            return mhGet(url).then(function (h) {
                var m = h.match(/id="mangachapters"\s+data-mid="(\d+)"/) ||
                        h.match(/data-mid="(\d+)"/);
                if (!m) throw new Error('拿不到漫画编号');
                return m[1];
            });
        });
    }

    /** 详情页 JSON-LD 里有作者/状态/简介，比接口全 */
    function mhLd(html) {
        var i = html.indexOf('"@type":"ComicSeries"');
        if (i < 0) return null;
        var st = html.lastIndexOf('{', i), depth = 0, instr = false, esc = false, end = -1;
        for (var j = st; j < html.length; j++) {
            var c = html.charAt(j);
            if (instr) {
                if (esc) esc = false;
                else if (c === '\\') esc = true;
                else if (c === '"') instr = false;
                continue;
            }
            if (c === '"') instr = true;
            else if (c === '{') depth++;
            else if (c === '}') {
                depth--;
                if (depth === 0) { end = j + 1; break; }
            }
        }
        if (end < 0) return null;
        try { return JSON.parse(html.slice(st, end)); } catch (e) { return null; }
    }

    /** 搜索结果 / 榜单卡片：<a href="/manga/slug">…<h3 class="cardtitle">名</h3>…</a> */
    // ─────────── 详情/目录的内存缓存 ───────────
    // 为什么要缓存：G站 的详情页 ~1.1s、目录接口 ~2.6s。
    // 用户在搜索结果里点进点出、在目录和详情之间来回切，
    // 每切一次就重新拉一遍，感觉就是「点了半天才进得去」。
    // 同一部漫画 10 分钟内只真拉一次，之后立刻返回。
    // 只存进程内，不落盘 —— 重开 APP 就重拉，保证内容不过期。
    var _dcCache = {};

    function cachedCall(key, ttlMs, fn) {
        var now = Date.now();
        var c = _dcCache[key];
        if (c && (now - c.t) < ttlMs) return Promise.resolve(c.v);
        return fn().then(function (v) {
            _dcCache[key] = { v: v, t: now };
            // 别让这个表无限长
            var ks = Object.keys(_dcCache);
            if (ks.length > 120) {
                for (var i = 0; i < 40 && i < ks.length; i++) delete _dcCache[ks[i]];
            }
            return v;
        });
    }

    function mhCards(html) {
        var out = [], re = /<a href="\/manga\/([^"\/]+)"[^>]*>([\s\S]*?)<\/a>/g, m;
        while ((m = re.exec(html))) {
            var inner = m[2];
            if (inner.length > 3000) continue;      // 整块推荐区，不是卡片
            var nm = inner.match(/<h3[^>]*class="[^"]*cardtitle[^"]*"[^>]*>([^<]*)</);
            if (!nm) continue;
            var cv = inner.match(/<img[^>]+src="([^"]+)"/);
            out.push({
                slug: m[1],
                name: unescapeHtml(nm[1]).replace(/\s+/g, ' ').trim(),
                cover: cv ? cv[1] : '',
                source: 'gdm',
                sourceName: 'G站漫画',
                url: MH.site + '/manga/' + m[1]
            });
        }
        // 同一本书页面上常出现多次（卡片 + 推荐），去重
        var seen = {}, dedup = [];
        for (var i = 0; i < out.length; i++) {
            if (seen[out[i].slug]) continue;
            seen[out[i].slug] = 1;
            dedup.push(out[i]);
        }
        return dedup;
    }

    SOURCES.gdm = {
        key: 'gdm',
        name: 'G站漫画',
        host: MH.site,
        canSearch: true,
        manga: true,

        // 榜单：hots=人气推荐 dayup=热门更新 newss=最新上架
        // 地区分类：cn=国漫 jp=日漫 kr=韩漫（站点就这三类）
        rank: function (which, page) {
            var map = { hots: 'hots', dayup: 'dayup', newss: 'newss' };
            var genre = { cn: 1, jp: 1, kr: 1 };
            var p = page || 1;
            var url;
            if (genre[which]) {
                // 地区页支持 /page/N（最多 100 页，每页 18 部）
                url = MH.site + '/manga-genre/' + which + (p > 1 ? ('/page/' + p) : '');
            } else {
                url = MH.site + '/' + (map[which] || 'hots');
            }
            return mhGet(url).then(function (h) {
                return mhCards(h);
            });
        },

        // 搜索走 /s/<词>，比 ?q= 那套 HTML 表单可靠
        search: function (kw) {
            var u = MH.site + '/s/' + encodeURIComponent(kw);
            // ⚠️ 必须给硬超时。G站 的搜索接口会偶发挂死：
            // 平时 0.9 秒就回，一旦挂住就一直不回（实测 45 秒都拿不到一个字节）。
            // 以前这里没有超时，前端点「搜索」就是无限转圈 —— 用户说
            // 「搜索要两三分钟」就是它。给 8 秒：正常情况绰绰有余，
            // 挂住的那次 8 秒后放弃，让 MangaDex 的结果先顶上。
            return mhTimed(u, 8000).then(function (h) {
                return mhCards(h);
            });
        },

        // 详情：JSON-LD 拿作者/状态/简介，接口拿章节数
        // 带缓存：同一部 10 分钟内不重复拉（详情页 ~1.1s，进出几次就难受）
        detail: function (url) {
            var slug = (String(url).match(/\/manga\/([^\/?#]+)/) || [])[1] || '';
            return cachedCall('d:' + slug, 10 * 60 * 1000, function () {
            // ⚠️ 详情页偶尔会拖到 20 秒（G站 本身抽风）。
            // 给 15 秒硬上限：到点就抛错，界面立刻改成「简介拉不到，
            // 先直接看目录」那个兜底分支，而不是让用户对着「载入中…」干等。
            return mhTimed(url, 15000).then(function (h) {
                var ld = mhLd(h) || {};
                var authors = [];
                if (ld.author && ld.author.length) {
                    for (var i = 0; i < ld.author.length; i++) {
                        if (ld.author[i] && ld.author[i].name) authors.push(ld.author[i].name);
                    }
                }
                var mid = (h.match(/id="mangachapters"\s+data-mid="(\d+)"/) ||
                           h.match(/data-mid="(\d+)"/) || [])[1] || '';
                // 顺手把 mid 也塞进它自己的缓存键：这样进目录时 mhMidOf
                // 完全不用再抓一次详情页。详情页 → 目录是必然连着走的路径，
                // 不预热的话用户每进一次目录都要多等一秒多。
                if (mid) _dcCache['mid:' + slug] = { v: mid, t: Date.now() };
                // ⚠️ G站 详情页的 JSON-LD 经常没有 description，简介就空了
                // （界面上作者/状态都有、简介那一块一片空白）。简介其实在
                // 那个 API 的 desc 字段里，所以拿不到就从接口补一次。
                var needIntro = (!ld.description || ld.description.length < 10) && mid;
                var done = function (intro) {
                    return {
                        name: ld.name || '',
                        author: authors.join(' / '),
                        status: ld.creativeWorkStatus || '',
                        cover: ld.image || '',
                        intro: intro || '',
                        cat: (ld.genre && ld.genre.length) ? ld.genre.join(' · ') : '',
                        mid: mid,
                        slug: slug
                    };
                };
                if (!needIntro) return done(ld.description);
                // 简介不是必需品：接口再慢也不能把整个详情页拖垮，给 8 秒，
                // 失败就空着（比卡在「载入中」强）。
                return mhTimed(MH.api + '/api/manga/get?mid=' + mid + '&mode=info', 8000)
                    .then(function (j) {
                        var o = null;
                        try { o = JSON.parse(j); } catch (e) {}
                        var d = (o && o.data && o.data.desc) || '';
                        return done(d || ld.description);
                    })
                    .catch(function () { return done(ld.description); });
            });
            });
        },

        // 目录：接口一次给全，倒序无所谓，前端按 order 排
        // 带缓存：目录接口 ~2.6s，是这里最慢的一步
        toc: function (url) {
            var slug = (String(url).match(/\/manga\/([^\/?#]+)/) || [])[1] || '';
            return cachedCall('t:' + slug, 10 * 60 * 1000, function () {
            return mhMidOf(slug).then(function (mid) {
                // ⚠️ 必须带 mode=all：不带的话只返回「概要目录」（20 条就断），
                // 全量接口才是整本。这是原站 /chapterlist/ 页用的那个。
                // ⚠️ 超时给 40 秒：几千话的长篇（武炼巅峰 3875 话）这个接口
                // 服务端要现拼全量 JSON，实测能跑到 20~30 秒。原来给 12 秒，
                // 长漫画的目录就永远「请求超时，网络有点慢」——不是网络的问题。
                // 失败再自动试一次（第二次通常快，服务端已经缓存了）。
                var tocUrl = MH.api + '/api/manga/get?mid=' + mid + '&mode=all';
                return mhTimed(tocUrl, 40000).catch(function () {
                    return mhTimed(tocUrl + '&_r=1', 40000);
                })
                    .then(function (j) {
                    var o;
                    try { o = JSON.parse(j); } catch (e) { throw new Error('目录数据坏了'); }
                    if (!o || o.code !== 200 || !o.data) throw new Error('目录接口报错');
                    var chs = o.data.chapters || [], out = [];
                    for (var i = 0; i < chs.length; i++) {
                        var a = chs[i].attributes || {};
                        out.push({
                            url: MH.site + '/manga/' + slug + '/' + (a.slug || ''),
                            title: a.title || ('第 ' + (i + 1) + ' 话'),
                            n: a.order,
                            id: chs[i].id,
                            slug: a.slug,
                            source: 'gdm',
                            mid: mid,
                            _i: i
                        });
                    }
                    // 接口给的是交错顺序（番外紧跟在对应话前后，order 还一样），
                    // 直接铺上去目录会「番外01、第1话、番外02、第2话…」地跳。
                    // 按 order 升序排；同一话的番外往后挪，正篇在前。
                    out.sort(function (x, y) {
                        var nx = Number(x.n), ny = Number(y.n);
                        if (nx !== ny) return nx - ny;
                        var ex = /番外|外传|外傳|特典|特别篇|特別篇/.test(x.title) ? 1 : 0;
                        var ey = /番外|外传|外傳|特典|特别篇|特別篇/.test(y.title) ? 1 : 0;
                        if (ex !== ey) return ex - ey;
                        return x._i - y._i;
                    });
                    for (var k = 0; k < out.length; k++) delete out[k]._i;
                    return out;
                });
            });
            });
        },

        /**
         * 章节图片。
         * 必须去详情页拿 mid（接口要数字 id），章节页 HTML 里有
         * data-ms / data-cs 可直接用，省一次目录请求。
         */
        images: function (chapterUrl) {
            chapterUrl = String(chapterUrl || '');
            return mhGet(chapterUrl).then(function (h) {
                var ms = (h.match(/data-ms="(\d+)"/) || [])[1] || '';
                var cs = (h.match(/data-cs="(\d+)"/) || [])[1] || '';
                var ch = (h.match(/id="chapterContent"[^>]*data-ch="([^"]*)"/) || [])[1] || '/';
                if (!ms || !cs) throw new Error('拿不到章节编号');
                var u = MH.api + '/api/v2/chapter/getinfo?m=' + ms + '&c=' + cs;
                // ⚠️ 这个接口会偶发返回非 JSON（首页 HTML / 空 / 限流页），
                // 用户看到的就是「点开一话一片空白」。重试一次基本都能拿到。
                return mhTimed(u, 12000).then(function (j) {
                    var o;
                    try { o = JSON.parse(j); } catch (e) { o = null; }
                    if (!o || o.code !== 200 || !o.data || !o.data.info) {
                        return mhTimed(u + '&_r=1', 12000).then(function (j2) {
                            var o2;
                            try { o2 = JSON.parse(j2); } catch (e) { o2 = null; }
                            if (!o2 || o2.code !== 200 || !o2.data || !o2.data.info) {
                                throw new Error('这一话接口没返回图片，再点一次试试');
                            }
                            return o2;
                        });
                    }
                    return o;
                }).then(function (o) {
                    var info = o.data.info, payload = info.images || {};
                    var raw = payload.images, line = payload.line || 1;
                    if (!raw) throw new Error('这一话没有图片');
                    var pick = new Promise(function (resolve, reject) {
                        if (typeof global.YuShuMangaDecode === 'function') {
                            global.YuShuMangaDecode(raw).then(resolve).catch(reject);
                        } else {
                            reject(new Error('图片解码器没加载'));
                        }
                    });
                    return pick.then(function (arr) {
                        if (!arr || !arr.length) throw new Error('这一话图片解不开');
                        // line=2 走备用线路，其余走主线路（照原站逻辑）
                        var base = (Number(line) === 2) ? MH.cdn2 : MH.cdn;
                        var urls = [];
                        for (var i = 0; i < arr.length; i++) {
                            var p = arr[i] && arr[i].url ? arr[i].url : '';
                            if (!p) continue;
                            urls.push(/^https?:/.test(p) ? p : (base + p));
                        }
                        if (!urls.length) throw new Error('这一话图片为空');
                        return {
                            title: info.title || '',
                            images: urls,
                            prev: info.prevslug || '',
                            next: info.nextslug || '',
                            slug: info.slug || ''
                        };
                    });
                });
            });
        }
    };

    // ═══════════════════════════════════════════════════════════
    //  MangaDex（国际源，补「外国漫」这一块）
    //
    //  G站只有国/日/韩三类，欧美漫它压根没有（manga-genre/ou 是空分类）。
    //  MangaDex 是国际最大的开放漫画库，按 originalLanguage 分：
    //    ja 7.6万 / ko 8.8千 / zh 6千 / en 2.6千 / es fr de it ru pt-br
    //    ar th vi id 等一堆小语种 —— 这才是「外国的都有」。
    //
    //  ⚠️ 三个坑：
    //  1) API 拒绝浏览器 UA（回一张 JS 挑战页），必须带自定义 UA，
    //     所以走 httpUaP 把 ua 透传到原生。
    //  2) 章节图片要先调 at-home/server 拿 baseUrl + hash，
    //     再拼 /data/<hash>/<文件名>；封面走 uploads.mangadex.org/covers。
    //  3) 标题/简介/作者都是多语言字典，得挑一个能显示的。
    // ═══════════════════════════════════════════════════════════

    var MD = {
        api: 'https://api.mangadex.org',
        upload: 'https://uploads.mangadex.org',
        ua: 'YuShu/1.0.32 (https://github.com/xike/yushu)',
        // 界面语言 → 优先取哪个翻译语种
        lang: 'zh'
    };

    function mdGet(path) {
        return httpUaP(MD.api + path, MD.ua, '').then(function (s) {
            try { return JSON.parse(s); } catch (e) { throw new Error('MangaDex 数据坏了'); }
        });
    }

    /** 多语言字典里挑一个能显示的：优先中文，再英文，再日文，最后取第一个 */
    function mdPick(dict, want) {
        if (!dict) return '';
        if (typeof dict === 'string') return dict;
        var order = [want || MD.lang, 'zh', 'zh-hk', 'en', 'ja', 'ko', 'ja-ro', 'es', 'fr', 'de'];
        for (var i = 0; i < order.length; i++) {
            if (dict[order[i]]) return dict[order[i]];
        }
        for (var k in dict) { if (dict.hasOwnProperty(k) && dict[k]) return dict[k]; }
        return '';
    }

    /**
     * 标题：优先中文，其次备用标题里的中文，最后才用主标题。
     *
     * ⚠️ 为什么不能直接 return mdPick(a.title)：
     * MangaDex 上大量国漫的「主标题」是拼音 ——
     * 比如《武炼巅峰》的主标题是 "Wǔ Liàn Diānfēng"，
     * 真正的中文名躺在 altTitles 里的 { zh: '武炼巅峰' }。
     * 原实现只要主标题非空就直接返回，于是搜索结果全是拼音，
     * 中文读者根本认不出是哪部，看着像「没搜到」。
     * 现在先把中文从主标题和备用标题里捞一遍，捞不到才退回主标题。
     */
    var MD_ZH_KEYS = ['zh', 'zh-hk', 'zh-hant', 'zh-tw'];
    function mdZhTitle(a) {
        var dicts = [a.title].concat(a.altTitles || []);
        for (var i = 0; i < dicts.length; i++) {
            var d = dicts[i];
            if (!d) continue;
            for (var k = 0; k < MD_ZH_KEYS.length; k++) {
                if (d[MD_ZH_KEYS[k]]) return d[MD_ZH_KEYS[k]];
            }
        }
        return '';
    }
    function mdTitle(a) {
        // 中文优先：有中文名就用中文名，没有才按原来的顺序挑
        var zh = mdZhTitle(a);
        if (zh) return zh;
        var t = mdPick(a.title);
        if (t) return t;
        var alt = a.altTitles || [];
        for (var i = 0; i < alt.length; i++) {
            var v = mdPick(alt[i]);
            if (v) return v;
        }
        return '未命名';
    }

    /** 封面文件名：从 relationships 里翻 cover_art */
    function mdCoverName(rel) {
        rel = rel || [];
        for (var i = 0; i < rel.length; i++) {
            if (rel[i] && rel[i].type === 'cover_art' && rel[i].attributes) {
                return rel[i].attributes.fileName || '';
            }
        }
        return '';
    }

    function mdCoverUrl(id, name) {
        if (!name) return '';
        return MD.upload + '/covers/' + id + '/' + name + '.512.jpg';
    }

    /** 状态码 → 中文 */
    var MD_STATUS = { ongoing: '連載中', completed: '已完结', hiatus: '休刊中', cancelled: '已腰斩' };

    /** 把 API 的一条 manga 记录变成列表卡片 */
    function mdCard(m) {
        var a = m.attributes || {};
        return {
            slug: m.id,
            mid: m.id,
            name: mdTitle(a),
            cover: mdCoverUrl(m.id, mdCoverName(m.relationships)),
            status: MD_STATUS[a.status] || '',
            year: a.year || '',
            lang: a.originalLanguage || '',
            source: 'md',
            sourceName: 'MangaDex',
            url: m.id
        };
    }

    /** 语言筛选：原始语种 */
    var MD_LANG = {
        ja: '日漫', ko: '韩漫', zh: '国漫', 'zh-hk': '港漫',
        en: '欧美', es: '西语', fr: '法语', de: '德语', it: '意语',
        ru: '俄语', 'pt-br': '葡语', ar: '阿语', th: '泰语',
        vi: '越南语', id: '印尼语'
    };

    SOURCES.md = {
        key: 'md',
        name: 'MangaDex',
        host: MD.api,
        // host 是给请求用的 API 域名（api.mangadex.org），
        // 但「关于」里该给用户看主站域名，所以单独给一个展示用字段。
        siteLabel: 'mangadex.org',
        canSearch: true,
        manga: true,

        /**
         * which = ja/ko/zh/en/es/fr/de/it/ru/pt-br/ar/th/vi/id
         * page 从 1 开始
         */
        rank: function (which, page) {
            var p = page || 1;
            var lim = 24;
            var q = '/manga?limit=' + lim + '&offset=' + ((p - 1) * lim)
                  + '&includes[]=cover_art'
                  + '&contentRating[]=safe&contentRating[]=suggestive'
                  + '&order[followedCount]=desc';
            if (which && which !== 'all') q += '&originalLanguage[]=' + encodeURIComponent(which);
            return mdGet(q).then(function (o) {
                var out = [];
                var d = (o && o.data) || [];
                for (var i = 0; i < d.length; i++) out.push(mdCard(d[i]));
                return out;
            });
        },

        search: function (kw) {
            var lim = 30;
            var q = '/manga?limit=' + lim
                  + '&includes[]=cover_art'
                  + '&contentRating[]=safe&contentRating[]=suggestive'
                  + '&title=' + encodeURIComponent(kw);
            return mdGet(q).then(function (o) {
                var out = [], d = (o && o.data) || [];
                for (var i = 0; i < d.length; i++) out.push(mdCard(d[i]));
                return out;
            });
        },

        detail: function (id) {
            var m = { slug: id, mid: id, source: 'md', sourceName: 'MangaDex', url: id };
            // 和 G站 一样带缓存，MangaDex 接口响应 1s 上下，来回点也难受
            return cachedCall('md:d:' + id, 10 * 60 * 1000, function () {
            return mdGet('/manga/' + encodeURIComponent(id)
                    + '?includes[]=cover_art&includes[]=author&includes[]=artist')
                .then(function (o) {
                    var d = (o && o.data) || {};
                    var a = d.attributes || {};
                    m.name = mdTitle(a);
                    m.cover = mdCoverUrl(id, mdCoverName(d.relationships));
                    m.status = MD_STATUS[a.status] || '';
                    m.intro = mdPick(a.description) || '';
                    m.year = a.year || '';
                    m.lang = a.originalLanguage || '';
                    m.cat = (a.tags || []).map(function (t) {
                        return mdPick(t.attributes && t.attributes.name);
                    }).filter(Boolean).slice(0, 6).join(' · ');
                    // 作者从 relationships 里取
                    var names = [];
                    var rel = d.relationships || [];
                    for (var i = 0; i < rel.length; i++) {
                        if (rel[i] && (rel[i].type === 'author' || rel[i].type === 'artist')
                                && rel[i].attributes && rel[i].attributes.name) {
                            var nm = rel[i].attributes.name;
                            if (names.indexOf(nm) < 0) names.push(nm);
                        }
                    }
                    m.author = names.join(' / ');
                    return m;
                });
            });
        },

        /** 目录：拿全部章节，优先界面语言，没有就退到英文 */
        toc: function (id) {
            function feed(lang, lim) {
                var q = '/manga/' + encodeURIComponent(id) + '/feed?limit=' + lim
                      + '&order[chapter]=asc&includes[]=scanlation_group'
                      + (lang ? ('&translatedLanguage[]=' + encodeURIComponent(lang)) : '');
                return mdGet(q);
            }
            return feed(MD.lang, 500).then(function (o) {
                var total = (o && o.total) || 0;
                var arr = (o && o.data) || [];
                // 中文没章节就退英文，再没有就全量
                if (!arr.length) {
                    return feed('en', 500).then(function (o2) {
                        if (o2 && o2.data && o2.data.length) return o2;
                        return feed('', 500);
                    });
                }
                // 章节太多就按 total 再抓一次全量
                if (total > arr.length) return feed(MD.lang, Math.min(total, 2000));
                return o;
            }).then(function (o) {
                var out = [];
                var d = (o && o.data) || [];
                for (var i = 0; i < d.length; i++) {
                    var a = d[i].attributes || {};
                    var ch = a.chapter;
                    var nm = a.title;
                    var label = ch ? ('第 ' + ch + ' 话') : '无序号';
                    if (nm) label += ' ' + nm;
                    out.push({
                        title: label,
                        url: d[i].id,
                        chapter: ch || '',
                        lang: a.translatedLanguage || '',
                        vol: a.volume || ''
                    });
                }
                return out;
            });
        },

        /** 章节图片：at-home/server → baseUrl + hash + 文件名 */
        images: function (chapterId) {
            return mdGet('/at-home/server/' + encodeURIComponent(chapterId)).then(function (o) {
                if (!o || !o.baseUrl) throw new Error('这一话拿不到图片地址');
                var c = o.chapter || {};
                var hash = c.hash, files = c.data || [];
                if (!hash || !files.length) throw new Error('这一话没有图片');
                var urls = [];
                for (var i = 0; i < files.length; i++) {
                    urls.push(o.baseUrl + '/data/' + hash + '/' + files[i]);
                }
                return { title: '', images: urls, prev: '', next: '', slug: chapterId };
            });
        }
    };

    // 规则型书源在这里统一注册：上面所有手写源都定义完了，
    // SOURCES 已成形，这时把 JSON 配置转成标准 source 挂进去。
    registerRuleSources(RULE_SOURCES);

    global.YuShuEngine = {
        sources: SOURCES,
        callNative: bridgeCall,
        dropCookieCache: dropCookieCache,
        getRank: getRank,
        onRankRefresh: onRankRefresh,
        ruleSources: RULE_SOURCES,
        registerRuleSources: registerRuleSources,
        setSourceFilter: setSourceFilter,
        makeRuleSource: makeRuleSource,
        searchAll: searchAll,
        searchStream: searchStream,
        cleanLines: cleanLines,
        isAd: isAd,
        fixMojibake: fixMojibake,
        hasNative: hasAndroid || hasIOS,
        http: httpP,
        manga: {
            // 漫画板专用入口，跟小说的 sources/searchAll 分开。
            // 两个源（G站 / MangaDex）各有各的接口，谁也别假装能顶替谁，
            // 所以每个动作都带 source 参数，源之间不混。
            sources: {
                gdm: { key: 'gdm', name: 'G站漫画', site: MH.site },
                md: { key: 'md', name: 'MangaDex', site: 'https://mangadex.org' }
            },
            /**
             * 合并后的分类条 —— 用户不再选源，这里一条全给。
             * 每个 key 后面跟着它在两个源里各自叫什么：
             *   gdm = G站的地区路径（null 表示 G站 没这一类）
             *   md  = MangaDex 的 originalLanguage（null 表示那边没这一类）
             */
            regions: [
                { key: 'all',  name: '全部',     gdm: null,  md: null },
                { key: 'cn',   name: '国漫',     gdm: 'cn',  md: 'zh' },
                { key: 'jp',   name: '日漫',     gdm: 'jp',  md: 'ja' },
                { key: 'kr',   name: '韩漫',     gdm: 'kr',  md: 'ko' },
                { key: 'west', name: '欧美',     gdm: null,  md: 'en' },
                { key: 'es',   name: '西语',     gdm: null,  md: 'es' },
                { key: 'fr',   name: '法语',     gdm: null,  md: 'fr' },
                { key: 'de',   name: '德语',     gdm: null,  md: 'de' },
                { key: 'it',   name: '意语',     gdm: null,  md: 'it' },
                { key: 'ru',   name: '俄语',     gdm: null,  md: 'ru' },
                { key: 'pt',   name: '葡语',     gdm: null,  md: 'pt-br' },
                { key: 'ar',   name: '阿语',     gdm: null,  md: 'ar' },
                { key: 'th',   name: '泰语',     gdm: null,  md: 'th' },
                { key: 'vi',   name: '越南语',   gdm: null,  md: 'vi' },
                { key: 'id',   name: '印尼语',   gdm: null,  md: 'id' },
                { key: 'qita', name: '其他',     gdm: 'qita', md: null }
            ],

            /** 老接口保留，仍然可以按源单独取 */
            gdmRegions: [
                { key: 'all', name: '全部' },
                { key: 'cn', name: '国漫' },
                { key: 'jp', name: '日漫' },
                { key: 'kr', name: '韩漫' },
                { key: 'qita', name: '其他' }
            ],

            list: function (src, which, page) {
                return (src === 'md') ? SOURCES.md.rank(which, page)
                                      : SOURCES.gdm.rank(which, page);
            },

            /**
             * 合并取：一个分类同时问两个源，谁有内容算谁的。
             * 不去重 —— 两个站的同一部漫画 id 不同、封面也不同，
             * 硬按名字去重反而会吃掉另一半结果。分组显示已经够清楚。
             * which='all' 时 G站 走榜单、MangaDex 走综合热门。
             */
            // ── 漫画预置数据 ──
            // 打包时抓好的分类首页跟着 APK 一起装进手机（comic-seed.js）。
            // 进 APP 立刻出图，网络那头在后台慢慢刷；刷到了再换上去。
            // 这样「打开漫画板先空白转圈几秒」不会发生，最差也是看到打包那天的内容。
            seedMerged: function (which, page, rank) {
                var seed = global.__COMIC_SEED;
                if (!seed) return null;
                var p = page || 1;
                // 两个源分开取，各取各的键：src|region|page|rank
                var g = seed['gdm|' + which + '|' + p + '|' + (rank || 'hots')] || null;
                var m = seed['md|' + which + '|' + p + '|' + (rank || 'hots')] || null;
                if (!g && !m) return null;
                var out = [];
                if (g && g.length) out.push({ src: 'gdm', name: 'G站漫画', list: g, more: true });
                if (m && m.length) out.push({ src: 'md', name: 'MangaDex', list: m, more: true });
                return out.length ? out : null;
            },

            /**
             * 本地秒搜：从打包进 APK 的预置数据里直接匹配名字。
             * 不急、不联网、不等任何接口 —— 调用后同一帧就能拿到结果。
             * 这是「摸鱼一两分钟就能看」的关键：点搜索先立刻出东西，
             * 网络那两路在后台慢慢补，补到了再追加/替换。
             */
            seedSearch: function (kw) {
                kw = String(kw || '').trim().toLowerCase();
                if (!kw) return [];
                var seed = global.__COMIC_SEED;
                if (!seed) return [];
                var seen = {}, out = [];
                for (var k in seed) {
                    if (!seed[k] || !seed[k].length) continue;
                    var src = k.split('|')[0];
                    for (var i = 0; i < seed[k].length; i++) {
                        var it = seed[k][i];
                        if (!it) continue;
                        var name = String(it.name || '');
                        if (!name) continue;
                        if (name.toLowerCase().indexOf(kw) < 0) continue;
                        var key = src + '|' + (it.slug || it.url || name);
                        if (seen[key]) continue;
                        seen[key] = 1;
                        out.push({
                            name: it.name,
                            cover: it.cover || '',
                            url: it.url || '',
                            slug: it.slug || '',
                            author: it.author || '',
                            source: src
                        });
                        if (out.length >= 60) break;
                    }
                    if (out.length >= 60) break;
                }
                return out;
            },

            listMerged: function (which, page, rank, srcs) {
                var self = this;
                var def = null, arr = self.regions || [];
                for (var i = 0; i < arr.length; i++) if (arr[i].key === which) def = arr[i];
                if (!def) def = { key: 'all', gdm: null, md: null };

                var p = page || 1;
                var jobs = [];

                // 关掉某个源（比如翻到第 2 页时 G站 那边没页了）就不发它的请求
                var useGdm = !srcs || srcs.gdm !== false;
                var useMd  = !srcs || srcs.md !== false;

                if (useGdm) {
                    // G站 没有这一类就直接给空，不去请求
                    if (which === 'all') {
                        jobs.push(SOURCES.gdm.rank(rank || 'hots', 1).then(function (r) {
                            return { src: 'gdm', name: 'G站漫画', list: r || [], more: false };
                        }, function () {
                            return { src: 'gdm', name: 'G站漫画', list: [], more: false };
                        }));
                    } else if (def.gdm) {
                        jobs.push(SOURCES.gdm.rank(def.gdm, p).then(function (r) {
                            return { src: 'gdm', name: 'G站漫画', list: r || [], more: (r || []).length > 0 };
                        }, function () {
                            return { src: 'gdm', name: 'G站漫画', list: [], more: false };
                        }));
                    }
                }

                // ⚠️ 这里不能写 def.md || 'all'：
                // 表里 md:null 的意思是「MangaDex 没有这一类」（比如「其他」），
                // 兜底成 'all' 会把它变成「全部」，结果 G站 的其他分类里混进一堆 MangaDex。
                // 只有 which 真的是 'all' 时，才让 MangaDex 走综合热门。
                if (useMd) {
                    var mdWhich = (which === 'all') ? 'all' : def.md;
                    if (mdWhich) {
                        jobs.push(SOURCES.md.rank(mdWhich, p).then(function (r) {
                            return { src: 'md', name: 'MangaDex', list: r || [], more: (r || []).length > 0 };
                        }, function () {
                            return { src: 'md', name: 'MangaDex', list: [], more: false };
                        }));
                    }
                }

                return Promise.all(jobs);
            },
            /** 单源搜 */
            searchOne: function (src, kw) {
                return (src === 'md') ? SOURCES.md.search(kw) : SOURCES.gdm.search(kw);
            },
            /**
             * 双源并发搜。两路各自独立，任何一路先回来就先把它交给界面。
             * onPartial(groupsSoFar) 会在每次有源返回时被调用一次，
             * 所以用户不用等最慢的那一路 —— 这是「点搜索立刻看到东西」的关键。
             * 全部结束（含失败/超时）后，返回的 Promise 再 resolve 一次最终结果，
             * 调用方可以只用 onPartial，也可以等最终的。
             */
            search: function (kw, onPartial) {
                var got = [];
                var started = Date.now();
                function one(src, name, p) {
                    return p.then(function (r) {
                        var g = { src: src, name: name, list: r || [] };
                        got.push(g);
                        if (onPartial) { try { onPartial(got.slice(), g); } catch (e) {} }
                        return g;
                    }, function () {
                        var g = { src: src, name: name, list: [], failed: true };
                        got.push(g);
                        if (onPartial) { try { onPartial(got.slice(), g); } catch (e) {} }
                        return g;
                    });
                }
                var jobs = [
                    one('gdm', 'G站漫画', SOURCES.gdm.search(kw)),
                    one('md', 'MangaDex', SOURCES.md.search(kw))
                ];
                return Promise.all(jobs).then(function () {
                    // 按固定顺序还回去，界面分组顺序才稳定（G站在前）
                    var out = [];
                    for (var i = 0; i < jobs.length; i++) {
                        for (var j = 0; j < got.length; j++) {
                            if (got[j].src === (i === 0 ? 'gdm' : 'md')) out.push(got[j]);
                        }
                    }
                    return out;
                });
            },
            detail: function (src, url) {
                return (src === 'md') ? SOURCES.md.detail(url) : SOURCES.gdm.detail(url);
            },
            toc: function (src, url) {
                return (src === 'md') ? SOURCES.md.toc(url) : SOURCES.gdm.toc(url);
            },
            images: function (src, url) {
                return (src === 'md') ? SOURCES.md.images(url) : SOURCES.gdm.images(url);
            },
            // 看图必须带 Referer，否则 CDN 给的是占位图（MangaDex 不需要）
            referer: MH.ref
        }
    };

})(window);
