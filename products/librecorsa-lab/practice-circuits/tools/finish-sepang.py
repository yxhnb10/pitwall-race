"""PITWALL Sepang finish pass, after detail-sepang. Build in a new work directory."""
from pathlib import Path
import importlib.util
import json, math, sys, hashlib
import numpy as np
from scipy.interpolate import CubicSpline
from scipy.ndimage import gaussian_filter1d, gaussian_filter
from PIL import Image, ImageDraw, ImageFont
from io import BytesIO

tools = Path(__file__).parent
def load(file):
    spec=importlib.util.spec_from_file_location("pass_"+file,tools/(file+".py"))
    mod=importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod

detail=load("detail-sepang")
sc=detail.scenery
verges=load("build-sepang-verges")
source,folder=map(Path,sys.argv[1:])
folder.mkdir(exist_ok=True, parents=True)
data=json.loads((tools/"sepang-road-base.json").read_bytes())
assert len(data["spawnGrid"])==24
model=detail.Model.__new__(detail.Model)
doc,blob=sc.unpack(source)
model.doc,model.data,model.nodes=doc,bytearray(blob),{n["name"]:n for n in doc["nodes"]}
assert 'Sepang_GridPaint' in model.nodes and "Sepang_Grid24" not in model.nodes
scene=sc.Scene(data)
road=verges.Road(data,data)
L=road.L
rng=np.random.default_rng(206)
parent=model.nodes["Track_Model"]
def hide(*names):
    parent["children"][:]=[i for i in parent["children"] if doc["nodes"][i]["name"] not in names]
def prim(name):return doc["meshes"][model.nodes[name]["mesh"]]["primitives"][0]
def mat(name):return doc["materials"][prim(name)["material"]]["pbrMetallicRoughness"]
def pts(name):return model.array(prim(name)["attributes"]["POSITION"])
def uv(name,values):
    p=prim(name)
    coords=np.ascontiguousarray(values,dtype="<f4").reshape(-1,2)
    assert len(coords)==len(pts(name)),name
    index=model.append(coords.tobytes(),target=34962)
    p["attributes"]["TEXCOORD_0"]=len(doc["accessors"])
    doc["accessors"].append(dict(bufferView=index,componentType=5126,count=len(coords),type="VEC2"))
def strip(name,image,texcoords):
    uv(name,texcoords)
    mat(name).update(baseColorTexture=dict(index=model.texture(image)),baseColorFactor=[1,1,1,1])

# Fit a single continuous spine and smooth the normal, including the closing seam.
# A high-pass correction on the smoothed centre keeps compact hairpins in place.
stations=np.linspace(0,L,math.ceil(L/.25),endpoint=False)
def smooth(x,sigma):
    return gaussian_filter1d(x,sigma*len(x)/L,mode="wrap",axis=0)
def periodic(x):
    return CubicSpline(np.r_[stations,L],np.vstack([x,x[:1]]),bc_type="periodic")
center=road.xz(stations)
mid=smooth(center,3.6)
spine=periodic(2*mid-smooth(mid,3.6))
def frame(s):
    v=spine(s,1)
    return v[:,[1,0]]*[-1,1]/np.linalg.norm(v,axis=1)[:,None]
width=periodic(smooth(road.interp(road.width,stations)[:,None],3.4)*.5)
def line(s,sign,offset):
    return spine(s)+frame(s)*(sign*(width(s)[:,0]+offset))[:,None]
def height(s,xz):return road.ys(np.mod(s,L))
def xyz(s,sign,offset,h):
    xz=line(s,sign,offset)
    return np.c_[xz[:,0],height(s,xz)+h,xz[:,1]]
# Use the local asphalt height at each outer edge, including the pit merge.
load("sepang-geometry").build(globals())
encoded=json.dumps(data,ensure_ascii=False,separators=(",",":"),allow_nan=False).encode()
(folder/"track_data.json").write_bytes(encoded)
pavement=pts("Track_Asphalt_Road").reshape(-1,5,3)
def at_edge(s,sign):
    y=pavement[:,0 if sign<0 else -1,1]
    return np.interp(s%L,np.r_[road.dense,L],np.r_[y,y[0]])
n=math.ceil(L/.80)
ss=np.linspace(0,L,n+1)
profile=dict(lengthM=L,geometrySha256=hashlib.sha256(encoded).hexdigest(),
             markingNodes=[],paintedSamples=n,authoredLinks=[],authoredLinkPoints={"left":[],"right":[]},surveyEdges={})
profile["samples"]=np.c_[ss[:-1],np.tile(width(ss[:-1])-.045,(1,2))].round(6).tolist()
sc.BITS.update(EdgeWhite=(.78,.79,.75),Grid24=(.82,.85,.82),LaunchDatum=(1,.68,.025))
# Project the pit-exit fork onto the edge samples so the two joins are exact.
exitFork,exitJoin=[int(np.argmin(abs(ss-s))) for s in (197,247)]
for sign,key in [(-1,'left'),(1,'right')]:
    y=at_edge(ss,sign)+.017
    outside=xyz(ss,sign,-.045,0)
    inside=xyz(ss,sign,-.165,0)
    inside[:,1]=outside[:,1]=y
    pairs=list(zip(inside,outside))
    if sign>0:
        scene.strip('EdgeWhite',pairs[:exitFork+1])
        scene.strip('EdgeWhite',pairs[exitJoin:])
    else:
        scene.strip('EdgeWhite',pairs)
    profile["surveyEdges"][key]=outside[:,[0,2]].round(5).tolist()
    v=np.diff(outside[:,[0,2]],axis=0)
    delta=np.diff(np.unwrap(np.arctan2(v[:,1],v[:,0])))
    print(key,"max deflection",round(np.max(np.abs(delta))*180/math.pi,2),"min span",np.linalg.norm(v,axis=1).min())
    assert np.linalg.norm(v,axis=1).min()>.12
hide("Track_Left_White_Line","Track_Right_White_Line")

# Same topology and serration UVs for the driving surface and the visible ribbon.
# Reapply the original shoulder widths to the new normal instead of moving individual tiles.
orig=road.xyz
def kerb_xyz(s,d,lift=0):
    p=orig(s,d,lift)
    sign=np.sign(d[0])
    h=at_edge(s,sign)
    p[:,[0,2]]=line(s,sign,abs(d)-road.interp(road.width,s)*.5)
    p[:,1]=h+lift+.004
    return p
road.xyz=kerb_xyz
kerbs=sc.Scene(data)
road.kerbs(kerbs)
for label,(vertices,faces) in kerbs.parts.items():
    name="Sepang_"+label
    p=prim(name)
    positions=np.array(vertices)
    assert len(positions)==len(pts(name)),(name,len(positions),len(pts(name)))
    model.overwrite(p["attributes"]["POSITION"],positions)
    a,b,c=positions.reshape(-1,4,3)[:,[0,1,2]].transpose(1,0,2)
    normal=np.cross(b-a,c-a)
    normal/=np.maximum(1e-10,np.linalg.norm(normal,axis=1,keepdims=True))
    # Keep normals consistent with triangle winding for glTF double-sided lighting.
    model.overwrite(p["attributes"]["NORMAL"],normal.repeat(4,axis=0))
