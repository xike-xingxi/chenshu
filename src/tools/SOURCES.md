# 书源实测记录（2026-11-13）

## 已通过全链路验证的源

### 1. 笔趣阁 ibiquge.cc
- 搜索：GET `/search.php?q=<kw>`，结果 `<h3><a href="/73917/">[武侠]蛊真人</a>`
- 详情：GET `/<bookid>/`，`<h1>` 书名、`作者：<span>蛊真人</span>`
- 目录：`/<bookid>/`、`/index_2.html` ... 分页，每页 113 章
- 正文：`<article>...</article>`，分页 `xxxx_2.html`、`xxxx_3.html`，跟 `id="next1"`
- 广告：正文干净，仅有「第(1/3)页」分页标记需过滤
- 蛊真人：`/73917/`，112 章，可读

### 2. 飘天文学 ptwxz.net
- 搜索：POST `/modules/article/search.php`（有「访问验证」拦截，**不可用**）
  但可直接用书号访问
- 详情：GET `/<bookid>/`，`og:novel:author`、`og:novel:status`、`og:image`、`meta description`
- 目录：GET `/<bookid>/index.html`，2381 条链接但**顺序乱、有重复**，
  需按「第N节/章」解析数字后排序去重 → 945 章
- 正文：`<p>` 段落，干净，但有**拼音替换乱码**（春秋→chūn秋、日→rì）
- 蛊真人：`/64898136783/`，945 章，可读
- ⚠️ Cloudflare：连打 20 次全 403，间隔 3 秒则 100% 成功 → **必须域级限速 ≥2.6s**

## 被排除的源
- biquge365.net：搜索 15 秒间隔 + alert，且搜不到蛊真人
- 22biqu.com：域名已停放（Namecheap 广告页）
- b520.cc / biquge5200.cc / 69shu.pro / bqkan8.com：搜索接口 404 或需登录
- xbiquge.bz：搜索返回固定结果（假搜索）
