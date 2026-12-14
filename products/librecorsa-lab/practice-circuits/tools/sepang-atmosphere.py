"""Sepang race-day details. Only the existing semaphore materials drive the luminous caps."""
from collections import defaultdict
from math import sin, cos, pi, tau
import numpy as np
from scipy.spatial import cKDTree

def attribute(g, values, kind, index=False):
    a=np.asarray(values,dtype='<u2' if index else '<f4')
    assert np.isfinite(a).all()
    table=g['doc']['accessors']
    acc=dict(bufferView=g['model'].append(a.tobytes(),target=34963 if index else 34962),
             componentType=5123 if index else 5126,type=kind,count=len(a))
    if kind=='VEC3':acc.update(min=a.min(0).tolist(),max=a.max(0).tolist())
    table.append(acc)
    return len(table)-1


def timing_bridge(g,week):
    pts,local=g['pts'],g['local']
    fascia=pts('StartGantryFascia')
    F=local(pts('AC_SEMAPHORE_RED03')[0],fascia[4]-fascia[0])
    origin=F(.127,0,.381)
    F=local(origin,fascia[4]-fascia[0])
    b=week.Batch()
    navy,steel,rubber,metal,gold='202a36','536373','0a0d12','b5c3cb','efa72b'
    def box(c,*args):b.box(F,c,*args)
    def rod(c,a,d,r):b.rod(c,F(*a),F(*d),r)
    def cable(c,coords,r=.014):b.cable(c,[F(*p) for p in coords],r)
    # A hexagonal array of 61 bevelled emitters per face. Face normals point upstream.
    groups=defaultdict(list)
    for i in range(5):
        z=(i-2)*.67
        for j,label in enumerate(['AC_SEMAPHORE_RED0'+str(i+1)]*2+['Sepang_LaunchGreen','Sepang_AbortAmber']):
            h=-.381+.33*j
            b.rod('1e1519' if j<2 else rubber,F(-.112,z,h),F(-.128,z,h),.145,sides=24)
            for row in range(-4,5):
                for col in range(-4,5):
                    if abs(row+col)>4:continue
                    groups[label].append((z+(col+row*.5)*.031,h+row*.0268468))
            for side in (-1,1):
                for y in (-.132,.132):
                    rod(steel,(-.105,z+side*.178,h+y),(-.118,z+side*.178,h+y),.011)
        # Rear access doors, vents, glands, cable loops and weather seals.
        box(steel,.363,z,-.516,.03,.396,1.247)
        box(navy,.387,z,-.48,.025,.354,1.178)
        for k in range(6):box(rubber,.403,z,.372+.043*k,.018,.227,.017)
        for sign in (-1,1):
            for y in (-.437,.647):
                rod(metal,(.399,z+sign*.147,y),(.417,z+sign*.147,y),.019)
            box(metal,.412,z+sign*.168,-.182,.025,.027,.168)
            u=z+sign*.086
            rod(rubber,(.398,u,.123),(.46,u,.123),.044)
            rod(metal,(.459,u,.123),(.479,u,.123),.033)
            cable(rubber if sign<0 else '484f58',[(.47,u,.123),(.54,u,.09),(.605,u,.11),
                (.64,u,.202),(.64,u,.71),(.59,u,.783),(.476,u,.79)],.019)
            box(gold if sign>0 else metal,.646,u,.312,.045,.045,.056)
        box('dee2dd',.406,z,-.355,.013,.153,.086)
        for k in range(i+1):box(rubber,.416,z-.05+.024*k,-.338,.01,.012,.053)
    for key,centers in groups.items():
        prim=g['prim'](key)
        vertices=[];normals=[];faces=[]
        for z,h in centers:
            n=len(vertices)
            for r,x in [(.014,-.129),(.0118,-.135)]:
                for k in range(6):
                    u,v=cos(tau*k/6),sin(tau*k/6)
                    vertices.append(F(x,z+r*u,h+r*v))
                    normal=F(-1,u*.65,v*.65)-origin if x>-.13 else F(-1,0,0)-origin
                    normals.append(normal/np.linalg.norm(normal))
            for k in range(6):
                a=n+k;d=n+(k+1)%6
                faces.extend([(a,a+6,d),(d,a+6,d+6)])
            for k in range(1,5):faces.append((n+6,n+7+k,n+6+k))
        assert len(vertices)<65536
        prim['attributes']={'POSITION':attribute(g,vertices,'VEC3'),'NORMAL':attribute(g,normals,'VEC3')}
        prim['indices']=attribute(g,np.ravel(faces),'SCALAR',True)
        mat=g['doc']['materials'][prim['material']]
        mat.setdefault('extras',{})['emitters']=len(centers)
        mat['pbrMetallicRoughness']['roughnessFactor']=.39
    # Cable tray runs under the display. Vertical conduits stay outside both active faces.
    box(steel,.493,0,.738,.157,7.25,.056)
    for hand in [-1,1]:
        z=hand*3.612
        box(steel,-.036,z,.828,1.02,.115,1.102)
        for k,c in enumerate([rubber,'464d58','8e672c']):
            u=z+hand*k*.061
            cable(c,[(.509,hand*1.13,.805+.024*k),(.51,z,.805+.024*k),(.496,u+hand*.14,.94),
                     (.483,u+hand*.14,1.675),(.455,u,1.765),(.2,u,1.786),(.2,u,1.91)],.018)
        for y in [1.08,1.65]:
            box(metal,.497,z+hand*.197,y,.092,.215,.036)
        for x in [-.532,.458]:
            for y in [.851,1.894]:
                for u in np.arange(.15,3.48,.36):
                    rod(steel,(x,hand*u,y),(x+np.sign(x)*.021,hand*u,y),.013)
        # Weatherproof distribution cabinet and junction boxes beside the service walkway.
        u=hand*4.63
        box(steel,.944,u,2,.273,.92,1.115)
        box('8a989e',1.097,u,2.029,.052,.862,1.043)
        box(metal,1.012,u,3.12,.428,1,.047)
        box(navy,1.138,u+.313,2.426,.041,.045,.18)
        for k in range(7):box(navy,1.13,u-.131,2.19+k*.048,.017,.423,.019)
        box(gold,1.134,u,2.855,.012,.235,.124)
        for k in range(3):
            rod(rubber,(.982,u-.25+.24*k,1.914),(.982,u-.25+.24*k,2.02),.036)
        # Anti-slip edge, step-over platforms, ladder safety hoops and handgrips.
        z=-10.256 if hand<0 else 10.556
        box(steel,1.065,z,1.92,1.032,.87,.09)
        for x in [-.119,.53]:
            rod(metal,(x,z+.57*hand,2.92),(x,z+.36*hand,3.06),.032)
        for y in [-1.52,-.66,.2,1.06,1.92]:
            cable(steel,[(.205+.49*cos(a),z+hand*(.542+.59*sin(a)),y)
                         for a in np.linspace(0,pi,11)],.018)
        for a in [.61,pi/2,pi-.61]:
            x=.205+.49*cos(a)
            u=z+hand*(.542+.59*sin(a))
            rod(steel,(x,u,-1.52),(x,u,1.93),.016)
    for k in range(32):
        z=-10.46+k*.68
        box(steel,1.485,z,1.982,.08,.631,.116)
        if k%2==0:box(gold,1.534,z,2.035,.021,.629,.038)
        box('626f78',1.189,z,1.99,.49,.048,.024)
    b.bake(g,'BridgeHardware')
    print('Bridge optics',sum(map(len,groups.values())),'emitters across',len(groups),'signals')


