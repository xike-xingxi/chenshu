#!/usr/bin/env node
// 打包前抓 6 个榜单，写进 app/assets/web/rank-seed.js。
//
// 目的：让「打开 APP」这一下永远不用等网络。
// 榜单数据跟 APK 一起装进手机，引擎启动直接读 window.__RANK_SEED，
// 界面立刻有书脊和推荐；真实数据在后台慢慢刷新，刷到了再悄悄换上去。
//
// 抓不到（断网 / 源站改版）不报错、不阻断构建，直接沿用上一次的文件。
// 这样最差的结果也只是"看到上次打包时的榜"，绝不是一个白屏。

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');

var HOST = 'https://www.linovelib.com';
var OUT = path.join(__dirname, '..', 'app', 'assets', 'web', 'rank-seed.js');
var RANKS = ['goodnum', 'monthvisit', 'weekvisit', 'postdate', 'newhot', 'lastupdate'];
// 每个榜预抓几页。「换一批」就是翻页，有预置才不会在弱网下点了没反应。
var MAX_PAGE = 3;

function get(url, timeoutMs) {
  return new Promise(function (resolve) {
    var req = null;
    try {
      var mod = url.indexOf('https:') === 0 ? https : http;
      req = mod.get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Linux; Android 13)',
          'Referer': HOST + '/'
        },
        timeout: timeoutMs || 15000
      }, function (r) {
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

// 和 engine.js 里 bl.rank 的解析保持同一套正则，改一处要两边一起改
function parseRank(html) {
  var out = [], re = /<div class="rank_d_list[^"]*">([\s\S]*?)(?=<div class="rank_d_list|$)/g, m;
  while ((m = re.exec(html))) {
    var b = m[1];
    var nm = b.match(/class="rank_d_b_name"[^>]*>\s*<a href="([^"]+)"[^>]*>([^<]+)<\/a>/);
    if (!nm) continue;
    var au = b.match(/class="rank_d_b_cate"[^>]*title="([^"]*)"/);
    var cv = b.match(/data-original="([^"]+)"/);
    out.push({
      url: HOST + nm[1],
      name: unesc(nm[2]).trim(),
      author: au ? unesc(au[1]).trim() : '',
      cover: cv ? cv[1] : '',
      cat: '轻小说',
      intro: '',
      source: 'bl',
      sourceName: '哔哩轻小说'
    });
  }
  return out;
}

(async function () {
  var data = {};
  var okCount = 0;

  for (var i = 0; i < RANKS.length; i++) {
    var which = RANKS[i];
    var line = '  ' + which.padEnd(12);
    var any = false;
    for (var pg = 1; pg <= MAX_PAGE; pg++) {
      // 源站有瞬时抖动（偶尔返回空/超时），失败重试 2 次再放弃
      var list = [];
      for (var tryN = 0; tryN < 3 && !list.length; tryN++) {
        if (tryN) await sleep(700 * tryN);
        var html = await get(HOST + '/top/' + which + '/' + pg + '.html');
        list = html ? parseRank(html) : [];
      }
      if (list.length) {
        data[which + '|' + pg] = list;
        any = true;
        line += 'p' + pg + '=' + list.length + ' ';
      } else {
        line += 'p' + pg + '=失败 ';
      }
    }
    if (any) okCount++;
    console.log(line);
  }

  // 一本都没抓到就别覆盖，保留上一次的预置文件
  if (!okCount) {
    console.log('  全部失败，沿用已有文件');
    process.exit(0);
  }

  var body = '// 预置榜单：装进 APK，进 APP 秒出内容，不用等网络。\n' +
    '// 由 tools/fetch-rank-seed.js 在打包前生成，别手改。\n' +
    '// 真实数据仍会在后台自动刷新。\n' +
    'window.__RANK_SEED = ' + JSON.stringify(data) + ';\n' +
    'window.__RANK_SEED_AT = ' + Date.now() + ';\n';

  fs.writeFileSync(OUT, body, 'utf8');
  console.log('  ✔ 写入 ' + okCount + '/6 个榜单，' + Math.round(body.length / 1024) + ' KB');
})();
