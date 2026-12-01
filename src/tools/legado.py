# -*- coding: utf-8 -*-
"""legado 书源规则解析器（用于筛选可用源，不是最终产物）"""
import re
from html.parser import HTMLParser

VOID = {'br','img','input','hr','meta','link','source','area','base','col','embed','param','track','wbr'}
AUTO = {'li','dd','dt','p','option','tr','td','th'}

class N(object):
    __slots__ = ('tag','attrs','children','txt')
    def __init__(self, tag, attrs=None):
        self.tag = tag
        self.attrs = attrs or {}
        self.children = []
        self.txt = ''
    def alltext(self):
        if self.tag == '#text':
            return self.txt
        return ''.join(c.alltext() for c in self.children)

class DomParser(HTMLParser):
    def __init__(self):
        HTMLParser.__init__(self, convert_charrefs=True)
        self.root = N('root')
        self.stack = [self.root]
    def handle_starttag(self, tag, attrs):
        par = self.stack[-1]
        if tag in AUTO and par.tag == tag:
            self.stack.pop()
            par = self.stack[-1]
        n = N(tag, dict(attrs))
        par.children.append(n)
        if tag not in VOID:
            self.stack.append(n)
    def handle_endtag(self, tag):
        for i in range(len(self.stack)-1, 0, -1):
            if self.stack[i].tag == tag:
                del self.stack[i:]
                return
    def handle_data(self, data):
        if data:
            t = N('#text')
            t.txt = data
            self.stack[-1].children.append(t)

def parse(html):
    p = DomParser()
    try:
        p.feed(html)
    except Exception:
        pass
    return p.root

def _match_class(node, classes):
    have = (node.attrs.get('class') or '').split()
    for c in classes:
        if c not in have:
            return False
    return True

def _descendants(node):
    """所有后代节点（不含自身）"""
    out = []
    for c in node.children:
        if c.tag == '#text':
            continue
        out.append(c)
        out.extend(_descendants(c))
    return out

def select(node, part):
    """单段选择器：tag / .cls / tag.cls / .cls1.cls2 / * ，支持 [n] 索引
    legado 语义是「后代搜索」，不是只找直接子节点。"""
    part = part.strip()
    if not part:
        return [node]
    idx = None
    # tag.0 形式（legado 常用）
    mk = re.search(r'\.(\d+)$', part)
    if mk and not part.startswith('.'):
        idx = int(mk.group(1))
        part = part[:mk.start()]
    m = re.search(r'\[(-?\d+)\]$', part)
    if m:
        idx = int(m.group(1))
        part = part[:m.start()]

    tag = None
    classes = []
    rest = part
    # legado 的 class.xxx 写法 = 按 class 匹配（空格分隔多个 class）
    if rest.startswith('class.'):
        rest = '.' + rest[6:].replace(' ', '.')
    # 选择器里带空格的（如 ".book w"）也按多 class 处理
    elif ' ' in rest and not rest.startswith('*'):
        rest = '.' + '.'.join(rest.split()) if not rest.startswith('.') else rest.replace(' ', '.')
    if rest.startswith('id.'):
        # 按 id 匹配
        want = rest[3:]
        res = [c for c in _descendants(node) if c.attrs.get('id') == want]
        if idx is not None:
            return [res[idx]] if -len(res) <= idx < len(res) else []
        return res
    if rest.startswith('.'):
        classes = [c for c in rest[1:].split('.') if c]
    elif '.' in rest:
        tag, other = rest.split('.', 1)
        classes = [c for c in other.split('.') if c]
    elif rest != '*':
        tag = rest

    res = []
    for c in _descendants(node):
        if tag and c.tag != tag:
            continue
        if classes and not _match_class(c, classes):
            continue
        res.append(c)

    if idx is not None:
        if -len(res) <= idx < len(res):
            return [res[idx]]
        return []
    return res

def chain(nodes, selector):
    """选择器链：@ 分段 + 空格后代分段
    例：'h4 a@href' -> ['h4','a','@href']"""
    # 先把 @ 前后的分隔统一成 '@'
    sel = selector.strip()
    # 'h4 a@href' -> 段 ['h4 a', 'href']
    segs = []
    for p in sel.split('@'):
        p = p.strip()
        if not p:
            continue
        # 空格分词（后代关系），但 'class.a b' 已在 select 内部处理，
        # 这里只处理形如 'h4 a' 的多级标签
        segs.append(p)
    parts = []
    for p in segs:
        # 'class.a b' / '.a b' 是同一节点的多 class（select 里处理）
        if (' ' in p) and not (p.startswith('class.') or p.startswith('.')):
            parts.extend([x for x in p.split() if x])
        else:
            parts.append(p)
    cur = list(nodes)
    for p in parts:
        nxt = []
        for n in cur:
            nxt.extend(select(n, p))
        cur = nxt
        if not cur:
            return []
    return cur

def text_of(node):
    return re.sub(r'\s+', ' ', node.alltext()).strip()

def pick_one(node, sel):
    """取一个值，sel 形如 'h4@a@text'、'a@href'、'.intro@text'"""
    if not sel:
        return ''
    mode = 'text'
    s = sel.strip()
    # 老式规则里选择器和正则混写：a##pat##rep —— 先切掉正则部分
    if '##' in s:
        s = s.split('##')[0].strip()
    for suf, md in (('@text', 'text'), ('@href', 'href'), ('@src', 'src'),
                    ('@html', 'html'), ('@ownText', 'own'), ('@content', 'text')):
        if s.endswith(suf):
            mode = md
            s = s[:-len(suf)]
            break
    else:
        m = re.search(r'@([A-Za-z_][\w-]*)$', s)
        if m:
            mode = 'attr:' + m.group(1)
            s = s[:m.start()]

    sel2 = s.strip().rstrip('@')
    nodes = chain([node], sel2) if sel2 else [node]
    if not nodes:
        return ''
    nd = nodes[0]
    if mode == 'href':
        return nd.attrs.get('href', '')
    if mode == 'src':
        return nd.attrs.get('src', '')
    if mode.startswith('attr:'):
        return nd.attrs.get(mode[5:], '')
    if mode == 'own':
        return ''.join(c.txt for c in nd.children if c.tag == '#text').strip()
    if mode == 'html':
        def ser(x):
            if x.tag == '#text':
                return x.txt
            return '<%s>%s</%s>' % (x.tag, ''.join(ser(c) for c in x.children), x.tag)
        return ''.join(ser(c) for c in nd.children)
    return text_of(nd)

def pick_list(node, sel):
    """取列表"""
    if not sel:
        return []
    s = sel.strip()
    return chain([node], s)

def resolve_url(base, href):
    if not href:
        return ''
    if href.startswith('http://') or href.startswith('https://'):
        return href
    host = base.rstrip('/')
    if href.startswith('/'):
        m = re.match(r'(https?://[^/]+)', host)
        return (m.group(1) if m else host) + href
    return host + '/' + href
