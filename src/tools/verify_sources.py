#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""书源规则验证器：在写进 App 之前，先把「搜索→详情→目录→正文」全链路跑通。
每个源都必须证明能拿到《蛊真人》的真实正文，否则不进 App。"""
import re, html, time, sys, urllib.request, urllib.parse, gzip, io, ssl

UA = ("Mozilla/5.0 (Linux; Android 11; SM-G975F) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36")
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE

def get(url, referer=None, timeout=25, retries=3):
    last = None
    for attempt in range(retries):
        try:
            return _get(url, referer, timeout)
        except Exception as e:
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise last

def _get(url, referer=None, timeout=25):
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9",
        **({"Referer": referer} if referer else {}),
    })
    r = urllib.request.urlopen(req, timeout=timeout, context=CTX)
    raw = r.read()
    if r.headers.get("Content-Encoding") == "gzip":
        raw = gzip.decompress(raw)
    head = raw[:2048].decode("latin-1", "ignore")
    m = re.search(r'charset\s*=\s*["\']?([\w-]+)', head, re.I)
    encs = []
    if m: encs.append(m.group(1))
    encs += ["utf-8", "gbk"]
    for e in encs:
        try: return raw.decode(e), r.status
        except Exception: pass
    return raw.decode("utf-8", "ignore"), r.status

def txt(s):
    s = re.sub(r"<script.*?</script>", "", s, flags=re.S)
    s = re.sub(r"<br\s*/?>", "\n", s, flags=re.I)
    s = re.sub(r"</p>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    return html.unescape(s)

AD = [r"天才一秒记住", r"请记住本书首发", r"首发域名", r"最新章节.{0,8}(地址|域名)",
      r"手机.{0,4}阅读网址", r"无弹窗.{0,6}免费阅读", r"本章未完", r"请收藏本站",
      r"收藏本站", r"章节错误", r"微信公众号", r"版权声明", r"猜你喜欢",
      r"本站所有收录", r"网站地图", r"语言选择", r"当前浏览器", r"转码失败",
      r"^\s*(飘天文学|笔趣阁|新笔趣阁)\s*$", r"^\s*www\.", r"^\s*https?://"]

def clean(text):
    out = []
    for line in text.split("\n"):
        t = line.replace("\u3000", " ").strip()
        if not t: continue
        if re.match(r"^第?\(\d+/\d+\)页$", t): continue
        if re.match(r"^第[（(]?\d+/\d+[)）]?页$", t): continue
        if any(re.search(p, t) for p in AD): continue
        out.append(t)
    return out

# ─────────────── 源 1：笔趣阁 ibiquge.cc ───────────────
class Ibiquge:
    name = "笔趣阁"
    host = "https://www.ibiquge.cc"

    def search(self, kw):
        url = f"{self.host}/search.php?q={urllib.parse.quote(kw)}"
        s, code = get(url)
        res = []
        for m in re.finditer(r'<h3><a href="(/\d+/)"[^>]*>\[([^\]]*)\]?([^<]+)</a>', s):
            res.append({"url": self.host + m.group(1), "name": m.group(3).strip(),
                        "cat": m.group(2).strip()})
        if not res:
            for m in re.finditer(r'<dd><h3><a href="(/\d+/)"[^>]*>([^<]+)</a>', s):
                res.append({"url": self.host + m.group(1), "name": m.group(2).strip()})
        return res

    def detail(self, url):
        s, code = get(url)
        name = (re.findall(r'<h1[^>]*>([^<]+)', s) or [""])[0].strip()
        author = (re.findall(r'作者[：:]\s*<[^>]*>([^<]+)', s) or [""])[0].strip()
        cover = (re.findall(r'<img src="(/images/[^"]+)"', s) or [""])[0]
        intro = ""
        m = re.search(r'<meta name="description" content="([^"]*)"', s)
        if m: intro = html.unescape(m.group(1))
        return {"name": name, "author": author, "cover": self.host + cover if cover else "",
                "intro": intro}

    def toc(self, url):
        base = url.rstrip("/")
        chapters, seen = [], set()
        pages = [""] + [f"index_{i}.html" for i in range(1, 60)]
        for p in pages:
            u = f"{base}/{p}" if p else f"{base}/"
            try: s, _ = get(u, referer=base + "/")
            except Exception: break
            found = re.findall(r'<a href="(/\d+/\d+\.html)"[^>]*>([^<]{1,60})</a>', s)
            new = 0
            for href, title in found:
                if href in seen: continue
                seen.add(href); new += 1
                chapters.append({"url": self.host + href, "title": title.strip()})
            if new == 0 and p: break
            if not re.search(rf'index_{len(pages)-1}', s) and p and not found: break
        # 按 URL 里的章节号排序，站内目录本身是倒序/乱序
        chapters.sort(key=lambda c: int(re.search(r'/(\d+)\.html', c["url"]).group(1)))
        return chapters

    def content(self, url):
        pages, seen = [], set()
        cur = url
        for _ in range(12):
            if cur in seen: break
            seen.add(cur)
            s, _ = get(cur, referer=self.host + "/")
            m = re.search(r'<article[^>]*>(.*?)</article>', s, re.S)
            if not m: break
            pages.append(txt(m.group(1)))
            nx = re.search(r'id="next1"[^>]*href="([^"]+)"', s)
            if not nx: break
            nxt = nx.group(1)
            if not re.search(r'_\d+\.html$', nxt): break
            cur = self.host + nxt if nxt.startswith("/") else nxt
            time.sleep(1.2)
        return clean("\n".join(pages))

# ─────────────── 源 2：飘天文学 ptwxz.net ───────────────
class Ptwxz:
    name = "飘天文学"
    host = "https://www.ptwxz.net"

    def detail(self, url):
        s, _ = get(url, referer=self.host + "/")
        name = (re.findall(r'<h1[^>]*>([^<]+)', s) or [""])[0].strip()
        author = (re.findall(r'og:novel:author"\s+content="([^"]+)"', s)
                  or re.findall(r'作\s*者[：:]\s*([^<\s]{2,20})', s) or [""])[0].strip()
        status = (re.findall(r'og:novel:status"\s+content="([^"]+)"', s) or [""])[0].strip()
        cover = (re.findall(r'og:image"\s+content="([^"]+)"', s) or [""])[0].strip()
        intro = (re.findall(r'name="description"\s+content="([^"]*)"', s) or [""])[0]
        intro = html.unescape(intro).strip()
        if len(intro) > 260: intro = intro[:260] + "…"
        return {"name": name, "author": author, "status": status,
                "cover": cover, "intro": intro}

    def toc(self, url):
        base = url.rstrip("/")
        s, _ = get(base + "/index.html", referer=base + "/")
        ch = re.findall(r'<a href="(/(\d+)/(\d+)\.html)"[^>]*>([^<]{1,120})</a>', s)
        out, seen = [], set()
        for href, bid, num, title in ch:
            if href in seen:
                continue
            seen.add(href)
            t = re.sub(r"\s+\d{4}-\d{2}-\d{2}.*$", "", title).strip()
            if t.startswith("http"):
                continue
            # 目录里章节号是唯一可靠的顺序依据（URL 数字不连续）
            m = re.search(r"第\s*(\d+)\s*[节章回]", t)
            out.append({"url": self.host + href, "title": t,
                        "n": int(m.group(1)) if m else 10 ** 9})
        out.sort(key=lambda c: c["n"])
        # 同一章节号只留一个
        dedup, seen_n = [], set()
        for c in out:
            if c["n"] in seen_n:
                continue
            seen_n.add(c["n"])
            dedup.append(c)
        return dedup

    def content(self, url):
        s, _ = get(url, referer=self.host + "/")
        if "访问验证" in s or "Just a moment" in s:
            return ["[源站验证拦截，请稍后重试]"]
        ps = re.findall(r'<p[^>]*>(.*?)</p>', s, re.S)
        body = "\n".join(txt(p) for p in ps)
        return clean(body)

# ─────────────── 源 3：biquge365 ───────────────
class Biquge365:
    name = "笔趣阁365"
    host = "https://www.biquge365.net"

    def search(self, kw):
        data = urllib.parse.urlencode({"type": "articlename", "s": kw, "submit": ""}).encode()
        req = urllib.request.Request(self.host + "/s.php", data=data,
                                     headers={"User-Agent": UA, "Referer": self.host + "/"})
        r = urllib.request.urlopen(req, timeout=25, context=CTX)
        raw = r.read()
        s = raw.decode("utf-8", "ignore")
        res = []
        for m in re.finditer(r'<a href="(/\d+_\d+/)"[^>]*>([^<]{1,40})</a>', s):
            res.append({"url": self.host + m.group(1), "name": m.group(2).strip()})
        return res

def main():
    print("=" * 70)
    print("书源全链路验证：搜索 → 详情 → 目录 → 正文")
    print("=" * 70)

    # 1. ibiquge
    print("\n[源1] 笔趣阁 ibiquge.cc")
    ib = Ibiquge()
    try:
        rs = ib.search("蛊真人")
        print(f"  搜索: {len(rs)} 条")
        for r in rs[:5]: print(f"    - {r['name']}  {r['url']}")
        # 找《蛊真人》本体（不是作者叫蛊真人的书）
        target = next((r for r in rs if r["name"].strip() in ("蛊真人", "蛊真人（校对版）")), None)
        print(f"  目标书: {target}")
        if target:
            d = ib.detail(target["url"])
            print(f"  详情: {d}")
            toc = ib.toc(target["url"])
            print(f"  目录: {len(toc)} 章  首={toc[0]['title'] if toc else None}  尾={toc[-1]['title'] if toc else None}")
            if toc:
                mid = toc[len(toc)//2]
                print(f"  抽章: {mid['title']} -> {mid['url']}")
                c = ib.content(mid["url"])
                print(f"  正文: {len(c)} 段  {sum(len(x) for x in c)} 字")
                for x in c[:4]: print(f"    > {x[:70]}")
    except Exception as e:
        print(f"  ✗ 失败: {type(e).__name__}: {e}")

    # 2. ptwxz
    print("\n[源2] 飘天文学 ptwxz.net（蛊真人 64898136783）")
    pt = Ptwxz()
    try:
        d = pt.detail("https://www.ptwxz.net/64898136783/")
        print(f"  详情: {d}")
        toc = pt.toc("https://www.ptwxz.net/64898136783/")
        print(f"  目录: {len(toc)} 章  首={toc[0]['title'] if toc else None}  尾={toc[-1]['title'] if toc else None}")
        if toc:
            c = pt.content(toc[0]["url"])
            print(f"  正文: {len(c)} 段  {sum(len(x) for x in c)} 字")
            for x in c[:4]: print(f"    > {x[:70]}")
    except Exception as e:
        print(f"  ✗ 失败: {type(e).__name__}: {e}")

if __name__ == "__main__":
    main()