def shuttle(g,week):
    # Two small estate buggies. Trace actual paved triangles, not a chord across the infield.
    lane=g['pts']('Sepang_VenueServiceRoad').astype(float).reshape(-1,6,3)
    edges=np.stack([.5*(lane[:,0]+lane[:,1]),.5*(lane[:,2]+lane[:,5])],axis=1)
    breaks=np.where(np.linalg.norm(edges[1:,0]-edges[:-1,1],axis=1)>.10)[0]+1
    sections=np.split(edges,breaks)
    lane_index=cKDTree(g['lane'][:,[0,2]])
    def point(x,d,y):return np.array([x,y,d])
    for i,(start,end,coat) in enumerate([(15,43,'e0decc'),(24,38,'31907f')]):
        section=sections[i+3]
        assert len(section)==[51,43][i]
        mid=section[:,0]
        u=mid[end]-mid[start]
        u[1]=0
        length=np.linalg.norm(u)
        u/=length
        right=np.cross(u,week.UP)
        # A continuous racetrack-shaped loop with turnarounds on the same pavement.
        radius=1.41
        route=[]
        for side in (1,-1):
            for x in np.linspace(0,length,1+int(length/.65),endpoint=False):
                route.append((x if side==1 else length-x,side*radius))
            for a in np.linspace(0,pi,16,endpoint=False):
                route.append(((length if side==1 else 0)+side*radius*sin(a),side*radius*cos(a)))
        tri=lane.reshape(-1,3,3)
        v,w=(tri[:,k]-tri[:,0] for k in [1,2])
        det=v[:,0]*w[:,2]-v[:,2]*w[:,0]
        def height(p):
            delta=p-tri[:,0]
            f=(delta[:,0]*w[:,2]-delta[:,2]*w[:,0])/det
            t=(v[:,0]*delta[:,2]-v[:,2]*delta[:,0])/det
            valid=(f>=-1e-5)&(t>=-1e-5)&(f+t<1.00001)
            assert valid.any(),('service road',i,p)
            return max((tri[:,0,1]+f*v[:,1]+t*w[:,1])[valid])
        path=[]
        for x,d in route:
            p=mid[start]+u*x+right*d
            p[1]=height(p)+.008
            path.append(p)
        path=np.array(path)
        # Fit the wheel footprint to both the gradient and camber of the service road.
        forward=np.roll(path,-1,axis=0)-np.roll(path,1,axis=0)
        forward[:,1]=0
        forward/=np.linalg.norm(forward,axis=1)[:,None]
        normals=np.cross(forward,week.UP)
        wheels=np.array([[[height(p+ax*t+off*d) for ax in (-.85,.85)]
                          for off in (-.58,.58)] for p,t,d in zip(path,forward,normals)])
        path[:,1]=wheels.mean(axis=(1,2))+.002
        roll=np.arctan((wheels[:,0].mean(axis=1)-wheels[:,1].mean(axis=1))/1.16)
        gap=min(g['route'].query(path[:,[0,2]])[0])
        assert gap>30 and min(lane_index.query(path[:,[0,2]])[0])>20
        b=week.Batch()
        def box(c,*args):b.box(point,c,*args)
        box('1d2225',0,0,.21,2.56,1.17,.21)
        box(coat,.94,0,.42,.61,1.204,.336)
        box('373d43',-.12,0,.422,.55,1.086,.185)
        box(coat,-.94,0,.425,.804,1.201,.423)
        box('2d3239',-.98,0,.854,.694,1.083,.075)
        box('e3e5e8',.213,0,1.713,1.975,1.397,.094)
        box('fa8e12',-.362,0,1.812,.204,.262,.116)
        for side in [-1,1]:
            z=side*.58
            for x in [-.553,.81]:
                b.rod('292930',point(x,z,.454),point(x-.095,z,1.742),.034)
            for x in [-.853,.854]:
                b.rod('121619',point(x,z*.783,.257),point(x,z*1.158,.257),.257,sides=12)
                b.rod('979da0',point(x,z*1.16,.257),point(x,z*1.18,.257),.138,sides=10)
            box('ffeecc',1.25,z*.718,.554,.035,.24,.128)
            box('ed2e18',-1.35,z*.78,.591,.035,.136,.162)
        week.person(b,lambda x,d,y:point(-.065-d,x+.223,y),0,0,.216,'1b5366','seat',i)
        b.bake(g,'Shuttle'+str(i))
        n=g['doc']['nodes'][-1]
        n['translation']=path[0].tolist()
        n['rotation']=[0,sin(np.arctan2(-u[2],u[0])*.5),0,cos(np.arctan2(-u[2],u[0])*.5)]
        n['extras'].update(serviceLoop=np.column_stack((path,roll)).round(5).tolist(),metresPerSecond=4.3-i*.6)
        print('Service',i,len(path),'points, clearance',round(gap,2))


def build(g):
    week=g['load']('sepang-weekend')
    timing_bridge(g,week)
    shuttle(g,week)
    # Independent motion weights pin the top edge of draped flags. Four vertices per panel.
    p=g['pts']('Sepang_SupporterFlags').reshape(-1,10,4,4,3)
    w=np.empty(p.shape[:-1],dtype='f4')
    for k in range(4):w[:,:,k,:]=np.array([k,k,k+1,k+1])*.25
    g['prim']('Sepang_SupporterFlags')['attributes']['_FLEX']=attribute(g,w.ravel(),'SCALAR')

