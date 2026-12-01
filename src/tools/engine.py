#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
书源引擎原型 —— 先在这里把规则跑通、把坑踩完，再原样移植成 App 内的 JS。
跑法：python3 tools/engine.py 蛊真人
"""
import re, html, time, sys, json, gzip, ssl, urllib.request, urllib.parse

UA = ("Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36")
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE

MIN_GAP = 2.6          # 同域最小请求间隔（秒），绕 Cloudflare
_last = {}

def _throttle(host):
    now = time.time()
    gap = now - _last.get(host, 0)
    if gap < MIN_GAP:
        time.sleep(MIN_GAP - gap)
    _last[host] = time.time()

def http(url, referer=None, data=None, timeout=25, retries=3):
    host = urllib.parse.urlparse(url).netloc
    last = None
    for i in range(retries):
        try:
            _throttle(host)
            headers = {
                "User-Agent": UA,
                "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
                "Accept-Language": "zh-CN,zh;q=0.9",
            }
            if referer:
                headers["Referer"] = referer
            body = None
            if data is not None:
                body = urllib.parse.urlencode(data).encode()
                headers["Content-Type"] = "application/x-www-form-urlencoded"
            req = urllib.request.Request(url, data=body, headers=headers)
            r = urllib.request.urlopen(req, timeout=timeout, context=CTX)
            raw = r.read()
            if r.headers.get("Content-Encoding") == "gzip":
                raw = gzip.decompress(raw)
            return _decode(raw), r.status
        except Exception as e:
            last = e
            time.sleep(1.5 * (i + 1))
    raise last

def _decode(raw):
    head = raw[:2048].decode("latin-1", "ignore")
    m = re.search(r'charset\s*=\s*["\']?([\w-]+)', head, re.I)
    for enc in ([m.group(1)] if m else []) + ["utf-8", "gbk"]:
        try:
            return raw.decode(enc)
        except Exception:
            pass
    return raw.decode("utf-8", "ignore")

# ─────────────── 正文清洗 ───────────────

AD_PATTERNS = [
    r"天才一秒记住", r"请记住本书首发", r"首发域名", r"最新章节.{0,8}(地址|域名)",
    r"手机.{0,4}阅读网址", r"无弹窗.{0,6}免费阅读", r"本章未完", r"请收藏本站",
    r"收藏本站", r"章节错误", r"微信公众号", r"版权声明", r"猜你喜欢",
    r"本站所有收录", r"^网站地图$", r"^语言选择$", r"当前浏览器", r"转码失败",
    r"^\s*(飘天文学|笔趣阁|新笔趣阁|顶点小说|书趣阁)\s*$",
    r"^\s*www\.", r"^\s*https?://", r"^第\(?\d+/\d+\)?页$",
    r"^\s*[\d]+\.\s*$",
]
_AD_RE = [re.compile(p) for p in AD_PATTERNS]

def is_ad(line):
    t = line.strip()
    if not t:
        return True
    for p in _AD_RE:
        if p.search(t):
            return True
    if ("http://" in t or "https://" in t or "www." in t):
        cn = sum(1 for c in t if "\u4e00" <= c <= "\u9fff")
        if cn < 8:
            return True
    return False

def clean_text(raw):
    lines = []
    for line in raw.split("\n"):
        t = line.replace("\u3000", " ").strip()
        if not t or is_ad(t):
            continue
        lines.append(t)
    return lines

# 站内拼音替换乱码修复：春秋 → chūn秋、日 → rì 这类
PY_FIX = {
    "chūn": "春", "xià": "夏", "qiū": "秋", "dōng": "冬",
    "rì": "日", "yuè": "月", "xīng": "星", "yún": "云",
    "xìng": "性", "mìng": "命", "shēn": "身", "xīn": "心",
    "shén": "神", "mó": "魔", "dào": "道", "xiān": "仙",
    "gǔ": "蛊", "shī": "师", "zūn": "尊", "zhàn": "战",
    "tiān": "天", "dì": "地", "rén": "人", "lóng": "龙",
    "hǔ": "虎", "fēng": "风", "yǔ": "雨", "léi": "雷",
    "diàn": "电", "guāng": "光", "àn": "暗", "huǒ": "火",
    "shuǐ": "水", "mù": "木", "jīn": "金", "tǔ": "土",
}
_PY_RE = re.compile(r"\b([a-züāáǎàēéěèīíǐìōóǒòūúǔùǖǘǚǜ]{1,8})(?=[\u4e00-\u9fff])")

def fix_mojibake(text):
    """把 'chūn秋蝉' 修回 '春秋蝉'。只替换后面紧跟汉字的拼音片段，避免误伤英文。"""
    def rep(m):
        w = m.group(1)
        return PY_FIX.get(w, w)
    return _PY_RE.sub(rep, text)

# ─────────────── 源定义 ───────────────

class Source:
    key = ""
    name = ""
    host = ""
    can_search = True

    def search(self, kw): return []
    def detail(self, url): return {}
    def toc(self, url): return []
    def content(self, url): return []


class Ibiquge(Source):
    """笔趣阁 ibiquge.cc —— 搜索/目录/正文全通，正文分页要跟 next1"""
    key = "bqg"
    name = "笔趣阁"
    host = "https://www.ibiquge.cc"

    def search(self, kw):
        s, _ = http(f"{self.host}/search.php?q={urllib.parse.quote(kw)}")
        out = []
        for m in re.finditer(r'<dd><h3><a href="(/\d+/)"[^>]*>(?:\[([^\]]*)\])?([^<]+)</a>', s):
            href, cat, name = m.group(1), (m.group(2) or "").strip(), m.group(3).strip()
            out.append({"url": self.host + href, "name": name, "cat": cat,
                        "source": self.key, "sourceName": self.name})
        return out

    def detail(self, url):
        s, _ = http(url, referer=self.host + "/")
        name = (re.findall(r'<h1[^>]*>([^<]+)', s) or [""])[0].strip()
        author = (re.findall(r'作者[：:]\s*<span>([^<]+)', s)
                  or re.findall(r'作者[：:]\s*([^<\s]{2,20})', s) or [""])[0].strip()
        status = (re.findall(r'状态[：:]\s*<span>([^<]+)', s) or [""])[0].strip()
        cover = (re.findall(r'<img src="(/images/[^"]+)"', s) or [""])[0]
        intro = (re.findall(r'<meta name="description" content="([^"]*)"', s) or [""])[0]
        intro = html.unescape(intro).strip()
        # 站点的 description 是 SEO 套话，抽掉
        intro = re.sub(r"^.*?目录最新章节由网友提供[，,]?", "", intro)
        intro = re.sub(r"笔趣阁小说网.*$", "", intro).strip()
        return {"name": name, "author": author, "status": status,
                "cover": self.host + cover if cover else "",
                "intro": intro[:300]}

    def toc(self, url):
        base = url.rstrip("/")
        chapters, seen = [], set()

        def grab(s):
            # 目录正文只在 book_list 区块里；页面顶部还有「最新章节」区块会污染
            i = s.find('class="book_list')
            block = s[i:] if i >= 0 else s
            k = block.find('class="pages"')
            if k > 0:
                block = block[:k]
            out = []
            for href, num, title in re.findall(
                    r'<a href="(/\d+/(\d+)\.html)"[^>]*>([^<]{1,80})</a>', block):
                out.append((href, int(num), title.strip()))
            return out

        s0, _ = http(f"{base}/", referer=self.host + "/")
        items = grab(s0)
        # 找总页数
        maxp = 1
        for m in re.finditer(r'index_(\d+)\.html', s0):
            maxp = max(maxp, int(m.group(1)))
        for i in range(1, maxp + 1):
            try:
                s, _ = http(f"{base}/index_{i}.html", referer=base + "/")
            except Exception:
                break
            items += grab(s)

        for href, num, title in items:
            if href in seen:
                continue
            seen.add(href)
            chapters.append({"url": self.host + href, "title": title, "n": num})
        chapters.sort(key=lambda c: c["n"])
        return chapters

    def content(self, url):
        pages, seen, cur = [], set(), url
        for _ in range(12):
            if cur in seen:
                break
            seen.add(cur)
            s, _ = http(cur, referer=self.host + "/")
            m = re.search(r'<article[^>]*>(.*?)</article>', s, re.S)
            if not m:
                break
            pages.append(_html2text(m.group(1)))
            nx = re.search(r'id="next1"[^>]*href="([^"]+)"', s)
            if not nx:
                break
            nxt = nx.group(1)
            if not re.search(r"_\d+\.html$", nxt):
                break
            cur = self.host + nxt if nxt.startswith("/") else nxt
        return clean_text("\n".join(pages))


class Ptwxz(Source):
    """飘天文学 ptwxz.net —— 搜索被验证页挡死，只能按书号直连；
    目录顺序乱且重复，按「第N节/章」解析排序；正文有拼音乱码要修。"""
    key = "pt"
    name = "飘天文学"
    host = "https://www.ptwxz.net"
    can_search = False

    def detail(self, url):
        s, _ = http(url, referer=self.host + "/")
        name = (re.findall(r'<h1[^>]*>([^<]+)', s) or [""])[0].strip()
        author = (re.findall(r'og:novel:author"\s+content="([^"]+)"', s) or [""])[0].strip()
        status = (re.findall(r'og:novel:status"\s+content="([^"]+)"', s) or [""])[0].strip()
        cover = (re.findall(r'og:image"\s+content="([^"]+)"', s) or [""])[0].strip()
        intro = (re.findall(r'name="description"\s+content="([^"]*)"', s) or [""])[0]
        intro = html.unescape(intro).strip()
        if len(intro) > 300:
            intro = intro[:300] + "…"
        return {"name": name, "author": author, "status": status,
                "cover": cover, "intro": intro}

    def toc(self, url):
        base = url.rstrip("/")
        s, _ = http(base + "/index.html", referer=base + "/")
        raw = re.findall(r'<a href="(/(\d+)/(\d+)\.html)"[^>]*>([^<]{1,120})</a>', s)
        out, seen, seen_n = [], set(), set()
        for href, bid, num, title in raw:
            if href in seen:
                continue
            seen.add(href)
            t = re.sub(r"\s+\d{4}-\d{2}-\d{2}.*$", "", title).strip()
            if not t or t.startswith("http"):
                continue
            m = re.search(r"第\s*(\d+)\s*[节章回]", t)
            n = int(m.group(1)) if m else 10 ** 9
            if n in seen_n:
                continue
            seen_n.add(n)
            out.append({"url": self.host + href, "title": t, "n": n})
        out.sort(key=lambda c: c["n"])
        return out

    def content(self, url):
        s, _ = http(url, referer=self.host + "/")
        if "访问验证" in s or "Just a moment" in s:
            raise RuntimeError("源站验证拦截")
        ps = re.findall(r"<p[^>]*>(.*?)</p>", s, re.S)
        body = "\n".join(_html2text(p) for p in ps)
        return clean_text(fix_mojibake(body))


def _html2text(s):
    s = re.sub(r"<script.*?</script>", "", s, flags=re.S)
    s = re.sub(r"<style.*?</style>", "", s, flags=re.S)
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"</p>|</div>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    return html.unescape(s)


SOURCES = {s.key: s() for s in (Ibiquge, Ptwxz)}

# 已知书号：搜索不可用时的兜底（这些是实测能读的）
KNOWN = {
    "蛊真人": [
        {"source": "pt", "url": "https://www.ptwxz.net/64898136783/", "name": "蛊真人"},
    ],
}

def search_all(kw):
    out = []
    for src in SOURCES.values():
        if not src.can_search:
            continue
        try:
            out.extend(src.search(kw))
        except Exception as e:
            print(f"  [{src.name}] 搜索失败: {e}", file=sys.stderr)
    for k in KNOWN.get(kw, []):
        s = SOURCES[k["source"]]
        out.append({"url": k["url"], "name": k["name"], "cat": "",
                    "source": s.key, "sourceName": s.name})
    return out


def main():
    kw = sys.argv[1] if len(sys.argv) > 1 else "蛊真人"
    print(f"搜索：{kw}")
    res = search_all(kw)
    for i, r in enumerate(res):
        print(f"  [{i}] {r['sourceName']:6s} {r['name']}  {r['url']}")

    if not res:
        return
    # 挑《蛊真人》本体
    target = next((r for r in res if r["name"].strip() == kw), res[0])
    print(f"\n选中：{target['sourceName']} {target['name']}")

    src = SOURCES[target["source"]]
    d = src.detail(target["url"])
    print(f"详情：{json.dumps(d, ensure_ascii=False)}")

    print("拉目录…")
    toc = src.toc(target["url"])
    print(f"目录：{len(toc)} 章")
    for c in toc[:3]:
        print(f"  {c['title']}")
    print("  …")
    for c in toc[-2:]:
        print(f"  {c['title']}")

    print("\n抽第 10 章正文…")
    ch = toc[min(9, len(toc) - 1)]
    lines = src.content(ch["url"])
    print(f"{ch['title']} —— {len(lines)} 段 {sum(len(x) for x in lines)} 字")
    for l in lines[:6]:
        print(f"  > {l[:70]}")

    # 广告体检
    bad = [l for l in lines if is_ad(l)]
    print(f"\n残留广告行：{len(bad)}")

if __name__ == "__main__":
    main()
