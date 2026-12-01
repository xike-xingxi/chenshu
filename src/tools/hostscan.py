# -*- coding: utf-8 -*-
"""扫描 host 存活：只测能不能连通 + 返回正常 HTML"""
import json, subprocess, sys, time
from concurrent.futures import ThreadPoolExecutor

T = '/data/data/com.dsh.android/files/tmp/nv/'
UA = 'Mozilla/5.0 (Linux; Android 11) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36'

def probe(host):
    try:
        r = subprocess.run(
            ['curl','-sL','-m','8','-A',UA,'-o','/dev/null',
             '-w','%{http_code}|%{size_download}', host + '/'],
            capture_output=True, timeout=12)
        out = r.stdout.decode('ascii','ignore')
        code, size = (out.split('|') + ['0','0'])[:2]
        return host, code, int(size or 0)
    except Exception:
        return host, '000', 0

if __name__ == '__main__':
    srcs = json.load(open(T+'sources.json', encoding='utf-8'))
    hosts = sorted(set(s['h'] for s in srcs))
    print('扫描', len(hosts), '个 host')
    alive = []
    with ThreadPoolExecutor(max_workers=8) as ex:
        for i, (h, c, sz) in enumerate(ex.map(probe, hosts)):
            if c == '200' and sz > 500:
                alive.append(h)
                print('  ✓', h, sz, flush=True)
            if i % 40 == 0:
                print('  ...%d/%d' % (i, len(hosts)), flush=True)
    json.dump(alive, open(T+'alive_hosts.json','w'), indent=1)
    print('存活:', len(alive), '/', len(hosts))
