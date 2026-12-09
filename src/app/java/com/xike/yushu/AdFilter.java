package com.xike.yushu;

import java.util.regex.Pattern;

/**
 * 广告行识别。小说站把推广塞在正文段落里，光靠 CSS 选择器删不掉，
 * 必须在文本层再滤一遍。
 *
 * 判定原则：宁可漏，不可错杀。所以只匹配“明确的站点推广语”，
 * 不匹配“本章完”“未完待续”这类可能属于作者正文的句子。
 *
 * 与网页层 engine.js 的 AD_RE/isAd 互为镜像，改一处必须同步另一处。
 */
public final class AdFilter {

    private AdFilter() {}

    /** 整行就是站点名/网址 → 广告 */
    private static final Pattern[] FULL = new Pattern[] {
            Pattern.compile("^\\s*[（(【\\[]?\\s*(飘天文学|笔趣阁|新笔趣阁|顶点小说|书趣阁|笔下文学|无弹窗)\\s*[)）】\\]]?\\s*$"),
            Pattern.compile("^\\s*www\\.[A-Za-z0-9.\\-]+\\s*$", Pattern.CASE_INSENSITIVE),
            Pattern.compile("^\\s*https?://\\S+\\s*$", Pattern.CASE_INSENSITIVE),
            Pattern.compile("^\\s*[👉\\->·•★☆\\s]*当前浏览器.*$"),
            Pattern.compile("^\\s*.*转码失败.*$"),
            Pattern.compile("^\\s*.*请退出.{0,6}阅读模式.*$"),
    };

    /** 含这些片段 → 广告 */
    private static final Pattern[] CONTAINS = new Pattern[] {
            Pattern.compile("天才一秒记住"),
            Pattern.compile("请记住本书首发域名"),
            Pattern.compile("首发域名"),
            Pattern.compile("最新章节.{0,8}(地址|域名)"),
            Pattern.compile("手机版阅读网址"),
            Pattern.compile("手机阅读网址"),
            Pattern.compile("最新章节请"),
            Pattern.compile("无弹窗.{0,6}免费阅读"),
            Pattern.compile("本章未完.{0,10}点击下一页"),
            Pattern.compile("请收藏本站"),
            Pattern.compile("收藏本站"),
            Pattern.compile("加入书签"),
            Pattern.compile("章节错误.{0,6}举报"),
            Pattern.compile("求月票.{0,4}求推荐"),
            Pattern.compile("微信公众号"),
            Pattern.compile("搜索\\s*[“\"'].{1,20}[”\"']\\s*$"),
            Pattern.compile("^(飘天文学|笔趣阁|新笔趣阁)\\s*\\S{0,20}$"),
    };

    /** 站点底部版权/推荐 */
    private static final Pattern[] PREFIX = new Pattern[] {
            Pattern.compile("^版权声明[：:]"),
            Pattern.compile("^猜你喜欢[：:]"),
            Pattern.compile("^本站所有收录的内容"),
            Pattern.compile("^网站地图$"),
            Pattern.compile("^语言选择$"),
    };

    public static boolean isAd(String line) {
        if (line == null) return true;
        String t = line.trim();
        if (t.length() == 0) return true;

        for (Pattern p : FULL) if (p.matcher(t).matches()) return true;
        for (Pattern p : PREFIX) if (p.matcher(t).find()) return true;
        // 含 URL 且整行很短 → 推广
        for (Pattern p : CONTAINS) if (p.matcher(t).find()) return true;

        // 长行里夹着 http 链接，且中文很少 → 推广
        if (t.contains("http://") || t.contains("https://") || t.contains("www.")) {
            int cn = 0;
            for (int i = 0; i < t.length(); i++) {
                char c = t.charAt(i);
                if (c >= 0x4e00 && c <= 0x9fff) cn++;
            }
            if (cn < 8) return true;
        }
        return false;
    }
}
