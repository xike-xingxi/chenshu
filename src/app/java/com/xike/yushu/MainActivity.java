package com.xike.yushu;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.JsResult;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.ImageView;

import java.net.HttpURLConnection;

public class MainActivity extends Activity {

    private WebView web;
    private Bridge bridge;
    private ImageView splash;   // 启动图，网页渲染出来后就移除

    @Override
    protected void onActivityResult(int reqCode, int resultCode, Intent data) {
        super.onActivityResult(reqCode, resultCode, data);
        if (bridge != null) bridge.onActivityResult(reqCode, resultCode, data);
    }

    @Override
    public void onRequestPermissionsResult(int reqCode, String[] perms, int[] results) {
        super.onRequestPermissionsResult(reqCode, perms, results);
        if (bridge != null) bridge.onRequestPermissionsResult(reqCode, perms, results);
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);

        // 状态栏跟 App 主色走
        Window w = getWindow();
        if (Build.VERSION.SDK_INT >= 21) {
            w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            // 启动时两条系统栏也透明 —— 让启动图一直铺到屏幕最上下边。
            // 原来这里钉的是 #5AA9F0 亮蓝，启动那一瞬间图是满屏的，
            // 但顶上和底下各压着一条蓝边，看着就是「蓝屏 + 一张图」。
            // 网页渲染出来之后，状态栏/导航栏颜色由前端自己接管。
            w.setStatusBarColor(Color.TRANSPARENT);
            w.setNavigationBarColor(Color.TRANSPARENT);
        }
        // 内容延伸到系统栏后面（不叠黑色纱——FLAG_TRANSLUCENT_* 自带一层
        // 黑色渐变 scrim，会把蓝色状态栏压暗成黑条，所以只用 LAYOUT_* 标志）。
        if (Build.VERSION.SDK_INT >= 16) {
            w.getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                    | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                    | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        }

