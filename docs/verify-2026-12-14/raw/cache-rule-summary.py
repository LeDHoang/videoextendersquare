import sys,statistics as st
cur=None;d={}
for line in open(sys.argv[1]):
    if line.startswith('## '): cur=line[3:].strip(); continue
    if line.startswith('#'): print(line.strip()); continue
    p=line.split()
    if len(p)<5: continue
    d.setdefault((cur,p[0]),[]).append((float(p[1]),p[4],p[2]))
for (u,k),v in d.items():
    tt=sorted(x[0] for x in v); s=sorted(set(x[1] for x in v)); c=sorted(set(x[2] for x in v))
    print(f"{k:6} n={len(tt)} p50={st.median(tt)*1000:.0f} min={tt[0]*1000:.0f} p90={tt[int(len(tt)*0.9)-1]*1000:.0f} max={tt[-1]*1000:.0f} status={s} codes={c} {u}")
