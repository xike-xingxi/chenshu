package com.xike.yushu;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebSettings;
import android.webkit.WebView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * 原生桥：给网页层提供
 *  - HTTP 抓取（绕过浏览器 CORS；小说站不给 Access-Control-Allow-Origin）
 *  - 域级限速（源站有 Cloudflare / 访问验证，连打必被拦）
 *  - 广告清洗
 *  - 离线下载落盘
 */
public class Bridge {

    private static final int REQ_PICK_IMAGE = 0x51;
    private static final int REQ_EXPORT_DOC = 0x52;
    private Activity act;
    private String pendingPickCb;
    /** 导出 txt 时挂着的那次 SAF 请求：目标文件名 + 内部临时副本 + 回调 */
    private String pendingExportCb;
    private File pendingExportFile;

    private final Context ctx;
    private final WebView web;
    private final Handler ui = new Handler(Looper.getMainLooper());

    /** 每个域名一个线程池，保证同域串行、异域并行 */
    private final Map<String, ExecutorService> pools = new HashMap<String, ExecutorService>();
    /** 同域最小请求间隔（毫秒），源站反爬靠这个绕 */
    /** 默认限速（被 Cloudflare 拦过的站用这个） */
    private static final long MIN_INTERVAL_MS = 2600L;
    /** 自适应下限：没被拦过的站可以跑这么快 */
    private static final long FAST_INTERVAL_MS = 250L;
    /** 每个 host 的自适应间隔；被拦过就抬到 MIN_INTERVAL_MS */
    private final Map<String, Long> hostInterval = new HashMap<String, Long>();
    private final Map<String, Long> lastHit = new HashMap<String, Long>();
    private final Map<String, AtomicInteger> inflight = new HashMap<String, AtomicInteger>();

    private static final String UA =
            "Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

    public Bridge(Context ctx, WebView web) {
        this.ctx = ctx;
        this.web = web;
        if (ctx instanceof Activity) this.act = (Activity) ctx;
        // 旧位置的数据搬迁放到后台线程 —— 一本书几百 KB 到几 MB，
        // 在构造器里同步搬会把启动卡住。
        try {
            new Thread(new Runnable() {
                public void run() { migrateLegacy(); }
            }, "yushu-migrate").start();
        } catch (Throwable ignored) {}
    }

    private ExecutorService poolFor(String host) {
        synchronized (pools) {
            ExecutorService p = pools.get(host);
            if (p == null) {
                p = Executors.newSingleThreadExecutor();
                pools.put(host, p);
            }
            return p;
        }
    }

    /** 同域排队：把请求串起来，间隔不足就 sleep 补上 */
    private long intervalOf(String host) {
        synchronized (hostInterval) {
            Long v = hostInterval.get(host);
            return v == null ? FAST_INTERVAL_MS : v.longValue();
        }
    }

    /** 某个 host 被限流/403 时抬慢 */
    private void slowDown(String host) {
        synchronized (hostInterval) {
            Long cur = hostInterval.get(host);
            long nv = (cur == null) ? MIN_INTERVAL_MS : Math.min(MIN_INTERVAL_MS, cur.longValue() * 2);
            hostInterval.put(host, Long.valueOf(nv));
        }
    }

    /**
     * 请求成功后慢慢把间隔降回来。
     *
     * 原来只有 slowDown 没有回退：一旦被 403 抬到 2600ms，这个站就永远停在
     * 2.6 秒一章，测速失败时还会连锁把整本下载拖成「全失败」。
     * 现在每成功 N 次往下收一档，收到 FAST 为止 —— 站放行了就自动快回去。
     */
    private static final java.util.Map<String, Integer> successStreak =
            new java.util.HashMap<String, Integer>();

    private void speedUp(String host) {
        synchronized (successStreak) {
            Integer n0 = successStreak.get(host);
            int n = (n0 == null ? 0 : n0.intValue()) + 1;
            successStreak.put(host, Integer.valueOf(n));
            if (n < 6) return;                  // 连续成功 6 次才考虑加速，别抖
            successStreak.put(host, Integer.valueOf(0));
        }
        synchronized (hostInterval) {
            Long cur = hostInterval.get(host);
            if (cur == null) return;
            long nv = cur.longValue() / 2;
            if (nv <= FAST_INTERVAL_MS) hostInterval.remove(host);   // 回到默认快档
            else hostInterval.put(host, Long.valueOf(nv));
        }
    }

    private void throttle(String host) {
        synchronized (lastHit) {
            long now = System.currentTimeMillis();
            long iv = intervalOf(host);
            Long prev = lastHit.get(host);
            long wait = 0;
            if (prev != null) {
                long gap = now - prev;
                if (gap < iv) wait = iv - gap;
            }
            lastHit.put(host, now + wait);
        }
        long w = 0;
        synchronized (lastHit) {
            Long p = lastHit.get(host);
            if (p != null) w = p.longValue() - System.currentTimeMillis();
        }
        if (w > 0) {
            try { Thread.sleep(w); } catch (InterruptedException ignored) {}
        }
    }

    private android.os.PowerManager.WakeLock wl = null;

    /**
     * 下载期间持住 CPU，别让系统在屏幕熄灭/切后台时把任务掐了。
     * on = true 拿锁，false 放锁。可重复调用。
     */
    // ─────────── 封面预热 ───────────
    // 网页铺完预置数据后把这批封面 URL 递过来，这里在后台并发抓进磁盘缓存。
    // 为什么要预热：shouldInterceptRequest 返回的响应不进 WebView 的 HTTP 缓存，
    // 不预热的话每次进首页那几十张图都要现拉，一张一秒多，滚动时图是一片片蹦出来的。
    // 预热之后用户滚到哪儿，图基本已经在本地了。
    private java.util.concurrent.ExecutorService warmPool;

    @JavascriptInterface
    public void warmImages(String json) {
        try {
            if (json == null || act == null) return;
            final MainActivity ma = (act instanceof MainActivity) ? (MainActivity) act : null;
            if (ma == null) return;
            if (warmPool == null) {
                warmPool = java.util.concurrent.Executors.newFixedThreadPool(4);
            }
            org.json.JSONArray a = new org.json.JSONArray(json);
            for (int i = 0; i < a.length(); i++) {
                final String u = a.optString(i, "");
                if (u == null || u.length() == 0) continue;
                final boolean dex = u.indexOf(".mangadex.network/") > 0
                        || u.indexOf("://uploads.mangadex.org/") >= 0;
                final boolean gdm = u.indexOf("://c-nd") > 0 || u.indexOf("://c-nc") > 0;
                if (!gdm && !dex) continue;
                warmPool.execute(new Runnable() {
                    @Override public void run() {
                        try {
                            java.io.File f = ma.cacheFileFor(u);
                            if (f.exists() && f.length() > 0) return;
                            ma.fetchAndCache(u, dex);
                        } catch (Throwable ignored) {}
                    }
                });
            }
        } catch (Throwable ignored) {}
    }

    /**
     * 下载保活开关：开时把进程包成前台服务，切后台不会被降权/回收。
     * JS 在开始下载时调 true，下完/停止时调 false。
     */
    /** 当前下载任务的描述文字，null 表示没在下载。前台服务通知实时读它。 */
    private static volatile String dlTitleText = null;
    private static volatile String dlSubText = null;

    /**
     * 更新下载通知上的文字。
     * 星稀反馈通知栏只写「正在后台下载」，看不出下的是哪本、是小说还是漫画、
     * 更看不到进度。这里让 JS 每次进度变化就把当前状态推过来。
     *
     * @param argsJson {"title":"书名","text":"65/1193 章 · 5% · 剩13分","active":true}
     */
    @JavascriptInterface
    public void updateDownloadNotice(final String argsJson) {
        try {
            JSONObject a = new JSONObject(argsJson == null ? "{}" : argsJson);
            boolean active = a.optBoolean("active", false);
            if (!active) {
                dlTitleText = null;
                dlSubText = null;
            } else {
                dlTitleText = a.optString("title", "沉书");
                dlSubText = a.optString("text", "正在下载");
            }
            if (act != null) {
                act.runOnUiThread(new Runnable() {
                    @Override public void run() {
                        try { DownloadKeepAlive.refresh(act); } catch (Throwable ignored) {}
                    }
                });
            }
        } catch (Throwable ignored) {}
    }

    /** 给 DownloadKeepAlive 读的当前通知文字；null 表示没有下载任务。 */
    public static String dlNoticeTitle() { return dlTitleText; }
    public static String dlNoticeSub() { return dlSubText; }

