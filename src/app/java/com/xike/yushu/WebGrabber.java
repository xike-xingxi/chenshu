package com.xike.yushu;

import android.annotation.SuppressLint;
import android.graphics.Color;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import java.util.ArrayDeque;

/**
 * 隐藏 WebView 抓取器。
 *
 * 为什么必须用 WebView：轻小说文库（wenku8.net）这类站挂了 Cloudflare 的
 * JS 质询，原生 HttpURLConnection 拿到的永远是 403 质询页；只有真正跑 JS
 * 的浏览器环境才能过检并拿到 cf_clearance cookie。抓完一次之后同一
 * WebView 复用 cookie，后续章节就顺畅了。
 *
 * 用法（都在主线程）：
 *   grabber = new WebGrabber(root);
 *   grabber.fetch(url, callbackJson -> ...);   // 回调回传 {ok,html,url,title}
 *
 * 请求串行排队：并发请求会被 CF 判定为自动化，反而全部触发质询。
 */
public class WebGrabber {

    /** 质询页最多重试次数与每次间隔 */
    private static final int MAX_TRIES = 14;
    private static final long RETRY_MS = 900;

    private final Handler ui = new Handler(Looper.getMainLooper());
    private WebView wv;
    private final ViewGroup host;
    private final Bridge bridge;

    /** 串行队列，元素是 {url, cb} */
    private final ArrayDeque<String[]> queue = new ArrayDeque<String[]>();
    private boolean busy = false;

    private String curUrl, curCb, curSel;
    private int tries = 0;
    /** P1-4：单任务总超时，避免页面永不 finish 时队列永久堵死 */
    private static final long TASK_TIMEOUT_MS = 30000;
    private Runnable timeoutTask = null;

    public WebGrabber(ViewGroup host, Bridge bridge) {
        this.host = host;
        this.bridge = bridge;
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    private void ensure() {
        if (wv != null) return;
        wv = new WebView(host.getContext());
        WebSettings s = wv.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadsImagesAutomatically(false);   // 只要文字，省流量
        s.setBlockNetworkImage(true);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        // 桌面 UA：wenku8 的移动版跳转更频繁，桌面版页面结构稳定
        s.setUserAgentString("Mozilla/5.0 (Windows NT 10.0; Win64; x64) " +
                "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36");

        if (Build.VERSION.SDK_INT >= 21) {
            CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);
        }
        CookieManager.getInstance().setAcceptCookie(true);

        wv.setBackgroundColor(Color.TRANSPARENT);
        wv.setWebChromeClient(new WebChromeClient());
        wv.setWebViewClient(new WebViewClient() {
            @Override public void onPageFinished(WebView v, String url) {
                // 首帧之后稍等一下：CF 质询脚本要时间跑完
                ui.postDelayed(new Runnable() {
                    @Override public void run() { probe(); }
                }, 320);
            }

            @android.annotation.TargetApi(23)
            @Override public void onReceivedError(WebView v,
                    android.webkit.WebResourceRequest req,
                    android.webkit.WebResourceError err) {
                // P1-4：主框架加载失败直接判失败并释放队列，别等总超时
                try {
                    if (req != null && !req.isForMainFrame()) return;
                } catch (Throwable ignored) {}
                if (curUrl != null) {
                    finishWith("{\"ok\":false,\"error\":\"load-error\",\"body\":\"\"}");
                }
            }

            @SuppressWarnings("deprecation")
            @Override public void onReceivedError(WebView v, int errorCode,
                    String description, String failingUrl) {
                // API <23 走这个老回调，语义同上
                if (curUrl != null) {
                    finishWith("{\"ok\":false,\"error\":\"load-error\",\"body\":\"\"}");
                }
            }
        });

        // 必须真正挂到窗口上：完全离屏的 WebView 有时不执行 challenge 脚本。
        // 1dp 大小 + 全透明，用户看不见但确实在渲染。
        host.addView(wv, new ViewGroup.LayoutParams(1, 1));
        wv.setAlpha(0f);
        wv.setVisibility(View.VISIBLE);
    }

