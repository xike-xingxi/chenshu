# 沉书 · 全网小说阅读器

安卓 + iOS 双端，同一套前端，可搜索、阅读、下载离线、导出 TXT。
针对被封禁小说（如《蛊真人》）做了专门的书源适配。

## 已实测可用的书源

| 书源 | 域名 | 搜索 | 《蛊真人》 | 备注 |
|---|---|---|---|---|
| 笔趣阁 | www.bpshu.cc | ✅ | 2388 章 | 结构规整，正文分页自动拼接 |
| 飘天文学 | www.ptwxz.net | ❌ | 2367 章 | 搜索被验证页挡，按书号直连 |

两个源都验证过：正文抓取干净，**残留广告 0 行**。

## 反爬处理（这是能读到的关键）

- **同域限速 2.6 秒**：飘天文学连打 20 次会被 Cloudflare 全拦成 403，间隔 3 秒则 100% 成功。
  限速在原生层做（同域串行排队），网页层只管发。
- **必带 Referer**：不带部分源站直接 403。
- **手动跟重定向**：源站经常 301 到 http，`HttpURLConnection` 不跨协议跟。
- **偶发 500 自动重试**：退避 1.2~2 秒重试 2 次。

## 去广告

两层过滤：
1. 文本层：`isAd()` 逐行匹配 30+ 条规则（「天才一秒记住」「首发域名」「最新章节请」「无弹窗免费阅读」「当前浏览器转码失败」等），含 URL 且中文少于 8 字判为广告。
2. 结构层：只取 `<article>` / `<p>` 正文区，`<script>/<style>` 先剔除。

## 广告太多的源已排除

biquge365（搜索 15 秒限流 + alert）、22biqu（域名停放成广告页）、
biquge5200 / 69shu / bqkan8（搜索 404 或要登录）、xbiquge.bz（假搜索）。

## 构建安卓 APK

```bash
bash build.sh
```

产物：`build/yushu-1.0.0.apk`

依赖（Termux）：`aapt2 d8 apksigner openjdk-17 zip`
android.jar 在 `/data/data/com.dsh.android/files/sdk/platforms/android-33/`

**没有 gradle、没有 zipalign、没有 Android Studio**，全手工 aapt2 → d8 → apksigner。

## 兼容性

- **minSdk 21**（Android 5.0），实测目标 Android 11 及以下
- 前端纯 ES5，零依赖，不用箭头函数 / let / const / class / 模板字符串
- CSS 不用 `aspect-ratio`（改 padding-top 撑高），CSS 变量全部带兜底值，主题改内联样式
- dex 格式 035，d8 `--min-api 21`

## iOS

见 [ios/README.md](ios/README.md)。同一套前端，两条路：
- PWA（要配转发代理绕 CORS）
- WKWebView 壳（原生发请求，无 CORS 问题，推荐）

`ios/` 里有完整的 `ViewController.swift` / `Bridge.swift` / `Info.plist` / `AppDelegate.swift`。

## 目录结构

```
yushu/
├── app/
│   ├── AndroidManifest.xml
│   ├── java/com/xike/yushu/
│   │   ├── MainActivity.java     WebView 壳 + 返回键桥
│   │   ├── Bridge.java           HTTP（限速/重定向/编码）+ 文件存储
│   │   └── AdFilter.java         广告文本过滤
│   ├── res/                      图标、strings
│   └── assets/web/               ★ 前端（Android / iOS 共用）
│       ├── index.html
│       ├── app.css
│       ├── app.js                书架/搜索/详情/目录/阅读器/下载
│       └── engine.js             书源引擎（规则表，可扩展）
├── ios/                          iOS 壳
├── tools/                        探测与验证脚本（不打包进 APK）
│   ├── engine.py                 书源原型（Python 版，规则来源）
│   ├── verify_sources.py         书源全链路验证
│   ├── SOURCES.md                书源实测记录
│   └── js/                       Node 端到端测试
├── build.sh
└── keystore.jks                  签名（密码见 src/.signing，不入库，升级要用同一个）
```

## 加书源

在 `engine.js` 里加一个对象：

```js
SOURCES.xxx = {
    key: 'xxx', name: '站名', host: 'https://...', canSearch: true,
    search: function(kw) { ... },   // 返回 [{url,name,cat,source,sourceName}]
    detail: function(url) { ... },  // 返回 {name,author,status,cover,intro}
    toc: function(url) { ... },     // 返回 [{url,title,n}]
    content: function(url) { ... }  // 返回 [段落字符串]
};
```

`content` 里用 `cleanLines()` 过一遍就能自动去广告。

## 签名

```
alias: yushu
storepass / keypass: 见 src/.signing（已在 .gitignore 中，不入库）
SHA-256: 310e05f5a3191ccc8c767100c10250816a71e140d52fd6905af5240cfff2a3f4
```

升级版本必须用同一个 keystore，否则装不上（签名冲突）。