        // Android 13+ 要求显式申请通知权限，否则前台服务的通知不显示。
        // 不申请也能跑，但系统可能把「没有通知的前台服务」判成异常，
        // 所以启动时问一次（拒绝了也不影响下载，只是后台保活弱一点）。
        if (Build.VERSION.SDK_INT >= 33) {
            try {
                if (checkSelfPermission("android.permission.POST_NOTIFICATIONS")
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{"android.permission.POST_NOTIFICATIONS"}, 9001);
                }
            } catch (Throwable ignored) {}
        }

        // Android 10 及以下：WRITE_EXTERNAL_STORAGE 是「危险权限」，必须运行时申请。
        // 1.0.30 就死在这儿 —— 它以为 sdk<30 自动就有权限，从来没申请过，
        // 结果写公共目录必然失败、静默掉回私有目录，而界面上又只显示
        // 「去授权所有文件访问」（sdk<30 上那个按钮直接 return，什么都不做）。
        // 现在启动时真申请一次；不给就算了，Bridge 会自己退到私有目录。
        if (Build.VERSION.SDK_INT <= 29) {
            try {
                if (checkSelfPermission("android.permission.WRITE_EXTERNAL_STORAGE")
                        != android.content.pm.PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[]{
                            "android.permission.WRITE_EXTERNAL_STORAGE",
                            "android.permission.READ_EXTERNAL_STORAGE"}, 9002);
                }
            } catch (Throwable ignored) {}
        }

        // Android 11+：写公共目录只剩「所有文件访问」这一条路。
        // 这个权限不能弹窗，只能把用户送到设置页 —— 但**不在启动时弹**，
        // 一装上去就跳设置页会把人吓一跳。入口放在「我的 → 关于沉书」里，
        // 谁在意路径谁自己去点。没授权也能正常用（存 App 私有目录）。

        FrameLayout root = new FrameLayout(this);

        // ── 启动画面：满屏铺一张图，不露底色、不叠图标 ──
        // 星稀要的是「启动时只看到我给的图」，所以这里放一个 ImageView 铺满全屏
        // 盖在最底下；WebView 背景设透明，网页还没渲染出来时露出的就是这张图。
        // 原来这里是 root 铺 #5AA9F0 亮蓝 + web 也铺同一块蓝，所以启动先闪一屏蓝。
        splash = new ImageView(this);
        splash.setScaleType(ImageView.ScaleType.CENTER_CROP);
        splash.setImageResource(R.drawable.splash);
        // 图铺满整屏，包括状态栏/导航栏后面（上面已经开了 LAYOUT_FULLSCREEN）
        root.addView(splash, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT));
        // 底色兜底成深色：万一图没解出来也不会冒出一块亮蓝
        root.setBackgroundColor(Color.parseColor("#1F1F1F"));

        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setTextZoom(100);
        if (Build.VERSION.SDK_INT >= 21) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        // 让网页自己处理安全区
        // WebView 调试只在 debuggable 构建开启，正式包关闭，避免本地数据被 DevTools 读出
        if (Build.VERSION.SDK_INT >= 19) {
            WebView.setWebContentsDebuggingEnabled(
                    (getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0);
        }

        // WebView 透明：网页绘制出来之前，透出来的是底下那张启动图。
        // 网页 body/html 自带 #1F1F1F 实色，一旦渲染就把图盖掉了，
        // 所以这里透明不会影响正常使用，只是让启动那段不闪蓝。
        web.setBackgroundColor(Color.TRANSPARENT);

        // 软件渲染试过了：黑带没消，反而整页卡到划不动，撤掉。
        // 结论记在这：那条黑带不是 CSS 能碰到的层面（计算样式、采样都说蓝色，
        // 屏幕上却是黑的，而且那块还残留旧画面），是这台设备 WebView 的
        // 合成层问题。绕开的办法是——不要在那块区域放任何内容。
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);

        bridge = new Bridge(this, web);
        web.addJavascriptInterface(bridge, "NativeBridge");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView v, String url) {
                super.onPageFinished(v, url);
                // 页面首帧之后再推一次：太早推会被后续渲染覆盖掉
                pushInsets();
                // 网页已经能自己画背景了，把启动图撤掉，别让它常驻内存。
                // 用 post 而不是立刻移除：onPageFinished 时首帧还没真正上屏，
                // 立刻移除会在中间露一瞬底色。
                if (splash != null) {
                    final ImageView sp = splash;
                    splash = null;
                    v.postDelayed(new Runnable() {
                        @Override public void run() {
                            try {
                                ViewGroup parent = (ViewGroup) sp.getParent();
                                if (parent != null) parent.removeView(sp);
                            } catch (Throwable ignored) {}
                        }
                    }, 120);
                }
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url) {
                if (url != null && (url.startsWith("http://") || url.startsWith("https://"))) {
                    try {
                        startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)));
                    } catch (Throwable ignored) {}
                    return true;
                }
                return false;
            }

            // 漫画图片：CDN 按 Referer 发不同尺寸的图。
            // 网页是从 file:// 加载的，Referer 变成 file:///android_asset/...，
            // CDN 认出「不是站内」，回一张 728px 的占位图 —— 看着糊、还裁切。
            // 这里拦住图片请求，用原生补上站内 Referer 再去取。
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView v, WebResourceRequest req) {
                try {
                    String u = req.getUrl() == null ? "" : req.getUrl().toString();
                    boolean gdm = isMangaCdn(u), dex = isMangaDexCdn(u);
                    if (!gdm && !dex) return null;
                    // 先看内存 → 再看盘 → 最后才联网。
                    // 每一步都比上一步快一个数量级，命中率越高首屏越快。
                    WebResourceResponse r = hitMem(u);
                    if (r != null) return r;
                    r = hitCache(u);
                    if (r != null) return r;
                    return fetchAndCache(u, dex);
                } catch (Throwable ignored) {}
                return null;
            }
        });

        // 不用默认的 WebChromeClient：它把所有 confirm/alert 都交给系统
        // AlertDialog 处理，而系统弹窗会在标题位置写一行网页地址
        // （「网址为 "file://" 的网页显示：」），又长又丑，还带着本地路径。
        // 这里自己接，标题不写，只留干净的内容 + 取消/确定。
        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onJsConfirm(WebView view, String url, String message,
                                       final JsResult result) {
                showJsDialog(message, true, result);
                return true;
            }

            @Override
            public boolean onJsAlert(WebView view, String url, String message,
                                     final JsResult result) {
                showJsDialog(message, false, result);
                return true;
            }
        });

        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);

        web.loadUrl("file:///android_asset/web/index.html");

        // 内容铺满全屏后，网页得知道状态栏/导航栏有多高，
        // 否则顶栏会被状态栏压住。量出来写成 CSS 变量。
        web.postDelayed(new Runnable() {
            @Override public void run() { pushInsets(); }
        }, 60);
    }

    /** 漫画站图片 CDN 的域名特征（c-nd3-1.6wm.top / c-nc-1.6wm.top 这类） */
    // ─────────── 封面/页面图磁盘缓存 ───────────
    // 为什么必须自己缓存：shouldInterceptRequest 返回的 WebResourceResponse
    // 不参与 WebView 的 HTTP 缓存，等于每次进首页那 42 张封面全部重新联网拉。
    // G站 CDN 单张要 1~2 秒，串起来就是「图一张张蹦出来」的观感。
    // 缓存之后第二次开始是本地读取，基本瞬间铺满。
    private java.io.File imgCacheDir = null;
    // ⚠️ 必须同步：预热线程（4 个）和 shouldInterceptRequest 的多个线程会
    // 同时读写这张表。普通 LinkedHashMap 并发写会丢条目、甚至把链表写坏成
    // 死循环（CPU 打满、封面随机加载不出来，很难查）。
    private final java.util.Map<String, String> imgMem =
            java.util.Collections.synchronizedMap(
            new java.util.LinkedHashMap<String, String>(80, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<String, String> e) {
                    return size() > 80;
                }
            });

    java.io.File cacheFileFor(String url) {
        if (imgCacheDir == null) {
            imgCacheDir = new java.io.File(getCacheDir(), "imgv1");
            if (!imgCacheDir.exists()) imgCacheDir.mkdirs();
        }
        String h = Integer.toHexString(url.hashCode()) + "_"
                 + Integer.toHexString((url + "#" + url.length()).hashCode());
        return new java.io.File(imgCacheDir, h);
    }

    /**
     * 内存缓存（字节数组 + mime）。
     * 光有盘缓存不够：进详情页又回首页时，18 张封面每张都要读一次文件、
     * 还要现算 mime，攒起来也能感觉到卡。内存里直接拿字节最省。
     */
    private final java.util.Map<String, byte[]> imgBytes =
            java.util.Collections.synchronizedMap(
            new java.util.LinkedHashMap<String, byte[]>(60, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(java.util.Map.Entry<String, byte[]> e) {
                    return size() > 60;
                }
            });

    /** 内存里有就直接吐出去，没有返回 null */
    private WebResourceResponse hitMem(String url) {
        byte[] b = imgBytes.get(url);
        if (b == null || b.length == 0) return null;
        String mime = imgMem.get(url);
        if (mime == null || mime.length() == 0) mime = "image/webp";
        try {
            return new WebResourceResponse(mime, null,
                    new java.io.ByteArrayInputStream(b));
        } catch (Throwable t) {
            return null;
        }
    }

    /** 命中就用本地那份，返回 null 表示没缓存 */
    WebResourceResponse hitCache(String url) {
        try {
            String mime = imgMem.get(url);
            java.io.File f = cacheFileFor(url);
            if (!f.exists() || f.length() == 0) return null;
            if (mime == null || mime.length() == 0) mime = "image/webp";
            // 盘命中也顺手回填内存，下次同一个 URL 直接走 hitMem
            try {
                long len = f.length();
                if (len > 0 && len < 4 * 1024 * 1024) {
                    byte[] b = new byte[(int) len];
                    java.io.FileInputStream fi = new java.io.FileInputStream(f);
                    int off = 0, n;
                    while (off < b.length && (n = fi.read(b, off, b.length - off)) > 0) off += n;
                    try { fi.close(); } catch (Throwable ignored) {}
                    if (off == b.length) imgBytes.put(url, b);
                }
            } catch (Throwable ignored) {}
            return new WebResourceResponse(mime, null,
                    new java.io.FileInputStream(f));
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * 联网抓回来后顺手落盘。
     * ⚠️ 必须整段读进内存再写文件：直接把连接流交给 WebView 的话，
     * 流被消费完就没法再复制一份，缓存的永远是空的。
     * 封面图单张几十 KB，读进内存没有压力。
     */
    WebResourceResponse fetchAndCache(String url, boolean dex) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new java.net.URL(url).openConnection();
            c.setConnectTimeout(12000);
            c.setReadTimeout(20000);
            c.setRequestProperty("User-Agent", dex ? MD_UA : UA);
            if (!dex) c.setRequestProperty("Referer", "https://godamh.com/");
            c.setRequestProperty("Accept", "image/webp,image/*,*/*;q=0.8");
            int code = c.getResponseCode();
            if (code < 200 || code >= 400) return null;
            String ct = c.getContentType();
            if (ct == null || ct.length() == 0) ct = dex ? "image/jpeg" : "image/webp";

            java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
            java.io.InputStream in = c.getInputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            try { in.close(); } catch (Throwable ignored) {}
            byte[] data = bos.toByteArray();
            if (data.length == 0) return null;

            // 落盘 + 记 mime + 留内存
            try {
                java.io.File f = cacheFileFor(url);
                java.io.FileOutputStream fo = new java.io.FileOutputStream(f);
                fo.write(data);
                fo.close();
                imgMem.put(url, ct);
                imgBytes.put(url, data);
            } catch (Throwable ignored) {}

            return new WebResourceResponse(ct, null,
                    new java.io.ByteArrayInputStream(data));
        } catch (Throwable t) {
            return null;
        } finally {
            if (c != null) { try { c.disconnect(); } catch (Throwable ignored) {} }
        }
    }

    private static boolean isMangaCdn(String u) {
        if (u == null) return false;
        return u.indexOf("://c-nd") > 0 || u.indexOf("://c-nc") > 0;
    }

    /**
     * MangaDex 的图片 CDN（mangadex.network / uploads.mangadex.org）。
     * 它和 G站 的图不一样：不挑 Referer，但挑 User-Agent ——
     * 带浏览器 UA 会被挡，必须带项目标识的自定义 UA。
     */
    private static boolean isMangaDexCdn(String u) {
        if (u == null) return false;
        return u.indexOf(".mangadex.network/") > 0
                || u.indexOf("://uploads.mangadex.org/") >= 0;
    }

    /**
     * 补 Referer 抓图。
     * 为什么必须自己抓：WebView 从 file:// 加载，图片请求带出去的 Referer
     * 是 file:///android_asset/...，漫画 CDN 见到非站内来源就回占位图。
     * shouldInterceptRequest 里我们能指定任意请求头，绕开这个限制。
     */
    private WebResourceResponse fetchImage(String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new java.net.URL(url).openConnection();
            c.setConnectTimeout(12000);
            c.setReadTimeout(20000);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Referer", "https://godamh.com/");
            c.setRequestProperty("Accept", "image/webp,image/*,*/*;q=0.8");
            int code = c.getResponseCode();
            if (code < 200 || code >= 400) return null;
            String ct = c.getContentType();
            if (ct == null || ct.length() == 0) ct = "image/webp";
            return new WebResourceResponse(ct, c.getContentEncoding(),
                    c.getInputStream());
        } catch (Throwable t) {
            if (c != null) c.disconnect();
            return null;
        }
    }

    /** MangaDex 要的非浏览器 UA，必须和 engine.js 里的 MD.ua 保持一致 */
    private static final String MD_UA =
            "YuShu/1.0.32 (https://github.com/xike/yushu)";

    /**
     * 抓 MangaDex 的图。它不看 Referer，只看 UA ——
     * 浏览器 UA 会被挡成挑战页，所以必须换成 MD_UA。
     */
    private WebResourceResponse fetchMangaDexImage(String url) {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new java.net.URL(url).openConnection();
            c.setConnectTimeout(12000);
            c.setReadTimeout(20000);
            c.setRequestProperty("User-Agent", MD_UA);
            c.setRequestProperty("Accept", "image/webp,image/*,*/*;q=0.8");
            int code = c.getResponseCode();
            if (code < 200 || code >= 400) return null;
            String ct = c.getContentType();
            if (ct == null || ct.length() == 0) ct = "image/jpeg";
            return new WebResourceResponse(ct, c.getContentEncoding(),
                    c.getInputStream());
        } catch (Throwable t) {
            if (c != null) c.disconnect();
            return null;
        }
    }

    private static final String UA =
            "Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

    /** 把状态栏/导航栏的实测高度推给网页 */
    private void pushInsets() {
        if (web == null) return;
        int top = 0, bottom = 0;
        try {
            if (Build.VERSION.SDK_INT >= 23) {
                android.view.WindowInsets ins = getWindow()
                        .getDecorView().getRootWindowInsets();
                if (ins != null) {
                    top = ins.getSystemWindowInsetTop();
                    bottom = ins.getSystemWindowInsetBottom();
                }
            }
        } catch (Throwable ignored) {}
        if (top <= 0) {
            // 老系统退回读资源里的状态栏高度
            int id = getResources().getIdentifier("status_bar_height", "dimen", "android");
            if (id > 0) top = getResources().getDimensionPixelSize(id);
        }
        if (bottom <= 0) {
            int id = getResources().getIdentifier("navigation_bar_height", "dimen", "android");
            if (id > 0) bottom = getResources().getDimensionPixelSize(id);
        }
        float d = getResources().getDisplayMetrics().density;
        String js = "document.documentElement.style.setProperty('--safe-top','"
                + (top / d) + "px');"
                + "document.documentElement.style.setProperty('--safe-bottom','"
                + (bottom / d) + "px');";
        try { web.evaluateJavascript(js, null); } catch (Throwable ignored) {}
    }

    /** 返回键交给网页处理（阅读页返回目录、目录返回书架） */
    @Override
    public boolean onKeyDown(int code, KeyEvent e) {
        if (code == KeyEvent.KEYCODE_BACK && web != null) {
            web.evaluateJavascript(
                    "(function(){try{return window.__onBack&&window.__onBack()?'1':'0'}catch(e){return '0'}})()",
                    new android.webkit.ValueCallback<String>() {
                        @Override
                        public void onReceiveValue(String value) {
                            if (value == null || !value.contains("1")) {
                                finish();
                            }
                        }
                    });
            return true;
        }
        return super.onKeyDown(code, e);
    }

    @Override
    protected void onPause() {
        super.onPause();
        // ⚠️ 这里刻意不调 web.onPause() / pauseTimers()。
        // 下载全在网页的 JS 里跑（源站正文解析规则都在 engine.js），
        // 一旦让 WebView 进入暂停态，Promise 链和定时器就冻住，
        // 表现就是星稀说的「一切到后台就全失败」。
        // 保持 JS 活跃，配合下面那个前台服务把进程优先级钉住，
        // 切后台/熄屏都能继续下。
    }

    @Override
    protected void onResume() {
        super.onResume();
        // 回到前台时确保 JS 定时器是活的（万一系统在后台 pause 过）
        try { if (web != null) web.resumeTimers(); } catch (Throwable ignored) {}
    }

    /**
     * 下载保活：把本进程包成一个前台服务，切后台不会被降权/回收。
     * 由 JS 在开始下载时调 NativeBridge.keepProcessAlive(true) 打开，
     * 下完或停止时关掉。做得很轻：不做任何网络，只负责给进程一个前台身份。
     */
    public void setDownloadForeground(final boolean on) {
        try {
            Intent it = new Intent(this, DownloadKeepAlive.class);
            if (on) {
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(it);
                else startService(it);
            } else {
                stopService(it);
            }
        } catch (Throwable t) {
            // 起不来也不影响下载本身，只是后台可能会被系统回收
        }
    }

    @Override
    protected void onDestroy() {
        setDownloadForeground(false);
        if (web != null) {
            web.removeJavascriptInterface("NativeBridge");
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    /**
     * 自己画的 JS 对话框。
     *
     * 为什么不用系统 AlertDialog：它会在标题栏塞一句
     * 「网址为 "file://" 的网页显示：」，既暴露本地路径又难看。
     * 这里只取 message 正文，标题留空，按钮按 confirm/alert 分。
     */
    private void showJsDialog(String message, final boolean isConfirm,
                              final JsResult result) {
        if (isFinishing()) {
            result.cancel();
            return;
        }
        AlertDialog.Builder b = new AlertDialog.Builder(this);
        // 不设标题 —— 那行网页地址就是这么来的
        b.setMessage(message);
        b.setCancelable(false);
        if (isConfirm) {
            b.setPositiveButton("确定", new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface d, int which) {
                    result.confirm();
                }
            });
            b.setNegativeButton("取消", new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface d, int which) {
                    result.cancel();
                }
            });
        } else {
            b.setPositiveButton("确定", new DialogInterface.OnClickListener() {
                @Override
                public void onClick(DialogInterface d, int which) {
                    result.confirm();
                }
            });
        }
        b.show();
    }
}