    @JavascriptInterface
    public void keepProcessAlive(final boolean on) {
        if (ctx == null) return;
        try {
            android.content.Intent it = new android.content.Intent(
                    ctx, DownloadKeepAlive.class);
            if (on) {
                if (android.os.Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(it);
                else ctx.startService(it);
            } else {
                ctx.stopService(it);
            }
        } catch (Throwable ignored) {
            // 起不来不影响下载，只是后台可能被系统回收
        }
    }

    @JavascriptInterface
    public void keepAwake(boolean on) {
        try {
            if (on) {
                if (wl == null) {
                    android.os.PowerManager pm = (android.os.PowerManager)
                            ctx.getSystemService(Context.POWER_SERVICE);
                    if (pm == null) return;
                    wl = pm.newWakeLock(android.os.PowerManager.PARTIAL_WAKE_LOCK, "yushu:download");
                    wl.setReferenceCounted(false);
                }
                if (!wl.isHeld()) wl.acquire(30 * 60 * 1000L);
            } else {
                if (wl != null && wl.isHeld()) wl.release();
            }
        } catch (Throwable ignored) {}
    }

    /**
     * 选本地图片（头像）。打开系统图库，选完把图片读成 data URI 回给网页。
     * JS 侧：NativeBridge.pickImage(argsJson, cbId)
     */
    /**
     * 让状态栏/导航栏跟着网页主题走。
     * theme = "dark"(深色底，浅色图标) / "light"(浅底，深色图标)
     */
    @JavascriptInterface
    public void setStatusThemeBar(final String color) {
        if (act == null || color == null) return;
        final int c;
        try {
            String h = color.trim();
            if (h.startsWith("#")) h = h.substring(1);
            c = (int) Long.parseLong(h, 16) | 0xFF000000;
        } catch (Throwable t) { return; }
        // 亮度自己算，别指望 JS 传 light/dark —— 天蓝这种中间色它判断不准
        final int r = (c >> 16) & 0xFF, g = (c >> 8) & 0xFF, b = c & 0xFF;
        final boolean darkIcons = (0.299 * r + 0.587 * g + 0.114 * b) > 150;
        act.runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    android.view.Window w = act.getWindow();
                    if (Build.VERSION.SDK_INT >= 21) {
                        w.setStatusBarColor(c);
                        w.setNavigationBarColor(c);
                    }
                    if (Build.VERSION.SDK_INT >= 23) {
                        android.view.View dv = w.getDecorView();
                        int flags = dv.getSystemUiVisibility();
                        if (darkIcons) {
                            flags |= android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        } else {
                            flags &= ~android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        }
                        if (Build.VERSION.SDK_INT >= 26) {
                            if (darkIcons) {
                                flags |= android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            } else {
                                flags &= ~android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            }
                        }
                        dv.setSystemUiVisibility(flags);
                    }
                } catch (Throwable ignored) {}
            }
        });
    }

    @JavascriptInterface
    public void setStatusTheme(final String theme) {
        if (act == null) return;
        final boolean lightBg = "light".equals(theme);
        act.runOnUiThread(new Runnable() {
            @Override public void run() {
                try {
                    android.view.Window w = act.getWindow();
                    if (Build.VERSION.SDK_INT >= 21) {
                        w.setStatusBarColor(lightBg ? 0xFFF2F3F5 : 0xFF14161F);
                        w.setNavigationBarColor(lightBg ? 0xFFF2F3F5 : 0xFF14161F);
                    }
                    if (Build.VERSION.SDK_INT >= 23) {
                        android.view.View dv = w.getDecorView();
                        int flags = dv.getSystemUiVisibility();
                        if (lightBg) {
                            flags |= android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        } else {
                            flags &= ~android.view.View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                        }
                        if (Build.VERSION.SDK_INT >= 26) {
                            if (lightBg) {
                                flags |= android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            } else {
                                flags &= ~android.view.View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                            }
                        }
                        dv.setSystemUiVisibility(flags);
                    }
                } catch (Throwable ignored) {}
            }
        });
    }

    @JavascriptInterface
    public void pickImage(String argsJson, final String cb) {
        if (act == null) { callback(cb, errJson(new Throwable("no activity"))); return; }
        pendingPickCb = cb;
        try {
            Intent i = new Intent(Intent.ACTION_GET_CONTENT);
            i.setType("image/*");
            i.addCategory(Intent.CATEGORY_OPENABLE);
            act.startActivityForResult(Intent.createChooser(i, "选择图片"), REQ_PICK_IMAGE);
        } catch (Throwable t) {
            pendingPickCb = null;
            // 老系统没有 ACTION_GET_CONTENT 的选择器时退到相册
            try {
                Intent i2 = new Intent(Intent.ACTION_PICK,
                        android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI);
                act.startActivityForResult(i2, REQ_PICK_IMAGE);
            } catch (Throwable t2) {
                callback(cb, errJson(t2));
            }
        }
    }

    /** 由 MainActivity 转发 */
    public void onActivityResult(int reqCode, int resultCode, Intent data) {
        if (reqCode == REQ_EXPORT_DOC) {
            onExportDocResult(resultCode, data);
            return;
        }
        if (reqCode != REQ_PICK_IMAGE) return;
        final String cb = pendingPickCb;
        pendingPickCb = null;
        if (cb == null) return;

        if (resultCode != Activity.RESULT_OK || data == null || data.getData() == null) {
            JSONObject o = new JSONObject();
            try { o.put("ok", false); o.put("canceled", true); o.put("error", "canceled"); }
            catch (Throwable ignored) {}
            callback(cb, o.toString());
            return;
        }
        try {
            byte[] raw = readUri(data.getData());
            if (raw == null || raw.length == 0) {
                callback(cb, errJson(new Throwable("empty image")));
                return;
            }
            // 头像/背景共用这个通道；背景要铺满屏，512KB 会糊，给到 1.5MB
            byte[] small = shrink(raw, 1536 * 1024);
            String mime = guessMime(small);
            String b64 = Base64.encodeToString(small, Base64.NO_WRAP);
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("dataUri", "data:" + mime + ";base64," + b64);
            o.put("bytes", small.length);
            callback(cb, o.toString());
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    public void onRequestPermissionsResult(int reqCode, String[] perms, int[] results) {
        // 目前选图走 SAF，不需要运行时权限；留钩子
    }

    private byte[] readUri(Uri uri) throws Throwable {
        InputStream in = null;
        try {
            in = ctx.getContentResolver().openInputStream(uri);
            if (in == null) return null;
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            return bos.toByteArray();
        } finally {
            if (in != null) try { in.close(); } catch (Throwable ignored) {}
        }
    }

    /**
     * 原图超过 maxBytes 就逐步降采样重新压 JPEG。
     * 不用 inSampleSize 二次解码，直接压质量更省代码，头像够用。
     */
    private byte[] shrink(byte[] raw, int maxBytes) {
        if (raw.length <= maxBytes) return raw;
        try {
            Bitmap bmp = BitmapFactory.decodeByteArray(raw, 0, raw.length);
            if (bmp == null) return raw;
            // 先缩到 512px 以内
            int w = bmp.getWidth(), h = bmp.getHeight();
            int maxSide = Math.max(w, h);
            if (maxSide > 512) {
                float sc = 512f / maxSide;
                Bitmap nb = Bitmap.createScaledBitmap(bmp, Math.round(w * sc),
                        Math.round(h * sc), true);
                if (nb != bmp) bmp.recycle();
                bmp = nb;
            }
            for (int q = 88; q >= 40; q -= 12) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                bmp.compress(Bitmap.CompressFormat.JPEG, q, bos);
                byte[] out = bos.toByteArray();
                if (out.length <= maxBytes || q <= 40) {
                    bmp.recycle();
                    return out;
                }
            }
            bmp.recycle();
            return raw;
        } catch (Throwable t) {
            return raw;
        }
    }

    private String guessMime(byte[] d) {
        if (d.length > 3 && (d[0] & 0xFF) == 0x89 && d[1] == 'P' && d[2] == 'N' && d[3] == 'G') {
            return "image/png";
        }
        if (d.length > 2 && (d[0] & 0xFF) == 0xFF && (d[1] & 0xFF) == 0xD8) {
            return "image/jpeg";
        }
        if (d.length > 11 && d[8] == 'W' && d[9] == 'E' && d[10] == 'B' && d[11] == 'P') {
            return "image/webp";
        }
        return "image/jpeg";
    }

    /** 供 WebGrabber 回调使用 */
    public void deliver(String cb, String payload) { callback(cb, payload); }

    private void callback(final String cb, final String payload) {
        if (cb == null || cb.length() == 0) return;
        ui.post(new Runnable() {
            @Override public void run() {
                // cb 是 JS 侧传来的回调 id 字符串，必须加引号，否则会拼成未定义变量
                String js = "window.__bridge&&window.__bridge(" + quote(cb) + "," + quote(payload) + ")";
                try {
                    web.evaluateJavascript(js, null);
                } catch (Throwable ignored) {}
            }
        });
    }

    private static String quote(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"':  sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        return sb.append("\"").toString();
    }

    // ─────────────────────────── 抓取 ───────────────────────────

    /**
     * 异步 HTTP GET。
     * JS 侧统一签名：NativeBridge.fetch(argsJson, cbId)
     *   argsJson = {"url":"...","referer":"..."}
     *   回调走 window.__bridge(cbId, jsonString)
     */
    /**
     * 读某个站当前的 cookie（同步返回）。
     * 用途：让用户在弹窗里过一次图形验证码 / 登录之后，把 WebView 里的
     * cookie 取出来喂给原生 HttpClient，这样普通 fetch 也能带上验证状态。
     */
    @JavascriptInterface
    public String getCookie(String url) {
        try {
            String c = CookieManager.getInstance().getCookie(url);
            return c == null ? "" : c;
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * GBK 百分号编码。wenku8 这类老站的搜索参数要 GBK，
     * 而 JS 的 encodeURIComponent 只有 UTF-8，所以放原生做。
     */
    @JavascriptInterface
    public String gbkEncode(String s) {
        if (s == null) return "";
        try {
            return java.net.URLEncoder.encode(s, "GBK");
        } catch (Throwable t) {
            return s;
        }
    }

    /** 登录弹窗的 WebView（复用全局 CookieManager，登录态和抓取器共享） */
    private android.app.Dialog loginDlg;

    /**
     * 弹出登录页让用户手动登录（有些站搜索/书架必须登录）。
     * 登录态写进 CookieManager，隐藏抓取器立刻就能用上。
     */
    @JavascriptInterface
    public void webLogin(final String argsJson, final String cb) {
        final String url;
        final String check;
        try {
            JSONObject a = new JSONObject(argsJson);
            url = a.optString("url", "https://www.wenku8.net/login.php");
            check = a.optString("cookie", "jieqiUserInfo");
        } catch (Throwable t) {
            callback(cb, errJson(t));
            return;
        }
        if (!urlAllowed(url, false)) { callback(cb, "{\"ok\":false,\"error\":\"blocked url\"}"); return; }
        if (act == null) { callback(cb, "{\"ok\":false,\"error\":\"no activity\"}"); return; }

        ui.post(new Runnable() {
            @Override public void run() {
                try {
                    if (loginDlg != null && loginDlg.isShowing()) { loginDlg.dismiss(); }
                    final android.app.Dialog d = new android.app.Dialog(act);
                    d.setTitle("在弹出页里登录 / 输入验证码，完成后点下面的按钮");

                    android.widget.LinearLayout box = new android.widget.LinearLayout(act);
                    box.setOrientation(android.widget.LinearLayout.VERTICAL);

                    final WebView w = new WebView(act);
                    WebSettings ws = w.getSettings();
                    ws.setJavaScriptEnabled(true);
                    ws.setDomStorageEnabled(true);
                    if (Build.VERSION.SDK_INT >= 21) {
                        CookieManager.getInstance().setAcceptThirdPartyCookies(w, true);
                    }
                    w.loadUrl(url);

                    box.addView(w, new android.widget.LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

                    android.widget.Button done = new android.widget.Button(act);
                    done.setText("已完成，回到沉书");
                    done.setOnClickListener(new View.OnClickListener() {
                        @Override public void onClick(View v) {
                            String ck = "";
                            try { ck = CookieManager.getInstance().getCookie(url); } catch (Throwable ignored) {}
                            boolean ok = ck != null && ck.length() > 0 &&
                                    (check.length() == 0 || ck.contains(check));
                            try { d.dismiss(); } catch (Throwable ignored) {}
                            loginDlg = null;
                            callback(cb, "{\"ok\":" + (ok ? "true" : "false") +
                                    ",\"error\":\"" + (ok ? "" : "not-logged-in") + "\"}");
                        }
                    });
                    box.addView(done, new android.widget.LinearLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

                    d.setContentView(box);
                    android.view.Window dw = d.getWindow();
                    if (dw != null) {
                        dw.setLayout(ViewGroup.LayoutParams.MATCH_PARENT,
                                     (int) (act.getResources().getDisplayMetrics().heightPixels * 0.86));
                    }
                    d.setOnDismissListener(new android.content.DialogInterface.OnDismissListener() {
                        @Override public void onDismiss(android.content.DialogInterface di) {
                            loginDlg = null;
                        }
                    });
                    loginDlg = d;
                    d.show();
                } catch (Throwable t) {
                    callback(cb, errJson(t));
                }
            }
        });
    }

    /** 隐藏 WebView 抓取器（懒建），用于过 Cloudflare 的站 */
    private com.xike.yushu.WebGrabber grabber;

    /**
     * 用真 WebView 抓页面 HTML。
     * 给 wenku8 这类挂了 Cloudflare JS 质询的站用 —— 原生 HttpURLConnection
     * 只能拿到 403 质询页，必须让浏览器环境把质询跑完。
     */
    @JavascriptInterface
    public void webFetch(final String argsJson, final String cb) {
        String url = "", sel = "";
        try {
            JSONObject a = new JSONObject(argsJson);
            url = a.optString("url", "");
            sel = a.optString("sel", "");
        } catch (Throwable t) {
            callback(cb, errJson(t));
            return;
        }
        if (url.length() == 0) { callback(cb, "{\"ok\":false,\"error\":\"no url\",\"body\":\"\"}"); return; }
        if (!urlAllowed(url, false)) { callback(cb, "{\"ok\":false,\"error\":\"blocked url\",\"body\":\"\"}"); return; }
        final String fUrl = url, fSel = sel;
        ui.post(new Runnable() {
            @Override public void run() {
                try {
                    if (grabber == null) {
                        ViewGroup root = (ViewGroup) web.getParent();
                        grabber = new com.xike.yushu.WebGrabber(root, Bridge.this);
                    }
                    grabber.fetch(fUrl, cb, fSel);
                } catch (Throwable t) {
                    callback(cb, errJson(t));
                }
            }
        });
    }

    @JavascriptInterface
    public void fetch(final String argsJson, final String cb) {
        String url = "", referer = "", postData = "", cookie = "", ua = "";
        try {
            JSONObject a = new JSONObject(argsJson);
            url = a.optString("url", "");
            referer = a.optString("referer", "");
            postData = a.optString("data", "");
            cookie = a.optString("cookie", "");
            // 有些站（MangaDex）明确拒绝浏览器 UA，要求带项目标识的自定义 UA，
            // 不传就按默认浏览器 UA 走，行为和以前完全一样。
            ua = a.optString("ua", "");
        } catch (Throwable t) {
            callback(cb, errJson(t));
            return;
        }
        if (!urlAllowed(url, true)) { callback(cb, "{\"ok\":false,\"code\":0,\"error\":\"blocked url\",\"body\":\"\"}"); return; }
        final String fUrl = url, fRef = referer, fData = postData, fCk = cookie, fUa = ua;
        final String host = hostOf(url);
        poolFor(host).execute(new Runnable() {
            @Override public void run() {
                String out;
                try {
                    throttle(host);
                    out = doFetch(fUrl, fRef, fData, fCk, fUa);
                } catch (Throwable t) {
                    out = errJson(t);
                }
                callback(cb, out);
            }
        });
    }

    /** 同步抓取。手动跟随重定向：源站经常 301 到 http，HttpURLConnection 不跨协议跟。 */
    private String doFetch(String url, String referer, String postData) {
        return doFetch(url, referer, postData, "", "");
    }

    private String doFetch(String url, String referer, String postData, String cookie) {
        return doFetch(url, referer, postData, cookie, "");
    }

    /** ua 非空就用它，空的话走原来的浏览器 UA（老调用完全不受影响）。 */
    private String doFetch(String url, String referer, String postData, String cookie, String ua) {
        String agent = (ua != null && ua.length() > 0) ? ua : UA;
        String cur = url;
        String ref = referer;
        for (int hop = 0; hop < 5; hop++) {
            HttpURLConnection c = null;
            try {
                URL u = new URL(cur);
                c = (HttpURLConnection) u.openConnection();
                c.setConnectTimeout(20000);
                c.setReadTimeout(30000);
                c.setInstanceFollowRedirects(false);
                c.setRequestProperty("User-Agent", agent);
                c.setRequestProperty("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8");
                c.setRequestProperty("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.5");
                if (ref != null && ref.length() > 0) c.setRequestProperty("Referer", ref);
                // 带上用户过验证 / 登录后的 cookie，很多站靠它放行
                if (cookie != null && cookie.length() > 0) {
                    c.setRequestProperty("Cookie", cookie);
                }

                // POST 只在第一跳用；跳转后按 GET 抓目标页
                if (hop == 0 && postData != null && postData.length() > 0) {
                    c.setRequestMethod("POST");
                    c.setDoOutput(true);
                    c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                    byte[] body = postData.getBytes("UTF-8");
                    c.setFixedLengthStreamingMode(body.length);
                    java.io.OutputStream os = c.getOutputStream();
                    os.write(body);
                    os.flush();
                    os.close();
                }

                int code = c.getResponseCode();
                // 被限流/拦截：把这个站的间隔抬上去，后续请求自动放慢
                if (code == 403 || code == 429) slowDown(hostOf(cur));
                // 正常返回就攒成功次数，攒够了把间隔收回快档
                else if (code >= 200 && code < 400) speedUp(hostOf(cur));
                if (code >= 300 && code < 400) {
                    String loc = c.getHeaderField("Location");
                    if (loc != null && loc.length() > 0) {
                        String next = loc.startsWith("http") ? loc
                                : new URL(u, loc).toString();
                        if (!urlAllowed(next, true)) {
                            JSONObject ro = new JSONObject();
                            ro.put("ok", false); ro.put("code", 0);
                            ro.put("error", "blocked url"); ro.put("body", "");
                            return ro.toString();
                        }
                        ref = cur;
                        cur = next;
                        c.disconnect();
                        continue;
                    }
                }

                InputStream in = (code >= 400) ? c.getErrorStream() : c.getInputStream();
                String body = readAll(in, c.getContentEncoding());

                JSONObject o = new JSONObject();
                o.put("ok", code >= 200 && code < 400);
                o.put("code", code);
                o.put("url", cur);
                o.put("body", body);
                return o.toString();
            } catch (Throwable t) {
                return errJson(t);
            } finally {
                if (c != null) c.disconnect();
            }
        }
        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("code", 0);
            o.put("error", "too many redirects");
            o.put("body", "");
        } catch (Throwable ignored) {}
        return o.toString();
    }

    private static String errJson(Throwable t) {
        // P2-11：只回错误类别/简短代号，不把异常类名+原始 message 甩给用户；
        // 文案统一由 JS 侧 errText/netError 映射。业务代码用短消息构造的
        // Throwable（如 "http 404"、"no url"）是刻意给前端的代号，原样保留。
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            o.put("code", 0);
            String err;
            if (t instanceof java.net.SocketTimeoutException) err = "timeout";
            else if (t instanceof java.net.UnknownHostException
                    || t instanceof java.net.MalformedURLException
                    || t instanceof java.net.ConnectException
                    || t instanceof java.io.IOException) err = "network";
            else if (t instanceof org.json.JSONException) err = "bad-data";
            else {
                String m = t == null ? null : t.getMessage();
                if (m != null && m.length() > 0 && m.length() <= 40
                        && m.matches("[A-Za-z0-9 _\\-\\.]+")) err = m;
                else err = "unknown";
            }
            o.put("error", err);
            o.put("body", "");
            return o.toString();
        } catch (Throwable e) {
            return "{\"ok\":false,\"code\":0,\"error\":\"unknown\",\"body\":\"\"}";
        }
    }

    private static String readAll(InputStream in, String enc) throws Exception {
        if (in == null) return "";
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        BufferedInputStream bi = new BufferedInputStream(in);
        byte[] buf = new byte[16384];
        int n;
        while ((n = bi.read(buf)) > 0) bo.write(buf, 0, n);
        bi.close();
        byte[] raw = bo.toByteArray();
        if ("gzip".equalsIgnoreCase(enc)) {
            raw = gunzip(raw);
        }
        return decodeSmart(raw);
    }

    private static byte[] gunzip(byte[] raw) throws Exception {
        java.util.zip.GZIPInputStream g =
                new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(raw));
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = g.read(buf)) > 0) bo.write(buf, 0, n);
        g.close();
        return bo.toByteArray();
    }

    /** 编码嗅探：优先按 meta charset，其次 UTF-8 严格解码，最后退回 GBK */
    private static String decodeSmart(byte[] raw) {
        String head = new String(raw, 0, Math.min(raw.length, 2048), java.nio.charset.Charset.forName("ISO-8859-1"));
        String cs = null;
        java.util.regex.Matcher m = java.util.regex.Pattern
                .compile("charset\\s*=\\s*[\"']?([A-Za-z0-9_-]+)", java.util.regex.Pattern.CASE_INSENSITIVE)
                .matcher(head);
        if (m.find()) cs = m.group(1);
        if (cs != null) {
            try {
                return new String(raw, java.nio.charset.Charset.forName(cs));
            } catch (Throwable ignored) {}
        }
        try {
            java.nio.charset.CharsetDecoder d = java.nio.charset.Charset.forName("UTF-8")
                    .newDecoder()
                    .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                    .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT);
            return d.decode(java.nio.ByteBuffer.wrap(raw)).toString();
        } catch (Throwable ignored) {}
        try {
            return new String(raw, "GBK");
        } catch (Throwable ignored) {}
        return new String(raw);
    }

    private static String hostOf(String url) {
        try {
            return new URL(url).getHost();
        } catch (Throwable t) {
            return "unknown";
        }
    }

    // ─────────────────────────── 广告清洗 ───────────────────────────

    /** 正文清洗：干掉站点塞进正文里的推广行 */
    @JavascriptInterface
    public String cleanText(String text) {
        if (text == null) return "";
        String[] lines = text.split("\n");
        StringBuilder sb = new StringBuilder();
        for (String line : lines) {
            String t = line.trim();
            if (t.length() == 0) continue;
            if (AdFilter.isAd(t)) continue;
            sb.append(t).append('\n');
        }
        return sb.toString();
    }

    // ─────────────────────────── 离线下载 ───────────────────────────

    /**
     * 离线内容的根目录。
     *
     * 优先级：
     *   ① /sdcard/可APP/沉书APP/下载/   —— 和 APK 摆一起，文件管理器点得进去，
     *      卸载不丢。需要「所有文件访问」（Android 11+）或
     *      WRITE_EXTERNAL_STORAGE（Android 10 及以下）。
     *   ② getExternalFilesDir()/沉书/    —— App 私有目录，不要任何权限，
     *      任何安卓版本都写得进去。没有 ① 的权限时自动退到这儿。
     *
     * 为什么要回退而不是死磕 ①：
     *   这个 App 要发给别人用。「所有文件访问」不能弹窗申请，只能让用户
     *   自己进设置里翻。朋友一辈子不会去翻那个开关，如果只认 ①，
     *   他下载完文件管理器里什么都没有 —— 看起来就是坏的。
     *   所以拿不到 ① 就静默退到 ②：能用是底线，路径统一是加分。
     *
     * ⚠️ Android 10 及以下的坑（1.0.30 就是死在这儿）：
     *   WRITE_EXTERNAL_STORAGE 是「危险权限」，必须运行时申请。
     *   1.0.30 的判断是「sdk<30 就算可以」，但从来没 requestPermissions 过，
     *   实际写入必然失败，然后静默掉回私有目录 —— 而那个「去授权」按钮
     *   在 sdk<30 上又直接 return，等于彻底没救。
     *   现在 sdk<30 时由 MainActivity 启动时申请，这里只如实判断。
     */
    private File storeRoot() {
        // ① 首选：可APP/沉书APP/下载（用户可见、可拷出、卸载不丢）
        try {
            File pub = new File(Environment.getExternalStorageDirectory(),
                    "可APP/沉书APP/下载");
            if (canWritePublic()) {
                if (!pub.exists()) pub.mkdirs();
                if (pub.isDirectory() && pub.canWrite()) return pub;
            }
        } catch (Throwable ignored) {}
        // ② 回退：App 私有外部目录（不需要任何权限，卸载自动清）
        File base = ctx.getExternalFilesDir(null);
        if (base == null) base = ctx.getFilesDir();
        File f = new File(base, "沉书");
        if (!f.exists()) f.mkdirs();
        return f;
    }

    /**
     * 现在到底有没有写公共目录的资格。
     *
     * Android 11+：看 MANAGE_EXTERNAL_STORAGE（isExternalStorageManager）。
     * Android 10 及以下：看 WRITE_EXTERNAL_STORAGE 有没有被用户授予。
     *   ⚠️ 这里必须真的去查，不能像 1.0.30 那样直接 return true。
     */
    private boolean canWritePublic() {
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                return Environment.isExternalStorageManager();
            }
            // 29 及以下：WRITE_EXTERNAL_STORAGE 是运行时权限
            return ctx.checkCallingOrSelfPermission(
                    "android.permission.WRITE_EXTERNAL_STORAGE")
                    == android.content.pm.PackageManager.PERMISSION_GRANTED;
        } catch (Throwable t) {
            return false;
        }
    }

    /** 公共存储目录（1.0.30 及以前的存储根），只用于迁移来源和读取回退 */
    private File legacyPublicDir() {
        try {
            return new File(Environment.getExternalStorageDirectory(),
                    "可APP/沉书APP/下载");
        } catch (Throwable t) {
            return null;
        }
    }

    /** App 私有目录那份（1.0.31 用的存储根），现在只作为迁移来源和读取回退 */
    private File legacyPrivateDir() {
        try {
            File base = ctx.getExternalFilesDir(null);
            if (base == null) base = ctx.getFilesDir();
            return new File(base, "沉书");
        } catch (Throwable t) {
            return null;
        }
    }

    /**
     * 把旧位置的数据搬到当前位置。
     *
     * ⚠️ 这是 1.0.26 遗留的事故：那一版把存储根从
     *   getExternalFilesDir()/books
     * 改成了
     *   getExternalFilesDir()/沉书/books
     * 但没做迁移 —— 于是升级后旧书全都「数据缺失」（星稀截图里 3 本全 0B）。
     * 数据其实一直躺在老地方，只是没人去搬。
     *
     * 1.0.31 又把根从「可APP/沉书APP/下载」搬回了 App 私有目录，
     * 所以这次有两个来源要照顾，不能只搬 1.0.25 那一个：
     *   ① getExternalFilesDir()/books           —— 1.0.25 及以前
     *   ② /sdcard/可APP/沉书APP/下载/books      —— 1.0.26 ~ 1.0.30
     *
     * 每次都检查一遍（幂等的）：
     *   老位置有东西 + 新位置没有 → 搬过去
     *   两边都有 → 只补新位置缺的那几本，不覆盖新的
     * 搬完把老目录留着（不删），万一哪里不对还能手工找回。
     */
    private void migrateLegacy() {
        try {
            File base = ctx.getExternalFilesDir(null);
            if (base == null) base = ctx.getFilesDir();
            File target = storeRoot();

            // 来源 ①：1.0.25 及以前，files/books
            migrateFrom(base, "1.0.25");

            // 来源 ②：1.0.26~1.0.30 的公共目录。
            // 没有「所有文件访问」时这儿根本列不出来，migrateFrom 自己会安静跳过。
            File pub = legacyPublicDir();
            if (pub != null) migrateFrom(pub, "1.0.30-公共目录");

            // 来源 ③：1.0.31 短暂用过的 App 私有目录 files/沉书。
            // 现在根回到公共目录了，得把它也搬过去 —— 否则 1.0.31 下的书会
            // 变成「读得到但统计是 0」，跟 1.0.26 那次一模一样的坑。
            // 只有当前根真的落在公共目录时才搬（否则就是自己在搬自己）。
            File priv = legacyPrivateDir();
            if (priv != null && !samePath(priv, target)) migrateFrom(priv, "1.0.31-私有目录");
        } catch (Throwable t) {
            android.util.Log.w("yushu", "migrateLegacy 失败: " + t);
        }
    }

    private static boolean samePath(File a, File b) {
        try {
            return a != null && b != null
                    && a.getAbsolutePath().equals(b.getAbsolutePath());
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 从某个老根目录把 books / images / img / export / 导出 搬到 storeRoot()。
     * 只搬目标位置缺的东西，绝不覆盖。
     */
    private void migrateFrom(File oldRoot, String label) {
        try {
            if (oldRoot == null || !oldRoot.isDirectory()) return;

            File legacyBooks = new File(oldRoot, "books");
            if (legacyBooks.isDirectory()) {
                File target = new File(storeRoot(), "books");
                if (!target.exists()) target.mkdirs();
                File[] old = legacyBooks.listFiles();
                if (old != null) {
                    android.util.Log.i("yushu", "migrateLegacy[" + label + "]: "
                            + legacyBooks + " → " + target + "，老目录 " + old.length + " 项");
                    int moved = 0;
                    for (File d : old) {
                        if (!d.isDirectory()) continue;
                        File dest = new File(target, d.getName());
                        if (dest.exists()) continue;       // 新的已有这本，不覆盖
                        if (copyDir(d, dest)) moved++;
                    }
                    if (moved > 0) {
                        android.util.Log.i("yushu", "migrateLegacy[" + label + "]: 搬迁 "
                                + moved + " 本 → " + target);
                    }
                }
            }

            // 漫画图（旧叫 images、新叫 img）/ 导出 txt，同样不覆盖
            File tImg = new File(storeRoot(), "img");
            File legacyImages = new File(oldRoot, "images");
            if (legacyImages.isDirectory() && !tImg.exists()) copyDir(legacyImages, tImg);
            File oldImg = new File(oldRoot, "img");
            if (oldImg.isDirectory() && !tImg.exists()) copyDir(oldImg, tImg);

            File tExp = new File(storeRoot(), "导出");
            File legacyExport = new File(oldRoot, "export");
            if (legacyExport.isDirectory() && !tExp.exists()) copyDir(legacyExport, tExp);
            File oldExp2 = new File(oldRoot, "导出");
            if (oldExp2.isDirectory() && !tExp.exists()) copyDir(oldExp2, tExp);
        } catch (Throwable t) {
            android.util.Log.w("yushu", "migrateFrom[" + label + "] 失败: " + t);
        }
    }

    /** 递归复制目录；成功返回 true */
    private boolean copyDir(File src, File dst) {
        try {
            if (!dst.exists()) dst.mkdirs();
            File[] fs = src.listFiles();
            if (fs == null) return false;
            boolean all = true;
            for (File f : fs) {
                File to = new File(dst, f.getName());
                if (f.isDirectory()) {
                    if (!copyDir(f, to)) all = false;
                } else {
                    if (to.exists()) continue;
                    FileInputStream in = new FileInputStream(f);
                    FileOutputStream out = new FileOutputStream(to);
                    byte[] buf = new byte[8192];
                    int n;
                    while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                    in.close();
                    out.close();
                }
            }
            return all;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 手动触发一次旧数据迁移，返回搬了几本。
     * 给「关于沉书」里的按钮用 —— 用户升级后如果数据没自动搬过来，
     * 点一下就能补，不用去猜。
     */
    @JavascriptInterface
    public String migrateNow() {
        JSONObject o = new JSONObject();
        try {
            int before = countBooks();
            migrateLegacy();
            int after = countBooks();
            o.put("ok", true);
            o.put("moved", after - before);
            o.put("total", after);
            // 两个老位置任一个还有东西，就告诉界面「还有没搬过来的」
            File base = ctx.getExternalFilesDir(null);
            if (base == null) base = ctx.getFilesDir();
            boolean lg = new File(base, "books").isDirectory();
            File pub = legacyPublicDir();
            if (pub != null && new File(pub, "books").isDirectory()) lg = true;
            o.put("legacyExists", lg);
            o.put("root", storeRoot().getAbsolutePath());
        } catch (Throwable t) {
            try { o.put("ok", false); o.put("error", String.valueOf(t)); } catch (Throwable ignored) {}
        }
        return o.toString();
    }

    /** 当前目录下有几本书 */
    private int countBooks() {
        try {
            File d = new File(storeRoot(), "books");
            File[] fs = d.listFiles();
            if (fs == null) return 0;
            int n = 0;
            for (File f : fs) if (new File(f, "book.json").exists()) n++;
            return n;
        } catch (Throwable t) { return 0; }
    }

    /** 是否已经拿到「所有文件访问」 */
    @JavascriptInterface
    public boolean hasAllFilesAccess() {
        try {
            if (Build.VERSION.SDK_INT >= 30) return Environment.isExternalStorageManager();
            // 10 及以下如实查 WRITE 是否已授予，与 canWritePublic 共用逻辑，
            // 不能恒返回 true，否则「关于」页会误报已授权（P1-8）
            return canWritePublic();
        } catch (Throwable t) { return false; }
    }

    /** 释放线程池与隐藏抓取器，由 MainActivity.onDestroy 调用（P1-5） */
    public void close() {
        try {
            synchronized (pools) {
                for (ExecutorService p : pools.values()) {
                    try { p.shutdownNow(); } catch (Throwable ignored) {}
                }
                pools.clear();
            }
        } catch (Throwable ignored) {}
        try { if (warmPool != null) { warmPool.shutdownNow(); warmPool = null; } } catch (Throwable ignored) {}
        try { if (grabber != null) { grabber.destroy(); grabber = null; } } catch (Throwable ignored) {}
        try { if (wl != null && wl.isHeld()) wl.release(); } catch (Throwable ignored) {}
    }

    // ── P0-5 安全子集：只允许 http/https，禁止 loopback/私有/链路本地地址 ──
    // 不做完整域名白名单（会限制加书源开放性，属待决策 D1）。
    private static boolean isBadHostLiteral(String host) {
        if (host == null || host.length() == 0) return true;
        String h = host.toLowerCase();
        if ("localhost".equals(h) || h.endsWith(".localhost")) return true;
        // IPv4 字面量按网段判断
        String[] parts = h.split("\\.");
        if (parts.length == 4) {
            try {
                int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
                if (a == 127 || a == 10 || a == 0) return true;
                if (a == 172 && b >= 16 && b <= 31) return true;
                if (a == 192 && b == 168) return true;
                if (a == 169 && b == 254) return true;
            } catch (Throwable ignored) {}
        }
        if (h.indexOf(':') >= 0) { // IPv6 字面量：回环/链路本地/唯一本地一律拒
            if ("::1".equals(h) || h.startsWith("fe8") || h.startsWith("fe9")
                    || h.startsWith("fea") || h.startsWith("feb")
                    || h.startsWith("fc") || h.startsWith("fd")) return true;
        }
        return false;
    }

    private static boolean urlAllowed(String url, boolean resolveDns) {
        try {
            if (url == null) return false;
            java.net.URL u = new java.net.URL(url);
            String proto = u.getProtocol();
            if (!"http".equals(proto) && !"https".equals(proto)) return false;
            String host = u.getHost();
            if (isBadHostLiteral(host)) return false;
            if (resolveDns) {
                java.net.InetAddress[] addrs = java.net.InetAddress.getAllByName(host);
                for (int i = 0; i < addrs.length; i++) {
                    java.net.InetAddress ad = addrs[i];
                    if (ad.isLoopbackAddress() || ad.isAnyLocalAddress()
                            || ad.isLinkLocalAddress() || ad.isSiteLocalAddress()) return false;
                }
            }
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    /**
     * 跳到系统的「所有文件访问」授权页。
     * 这个权限不能弹窗申请，只能把用户送到设置页自己开关。
     */
    @JavascriptInterface
    public void requestAllFilesAccess() {
        try {
            if (Build.VERSION.SDK_INT < 30) return;
            Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:" + ctx.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        } catch (Throwable t) {
            // 个别 ROM 不认带包名的那个 action，退到总列表页
            try {
                Intent i2 = new Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                i2.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i2);
            } catch (Throwable ignored) {}
        }
    }

    /**
     * 告诉 JS 离线文件到底存在哪，好让「关于沉书」里能显示出来。
     * 星稀问过「下载的小说存放路径在哪」，直接摆出来最省事。
     */
    @JavascriptInterface
    public String storageInfo() {
        JSONObject o = new JSONObject();
        try {
            File root = storeRoot();
            o.put("ok", true);
            o.put("root", root.getAbsolutePath());
            o.put("books", new File(root, "books").getAbsolutePath());
            // 是不是落在公共目录（文件管理器看得见、卸载不丢）
            o.put("public", !samePath(root, legacyPrivateDir()));
            o.put("allFiles", hasAllFilesAccess());
            // 顺带数一下有几本、占多少
            long bytes = 0; int n = 0;
            File[] ds = new File(root, "books").listFiles();
            if (ds != null) {
                for (File d : ds) {
                    File bj = new File(d, "book.json");
                    if (bj.exists()) { n++; bytes += bj.length(); }
                }
            }
            o.put("count", n);
            o.put("bytes", bytes);
            // 诊断用：老位置还有多少本没搬过来。
            // 依次看三个老位置，取第一个有书的报给界面。
            try {
                File legacy = null;
                File[] cands = { legacyPublicDir(), legacyPrivateDir(), candidateOldFiles() };
                for (int i = 0; i < cands.length; i++) {
                    File c = cands[i];
                    if (c == null) continue;
                    if (samePath(c, root)) continue;          // 就是当前根，跳过
                    File b = new File(c, "books");
                    if (b.isDirectory()) { legacy = b; break; }
                }
                if (legacy != null) {
                    File[] lf = legacy.listFiles();
                    int lc = 0;
                    if (lf != null) for (File f : lf) if (new File(f, "book.json").exists()) lc++;
                    o.put("legacyPath", legacy.getAbsolutePath());
                    o.put("legacyCount", lc);
                } else {
                    o.put("legacyPath", "");
                    o.put("legacyCount", 0);
                }
            } catch (Throwable ignored) {}
        } catch (Throwable t) {
            try { o.put("ok", false); o.put("error", String.valueOf(t)); } catch (Throwable ignored) {}
        }
        return o.toString();
    }

    /** 1.0.25 及以前的根：files/ 本身（books 在它下面） */
    private File candidateOldFiles() {
        try {
            File base = ctx.getExternalFilesDir(null);
            if (base == null) base = ctx.getFilesDir();
            return base;
        } catch (Throwable t) {
            return null;
        }
    }

    /** 书籍缓存目录 */
    private File bookDir(String bookId) {
        File d = new File(new File(storeRoot(), "books"), safe(bookId));
        if (!d.exists()) d.mkdirs();
        return d;
    }

    /**
     * 读某本书的目录 —— 找不到就往两个老位置找。
     *
     * ⚠️ 1.0.26 换存储根时没迁移，1.0.28 补了 migrateLegacy 但显然没兜住
     * （星稀装完还是 0B）。与其继续赌迁移有没有跑成，不如让读取路径本身
     * 就有回退。历史上根换过三次，所以回退路径是三条：
     *   ① 可APP/沉书APP/下载/books           ← 1.0.26~1.0.30，也是现在的首选
     *   ② getExternalFilesDir()/沉书/books   ← 1.0.31 短暂用过
     *   ③ getExternalFilesDir()/books        ← 1.0.25 及以前
     * 这样迁移成不成都不影响用户看到自己的书。
     */
    private File bookDirForRead(String bookId) {
        File now = new File(new File(storeRoot(), "books"), safe(bookId));
        if (new File(now, "book.json").exists()) return now;
        try {
            File priv = legacyPrivateDir();
            if (priv != null) {
                File d = new File(new File(priv, "books"), safe(bookId));
                if (new File(d, "book.json").exists()) return d;
            }
        } catch (Throwable ignored) {}
        try {
            File base = ctx.getExternalFilesDir(null);
            if (base == null) base = ctx.getFilesDir();
            File old = new File(new File(base, "books"), safe(bookId));
            if (new File(old, "book.json").exists()) return old;
        } catch (Throwable ignored) {}
        return now;
    }

    private static String safe(String s) {
        if (s == null) return "unknown";
        return s.replaceAll("[^A-Za-z0-9_\\-]", "_");
    }

    /** 导出文件名专用：只替换路径非法字符与控制字符，保留中文书名 */
    private static String fileNameSafe(String s) {
        if (s == null) return "book";
        String r = s.replaceAll("[/\\\\:*?\"<>|\\p{Cntrl}]", "_");
        r = r.trim();
        while (r.startsWith(".")) r = r.substring(1).trim();
        while (r.endsWith(".")) r = r.substring(0, r.length() - 1).trim();
        return r.length() == 0 ? "book" : r;
    }

    /** 把整本书的章节正文写盘，前端传 JSON：{bookId, chapters:[{title,text}]} */
    @JavascriptInterface
    public void saveBook(String argsJson, String cb) {
        try {
            JSONObject a = new JSONObject(argsJson);
            String bookId = a.optString("bookId", "unknown");
            String json = a.optString("json", "");
            File dir = bookDir(bookId);
            File f = new File(dir, "book.json");
            FileOutputStream fo = new FileOutputStream(f);
            fo.write(json.getBytes("UTF-8"));
            fo.close();
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("path", f.getAbsolutePath());
            o.put("size", f.length());
            callback(cb, o.toString());
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    @JavascriptInterface
    public String loadBook(String bookId) {
        try {
            File f = new File(bookDirForRead(bookId), "book.json");
            if (!f.exists()) return "";
            byte[] b = new byte[(int) f.length()];
            java.io.FileInputStream fi = new java.io.FileInputStream(f);
            int off = 0, n;
            while (off < b.length && (n = fi.read(b, off, b.length - off)) > 0) off += n;
            fi.close();
            if (off < b.length) return "";
            return new String(b, "UTF-8");
        } catch (Throwable t) {
            return "";
        }
    }

    @JavascriptInterface
    public String listBooks() {
        try {
            // 新老位置合并列出来 —— 迁移可能还没跑完，但用户应该马上能看到自己的书
            java.util.LinkedHashMap<String, File> seen = new java.util.LinkedHashMap<String, File>();
            File dNew = new File(storeRoot(), "books");
            File[] fsNew = dNew.isDirectory() ? dNew.listFiles() : null;
            if (fsNew != null) for (File f : fsNew) {
                if (new File(f, "book.json").exists()) seen.put(f.getName(), f);
            }
            try {
                File base = ctx.getExternalFilesDir(null);
                if (base == null) base = ctx.getFilesDir();
                File dOld = new File(base, "books");
                File[] fsOld = dOld.isDirectory() ? dOld.listFiles() : null;
                if (fsOld != null) for (File f : fsOld) {
                    if (!seen.containsKey(f.getName()) && new File(f, "book.json").exists()) {
                        seen.put(f.getName(), f);
                    }
                }
            } catch (Throwable ignored) {}
            try {
                // 1.0.31 短暂用过的 App 私有目录
                File priv = legacyPrivateDir();
                File dPriv = (priv == null) ? null : new File(priv, "books");
                File[] fsPriv = (dPriv != null && dPriv.isDirectory()) ? dPriv.listFiles() : null;
                if (fsPriv != null) for (File f : fsPriv) {
                    if (!seen.containsKey(f.getName()) && new File(f, "book.json").exists()) {
                        seen.put(f.getName(), f);
                    }
                }
            } catch (Throwable ignored) {}
            try {
                // 1.0.26~1.0.30 的公共目录，没授权时列不出来，安静跳过
                File pub = legacyPublicDir();
                File dPub = (pub == null) ? null : new File(pub, "books");
                File[] fsPub = (dPub != null && dPub.isDirectory()) ? dPub.listFiles() : null;
                if (fsPub != null) for (File f : fsPub) {
                    if (!seen.containsKey(f.getName()) && new File(f, "book.json").exists()) {
                        seen.put(f.getName(), f);
                    }
                }
            } catch (Throwable ignored) {}
            File d = dNew;
            File[] fs = seen.values().toArray(new File[0]);
            org.json.JSONArray arr = new org.json.JSONArray();
            if (fs != null) {
                for (File f : fs) {
                    File bj = new File(f, "book.json");
                    if (bj.exists()) {
                        JSONObject o = new JSONObject();
                        o.put("id", f.getName());
                        o.put("size", bj.length());
                        arr.put(o);
                    }
                }
            }
            return arr.toString();
        } catch (Throwable t) {
            return "[]";
        }
    }

    @JavascriptInterface
    public void deleteBook(String argsJson, String cb) {
        try {
            String bookId;
            try { bookId = new JSONObject(argsJson).optString("bookId", "unknown"); }
            catch (Throwable t) { bookId = argsJson; }
            // P1-1：用户显式删除时，三个已知存储根下的同 id 副本一起删，
            // 否则 listBooks 的合并读取会让旧副本「复活」。
            // 注意这不影响 migrateLegacy「迁移不删旧」的刻意设计——那是自动迁移，
            // 这里是用户明确点的删除。
            File[] roots = new File[]{ storeRoot(), legacyPrivateDir(),
                    legacyPublicDir(), candidateOldFiles() };
            java.util.HashSet<String> donePaths = new java.util.HashSet<String>();
            for (int i = 0; i < roots.length; i++) {
                if (roots[i] == null) continue;
                File d = new File(new File(roots[i], "books"), safe(bookId));
                String p = d.getAbsolutePath();
                if (donePaths.contains(p)) continue;
                donePaths.add(p);
                deleteTree(d);
            }
            JSONObject o = new JSONObject();
            o.put("ok", true);
            callback(cb, o.toString());
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    private static void deleteTree(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] cs = f.listFiles();
            if (cs != null) for (File c : cs) deleteTree(c);
        }
        f.delete();
    }

    /**
     * 书源目录：/storage/emulated/0/可APP/沉书APP/书源/
     *
     * ⚠️ 这里原来是 "可APP/沉书/书源" —— 在「沉书APP」旁边又开了一个同名近似的
     * 文件夹，星稀删过好几次，每次 App 一启动又被 mkdirs 建回来。
     * 项目本来就已经全部收在「沉书APP」里了，不需要第二个目录。
     * 现在挪进来，和 APK、下载、文档并排。
     *
     * 注意：这个目录只有真正用到时才创建（见 sourceDirPath），
     * 不再在启动流程里无条件 mkdirs —— 没人用外部书源就不该留空目录。
     */
    private File sourceDir() {
        File root = android.os.Environment.getExternalStorageDirectory();
        File d = new File(root, "可APP/沉书APP/书源");
        if (!d.exists()) d.mkdirs();
        return d;
    }

    /** 只算路径，不创建目录 —— 读的时候用它，避免无谓地建空文件夹 */
    private File sourceDirNoCreate() {
        File root = android.os.Environment.getExternalStorageDirectory();
        return new File(root, "可APP/沉书APP/书源");
    }

    /** 用系统文件管理器打开某个目录 */
    @JavascriptInterface
    public void openFolder(final String path, final String cb) {
        try {
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(Uri.parse("file://" + path), "resource/folder");
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
            callback(cb, "{\"ok\":true}");
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    /** 返回书源目录路径，同时建好目录 */
    @JavascriptInterface
    public String sourceDirPath() {
        try {
            return sourceDir().getAbsolutePath();
        } catch (Throwable t) {
            return "";
        }
    }

    /**
     * 读目录里全部 .json 书源文件，拼成一个数组交回去。
     * 每个元素：{file: 文件名, text: 文件内容}
     * 解析交给 JS 做 —— 原生只负责把文件读出来，格式怎么解释是引擎的事。
     */
    @JavascriptInterface
    public String readSourceFiles() {
        JSONArray out = new JSONArray();
        try {
            // 只读不建：没放外部书源的用户不该被塞一个空目录
            File d = sourceDirNoCreate();
            if (!d.isDirectory()) return out.toString();
            File[] fs = d.listFiles();
            if (fs != null) {
                for (File f : fs) {
                    if (!f.isFile()) continue;
                    String n = f.getName().toLowerCase();
                    if (!n.endsWith(".json")) continue;
                    try {
                        String text = readText(f);
                        JSONObject o = new JSONObject();
                        o.put("file", f.getName());
                        o.put("text", text);
                        out.put(o);
                    } catch (Throwable ignored) {
                        // 单个文件坏了不影响别的
                    }
                }
            }
        } catch (Throwable t) {
            // 返回已读到的部分
        }
        return out.toString();
    }

    /** 写一个示例书源文件，方便用户照着改 */
    @JavascriptInterface
    public void writeSampleSource(String cb) {
        try {
            File d = sourceDir();
            File f = new File(d, "示例书源.json");
            if (!f.exists()) {
                FileOutputStream fo = new FileOutputStream(f);
                fo.write(SAMPLE_SOURCE.getBytes("UTF-8"));
                fo.close();
            }
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("path", f.getAbsolutePath());
            callback(cb, o.toString());
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    private static String readText(File f) throws Throwable {
        FileInputStream in = new FileInputStream(f);
        ByteArrayOutputStream bo = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) bo.write(buf, 0, n);
        in.close();
        return new String(bo.toByteArray(), "UTF-8");
    }

    private static final String SAMPLE_SOURCE =
        "{\n" +
        "  \"key\": \"mysource\",\n" +
        "  \"name\": \"我的书源\",\n" +
        "  \"host\": \"https://www.example.com\",\n" +
        "  \"search\": {\n" +
        "    \"url\": \"/search.php?q={kw}\",\n" +
        "    \"list\": \"dl\",\n" +
        "    \"name\": \"dd h3 a\",\n" +
        "    \"url\": \"dd h3 a\",\n" +
        "    \"author\": \"dd.book_other\",\n" +
        "    \"cover\": \"dt img\"\n" +
        "  },\n" +
        "  \"detail\": {\n" +
        "    \"name\": \"meta[property=\\\"og:novel:book_name\\\"]\",\n" +
        "    \"author\": \"meta[property=\\\"og:novel:author\\\"]\",\n" +
        "    \"intro\": \"meta[name=\\\"description\\\"]\"\n" +
        "  },\n" +
        "  \"toc\": {\n" +
        "    \"list\": \".list li a\",\n" +
        "    \"page\": \"/{id}/index_{p}.html\"\n" +
        "  },\n" +
        "  \"content\": {\n" +
        "    \"body\": \"article\",\n" +
        "    \"nextSel\": \"#next1\"\n" +
        "  }\n" +
        "}\n";

    /** 导出纯文本 txt，方便丢进别的阅读器 */
    @JavascriptInterface
    public void exportTxt(String argsJson, String cb) {
        try {
            JSONObject a = new JSONObject(argsJson);
            String name = a.optString("name", "book");
            String content = a.optString("content", "");

            // 1.0.31 起离线内容在 App 私有目录，文件管理器看不见，
            // 所以导出不能只往内部目录写一份就算完 —— 用户压根找不着。
            // 改成：先写一份内部副本，再弹系统「保存到」让他挑位置
            // （SAF 的 ACTION_CREATE_DOCUMENT，不需要任何权限，
            //  任何安卓版本都能用，存到哪儿由他决定）。
            File d = new File(storeRoot(), "导出");
            if (!d.exists()) d.mkdirs();
            File f = new File(d, fileNameSafe(name) + ".txt");
            FileOutputStream fo = new FileOutputStream(f);
            fo.write(content.getBytes("UTF-8"));
            fo.close();

            final String filename = fileNameSafe(name) + ".txt";

            if (act == null) {
                // 没有 Activity（理论上不会）就退回老行为
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("path", f.getAbsolutePath());
                callback(cb, o.toString());
                return;
            }

            pendingExportCb = cb;
            pendingExportFile = f;
            Intent i = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            i.addCategory(Intent.CATEGORY_OPENABLE);
            i.setType("text/plain");
            i.putExtra(Intent.EXTRA_TITLE, filename);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            act.startActivityForResult(i, REQ_EXPORT_DOC);
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    /** SAF 存 doc 之后把内部那份写完；由 MainActivity 转发 */
    private void onExportDocResult(int resultCode, Intent data) {
        final String cb = pendingExportCb;
        final File src = pendingExportFile;
        pendingExportCb = null;
        pendingExportFile = null;
        if (cb == null) return;

        JSONObject o = new JSONObject();
        try {
            if (resultCode != Activity.RESULT_OK || data == null || data.getData() == null) {
                // 用户取消了「保存到」。内部那份还在，不算失败，只是他没挑位置
                o.put("ok", false);
                o.put("canceled", true);
                o.put("path", src == null ? "" : src.getAbsolutePath());
                callback(cb, o.toString());
                return;
            }
            Uri target = data.getData();
            InputStream in = new FileInputStream(src);
            java.io.OutputStream out = ctx.getContentResolver().openOutputStream(target);
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            out.flush();
            out.close();
            in.close();
            o.put("ok", true);
            o.put("path", target.toString());
            o.put("inner", src == null ? "" : src.getAbsolutePath());
            callback(cb, o.toString());
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    @JavascriptInterface
    public String appVersion() {
        try {
            return ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName;
        } catch (Throwable t) {
            return "unknown";
        }
    }

    /**
     * 漫画整本下载用：把一张网络图片直接抓成文件。
     *
     * 为什么不走 JS 的 base64：
     *   一本漫画动辄几百上千张图，转 dataURL 要先把整张图读进内存再 base64 膨胀 33%，
     *   手机内存扛不住，而且 localStorage 只有 5MB 配额，根本存不下。
     *   这里直接由原生下载、落盘，图片一个字节都不经过 JS。
     *
     * args: { url, bookId, chIdx, imgIdx, referer }
     *   → 存到 books/<bookId>/img/<chIdx>_<imgIdx>.<ext>
     */
    @JavascriptInterface
    public void saveImg(String argsJson, String cb) {
        try {
            JSONObject a = new JSONObject(argsJson);
            String url = a.optString("url", "");
            String bookId = a.optString("bookId", "unknown");
            int chIdx = a.optInt("chIdx", 0);
            int imgIdx = a.optInt("imgIdx", 0);
            String referer = a.optString("referer", "");
            if (url.length() == 0) { callback(cb, errJson(new Throwable("no url"))); return; }
            if (!urlAllowed(url, true)) { callback(cb, errJson(new Throwable("blocked url"))); return; }

            File dir = new File(bookDir(bookId), "img");
            if (!dir.exists()) dir.mkdirs();

            java.net.HttpURLConnection conn =
                    (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
            conn.setConnectTimeout(12000);
            conn.setReadTimeout(20000);
            conn.setRequestProperty("User-Agent",
                    "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) " +
                    "Chrome/120.0.0.0 Mobile Safari/537.36");
            if (referer.length() > 0) conn.setRequestProperty("Referer", referer);
            conn.setInstanceFollowRedirects(true);

            int code = conn.getResponseCode();
            if (code != 200) {
                conn.disconnect();
                callback(cb, errJson(new Throwable("http " + code)));
                return;
            }
            // 扩展名从 Content-Type 猜，猜不出就用 jpg
            String ctype = conn.getContentType();
            String ext = "jpg";
            if (ctype != null) {
                if (ctype.indexOf("png") >= 0) ext = "png";
                else if (ctype.indexOf("webp") >= 0) ext = "webp";
                else if (ctype.indexOf("gif") >= 0) ext = "gif";
            }
            File f = new File(dir, chIdx + "_" + imgIdx + "." + ext);
            File tmp = new File(dir, chIdx + "_" + imgIdx + ".part");
            java.io.InputStream in = conn.getInputStream();
            FileOutputStream fo = new FileOutputStream(tmp);
            byte[] buf = new byte[16384];
            int n, total = 0;
            boolean tooBig = false;
            final int MAX_IMG_BYTES = 20 * 1024 * 1024;   // P1-9：单图上限 20MB
            while ((n = in.read(buf)) > 0) {
                total += n;
                if (total > MAX_IMG_BYTES) { tooBig = true; break; }
                fo.write(buf, 0, n);
            }
            fo.flush();
            fo.close();
            in.close();
            conn.disconnect();
            if (tooBig) {
                tmp.delete();
                callback(cb, errJson(new Throwable("image too large")));
                return;
            }
            // 空文件说明抓失败了，别留垃圾
            if (total < 64) {
                tmp.delete();
                callback(cb, errJson(new Throwable("empty body")));
                return;
            }
            // P1-9：按魔数确认真是图片，HTML 验证/错误页不能当图存下
            if (!isImageFile(tmp)) {
                tmp.delete();
                callback(cb, errJson(new Throwable("not image")));
                return;
            }
            if (f.exists()) f.delete();
            tmp.renameTo(f);

            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("path", f.getAbsolutePath());
            o.put("bytes", total);
            callback(cb, o.toString());
        } catch (Throwable t) {
            callback(cb, errJson(t));
        }
    }

    /** 按文件头魔数判断 JPEG/PNG/GIF/WebP */
    private static boolean isImageFile(File f) {
        java.io.FileInputStream fi = null;
        try {
            fi = new java.io.FileInputStream(f);
            byte[] h = new byte[12];
            int n = fi.read(h);
            if (n < 4) return false;
            if ((h[0] & 0xFF) == 0xFF && (h[1] & 0xFF) == 0xD8 && (h[2] & 0xFF) == 0xFF) return true; // JPEG
            if ((h[0] & 0xFF) == 0x89 && h[1] == 'P' && h[2] == 'N' && h[3] == 'G') return true;       // PNG
            if (h[0] == 'G' && h[1] == 'I' && h[2] == 'F' && h[3] == '8') return true;                 // GIF
            if (n >= 12 && h[0] == 'R' && h[1] == 'I' && h[2] == 'F' && h[3] == 'F'
                    && h[8] == 'W' && h[9] == 'E' && h[10] == 'B' && h[11] == 'P') return true;       // WebP
            return false;
        } catch (Throwable t) {
            return false;
        } finally {
            if (fi != null) try { fi.close(); } catch (Throwable ignored) {}
        }
    }

    /** 图片本地路径（给 JS 拼 file:// URL 用） */
    @JavascriptInterface
    public String imgDir(String bookId) {
        File dir = new File(bookDir(bookId), "img");
        if (!dir.exists()) dir.mkdirs();
        return dir.getAbsolutePath();
    }

    /** 已下载图片数量 */
    @JavascriptInterface
    public int imgCount(String bookId) {
        try {
            File dir = new File(bookDir(bookId), "img");
            if (!dir.exists()) return 0;
            String[] list = dir.list();
            return list == null ? 0 : list.length;
        } catch (Throwable t) { return 0; }
    }

    /** 删掉整本漫画的图片 */
    @JavascriptInterface
    public void deleteImgs(String bookId) {
        try {
            File dir = new File(bookDir(bookId), "img");
            if (!dir.exists()) return;
            File[] fs = dir.listFiles();
            if (fs != null) for (int i = 0; i < fs.length; i++) fs[i].delete();
            dir.delete();
        } catch (Throwable t) {}
    }

    @JavascriptInterface
    public String storageRoot() {
        return storeRoot().getAbsolutePath();
    }
}
