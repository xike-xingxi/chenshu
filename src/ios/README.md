# 御书 · iOS 端

前端代码（`app/assets/web/`）是同一套，iOS 只需要一个壳去承载它。
下面两条路，选一条就能上机。

## 路线 A：PWA（不用 Xcode，不用开发者账号，5 分钟）

适合「我现在就想在 iPhone 上用」。

1. 把 `app/assets/web/` 四个文件传到任意静态托管：
   - 自己的服务器 / VPS
   - GitHub Pages（免费，`https://<user>.github.io/yushu/`）
   - Cloudflare Pages（免费）
   - Vercel / Netlify（免费）
2. Safari 打开那个网址 → 分享按钮 → **添加到主屏幕**
3. 从主屏幕图标启动，就是全屏 App 的样子（`apple-mobile-web-app-capable`）

**限制**：Safari 里 fetch 跨域受 CORS 限制，小说站不返回 CORS 头，
所以纯 PWA **抓不了**。要么配一个自己的转发代理（见下），要么走路线 B。

## 路线 B：WKWebView 壳（真正的原生 App）

同一套前端放进 WKWebView，原生层发 HTTP 请求，CORS 就不存在了。

### 需要的文件

```
Yushu/
├── Yushu.xcodeproj/
├── Yushu/
│   ├── AppDelegate.swift
│   ├── ViewController.swift      ← 见下方
│   ├── Bridge.swift              ← 见下方
│   ├── Info.plist
│   └── web/                      ← 直接拷 app/assets/web/ 四个文件
│       ├── index.html
│       ├── app.css
│       ├── app.js
│       └── engine.js
```

### 建工程步骤

1. Xcode → New Project → iOS → App
2. Product Name: `Yushu`，Interface: **Storyboard**（不是 SwiftUI，省事）
3. Deployment Target: **iOS 12.0**（覆盖老 iPhone）
4. 把 `web/` 文件夹拖进工程，勾选 **Copy items if needed** + **Create folder references**
   （folder reference 很重要，否则子目录会丢）
5. 用下面的 ViewController.swift / Bridge.swift 替换默认文件
6. Info.plist 加：
   ```xml
   <key>NSAppTransportSecurity</key>
   <dict>
     <key>NSAllowsArbitraryLoads</key><true/>
   </dict>
   ```
   （小说站大量 http，不加这个连不上）
7. 真机运行：Xcode → 选你的 iPhone → Run。免费账号 7 天要重签一次。

### 上架 App Store？

**不要想。** 抓盗版小说站的内容过不了审核。自用就 sideload：
- 免费 Apple ID：Xcode 直接装，7 天有效，重装即可
- 付费开发者账号（$99/年）：能装 1 年，还能用 TestFlight 分发给朋友
- AltStore / Sideloadly：不越狱自签，7 天续一次

### 代理方案（如果一定要走 PWA）

写个转发服务，绕开 CORS：

```js
// Cloudflare Worker，免费额度够个人用
export default {
  async fetch(req) {
    const url = new URL(req.url);
    const target = url.searchParams.get('url');
    if (!target) return new Response('missing url', { status: 400 });

    const r = await fetch(target, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
        'Referer': new URL(target).origin + '/',
      },
    });
    return new Response(r.body, {
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Content-Type': 'text/html; charset=utf-8',
      },
    });
  },
};
```

然后把 `engine.js` 里的 `NativeBridge.fetch` 换成走这个 Worker。
Worker 免费额度 10 万次/天，够看很久。

## 已验证的兼容点

- 前端零依赖、纯 ES5，iOS 12 的 WKWebView 完全支持
- 不用 CSS 变量（已改内联样式），iOS 12 也没问题
- `env(safe-area-inset-*)` iOS 11+ 支持，刘海屏正常
- 阅读器主题、字号、行距都在 JS 里控制，不依赖 CSS 特性
