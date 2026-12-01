import sys, time
sys.path.insert(0,'tools')
import engine
src = engine.SOURCES['bqg']
t0=time.time()
toc = src.toc('https://www.ibiquge.cc/73917/')
print(f"目录 {len(toc)} 章，耗时 {time.time()-t0:.1f}s")
for c in toc[:3]: print("  首", c['n'], c['title'][:30])
for c in toc[-3:]: print("  尾", c['n'], c['title'][:30])
# 检查连续性
nums=[c['n'] for c in toc]
gaps=[(a,b) for a,b in zip(nums,nums[1:]) if b-a!=1]
print("断号处:",gaps[:10],"共",len(gaps))