mat("Sepang_VergeGreen")["baseColorFactor"]=[.012,.21,.18,1]
# Rubber streaks, paint abrasion, concrete expansion joints and aggregate.
h,w=128,1024
v,u=np.mgrid[0:h,0:w]
grit=rng.normal(0,1,(h,w))
wear=load('sepang-wear')
tex=model.texture(wear.kerb_texture(grit))
for label,color in [("PaintRed",[.006,.49,.405,1]),("PaintWhite",[.95,.965,.945,1])]:
    mat("Sepang_"+label).update(baseColorFactor=color,baseColorTexture={"index":tex,"extensions":{"KHR_texture_transform":{"scale":[1/12,1]}}},roughnessFactor=.73)

# The finish chequer stays in place. Retire duplicate one-bar grid markings.
hide(*(f"Grid_Marking_{i}" for i in range(1,21)),"Sepang_GridPoleYellow")
model.filter_faces("GridPaint",np.min(model.array(model.prim("GridPaint")["indices"]).reshape(-1,3),axis=1)>=240)
def grid(slot):
    pos=np.array(slot["position"])
    f=np.array(slot["forward"])
    r=np.array([-f[2],0,f[0]])
    def point(x,z):
        p=pos+f*x+r*z
        p[1]=np.interp(slot["s"]+x,road.dense,pavement[:,2,1])+.021
        return p
    def rect(label,a,b,c,d):
        scene.quad(label,[point(x,z) for x,z in [(a,c),(a,d),(b,d),(b,c)]])
    rect("Grid24",2.66,2.79,-1.35,1.35)
    for side in [-1,1]:
        rect("Grid24",-.36,2.66,1.35*side,1.23*side)
        rect("Grid24",-2.62,-2.34,1.35*side,1.23*side)
    rect("LaunchDatum",1.58,1.69,1.43,3.46)
for slot in data["spawnGrid"]:grid(slot)

# Milled tarmac, multiple paving passes and rubber deposits. The two strips
# of wear follow the TUM racing line; the compound repeats at a full-lap seam.
rows=len(pavement)
count=round(L/41)
surface=load('sepang-surface')
def jpeg(image):
    stream=BytesIO()
    image.save(stream,format="JPEG",quality=86)
    doc["images"].append(dict(bufferView=model.append(stream.getvalue()),mimeType="image/jpeg"))
    doc["textures"].append(dict(source=len(doc["images"])-1))
    return len(doc["textures"])-1
uv("Track_Asphalt_Road",np.stack(np.meshgrid(np.linspace(0,1,5),np.arange(rows)*count/rows),axis=-1))
surface.asphalt(globals())

# Tileable world-space textures keep blade/stone size consistent across terrain tiles.
def terrain(labels, pixels, scale, roughness):
    tex=jpeg(Image.fromarray(np.uint8(np.clip(pixels,0,255))))
    for label in labels:
        x,z=pts(label)[:,[0,2]].T
        uv(label,np.c_[.8*x-.6*z,.6*x+.8*z]/scale)
        mat(label).update(baseColorTexture={'index':tex},baseColorFactor=[1,1,1,1],roughnessFactor=roughness)
sz=1024
v,u=np.mgrid[0:sz,0:sz].astype('f4')
def noise(s):
    x=gaussian_filter(rng.normal(size=u.shape).astype('f4'),s,mode="wrap")
    return x/max(.00001,x.std())
# Mown wet and sun-bleached patches, with a combed fine layer and worn brown thatch.
straw=noise(31)*.64+noise(9)*.28+noise(2)*.17
fibres=noise((1.6,.4))*14+noise(.2)*9
mow=np.tanh(4*np.sin((u+.64*noise(21))*4*np.pi/sz))
lum=fibres+noise(6)*4+noise(29)*3+5*mow
grass=np.stack([86+lum+straw*14,112+lum+straw*6,55+.72*lum+straw*6],axis=-1)
grass[straw+fibres*.015>1.23]+=[21,6,10]
terrain(['Track_Left_Grass','Track_Right_Grass','Sepang_SharedTerrain'],grass,10.8,.99)
# Fractured aggregate (periodic nearest stone distance and shaded bevels).
from scipy.spatial import cKDTree
stones=rng.uniform(0,sz,(45000,2))
dis,idx=cKDTree(stones,boxsize=sz).query(np.c_[u.ravel(),v.ravel()],k=2)
facet=rng.normal(0,1,len(stones))[idx[:,0]].reshape(u.shape)
gutter=np.exp(-np.diff(dis,axis=1).reshape(u.shape)*1.6)
dy,dx=np.gradient((-dis[:,0].reshape(u.shape)-1.8*gutter))
rakes=np.sin(2*np.pi*(v*39/sz+.23*np.sin(u*2*np.pi/sz)+noise(33)*.065))
bed=14*rakes+5*noise(19)+6*noise(.45)+21*facet+20*dy-14*dx-39*gutter

# At T9 the mapped gravel polygon extends beyond the stub of the outside
# return barrier. Clip just this edge with the reference plane through its
# two end posts. Keep each triangle on its original terrain plane.
def clear_t9_gravel():
    target='Sepang_GravelFine'
    m=prim(target)
    assert set(m['attributes'])=={'POSITION','NORMAL','TEXCOORD_0'}  # terrain() reprojects the UVs below
    p=pts(target).astype(float)
    t=model.array(m["indices"]).reshape(-1,3)
    n=model.array(m['attributes']['NORMAL']).astype(float)
    out=[]
    vertices=np.c_[p,n]
    for ix in t:
        v=vertices[ix]
        x,y,z=v[:,:3].mean(0)
        if not (-65<x<0 and 128<z<220):
            out.extend(v)
            continue
        cut=v[:,2]+v[:,0]*.57-137.28
        w=[]
        for j in range(3):
            if (cut[j-1]>=0)!=(cut[j]>=0):
                w.append(v[j-1]+(v[j]-v[j-1])*(cut[j-1]/(cut[j-1]-cut[j])))
            if cut[j]>=0:w.append(v[j])
        for k in range(1,len(w)-1):out.extend([w[0],w[k],w[k+1]])
    out=np.asarray(out,dtype='<f4')
    out[:,3:]/=np.maximum(1e-7,np.linalg.norm(out[:,3:],axis=1)[:,None])
    for label,values in [('POSITION',out[:,:3]),('NORMAL',out[:,3:])]:
        view=model.append(values.tobytes(),target=34962)
        acc=doc['accessors'][m['attributes'][label]]
        acc.update(bufferView=view,byteOffset=0,count=len(values),min=values.min(0).tolist(),max=values.max(0).tolist())
    acc=doc['accessors'][m['indices']]
    indices=np.arange(len(out),dtype='<u4')
    acc.update(bufferView=model.append(indices.tobytes(),target=34963),byteOffset=0,componentType=5125,
               count=len(indices),min=[0],max=[len(indices)-1])
clear_t9_gravel()
terrain(['Sepang_GravelFine'],np.array([181,155,124])+bed[:,:,None],6.8,.97)
apron=noise(.4)*12+noise(2)*4+noise(17)*2-17*(v%512<2)
terrain(['Track_Left_Apron','Track_Right_Apron'],apron[:,:,None]+[112,109,101],9,.92)
terrain(['Sepang_VergeGreen'],apron[:,:,None]+[17,119,103],9,.85)

atlasUV={}
atlasTex={}
masked=set()
def atlas(label,texture,mask=False):
    atlasUV[label]=[]
    atlasTex[label]=texture
    sc.BITS[label]=(1,1,1)
    if mask:masked.add(label)
def panel(label,quad,u=0,v=0,w=1,h=1):
    scene.quad(label,quad)
    atlasUV[label].extend([(u,v+h),(u+w,v+h),(u+w,v),(u,v)])
