"""Race weekend furniture and planting for the Sepang practice model.
Illustrative scene dressing anchored to existing survey proxies. Purely visual.
Coordinates inside a bay are longitudinal, depth toward the garage, height.
"""
from collections import defaultdict
from math import sin, cos, pi, tau
import random
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy.spatial import cKDTree
import shapely as sh

UP=np.array([0.,1.,0.])
STEEL='98a3aa'
DARK='222731'
BLACK='10131c'
WHITE='f0f0e9'
RED='e42325'
ORANGE='ff6613'
LIME='d1ed48'
TEAM=['ef8016','00b7a2','206ccc','cf1322','233783','6093ed','007667','c9c9cf','eb462c','e472a3','8b929c']


class Batch:
    """One indexed vertex-colour mesh per zone, no material per prop."""
    def __init__(self):
        self.v=[]
        self.f=[]
        self.rgb=[]

    def add(self,c,points,faces):
        n=len(self.v)
        self.v.extend(points)
        self.rgb.extend([tuple(bytes.fromhex(c))]*len(points))
        self.f.extend(tuple(n+i for i in face) for face in faces)

    def quad(self,c,a,b,d,e):
        self.add(c,[a,b,d,e],[(0,1,2),(0,2,3)])

    def box(self,F,c,x,d,y,w,t,h):
        self.add(c,[F(x+i*w/2,d+j*t/2,y+k*h) for k in (0,1)
                    for i,j in ((-1,-1),(-1,1),(1,1),(1,-1))],
                 [(0,2,1),(0,3,2),(4,5,6),(4,6,7)]+
                 [f for i in range(4) for f in [(i,(i+1)%4,i+4),(i+4,(i+1)%4,4+(i+1)%4)]])

    def rod(self,c,a,b,r,t=None,sides=5):
        axis=b-a
        axis=axis/np.linalg.norm(axis)
        v=np.cross(axis,UP if abs(axis[1])<.95 else [1.,0.,0.])
        v/=np.linalg.norm(v)
        w=np.cross(axis,v)
        ring=[v*cos(i*tau/sides)+w*sin(i*tau/sides) for i in range(sides)]
        points=[a+r*k for k in ring]+[b+(r if t is None else t)*k for k in ring]
        faces=[]
        for i in range(sides):
            j=(i+1)%sides
            faces.extend([(i,j,i+sides),(j,j+sides,i+sides)])
        for i in range(1,sides-1):
            faces.extend([(0,i+1,i),(sides,i+sides,i+1+sides)])
        self.add(c,points,faces)

    def cable(self,c,coords,r=.015):
        for a,b in zip(coords,coords[1:]):
            self.rod(c,a,b,r,sides=3)

    def bake(self,g,label,transforms=None):
        model,doc=g['model'],g['doc']
        sc=g['sc']
        sc.BITS[label]=(1,1,1)
        single=sc.Scene(g['data'])
        single.parts={label:(self.v,self.f)}
        assert np.isfinite(self.v).all() and len(self.rgb)==len(self.v)
        sc.model(doc,model.data,single)
        node=doc['nodes'][-1]
        node['extras']={'castShadow':False}
        model.nodes[node['name']]=node
        prim=model.prim(label)
        def attr(a,kind):
            u8=a.dtype==np.uint8
            acc=dict(bufferView=model.append(a.tobytes(),target=34962),componentType=5121 if u8 else 5126,
                     type=kind,count=len(a))
            if u8: acc.update(normalized=True)
            else: acc.update(min=a.min(0).tolist(),max=a.max(0).tolist())
            doc['accessors'].append(acc)
            return len(doc['accessors'])-1
        rgb=np.maximum(1,np.rint((np.array(self.rgb)/255.)**2.2*255))
        prim['attributes']['COLOR_0']=attr(np.c_[rgb,np.full(len(rgb),255)].astype('u1'),'VEC4')
        if transforms:
            # Split the two plant prototypes into geographic cells for frustum culling.
            root=g['parent']['children']
            root.remove(len(doc['nodes'])-1)
            groups=defaultdict(list)
            for p,scale,angle in transforms:
                groups[tuple(np.floor(p[[0,2]]/660).astype(int))].append((p,scale,angle))
            for i,items in enumerate(groups.values()):
                def floats(a):return np.asarray(a,dtype='<f4')
                attrs=dict(TRANSLATION=attr(floats([p for p,s,a in items]),'VEC3'),
                    SCALE=attr(floats([s for p,s,a in items]),'VEC3'),
                    ROTATION=attr(floats([[0,sin(a/2),0,cos(a/2)] for p,s,a in items]),'VEC4'))
                root.append(len(doc['nodes']))
                doc['nodes'].append(dict(node,name=node['name']+'_'+str(i),
                    extensions={'EXT_mesh_gpu_instancing':dict(attributes=attrs)}))
        print(label,len(self.f),'triangles',len(transforms or [1]),'placements')


