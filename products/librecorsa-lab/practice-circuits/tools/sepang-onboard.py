"""Visual reconstruction from two supplied race onboards. Approximate camera
stations are in metres, anchored at the surveyed apexes, not compliance marks.
All surfaces are artwork generated here. No video frames are bundled."""
import math
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.spatial import cKDTree

def build(g):
    scene,sc,model,atlas,panel,rect,solid,beam,local,up,pts,route,center,stations,spine,road,L,cap,isTyre,pit,fast,divider,borders,lane,ref,axis,R,at_edge,width,frame = [g[k] for k in (
        'scene sc model atlas panel rect solid beam local up pts route center stations spine road L cap isTyre pit fast divider borders lane ref axis R at_edge width frame').split()]
    # Atlas on physical signs. Ambient labels are authored, not extracted logos.
    styles={
        'gulf':('GULF AIR','#101020','white'), 'tag':('TAG Heuer','#11131a','white'),
        'sting':('STING','#d82213','white'), 'dhl':('DHL','#ffc517','#d11d19'),
        'lv':('LOUIS VUITTON','#161b37','#fff2e2'), 'msc':('MSC  CRUISES','#0b1e35','#fafafa'),
        'red':('Lenovo','#d9131a','white'), 'pirelli':('PIRELLI','#ffcd19','#de121b'),
        'sf':('salesforce','#082444','white'), 'green':('aramco','#009561','white'),
        'blue':('aramco','#0073bc','white'), 'scb':('standard chartered','#122a5d','white'),
        'beer':('Heineken  0.0','#075334','white'), 'kit':('KitKat','#c81522','#ca1d2a'),
        'bahrain':('BAHRAIN  IN  MALAYSIA','#1a1820','white'), 'box':('BOX...  BOX...','#c01724','white'),
        'team':('PITWALL RACE','#151a20','#e8ecef'), 'fia':('FIA','#152952','white'),
        'lot':('FORMULA 1','#151516','#fffafa'), 'rb':('Red Bull','#101837','white'),
        'papaya':('McLaren','#fc7621','#161717'), 'amg':('Mercedes-AMG','#0c181a','white'),
        'ferrari':('Ferrari','#bb1119','white'), 'aston':('ASTON MARTIN','#00483c','white'),
        'alp':('ALPINE','#123249','white'), 'racing':('RACING BULLS','#d9dfe6','#17263a'),
        'williams':('WILLIAMS','#0b2a57','white'), 'audi':('Audi','#272624','white'),
        'haas':('HAAS','#e4e2db','#c41821'), 'cad':('Cadillac','#181818','white'),
        'black':('P ZERO','#171817','#f9d047')}
    names=list(styles)
    W,H=768,160
    art=Image.new('RGB',(W*2,H*16))
    draw=ImageDraw.Draw(art)
    def font(size,bold=True,italic=False):
        candidate=Path('C:/Windows/Fonts')/('arialbi.ttf' if italic else 'arialbd.ttf' if bold else 'arial.ttf')
        return ImageFont.truetype(str(candidate),size) if candidate.exists() else ImageFont.load_default(size)
    def word(x,y,txt,col,maxw,px,bold=True,italic=False):
        f=font(px,bold,italic)
        size=min(px,int(px*maxw/max(1,draw.textlength(txt,font=f))))
        draw.text((x,y),txt,font=font(size,bold,italic),fill=col,anchor='mm')
    for i,(key,(txt,bg,fg)) in enumerate(styles.items()):
        x,y=(i%2)*W,(i//2)*H
        draw.rectangle((x,y,x+W-1,y+H-1),fill=bg)
        if key=='kit':
            for offset in [192,576]:
                draw.ellipse((x+offset-111,y+10,x+offset+111,y+150),fill='white')
                word(x+offset,y+78,txt,fg,185,74,True,True)
        elif key=='dhl':
            for z in [0,535]:
                for k in range(3):draw.rectangle((x+z,y+80+13*k,x+z+232,y+86+13*k),fill=fg)
            word(x+384,y+79,txt,fg,279,136,True,True)
        elif key=='sting':
            word(x+300,y+84,txt,'#161419',474,159,True,True)
            word(x+296,y+72,txt,fg,459,156,True,True)
            for k,t in enumerate(['ENERGY','DRINK']):word(x+611,y+53+51*k,t,fg,180,54,True,True)
        elif key=='tag':
            draw.polygon([(x+37,y+21),(x+173,y+21),(x+173,y+107),(x+105,y+146),(x+37,y+107)],fill='#047466',outline='white',width=4)
            draw.polygon([(x+42,y+70),(x+168,y+70),(x+168,y+102),(x+105,y+138),(x+42,y+102)],fill='#c8222b')
            word(x+105,y+46,'TAG','white',114,44)
            word(x+105,y+90,'HEUER','white',119,34)
            word(x+456,y+78,txt,fg,505,105,False)
        elif key=='sf':
            for u,v,r in [(85,85,46),(135,63,51),(187,91,50),(130,106,39)]:
                draw.ellipse((x+u-r,y+v-r,x+u+r,y+v+r),fill='#049dd9')
            word(x+494,y+78,txt,fg,459,100,False)
        elif key=='beer':
            draw.polygon([(x+94+math.cos(k*math.pi/5-math.pi/2)*(59 if k%2==0 else 25),y+80+math.sin(k*math.pi/5-math.pi/2)*(59 if k%2==0 else 25)) for k in range(10)],fill='#e11c2c')
            word(x+443,y+78,txt,fg,556,102)
        else:
            word(x+384,y+77,txt,fg,658,123,key not in ('gulf','green','blue','scb'),key in ('pirelli','team'))
    atlas('EventType',model.texture(art))
    def sign(key,a,b,c,d):
        i=names.index(key)
        panel('EventType',[a,b,c,d],(.003+i%2)/2,(i//2+.009)/16,.994/2,.982/16)
    sc.BITS.update(ExtraTeal=(.002,.46,.343),GridBlue=(.003,.22,.432),VergeLime=(.006,.476,.137),
                   WarningOrange=(.95,.12,.008),StripYellow=(.96,.704,.016),FenceMetal=(.145,.157,.148),
                   PitRed=(.702,.008,.016),Signal=(.05,.88,.45),TarmacBlack=(.048,.05,.053),Tint=(.026,.074,.102))
    def at(s,d=0,h=0):
        q=spine(s%L)
        f=spine(s%L,1)
        return np.array([q[0],float(road.ys(np.array([s%L]))[0])+h,q[1]])+d*np.array([-f[1],0,f[0]])/np.linalg.norm(f)
    def axes(s,d=0,h=0):
        return local(at(s,d,h),at(s+.1)-at(s))
    def nearest(q):
        dist,k=route.query(q[[0,2]])
        t=center[(k+1)%len(center)]-center[k]
        v=q[[0,2]]-center[k]
        return stations[k],dist*(1 if t[0]*v[1]>t[1]*v[0] else -1),center[k]
    # The main lap is timed from the first clip. Each break is a change in
    # board family. Negative d is driver's left, positive d is driver's right.
    def wall_brand(s,d):
        if s<404 or s>=4955:return 'gulf' if d<0 or s>287 else None
        if s<767:return 'scb'
        if s<1355:return 'dhl'
        if s<1526:return 'lv'
        if s<1804:return 'msc'
        if s<2074:return 'red' if d<0 else None
        if s<2175:return None
        if s<2250:return 'red' if d<0 else None
        if s<2808:return 'pirelli'
        if s<3180:return 'sf' if d<0 or s<2948 else None
        if s<3374:return None
        if s<3705:return 'beer' if d>0 or s>3510 else None
        if s<3900:return None
        if s<4075:return 'lot' if d<0 else None
        if s<4780:return 'green' if int(s//9)%2 else 'blue'
        return 'gulf' if d<0 else None
    # Attach to existing Armco and tyre faces, preserving their true heights.
    counts={}
    def board(a,b,tyres=False):
        q=.5*(a+b)
        s,d,origin=nearest(q)
        key=wall_brand(s,d)
        if key is None or abs(d)>86 or abs(d)<9 or np.linalg.norm(b-a)<1.6:return
        if d>0 and s>4770:return
        n=np.array([origin[0]-q[0],0,origin[1]-q[2]])
        n/=np.linalg.norm(n)
        if np.dot(b-a,np.cross(up,n))<0:a,b=b,a
        length=np.linalg.norm(b-a)
        shift=n*(.427 if tyres else .122)+up*(.05 if tyres else .124)
        h=1.19 if tyres else 1.035
        a,b=a+shift,b+shift
        for j in range(max(1,round(length/5.5))):
            v=(b-a)/max(1,round(length/5.5))
            x=a+j*v
            sign(key,x-up*h,x+v-h*up,x+v,x)
        counts[key]=counts.get(key,0)+1
    for name in model.nodes:
        if not name.startswith('SepangRunoffRail_') or name.endswith('Cap'):continue
        points=pts(name)
        for a,b in points[:len(points)//8*8].reshape(-1,2,4,3).astype(float):
            if np.linalg.norm(a[0]-a[1])<.5:continue
            if route.query(a[0,[0,2]])[0]>route.query(b[0,[0,2]])[0]:a=b
            board(a[3],a[2])
    for (a,b,c,d),tyre in zip(cap,isTyre):
        if tyre:board((a+d)*.5,(b+c)*.5,True)
        else:
            p,q=min([(a,b),(d,c)],key=lambda pair:route.query(pair[0][[0,2]])[0])
            board(p,q)
    print('Board groups',counts)



    # Pit film 00:17–00:56. Paint the lane in arc distance rather than
    # extending the garage facade onto the entry/exit curve.
    arc=np.r_[0.,np.cumsum(np.linalg.norm(np.diff(lane[:,[0,2]],axis=0),axis=1))]
    from scipy.interpolate import CubicSpline
    laneCurve=CubicSpline(arc,lane)
    def P(m,d=0,y=0):
        a=laneCurve(m)
        f=laneCurve(m,1)
        return a+up*y+d*np.array([-f[2],0,f[0]])/math.hypot(f[2],f[0])
    def wall_face(a,b,height=1.6):
        # Use the same segment boundaries as the visible panels.
        rect('MediaWall',a-up*.32,b-up*.32,b+up*height,a+up*height)
    wall_clearance=.16
    def pitwall(lo,hi,d,key,h,bottom=0,span=6):
        edges=np.linspace(lo,hi,max(2,round((hi-lo)/span)+1))
        for a,b in zip(edges,edges[1:]):
            if d>0:a,b=b,a
            # Collision and artwork share every facet, with wheel clearance.
            face=d-np.sign(d)*wall_clearance
            wall_face(P(a,face),P(b,face),h+.22)
            sign(key,P(a,d,bottom),P(b,d,bottom),P(b,d,bottom+h),P(a,d,bottom+h))
            rear=d+math.copysign(.13,d)
            rect("SteelDark",P(a,d,bottom+h),P(b,d,bottom+h),P(b,rear,bottom+h),P(a,rear,bottom+h))
            rect("SteelDark",P(a,rear,bottom),P(b,rear,bottom),P(b,rear,bottom+h),P(a,rear,bottom+h))
    # Timing of entry-lane signage, starting downstream of the T15 split.
    pitwall(106,207,10.6,'gulf',1.17,-.12)
    wall_face(P(207,10.6-wall_clearance),P(208,9.4-wall_clearance))
    pitwall(208,374,9.4,'sting',1.19,-.15)
    pitwall(191,351,-3.96,'sting',1.19,-.15)
    pitwall(351,440,-3.96,'sting',1.19,-.15)
    pitwall(440,454,-3.96,'fia',1.1,.27,5.5)
    pitwall(454,470,-3.96,'bahrain',1.01,.27,7.5)
    pitwall(815,887,-3.96,'tag',1.12,-.08,5.3)
    pitwall(815,948,6.1,'tag',1.19,-.11,5.4)
    wall_face(P(948,6.1-wall_clearance),P(948,5.95-wall_clearance))
    pitwall(948,989,5.95,'tag',1.16,-.09,4.8)
    for m in np.arange(836,986,4.35):
        beam("FenceMetal",P(m,6.24,.9),P(m,6.24,3),.047)
        beam("FenceMetal",P(m,6.24,3),P(m,5.76,3.42),.045)
        for h in [1.6,2.25,2.97]:
            beam("FenceMetal",P(m,6.24,h),P(m+4.35,6.24,h),.012)
    g['extension'].pit_edges(g,P,arc)
    for m in [50,89,102]:
        beam("WarningOrange",P(m,-3.01,.025),P(m,-3.01,.78),.075)
        beam("Porcelain",P(m,-3.01,.49),P(m,-3.01,.6),.079)
    # Aramco split band with a white line on each side. Align with wheel stops.
    strip=np.linspace(borders[0]-5.1,borders[-1]+5.1,43)
    for i,(a,b) in enumerate(zip(strip,strip[1:])):
        def stripPoint(s,d):return pit(s,fast(s)+d,.061)
        for z in (2.04,3.71):
            rect("Porcelain",stripPoint(a,z),stripPoint(b,z),stripPoint(b,z+.105),stripPoint(a,z+.105))
        sign("green" if i%2 else "blue",stripPoint(b,3.715),stripPoint(a,3.715),stripPoint(a,2.143),stripPoint(b,2.143))
    apron=np.linspace(strip[0],strip[-1],113)
    # The pit gantries stand on a plinth projecting into the lane.
    # Keep the lower red kerb solid even where stairs interrupt the upper rail.
    lip=1.74
    def kerb(t,d,h):return pit(t,divider(t)+d,h)
    for x in (apron[0],apron[-1]):
        wall_face(kerb(x,0,0),kerb(x,lip+wall_clearance,0))
        rect('PitRed',kerb(x,1.665,.09),kerb(x,lip,.09),kerb(x,lip,.336),kerb(x,1.665,.336))
    for i,(a,b) in enumerate(zip(apron,apron[1:])):
        wall_face(kerb(a,lip+wall_clearance,0),kerb(b,lip+wall_clearance,0))
        sign("kit",kerb(a,lip,.035),kerb(b,lip,.035),kerb(b,lip,.336),kerb(a,lip,.336))
        rect("PitRed",kerb(a,lip,.336),kerb(b,lip,.336),kerb(b,1.665,.336),kerb(a,1.665,.336))
        rect("PitRed",kerb(a,1.665,.336),kerb(b,1.665,.336),kerb(b,1.665,.09),kerb(a,1.665,.09))
        # Railing, gaps at the stairs, selected sponsor panels on the pit side.
        if min(abs(a-z) for z in borders[1::3])<5.35 or min(abs(b-z) for z in borders[1::3])<5.35:continue
        for x in [a,b]:beam('Chrome',kerb(x,1.696,.334),kerb(x,1.696,1.23),.027)
        beam('Chrome',kerb(a,1.696,1.23),kerb(b,1.696,1.23),.033)
        beam('SteelLight',kerb(a,1.695,.67),kerb(b,1.695,.67),.02)
        if i%5 in [0,1,3]:
            sign(['box','kit','kit','bahrain','kit'][i%5],kerb(a,1.73,.34),kerb(b,1.73,.34),kerb(b,1.73,1.19),kerb(a,1.73,1.19))
    teams=['papaya','amg','williams','ferrari','rb','racing','aston','haas','audi','alp','cad']
    for i,s in enumerate(borders):
        F=lambda x,d,h:pit(s+x,d,h)
        lo=(borders[i-1]-s)/2 if i else -5.10
        hi=(borders[i+1]-s)/2 if i+1<len(borders) else 5.10
        solid(F,"PitTrim",lo,hi,23.48,23.88,3.96,4.96)
        sign("dhl",F(hi,23.45,3.94),F(lo,23.45,3.94),F(lo,23.45,4.98),F(hi,23.45,4.98))
        # Team headers and illuminated roll-up door recesses. The openings
        # stay entirely behind the drain and clear of service positions.
        key=teams[i//3]
        sign(key,F(4.65,26.39,3.08),F(-4.65,26.39,3.08),F(-4.65,26.39,3.49),F(4.65,26.39,3.49))
        if i%3==1:
            # Tyre trolley and overhead traffic-light unit.
            bx=(g['boxdata'][i]-ref)@R
            solid(F,"Carbon",-.51,.23,bx-.87,bx+.1,2.98,3.39)
            for k in [-.64,-.41,-.18]:
                beam("RescueRed",F(-.535,bx+k,3.18),F(-.47,bx+k,3.18),.084)
            for j in range(2):
                cx=3.18+j*.745
                for k in range(12):
                    t=k*math.pi/6
                    def tyre(t,r,y):return F(cx+r*math.cos(t),27.22+r*math.sin(t),y)
                    rect('DarkRubber',tyre(t,.362,.16),tyre(t,.362,1.25),tyre(t+math.pi/6,.362,1.25),tyre(t+math.pi/6,.362,.16))
                    for y in [.42,.69,.96,1.23]:
                        beam('PitTrim',tyre(t,.364,y),tyre(t+math.pi/6,.364,y),.013)
                solid(F,"SteelDark",cx-.375,cx+.375,26.82,27.62,.055,.166)
        for z in [3.85,-3.85]:
            solid(F,"StripYellow",z-.046,z+.046,24.04,26.56,.049,.056)
    # Temporary control tower and white service marquees beyond the entry.
    def tent(F,w=3.6,y=3.18):
        xy=[(-w,-w),(w,-w),(w,w),(-w,w)]
        for (x,z),(u,v) in zip(xy,xy[1:]+xy[:1]):
            beam('Chrome',F(x,z,-1),F(x,z,y),.053)
            rect('Porcelain',F(x,z,y-.39),F(u,v,y-.39),F(u,v,y),F(x,z,y))
            rect('Canopy',F(x,z,y),F(u,v,y),F(u*.18,v*.18,y+1.83),F(x*.18,z*.18,y+1.83))
            scene.geo('Porcelain',[F(x*.18,z*.18,y+1.83),F(u*.18,v*.18,y+1.83),F(0,0,y+2.65)],[[0,1,2]])
    def laneFrame(m,d):return local(P(m,d,0),P(m+1)-P(m))
    for m in [337,345,353,791,799,807]:
        tent(laneFrame(m,14.2 if m<500 else 13))
    F=local(pit(-341,35.7,0),axis)
    solid(F,"Canopy",-15,17,-8.2,11,-3,10.25)
    for y in [1,4.7,8.4]:
        solid(F,"Tint",-16.28,18.2,-8.45,11,y,y+1.45)
        solid(F,"Porcelain",-16.84,18.4,-9,11.3,y+1.45,y+1.7)
        for z in range(-8,12,3):
            solid(F,"SteelLight",-16.45,-16.27,z-.074,z+.074,y,y+1.5)
        for x in range(-16,18,3):
            solid(F,"SteelLight",x-.1,x+.1,-8.54,-8.42,y,y+1.5)
    solid(F,'Porcelain',-2,9,4,9,10,18.5)
    solid(F,'Tint',-2.07,-2,4.5,8.4,10.4,17.7)
    for x in [-9,4]:
        solid(F,'Chrome',x-.29,x+.29,-3,-2,10,14)
    solid(F,"SteelDark",-14,10,-6,2,14,14.4)
    # In/out structures span only the pit lane.
    g['load']('sepang-pit-exit').build(g,laneFrame,P,sign,font)
    for m,key in [(358,'lv')]:
        F=laneFrame(m,0)
        solid(F,'SteelDark',-.18,.18,-3.95,6.31,5.34,7.34)
        solid(F,'SteelDark',-.28,.28,5.94,6.38,-1,7.37)
        sign(key,F(-.205,-3.95,5.34),F(-.205,6.31,5.34),F(-.205,6.31,7.34),F(-.205,-3.95,7.34))
    # Cable tray and protective fence on the start straight.
    for s in np.arange(-309,30,4.5):
        for h in [1.42,2.51,3.68]:
            beam('FenceMetal',pit(s,divider(s)-.239,h),pit(s+4.5,divider(s+4.5)-.239,h),.012)
        beam('FenceMetal',pit(s,divider(s)-.239,1.22),pit(s,divider(s)-.239,3.71),.041)



    # Four further trusses seen in the full lap. Keep opaque panels clear
    # of the driving envelope, outside supports on the far side of the rail.
    for s,key,a,b in [(1490,'lv',-15.9,17.35),(2648,'pirelli',-18.75,18.98),
                      (4175,'blue',-17.13,17.86),(4478,'blue',-17.01,18.28)]:
        F=axes(s)
        for d in ([b] if key=='lv' else [a,b]):
            solid(F,'SteelDark',-.48,.48,d-.365,d+.365,-3.4,9.1)
            solid(F,'SteelLight',-.53,.53,d-.45,d+.45,-1.4,.42)
        solid(F,'SteelDark',-.47,.47,a,b,6.29,9.19)
        solid(F,'FenceMetal',-.51,.51,a,b,9.19,9.32)
        for d in np.arange(a,b-1,1.45):
            beam('SteelLight',F(.49,d,6.33),F(.49,min(b,d+1.45),9.14),.089)
            beam('SteelLight',F(.49,d,9.14),F(.49,min(b,d+1.45),6.33),.089)
        keys={'lv':['lv'],'blue':['green','blue'],'pirelli':['pirelli','pirelli','pirelli']}[key]
        for j,k in enumerate(keys):
            u=a+(b-a)*j/len(keys)
            v=a+(b-a)*(j+1)/len(keys)
            sign(k,F(-.5,u,6.29),F(-.5,v,6.29),F(-.5,v,9.19),F(-.5,u,9.19))
    # Painted secondary runoff. The blue line sits outside the white limit
    # stripe, using the identical parameterisation and seam as the kerbs.
    def paintBand(a,b,side,lo,hi,m,dy=.026,taper=4):
        s=np.linspace(a,b,math.ceil((b-a)/.69)+1)
        gap=np.minimum(1,np.minimum(s-a,b-s)/taper)
        wide=width(s)[:,0]
        xy=spine(s)
        N=frame(s)*side
        y=at_edge(s,side)+dy
        def points(offset):
            x=xy+N*(wide+offset)[:,None]
            return np.c_[x[:,0],y,x[:,1]]
        scene.strip(m,list(zip(points(lo),points(lo+gap*(hi-lo)))))
    for side,spans in [(-1,[(143,318),(466,516),(880,1040),(1099,1265),(1310,1504),
                            (1583,1768),(1964,2250),(2393,2584),(2852,2894),
                            (3035,3176),(3286,3365),(3545,3600),(3792,3892),(3955,4175),(4812,4908)]),
                       (1,[(344,431),(535,872),(1274,1308),(1783,1952),(2258,2287),
                           (2381,2404),(2706,2844),(2912,3038),(3197,3268),
                           (3430,3521),(3622,3960),(4710,4834),(4936,5066)])]:
        for a,b in spans:paintBand(a,b,side,.012,.128,'GridBlue',.033)
    for a,b,d,u,v,label in [
        (390,449,-1,1.5,6.2,'GridBlue'),(457,512,-1,1.5,2.35,'ExtraTeal'),
        (572,785,1,1.53,1.97,'VergeLime'),(869,1038,-1,1.52,4.01,'TarmacBlack'),
        (1305,1507,-1,1.56,2.4,'ExtraTeal'),(1961,2080,-1,1.53,3.8,'TarmacBlack'),
        (2298,2367,-1,1.49,2.35,'StripYellow'),(2388,2570,-1,1.49,2.45,'StripYellow'),
        (2846,2898,-1,1.53,2.89,'TarmacBlack'),(3197,3267,1,1.49,2.21,'VergeLime'),
        (3660,3800,1,1.52,2.21,'VergeLime'),(3732,3974,-1,1.54,6.9,'VergeLime'),
        (3953,4175,-1,1.5,3.82,'TarmacBlack')]:
        paintBand(a,b,d,u,v,label,.024,9)
    # Fill the outside spectator embankments with fitted banks, scalloped
    # canopies and footings. Cross-check the road and pit line before placing.
    skin=pts('Sepang_SharedTerrain')
    tree=cKDTree(skin[:,[0,2]])
    pitTree=cKDTree(lane[:,[0,2]])
    def land(p):
        d,idx=tree.query(p[[0,2]],k=4)
        return np.average(skin[idx,1],weights=1/np.maximum(.10,d)**2)
    def clear(p,limit=23):
        return route.query(p[[0,2]])[0]>limit and pitTree.query(p[[0,2]])[0]>13
    # Check the full footprint against both branches of the track. Sampling
    # just the corners misses narrow or diagonal crossings of the gravel.
    import shapely as sh
    from shapely.geometry import Polygon
    surfaces=[]
    for name in ('Track_Asphalt_Road','Track_Surface_Pitlane','Track_Surface_Pitlane_Merge',
                 'Track_Surface_Runoff','Track_Surface_Runoff_Right','Sepang_GravelFine'):
        tri=model.array(g['prim'](name)['indices']).reshape(-1,3)
        faces=sh.polygons(pts(name)[:,[0,2]][tri])
        surfaces.append(faces[sh.area(faces)>1e-6])
    footprintIndex=sh.STRtree(np.concatenate(surfaces))
    checked,avoided=[],[]
    def fits(F,a,b,z,t,label,margin=.65):
        poly=Polygon([F(x,d,0)[[0,2]] for x,d in [(a,z),(a,t),(b,t),(b,z)]])
        if len(footprintIndex.query(poly,predicate='dwithin',distance=margin)):
            avoided.append(label)
            return False
        checked.append(label)
        return True
    def bleacher(origin,direction,bays,rows,cover,grade=.47):
        F=local(origin,direction)
        # bay widths set by columns; spectators face the incoming traffic.
        for j in range(bays):
            a=(j-bays/2)*10.2
            b=a+10.2
            if not all(clear(F(x,d,0)) for x in [a,b] for d in [0,-rows]):continue
            if not fits(F,a,b,-rows*.83,0,'bleacher'):continue
            terrain=[land(F(x,z,0))-origin[1] for z in (0,-rows*.41,-rows*.83) for x in (a,(a+b)/2,b)]
            if max(terrain[:3])>.35 or max(terrain[3:6])>rows*grade*.40 or max(terrain[6:])>rows*grade*.8:
                avoided.append('grade')
                continue
            base=min(terrain)-.59
            solid(F,'FenceMetal',a,b,-rows*.83,0,min(base,-.11),.18)
            for x in [a,b]:
                rect('SteelDark',F(x,0,.175),F(x,0,-.09),F(x,-rows*.83,-.09),F(x,-rows*.83,rows*grade-.24))
            for k in range(rows):
                y=.19+grade*k
                z=-k*.83
                p,q=F(a+.57,z,y),F(b-.11,z,y)
                rect('Shadow',F(a,z,y),F(b,z,y),F(b,z-.83,y),F(a,z-.83,y))
                rect('SteelLight' if (j+k)%3 else 'PitRed',F(a,z,y-grade),F(b,z,y-grade),F(b,z,y),F(a,z,y))
                rect('Porcelain',F(a,z,y+.018),F(a+.54,z,y+.018),F(a+.54,z-.82,y+.018),F(a,z-.82,y+.018))
                panel('K1Fans',[p,q,q+up*1.49,p+up*1.49],.127*j,((k+3*j)%8)*.125,.56,.124)
            for x in [a,b]:
                beam('Chrome',F(x,0,.07),F(x,0,1.3),.056)
                beam('SteelLight',F(x,0,1.22),F(x,-rows*.83,rows*grade+1.2),.036)
            beam('Chrome',F(a,0,1.23),F(b,0,1.23),.038)
            if not cover:continue
            y=grade*rows+3.14
            z=-rows*.83
            for x in (a+.25,b-.25):
                beam('SteelLight',F(x,z,-1.9),F(x,z,y+.93),.155)
                beam('SteelDark',F(x,z,y-1),F(x,-1.2,y+.66),.103)
                beam('Chrome',F(x,z,y+.2),F(x,-.05,y+.4),.061)
            def arcRoof(x,t):return F(x,t,y+1.03*math.sin(math.pi*(x-a)/10.2)-.048*t)
            for x in np.linspace(a,b,7)[:-1]:
                u=x+1.7
                rect('Canopy',arcRoof(x,1),arcRoof(u,1),arcRoof(u,z-1.25),arcRoof(x,z-1.25))
                beam('SteelLight',arcRoof(x,1),arcRoof(u,1),.109)
                beam('SteelDark',arcRoof(x,1),F(u,1,y-.28),.038)
            beam('SteelDark',F(a,1,y-.28),F(b,1,y-.28),.06)
    for key,length,rows,roof in [('K2',11,8,False),('G1',13,9,False),('G3',6,6,False),('C3',6,6,False)]:
        vertices=pts('Sepang_'+key+'_ViewingBench')
        q=vertices.mean(0)
        s,d,o=nearest(q)
        v=q[[0,2]]-o
        q[1]=np.median(vertices[:,1])+.27
        bleacher(q,[-v[1],0,v[0]],length,rows,roof,.37)
    for s,d,bays,rows in [(3538,92,10,9)]:
        p=at(s,d)
        p[1]=land(p)+.67
        tangent=at(s+1)-at(s)
        bleacher(p,tangent*(-1 if d>0 else 1),bays,rows,True)
    # C-hill: put fans below the actual curved roof, following it as it bends.
    for j in range(4):
        p=at(3068+j*39,-68)
        p[1]=land(p)+.76
        bleacher(p,at(3069+j*39)-at(3068+j*39),4,7,False,.4)
    # Screen towers, hydraulic crane and marshal-side tents, matched to
    # changes of background in lap 00:10 / 00:16 / 01:00 / 01:21 / 01:35.
    # Local standby graphic on the front face of the circuit monitors.
    screen=Image.new('RGB',(1024,576),'#0b1521')
    tv=ImageDraw.Draw(screen)
    tv.polygon([(0,0),(445,0),(271,576),(0,576)],fill='#152430')
    tv.rectangle((0,0,1024,13),fill='#00a289')
    tv.text((43,152),"SEPANG",font=font(72,True,True),fill='white')
    tv.text((43,241),"INTERNATIONAL",font=font(34),fill='#b3c4c4')
    tv.text((43,290),"CIRCUIT",font=font(34),fill='#b3c4c4')
    tv.text((43,476),"PITWALL",font=font(39,True,True),fill='#c2f740')
    points=center[::30]
    points=(points-(points.min(0)+points.max(0))/2)*min([532,379]/np.ptp(points,axis=0))+[706,290]
    tv.line(list(map(tuple,points))+[tuple(points[0])],fill='#f1f1ee',width=11,joint='curve')
    tv.line(list(map(tuple,points[:60])),fill='#00b59a',width=13)
    atlas('VideoBoard',model.texture(screen))
    for s,d,half,base in [(295,-41,6.8,4.3),(492,52,9,5.1),(2837,62,7.5,4.6),(3904,-85,6.4,5.8),(4866,90,6.4,4.1)]:
        p=at(s,d)
        if not clear(p):continue
        p[1]=land(p)
        q=at(s-61)
        F=local(p,[q[2]-p[2],0,p[0]-q[0]])
        if not fits(F,-half,half,-.5,.5,"screen"):continue
        solid(F,'Carbon',-half,half,-.37,.26,base,base+half*1.09)
        solid(F,'Tint',-half+.11,half-.11,.266,.299,base+.14,base+half*1.09-.12)
        panel('VideoBoard',[F(-half+.16,.32,base+.18),F(half-.16,.32,base+.18),
                            F(half-.16,.32,base+half*1.09-.15),F(-half+.16,.32,base+half*1.09-.15)])
        # The reverse of the T1 tower faces cars coming down the main straight.
        top=base+half*1.09
        if s==492:
            panel('VideoBoard',[F(half-.16,-.392,base+.18),F(-half+.16,-.392,base+.18),
                                F(-half+.16,-.392,top-.15),F(half-.16,-.392,top-.15)])
        for y in [base,top]:
            solid(F,'BridgeSpar',-half-.04,half+.04,-.42,.355,y-.068,y+.068)
        for x in [-half*.66,half*.66]:
            for u in [-.35,.35]:beam('Chrome',F(x+u,0,-3),F(x+u,0,base),.094)
            for y in np.arange(-.2,base,1):
                beam('SteelLight',F(x-.35,0,y),F(x+.35,0,y+.93),.047)
        beam('SteelDark',F(-half,0,base),F(half,0,base),.19)
    for s,d in [(637,-49),(1150,-67),(1404,-46),(2100,-34),(2510,-57),(2816,75),(3555,56),(3758,-75),(3769,-75),(4904,93)]:
        p=at(s,d)
        if clear(p):
            p[1]=land(p)
            F=local(p,at(s+1)-at(s))
            if fits(F,-3.3,3.3,-3.3,3.3,'tent'):tent(F,3.3,3.05)
    for s,d in [(319,-36),(2811,51),(4932,87)]:
        p=at(s,d)
        if not clear(p):continue
        p[1]=land(p)
        F=local(p,at(s+1)-at(s))
        if not fits(F,-3.1,3.4,-1.25,1.25,'crane'):continue
        solid(F,'Ochre',-3.1,3.4,-1.25,1.25,-.45,1.32)
        solid(F,'Tint',1.6,3.16,-1.22,1.22,1.32,2.75)
        beam('WarningOrange',F(-2,0,1.3),F(6,0,8.99),.55)
        beam('SteelDark',F(2.1,0,.94),F(3.3,0,6.23),.167)
        beam('SteelDark',F(6,0,8.99),F(6,0,6.7),.024)

    # The front basement edge and foundation direction come from each bay,
    # including the independently rotated bays facing the back straight.
    # Lift the membranes, their ribs and supports together for the upper deck.
    for key in ['Membrane','Membrane_Light','RoofBrace','Steel','Dark_Steel']:
        p=model.points(key)
        if key.startswith('Membrane'):
            mask=np.ones(len(p),bool)
        elif key=='RoofBrace':
            mask=p[:,1]>6.5
        else:
            # The second threshold distinguishes the sloped roof feet
            # from the beams running along the top of the lower bowl.
            groups=p.reshape(-1,24,3)
            mask=np.zeros(len(groups),bool)
            mask[:46*(16 if key=='Steel' else 5)]=True
            mask &= (np.arange(len(groups))%(16 if key=='Steel' else 5)!= (15 if key=='Steel' else 0))
            mask=np.repeat(mask,24)&(p[:,1]>6.6)
        p[mask,1]+=7.4
        model.overwrite(model.prim(key)['attributes']['POSITION'],p)
    for i,base in enumerate(pts('Sepang_Footing').reshape(-1,24,3)):
        F=local((base[4]+base[7])*.5-up*1.03,base[7]-base[4])
        # Recessed lower concourse, bleacher slab and upper parapet fascia.
        solid(F,'SteelDark',-12.9,12.9,-24.8,-17,7.9,10.3)
        solid(F,'Shadow',-12.91,12.91,-18.05,-4.85,9.98,10.4)
        solid(F,'SteelLight',-12.91,12.91,-5.0,-4.7,9.77,10.94)
        solid(F,'PitTrim',-12.92,12.92,-4.69,-4.53,9.88,10.79)
        solid(F,'Ocean',-12.9,12.9,-4.57,-4.49,9.8,9.89)
        for x in [-11.4,0,11.4]:
            beam('SteelLight',F(x,-12,5.81),F(x,-12,10.23),.25)
            beam('SteelLight',F(x,-12,7.98),F(x,-4.92,10.03),.153)
            beam('SteelDark',F(x,-5.48,10.2),F(x,-18,16.67),.181)
        for x in [-11.7,11.7]:
            beam('SteelLight',F(x,-22,9.9),F(x,-24.99,21.85),.31)
            beam('SteelLight',F(x,-24.3,19.33),F(x,-3.6,18.89),.127)
            beam('SteelDark',F(x,-24.3,21.55),F(x,-9.5,19.14),.089)
        for k in range(11):
            h,z=10.43+k*.5,-5.8-k*1.1
            rect('Shadow',F(-12.72,z,h),F(12.72,z,h),F(12.72,z-1.1,h),F(-12.72,z-1.1,h))
            rect('SteelDark',F(-12.72,z,h-.51),F(12.72,z,h-.51),F(12.72,z,h),F(-12.72,z,h))
            p,q=F(-11.89,z-.37,h),F(11.89,z-.37,h)
            panel('K1Fans',[p,q,q+up*1.48,p+up*1.48],(i*3+k)%17/17,((k+i)%8)*.125,.999,.124)
            rect('SteelLight',F(-12.72,z,h+.012),F(-11.91,z,h+.012),F(-11.91,z-1.1,h+.012),F(-12.72,z-1.1,h+.012))
        beam('Chrome',F(-12.9,-4.97,11.49),F(12.9,-4.97,11.49),.033)
        for x in np.linspace(-12.9,12.9,7):beam('Chrome',F(x,-4.97,10.87),F(x,-4.97,11.5),.031)
        for x in (-9,-3,3,9):solid(F,'WorkLamp',x-.87,x+.87,-5.89,-5.7,9.87,9.98)
    # Circular end pavilion at T15. Concentric glazed lounges, balcony cuts,
    # support fins, skirt and tension cables under the three petal roofs.
    petals=pts('Sepang_Tower_Petal').reshape(3,96,4,3)
    O=petals[0,:,0].mean(0).astype(float)-up*15.4
    def ring(a,r,y):return O+np.array([r*math.cos(a),y,r*math.sin(a)])
    for j in range(48):
        a,b=j*math.pi/24,(j+1)*math.pi/24
        for r,y,h,m in [(12.04,2.88,.51,'SteelLight'),(10.7,3.37,3.2,'Tint'),(12.16,6.57,.55,'Porcelain'),
                        (10.33,7.12,2.8,'Tint'),(11.42,9.92,.43,'SteelLight'),(8.42,10.35,2.52,'Tint')]:
            rect(m,ring(a,r,y),ring(b,r,y),ring(b,r,y+h),ring(a,r,y+h))
            if m!='Tint':
                rect('SteelLight',ring(a,r,y+h),ring(b,r,y+h),ring(b,8,y+h),ring(a,8,y+h))
            else:beam('SteelLight',ring(a,r+.04,y),ring(a,r+.04,y+h),.081)
        for r,y in [(12.14,7.12),(11.38,10.35)]:
            beam('Chrome',ring(a,r,y),ring(a,r,y+1.06),.042)
            beam('Chrome',ring(a,r,y+1.06),ring(b,r,y+1.06),.048)
        if j%2==0:
            beam('SteelLight',ring(a,9.77,10),petals[0,j*2,3],.128)
            beam('SteelLight',ring(a,11.73,.1),ring(a,11.73,7.12),.16)
        for layer in petals:
            beam('SteelLight',layer[2*j,3],layer[2*j+1,2],.076)
            if j%3==0:beam('SteelLight',layer[2*j,0],layer[2*j,3],.09)
    # Central roof mast, compression rings and stays. Each roof tier bears
    # on this frame, all the way down to the balcony's circular columns.
    for j in range(24):
        a,b=j*math.pi/12,(j+1)*math.pi/12
        rect('SteelDark',ring(a,1.44,11.75),ring(b,1.44,11.75),ring(b,1.44,22.71),ring(a,1.44,22.71))
        for r,h in [(6.25,13.23),(4.7,16.46),(3.12,19.85)]:
            beam('SteelLight',ring(a,r,h),ring(b,r,h),.138)
        if j%2==0:
            beam('Chrome',ring(a,8,10.53),ring(a,1.38,21.86),.148)
            for k,(r,h) in enumerate([(6.25,13.23),(4.7,16.46),(3.12,19.85)]):
                beam('SteelLight',ring(a,r,h),petals[k,j*4,3],.098)
                beam('Chrome',ring(a,1.32,h-.91),ring(a,r,h),.12)
                beam('SteelLight',ring(a,r,h),ring(a,1.39,h+1.86),.109)
    # Upper suites and sunshades follow the local vertical pit profile.
    for i,s in enumerate(borders):
        F=lambda x,z,y:pit(s+x,z,y)
        a=(borders[i-1]-s)/2 if i else -5.1
        b=(borders[i+1]-s)/2 if i+1<len(borders) else 5.1
        for z,h in [(24.35,5.02),(25.04,7.96)]:
            for j in range(5):
                x=a+(b-a)*j/5
                q=x+(b-a)/5
                rect('Tint' if (i+j)%4 else 'PitTrim',F(x,z,h),F(q,z,h),F(q,z+.36,h+2.45),F(x,z+.36,h+2.45))
                beam('Chrome',F(x,z-.02,h),F(x,z+.33,h+2.45),.063)
                beam('SteelLight',F(x,z-.37,h),F(x,z-.37,h+1.06),.035)
            beam('Chrome',F(a,z-.37,h+1.04),F(b,z-.37,h+1.04),.042)
            solid(F,'SteelLight',a,b,z-1.2,z+5.39,h+2.45,h+2.6)
            solid(F,'Canopy',a,b,z-1.25,z-.91,h+2.6,h+2.94)
            solid(F,'SteelDark',a,b,z-1.29,z-1.21,h+2.62,h+2.73)
            beam('SteelLight',F(a+.1,z,h+1.74),F(a+.1,z-1.16,h+2.57),.081)
        # Rooftop hospitality canopy and plant.
        if i%4!=3:
            solid(F,'Porcelain',a,b,26,34,12.26,12.52)
            for z in (26.71,33.1):
                for x in (a+.2,b-.2):beam('SteelLight',F(x,z,9.95),F(x,z,12.28),.109)
            beam('Chrome',F(a,26.43,11.61),F(b,26.43,11.61),.058)
        else:
            solid(F,'SteelLight',-2.26,2.26,30,32.8,10.55,11.96)
            for h in np.arange(10.8,11.84,.23):solid(F,'SteelDark',-2.14,2.14,29.95,30,h,h+.07)
    # Fully clad medical frontage at the actual pit-entry wall. The next
    # block forms the race control building, separate from the medical centre.
    for a,b in zip(np.arange(360,441,2),np.arange(362,443,2)):
        rect('PitDeck',P(a,2.035,.041),P(b,2.035,.041),P(b,7.4,.041),P(a,7.4,.041))
        rect('Porcelain',P(a,2.026,.053),P(b,2.026,.053),P(b,2.15,.053),P(a,2.15,.053))
    # The pit-side medical and control facades run ahead of the old facility proxy.
    for start,end,front in [(-392.7,-357.3,26.04),(-357.3,strip[0],26.83)]:
        for x in np.arange(start,end,3.):
            wall_face(pit(x,front-wall_clearance,0),pit(min(x+3.,end),front-wall_clearance,0),3.6)
    wall_face(P(374,9.4-wall_clearance),pit(-392.7,26.04-wall_clearance,0))
    wall_face(pit(-357.3,26.04-wall_clearance,0),pit(-357.3,26.83-wall_clearance,0))
    F=local(pit(-375,26.2,0),axis)
    for j in range(4):
        x=-17.7+8.85*j
        sign('fia',F(x+8.85,-.16,.12),F(x,-.16,.12),F(x,-.16,3.73),F(x+8.85,-.16,3.73))
    solid(F,'Porcelain',-18.1,18.15,-.36,21.9,3.76,4.16)
    solid(F,'SteelLight',-17.83,17.83,-.39,-.24,3.57,3.76)
    F=local(pit(-341,35.7,0),axis)
    for x in (-15.4,-11.2,-7,-2.8,1.4,5.6,9.8,14):
        solid(F,'Tint',x,x+3.8,-8.53,-8.26,.2,3.29)
        solid(F,'Porcelain',x-.14,x+.15,-8.87,-8.25,0,3.71)
    solid(F,'SteelDark',-16.25,17.97,-10.42,-8.45,3.58,3.73)
    for z,y in [(-10.61,4.3),(-11.26,8.06)]:
        # Projecting race control windows on both faces of the corner.
        for k in range(10):
            x=-16+3.34*k
            rect('Tint',F(x,z,y),F(x+3.34,z,y),F(x+3.34,z-.46,y+2.47),F(x,z-.46,y+2.47))
            beam('Chrome',F(x,z-.03,y),F(x,z-.5,y+2.48),.105)
        for k in range(6):
            t=z+3.31*k
            rect('Tint',F(-16.02,t,y),F(-16.02,t+3.31,y),F(-16.74,t+3.31,y+2.47),F(-16.74,t,y+2.47))
            beam('Chrome',F(-16.07,t,y),F(-16.75,t,y+2.49),.097)
        solid(F,'Porcelain',-17.24,17.84,z-1.03,10.88,y+2.48,y+2.77)
        solid(F,'Canopy',-16.36,17.9,z-.22,10.91,y-.98,y)
    for x in [-11.4,0,12]:
        beam('Chrome',F(x,-6.6,10.58),F(x,-6.6,16.46),.116)
        beam('Chrome',F(x,-6.6,13.59),F(x,-10,14.75),.065)
    solid(F,'SteelDark',-16.2,16.2,-11.35,-1.18,14.73,15.03)
    for j in range(3):
        sign('red',F(-16.25,-10.2+j*4.5,10.89),F(-16.25,-5.7+j*4.5,10.89),F(-16.25,-5.7+j*4.5,13.14),F(-16.25,-10.2+j*4.5,13.14))
    # F grandstand. Use the long front edge from the footprint, whose
    # alignment differs considerably from the local track tangent at T7.
    import json
    facilities=json.loads((Path(__file__).parent/'sepang-osm-facilities.json').read_bytes())['footprints']
    poly=np.array(facilities['fGrandstand']['footprintXZ'])
    start,end=poly[0],poly[-2]
    v=end-start
    span=np.linalg.norm(v)
    direction=np.array([v[0],0.,v[1]])/span
    front=np.array([start[0],.94,start[1]])
    F=local(front,direction)
    g['hide']('Sepang_StandRoof','Sepang_SeatDeck','Sepang_SeatsBlue','Sepang_SeatsCream')
    assert all(clear(F(x,z,0),24) for x in np.linspace(0,span,40) for z in (0,-31))
    for j in range(7):
        a,b=j*span/7,(j+1)*span/7
        solid(F,'SteelDark',a,b,-29.6,-4.3,-3.22,2.19)
        solid(F,'SteelLight',a,b,-29.8,-21.5,2.17,8.16)
        solid(F,'Porcelain',a,b,-29.91,-9.22,7.83,8.23)
        solid(F,'Ocean',a,b,-9.28,-9.17,7.94,8.24)
        for x in [a+.42,b-.42]:
            beam('SteelLight',F(x,-8.92,.05),F(x,-8.92,8.23),.27)
            beam('Chrome',F(x,-7.13,2.11),F(x,-11.9,7.99),.19)
            beam('SteelLight',F(x,-26.1,-1.46),F(x,-28.2,19.64),.35)
            beam('SteelDark',F(x,-28.2,16.51),F(x,-2.43,17.83),.126)
            beam('Chrome',F(x,-27.34,19.53),F(x,-1.2,17.86),.13)
        for z0,y0,n in [(-3.18,1.16,10),(-10.14,8.26,14)]:
            for k in range(n):
                z=z0-k*1.1
                y=y0+k*.48
                rect('SteelLight',F(a,z,y-.49),F(b,z,y-.49),F(b,z,y),F(a,z,y))
                rect('Shadow',F(a,z,y),F(b,z,y),F(b,z-1.11,y),F(a,z-1.11,y))
                p,q=F(a+.83,z-.45,y),F(b-.81,z-.45,y)
                panel('K1Fans',[p,q,q+up*1.42,p+up*1.42],(j+k)*.0625,((j+2*k)%8)*.125,.98,.123)
                for x in [a,b]:
                    rect('SteelLight',F(x,z,y),F(x,z-1.1,y),F(x,z-1.1,y0-1.16),F(x,z,y0-1.16))
            beam('Chrome',F(a,z0,y0+1.01),F(b,z0,y0+1.01),.057)
            for x in np.linspace(a,b,7):
                beam('Chrome',F(x,z0,y0-.21),F(x,z0,y0+1.01),.046)
        def wing(u,v):
            f=math.sin(math.pi*u)
            return F(a+(b-a)*u,-31.52+v*(30.14+1.12*f),20.25-2.23*v+f*(1.62+.67*v))
        for i in range(12):
            m,n=i/12,(i+1)/12
            rect('Canopy',wing(m,0),wing(n,0),wing(n,1),wing(m,1))
            beam('SteelLight',wing(m,1),wing(n,1),.154)
            beam('SteelDark',wing(m,1),F(a+n*(b-a),-1.3,17.79),.047)
            if i%3==0:
                beam('Chrome',wing(m,0),wing(m,1),.074)
                beam('SteelLight',wing(m,.2),F(a+m*(b-a),-11.33,17.18),.112)
                beam('SteelLight',F(a+m*(b-a),-11.33,17.18),wing(m,1),.11)
        beam('SteelDark',F(a,-1.33,17.8),F(b,-1.33,17.8),.093)
    # Service garages, auxiliary paddock, administration and welcome hall.
    # Project onto the built wall itself rather than approximating its heading.
    from shapely.geometry import Polygon, Point
    source=json.loads((Path(__file__).parent/'sepang-osm-landscape.json').read_bytes())
    footprints={f['kind']:Polygon(f['geometryXZ']).buffer(0) for f in source['features']
        if f['kind'] in {'supportGarageA','supportGarageB','supportGarageC','controlPost','southPaddock','welcome'}}
    fitted=set()
    for a,b,c,d in pts('Sepang_PaddockWall').reshape(-1,4,3).astype(float):
        mid=(a+b)*.5
        key=min(footprints,key=lambda k:footprints[k].distance(Point(mid[[0,2]])))
        poly=footprints[key]
        length=np.linalg.norm(b-a)
        if poly.distance(Point(mid[[0,2]]))>1 or length<3.9 or not clear(mid,16):continue
        F=local(d,c-d)
        if poly.covers(Point(F(length/2,.48,0)[[0,2]])):F=local(c,d-c)
        fitted.add(key)
        solid(F,'SteelLight',-.035,length+.035,-.01,.48,-.12,.16)
        solid(F,'Ocean',0,length,.45,.51,-.12,.064)
        top=key in ['welcome','controlPost']
        n=max(1,round(length/(4.44 if top else 6.46)))
        for j in range(n):
            u=length*j/n
            v=length*(j+1)/n
            solid(F,'SteelLight',u,u+.16,.026,.22,-2.88,-.12)
            if top:
                solid(F,'Tint',u+.23,v-.18,.038,.091,-2.32,-.51)
                beam('Chrome',F((u+v)/2,.116,-2.32),F((u+v)/2,.116,-.51),.051)
                solid(F,'Canopy',u,v,.01,.65,-2.52,-2.32)
                if key=='welcome':
                    solid(F,'Tint',u+.23,v-.18,.024,.113,-6.72,-4.93)
                    solid(F,'SteelLight',u,v,.11,1.53,-4.93,-4.79)
            else:
                solid(F,'PitTrim',u+.39,v-.32,.021,.08,-3.67,-.55)
                solid(F,'FenceMetal',u+.49,v-.45,.087,.125,-3.61,-.72)
                for y in [-1.04,-1.79,-2.55,-3.15]:
                    beam('SteelDark',F(u+.49,.134,y),F(v-.45,.134,y),.033)
                solid(F,'WorkLamp',u+.59,u+1.23,.16,.29,-.48,-.37)
    print('Ancillary buildings:',sorted(fitted))

    from collections import Counter
    for m in [337,345,353,791,799,807]:
        assert fits(laneFrame(m,14.2 if m<500 else 13),-3.6,3.6,-3.6,3.6,'marquee',.15),m
    # Only the supporting structure touches the apron. The upper floors
    # project over it above the 3.58 m boom and 3.94 m fascia.
    for name,F,a,b,z,t in [
        ('F stand',local(front,direction),0,span,-31.52,0),
        ('race control',local(pit(-341,35.7,0),axis),-16.28,18.2,-8.87,11),
        ('pit building',pit,borders[0]-5.1,borders[-1]+5.1,26.80,54.7),
        ('pavilion',local(O,axis),-12.1,12.1,-12.1,12.1)
    ]:
        assert fits(F,a,b,z,t,name,.05),name
    for base in pts('Sepang_Footing').reshape(-1,24,3):
        F=local((base[4]+base[7])*.5,base[7]-base[4])
        assert fits(F,-12.9,12.9,-25,-4.49,'grandstand',.1)
    print('Checked landings',dict(Counter(checked)),'skipped',dict(Counter(avoided)))