sc.BITS.update(SteelLight=(.49,.53,.54),SteelDark=(.067,.093,.111),DarkRubber=(.012,.014,.016),
               Canopy=(.64,.69,.69),Shadow=(.09,.104,.108),Ocean=(.005,.31,.268),
               Ochre=(.98,.57,.018),Amber=(1,.2,.002),RescueRed=(.7,.02,.01),
               Glass=(.016,.065,.098),Chrome=(.61,.64,.64),Porcelain=(.86,.861,.825))
# Keep the crowd and other downstream random choices stable across road revisions.
for _ in range(3):rng.normal(size=(1024,256))
for _ in range(6):
    for lane in range(7):
        rng.random(2)
        rng.normal()
        if lane!=6:rng.random()
wear.marks(globals())
# K1 steel grandstand registered to the mapped inner edge of the existing footprint.
outline=np.asarray(json.loads((tools/"sepang-osm-facilities.json").read_bytes())["footprints"]["k1Grandstand"]["footprintXZ"])
front=outline[10:][::-1]
dist=np.r_[0,np.cumsum(np.linalg.norm(np.diff(front,axis=0),axis=1))]
curve=CubicSpline(dist,front,axis=0,bc_type='natural')
def K(s,d,y):
    p=curve(s)
    dx,dz=curve(s,1)
    return np.array([p[0]+dz*d/math.hypot(dx,dz),y+4.7,p[1]-dx*d/math.hypot(dx,dz)])
up=np.array([0.,1.,0.])
def solid(F,m,a,b,c,d,h,k):
    scene.world_box(m,[F(x,z,y) for y in (h,k) for x,z in ((a,c),(a,d),(b,d),(b,c))])
def beam(m,a,b,w=.06):
    axis=b-a
    axis/=np.linalg.norm(axis)
    side=np.cross(axis,up if abs(axis[1])<.9 else [1,0,0])
    side*=w/np.linalg.norm(side)
    for delta in [side,np.cross(axis,side)]:
        scene.quad(m,[a-delta,b-delta,b+delta,a+delta])
def rect(m,a,b,c,d):scene.quad(m,[a,b,c,d])
def local(origin,forward):
    f=np.array(forward)*[1,0,1]
    f=f/np.linalg.norm(f)
    r=np.array([-f[2],0,f[0]])
    return lambda x,z,y:origin+x*f+z*r+y*up
