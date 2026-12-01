# -*- coding: utf-8 -*-
"""实测书源：搜索 -> 详情 -> 目录 -> 正文，四步全过才留下"""
import sys, json, re, subprocess, urllib.parse, time, html as H
sys.path.insert(0, '/storage/emulated/0/app相关/yushu/tools')
import legado

T = '/data/data/com.dsh.android/files/tmp/nv/'
UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'
KEY = '鬼吹灯'

def fetch(u, ref, timeout=10):
    """返回 (code, text)；用二进制读，编码自动尝试"""
    try:
        r = subprocess.run(
            ['curl','-sL','-m',str(timeout),'-A',UA,'-H','Referer: '+ref,
             '-w','\n@@C%{http_code}', u],
            capture_output=True, timeout=timeout+4)
        raw = r.stdout
        if b'\n@@C' not in raw:
            return '000', ''
        body, code = raw.rsplit(b'\n@@C', 1)
        return code.decode('ascii','ignore').strip(), to_text(body)
    except Exception:
        return '000', ''

def to_text(raw):
    """按常见编码解码，全失败则 utf-8 忽略错误"""
    for enc in ('utf-8', 'gbk', 'gb18030', 'big5'):
        try:
            return raw.decode(enc)
        except Exception:
            continue
    return raw.decode('utf-8', 'ignore')

def build(url, key, page=1):
    return url.replace('{{key}}', urllib.parse.quote(key)).replace('{{page}}', str(page))

def apply_regex(val, rule):
    """处理 a##b 形式：用 b 替换匹配 a"""
    if not rule or not isinstance(rule, str) or '##' not in rule:
        return val
    parts = rule.split('##')
    if len(parts) < 2:
        return val
    pat = parts[1]
    rep = parts[2] if len(parts) > 2 else ''
    try:
        return re.sub(pat, rep, val)
    except Exception:
        return val

def test_source(src):
    host = src['h']
    ref = host + '/'
    out = {'name': src['n'], 'host': host, 'ok': False, 'why': ''}

    # 1. 搜索
    raw_s = src['s']
    if raw_s.startswith('http'):
        su = build(raw_s, KEY)
    elif raw_s.startswith('/'):
        su = build(host + raw_s, KEY)
    else:
        su = build(host + '/' + raw_s, KEY)
    code, body = fetch(su, ref)
    if code != '200' or len(body) < 200:
        out['why'] = 'search http ' + code
        return out
    root = legado.parse(body)
    lst = legado.chain([root], src['rs'].get('bookList', ''))
    if not lst:
        out['why'] = 'no bookList'
        return out

    item = None
    name = ''
    url = ''
    for it in lst[:5]:
        nm = legado.pick_one(it, src['rs'].get('name', ''))
        bu = legado.pick_one(it, src['rs'].get('bookUrl', ''))
        bu = apply_regex(bu, src['rs'].get('bookUrl', ''))
        if nm and bu:
            item, name = it, nm
            url = legado.resolve_url(host, bu)
            break
    if not item:
        out['why'] = 'no name/url'
        return out
    out['name'] = name
    out['url'] = url

    # 2. 详情（可选）
    # 3. 目录
    code, body = fetch(url, ref)
    if code != '200':
        out['why'] = 'detail http ' + code
        return out
    droot = legado.parse(body)

    # 目录可能在独立页面（tocUrl）
    toc_url = legado.pick_one(droot, src['ri'].get('tocUrl', '')) if src['ri'].get('tocUrl') else ''
    if toc_url:
        toc_url = legado.resolve_url(url, toc_url)
        c2, b2 = fetch(toc_url, url)
        if c2 == '200' and len(b2) > 200:
            droot = legado.parse(b2)

    chs = legado.chain([droot], src['rt'].get('chapterList', ''))
    if not chs:
        out['why'] = 'no chapterList'
        return out
    chname = legado.pick_one(chs[0], src['rt'].get('chapterName', ''))
    churl = legado.pick_one(chs[0], src['rt'].get('chapterUrl', ''))
    churl = apply_regex(churl, src['rt'].get('chapterUrl', ''))
    if not churl:
        out['why'] = 'no chapterUrl'
        return out
    churl = legado.resolve_url(url, churl)
    out['chapters'] = len(chs)
    out['ch'] = chname

    # 4. 正文
    code, body = fetch(churl, url)
    if code != '200':
        out['why'] = 'content http ' + code
        return out
    croot = legado.parse(body)
    craw = legado.pick_one(croot, src['rc'].get('content', ''))
    if not craw or len(craw) < 100:
        out['why'] = 'no content'
        return out
    txt = re.sub(r'<[^>]+>', '\n', craw)
    txt = H.unescape(txt)
    lines = [x.strip() for x in txt.split('\n') if x.strip()]
    n = sum(len(x) for x in lines)
    if n < 300:
        out['why'] = 'content too short %d' % n
        return out
    out['chars'] = n
    out['ok'] = True
    return out

if __name__ == '__main__':
    import os
    f = T+'live_sources.json' if os.path.exists(T+'live_sources.json') else T+'sources.json'
    srcs = json.load(open(f, encoding='utf-8'))
    lo = int(sys.argv[1]) if len(sys.argv) > 1 else 0
    hi = int(sys.argv[2]) if len(sys.argv) > 2 else len(srcs)
    good = []
    for i, s in enumerate(srcs[lo:hi], lo):
        r = test_source(s)
        flag = 'OK ' if r['ok'] else 'xx '
        print('%3d %s %-20s %s' % (i, flag, (r['name'] or '')[:18], r['why'] or ('%d章/%d字' % (r.get('chapters',0), r.get('chars',0)))), flush=True)
        if r['ok']:
            good.append(r)
        time.sleep(0.3)
    json.dump(good, open(T+'good_%d_%d.json' % (lo,hi), 'w'), ensure_ascii=False, indent=1)
    print('通过:', len(good), '/', hi-lo)
