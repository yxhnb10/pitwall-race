"""Machined details for the pit exit. Coordinates follow the cantilever frame."""
import math
import numpy as np


def detail(g,F):
    rect,solid,geo=g['rect'],g['solid'],g['scene'].geo
    tau=math.tau
    g['sc'].BITS.update(ExitGraphite=(.031,.039,.052),ExitSteel=(.32,.37,.4),
                        ExitDial=(.92,.9,.79),ExitHour=(.007,.009,.014),
                        ExitMinute=(.012,.014,.023),ExitSecond=(.96,.023,.013))
    def box(label,*coords):
        solid(F,label,*coords)
    def ring(label,z,y,x0,r0,x1,r1,n=64):
        # Profile of revolution about the driver's line of sight.
        def v(x,r,i):
            return F(x,z+r*math.sin(tau*i/n),y+r*math.cos(tau*i/n))
        if not r1:
            geo(label,[F(x1,z,y)]+[v(x0,r0,i) for i in range(n)],
                [[0,i+1,(i+1)%n+1] for i in range(n)])
            return
        for i in range(n):
            rect(label,v(x0,r0,i),v(x0,r0,i+1),v(x1,r1,i+1),v(x1,r1,i))
    def fastener(x,z,y,r=.022):
        ring('ExitSteel',z,y,x,r,x-.009,0,6)
        ring('SignalBezel',z,y,x-.011,r*.37,x-.012,0,6)
    # Bolted access covers on three sides of the box section. Clearance
    # at the base leaves room for the barrier and spectator fence.
    for j in range(5):
        h=1.33+1.318*j
        box('ExitGraphite',-.467,-.441,-5.041,-4.245,h,h+1.298)
        box('SteelDark',-.468,-.415,-4.181,-4.152,h,h+1.298)
        box('ExitGraphite',-.416,.421,-4.18,-4.159,h,h+1.298)
        for z in (-4.991,-4.293):
            for y in (h+.055,h+1.241):
                fastener(-.471,z,y,.018)
        if j==0:
            box('BeamFlange',-.492,-.466,-4.912,-4.369,h+.135,h+.95)
            box('SignalBezel',-.497,-.492,-4.89,-4.391,h+.159,h+.93)
            for k in range(7):
                box('ExitGraphite',-.529,-.497,-4.857,-4.429,h+.23+k*.086,h+.264+k*.086)
    for h in (1.24,3.941,5.26,7.9):
        box('BeamFlange',-.486,.464,-5.114,-4.151,h,h+.05)
    for y in (5.636,7.709):
        box('ExitGraphite',-.498,.428,-4.22,.075,y,y+.05)
        box('BeamFlange',-.508,-.495,-4.22,.076,y+.025,y+.038)
        for z in np.arange(-4.1,.07,.46):
            fastener(-.509,z,y+.019,.013)
    for z in np.arange(-4.15,-.2,.52):
        box('ExitGraphite',-.385,.369,z,z+.026,5.61,5.65)
    for i in range(2):
        box('ExitGraphite',-.5+i*.765,-.443+i*.765,-4.18,.15,5.603,5.641)
    # A five-sided raised enamel badge, chamfered rim and recessed red insert.
    outline=np.array([(0,7.73),(2.46,7.73),(2.46,5.81),(1.23,5.16),(0,5.81)])
    def rim(x,s):
        return [F(x,1.23+(z-1.23)*s,6.445+(y-6.445)*s) for z,y in outline]
    for k,x,s,u,t in [('ExitGraphite',.39,1.025,-.491,1.025),
                      ('PitRed',-.491,1.025,-.536,1.009),
                      ('SignalBezel',-.536,1.009,-.547,.994),
                      ('ExitSteel',-.548,.84,-.57,.817),
                      ('Porcelain',-.57,.817,-.562,.8)]:
        a,b=rim(x,s),rim(u,t)
        for i in range(5):
            rect(k,a[i-1],a[i],b[i],b[i-1])
    outside=rim(.393,1.025)
    geo('ExitGraphite',outside,[[0,1,2],[0,2,3],[0,3,4]])
    # Projecting watch case and applied chapter ring. Multiple bevels
    # reflect the sky and the darker track from different viewing angles.
    z,y=-1.165,6.689
    for finish,x,r,u,t in [
        ('ExitGraphite',-.44,1.012,-.555,1.012),
        ('ExitSteel',-.555,1.012,-.612,.984),
        ('Chrome',-.612,.984,-.628,.966),
        ('SteelDark',-.628,.966,-.642,.927),
        ('ExitGraphite',-.642,.927,-.634,.894),
        ('ExitSteel',-.634,.894,-.591,.85),
        ('SignalBezel',-.591,.85,-.572,.838),
        ('ExitDial',-.565,.838,-.565,0)]:
        ring(finish,z,y,x,r,u,t,80)
    for i in range(60):
        a=i*tau/60
        sn,cs=math.sin(a),math.cos(a)
        def tick(d,w,x):return F(x,z+sn*d+cs*w,y+cs*d-sn*w)
        large=i%5==0
        r,w=(.657,.022) if large else (.735,.006)
        rect('SignalBezel',tick(r,-w,-.57),tick(.797,-w,-.57),tick(.797,w,-.57),tick(r,w,-.57))
        if large:
            rect('ExitSteel',tick(r,w,-.572),tick(.792,w,-.572),tick(.792,w+.008,-.572),tick(r,w+.008,-.572))
            ring('Chrome',z+.94*sn,y+.94*cs,-.645,.014,-.649,0,8)
    for label,r,x in [('SteelDark',.053,-.625),('Chrome',.036,-.632),('PitRed',.017,-.64)]:
        ring(label,z,y,x,r,x,0,24)
    # Each hand has its own pivot and an initial pose for static GLB viewers.
    center=F(0,z,y)
    axis=F(1,z,y)-center
    g['exitPivots']={}
    for name,x,r,w,angle in [('ExitHour',-.581,.476,.044,-55),
                              ('ExitMinute',-.595,.666,.029,60),
                              ('ExitSecond',-.609,.724,.011,202)]:
        def p(v,h):
            a=math.radians(angle)
            return F(x,z+v*math.cos(a)+h*math.sin(a),y+h*math.cos(a)-v*math.sin(a))-center
        rect(name,p(-w,-.125),p(w,-.125),p(w*.77,r*.91),p(-w*.77,r*.91))
        geo(name,[p(w*.77,r*.91),p(-w*.77,r*.91),p(0,r)],[[0,1,2]])
        g['exitPivots'][name]=(center.tolist(),axis.tolist(),math.radians(angle))


def materials(g):
    for name,(center,axis,angle) in g['exitPivots'].items():
        n=g['model'].nodes['Sepang_'+name]
        n.update(translation=center)
        n['extras'].update(clockAxis=axis,restAngle=angle)
    for name,m,r in [('ExitSteel',.66,.29),('ExitGraphite',.35,.48),('ExitDial',.05,.46),
                     ('PitOutShield',.12,.33)]:
        g['mat']('Sepang_'+name).update(metallicFactor=m,roughnessFactor=r)