def person(batch,F,x,z,y,coat,pose='stand',seed=0):
    # Faces the negative depth axis. Seated boots rest on the console riser.
    seat=pose=='seat'
    h=1 if seat else .95+.023*(seed%5)
    def P(a,b,c):return F(x+a,z+b,y+h*c)
    def tube(c,a,b,r,t=None):batch.rod(c,P(*a),P(*b),r,t)
    skin=['bc8159','b0784b','e0a578','925f42'][seed%4]
    waist=.39 if seat else .92
    for side in (-1,1):
        foot=side*.128
        knee=(foot,-.31 if seat else -.04, .41 if seat else .5)
        toe=(foot,-.34 if seat else side*.07,.08)
        tube(DARK,(side*.091,0,waist),knee,.096,.077)
        tube(DARK,knee,toe,.071,.052)
        tube(BLACK,toe,(foot,toe[1]-.155,.064),.077,.053)
    tube(coat,(0,0,waist-.02),(0,-.043,waist+.49),.167,.221)
    tube(WHITE,(0,-.006,waist+.086),(0,-.011,waist+.12),.186)
    tube(skin,(0,-.055,waist+.51),(0,-.072,waist+.739),.108,.131)
    tube(coat if pose!='photo' else BLACK,(0,-.07,waist+.70),(0,-.06,waist+.812),.145,.085)
    tube(BLACK,(0,-.092,waist+.717),(0,-.20,waist+.706),.083,.061)
    for side in (-1,1):
        elbow=(side*.26,-.123,waist+.203)
        hand=(side*.16,-.34,waist+.18)
        if pose=='photo':
            elbow=(side*.25,-.18,waist+.39)
            hand=(side*.062,-.31,waist+.601)
        elif pose=='radio' and side==1:
            hand=(.144,-.116,waist+.629)
        elif seat:
            hand=(side*.16,-.35,waist+.329)
        elif seed%2:
            hand=(side*.184,-.196,waist+.045)
        tube(coat,(side*.169,-.055,waist+.45),elbow,.081,.064)
        tube(coat if pose=='marshal' else skin,elbow,hand,.063,.043)
        tube(BLACK if pose=='marshal' else skin,hand,(hand[0],hand[1]-.064,hand[2]),.05)
        if seat or pose=='radio':
            tube(BLACK,(side*.112,-.051,waist+.632),(side*.163,-.051,waist+.632),.075)
    if pose=='marshal':
        for j in [.23,.36]:tube(WHITE,(0,-.03,waist+j),(0,-.03,waist+j+.04),.216)
    if pose=='photo':
        tube(BLACK,(0,-.15,waist+.644),(0,-.39,waist+.644),.096)
        tube(WHITE,(0,-.39,waist+.644),(0,-.77,waist+.644),.083,.114)
        tube(BLACK,(0,-.77,waist+.644),(0,-.88,waist+.644),.116)
        tube(DARK,(0,-.44,.01),(0,-.44,waist+.603),.02)


