package com.xike.yushu;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.IBinder;

/**
 * 下载保活服务。
 *
 * 做两件事：
 *  1. 给本进程一个「前台服务」身份，App 切后台不会被降权/回收，
 *     WebView 里的 JS 也就能继续跑下载。
 *  2. 把当前下载内容显示到通知栏 —— 书名、类型、进度、剩余时间。
 *
 * ⚠️ 为什么下载本身不搬到这里：
 * 源站的正文解析规则全部在 engine.js（正则 + DOM 处理），
 * 搬到 Java 等于把整个引擎重写一遍，改错一处就整本书抓不到内容。
 * 所以这里不碰网络、不碰内容，只负责「让进程活着」和「把进度显示出来」。
 * 进度由 Bridge.updateDownloadNotice 从 JS 侧推进来，存在静态字段里。
 */
public class DownloadKeepAlive extends Service {

    private static final String CH_ID = "yushu_download";
    private static final int NOTI_ID = 1001;

    /** 服务在跑的时候留一份自己的引用，方便 Bridge 那边直接刷新通知 */
    private static volatile DownloadKeepAlive instance;

    @Override
    public IBinder onBind(Intent intent) { return null; }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        try {
            ensureChannel(this);
            startForeground(NOTI_ID, buildNotification(this));
        } catch (Throwable t) {
            // 起不来就退化成普通服务，下载照样跑，只是后台可能被回收
            try { startForeground(NOTI_ID, new Notification()); } catch (Throwable ignored) {}
        }
        // 不要 START_STICKY：下完了就该停，别自己重启
        return START_NOT_STICKY;
    }

    private static void ensureChannel(Context c) {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
        if (nm == null) return;
        NotificationChannel ch = new NotificationChannel(
                CH_ID, "下载", NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        ch.setSound(null, null);
        ch.enableVibration(false);
        ch.setDescription("后台下载小说 / 漫画时显示进度");
        nm.createNotificationChannel(ch);
    }

    @SuppressWarnings("deprecation")
    private static Notification buildNotification(Context c) {
        String title = Bridge.dlNoticeTitle();
        String sub = Bridge.dlNoticeSub();
        boolean hasJob = (sub != null);

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            b = new Notification.Builder(c, CH_ID);
        } else {
            b = new Notification.Builder(c);
        }
        b.setContentTitle(hasJob ? title : "沉书")
         .setContentText(hasJob ? sub : "准备中…")
         .setSmallIcon(android.R.drawable.stat_sys_download)
         .setOngoing(true)
         .setOnlyAlertOnce(true)      // 进度刷新别一直响
         .setShowWhen(false);

        // 有进度信息就画一条进度条（从文字里解析 percent，解析不到就不画）
        int pct = parsePercent(sub);
        if (hasJob && pct >= 0) {
            b.setProgress(100, pct, false);
        } else {
            b.setProgress(0, 0, true);   // 不确定进度：转圈
        }

        if (Build.VERSION.SDK_INT >= 16) {
            b.setStyle(new Notification.BigTextStyle()
                    .bigText(hasJob ? (title + "\n" + sub) : "准备中…"));
        }
        return b.build();
    }

    /** 从 "65/1193 章 · 5% · 剩13分" 里取 5 */
    private static int parsePercent(String s) {
        if (s == null) return -1;
        int i = s.indexOf('%');
        if (i <= 0) return -1;
        int j = i - 1;
        while (j >= 0 && Character.isDigit(s.charAt(j))) j--;
        try {
            int v = Integer.parseInt(s.substring(j + 1, i));
            return Math.max(0, Math.min(100, v));
        } catch (Throwable t) {
            return -1;
        }
    }

    /** Bridge 每次收到新进度就调一下，把通知内容换掉 */
    public static void refresh(Context c) {
        DownloadKeepAlive svc = instance;
        if (svc == null || c == null) return;
        try {
            NotificationManager nm =
                    (NotificationManager) c.getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            ensureChannel(c);
            nm.notify(NOTI_ID, buildNotification(c));
        } catch (Throwable ignored) {}
    }

    @Override
    public void onDestroy() {
        instance = null;
        try { stopForeground(true); } catch (Throwable ignored) {}
        super.onDestroy();
    }
}