    /** 还能挂更久就重试，否则判定失败 */
    private void probe() {
        if (wv == null || curUrl == null) return;
        // sel 有值时直接取该元素的纯文本（正文页用，省得 JS 侧再解 HTML）
        final String selJs = (curSel == null || curSel.length() == 0)
                ? "null" : quoteJson(curSel);
        final String js =
            "(function(){try{"
            + "var t=(document.title||''),b=(document.body?document.body.innerText:'');"
            + "var chal=/Just a moment|\\u8bf7\\u7a0d\\u5019|Attention Required|"
            + "\\u6b63\\u5728\\u8fdb\\u884c\\u5b89\\u5168\\u9a8c\\u8bc1|checking your browser/i"
            + ".test(t+b);"
            + "if(chal)return 'RETRY';"
            + "var sel=" + selJs + ";"
            + "if(sel){var el=document.querySelector(sel);"
            + "return el?(el.innerText||'RETRY'):'RETRY';}"
            + "return document.documentElement?document.documentElement.outerHTML:'';"
            + "}catch(e){return 'RETRY';}})()";

        wv.evaluateJavascript(js, new android.webkit.ValueCallback<String>() {
            @Override public void onReceiveValue(String val) {
                String out = unquote(val);
                if ("RETRY".equals(out)) {
                    if (++tries >= MAX_TRIES) {
                        finishWith("{\"ok\":false,\"error\":\"cf-blocked\",\"body\":\"\"}");
                    } else {
                        ui.postDelayed(new Runnable() {
                            @Override public void run() { probe(); }
                        }, RETRY_MS);
                    }
                    return;
                }
                if (out == null || out.length() < 40) {
                    // 空页也重试几次
                    if (++tries >= MAX_TRIES) {
                        finishWith("{\"ok\":false,\"error\":\"empty\",\"body\":\"\"}");
                    } else {
                        ui.postDelayed(new Runnable() {
                            @Override public void run() { probe(); }
                        }, RETRY_MS);
                    }
                    return;
                }
                finishWith("{\"ok\":true,\"body\":" + quoteJson(out) + "}");
            }
        });
    }

    private void finishWith(String payload) {
        if (timeoutTask != null) { ui.removeCallbacks(timeoutTask); timeoutTask = null; }
        String cb = curCb;
        curUrl = null;
        curCb = null;
        curSel = null;
        tries = 0;
        busy = false;
        if (cb != null && bridge != null) {
            // 复用 Bridge 的 callback：它负责把 JSON 送回 window.__bridge
            try { bridge.deliver(cb, payload); } catch (Throwable ignored) {}
        }
        pump();
    }

    /** 取下一个任务 */
    private void pump() {
        if (busy) return;
        String[] job;
        synchronized (queue) {
            job = queue.poll();
        }
        if (job == null) return;
        busy = true;
        curUrl = job[0];
        curCb = job[1];
        curSel = job.length > 2 ? job[2] : null;
        tries = 0;
        // P1-4：挂总超时，到点强制失败并 pump 下一个
        if (timeoutTask != null) ui.removeCallbacks(timeoutTask);
        timeoutTask = new Runnable() {
            @Override public void run() {
                if (curUrl != null) {
                    finishWith("{\"ok\":false,\"error\":\"timeout\",\"body\":\"\"}");
                }
            }
        };
        ui.postDelayed(timeoutTask, TASK_TIMEOUT_MS);
        ensure();
        try {
            wv.loadUrl(curUrl);
        } catch (Throwable t) {
            finishWith("{\"ok\":false,\"error\":\"load\",\"body\":\"\"}");
        }
    }

    /** 主线程调用 */
    public void fetch(String url, String cb) { fetch(url, cb, null); }

    public void fetch(String url, String cb, String sel) {
        synchronized (queue) {
            queue.add(new String[]{url, cb, sel == null ? "" : sel});
        }
        pump();
    }

    // ── 字符串工具 ──

    /** evaluateJavascript 返回值是带引号的 JSON 字符串字面量，先还原 */
    private static String unquote(String v) {
        if (v == null) return null;
        if (v.length() >= 2 && v.charAt(0) == '"' && v.charAt(v.length() - 1) == '"') {
            StringBuilder sb = new StringBuilder(v.length());
            for (int i = 1; i < v.length() - 1; i++) {
                char c = v.charAt(i);
                if (c == '\\' && i + 1 < v.length() - 1) {
                    char n = v.charAt(++i);
                    switch (n) {
                        case 'n': sb.append('\n'); break;
                        case 't': sb.append('\t'); break;
                        case 'r': sb.append('\r'); break;
                        case 'b': sb.append('\b'); break;
                        case 'f': sb.append('\f'); break;
                        case 'u':
                            if (i + 4 < v.length()) {
                                try {
                                    sb.append((char) Integer.parseInt(
                                            v.substring(i + 1, i + 5), 16));
                                    i += 4;
                                } catch (Throwable e) { sb.append(n); }
                            }
                            break;
                        default: sb.append(n);
                    }
                } else {
                    sb.append(c);
                }
            }
            return sb.toString();
        }
        if ("null".equals(v)) return null;
        return v;
    }

    /** 把任意字符串塞进 JSON 值位置 */
    private static String quoteJson(String s) {
        StringBuilder sb = new StringBuilder(s.length() + 16);
        sb.append('"');
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '"': sb.append("\\\""); break;
                case '\\': sb.append("\\\\"); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                default:
                    if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
                    else sb.append(c);
            }
        }
        sb.append('"');
        return sb.toString();
    }

    /** 页面销毁时清理 */
    public void destroy() {
        if (timeoutTask != null) { ui.removeCallbacks(timeoutTask); timeoutTask = null; }
        synchronized (queue) { queue.clear(); }
        busy = false;
        curUrl = null; curCb = null; curSel = null;
        try {
            if (wv != null) {
                wv.setVisibility(View.GONE);
                if (wv.getParent() instanceof ViewGroup) {
                    ((ViewGroup) wv.getParent()).removeView(wv);
                }
                wv.destroy();
            }
        } catch (Throwable ignored) {}
        wv = null;
    }
}
