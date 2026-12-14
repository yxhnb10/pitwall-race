"""Sepang timing bridge. Keep only the five paired start-light groups on the main span."""
import math
import numpy as np

def build(g):
    pts,local,hide,scene,sc,up,solid,rect,beam=(
        g[k] for k in 'pts local hide scene sc up solid rect beam'.split())
    sc.BITS.update(BridgeNavy=(.007,.013,.031),BridgeSpar=(.034,.049,.068),
                   BeamFlange=(.15,.186,.211),SignalBezel=(.006,.008,.011),
                   SignIvory=(.913,.861,.718),AccessYellow=(.908,.54,.036))
    hide('StartGantryName','StartGantryFascia','StartGantryTop','StartGantryBeam','StartGantryLampBrackets','StartGantryFiveHousings')
    # Older intermediate meshes contain a free-standing repeater plus mast.
    # Discard the entire assembly before creating any physical lamp hoods.
    hide(*(name for name in g['model'].nodes if name.startswith('PITWALL_START_REPEATER_')))
    origin=pts('AC_SEMAPHORE_RED03')[0].astype(float)
    v=pts('StartGantryFascia').astype(float)
    F=local(origin,v[4]-v[0])
    def box(m,a,b,l,r,h,k):solid(F,m,a,b,l,r,h,k)
    def bar(m,a,b,w):beam(m,F(*a),F(*b),w)
    # All vertical dimensions relative to the centre of the lower red light.
    # Wrap the existing support posts without growing beyond their footings.
    for side,z in [(-1,-10.256),(1,10.556)]:
        base=pts('StartGantryConcreteFeet')[:8 if side<0 else 16][-8:,1].max()-origin[1]
        box('BridgeSpar',-.267,.655,z-.389,z+.389,base,2.32)
        for x in [-.29,.677]:
            box('BeamFlange',x-.026,x+.026,z-.433,z+.433,base,2.36)
            for dz in [-.39,.39]:
                box('SteelLight',x-.032,x+.033,z+dz-.018,z+dz+.018,base,2.36)
        for h in [base+.07,base+.32,-2.42,.41]:
            box('BridgeSpar',-.35,.743,z-.449,z+.449,h,h+.075)
            for dz in [-.36,-.22,.22,.36]:
                box('SteelLight',-.361,-.35,z+dz-.018,z+dz+.018,h+.02,h+.055)
        for x in [-.17,.565]:
            bar('BeamFlange',(x,z,-.64),(x,z-1.78*side,1.95),.078)
            bar('BridgeSpar',(x,z,-.35),(x,z-1.36*side,1.94),.066)
        for dx in [-.12,.53]:
            bar('SteelLight',(dx,z+side*.57,base),(dx,z+side*.57,4.40),.025)
        for h in np.arange(base+.2,4.39,.32):
            bar('BeamFlange',(-.12,z+side*.57,h),(.53,z+side*.57,h),.026)
    # Lift the sponsor fascia clear of the independent timing cabinet.
    deck=F
    F=lambda x,z,y:deck(x,z,y+1)
    # Full-depth steel frame. The rear is open, with a service walkway and cable tray.
    for h in [.91,3.35]:
        for x in [-.45,.80]:
            box('BridgeSpar',x-.08,x+.08,-10.78,11.08,h,h+.117)
            box('BeamFlange',x-.09,x+.09,-10.81,11.11,h+.118,h+.146)
    box('BridgeSpar',-.42,1.58,-10.77,11.07,.89,.984)
    box('BridgeNavy',-.59,-.499,-10.78,11.08,1.01,3.455)
    box('BeamFlange',-.61,-.48,-10.8,11.10,3.455,3.498)
    box('SignalBezel',-.605,-.49,-10.79,11.09,.966,1.01)
    edges=np.linspace(-10.74,11.04,17)
    for i,(z,t) in enumerate(zip(edges,edges[1:])):
        bar('BeamFlange',(.79,z,1.0),(.79,z,3.42),.049)
        bar('BeamFlange',(.79,z,1.03),(.79,t,3.38),.052)
        bar('SteelDark',(.79,z,3.38),(.79,t,1.03),.033)
        bar('BeamFlange',(-.45,z,.88),(.86,t,.88),.046)
        box('BridgeSpar',-.47,1.59,z-.049,z+.049,.78,.89)
        box('SteelDark',-.598,-.593,z-.006,z+.006,1.025,3.44)
        bar('Chrome',(1.54,z,.98),(1.54,z,2.04),.023)
        for h in [1.52,2.04]:bar('Chrome',(1.54,z,h),(1.54,t,h),.024)
        for h in [1.16,3.285]:
            box('BeamFlange',-.604,-.594,z-.017,z+.017,h,h+.034)
    for z in [-10.77,11.07]:
        box('BeamFlange',-.59,.86,z-.045,z+.045,1,3.45)
    # Cut lettering on the fascia. Paths use a one-unit cap height.
    def arc(cx,cy,rx,ry,start,end):
        return [(cx+rx*math.cos(a),cy+ry*math.sin(a)) for a in np.linspace(start,end,20)]
    paths=[
        [arc(.49,.5,.47,.49,.69,5.59)+[(.86,.44),(.54,.44)]],
        [[(.05,1)]+arc(.453,.35,.403,.335,math.pi,2*math.pi)+[(.856,1)]],
        [[(.04,1),(.04,.025),(.708,.025)]],
        [[(.04,0),(.04,.974),(.75,.974)],[(.04,.55),(.586,.55)]],
        [[(0,0),(.44,.992),(.89,0)]],
        [[(.055,0),(.055,1)]],
        [[(.05,0),(.05,.972)]+arc(.415,.734,.326,.238,math.pi/2,-math.pi/2)+[(.05,.496)],[(.413,.496),(.84,0)]],
    ]
    scale=1.897
    for offset,letter in zip([-3.58,-2.46,-1.366,-.493,.653,1.771,2.122],paths):
        for path in letter:
            for a,b in zip(path,path[1:]):
                dx,dy=np.subtract(b,a)
                rx,ry=.082,.038
                n=np.array([-dy*rx*rx,dx*ry*ry])/np.hypot(dy*rx,dx*ry)
                def pos(p,m):
                    z,y=p+m*n
                    z=(z+offset+.358)*1.07-offset
                    return F(-.636,scale*(offset+z),1.263+scale*y)
                rect('SignIvory',pos(a,1),pos(b,1),pos(b,-1),pos(a,-1))
                if a!=path[0]:
                    ring=[pos(np.array(a)+np.array([rx*math.cos(theta),ry*math.sin(theta)]),0) for theta in np.arange(10)*math.pi/5]
                    scene.geo('SignIvory',ring,[[0,j,j+1] for j in range(1,9)])
    F=deck
    # Two isolated display faces, with backplate, service rails and mounting lugs.
    from PIL import Image
    atlas,panel,model=g['atlas'],g['panel'],g['model']
    sc.BITS.update(GridLED=(.006,.008,.012),LaunchGreen=(.002,.016,.006),AbortAmber=(.023,.012,.002))
    box('SignalBezel',-.49,.42,-3.52,3.52,.826,1.93)
    for h in [.83,1.87]:
        box('BridgeSpar',-.54,.46,-3.55,3.55,h,h+.055)
    for z in [-3.48,-2.25,-.88,.88,2.25,3.48]:
        box('BeamFlange',-.43,.36,z-.048,z+.048,1.89,2.06)
    for label,x,w in [('StartInfo',-.502,3.455),('StartAd',.431,-3.455)]:
        atlas(label,model.texture(Image.new('RGB',(4,4),(7,9,13))))
        panel(label,[F(x,z,h) for z,h in [(-w,.89),(w,.89),(w,1.863),(-w,1.863)]])
    # Left-side grid panels, separately addressable from the race marshal system.
    for s in [14,-19,-51,-83,-115,-147,-179]:
        sample=min(g['data']['samples'],key=lambda row:abs(row['s']-s%g['L']))
        G=local(np.array(sample['p']),np.array(sample['t']))
        z=-sample['w']/2-2.60
        solid(G,'BridgeSpar',0,.11,z-.06,z+.06,-.18,2.88)
        solid(G,'SignalBezel',-.15,.03,z-.465,z+.465,1.88,2.81)
        rect('GridLED',*[G(-.155,z+u,h) for u,h in [(-.412,1.93),(.412,1.93),(.412,2.76),(-.412,2.76)]])
    # Four optics per hanging column. Only the lower pair is wired to RED0n.
    box('BridgeSpar',.02,.315,-1.755,1.755,.744,.819)
    def lens_face(name,center,rad):
        ring=[center+F(0,rad*math.cos(a),rad*math.sin(a))-origin for a in np.arange(24)*math.pi/12]
        scene.geo(name,[center]+ring,[[0,k+1,(k+1)%24+1] for k in range(24)])
    def visor(center,radius):
        def at(x,a,r):return center+F(x,r*math.cos(a),r*math.sin(a))-origin
        for a in np.arange(24)*math.pi/12:
            b=a+math.pi/12
            rect('BeamFlange',at(-.006,a,radius),at(-.006,a,radius*1.103),
                 at(-.006,b,radius*1.103),at(-.006,b,radius))
            if math.sin(a+.12)>0:
                x=-radius*min(1.02,.24+math.sin(a))
                rect('SignalBezel',at(0,a,radius*1.09),at(x,a,radius*1.09),
                     at(x,b,radius*1.09),at(0,b,radius*1.09))
    for i in range(1,6):
        z=(i-3)*.67
        box('SignalBezel',-.105,.346,z-.223,z+.223,-.56,.793)
        for edge in [z-.216,z+.216]:
            box('BridgeSpar',-.121,.353,edge-.009,edge+.009,-.535,.78)
        box('BeamFlange',.061,.29,z-.089,z+.089,.765,.905)
        label='AC_SEMAPHORE_RED0'+str(i)
        lamps=pts(label).astype(float)
        for row,(h,name) in enumerate([(-.381,None),(-.051,None),(.279,'LaunchGreen'),(.609,'AbortAmber')]):
            center=F(-.127,z,h)
            if name: lens_face(name,center,.144)
            else:
                lens=np.split(lamps,2)[row]
                lens[:]=center+(lens-lens[0])*(.144/.165)
            visor(center,.145)
        model.overwrite(g['prim'](label)['attributes']['POSITION'],lamps)
    # Starter's rostrum and safety rail behind the right-hand pier.
    box('BridgeSpar',-2.21,.74,10.98,13.11,-2.2,-2.01)
    for z in [11.06,13.04]:
        for x in [-2.15,-1.16,-.16,.68]:
            bar('BeamFlange',(x,z,-2.05),(x,z,-.88),.031)
        for h in [-1.52,-.89]:bar('SteelLight',(-2.18,z,h),(.74,z,h),.033)
        bar('BeamFlange',(.27,z,-3.91),(-2.1,z,-2.18),.075)
        bar('BridgeSpar',(.27,z,-5.97),(.27,z,-2.04),.101)
    for h in [-1.52,-.89]:bar('SteelLight',(-2.15,11.06,h),(-2.15,13.04,h),.033)
    box('BridgeNavy',-2.24,-2.17,11,13.08,-2.07,-1.29)
    box('AccessYellow',-2.26,-2.17,11,13.08,-1.29,-1.259)