def extinguisher(b,F,x,d,y):
    def P(a,z,h):return F(x+a,d+z,y+h)
    b.rod(BLACK,P(0,0,0),P(0,0,.053),.115)
    b.rod(RED,P(0,0,.048),P(0,0,.55),.11,.102,8)
    b.rod(WHITE,P(0,0,.26),P(0,0,.396),.112)
    b.rod(RED,P(0,0,.55),P(0,0,.62),.103,.038)
    b.rod(STEEL,P(-.02,0,.618),P(.14,0,.663),.026)
    b.cable(BLACK,[P(0,0,.62),P(-.14,0,.572),P(-.15,0,.184)],.021)


def paddock(g):
    b=Batch()
    pit=g['pit']
    for i,s in enumerate(g['borders']):
        def F(x,d,h):return pit(s+x,d,h)
        team=TEAM[i//3]
        start=len(b.v)
        # Actual clear opening ends at the recessed garage graphic at 29.45 m.
        b.box(F,'555b64',0,28.09,.026,9.16,2.68,.031)
        for x in (-2.25,2.38):
            b.box(F,DARK,x,29.13,.07,3.43,.44,1.03)
            b.box(F,STEEL,x,29.1,1.1,3.49,.55,.061)
            b.box(F,team,x,29.05,2.19,3.5,.38,.35)
            b.box(F,WHITE,x,28.99,2.56,3.18,.12,.037)
            for k in [-1,0,1]:
                u=x+k*1.107
                b.box(F,'353e4b',u,28.874,.116,1.033,.062,.96)
                for j in range(3):
                    b.box(F,STEEL,u,28.831,.965-.215*j,.92,.03,.026)
            b.box(F,BLACK,x,29.02,1.29,1.32,.096,.746)
            b.box(F,'155279',x,28.955,1.34,1.23,.047,.633)
            for k in range(4):
                b.box(F,[WHITE,team,'37d7bd',WHITE][k],x-.18,28.924,1.825-k*.121,.73-.063*k,.022,.044)
        for x in [-3.74,-.56,3.94]:
            b.box(F,STEEL,x,28.09,2.757,.12,2.49,.065)
            b.box(F,WHITE,x,28.09,2.723,.076,2.28,.034)
        # A wheeled tool chest, drawers and coiled air line.
        x=-3.11 if i%2==0 else 1.98
        for j in [-.49,.49]:
            b.rod(BLACK,F(x+j,27.036,.144),F(x+j,27.476,.144),.096)
        b.box(F,team,x,27.29,.225,1.29,.568,.82)
        b.box(F,STEEL,x,27.29,1.045,1.36,.58,.07)
        for h in (.4,.61,.805,.942):
            b.box(F,DARK,x,26.993,h,1.18,.035,.032)
        for r in [.197,.24]:
            b.cable(BLACK,[F(x+.663,27.28+r*cos(t),.708+r*sin(t)) for t in np.linspace(0,tau,12)],.018)
        extinguisher(b,F,-4.01,26.99,.059)
        person(b,F,-1.47-.42*(i%3),27.49+.13*(i%2),.06,team,'radio' if i%3 else 'stand',i)
        if i%4!=3:person(b,F,1.13 if i%2==0 else 2.74,27.88,.06,team,'stand',i+3)
        if i%3==1:
            b.cable(ORANGE,[F(-.46,27,2.68),F(-.76,27.08,2.26),F(-1.17,27.06,2.09),F(-1.84,27.05,2.47),F(-2,27.17,2.72)])
        bay=np.array(b.v[start:])
        assert ((bay-g['ref'])@g['R']).min()>26.72
    b.bake(g,'GarageCrew')
    b=Batch()
    for j,s in enumerate(g['borders'][1::3]):
        def desk(x,d,h):return pit(s+x,g['divider'](s+x)+d,h)
        for k in range(6):
            if (k+j)%7==0:continue
            x=(k-2.5)*1.04
            person(b,desk,x,1.06,.514,TEAM[j],'seat',j+k)
        for y in (1.84,1.94):
            b.cable(DARK,[desk(x,.2,y-.13*(1-x*x/9)) for x in range(-3,4)])
    b.bake(g,'PitEngineers')


def course(g):
    b=Batch()
    local,land,route,center,walls=[g[k] for k in ('local','sepangGround','route','center','wallIndex')]
    lane=cKDTree(g['lane'][:,[0,2]])
    cams=[]
    for i,hut in enumerate(g['pts']('Sepang_MarshallCabin').reshape(-1,24,3)):
        origin=hut[4:8].mean(0)
        _,j=route.query(origin[[0,2]])
        delta=origin[[0,2]]-center[j]
        F=local(origin,[delta[1],0,-delta[0]])
        # Work from the back of the fence. Require protection on the nearest
        # track branch and enough room for a lens, operator and tripod.
        def site(x):
            q=F(x,0,0)
            q[1]=land(q-100*UP)
            d,k=route.query(q[[0,2]])
            if d<15 or lane.query(q[[0,2]])[0]<10 or abs(q[1]-origin[1]+2.43)>1.6:return
            foot=sh.Point(q[0],q[2])
            if not len(walls.query(sh.LineString([center[k],foot.coords[0]]),predicate='intersects')):return
            if len(walls.query(foot,predicate='dwithin',distance=1.4)):return
            return local(q,[delta[1],0,-delta[0]])
        M=site(-3.43)
        if M:
            person(b,M,0,0,0,ORANGE,'marshal',i)
            extinguisher(b,M,-.46,.02,0)
        M=site(-4.58)
        if M:person(b,M,0,0,0,ORANGE,'radio',i+2)
        M=site(4.93)
        if not M:continue
        if i%2:
            person(b,M,0,0,0,'29a692','photo',i)
        else:
            for j in range(3):
                a=j*tau/3
                b.rod(STEEL,M(cos(a)*.62,sin(a)*.62,-.095),M(0,0,1.325),.027,.048)
            b.rod(DARK,M(0,0,1.27),M(0,0,1.461),.118)
            b.box(M,'d5d6d1',0,0,1.44,.48,.81,.42)
            b.box(M,DARK,0,-.49,1.421,.54,.216,.466)
            b.rod(BLACK,M(0,-.59,1.653),M(0,-.625,1.653),.21,sides=10)
            b.rod('234857',M(0,-.625,1.653),M(0,-.63,1.653),.132,sides=10)
            b.box(M,RED,0,-.19,1.872,.125,.1,.062)
            b.box(M,BLACK,0,.46,1.624,.28,.132,.219)
            b.cable(BLACK,[M(.17,.39,1.46),M(.074,.32,.88),M(.48,.49,.03),M(1.42,.64,.008)])
            person(b,M,0,.832,.0,'284477','stand',i)
        cams.append([i,*M(0,0,0)])
    print('Media locations',np.round(cams,2).tolist())
    assert len(cams)>=4
    for i,van in enumerate(g['pts']('Sepang_SafetyVehicle').reshape(-1,2,24,3)):
        h=van[0]
        F=local(h.mean(0)-UP*.91,h[7]-h[4])
        # Roll-up compartment slats, reflective strips, recovery equipment and roof aerials.
        for side in (-1,1):
            for x in (-2.04,-1.06,-.14):
                for k in range(5):
                    b.box(F,'67747c',x,side*1.031,1.129+.09*k,.796,.012,.016)
            b.box(F,LIME,-.94,side*1.03,.69,3.01,.024,.055)
            b.rod(STEEL,F(-2.36,.79*side,1.836),F(.22,.79*side,1.836),.041)
        if i%2==0:
            for x in [-2.27,-1.23,.08]:
                b.box(F,STEEL,x,0,1.79,.082,1.633,.073)
            for d in [-.46,.46]:
                b.box(F,RED,-1.04,d,1.86,2.36,.47,.16)
                for x in [-1.78,-.34]:b.box(F,BLACK,x,d,1.857,.067,.49,.18)
        else:
            b.rod(RED,F(-1.16,-.35,2.15),F(-1.16,.35,2.15),.34,sides=12)
            for z in [-.36,.36]:b.rod(DARK,F(-1.16,z-.02,2.15),F(-1.16,z+.02,2.15),.396,sides=12)
        b.rod('333739',F(.597,-.56,2.14),F(.36,-.56,2.84),.018,.006)
    b.bake(g,'RaceOperations')


def plants(g):
    rng=random.Random(319)
    P=lambda x,z,y:np.array([x,y,z],float)
    palm,shrub=Batch(),Batch()
    palm.rod('68533b',P(0,0,-.8),P(.24,.15,7.84),.465,.321,7)
    for j in range(5):
        y=1.46*j+.35
        palm.rod('54432f',P(.03*y,.019*y,y),P(.03*y,.019*y,y+.18),.49-j*.013,.38-j*.007)
    # Arched pinnate fronds with shadowed lower tiers and notched tips.
    for j in range(15):
        angle=j*2.398
        span=rng.uniform(3.02,4.22)*(1-.02*j)
        v=P(cos(angle),sin(angle),0)
        side=np.cross(UP,v)
        def frond(t):
            return P(.24,.15,7.8)+v*span*t+UP*((.381*j-2.65)*t+4.35*t*(1-t))
        for k in range(4):
            t=k/4
            s=t+.25
            for sign in [-1,1]:
                def edge(t):return frond(t)+side*sign*(.053+.59*sin(t*pi)**.75)-UP*(.085+.35*sin(t*pi))
                c=rng.choice(['3a662b','385823','4c732c'] if j<11 else ['578837','6a903c','548335'])
                palm.quad(c,frond(t),edge(t),edge(s)-v*.125,frond(s))
    for j in range(4):
        a=tau*j/4
        p=P(.82*cos(a),.54*sin(a),-.24)
        q=p+UP*rng.uniform(.63,1.32)
        shrub.rod(rng.choice(['37562b','27451f','4b682d']),p,q,.71,.56,4)
        shrub.rod(rng.choice(['527635','76a144','6a803b']),q,q+UP*.345,.562,.08,4)
    palms=[]
    hedge=[]
    sight=sh.MultiPoint([g['K'](u,1.18,6.56)[[0,2]] for u in g['bays']]+
                        [g['spine'](u) for u in range(320,440,4)]).convex_hull.buffer(20)
    # Colliders and spectator areas take precedence over the planting plan.
    obstacles=[sight,g['standF']]+[sh.Polygon(v['footprintXZ']).buffer(9) for v in
        g['site']['footprints'].values() if len(v.get('footprintXZ',[]))>2]
    lanes=cKDTree(g['lane'][:,[0,2]])
    spectators=cKDTree(g['pts']('Sepang_K1Fans')[:,[0,2]])
    existing=cKDTree(g['tree'][~g['remove']][:,[0,2]])
    avoid=cKDTree(np.vstack([g['pts']('Sepang_'+n)[:,[0,2]] for n in ['MarshallCabin','SafetyVehicle','VideoBoard']]))
    for lo,hi,d in [(665,1250,-105),(1440,1850,109),(2010,2450,-111),(2870,3350,-122),(3420,4040,-101),(4180,4650,-94)]:
        for row in range(4):
            for s in np.arange(lo+row%2*5,hi,10.4):
                r=s+rng.uniform(-1.34,1.34)
                off=np.sign(d)*(abs(d)+row*9+rng.uniform(-1.5,1.5))
                p=g['spine'](r)+g['frame'](np.array([r]))[0]*off
                gap,j=g['route'].query(p)
                if gap<63 or lanes.query(p)[0]<50 or avoid.query(p)[0]<15 or spectators.query(p)[0]<15:continue
                if existing.query(p)[0]<6 or any(poly.covers(sh.Point(p)) for poly in obstacles):continue
                if not len(g['wallIndex'].query(sh.LineString([g['center'][j],p]),predicate='intersects')):continue
                q=P(*p,-1000)
                q[1]=g['sepangGround'](q)
                if q[1]<-100:continue
                w=rng.uniform(.9,1.24)
                palms.append((q,[w,rng.uniform(.89,1.54),w],rng.random()*tau))
                if row<2:
                    for k in range(rng.randint(1,4)):
                        t=q+P(rng.uniform(-3,3),rng.uniform(-3,3),0)
                        t[1]=g['sepangGround'](t)
                        hedge.append((t,[rng.uniform(.8,1.76),rng.uniform(.52,1.22),1.17],rng.random()*tau))
    assert len(palms)>80
    palm.bake(g,'OilPalm',palms)
    shrub.bake(g,'Understorey',hedge)


def spectators():
    # Four poses per person. Only hands and forearms of active fans move.
    # Occupancy, head positions, clothes and neighbours stay fixed across frames.
    canvas=Image.new('RGBA',(2048,4096),(57,64,69,0))
    pen=ImageDraw.Draw(canvas)
    rng=random.Random(9718)
    shirts=['#'+c for c in TEAM]+['#191b24','#eae5da','#f9ce39','#f9f9ef','#283e62','#56bfe0']
    for row in range(8):
        vacant=0
        for seat in range(32):
            if vacant or rng.random()<(.04,.1,.16,.05,.21,.14,.06,.3)[row]:
                vacant=vacant-1 if vacant else rng.randrange(1+row%3)
                continue
            x=seat*64+32+rng.randint(-5,5)
            shirt=rng.choice(shirts)
            trim=rng.choice(['#fdf5e6','#151927',rng.choice(shirts)])
            skin=rng.choice(['#ecbc96','#c18a5a','#88523b','#cb906e','#9d6a4d'])
            cap=rng.choice([shirt,trim,'#211917','#18151a'])
            pose=rng.randrange(10)
            phase=rng.random()*tau
            y0=row*128+(rng.randint(14,19) if pose<4 else rng.randint(25,39))
            w=rng.randint(14,20)
            for frame in range(4):
                y=y0+frame*1024
                floor=(row+1)*128+frame*1024-5
                for a in (-1,1):
                    d=x+a*10
                    pen.line((d,y+61,d+2*a,floor-3),'#202636',13)
                    pen.line((d-4,floor,d+6,floor),trim,5)
                pen.rounded_rectangle((x-w,y+22,x+w,y+66),9,shirt)
                pen.rectangle((x-w+2,y+61,x+w-2,y+66),'#1e2734')
                if pose%3==0:pen.line((x-w+3,y+38,x+w-3,y+38),trim,4)
                if pose%3==1:pen.line((x+5,y+23,x+6,y+59),trim,5)
                pen.ellipse((x-9,y+1,x+9,y+25),skin)
                pen.pieslice((x-10,y,x+10,y+17),180,360,cap)
                if pose%2==0:
                    pen.line((x-10,y+8,x+13,y+8),cap,4)
                    pen.line((x-7,y+13,x+7,y+13),'#1b2027',4)
                for a in (-1,1):
                    beat=sin(frame*pi/2+phase)
                    elbow=(x+a*(w+4),y+46)
                    hand=(x+a*10,y+59)
                    if pose==0 or (pose==1 and a==1):
                        elbow=(x+a*24,y+18)
                        hand=(x+a*(19+int(8*beat)),y-7+int(4*beat))
                    elif pose in (2,3):
                        hand=(x+a*(8+int(5*beat)),y+31)
                    elif pose==4:hand=(x+a*10,y+16)
                    pen.line((x+a*(w-5),y+29,*elbow),shirt,11)
                    pen.line((*elbow,*hand),skin,7)
                if pose==4:pen.rectangle((x-9,y+12,x+9,y+22),'#151825')
    return canvas


def crowd_and_led(g):
    model,doc=g['model'],g['doc']
    def material(key):
        return doc['materials'][model.prim(key)['material']]
    def original(key):
        tex=material(key)['pbrMetallicRoughness']['baseColorTexture']['index']
        view=doc['bufferViews'][doc['images'][doc['textures'][tex]['source']]['bufferView']]
        start=view.get('byteOffset',0)
        from io import BytesIO
        return Image.open(BytesIO(model.data[start:start+view['byteLength']]))
    def bind(key,index,frames):
        prim=model.prim(key)
        mat=material(key)
        # Preserve the channel, UV layout, mask and baked ambient shading.
        mat['pbrMetallicRoughness']['baseColorTexture']['index']=index
        mat.setdefault('extras',{})['pitwallFrames']=frames
        uv=doc['accessors'][prim['attributes']['TEXCOORD_0']]
        view=doc['bufferViews'][uv['bufferView']]
        coord=np.frombuffer(model.data,'<f4',uv['count']*2,view.get('byteOffset',0)+uv.get('byteOffset',0)).reshape(-1,2)
        assert coord[:,1].min()>=0 and coord[:,1].max()<=1
        coord[:,1]=(.002+coord[:,1]*.996)/frames
    crowd=model.texture(spectators())
    for label in ['K1Fans','GrandstandFans']:bind(label,crowd,4)
    # Static GLB viewers see the circuit graphic. The native clock advances the screen.
    screen=Image.new('RGB',(1024,576*3),'#101a29')
    screen.paste(original('VideoBoard'),(0,0))
    draw=ImageDraw.Draw(screen)
    for i,(bg,ink,word) in enumerate([('#fed400','#c21c25','DHL'),('#0b2044','#fff6dc','GULF AIR')],1):
        y=576*i
        draw.rectangle((0,y,1023,y+575),bg)
        glyph=ImageFont.load_default(239 if i==1 else 155)
        draw.text((510,y+278),word,ink,font=glyph,anchor='mm',stroke_width=3)
        if i==1:
            for k in range(3):
                for x in (0,779):draw.rectangle((x,y+290+k*20,x+245,y+299+k*20),ink)
        else:
            for k in range(5):
                draw.polygon([(388+27*k,y+81+14*k),(630,y+81+14*k),(609,y+92+14*k),(413+27*k,y+92+14*k)],ink)
    bind('VideoBoard',model.texture(screen),3)
    material('VideoBoard').update(emissiveFactor=[.23,.23,.23],emissiveTexture=dict(
        index=material('VideoBoard')['pbrMetallicRoughness']['baseColorTexture']['index']))
    b=Batch()
    rng=random.Random(1226)
    # Corrugated cloth flags on front rails only, clear of seated sightlines.
    def flag(p,q,seed):
        direction=q-p
        side=np.cross(direction,UP)
        side/=np.linalg.norm(side)
        c=TEAM[seed%11]
        def cloth(i,j):
            t=i/10
            return p+direction*t+side*(.095*sin(9*t+seed)+.04*sin(20*t-j*.12))+UP*(.08*sin(t*8+seed)-j*.21)
        for k in range(10):
            for j in range(4):
                tint=WHITE if j==1 else c if j<3 else DARK
                b.quad(tint,cloth(k,j),cloth(k+1,j),cloth(k+1,j+1),cloth(k,j+1))
    for j,block in enumerate(model.points('Stair').reshape(46,14,24,3)):
        a,z=block[0,4],block[0,7]
        for k in range(rng.randint(1,3)):
            t=.12+k*.25+rng.random()*.09
            u=(z-a)/np.linalg.norm(z-a)
            v=(block[0,5]-a)
            v[1]=0
            p=a*(1-t)+z*t+UP*.973-v/np.linalg.norm(v)*.127
            flag(p,p+u*rng.uniform(1.6,2.41),j+k)
    K=g['K']
    for i,s in enumerate(g['bays'][:-1]):
        if i%3:flag(K(s+1,-.32,6.03),K(s+3.35,-.32,6.03),i)
    b.bake(g,'SupporterFlags')


def build(g):
    paddock(g)
    course(g)
    plants(g)
    crowd_and_led(g)

