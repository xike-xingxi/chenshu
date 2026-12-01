#!/usr/bin/env node
// 打包前把漫画首页要用的数据抓下来，写进 app/assets/web/comic-seed.js。
//
// 目的和 rank-seed.js 一样，但范围更大：
//   小说那边只预抓榜单；漫画这边连「分类首页」一起抓，
//   因为漫画首页一进来就是「全部/国漫/日漫/…」每个分类一屏内容。
//
// 进 APK 之后，首页直接从 window.__COMIC_SEED 读，立刻出图；
// 真实数据在后台刷新，刷到了再悄悄换上去。
//
// 抓不到（断网 / 源站改版）不报错、不阻断构建，直接沿用上一次的文件。
// 最差的结果也只是「看到打包那天的内容」，绝不是一个白屏转圈。

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');

var OUT = path.join(__dirname, '..', 'app', 'assets', 'web', 'comic-seed.js');

// ── 要预抓的格子 ──
// key 必须和 engine.js 里 listMerged 拼出来的键一致： region + '|' + page + '|' + rank
// G站 分类页每页 18 部，抓 2 页够撑到用户翻页；
// MangaDex 每页 24 部，同样抓 2 页。
var PAGES = 2;

// G站（godamh.com）的榜单/分类
var GDM = {
  host: 'https://godamh.com',
  regions: ['cn', 'jp', 'kr', 'qita'],
  ranks: ['hots', 'dayup', 'newss']
};

// MangaDex 的语言代码
var MD_LANG = ['zh', 'ja', 'ko', 'en', 'es', 'fr', 'de', 'it', 'ru', 'pt-br', 'ar', 'th', 'vi', 'id'];

// 和 engine.js 里 MD_UA 保持一致
var MD_UA = 'YuShu/3.0.0 (https://github.com/xike/yushu)';
var MD_API = 'https://api.mangadex.org';

var UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

