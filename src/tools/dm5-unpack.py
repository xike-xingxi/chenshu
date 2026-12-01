# -*- coding: utf-8 -*-
"""dm5 chapterfun.ashx 返回的是 Dean Edwards packer 压缩的 JS，
解出来是 var d=["图片URL",...] 这样的数组。这里只做解包，不发网络请求。"""
import re, sys

def unpack(s):
    # eval(function(p,a,c,k,e,d){...}(P,A,C,K,E,D))
    m = re.search(r"eval\(function\(p,a,c,k,e,d\)\{.*?\}\(([\s\S]*)\)\)\s*$", s)
    if not m:
        return s
    args = m.group(1)
    # 参数是以 ',' 分隔的 JS 字面量；最后一个 K 是字符串数组
    # 安全起见用小解释器：找到 ( '...' , N , N , '...' .split('|') , ... )
    lit = re.match(r"(['\"])([\s\S]*?)\1\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(['\"])([\s\S]*?)\5\s*\.split\(\s*(['\"])\|\7\s*\)", args)
    if not lit:
        return s
    p = lit.group(2)
    a = int(lit.group(3))
    c = int(lit.group(4))
    k = lit.group(6).split('|')
    # 标准 packer 的 e 函数
    def e(c2):
        return '' if c2 < a else e(int(c2 / a)) + chr(int(c2 % a) + 29 if int(c2 % a) > 35 else int(c2 % a))
    d = {}
    for i in range(c - 1, -1, -1):
        d[e(i)] = (k[i] if k[i] else e(i))
    def repl(mm):
        key = mm.group(1)
        return d.get(key, key)
    return re.sub(r'\b(\w+)\b', repl, p)

if __name__ == '__main__':
    src = open(sys.argv[1], encoding='utf-8', errors='ignore').read()
    out = unpack(src)
    print(out[:2000])