atlas("K1Fans",doc["materials"][model.prim("GrandstandFans")["material"]]["pbrMetallicRoughness"]["baseColorTexture"]["index"],True)
bays=np.linspace(0,dist[-1],19)
# Continuous front parapet, lower concourse openings and stepped bleachers.
for i,(s,t) in enumerate(zip(bays,bays[1:])):
    box=lambda m,a,b,c,d,h,k: solid(K,m,a,b,c,d,h,k)
    box("Shadow",s,t,.2,20,-15,5)
    box("Glass",s+.38,t,-.14,.1,.52,3.92)
    box("SteelDark",s,t,-.47,-.11,3.46,3.57)
    box("Ocean",s,t,-.18,-.03,-2,-1.35)
    box("SteelLight",s,t,-.19,.0,.16,.53)
    for a in np.linspace(s+.4,t,7):beam("SteelLight",K(a,-.25,.35),K(a,-.25,3.95),.055)
    box("SteelLight",s,t,-.15,.24,3.9,4.4)
    box("Ocean",s,t,-.25,.1,4.4,5.55)
    box("SteelLight",s,s+.35,-.45,1,-8,5.82)
    for y in [5.62,6.04]:beam("SteelLight",K(s,0,y),K(t,0,y),.038)
    for row in range(19):
        z=1+row*.94
        y=5.3+row*.49
        rect("Shadow",K(s,z,y-.5),K(t,z,y-.5),K(t,z,y),K(s,z,y))
        rect("SteelDark",K(s,z,y),K(t,z,y),K(t,z+.94,y),K(s,z+.94,y))
        l,r=s+.8,t-.65
        rect("Ocean" if (row//4+i)%4 else "SteelLight",K(l,z,y),K(r,z,y),K(r,z,y+.38),K(l,z,y+.38))
        p,q=K(l,z+.18,y+.1),K(r,z+.18,y+.1)
        panel("K1Fans",[p,q,q+up*1.48,p+up*1.48],rng.random(),int(rng.integers(8))/8,(r-l)/18,.124)
        rect("SteelLight",K(s,z,y),K(s+.79,z,y),K(s+.79,z+.94,y),K(s,z+.94,y))
    beam("SteelLight",K(s,1,6.3),K(s,18,15.25),.047)
    box("Shadow",s,t,19,19.6,3,16.1)
    for a in [s,t]:
        beam("SteelLight",K(a,19,4),K(a,19,19.2),.16)
        beam("SteelDark",K(a,16,10),K(a,9,17.5),.12)
        beam("SteelDark",K(a,19,13),K(a,19,20.4),.095)
        beam("SteelDark",K(a,19,20.4),K(a,1,18.5),.066)
    def roof(z):return 18.45-.084*z+.0051*z*z
    for z in range(-3,21,3):
        rect("Canopy" if i%3 else "SteelLight",K(s,z,roof(z)),K(t,z,roof(z)),K(t,z+3,roof(z+3)),K(s,z+3,roof(z+3)))
        for drop in [.05,.86]:
            beam("SteelDark",K(s,z,roof(z)-drop),K(s,z+3,roof(z+3)-drop),.072)
        beam("SteelDark",K(s,z,roof(z)-.05),K(s,z+1.5,roof(z+1.5)-.86),.04)
        beam("SteelDark",K(s,z+1.5,roof(z+1.5)-.86),K(s,z+3,roof(z+3)-.05),.04)
        beam("SteelDark",K(s,z,roof(z)-.09),K(t,z,roof(z)-.09),.063)
    box("Canopy",s,t,-3.21,-2.92,18.15,18.87)
    box("Ocean",s,t,-3.26,-3.18,18.09,18.23)
    box("SteelDark",s,t,-2.95,-2.52,17.96,18.19)



extension=load('sepang-trackside')
extension.align(globals())
# Dispatch vehicles, centred on the original service bays. Each colour batches across all bays.
hide("Sepang_SafetyVehicle","Sepang_WindowGlass","Sepang_TyreRubber")
for van in pts('Sepang_SafetyVehicle').reshape(-1,2,24,3):
    body=van[0]
    F=local(body.mean(0)-up*.91,body[7]-body[4])
    def box(m,a,b,c,d,h,k):solid(F,m,a,b,c,d,h,k)
    def skin(m,*corners):scene.quad(m,[F(*p) for p in corners])
    skin('Shadow',(-2.45,-.98,.06),(-2.45,.98,.06),(2.45,.98,.06),(2.45,-.98,.06))
    box('DarkRubber',-2.46,2.48,-.89,.89,.35,.66)
    box('Ochre',-2.5,2.53,-.97,.97,.58,1.19)
    box('Ochre',-2.5,.33,-.96,.96,1.18,1.68)
    box('SteelLight',-2.54,.29,-1,1,1.69,1.77)
    box('Glass',.45,1.43,-.925,.925,1.17,2.04)
    box('Ochre',.37,1.45,-.965,.965,2,2.12)
    skin('Glass',(1.42,-.93,2.02),(1.42,.93,2.02),(1.99,.93,1.19),(1.99,-.93,1.19))
    box('Ochre',1.98,2.5,-.96,.96,1.17,1.26)
    box('SteelDark',2.52,2.57,-.55,.55,.64,1.07)
    box('SteelDark',-2.6,-2.49,-.98,.98,.39,.58)
    box('SteelDark',2.5,2.63,-.99,.99,.38,.57)
    for y in [.7,.8,.9,1]:box('Chrome',2.57,2.58,-.5,.5,y,y+.025)
    box('SteelDark',.63,1.01,-.75,.75,2.12,2.19)
    for sign in [-1,1]:
        z=sign*.99
        box('Amber',.65,.99,.27*sign,.73*sign,2.19,2.34)
        box('Porcelain',2.535,2.585,.56*sign,.92*sign,.83,1.09)
        box('RescueRed',-2.56,-2.5,.73*sign,.93*sign,.66,1.06)
        box('Glass',1.07,1.31,sign*1.05,sign*1.23,1.4,1.62)
        beam('SteelDark',F(1.32,sign*.92,1.36),F(1.19,sign*1.17,1.51),.044)
        skin('Glass',(1.42,.929*sign,2),(1.42,.929*sign,1.17),(1.99,.929*sign,1.17),(1.43,.929*sign,2))
        beam('Ochre',F(1.44,.93*sign,2.03),F(2,.93*sign,1.17),.049)
        beam('Ochre',F(.47,.93*sign,2.03),F(.47,.93*sign,1.16),.06)
        for x in [-2.47,-1.49,-.57]:
            box('SteelDark',x,x+.86,z,z+.016*sign,.96,1.62)
            box('SteelLight',x+.03,x+.83,z+.02*sign,z+.035*sign,1,1.58)
            box('SteelDark',x+.32,x+.52,z+.04*sign,z+.05*sign,1.05,1.1)
        for x in np.arange(-2.47,2.19,.48):
            skin('RescueRed',(x,z,.75),(x+.24,z,.75),(x+.38,z,.94),(x+.14,z,.94))
        for y in [.64,.92,1.2]:
            skin('RescueRed',(-2.511,0,y),(-2.511,.74*sign,y+.28),(-2.511,.74*sign,y+.42),(-2.511,0,y+.14))
        for axle in [-1.62,1.65]:
            def wheel(r,a,d):return F(axle+r*math.sin(a),sign*d,.42+r*math.cos(a))
            for i in range(14):
                a=i*math.pi/7
                b=(i+1)*math.pi/7
                for label,r,q,d,e in [('DarkRubber',.43,.43,.7,1.04),('DarkRubber',.43,.235,1.04,1.05),('Chrome',.235,.11,1.05,1.068),('SteelDark',.11,.001,1.068,1.076)]:
                    rect(label,wheel(r,a,d),wheel(r,b,d),wheel(q,b,e),wheel(q,a,e))

# Marshal lookout eaves, flash-orange locator, frames and shading in the paddock glazing.
for hut in pts('Sepang_MarshallCabin').reshape(-1,24,3):
    F=local(hut[4:8].mean(0),hut[7]-hut[4])
    solid(F,'SteelDark',-1.94,1.94,-1.52,1.52,.05,.19)
    solid(F,'Porcelain',-2,2,-1.55,1.55,.19,.29)
    solid(F,'Amber',-1.99,-1.91,-1.54,1.54,.06,.19)
    for z in [-1.19,1.19]:
        for x in [-1.62,-.55,.55,1.62]:beam('Porcelain',F(x,z,-1.23),F(x,z,.15),.045)
        beam('SteelDark',F(-1.63,z,-1.19),F(1.63,z,-1.19),.065)
for wall in pts('Sepang_PaddockGlass').reshape(-1,24,3):
    F=local(wall.mean(0),wall[7]-wall[4])
    w=np.linalg.norm(wall[7]-wall[4])/2
    h=np.linalg.norm(wall[7]-wall[0])/2
    solid(F,'SteelLight',-w,w,-.65,.65,h,h+.14)
    for z in [-.2,.2]:
        for x in np.linspace(-w,w,5):beam('SteelLight',F(x,z,-h),F(x,z,h),.05)
        beam('SteelDark',F(-w,z,h*.34),F(w,z,h*.34),.05)
# Armco profile, drain shadow, catch posts and continuous top wires on the T1 rail.
rail=pts('SepangRunoffRail_-1_0').reshape(-1,8,3)
for i,section in enumerate(rail):
    a,b=section[3],section[2]
    if np.linalg.norm(a-b)<.01:continue
    if i%2==0:
        beam('SteelDark',a,a+up*2.65,.052)
        beam('SteelDark',a+up*2.65,a+up*2.99+.30*(section[4]-section[0]),.047)
    for h in [.79,1.71,2.63]:
        beam('SteelDark',a+up*h,b+up*h,.018)

# Lower only the berm in front of K1. The gravel bed is clipped from the
# terrain facets, so apply the same piecewise-linear displacement to both.
from scipy.spatial import cKDTree
ground=pts("Sepang_SharedTerrain").astype(float)
x,y,z=ground.T
def fade(t):
    u=np.clip(t,0,1)
    return u*u*(3-2*u)
region=fade((x+745)/24)*fade((-x-616)/24)*fade((z+121)/32)*fade((110-z)/36)
distance=cKDTree(center).query(ground[:,[0,2]])[0]
cut=region*np.maximum(0,y-np.maximum(.25,.037*distance-.95))
cut[distance<16]=0
# Interpolate on the original triangles. Keep the wall, cap and collision
# sheet at exactly the same coordinates. Leave driving surfaces untouched.
indices=model.array(prim("Sepang_SharedTerrain")["indices"]).reshape(-1,3)
touched=indices[(cut[indices]>0).any(axis=1)]
def reshape(label):
    p=pts(label)
    uv=p[:,[0,2]].astype(float)
    shift=np.zeros(len(p))
    for tri in touched:
        q=ground[tri][:,[0,2]]
        near=np.flatnonzero(((uv>=q.min(0)-1e-4)&(uv<=q.max(0)+1e-4)).all(axis=1))
        if not len(near):continue
        ab=q[1:]-q[0]
        if abs(np.linalg.det(ab))<1e-7:continue
        t=(uv[near]-q[0])@np.linalg.inv(ab)
        bary=np.c_[1-t.sum(1),t]
        ok=bary.min(1)>=-1e-5
        shift[near[ok]]=bary[ok]@cut[tri]
    p[:,1]-=shift
    model.overwrite(prim(label)["attributes"]["POSITION"],p)
for name in ['Sepang_GravelFine','Sepang_BarrierTyre','Sepang_BarrierTop','Track_Collider_Wall_Pit']:
    reshape(name)
ground[:,1]-=cut
model.overwrite(prim('Sepang_SharedTerrain')['attributes']['POSITION'],ground)
normals=np.zeros_like(ground)
a,b,c=ground[indices].transpose(1,0,2)
face=np.cross(b-a,c-a)
for col in indices.T:np.add.at(normals,col,face)
normals/=np.maximum(1e-8,np.linalg.norm(normals,axis=1,keepdims=True))
model.overwrite(prim('Sepang_SharedTerrain')['attributes']['NORMAL'],normals)
# Remove trees planted through K1 and the space between it and the apex.
tree=pts("Sepang_PalmBark").reshape(-1,24,3)[:,4:8].mean(1)
remove=(tree[:,0]<-619)&(tree[:,0]>-740)&(tree[:,2]>-107)&(tree[:,2]<76)

# Only keep a plant when its trunk is protected by a barrier on the
# nearest track branch. Reject crowns hanging into an unprotected run-off.
from shapely.geometry import LineString
from shapely.strtree import STRtree
wallSegments=[]
for label in model.nodes:
    if label!="Track_Collider_Wall_Pit" and not label.startswith(("Track_Collider_Wall_SepangRunoffRail_","Track_Collider_Wall_PitStraightDivider")):continue
    for quad in pts(label).reshape(-1,4,3):
        pair=quad[:2,[0,2]]
        if np.linalg.norm(pair[1]-pair[0])>.05:wallSegments.append(LineString(pair))
wallIndex=STRtree(wallSegments)
route=cKDTree(center)
def exposed(trees):
    rejected=[]
    for p in trees[:,[0,2]]:
        gap,index=route.query(p)
        if gap>140:rejected.append(False);continue
        if gap<23 or (-673<p[0]<-510 and -32<p[1]<68):rejected.append(True);continue
        def barrier(k):
            q=center[k%len(center)]
            target=p+(q-p)*4.6/np.linalg.norm(q-p)
            return len(wallIndex.query(LineString([q,target]),predicate="intersects"))>0
        rejected.append(not all(barrier(index+n) for n in (-36,0,36)))
    return np.array(rejected)
# Clear the F grandstand footprint and its front sightline.
site=json.loads((tools/'sepang-osm-facilities.json').read_bytes())
from shapely.geometry import Polygon, Point
standF=Polygon(site['footprints']['fGrandstand']['footprintXZ']).buffer(14)
remove|=np.array([standF.covers(Point(x,z)) for x,_,z in tree])
remove|=exposed(tree)
forest=pts('Sepang_ForestTrunk').reshape(-1,24,3)[:,:4].mean(1)
bare=exposed(forest)
for label,stride in [('ForestTrunk',24),('ForestMid',15),('ForestDark',15),('ForestLight',15)]:
    ii=model.array(model.prim(label)["indices"]).reshape(-1,3)
    model.filter_faces(label,~bare[ii[:,0]//stride])
print("Excluded exposed/obstructing trees",int(remove.sum()),int(bare.sum()))

for label,stride in [('PalmBark',24),('PalmLight',12),('PalmLeaf',16)]:
    ii=model.array(model.prim(label)["indices"]).reshape(-1,3)
    model.filter_faces(label,~remove[ii[:,0]//stride])


# Face the driveable ribbon with formed steel, preserving the collision envelope.
# Use a single indexed cross section per span. Recess the previous flat sheet.
def steel(label):
    points=pts(label)
    m=mat(label)
    m.update(baseColorFactor=[.08,.10,.12,1],roughnessFactor=.66)
    if label=='Sepang_BarrierSteel':
        caps=pts("Sepang_BarrierTop").reshape(-1,4,3)
        sections=[(np.array([p-up*1.1,q-up*1.1,q,p]),np.array([s-up*1.1,r-up*1.1,r,s])) for p,q,r,s in caps[~isTyre]]
    else:
        sections=points[:len(points)//8*8].reshape(-1,2,4,3).astype(float)
    for a,b in sections:
        if np.linalg.norm(a[0]-a[1])<.5:continue
        k=route.query(a[0,[0,2]])[1]
        if np.linalg.norm(a[0,[0,2]]-center[k])>np.linalg.norm(b[0,[0,2]]-center[k]):a,b=b,a
        u=(a-b)*[1,0,1]
        u/=np.maximum(.0001,np.linalg.norm(u,axis=1,keepdims=True))
        # Keep the front lip at the surveyed impact face.
        for q in [0,1]:
            tip=a[3-q]
            post=tip-.08*u[q]
            beam("SteelDark",post-up*1.08,post+up*.044,.06)
        vertices=[]
        for band in range(3):
            for y,d in [(0,.012),(.07,.052),(.19,.054),(.27,.014)]:
                for q in [0,1]:vertices.append(a[3-q]+u[q+2]*d-up*(.04+.295*band+y))
        scene.geo('Armco',vertices,[[i,i+1,i+3] if side else [i,i+3,i+2] for i in range(0,22,2) for side in [0,1]])
        # Recess sheets behind post line except the edge caps.
        for q in [0,1]:
            beam('Chrome',a[3-q]+.061*u[q]-.065*up,a[3-q]+.061*u[q]-.84*up,.012)
sc.BITS["Armco"]=(.39,.43,.46)
cap=pts('Sepang_BarrierTop').reshape(-1,4,3)
isTyre=cKDTree(pts('Sepang_BarrierTyre')).query(cap[:,0])[0]<.005
for label in model.nodes:
    if label=='Sepang_BarrierSteel' or label.startswith('SepangRunoffRail_') and not label.endswith('Cap'):
        steel(label)
# Instance one profiled stack. All instances share the same indexed tyre mesh.
# Segment batches limit drawing to the visible parts of the circuit.
hide('Sepang_BarrierTyre')
model.filter_faces('BarrierTop',~isTyre)
groups={}
for p,q,r,s in cap[isTyre]:
    a,b=np.array([p-up*1.3,q-up*1.3,q,p]),np.array([s-up*1.3,r-up*1.3,r,s])
    mid=.5*(a+b)
    length=np.linalg.norm(mid[3]-mid[2])
    if length<.12:continue
    count=max(1,round(length/.615))
    for j in range(count):
        f=(j+.5)/count
        position=mid[3]+f*(mid[2]-mid[3])
        key=tuple(np.floor(position[[0,2]]/220).astype(int))
        groups.setdefault(key,[]).append((position,min(.685,length/count)*1.014))
    for side in (a,b):
        for level in [.26,.77]:
            beam('DarkRubber',side[3]-up*level,side[2]-up*level,.043)
        beam('SteelDark',side[3],side[0],.038)
sc.BITS['Stack']=(.029,.031,.032)
circ=8
for level in range(5):
    radii=[(.273,.001),(.50,.022),(.505,.228),(.414,.253)]
    if level==0:radii=[(.254,.12)]+radii
    vertices=[[r*math.cos(t*math.tau/circ),-level*.26-y,r*math.sin(t*math.tau/circ)] for r,y in radii for t in range(circ)]
    quads=[(j*circ+i,j*circ+(i+1)%circ) for j in range(len(radii)-1) for i in range(circ)]
    scene.geo("Stack",vertices,[t for a,b in quads for t in [[a,b,b+circ],[b+circ,a+circ,a]]])
def instance_stacks():
    ext="EXT_mesh_gpu_instancing"
    doc.setdefault('extensionsUsed',[]).append(ext)
    doc.setdefault('extensionsRequired',[]).append(ext)
    template=model.nodes["Sepang_Stack"]
    parent["children"].remove(doc["nodes"].index(template))
    def attr(array):
        a=np.asarray(array,dtype='<f4')
        doc['accessors'].append(dict(bufferView=model.append(a.tobytes(),target=34962),componentType=5126,count=len(a),type="VEC3",min=a.min(0).tolist(),max=a.max(0).tolist()))
        return len(doc['accessors'])-1
    for i,arr in enumerate(groups.values()):
        trans=attr([a for a,s in arr])
        scales=attr([[s,1,s] for a,s in arr])
        parent['children'].append(len(doc['nodes']))
        doc['nodes'].append(dict(name="Sepang_TyreStacks_"+str(i),mesh=template["mesh"],extras={"castShadow":False},extensions={ext:dict(attributes=dict(TRANSLATION=trans,SCALE=scales))}))
    print("Stacks",sum(map(len,groups.values())),"batches",len(groups))

# Trackside boards. Text is original typesetting. Sign faces are print on physical rails.
# Sources and placement tolerances are recorded in the track notice.
brands=[('GULF AIR','#081e3b','#fffdf3'),('TAG Heuer','#101414','#fdfdfd'),('Lenovo','#d41522','white'),
        ('STING','#15161c','#fb393d'),('DHL','#ffda00','#d01219'),('salesforce','#079de0','#ffffff')]
art=Image.new("RGB",(1024,len(brands)*256))
pen=ImageDraw.Draw(art)
for i,(word,bg,fg) in enumerate(brands):
    y=i*256
    pen.rectangle((0,y,1023,y+255),fill=bg)
    if i==1:
        pen.polygon([(70,y+48),(208,y+48),(208,y+167),(139,y+203),(70,y+167)],fill='#01805b',outline="white",width=5)
        pen.polygon([(75,y+113),(203,y+113),(203,y+163),(139,y+196),(75,y+163)],fill='#d21329')
        pen.text((139,y+78),"TAG",font=ImageFont.load_default(42),anchor='mm',fill="white",stroke_width=1)
        pen.text((139,y+143),"HEUER",font=ImageFont.load_default(29),anchor='mm',fill="white",stroke_width=1)
    if i==0:
        for j in range(6):
            pen.polygon([(43+j*17,y+60+j*16),(209,y+60+j*16),(191,y+72+j*16),(64+j*17,y+72+j*16)],fill='#c6aa74')
    if i==4:
        for j in range(3):
            for x in [0,780]:pen.rectangle((x,y+120+j*18,x+244,y+129+j*18),fill=fg)
    pen.text((596 if i<2 else 512,y+124),word,font=ImageFont.load_default([142,128,182,196,190,157][i]),anchor='mm',fill=fg,stroke_width=[1,2,5,7,9,1][i])
atlas("SignFace",model.texture(art))
def advert(a,b,c,d,i):
    panel("SignFace",[a,b,c,d],0,(i+.01)/len(brands),1,.98/len(brands))
    beam('SteelDark',a,b,.024)
    beam('SteelDark',c,d,.024)
def facade(a,b,c,d,brand,n):
    for j in range(n):
        x,y=j/n,(j+1)/n
        advert(a+(b-a)*x,a+(b-a)*y,d+(c-d)*y,d+(c-d)*x,brand)
load('sepang-start-bridge').build(globals())
# Follow the actual divider piece by piece. One 6 m sign spans three facets.
wall=pts('PitStraightDivider')[:-8].reshape(-1,2,4,3)
for start in range(0,len(wall)-2,3):
    group=wall[start:start+3]
    i=route.query(group[0,0,0,[0,2]])[1]
    tag=0
    for side in (0,1):
        sign=1 if side else -1
        for j,face in enumerate(group[:,side]):
            face=face.astype(float)
            face+=.15*(face-group[j,1-side])*[1,0,1]
            if side:face=face[[1,0,3,2]]
            part=2-j if side else j
            b,c=face[3]-.055*up,face[2]-.055*up
            panel('SignFace',[b+.79*(face[0]-face[3]),c+.79*(face[1]-face[2]),c,b],part/3,(tag+.01)/6,1/3,.98/6)
# Keep the actual fast-lane spline and the 33 service targets. The game
# highlights an assigned stall separately, so retire all permanent white U's.
hide('Sepang_PitWhite','Sepang_Pit_Paint')
lane=np.asarray(data['pitLane']['centerline'])
boxdata=np.asarray(data['pitLane']['boxes'])[:,:3]
axis=scene.t[0].copy()*[1,0,1]
axis/=np.linalg.norm(axis)
R=np.array([-axis[2],0,axis[0]])
ref=scene.p[0]
long=(lane-ref)@axis
mask=(long>-355)&(long<61)&((lane-ref)@R>10)&((lane-ref)@R<22)
progress=long[mask]
assert np.all(np.diff(progress)>0)
def pit(s,d,h):
    p=ref+s*axis+d*R
    p[1]=np.interp(s,progress,lane[mask,1])+h
    return p
def fast(s):return np.interp(s,progress,(lane[mask]-ref)@R)
sc.BITS.update(MediaWall=(0,0,0),GarageSurface=(0,0,0),EdgeSeal=(.14,.14,.14),PitGrass=(.1,.2,.1),PitRibbon=(.70,.017,.028),ApronJoints=(.097,.096,.095),PitDeck=(.38,.38,.36),
    PitGuide=(.95,.87,.49),ScreenGlow=(.026,.255,.405),PitTrim=(.066,.078,.086),WorkLamp=(.96,.98,1))
borders=(boxdata-ref)@axis
path=np.linspace(borders[0]-5.1,borders[-1]+5.1,350)
for a,b in zip(path,path[1:]):
    def ribbon(label,d,e,h):
        rect(label,pit(a,fast(a)+d,h),pit(b,fast(b)+d,h),pit(b,fast(b)+e,h),pit(a,fast(a)+e,h))
    ribbon("Porcelain",2.04,2.14,.044)
    ribbon("PitDeck",2.14,2.91,.044)
    ribbon("Porcelain",2.91,3.01,.044)
    rect("PitDeck",pit(a,fast(a)+3.01,.039),pit(b,fast(b)+3.01,.039),pit(b,26.89,.039),pit(a,26.89,.039))
    for d,matl,w in [(24.76,'PitTrim',.19),(24.68,'SteelLight',.05),(25.0,'SteelLight',.04)]:
        rect(matl,pit(a,d,.046),pit(b,d,.046),pit(b,d+w,.046),pit(a,d+w,.046))
    rect("MediaWall",pit(a,26.71,-.20),pit(b,26.71,-.20),pit(b,26.71,2.8),pit(a,26.71,2.8))
    rect("GarageSurface",pit(a,fast(a)+3,.033),pit(b,fast(b)+3,.033),pit(b,26.8,.033),pit(a,26.8,.033))
# One pair of small alignment ticks at each real wheel-stop point. No stop squares.
for i,s in enumerate(borders):
    z=(boxdata[i]-ref)@R
    for edge in [z-1.25,z+.96]:
        rect("PitGuide",pit(s+1.48,edge,.054),pit(s+1.58,edge,.054),pit(s+1.58,edge+.29,.054),pit(s+1.48,edge+.29,.054))
    for a in [s-5.18,s]:
        rect("ApronJoints",pit(a,fast(a)+3.02,.046),pit(a+.026,fast(a)+3.02,.046),pit(a+.026,26.78,.046),pit(a,26.78,.046))
    F=lambda x,d,h:pit(s+x,d,h)
    def fixture(m,a,b,c,d,h,k):solid(F,m,a,b,c,d,h,k)
    # Service recess, rolling door guides, ceiling luminaires and equipment pedestals.
    for x in [-4.81,.62,4.78]:
        fixture("PitTrim",x-.059,x+.059,27.15,27.34,.07,3.14)
    for x in [-2.46,2.53]:
        fixture("WorkLamp",x-1.45,x+1.45,26.68,26.85,3.31,3.39)
    fixture("SteelDark",-4.97,-4.2,26.91,27.61,.08,1.64)
    fixture("SteelLight",-4.89,-4.28,26.88,26.92,.18,1.57)
    for k in range(4):
        beam("PitTrim",F(-4.87,26.85,.51+.09*k),F(-4.31,26.85,.51+.09*k),.018)
    fixture("RescueRed",-4.86,-4.33,26.82,26.88,1.12,1.49)
    if i%3==1:
        # Cantilevered hose boom and status unit, above helmet clearance.
        fixture("SteelDark",-.24,.13,26.84,27.15,0,3.36)
        fixture("PitTrim",-.25,.12,z-.81,27.15,3.36,3.58)
        beam("Chrome",F(0,26.87,2.53),F(0,23.38,3.4),.043)
        fixture("SteelDark",-.43,.17,z-.84,z+.06,3.02,3.4)
        fixture("RescueRed",-.451,-.433,z-.66,z-.1,3.1,3.28)
        for x in [-.18,.12]:
            for t in np.linspace(0,.9,10):
                def hose(k):return F(x,z+.42+1.26*k,3.34-.67*math.sin(k*math.pi))
                beam("DarkRubber",hose(t),hose(t+.1),.036)



# The kerb and the complete pit gantry must stay on the garage side of the
# outermost divider face (base is wider than cap), including through bends.
dividerPoints=wall[:,0,0].astype(float)-ref
stationsPit=dividerPoints@axis
assert np.all(np.diff(stationsPit)>0)
def divider(a):
    return np.interp(a,stationsPit,dividerPoints@R)
# Paved working strip. It covers the old edge marking only along the garages.
for a,b in zip(path,path[1:]):
    def shelf(t,d,y):return pit(t,divider(t)+d,y)
    rect("SteelLight",shelf(a,-.008,.091),shelf(b,-.008,.091),shelf(b,1.74,.091),shelf(a,1.74,.091))
    rect("PitTrim",shelf(a,1.74,.091),shelf(b,1.74,.091),shelf(b,1.74,0),shelf(a,1.74,0))
    rect("Porcelain",shelf(a,1.74,.039),shelf(b,1.74,.039),shelf(b,1.84,.039),shelf(a,1.84,.039))
for a in [path[0],path[-1]]:
    rect("SteelLight",shelf(a,0,0),shelf(a,1.74,0),shelf(a,1.74,.091),shelf(a,0,.091))
# Four variants of a miniature timing display, for monitor faces only.
screens=Image.new("RGB",(512,256),(9,16,24))
ink=ImageDraw.Draw(screens)
for j in range(4):
    base=128*j
    ink.rectangle((base,0,base+127,12),(24,65,81))
    ink.text((base+5,1),["TIMING","SECTORS","INTERVAL","STATUS"][j],font=ImageFont.load_default(9),fill=(238,252,255))
    for k in range(9):
        y=k*12+16
        ink.line([(base,y+10),(base+127,y+10)],(36,45,58))
        for n in range(4):
            x=base+6+n*30
            rgb=[(239,244,249),(133,248,187),(214,153,241),(249,218,143)][(j+n+k//3)%4]
            ink.text((x,y),str(k+1).zfill(2) if n==0 else f"{(k*17+n+j)%60}.{(k*37+j)%100:02}",font=ImageFont.load_default(8),fill=rgb)
    for k in range(4):
        x=base+8+31*k
        ink.line([(x+u,168+int(20*math.sin((k+1)*u/12))) for u in range(27)],(76,212,205),2)
    ink.rectangle((base,205,base+127,255),(20,36,48))
    for n in range(13):
        ink.rectangle((base+6+9*n,248-(n*11+j*5)%33,base+11+9*n,248),(37,191,155))
atlas("DeskDisplays",model.texture(screens))
sc.BITS.update(Carbon=(.013,.019,.027),Console=(.034,.046,.061),Cobalt=(.019,.095,.49))
checks=[]
for j,s in enumerate(borders[1::3]):
    accent=["Ocean","Cobalt","RescueRed","Ochre","Porcelain","ScreenGlow"][j%6]
    def desk(x,d,h):
        a=s+x
        assert stationsPit[0]<a<stationsPit[-1]
        dist=divider(a)+d
        checks.append((d,fast(a)-dist))
        return pit(a,dist,h)
    def shell(m,a,b,c,d,h,k):solid(desk,m,a,b,c,d,h,k)
    def quad(m,*corners):rect(m,*[desk(*c) for c in corners])
    # Lower flight cases and recessed riser. All feet sit on the paved shelf.
    shell("Carbon",-3.26,3.26,.14,1.48,.091,.35)
    shell("SteelDark",-3.32,3.32,.12,1.54,.35,.4)
    shell("SteelLight",-3.32,3.32,1.512,1.55,.36,.385)
    shell("Console",-3.18,3.18,.14,.61,.39,1.125)
    shell("Carbon",-3.2,3.2,.092,.83,1.125,1.20)
    shell("Chrome",-3.2,3.2,.825,.84,1.166,1.19)
    shell("Carbon",-3.2,3.2,.13,.209,1.19,2.216)
    # Rear access modules and recessed ventilation grilles face the main straight.
    shell("SteelDark",-3.19,3.19,.11,.178,2.12,2.34)
    shell(accent,-3.19,3.19,.099,.115,1.336,1.382)
    for x in (np.arange(6)-2.5)*1.04:
        shell("Console",x-.495,x+.495,.092,.13,1.414,2.145)
        shell("Carbon",x-.37,x+.37,.083,.097,1.532,1.84)
        for h in np.arange(1.558,1.832,.051):
            shell("SteelDark",x-.345,x+.345,.075,.09,h,h+.018)
        for u in [-.412,.412]:
            shell("SteelLight",x+u-.018,x+u+.018,.077,.093,1.922,1.974)
        shell(accent,x-.341,x-.12,.08,.092,2.006,2.036)
    for side in [-1,1]:
        t=side*3.21
        shell("Carbon",t-.08,t+.08,.124,1.46,.39,1.15)
        shell("Console",t-.066,t+.066,.124,.39,1.15,2.45)
        shell(accent,t-.087,t+.087,.119,1.47,1.036,1.085)
        # Folded cheek panels, stays and a two-step end stair.
        for x in (t-.036,t+.036):
            quad("Console",(x,.18,1.13),(x,.18,2.49),(x,1.49,2.35),(x,.63,1.13))
        beam("Chrome",desk(t,.25,1.11),desk(t,1.49,2.41),.032)
        for n in range(2):
            u=t+side*(.22+.26*n)
            shell("SteelDark",u-.13,u+.13,.69,1.46,.093,.30-n*.105)
            shell("SteelLight",u-.13,u+.13,1.45,1.47,.246-n*.105,.294-n*.105)
        beam("SteelLight",desk(t,.62,1.15),desk(t+.62*side,.62,.83),.023)
        beam("SteelLight",desk(t+.62*side,.62,.83),desk(t+.62*side,.62,.094),.023)
    # Six operator stations. Sloped seatbacks, bolsters, headrests and headset panels.
    for k in range(6):
        x=(k-2.5)*1.04
        shell("SteelDark",x-.06,x+.06,.94,1.08,.39,.82)
        shell("Carbon",x-.29,x+.29,.76,1.25,.77,.91)
        for d in (1.185,1.26):
            quad("Carbon",(x-.293,d,.86),(x+.293,d,.86),(x+.238,d+.116,1.52),(x-.238,d+.116,1.52))
        for side in [-1,1]:
            u=x+.293*side
            v=x+.238*side
            quad("Console",(u,1.185,.86),(u,1.26,.86),(v,1.376,1.52),(v,1.301,1.52))
            shell("Carbon",u-.029,u+.029,.87,1.22,.9,1.087)
        quad("Console",(x-.238,1.301,1.52),(x-.238,1.376,1.52),(x+.238,1.376,1.52),(x+.238,1.301,1.52))
        shell("Carbon",x-.175,x+.175,1.29,1.4,1.48,1.657)
        shell(accent,x-.225,x+.225,1.354,1.374,1.435,1.472)
        shell("Console",x-.212,x+.212,.488,.716,1.2,1.227)
        for u in [-.12,-.04,.04,.12]:
            shell("SteelLight",x+u-.024,x+u+.024,.58,.63,1.227,1.24)
        for row in range(2):
            z=1.25+row*.486
            shell("Carbon",x-.516,x+.516,.21,.315,z,z+.483)
            for part in (0,1):
                v=x-.497+.505*part
                panel("DeskDisplays",[desk(v,.32,z+.022),desk(v+.482,.32,z+.022),desk(v+.482,.32,z+.46),desk(v,.32,z+.46)],((part+k+j+row)%4)/4,.02 if row else .5,.249,.479)
        shell("Glass",x-.48,x+.48,.372,.392,2.22,2.29)
        shell("WorkLamp",x-.423,x+.423,.394,.413,2.241,2.26)
    # Faceted canopy with overhanging dark visor and inset team-coloured edge.
    sections=[(.08,2.455),(.32,2.562),(1.23,2.546),(1.535,2.48),(1.641,2.40)]
    for (d,y),(e,z) in zip(sections,sections[1:]):
        for t in [0,-.09]:
            quad("Console" if t==0 else "Carbon",(-3.35,d,y+t),(3.35,d,y+t),(3.35,e,z+t),(-3.35,e,z+t))
        for x in [-3.35,3.35]:
            quad("Carbon",(x,d,y),(x,e,z),(x,e,z-.09),(x,d,y-.09))
    for d,y in [sections[0],sections[-1]]:
        shell("Carbon",-3.35,3.35,d-.014,d+.014,y-.174,y)
        shell(accent,-3.35,3.35,d-.017,d+.017,y-.17,y-.139)
    for x in [-3.16,0,3.16]:
        shell("SteelDark",x-.036,x+.036,.152,.26,1.16,2.477)
        beam("SteelLight",desk(x,.26,2.19),desk(x,.927,2.46),.025)
    for x in [-2.92,-2.79,2.91]:
        shell("Carbon",x-.04,x+.04,.36,.44,2.55,2.63)
        beam("PitTrim",desk(x,.4,2.63),desk(x,.4,3.26 if x<0 else 3.52),.012)
clearance=np.min(checks,axis=0)
assert clearance[0]>.06 and clearance[1]>2.20
print("Gantry count / clearance from pit-side wall face and lane centre (m)",len(borders[1::3]),clearance)

# Stair treads and handrails at each small marshal shelter.
for hut in pts('Sepang_MarshallCabin').reshape(-1,24,3):
    F=local(hut[4:8].mean(0),hut[7]-hut[4])
    solid(F,'SteelDark',-1.655,1.655,-1.24,1.24,-1.35,-1.215)
    for side in [-1,1]:
        solid(F,'SteelLight',side*1.55-.067,side*1.55+.067,-1.19,1.19,-2.47,-1.32)
        solid(F,'SteelDark',-.68,.68,side*1.2-.04,side*1.2+.04,-1.215,.027)
        solid(F,'Glass',-.601,.601,side*1.246-.021,side*1.246+.021,-.86,-.067)
        for x in [-1.63,1.63]:
            beam("Chrome",F(x,side*1.19,-2.36),F(x,side*1.19,-1.25),.045)
    for i in range(4):solid(F,'SteelLight',1.62+i*.255,1.88+i*.255,-.46,.46,-2.45,-1.375-i*.17)
    for d in [-.49,.49]:
        beam("Chrome",F(1.7,d,-.6),F(2.57,d,-1.2),.033)
        beam("Chrome",F(2.57,d,-1.2),F(2.57,d,-2.14),.04)

# Follow both edges of the curved hillside shelter. The bounding box of a
# curved footprint leaves most roof spans unsupported, so sample the eaves.
from shapely.geometry import Polygon, LineString
from shapely.ops import unary_union
roof=pts('Sepang_CanopyWhite').reshape(-1,3,3)
roofs=unary_union([Polygon(v[:,[0,2]]) for v in roof if min(v[:,1])>20])
skin=pts('Sepang_SharedTerrain')
ground_index=cKDTree(skin[:,[0,2]])
for footprint in getattr(roofs,'geoms',[roofs]):
    if footprint.area<100:continue
    loop=footprint.exterior
    columns=[]
    for station in np.arange(2,loop.length,9.4):
        def edge(k):return np.array(loop.interpolate(k).coords[0])
        mid=edge(station)
        tan=edge(station+1)-edge(station-1)
        norm=np.array([-tan[1],tan[0]])/np.linalg.norm(tan)
        if not footprint.covers(LineString([mid+.1*norm,mid+4*norm])):norm=-norm
        anchor=mid+2.1*norm
        if not footprint.covers(LineString([anchor,mid+4*norm])):continue
        if any(np.linalg.norm(other-anchor)<5 for other in columns):continue
        columns.append(anchor)
        foot=skin[ground_index.query(anchor)[1],1]-.85
        ceiling=float(roof[:,:,1].max())-.28
        if foot>ceiling-1:continue
        F=local(np.array([*anchor[:1],ceiling,anchor[1]]),[norm[0],0,norm[1]])
        solid(F,"SteelDark",-.15,.15,-.15,.15,foot-ceiling,.03)
        solid(F,"SteelLight",-.29,.29,-.29,.29,foot-ceiling,foot-ceiling+1.05)
        solid(F,"SteelLight",-2.02,4.75,-.11,.11,-.28,.02)
        for x in [-1.95,3.9]:
            beam("SteelLight",F(0,0,-1.75),F(x,0,-.23),.095)
        beam("SteelLight",F(0,0,-1.4),F(0,2.55,-.015),.078)

load("sepang-onboard").build(globals())
extension.landscape(globals())
sc.model(doc,model.data,scene)
model.nodes.update({n["name"]:n for n in doc["nodes"]})
for label in scene.parts:
    model.nodes["Sepang_"+label]["extras"]["castShadow"]=False
for label,coords in atlasUV.items():
    model.wrap(label,coords,atlasTex[label],mask=label in masked)
doc['materials'][model.prim('Tyremarks')['material']].update(alphaMode='BLEND',extras={'alphaKind':'soft'})
instance_stacks()
for label,name,tag in [('MediaWall','Track_Collider_Wall_SepangMedia',{'collider':'wall'}),
                       ('GarageSurface','Track_Surface_Pitlane_Apron',{'surface':'pitlane'})]:
    node=model.nodes['Sepang_'+label]
    node['name']=name
    node['extras']={'hidden':True,**tag}
terrain(['Sepang_PitGrass'],grass,10.8,.99)
u=grass[:,:,0]
paving=81+noise(.35)*9+noise(3)*2.6+noise(22)*2.1
terrain(['Sepang_PitLane_Road','Sepang_PitMergeAsphalt','Sepang_EdgeSeal'],paving[:,:,None]+[-2,0,3],12,.94)
terrain(['Sepang_PitDeck'],apron[:,:,None]+[161,157,146],7,.95)
mat("Sepang_Armco").update(metallicFactor=.34,roughnessFactor=.42)
load('sepang-exit-detail').materials(globals())
surface.shade(globals())
load("sepang-weekend").build(globals())
load("sepang-atmosphere").build(globals())
target=folder/"sepang_practice.glb"
sc.write(target,doc,model.data)
profile["meshSha256"]=hashlib.sha256(target.read_bytes()).hexdigest()
(folder/"profile.json").write_text(json.dumps(profile,separators=(",",":")),encoding='utf8')
print("file",target.stat().st_size)

viewpoints=[K((s+t)/2,1.18,6.56).tolist() for s,t in zip(bays,bays[1:])]
(folder/'k1-seats.json').write_text(json.dumps(viewpoints),encoding='utf-8')