function get(url, opts) {
  opts = opts || {};
  return new Promise(function (resolve) {
    var req = null;
    var ua = opts.ua || UA;
    var headers = { 'User-Agent': ua };
    if (opts.referer) headers['Referer'] = opts.referer;
    try {
      var mod = url.indexOf('https:') === 0 ? https : http;
      req = mod.get(url, { headers: headers, timeout: opts.timeout || 20000 }, function (r) {
        // 跟随一次重定向就够，这些站不会连环跳
        if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location) {
          var nx = r.headers.location;
          if (nx.indexOf('http') !== 0) {
            var base = url.match(/^(https?:\/\/[^\/]+)/);
            nx = base[1] + (nx.charAt(0) === '/' ? '' : '/') + nx;
          }
          r.resume();
          return get(nx, opts).then(resolve);
        }
        var d = '';
        r.setEncoding('utf8');
        r.on('data', function (c) { d += c; });
        r.on('end', function () { resolve(d); });
      });
      req.on('error', function () { resolve(''); });
      req.on('timeout', function () { req.destroy(); resolve(''); });
    } catch (e) {
      resolve('');
    }
  });
}

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function unesc(s) {
  return String(s || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ');
}

// ── G站 卡片解析 ──
// ⚠️ 和 engine.js 的 mhCards 必须一字不差地对齐：两边解析出不一样的结果，
//    预置数据和线上数据就会长得不一样，用户会看到「翻页后卡片变大/变小」。
function parseGdmCards(html) {
  var out = [], re = /<a href="\/manga\/([^"\/]+)"[^>]*>([\s\S]*?)<\/a>/g, m;
  while ((m = re.exec(html))) {
    var inner = m[2];
    if (inner.length > 3000) continue;      // 整块推荐区，不是卡片
    var nm = inner.match(/<h3[^>]*class="[^"]*cardtitle[^"]*"[^>]*>([^<]*)</);
    if (!nm) continue;
    var cv = inner.match(/<img[^>]+src="([^"]+)"/);
    out.push({
      slug: m[1],
      name: unesc(nm[1]).replace(/\s+/g, ' ').trim(),
      cover: cv ? cv[1] : '',
      source: 'gdm',
      sourceName: 'G站漫画',
      url: GDM.host + '/manga/' + m[1]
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

// ── MangaDex ──
// ⚠️ 字段必须和 engine.js 的 mdCard 一模一样，否则预置卡片和线上卡片长得不一样。
var MD_UPLOAD = 'https://uploads.mangadex.org';
var MD_STATUS = { ongoing: '連載中', completed: '已完结', hiatus: '休刊中', cancelled: '已腰斩' };

function mdPick(dict, want) {
  if (!dict) return '';
  if (typeof dict === 'string') return dict;
  var order = [want || '', 'zh', 'zh-hk', 'en', 'ja', 'ko', 'ja-ro', 'es', 'fr', 'de'];
  for (var i = 0; i < order.length; i++) {
    if (dict[order[i]]) return dict[order[i]];
  }
  for (var k in dict) { if (dict.hasOwnProperty(k) && dict[k]) return dict[k]; }
  return '';
}

function mdTitle(a) {
  var t = mdPick(a.title);
  if (t) return t;
  var alt = a.altTitles || [];
  for (var i = 0; i < alt.length; i++) {
    var v = mdPick(alt[i]);
    if (v) return v;
  }
  return '未命名';
}

function mdCoverName(rel) {
  rel = rel || [];
  for (var i = 0; i < rel.length; i++) {
    if (rel[i] && rel[i].type === 'cover_art' && rel[i].attributes) {
      return rel[i].attributes.fileName || '';
    }
  }
  return '';
}

function mdCard(m) {
  var a = m.attributes || {};
  var cn = mdCoverName(m.relationships);
  return {
    slug: m.id,
    mid: m.id,
    name: mdTitle(a),
    cover: cn ? (MD_UPLOAD + '/covers/' + m.id + '/' + cn + '.512.jpg') : '',
    status: MD_STATUS[a.status] || '',
    year: a.year || '',
    lang: a.originalLanguage || '',
    source: 'md',
    sourceName: 'MangaDex',
    url: m.id
  };
}

function parseMdList(json) {
  var o;
  try { o = JSON.parse(json); } catch (e) { return []; }
  var arr = (o && o.data) || [], out = [];
  for (var i = 0; i < arr.length; i++) {
    var m = arr[i];
    if (!m || m.type !== 'manga') continue;
    var c = mdCard(m);
    if (!c.name || c.name === '未命名') continue;
    out.push(c);
  }
  return out;
}

async function mdRank(lang, page, rank) {
  // ⚠️ 必须和 engine.js 的 SOURCES.md.rank 完全一致：
  //    用 originalLanguage[]（原始语种），不是 availableTranslatedLanguage[]；
  //    排序固定 followedCount，MangaDex 那边不接受别的（预置和线上必须同一条查询，
  //    否则首屏是 A 那一批、刷新完变 B 那一批，看起来像"内容跳了"）。
  var lim = 24;
  var url = MD_API + '/manga?limit=' + lim + '&offset=' + ((page - 1) * lim) +
    '&includes[]=cover_art' +
    '&contentRating[]=safe&contentRating[]=suggestive' +
    '&order[followedCount]=desc';
  if (lang && lang !== 'all') url += '&originalLanguage[]=' + encodeURIComponent(lang);
  // 跟 engine.js 一样用 MangaDex 认的 UA，浏览器 UA 会被拦
  var body = await get(url, { ua: MD_UA, timeout: 25000 });
  return parseMdList(body);
}

async function gdmRank(which, page, rank) {
  // ⚠️ 必须和 engine.js 的 SOURCES.gdm.rank 走同一个 URL：
  //    分类页 /manga-genre/<key>[/page/N]，榜单页 /<rank>。
  //    G站 只有 cn/jp/kr/qita 这四个分类键，别的要当榜单处理。
  var url;
  var genre = { cn: 1, jp: 1, kr: 1, qita: 1 };
  if (genre[which]) {
    url = GDM.host + '/manga-genre/' + which + (page > 1 ? ('/page/' + page) : '');
  } else {
    url = GDM.host + '/' + (rank || 'hots');
  }
  var body = await get(url, { referer: GDM.host + '/' });
  return parseGdmCards(body);
}

// ── 主流程 ──
async function main() {
  var seed = {};
  var ok = 0, fail = 0;

  // 1) 全部 = G站 榜单 + MangaDex 综合
  for (var pi = 1; pi <= PAGES; pi++) {
    for (var ri = 0; ri < GDM.ranks.length; ri++) {
      var rk = GDM.ranks[ri];
      console.log('抓 G站 全部/' + rk + ' 第' + pi + '页 …');
      var gl = await gdmRank('all', pi, rk);
      if (gl.length) {
        seed['gdm|all|' + pi + '|' + rk] = gl;
        ok++; console.log('  → ' + gl.length + ' 部');
      } else { fail++; console.log('  → 空'); }
      await sleep(300);
    }
  }

  for (var pi2 = 1; pi2 <= PAGES; pi2++) {
    for (var ri2 = 0; ri2 < GDM.ranks.length; ri2++) {
      var rk2 = GDM.ranks[ri2];
      console.log('抓 MangaDex 全部/' + rk2 + ' 第' + pi2 + '页 …');
      var ml = await mdRank('all', pi2, rk2);
      if (ml.length) {
        seed['md|all|' + pi2 + '|' + rk2] = ml;
        ok++; console.log('  → ' + ml.length + ' 部');
      } else { fail++; console.log('  → 空'); }
      await sleep(500);
    }
  }

  // 2) 各分类
  var regions = ['cn', 'jp', 'kr', 'qita', 'west', 'es', 'fr', 'de', 'it', 'ru', 'pt', 'ar', 'th', 'vi', 'id'];
  for (var i = 0; i < regions.length; i++) {
    var rg = regions[i];
    for (var p = 1; p <= PAGES; p++) {
      // G站：只有国漫/日漫/韩漫/其他
      if (['cn', 'jp', 'kr', 'qita'].indexOf(rg) >= 0) {
        console.log('抓 G站 ' + rg + ' 第' + p + '页 …');
        var r = await gdmRank(rg, p, 'hots');
        if (r.length) { seed['gdm|' + rg + '|' + p + '|hots'] = r; ok++; console.log('  → ' + r.length); }
        else { fail++; console.log('  → 空'); }
        await sleep(300);
      }
      // MangaDex：按语种
      var langMap = {
        cn: 'zh', jp: 'ja', kr: 'ko', west: 'en', es: 'es', fr: 'fr', de: 'de',
        it: 'it', ru: 'ru', pt: 'pt-br', ar: 'ar', th: 'th', vi: 'vi', id: 'id', qita: null
      };
      var lg = langMap[rg];
      if (lg) {
        console.log('抓 MangaDex ' + rg + ' 第' + p + '页 …');
        var m2 = await mdRank(lg, p, 'hots');
        if (m2.length) { seed['md|' + rg + '|' + p + '|hots'] = m2; ok++; console.log('  → ' + m2.length); }
        else { fail++; console.log('  → 空'); }
        await sleep(500);
      }
    }
  }

  var keys = Object.keys(seed);
  if (!keys.length) {
    console.log('\n一条都没抓到，保留旧文件不动。');
    return;
  }

  var total = 0;
  keys.forEach(function (k) { total += seed[k].length; });

  var js = '// 预置漫画数据：装进 APK，进 APP 秒出内容，不用等网络。\n' +
    '// 由 tools/make-comic-seed.js 在打包前生成，别手改。\n' +
    '// 真实数据仍会在后台自动刷新。\n' +
    'window.__COMIC_SEED = ' + JSON.stringify(seed) + ';\n' +
    'window.__COMIC_SEED_AT = ' + Date.now() + ';\n';

  fs.writeFileSync(OUT, js, 'utf8');
  console.log('\n写入 ' + OUT);
  console.log('  格子 ' + keys.length + ' 个，共 ' + total + ' 部漫画，' +
    Math.round(fs.statSync(OUT).size / 1024) + ' KB');
  console.log('  成功 ' + ok + ' / 失败 ' + fail);
}

main().catch(function (e) {
  console.log('生成失败：' + (e && e.message));
  console.log('保留旧文件不动。');
});
