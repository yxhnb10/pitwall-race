"""Register the 2026 Sepang corner labels and splits on PITWALL's surveyed route."""
import json,math,sys,bisect
from pathlib import Path
import numpy as np
def update(data):
    # Reference: FIA Bahrain Grand Prix in Malaysia 2026 Circuit Map, version 4.
    samples=data["samples"]
    length=data["metadata"]["lengthMeters"]
    s=np.array([q["s"] for q in samples])
    distances=[0,round(1435*length/5543,2),round(3274*length/5543,2),length]
    windows=[(290,395,440),(450,490,545),(560,805,900),(1255,1295,1330),(1530,1620,1805),
             (1815,1880,1990),(2245,2280,2310),(2355,2380,2420),(2835,2870,2915),(2960,3015,3150),
             (3155,3230,3275),(3525,3560,3625),(3650,3715,3750),(3750,3940,3980),(4795,4895,4935)]
    for i,section in enumerate(data["sectors"]):
        start,end=distances[i:i+2]
        j=bisect.bisect_right(s,start)-1
        a,b=samples[j:j+2]
        def interp(k):
            f=(start-a['s'])/(b['s']-a['s'])
            return np.array(a[k])*(1-f)+np.array(b[k])*f
        tangent=interp('t')
        tangent/=np.linalg.norm(tangent)
        offset=np.array([-tangent[2],0,tangent[0]])*.5*interp('w')
        section.update(startS=start,endS=end,gate=dict(s=start,left=(interp('p')-offset).tolist(),right=(interp('p')+offset).tolist(),normal=tangent.tolist()))
    heading=np.unwrap(np.array([math.atan2(q['t'][2],q['t'][0]) for q in samples]))
    turns=[]
    for index,(start,apex,end) in enumerate(windows,1):
        j=int(abs(s-apex).argmin())
        q=samples[j]
        angle=np.interp(end,s,heading)-np.interp(start,s,heading)
        direction="right" if angle>0 else "left"
        radius=round(30/max(.005,abs(heading[j+3]-heading[j-3])))
        turns.append(dict(number=index,name=f"Turn {index}",complexName=f"Turn {index}",sector=bisect.bisect_right(distances,apex),elevationM=round(q['p'][1],1),bankingDeg=q['b'],apexSpeedKmh=q['v'],gear=[3,3,6,3,5,5,4,4,3,5,4,5,5,4,4][index-1],direction=direction,radiusM=radius,angleDeg=round(abs(math.degrees(angle))),description=f"{direction.title()}-hander, R≈{radius} m.",sApprox=apex))
    for q in samples:
        q["turn"]=next((i for i,(a,_,b) in enumerate(windows,1) if a<=q['s']<b),0)
        q["sec"]=bisect.bisect_right(distances[1:-1],q["s"])+1
    data["turns"]=turns
if __name__=="__main__":
    path=Path(sys.argv[1])
    data=json.loads(path.read_bytes())
    update(data)
    path.write_bytes((json.dumps(data,ensure_ascii=False,separators=(',',':'))+'\n').encode('utf8'))

